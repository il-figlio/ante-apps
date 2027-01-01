//! Voice dictation commands, a thin layer over `crates/ante-voice` (VOICE_SPEC 1.5).
//!
//! Audio is captured and transcribed on this Mac by the voice helper (`voice_helper.rs`, `crates/ante-voice-helper`),
//! a separate signed app that alone holds the microphone entitlement. This process never opens an audio device.
//! Only a 0..1 level, the elapsed time and the final text ever reach the webview: no command returns audio
//! samples and no command takes a path. Nothing here
//! logs a transcript, dictionary term or audio. Dictation never sends: the commands return text and the UI
//! puts it in the composer.
//!
//! With neither `voice-core` nor `voice` built (or off macOS), the same commands exist and report
//! `available: false`, so the UI renders no button. `voice-core` and `voice` both build the helper client; the
//! app never links whisper.cpp or CoreAudio, so neither needs CMake.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, WebviewWindow};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    pub available: bool,
    /// "granted" | "denied" | "undetermined"
    pub permission: &'static str,
    pub model_ready: bool,
    pub input_device: bool,
    pub reason: Option<&'static str>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VoiceEvent {
    #[serde(rename_all = "camelCase")]
    Level { level: f32, elapsed_ms: u64 },
    /// The 120 s limit was reached; the UI finishes the take.
    Limit,
    /// The device was lost or capture failed mid-take; the take is discarded.
    Error { code: &'static str },
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VoiceResult {
    pub text: String,
    pub seconds: f32,
    /// True when the take was cancelled while processing: nothing may be inserted.
    pub cancelled: bool,
}

pub const MAIN_WINDOW: &str = "main";

/// Dictionary editing is for the main window only (it is personal data).
fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN_WINDOW {
        Ok(())
    } else {
        Err("forbidden".into())
    }
}

/// A take belongs to the window that started it (V-F2). `owner` is the label recorded at `start`.
/// A caller that is not the owner gets exactly the answer a caller gets when nothing is recording, so
/// one window cannot finish, cancel or even detect another window's take.
fn authorize_take(owner: Option<&str>, caller: &str) -> Result<(), String> {
    match owner {
        Some(label) if label == caller => Ok(()),
        _ => Err("not-recording".into()),
    }
}

/// File in the app data folder that records the owner's "keep a history" choice. Rust holds the
/// setting (the webview mirrors it through `voice_history_set`, main window only), so a webview that
/// was told to append cannot create history the owner has not turned on (V3).
const HISTORY_FLAG: &str = "voice-history-enabled";

fn history_enabled(dir: &std::path::Path) -> bool {
    dir.join(HISTORY_FLAG).is_file()
}

fn set_history_enabled(dir: &std::path::Path, on: bool) -> Result<(), String> {
    let path = dir.join(HISTORY_FLAG);
    if on {
        std::fs::create_dir_all(dir).map_err(|_| "failed".to_string())?;
        std::fs::write(path, b"1").map_err(|_| "failed".to_string())
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("failed".into()),
        }
    }
}

/// `voice_history_append` is for workspace windows (main included) and only while the history setting
/// is on. Preview, quick-composer popups, chat and remote windows are refused.
fn check_history_append(label: &str, dir: &std::path::Path) -> Result<(), String> {
    if !crate::window::is_workspace_window(label) {
        return Err("forbidden".into());
    }
    if !history_enabled(dir) {
        return Err("history-off".into());
    }
    Ok(())
}

fn data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map_err(|_| "failed".to_string())
}

// ---------------------------------------------------------------------------------------------------------
// Real implementation: a client of the voice helper. This process never opens an audio device.

#[cfg(all(feature = "voice-core", target_os = "macos"))]
mod real {
    use super::*;
    use crate::voice_helper::{self as helper, Client, Event, Sink};
    use ante_voice::ipc::{Permission, SERVICE};
    use ante_voice::{dictionary::Dictionary, history, ipc};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// After a take the connection stays open this long, so a second press does not wait for launchd; then it is
    /// closed and the helper (with its speech model in memory) exits by itself.
    const IDLE: Duration = Duration::from_secs(8);

