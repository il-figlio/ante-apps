//! Optional dictation history (off by default; the app only calls this when the owner turned it on).
//!
//! Completed takes that were inserted, as sensitive plaintext with a timestamp and duration, in
//! `<app data>/voice/history.md` (0600). Cancelled takes and audio are never saved. The file is capped; when
//! full, the oldest lines are dropped.
use crate::{storage::Store, VoiceError};
use std::path::Path;

pub const FILE_NAME: &str = "history.md";
pub const MAX_FILE: u64 = 256 * 1024;
const HEADER: &str = "# Ante dictation history\n\nPlaintext. Anyone who can read this file can read what was dictated.\n\n";

fn store(base: &Path) -> Store {
    Store::new(base, VoiceError::History)
}

fn one_line(text: &str) -> String {
    crate::text::clean_draft(text)
}

/// Format one entry. `timestamp` is chosen by the caller (RFC 3339, UTC).
pub fn format_entry(timestamp: &str, seconds: f32, text: &str) -> String {
    format!("- {} ({:.1}s) {}\n", one_line(timestamp), seconds.max(0.0), one_line(text))
}

pub fn append(base: &Path, timestamp: &str, seconds: f32, text: &str) -> Result<(), VoiceError> {
    let clean = one_line(text);
    if clean.is_empty() {
        return Ok(());
    }
    let entry = format_entry(timestamp, seconds, &clean);
    if entry.len() as u64 + HEADER.len() as u64 > MAX_FILE {
        return Err(VoiceError::History);
    }
    let s = store(base);
    match s.read(FILE_NAME, MAX_FILE)? {
        None => s.write(FILE_NAME, format!("{HEADER}{entry}").as_bytes()),
        Some(bytes) if bytes.len() as u64 + entry.len() as u64 <= MAX_FILE => s.append(FILE_NAME, entry.as_bytes(), MAX_FILE),
        Some(bytes) => {
            // Full: drop the oldest entries until the new one fits.
            let text = String::from_utf8(bytes).map_err(|_| VoiceError::History)?;
            let mut lines: Vec<&str> = text.lines().filter(|l| l.starts_with("- ")).collect();
            let size = |ls: &[&str]| HEADER.len() + ls.iter().map(|l| l.len() + 1).sum::<usize>() + entry.len();
            while !lines.is_empty() && size(&lines) as u64 > MAX_FILE {
                lines.remove(0);
            }
            let mut out = String::from(HEADER);
            for l in lines {
                out.push_str(l);
                out.push('\n');
            }
            out.push_str(&entry);
            s.write(FILE_NAME, out.as_bytes())
        }
    }
}

/// The file's text, or an empty string when there is no history.
pub fn read(base: &Path) -> Result<String, VoiceError> {
    match store(base).read(FILE_NAME, MAX_FILE)? {
        None => Ok(String::new()),
        Some(b) => String::from_utf8(b).map_err(|_| VoiceError::History),
    }
}

pub fn clear(base: &Path) -> Result<(), VoiceError> {
    store(base).remove(FILE_NAME)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn appends_one_line_entries_at_0600() {
        let base = tempfile::tempdir().unwrap();
        assert_eq!(read(base.path()).unwrap(), "");
        append(base.path(), "2026-11-12T10:00:00Z", 7.25, "hello\nworld").unwrap();
        append(base.path(), "2026-11-12T10:01:00Z", 1.0, "again").unwrap();
        let text = read(base.path()).unwrap();
        assert!(text.contains("hello world\n"));
        assert!(text.ends_with("- 2026-11-12T10:01:00Z (1.0s) again\n"));
        assert_eq!(store(base.path()).mode_of(FILE_NAME), Some(0o600));
    }

    #[test]
    fn empty_text_is_not_recorded_and_clear_removes_the_file() {
        let base = tempfile::tempdir().unwrap();
        append(base.path(), "t", 1.0, " \n ").unwrap();
        assert_eq!(read(base.path()).unwrap(), "");
        append(base.path(), "t", 1.0, "x").unwrap();
        clear(base.path()).unwrap();
        assert_eq!(read(base.path()).unwrap(), "");
        clear(base.path()).unwrap();
    }

    #[test]
    fn the_oldest_entries_go_first_when_full() {
        let base = tempfile::tempdir().unwrap();
        let big = "w ".repeat(2000);
        for i in 0..120 {
            append(base.path(), &format!("t{i}"), 1.0, &format!("{i} {big}")).unwrap();
        }
        let text = read(base.path()).unwrap();
        assert!(text.len() as u64 <= MAX_FILE);
        assert!(text.contains("- t119 "));
        assert!(!text.contains("- t0 "));
    }
}
