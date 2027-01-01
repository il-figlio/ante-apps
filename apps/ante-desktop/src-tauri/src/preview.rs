//! Docked preview pane: one child webview per window, positioned over the
//! rect the React pane reports (logical px, window content coordinates).
//!
//! Security: the page is untrusted remote content. Only `http(s)` (and `file:`
//! inside the opening session's cwd) is loaded, navigations are re-checked, and
//! no capability grants IPC to a remote origin (see `capabilities/default.json`:
//! capabilities without a `remote` section apply to local origins only).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, State, Webview, WebviewUrl,
    Window,
};
use url::Url;

const EVENT: &str = "preview-state";
const LABEL_PREFIX: &str = "preview-";
const CONSOLE_LIMIT: usize = 500;

/// Buffers console output and uncaught errors on `window.__anteConsole`.
const INIT_SCRIPT: &str = r#"
(function () {
  if (window.__anteConsole) return;
  var MAX = 500, seq = 0, buf = [];
  function text(v) {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.stack || (v.name + ': ' + v.message);
    try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; }
    catch (e) { try { return String(v); } catch (e2) { return '[unprintable]'; } }
  }
  function push(level, parts) {
    var t = parts.map(text).join(' ');
    if (t.length > 4000) t = t.slice(0, 4000) + '...';
    buf.push({ id: ++seq, t: Date.now(), level: level, text: t });
    if (buf.length > MAX) buf.shift();
  }
  ['log', 'info', 'warn', 'error', 'debug'].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      try { push(level, Array.prototype.slice.call(arguments)); } catch (e) {}
      return orig && orig.apply(console, arguments);
    };
  });
  window.addEventListener('error', function (e) {
    push('uncaught', [e.message + (e.filename ? ' (' + e.filename + ':' + e.lineno + ')' : '')]);
  });
  window.addEventListener('unhandledrejection', function (e) {
    push('unhandledrejection', [e.reason]);
  });
  Object.defineProperty(window, '__anteConsole', {
    value: {
      read: function (since, limit) {
        var out = buf.filter(function (m) { return m.id > since; });
        if (out.length > limit) out = out.slice(out.length - limit);
        return { entries: out, next: seq };
      }
    }
  });
})();
"#;

#[derive(Default)]
pub struct PreviewHost {
    entries: Mutex<HashMap<String, Entry>>,
}

