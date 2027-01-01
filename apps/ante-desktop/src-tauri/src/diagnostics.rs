//! Support bundle: a zip the user can attach to a bug report.
//!
//! What goes in is decided by construction, not by filtering: [`plan`] only ever
//! looks at allow-listed places and nothing else is reachable from here.
//!
//! The default bundle is structured and carries no free text:
//!
//! * a generated `summary.json` (build and source IDs, versions, OS, onboarding mode, plugin
//!   ids and flags),
//! * a generated `phone.json` (transport and protocol versions, each paired phone's reported
//!   app version, build number and JS bundle identity, opaque device, window, command and
//!   approval ids, execution stages, timestamps and error codes).
//!
//! Free-form logs are written only when the caller passes `include_logs` (the dialog's
//! "Include logs" option, with a warning, off by default):
//!
//! * `<app data>/logs/ante-desktop.log[.N]` (the app's own structured log, which can carry
//!   scrubbed harness stderr),
//! * `<app data>/plugins/logs/<id>.log[.1]` (plugin stderr and exit codes, tail-capped),
//! * `~/Library/Logs/DiagnosticReports/*.ips` of this bundle id from the last 7 days.
//!
//! Never read, with or without logs: anything under `~/.ante` (credentials, settings, catalog),
//! `settings.json` contents, conversation transcripts, notes, project files,
//! environment variables, pairing secrets. Symlinks are never followed, so a link planted in a
//! log folder cannot pull one of those in. Every text file is tail-capped, has the
//! home folder replaced by `~` and goes through [`crate::app_log::redact`]
//! before it is written.
//!
//! `diagnostics_preview` lists what would be written; `diagnostics_export(dest)`
//! stages the redacted files in a temp folder, zips them with `/usr/bin/ditto`
//! (no extra crate) and moves the zip into place, so a failed export leaves
//! nothing behind at `dest`.

use serde::Serialize;
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};

/// Must equal `identifier` in `tauri.conf.json`.
pub const BUNDLE_ID: &str = "xyz.roguelitelabs.ante-desktop";
const APP_LOG_NAME: &str = "ante-desktop.log";
/// `ante-desktop.log`, `.1` … `.9` (the writer keeps three).
const APP_LOG_MAX_ROTATIONS: u32 = 9;

const APP_LOG_TAIL: u64 = 2 * 1024 * 1024;
const PLUGIN_LOG_TAIL: u64 = 256 * 1024;
const CRASH_TAIL: u64 = 512 * 1024;
const MAX_PLUGIN_LOGS: usize = 24;
const MAX_CRASH_REPORTS: usize = 8;
const CRASH_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Upper bound for the whole bundle before zipping.
pub const TOTAL_CAP: u64 = 16 * 1024 * 1024;

const ZIP_TOOL: &str = "/usr/bin/ditto";

/// Shown in the dialog so the user sees what is *not* collected.
pub const EXCLUDED: &[&str] = &[
    "Anything under ~/.ante (sign-in, credentials, settings, model catalog)",
    "Pairing secrets, keys and device fingerprints",
    "Conversation transcripts, notes and project files",
    "Project and device names, folder paths and network addresses",
    "Ante Desktop settings contents and environment variables",
    "Free-form logs, including plugin and harness stderr (unless you choose to include logs)",
];
/// Shown beside the "Include logs" option.
pub const LOGS_WARNING: &str = "Logs are free text. They are scrubbed for tokens and your home folder, but they can still contain file names, command lines or fragments of what an agent printed. Read them before you share the bundle.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Summary,
    Phone,
    AppLog,
    PluginLog,
    CrashReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Path inside the zip, relative to its top folder.
    pub path: String,
    /// Upper bound in a preview (the cap is applied, redaction may shrink it);
    /// exact in an export result.
    pub bytes: u64,
    pub kind: Kind,
    pub truncated: bool,
    #[serde(skip)]
    source: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub files: Vec<Entry>,
    pub total_bytes: u64,
    pub excluded: Vec<String>,
    /// Suggested file name for the destination picker.
    pub suggested_name: String,
    /// Whether free-form logs are part of this plan, and the warning that goes with them.
    pub include_logs: bool,
    pub logs_warning: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub path: String,
    /// Size of the zip.
    pub bytes: u64,
    pub files: Vec<Entry>,
}

/// Everything [`plan`] reads from, so tests can point it at a fixture tree.
#[derive(Debug, Clone)]
pub struct Sources {
    pub app_data: PathBuf,
    pub home: Option<PathBuf>,
    pub reports_dir: Option<PathBuf>,
    pub resource_dir: Option<PathBuf>,
    pub now_ms: i64,
    pub app_version: String,
    pub commit: Option<String>,
    pub os_version: Option<String>,
    /// The phone-access snapshot (`MobileHost::diagnostics_snapshot`): opaque ids and codes only.
    pub mobile: Option<Value>,
    /// Add free-form logs (app log, plugin stderr, crash reports). Off by default.
    pub include_logs: bool,
}

pub struct Plan {
    pub entries: Vec<Entry>,
    summary: Value,
    phone: Value,
}

// ---------------------------------------------------------------------------
// Names

fn valid_plugin_id(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `ante-desktop.log` or `ante-desktop.log.<1-9>`.
fn is_app_log_name(name: &str) -> bool {
    if name == APP_LOG_NAME {
        return true;
    }
    name.strip_prefix(APP_LOG_NAME)
        .and_then(|rest| rest.strip_prefix('.'))
        .and_then(|n| n.parse::<u32>().ok())
        .is_some_and(|n| (1..=APP_LOG_MAX_ROTATIONS).contains(&n))
}

/// `<id>.log` or `<id>.log.1`.
fn is_plugin_log_name(name: &str) -> bool {
    let stem = name.strip_suffix(".log").or_else(|| name.strip_suffix(".log.1"));
    stem.is_some_and(valid_plugin_id)
}

fn is_crash_name(name: &str) -> bool {
    name.ends_with(".ips")
        && name.len() <= 200
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
        && !name.starts_with('.')
}

// ---------------------------------------------------------------------------
// Reading

/// A regular file that is not a symlink.
fn regular_file_len(path: &Path) -> Option<u64> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    meta.is_file().then(|| meta.len())
}

/// A real directory (not a symlink to one).
fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

