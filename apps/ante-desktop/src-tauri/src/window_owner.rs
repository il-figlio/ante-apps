//! Which workspace window owns which chats and which saved workspace record.
//!
//! Every window saves its own tabs and running turns. The first window of a
//! run restores what earlier windows left behind; a window opened beside a live
//! one starts fresh and can never adopt, overwrite or continue its chats.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::session_store::{self, InFlightSession, SessionStore};

/// Tells the other windows to drop a cached copy of a chat this window opened.
const SESSION_CLAIMED: &str = "workspace_session_claimed";
/// The window holding the chat shows it (same event as a notification click).
const REVEAL_SESSION: &str = "ante-desktop:notification-click";

/// The restoring window writes the original single-row tables, so an older
/// build still finds a workspace after a downgrade.
pub(crate) const PRIMARY_OWNER: &str = "";

/// Labels repeat between runs, so a record is keyed by run and label.
static RUN: LazyLock<String> = LazyLock::new(|| uuid::Uuid::new_v4().to_string());
static OWNERS: LazyLock<Mutex<Owners>> = LazyLock::new(Default::default);

#[derive(Default)]
struct Owners {
    primary: Option<String>,
    booted: HashSet<String>,
    /// The chats each window last reported as open.
    sessions: HashMap<String, HashSet<String>>,
    /// Chats a window is still opening. A report says nothing about these: it
    /// may have been made before the claim, or while the chat still loads.
    claims: HashMap<String, HashSet<String>>,
    /// Windows whose saved record could not be read. They save none, and closing one deletes none.
    unread: HashSet<String>,
}

impl Owners {
    fn retain_live(&mut self, live: &[String]) {
        self.booted.retain(|label| live.contains(label));
        self.sessions.retain(|label, _| live.contains(label));
        self.claims.retain(|label, _| live.contains(label));
        self.unread.retain(|label| live.contains(label));
        if self
            .primary
            .as_ref()
            .is_some_and(|label| !live.contains(label))
        {
            self.primary = None;
        }
    }

    /// True when `label` restores the last workspace: it is the only window
    /// that has booted, or it already was the restoring one (a reload).
    fn boot(&mut self, label: &str, live: &[String]) -> bool {
        self.retain_live(live);
        // Whatever this window was opening before a reload is not coming.
        self.claims.remove(label);
        let alone = !self.booted.iter().any(|other| other != label);
        self.booted.insert(label.to_owned());
        if alone {
            self.primary = Some(label.to_owned());
        }
        self.primary.as_deref() == Some(label)
    }

    fn set_unread(&mut self, label: &str, unread: bool) {
        if unread {
            self.unread.insert(label.to_owned());
        } else {
            self.unread.remove(label);
        }
    }

    fn owner(&self, label: &str) -> String {
        if self.primary.as_deref() == Some(label) {
            PRIMARY_OWNER.to_owned()
        } else {
            format!("{}/{label}", *RUN)
        }
    }

    /// The records other live windows own, which nobody else may touch.
    fn live_owners(&self, live: &[String]) -> Vec<String> {
        live.iter().map(|label| self.owner(label)).collect()
    }

    fn holder(&self, session: &str, except: &str, live: &[String]) -> Option<String> {
        self.sessions
            .iter()
            .chain(&self.claims)
            .find(|(label, ids)| *label != except && live.contains(label) && ids.contains(session))
            .map(|(label, _)| label.clone())
    }

    fn claim(&mut self, session: &str, label: &str, live: &[String]) -> bool {
        if self.holder(session, label, live).is_some() {
            return false;
        }
        self.claims
            .entry(label.to_owned())
            .or_default()
            .insert(session.to_owned());
        true
    }

    /// The chat was reported as open, or did not open after all.
    fn end_claim(&mut self, session: &str, label: &str) {
        if let Some(claims) = self.claims.get_mut(label) {
            claims.remove(session);
        }
    }

    /// Replaces what `label` has open. A chat another window has stays there.
    fn report(&mut self, label: &str, sessions: Vec<String>, live: &[String]) {
        let open = sessions
            .into_iter()
            .filter(|session| self.holder(session, label, live).is_none())
            .collect();
        self.sessions.insert(label.to_owned(), open);
    }

