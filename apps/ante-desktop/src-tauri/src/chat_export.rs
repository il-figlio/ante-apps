//! Saves a chat as a Markdown file.
//!
//! The web view hands over the text and a name to suggest, never a path: the system's own save
//! dialog, opened here, says where the file goes and asks before one is replaced. Only a workspace
//! window can ask. The whole text is scrubbed here too, whatever the web view left in it.
//!
//! The folder is opened once, without following a link on the way, and everything after that is
//! done inside that folder by name. The text goes to a new file beside the destination, which takes
//! its place in one step, so no half-written file is ever left. A file that the dialog did not ask
//! about (it appeared, or was swapped, after the answer) is never replaced.

use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const COMMAND: &str = "chat_export_markdown";
const REDACTED: &str = "[redacted]";
/// Well inside the 255 bytes a file name may have.
const MAX_NAME_BYTES: usize = 160;
const CHANGED: &str = "The file changed while the chat was being saved, so it was not replaced. Export the chat again.";

#[derive(Debug, Clone, Serialize)]
pub struct ExportResult {
    pub path: String,
    pub bytes: u64,
}

/// `None` when the person closes the dialog.
#[tauri::command]
pub async fn chat_export_markdown(
    app: AppHandle,
    window: WebviewWindow,
    suggested_name: String,
    markdown: String,
) -> Result<Option<ExportResult>, String> {
    if !may_export(window.label()) {
        return Err("Export a chat from an Ante Desktop window.".into());
    }
    let home = crate::dirs_home().map(PathBuf::from);
    let name = file_name(&suggested_name, home.as_deref());
    let dialog = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Export as Markdown")
        .add_filter("Markdown", &["md"])
        .set_file_name(name);
    // Waiting for the dialog has to happen off the main thread, which shows it.
    tauri::async_runtime::spawn_blocking(move || {
        let Some(picked) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let dest = picked.into_path().map_err(|e| e.to_string())?;
        let dest = dest
            .to_str()
            .ok_or("Choose a file name without unusual characters.")?;
        write_export(dest, &markdown, home.as_deref()).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Not the quick composer or a floating chat, and no page or plugin panel inside a window.
fn may_export(label: &str) -> bool {
    crate::window::is_workspace_window(label)
        && crate::plugins::invoke_allowed(label, None, COMMAND)
}

fn write_export(dest: &str, text: &str, home: Option<&Path>) -> Result<ExportResult, String> {
    // Before the text is prepared, so as close as can be to the dialog's answer.
    let target = Target::check(dest, home)?;
    let bytes = target.write(&scrub(text, home))?;
    crate::app_log::info("chat.export", serde_json::json!({ "bytes": bytes }));
    Ok(ExportResult {
        path: dest.to_string(),
        bytes,
    })
}

// ---------------------------------------------------------------------------
// The file

/// The file as the dialog left it.
struct Target {
    folder: Folder,
    name: OsString,
    path: PathBuf,
    /// The file there that the person agreed to replace.
    before: Option<FileId>,
}

impl Target {
    fn check(dest: &str, home: Option<&Path>) -> Result<Self, String> {
        let path = crate::diagnostics::checked_dest(dest, home, "chat", "md")?;
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Err("The destination has no folder.".into());
        };
        // The person may choose a folder through a link, though not one that a phone session made.
        let real = crate::phone_places::real_folder(parent)?;
        let private = home.and_then(|home| std::fs::canonicalize(home.join(".ante")).ok());
        if private.is_some_and(|private| real.starts_with(private)) {
            return Err("Choose a destination outside ~/.ante.".into());
        }
        let folder = Folder::open(&real).map_err(|e| failed(parent, e))?;
        let before = match folder.look(name).map_err(|e| failed(&path, e))? {
            Found::Nothing => None,
            Found::File(id) => Some(id),
            Found::Other => return Err(not_a_file(&path)),
        };
        Ok(Self {
            folder,
            name: name.to_owned(),
            before,
            path,
        })
    }

    fn write(&self, text: &str) -> Result<u64, String> {
        let partial = Partial {
            folder: &self.folder,
            name: format!(".ante-chat-{}.partial", uuid::Uuid::new_v4().simple()).into(),
        };
        let mut file = self
            .folder
            .create(&partial.name)
            .map_err(|e| failed(&self.path, e))?;
        file.write_all(text.as_bytes())
            .and_then(|()| file.flush())
            .map_err(|e| failed(&self.path, e))?;
        drop(file);
        let now = self
            .folder
            .look(&self.name)
            .map_err(|e| failed(&self.path, e))?;
        match (&self.before, now) {
            // A rename puts the new file in place of the name, so not even a link that got there
            // in this last moment is followed.
            (Some(before), Found::File(now)) if *before == now => {
                self.folder.replace(&partial.name, &self.name)
            }
            (_, Found::Nothing) => self.folder.place(&partial.name, &self.name),
            _ => return Err(CHANGED.into()),
        }
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => CHANGED.into(),
            _ => failed(&self.path, e),
        })?;
        Ok(text.len() as u64)
    }
}

