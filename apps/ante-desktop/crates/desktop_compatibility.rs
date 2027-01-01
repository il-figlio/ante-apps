//! Installed account names, persisted field names and paired-client contracts.
//!
//! The plain UTF-8 table is shared with the storage adapters. These declarations
//! evaluate at compile time. Missing, empty or repeated entries fail the build.
#![allow(dead_code)] // Clients use different subsets of the same table.

const TABLE: &str = include_str!("desktop-compatibility.tsv");

const fn lookup(name: &str) -> &'static str {
    let bytes = TABLE.as_bytes();
    let key = name.as_bytes();
    let mut start = 0;
    let mut found = None;
    while start < bytes.len() {
        let mut end = start;
        while end < bytes.len() && bytes[end] != b'\n' {
            end += 1;
        }
        if start + key.len() < end && bytes[start + key.len()] == b'\t' {
            let mut i = 0;
            while i < key.len() && key[i] == bytes[start + i] {
                i += 1;
            }
            if i == key.len() {
                let first = start + key.len() + 1;
                let last = if bytes[end - 1] == b'\r' { end - 1 } else { end };
                assert!(first < last && found.is_none(), "invalid desktop compatibility entry");
                let (_, rest) = TABLE.split_at(first);
                found = Some(rest.split_at(last - first).0);
            }
        }
        start = end + 1;
    }
    match found {
        Some(value) => value,
        None => panic!("missing desktop compatibility entry"),
    }
}

macro_rules! identifiers {
    ($($key:ident),+ $(,)?) => {
        $(pub const $key: &str = lookup(stringify!($key));)+
    };
}


identifiers! {
    AGENTS,
    AGENTS_ENABLED,
    AGENTS_ENABLED_SUFFIX,
    AGENTS_SUFFIX,
    APP_COMMAND,
    APP_ENDPOINT,
    APP_ENV_PREFIX,
    APP_TOKEN,
    BRANCH_PREFIX,
    BUNDLE_ID,
    CARD,
    CHECKPOINT_LOGS,
    CHECKPOINT_NAMESPACE,
    CHECKPOINT_REFS,
    CODEX_HOME,
    CODEX_MIGRATIONS,
    CODEX_PREFIX,
    CODEX_SNAPSHOTS,
    COMMAND_PREFIX,
    COMPLETION,
    CONTROL_ENDPOINT,
    CONTROL_TOKEN,
    DATABASE,
    DELIVERY_PREFIX,
    DESKTOP_ENV_PREFIX,
    EXECUTABLE,
    HABIT,
    IMPORT_PREFIX,
    LAUNCHER_LABEL,
    LAUNCHER_SUFFIX,
    LINK_SERVICE,
    MENU_ICON,
    MENU_ICON_SUFFIX,
    MOBILE_SERVICE,
    MOBILE_SESSION_PREFIX,
    OPEN_AGENT_SUFFIX,
    OPEN_PREF,
    ORIGINAL_APP,
    ORIGINAL_BUNDLE,
    OWNER_FEED,
    PHONE_CREATE,
    PHONE_DELETE,
    PHONE_DOCUMENT,
    PHONE_FILE,
    PHONE_FILES,
    PHONE_ID,
    PHONE_MESSAGES,
    PHONE_PREFIX,
    PHONE_PROFILE,
    PHONE_RESET,
    PHONE_SAVE_FILE,
    PHONE_SERVICE,
    PHONE_TOOLS,
    PHONE_UPDATE,
    PREFERENCES_SQL,
    PREFS_PREFIX,
    RAIL_PINNED,
    RAIL_PINNED_SUFFIX,
    RESTORE_INDEXED_SQL,
    RESTORE_SESSION_SQL,
    ROSTER_KEY,
    ROSTER_PREF,
    ROSTER_SUFFIX,
    SEARCH_SERVICE,
    SHELL_MARKER,
    SHELL_UNDO_MARKER,
    SHORT_COMMAND,
    SPAWNED,
    SPAWNED_JSON_PATH,
    TEST_ANY_ID,
    TEST_BACKGROUND_ID,
    TEST_CHAT_ID,
    TEST_CHECKPOINT_REF,
    TEST_CHECKPOINT_SHORT_REF,
    TEST_CHIEF_ID,
    TEST_HANDED,
    TEST_OLD_EXECUTABLE,
    TEST_OTHER_ID,
    TEST_OWNER_FEED,
    TEST_OWNER_URL,
    TEST_PREVIOUS_ACCOUNT,
    TEST_PROVIDERS,
    TEST_PROVIDER_DEFAULTS,
    TEST_RAIL_ORDER,
    TEST_REMOVE_MESSAGE,
    TEST_ROSTER_EXTRA,
    TEST_SECRET,
    TEST_SHARED_MEMORY,
    TEST_THEME,
    TEST_UNKNOWN_ID,
    TEST_UPSTREAM_HOST,
    TEST_VOICE_PLIST,
    WEB_PREFERENCES_SQL,
    WINDOWS_EXECUTABLE,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_names_share_one_namespace() {
        assert_eq!(CHECKPOINT_LOGS, format!("logs/{CHECKPOINT_NAMESPACE}"));
        for name in [CHECKPOINT_REFS, TEST_CHECKPOINT_REF, TEST_CHECKPOINT_SHORT_REF] {
            assert!(name.strip_prefix(CHECKPOINT_NAMESPACE).is_some_and(|rest| rest.starts_with('/')), "{name}");
        }
    }
}
