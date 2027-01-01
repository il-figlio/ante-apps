//! Background schedule (Milestone F, F-8): reminders and automations fire while
//! no window is open.
//!
//! Design
//! * **The Rust scheduler in the app process is the always-on owner.** The app
//!   keeps running in the menu bar / Dock after its last window closes, but a
//!   destroyed window takes its JS timers with it, so the old 30 s webview
//!   pollers stopped. A thread here ticks every [`TICK`].
//! * **Item reminders** (notes, to-dos, tickets) are fully handled in Rust: due
//!   rows are claimed in SQLite (`reminded_at`, compare-and-set on `remind_at`)
//!   *before* the native notification, so a crash never re-announces. The
//!   webview only listens for [`REMINDERS_FIRED`] to refresh Notes.
//! * **Automations** need a webview to start sessions and the next-occurrence
//!   maths (local time, DST) lives in TypeScript, so Rust does not claim them.
//!   When one is due it wakes the webview: [`SCHEDULE_WAKE`] to every
//!   workspace window, or, if none exists, one hidden window is opened so the
//!   existing claim path runs. The DB claim (`automations_claim_due`) stays the
//!   single source of truth, so a wake can never double-fire a run.
//! * **Single owner lock** (`schedule-owner.json` in the app data dir: pid,
//!   role, heartbeat). Only the lock holder fires. The LaunchAgent
//!   (`launch-agent`) never fires anything itself: while no live owner holds
//!   the lock and something is due, it relaunches the app hidden (`open -g -j`),
//!   at most once per [`AGENT_RELAUNCH`]. The app then takes the lock and fires.
//!   The lock is advisory; the DB claims are what prevent a double fire.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::items::{due_items, mark_reminded, Item};
use crate::session_store::{now_millis, SessionStore};

pub(crate) const REMINDERS_FIRED: &str = "ante-desktop:item-reminders-fired";
pub(crate) const SCHEDULE_WAKE: &str = "ante-desktop:schedule-wake";
pub(crate) const LOCK_FILE: &str = "schedule-owner.json";

const TICK: Duration = Duration::from_secs(15);
/// A lock whose heartbeat is older than this is up for grabs even if its pid
/// still exists (a hung or recycled process).
pub(crate) const LOCK_STALE_MS: i64 = 90_000;
/// Wait this long at launch for the webview to report the sound preference.
const CONFIG_WAIT: Duration = Duration::from_secs(20);
/// Re-send the wake at most this often while an automation stays due.
const WAKE_THROTTLE: Duration = Duration::from_secs(60);
pub(crate) const AGENT_RELAUNCH: Duration = Duration::from_secs(300);
const MAX_INDIVIDUAL: usize = 3;

// ---------------------------------------------------------------------------
// Single-owner lock
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct LockRecord {
    pub pid: u32,
    pub role: String,
    pub heartbeat: i64,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Acquire {
    /// This process owns the schedule (newly taken or refreshed).
    Owner,
    /// Someone else live owns it.
    Held(LockRecord),
}

pub(crate) fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks existence.
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

fn read_lock(path: &Path) -> Option<LockRecord> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

pub(crate) fn lock_is_live(
    record: &LockRecord,
    now: i64,
    alive: &impl Fn(u32) -> bool,
) -> bool {
    now.saturating_sub(record.heartbeat) <= LOCK_STALE_MS && alive(record.pid)
}

/// The live owner, if any. The agent uses this to decide whether to relaunch.
pub(crate) fn live_owner(
    path: &Path,
    now: i64,
    alive: &impl Fn(u32) -> bool,
) -> Option<LockRecord> {
    read_lock(path).filter(|record| lock_is_live(record, now, alive))
}

/// Takes or refreshes the lock. Publishing is an atomic exclusive hard link of
/// a fully written temp file, so a reader never sees a half-written record and
/// two takers cannot both create it.
pub(crate) fn acquire(
    path: &Path,
    role: &str,
    pid: u32,
    now: i64,
    alive: &impl Fn(u32) -> bool,
) -> Acquire {
    let record = LockRecord { pid, role: role.to_string(), heartbeat: now };
    if let Some(existing) = read_lock(path) {
        if existing.pid == pid {
            return if write_atomic(path, &record) { Acquire::Owner } else { Acquire::Held(existing) };
        }
        if lock_is_live(&existing, now, alive) {
            return Acquire::Held(existing);
        }
        // Stale or dead owner: re-read to narrow the race with another taker.
        if read_lock(path).as_ref() == Some(&existing) {
            let _ = fs::remove_file(path);
        }
    } else if path.exists() {
        // Unreadable record (corrupt): treat as stale.
        let _ = fs::remove_file(path);
    }
    match publish_exclusive(path, &record) {
        true => Acquire::Owner,
        false => match read_lock(path) {
            Some(other) if other.pid == pid => Acquire::Owner,
            Some(other) => Acquire::Held(other),
            None => Acquire::Held(LockRecord { pid: 0, role: "unknown".into(), heartbeat: now }),
        },
    }
}

fn temp_path(path: &Path) -> PathBuf {
    path.with_extension(format!("tmp-{}", std::process::id()))
}

fn write_atomic(path: &Path, record: &LockRecord) -> bool {
    let tmp = temp_path(path);
    let Ok(bytes) = serde_json::to_vec(record) else { return false };
    fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, path).is_ok()
}