impl PreviewHost {
    /// Poison-proof: the page callbacks run on the main thread, where a panic
    /// from `unwrap()` on a poisoned lock would take the whole app down.
    fn entries(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// True while another thread holds the entries lock (the watchdog reports it
/// next to a blocked main thread: that pairing was a real deadlock, see
/// `snapshot`).
pub fn lock_held(app: &AppHandle) -> bool {
    app.try_state::<PreviewHost>()
        .is_some_and(|host| matches!(host.entries.try_lock(), Err(std::sync::TryLockError::WouldBlock)))
}

#[derive(Clone, Default)]
struct Entry {
    cwd: Option<PathBuf>,
    url: String,
    title: String,
    loading: bool,
    can_back: bool,
    can_forward: bool,
}

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PreviewState {
    pub open: bool,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

// ---------------------------------------------------------------------------
// URL policy

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
}

/// Turns address-bar input into a URL string: bare hosts get a scheme.
pub fn normalize_input(raw: &str) -> String {
    let raw = raw.trim();
    if raw.contains("://") {
        return raw.to_string();
    }
    let authority = raw.split(['/', '?', '#']).next().unwrap_or("");
    // `name:rest` where rest is not a port is a real scheme (mailto:, javascript:, file:).
    if let Some((head, rest)) = authority.rsplit_once(':') {
        let is_port = !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
        if !is_port && !head.ends_with(']') && !head.contains(':') {
            return raw.to_string();
        }
    }
    let host = authority
        .rsplit_once(':')
        .filter(|(h, p)| !h.ends_with(':') && p.chars().all(|c| c.is_ascii_digit()))
        .map(|(h, _)| h)
        .unwrap_or(authority);
    if is_loopback_host(host) {
        format!("http://{raw}")
    } else {
        format!("https://{raw}")
    }
}

/// The only URLs the pane may load: `http(s)` with a host, or `file:` inside `cwd`.
pub fn validate_url(raw: &str, cwd: Option<&Path>) -> Result<Url, String> {
    let url = Url::parse(&normalize_input(raw)).map_err(|e| format!("Invalid URL: {e}"))?;
    match url.scheme() {
        "http" | "https" => {
            if url.host_str().is_none_or(str::is_empty) {
                return Err("URL has no host".into());
            }
            if !url.username().is_empty() || url.password().is_some() {
                return Err("URLs with embedded credentials are not allowed".into());
            }
            Ok(url)
        }
        "file" => {
            let cwd = cwd.ok_or("file: URLs need a project folder")?;
            let path = url
                .to_file_path()
                .map_err(|_| "Invalid file: URL".to_string())?;
            let path = std::fs::canonicalize(&path).map_err(|e| format!("Cannot open file: {e}"))?;
            let root = std::fs::canonicalize(cwd).map_err(|e| e.to_string())?;
            if root.parent().is_none()
                || std::env::var_os("HOME")
                    .and_then(|h| std::fs::canonicalize(h).ok())
                    .is_some_and(|h| h == root)
            {
                return Err("file: URLs are not allowed when the session folder is / or the home folder".into());
            }
            if !path.starts_with(&root) {
                return Err("file: URLs must stay inside the session's folder".into());
            }
            Ok(url)
        }
        other => Err(format!("Only http, https and project file: URLs can be previewed, not {other}:")),
    }
}

/// Where a screenshot goes: `<cwd>/.ante/previews/` by default; an explicit
/// `.png` path must stay inside `cwd`.
pub fn screenshot_path(cwd: &Path, requested: Option<&str>, stamp: u128) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(cwd).map_err(|e| format!("Bad project folder: {e}"))?;
    let path = match requested {
        None => root
            .join(".ante")
            .join("previews")
            .join(format!("preview-{stamp}.png")),
        Some(value) => {
            let given = Path::new(value);
            if value.is_empty()
                || given
                    .components()
                    .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
            {
                return Err("path must not contain '..'".into());
            }
            let full = if given.is_absolute() { given.to_path_buf() } else { root.join(given) };
            if !full
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
            {
                return Err("path must end in .png".into());
            }
            full
        }
    };
    // Resolve the deepest existing ancestor so symlinks cannot escape the project.
    let mut existing = path.clone();
    while !existing.exists() {
        if !existing.pop() {
            return Err("Invalid path".into());
        }
    }
    let resolved = std::fs::canonicalize(&existing).map_err(|e| e.to_string())?;
    if !resolved.starts_with(&root) {
        return Err("Screenshots must be written inside the session's folder".into());
    }
    // A dangling symlink fails `exists()` above; refuse any symlink at the final path.
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("Screenshot path must not be a symlink".into());
    }
    Ok(path)
}

