use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::session_store::{now_millis, validate_id, SessionStore};

pub(crate) const CHANGED: &str = "ante-desktop:reminders-changed";
const OPEN: &str = "ante-desktop:reminder-open";
pub(crate) const NOTIFICATION_PREFIX: &str = "reminder:";
/// Stands in for the time of a reminder that waits for a reply: the largest whole
/// number JavaScript holds exactly, and later than any time `set` accepts.
const ON_REPLY_DUE_AT: i64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    session_id: String,
    due_at: i64,
    fired_at: Option<i64>,
    title: String,
    harness: String,
    cwd: String,
    /// Waits for the chat to reply or need the person, not for a time.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    on_reply: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryPreferences {
    notifications_enabled: bool,
    sound: bool,
    #[serde(default)]
    project_rules: HashMap<String, ProjectDeliveryRule>,
}

#[derive(Clone, Deserialize)]
pub struct ProjectDeliveryRule {
    enabled: bool,
    after: i64,
}

impl DeliveryPreferences {
    fn allows(&self, reminder: &Reminder) -> bool {
        self.notifications_enabled
            && self
                .project_rules
                .get(&reminder.session_id)
                .is_some_and(|rule| rule.enabled && reminder.due_at > rule.after)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReminder {
    session_id: String,
    due_at: i64,
    #[serde(skip)]
    window_label: Option<String>,
}

#[derive(Default)]
pub struct ReminderService {
    preferences: Mutex<Option<DeliveryPreferences>>,
    pending_open: Mutex<Option<OpenReminder>>,
    window_sessions: Mutex<HashMap<String, Vec<String>>>,
}

/// Reply reminders have a table of their own, so an older app on the same database
/// never reads one as a timed reminder.
pub(crate) fn ensure_table(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_reminders (
           session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
           due_at INTEGER NOT NULL CHECK (due_at > 0),
           fired_at INTEGER
         );
         CREATE INDEX IF NOT EXISTS session_reminders_pending
         ON session_reminders (due_at) WHERE fired_at IS NULL;
         CREATE TABLE IF NOT EXISTS session_reply_reminders (
           session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
           created_at INTEGER NOT NULL
         );",
    )
}

/// Timed reminders only, which is what fires and what the menu bar shows.
fn list(conn: &Connection) -> rusqlite::Result<Vec<Reminder>> {
    let mut statement = conn.prepare(
        "SELECT r.session_id, r.due_at, r.fired_at, s.title, s.harness, s.cwd
         FROM session_reminders r JOIN sessions s ON s.id = r.session_id
         ORDER BY r.due_at, r.session_id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(Reminder {
            session_id: row.get(0)?,
            due_at: row.get(1)?,
            fired_at: row.get(2)?,
            title: row.get(3)?,
            harness: row.get(4)?,
            cwd: row.get(5)?,
            on_reply: false,
        })
    })?;
    rows.collect()
}

/// Timed reminders, then those that wait for a reply. An older app can add a timed
/// one beside a waiting one; that chat is listed once, with its time.
fn list_all(conn: &Connection) -> rusqlite::Result<Vec<Reminder>> {
    let mut reminders = list(conn)?;
    let mut statement = conn.prepare(
        "SELECT r.session_id, s.title, s.harness, s.cwd
         FROM session_reply_reminders r JOIN sessions s ON s.id = r.session_id
         WHERE r.session_id NOT IN (SELECT session_id FROM session_reminders)
         ORDER BY r.created_at, r.session_id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(Reminder {
            session_id: row.get(0)?,
            due_at: ON_REPLY_DUE_AT,
            fired_at: None,
            title: row.get(1)?,
            harness: row.get(2)?,
            cwd: row.get(3)?,
            on_reply: true,
        })
    })?;
    for row in rows {
        reminders.push(row?);
    }
    Ok(reminders)
}

fn require_saved(conn: &Connection, id: &str) -> Result<(), String> {
    validate_id(id, "session")?;
    let valid: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions
             WHERE id = ?1 AND has_user_message = 1 AND inbox_ask IS NULL)",
            [id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !valid {
        return Err("This conversation must be saved before adding a reminder.".into());
    }
    Ok(())
}

