use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
use tauri::window::Color;
#[cfg(target_os = "windows")]
use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow, WebviewWindowBuilder};

static WINDOW_COUNTER: AtomicU32 = AtomicU32::new(1);

/// The floating quick composer. It is a webview window but not a workspace:
/// it has no sessions, takes no part in quitting, and is never shown by the
/// paths that bring workspace windows back.
pub const QUICK_COMPOSER_LABEL: &str = "quick-composer";
pub const QUICK_COMPOSER_GIT_LABEL: &str = "quick-composer-git";
pub const ANTE_CHAT_PREFIX: &str = "ante-chat-";
static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

const QUIT_POLL: &str = "quit_poll";
const QUIT_CONFIRM: &str = "quit_confirm";
const QUIT_COMMIT: &str = "quit_commit";
/// After "Quit anyway": say whether anything began since the question, and save nothing.
const QUIT_LAST_LOOK: &str = "quit_last_look";
const QUIT_ABORTED: &str = "quit_aborted";

/// A wedged webview must not strand the app. Missing the poll deadline is safe
/// because silence counts as busy, so it can be short.
const POLL_TIMEOUT: Duration = Duration::from_secs(2);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10);
/// Confirming waits on a person, so this is a backstop rather than a deadline:
/// a dialog that never arrives, or an answer that never gets back, would
/// otherwise leave Quit dead for the life of the process. Expiring only abandons
/// the run, so a later Quit starts a fresh one.
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(300);
/// A logout, restart or shutdown waits for the answer, so it gets less time.
const SYSTEM_CONFIRM_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Polling,
    Confirming,
    Committing,
}

/// One quit at a time, decided in one place. Quit events reach every window, so
/// letting each answer for itself let an idle window exit the app while a busy
/// one was still asking - killing agents nobody agreed to stop.
struct QuitRun {
    id: u32,
    stage: Stage,
    /// Windows still owing a reply for the current stage.
    pending: HashSet<String>,
    /// Windows that answered the poll, so their listeners are known to be live.
    replied: HashSet<String>,
    /// Windows that did not answer in time. They may have unsaved files, so
    /// only a person can decide to go on without them. A late answer still counts.
    silent: HashSet<String>,
    in_flight: u32,
    /// The turns behind that number, where a window named them.
    turns: HashSet<String>,
    /// Files with unsaved edits, over every window.
    unsaved: u32,
    /// Chats with something typed or attached and never sent, over every window. A new content is a new name.
    drafts: HashSet<String>,
    /// The window showing the dialog, so its close can abort the quit.
    prompt: Option<String>,
    /// A window that could not save, and why. The user decides what happens.
    /// Every one of them: the question names them all.
    failed: Vec<(String, String)>,
    /// Those that reported it themselves. The question names what they have; one still saving has not said yet.
    named: Vec<String>,
    /// The person chose to quit anyway, and every window is asked once more what began since.
    last_look: bool,
    /// Windows still saving when the question about them opened. Once all finish, work is counted again.
    late: HashSet<String>,
    recount: Option<Recount>,
    /// The macOS session is ending and waits for this quit.
    system: bool,
    /// Start the app again afterwards (update installed).
    relaunch: bool,
    /// Changes with every stage, so an old deadline cannot end a newer one.
    step: u32,
}

/// What is running after a late save: the windows that had already saved stayed in use meanwhile.
struct Recount {
    pending: HashSet<String>,
    turns: HashSet<String>,
    unsaved: u32,
    drafts: HashSet<String>,
}

/// AppKit asked to terminate and is waiting for `quit_macos::reply`.
static TERMINATE_WAITING: AtomicBool = AtomicBool::new(false);
/// The session is ending: nothing slow may run during exit.
static SYSTEM_QUIT: AtomicBool = AtomicBool::new(false);
/// Told `false` when a quit-and-relaunch does not happen.
static RELAUNCH_WAITER: Mutex<Option<tauri::async_runtime::Sender<bool>>> = Mutex::new(None);

static QUIT_RUN: Mutex<Option<QuitRun>> = Mutex::new(None);
static QUIT_COUNTER: AtomicU32 = AtomicU32::new(1);

#[derive(Clone, Serialize)]
struct LastLook {
    id: u32,
    look: u32,
    named: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuitConfirm {
    id: u32,
    in_flight: u32,
    unsaved: u32,
    drafts: u32,
    /// Windows that did not say what they have.
    silent: u32,
    relaunch: bool,
    /// Set when saving failed: the question is whether to quit anyway.
    save_error: Option<String>,
}

pub fn open_new_window(app: &AppHandle) -> Result<(), String> {
    open_session_window(app, true).map(|_| ())
}

fn configure_session_window(config: &mut tauri::utils::config::WindowConfig, reveal: bool) {
    config.visible = reveal;
    config.focus = reveal;
}

pub fn open_session_window(app: &AppHandle, reveal: bool) -> Result<WebviewWindow, String> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or("missing main window config")?
        .clone();

    configure_session_window(&mut config, reveal);
    let id = WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed);
    config.label = if reveal {
        format!("window-{id}")
    } else {
        format!("quick-session-{}", uuid::Uuid::new_v4())
    };

    let build = || {
        WebviewWindowBuilder::from_config(app, &config)
            .map_err(|err| err.to_string())?
            .build()
            .map_err(|err| err.to_string())
    };
    #[cfg(target_os = "macos")]
    let window = if reveal {
        build()?
    } else {
        crate::macos_background::without_activation(build)?
    };
    #[cfg(not(target_os = "macos"))]
    let window = build()?;

    #[cfg(target_os = "macos")]
    crate::macos::install(&window);

    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.set_decorations(false);
        let _ = window.set_shadow(true);
    }

    if reveal {
        let _ = window.set_focus();
    }
    Ok(window)
}

/// The page colour to fill the window with when glass is off. Not a constant:
/// Linux can turn glass off in dark mode, not just light.
#[derive(Clone, Copy, Deserialize)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

// macOS hands the components to AppKit instead, so it has no use for this.
#[cfg(any(target_os = "windows", target_os = "linux"))]
impl Rgb {
    fn fill(self) -> Color {
        Color(self.r, self.g, self.b, 255)
    }
}