fn publish_exclusive(path: &Path, record: &LockRecord) -> bool {
    let tmp = temp_path(path);
    let Ok(bytes) = serde_json::to_vec(record) else { return false };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::write(&tmp, bytes).is_err() {
        return false;
    }
    let linked = fs::hard_link(&tmp, path).is_ok();
    let _ = fs::remove_file(&tmp);
    linked
}

/// Releases the lock only if this pid holds it.
pub(crate) fn release(path: &Path, pid: u32) {
    if read_lock(path).is_some_and(|record| record.pid == pid) {
        let _ = fs::remove_file(path);
    }
}

// ---------------------------------------------------------------------------
// Due selection
// ---------------------------------------------------------------------------

/// Claims every due item reminder in the database and returns the ones this
/// call claimed. A reminder snoozed meanwhile fails the compare-and-set and is
/// left armed; a second caller (another process) claims nothing.
pub(crate) fn claim_due_reminders(conn: &Connection, now: i64) -> rusqlite::Result<Vec<Item>> {
    let mut claimed = Vec::new();
    for item in due_items(conn, now)? {
        let Some(remind_at) = item.remind_at else { continue };
        if mark_reminded(conn, &item.note.id, now, remind_at)? {
            claimed.push(item);
        }
    }
    Ok(claimed)
}

#[derive(Debug, Default, PartialEq, Eq, Clone, Copy)]
pub(crate) struct Wake {
    pub reminders: bool,
    pub automations: bool,
    /// A trusted, enabled plugin has a schedule due.
    pub plugins: bool,
}

impl Wake {
    pub fn any(self) -> bool {
        self.reminders || self.automations || self.plugins
    }
}

/// What is due right now, without claiming anything (safe on a read-only
/// connection, used by the LaunchAgent).
pub(crate) fn pending_work(conn: &Connection, now: i64) -> Wake {
    Wake {
        reminders: due_items(conn, now).map(|items| !items.is_empty()).unwrap_or(false),
        automations: crate::automations::has_due_time_automation(conn, now).unwrap_or(false),
        plugins: false,
    }
}

/// `(notification id, subtitle, body)` for a batch: the first few individually,
/// the rest summarized, as the old webview poller did.
pub(crate) fn notification_messages(items: &[Item]) -> Vec<(String, String, String)> {
    let mut out: Vec<(String, String, String)> = items
        .iter()
        .take(MAX_INDIVIDUAL)
        .map(|item| {
            let kind = match item.kind.as_str() {
                "ticket" => "Ticket",
                "todo" => "To-do",
                _ => "Note",
            };
            (
                format!("item-{}", item.note.id),
                format!("{kind} reminder"),
                item.note.title.clone(),
            )
        })
        .collect();
    if items.len() > MAX_INDIVIDUAL {
        out.push((
            format!("item-{}", items[MAX_INDIVIDUAL].note.id),
            "Reminders".into(),
            format!("{} more reminders are due", items.len() - MAX_INDIVIDUAL),
        ));
    }
    out
}