    #[derive(Default)]
    pub struct VoiceState {
        live: Mutex<Option<Arc<Client>>>,
        /// The last microphone state the helper reported, kept while no connection is open.
        last: Mutex<Option<Permission>>,
        /// Held for the whole slow part of [`connect`] (verifying and copying the helper, loading the agent, waiting for
        /// `ready`) so two callers do not both do it. Only worker threads take it. `live` is never held across that work,
        /// because the main thread reads it (window focus loss, cancel).
        connecting: Mutex<()>,
    }

    pub fn init(app: &AppHandle) {
        app.manage(VoiceState::default());
    }

    fn live_client(app: &AppHandle) -> Option<Arc<Client>> {
        let state = app.try_state::<VoiceState>()?;
        let live = state.live.lock().ok()?;
        live.as_ref().filter(|c| c.alive()).cloned()
    }

    fn remember(app: &AppHandle, client: &Client) {
        if let Some(state) = app.try_state::<VoiceState>() {
            *state.last.lock().unwrap() = Some(client.cached().permission);
        }
    }

    /// Close the connection when nothing has used it for a while. Blocking calls in flight hold their own reference,
    /// so a connection that is in use is never closed.
    fn close_when_idle(app: &AppHandle) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(IDLE + Duration::from_millis(500));
            let Some(state) = app.try_state::<VoiceState>() else { return };
            let Ok(mut live) = state.live.lock() else { return };
            let Some(client) = live.as_ref() else { return };
            if client.owner().is_none() && Arc::strong_count(client) == 1 && client.idle_for() >= IDLE {
                *state.last.lock().unwrap() = Some(client.cached().permission);
                *live = None;
            }
        });
    }

    /// The helper, made ready and connected if it is not already. Blocking: it verifies and (re)installs the copy,
    /// loads the LaunchAgent, and connects to the Mach service, which makes launchd start the helper.
    fn connect(app: &AppHandle) -> Result<Arc<Client>, &'static str> {
        if let Some(c) = live_client(app) {
            return Ok(c);
        }
        let state = app.state::<VoiceState>();
        let _one_at_a_time = state.connecting.lock().map_err(|_| "failed")?;
        // Someone may have connected while this call waited.
        if let Some(c) = live_client(app) {
            return Ok(c);
        }
        *state.live.lock().map_err(|_| "failed")? = None;
        if !helper::supported() {
            return Err("os-unsupported");
        }
        let resources = app.path().resource_dir().map_err(|_| "failed")?;
        let embedded = helper::embedded(&resources).ok_or("model-missing")?;
        let root = data_dir(app).map_err(|_| "failed")?.join(helper::INSTALL_DIR);
        let (copy, replaced) = helper::ensure_installed(&embedded, &root)?;
        let home = app.path().home_dir().map_err(|_| "failed")?;
        helper::ensure_agent(&helper::agents_dir(&home), helper::AGENT_LABEL, SERVICE, &copy.join(helper::HELPER_EXE), replaced, &helper::System)?;
        let client = Arc::new(Client::connect(ante_voice::client::xpc_link(SERVICE)?)?);
        *state.live.lock().map_err(|_| "failed")? = Some(client.clone());
        Ok(client)
    }

    /// Turn voice off: end any take, close the connection, unload the LaunchAgent and delete its plist. The copy of the
    /// helper stays (and so does the owner's microphone grant) so turning voice on again is quick.
    pub fn release(app: &AppHandle) {
        let state = app.try_state::<VoiceState>();
        // Wait out a connect in progress, and keep new ones out until the agent is gone, so none loads it again.
        let _one_at_a_time = state.as_ref().map(|s| s.connecting.lock());
        let client = state.as_ref().and_then(|s| s.live.lock().ok().and_then(|mut live| live.take()));
        if let Some(client) = client {
            client.cancel();
        }
        let Ok(home) = app.path().home_dir() else { return };
        let dir = helper::agents_dir(&home);
        if helper::agent_installed(&dir, helper::AGENT_LABEL) {
            helper::remove_agent(&dir, helper::AGENT_LABEL, &helper::System);
        }
    }

    pub fn status(app: &AppHandle) -> VoiceStatus {
        let present = app.path().resource_dir().ok().and_then(|d| helper::embedded(&d)).is_some();
        let supported = helper::supported();
        let last = app.try_state::<VoiceState>().and_then(|s| *s.last.lock().unwrap());
        // A running helper is asked every time: the grant may have changed in System Settings since the last answer,
        // and a remembered denial must not outlive that. With no connection, only a remembered denial is worth waking
        // the helper for; otherwise the first press finds out.
        let client = live_client(app).or_else(|| (present && supported && last == Some(Permission::Denied)).then(|| connect(app).ok()).flatten());
        let (permission, input_device) = match client {
            Some(c) => {
                let fresh = c.refresh_status();
                remember(app, &c);
                close_when_idle(app);
                (fresh.permission.as_str(), fresh.input_device)
            }
            None => (last.unwrap_or(Permission::Undetermined).as_str(), true),
        };
        let reason = if !present {
            Some("model-missing")
        } else if !supported {
            Some("os-unsupported")
        } else if !input_device {
            Some("no-microphone")
        } else {
            None
        };
        VoiceStatus { available: present && supported, permission, model_ready: present, input_device, reason }
    }

    fn fixed(code: &'static str) -> String {
        code.to_string()
    }

    pub async fn start(app: AppHandle, window: WebviewWindow, channel: Channel<VoiceEvent>) -> Result<(), String> {
        let label = window.label().to_string();
        let channel = Mutex::new(channel);
        let sink: Sink = Arc::new(move |event| {
            let event = match event {
                Event::Level { level, elapsed_ms } => VoiceEvent::Level { level, elapsed_ms },
                Event::Limit => VoiceEvent::Limit,
                Event::Error { code } => VoiceEvent::Error { code },
            };
            if let Ok(channel) = channel.lock() {
                let _ = channel.send(event);
            }
        });
        let again = app.clone();
        let started = tauri::async_runtime::spawn_blocking(move || {
            let client = connect(&app)?;
            let started = client.start(&label, sink);
            remember(&app, &client);
            started
        })
        .await
        .map_err(|_| "failed".to_string())?;
        if started.is_err() {
            close_when_idle(&again);
        }
        started.map_err(fixed)
    }

    pub async fn finish(app: AppHandle, caller: &str) -> Result<VoiceResult, String> {
        let client = live_client(&app).ok_or_else(|| "not-recording".to_string())?;
        // Check before ending anything: a refused caller must leave the owner's take untouched.
        authorize_take(client.owner().as_deref(), caller)?;
        // A dictionary that fails to load is an error, never a silent fallback to "no dictionary".
        let dictionary = Dictionary::load(&data_dir(&app)?).map_err(|e| ipc::code(&e).to_string())?;
        let take = tauri::async_runtime::spawn_blocking(move || client.finish(dictionary)).await.map_err(|_| "failed".to_string())?;
        close_when_idle(&app);
        let take = take.map_err(fixed)?;
        Ok(VoiceResult { text: take.text, seconds: take.seconds, cancelled: take.cancelled })
    }

    /// A window's own cancel (the command): only the window that started the take can end it.
    pub fn cancel_for(app: &AppHandle, caller: &str) {
        let Some(client) = live_client(app) else { return };
        if authorize_take(client.owner().as_deref(), caller).is_ok() {
            client.cancel();
            close_when_idle(app);
        }
    }

    /// Cancel when the window that owns the take loses focus, hides or closes.
    pub fn window_gone(app: &AppHandle, label: &str) {
        let Some(client) = live_client(app) else { return };
        if client.owner().as_deref() == Some(label) {
            client.cancel();
            close_when_idle(app);
        }
    }

    pub fn dictionary_get(app: &AppHandle) -> Result<Dictionary, String> {
        Dictionary::load(&data_dir(app)?).map_err(|e| ipc::code(&e).to_string())
    }
    pub fn dictionary_put(app: &AppHandle, dictionary: Dictionary) -> Result<(), String> {
        dictionary.save(&data_dir(app)?).map_err(|e| ipc::code(&e).to_string())
    }
    pub fn history_append(app: &AppHandle, label: &str, text: &str, seconds: f32) -> Result<(), String> {
        check_history_append(label, &data_dir(app)?)?;
        let stamp = rfc3339_now();
        history::append(&data_dir(app)?, &stamp, seconds, text).map_err(|e| ipc::code(&e).to_string())
    }
    pub fn history_set(app: &AppHandle, on: bool) -> Result<(), String> {
        set_history_enabled(&data_dir(app)?, on)
    }
    pub fn history_get(app: &AppHandle) -> Result<String, String> {
        history::read(&data_dir(app)?).map_err(|e| ipc::code(&e).to_string())
    }
    pub fn history_clear(app: &AppHandle) -> Result<(), String> {
        history::clear(&data_dir(app)?).map_err(|e| ipc::code(&e).to_string())
    }

    /// UTC timestamp without a date crate: civil-from-days over the Unix epoch.
    fn rfc3339_now() -> String {
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
        let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let y = yoe + era * 400 + i64::from(m <= 2);
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
    }
}