/// Desktop blur goes on after the first UI paint and only in dark mode.
#[tauri::command]
pub fn set_window_glass_enabled(
    window: WebviewWindow,
    enabled: bool,
    background: Rgb,
    opacity: Option<f64>,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        if enabled {
            // The floating panel's native layer owns its rounded fill. A
            // nonzero under-page background would add a square surface below it.
            let alpha = if window.label().starts_with(ANTE_CHAT_PREFIX) {
                0
            } else {
                3
            };
            let _ = window.set_background_color(Some(Color(0, 0, 0, alpha)));
            return crate::macos::enable_glass(&window, background, opacity);
        } else {
            crate::macos::disable_glass(&window, background.r, background.g, background.b);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if enabled {
            let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
            let _ = window.set_effects(EffectsBuilder::new().effect(Effect::Acrylic).build());
        } else {
            let _ = window.set_effects(None);
            let _ = window.set_background_color(Some(background.fill()));
        }
    }
    #[cfg(target_os = "linux")]
    {
        // No system blur API on Linux: transparency only. The compositor
        // (e.g. Mutter) blends the translucent CSS glass over the desktop.
        let _ = window.set_background_color(Some(if enabled {
            Color(0, 0, 0, 0)
        } else {
            background.fill()
        }));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (window, enabled, background);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = opacity;
    // Only macOS paints the shared glass tint natively. Other platforms and
    // callers without an opacity keep their existing CSS backgrounds.
    false
}

/// Close with a running chat hides the webview so the harness child keeps going.
#[tauri::command]
pub fn hide_window(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|err| err.to_string())
}

/// Finish an idle close. `destroy` skips CloseRequested so the JS handler
/// does not loop; `close` would fire it again.
#[tauri::command]
pub fn destroy_window(window: WebviewWindow) -> Result<(), String> {
    window.destroy().map_err(|err| err.to_string())
}

pub fn is_workspace_window(label: &str) -> bool {
    label != QUICK_COMPOSER_LABEL
        && label != QUICK_COMPOSER_GIT_LABEL
        && label != "ante-chat"
        && !label.starts_with(ANTE_CHAT_PREFIX)
}

/// Every workspace window, sorted by label.
pub fn workspace_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    let mut windows: Vec<WebviewWindow> = app
        .webview_windows()
        .into_values()
        .filter(|window| is_workspace_window(window.label()))
        .collect();
    windows.sort_by(|a, b| a.label().cmp(b.label()));
    windows
}

fn workspace_labels(app: &AppHandle) -> Vec<String> {
    workspace_windows(app)
        .iter()
        .map(|window| window.label().to_string())
        .collect()
}

/// Dock click / Cmd-click with no visible windows: bring hidden ones back.
pub fn show_hidden_or_open_new(app: &AppHandle) -> Result<(), String> {
    let windows = workspace_windows(app);
    if windows.is_empty() {
        return open_new_window(app);
    }
    for window in &windows {
        let _ = window.unminimize();
        let _ = window.show();
    }
    windows
        .first()
        .ok_or_else(|| "missing window".to_string())?
        .set_focus()
        .map_err(|err| err.to_string())
}

/// window-state can restore a window as hidden after a quit-while-hidden.
pub fn ensure_launch_window_visible(app: &AppHandle) {
    let windows = workspace_windows(app);
    if windows.is_empty() {
        return;
    }
    let any_visible = windows
        .iter()
        .any(|window| window.is_visible().unwrap_or(false));
    if any_visible {
        return;
    }
    let _ = show_hidden_or_open_new(app);
}

pub fn allow_exit() -> bool {
    ALLOW_EXIT.load(Ordering::SeqCst)
}

/// What the coordinator should do once a stage's bookkeeping is settled.
#[derive(Debug, PartialEq)]
enum Next {
    Wait,
    Confirm,
    /// The question went to a window that never answered; this one can show it.
    AskHere,
    /// The late saves are done: ask every window again what it has.
    Recount,
    /// Nothing new since the user agreed: save once more and go.
    Commit,
    Exit,
    /// Every window answered and at least one could not save.
    AskUnsaved,
    Abort,
}

/// A quit already under way owns the decision. Starting a second one would
/// orphan the open dialog: its answer arrives for a run that no longer exists.
fn begin_run(
    slot: &mut Option<QuitRun>,
    id: u32,
    labels: Vec<String>,
    system: bool,
    relaunch: bool,
) -> bool {
    if slot.is_some() {
        return false;
    }
    *slot = Some(QuitRun {
        id,
        stage: Stage::Polling,
        pending: labels.into_iter().collect(),
        replied: HashSet::new(),
        silent: HashSet::new(),
        in_flight: 0,
        turns: HashSet::new(),
        unsaved: 0,
        drafts: HashSet::new(),
        prompt: None,
        failed: Vec::new(),
        named: Vec::new(),
        last_look: false,
        late: HashSet::new(),
        recount: None,
        system,
        relaunch,
        step: 0,
    });
    true
}

fn record_reply(
    slot: &mut Option<QuitRun>,
    id: u32,
    label: &str,
    turns: Vec<String>,
    unsaved: u32,
    drafts: Vec<String>,
) -> Next {
    let Some(run) = slot.as_mut() else {
        return Next::Wait;
    };
    if run.id != id {
        return Next::Wait;
    }
    let late = run.silent.remove(label);
    if late {
        run.replied.insert(label.to_string());
    }
    if run.stage == Stage::Confirming && run.recount.is_some() {
        return record_recount(run, label, turns, unsaved, drafts);
    }
    if run.stage == Stage::Confirming && late {
        // What it really has replaces the one turn its silence counted as.
        run.in_flight = run.in_flight.saturating_sub(1) + turns.len() as u32;
        run.turns.extend(turns);
        run.unsaved += unsaved;
        run.drafts.extend(drafts);
        let asked_a_silent_one = run
            .prompt
            .as_ref()
            .is_some_and(|prompt| run.silent.contains(prompt));
        return if asked_a_silent_one { Next::AskHere } else { Next::Wait };
    }
    if run.stage != Stage::Polling {
        return Next::Wait;
    }
    run.pending.remove(label);
    run.replied.insert(label.to_string());
    run.in_flight += turns.len() as u32;
    run.turns.extend(turns);
    run.unsaved += unsaved;
    run.drafts.extend(drafts);
    if run.pending.is_empty() {
        Next::Confirm
    } else {
        Next::Wait
    }
}

/// Goes on only with turns the user agreed to stop, not others like them, no unsaved file, and no text the question did not cover.
/// Otherwise, or while a window stays silent, the open question stands.
fn record_recount(run: &mut QuitRun, label: &str, turns: Vec<String>, unsaved: u32, drafts: Vec<String>) -> Next {
    let Some(recount) = run.recount.as_mut() else {
        return Next::Wait;
    };
    if !recount.pending.remove(label) {
        return Next::Wait;
    }
    recount.turns.extend(turns);
    recount.unsaved += unsaved;
    recount.drafts.extend(drafts);
    settle_recount(run)
}

fn settle_recount(run: &mut QuitRun) -> Next {
    let Some(recount) = run.recount.as_ref() else {
        return Next::Wait;
    };
    if !recount.pending.is_empty() {
        return Next::Wait;
    }
    let nothing_new = recount.unsaved == 0 && recount.turns.is_subset(&run.turns) && recount.drafts.is_subset(&run.drafts);
    run.recount = None;
    if nothing_new {
        Next::Commit
    } else {
        Next::Wait
    }
}