fn set(conn: &mut Connection, ids: &[String], due_at: i64, now: i64) -> Result<(), String> {
    if due_at <= now || due_at > 8_640_000_000_000_000 {
        return Err("Choose a reminder time in the future.".into());
    }
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    for id in ids {
        require_saved(&tx, id)?;
        tx.execute(
            "INSERT INTO session_reminders (session_id, due_at) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET due_at = excluded.due_at, fired_at = NULL",
            params![id, due_at],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "DELETE FROM session_reply_reminders WHERE session_id = ?1",
            [id],
        )
        .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())
}

/// Replaces a timed reminder, as setting a time replaces one of these.
fn set_on_reply(conn: &mut Connection, ids: &[String], now: i64) -> Result<(), String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    for id in ids {
        require_saved(&tx, id)?;
        tx.execute("DELETE FROM session_reminders WHERE session_id = ?1", [id])
            .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO session_reply_reminders (session_id, created_at) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET created_at = excluded.created_at",
            params![id, now],
        )
        .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())
}

/// What a waiting reminder becomes: an ordinary one that is due now. A time that an
/// older app set meanwhile, and that has not come, is the later choice and stays.
const FIRE: &str = "ON CONFLICT(session_id) DO UPDATE
     SET due_at = excluded.due_at, fired_at = NULL
     WHERE session_reminders.fired_at IS NOT NULL";

/// Every window that sees the reply may call this; only the one that removes the
/// row makes the reminder due.
fn fire_on_reply(conn: &mut Connection, id: &str, now: i64) -> Result<bool, String> {
    validate_id(id, "session")?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let waiting = tx
        .execute(
            "DELETE FROM session_reply_reminders WHERE session_id = ?1",
            [id],
        )
        .map_err(|error| error.to_string())?;
    if waiting == 0 {
        return Ok(false);
    }
    let fired = tx
        .execute(
            &format!("INSERT INTO session_reminders (session_id, due_at) VALUES (?1, ?2) {FIRE}"),
            params![id, now],
        )
        .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(fired > 0)
}

/// For when no agent is left that could reply: each turn ended with the app, or with
/// its last window. Returns whether there were any.
fn fire_all_on_reply(conn: &mut Connection, now: i64) -> rusqlite::Result<bool> {
    let waiting: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_reply_reminders)",
        [],
        |row| row.get(0),
    )?;
    if !waiting {
        return Ok(false);
    }
    let tx = conn.transaction()?;
    // SQLite needs the WHERE to tell this ON CONFLICT from a join.
    tx.execute(
        &format!(
            "INSERT INTO session_reminders (session_id, due_at)
             SELECT session_id, ?1 FROM session_reply_reminders WHERE true {FIRE}"
        ),
        [now],
    )?;
    tx.execute("DELETE FROM session_reply_reminders", [])?;
    tx.commit()?;
    Ok(true)
}

fn clear(
    conn: &mut Connection,
    ids: &[String],
    expected_due_at: Option<i64>,
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    for id in ids {
        validate_id(id, "session")?;
        tx.execute(
            "DELETE FROM session_reminders WHERE session_id = ?1
             AND (?2 IS NULL OR due_at = ?2)",
            params![id, expected_due_at],
        )
        .map_err(|error| error.to_string())?;
        // An old notification carries its own time, so it never clears a waiting one.
        if expected_due_at.is_none_or(|due_at| due_at == ON_REPLY_DUE_AT) {
            tx.execute(
                "DELETE FROM session_reply_reminders WHERE session_id = ?1",
                [id],
            )
            .map_err(|error| error.to_string())?;
        }
    }
    tx.commit().map_err(|error| error.to_string())
}

/// Claim in the database before dispatch, so restarts and multiple windows
/// cannot repeatedly announce the same reminder. Due items remain until handled,
/// including when OS delivery fails or the process exits during dispatch.
fn take_due(
    conn: &mut Connection,
    now: i64,
    is_ready: impl Fn(&Reminder) -> bool,
) -> rusqlite::Result<Vec<Reminder>> {
    let tx = conn.transaction()?;
    let due = list(&tx)?
        .into_iter()
        .filter(|reminder| {
            reminder.due_at <= now && reminder.fired_at.is_none() && is_ready(reminder)
        })
        .collect::<Vec<_>>();
    for reminder in &due {
        tx.execute(
            "UPDATE session_reminders SET fired_at = ?1 WHERE session_id = ?2",
            params![now, reminder.session_id],
        )?;
    }
    tx.commit()?;
    Ok(due)
}

