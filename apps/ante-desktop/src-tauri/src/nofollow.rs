//! Reads a project's files for somebody who may see the project only: a paired phone, or an agent in the phone sandbox.
//! Such a turn can put a link to any file into the project, and can swap a file for a link between a look and a read.
//! So every folder on the way is opened from the one above it, a link is never followed, and what is read is the file
//! that was looked at. A FIFO or a device is not waited for.

use std::fs::File;
use std::io;
use std::path::{Component, Path, PathBuf};

pub(crate) enum Found {
    /// Not there. As for git, neither is what lies behind a linked folder.
    Nothing,
    /// A link, with the path in it.
    Link(Vec<u8>),
    File(File),
    /// A folder, a FIFO, a socket or a device.
    Other,
}

/// What `relative` is in `root`. `root` itself may be reached through links, since the person chose it, but not through one
/// that a phone turn can have made.
pub(crate) fn find(root: &Path, relative: &Path) -> io::Result<Found> {
    let names = names_of(relative)?;
    from_anchor(root, |anchor, way| imp::find(anchor, &[way, &names].concat()))
}

/// The folder where such a turn can change nothing, and the names from there to `root`.
fn from_anchor<T>(root: &Path, read: impl FnOnce(&Path, &[&std::ffi::OsStr]) -> io::Result<T>) -> io::Result<T> {
    let places = crate::phone_places::Places::now();
    let real = places.real(root).map_err(io::Error::other)?.ok_or(io::ErrorKind::NotFound)?;
    let anchor = places.anchor(&real);
    let way = names_of(real.strip_prefix(anchor).map_err(io::Error::other)?)?;
    read(anchor, &way)
}

/// As `find`, but a folder on the way may be a link to one in the project. `Other` where it leads out.
pub(crate) fn find_below(root: &Path, relative: &str) -> io::Result<Found> {
    match settle(root, relative)? {
        Some((root, relative)) => find(&root, &relative),
        None => Ok(Found::Other),
    }
}

/// The real root, and the way from there with links among the folders resolved; the last name is left as it is. None
/// where that leads out of the project.
pub(crate) fn settle(root: &Path, relative: &str) -> io::Result<Option<(PathBuf, PathBuf)>> {
    names_of(Path::new(relative))?;
    let root = crate::phone_places::Places::now().real(root).map_err(io::Error::other)?.ok_or(io::ErrorKind::NotFound)?;
    let path = root.join(relative);
    let mut existing = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    while std::fs::symlink_metadata(existing).is_err() {
        existing = existing.parent().ok_or(io::ErrorKind::InvalidInput)?;
    }
    // A folder that is a link to nowhere: what is written there would make its target.
    let Ok(real) = std::fs::canonicalize(existing) else { return Ok(None) };
    let rest = path.strip_prefix(existing).map_err(io::Error::other)?;
    Ok(real.strip_prefix(&root).ok().map(|inside| (root.clone(), inside.join(rest))))
}

/// The names in the folder `relative` of `root`, and whether each is a folder. A link is none.
pub(crate) fn list(root: &Path, relative: &Path) -> io::Result<Vec<(std::ffi::OsString, bool)>> {
    let names = names_of(relative)?;
    from_anchor(root, |anchor, way| imp::list(anchor, &[way, &names].concat()))
}

/// Opens a file by its last name without following a link there, and without waiting for a FIFO.
pub(crate) fn open(path: &Path) -> io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    options.open(path)
}

fn names_of(relative: &Path) -> io::Result<Vec<&std::ffi::OsStr>> {
    relative
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .map(|part| match part {
            Component::Normal(name) => Ok(name),
            _ => Err(io::ErrorKind::InvalidInput.into()),
        })
        .collect()
}

#[cfg(unix)]
mod imp {
    use super::Found;
    use std::ffi::{CStr, CString, OsStr, OsString};
    use std::fs::File;
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Path;