fn open_recount(slot: &mut Option<QuitRun>, id: u32, labels: Vec<String>) -> bool {
    let Some(run) = slot
        .as_mut()
        .filter(|run| run.id == id && run.stage == Stage::Confirming)
    else {
        return false;
    };
    run.recount = Some(Recount {
        pending: labels.into_iter().collect(),
        turns: HashSet::new(),
        unsaved: 0,
        drafts: HashSet::new(),
    });
    true
}

/// Silence counts as busy. A window that never answered may well have a turn
/// running or a file unsaved, and guessing idle is what killed agents in the
/// first place.
///
/// Closes once: a final reply and the poll timeout can land together, and
/// asking twice would send a second dialog that cancels the first.
fn close_poll(slot: &mut Option<QuitRun>, id: u32) -> Option<bool> {
    let run = slot
        .as_mut()
        .filter(|run| run.id == id && run.stage == Stage::Polling)?;
    run.in_flight += run.pending.len() as u32;
    run.silent = std::mem::take(&mut run.pending);
    run.stage = Stage::Confirming;
    run.step += 1;
    Some(run.in_flight > 0 || run.unsaved > 0 || !run.drafts.is_empty())
}

fn open_commit(slot: &mut Option<QuitRun>, id: u32, labels: Vec<String>) -> bool {
    let Some(run) = slot.as_mut().filter(|run| run.id == id) else {
        return false;
    };
    run.stage = Stage::Committing;
    run.step += 1;
    run.failed.clear();
    run.named.clear();
    run.last_look = false;
    run.late.clear();
    run.recount = None;
    run.pending = labels.into_iter().collect();
    true
}

/// "Quit anyway" covers what the question named, and the windows could be used while it was open.
/// Gives the number of this look, and the windows whose report the question named.
fn open_last_look(slot: &mut Option<QuitRun>, id: u32, labels: Vec<String>) -> Option<(u32, Vec<String>)> {
    let named = slot.as_mut().map(|run| std::mem::take(&mut run.named))?;
    if !open_commit(slot, id, labels) {
        return None;
    }
    let run = slot.as_mut()?;
    run.last_look = true;
    Some((run.step, named))
}

fn record_ready(slot: &mut Option<QuitRun>, id: u32, label: &str, error: Option<String>, look: Option<u32>) -> Next {
    let Some(run) = slot.as_mut() else {
        return Next::Wait;
    };
    if run.id != id {
        return Next::Wait;
    }
    if run.stage == Stage::Confirming && run.late.contains(label) {
        if error.is_some() {
            run.late.clear();
            return Next::Wait;
        }
        run.late.remove(label);
        return if run.late.is_empty() { Next::Recount } else { Next::Wait };
    }
    // A save that ends only now is no answer to the last look, nor is one to the look before.
    if run.stage != Stage::Committing || look != run.last_look.then_some(run.step) {
        return Next::Wait;
    }
    run.pending.remove(label);
    if let Some(error) = error {
        run.failed.push((label.to_string(), error));
        run.named.push(label.to_string());
    }
    if !run.pending.is_empty() {
        Next::Wait
    } else if !run.failed.is_empty() {
        Next::AskUnsaved
    } else {
        Next::Exit
    }
}

/// Out of time with a window that has not finished saving: ask about it. One still silent since
/// the poll is not waited on, because the user was told about it and chose to go on.
fn mark_save_overdue(slot: &mut Option<QuitRun>, id: u32) -> bool {
    let Some(run) = slot
        .as_mut()
        .filter(|run| run.id == id && run.stage == Stage::Committing && !run.last_look)
    else {
        return false;
    };
    let Some(label) = run.pending.iter().find(|label| !run.silent.contains(*label)).cloned() else {
        return false;
    };
    // A save that failed just now stays the question, however the others end.
    if run.failed.is_empty() {
        run.failed.push((label, "a window is still saving".into()));
        run.late = run.pending.clone();
    }
    true
}

/// Saving failed somewhere: back to a question instead of a silent stop.
fn open_save_question(slot: &mut Option<QuitRun>, id: u32) -> Option<(String, String)> {
    let run = slot
        .as_mut()
        .filter(|run| run.id == id && run.stage == Stage::Committing)?;
    let label = run.failed.first()?.0.clone();
    let mut reasons: Vec<&str> = Vec::new();
    for (_, reason) in &run.failed {
        if !reasons.contains(&reason.as_str()) {
            reasons.push(reason);
        }
    }
    let failed = (label, reasons.join("; "));
    run.pending.clear();
    run.stage = Stage::Confirming;
    run.step += 1;
    run.prompt = Some(failed.0.clone());
    Some(failed)
}

/// What an unanswered question means.
#[derive(Debug, PartialEq)]
enum Unanswered {
    Abandon,
    Commit,
}

/// Running turns are saved and resume, so an ending session may go on without
/// an answer. Unsaved files, text that was not sent and failed saves would be lost, so those cancel,
/// and so does a window that never said whether it has any.
fn unanswered(run: &QuitRun) -> Unanswered {
    if run.system && run.unsaved == 0 && run.drafts.is_empty() && run.silent.is_empty() && run.failed.is_empty() {
        Unanswered::Commit
    } else {
        Unanswered::Abandon
    }
}

fn confirm_timeout(run: &QuitRun) -> Duration {
    if run.system {
        SYSTEM_CONFIRM_TIMEOUT
    } else {
        CONFIRM_TIMEOUT
    }
}

/// Whether this answer counts. Only the window that was asked answers for everyone. Its "Cancel"
/// still counts when a late save closed the question and saving has started again.
fn takes_answer(run: &QuitRun, id: u32, label: &str, confirmed: bool) -> bool {
    run.id == id
        && run.prompt.as_deref() == Some(label)
        && (run.stage == Stage::Confirming || (run.stage == Stage::Committing && !confirmed))
}

fn drop_window(slot: &mut Option<QuitRun>, label: &str) -> Next {
    let Some(run) = slot.as_mut() else {
        return Next::Wait;
    };
    if run.silent.remove(label) && run.stage == Stage::Confirming {
        run.in_flight = run.in_flight.saturating_sub(1);
    }
    if run.stage == Stage::Confirming {
        return if run.prompt.as_deref() == Some(label) {
            Next::Abort
        } else if run.recount.as_mut().is_some_and(|recount| recount.pending.remove(label)) {
            // It may have been the last one still to answer.
            settle_recount(run)
        } else {
            Next::Wait
        };
    }
    run.pending.remove(label);
    if !run.pending.is_empty() {
        return Next::Wait;
    }
    if run.stage == Stage::Polling {
        Next::Confirm
    } else if {
        // What it had to say went with it.
        run.failed.retain(|(failed, _)| failed != label);
        !run.failed.is_empty()
    } {
        Next::AskUnsaved
    } else {
        Next::Exit
    }
}

/// Ask every window what it has running, then decide once for all of them.
pub fn request_quit(app: &AppHandle) {
    start_quit(app, false, false);
}

