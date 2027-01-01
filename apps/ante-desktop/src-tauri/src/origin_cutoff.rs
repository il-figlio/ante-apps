//! The upgrade cutoff for turn origins (round 5). Round 4 kept it in the
//! WebView's localStorage, where clearing site data re-stamped it to "now" and
//! retroactively tagged every untagged user block as the owner's. It now
//! lives in the app's data folder, written once at the first launch of this
//! version (before any phone can pair), signed with a keychain key, and read
//! by the web through `origin_migration_cutoff`.
//!
//! - Missing or unreadable file, with the keychain marker unset: stamp now,
//!   once, and set the marker.
//! - Missing file with the marker set, a file whose signature fails, or a
//!   keychain that cannot be read: the cutoff is 0, so nothing untagged is
//!   ever promoted to the owner's (fail closed: such a block reads as phone).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const FILE: &str = "origin-migration.json";

#[derive(Serialize, Deserialize)]
struct Stamp {
    cutoff: u64,
    mac: String,
}

/// The keychain marker that records the stamp (keychain_rename carries it across the rename).
pub(crate) fn marker_account(dir: &Path) -> String {
    format!("origin-cutoff-set:{}", dir.display())
}
/// The keychain key that signs the stamp.
pub(crate) fn key_account(dir: &Path) -> String {
    format!("origin-cutoff:{}", dir.display())
}
fn key(dir: &Path) -> Vec<u8> {
    if cfg!(test) {
        return crate::integrity::keychain_key("origin-cutoff");
    }
    static KEY: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    KEY.get_or_init(|| crate::integrity::keychain_key(&key_account(dir))).clone()
}
fn mac(key: &[u8], cutoff: u64) -> String {
    crate::integrity::hex(&crate::integrity::hmac_sha256(key, format!("origin-cutoff:v1:{cutoff}").as_bytes()))
}

/// Stamps the cutoff once. Returns whether it wrote one.
pub fn stamp_in(dir: &Path, now: u64) -> bool {
    use crate::integrity::{marker, set_marker, Marker};
    let path = dir.join(FILE);
    if path.exists() || marker(&marker_account(dir)) != Marker::Unset {
        return false;
    }
    let _ = std::fs::create_dir_all(dir);
    let text = serde_json::to_string(&Stamp { cutoff: now, mac: mac(&key(dir), now) }).unwrap_or_default();
    let temp = dir.join(format!("{FILE}.tmp"));
    if std::fs::write(&temp, text).is_err() || std::fs::rename(&temp, &path).is_err() {
        return false;
    }
    set_marker(&marker_account(dir));
    true
}

/// The stamped cutoff, or 0 when there is none that verifies.
pub fn read_in(dir: &Path) -> u64 {
    let Ok(text) = std::fs::read_to_string(dir.join(FILE)) else {
        return 0;
    };
    let Ok(stamp) = serde_json::from_str::<Stamp>(&text) else {
        return 0;
    };
    if crate::integrity::constant_time_eq(stamp.mac.as_bytes(), mac(&key(dir), stamp.cutoff).as_bytes()) {
        stamp.cutoff
    } else {
        0
    }
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Called once at launch, before the mobile link starts.
pub fn stamp(app: &AppHandle) {
    if let Some(dir) = data_dir(app) {
        stamp_in(&dir, now_ms());
    }
}

#[tauri::command]
pub fn origin_migration_cutoff(app: AppHandle) -> u64 {
    data_dir(&app).map(|dir| read_in(&dir)).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cutoff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_cutoff_is_stamped_once_and_read_back() {
        let dir = temp();
        assert_eq!(read_in(&dir), 0, "nothing stamped yet");
        assert!(stamp_in(&dir, 1_000));
        assert_eq!(read_in(&dir), 1_000);
        // A later launch (or a second call) never moves it.
        assert!(!stamp_in(&dir, 9_000));
        assert_eq!(read_in(&dir), 1_000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_deleted_file_is_not_restamped_and_an_edited_one_does_not_verify() {
        let dir = temp();
        assert!(stamp_in(&dir, 1_000));
        // Deleting it (what clearing the old localStorage did) must not re-stamp to now: the marker is set.
        std::fs::remove_file(dir.join(FILE)).unwrap();
        assert!(!stamp_in(&dir, 9_000));
        assert_eq!(read_in(&dir), 0);
        // An edited cutoff fails its signature.
        let forged = serde_json::to_string(&Stamp { cutoff: 99_999_999, mac: "00".repeat(32) }).unwrap();
        std::fs::write(dir.join(FILE), forged).unwrap();
        assert_eq!(read_in(&dir), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
