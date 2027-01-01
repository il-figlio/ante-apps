//! Which Ante started each session, kept apart from the transcripts that say so. A session an
//! Ante or its habit run started is Tailscale-only (OPERATOR_LINK_CONTRACT.md), and its id
//! (`app-<launcher>-<request>`) names a habit run that is deleted when it ends, so the owner is
//! recorded when the session is launched and outlives the run, the launch card and the session.
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use tauri::State;

use crate::mobile_access::operator::UNKNOWN_ANTE;
use crate::session_store::{self, SessionStore};

/// An Ante and the conversation it runs in, archived Antes included.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnteConversation {
    pub id: String,
    pub session_id: String,
}

#[derive(Clone, Debug, PartialEq)]
enum Owner {
    /// Started by the user, or by a session that no Ante started.
    Nobody,
    Ante(String),
    /// Started from this Ante conversation, by a version that did not record the Ante.
    Conversation(String),
    /// Its launcher is gone and nothing says what it was: it may have been a habit run.
    Unknown,
}

/// Creates the table and, that one time, reads the launch cards already in the archive.
pub(crate) fn ensure_table(conn: &Connection) -> rusqlite::Result<()> {
    let present: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_owners')",
        [],
        |row| row.get(0),
    )?;
    if present {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    // Both NULL: no Ante started it.
    tx.execute_batch(
        "CREATE TABLE session_owners (
           session_id TEXT PRIMARY KEY,
           ante_id TEXT,
           conversation_id TEXT
         );",
    )?;
    // Paged Ante transcripts, and those not opened since paging, which are still one blob.
    for sql in [
        crate::desktop_compatibility::RESTORE_INDEXED_SQL,
        crate::desktop_compatibility::RESTORE_SESSION_SQL,
    ] {
        let mut statement = tx.prepare(sql)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let conversation: String = row.get(0)?;
            let Ok(json) = serde_json::from_str::<Value>(&row.get::<_, String>(1)?) else { continue };
            let blocks = json.as_array().map_or(std::slice::from_ref(&json), Vec::as_slice);
            let cards = blocks.iter().filter_map(|block| block["anteSpawnedSessions"].as_array().or_else(|| block[crate::desktop_storage::PREVIOUS_SPAWNED].as_array())).flatten();
            for id in cards.filter_map(|card| card["sessionId"].as_str()) {
                // A card is also left by a follow-up to a session someone else started; that
                // launcher, when it is still there, says whose the session is.
                if id.starts_with("app-") && launcher_of(&tx, id, &HashMap::new())?.is_none() {
                    tx.execute(
                        "INSERT OR IGNORE INTO session_owners(session_id, conversation_id) VALUES (?1, ?2)",
                        params![id, conversation],
                    )?;
                }
            }
        }
    }
    tx.commit()
}

fn recorded(conn: &Connection, id: &str) -> rusqlite::Result<Option<Owner>> {
    conn.query_row(
        "SELECT ante_id, conversation_id FROM session_owners WHERE session_id = ?1",
        [id],
        |row| {
            Ok(match (row.get(0)?, row.get(1)?) {
                (Some(ante), _) => Owner::Ante(ante),
                (None, Some(conversation)) => Owner::Conversation(conversation),
                (None, None) => Owner::Nobody,
            })
        },
    )
    .optional()
}

fn record(conn: &Connection, id: &str, owner: &Owner) -> rusqlite::Result<()> {
    let (ante, conversation) = match owner {
        Owner::Nobody => (None, None),
        Owner::Ante(ante) => (Some(ante), None),
        Owner::Conversation(conversation) => (None, Some(conversation)),
        Owner::Unknown => return Ok(()),
    };
    conn.execute(
        "INSERT INTO session_owners(session_id, ante_id, conversation_id) VALUES (?1, ?2, ?3)
         ON CONFLICT(session_id) DO UPDATE SET ante_id = excluded.ante_id, conversation_id = excluded.conversation_id",
        params![id, ante, conversation],
    )?;
    Ok(())
}

