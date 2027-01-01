//! Carries the owner's data across the application identifier change.
//!
//! macOS names the application support folder after the bundle identifier, so changing the
//! identifier gives the app an empty one: settings, projects, notes, transcripts, plugins and the
//! session store all stay behind under the old name. This copies them across once, on the first
//! launch that finds the new folder empty.
//!
//! It **copies** rather than moves. The new identifier makes 0.17.3 a different application to
//! macOS, so it installs beside the old build instead of replacing it, and an owner who opens the
//! old one again must still find their work there. The cost is disk, once.
//!
//! Two things are deliberately left behind. `voice-helper/` holds a copy of the helper signed
//! under the old helper identity; the new app would reject it, and it is recreated on the first
//! dictation. `logs/` is the previous app's record and belongs with the app that wrote it.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The identifier the app shipped under before the rename.
pub(crate) const LEGACY_BUNDLE_ID: &str = crate::desktop_compatibility::BUNDLE_ID;

/// Recreated on first use, or belongs to the build that wrote it.
const SKIP: [&str; 2] = ["voice-helper", "logs"];

/// The old folder beside `new_dir`, which is `.../Application Support/<identifier>`.
pub(crate) fn legacy_dir_of(new_dir: &Path) -> Option<PathBuf> {
    Some(new_dir.parent()?.join(LEGACY_BUNDLE_ID))
}

/// Inspect the root itself, including dangling links, before walking either tree.
fn directory_exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::new(io::ErrorKind::InvalidInput, format!("Not a real directory: {}", path.display()))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Publish the copy in one rename. Starting the app with a partial folder would
/// make the next launch mistake it for an existing installation.
pub(crate) fn migrate(new_dir: &Path) -> io::Result<Option<usize>> {
    let Some(legacy) = legacy_dir_of(new_dir) else { return Ok(None) };
    let mut finder_file = None;
    if directory_exists(new_dir)? {
        for entry in fs::read_dir(new_dir)? {
            let entry = entry?;
            if entry.file_name() != ".DS_Store" || !entry.file_type()?.is_file() {
                return Ok(None);
            }
            finder_file = Some(entry.path());
        }
    }
    if !directory_exists(&legacy)? {
        return Ok(None);
    }
    let staging = legacy.with_file_name(format!(".ante-migration-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging)?;
    let result = copy_data(&legacy, &staging).and_then(|count| {
        // rename can replace only an empty directory. Leave Finder metadata
        // alone until the copy succeeds; never follow a swapped root.
        if directory_exists(new_dir)? {
            if let Some(path) = finder_file {
                fs::remove_file(path)?;
            }
        }
        fs::rename(&staging, new_dir)?;
        Ok(Some(count))
    });
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

fn copy_data(legacy: &Path, staging: &Path) -> io::Result<usize> {
    fs::set_permissions(staging, fs::metadata(legacy)?.permissions())?;
    let mut copied = 0;
    for entry in fs::read_dir(legacy)? {
        let entry = entry?;
        let name = entry.file_name();
        if SKIP.iter().any(|s| *s == name) || is_database_sidecar(&entry.path())? {
            continue;
        }
        copy_tree(&entry.path(), &staging.join(&name))?;
        copied += 1;
    }
    Ok(copied)
}

/// Copies a file or directory. Symlinks are copied as links, so a link into the old folder keeps
/// pointing where it did rather than silently becoming a second copy of its target.
fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    if meta.file_type().is_symlink() {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(fs::read_link(from)?, to);
        #[cfg(not(unix))]
        return Err(io::ErrorKind::Unsupported.into());
    }
    if meta.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            if is_database_sidecar(&entry.path())? {
                continue;
            }
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        // Runtime sockets and pipes cannot be carried into another process.
        return Ok(());
    }
    if is_database(from)? {
        return copy_database(from, to);
    }
    fs::copy(from, to).map(|_| ())
}

const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

fn is_database(path: &Path) -> io::Result<bool> {
    use std::io::Read;
    let mut header = Vec::with_capacity(16);
    fs::File::open(path)?.take(16).read_to_end(&mut header)?;
    Ok(header == b"SQLite format 3\0")
}

/// `x.db-wal` and friends belong to `x.db`, and `copy_database` carries their contents.
fn is_database_sidecar(path: &Path) -> io::Result<bool> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return Ok(false) };
    for suffix in SIDECARS {
        if let Some(owner) = name.strip_suffix(suffix) {
            let owner = path.with_file_name(owner);
            return Ok(owner.is_file() && is_database(&owner)?);
        }
    }
    Ok(false)
}