/// Removed when it goes out of scope. Once it is in place its name is gone, and nothing happens.
struct Partial<'a> {
    folder: &'a Folder,
    name: OsString,
}

impl Drop for Partial<'_> {
    fn drop(&mut self) {
        self.folder.remove(&self.name);
    }
}

fn failed(path: &Path, e: std::io::Error) -> String {
    format!("{}: {e}", path.display())
}

fn not_a_file(path: &Path) -> String {
    format!("{}: exists and is not a regular file", path.display())
}

enum Found {
    Nothing,
    File(FileId),
    /// A link, a folder or a device.
    Other,
}

#[cfg(unix)]
use unix::{FileId, Folder};

#[cfg(unix)]
mod unix {
    use super::Found;
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Path;

    /// Device and file number.
    pub(super) type FileId = (u64, u64);

    /// An open folder. It stays the same one even if its path leads elsewhere later.
    pub(super) struct Folder(File);

    fn text(name: &OsStr) -> io::Result<CString> {
        CString::new(name.as_bytes()).map_err(|_| io::ErrorKind::InvalidInput.into())
    }

    fn done(result: libc::c_int) -> io::Result<()> {
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    impl Folder {
        /// `real` has no links in it. If one was put on the way since, this fails.
        pub(super) fn open(real: &Path) -> io::Result<Self> {
            #[cfg(target_vendor = "apple")]
            let nofollow = libc::O_NOFOLLOW_ANY;
            #[cfg(not(target_vendor = "apple"))]
            let nofollow = libc::O_NOFOLLOW;
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | nofollow)
                .open(real)
                .map(Self)
        }

        // The casts are needed where these types are narrower.
        #[allow(clippy::unnecessary_cast)]
        pub(super) fn look(&self, name: &OsStr) -> io::Result<Found> {
            let name = text(name)?;
            let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
            // SAFETY: the folder is open, `name` ends with NUL and `stat` has room for the answer.
            let result = unsafe {
                libc::fstatat(
                    self.0.as_raw_fd(),
                    name.as_ptr(),
                    stat.as_mut_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            match done(result) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Found::Nothing),
                other => other?,
            }
            // SAFETY: the call succeeded, so it filled `stat`.
            let stat = unsafe { stat.assume_init() };
            if stat.st_mode & libc::S_IFMT == libc::S_IFREG {
                Ok(Found::File((stat.st_dev as u64, stat.st_ino as u64)))
            } else {
                Ok(Found::Other)
            }
        }

        pub(super) fn create(&self, name: &OsStr) -> io::Result<File> {
            let name = text(name)?;
            let flags =
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let mode: libc::c_uint = 0o666;
            // SAFETY: the folder is open and `name` ends with NUL.
            let fd = unsafe { libc::openat(self.0.as_raw_fd(), name.as_ptr(), flags, mode) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: a new descriptor that nobody else has.
            Ok(unsafe { File::from_raw_fd(fd) })
        }

        pub(super) fn replace(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            let (from, to) = (text(from)?, text(to)?);
            let dir = self.0.as_raw_fd();
            // SAFETY: the folder is open and both names end with NUL.
            done(unsafe { libc::renameat(dir, from.as_ptr(), dir, to.as_ptr()) })
        }

        /// As `replace`, and fails with `AlreadyExists` when there is anything at `to`.
        pub(super) fn place(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            match self.place_new(from, to) {
                // Some disks (exFAT, network shares) cannot do this in one step.
                Err(e)
                    if matches!(
                        e.raw_os_error(),
                        Some(libc::ENOTSUP | libc::EINVAL | libc::EPERM)
                    ) =>
                {
                    match self.look(to)? {
                        Found::Nothing => self.replace(from, to),
                        _ => Err(io::ErrorKind::AlreadyExists.into()),
                    }
                }
                other => other,
            }
        }

        #[cfg(target_vendor = "apple")]
        fn place_new(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            let (from, to) = (text(from)?, text(to)?);
            let dir = self.0.as_raw_fd();
            // SAFETY: the folder is open and both names end with NUL.
            done(unsafe {
                libc::renameatx_np(dir, from.as_ptr(), dir, to.as_ptr(), libc::RENAME_EXCL)
            })
        }

        /// A second name for the file; the first is removed as any partial file is.
        #[cfg(not(target_vendor = "apple"))]
        fn place_new(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            let (from, to) = (text(from)?, text(to)?);
            let dir = self.0.as_raw_fd();
            // SAFETY: the folder is open and both names end with NUL.
            done(unsafe { libc::linkat(dir, from.as_ptr(), dir, to.as_ptr(), 0) })
        }

        pub(super) fn remove(&self, name: &OsStr) {
            if let Ok(name) = text(name) {
                // SAFETY: the folder is open and `name` ends with NUL.
                unsafe { libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), 0) };
            }
        }
    }
}

