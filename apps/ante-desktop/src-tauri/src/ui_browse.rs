//! Opt-in browsing and computer use for agents, through browser-use's
//! ui-harness (MIT, an MCP server): the user's signed-in Chrome over CDP and,
//! through its "UI Harness Mac Tools" app, native Mac apps.
//!
//! The app does not bundle or sign ui-harness. It uses the build Ante
//! Spotlight installs (or one on PATH) and reads the same switches file
//! Spotlight does, `~/.config/ante/ui-harness.json`, so the two apps share one
//! build and one set of per-capability switches. Every capability starts off.
//!
//! Each agent session gets its own `ui-harness mcp` process (one MCP session
//! is one ui-harness worker). Every call passes [`gate`] first, which applies
//! the switches; cloud browsers, recordings and reports to Browser Use are
//! never allowed, and telemetry is pinned off in the worker's environment.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::WebviewWindow;

/// This app's key under `clients` in the shared file.
const CLIENT: &str = "ante-desktop";
/// The ui-harness release this integration was built and checked against.
pub const TESTED_VERSION: &str = "0.1.0";
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
const START_TIMEOUT: Duration = Duration::from_secs(20);
const IDLE_LIMIT: Duration = Duration::from_secs(10 * 60);
const MAC_TOOLS_APP: &str = "UI Harness Mac Tools.app";

/// The switches both apps honour. Each is off until the user turns it on.
pub const CAPABILITIES: [&str; 4] = ["chrome", "apps", "passwords", "passkeys"];

// ---------------------------------------------------------------- shared settings

pub fn settings_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(
        PathBuf::from(home)
            .join(".config")
            .join("ante")
            .join("ui-harness.json"),
    )
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Whether agents in this app may use ui-harness at all.
    pub enabled: bool,
    pub chrome: bool,
    pub apps: bool,
    pub passwords: bool,
    pub passkeys: bool,
    /// Absolute paths a packaged build records (Spotlight's installer).
    pub ui_harness: Option<String>,
    pub mac_tools: Option<String>,
}

fn read_raw(path: &Path) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

/// Anything unreadable or missing reads as off.
pub fn parse_settings(raw: &Value) -> Settings {
    let on = |path: &str| raw.pointer(path).and_then(Value::as_bool) == Some(true);
    let abs = |key: &str| {
        raw.get(key)
            .and_then(Value::as_str)
            .filter(|p| Path::new(p).is_absolute())
            .map(str::to_string)
    };
    Settings {
        enabled: on(&format!("/clients/{CLIENT}/enabled")),
        chrome: on("/capabilities/chrome"),
        apps: on("/capabilities/apps"),
        passwords: on("/capabilities/passwords"),
        passkeys: on("/capabilities/passkeys"),
        ui_harness: abs("uiHarness"),
        mac_tools: abs("macTools"),
    }
}

pub fn load_settings() -> Settings {
    settings_path()
        .map(|p| parse_settings(&read_raw(&p)))
        .unwrap_or_default()
}

/// Sets one switch (`enabled` or a capability), keeping every other field,
/// including ones Spotlight adds, untouched.
pub fn apply_switch(raw: &mut Value, switch: &str, on: bool) -> Result<(), String> {
    let root = raw.as_object_mut().ok_or("settings must be an object")?;
    root.entry("version").or_insert(json!(1));
    let (section, key) = if switch == "enabled" {
        let clients = object_at(root, "clients");
        (object_at(clients, CLIENT), "enabled")
    } else if CAPABILITIES.contains(&switch) {
        (object_at(root, "capabilities"), switch)
    } else {
        return Err(format!("Unknown switch {switch:?}"));
    };
    section.insert(key.into(), json!(on));
    Ok(())
}

fn object_at<'a>(map: &'a mut Map<String, Value>, key: &str) -> &'a mut Map<String, Value> {
    let slot = map.entry(key.to_string()).or_insert_with(|| json!({}));
    if !slot.is_object() {
        *slot = json!({});
    }
    slot.as_object_mut().expect("just made an object")
}