/// The answer AppKit gets right away.
#[derive(Debug, PartialEq)]
pub enum Terminate {
    Now,
    Later,
}

/// Dock Quit, an AppleScript quit, logout, restart or shutdown. `system` is
/// true when the session is ending. Every path that ends the run replies.
#[cfg(target_os = "macos")]
pub fn request_terminate(app: &AppHandle, system: bool) -> Terminate {
    if system {
        SYSTEM_QUIT.store(true, Ordering::SeqCst);
    }
    if allow_exit() || workspace_labels(app).is_empty() {
        ALLOW_EXIT.store(true, Ordering::SeqCst);
        return Terminate::Now;
    }
    TERMINATE_WAITING.store(true, Ordering::SeqCst);
    // A quit that finished just now would otherwise never reply.
    if allow_exit() && TERMINATE_WAITING.swap(false, Ordering::SeqCst) {
        return Terminate::Now;
    }
    start_quit(app, system, false);
    Terminate::Later
}

/// Whether macOS is ending the session, so exit must be quick.
pub fn session_is_ending() -> bool {
    SYSTEM_QUIT.load(Ordering::SeqCst)
}

/// Install finished: quit the way every quit goes, then start again. Resolves
/// `false` when the user keeps the app running; otherwise the app restarts.
#[tauri::command]
pub async fn quit_and_relaunch(app: AppHandle) -> Result<bool, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    *RELAUNCH_WAITER.lock().unwrap() = Some(tx);
    if !start_quit(&app, false, true) {
        return Ok(false);
    }
    Ok(rx.recv().await.unwrap_or(false))
}

/// False when another quit is already under way.
fn start_quit(app: &AppHandle, system: bool, relaunch: bool) -> bool {
    let labels = workspace_labels(app);
    if labels.is_empty() {
        confirm_quit(app.clone());
        return true;
    }
    let id = QUIT_COUNTER.fetch_add(1, Ordering::Relaxed);
    if !begin_run(&mut QUIT_RUN.lock().unwrap(), id, labels, system, relaunch) {
        if system {
            join_ending_session(app);
        }
        resurface_prompt(app);
        return false;
    }
    // One webview tearing down fails the whole emit, and exiting on that would
    // kill every other window's work without asking. Let the poll time out
    // instead: silence counts as busy, so the user is still asked.
    let _ = app.emit(QUIT_POLL, id);
    watch_stage(app, id, POLL_TIMEOUT);
    true
}

/// A logout found a quit already waiting: it now runs on the session's clock.
fn join_ending_session(app: &AppHandle) {
    let waiting = QUIT_RUN.lock().unwrap().as_mut().map(|run| {
        run.system = true;
        (run.id, run.stage)
    });
    if let Some((id, Stage::Confirming)) = waiting {
        watch_stage(app, id, SYSTEM_CONFIRM_TIMEOUT);
    }
}

/// One window's running turns, unsaved files and text that was not sent, counted before anything is killed.
#[tauri::command]
pub fn quit_poll_reply(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    turns: Vec<String>,
    unsaved: u32,
    drafts: Vec<String>,
) {
    let next = record_reply(
        &mut QUIT_RUN.lock().unwrap(),
        id,
        window.label(),
        turns,
        unsaved,
        drafts,
    );
    match next {
        Next::Confirm => start_confirm(&app, id),
        Next::Commit => start_commit(&app, id),
        Next::AskHere => ask_in(&app, id, window.label()),
        _ => {}
    }
}