/// The known session that started `id`: the longest prefix, since session and request ids both
/// use hyphens (as `launcherOf` in sessionLineage.ts).
fn launcher_of(
    conn: &Connection,
    id: &str,
    antes: &HashMap<String, String>,
) -> rusqlite::Result<Option<String>> {
    let Some(rest) = id.strip_prefix("app-") else { return Ok(None) };
    for (end, _) in rest.rmatch_indices('-') {
        let launcher = &rest[..end];
        let known = antes.contains_key(launcher)
            || conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)
                     OR EXISTS(SELECT 1 FROM session_owners WHERE session_id = ?1)",
                [launcher],
                |row| row.get(0),
            )?;
        if known {
            return Ok(Some(launcher.into()));
        }
    }
    Ok(None)
}

/// `antes`: each Ante's conversation, to its id.
fn owner_of(conn: &Connection, id: &str, antes: &HashMap<String, String>) -> rusqlite::Result<Owner> {
    if let Some(ante) = antes.get(id) {
        return Ok(Owner::Ante(ante.clone()));
    }
    if let Some(owner) = recorded(conn, id)? {
        return Ok(match owner {
            Owner::Conversation(conversation) => match antes.get(&conversation) {
                Some(ante) => Owner::Ante(ante.clone()),
                None => Owner::Conversation(conversation),
            },
            owner => owner,
        });
    }
    if crate::ante_transcript::is_indexed(conn, id)? {
        return Ok(Owner::Conversation(id.into()));
    }
    if !id.starts_with("app-") {
        return Ok(Owner::Nobody);
    }
    match launcher_of(conn, id, antes)? {
        Some(launcher) => owner_of(conn, &launcher, antes),
        None => Ok(Owner::Unknown),
    }
}

pub(crate) fn note_launch(conn: &Connection, id: &str, launcher: &str, ante: Option<String>) -> rusqlite::Result<()> {
    let owner = match ante {
        Some(ante) => Owner::Ante(ante),
        None => owner_of(conn, launcher, &HashMap::new())?,
    };
    record(conn, id, &owner)
}

/// The Ante each of `ids` belongs to; those no Ante started are left out.
pub(crate) fn owners(
    conn: &Connection,
    antes: Vec<AnteConversation>,
    ids: Vec<String>,
) -> rusqlite::Result<HashMap<String, String>> {
    let antes: HashMap<String, String> = antes.into_iter().map(|ante| (ante.session_id, ante.id)).collect();
    let mut found = HashMap::new();
    for id in ids {
        let owner = owner_of(conn, &id, &antes)?;
        // Kept, so it still holds once the launcher is deleted or the Ante's chat is reset.
        if !antes.contains_key(&id) && recorded(conn, &id)?.as_ref() != Some(&owner) {
            record(conn, &id, &owner)?;
        }
        match owner {
            Owner::Nobody => {}
            Owner::Ante(ante) => drop(found.insert(id, ante)),
            Owner::Conversation(_) | Owner::Unknown => drop(found.insert(id, UNKNOWN_ANTE.into())),
        }
    }
    Ok(found)
}