/// Should the scheduler send/open a wake for due automations now?
pub(crate) fn wake_due(last: Option<Instant>, now: Instant) -> bool {
    last.is_none_or(|at| now.duration_since(at) >= WAKE_THROTTLE)
}

/// May the agent relaunch the app now?
pub(crate) fn relaunch_due(last: Option<Instant>, now: Instant) -> bool {
    last.is_none_or(|at| now.duration_since(at) >= AGENT_RELAUNCH)
}

// ---------------------------------------------------------------------------
// App-process scheduler
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct ScheduleService {
    /// Sound preference reported by the webview (it lives in localStorage).
    sound: Mutex<Option<bool>>,
}

/// The webview reports the notification-sound preference at boot and on change.
#[tauri::command]
pub fn schedule_configure(service: State<'_, ScheduleService>, sound: bool) {
    if let Ok(mut slot) = service.sound.lock() {
        *slot = Some(sound);
    }
}

/// The notification-sound preference the webview reported (default on).
pub(crate) fn sound_preference(app: &AppHandle) -> bool {
    app.try_state::<ScheduleService>()
        .and_then(|service| service.sound.lock().ok().and_then(|s| *s))
        .unwrap_or(true)
}

pub(crate) fn lock_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(LOCK_FILE))
}

static STOPPED: AtomicBool = AtomicBool::new(false);

/// Called on app exit so the agent can relaunch immediately instead of waiting
/// for the heartbeat to go stale.
pub(crate) fn shutdown(app: &AppHandle) {
    STOPPED.store(true, Ordering::SeqCst);
    if let Some(path) = lock_path(app) {
        release(&path, std::process::id());
    }
}

pub(crate) fn init(app: &AppHandle) {
    app.manage(ScheduleService::default());
    let app = app.clone();
    std::thread::spawn(move || {
        let started = Instant::now();
        let mut last_wake: Option<Instant> = None;
        loop {
            std::thread::sleep(if last_wake.is_none() && started.elapsed() < TICK {
                Duration::from_secs(5)
            } else {
                TICK
            });
            if STOPPED.load(Ordering::SeqCst) {
                return;
            }
            let Some(path) = lock_path(&app) else { continue };
            let now = now_millis();
            if acquire(&path, "app", std::process::id(), now, &pid_alive) != Acquire::Owner {
                continue;
            }
            tick(&app, now, &mut last_wake, started);
            // Delivery can block on the OS; refresh before the next sleep.
            let _ = acquire(&path, "app", std::process::id(), now_millis(), &pid_alive);
        }
    });
}

fn tick(app: &AppHandle, now: i64, last_wake: &mut Option<Instant>, started: Instant) {
    let store = app.state::<SessionStore>();
    let sound = app.state::<ScheduleService>().sound.lock().ok().and_then(|s| *s);
    // Reminders wait briefly for the sound preference, then default to on.
    let ready = sound.is_some() || started.elapsed() >= CONFIG_WAIT;
    if ready {
        let claimed = store
            .lock_conn()
            .and_then(|conn| claim_due_reminders(&conn, now).map_err(|e| e.to_string()));
        match claimed {
            Ok(items) if !items.is_empty() => {
                let _ = app.emit(REMINDERS_FIRED, &items);
                for (id, subtitle, body) in notification_messages(&items) {
                    // No permission still leaves the reminder in Notes.
                    let _ = tauri::async_runtime::block_on(
                        crate::notifications::show_notification(
                            app.clone(),
                            id,
                            "Ante".into(),
                            subtitle,
                            body,
                            sound.unwrap_or(true),
                        ),
                    );
                }
            }
            Ok(_) => {}
            Err(error) => eprintln!("Could not check item reminders: {error}"),
        }
    }
    let automations_due = store
        .lock_conn()
        .map(|conn| crate::automations::has_due_time_automation(&conn, now).unwrap_or(false))
        .unwrap_or(false);
    if automations_due && wake_due(*last_wake, Instant::now()) {
        *last_wake = Some(Instant::now());
        wake_webview(app);
    }
    // G-6: plugin schedules (trusted + enabled plugins only).
    crate::plugins::schedule_tick(app, now);
    // H-2: markets alerts (every 5 min, on their own thread).
    crate::markets_alerts::schedule_tick(app, sound.unwrap_or(true));
}