#[cfg(not(unix))]
use elsewhere::{FileId, Folder};

/// Without folder handles in the standard library, by path.
#[cfg(not(unix))]
mod elsewhere {
    use super::Found;
    use std::ffi::OsStr;
    use std::fs::File;
    use std::io;
    use std::path::{Path, PathBuf};

    /// Length and times: what there is to tell one file from another.
    pub(super) type FileId = (
        u64,
        Option<std::time::SystemTime>,
        Option<std::time::SystemTime>,
    );

    pub(super) struct Folder(PathBuf);

    impl Folder {
        pub(super) fn open(real: &Path) -> io::Result<Self> {
            Ok(Self(real.to_path_buf()))
        }

        pub(super) fn look(&self, name: &OsStr) -> io::Result<Found> {
            match std::fs::symlink_metadata(self.0.join(name)) {
                Ok(meta) if meta.is_file() => Ok(Found::File((
                    meta.len(),
                    meta.created().ok(),
                    meta.modified().ok(),
                ))),
                Ok(_) => Ok(Found::Other),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Found::Nothing),
                Err(e) => Err(e),
            }
        }

        pub(super) fn create(&self, name: &OsStr) -> io::Result<File> {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(self.0.join(name))
        }

        pub(super) fn replace(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            std::fs::rename(self.0.join(from), self.0.join(to))
        }

        pub(super) fn place(&self, from: &OsStr, to: &OsStr) -> io::Result<()> {
            std::fs::hard_link(self.0.join(from), self.0.join(to))
        }

        pub(super) fn remove(&self, name: &OsStr) {
            let _ = std::fs::remove_file(self.0.join(name));
        }
    }
}