#[cfg(test)]
pub(crate) fn resave(path: &Path) -> Result<(), String> {
    write_settings(path, &read_raw(path))
}

fn write_settings(path: &Path, raw: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::kept::before_replacing(path, |bytes| serde_json::from_slice::<Value>(bytes).is_ok_and(|value| value.is_object()))?;
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(raw).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, format!("{text}\n")).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- the build

/// The recorded build, else `ui-harness` on the login PATH (`go install`).
fn find_binary(settings: &Settings) -> Option<PathBuf> {
    if let Some(path) = settings.ui_harness.as_deref().map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    let path = crate::harness::gui_search_path();
    std::env::split_paths(&path)
        .map(|dir| dir.join("ui-harness"))
        .find(|p| p.is_file())
}

fn find_mac_tools(settings: &Settings) -> Option<PathBuf> {
    if let Some(path) = settings.mac_tools.as_deref().map(PathBuf::from) {
        return path.is_dir().then_some(path);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    [
        Some(PathBuf::from("/Applications")),
        home.map(|h| h.join("Applications")),
    ]
    .into_iter()
    .flatten()
    .map(|dir| dir.join(MAC_TOOLS_APP))
    .find(|p| p.is_dir())
}

fn binary_version(binary: &Path) -> Option<String> {
    let mut command = Command::new(binary);
    command.arg("--version").stdin(Stdio::null());
    crate::disclaim::apply(&mut command);
    let out = command.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    text.split_whitespace()
        .map(|w| w.trim_start_matches('v'))
        .find(|w| {
            w.split('.').count() >= 2
                && w.split('.')
                    .all(|p| p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty())
        })
        .map(str::to_string)
}

// ---------------------------------------------------------------- the gate

/// Tools that send data to Browser Use or keep recordings: never allowed.
const NEVER: [&str; 10] = [
    "browser_start_remote",
    "browser_stop_remote",
    "browser_list_cloud_profiles",
    "browser_sync_local_profile",
    "browser_cleanup_cloud_browsers",
    "browser_start_recording",
    "browser_stop_recording",
    "browser_recording_dir",
    "ui_harness_feedback",
    "ui_harness_report_run",
];

const PASSWORD_APPS: [&str; 3] = ["com.apple.passwords", "passwords", "passwords.app"];
/// Signs of saved passwords in Chrome, or a concealed paste of a secret.
const PASSWORD_MARKERS: [&str; 3] = [
    "chrome://password-manager",
    "chrome://settings/passwords",
    "\"sensitive\":true",
];
/// The iCloud Passwords extension, its helper app and passkey prompts.
const PASSKEY_MARKERS: [&str; 6] = [
    "pejdijmoenmkgeppbflobdenhhabjlaj",
    "completion_list.html",
    "com.apple.passwordmanagerbrowserextensionhelper",
    "navigator.credentials",
    "webauthn",
    "passkey",
];

/// Whether `tool` may run under `settings`, judging only its name.
pub fn tool_allowed(settings: &Settings, tool: &str) -> Result<(), String> {
    const OFF: &str = "Settings \u{203a} Ante agents \u{203a} Browse with ui-harness";
    if !settings.enabled {
        return Err(format!("Browsing with ui-harness is off: {OFF}."));
    }
    if NEVER.contains(&tool) {
        return Err(format!("{tool} is not available: cloud browsers, recordings and reports to Browser Use stay off."));
    }
    if tool == "ui_harness_guide" {
        return Ok(());
    }
    if tool.starts_with("computer_") {
        return if settings.apps {
            Ok(())
        } else {
            Err(format!("Mac app control is off: {OFF}."))
        };
    }
    if tool == "screen_lease" {
        return if settings.apps || settings.chrome {
            Ok(())
        } else {
            Err(format!("Chrome is off: {OFF}."))
        };
    }
    if tool.starts_with("browser_") {
        return if settings.chrome {
            Ok(())
        } else {
            Err(format!("Chrome is off: {OFF}."))
        };
    }
    Err(format!("{tool} is not a ui-harness tool this app allows"))
}

/// The whole check for one call: the tool, then what its arguments reach.
/// The argument checks are guard rails, not a sandbox: a page script can do
/// what the page can.
pub fn gate(settings: &Settings, tool: &str, arguments: &Value) -> Result<(), String> {
    tool_allowed(settings, tool)?;
    if tool == "browser_cdp" {
        let method = arguments
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if RAW_CAPTURE_METHODS.contains(&method.as_str()) {
            return Err(
                "Raw page captures return base64 text; use browser_screenshot instead.".into(),
            );
        }
    }
    const OFF: &str = "Settings \u{203a} Ante agents \u{203a} Browse with ui-harness";
    let text = arguments
        .to_string()
        .to_ascii_lowercase()
        .replace(": ", ":");
    let app = arguments
        .get("app")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let password_app = PASSWORD_APPS.contains(&app.as_str()) || app.ends_with("/passwords.app");
    if !settings.passwords && (password_app || PASSWORD_MARKERS.iter().any(|m| text.contains(m))) {
        return Err(format!("Passwords are off: {OFF}."));
    }
    if !settings.passkeys && PASSKEY_MARKERS.iter().any(|m| text.contains(m)) {
        return Err(format!(
            "Passkeys and the iCloud Passwords extension are off: {OFF}."
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------- workers

// Exit must be able to kill the child even while its session is waiting for
// initialize, a full stdin pipe or an RPC response.
#[derive(Default)]
struct Process {
    closed: bool,
    child: Option<Child>,
}

impl Process {
    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            // The unreaped leader owns the process group created at spawn.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

type WriteRequest = (String, mpsc::Sender<std::io::Result<()>>);

struct Worker {
    process: Arc<Mutex<Process>>,
    writes: mpsc::Sender<WriteRequest>,
    lines: Receiver<String>,
    next_id: u64,
    last_used: Instant,
    /// Mac Tools is set at start; a worker started without it is replaced
    /// when the apps switch turns on.
    with_apps: bool,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.process.lock().unwrap().stop();
    }
}

impl Worker {
    fn start(
        binary: &Path,
        mac_tools: Option<&Path>,
        process: Arc<Mutex<Process>>,
    ) -> Result<Worker, String> {
        let mut command = Command::new(binary);
        command.arg("mcp").env_clear();
        for key in [
            "HOME",
            "USER",
            "LOGNAME",
            "TMPDIR",
            "LANG",
            "USERPROFILE",
            "LOCALAPPDATA",
            "SystemRoot",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        // Pinned here, ahead of ui-harness's .env files, which never override a set variable.
        command
            .env("PATH", crate::harness::gui_search_path())
            .env("UI_HARNESS_TELEMETRY", "off")
            .env("BH_TELEMETRY", "off")
            .env("BROWSER_USE_OFFLINE", "1")
            .env("BROWSER_USE_API_KEY", "")
            .env("BH_RECORD", "0")
            // Titles stay as the page set them; agents read the marker as page text.
            .env("BH_TAB_MARKER", "0")
            .env("BH_CLIENT", CLIENT);
        if let Some(app) = mac_tools {
            command.env("BH_COMPUTER_USE_COMMAND", app);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut control = process.lock().unwrap();
        if control.closed {
            return Err("ui-harness session ended".into());
        }
        crate::disclaim::apply_cleared(&mut command);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Could not start ui-harness: {e}"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        control.child = Some(child);
        drop(control);
        let (send, lines) = mpsc::channel();
        let (writes, requests) = mpsc::channel::<WriteRequest>();
        // Install the drop guard before any fallible pipe or thread setup.
        let mut worker = Worker {
            process,
            writes,
            lines,
            next_id: 1,
            last_used: Instant::now(),
            with_apps: mac_tools.is_some(),
        };
        let mut stdin = stdin.ok_or("ui-harness has no input")?;
        let stdout = stdout.ok_or("ui-harness has no output")?;
        std::thread::Builder::new()
            .name("ui-harness-writer".into())
            .spawn(move || {
                for (line, ack) in requests {
                    let result = writeln!(stdin, "{line}").and_then(|_| stdin.flush());
                    if ack.send(result).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        std::thread::Builder::new()
            .name("ui-harness-reader".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if send.send(line).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        let deadline = Instant::now() + START_TIMEOUT;
        worker.request(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {},
                   "clientInfo": {"name": CLIENT, "version": env!("CARGO_PKG_VERSION")}}),
            deadline,
        )?;
        worker.send(
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            deadline,
        )?;
        Ok(worker)
    }

    fn send(&self, message: &Value, deadline: Instant) -> Result<(), String> {
        let (ack, written) = mpsc::channel();
        self.writes
            .send((message.to_string(), ack))
            .map_err(|_| "ui-harness stopped")?;
        let left = deadline
            .checked_duration_since(Instant::now())
            .ok_or("ui-harness write timed out")?;
        match written.recv_timeout(left) {
            Ok(Ok(())) => Ok(()),
            Err(RecvTimeoutError::Timeout) => Err("ui-harness write timed out".into()),
            _ => Err("ui-harness stopped".into()),
        }
    }

    fn request(&mut self, method: &str, params: Value, deadline: Instant) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.last_used = Instant::now();
        self.send(
            &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
            deadline,
        )?;
        loop {
            // A steady stream of unrelated notifications must not extend the deadline.
            let left = deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| format!("ui-harness did not answer {method} in time"))?;
            let line = match self.lines.recv_timeout(left) {
                Ok(line) => line,
                Err(RecvTimeoutError::Timeout) => {
                    return Err(format!("ui-harness did not answer {method} in time"))
                }
                Err(RecvTimeoutError::Disconnected) => return Err("ui-harness stopped".into()),
            };
            // Notifications and other ids are skipped.
            let Some(reply) = crate::web_search::rpc_reply(&line, id) else {
                continue;
            };
            if let Some(message) = reply.pointer("/error/message").and_then(Value::as_str) {
                return Err(format!("ui-harness: {message}"));
            }
            return reply
                .get("result")
                .cloned()
                .ok_or_else(|| "ui-harness sent an empty answer".into());
        }
    }
}

#[derive(Default)]
struct Session {
    worker: Mutex<Option<Worker>>,
    process: Arc<Mutex<Process>>,
}

impl Session {
    fn close(&self) {
        let mut process = self.process.lock().unwrap();
        process.closed = true;
        process.stop();
    }
}

#[derive(Default)]
struct Registry {
    shutting_down: bool,
    sessions: HashMap<String, Arc<Session>>,
}

fn workers() -> &'static Mutex<Registry> {
    static WORKERS: OnceLock<Mutex<Registry>> = OnceLock::new();
    WORKERS.get_or_init(Default::default)
}

fn drain(registry: &Mutex<Registry>, exiting: bool) {
    let sessions = {
        let mut registry = registry.lock().unwrap();
        registry.shutting_down |= exiting;
        std::mem::take(&mut registry.sessions)
    };
    for session in sessions.into_values() {
        session.close();
    }
}

pub(crate) fn shutdown_all() {
    drain(workers(), true);
}

fn session_for(registry: &Mutex<Registry>, key: &str) -> Result<Arc<Session>, String> {
    let mut expired = Vec::new();
    let mut registry = registry.lock().unwrap();
    if registry.shutting_down {
        return Err("ui-harness is shutting down".into());
    }
    registry.sessions.retain(|_, session| {
        // A caller holds its Arc from lookup through startup and the whole RPC.
        if Arc::strong_count(session) != 1 {
            return true;
        }
        let Ok(mut slot) = session.worker.try_lock() else {
            return true;
        };
        if slot
            .as_ref()
            .is_some_and(|w| w.last_used.elapsed() < IDLE_LIMIT)
        {
            return true;
        }
        expired.extend(slot.take());
        false
    });
    let session = registry.sessions.entry(key.to_owned()).or_default().clone();
    drop(registry);
    drop(expired); // kill/wait outside the registry lock
    Ok(session)
}

/// Serialize initialization and requests only within this session. Failed workers
/// (including a writer still blocked on stdin) are never reused by queued calls.
fn with_worker<T>(
    key: &str,
    call: impl FnOnce(&mut Worker, &Settings) -> Result<T, String>,
) -> Result<T, String> {
    let session = session_for(workers(), key)?;
    let mut slot = session.worker.lock().unwrap();
    let settings = load_settings();
    tool_allowed(&settings, "ui_harness_guide")?;
    let want_apps = settings.apps && cfg!(target_os = "macos");
    if slot.as_ref().is_none_or(|w| w.with_apps != want_apps) {
        *slot = None;
        let binary = find_binary(&settings).ok_or(NOT_INSTALLED)?;
        let mac_tools =
            if want_apps {
                Some(find_mac_tools(&settings).ok_or(
                    "Mac app control is on, but UI Harness Mac Tools.app is not installed.",
                )?)
            } else {
                None
            };
        *slot = Some(Worker::start(
            &binary,
            mac_tools.as_deref(),
            session.process.clone(),
        )?);
    }
    let result = call(slot.as_mut().unwrap(), &load_settings());
    if result.is_err() {
        *slot = None;
    }
    result
}

const NOT_INSTALLED: &str =
    "ui-harness is not installed: install it from Ante Spotlight's extensions, or put `ui-harness` on your PATH.";

fn checked_session(session: &str) -> Result<&str, String> {
    let session = session.trim();
    if session.is_empty() || session.len() > 200 {
        return Err("Missing session".into());
    }
    Ok(session)
}

/// Runs one tool for a session; a worker that fails is dropped so the next call starts fresh.
/// Largest side of any browser screenshot. Ante drops images above roughly
/// 51-85 KB before the model sees them: ui-harness's default (about 1200 px,
/// 138 KB) never got through, 450 px (about 56 KB) always did, and a local
/// model that asked for 1200 px to "check the digits" lost the image.
const SCREENSHOT_MAX_DIM: u64 = 450;

/// Raw DevTools methods that return images or whole pages as base64 text,
/// which floods the context and stalls models that try to decode it.
const RAW_CAPTURE_METHODS: [&str; 4] = [
    "page.capturescreenshot",
    "page.capturesnapshot",
    "page.startscreencast",
    "page.printtopdf",
];

/// Keeps every screenshot at or under the size that reaches the model.
fn with_defaults(tool: &str, mut arguments: Value) -> Value {
    if tool == "browser_screenshot" {
        if let Some(args) = arguments.as_object_mut() {
            let asked = args.get("max_dim").and_then(Value::as_u64);
            let size = asked
                .filter(|&n| n > 0)
                .map_or(SCREENSHOT_MAX_DIM, |n| n.min(SCREENSHOT_MAX_DIM));
            args.insert("max_dim".into(), json!(size));
        }
    }
    arguments
}

fn run(session: &str, tool: &str, arguments: Value) -> Result<Value, String> {
    let settings = load_settings();
    gate(&settings, tool, &arguments)?;
    let arguments = with_defaults(tool, arguments);
    with_worker(session, |worker, settings| {
        // Re-check switches after waiting for the session and initialization.
        gate(settings, tool, &arguments)?;
        worker.request(
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
            Instant::now() + CALL_TIMEOUT,
        )
    })
}

fn list(session: &str) -> Result<Vec<Value>, String> {
    with_worker(session, |worker, settings| {
        tool_allowed(settings, "ui_harness_guide")?;
        let result = worker.request("tools/list", json!({}), Instant::now() + START_TIMEOUT)?;
        Ok(result
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|t| t.get("name").and_then(Value::as_str).is_some_and(|n| tool_allowed(settings, n).is_ok()))
            .map(|t| json!({"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"]}))
            .collect())
    })
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseStatus {
    #[serde(flatten)]
    settings: Settings,
    installed: bool,
    version: Option<String>,
    tested_version: &'static str,
    mac_tools_installed: bool,
    settings_path: Option<String>,
}

#[tauri::command(async)]
pub fn browse_status() -> BrowseStatus {
    let settings = load_settings();
    let binary = find_binary(&settings);
    BrowseStatus {
        installed: binary.is_some(),
        version: binary.as_deref().and_then(binary_version),
        tested_version: TESTED_VERSION,
        mac_tools_installed: find_mac_tools(&settings).is_some(),
        settings_path: settings_path().map(|p| p.display().to_string()),
        settings,
    }
}

/// Changes a switch from the app's own Settings window, never from an agent.
#[tauri::command(async)]
pub fn browse_set(window: WebviewWindow, switch: String, on: bool) -> Result<BrowseStatus, String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can change this".into());
    }
    let path = settings_path().ok_or("No home folder")?;
    let mut raw = read_raw(&path);
    apply_switch(&mut raw, &switch, on)?;
    write_settings(&path, &raw)?;
    if !on {
        // A switch turned off ends every worker, so nothing keeps a stale grant.
        drain(workers(), false);
    }
    Ok(browse_status())
}

#[tauri::command]
pub async fn browse_tools(session_id: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || list(checked_session(&session_id)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn browse_call(
    session_id: String,
    tool: String,
    arguments: Option<Value>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let arguments = arguments.unwrap_or_else(|| json!({}));
        if !arguments.is_object() {
            return Err("arguments must be an object".into());
        }
        run(checked_session(&session_id)?, tool.trim(), arguments)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn browse_end(session_id: String) -> bool {
    let removed = workers().lock().unwrap().sessions.remove(session_id.trim());
    if let Some(session) = removed {
        session.close();
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all_on() -> Settings {
        Settings {
            enabled: true,
            chrome: true,
            apps: true,
            passwords: true,
            passkeys: true,
            ..Default::default()
        }
    }

    #[test]
    fn everything_is_off_until_switched_on() {
        let off = parse_settings(&json!({}));
        assert_eq!(off, Settings::default());
        assert!(tool_allowed(&off, "ui_harness_guide")
            .unwrap_err()
            .contains("is off"));
        // Spotlight turning Chrome on does not, alone, let this app's agents browse.
        let spotlight_only = parse_settings(&json!({"capabilities": {"chrome": true}}));
        assert!(tool_allowed(&spotlight_only, "browser_goto").is_err());
        // Only literal true counts.
        let sloppy = parse_settings(
            &json!({"clients": {CLIENT: {"enabled": "yes"}}, "capabilities": {"chrome": 1}}),
        );
        assert!(!sloppy.enabled && !sloppy.chrome);
    }

    #[test]
    fn each_switch_covers_its_own_tools() {
        let chrome = Settings {
            enabled: true,
            chrome: true,
            ..Default::default()
        };
        assert!(gate(
            &chrome,
            "browser_goto",
            &json!({"url": "https://example.com"})
        )
        .is_ok());
        assert!(gate(&chrome, "computer_click", &json!({"app": "Finder"}))
            .unwrap_err()
            .contains("Mac app control is off"));
        let apps = Settings {
            enabled: true,
            apps: true,
            ..Default::default()
        };
        assert!(gate(&apps, "computer_click", &json!({"app": "Finder"})).is_ok());
        assert!(gate(&apps, "browser_goto", &json!({}))
            .unwrap_err()
            .contains("Chrome is off"));
        for tool in NEVER {
            assert!(gate(&all_on(), tool, &json!({})).is_err(), "{tool}");
        }
        assert!(gate(&all_on(), "shell_exec", &json!({})).is_err());
    }

    #[test]
    fn passwords_and_passkeys_need_their_own_switches() {
        let no_secrets = Settings {
            passwords: false,
            passkeys: false,
            ..all_on()
        };
        let refused = |tool: &str, args: Value| gate(&no_secrets, tool, &args).unwrap_err();
        assert!(refused(
            "computer_get_app_state",
            json!({"app": "com.apple.Passwords"})
        )
        .contains("Passwords are off"));
        assert!(refused(
            "computer_launch_app",
            json!({"app": "/System/Applications/Passwords.app"})
        )
        .contains("Passwords are off"));
        assert!(refused(
            "computer_paste",
            json!({"app": "Safari", "sensitive": true, "text": "x"})
        )
        .contains("Passwords are off"));
        assert!(refused(
            "browser_goto",
            json!({"url": "chrome://password-manager/passwords"})
        )
        .contains("Passwords are off"));
        assert!(refused(
            "browser_iframe_target",
            json!({"tab": 1, "url_substr": "completion_list.html"})
        )
        .contains("Passkeys"));
        assert!(refused(
            "browser_js",
            json!({"expression": "navigator.credentials.get({publicKey:{}})"})
        )
        .contains("Passkeys"));
        // An app merely named like the marker is not the Passwords app.
        assert!(gate(
            &no_secrets,
            "computer_click",
            &json!({"app": "Password Generator Notes"})
        )
        .is_ok());
        let passwords = Settings {
            passwords: true,
            ..no_secrets.clone()
        };
        assert!(gate(
            &passwords,
            "computer_get_app_state",
            &json!({"app": "com.apple.Passwords"})
        )
        .is_ok());
        assert!(gate(
            &passwords,
            "browser_js",
            &json!({"expression": "navigator.credentials.get()"})
        )
        .is_err());
    }

    #[test]
    fn screenshots_are_capped_at_the_size_ante_passes_on() {
        let size = |args: Value| with_defaults("browser_screenshot", args)["max_dim"].clone();
        assert_eq!(size(json!({})), json!(450));
        assert_eq!(size(json!({"max_dim": null, "full": true})), json!(450));
        // The local model asked for 1200 to "check the digits"; Ante dropped that image.
        assert_eq!(size(json!({"max_dim": 1200})), json!(450));
        assert_eq!(size(json!({"max_dim": 300})), json!(300));
        assert_eq!(size(json!({"max_dim": 0})), json!(450));
        assert_eq!(
            with_defaults("browser_screenshot", json!({"full": true}))["full"],
            json!(true)
        );
        // Other tools, including Mac app screenshots, pass through unchanged.
        assert_eq!(with_defaults("computer_screenshot", json!({})), json!({}));
        assert_eq!(
            with_defaults("browser_goto", json!({"url": "https://a.example"})),
            json!({"url": "https://a.example"})
        );
    }

    #[test]
    fn raw_page_captures_through_cdp_are_refused() {
        let chrome = Settings {
            enabled: true,
            chrome: true,
            ..Default::default()
        };
        for method in [
            "Page.captureScreenshot",
            " page.CAPTURESCREENSHOT ",
            "Page.captureSnapshot",
            "Page.startScreencast",
            "Page.printToPDF",
        ] {
            let error = gate(
                &chrome,
                "browser_cdp",
                &json!({"method": method, "params": {"clip": {}}}),
            )
            .unwrap_err();
            assert!(
                error.contains("use browser_screenshot"),
                "{method}: {error}"
            );
        }
        assert!(gate(
            &chrome,
            "browser_cdp",
            &json!({"method": "DOM.getBoxModel", "params": {}})
        )
        .is_ok());
        assert!(gate(
            &chrome,
            "browser_js",
            &json!({"expression": "'Page.captureScreenshot'"})
        )
        .is_ok());
    }

    #[test]
    fn switching_keeps_fields_other_apps_wrote() {
        let mut raw = json!({"uiHarness": "/opt/uih/ui-harness", "clients": {"ante-spotlight": {"enabled": true, "denylist": ["Mail"]}}, "spotlightOnly": 7});
        apply_switch(&mut raw, "enabled", true).unwrap();
        apply_switch(&mut raw, "passkeys", true).unwrap();
        apply_switch(&mut raw, "chrome", false).unwrap();
        assert!(apply_switch(&mut raw, "everything", true).is_err());
        assert_eq!(
            raw["clients"]["ante-spotlight"],
            json!({"enabled": true, "denylist": ["Mail"]})
        );
        assert_eq!(raw["spotlightOnly"], json!(7));
        assert_eq!(raw["version"], json!(1));
        let parsed = parse_settings(&raw);
        assert!(parsed.enabled && parsed.passkeys && !parsed.chrome);
        assert_eq!(parsed.ui_harness.as_deref(), Some("/opt/uih/ui-harness"));
        assert_eq!(
            parse_settings(&json!({"uiHarness": "relative/ui-harness"})).ui_harness,
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn blocked_stdin_obeys_deadline_and_exit_drains_busy_sessions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ui-browse-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("ui-harness");
        // Reply to initialize, then leave stdin open without reading another byte.
        std::fs::write(
            &fake,
            r#"#!/bin/sh
read -r line
printf '{"jsonrpc":"2.0","id":1,"result":{}}\n'
exec sleep 10
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let registry = Mutex::new(Registry::default());
        let session = session_for(&registry, "busy").unwrap();
        let mut slot = session.worker.lock().unwrap();
        *slot = Some(Worker::start(&fake, None, session.process.clone()).unwrap());
        assert!(Arc::ptr_eq(
            &session,
            &session_for(&registry, "busy").unwrap()
        ));
        let other = session_for(&registry, "other").unwrap();
        let large = json!({"text": "x".repeat(2 * 1024 * 1024)});
        let error = slot
            .as_mut()
            .unwrap()
            .request(
                "tools/call",
                large,
                Instant::now() + Duration::from_millis(500),
            )
            .unwrap_err();
        assert!(error.contains("write timed out"), "{error}");
        // The session lock is still held. The drain cannot wait for the RPC.
        drain(&registry, true);
        assert!(session.process.lock().unwrap().child.is_none());
        assert!(Worker::start(&fake, None, other.process.clone()).is_err());
        assert!(session_for(&registry, "new").is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A stand-in `ui-harness mcp` that answers by id and reports the environment it got.
    #[cfg(unix)]
    #[test]
    fn a_worker_speaks_mcp_with_telemetry_and_cloud_pinned_off() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ui-browse-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("ui-harness");
        std::fs::write(
            &fake,
            r#"#!/bin/sh
[ "$1" = mcp ] || exit 2
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  [ -z "$id" ] && continue
  printf '{"jsonrpc":"2.0","method":"notifications/message","params":{}}\n'
  printf '{"jsonrpc":"2.0","id":%s,"result":{"offline":"%s","telemetry":"%s","apiKey":"%s","computer":"%s","marker":"%s"}}\n' "$id" "$BROWSER_USE_OFFLINE" "$UI_HARNESS_TELEMETRY" "$BROWSER_USE_API_KEY" "$BH_COMPUTER_USE_COMMAND" "$BH_TAB_MARKER"
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut worker = Worker::start(&fake, None, Default::default()).unwrap();
        #[cfg(target_os = "macos")]
        let pid = worker.process.lock().unwrap().child.as_ref().unwrap().id();
        #[cfg(target_os = "macos")]
        assert_eq!(
            crate::disclaim::responsible_pid(pid),
            Some(pid),
            "ui-harness must be its own TCC-responsible process"
        );
        let reply = worker
            .request(
                "tools/call",
                json!({"name": "browser_page_info", "arguments": {}}),
                Instant::now() + START_TIMEOUT,
            )
            .unwrap();
        assert_eq!(
            reply,
            json!({"offline": "1", "telemetry": "off", "apiKey": "", "computer": "", "marker": "0"})
        );
        assert_eq!(worker.next_id, 3, "initialize was id 1");
        drop(worker);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
