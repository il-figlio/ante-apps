//! Read only the former workspace's preferences. WebKit owns the live destination,
//! including its own origin salt, so the webview writes through localStorage.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

// Never import credentials, approvals, provider executables or pending actions.
const PREFERENCES: &[&str] = &[
    "recentProjects", "archivedProjects", "projectRailOrder", "projectRailPinned",
    "projectLocations", "remote-projects.v2", "sessionFolders", "notesConfig", "notesEnabled",
    "projectGroups", "projectGroupAssignments", "projectSidebarTabs.v1", "projectRailOpen",
    "projectRailWidth", "collapsedProjectRailMode", "sessionSidebarOpen", "sessionSidebarFilters",
    "pinnedSessionsCollapsed", "reminderSessionsCollapsed", "sessionsShowArchived",
    "colorScheme", "themeHue", "themeSaturation", "themeDarkLightness", "accentColor",
    "workspaceTheme", "uiScale", "sidebarOpacity", "sidebarBlur", "sidebarTabOrder",
    "bodyGlass", "insetGlass", "insetLayout", "rightPanelOpen", "rightPanelTab",
    "rightPanelTabOrder", "rightPanelWidth", "sounds", "keybindingOverrides", "maskEmails",
    "transcriptLayout", "tabAnimationsEnabled", "fileViewMode", "fileTabMode", "diffPalette",
    "diffViewer", "changesView", "composerAutocorrect", "favoriteModels", "recentModels",
    crate::desktop_compatibility::AGENTS_ENABLED, crate::desktop_compatibility::RAIL_PINNED, "gridArcadeEnabled", crate::desktop_compatibility::MENU_ICON,
    "anteProviderDefaults.v1",
];

const AGENT_KEYS: [&str; 3] = [crate::desktop_compatibility::ROSTER_PREF, "ante:ante-meta", crate::desktop_compatibility::OPEN_PREF];

pub(crate) fn read(root: &Path) -> Result<Vec<(String, String)>, Box<dyn std::error::Error>> {
    let salt = root.join("salt");
    if !salt.try_exists()? {
        return Ok(Vec::new());
    }
    // WebKit NetworkStorageManager hashes the top and client origins separately.
    // Both must be the packaged app, not an embedded page or a dev server.
    let hash = Sha256::new().chain_update(b"tauri://localhost").chain_update(fs::read(salt)?).finalize();
    let origin = URL_SAFE_NO_PAD.encode(hash);
    let path = root.join(&origin).join(&origin).join("LocalStorage/localstorage.sqlite3");
    if !path.try_exists()? {
        return Ok(Vec::new());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut query = db.prepare(
        crate::desktop_compatibility::PREFERENCES_SQL,
    )?;
    let mut rows = query.query(AGENT_KEYS)?;
    let mut preferences = Vec::new();
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        if !AGENT_KEYS.contains(&key.as_str())
            && !key.strip_prefix(crate::desktop_compatibility::PREFS_PREFIX).is_some_and(|name| PREFERENCES.contains(&name))
        {
            continue;
        }
        // SQLiteStatement::columnBlobAsString stores native char16_t values on macOS.
        let blob: Vec<u8> = row.get(1)?;
        if blob.len() % 2 != 0 {
            continue;
        }
        let units = blob.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect::<Vec<_>>();
        if let Ok(value) = String::from_utf16(&units) {
            preferences.push((key, value));
        }
    }
    Ok(preferences)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_only_desktop_preferences_including_uncheckpointed_unicode() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        assert!(read(root).unwrap().is_empty());
        fs::write(root.join("salt"), b"12345678").unwrap();
        let hash = "Edkhx982HtkZklr58AppSahgEjNB7eADj-fp83p3H-w";
        let dir = root.join(hash).join(hash).join("LocalStorage");
        fs::create_dir_all(&dir).unwrap();
        let db = Connection::open(dir.join("localstorage.sqlite3")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE ItemTable(key TEXT, value BLOB);").unwrap();
        let value = "[\"Café 🐜\"]";
        let bytes: Vec<_> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let allowed = [
            crate::desktop_compatibility::TEST_RAIL_ORDER, crate::desktop_compatibility::ROSTER_PREF, "ante:ante-meta",
            crate::desktop_compatibility::OPEN_PREF, crate::desktop_compatibility::TEST_PROVIDER_DEFAULTS,
        ];
        for key in allowed.into_iter().chain([
            crate::desktop_compatibility::TEST_PROVIDERS, crate::desktop_compatibility::TEST_HANDED, "ante:approvals",
            crate::desktop_compatibility::TEST_ROSTER_EXTRA, crate::desktop_compatibility::TEST_SECRET, "other",
        ]) {
            db.execute("INSERT INTO ItemTable VALUES (?, ?)", rusqlite::params![key, bytes]).unwrap();
        }
        let imported = read(root).unwrap();
        assert_eq!(imported.len(), allowed.len());
        for key in allowed {
            assert!(imported.contains(&(key.into(), value.into())));
        }
        fs::write(root.join("salt"), b"87654321").unwrap();
        assert!(read(root).unwrap().is_empty());
    }
}