/// A chat title as a file name: nothing that leads to another folder, hides the file or its
/// ending, or gives away what the text would not.
fn file_name(title: &str, home: Option<&Path>) -> String {
    let title = scrub(title, home);
    let title = title.trim();
    let stem = title.strip_suffix(".md").unwrap_or(title);
    let shown: String = stem
        .chars()
        .filter(|c| {
            !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
        })
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let mut name = String::new();
    for word in shown.split_whitespace() {
        if !name.is_empty() {
            name.push(' ');
        }
        name.push_str(word);
    }
    let mut end = name.len().min(MAX_NAME_BYTES);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    let name = name[..end].trim_matches(|c: char| c == '.' || c == ' ');
    format!("{}.md", if name.is_empty() { "Chat" } else { name })
}

// ---------------------------------------------------------------------------
// Secrets

/// The scrubber of the support bundle, plus what it does not look for because it goes word by word:
/// private keys, and credentials inside a word (`**ghp_…**`, `{"token":"…"}`, `https://me:…@host`).
///
/// The other scrubber comes last: it takes `**Password:**` for a whole secret, and leaves what follows.
fn scrub(text: &str, home: Option<&Path>) -> String {
    crate::diagnostics::scrub(&hide_inside_words(&hide_private_keys(text)), home)
}

fn hide_private_keys(text: &str) -> String {
    const BEGIN: &str = "-----BEGIN ";
    const END: &str = "-----END ";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(BEGIN) {
        let (before, block) = rest.split_at(at);
        out.push_str(before);
        let label = &block[BEGIN.len()..];
        let label = label.find("-----").map_or("", |end| &label[..end]);
        if !label.contains("PRIVATE KEY") || label.contains('\n') {
            out.push_str(BEGIN);
            rest = &block[BEGIN.len()..];
            continue;
        }
        let body = BEGIN.len() + label.len() + "-----".len();
        let next = block[body..].find(BEGIN).map_or(block.len(), |i| body + i);
        let end = match block[body..next].find(END) {
            Some(i) => {
                let label = body + i + END.len();
                block[label..next]
                    .find("-----")
                    .map_or(next, |i| label + i + "-----".len())
            }
            // The end was cut off: every line up to one with words in it.
            None => {
                let mut end = body;
                for line in block[body..next].split_inclusive('\n') {
                    if end > body && (line.trim().is_empty() || line.trim().contains(' ')) {
                        break;
                    }
                    end += line.trim_end_matches('\n').len();
                    if !line.ends_with('\n') {
                        break;
                    }
                    end += 1;
                }
                end
            }
        };
        out.push_str(REDACTED);
        if block[..end].ends_with('\n') {
            out.push('\n');
        }
        rest = &block[end..];
    }
    out.push_str(rest);
    out
}

fn hide_inside_words(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    let mut previous = ' ';
    while let Some(c) = text[at..].chars().next() {
        let rest = &text[at..];
        let secret = if previous.is_alphanumeric() {
            None
        } else {
            credential(rest).map(|len| (0, len))
        }
        .or_else(|| match c {
            ':' => login(rest).or_else(|| named_value(&text[..at], rest)),
            _ => None,
        });
        if let Some((skip, len)) = secret {
            out.push_str(&rest[..skip]);
            out.push_str(REDACTED);
            at += skip + len;
            previous = ']';
            continue;
        }
        out.push(c);
        previous = c;
        at += c.len_utf8();
    }
    out
}

/// Length of the credential that `text` starts with, known by its first letters.
fn credential(text: &str) -> Option<usize> {
    const PREFIXES: &[&str] = &[
        "sk-",
        "ghp_",
        "gho_",
        "ghs_",
        "ghu_",
        "ghr_",
        "github_pat_",
        "xoxa-",
        "xoxb-",
        "xoxp-",
        "xoxr-",
        "xoxs-",
        "glpat-",
        "ya29.",
        "AKIA",
        "ASIA",
        "eyJ",
    ];
    let prefix = PREFIXES.iter().find(|prefix| text.starts_with(**prefix))?;
    let len = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        .unwrap_or(text.len());
    // The full stop of a sentence is not part of it.
    let word = text[..len].trim_end_matches('.');
    let len = word.len();
    let found = match *prefix {
        "AKIA" | "ASIA" => {
            len == 20
                && word
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        }
        "eyJ" => len > 30 && word.matches('.').count() >= 2,
        // `sk-` also starts ordinary names.
        "sk-" => len >= 20 && word.chars().any(|c| c.is_ascii_digit()),
        _ => len >= 16,
    };
    found.then_some(len)
}