/// Writes via a fresh temp file (`create_new`, never follows links) in the
/// target's directory, then renames over the target, so a symlink planted at
/// `target` is replaced rather than followed.
fn write_png_no_follow(target: &Path, png: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = target.parent().ok_or("Invalid path")?;
    if std::fs::symlink_metadata(target).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("Screenshot path must not be a symlink".into());
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".ante-shot-{}-{nanos}.tmp", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    let result = file
        .write_all(png)
        .and_then(|_| file.sync_all())
        .and_then(|_| std::fs::rename(&tmp, target));
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// macOS native bridge

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSString};
    use objc2_web_kit::WKWebView;
    use std::sync::mpsc;

    fn wait<T>(rx: mpsc::Receiver<Result<T, String>>, timeout: Duration) -> Result<T, String> {
        rx.recv_timeout(timeout)
            .map_err(|_| "The preview page did not answer in time".to_string())?
    }

    pub fn eval(webview: &Webview, js: &str, timeout: Duration) -> Result<String, String> {
        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        let js = js.to_string();
        webview
            .with_webview(move |pv| unsafe {
                let wk: &WKWebView = &*(pv.inner() as *const WKWebView);
                let script = NSString::from_str(&js);
                let block = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
                    let out = if !error.is_null() {
                        Err((*error).localizedDescription().to_string())
                    } else if result.is_null() {
                        Ok(String::new())
                    } else {
                        match (*result).downcast_ref::<NSString>() {
                            Some(s) => Ok(s.to_string()),
                            None => Ok(String::new()),
                        }
                    };
                    let _ = tx.send(out);
                });
                wk.evaluateJavaScript_completionHandler(&script, Some(&block));
            })
            .map_err(|e| e.to_string())?;
        wait(rx, timeout)
    }

    pub fn history(webview: &Webview) -> Option<(bool, bool)> {
        let (tx, rx) = mpsc::channel::<Result<(bool, bool), String>>();
        webview
            .with_webview(move |pv| unsafe {
                let wk: &WKWebView = &*(pv.inner() as *const WKWebView);
                let _ = tx.send(Ok((wk.canGoBack(), wk.canGoForward())));
            })
            .ok()?;
        wait(rx, Duration::from_millis(800)).ok()
    }

    pub fn snapshot_png(webview: &Webview, timeout: Duration) -> Result<Vec<u8>, String> {
        let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        webview
            .with_webview(move |pv| unsafe {
                let wk: &WKWebView = &*(pv.inner() as *const WKWebView);
                let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    let out = (|| {
                        if !error.is_null() {
                            return Err((*error).localizedDescription().to_string());
                        }
                        if image.is_null() {
                            return Err("No snapshot was produced".to_string());
                        }
                        let tiff = (*image)
                            .TIFFRepresentation()
                            .ok_or("Snapshot has no image data")?;
                        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
                            .ok_or("Snapshot is not a bitmap")?;
                        let props = NSDictionary::new();
                        let png = rep
                            .representationUsingType_properties(NSBitmapImageFileType::PNG, &props)
                            .ok_or("PNG encoding failed")?;
                        Ok(png.to_vec())
                    })();
                    let _ = tx.send(out);
                });
                wk.takeSnapshotWithConfiguration_completionHandler(None, &block);
            })
            .map_err(|e| e.to_string())?;
        wait(rx, timeout)
    }

    #[allow(dead_code)]
    fn _assert_retained(_: Option<Retained<NSImage>>) {}
}

// ---------------------------------------------------------------------------
// Host plumbing

fn label_for(window: &Window) -> String {
    format!("{LABEL_PREFIX}{}", window.label())
}

fn webview_of(window: &Window) -> Option<Webview> {
    window.app_handle().get_webview(&label_for(window))
}

/// What the pane shows, from the stored entry plus the live webview's URL.
fn state_of(entry: Option<&Entry>, live: bool, live_url: Option<String>) -> PreviewState {
    let Some(entry) = entry else {
        return PreviewState::default();
    };
    let url = live_url
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| entry.url.clone());
    PreviewState {
        open: live,
        url,
        title: entry.title.clone(),
        loading: entry.loading,
        can_go_back: entry.can_back,
        can_go_forward: entry.can_forward,
    }
}

/// Reads the entry, asks the webview for its URL, and builds the state.
///
/// `read_url` is `Webview::url()`: a blocking round trip to the main thread.
/// It MUST run with the `entries` lock released. The page callbacks
/// (`on_navigation`, `on_page_load`, `on_document_title_changed`) run on the
/// main thread and take that lock, so a command thread that waited for the
/// main thread while holding it deadlocked both for good: the main thread
/// waited for the lock, the command thread for the main thread, and every
/// session in the app stopped answering (the Slides preview changes its title
/// and reloads constantly, which is what made it reproducible).
fn snapshot_with(
    host: &PreviewHost,
    label: &str,
    live: bool,
    read_url: impl FnOnce() -> Option<String>,
) -> PreviewState {
    let entry = host.entries().get(label).cloned();
    if entry.is_none() {
        return PreviewState::default();
    }
    let live_url = if live { read_url() } else { None };
    state_of(entry.as_ref(), live, live_url)
}