    fn open_at(dir: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
        let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | flags;
        // SAFETY: `dir` is open for the call and `name` ends with NUL.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a new descriptor that nobody else has.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn text(name: &OsStr) -> io::Result<CString> {
        CString::new(name.as_bytes()).map_err(|_| io::ErrorKind::InvalidInput.into())
    }

    /// None where one of them is missing, a link or no folder.
    fn folder(root: &Path, names: &[&OsStr]) -> io::Result<Option<File>> {
        let mut dir = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(root)?;
        for name in names {
            dir = match open_at(&dir, &text(name)?, libc::O_DIRECTORY) {
                Ok(next) => next,
                Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP)) => return Ok(None),
                Err(e) => return Err(e),
            };
        }
        Ok(Some(dir))
    }

    pub(super) fn find(root: &Path, names: &[&OsStr]) -> io::Result<Found> {
        let Some((last, folders)) = names.split_last() else { return Ok(Found::Other) };
        let Some(dir) = folder(root, folders)? else { return Ok(Found::Nothing) };
        let name = text(last)?;
        match open_at(&dir, &name, libc::O_NONBLOCK) {
            Ok(file) if file.metadata()?.is_file() => Ok(Found::File(file)),
            Ok(_) => Ok(Found::Other),
            Err(e) => match e.raw_os_error() {
                Some(libc::ENOENT) => Ok(Found::Nothing),
                Some(libc::ELOOP) => link(&dir, &name),
                // A socket, or a device without a driver.
                Some(libc::EOPNOTSUPP | libc::ENXIO | libc::ENODEV) => Ok(Found::Other),
                _ => Err(e),
            },
        }
    }

    fn link(dir: &File, name: &CStr) -> io::Result<Found> {
        let mut target = vec![0u8; libc::PATH_MAX as usize];
        // SAFETY: the buffer is as long as is said.
        let len = unsafe { libc::readlinkat(dir.as_raw_fd(), name.as_ptr(), target.as_mut_ptr().cast(), target.len()) };
        if len < 0 {
            return Err(io::Error::last_os_error());
        }
        target.truncate(len as usize);
        Ok(Found::Link(target))
    }

    pub(super) fn list(root: &Path, names: &[&OsStr]) -> io::Result<Vec<(OsString, bool)>> {
        let dir = folder(root, names)?.ok_or(io::ErrorKind::NotFound)?;
        let fd = dir.try_clone()?.into_raw_fd();
        // SAFETY: the stream owns `fd` from here on, and closes it.
        let stream = unsafe { libc::fdopendir(fd) };
        if stream.is_null() {
            let error = io::Error::last_os_error();
            // SAFETY: not taken over.
            drop(unsafe { File::from_raw_fd(fd) });
            return Err(error);
        }
        let mut found = Vec::new();
        loop {
            // SAFETY: only this function uses the stream, and the entry is copied before the next call.
            let entry = unsafe { libc::readdir(stream) };
            if entry.is_null() {
                break;
            }
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
            if matches!(name.to_bytes(), b"." | b"..") {
                continue;
            }
            let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
            // SAFETY: `dir` is open, and `stat` is read only when it was filled in.
            let is_dir = unsafe {
                libc::fstatat(dir.as_raw_fd(), name.as_ptr(), stat.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) == 0
                    && stat.assume_init().st_mode & libc::S_IFMT == libc::S_IFDIR
            };
            found.push((OsString::from_vec(name.to_bytes().to_vec()), is_dir));
        }
        // SAFETY: opened above, closed once.
        unsafe { libc::closedir(stream) };
        Ok(found)
    }
}

/// Phones are not served here, so a look before the read is enough.
#[cfg(not(unix))]
mod imp {
    use super::Found;
    use std::ffi::{OsStr, OsString};
    use std::io;
    use std::path::{Path, PathBuf};