/// The old app may still be open and writing. Copying the database and its log one
/// after the other can pair pages from two different moments, so SQLite takes the
/// snapshot itself. Opened read-only: the old app's files stay exactly as they were.
fn copy_database(from: &Path, to: &Path) -> io::Result<()> {
    use rusqlite::{backup::Backup, Connection, ErrorCode, OpenFlags};
    let snapshot = || -> rusqlite::Result<()> {
        let source = Connection::open_with_flags(from, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        source.busy_timeout(std::time::Duration::from_secs(5))?;
        // One read transaction for the whole copy, or a busy writer restarts it.
        source.execute_batch("BEGIN; SELECT COUNT(*) FROM sqlite_schema;")?;
        let mut target = Connection::open(to)?;
        let copied = Backup::new(&source, &mut target)?.run_to_completion(1024, std::time::Duration::from_millis(5), None);
        copied
    };
    match snapshot() {
        Ok(()) => {}
        // Already damaged: carry the bytes as they are, for the app to report or repair.
        Err(error) if matches!(error.sqlite_error_code(), Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)) => {
            for suffix in SIDECARS {
                let _ = fs::remove_file(with_suffix(to, suffix));
                let sidecar = with_suffix(from, suffix);
                if sidecar.is_file() {
                    fs::copy(sidecar, with_suffix(to, suffix))?;
                }
            }
            fs::copy(from, to)?;
        }
        Err(error) => return Err(io::Error::other(format!("{}: {error}", from.display()))),
    }
    fs::set_permissions(to, fs::metadata(from)?.permissions())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{create_dir_all, write};
    use tempfile::tempdir;

    /// `support/<id>` layout, so `legacy_dir_of` finds its sibling the way it does on a real Mac.
    fn support(root: &Path) -> (PathBuf, PathBuf) {
        let new = root.join("Application Support").join("xyz.roguelitelabs.ante-desktop");
        let old = root.join("Application Support").join(LEGACY_BUNDLE_ID);
        (new, old)
    }

    #[test]
    fn the_legacy_folder_is_the_old_identifier_beside_the_new_one() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        assert_eq!(legacy_dir_of(&new).unwrap(), old);
    }

    #[test]
    fn data_is_copied_across_and_the_original_is_left_in_place() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(old.join("notes")).unwrap();
        write(old.join("settings.json"), "{\"a\":1}").unwrap();
        write(old.join("notes").join("n.md"), "note body").unwrap();

        assert_eq!(migrate(&new).unwrap(), Some(2));
        assert_eq!(fs::read_to_string(new.join("settings.json")).unwrap(), "{\"a\":1}");
        assert_eq!(fs::read_to_string(new.join("notes").join("n.md")).unwrap(), "note body");
        // The old build still has everything it had: this is a copy, not a move.
        assert!(old.join("settings.json").is_file());
        assert!(old.join("notes").join("n.md").is_file());
    }

    #[test]
    fn a_database_the_old_app_is_still_writing_arrives_whole() {
        use rusqlite::Connection;
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&old).unwrap();
        let db = old.join("sessions.db");
        let writer = Connection::open(&db).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
                 CREATE TABLE a (n INTEGER, pad BLOB); CREATE TABLE b (n INTEGER);",
            )
            .unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopped = stop.clone();
        let old_app = std::thread::spawn(move || {
            let mut n = 0i64;
            while !stopped.load(std::sync::atomic::Ordering::Relaxed) {
                writer
                    .execute_batch(&format!(
                        "BEGIN; INSERT INTO a VALUES ({n}, randomblob(9000)); INSERT INTO b VALUES ({n}); COMMIT;"
                    ))
                    .unwrap();
                if n % 5 == 0 {
                    let _ = writer.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                }
                n += 1;
            }
            n
        });
        std::thread::sleep(std::time::Duration::from_millis(150));
        let copied = migrate(&new);
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        old_app.join().unwrap();
        assert_eq!(copied.unwrap(), Some(1));

        let copy = Connection::open(new.join("sessions.db")).unwrap();
        let check: String = copy.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(check, "ok");
        let (a, b): (i64, i64) = copy
            .query_row("SELECT (SELECT COUNT(*) FROM a), (SELECT COUNT(*) FROM b)", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert!(a > 0);
        assert_eq!(a, b, "both halves of every transaction");
    }

    #[test]
    fn rows_only_in_the_log_are_carried_and_a_damaged_database_still_moves() {
        use rusqlite::Connection;
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&old).unwrap();
        let writer = Connection::open(old.join("sessions.db")).unwrap();
        writer
            .execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (n); INSERT INTO t VALUES (7);")
            .unwrap();
        let mut damaged = b"SQLite format 3\0".to_vec();
        damaged.extend([0xff; 600]);
        write(old.join("broken.db"), &damaged).unwrap();
        // Not a database's log: an ordinary file that only looks like one.
        write(old.join("notes-wal"), "text").unwrap();

        migrate(&new).unwrap().unwrap();
        let copy = Connection::open(new.join("sessions.db")).unwrap();
        assert_eq!(copy.query_row("SELECT n FROM t", [], |r| r.get::<_, i64>(0)).unwrap(), 7);
        assert_eq!(fs::read(new.join("broken.db")).unwrap(), damaged);
        assert_eq!(fs::read_to_string(new.join("notes-wal")).unwrap(), "text");
        assert!(old.join("sessions.db-wal").is_file(), "the old app's files are untouched");
        drop(writer);
    }

    #[test]
    fn the_stale_voice_helper_and_the_old_logs_stay_behind() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(old.join("voice-helper").join("Ante Voice.app")).unwrap();
        create_dir_all(old.join("logs")).unwrap();
        write(old.join("logs").join("ante-desktop.log"), "old log").unwrap();
        write(old.join("settings.json"), "{}").unwrap();

        assert_eq!(migrate(&new).unwrap(), Some(1));
        assert!(new.join("settings.json").is_file());
        // The helper copy carries the old code identity, and the new app would reject it.
        assert!(!new.join("voice-helper").exists());
        assert!(!new.join("logs").exists());
    }

    #[test]
    fn a_folder_that_already_holds_data_is_never_overwritten() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&new).unwrap();
        write(new.join("settings.json"), "mine").unwrap();
        create_dir_all(&old).unwrap();
        write(old.join("settings.json"), "theirs").unwrap();

        assert_eq!(migrate(&new).unwrap(), None);
        assert_eq!(fs::read_to_string(new.join("settings.json")).unwrap(), "mine");
    }

    #[test]
    fn finder_metadata_alone_does_not_block_migration() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&new).unwrap();
        create_dir_all(&old).unwrap();
        write(new.join(".DS_Store"), "finder").unwrap();
        write(new.join("mine"), "keep").unwrap();
        write(old.join("notes"), "old").unwrap();
        assert_eq!(migrate(&new).unwrap(), None);
        assert!(new.join(".DS_Store").exists());
        fs::remove_file(new.join("mine")).unwrap();
        assert_eq!(migrate(&new).unwrap(), Some(1));
        assert_eq!(fs::read_to_string(new.join("notes")).unwrap(), "old");
    }

    #[cfg(unix)]
    #[test]
    fn migration_refuses_symlinks_at_either_root_even_if_dangling() {
        for source in [true, false] {
            let dir = tempdir().unwrap();
            let (new, old) = support(dir.path());
            let (link, real) = if source { (&old, &new) } else { (&new, &old) };
            create_dir_all(real).unwrap();
            let target = dir.path().join("elsewhere");
            std::os::unix::fs::symlink(&target, link).unwrap();
            assert!(migrate(&new).is_err());
            create_dir_all(&target).unwrap();
            write(target.join(".DS_Store"), "untouched").unwrap();
            assert!(migrate(&new).is_err());
            assert!(link.is_symlink());
            assert!(target.join(".DS_Store").exists());
        }
    }

    #[test]
    fn running_twice_copies_once() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&old).unwrap();
        write(old.join("settings.json"), "first").unwrap();

        assert_eq!(migrate(&new).unwrap(), Some(1));
        write(new.join("settings.json"), "changed since").unwrap();
        // The second launch finds a folder with data and leaves it alone.
        assert_eq!(migrate(&new).unwrap(), None);
        assert_eq!(fs::read_to_string(new.join("settings.json")).unwrap(), "changed since");
    }

    #[test]
    fn nothing_happens_without_an_old_folder() {
        let dir = tempdir().unwrap();
        let (new, _) = support(dir.path());
        assert_eq!(migrate(&new).unwrap(), None);
        assert!(!new.exists());
    }

    #[test]
    fn failed_copy_leaves_an_empty_destination_retryable() {
        let dir = tempdir().unwrap();
        let (new, old) = support(dir.path());
        create_dir_all(&new).unwrap();
        write(&old, "not a directory").unwrap();
        assert!(migrate(&new).is_err());
        assert_eq!(fs::read_dir(new.parent().unwrap()).unwrap().count(), 2);
        fs::remove_file(&old).unwrap();
        create_dir_all(&old).unwrap();
        write(old.join("notes"), "kept").unwrap();
        assert_eq!(migrate(&new).unwrap(), Some(1));
        assert_eq!(fs::read_to_string(new.join("notes")).unwrap(), "kept");
    }
}