fn snapshot(host: &PreviewHost, window: &Window) -> PreviewState {
    let label = label_for(window);
    let live = webview_of(window);
    snapshot_with(host, &label, live.is_some(), || {
        live.as_ref().and_then(|w| w.url().ok()).map(|u| u.to_string())
    })
}

fn emit_state(app: &AppHandle, window_label: &str) {
    let Some(window) = app.get_window(window_label) else { return };
    let host = app.state::<PreviewHost>();
    let state = snapshot(&host, &window);
    let _ = app.emit_to(window_label, EVENT, state);
}

/// Reads history flags off the main thread, then emits fresh state.
fn refresh_async(app: &AppHandle, window_label: &str) {
    let app = app.clone();
    let window_label = window_label.to_string();
    std::thread::spawn(move || {
        if let Some(window) = app.get_window(&window_label) {
            refresh_history(&app, &window);
        }
        emit_state(&app, &window_label);
    });
}

fn refresh_history(app: &AppHandle, window: &Window) {
    let Some(webview) = webview_of(window) else { return };
    #[cfg(target_os = "macos")]
    let flags = native::history(&webview);
    #[cfg(not(target_os = "macos"))]
    let flags = Some((true, true));
    if let Some((back, forward)) = flags {
        let host = app.state::<PreviewHost>();
        if let Some(entry) = host.entries().get_mut(&label_for(window)) {
            entry.can_back = back;
            entry.can_forward = forward;
        };
    }
}

/// `scheme://host:port/path` without query or fragment, for the app log.
fn loggable_url(url: &str) -> String {
    match Url::parse(url) {
        Ok(u) => {
            let host = u.host_str().unwrap_or("");
            let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
            format!("{}://{host}{port}{}", u.scheme(), u.path())
        }
        Err(_) => "invalid".to_string(),
    }
}

fn rect(bounds: Bounds) -> Rect {
    Rect {
        position: LogicalPosition::new(bounds.x.max(0.0), bounds.y.max(0.0)).into(),
        size: LogicalSize::new(bounds.w.max(1.0), bounds.h.max(1.0)).into(),
    }
}

fn require(window: &Window) -> Result<Webview, String> {
    webview_of(window).ok_or_else(|| "The preview pane is not open".to_string())
}

fn cwd_of(host: &PreviewHost, window: &Window) -> Option<PathBuf> {
    host.entries()
        .get(&label_for(window))
        .and_then(|e| e.cwd.clone())
}

// ---------------------------------------------------------------------------
// Commands