/// Sorted names of regular files directly inside `dir`, passing `keep`.
fn list_files(dir: &Path, keep: impl Fn(&str) -> bool) -> Vec<(String, PathBuf, u64)> {
    if !real_dir(dir) {
        return Vec::new();
    }
    let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<(String, PathBuf, u64)> = read
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            if !keep(&name) {
                return None;
            }
            let path = e.path();
            let len = regular_file_len(&path)?;
            Some((name, path, len))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Last `cap` bytes of a regular file as text. When cut, the partial first
/// line is dropped. Never follows a symlink at `path`.
fn read_tail(path: &Path, cap: u64) -> std::io::Result<(String, bool)> {
    // Open without following a final symlink, then check the opened handle:
    // no window between a check and the open for a file to be swapped.
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    let len = meta.len();
    let cut = len > cap;
    if cut {
        file.seek(SeekFrom::Start(len - cap))?;
    }
    let mut bytes = Vec::with_capacity(len.min(cap) as usize);
    file.take(cap).read_to_end(&mut bytes)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if cut {
        text = match text.find('\n') {
            Some(i) => text[i + 1..].to_string(),
            None => String::new(),
        };
    }
    Ok((text, cut))
}

// A chat draft is more widely shared than an exported support bundle. Never
// forward a free-form field, even when it has passed the bundle scrubber.
fn session_events(text: &str) -> String {
    let mut lines: Vec<_> = text.lines().rev().filter_map(|line| {
        let row: serde_json::Value = serde_json::from_str(line).ok()?;
        let event = row.get("event")?.as_str()?;
        let duration = match event {
            "watchdog.main_thread_blocked" | "watchdog.webview_unresponsive" => "waited_ms",
            "watchdog.recovered" => "blocked_ms",
            "boot.ui_ready" | "invoke.slow" => "ms",
            "app.start" | "app.exit" => return Some(event.to_owned()),
            _ => return None,
        };
        Some(format!("{event} {} ms", row.get(duration)?.as_u64()?))
    }).take(12).collect();
    lines.reverse();
    lines.join("\n")
}

#[tauri::command(async)]
pub fn session_log_preview(app: AppHandle) -> String {
    crate::app_log::log_path(&app)
        .and_then(|path| read_tail(&path, 32 * 1024).ok())
        .map(|(text, _)| session_events(&text))
        .unwrap_or_default()
}

/// Home folder → `~`, then credential-shaped words → `[redacted]`.
pub(crate) fn scrub(text: &str, home: Option<&Path>) -> String {
    let mut text = text.to_string();
    if let Some(home) = home.map(|h| h.to_string_lossy().into_owned()).filter(|h| h.len() > 1) {
        text = text.replace(&home, "~");
    }
    crate::app_log::redact(&text)
}

/// First line of a VERSION file, cleaned.
fn read_version(path: &Path) -> Option<String> {
    regular_file_len(path)?;
    let text = std::fs::read_to_string(path).ok()?;
    let line = text.lines().next()?.trim();
    (!line.is_empty() && line.len() <= 64 && line.chars().all(|c| c.is_ascii_graphic()))
        .then(|| line.to_string())
}

fn dir_names(dir: &Path, skip: &[&str]) -> Vec<String> {
    if !real_dir(dir) {
        return Vec::new();
    }
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| valid_plugin_id(n) && !skip.contains(&n.as_str()))
        .collect();
    names.sort();
    names
}

// ---------------------------------------------------------------------------
// Summary