// ---------------------------------------------------------------------------------------------------------
// Compiled-out implementation: same commands, nothing available.

#[cfg(not(all(feature = "voice-core", target_os = "macos")))]
mod real {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Default, Serialize, Deserialize)]
    pub struct Dictionary {
        pub terms: Vec<serde_json::Value>,
    }

    pub fn init(_: &AppHandle) {}
    pub fn release(_: &AppHandle) {}
    pub fn status(_: &AppHandle) -> VoiceStatus {
        VoiceStatus { available: false, permission: "undetermined", model_ready: false, input_device: false, reason: Some("not-built") }
    }
    pub async fn start(_: AppHandle, _: WebviewWindow, _: Channel<VoiceEvent>) -> Result<(), String> {
        Err("not-built".into())
    }
    pub async fn finish(_: AppHandle, _: &str) -> Result<VoiceResult, String> {
        Err("not-built".into())
    }
    pub fn cancel(_: &AppHandle) {}
    pub fn cancel_for(_: &AppHandle, _: &str) {}
    pub fn window_gone(_: &AppHandle, _: &str) {}
    pub fn dictionary_get(_: &AppHandle) -> Result<Dictionary, String> {
        Err("not-built".into())
    }
    pub fn dictionary_put(_: &AppHandle, _: Dictionary) -> Result<(), String> {
        Err("not-built".into())
    }
    pub fn history_append(_: &AppHandle, _: &str, _: &str, _: f32) -> Result<(), String> {
        Err("not-built".into())
    }
    pub fn history_set(_: &AppHandle, _: bool) -> Result<(), String> {
        Err("not-built".into())
    }
    pub fn history_get(_: &AppHandle) -> Result<String, String> {
        Err("not-built".into())
    }
    pub fn history_clear(_: &AppHandle) -> Result<(), String> {
        Err("not-built".into())
    }
}