#[tauri::command]
pub async fn preview_open(
    window: Window,
    host: State<'_, PreviewHost>,
    url: String,
    cwd: Option<String>,
    bounds: Bounds,
) -> Result<PreviewState, String> {
    let opened = Instant::now();
    let cwd = cwd.map(|c| crate::fs::expand_home(&c));
    let target = validate_url(&url, cwd.as_deref()).map_err(|e| {
        crate::app_log::warn("preview.open_refused", serde_json::json!({ "reason": e }));
        e
    })?;
    let label = label_for(&window);
    let reuse = webview_of(&window).is_some();
    crate::app_log::info(
        "preview.open",
        serde_json::json!({ "url": loggable_url(target.as_str()), "reuse_webview": reuse }),
    );
    {
        let mut entries = host.entries();
        let entry = entries.entry(label.clone()).or_default();
        entry.cwd = cwd.clone();
        entry.url = target.to_string();
        entry.loading = true;
    }
    if let Some(existing) = webview_of(&window) {
        existing.set_bounds(rect(bounds)).map_err(|e| e.to_string())?;
        existing.navigate(target).map_err(|e| e.to_string())?;
        let state = snapshot(&host, &window);
        crate::app_log::info("preview.opened", serde_json::json!({ "ms": crate::app_log::ms(opened.elapsed()), "reuse_webview": true }));
        return Ok(state);
    }

    let app = window.app_handle().clone();
    let window_label = window.label().to_string();
    let nav_app = app.clone();
    let nav_label = label.clone();
    let load_app = app.clone();
    let load_label = window_label.clone();
    let title_app = app.clone();
    let title_label = window_label.clone();
    let new_label = label.clone();
    // Policy reads the *current* cwd (the webview is reused across opens).
    let current_cwd = |app: &AppHandle, label: &str| -> Option<PathBuf> {
        app.state::<PreviewHost>()
            .entries()
            .get(label)
            .and_then(|e| e.cwd.clone())
    };
    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(target))
        .initialization_script(INIT_SCRIPT)
        .on_navigation(move |url| {
            url.as_str() == "about:blank" || validate_url(url.as_str(), current_cwd(&nav_app, &nav_label).as_deref()).is_ok()
        })
        .on_new_window(move |url, _| {
            // target=_blank and window.open load in the same pane when allowed.
            if validate_url(url.as_str(), current_cwd(&title_app, &new_label).as_deref()).is_ok() {
                if let Some(webview) = load_app_webview(&title_app, &title_label) {
                    let _ = webview.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            crate::app_log::log_limited(
                "preview.load",
                30,
                Duration::from_secs(10),
                crate::app_log::Level::Info,
                "preview.load",
                serde_json::json!({
                    "state": if loading { "started" } else { "finished" },
                    "url": loggable_url(payload.url().as_str()),
                }),
            );
            let host = load_app.state::<PreviewHost>();
            if let Some(entry) = host.entries().get_mut(webview.label()) {
                entry.loading = loading;
                entry.url = payload.url().to_string();
            }
            refresh_async(&load_app, &load_label);
        })
        .on_document_title_changed({
            let app = app.clone();
            let label = window_label.clone();
            move |webview, title| {
                let host = app.state::<PreviewHost>();
                if let Some(entry) = host.entries().get_mut(webview.label()) {
                    entry.title = title;
                }
                emit_state(&app, &label);
            }
        });
    let b = rect(bounds);
    window
        .add_child(builder, b.position, b.size)
        .map_err(|e| e.to_string())?;
    let state = snapshot(&host, &window);
    crate::app_log::info("preview.opened", serde_json::json!({ "ms": crate::app_log::ms(opened.elapsed()), "reuse_webview": false }));
    Ok(state)
}

fn load_app_webview(app: &AppHandle, window_label: &str) -> Option<Webview> {
    app.get_webview(&format!("{LABEL_PREFIX}{window_label}"))
}

#[tauri::command]
pub async fn preview_navigate(
    window: Window,
    host: State<'_, PreviewHost>,
    url: String,
) -> Result<PreviewState, String> {
    let webview = require(&window)?;
    let cwd = cwd_of(&host, &window);
    let target = validate_url(&url, cwd.as_deref())?;
    webview.navigate(target).map_err(|e| e.to_string())?;
    Ok(snapshot(&host, &window))
}

#[tauri::command]
pub async fn preview_back(window: Window) -> Result<(), String> {
    require(&window)?.eval("history.back()").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_forward(window: Window) -> Result<(), String> {
    require(&window)?.eval("history.forward()").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_reload(window: Window) -> Result<(), String> {
    require(&window)?.reload().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_set_bounds(window: Window, bounds: Bounds) -> Result<(), String> {
    let Some(webview) = webview_of(&window) else { return Ok(()) };
    webview.set_bounds(rect(bounds)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_set_visible(window: Window, visible: bool) -> Result<(), String> {
    let Some(webview) = webview_of(&window) else { return Ok(()) };
    if visible { webview.show() } else { webview.hide() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_close(window: Window, host: State<'_, PreviewHost>) -> Result<(), String> {
    crate::app_log::info("preview.close", serde_json::json!({}));
    if let Some(webview) = webview_of(&window) {
        webview.close().map_err(|e| e.to_string())?;
    }
    host.entries().remove(&label_for(&window));
    emit_state(window.app_handle(), window.label());
    Ok(())
}

#[tauri::command]
pub async fn preview_state(
    window: Window,
    host: State<'_, PreviewHost>,
) -> Result<PreviewState, String> {
    if webview_of(&window).is_some() {
        refresh_history(window.app_handle(), &window);
    }
    Ok(snapshot(&host, &window))
}

#[tauri::command]
pub async fn preview_console(
    window: Window,
    since: Option<u64>,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let webview = require(&window)?;
    let limit = limit.unwrap_or(100).clamp(1, CONSOLE_LIMIT);
    let since = since.unwrap_or(0);
    #[cfg(target_os = "macos")]
    {
        let js = format!(
            "JSON.stringify(window.__anteConsole ? window.__anteConsole.read({since}, {limit}) : {{entries: [], next: 0}})"
        );
        let raw = native::eval(&webview, &js, Duration::from_secs(5))?;
        serde_json::from_str(&raw).map_err(|e| format!("Unreadable console buffer: {e}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, since, limit);
        Err("Reading the preview console is not supported on this platform yet".into())
    }
}

#[tauri::command]
pub async fn preview_screenshot(
    window: Window,
    cwd: String,
    path: Option<String>,
) -> Result<String, String> {
    let webview = require(&window)?;
    let cwd = crate::fs::expand_home(&cwd);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let target = screenshot_path(&cwd, path.as_deref(), stamp)?;
    #[cfg(target_os = "macos")]
    {
        let png = native::snapshot_png(&webview, Duration::from_secs(10))?;
        if png.is_empty() {
            return Err("Screenshot was empty".into());
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        write_png_no_follow(&target, &png)?;
        // Keep preview PNGs out of `git status` without touching `.gitignore`.
        // `**/` so it matches for subdirectory projects (exclude is repo-root anchored).
        if let Ok(root) = std::fs::canonicalize(&cwd) {
            let _ = crate::item_files::ensure_git_exclude(&root, "**/.ante/previews/");
        }
        Ok(target.to_string_lossy().into_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, target);
        Err("Preview screenshots are not supported on this platform yet".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_hosts_get_a_scheme() {
        assert_eq!(normalize_input("localhost:5173/x"), "http://localhost:5173/x");
        assert_eq!(normalize_input("127.0.0.1:4321"), "http://127.0.0.1:4321");
        assert_eq!(normalize_input("[::1]:3000"), "http://[::1]:3000");
        assert_eq!(normalize_input("antigma.ai"), "https://antigma.ai");
        assert_eq!(normalize_input("http://a.test"), "http://a.test");
    }

    #[test]
    fn only_web_urls_pass() {
        assert!(validate_url("http://127.0.0.1:4321/x.html", None).is_ok());
        assert!(validate_url("https://antigma.ai", None).is_ok());
        assert!(validate_url("antigma.ai", None).is_ok());
        for bad in [
            "javascript:alert(1)",
            "ftp://x.test/a",
            "data:text/html,hi",
            "mailto:a@b.co",
            "ante-html://x",
            "tauri://localhost",
            "http://",
            "file:///etc/hosts",
        ] {
            assert!(validate_url(bad, None).is_err(), "{bad} must be rejected");
        }
    }

    #[test]
    fn file_urls_stay_inside_cwd() {
        let root = std::env::temp_dir().join(format!("ante-preview-{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!("ante-preview-out-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("a.html"), "x").unwrap();
        std::fs::write(outside.join("b.html"), "x").unwrap();
        let inside = Url::from_file_path(root.join("a.html")).unwrap();
        let escaped = Url::from_file_path(outside.join("b.html")).unwrap();
        assert!(validate_url(inside.as_str(), Some(&root)).is_ok());
        assert!(validate_url(escaped.as_str(), Some(&root)).is_err());
        assert!(validate_url(inside.as_str(), None).is_err());
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let via = Url::from_file_path(link.join("b.html")).unwrap();
            assert!(validate_url(via.as_str(), Some(&root)).is_err());
        }
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn screenshot_paths_stay_inside_cwd() {
        let root = std::env::temp_dir().join(format!("ante-shot-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root_real = std::fs::canonicalize(&root).unwrap();
        let default = screenshot_path(&root, None, 7).unwrap();
        assert_eq!(default, root_real.join(".ante/previews/preview-7.png"));
        assert_eq!(
            screenshot_path(&root, Some("shots/a.png"), 0).unwrap(),
            root_real.join("shots/a.png")
        );
        assert!(screenshot_path(&root, Some("../a.png"), 0).is_err());
        assert!(screenshot_path(&root, Some("/etc/a.png"), 0).is_err());
        assert!(screenshot_path(&root, Some("a.txt"), 0).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn file_urls_refused_for_root_or_home_cwd() {
        let f = std::env::temp_dir().join(format!("ante-home-{}.html", std::process::id()));
        std::fs::write(&f, "x").unwrap();
        let url = Url::from_file_path(&f).unwrap();
        assert!(validate_url(url.as_str(), Some(Path::new("/"))).is_err());
        if let Some(home) = std::env::var_os("HOME") {
            let h = Path::new(&home).join(".ante-nonexistent-probe");
            let _ = h;
            assert!(validate_url("file:///etc/hosts", Some(Path::new(&home))).is_err());
        }
        let _ = std::fs::remove_file(&f);
    }

    #[cfg(unix)]
    #[test]
    fn screenshots_refuse_symlinks_even_dangling() {
        let root = std::env::temp_dir().join(format!("ante-shot-sym-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let outside = std::env::temp_dir().join(format!("ante-shot-sym-out-{}.png", std::process::id()));
        let _ = std::fs::remove_file(&outside);
        std::os::unix::fs::symlink(&outside, root.join("l.png")).unwrap();
        assert!(screenshot_path(&root, Some("l.png"), 0).is_err());
        assert!(write_png_no_follow(&root.join("l.png"), b"x").is_err());
        assert!(!outside.exists());
        let ok = root.join("ok.png");
        write_png_no_follow(&ok, b"a").unwrap();
        write_png_no_follow(&ok, b"b").unwrap();
        assert_eq!(std::fs::read(&ok).unwrap(), b"b");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_entries_lock_is_free_while_the_webview_url_is_read() {
        // `Webview::url()` waits for the main thread, and the main thread's page
        // callbacks take this lock. Holding it across that wait deadlocked the
        // app (and every agent session in it) while a busy page was open.
        let host = PreviewHost::default();
        host.entries().insert(
            "preview-main".into(),
            Entry { url: "http://127.0.0.1:1/".into(), title: "T".into(), loading: true, ..Entry::default() },
        );
        let state = snapshot_with(&host, "preview-main", true, || {
            // What the main thread's callbacks do while the command waits.
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let mut entries = host.entries.try_lock().expect("lock must be free during url()");
                        entries.get_mut("preview-main").unwrap().title = "from callback".into();
                    })
                    .join()
                    .unwrap();
            });
            Some("http://127.0.0.1:2/live".into())
        });
        assert_eq!(state.url, "http://127.0.0.1:2/live");
        assert!(state.open && state.loading);
        assert!(!lock_is_held(&host));
    }

    fn lock_is_held(host: &PreviewHost) -> bool {
        matches!(host.entries.try_lock(), Err(std::sync::TryLockError::WouldBlock))
    }

    #[test]
    fn snapshot_falls_back_to_the_stored_url_and_skips_a_closed_webview() {
        let host = PreviewHost::default();
        assert!(!snapshot_with(&host, "x", true, || panic!("no entry: no url read")).open);
        host.entries().insert("x".into(), Entry { url: "http://a.test/".into(), ..Entry::default() });
        assert_eq!(snapshot_with(&host, "x", true, || None).url, "http://a.test/");
        let closed = snapshot_with(&host, "x", false, || panic!("closed webview: no url read"));
        assert!(!closed.open);
        assert_eq!(closed.url, "http://a.test/");
    }

    #[test]
    fn a_poisoned_entries_lock_does_not_panic_the_callbacks() {
        let host = PreviewHost::default();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = host.entries.lock().unwrap();
            panic!("poison it");
        }));
        host.entries().insert("x".into(), Entry::default());
        assert!(host.entries().contains_key("x"));
    }

    #[test]
    fn logged_urls_drop_query_and_fragment() {
        assert_eq!(loggable_url("http://127.0.0.1:43106/deck/a?token=abc#x"), "http://127.0.0.1:43106/deck/a");
        assert_eq!(loggable_url("nonsense"), "invalid");
    }
}