/// Nudge every workspace window; with none open, open one hidden so the
/// webview's claim path can start the run.
pub(crate) fn wake_webview(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if crate::window::workspace_windows(&handle).is_empty() {
            let _ = crate::window::open_session_window(&handle, false);
        } else {
            let _ = handle.emit(SCHEDULE_WAKE, ());
        }
    });
}

// ---------------------------------------------------------------------------
// LaunchAgent side
// ---------------------------------------------------------------------------

/// App data dir without Tauri (the agent has no `AppHandle`).
#[cfg(target_os = "macos")]
pub(crate) fn agent_data_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support")
            .join("xyz.roguelitelabs.ante-desktop"),
    )
}

/// Path of the executable a pid is running (macOS `proc_pidpath`).
#[cfg(target_os = "macos")]
pub(crate) fn pid_exe(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 4096];
    // SAFETY: the buffer is valid for `buf.len()` bytes.
    let n = unsafe {
        libc::proc_pidpath(pid as libc::c_int, buf.as_mut_ptr().cast(), buf.len() as u32)
    };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf)))
}

/// Whether `pid` is running the same executable as `exe` (this app's binary).
#[cfg(target_os = "macos")]
pub(crate) fn pid_runs_exe(pid: u32, exe: &Path) -> bool {
    let canon = |p: &Path| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    pid_exe(pid).is_some_and(|path| canon(&path) == canon(exe))
}

/// Whether the lock names a running owner. A live pid that verifiably runs our
/// own app binary is the owner no matter how stale the wall-clock heartbeat is
/// (system sleep freezes the app, so its heartbeat looks old on wake); the
/// heartbeat only guards against pid reuse by an unrelated process.
#[cfg(target_os = "macos")]
pub(crate) fn owner_present(
    path: &Path,
    now: i64,
    alive: &impl Fn(u32) -> bool,
    is_ours: &impl Fn(u32) -> bool,
) -> bool {
    let Some(record) = read_lock(path) else {
        return false;
    };
    if !alive(record.pid) {
        return false;
    }
    is_ours(record.pid) || now.saturating_sub(record.heartbeat) <= LOCK_STALE_MS
}

/// One agent pass: if no live owner holds the schedule and something is due,
/// say so. Read-only; never writes the database. Blocking (SQLite): call it off
/// the agent's main queue.
#[cfg(target_os = "macos")]
pub(crate) fn agent_should_relaunch(data_dir: &Path, now: i64) -> bool {
    let exe = std::env::current_exe().ok();
    agent_should_relaunch_with(data_dir, now, &pid_alive, &|pid| {
        exe.as_deref().is_some_and(|exe| pid_runs_exe(pid, exe))
    })
}

/// Whether the main app (not this launch agent) is running, per the schedule
/// lock. The agent runs the bundle's own executable, so LaunchServices treats
/// the app as already running while only the agent is up: `open -a` then
/// reopens the agent and never starts the app. Callers pass `-n` when this is
/// false.
#[cfg(target_os = "macos")]
pub(crate) fn agent_sees_app_running() -> bool {
    let exe = std::env::current_exe().ok();
    agent_data_dir().is_some_and(|data| {
        owner_present(
            &data.join(LOCK_FILE),
            crate::session_store::now_millis(),
            &pid_alive,
            &|pid| exe.as_deref().is_some_and(|exe| pid_runs_exe(pid, exe)),
        )
    })
}

/// `open` arguments that start the app from the launch agent. `-n` is needed
/// whenever the app is not running (see `agent_sees_app_running`).
pub(crate) fn agent_open_args(app_running: bool, background: bool) -> Vec<&'static str> {
    let mut args = Vec::new();
    if background {
        args.extend(["-g", "-j"]);
    }
    if !app_running {
        args.push("-n");
    }
    args.push("-a");
    args
}