pub fn init(app: &AppHandle) {
    real::init(app);
}

/// Called from the window event hook: blur, hide or close of the window that owns a take cancels it.
pub fn window_gone(app: &AppHandle, label: &str) {
    real::window_gone(app, label);
}

/// Voice was turned off in Settings: unload the helper's LaunchAgent and remove its plist (main window only).
#[tauri::command]
pub async fn voice_release(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || real::release(&app)).await.map_err(|_| "failed".to_string())
}

/// Whether this build can take dictation at all. Asks nothing and starts nothing.
#[tauri::command]
pub fn voice_built() -> bool {
    cfg!(all(feature = "voice-core", target_os = "macos"))
}

/// Asks the helper, so it runs off the main thread.
#[tauri::command]
pub async fn voice_status(app: AppHandle) -> VoiceStatus {
    tauri::async_runtime::spawn_blocking(move || real::status(&app)).await.unwrap_or(VoiceStatus {
        available: false,
        permission: "undetermined",
        model_ready: false,
        input_device: false,
        reason: Some("failed"),
    })
}

#[tauri::command]
pub async fn voice_start(app: AppHandle, window: WebviewWindow, channel: Channel<VoiceEvent>) -> Result<(), String> {
    real::start(app, window, channel).await
}

#[tauri::command]
pub async fn voice_finish(app: AppHandle, window: WebviewWindow) -> Result<VoiceResult, String> {
    let caller = window.label().to_string();
    real::finish(app, &caller).await
}

