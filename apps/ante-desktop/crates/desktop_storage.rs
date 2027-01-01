//! Storage names shared by Ante Desktop and its native client.
//!
//! Retired names below are existing on-disk identities, never new display names.
//! Open them in place. Renaming an active SQLite file can strand the WAL, and
//! changing an existing agent directory changes its signing account.
#![allow(dead_code)] // Each client uses a different subset of these adapters.

use std::path::{Path, PathBuf};

const DATABASE: &str = "ante.db";
const PREVIOUS_DATABASE: &str = crate::desktop_compatibility::DATABASE;
const BUNDLE: &str = "xyz.roguelitelabs.ante-desktop";
const PREVIOUS_BUNDLE: &str = crate::desktop_compatibility::ORIGINAL_BUNDLE;
pub const PREVIOUS_MOBILE_SERVICE: &str = crate::desktop_compatibility::MOBILE_SERVICE;
pub const PREVIOUS_ROSTER: &str = crate::desktop_compatibility::ROSTER_KEY;
pub const PREVIOUS_COMMANDS: [&str; 2] = [crate::desktop_compatibility::SHORT_COMMAND, crate::desktop_compatibility::ORIGINAL_APP];
pub const PREVIOUS_OPERATOR: &str = crate::desktop_compatibility::ORIGINAL_APP;
pub const PREVIOUS_HABIT: &str = crate::desktop_compatibility::HABIT;
pub const PREVIOUS_COMPLETION: &str = crate::desktop_compatibility::COMPLETION;
pub const PREVIOUS_CARD: &str = crate::desktop_compatibility::CARD;
pub const PREVIOUS_SPAWNED: &str = crate::desktop_compatibility::SPAWNED;
pub const PREVIOUS_DELIVERY: &str = crate::desktop_compatibility::DELIVERY_PREFIX;
pub const PREVIOUS_CODEX_PREFIX: &str = crate::desktop_compatibility::CODEX_PREFIX;
pub const CHECKPOINT_REFS: &str = crate::desktop_compatibility::CHECKPOINT_REFS;
pub const MOBILE_SESSION_PREFIX: &str = crate::desktop_compatibility::MOBILE_SESSION_PREFIX;
pub const PREVIOUS_WEB_PREFIX: &str = crate::desktop_compatibility::ORIGINAL_APP;
pub const WEB_PREFERENCES_QUERY: &str =
    crate::desktop_compatibility::WEB_PREFERENCES_SQL;

fn present(path: &Path) -> bool {
    match path.symlink_metadata() {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

fn has_database(data: &Path, name: &str) -> bool {
    ["", "-wal", "-shm", "-journal"]
        .iter()
        .any(|suffix| present(&data.join(format!("{name}{suffix}"))))
}

pub fn database(data: &Path) -> PathBuf {
    if has_database(data, PREVIOUS_DATABASE) {
        data.join(PREVIOUS_DATABASE)
    } else {
        data.join(DATABASE)
    }
}

pub fn database_prefix(name: &str) -> Option<&'static str> {
    [DATABASE, PREVIOUS_DATABASE]
        .into_iter()
        .find(|prefix| name.starts_with(*prefix))
}

pub fn installed_database(base: &Path) -> PathBuf {
    let current = base.join(BUNDLE);
    let previous = base.join(PREVIOUS_BUNDLE);
    if !has_database(&current, DATABASE)
        && !has_database(&current, PREVIOUS_DATABASE)
        && (has_database(&previous, DATABASE) || has_database(&previous, PREVIOUS_DATABASE))
    {
        return database(&previous);
    }
    database(&current)
}

pub fn webview(base: &Path) -> PathBuf {
    let current = base.join(BUNDLE);
    if !present(&current) && present(&base.join(PREVIOUS_BUNDLE)) {
        return base.join(PREVIOUS_BUNDLE);
    }
    current
}

fn metadata_dir(home: &Path, previous: &str, current: &str) -> PathBuf {
    if present(&home.join(previous)) {
        home.join(previous)
    } else {
        home.join(current)
    }
}

pub fn codex_migrations(home: &Path) -> PathBuf {
    metadata_dir(home, crate::desktop_compatibility::CODEX_MIGRATIONS, ".ante-migrations")
}

pub fn codex_snapshots(home: &Path) -> PathBuf {
    metadata_dir(home, crate::desktop_compatibility::CODEX_SNAPSHOTS, ".ante-agent-state")
}

pub fn agents(data: &Path) -> PathBuf {
    let previous = data.join(crate::desktop_compatibility::AGENTS);
    if present(&previous) {
        previous
    } else {
        data.join("antes")
    }
}

pub fn codex(data: &Path) -> PathBuf {
    let previous = data.join(crate::desktop_compatibility::CODEX_HOME);
    if present(&previous) {
        previous
    } else {
        data.join("codex-antes")
    }
}

/// File names are derived from the full ID. Keep the same input across upgrades.
pub fn background_id(project: &str) -> std::borrow::Cow<'_, str> {
    match project.strip_prefix("ante:") {
        Some(id) => format!("{}{id}", crate::desktop_compatibility::PHONE_PREFIX).into(),
        None => project.into(),
    }
}