#[tauri::command(async)]
pub fn reminder_list(store: State<'_, SessionStore>) -> Result<Vec<Reminder>, String> {
    let conn = store.lock_conn()?;
    list_all(&conn).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn reminder_set(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_ids: Vec<String>,
    due_at: i64,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    set(&mut conn, &session_ids, due_at, now_millis())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command(async)]
pub fn reminder_set_on_reply(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_ids: Vec<String>,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    set_on_reply(&mut conn, &session_ids, now_millis())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(())
}

/// The chat replied or needs the person. The loop in `init` then notifies.
#[tauri::command(async)]
pub fn reminder_fire_on_reply(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_id: String,
) -> Result<bool, String> {
    let mut conn = store.lock_conn()?;
    let fired = fire_on_reply(&mut conn, &session_id, now_millis())?;
    drop(conn);
    if fired {
        let _ = app.emit(CHANGED, ());
    }
    Ok(fired)
}

#[tauri::command(async)]
pub fn reminder_clear(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_ids: Vec<String>,
    expected_due_at: Option<i64>,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    clear(&mut conn, &session_ids, expected_due_at)?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn reminder_configure(
    service: State<'_, ReminderService>,
    preferences: DeliveryPreferences,
) -> Result<(), String> {
    *service
        .preferences
        .lock()
        .map_err(|error| error.to_string())? = Some(preferences);
    Ok(())
}

#[tauri::command]
pub fn reminder_register_window(
    window: WebviewWindow,
    service: State<'_, ReminderService>,
    session_ids: Vec<String>,
) -> Result<(), String> {
    service
        .window_sessions
        .lock()
        .map_err(|error| error.to_string())?
        .insert(window.label().to_string(), session_ids);
    Ok(())
}

#[tauri::command]
pub fn reminder_open(app: AppHandle, session_id: String, due_at: i64) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    queue_open(&app, session_id, due_at)
}

#[tauri::command]
pub fn reminder_take_open(
    app: AppHandle,
    window: WebviewWindow,
    service: State<'_, ReminderService>,
) -> Result<Option<OpenReminder>, String> {
    let mut pending = service
        .pending_open
        .lock()
        .map_err(|error| error.to_string())?;
    if pending.as_ref().is_some_and(|request| {
        request
            .window_label
            .as_deref()
            .is_none_or(|label| label == window.label() || app.get_webview_window(label).is_none())
    }) {
        return Ok(pending.take());
    }
    Ok(None)
}

/// A notification can outlive its window. Keep the request until the chosen
/// window has mounted and attached its listeners, then let only that window act.
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
pub(crate) fn open_from_notification(app: &AppHandle, identifier: &str) {
    let Some((session_id, due_at)) = identifier.rsplit_once(':') else {
        return;
    };
    let Ok(due_at) = due_at.parse::<i64>() else {
        return;
    };
    if validate_id(session_id, "session").is_err() {
        return;
    }
    let _ = queue_open(app, session_id.to_string(), due_at);
}

fn queue_open(app: &AppHandle, session_id: String, due_at: i64) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let mut windows = handle.webview_windows();
        windows.retain(|label, _| crate::window::is_workspace_window(label));
        let service = handle.state::<ReminderService>();
        let owners = service.window_sessions.lock().ok();
        let owns_session = |window: &&WebviewWindow| {
            owners.as_ref().is_some_and(|owners| {
                owners
                    .get(window.label())
                    .is_some_and(|ids| ids.contains(&session_id))
            })
        };
        let target = windows
            .values()
            .filter(owns_session)
            .find(|window| window.is_focused().unwrap_or(false))
            .or_else(|| {
                windows
                    .values()
                    .filter(owns_session)
                    .min_by_key(|window| window.label())
            })
            .or_else(|| {
                windows
                    .values()
                    .find(|window| window.is_focused().unwrap_or(false))
            })
            .or_else(|| windows.get("main"))
            .or_else(|| windows.values().min_by_key(|window| window.label()));
        let request = OpenReminder {
            session_id,
            due_at,
            window_label: target.map(|window| window.label().to_string()),
        };
        drop(owners);
        if let Ok(mut pending) = service.pending_open.lock() {
            *pending = Some(request);
        }
        if let Some(window) = target {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = window.emit(OPEN, ());
        } else {
            let _ = crate::window::open_new_window(&handle);
        }
    })
    .map_err(|error| error.to_string())
}