#[tauri::command]
pub fn voice_cancel(app: AppHandle, window: WebviewWindow) {
    real::cancel_for(&app, window.label());
}

#[tauri::command]
pub fn voice_dictionary_get(app: AppHandle, window: WebviewWindow) -> Result<serde_json::Value, String> {
    require_main(&window)?;
    let d = real::dictionary_get(&app)?;
    serde_json::to_value(d).map_err(|_| "failed".to_string())
}

#[tauri::command]
pub fn voice_dictionary_put(app: AppHandle, window: WebviewWindow, dictionary: serde_json::Value) -> Result<(), String> {
    require_main(&window)?;
    let d = serde_json::from_value(dictionary).map_err(|_| "dictionary-invalid".to_string())?;
    real::dictionary_put(&app, d)
}

/// Record one inserted take: workspace windows only, and only while the history setting (held here, in
/// Rust) is on.
#[tauri::command]
pub fn voice_history_append(app: AppHandle, window: WebviewWindow, text: String, seconds: f32) -> Result<(), String> {
    real::history_append(&app, window.label(), &text, seconds)
}

/// Mirror the owner's "keep a history" switch into Rust (main window only).
#[tauri::command]
pub fn voice_history_set(app: AppHandle, window: WebviewWindow, enabled: bool) -> Result<(), String> {
    require_main(&window)?;
    real::history_set(&app, enabled)
}

#[tauri::command]
pub fn voice_history_get(app: AppHandle, window: WebviewWindow) -> Result<String, String> {
    require_main(&window)?;
    real::history_get(&app)
}

#[tauri::command]
pub fn voice_history_clear(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    real::history_clear(&app)
}