    /// Open in `label`, or being opened there.
    fn has(&self, session: &str, label: &str) -> bool {
        [&self.sessions, &self.claims].iter().any(|all| all.get(label).is_some_and(|ids| ids.contains(session)))
    }

    fn check_save(&self, session: &str, label: &str, live: &[String]) -> Result<(), String> {
        match self.holder(session, label, live) {
            Some(_) => Err(OPEN_ELSEWHERE.into()),
            None => Ok(()),
        }
    }

    /// The window is gone. Whose record goes with it, when others stay open.
    fn close(&mut self, label: &str) -> Option<String> {
        let owner = (!self.unread.contains(label)).then(|| self.owner(label));
        self.forget(label);
        owner
    }

    fn forget(&mut self, label: &str) {
        self.booted.remove(label);
        self.sessions.remove(label);
        self.claims.remove(label);
        self.unread.remove(label);
        if self.primary.as_deref() == Some(label) {
            self.primary = None;
        }
    }
}

/// `sessionStore.ts` knows a refused save by these words.
const OPEN_ELSEWHERE: &str = "this chat is open in another window, so this window's copy was not saved. Copy what you need from it, then reload this window";

/// A whole transcript replaces the saved one, so only the window that has the
/// chat may write it; one that no window has may be written by any. Call it
/// with the store locked: whoever claims the chat later then reads this save.
pub(crate) fn check_save(window: &WebviewWindow, session: &str) -> Result<(), String> {
    let live = live_labels(window.app_handle());
    owners().check_save(session, window.label(), &live)
}

/// A chat that another window has open is not deleted under it.
pub(crate) fn check_delete(window: &WebviewWindow, session: &str) -> Result<(), String> {
    check_save(window, session).map_err(|_| "a conversation is open in another window. Close it there first".into())
}

/// Whether the chat is this window's: no two live windows have one.
pub(crate) fn has_chat(session: &str, label: &str) -> bool {
    owners().has(session, label)
}

fn owners() -> std::sync::MutexGuard<'static, Owners> {
    OWNERS.lock().unwrap_or_else(|e| e.into_inner())
}

fn live_labels(app: &AppHandle) -> Vec<String> {
    crate::window::workspace_windows(app)
        .iter()
        .map(|window| window.label().to_owned())
        .collect()
}