/// Records whose session `session_id` is, before it starts. `ante_id` is the Ante the launcher
/// is, or is a habit run of.
#[tauri::command(async)]
pub fn session_note_launch(
    store: State<'_, SessionStore>,
    session_id: String,
    launcher_id: String,
    ante_id: Option<String>,
) -> Result<(), String> {
    session_store::validate_id(&session_id, "session")?;
    if !session_id.starts_with(&format!("app-{launcher_id}-")) {
        return Err("Session was not started by this launcher".into());
    }
    let conn = store.lock_conn()?;
    note_launch(&conn, &session_id, &launcher_id, ante_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn session_owners(
    store: State<'_, SessionStore>,
    antes: Vec<AnteConversation>,
    session_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let conn = store.lock_conn()?;
    owners(&conn, antes, session_ids).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(conn: &Connection, id: &str) {
        let upsert = serde_json::from_value(json!({
            "id":id, "cwd":"/tmp", "harness":"codex", "model":"m", "modelSettings":{}, "runtimeMode":"default",
            "title":"T", "blocks":[{"id":"u","role":"user","text":"go"}]
        }))
        .unwrap();
        session_store::upsert_session(conn, &upsert).unwrap();
    }
    fn owner(conn: &Connection, id: &str) -> Option<String> {
        let antes = vec![AnteConversation { id: "a1".into(), session_id: "conv".into() }];
        owners(conn, antes, vec![id.into()]).unwrap().remove(id)
    }

    #[test]
    fn a_launch_keeps_its_owner_and_hands_it_to_what_it_starts() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        note_launch(&conn, "app-run-r1", "run", Some("a1".into())).unwrap();
        note_launch(&conn, "app-app-run-r1-r2", "app-run-r1", None).unwrap();
        assert_eq!(owner(&conn, "app-run-r1").as_deref(), Some("a1"));
        assert_eq!(owner(&conn, "app-app-run-r1-r2").as_deref(), Some("a1"));
        // The table is made once: opening the store again keeps what it holds.
        ensure_table(&conn).unwrap();
        assert_eq!(owner(&conn, "app-run-r1").as_deref(), Some("a1"));
    }

    #[test]
    fn what_an_ordinary_session_starts_stays_ordinary_after_that_session_is_deleted() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        // One launched by this version, and one from before that this version has looked at.
        note_launch(&conn, "app-plain-new", "plain", None).unwrap();
        session(&conn, "plain");
        assert_eq!(owner(&conn, "app-plain-old"), None);
        conn.execute("DELETE FROM sessions WHERE id = 'plain'", []).unwrap();
        assert_eq!(owner(&conn, "app-plain-new"), None);
        assert_eq!(owner(&conn, "app-plain-old"), None);
        assert_eq!(owner(&conn, "any-other-session"), None);
        // Its launcher was already gone: it may have been a habit run.
        assert_eq!(owner(&conn, "app-gone-x").as_deref(), Some(UNKNOWN_ANTE));
    }

    #[test]
    fn a_session_started_from_an_antes_chat_keeps_its_owner_after_the_chat_is_reset() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        assert_eq!(owner(&conn, "app-conv-x").as_deref(), Some("a1"));
        let reset = vec![AnteConversation { id: "a1".into(), session_id: "fresh".into() }];
        let found = owners(&conn, reset, vec!["app-conv-x".into()]).unwrap();
        assert_eq!(found["app-conv-x"], "a1");
    }

    #[test]
    fn archived_cards_name_the_owner_but_a_follow_up_to_an_ordinary_session_does_not() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        conn.execute("DROP TABLE session_owners", []).unwrap();
        session(&conn, "plain");
        // A chat not opened since transcripts were paged: still one blob.
        session(&conn, "conv");
        let cards = json!([{"sessionId":"app-run-r1"},{"sessionId":"plain"},{"sessionId":"app-plain-x"}]);
        conn.execute(
            "UPDATE sessions SET blocks_json = ?1 WHERE id = 'conv'",
            [json!([{"id":"h","role":"assistant","text":"Done","anteSpawnedSessions":cards}]).to_string()],
        )
        .unwrap();
        ensure_table(&conn).unwrap();
        assert_eq!(owner(&conn, "app-run-r1").as_deref(), Some("a1"));
        assert_eq!(owner(&conn, "plain"), None);
        assert_eq!(owner(&conn, "app-plain-x"), None);
        // The Ante is not in the roster: still an Ante's, whichever it was.
        conn.execute("UPDATE session_owners SET ante_id = NULL, conversation_id = 'conv' WHERE session_id = 'app-run-r1'", []).unwrap();
        let found = owners(&conn, Vec::new(), vec!["app-run-r1".into()]).unwrap();
        assert_eq!(found["app-run-r1"], UNKNOWN_ANTE);
    }
}