fn summary_json(src: &Sources) -> Value {
    let res = src.resource_dir.as_deref();
    let node = res.and_then(|r| read_version(&r.join("node/VERSION")));

    // onboarding.json: only the mode and whether it finished. Not the ante
    // path or the workspace folder it also holds.
    let onboarding: Value = std::fs::read(src.app_data.join("onboarding.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .map(|v| {
            json!({
                "mode": v.get("mode").and_then(Value::as_str).filter(|m| matches!(*m, "installed" | "existing" | "skipped")),
                "completed": v.get("completedAt").is_some_and(|c| !c.is_null()),
                // The ante version this app installed (older builds wrote `bundledVersion`).
                "installedAnte": v.get("installedVersion").or_else(|| v.get("bundledVersion")).and_then(Value::as_str).filter(|s| s.len() <= 64 && s.chars().all(|c| c.is_ascii_graphic())),
            })
        })
        .unwrap_or(Value::Null);

    // plugins/state.json: ids and flags only. Project paths and hashes never
    // leave this function; project-scoped entries are counted.
    let state: Value = std::fs::read(src.app_data.join("plugins/state.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(Value::Null);
    let bundled_trust: Vec<&str> = state
        .get("bundledTrust")
        .and_then(Value::as_object)
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    let disabled: Vec<&str> = state
        .get("disabled")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let disabled_user = |id: &str| disabled.iter().any(|k| *k == format!("user:{id}"));
    let disabled_project = disabled.iter().filter(|k| k.starts_with("project:")).count();
    let projects_with_trust = state.get("trust").and_then(Value::as_object).map_or(0, |m| m.len());
    let project_trusted: usize = state
        .get("trust")
        .and_then(Value::as_object)
        .map(|m| m.values().filter_map(Value::as_object).map(|p| p.len()).sum())
        .unwrap_or(0);

    let bundled_ids = res.map(|r| dir_names(&r.join("plugins"), &[])).unwrap_or_default();
    let bundled: Vec<Value> = bundled_ids
        .iter()
        .map(|id| {
            json!({
                "id": id,
                "trusted": bundled_trust.contains(&id.as_str()),
                "enabled": !disabled_user(id),
            })
        })
        .collect();
    let installed: Vec<Value> = dir_names(&src.app_data.join("plugins"), &["logs"])
        .iter()
        .filter(|id| !bundled_ids.contains(id))
        .map(|id| json!({ "id": id, "enabled": !disabled_user(id) }))
        .collect();

    json!({
        "schema": 1,
        "createdAt": crate::app_log::iso(src.now_ms),
        "app": {
            "name": "Ante Desktop",
            "version": src.app_version,
            "commit": src.commit,
            "bundleId": BUNDLE_ID,
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "phonePairingBuiltIn": cfg!(feature = "phone-pairing"),
        },
        "bundleContents": { "logsIncluded": src.include_logs },
        "system": {
            "os": std::env::consts::OS,
            "osVersion": src.os_version,
            "arch": std::env::consts::ARCH,
        },
        "bundled": { "node": node },
        "onboarding": onboarding,
        "plugins": {
            "bundled": bundled,
            "installed": installed,
            "projectScoped": {
                "projectsWithTrust": projects_with_trust,
                "trustedPlugins": project_trusted,
                "disabled": disabled_project,
            },
        },
        "services": "not included",
        "excluded": EXCLUDED,
    })
}

// ---------------------------------------------------------------------------
// Plan

fn modified_within(path: &Path, now: SystemTime, max_age: Duration) -> Option<SystemTime> {
    let modified = std::fs::symlink_metadata(path).ok()?.modified().ok()?;
    match now.duration_since(modified) {
        Ok(age) if age > max_age => None,
        // A report stamped slightly in the future is still recent.
        _ => Some(modified),
    }
}

/// True when the first 4 KB of an `.ips` mention this app's bundle id.
fn crash_report_is_ours(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut head = vec![0u8; 4096];
    let n = file.read(&mut head).unwrap_or(0);
    String::from_utf8_lossy(&head[..n]).contains(BUNDLE_ID)
}

fn file_entry(path: String, source: PathBuf, len: u64, cap: u64, kind: Kind) -> Entry {
    Entry { path, bytes: len.min(cap), kind, truncated: len > cap, source: Some(source) }
}

pub fn plan(src: &Sources) -> Plan {
    let now = SystemTime::UNIX_EPOCH + Duration::from_millis(src.now_ms.max(0) as u64);
    let summary = summary_json(src);
    let phone = src.mobile.clone().unwrap_or_else(|| json!({ "schema": 1, "phoneAccess": "not available in this build" }));
    let size = |v: &Value| serde_json::to_vec_pretty(v).map(|v| v.len() as u64).unwrap_or(0);
    let (summary_bytes, phone_bytes) = (size(&summary), size(&phone));
    let mut entries = vec![
        Entry { path: "summary.json".into(), bytes: summary_bytes, kind: Kind::Summary, truncated: false, source: None },
        Entry { path: "phone.json".into(), bytes: phone_bytes, kind: Kind::Phone, truncated: false, source: None },
    ];
    let mut total = summary_bytes + phone_bytes;
    let mut add = |entries: &mut Vec<Entry>, e: Entry| {
        if total + e.bytes <= TOTAL_CAP {
            total += e.bytes;
            entries.push(e);
        }
    };
    if !src.include_logs {
        return Plan { entries, summary, phone };
    }

    for (name, path, len) in list_files(&src.app_data.join("logs"), is_app_log_name) {
        add(&mut entries, file_entry(format!("logs/{name}"), path, len, APP_LOG_TAIL, Kind::AppLog));
    }

    let mut crashes: Vec<(SystemTime, String, PathBuf, u64)> = src
        .reports_dir
        .as_deref()
        .map(|dir| list_files(dir, is_crash_name))
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(name, path, len)| {
            let modified = modified_within(&path, now, CRASH_MAX_AGE)?;
            crash_report_is_ours(&path).then_some((modified, name, path, len))
        })
        .collect();
    crashes.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, name, path, len) in crashes.into_iter().take(MAX_CRASH_REPORTS) {
        add(&mut entries, file_entry(format!("crash-reports/{name}"), path, len, CRASH_TAIL, Kind::CrashReport));
    }

    for (name, path, len) in
        list_files(&src.app_data.join("plugins/logs"), is_plugin_log_name).into_iter().take(MAX_PLUGIN_LOGS)
    {
        add(&mut entries, file_entry(format!("plugin-logs/{name}"), path, len, PLUGIN_LOG_TAIL, Kind::PluginLog));
    }

    Plan { entries, summary, phone }
}

fn suggested_name(now_ms: i64) -> String {
    // 2026-11-11T22:40:14.381Z -> 20261111-224014
    let iso = crate::app_log::iso(now_ms);
    let stamp: String = iso.chars().take(19).filter(|c| c.is_ascii_digit() || *c == 'T').collect();
    format!("ante-desktop-support-{}.zip", stamp.replace('T', "-"))
}