    fn folder(root: &Path, names: &[&OsStr]) -> Option<PathBuf> {
        let mut dir = root.to_path_buf();
        for name in names {
            dir.push(name);
            if !std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
                return None;
            }
        }
        Some(dir)
    }

    pub(super) fn find(root: &Path, names: &[&OsStr]) -> io::Result<Found> {
        let Some((last, folders)) = names.split_last() else { return Ok(Found::Other) };
        let Some(dir) = folder(root, folders) else { return Ok(Found::Nothing) };
        let path = dir.join(last);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                Ok(Found::Link(std::fs::read_link(&path)?.to_string_lossy().into_owned().into_bytes()))
            }
            Ok(meta) if meta.is_file() => std::fs::File::open(&path).map(Found::File),
            Ok(_) => Ok(Found::Other),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Found::Nothing),
            Err(e) => Err(e),
        }
    }

    pub(super) fn list(root: &Path, names: &[&OsStr]) -> io::Result<Vec<(OsString, bool)>> {
        let dir = folder(root, names).ok_or(io::ErrorKind::NotFound)?;
        Ok(std::fs::read_dir(dir)?
            .flatten()
            .map(|entry| (entry.file_name(), entry.file_type().is_ok_and(|kind| kind.is_dir())))
            .collect())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Read;
    use std::os::unix::fs::symlink;

    fn what(root: &Path, relative: &str) -> String {
        match find(root, Path::new(relative)).unwrap() {
            Found::Nothing => "nothing".into(),
            Found::Link(target) => format!("link {}", String::from_utf8(target).unwrap()),
            Found::File(mut file) => {
                let mut text = String::new();
                file.read_to_string(&mut text).unwrap();
                format!("file {text}")
            }
            Found::Other => "other".into(),
        }
    }

    #[test]
    fn a_link_is_told_and_never_followed() {
        let dir = tempfile::tempdir().unwrap();
        let (root, out) = (dir.path().join("project"), dir.path().join("out"));
        for folder in [root.join("sub"), out.clone()] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(root.join("sub/a"), "mine").unwrap();
        std::fs::write(out.join("a"), "secret").unwrap();
        symlink("../out/a", root.join("away")).unwrap();
        symlink("sub/a", root.join("near")).unwrap();
        symlink("nowhere", root.join("dangling")).unwrap();
        symlink("../out", root.join("dir")).unwrap();
        symlink("sub", root.join("own")).unwrap();
        let fifo = std::ffi::CString::new(root.join("fifo").to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let _socket = std::os::unix::net::UnixListener::bind(root.join("s")).ok();
        for (name, expected) in [
            ("sub/a", "file mine"),
            ("./sub/a", "file mine"),
            ("away", "link ../out/a"),
            ("near", "link sub/a"),
            ("dangling", "link nowhere"),
            ("dir/a", "nothing"),
            ("own/a", "nothing"),
            ("sub/a/below", "nothing"),
            ("missing", "nothing"),
            ("fifo", "other"),
            ("s", "other"),
            ("sub", "other"),
            ("", "other"),
        ] {
            assert_eq!(what(&root, name), expected, "{name}");
        }
        assert!(find(&root, Path::new("../out/a")).is_err() && find(&root, &out.join("a")).is_err());

        // Through a folder's link only while that stays in the project.
        assert!(matches!(find_below(&root, "own/a").unwrap(), Found::File(_)));
        for name in ["dir/a", "dangling/a", "dir/new/a"] {
            assert!(matches!(find_below(&root, name).unwrap(), Found::Other), "{name}");
        }
        assert!(matches!(find_below(&root, "away").unwrap(), Found::Link(_)));
        assert!(matches!(find_below(&root, "new/a").unwrap(), Found::Nothing));

        let mut names = list(&root, Path::new("")).unwrap();
        names.sort();
        names.retain(|(name, _)| name != "s");
        let names: Vec<_> = names.iter().map(|(name, folder)| (name.to_str().unwrap(), *folder)).collect();
        assert_eq!(names, [("away", false), ("dangling", false), ("dir", false), ("fifo", false), ("near", false), ("own", false), ("sub", true)]);
        assert!(list(&root, Path::new("dir")).is_err());
        assert!(open(&root.join("away")).is_err());
    }
}