/// Bring a parked dialog back into view. The run cannot be restarted, and with
/// close-to-tray the user cannot close that window to clear it either.
fn resurface_prompt(app: &AppHandle) {
    let label = {
        let guard = QUIT_RUN.lock().unwrap();
        let Some(run) = guard.as_ref() else { return };
        if run.stage != Stage::Confirming {
            return;
        }
        run.prompt.clone()
    };
    let Some(window) = label.and_then(|label| app.get_webview_window(&label)) else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// The answer to the one dialog the whole app gets to show.
#[tauri::command]
pub fn quit_decision(app: AppHandle, window: WebviewWindow, id: u32, confirmed: bool) {
    let save_failed = {
        let guard = QUIT_RUN.lock().unwrap();
        let Some(run) = guard.as_ref() else { return };
        if !takes_answer(run, id, window.label(), confirmed) {
            return;
        }
        !run.failed.is_empty()
    };
    match (confirmed, save_failed) {
        // "Quit anyway": saving was already tried.
        (true, true) => start_last_look(&app, id),
        (true, false) => start_commit(&app, id),
        (false, _) => abandon(&app, id),
    }
}

/// One window has saved, or says why it could not. The last one out turns the
/// lights off, so a slow window cannot lose its workspace to a faster exit.
#[tauri::command]
pub fn quit_ready(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    error: Option<String>,
    last_look: Option<u32>,
) {
    let next = record_ready(
        &mut QUIT_RUN.lock().unwrap(),
        id,
        window.label(),
        error,
        last_look,
    );
    match next {
        Next::Exit => confirm_quit(app),
        Next::AskUnsaved => ask_save_failed(&app, id),
        Next::Recount => {
            let labels = workspace_labels(&app);
            if open_recount(&mut QUIT_RUN.lock().unwrap(), id, labels) {
                let _ = app.emit(QUIT_POLL, id);
            }
        }
        _ => {}
    }
}

/// Some window could not save. Never drop the quit silently: say so and ask.
fn ask_save_failed(app: &AppHandle, id: u32) {
    let Some((label, error)) = open_save_question(&mut QUIT_RUN.lock().unwrap(), id) else {
        return;
    };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    show_question(app, id, &label, Some(error));
}

/// A window that closes mid-quit must not be waited on forever.
pub fn forget_quit_window(app: &AppHandle, label: &str) {
    let (id, next) = {
        let mut guard = QUIT_RUN.lock().unwrap();
        let Some(id) = guard.as_ref().map(|run| run.id) else {
            return;
        };
        (id, drop_window(&mut guard, label))
    };
    match next {
        Next::Confirm => start_confirm(app, id),
        Next::Exit => confirm_quit(app.clone()),
        Next::AskUnsaved => ask_save_failed(app, id),
        Next::Abort => abandon(app, id),
        Next::Commit => start_commit(app, id),
        Next::Wait | Next::Recount | Next::AskHere => {}
    }
}

fn start_confirm(app: &AppHandle, id: u32) {
    let Some(ask) = close_poll(&mut QUIT_RUN.lock().unwrap(), id) else {
        return;
    };
    if !ask {
        start_commit(app, id);
        return;
    }
    if workspace_windows(app).is_empty() {
        confirm_quit(app.clone());
        return;
    }
    // Tray Quit arrives with every window hidden, and a dialog parented to a
    // hidden window cannot be answered.
    let _ = show_hidden_or_open_new(app);
    let replied = {
        let guard = QUIT_RUN.lock().unwrap();
        guard
            .as_ref()
            .filter(|run| run.id == id)
            .map(|run| run.replied.clone())
            .unwrap_or_default()
    };
    let Some(label) = prompt_window(app, &replied) else {
        confirm_quit(app.clone());
        return;
    };
    ask_in(app, id, &label);
}

fn ask_in(app: &AppHandle, id: u32, label: &str) {
    if set_prompt(&mut QUIT_RUN.lock().unwrap(), id, label) {
        show_question(app, id, label, None);
    }
}

/// Each window asked gets the whole time to answer.
fn set_prompt(slot: &mut Option<QuitRun>, id: u32, label: &str) -> bool {
    let Some(run) = slot
        .as_mut()
        .filter(|run| run.id == id && run.stage == Stage::Confirming)
    else {
        return false;
    };
    run.prompt = Some(label.to_string());
    run.step += 1;
    true
}

fn show_question(app: &AppHandle, id: u32, label: &str, save_error: Option<String>) {
    let (payload, wait) = {
        let guard = QUIT_RUN.lock().unwrap();
        let Some(run) = guard.as_ref().filter(|run| run.id == id) else {
            return;
        };
        let payload = QuitConfirm {
            id,
            // Silence counts as a running turn, but the question names it for what it is.
            in_flight: run.in_flight.saturating_sub(run.silent.len() as u32),
            silent: run.silent.len() as u32,
            unsaved: run.unsaved,
            drafts: run.drafts.len() as u32,
            relaunch: run.relaunch,
            save_error,
        };
        (payload, confirm_timeout(run))
    };
    if app
        .emit_to(EventTarget::webview_window(label), QUIT_CONFIRM, payload)
        .is_err()
    {
        abandon(app, id);
        return;
    }
    watch_stage(app, id, wait);
}

/// A window that does not answer is not waited on for long: the person already chose to quit.
fn start_last_look(app: &AppHandle, id: u32) {
    let labels = workspace_labels(app);
    let empty = labels.is_empty();
    let Some((look, named)) = open_last_look(&mut QUIT_RUN.lock().unwrap(), id, labels) else {
        return;
    };
    if empty {
        confirm_quit(app.clone());
        return;
    }
    let _ = app.emit(QUIT_LAST_LOOK, LastLook { id, look, named });
    watch_stage(app, id, POLL_TIMEOUT);
}

fn start_commit(app: &AppHandle, id: u32) {
    let labels = workspace_labels(app);
    let empty = labels.is_empty();
    if !open_commit(&mut QUIT_RUN.lock().unwrap(), id, labels) {
        return;
    }
    if empty {
        confirm_quit(app.clone());
        return;
    }
    // Same here: the windows that did receive it still deserve their save, so
    // the commit timeout is the backstop rather than exiting on the spot.
    let _ = app.emit(QUIT_COMMIT, id);
    watch_stage(app, id, COMMIT_TIMEOUT);
}

/// Prefer the window the user is looking at; any window beats none.
///
/// Only among windows that answered the poll, though: replying proves their
/// listeners are live. A window still booting would swallow the dialog, and
/// confirming has nothing to time out on.
fn prompt_window(app: &AppHandle, replied: &HashSet<String>) -> Option<String> {
    let windows = app.webview_windows();
    let labels = workspace_labels(app);
    let answered: Vec<String> = labels
        .iter()
        .filter(|label| replied.contains(*label))
        .cloned()
        .collect();
    let pool = if answered.is_empty() {
        &labels
    } else {
        &answered
    };
    let focused = pool.iter().find(|label| {
        windows
            .get(*label)
            .is_some_and(|window| window.is_focused().unwrap_or(false))
    });
    if let Some(label) = focused {
        return Some(label.clone());
    }
    let visible = pool.iter().find(|label| {
        windows
            .get(*label)
            .is_some_and(|window| window.is_visible().unwrap_or(false))
    });
    if let Some(label) = visible {
        return Some(label.clone());
    }
    pool.first().cloned()
}

/// Nothing waits forever. A person may quit without a webview that never answered; with no answer
/// at all the quit is called off, which also tells an ending session no, because nothing is lost.
fn watch_stage(app: &AppHandle, id: u32, wait: Duration) {
    let Some(step) = QUIT_RUN
        .lock()
        .unwrap()
        .as_ref()
        .filter(|run| run.id == id)
        .map(|run| run.step)
    else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        let stalled = QUIT_RUN
            .lock()
            .unwrap()
            .as_ref()
            .filter(|run| run.id == id && run.step == step)
            .map(|run| (run.stage, !run.failed.is_empty(), unanswered(run)));
        match stalled {
            None => {}
            Some((Stage::Polling, ..)) => start_confirm(&app, id),
            Some((Stage::Committing, true, _)) => ask_save_failed(&app, id),
            Some((Stage::Committing, false, _)) => {
                let overdue = mark_save_overdue(&mut QUIT_RUN.lock().unwrap(), id);
                if overdue {
                    ask_save_failed(&app, id)
                } else {
                    confirm_quit(app)
                }
            }
            Some((Stage::Confirming, _, Unanswered::Commit)) => start_commit(&app, id),
            Some((Stage::Confirming, _, Unanswered::Abandon)) => abandon(&app, id),
        }
    });
}

/// The app keeps running: every window goes back to normal, and whoever asked
/// for the quit is told no.
fn abandon(app: &AppHandle, id: u32) {
    {
        let mut guard = QUIT_RUN.lock().unwrap();
        if !guard.as_ref().is_some_and(|run| run.id == id) {
            return;
        }
        *guard = None;
    }
    SYSTEM_QUIT.store(false, Ordering::SeqCst);
    let _ = app.emit(QUIT_ABORTED, ());
    if let Some(waiter) = RELAUNCH_WAITER.lock().unwrap().take() {
        let _ = waiter.try_send(false);
    }
    #[cfg(target_os = "macos")]
    if TERMINATE_WAITING.swap(false, Ordering::SeqCst) {
        crate::quit_macos::reply(false);
    }
}