pub fn normalize_preferences(values: &mut std::collections::BTreeMap<String, String>) {
    // A missing setting after the UI's completed migration is an intentional
    // deletion. Never revive that value from the older rollback copy.
    let upgraded = values.contains_key("ante-desktop.profileKeys.v1");
    let old = values
        .keys()
        .filter(|key| key.starts_with(PREVIOUS_WEB_PREFIX))
        .cloned()
        .collect::<Vec<_>>();
    for key in old {
        let Some(value) = values.remove(&key) else { continue };
        if upgraded {
            continue;
        }
        let suffix = &key[PREVIOUS_WEB_PREFIX.len()..];
        let suffix = match suffix {
            crate::desktop_compatibility::ROSTER_SUFFIX => ":ante-roster",
            crate::desktop_compatibility::AGENTS_SUFFIX => ":antes",
            crate::desktop_compatibility::OPEN_AGENT_SUFFIX => ":open-ante",
            crate::desktop_compatibility::AGENTS_ENABLED_SUFFIX => ".antesEnabled",
            crate::desktop_compatibility::RAIL_PINNED_SUFFIX => ".railAntesPinned",
            crate::desktop_compatibility::MENU_ICON_SUFFIX => ".anteMenuBarIcon",
            other => other,
        };
        values.entry(format!("ante-desktop{suffix}")).or_insert(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_profiles_use_current_names() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        assert_eq!(database(data), data.join("ante.db"));
        assert_eq!(agents(data), data.join("antes"));
        assert_eq!(codex(data), data.join("codex-antes"));
    }

    #[test]
    fn existing_profiles_open_their_original_database_and_directories_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let db = data.join(PREVIOUS_DATABASE);
        let roster = data.join(crate::desktop_compatibility::AGENTS);
        let provider = data.join(crate::desktop_compatibility::CODEX_HOME);
        std::fs::File::create(&db).unwrap();
        std::fs::create_dir(&roster).unwrap();
        std::fs::create_dir(&provider).unwrap();

        assert_eq!(database(data), db);
        assert_eq!(agents(data), roster);
        assert_eq!(codex(data), provider);
        assert!(!data.join(DATABASE).exists());
        assert!(!data.join("antes").exists());
        assert!(!data.join("codex-antes").exists());
    }

    #[test]
    fn database_sidecar_alone_preserves_the_previous_path() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        for suffix in ["-wal", "-shm", "-journal"] {
            let path = data.join(format!("{PREVIOUS_DATABASE}{suffix}"));
            std::fs::File::create(&path).unwrap();
            assert_eq!(database(data), data.join(PREVIOUS_DATABASE));
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn sidecars_are_recognized_as_existing_storage() {
        assert_eq!(database_prefix("ante.db-wal"), Some(DATABASE));
        assert_eq!(database_prefix(crate::desktop_compatibility::TEST_SHARED_MEMORY), Some(PREVIOUS_DATABASE));
        assert_eq!(database_prefix("not-a-database"), None);
    }

    #[test]
    fn saved_background_ids_remain_stable() {
        assert_eq!(background_id("ante:42"), crate::desktop_compatibility::TEST_BACKGROUND_ID);
        assert_eq!(background_id("/example"), "/example");
    }

    #[test]
    fn removed_preference_does_not_come_back() {
        let mut prefs = std::collections::BTreeMap::from([
            (crate::desktop_compatibility::TEST_THEME.to_string(), "old".to_string()),
            ("ante-desktop.profileKeys.v1".to_string(), "1".to_string()),
        ]);
        normalize_preferences(&mut prefs);
        assert_eq!(prefs.len(), 1);
        assert!(!prefs.contains_key("ante-desktop.theme"));
    }

    #[test]
    fn current_preferences_win_over_old_values() {
        let mut prefs = std::collections::BTreeMap::from([
            (crate::desktop_compatibility::TEST_THEME.to_string(), "old".to_string()),
            ("ante-desktop.theme".to_string(), "new".to_string()),
            (crate::desktop_compatibility::ROSTER_PREF.to_string(), "roster".to_string()),
        ]);
        normalize_preferences(&mut prefs);
        assert_eq!(prefs.len(), 2);
        assert_eq!(prefs["ante-desktop.theme"], "new");
        assert_eq!(prefs["ante-desktop:ante-roster"], "roster");
    }
}