pub fn preview(src: &Sources) -> Preview {
    let plan = plan(src);
    let total_bytes = plan.entries.iter().map(|e| e.bytes).sum();
    Preview {
        files: plan.entries,
        total_bytes,
        excluded: EXCLUDED.iter().map(|s| s.to_string()).collect(),
        suggested_name: suggested_name(src.now_ms),
        include_logs: src.include_logs,
        logs_warning: LOGS_WARNING.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Export

/// Removes a directory tree on drop.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Removes a file on drop unless disarmed.
struct PartialFile(Option<PathBuf>);

impl PartialFile {
    fn keep(&mut self) {
        self.0 = None;
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn validate_dest(dest: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    checked_dest(dest, home, "support bundle", "zip")
}

/// Where `what` may be saved: a full path to a `.<extension>` file, new or a regular file, outside `~/.ante`.
pub(crate) fn checked_dest(dest: &str, home: Option<&Path>, what: &str, extension: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(dest);
    if !path.is_absolute() {
        return Err(format!("Choose a full path for the {what}."));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("The destination path must not contain \"..\".".into());
    }
    if path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() != Some(extension) {
        return Err(format!("The {what} must be saved as a .{extension} file."));
    }
    if let Some(home) = home {
        if path.starts_with(home.join(".ante")) {
            return Err("Choose a destination outside ~/.ante.".into());
        }
    }
    let parent = path.parent().ok_or("The destination has no folder.")?;
    if !real_dir(parent) && !parent.is_dir() {
        return Err(format!("{}: folder does not exist", parent.display()));
    }
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if !meta.is_file() {
            return Err(format!("{}: exists and is not a regular file", path.display()));
        }
    }
    Ok(path)
}

fn io_err(path: &Path, e: std::io::Error) -> String {
    format!("{}: {e}", path.display())
}

/// Writes the redacted, capped bundle into `root`. Returns the entries with
/// exact sizes.
fn stage(plan: &Plan, src: &Sources, root: &Path) -> Result<Vec<Entry>, String> {
    let home = src.home.as_deref();
    let mut staged = Vec::with_capacity(plan.entries.len());
    for entry in &plan.entries {
        let (text, truncated) = match (&entry.source, entry.kind) {
            (None, Kind::Phone) => (serde_json::to_string_pretty(&plan.phone).map_err(|e| e.to_string())?, false),
            (None, _) => (serde_json::to_string_pretty(&plan.summary).map_err(|e| e.to_string())?, false),
            (Some(path), kind) => {
                let cap = match kind {
                    Kind::AppLog => APP_LOG_TAIL,
                    Kind::PluginLog => PLUGIN_LOG_TAIL,
                    _ => CRASH_TAIL,
                };
                match read_tail(path, cap) {
                    Ok(read) => read,
                    // A file that vanished or became a symlink since the preview is left out.
                    Err(_) => continue,
                }
            }
        };
        let text = if entry.source.is_some() { scrub(&text, home) } else { text };
        let dest = root.join(&entry.path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| io_err(parent, e))?;
        }
        std::fs::write(&dest, text.as_bytes()).map_err(|e| io_err(&dest, e))?;
        staged.push(Entry { bytes: text.len() as u64, truncated, ..entry.clone() });
    }
    Ok(staged)
}

fn zip_folder(folder: &Path, zip: &Path) -> Result<(), String> {
    if !Path::new(ZIP_TOOL).exists() {
        return Err("Exporting a support bundle needs /usr/bin/ditto (macOS).".into());
    }
    let out = Command::new(ZIP_TOOL)
        .args(["-c", "-k", "--norsrc", "--keepParent"])
        .arg(folder)
        .arg(zip)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("could not run ditto: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    Err(format!("ditto failed: {}", crate::app_log::truncate(stderr.trim(), 300)))
}

/// Builds the bundle and puts it at `dest`. On any error nothing is left at
/// `dest` (an existing file there is only replaced by a complete zip).
pub fn export(src: &Sources, dest: &str) -> Result<ExportResult, String> {
    export_with(src, dest, &zip_folder)
}

fn export_with(
    src: &Sources,
    dest: &str,
    zipper: &dyn Fn(&Path, &Path) -> Result<(), String>,
) -> Result<ExportResult, String> {
    let dest = validate_dest(dest, src.home.as_deref())?;
    let parent = dest.parent().ok_or("The destination has no folder.")?;

    // Prove the destination is writable before doing any work, and keep the
    // reservation so the final step is a same-folder rename.
    let partial_path = parent.join(format!(".ante-support-{}.partial", uuid::Uuid::new_v4().simple()));
    let mut partial_guard = PartialFile(Some(partial_path.clone()));
    let mut partial = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial_path)
        .map_err(|e| io_err(parent, e))?;

    let plan = plan(src);
    let stamp = suggested_name(src.now_ms);
    let top = stamp.trim_end_matches(".zip").to_string();
    let staging = TempDir(std::env::temp_dir().join(format!("ante-desktop-diagnostics-{}", uuid::Uuid::new_v4().simple())));
    let root = staging.0.join(&top);
    std::fs::create_dir_all(&root).map_err(|e| io_err(&root, e))?;
    let files = stage(&plan, src, &root)?;

    let zip = staging.0.join("bundle.zip");
    zipper(&root, &zip)?;

    let mut zipped = std::fs::File::open(&zip).map_err(|e| io_err(&zip, e))?;
    let bytes = std::io::copy(&mut zipped, &mut partial).map_err(|e| io_err(&partial_path, e))?;
    partial.flush().map_err(|e| io_err(&partial_path, e))?;
    drop(partial);
    std::fs::rename(&partial_path, &dest).map_err(|e| io_err(&dest, e))?;
    partial_guard.keep();

    crate::app_log::info("diagnostics.export", json!({ "files": files.len(), "bytes": bytes }));
    Ok(ExportResult { path: dest.to_string_lossy().into_owned(), bytes, files })
}

// ---------------------------------------------------------------------------
// Commands

fn macos_version() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/sw_vers").arg("-productVersion").stdin(Stdio::null()).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (out.status.success() && !text.is_empty() && text.len() <= 32).then_some(text)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn sources(app: &AppHandle, include_logs: bool) -> Result<Sources, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let home = crate::dirs_home().map(PathBuf::from);
    let reports_dir = if cfg!(target_os = "macos") {
        home.as_ref().map(|h| h.join("Library/Logs/DiagnosticReports"))
    } else {
        None
    };
    let mobile = app.try_state::<crate::mobile_access::MobileHost>().map(|host| host.diagnostics_snapshot());
    Ok(Sources {
        app_data,
        home,
        reports_dir,
        resource_dir: crate::onboarding::resource_dir(),
        now_ms: SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        // Set `ANTE_DESKTOP_COMMIT` in the environment of the release build to record it;
        // build.rs fills it from git when it is not set.
        commit: option_env!("ANTE_DESKTOP_COMMIT").filter(|c| !c.is_empty()).map(str::to_string),
        os_version: macos_version(),
        mobile,
        include_logs,
    })
}

/// The files a support bundle would contain, and their sizes. Writes nothing. Free-form logs
/// are part of it only with `include_logs`.
#[tauri::command]
pub async fn diagnostics_preview(app: AppHandle, include_logs: Option<bool>) -> Result<Preview, String> {
    let src = sources(&app, include_logs == Some(true))?;
    tauri::async_runtime::spawn_blocking(move || preview(&src)).await.map_err(|e| e.to_string())
}

/// Writes the support bundle zip to `dest` (an absolute `.zip` path).
#[tauri::command]
pub async fn diagnostics_export(app: AppHandle, dest: String, include_logs: Option<bool>) -> Result<ExportResult, String> {
    let src = sources(&app, include_logs == Some(true))?;
    tauri::async_runtime::spawn_blocking(move || export(&src, &dest))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_preview_keeps_only_recent_known_events_and_numeric_durations() {
        let mut text = "{\"event\":\"app.start\"}\n".repeat(12);
        text.push_str(r#"{"event":"invoke.slow","ms":231,"error":"private"}
{"event":"private","ms":1}
{"event":"boot.ui_ready","ms":"private"}
{"event":"watchdog.webview_unresponsive","waited_ms":2001,"session":"private"}"#);
        assert_eq!(session_events(&text), format!("{}invoke.slow 231 ms\nwatchdog.webview_unresponsive 2001 ms", "app.start\n".repeat(10)));
    }
    use std::fs;

    /// Export tests count staging folders in the shared temp dir, so they must
    /// not overlap with each other.
    static STAGING: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn staging_lock() -> std::sync::MutexGuard<'static, ()> {
        STAGING.lock().unwrap_or_else(|e| e.into_inner())
    }

    struct Tmp(PathBuf);

    impl Tmp {
        fn new(label: &str) -> Self {
            let p = std::env::temp_dir().join(format!("ante-diag-test-{label}-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&p).unwrap();
            // Resolve /var -> /private/var so starts_with checks are stable.
            Tmp(fs::canonicalize(&p).unwrap())
        }
        fn path(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            p
        }
        /// The directory itself, created.
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
        fn write(&self, rel: &str, body: &str) -> PathBuf {
            let p = self.path(rel);
            fs::write(&p, body).unwrap();
            p
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn now_ms() -> i64 {
        SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64
    }

    /// A fake home with app data, `~/.ante` secrets, transcripts, notes, plugins
    /// and crash reports.
    fn fixture(t: &Tmp) -> Sources {
        let home = t.path("home");
        let res = t.path("res");
        // Things that must never appear.
        t.write("home/.ante/auth", "SECRET-AUTH-FILE-CONTENT");
        t.write("home/.ante/credentials", "SECRET-CREDENTIALS");
        t.write("home/.ante/catalog.json", "SECRET-CATALOG");
        t.write("home/.ante/settings.json", "SECRET-SETTINGS");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/linear-token", "SECRET-LINEAR-TOKEN");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/remote-machines.json", "SECRET-REMOTE-MACHINES");
        t.write("home/.ante/sessions/abc/transcript.jsonl", "TRANSCRIPT-BODY secret plans");
        t.write("home/notes/idea.md", "NOTE-BODY");
        t.write("home/project/src/main.rs", "PROJECT-FILE");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/settings.json", "APP-SETTINGS-BODY");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/notes/n.md", "APP-NOTES-BODY");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/transcripts/t.jsonl", "APP-TRANSCRIPT");
        t.write("home/Library/Application Support/xyz.roguelitelabs.ante-desktop/logs/auth.txt", "NOT-A-LOG-NAME");
        // Things that belong.
        let data = "home/Library/Application Support/xyz.roguelitelabs.ante-desktop";
        t.write(&format!("{data}/logs/ante-desktop.log"), "{\"event\":\"app.start\"}\n{\"event\":\"x\"}\n");
        t.write(&format!("{data}/logs/ante-desktop.log.1"), "{\"event\":\"old\"}\n");
        t.write(&format!("{data}/plugins/logs/slides.log"), "slides started\n");
        t.write(&format!("{data}/plugins/logs/notes.txt"), "NOT-A-PLUGIN-LOG");
        t.write(&format!("{data}/plugins/state.json"), &json!({
            "trust": { "/Users/someone/secret-project": { "mine": "hash1" } },
            "disabled": ["user:mine", "project:/Users/someone/secret-project:mine"],
            "bundledTrust": { "slides": "abcdef" },
            "setupScripts": { "/Users/someone/secret-project": "hash2" },
        }).to_string());
        fs::create_dir_all(t.path(&format!("{data}/plugins/mine"))).unwrap();
        t.write(&format!("{data}/onboarding.json"), &json!({
            "schema": 1, "completedAt": 1, "mode": "installed",
            "anteBin": "/Users/someone/.ante/bin/ante", "workspaceRoot": "/Users/someone/secret-project",
            "bundledVersion": "0.3.4",
        }).to_string());
        t.write("res/node/VERSION", "26.13.0\n");
        fs::create_dir_all(res.join("plugins/slides")).unwrap();
        fs::create_dir_all(res.join("plugins/sheets")).unwrap();
        Sources {
            app_data: t.0.join(data),
            home: Some(home.clone()),
            reports_dir: Some(t.dir("reports")),
            resource_dir: Some(res),
            now_ms: now_ms(),
            app_version: "0.17.0".into(),
            commit: Some("abc1234".into()),
            os_version: Some("26.2".into()),
            mobile: Some(phone_snapshot()),
            // Most tests are about what a log can leak; the default is tested on its own.
            include_logs: true,
        }
    }

    /// What `MobileHost::diagnostics_snapshot` produces, with synthetic values.
    fn phone_snapshot() -> Value {
        json!({
            "schema": 1,
            "transport": { "protocol": 1, "alpn": "ante-mobile/1", "quic": "quinn 0.11", "enabled": true },
            "devices": [{ "id": "device-0a1b2c3d4e5f", "client": { "app": "0.1.0", "build": "57", "js": "bundle-9f8e7d", "protocol": 1, "features": ["toolApprovals"] } }],
            "commands": [{ "command": "command-aabbccddeeff", "device": "device-0a1b2c3d4e5f", "stage": "completed", "at": "2026-11-13T10:00:00.000Z" }],
            "approvals": { "pending": 1, "total": 2, "recent": [{ "id": "approval-112233445566", "workflow": "tool", "status": "pending" }] },
            "errors": [{ "at": "2026-11-13T10:00:01.000Z", "code": "timeout", "method": "conversation.send", "stage": "reply", "device": "device-0a1b2c3d4e5f", "command": "command-aabbccddeeff" }],
        })
    }

    fn paths(plan: &Plan) -> Vec<String> {
        plan.entries.iter().map(|e| e.path.clone()).collect()
    }

    /// Every byte the staged bundle would hold, as one string.
    fn staged_text(src: &Sources, t: &Tmp) -> String {
        let plan = plan(src);
        let root = t.path("stage/root");
        fs::create_dir_all(&root).unwrap();
        stage(&plan, src, &root).unwrap();
        let mut all = String::new();
        fn walk(dir: &Path, all: &mut String) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, all);
                } else {
                    all.push_str(&p.to_string_lossy());
                    all.push('\n');
                    all.push_str(&fs::read_to_string(&p).unwrap());
                    all.push('\n');
                }
            }
        }
        walk(&root, &mut all);
        all
    }

    #[test]
    fn plan_lists_only_allowlisted_files() {
        let t = Tmp::new("allow");
        let src = fixture(&t);
        let listed = paths(&plan(&src));
        assert_eq!(
            listed,
            ["summary.json", "phone.json", "logs/ante-desktop.log", "logs/ante-desktop.log.1", "plugin-logs/slides.log"]
        );
    }

    #[test]
    fn the_default_bundle_has_no_free_text_logs_or_plugin_stderr() {
        let t = Tmp::new("default");
        let mut src = fixture(&t);
        src.include_logs = false;
        // A crash report exists too; it is a log, so it is behind the option as well.
        fs::write(src.reports_dir.clone().unwrap().join("ante-desktop-1.ips"), "{\"bundleID\":\"xyz.roguelitelabs.ante-desktop\"}").unwrap();
        fs::write(src.app_data.join("plugins/logs/slides.log"), "PLUGIN-STDERR-FREE-TEXT /Users/someone/secret-project\n").unwrap();
        fs::write(src.app_data.join("logs/ante-desktop.log"), "{\"harness_stderr\":\"HARNESS-FREE-TEXT\"}\n").unwrap();
        let listed = paths(&plan(&src));
        assert_eq!(listed, ["summary.json", "phone.json"]);
        let text = staged_text(&src, &t);
        for needle in ["PLUGIN-STDERR-FREE-TEXT", "HARNESS-FREE-TEXT", "secret-project", "NOT-A-LOG-NAME"] {
            assert!(!text.contains(needle), "{needle} leaked into the default bundle");
        }
        let preview = preview(&src);
        assert!(!preview.include_logs);
        assert!(preview.excluded.iter().any(|e| e.contains("Free-form logs")));
        assert!(preview.logs_warning.contains("free text"));
    }

    #[test]
    fn the_default_bundle_carries_build_and_phone_identity_with_opaque_ids_and_codes() {
        let t = Tmp::new("identity");
        let mut src = fixture(&t);
        src.include_logs = false;
        let summary = summary_json(&src);
        assert_eq!(summary["app"]["version"], "0.17.0");
        assert_eq!(summary["app"]["commit"], "abc1234");
        assert_eq!(summary["bundleContents"]["logsIncluded"], false);
        let text = staged_text(&src, &t);
        // The phone's native and JS identity, the stage, the timestamps and the error code are there...
        for want in ["bundle-9f8e7d", "\"build\": \"57\"", "\"stage\": \"completed\"", "2026-11-13T10:00:01.000Z", "\"code\": \"timeout\"", "ante-mobile/1"] {
            assert!(text.contains(want), "{want} missing from the default bundle");
        }
        // ...and no free-form field exists in the phone report.
        let phone = &plan(&src).phone;
        for key in ["message", "error", "stderr", "path", "name", "address", "fingerprint", "content"] {
            fn has_key(v: &Value, key: &str) -> bool {
                match v {
                    Value::Object(m) => m.iter().any(|(k, v)| k.eq_ignore_ascii_case(key) || has_key(v, key)),
                    Value::Array(a) => a.iter().any(|v| has_key(v, key)),
                    _ => false,
                }
            }
            assert!(!has_key(phone, key), "phone.json has a `{key}` field");
        }
    }

    #[test]
    fn including_logs_adds_them_and_says_so() {
        let t = Tmp::new("withlogs");
        let src = fixture(&t);
        let p = preview(&src);
        assert!(p.include_logs);
        assert!(p.files.iter().any(|f| f.kind == Kind::AppLog) && p.files.iter().any(|f| f.kind == Kind::PluginLog));
        assert_eq!(summary_json(&src)["bundleContents"]["logsIncluded"], true);
    }

    #[test]
    fn bundle_contains_nothing_from_dot_ante_transcripts_notes_or_settings() {
        let t = Tmp::new("exclude");
        let src = fixture(&t);
        let text = staged_text(&src, &t);
        for needle in [
            "SECRET-AUTH-FILE-CONTENT",
            "SECRET-CREDENTIALS",
            "SECRET-CATALOG",
            "SECRET-SETTINGS",
            "SECRET-LINEAR-TOKEN",
            "SECRET-REMOTE-MACHINES",
            "TRANSCRIPT-BODY",
            "NOTE-BODY",
            "PROJECT-FILE",
            "APP-SETTINGS-BODY",
            "APP-NOTES-BODY",
            "APP-TRANSCRIPT",
            "NOT-A-LOG-NAME",
            "NOT-A-PLUGIN-LOG",
            "secret-project",
            "/Users/someone",
            "hash1",
            "hash2",
            "abcdef",
        ] {
            assert!(!text.contains(needle), "{needle} leaked into the bundle");
        }
        // And the plan itself never names those files.
        let listed = paths(&plan(&src)).join(" ");
        for name in [
            "auth", "credentials", "catalog", "transcript", "settings.json", "notes", "idea.md", "main.rs",
            "linear-token", "remote-machines",
        ] {
            assert!(!listed.contains(name), "{name} is listed");
        }
    }

    #[test]
    fn read_tail_refuses_a_file_swapped_for_a_symlink_after_planning() {
        let t = Tmp::new("swap");
        let secret = t.path("secret");
        fs::write(&secret, "SECRET-AUTH-FILE-CONTENT").unwrap();
        let log = t.path("a.log");
        fs::write(&log, "fine\n").unwrap();
        assert_eq!(read_tail(&log, 1024).unwrap().0, "fine\n");
        fs::remove_file(&log).unwrap();
        std::os::unix::fs::symlink(&secret, &log).unwrap();
        assert!(read_tail(&log, 1024).is_err());
        assert!(read_tail(t.0.as_path(), 1024).is_err(), "a directory is not a regular file");
    }

    #[test]
    fn symlinks_in_log_folders_are_not_followed() {
        let t = Tmp::new("symlink");
        let src = fixture(&t);
        let secret = t.0.join("home/.ante/auth");
        std::os::unix::fs::symlink(&secret, src.app_data.join("logs/ante-desktop.log.2")).unwrap();
        std::os::unix::fs::symlink(&secret, src.app_data.join("plugins/logs/evil.log")).unwrap();
        let reports = src.reports_dir.clone().unwrap();
        std::os::unix::fs::symlink(&secret, reports.join("evil.ips")).unwrap();
        let listed = paths(&plan(&src));
        assert!(!listed.iter().any(|p| p.contains("evil") || p.ends_with(".log.2")), "{listed:?}");
        assert!(!staged_text(&src, &t).contains("SECRET-AUTH-FILE-CONTENT"));
        // A whole logs folder that is a symlink is skipped too.
        let t2 = Tmp::new("symdir");
        let mut src2 = fixture(&t2);
        let real_logs = src2.app_data.join("logs");
        let moved = t2.0.join("elsewhere");
        fs::rename(&real_logs, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &real_logs).unwrap();
        src2.reports_dir = None;
        assert!(!paths(&plan(&src2)).iter().any(|p| p.starts_with("logs/")));
    }

    #[test]
    fn crash_reports_are_this_app_and_recent_only() {
        let t = Tmp::new("crash");
        let src = fixture(&t);
        let reports = src.reports_dir.clone().unwrap();
        fs::write(reports.join("ante-desktop-2026-11-10.ips"), "{\"bundleID\":\"xyz.roguelitelabs.ante-desktop\"}\nbody").unwrap();
        fs::write(reports.join("other-app.ips"), "{\"bundleID\":\"com.example.other\"}\nbody").unwrap();
        fs::write(reports.join("not-a-report.txt"), "xyz.roguelitelabs.ante-desktop").unwrap();
        let old = reports.join("ante-desktop-old.ips");
        fs::write(&old, "{\"bundleID\":\"xyz.roguelitelabs.ante-desktop\"}").unwrap();
        let f = fs::OpenOptions::new().write(true).open(&old).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(10 * 24 * 3600)).unwrap();
        let listed = paths(&plan(&src));
        assert!(listed.contains(&"crash-reports/ante-desktop-2026-11-10.ips".to_string()), "{listed:?}");
        assert!(!listed.iter().any(|p| p.contains("other-app") || p.contains("not-a-report") || p.contains("old")), "{listed:?}");
    }

    #[test]
    fn crash_report_count_is_capped_newest_first() {
        let t = Tmp::new("crashcap");
        let src = fixture(&t);
        let reports = src.reports_dir.clone().unwrap();
        for i in 0..12u64 {
            let p = reports.join(format!("ante-desktop-{i:02}.ips"));
            fs::write(&p, "{\"bundleID\":\"xyz.roguelitelabs.ante-desktop\"}").unwrap();
            let f = fs::OpenOptions::new().write(true).open(&p).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(60 * (12 - i))).unwrap();
        }
        let crashes: Vec<String> = paths(&plan(&src)).into_iter().filter(|p| p.starts_with("crash-reports/")).collect();
        assert_eq!(crashes.len(), MAX_CRASH_REPORTS);
        assert!(crashes.contains(&"crash-reports/ante-desktop-11.ips".to_string()));
        assert!(!crashes.contains(&"crash-reports/ante-desktop-00.ips".to_string()));
    }

    #[test]
    fn big_files_are_tail_capped_on_a_line_boundary() {
        let t = Tmp::new("cap");
        let src = fixture(&t);
        let line = "{\"event\":\"filler\",\"n\":1}\n";
        let body = line.repeat((PLUGIN_LOG_TAIL as usize * 3) / line.len());
        fs::write(src.app_data.join("plugins/logs/slides.log"), &body).unwrap();
        let p = plan(&src);
        let e = p.entries.iter().find(|e| e.path == "plugin-logs/slides.log").unwrap();
        assert!(e.truncated);
        assert_eq!(e.bytes, PLUGIN_LOG_TAIL);
        let root = t.path("stage/root");
        let staged = stage(&p, &src, &root).unwrap();
        let s = staged.iter().find(|e| e.path == "plugin-logs/slides.log").unwrap();
        assert!(s.truncated && s.bytes <= PLUGIN_LOG_TAIL, "{}", s.bytes);
        let out = fs::read_to_string(root.join("plugin-logs/slides.log")).unwrap();
        assert!(out.starts_with("{\"event\""), "starts mid-line: {:?}", &out[..30]);
        assert!(out.ends_with('\n'));
    }

    #[test]
    fn total_size_stays_under_the_cap() {
        let t = Tmp::new("total");
        let src = fixture(&t);
        for i in 0..MAX_PLUGIN_LOGS + 8 {
            let p = src.app_data.join(format!("plugins/logs/p{i:02}.log"));
            fs::write(p, vec![b'a'; PLUGIN_LOG_TAIL as usize * 2]).unwrap();
        }
        for name in ["ante-desktop.log", "ante-desktop.log.1", "ante-desktop.log.2"] {
            fs::write(src.app_data.join("logs").join(name), vec![b'b'; APP_LOG_TAIL as usize * 2]).unwrap();
        }
        let p = plan(&src);
        let total: u64 = p.entries.iter().map(|e| e.bytes).sum();
        assert!(total <= TOTAL_CAP, "{total}");
        assert!(p.entries.iter().filter(|e| e.kind == Kind::PluginLog).count() <= MAX_PLUGIN_LOGS);
        // App logs outrank plugin logs when something has to give.
        assert_eq!(p.entries.iter().filter(|e| e.kind == Kind::AppLog).count(), 3);
    }

    #[test]
    fn token_shaped_strings_and_home_paths_are_scrubbed() {
        let t = Tmp::new("redact");
        let src = fixture(&t);
        let home = src.home.clone().unwrap();
        let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
        let body = format!(
            "stderr: Authorization: Bearer sk-live-SUPERSECRETVALUE1234 token={secret} at {}/project/x.rs\nplain line\n",
            home.display()
        );
        fs::write(src.app_data.join("plugins/logs/slides.log"), body).unwrap();
        let text = staged_text(&src, &t);
        assert!(!text.contains("SUPERSECRETVALUE"), "bearer leaked");
        assert!(!text.contains(secret), "token leaked");
        assert!(!text.contains(home.to_string_lossy().as_ref()), "home path leaked");
        assert!(text.contains("~/project/x.rs"));
        assert!(text.contains("plain line"));
    }

    #[test]
    fn summary_has_versions_mode_and_plugin_flags_but_no_paths() {
        let t = Tmp::new("summary");
        let src = fixture(&t);
        let v = summary_json(&src);
        assert_eq!(v["app"]["version"], "0.17.0");
        assert_eq!(v["app"]["commit"], "abc1234");
        assert!(v["bundled"].get("ante").is_none());
        assert_eq!(v["onboarding"]["installedAnte"], "0.3.4");
        assert_eq!(v["bundled"]["node"], "26.13.0");
        assert_eq!(v["system"]["osVersion"], "26.2");
        assert_eq!(v["onboarding"]["mode"], "installed");
        assert_eq!(v["onboarding"]["completed"], true);
        let bundled = v["plugins"]["bundled"].as_array().unwrap();
        let slides = bundled.iter().find(|p| p["id"] == "slides").unwrap();
        assert_eq!(slides["trusted"], true);
        let sheets = bundled.iter().find(|p| p["id"] == "sheets").unwrap();
        assert_eq!(sheets["trusted"], false);
        let mine = v["plugins"]["installed"].as_array().unwrap().iter().find(|p| p["id"] == "mine").unwrap();
        assert_eq!(mine["enabled"], false);
        assert_eq!(v["plugins"]["projectScoped"]["projectsWithTrust"], 1);
        let text = v.to_string();
        assert!(!text.contains("someone") && !text.contains("anteBin") && !text.contains("workspaceRoot"));
    }

    #[test]
    fn summary_survives_missing_everything() {
        let t = Tmp::new("empty");
        let src = Sources {
            app_data: t.0.join("nope"),
            home: None,
            reports_dir: None,
            resource_dir: None,
            now_ms: now_ms(),
            app_version: "0.17.0".into(),
            commit: None,
            os_version: None,
            mobile: None,
            include_logs: false,
        };
        let p = plan(&src);
        assert_eq!(paths(&p), ["summary.json", "phone.json"]);
        assert!(p.summary["bundled"]["node"].is_null());
    }

    #[test]
    fn dest_validation() {
        let t = Tmp::new("dest");
        let home = t.path("home");
        assert!(validate_dest("relative.zip", None).is_err());
        assert!(validate_dest(&format!("{}/a.txt", t.0.display()), None).is_err());
        assert!(validate_dest(&format!("{}/x/../a.zip", t.0.display()), None).is_err());
        assert!(validate_dest(&format!("{}/missing/a.zip", t.0.display()), None).is_err());
        fs::create_dir_all(home.join(".ante")).unwrap();
        assert!(validate_dest(&format!("{}/.ante/a.zip", home.display()), Some(&home)).is_err());
        fs::create_dir_all(t.0.join("dir.zip")).unwrap();
        assert!(validate_dest(&format!("{}/dir.zip", t.0.display()), None).is_err());
        assert!(validate_dest(&format!("{}/ok.zip", t.0.display()), None).is_ok());
    }

    fn unzip_list(zip: &Path) -> Vec<String> {
        let out = Command::new("/usr/bin/unzip").arg("-Z1").arg(zip).output().unwrap();
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).lines().map(str::to_string).collect()
    }

    #[test]
    fn export_writes_a_zip_with_the_planned_files_and_leaves_no_temp() {
        let _staging = staging_lock();
        if !Path::new(ZIP_TOOL).exists() || !Path::new("/usr/bin/unzip").exists() {
            return;
        }
        let t = Tmp::new("export");
        let src = fixture(&t);
        let out_dir = t.dir("out");
        let dest = out_dir.join("bundle.zip");
        let result = export(&src, dest.to_str().unwrap()).unwrap();
        assert_eq!(result.path, dest.to_string_lossy());
        assert!(result.bytes > 0 && fs::metadata(&dest).unwrap().len() == result.bytes);
        let names = unzip_list(&dest);
        assert!(names.iter().all(|n| !n.contains("__MACOSX")), "{names:?}");
        for want in ["summary.json", "logs/ante-desktop.log", "plugin-logs/slides.log"] {
            assert!(names.iter().any(|n| n.ends_with(want)), "{want} missing from {names:?}");
        }
        assert!(!names.iter().any(|n| n.contains("auth") || n.contains("transcript")), "{names:?}");
        // Only the zip is in the destination folder; no .partial.
        let left: Vec<String> =
            fs::read_dir(&out_dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["bundle.zip"]);
    }

    #[test]
    fn export_to_an_unwritable_destination_errors_without_partial_files() {
        let _staging = staging_lock();
        use std::os::unix::fs::PermissionsExt;
        let t = Tmp::new("unwritable");
        let src = fixture(&t);
        let out_dir = t.dir("ro");
        fs::set_permissions(&out_dir, fs::Permissions::from_mode(0o555)).unwrap();
        // Root ignores mode bits; skip the assertion there.
        let probe = out_dir.join("probe");
        let writable_anyway = fs::write(&probe, "x").is_ok();
        let _ = fs::remove_file(&probe);
        let before_tmp = fs::read_dir(std::env::temp_dir())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("ante-desktop-diagnostics-"))
            .count();
        let result = export(&src, out_dir.join("bundle.zip").to_str().unwrap());
        fs::set_permissions(&out_dir, fs::Permissions::from_mode(0o755)).unwrap();
        if writable_anyway {
            return;
        }
        let err = result.expect_err("export into a read-only folder must fail");
        assert!(err.contains(out_dir.to_string_lossy().as_ref()), "{err}");
        assert_eq!(fs::read_dir(&out_dir).unwrap().count(), 0, "partial files left behind");
        let after_tmp = fs::read_dir(std::env::temp_dir())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("ante-desktop-diagnostics-"))
            .count();
        assert!(after_tmp <= before_tmp, "staging folder left behind");
    }

    #[test]
    fn failed_zip_leaves_no_partial_and_keeps_an_existing_file() {
        let _staging = staging_lock();
        let t = Tmp::new("keep");
        let src = fixture(&t);
        let out_dir = t.dir("out");
        let dest = out_dir.join("bundle.zip");
        fs::write(&dest, "previous good bundle").unwrap();
        let failing = |_: &Path, _: &Path| -> Result<(), String> { Err("zip exploded".into()) };
        let err = export_with(&src, dest.to_str().unwrap(), &failing).unwrap_err();
        assert!(err.contains("zip exploded"));
        assert_eq!(fs::read_to_string(&dest).unwrap(), "previous good bundle");
        let left: Vec<String> =
            fs::read_dir(&out_dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["bundle.zip"], "partial file left behind");
        // Same with no previous file: nothing at all is created.
        let dest2 = out_dir.join("second.zip");
        assert!(export_with(&src, dest2.to_str().unwrap(), &failing).is_err());
        assert!(!dest2.exists());
        assert_eq!(fs::read_dir(&out_dir).unwrap().count(), 1);
    }

    #[test]
    fn suggested_name_is_filesystem_safe() {
        // 2026-11-11T22:40:14Z
        assert_eq!(suggested_name(1_794_436_814_000), "ante-desktop-support-20261111-224014.zip");
    }

    #[test]
    fn name_filters() {
        assert!(is_app_log_name("ante-desktop.log") && is_app_log_name("ante-desktop.log.2"));
        assert!(!is_app_log_name("ante-desktop.log.0") && !is_app_log_name("ante-desktop.log.x") && !is_app_log_name("auth"));
        assert!(is_plugin_log_name("slides.log") && is_plugin_log_name("my-plugin.log.1"));
        assert!(!is_plugin_log_name("../x.log") && !is_plugin_log_name("Slides.log") && !is_plugin_log_name("a.log.2"));
        assert!(is_crash_name("ante-desktop-2026-11-10-120000.ips") && !is_crash_name("../x.ips") && !is_crash_name("a.txt"));
    }
}