/// Persist already happened in JS. Show windows so window-state doesn't save hidden.
pub fn confirm_quit(app: AppHandle) {
    let relaunch = QUIT_RUN
        .lock()
        .unwrap()
        .take()
        .is_some_and(|run| run.relaunch);
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    for window in workspace_windows(&app) {
        let _ = window.show();
    }
    // Belt and braces. `RunEvent::Exit` reaps too, and it also runs before the
    // process is gone, but a macOS terminate that skips the run loop would not
    // reach it — and `kill_all`'s SIGKILL wait only works while we're alive.
    if let Some(host) = app.try_state::<crate::harness::HarnessHost>() {
        host.kill_all();
    }
    if let Some(host) = app.try_state::<crate::pty::PtyHost>() {
        host.kill_all();
    }
    // AppKit is waiting: its own termination runs `RunEvent::Exit`. A session
    // that is ending must not be answered with a relaunch.
    #[cfg(target_os = "macos")]
    if TERMINATE_WAITING.swap(false, Ordering::SeqCst) {
        crate::quit_macos::reply(true);
        return;
    }
    if relaunch {
        app.request_restart();
    } else {
        app.exit(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floating_ante_windows_are_excluded_from_workspace_lifecycle() {
        assert!(is_workspace_window("main"));
        assert!(is_workspace_window("session-123"));
        assert!(!is_workspace_window("ante-chat-first"));
        assert!(!is_workspace_window("ante-chat-second"));
        assert!(!is_workspace_window(QUICK_COMPOSER_LABEL));
        assert!(!is_workspace_window(QUICK_COMPOSER_GIT_LABEL));
    }

    #[test]
    fn background_session_creation_overrides_main_windows_visible_and_focus_defaults() {
        let mut config = tauri::utils::config::WindowConfig {
            visible: true,
            focus: true,
            ..Default::default()
        };
        configure_session_window(&mut config, false);
        assert!(!config.visible);
        assert!(!config.focus);
    }

    #[test]
    fn explicit_reveal_creates_a_visible_focused_session_window() {
        let mut config = tauri::utils::config::WindowConfig {
            visible: false,
            focus: false,
            ..Default::default()
        };
        configure_session_window(&mut config, true);
        assert!(config.visible);
        assert!(config.focus);
    }

    fn polling(labels: &[&str]) -> Option<QuitRun> {
        let mut slot = None;
        let owned = labels.iter().map(|label| label.to_string()).collect();
        assert!(begin_run(&mut slot, 1, owned, false, false));
        slot
    }

    fn turns(count: u32) -> Vec<String> {
        (0..count).map(|n| format!("chat-{n}")).collect()
    }

    fn in_flight(slot: &Option<QuitRun>) -> Option<u32> {
        slot.as_ref().map(|run| run.in_flight)
    }

    #[test]
    fn one_window_answering_does_not_decide_for_the_others() {
        let mut slot = polling(&["main", "window-2"]);
        assert_eq!(record_reply(&mut slot, 1, "main", vec![], 0, vec![]), Next::Wait);
        assert_eq!(record_reply(&mut slot, 1, "window-2", turns(2), 0, vec![]), Next::Confirm);
        assert_eq!(in_flight(&slot), Some(2));
        assert_eq!(close_poll(&mut slot, 1), Some(true));
    }

    #[test]
    fn a_window_that_never_answers_counts_as_busy() {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", vec![], 0, vec![]);
        // The poll timed out with window-2 still owing an answer.
        assert_eq!(close_poll(&mut slot, 1), Some(true));
        assert_eq!(in_flight(&slot), Some(1));
    }

    #[test]
    fn replies_from_a_stale_run_are_ignored() {
        let mut slot = polling(&["main"]);
        assert_eq!(record_reply(&mut slot, 99, "main", turns(5), 0, vec![]), Next::Wait);
        assert_eq!(in_flight(&slot), Some(0));
    }

    #[test]
    fn a_second_quit_while_polling_is_ignored() {
        let mut slot = polling(&["main"]);
        assert!(!begin_run(
            &mut slot,
            2,
            vec!["main".to_string()],
            false,
            false
        ));
        assert_eq!(slot.as_ref().map(|run| run.id), Some(1));
    }

    #[test]
    fn a_second_quit_leaves_the_open_dialog_in_charge() {
        let mut slot = polling(&["main"]);
        record_reply(&mut slot, 1, "main", turns(1), 0, vec![]);
        close_poll(&mut slot, 1);
        assert!(!begin_run(
            &mut slot,
            2,
            vec!["main".to_string()],
            false,
            false
        ));
        assert_eq!(slot.as_ref().map(|run| run.id), Some(1));
    }

    #[test]
    fn only_windows_that_answered_are_offered_the_dialog() {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "window-2", turns(1), 0, vec![]);
        // main never answered, so it is still booting or wedged: asking it
        // would leave the dialog unshown and the quit with nothing to await.
        let replied = slot.as_ref().map(|run| run.replied.clone());
        assert_eq!(replied, Some(HashSet::from(["window-2".to_string()])));
    }

    #[test]
    fn a_final_reply_and_the_timeout_cannot_both_close_the_poll() {
        let mut slot = polling(&["main"]);
        record_reply(&mut slot, 1, "main", turns(1), 0, vec![]);
        assert_eq!(close_poll(&mut slot, 1), Some(true));
        assert_eq!(close_poll(&mut slot, 1), None);
    }

    #[test]
    fn the_app_exits_only_once_every_window_has_persisted() {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", turns(1), 0, vec![]);
        record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]);
        close_poll(&mut slot, 1);
        let labels = vec!["main".to_string(), "window-2".to_string()];
        assert!(open_commit(&mut slot, 1, labels));
        assert_eq!(record_ready(&mut slot, 1, "main", None, None), Next::Wait);
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Exit);
    }

    #[test]
    fn a_window_closing_mid_poll_is_not_waited_on() {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", vec![], 0, vec![]);
        assert_eq!(drop_window(&mut slot, "window-2"), Next::Confirm);
    }

    #[test]
    fn closing_the_window_holding_the_dialog_aborts_the_quit() {
        let mut slot = polling(&["main"]);
        record_reply(&mut slot, 1, "main", turns(1), 0, vec![]);
        close_poll(&mut slot, 1);
        if let Some(run) = slot.as_mut() {
            run.prompt = Some("main".to_string());
        }
        assert_eq!(drop_window(&mut slot, "main"), Next::Abort);
    }

    #[test]
    fn another_window_closing_leaves_the_dialog_alone() {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", turns(1), 0, vec![]);
        record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]);
        close_poll(&mut slot, 1);
        if let Some(run) = slot.as_mut() {
            run.prompt = Some("main".to_string());
        }
        assert_eq!(drop_window(&mut slot, "window-2"), Next::Wait);
    }

    fn answered(in_flight: u32, unsaved: u32) -> Option<QuitRun> {
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", turns(in_flight), unsaved, vec![]);
        record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]);
        slot
    }

    #[test]
    fn unsaved_files_alone_are_asked_about_and_an_idle_app_is_not() {
        assert_eq!(close_poll(&mut answered(0, 1), 1), Some(true));
        assert_eq!(close_poll(&mut answered(0, 0), 1), Some(false));
    }

    #[test]
    fn a_failed_save_waits_for_the_others_and_then_asks() {
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        assert!(open_commit(
            &mut slot,
            1,
            vec!["main".into(), "window-2".into()]
        ));
        let committing = slot.as_ref().unwrap().step;
        assert_eq!(
            record_ready(&mut slot, 1, "main", Some("disk full".into()), None),
            Next::Wait
        );
        assert_eq!(
            record_ready(&mut slot, 1, "window-2", None, None),
            Next::AskUnsaved
        );
        assert_eq!(
            open_save_question(&mut slot, 1),
            Some(("main".into(), "disk full".into()))
        );
        let run = slot.as_ref().unwrap();
        assert!(run.stage == Stage::Confirming && run.step != committing);
        assert_eq!(run.prompt.as_deref(), Some("main"));
        assert_eq!(unanswered(run), Unanswered::Abandon);
        assert_eq!(open_save_question(&mut slot, 1), None, "asked once");
    }

    #[test]
    fn every_window_with_something_new_is_named_and_quit_anyway_looks_once_more() {
        let labels = || vec!["main".to_string(), "window-2".to_string()];
        let mut slot = answered(1, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        record_ready(&mut slot, 1, "main", Some("A started".into()), None);
        assert_eq!(record_ready(&mut slot, 1, "window-2", Some("B started".into()), None), Next::AskUnsaved);
        assert_eq!(open_save_question(&mut slot, 1), Some(("main".into(), "A started; B started".into())));

        // "Quit anyway", but another turn began while that was open.
        let (look, named) = open_last_look(&mut slot, 1, labels()).unwrap();
        assert_eq!(named, ["main", "window-2"]);
        assert_eq!(record_ready(&mut slot, 1, "main", None, Some(look)), Next::Wait);
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Wait, "a late save is no answer");
        assert_eq!(record_ready(&mut slot, 1, "window-2", Some("C started".into()), Some(look)), Next::AskUnsaved);
        assert_eq!(open_save_question(&mut slot, 1), Some(("window-2".into(), "C started".into())));

        let (again, named) = open_last_look(&mut slot, 1, labels()).unwrap();
        assert_eq!(named, ["window-2"]);
        record_ready(&mut slot, 1, "main", None, Some(again));
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, Some(look)), Next::Wait, "an answer to the look before");
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, Some(again)), Next::Exit);

        // One that does not answer any more does not keep the app open.
        let (look, _) = open_last_look(&mut slot, 1, labels()).unwrap();
        record_ready(&mut slot, 1, "main", None, Some(look));
        assert!(!mark_save_overdue(&mut slot, 1));
    }

    #[test]
    fn what_a_late_save_says_is_not_named_by_the_question_on_the_screen() {
        let labels = || vec!["main".to_string(), "window-2".to_string()];
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        record_ready(&mut slot, 1, "main", None, None);
        assert!(mark_save_overdue(&mut slot, 1));
        assert!(open_save_question(&mut slot, 1).unwrap().1.contains("still saving"));
        assert_eq!(record_ready(&mut slot, 1, "window-2", Some("A started".into()), None), Next::Wait);
        // So the last look must not take it as agreed to.
        let (look, named) = open_last_look(&mut slot, 1, labels()).unwrap();
        assert!(named.is_empty(), "{named:?}");
        record_ready(&mut slot, 1, "main", None, Some(look));
        assert_eq!(record_ready(&mut slot, 1, "window-2", Some("A started".into()), Some(look)), Next::AskUnsaved);
    }

    #[test]
    fn a_window_still_saving_is_asked_about_but_a_dead_one_is_not_waited_on() {
        let labels = || vec!["main".to_string(), "window-2".to_string()];
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        assert_eq!(record_ready(&mut slot, 1, "main", None, None), Next::Wait);
        assert!(mark_save_overdue(&mut slot, 1));
        let (label, error) = open_save_question(&mut slot, 1).unwrap();
        assert_eq!(label, "window-2");
        assert!(error.contains("still saving"), "{error}");
        // The save finishes while the question is open: every window is counted again.
        assert_eq!(record_ready(&mut slot, 1, "main", None, None), Next::Wait);
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Recount);

        // It fails instead: the question stands.
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        record_ready(&mut slot, 1, "main", None, None);
        mark_save_overdue(&mut slot, 1);
        open_save_question(&mut slot, 1);
        assert_eq!(record_ready(&mut slot, 1, "window-2", Some("disk full".into()), None), Next::Wait);
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Wait);

        // It never answered the poll, the question said so, and the user went on.
        let mut slot = polling(&["main", "window-2"]);
        record_reply(&mut slot, 1, "main", vec![], 0, vec![]);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        record_ready(&mut slot, 1, "main", None, None);
        assert!(!mark_save_overdue(&mut slot, 1));
    }

    /// Quit agreed to with one running turn; window-2 saved late, and work is being counted again.
    fn recounting() -> Option<QuitRun> {
        let labels = || vec!["main".to_string(), "window-2".to_string()];
        let mut slot = answered(1, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels());
        record_ready(&mut slot, 1, "main", None, None);
        mark_save_overdue(&mut slot, 1);
        open_save_question(&mut slot, 1);
        assert_eq!(record_reply(&mut slot, 1, "main", vec![], 0, vec![]), Next::Wait, "not asked yet");
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Recount);
        assert!(open_recount(&mut slot, 1, labels()));
        slot
    }

    #[test]
    fn a_late_save_quits_only_if_nothing_was_started_meanwhile() {
        let mut slot = recounting();
        assert_eq!(record_reply(&mut slot, 1, "main", turns(1), 0, vec![]), Next::Wait);
        assert_eq!(record_reply(&mut slot, 1, "main", vec![], 0, vec![]), Next::Wait, "counted once");
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]), Next::Commit);

        for (in_flight, unsaved) in [(2, 0), (0, 1)] {
            let mut slot = recounting();
            record_reply(&mut slot, 1, "main", turns(in_flight), unsaved, vec![]);
            assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]), Next::Wait);
            let run = slot.as_ref().unwrap();
            assert!(run.stage == Stage::Confirming, "the question stands");
            assert_eq!(unanswered(run), Unanswered::Abandon);
        }
    }

    /// Unlike a running turn, it is gone for good. The same text is asked about once.
    #[test]
    fn text_that_was_not_sent_is_asked_about_once_and_calls_a_logout_off() {
        let mut slot = polling(&["main"]);
        record_reply(&mut slot, 1, "main", vec![], 0, vec!["chat 1".into()]);
        assert_eq!(close_poll(&mut slot, 1), Some(true));
        slot.as_mut().unwrap().system = true;
        assert_eq!(unanswered(slot.as_ref().unwrap()), Unanswered::Abandon);
        for (typed, then) in [("chat 1", Next::Commit), ("chat 2", Next::Wait)] {
            assert!(open_recount(&mut slot, 1, vec!["main".into()]));
            assert_eq!(record_reply(&mut slot, 1, "main", vec![], 0, vec![typed.into()]), then, "{typed}");
        }
    }

    #[test]
    fn a_late_save_asks_again_when_another_turn_took_the_agreed_ones_place() {
        let mut slot = recounting();
        record_reply(&mut slot, 1, "main", vec!["chat-0 next".into()], 0, vec![]);
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]), Next::Wait);
        assert!(slot.as_ref().unwrap().stage == Stage::Confirming, "the question stands");
    }

    #[test]
    fn a_window_that_closes_during_the_recount_is_not_waited_on() {
        // window-2 shows the question, so main is the one that may go.
        let mut slot = recounting();
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]), Next::Wait);
        assert_eq!(drop_window(&mut slot, "main"), Next::Commit);

        let mut slot = recounting();
        record_reply(&mut slot, 1, "window-2", vec!["new".into()], 0, vec![]);
        assert_eq!(drop_window(&mut slot, "main"), Next::Wait, "new work is still asked about");
    }

    #[test]
    fn cancel_still_counts_while_saving_again_after_a_late_save() {
        let mut slot = recounting();
        assert!(takes_answer(slot.as_ref().unwrap(), 1, "window-2", true));
        open_commit(&mut slot, 1, vec!["main".into(), "window-2".into()]);
        let run = slot.as_ref().unwrap();
        assert!(run.failed.is_empty(), "the late save is settled");
        assert!(takes_answer(run, 1, "window-2", false));
        assert!(!takes_answer(run, 1, "window-2", true));
        assert!(!takes_answer(run, 1, "main", false));
    }

    #[test]
    fn a_save_that_fails_as_time_runs_out_is_not_passed_over() {
        let labels = vec!["main".to_string(), "window-2".to_string()];
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        open_commit(&mut slot, 1, labels);
        record_ready(&mut slot, 1, "main", Some("disk full".into()), None);
        assert!(mark_save_overdue(&mut slot, 1));
        assert_eq!(open_save_question(&mut slot, 1), Some(("main".into(), "disk full".into())));
        assert_eq!(record_ready(&mut slot, 1, "window-2", None, None), Next::Wait);
    }

    /// A logout; main answered that it is idle, window-2 said nothing in time.
    fn logout_with_a_silent_window() -> Option<QuitRun> {
        let mut slot = polling(&["main", "window-2"]);
        slot.as_mut().unwrap().system = true;
        record_reply(&mut slot, 1, "main", vec![], 0, vec![]);
        assert_eq!(close_poll(&mut slot, 1), Some(true), "it is asked about");
        slot
    }

    #[test]
    fn a_logout_does_not_go_on_without_a_silent_window_unless_someone_says_so() {
        let mut slot = logout_with_a_silent_window();
        assert!(set_prompt(&mut slot, 1, "main"));
        let run = slot.as_ref().unwrap();
        // It may have unsaved files, so no answer calls the logout off, in bounded time.
        assert_eq!(
            (confirm_timeout(run), unanswered(run)),
            (SYSTEM_CONFIRM_TIMEOUT, Unanswered::Abandon)
        );
        // The window that did answer decides for both; then the dead one is not waited on.
        assert!(takes_answer(run, 1, "main", true));
        open_commit(&mut slot, 1, vec!["main".into(), "window-2".into()]);
        assert_eq!(record_ready(&mut slot, 1, "main", None, None), Next::Wait);
        assert!(!mark_save_overdue(&mut slot, 1));
    }

    #[test]
    fn a_late_answer_to_the_poll_counts() {
        // Nothing unsaved after all: the logout may go on by itself again.
        let mut slot = logout_with_a_silent_window();
        set_prompt(&mut slot, 1, "main");
        assert_eq!(record_reply(&mut slot, 1, "window-2", turns(2), 0, vec![]), Next::Wait);
        assert_eq!(in_flight(&slot), Some(2));
        assert_eq!(unanswered(slot.as_ref().unwrap()), Unanswered::Commit);
        // It is known to be alive now, so a slow save there is asked about.
        open_commit(&mut slot, 1, vec!["main".into(), "window-2".into()]);
        record_ready(&mut slot, 1, "main", None, None);
        assert!(mark_save_overdue(&mut slot, 1));
        assert_eq!(open_save_question(&mut slot, 1).unwrap().0, "window-2");

        // An unsaved file: no answer still means no.
        let mut slot = logout_with_a_silent_window();
        set_prompt(&mut slot, 1, "main");
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 1, vec![]), Next::Wait);
        assert_eq!(slot.as_ref().unwrap().unsaved, 1);
        assert_eq!(unanswered(slot.as_ref().unwrap()), Unanswered::Abandon);

        // Late even for the question: it answers while the others save.
        let mut slot = logout_with_a_silent_window();
        set_prompt(&mut slot, 1, "main");
        open_commit(&mut slot, 1, vec!["main".into(), "window-2".into()]);
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 1, vec![]), Next::Wait);
        record_ready(&mut slot, 1, "main", None, None);
        assert!(mark_save_overdue(&mut slot, 1), "alive, so its save is waited for");
    }

    #[test]
    fn the_first_window_to_wake_up_asks_when_none_could() {
        let mut slot = polling(&["main", "window-2"]);
        slot.as_mut().unwrap().system = true;
        close_poll(&mut slot, 1);
        set_prompt(&mut slot, 1, "main");
        assert_eq!(unanswered(slot.as_ref().unwrap()), Unanswered::Abandon);
        let step = slot.as_ref().unwrap().step;
        assert_eq!(record_reply(&mut slot, 1, "window-2", vec![], 0, vec![]), Next::AskHere);
        assert!(set_prompt(&mut slot, 1, "window-2"));
        let run = slot.as_ref().unwrap();
        assert!(run.step != step, "the first deadline does not end this question");
        assert!(takes_answer(run, 1, "window-2", true) && !takes_answer(run, 1, "main", true));
        // The one asked first closes: only window-2 is left, and it did answer.
        assert_eq!(drop_window(&mut slot, "main"), Next::Wait);
        assert_eq!(in_flight(&slot), Some(0));
        assert_eq!(unanswered(slot.as_ref().unwrap()), Unanswered::Commit);
    }

    #[test]
    fn a_window_nobody_was_told_about_is_asked_about_before_its_save_is_skipped() {
        let mut slot = answered(0, 0);
        close_poll(&mut slot, 1);
        // window-3 opened after the poll.
        open_commit(&mut slot, 1, vec!["main".into(), "window-3".into()]);
        record_ready(&mut slot, 1, "main", None, None);
        assert!(mark_save_overdue(&mut slot, 1));
    }

    #[test]
    fn an_ending_session_is_never_held_forever_and_never_drops_unsaved_files() {
        let mut slot = answered(2, 0);
        close_poll(&mut slot, 1);
        let run = slot.as_mut().unwrap();
        assert_eq!(
            (confirm_timeout(run), unanswered(run)),
            (CONFIRM_TIMEOUT, Unanswered::Abandon)
        );
        run.system = true;
        assert_eq!(
            (confirm_timeout(run), unanswered(run)),
            (SYSTEM_CONFIRM_TIMEOUT, Unanswered::Commit)
        );
        run.unsaved = 1;
        assert_eq!(unanswered(run), Unanswered::Abandon);
    }
}