/// `://name:password@`: where the name starts, and its length with the password.
fn login(text: &str) -> Option<(usize, usize)> {
    let start = "://".len();
    let rest = text.strip_prefix("://")?;
    let end = rest
        .find(|c: char| {
            c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | '`' | '<' | '>' | ')')
        })
        .unwrap_or(rest.len());
    let len = rest[..end].rfind('@')?;
    let login = &rest[..len];
    let secret = login
        .split_once(':')
        .is_some_and(|(_, password)| !password.is_empty());
    ((secret || len >= 20) && login != REDACTED).then_some((start, len))
}

/// The value after the colon that `after` starts with, when the name in `before` is one of a secret.
fn named_value(before: &str, after: &str) -> Option<(usize, usize)> {
    const NAMES: &[&str] = &[
        "token",
        "secret",
        "password",
        "passwd",
        "authorization",
        "apikey",
        "_key",
        "-key",
    ];
    let mark = |c: char| matches!(c, '"' | '\'' | '`' | '\\' | '*' | '_');
    let before = before.trim_end_matches(mark);
    let start = before
        .char_indices()
        .rev()
        .take_while(|(_, c)| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .last()
        .map(|(i, _)| i)?;
    let name = &before[start..];
    let lower = name.to_ascii_lowercase();
    if !(NAMES.iter().any(|end| lower.ends_with(end)) || name.ends_with("Key")) {
        return None;
    }
    let value = after[1..].trim_start_matches(|c| mark(c) || matches!(c, ' ' | '\t'));
    let skip = after.len() - value.len();
    let quote = after[..skip]
        .chars()
        .rev()
        .find(|c| matches!(c, '"' | '\''));
    let word = |text: &str| {
        text.find(|c: char| match quote {
            Some(quote) => c == quote || matches!(c, '\\' | '\n'),
            None => {
                c.is_whitespace()
                    || matches!(
                        c,
                        '"' | '\'' | '`' | '\\' | '*' | ',' | ';' | ')' | '}' | ']'
                    )
            }
        })
        .unwrap_or(text.len())
    };
    let mut len = word(value);
    if matches!(
        value[..len].to_ascii_lowercase().as_str(),
        "bearer" | "basic"
    ) {
        // The scheme; the secret is the word after it.
        let rest = value[len..].trim_start_matches([' ', '\t']);
        len = value.len() - rest.len() + word(rest);
    }
    let plain = value.starts_with(REDACTED) || value.starts_with("//") || value.starts_with(':');
    (len > 0 && !plain).then_some((skip, len))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct Tmp(PathBuf);

    impl Tmp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "ante-chat-export-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }
        fn at(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn check(path: &Path) -> Result<Target, String> {
        Target::check(path.to_str().unwrap(), None)
    }

    fn save(path: &Path, text: &str) -> Result<ExportResult, String> {
        write_export(path.to_str().unwrap(), text, None)
    }

    #[test]
    fn saves_a_new_file_and_replaces_one_the_person_agreed_to() {
        let t = Tmp::new();
        let path = t.at("Chat.md");
        let saved = save(&path, "# Hello\n").unwrap();
        assert_eq!(
            (saved.path.as_str(), saved.bytes),
            (path.to_str().unwrap(), 8)
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "# Hello\n");
        save(&path, "second").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        assert_eq!(t.names(), ["Chat.md"]);
    }

    #[test]
    fn refuses_a_destination_that_is_not_a_markdown_file_of_its_own() {
        let t = Tmp::new();
        fs::create_dir(t.at("folder.md")).unwrap();
        fs::write(t.at("real.md"), "keep").unwrap();
        symlink(t.at("real.md"), t.at("link.md")).unwrap();
        symlink(t.at("nowhere.md"), t.at("dangling.md")).unwrap();
        for name in [
            "a.txt",
            "a",
            "x/../a.md",
            "missing/a.md",
            "folder.md",
            "link.md",
            "dangling.md",
        ] {
            assert!(save(&t.at(name), "text").is_err(), "{name}");
        }
        assert!(write_export("a.md", "text", None).is_err());
        assert_eq!(fs::read_to_string(t.at("real.md")).unwrap(), "keep");
        assert_eq!(
            t.names(),
            ["dangling.md", "folder.md", "link.md", "real.md"]
        );
    }

    #[test]
    fn a_link_does_not_lead_into_the_ante_folder() {
        let t = Tmp::new();
        fs::create_dir(t.at(".ante")).unwrap();
        symlink(t.at(".ante"), t.at("notes")).unwrap();
        for name in [".ante/a.md", "notes/a.md"] {
            let dest = t.at(name);
            let error = write_export(dest.to_str().unwrap(), "text", Some(&t.0)).unwrap_err();
            assert!(error.contains("outside ~/.ante"), "{name}: {error}");
        }
        assert_eq!(fs::read_dir(t.at(".ante")).unwrap().count(), 0);
    }

    #[test]
    fn a_file_that_was_not_asked_about_is_never_replaced() {
        let t = Tmp::new();
        let path = t.at("Chat.md");
        // Nothing was there, so the system asked nothing.
        let target = check(&path).unwrap();
        fs::write(&path, "appeared").unwrap();
        assert_eq!(target.write("mine").unwrap_err(), CHANGED);
        assert_eq!(fs::read_to_string(&path).unwrap(), "appeared");
        // It asked about another file than the one there now.
        let target = check(&path).unwrap();
        fs::write(t.at("other"), "swapped").unwrap();
        fs::rename(t.at("other"), &path).unwrap();
        assert_eq!(target.write("mine").unwrap_err(), CHANGED);
        assert_eq!(fs::read_to_string(&path).unwrap(), "swapped");
        assert_eq!(t.names(), ["Chat.md"]);
    }

    #[test]
    fn placing_a_new_file_never_replaces_one() {
        let t = Tmp::new();
        let folder = Folder::open(&t.0).unwrap();
        fs::write(t.at("from"), "new").unwrap();
        fs::write(t.at("to"), "old").unwrap();
        let error = folder
            .place(OsStr::new("from"), OsStr::new("to"))
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(t.at("to")).unwrap(), "old");
    }

    #[test]
    fn a_link_put_there_after_the_check_is_not_followed() {
        let t = Tmp::new();
        let path = t.at("Chat.md");
        fs::write(t.at("private"), "keep").unwrap();
        for existed in [false, true] {
            let _ = fs::remove_file(&path);
            if existed {
                fs::write(&path, "old").unwrap();
            }
            let target = check(&path).unwrap();
            let _ = fs::remove_file(&path);
            symlink(t.at("private"), &path).unwrap();
            assert_eq!(target.write("mine").unwrap_err(), CHANGED);
            assert_eq!(fs::read_to_string(t.at("private")).unwrap(), "keep");
            assert_eq!(t.names(), ["Chat.md", "private"]);
        }
        // Even in the last moment, the name is replaced and not what it leads to.
        let folder = Folder::open(&t.0).unwrap();
        fs::write(t.at("from"), "new").unwrap();
        folder
            .replace(OsStr::new("from"), OsStr::new("Chat.md"))
            .unwrap();
        assert_eq!(fs::read_to_string(t.at("private")).unwrap(), "keep");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
    }

    #[test]
    fn a_folder_swapped_after_the_check_does_not_receive_the_file() {
        let t = Tmp::new();
        fs::create_dir(t.at("chosen")).unwrap();
        fs::create_dir(t.at("elsewhere")).unwrap();
        let target = check(&t.at("chosen/Chat.md")).unwrap();
        fs::rename(t.at("chosen"), t.at("moved")).unwrap();
        symlink(t.at("elsewhere"), t.at("chosen")).unwrap();
        target.write("mine").unwrap();
        assert_eq!(fs::read_dir(t.at("elsewhere")).unwrap().count(), 0);
        assert_eq!(fs::read_to_string(t.at("moved/Chat.md")).unwrap(), "mine");
        // Nor is a link followed when the folder is opened.
        assert!(Folder::open(&t.at("chosen")).is_err());
        fs::create_dir(t.at("elsewhere/inner")).unwrap();
        #[cfg(target_vendor = "apple")]
        assert!(Folder::open(&t.at("chosen/inner")).is_err());
    }

    #[test]
    fn a_failed_save_leaves_no_partial_file() {
        let t = Tmp::new();
        let path = t.at("Chat.md");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&t.0, fs::Permissions::from_mode(0o555)).unwrap();
        let writable_anyway = fs::write(t.at("probe"), "x").is_ok();
        let result = save(&path, "new");
        fs::set_permissions(&t.0, fs::Permissions::from_mode(0o755)).unwrap();
        // Root ignores mode bits.
        if !writable_anyway {
            assert!(result.unwrap_err().contains("Chat.md"));
            assert_eq!(fs::read_to_string(&path).unwrap(), "old");
            assert_eq!(t.names(), ["Chat.md"]);
        }
        // Written, and then not put in place: the partial file goes as well.
        let target = check(&path).unwrap();
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(target.write("new").is_err());
        assert_eq!(
            t.names().iter().filter(|n| n.contains("partial")).count(),
            0
        );
    }

    const TOKEN: &str = "ghp_0123456789abcdefABCDEF0123";

    #[test]
    fn secrets_are_hidden_from_the_first_line_to_the_last() {
        let t = Tmp::new();
        let filler = "An ordinary line of the chat.\n".repeat(20_000);
        let text = format!("# {TOKEN}\n{filler}`{TOKEN}`\n{filler}/Users/someone/work {TOKEN}");
        let path = t.at("Chat.md");
        let home = Path::new("/Users/someone");
        write_export(path.to_str().unwrap(), &text, Some(home)).unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        assert!(!saved.contains("ghp_"));
        assert!(!saved.contains("/Users/someone"));
        assert!(saved.starts_with("# [redacted]\n"));
        assert!(saved.ends_with("~/work [redacted]"));
        assert_eq!(
            saved.matches("An ordinary line of the chat.").count(),
            40_000
        );
    }

    #[test]
    fn secrets_inside_a_word_are_hidden() {
        let hidden = "hunter2-value";
        for text in [
            format!("**{TOKEN}**"),
            format!("[{TOKEN}](https://example.com)"),
            format!("https://{TOKEN}@github.com/a/b"),
            format!("x:{TOKEN}"),
            "id AKIAABCDEFGHIJKLMNOP.".to_string(),
            format!("https://me:{hidden}@example.com/a"),
            format!("postgres://me:{hidden}@db/a"),
            format!(r#"{{"name":"a","token":"{hidden}","n":1}}"#),
            format!(r#"{{\"apiKey\":\"{hidden}\"}}"#),
            format!("{{'password': '{hidden} and more'}}"),
            format!("**Password:** {hidden}"),
            format!("**Password**: `{hidden}`"),
            format!("__API_KEY:__ {hidden}"),
            format!("**Authorization:** Bearer {hidden}"),
            format!(r#"-H "Authorization: Bearer {hidden}""#),
            format!("DB_PASSWORD={hidden}"),
            format!("https://example.com/?access_token={hidden}&b=1"),
            format!("Authorization: Bearer {hidden}"),
        ] {
            let out = scrub(&text, None);
            for secret in [TOKEN, hidden, "AKIAABCDEFGHIJKLMNOP", "and more"] {
                assert!(!out.contains(secret), "{text} became {out}");
            }
            assert!(out.contains(REDACTED), "{text} became {out}");
        }
    }

    #[test]
    fn a_private_key_is_hidden_whole_and_the_text_around_it_stays() {
        let key = |end: &str| {
            format!("before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEabc123\nshort==\n{end}after it\n")
        };
        let whole = scrub(&key("-----END RSA PRIVATE KEY-----\n"), None);
        assert_eq!(whole, "before\n[redacted]\nafter it\n");
        assert_eq!(scrub(&key(""), None), "before\n[redacted]\nafter it\n");
        let escaped =
            r#"{"k":"-----BEGIN PRIVATE KEY-----\nMIIEabc\n-----END PRIVATE KEY-----\n"}"#;
        assert!(!scrub(escaped, None).contains("MIIE"));
        let public = "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----";
        assert_eq!(hide_private_keys(public), public);
    }

    #[test]
    fn ordinary_text_is_left_alone() {
        for text in [
            "Exported from Ante Desktop. Words that look like passwords or keys are replaced with [redacted].",
            "See https://example.com:8080/a and git@github.com:a/b.git at 12:30.",
            "ssh://git@github.com/a/b, std::mem::swap(), sk-learn and task-list",
            "Zażółć 你好 👩‍💻 `let x: u8 = 1;`\n\n| a | b |\n|---|---|\n",
        ] {
            assert_eq!(scrub(text, None), text);
        }
    }

    #[test]
    fn the_suggested_name_stays_a_plain_markdown_name() {
        let home = Some(Path::new("/Users/someone"));
        for (title, name) in [
            ("Fix the menu", "Fix the menu.md"),
            ("notes.md", "notes.md"),
            ("../../etc/passwd", "etc passwd.md"),
            (".hidden", "hidden.md"),
            ("a\nb\u{202e}dm.exe: c", "a bdm.exe c.md"),
            ("  ", "Chat.md"),
            ("", "Chat.md"),
            ("/Users/someone/work", "~ work.md"),
        ] {
            assert_eq!(file_name(title, home), name);
        }
        assert!(!file_name(&format!("Use {TOKEN}"), None).contains("ghp_"));
        let long = file_name(&"é".repeat(400), None);
        assert!(long.len() <= MAX_NAME_BYTES + 3 && long.ends_with(".md"));
    }

    #[test]
    fn only_a_workspace_window_can_export() {
        assert!(may_export("main") && may_export("window-2"));
        for label in [
            "quick-composer",
            "quick-composer-git",
            "ante-chat",
            "ante-chat-1",
            "plugin-panel-main-1",
            "preview-1",
        ] {
            assert!(!may_export(label), "{label}");
        }
    }

    /// These commands are for the app's own windows: neither an agent's tools nor a phone has one.
    #[test]
    fn no_agent_tool_or_phone_action_reaches_the_commands() {
        let mut files = vec![
            PathBuf::from("src/control.rs"),
            PathBuf::from("src/control_cli.rs"),
            PathBuf::from("src/mcp_server.rs"),
            PathBuf::from("src/mobile_access.rs"),
        ];
        let mut folders = vec![
            PathBuf::from("src/mobile_access"),
            PathBuf::from("../src/features/agent-app"),
            PathBuf::from("../src/features/mobile"),
        ];
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(root.join(folder)).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else if path
                    .extension()
                    .is_some_and(|e| e == "rs" || e == "ts" || e == "tsx" || e == "json")
                {
                    files.push(path);
                }
            }
        }
        assert!(files.len() > 20);
        for file in files {
            let text = fs::read_to_string(root.join(&file)).unwrap();
            for name in [
                COMMAND,
                "exportChatAsMarkdown",
                "reminder_set_on_reply",
                "reminder_fire_on_reply",
            ] {
                assert!(!text.contains(name), "{name} in {}", file.display());
            }
        }
    }
}