#[cfg(target_os = "macos")]
pub(crate) fn agent_should_relaunch_with(
    data_dir: &Path,
    now: i64,
    alive: &impl Fn(u32) -> bool,
    is_ours: &impl Fn(u32) -> bool,
) -> bool {
    if owner_present(&data_dir.join(LOCK_FILE), now, alive, is_ours) {
        return false;
    }
    let Ok(conn) = Connection::open_with_flags(
        crate::desktop_storage::database(&data_dir),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return false;
    };
    let _ = conn.busy_timeout(Duration::from_secs(2));
    let mut wake = pending_work(&conn, now);
    wake.plugins = crate::plugins::has_due_schedule(data_dir, now);
    wake.any()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::items::{upsert_item, ItemUpsert};

    #[test]
    fn agent_open_args_start_a_new_instance_only_when_the_app_is_down() {
        assert_eq!(agent_open_args(true, false), vec!["-a"]);
        assert_eq!(agent_open_args(false, false), vec!["-n", "-a"]);
        assert_eq!(agent_open_args(false, true), vec!["-g", "-j", "-n", "-a"]);
    }

    fn dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ante-schedule-{name}-{}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn todo(id: &str, remind_at: i64) -> ItemUpsert {
        let mut item: ItemUpsert = serde_json::from_value(serde_json::json!({
            "id": id, "title": format!("T {id}"), "body": "", "kind": "todo"
        }))
        .unwrap();
        item.remind_at = Some(Some(remind_at));
        item
    }

    #[test]
    fn first_taker_owns_and_a_live_second_is_refused() {
        let lock = dir("own").join(LOCK_FILE);
        let alive = |_: u32| true;
        assert_eq!(acquire(&lock, "app", 10, 1_000, &alive), Acquire::Owner);
        match acquire(&lock, "agent", 11, 2_000, &alive) {
            Acquire::Held(owner) => assert_eq!((owner.pid, owner.role.as_str()), (10, "app")),
            other => panic!("expected Held, got {other:?}"),
        }
        // The owner refreshes its heartbeat.
        assert_eq!(acquire(&lock, "app", 10, 50_000, &alive), Acquire::Owner);
        assert_eq!(read_lock(&lock).unwrap().heartbeat, 50_000);
        assert!(live_owner(&lock, 60_000, &alive).is_some());
    }

    #[test]
    fn a_dead_or_stale_owner_is_taken_over() {
        let lock = dir("stale").join(LOCK_FILE);
        assert_eq!(acquire(&lock, "app", 10, 1_000, &|_| true), Acquire::Owner);
        // Process gone: taken immediately.
        assert_eq!(acquire(&lock, "agent", 11, 1_500, &|pid| pid != 10), Acquire::Owner);
        assert_eq!(read_lock(&lock).unwrap().pid, 11);
        // Alive but heartbeat too old.
        let later = 1_500 + LOCK_STALE_MS + 1;
        assert_eq!(acquire(&lock, "app", 12, later, &|_| true), Acquire::Owner);
        assert!(live_owner(&lock, later + LOCK_STALE_MS + 1, &|_| true).is_none());
        assert!(live_owner(&lock, later, &|pid| pid != 12).is_none());
    }

    #[test]
    fn release_only_removes_your_own_lock() {
        let lock = dir("release").join(LOCK_FILE);
        acquire(&lock, "app", 10, 1_000, &|_| true);
        release(&lock, 99);
        assert!(lock.exists());
        release(&lock, 10);
        assert!(!lock.exists());
        // A corrupt record is treated as stale.
        fs::write(&lock, b"nope").unwrap();
        assert_eq!(acquire(&lock, "app", 10, 1_000, &|_| true), Acquire::Owner);
    }

    #[test]
    fn due_reminders_are_claimed_once_across_two_callers() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        for (id, at) in [("a", 100), ("b", 200), ("later", 900)] {
            upsert_item(&conn, &todo(id, at)).unwrap();
        }
        let first = claim_due_reminders(&conn, 500).unwrap();
        assert_eq!(first.iter().map(|i| i.note.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        // The app and the agent (or two ticks) racing: nothing left to claim.
        assert!(claim_due_reminders(&conn, 500).unwrap().is_empty());
        assert!(!pending_work(&conn, 500).reminders);
        // Not due yet, then due.
        assert!(!pending_work(&conn, 800).any());
        assert!(pending_work(&conn, 900).reminders);
        assert_eq!(claim_due_reminders(&conn, 900).unwrap().len(), 1);
    }

    #[test]
    fn a_snooze_during_delivery_keeps_the_new_reminder_armed() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        upsert_item(&conn, &todo("a", 100)).unwrap();
        let due = due_items(&conn, 500).unwrap();
        upsert_item(&conn, &todo("a", 700)).unwrap(); // snoozed after the read
        assert!(!mark_reminded(&conn, "a", 500, due[0].remind_at.unwrap()).unwrap());
        assert!(claim_due_reminders(&conn, 500).unwrap().is_empty());
        assert_eq!(claim_due_reminders(&conn, 700).unwrap().len(), 1);
    }

    #[test]
    fn done_items_never_fire() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut item = todo("a", 100);
        item.done = Some(true);
        upsert_item(&conn, &item).unwrap();
        assert!(claim_due_reminders(&conn, 500).unwrap().is_empty());
    }

    #[test]
    fn a_backlog_is_summarized_after_three() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        for n in 0..5 {
            upsert_item(&conn, &todo(&format!("m{n}"), 10 + n)).unwrap();
        }
        let items = claim_due_reminders(&conn, 500).unwrap();
        let messages = notification_messages(&items);
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[0].1, "To-do reminder");
        assert_eq!(messages[0].2, "T m0");
        assert_eq!(messages[3].2, "2 more reminders are due");
        assert!(notification_messages(&[]).is_empty());
    }

    #[test]
    fn wake_and_relaunch_are_throttled() {
        let t0 = Instant::now();
        assert!(wake_due(None, t0));
        assert!(!wake_due(Some(t0), t0 + Duration::from_secs(30)));
        assert!(wake_due(Some(t0), t0 + WAKE_THROTTLE));
        assert!(relaunch_due(None, t0));
        assert!(!relaunch_due(Some(t0), t0 + Duration::from_secs(60)));
        assert!(relaunch_due(Some(t0), t0 + AGENT_RELAUNCH));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_agent_relaunches_only_without_a_live_owner_and_with_work() {
        let data = dir("agent");
        let store = SessionStore::open(data.join("ante.db")).unwrap();
        {
            let conn = store.lock_conn().unwrap();
            upsert_item(&conn, &todo("a", 100)).unwrap();
        }
        let me = std::process::id();
        // Nobody owns the schedule and a reminder is due.
        assert!(agent_should_relaunch(&data, 500));
        // A live owner (this process) means the app will fire it.
        acquire(&data.join(LOCK_FILE), "app", me, now_millis(), &pid_alive);
        assert!(!agent_should_relaunch(&data, now_millis()));
        // Owner exited: relaunch again, until the reminder is claimed.
        release(&data.join(LOCK_FILE), me);
        assert!(agent_should_relaunch(&data, 500));
        {
            let conn = store.lock_conn().unwrap();
            claim_due_reminders(&conn, 500).unwrap();
        }
        assert!(!agent_should_relaunch(&data, 500));
        // The agent itself never claimed anything.
        assert!(!agent_should_relaunch(&dir("empty"), 500));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_live_app_pid_is_never_relaunched_even_with_a_stale_heartbeat() {
        let data = dir("agent-sleep");
        let store = SessionStore::open(data.join("ante.db")).unwrap();
        {
            let conn = store.lock_conn().unwrap();
            upsert_item(&conn, &todo("a", 100)).unwrap();
        }
        let lock = data.join(LOCK_FILE);
        acquire(&lock, "app", 4242, 1_000, &|_| true);
        let long_after = 1_000 + LOCK_STALE_MS * 100; // woke from sleep
        // Alive and verified as our app: never relaunch, whatever the heartbeat.
        assert!(!agent_should_relaunch_with(&data, long_after, &|_| true, &|_| true));
        // Alive but some other process (pid reuse) with a stale heartbeat: relaunch.
        assert!(agent_should_relaunch_with(&data, long_after, &|_| true, &|_| false));
        // Alive, unverified, fresh heartbeat: still treated as the owner.
        assert!(!agent_should_relaunch_with(&data, 1_500, &|_| true, &|_| false));
        // Dead pid: relaunch.
        assert!(agent_should_relaunch_with(&data, 1_500, &|_| false, &|_| true));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pid_runs_exe_recognises_this_process() {
        let me = std::env::current_exe().unwrap();
        assert!(pid_runs_exe(std::process::id(), &me));
        assert!(!pid_runs_exe(std::process::id(), Path::new("/bin/ls")));
    }
}