/// The soonest reminder that has not fired: `(session title, due epoch ms)`.
/// Read by the menu bar's Next reminder item.
pub(crate) fn next_pending(app: &AppHandle) -> Option<(String, i64)> {
    let store = app.try_state::<SessionStore>()?;
    let conn = store.lock_conn().ok()?;
    list(&conn)
        .ok()?
        .into_iter()
        .filter(|r| r.fired_at.is_none())
        .min_by_key(|r| r.due_at)
        .map(|r| (r.title, r.due_at))
}

fn fire_leftovers(app: &AppHandle) {
    let fired = app
        .state::<SessionStore>()
        .lock_conn()
        .and_then(|mut conn| {
            fire_all_on_reply(&mut conn, now_millis()).map_err(|error| error.to_string())
        });
    match fired {
        Ok(true) => {
            let _ = app.emit(CHANGED, ());
        }
        Ok(false) => {}
        Err(error) => eprintln!("Could not check reply reminders: {error}"),
    }
}

pub(crate) fn init(app: &AppHandle) {
    app.manage(ReminderService::default());
    fire_leftovers(app);
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        // Closing the last window stops every agent, while the app itself can stay open.
        if crate::window::workspace_windows(&app).is_empty() {
            fire_leftovers(&app);
        }
        let preferences = app
            .state::<ReminderService>()
            .preferences
            .lock()
            .ok()
            .and_then(|value| value.clone());
        let Some(preferences) = preferences else {
            continue;
        };
        let store = app.state::<SessionStore>();
        let due = store.lock_conn().and_then(|mut conn| {
            // Resolve project preferences before claiming a reminder, including
            // during launch and immediately after a reminder is scheduled.
            take_due(&mut conn, now_millis(), |reminder| {
                preferences.project_rules.contains_key(&reminder.session_id)
            })
            .map_err(|error| error.to_string())
        });
        let due = match due {
            Ok(due) => due,
            Err(error) => {
                eprintln!("Could not check reminders: {error}");
                continue;
            }
        };
        if due.is_empty() {
            continue;
        }
        let _ = app.emit(CHANGED, ());
        for reminder in due {
            // A prior platform notification may have blocked while preferences
            // changed. Take a fresh snapshot without holding the lock for delivery.
            let preferences = app
                .state::<ReminderService>()
                .preferences
                .lock()
                .ok()
                .and_then(|value| value.clone());
            let Some(preferences) = preferences else {
                continue;
            };
            if !preferences.allows(&reminder) {
                continue;
            }
            // Cancellation or rescheduling may happen while another banner is
            // being delivered. Do not announce a stale snapshot of the queue.
            let current = store.lock_conn().and_then(|conn| conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM session_reminders WHERE session_id = ?1 AND due_at = ?2 AND fired_at IS NOT NULL)",
                params![reminder.session_id, reminder.due_at], |row| row.get::<_, bool>(0),
            ).map_err(|error| error.to_string())).unwrap_or(false);
            if !current {
                continue;
            }
            let identifier = format!(
                "{NOTIFICATION_PREFIX}{}:{}",
                reminder.session_id, reminder.due_at
            );
            let _ = tauri::async_runtime::block_on(crate::notifications::show_notification(
                app.clone(),
                identifier,
                "Ante Desktop".into(),
                reminder.title,
                "Reminder: continue this conversation.".into(),
                preferences.sound,
            ));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed(conn: &Connection, id: &str, cwd: &str) {
        conn.execute(
            "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title,
             created_at, updated_at, has_user_message) VALUES (?1, ?2, 'codex', '',
             'supervised', 'A saved conversation', 1, 1, 1)",
            params![id, cwd],
        )
        .unwrap();
    }

    #[test]
    fn due_reminders_are_claimed_once_across_projects_and_remain_visible() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "first", "/one");
        seed(&conn, "second", "/two");
        set(&mut conn, &["first".into()], 200, 100).unwrap();
        set(&mut conn, &["second".into()], 400, 100).unwrap();
        assert!(take_due(&mut conn, 199, |_| true).unwrap().is_empty());
        let due = take_due(&mut conn, 200, |_| true).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].session_id, "first");
        assert!(take_due(&mut conn, 300, |_| true).unwrap().is_empty());
        assert_eq!(list(&conn).unwrap().len(), 2);
        assert_eq!(take_due(&mut conn, 500, |_| true).unwrap()[0].cwd, "/two");
    }

    #[test]
    fn project_rules_wait_for_resolution_and_suppress_due_reminders_without_replay() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "muted", "/one");
        seed(&conn, "timed", "/two");
        set(&mut conn, &["muted".into(), "timed".into()], 200, 100).unwrap();
        let mut preferences: DeliveryPreferences =
            serde_json::from_str(r#"{"notificationsEnabled":true,"sound":false}"#).unwrap();
        assert!(take_due(&mut conn, 300, |reminder| {
            preferences.project_rules.contains_key(&reminder.session_id)
        })
        .unwrap()
        .is_empty());
        assert!(list(&conn)
            .unwrap()
            .iter()
            .all(|reminder| reminder.fired_at.is_none()));

        preferences.project_rules.insert(
            "muted".into(),
            ProjectDeliveryRule {
                enabled: false,
                after: 0,
            },
        );
        let due = take_due(&mut conn, 300, |reminder| {
            preferences.project_rules.contains_key(&reminder.session_id)
        })
        .unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].session_id, "muted");
        assert!(!preferences.allows(&due[0]));

        preferences.project_rules.insert(
            "timed".into(),
            ProjectDeliveryRule {
                enabled: true,
                after: 200,
            },
        );
        let due = take_due(&mut conn, 300, |reminder| {
            preferences.project_rules.contains_key(&reminder.session_id)
        })
        .unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].session_id, "timed");
        assert!(!preferences.allows(&due[0]));
        assert!(list(&conn)
            .unwrap()
            .iter()
            .all(|reminder| reminder.fired_at.is_some()));

        preferences.project_rules.get_mut("muted").unwrap().enabled = true;
        assert!(take_due(&mut conn, 400, |_| true).unwrap().is_empty());
        set(&mut conn, &["timed".into()], 500, 400).unwrap();
        let due = take_due(&mut conn, 500, |_| true).unwrap();
        assert_eq!(due.len(), 1);
        assert!(preferences.allows(&due[0]));
    }

    #[test]
    fn reschedule_rearms_and_old_notification_cannot_clear_it() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        let ids = ["session".into()];
        set(&mut conn, &ids, 200, 100).unwrap();
        assert_eq!(take_due(&mut conn, 200, |_| true).unwrap().len(), 1);
        set(&mut conn, &ids, 500, 200).unwrap();
        clear(&mut conn, &ids, Some(200)).unwrap();
        let remaining = list(&conn).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].due_at, 500);
        assert!(remaining[0].fired_at.is_none());
        assert_eq!(take_due(&mut conn, 500, |_| true).unwrap().len(), 1);
        clear(&mut conn, &ids, Some(500)).unwrap();
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn cancellation_and_session_deletion_remove_reminders() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "first", "/one");
        seed(&conn, "second", "/two");
        set(&mut conn, &["first".into(), "second".into()], 200, 100).unwrap();
        clear(&mut conn, &["first".into()], None).unwrap();
        conn.execute("DELETE FROM sessions WHERE id = 'second'", [])
            .unwrap();
        assert!(take_due(&mut conn, 300, |_| true).unwrap().is_empty());
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn invalid_batch_and_past_time_do_not_partially_save() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        assert!(set(&mut conn, &["session".into(), "missing".into()], 200, 100).is_err());
        assert!(list(&conn).unwrap().is_empty());
        assert!(set(&mut conn, &["session".into()], 100, 100).is_err());
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn reopening_catches_missed_reminders_without_reannouncing_fired_ones() {
        let path = std::env::temp_dir().join(format!(
            "ante-reminders-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            seed(&conn, "missed", "/one");
            seed(&conn, "fired", "/two");
            set(&mut conn, &["fired".into()], 200, 100).unwrap();
            set(&mut conn, &["missed".into()], 400, 100).unwrap();
            assert_eq!(take_due(&mut conn, 300, |_| true).unwrap().len(), 1);
        }
        {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            let due = take_due(&mut conn, 900, |_| true).unwrap();
            assert_eq!(due.len(), 1);
            assert_eq!(due[0].session_id, "missed");
            assert_eq!(list(&conn).unwrap().len(), 2);
            assert!(take_due(&mut conn, 1000, |_| true).unwrap().is_empty());
        }
        std::fs::remove_dir_all(path).unwrap();
    }

    fn waiting(conn: &Connection) -> Vec<String> {
        list_all(conn)
            .unwrap()
            .into_iter()
            .filter(|reminder| reminder.on_reply)
            .map(|reminder| reminder.session_id)
            .collect()
    }

    /// The statements of 0.17.8, which knows nothing of the second table.
    #[test]
    fn an_older_app_works_on_a_database_with_reply_reminders() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "waiting", "/one");
        seed(&conn, "timed", "/two");
        set_on_reply(&mut conn, &["waiting".into()], 100).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS session_reminders (
               session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
               due_at INTEGER NOT NULL CHECK (due_at > 0),
               fired_at INTEGER
             );
             CREATE INDEX IF NOT EXISTS session_reminders_pending
             ON session_reminders (due_at) WHERE fired_at IS NULL;",
        )
        .unwrap();
        set(&mut conn, &["timed".into()], 200, 100).unwrap();
        // Its list, its due check and the menu bar see the timed one only.
        assert_eq!(list(&conn).unwrap().len(), 1);
        assert_eq!(take_due(&mut conn, i64::MAX, |_| true).unwrap().len(), 1);
        assert_eq!(waiting(&conn), ["waiting"]);

        // It sets a time on the waiting chat without clearing the waiting row.
        conn.execute(
            "INSERT INTO session_reminders (session_id, due_at) VALUES ('waiting', 900)
             ON CONFLICT(session_id) DO UPDATE SET due_at = excluded.due_at, fired_at = NULL",
            [],
        )
        .unwrap();
        assert!(waiting(&conn).is_empty(), "listed twice");
        assert_eq!(list_all(&conn).unwrap().len(), 2);
        // Back in this version, the time that the person chose last still holds.
        assert!(fire_all_on_reply(&mut conn, 500).unwrap());
        let kept = list(&conn).unwrap();
        let kept = kept.iter().find(|r| r.session_id == "waiting").unwrap();
        assert_eq!((kept.due_at, kept.fired_at), (900, None));

        // It deletes chats with foreign keys on, so the new rows go too.
        set_on_reply(&mut conn, &["waiting".into()], 600).unwrap();
        conn.execute("DELETE FROM sessions WHERE id = 'waiting'", [])
            .unwrap();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_reply_reminders", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn a_reply_fires_a_waiting_reminder_once() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        let ids = ["session".into()];
        assert!(!fire_on_reply(&mut conn, "session", 50).unwrap());
        assert!(list(&conn).unwrap().is_empty());

        set_on_reply(&mut conn, &ids, 100).unwrap();
        assert!(take_due(&mut conn, i64::MAX, |_| true).unwrap().is_empty());
        assert!(fire_on_reply(&mut conn, "session", 300).unwrap());
        // A second window saw the same reply.
        assert!(!fire_on_reply(&mut conn, "session", 301).unwrap());
        let due = take_due(&mut conn, 302, |_| true).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].due_at, 300);
        assert!(!fire_on_reply(&mut conn, "session", 303).unwrap());
        assert!(take_due(&mut conn, 400, |_| true).unwrap().is_empty());
        assert_eq!(list_all(&conn).unwrap().len(), 1);
    }

    #[test]
    fn a_failed_fire_keeps_the_reminder_waiting() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        set_on_reply(&mut conn, &["session".into()], 100).unwrap();
        // The table refuses a time of 0 after the waiting row is gone.
        assert!(fire_on_reply(&mut conn, "session", 0).is_err());
        assert_eq!(waiting(&conn), ["session"]);
        assert!(fire_all_on_reply(&mut conn, 0).is_err());
        assert_eq!(waiting(&conn), ["session"]);
    }

    #[test]
    fn a_time_and_a_reply_replace_each_other() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        let ids = ["session".into()];
        set(&mut conn, &ids, 200, 100).unwrap();
        set_on_reply(&mut conn, &ids, 100).unwrap();
        assert!(list(&conn).unwrap().is_empty());
        assert_eq!(waiting(&conn), ["session"]);
        set(&mut conn, &ids, 400, 300).unwrap();
        // Of the table itself: the list leaves a waiting row out when there is a time.
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_reply_reminders", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(rows, 0);
        assert!(!fire_on_reply(&mut conn, "session", 350).unwrap());
        assert_eq!(list_all(&conn).unwrap()[0].due_at, 400);
    }

    #[test]
    fn clearing_removes_a_waiting_reminder_but_an_old_notification_does_not() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        let ids = ["session".into()];
        set_on_reply(&mut conn, &ids, 100).unwrap();
        clear(&mut conn, &ids, Some(200)).unwrap();
        assert_eq!(waiting(&conn), ["session"]);
        clear(&mut conn, &ids, Some(ON_REPLY_DUE_AT)).unwrap();
        assert!(waiting(&conn).is_empty());
        set_on_reply(&mut conn, &ids, 100).unwrap();
        clear(&mut conn, &ids, None).unwrap();
        assert!(waiting(&conn).is_empty());
    }

    #[test]
    fn an_unsaved_chat_in_the_batch_saves_no_reply_reminder() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        set(&mut conn, &["session".into()], 200, 100).unwrap();
        seed(&conn, "unsent", "/one");
        conn.execute(
            "UPDATE sessions SET has_user_message = 0 WHERE id = 'unsent'",
            [],
        )
        .unwrap();
        for unsaved in ["missing", "unsent"] {
            assert!(set_on_reply(&mut conn, &["session".into(), unsaved.into()], 100).is_err());
        }
        assert!(waiting(&conn).is_empty());
        assert_eq!(list(&conn).unwrap().len(), 1);
    }

    #[test]
    fn reminders_left_from_the_last_run_are_due_at_the_next_start() {
        let path = std::env::temp_dir().join(format!(
            "ante-reply-reminders-{}",
            uuid::Uuid::new_v4().simple()
        ));
        {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            seed(&conn, "first", "/one");
            seed(&conn, "second", "/two");
            seed(&conn, "later", "/two");
            set_on_reply(&mut conn, &["first".into(), "second".into()], 100).unwrap();
            set(&mut conn, &["later".into()], 900, 100).unwrap();
        }
        {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            assert!(fire_all_on_reply(&mut conn, 500).unwrap());
            assert!(!fire_all_on_reply(&mut conn, 501).unwrap());
            assert_eq!(take_due(&mut conn, 502, |_| true).unwrap().len(), 2);
            assert!(waiting(&conn).is_empty());
            assert_eq!(list(&conn).unwrap().len(), 3);
        }
        std::fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn the_app_reads_a_waiting_reminder_by_a_number_it_can_hold() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        seed(&conn, "session", "/one");
        seed(&conn, "timed", "/one");
        set(&mut conn, &["timed".into()], 200, 100).unwrap();
        set_on_reply(&mut conn, &["session".into()], 100).unwrap();
        assert!(set(&mut conn, &["session".into()], ON_REPLY_DUE_AT, 100).is_err());
        let sent = serde_json::to_value(list_all(&conn).unwrap()).unwrap();
        assert_eq!(sent[0].get("onReply"), None);
        assert_eq!(sent[1]["onReply"], true);
        assert_eq!(sent[1]["dueAt"], (1_i64 << 53) - 1);
        assert!(sent[1]["firedAt"].is_null());
    }
}