/// Open System Settings > Privacy & Security > Microphone.
#[tauri::command]
pub fn voice_open_microphone_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        return open::that("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone").map_err(|_| "failed".to_string());
    }
    #[allow(unreachable_code)]
    Err("unsupported".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);
    impl Dir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("ante-voice-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Dir(p)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// V-F2: only the window that started the take can finish or cancel it, and everyone else gets the
    /// same answer as when nothing is recording.
    #[test]
    fn a_take_can_only_be_ended_by_the_window_that_started_it() {
        assert_eq!(authorize_take(Some("main"), "main"), Ok(()));
        let nothing = authorize_take(None, "main");
        assert_eq!(nothing, Err("not-recording".to_string()));
        for other in ["quick-composer", "main-2", "preview-1", "ante-chat", ""] {
            assert_eq!(authorize_take(Some("main"), other), nothing, "{other} learned something about main's take");
        }
    }

    /// The commands pass the caller's window, and refuse before they end the owner's take.
    #[test]
    fn finish_cancel_and_history_commands_carry_the_calling_window() {
        let (code, _) = include_str!("voice.rs").split_once("#[cfg(test)]").unwrap();
        for name in ["voice_finish", "voice_cancel", "voice_history_append"] {
            let line = code.lines().find(|l| l.contains(&format!("fn {name}("))).unwrap();
            assert!(line.contains("window: WebviewWindow"), "{name} must receive the calling window");
        }
        let finish = code.split("pub async fn finish(app: AppHandle, caller: &str)").nth(1).unwrap();
        assert!(finish.find("authorize_take(").unwrap() < finish.find("client.finish(").unwrap(), "authorize before finishing");
        // `voice_status` reports the device and permission only: nothing about a take or a window.
        let status = code.split("pub fn status(app: &AppHandle)").nth(1).unwrap().split("fn fixed").next().unwrap();
        assert!(!status.contains("owner") && !status.contains("label"), "voice_status must not reveal takes");
    }

    /// The app never opens an audio device: no capture, engine, AVFoundation or microphone-permission call
    /// remains in this process (the helper owns all of it).
    #[test]
    fn the_app_process_holds_no_audio_code() {
        let (code, _) = include_str!("voice.rs").split_once("#[cfg(test)]").unwrap();
        for forbidden in ["Capture::start", "capture::", "engine::", "AVCaptureDevice", "AVMediaType", "requestAccess", "cpal", "whisper_rs", "WhisperContext"] {
            assert!(!code.contains(forbidden), "voice.rs must not use {forbidden}");
        }
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("objc2-av-foundation"), "the app must not link AVFoundation");
        assert!(!manifest.contains("ante-voice/capture") && !manifest.contains("ante-voice/whisper"), "the app must not build capture or the engine");
    }

    /// V3 / V-F2: history is written only from workspace windows and only while the Rust-held setting is on.
    #[test]
    fn history_append_needs_a_workspace_window_and_the_setting() {
        let dir = Dir::new();
        // Off by default, even for the main window.
        assert_eq!(check_history_append("main", &dir.0), Err("history-off".to_string()));
        set_history_enabled(&dir.0, true).unwrap();
        assert_eq!(check_history_append("main", &dir.0), Ok(()));
        // Other windows are refused whatever the setting is.
        for label in [crate::window::QUICK_COMPOSER_LABEL, crate::window::QUICK_COMPOSER_GIT_LABEL, "ante-chat"] {
            assert_eq!(check_history_append(label, &dir.0), Err("forbidden".to_string()), "{label}");
        }
        assert_eq!(check_history_append(&format!("{}x", crate::window::ANTE_CHAT_PREFIX), &dir.0), Err("forbidden".to_string()));
        set_history_enabled(&dir.0, false).unwrap();
        assert_eq!(check_history_append("main", &dir.0), Err("history-off".to_string()));
        set_history_enabled(&dir.0, false).unwrap();
    }

    /// Only the main window can change the setting.
    #[test]
    fn only_the_main_window_sets_the_history_switch() {
        let (code, _) = include_str!("voice.rs").split_once("#[cfg(test)]").unwrap();
        let set = code.split("pub fn voice_history_set(").nth(1).unwrap();
        assert!(set.split('}').next().unwrap().contains("require_main(&window)?"));
    }

    /// The source rules of VOICE_SPEC 1.5: no command takes a path, none returns audio, none logs text.
    #[test]
    fn voice_commands_take_no_path_return_no_audio_and_log_no_text() {
        let src = include_str!("voice.rs");
        let (code, _) = src.split_once("#[cfg(test)]").unwrap();
        for line in code.lines().filter(|l| l.contains("pub fn voice_") || l.contains("pub async fn voice_")) {
            for forbidden in ["PathBuf", "&Path", "path:", "Vec<f32>", "Vec<u8>", "&[f32]"] {
                assert!(!line.contains(forbidden), "command signature `{line}` mentions {forbidden}");
            }
        }
        for forbidden in ["println!", "eprintln!", "log::", "app_log", "dbg!", "tracing::"] {
            assert!(!code.contains(forbidden), "voice.rs must not use {forbidden}");
        }
    }
}