/// The record `window` writes, and every record a live window owns.
pub(crate) fn record_owner(app: &AppHandle, window: &WebviewWindow) -> (String, Vec<String>) {
    let live = live_labels(app);
    let owners = owners();
    (owners.owner(window.label()), owners.live_owners(&live))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoot {
    /// Opened beside a live window: nothing global is reopened in it.
    fresh: bool,
    snapshots: Vec<Value>,
    in_flight: Vec<InFlightSession>,
    /// Records that are no valid text. A copy of each is kept.
    damaged: usize,
}

/// What this window reopens: everything no live window owns for the first
/// window, and only its own record (none, unless it is a reload) for the rest.
#[tauri::command(async)]
pub fn workspace_boot(
    app: AppHandle,
    window: WebviewWindow,
    store: State<'_, SessionStore>,
) -> Result<WorkspaceBoot, String> {
    let live = live_labels(&app);
    let (restores, owner, live_owners) = {
        let mut owners = owners();
        let restores = owners.boot(window.label(), &live);
        (
            restores,
            owners.owner(window.label()),
            owners.live_owners(&live),
        )
    };
    let read = store.lock_conn().and_then(|conn| {
        session_store::boot_records(&conn, &owner, &live_owners).map_err(|e| e.to_string())
    });
    owners().set_unread(window.label(), read.is_err());
    let session_store::BootRows { snapshots, in_flight, damaged } = read?;
    Ok(WorkspaceBoot {
        fresh: !restores,
        snapshots,
        in_flight,
        damaged,
    })
}

/// The chats this window holds in memory, reported whenever the set changes.
#[tauri::command]
pub fn workspace_set_open_sessions(
    app: AppHandle,
    window: WebviewWindow,
    session_ids: Vec<String>,
) {
    let live = live_labels(&app);
    owners().report(window.label(), session_ids, &live);
}

/// Takes a stored chat for this window, until `workspace_end_claim`. False when
/// another live window has it.
#[tauri::command]
pub fn workspace_claim_session(app: AppHandle, window: WebviewWindow, session_id: String) -> bool {
    let live = live_labels(&app);
    if !owners().claim(&session_id, window.label(), &live) {
        return false;
    }
    for label in live.iter().filter(|label| *label != window.label()) {
        let _ = app.emit_to(label.as_str(), SESSION_CLAIMED, &session_id);
    }
    true
}

/// This window reported the claimed chat as open, or gave it up.
#[tauri::command]
pub fn workspace_end_claim(window: WebviewWindow, session_id: String) {
    owners().end_claim(&session_id, window.label());
}

/// Brings forward the other window that has this chat. False when none does.
#[tauri::command]
pub fn workspace_reveal_session(app: AppHandle, window: WebviewWindow, session_id: String) -> bool {
    let holder = owners().holder(&session_id, window.label(), &live_labels(&app));
    let Some(target) = holder.and_then(|label| app.get_webview_window(&label)) else {
        return false;
    };
    let _ = target.show();
    let _ = target.emit(REVEAL_SESSION, &session_id);
    true
}

/// Whether another live window has this chat open.
#[tauri::command]
pub fn workspace_session_elsewhere(
    app: AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> bool {
    owners()
        .holder(&session_id, window.label(), &live_labels(&app))
        .is_some()
}

/// A reloading window drops helper processes that belong to no chat, but only
/// when no other window could own one.
#[tauri::command]
pub fn workspace_reap_children(app: AppHandle, window: WebviewWindow) {
    if live_labels(&app)
        .iter()
        .any(|label| label != window.label())
    {
        return;
    }
    if let Some(host) = app.try_state::<crate::harness::HarnessHost>() {
        host.kill_all();
    }
}

/// A window closed while others stay open takes its record with it. The last
/// window leaves its record for the next one, and a quit leaves them all.
pub(crate) fn window_closed(app: &AppHandle, label: &str) {
    let others = live_labels(app).iter().any(|other| other != label);
    let owner = owners().close(label);
    if !others || crate::window::allow_exit() {
        return;
    }
    if let (Some(store), Some(owner)) = (app.try_state::<SessionStore>(), owner) {
        if let Ok(conn) = store.lock_conn() {
            let _ = session_store::forget_window_records(&conn, &owner);
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn a_window_that_could_not_read_its_record_does_not_take_it_along() {
        let mut owners = Owners::default();
        let both = labels(&["main", "window-1"]);
        owners.boot("main", &both);
        owners.boot("window-1", &both);
        owners.set_unread("main", true);
        assert_eq!(owners.close("main"), None);
        assert!(owners.close("window-1").is_some_and(|owner| owner.ends_with("/window-1")));
        // Read after all, at a reload.
        owners.boot("main", &labels(&["main"]));
        owners.set_unread("main", true);
        owners.set_unread("main", false);
        assert_eq!(owners.close("main").as_deref(), Some(PRIMARY_OWNER));
    }

    #[test]
    fn only_the_first_window_restores_and_a_reload_keeps_its_role() {
        let mut owners = Owners::default();
        assert!(owners.boot("main", &labels(&["main"])));
        let both = labels(&["main", "window-1"]);
        assert!(
            !owners.boot("window-1", &both),
            "a second window starts fresh"
        );
        assert!(
            owners.boot("main", &both),
            "reloading the first window restores it"
        );
        assert!(
            !owners.boot("window-1", &both),
            "reloading the second does not adopt the first"
        );
        assert_ne!(owners.owner("main"), owners.owner("window-1"));
    }

    #[test]
    fn a_window_opened_after_all_others_closed_restores() {
        let mut owners = Owners::default();
        owners.boot("main", &labels(&["main"]));
        assert!(owners.boot("window-1", &labels(&["window-1"])));
        assert_eq!(owners.owner("window-1"), PRIMARY_OWNER);
    }

    #[test]
    fn a_second_window_that_outlives_the_first_keeps_its_own_record() {
        let mut owners = Owners::default();
        owners.boot("main", &labels(&["main"]));
        owners.boot("window-1", &labels(&["main", "window-1"]));
        let live = labels(&["window-1", "window-2"]);
        assert!(!owners.boot("window-2", &live));
        assert_ne!(owners.owner("window-1"), PRIMARY_OWNER);
    }

    #[test]
    fn a_chat_belongs_to_one_live_window() {
        let mut owners = Owners::default();
        let both = labels(&["main", "window-1"]);
        assert!(owners.claim("s1", "main", &both));
        assert!(owners.claim("s1", "main", &both));
        assert!(!owners.claim("s1", "window-1", &both));
        assert_eq!(
            owners.holder("s1", "window-1", &both).as_deref(),
            Some("main")
        );
        assert!(
            owners.claim("s1", "window-1", &labels(&["window-1"])),
            "a closed window holds nothing"
        );
    }

    fn ids(items: &[&str]) -> Vec<String> {
        labels(items)
    }

    #[test]
    fn a_claim_outlives_reports_made_while_the_chat_loads() {
        let mut owners = Owners::default();
        let both = labels(&["main", "window-1"]);
        owners.report("main", ids(&["other"]), &both);
        assert!(owners.claim("s1", "main", &both));
        // An unrelated chat opens or closes while s1 is still loading.
        owners.report("main", ids(&["other", "new"]), &both);
        owners.report("main", ids(&[]), &both);
        assert!(!owners.claim("s1", "window-1", &both));
        assert!(owners.check_save("s1", "window-1", &both).is_err());

        // Installed: from here the reports decide.
        owners.report("main", ids(&["s1"]), &both);
        owners.end_claim("s1", "main");
        assert!(!owners.claim("s1", "window-1", &both));
        owners.report("main", ids(&[]), &both);
        assert!(owners.claim("s1", "window-1", &both));
        assert!(owners.check_save("s1", "main", &both).is_err());
    }

    #[test]
    fn a_claim_ends_when_the_chat_does_not_open_or_its_window_goes() {
        let both = labels(&["main", "window-1"]);
        let mut owners = Owners::default();
        owners.claim("s1", "main", &both);
        owners.end_claim("s1", "main");
        assert!(owners.claim("s1", "window-1", &both), "it did not load");

        let mut owners = Owners::default();
        owners.claim("s1", "main", &both);
        owners.forget("main");
        assert!(owners.claim("s1", "window-1", &both), "its window closed");

        let mut owners = Owners::default();
        owners.report("main", ids(&["open"]), &both);
        owners.claim("s1", "main", &both);
        owners.boot("main", &both);
        assert!(owners.claim("s1", "window-1", &both), "its window reloaded");
        assert!(
            !owners.claim("open", "window-1", &both),
            "what it had open is about to be restored"
        );
    }

    #[test]
    fn a_window_has_a_chat_while_it_opens_it_and_once_it_says_so_but_not_one_another_window_has() {
        let live = labels(&["main", "window-2"]);
        let mut owners = Owners::default();
        assert!(!owners.has("c", "main"));
        assert!(owners.claim("c", "main", &live) && owners.has("c", "main"));
        owners.report("main", labels(&["c"]), &live);
        owners.end_claim("c", "main");
        // It still shows it after a conflict, and says so.
        owners.report("window-2", labels(&["c"]), &live);
        assert!(owners.has("c", "main") && !owners.has("c", "window-2"));
    }

    #[test]
    fn a_report_cannot_take_a_chat_another_window_has() {
        let mut owners = Owners::default();
        let both = labels(&["main", "window-1"]);
        owners.claim("s1", "window-1", &both);
        owners.report("main", ids(&["s1", "s2"]), &both);
        assert!(owners.check_save("s1", "window-1", &both).is_ok());
        assert!(owners.check_save("s1", "main", &both).is_err());
        assert!(owners.check_save("s2", "window-1", &both).is_err());
        assert!(
            owners.check_save("closed", "main", &both).is_ok(),
            "a chat no window has may be written"
        );
    }
}
