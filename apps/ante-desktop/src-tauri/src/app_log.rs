//! Structured application log: `<app data>/logs/ante-desktop.log`.
//!
//! One JSON object per line, size-rotated (5 MB, three files). It records what
//! the app *did* and how long it took: ids, sizes, durations, states. It never
//! records prompt bodies, file contents, credentials or tokens; free text
//! (harness stderr, error messages) is truncated and scrubbed first.
//!
//! Besides plain events it runs two watchdogs so a "the app stopped answering"
//! report leaves evidence behind:
//!
//! * a **main-thread / webview probe**: every few seconds a closure is queued
//!   on the main thread and a `app-log-ping` event is sent to the webview.
//!   `watchdog.main_thread_blocked` means the main thread did not run the
//!   closure within 2 s (a lock or a blocking call on it);
//!   `watchdog.webview_unresponsive` means the main thread is fine but the page
//!   did not answer (a render storm or a busy script).
//! * a **stall detector**: while a turn is active (`turn.start` .. `turn.end`
//!   reported by the frontend) and the harness has produced no output and
//!   received no write for 30 s, `harness.stall` is logged with the session id
//!   and whether the turn is waiting on the user.

use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const LOG_FILE: &str = "ante-desktop.log";
const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// `ante-desktop.log`, `.1`, `.2`.
const KEEP: usize = 3;
const MAX_STRING: usize = 400;
const MAX_ITEMS: usize = 24;
const MAX_LINE: usize = 6 * 1024;

/// A command whose handler runs longer than this on its calling thread is logged.
const SLOW_INVOKE: Duration = Duration::from_millis(1000);
const PROBE_EVERY: Duration = Duration::from_secs(5);
const PROBE_LIMIT: Duration = Duration::from_secs(2);
const STALL_AFTER: Duration = Duration::from_secs(30);
const STALL_REPEAT: Duration = Duration::from_secs(60);

pub const PING_EVENT: &str = "app-log-ping";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Debug => "debug",
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

// ---------------------------------------------------------------------------
// Sink: size-rotated file

struct Sink {
    path: PathBuf,
    file: Option<File>,
    size: u64,
    max: u64,
    keep: usize,
}

impl Sink {
    fn new(path: PathBuf, max: u64, keep: usize) -> Self {
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Self { path, file: None, size, max, keep: keep.max(1) }
    }

    fn numbered(&self, n: usize) -> PathBuf {
        if n == 0 {
            return self.path.clone();
        }
        let mut name = self.path.as_os_str().to_owned();
        name.push(format!(".{n}"));
        PathBuf::from(name)
    }

    fn open(&mut self) -> std::io::Result<&mut File> {
        if self.file.is_none() {
            if let Some(dir) = self.path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let file = OpenOptions::new().create(true).append(true).open(&self.path)?;
            self.size = file.metadata().map(|m| m.len()).unwrap_or(self.size);
            self.file = Some(file);
        }
        Ok(self.file.as_mut().expect("just opened"))
    }

    fn rotate(&mut self) {
        self.file = None;
        // log.(keep-2) -> log.(keep-1), ..., log -> log.1; the oldest is overwritten.
        for n in (0..self.keep.saturating_sub(1)).rev() {
            let from = self.numbered(n);
            if from.exists() {
                let _ = std::fs::rename(&from, self.numbered(n + 1));
            }
        }
        if self.keep == 1 {
            let _ = std::fs::remove_file(&self.path);
        }
        self.size = 0;
    }

    fn write_line(&mut self, line: &str) {
        let bytes = line.len() as u64 + 1;
        if self.size > 0 && self.size + bytes > self.max {
            self.rotate();
        }
        let Ok(file) = self.open() else { return };
        if file.write_all(line.as_bytes()).and_then(|_| file.write_all(b"\n")).is_ok() {
            self.size += bytes;
        }
    }
}

// ---------------------------------------------------------------------------
// Sanitising

/// Cuts `text` to `max` characters (on a char boundary) and marks the cut.
pub fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

const SECRET_WORDS: &[&str] = &[
    "bearer", "authorization", "authorization:", "token", "password", "passwd", "secret", "apikey",
    "api_key", "api-key", "x-api-key",
];

/// Name endings that mark the *next* value as a credential when the name is
/// used as a key (`"token": …`, `x-ante-token: …`, `?api_key=…`, `--token …`).
const SECRET_NAME_ENDINGS: &[&str] = &["token", "secret", "key", "password", "passwd", "authorization"];

fn is_secret_name(name: &str) -> bool {
    let name = name
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | ':' | '{' | ',' | '(' | '['))
        .trim_start_matches('-')
        .to_ascii_lowercase();
    !name.is_empty() && SECRET_NAME_ENDINGS.iter().any(|s| name.ends_with(s))
}

/// True when `word`, followed by whitespace, introduces a credential value.
fn introduces_secret(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    if SECRET_WORDS.contains(&lower.trim_end_matches(':')) {
        return true;
    }
    let quoted = word.starts_with(['"', '\'']);
    let keyed = word.trim_end_matches(['"', '\'', '`']).ends_with(':');
    let flag = word.starts_with('-');
    (quoted || keyed || flag) && is_secret_name(word)
}

fn is_git_sha(w: &str) -> bool {
    w.len() == 40 && w.chars().all(|c| c.is_ascii_hexdigit())
}

fn looks_secret(word: &str) -> bool {
    let w = word.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '(' | '`'));
    let lower = w.to_ascii_lowercase();
    if lower.starts_with("sk-") && w.len() >= 12 {
        return true;
    }
    if ["ghp_", "gho_", "ghs_", "github_pat_", "xoxb-", "xoxp-", "glpat-", "ya29."]
        .iter()
        .any(|p| lower.starts_with(p))
        && w.len() >= 12
    {
        return true;
    }
    // JWT-ish: three dot-separated base64url parts, header starting `eyJ`.
    if w.starts_with("eyJ") && w.len() > 30 && w.matches('.').count() >= 2 {
        return true;
    }
    // key:value with a sensitive key (`=` is a separator, handled by `redact`).
    if let Some((key, value)) = w.split_once(':') {
        if !value.is_empty()
            && SECRET_WORDS
                .iter()
                .any(|s| key.to_ascii_lowercase().trim_matches(['"', '\'', '-', '_']).ends_with(s.trim_end_matches(':')))
        {
            return true;
        }
    }
    // A 40-hex git commit id is not a credential.
    if is_git_sha(w) {
        return false;
    }
    // A long unbroken hex/base64 blob is almost always a credential or digest.
    w.len() >= 40 && w.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '_' | '-'))
}

fn is_separator(c: char) -> bool {
    c.is_whitespace() || matches!(c, '?' | '&' | '=')
}

/// `"abc",` → `"[redacted]",` — keeps the surrounding quotes/punctuation so
/// structured text stays readable.
fn push_redacted(out: &mut String, word: &str) {
    let lead = word.len() - word.trim_start_matches(['"', '\'', '`']).len();
    let body = &word[lead..];
    let trail = body.len() - body.trim_end_matches(['"', '\'', '`', ',', ';', ')', '}', ']']).len();
    out.push_str(&word[..lead]);
    out.push_str("[redacted]");
    out.push_str(&body[body.len() - trail..]);
}

/// Replaces credential-shaped words. Not a guarantee; the log's contract is
/// that callers pass ids and sizes, this only guards free text such as stderr.
///
/// Words are split on whitespace and on `?`, `&` and `=` (so URL query
/// strings and `key=value` pairs are seen piecewise). A value is redacted when
/// it looks like a credential itself, or when it follows a key that names one:
/// a bare word such as `token`/`Bearer`, a quoted or colon-terminated key
/// ending in token/secret/key/password, a `--*token`/`--*key`/`--*secret`
/// flag, or `name=` with such a name.
pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending = false; // the next word is a secret value
    let mut in_quoted = false; // inside a quoted secret value spanning spaces
    let mut last_word: &str = "";
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        if is_separator(first) {
            let len = first.len_utf8();
            out.push_str(&rest[..len]);
            rest = &rest[len..];
            match first {
                '=' => pending = pending || is_secret_name(last_word),
                '?' | '&' => pending = false,
                _ => {}
            }
            continue;
        }
        let end = rest.find(is_separator).unwrap_or(rest.len());
        let word = &rest[..end];
        rest = &rest[end..];
        if in_quoted {
            push_redacted(&mut out, word);
            if word.trim_end_matches([',', ';', ')', '}', ']']).ends_with(['"', '\'']) {
                in_quoted = false;
            }
            last_word = word;
            continue;
        }
        if pending || looks_secret(word) {
            push_redacted(&mut out, word);
            if pending {
                let opens = word.starts_with(['"', '\'']);
                let closes = word.len() > 1 && word.trim_end_matches([',', ';', ')', '}', ']']).ends_with(['"', '\'']);
                in_quoted = opens && !closes;
            }
            // `Authorization: Bearer <token>`: the scheme word hides one more.
            pending = pending && matches!(word.to_ascii_lowercase().as_str(), "bearer" | "basic");
            last_word = word;
            continue;
        }
        out.push_str(word);
        pending = rest.starts_with(char::is_whitespace) && introduces_secret(word);
        last_word = word;
    }
    out
}

fn clean_string(text: &str) -> String {
    let single: String = text
        .chars()
        .map(|c| if c.is_control() && c != '\t' { ' ' } else { c })
        .collect();
    truncate(&redact(&single), MAX_STRING)
}

fn sanitize(value: &Value, depth: usize) -> Value {
    match value {
        Value::String(s) => Value::String(clean_string(s)),
        Value::Array(items) if depth < 3 => {
            Value::Array(items.iter().take(MAX_ITEMS).map(|v| sanitize(v, depth + 1)).collect())
        }
        Value::Object(map) if depth < 3 => Value::Object(
            map.iter()
                .take(MAX_ITEMS)
                .map(|(k, v)| (truncate(k, 60), sanitize(v, depth + 1)))
                .collect(),
        ),
        Value::Array(_) | Value::Object(_) => Value::String("[nested]".into()),
        other => other.clone(),
    }
}

// ---------------------------------------------------------------------------
// Time

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `2026-11-11T22:40:14.381Z` for epoch milliseconds.
pub fn iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// One finished log line for `event` (no trailing newline).
pub fn build_line(level: Level, event: &str, fields: &Value, at_ms: i64) -> String {
    let mut map = Map::new();
    map.insert("t".into(), json!(iso(at_ms)));
    map.insert("level".into(), json!(level.as_str()));
    map.insert("event".into(), json!(truncate(event, 64)));
    match sanitize(fields, 0) {
        Value::Object(extra) => {
            for (key, value) in extra {
                let key = if matches!(key.as_str(), "t" | "level" | "event") { format!("f_{key}") } else { key };
                map.insert(key, value);
            }
        }
        Value::Null => {}
        other => {
            map.insert("value".into(), other);
        }
    }
    let line = Value::Object(map).to_string();
    if line.len() <= MAX_LINE {
        return line;
    }
    json!({
        "t": iso(at_ms), "level": level.as_str(), "event": truncate(event, 64),
        "truncated": true, "bytes": line.len()
    })
    .to_string()
}

// ---------------------------------------------------------------------------
// Rate limiting

#[derive(Default)]
struct Limiter {
    buckets: HashMap<String, Bucket>,
}

struct Bucket {
    window_start: Instant,
    count: u32,
    dropped: u32,
}

impl Limiter {
    /// `Ok(dropped_in_previous_window)` when allowed, `Err(())` when suppressed.
    fn check(&mut self, key: &str, max: u32, window: Duration, now: Instant) -> Result<u32, ()> {
        if self.buckets.len() > 512 {
            self.buckets.clear();
        }
        let bucket = self
            .buckets
            .entry(key.to_string())
            .or_insert(Bucket { window_start: now, count: 0, dropped: 0 });
        let mut previously_dropped = 0;
        if now.duration_since(bucket.window_start) >= window {
            previously_dropped = bucket.dropped;
            *bucket = Bucket { window_start: now, count: 0, dropped: 0 };
        }
        if bucket.count >= max {
            bucket.dropped += 1;
            return Err(());
        }
        bucket.count += 1;
        Ok(previously_dropped)
    }
}

// ---------------------------------------------------------------------------
// Activity tracker (stall detection)

#[derive(Default)]
struct Activity {
    pid: u32,
    spawned: Option<Instant>,
    last_output: Option<Instant>,
    last_write: Option<Instant>,
    /// Set by a write; cleared by the first output after it.
    awaiting_first_output: Option<Instant>,
    stdout_lines: u64,
    stdout_bytes: u64,
    writes: u64,
    write_bytes: u64,
    turn_started: Option<Instant>,
    awaiting_user: u32,
    stall_logged: Option<Instant>,
}

#[derive(Debug, PartialEq)]
pub struct Stall {
    pub session: String,
    pub idle: Duration,
    pub awaiting_user: u32,
    pub pid: u32,
    pub since_turn_start: Duration,
}

#[derive(Debug, PartialEq)]
pub struct ExitSummary {
    pub lifetime: Duration,
    pub stdout_lines: u64,
    pub stdout_bytes: u64,
    pub writes: u64,
    pub turn_active: bool,
}

#[derive(Default)]
pub struct Tracker {
    sessions: HashMap<String, Activity>,
}

impl Tracker {
    pub fn spawn(&mut self, session: &str, pid: u32, now: Instant) {
        let turn_started = self.sessions.get(session).and_then(|a| a.turn_started);
        self.sessions.insert(
            session.to_string(),
            Activity { pid, spawned: Some(now), turn_started, ..Activity::default() },
        );
    }

    /// `pid` guards against a late exit of a replaced child.
    pub fn exit(&mut self, session: &str, pid: u32, now: Instant) -> Option<ExitSummary> {
        let activity = self.sessions.get_mut(session)?;
        if activity.pid != pid {
            return None;
        }
        let summary = ExitSummary {
            lifetime: activity.spawned.map(|s| now.duration_since(s)).unwrap_or_default(),
            stdout_lines: activity.stdout_lines,
            stdout_bytes: activity.stdout_bytes,
            writes: activity.writes,
            turn_active: activity.turn_started.is_some(),
        };
        activity.pid = 0;
        Some(summary)
    }

    pub fn write(&mut self, session: &str, bytes: usize, now: Instant) {
        let a = self.sessions.entry(session.to_string()).or_default();
        a.writes += 1;
        a.write_bytes += bytes as u64;
        a.last_write = Some(now);
        a.awaiting_first_output.get_or_insert(now);
    }

    /// Output of `lines` lines / `bytes` bytes arrived. Returns the delay since
    /// the oldest unanswered write when this is the first output after it.
    pub fn output(&mut self, session: &str, lines: u64, bytes: u64, now: Instant) -> Option<Duration> {
        let a = self.sessions.entry(session.to_string()).or_default();
        a.stdout_lines += lines;
        a.stdout_bytes += bytes;
        a.last_output = Some(now);
        a.stall_logged = None;
        a.awaiting_first_output.take().map(|since| now.duration_since(since))
    }

    pub fn turn_start(&mut self, session: &str, now: Instant) {
        let a = self.sessions.entry(session.to_string()).or_default();
        a.turn_started = Some(now);
        a.awaiting_user = 0;
        a.stall_logged = None;
    }

    pub fn turn_end(&mut self, session: &str, now: Instant) -> Option<Duration> {
        let a = self.sessions.get_mut(session)?;
        a.awaiting_user = 0;
        a.stall_logged = None;
        a.turn_started.take().map(|s| now.duration_since(s))
    }

    pub fn awaiting(&mut self, session: &str, delta: i32) {
        let a = self.sessions.entry(session.to_string()).or_default();
        a.awaiting_user = (a.awaiting_user as i64 + delta as i64).max(0) as u32;
    }

    /// Sessions whose active turn has seen neither output nor a write for
    /// `after`; each is reported again only after `repeat`.
    pub fn stalls(&mut self, now: Instant, after: Duration, repeat: Duration) -> Vec<Stall> {
        let mut out = Vec::new();
        for (session, a) in &mut self.sessions {
            let Some(started) = a.turn_started else { continue };
            let last = [Some(started), a.last_output, a.last_write].into_iter().flatten().max().unwrap_or(started);
            let idle = now.duration_since(last);
            if idle < after {
                continue;
            }
            if a.stall_logged.is_some_and(|at| now.duration_since(at) < repeat) {
                continue;
            }
            a.stall_logged = Some(now);
            out.push(Stall {
                session: session.clone(),
                idle,
                awaiting_user: a.awaiting_user,
                pid: a.pid,
                since_turn_start: now.duration_since(started),
            });
        }
        out
    }
}

// ---------------------------------------------------------------------------
// Global logger

struct Logger {
    sink: Mutex<Sink>,
    limiter: Mutex<Limiter>,
    tracker: Mutex<Tracker>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

fn logger() -> Option<&'static Logger> {
    LOGGER.get()
}

pub fn log(level: Level, event: &str, fields: Value) {
    let Some(logger) = logger() else { return };
    let line = build_line(level, event, &fields, now_ms());
    if let Ok(mut sink) = logger.sink.lock() {
        sink.write_line(&line);
    }
}

pub fn info(event: &str, fields: Value) {
    log(Level::Info, event, fields);
}

pub fn warn(event: &str, fields: Value) {
    log(Level::Warn, event, fields);
}

pub fn error(event: &str, fields: Value) {
    log(Level::Error, event, fields);
}

/// Like [`log`], at most `max` lines per `window` for `key`; the next window's
/// first line reports how many were dropped (`log.suppressed`).
pub fn log_limited(key: &str, max: u32, window: Duration, level: Level, event: &str, fields: Value) {
    let Some(logger) = logger() else { return };
    let verdict = logger.limiter.lock().map(|mut l| l.check(key, max, window, Instant::now())).unwrap_or(Err(()));
    match verdict {
        Ok(dropped) => {
            if dropped > 0 {
                log(Level::Warn, "log.suppressed", json!({ "key": key, "dropped": dropped }));
            }
            log(level, event, fields);
        }
        Err(()) => {}
    }
}

fn with_tracker<T>(f: impl FnOnce(&mut Tracker, Instant) -> T) -> Option<T> {
    let logger = logger()?;
    let mut tracker = logger.tracker.lock().ok()?;
    Some(f(&mut tracker, Instant::now()))
}

pub fn ms(duration: Duration) -> u64 {
    duration.as_millis() as u64
}

// --- hooks used by the harness host ---------------------------------------

pub fn harness_spawned(session: &str, pid: u32) {
    with_tracker(|t, now| t.spawn(session, pid, now));
}

pub fn harness_exited(session: &str, pid: u32, code: Option<i32>) {
    let summary = with_tracker(|t, now| t.exit(session, pid, now)).flatten();
    let mut fields = json!({ "session": session, "pid": pid, "code": code });
    if let Some(s) = summary {
        fields["lifetime_ms"] = json!(ms(s.lifetime));
        fields["stdout_lines"] = json!(s.stdout_lines);
        fields["stdout_bytes"] = json!(s.stdout_bytes);
        fields["writes"] = json!(s.writes);
        fields["turn_active"] = json!(s.turn_active);
    }
    let level = if code == Some(0) || code.is_none() { Level::Info } else { Level::Warn };
    log(level, "harness.exit", fields);
}

pub fn harness_wrote(session: &str, bytes: usize) {
    with_tracker(|t, now| t.write(session, bytes, now));
}

/// A batch of stdout lines arrived. Logs `harness.first_output` for the first
/// output after a write.
pub fn harness_output(session: &str, lines: u64, bytes: u64) {
    if let Some(Some(latency)) = with_tracker(|t, now| t.output(session, lines, bytes, now)) {
        log(
            Level::Info,
            "harness.first_output",
            json!({ "session": session, "after_write_ms": ms(latency) }),
        );
    }
}

/// The name of an op without its content: `"ContextReport"`, `UserInput`,
/// the JSON-RPC `method`, or the first key.
pub fn line_kind(line: &str) -> Option<String> {
    let line = line.trim_start();
    if let Some(rest) = line.strip_prefix('"') {
        return rest.split('"').next().filter(|k| k.len() <= 40).map(str::to_string);
    }
    if !line.starts_with('{') {
        return None;
    }
    if let Some(at) = line.find("\"method\":\"") {
        let rest = &line[at + 10..];
        if let Some(end) = rest.find('"') {
            if end <= 60 {
                return Some(rest[..end].to_string());
            }
        }
    }
    let rest = line.strip_prefix("{\"")?;
    rest.split('"').next().filter(|k| !k.is_empty() && k.len() <= 40).map(str::to_string)
}

// ---------------------------------------------------------------------------
// Commands

fn valid_event(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// Frontend events that also drive the stall detector.
fn apply_frontend_event(tracker: &mut Tracker, event: &str, fields: &Value, now: Instant) {
    let Some(session) = fields.get("session").and_then(Value::as_str) else { return };
    match event {
        "turn.start" => tracker.turn_start(session, now),
        "turn.end" | "turn.error" => {
            tracker.turn_end(session, now);
        }
        "approval.pending" => tracker.awaiting(session, 1),
        "approval.resolved" => tracker.awaiting(session, -1),
        _ => {}
    }
}

/// `appLog(event, fields)` from the frontend. Rate-limited per event (the page
/// also limits itself); event names are `[a-z][a-z0-9._-]{0,47}`.
#[tauri::command(async)]
pub fn app_log(event: String, fields: Option<Value>) {
    if !valid_event(&event) {
        return;
    }
    let fields = fields.unwrap_or(Value::Null);
    let Some(logger) = logger() else { return };
    let verdict = logger
        .limiter
        .lock()
        .map(|mut l| l.check(&format!("ui:{event}"), 60, Duration::from_secs(10), Instant::now()))
        .unwrap_or(Err(()));
    let Ok(dropped) = verdict else { return };
    if dropped > 0 {
        log(Level::Warn, "log.suppressed", json!({ "key": format!("ui:{event}"), "dropped": dropped }));
    }
    if let Ok(mut tracker) = logger.tracker.lock() {
        apply_frontend_event(&mut tracker, &event, &fields, Instant::now());
    }
    let level = if event.ends_with(".error") || event.contains("error") {
        Level::Warn
    } else {
        Level::Info
    };
    log(level, &event, fields);
}

/// Wall-clock ms at which the app was last seen unresponsive (main thread or
/// page past the probe limit); 0 while it answers.
static UNRESPONSIVE_SINCE_MS: AtomicU64 = AtomicU64::new(0);

/// How long the watchdog has seen the app unresponsive (zero when it is fine).
/// Callers that wait on the app (the control server) use it to fail fast.
pub fn unresponsive_for() -> Duration {
    let since = UNRESPONSIVE_SINCE_MS.load(Ordering::SeqCst);
    if since == 0 {
        return Duration::ZERO;
    }
    Duration::from_millis((now_ms() as u64).saturating_sub(since))
}

static WEB_SEEN: AtomicU64 = AtomicU64::new(0);
static STOPPED: AtomicBool = AtomicBool::new(false);

/// The page answering `app-log-ping`.
#[tauri::command(async)]
pub fn app_log_pong(seq: u64) {
    WEB_SEEN.fetch_max(seq, Ordering::SeqCst);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLocation {
    pub path: String,
}

/// Where the log lives (Settings and the docs point at it).
#[tauri::command(async)]
pub fn app_log_location() -> Option<LogLocation> {
    logger()
        .and_then(|l| l.sink.lock().ok().map(|s| LogLocation { path: s.path.to_string_lossy().into_owned() }))
}

/// Wraps the invoke handler: a command whose handler call takes over a second
/// is logged. Sync commands run inline (usually on the main thread), so this
/// catches the ones that block it; async commands return immediately and are
/// timed at their own start/finish instead.
pub fn timed_invoke<R: Runtime, F>(inner: F) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke: tauri::ipc::Invoke<R>| {
        let command = invoke.message.command().to_string();
        let started = Instant::now();
        let handled = inner(invoke);
        let took = started.elapsed();
        if took >= SLOW_INVOKE {
            warn(
                "invoke.blocking",
                json!({ "command": command, "ms": ms(took), "thread": std::thread::current().name().unwrap_or("?") }),
            );
        }
        handled
    }
}

// ---------------------------------------------------------------------------
// Start-up and watchdogs

pub fn log_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("logs").join(LOG_FILE))
}

pub fn init(app: &AppHandle) {
    let Some(path) = log_path(app) else { return };
    install(path);
    install_panic_hook();
    info(
        "app.start",
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        }),
    );
}

pub fn start_watchdog(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new().name("app-log-watchdog".into()).spawn(move || watchdog(app));
}

pub fn stop_watchdog() {
    STOPPED.store(true, Ordering::SeqCst);
}

fn install(path: PathBuf) -> bool {
    LOGGER
        .set(Logger {
            sink: Mutex::new(Sink::new(path, MAX_BYTES, KEEP)),
            limiter: Mutex::new(Limiter::default()),
            tracker: Mutex::new(Tracker::default()),
        })
        .is_ok()
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        error(
            "app.panic",
            json!({ "thread": std::thread::current().name().unwrap_or("?"), "at": location, "message": message }),
        );
        previous(info);
    }));
}

/// Milliseconds since `since` at which each probe stage is reported again.
fn next_report(elapsed: Duration, reported: &mut u32) -> bool {
    const STEPS: [u64; 4] = [2, 10, 30, 60];
    let secs = elapsed.as_secs();
    let due = STEPS.iter().filter(|s| secs >= **s).count() as u32 + (secs.saturating_sub(60) / 60) as u32;
    if due > *reported {
        *reported = due;
        return true;
    }
    false
}

fn workspace_window_open<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.webview_windows().keys().any(|label| crate::window::is_workspace_window(label))
}

// A workspace can exist before its JS ping listener does. Retry the same
// sequence without resetting the stall clock or queuing work on a stuck main thread.
fn retry_web_ping(main_ok: bool, web_ok: bool, elapsed: Duration, next: &mut Duration) -> bool {
    if !main_ok || web_ok || elapsed < *next {
        return false;
    }
    *next = elapsed + PROBE_EVERY;
    true
}

// Even cloning a Tauri handle can wait on the macOS run loop. Only the worker
// submits UI work; the timer never waits for submission or joins the worker.
type ProbeQueue = mpsc::SyncSender<(u64, mpsc::Sender<()>)>;

fn probe_worker(
    dispatch: impl Fn(u64, mpsc::Sender<()>) + Send + 'static,
) -> std::io::Result<ProbeQueue> {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::Builder::new().name("app-log-probe".into()).spawn(move || {
        for (seq, reply) in rx {
            dispatch(seq, reply);
        }
    })?;
    Ok(tx)
}

struct MainProbe {
    sent: Instant,
    ack: Option<mpsc::Receiver<()>>,
    freeze_checked: bool,
}

impl MainProbe {
    fn start(queue: &ProbeQueue, seq: u64) -> Option<Self> {
        let (reply, ack) = mpsc::channel();
        let sent = Instant::now();
        queue.try_send((seq, reply)).ok()?;
        Some(Self { sent, ack: Some(ack), freeze_checked: false })
    }

    // A dropped callback means the event loop closed, not a frozen UI.
    fn poll(&mut self, now: Instant, frozen: impl FnOnce(Duration)) -> Option<bool> {
        let Some(ack) = &self.ack else { return Some(true) };
        match ack.try_recv() {
            Ok(()) => self.ack = None,
            Err(mpsc::TryRecvError::Disconnected) => return None,
            Err(mpsc::TryRecvError::Empty) => {
                let waited = now.duration_since(self.sent);
                if !self.freeze_checked && waited >= crate::freeze_recovery::FREEZE_AFTER {
                    self.freeze_checked = true;
                    frozen(waited);
                }
            }
        }
        Some(self.ack.is_none())
    }
}

fn watchdog(app: AppHandle) {
    let app = Arc::new(app);
    let ui = Arc::clone(&app);
    let Ok(probes) = probe_worker(move |seq, reply| {
        let handle = Arc::clone(&ui);
        let _ = ui.run_on_main_thread(move || {
            if workspace_window_open(&handle) {
                let _ = handle.emit(PING_EVENT, seq);
            } else {
                WEB_SEEN.fetch_max(seq, Ordering::SeqCst);
            }
            let _ = reply.send(());
        });
    }) else { return };
    let stopping = || STOPPED.load(Ordering::SeqCst) || crate::window::allow_exit();
    let mut seq = 0u64;
    loop {
        std::thread::sleep(PROBE_EVERY);
        if stopping() { return; }
        seq += 1;
        let Some(mut main) = MainProbe::start(&probes, seq) else { return };
        let sent = main.sent;
        let mut reported = 0u32;
        let mut blocked_logged = false;
        let mut next_ping = PROBE_LIMIT / 2;
        loop {
            std::thread::sleep(Duration::from_millis(100));
            if stopping() { return; }
            let Some(main_ok) = main.poll(Instant::now(), |waited| {
                crate::freeze_recovery::on_main_thread_frozen(&app, waited, seq);
            }) else { return };
            let web_ok = WEB_SEEN.load(Ordering::SeqCst) >= seq;
            let elapsed = sent.elapsed();
            if main_ok && web_ok {
                UNRESPONSIVE_SINCE_MS.store(0, Ordering::SeqCst);
                if blocked_logged {
                    info("watchdog.recovered", json!({ "seq": seq, "blocked_ms": ms(elapsed), "main_ok": main_ok }));
                }
                break;
            }
            if elapsed >= PROBE_LIMIT {
                // Counts from when the probe was sent, not from this check.
                let since = (now_ms() as u64).saturating_sub(elapsed.as_millis() as u64).max(1);
                let _ = UNRESPONSIVE_SINCE_MS.compare_exchange(0, since, Ordering::SeqCst, Ordering::SeqCst);
            }
            if elapsed >= PROBE_LIMIT && next_report(elapsed, &mut reported) {
                blocked_logged = true;
                if !main_ok {
                    warn(
                        "watchdog.main_thread_blocked",
                        json!({
                            "seq": seq,
                            "waited_ms": ms(elapsed),
                            "preview_lock_held": crate::preview::lock_held(&app),
                        }),
                    );
                } else {
                    log_limited(
                        "watchdog.webview",
                        2,
                        Duration::from_secs(300),
                        Level::Warn,
                        "watchdog.webview_unresponsive",
                        json!({ "seq": seq, "waited_ms": ms(elapsed), "main_thread": "ok" }),
                    );
                }
            }
            if main_ok && elapsed > Duration::from_secs(600) {
                UNRESPONSIVE_SINCE_MS.store(0, Ordering::SeqCst);
                break;
            }
            if retry_web_ping(main_ok, web_ok, elapsed, &mut next_ping) {
                // A late page must not consume the next main probe's budget.
                let Some(retry) = MainProbe::start(&probes, seq) else { return };
                main = retry;
            }
        }
        stall_scan();
    }
}

fn stall_scan() {
    let Some(stalls) = with_tracker(|t, now| t.stalls(now, STALL_AFTER, STALL_REPEAT)) else { return };
    for stall in stalls {
        let level = if stall.awaiting_user > 0 { Level::Info } else { Level::Warn };
        log(
            level,
            "harness.stall",
            json!({
                "session": stall.session,
                "idle_ms": ms(stall.idle),
                "since_turn_start_ms": ms(stall.since_turn_start),
                "awaiting_user": stall.awaiting_user,
                "pid": stall.pid,
            }),
        );
    }
}

// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ante-applog-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn iso_formats_known_instants() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_794_436_814_381), "2026-11-11T22:40:14.381Z");
        assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn lines_are_one_json_object_with_reserved_keys_protected() {
        let line = build_line(Level::Warn, "x.y", &json!({"session": "s1", "t": "evil", "n": 3}), 0);
        assert!(!line.contains('\n'));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["event"], "x.y");
        assert_eq!(v["level"], "warn");
        assert_eq!(v["t"], "1970-01-01T00:00:00.000Z");
        assert_eq!(v["f_t"], "evil");
        assert_eq!(v["n"], 3);
    }

    #[test]
    fn long_strings_and_huge_lines_are_cut() {
        let long = "a".repeat(5000);
        let v: Value = serde_json::from_str(&build_line(Level::Info, "e", &json!({ "s": long }), 0)).unwrap();
        assert!(v["s"].as_str().unwrap().chars().count() <= MAX_STRING + 1);
        let many: Vec<Value> = (0..200).map(|i| json!({ "k": "x".repeat(300), "i": i })).collect();
        let line = build_line(Level::Info, "e", &json!({ "items": many, "more": "y".repeat(100) }), 0);
        assert!(line.len() <= MAX_LINE);
    }

    #[test]
    fn credentials_never_reach_the_log() {
        for text in [
            "Authorization: Bearer abc.def.ghi rest",
            "failed with token=abcdef123456 retrying",
            "key sk-ant-api03-abcdefghijklmnop done",
            "password: hunter2",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
            "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
            "API_KEY=zzz",
            "GET https://api.example.com/v1?q=1&api_key=zzzsecret&x=2 200",
            "{\n  \"token\": \"zzzsecret\",\n  \"ok\": true\n}",
            "{ \"client_secret\": \"zzz secret words\" }",
            "x-ante-token: zzzsecret",
            "ante --token zzzsecret run",
            "tool --api-key zzzsecret --client-secret=zzzother",
            "url https://h/cb?code=1&access_token=zzzsecret",
        ] {
            let cleaned = clean_string(text);
            assert!(cleaned.contains("[redacted]"), "{text} -> {cleaned}");
            for secret in ["abc.def.ghi", "abcdef123456", "sk-ant", "hunter2", "ghp_", "eyJhbG", "zzz", "secret words"] {
                assert!(!cleaned.contains(secret), "{secret} survived in {cleaned}");
            }
        }
        assert_eq!(clean_string("Slides editor ready in 188 ms"), "Slides editor ready in 188 ms");
        assert_eq!(clean_string("line one\nline two"), "line one line two");
        // A git commit id is not a credential; ordinary URLs keep their query.
        let sha = "commit 3f2a9c1e0b7d4a5f6e8c9b0a1d2e3f4a5b6c7d8e pushed";
        assert_eq!(clean_string(sha), sha);
        let url = "GET https://example.com/search?q=rust&page=2";
        assert_eq!(clean_string(url), url);
        assert_eq!(clean_string("{\"token\": \"zzz\"}"), "{\"token\": \"[redacted]\"}");
        assert_eq!(clean_string("press any key to continue"), "press any key to continue");
    }

    #[test]
    fn the_file_rotates_by_size_and_keeps_three() {
        let dir = tmp("rotate");
        let path = dir.join("a.log");
        let mut sink = Sink::new(path.clone(), 100, 3);
        for i in 0..40 {
            sink.write_line(&format!("{{\"line\":{i:04}}} ................"));
        }
        assert!(path.exists());
        assert!(dir.join("a.log.1").exists());
        assert!(dir.join("a.log.2").exists());
        assert!(!dir.join("a.log.3").exists(), "only three files are kept");
        for name in ["a.log", "a.log.1", "a.log.2"] {
            assert!(std::fs::metadata(dir.join(name)).unwrap().len() <= 100 + 64);
        }
        // Newest lines are in the live file, older ones in the numbered files.
        let live = std::fs::read_to_string(&path).unwrap();
        assert!(live.contains("0039"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_sink_continues_an_existing_file() {
        let dir = tmp("resume");
        let path = dir.join("a.log");
        std::fs::write(&path, "x".repeat(90)).unwrap();
        let mut sink = Sink::new(path.clone(), 100, 2);
        sink.write_line("0123456789");
        assert!(dir.join("a.log.1").exists(), "90 + 11 bytes exceeds 100: rotates first");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_limiter_drops_bursts_and_reports_the_count_later() {
        let mut limiter = Limiter::default();
        let t0 = Instant::now();
        let window = Duration::from_secs(10);
        assert_eq!(limiter.check("k", 2, window, t0), Ok(0));
        assert_eq!(limiter.check("k", 2, window, t0), Ok(0));
        assert_eq!(limiter.check("k", 2, window, t0), Err(()));
        assert_eq!(limiter.check("k", 2, window, t0), Err(()));
        assert_eq!(limiter.check("other", 2, window, t0), Ok(0));
        assert_eq!(limiter.check("k", 2, window, t0 + Duration::from_secs(11)), Ok(2));
    }

    #[test]
    fn stalls_need_an_active_turn_and_silence() {
        let mut t = Tracker::default();
        let t0 = Instant::now();
        t.spawn("s", 7, t0);
        assert!(t.stalls(t0 + Duration::from_secs(120), STALL_AFTER, STALL_REPEAT).is_empty(), "no turn, no stall");
        t.turn_start("s", t0);
        t.write("s", 100, t0);
        assert!(t.stalls(t0 + Duration::from_secs(29), STALL_AFTER, STALL_REPEAT).is_empty());
        let stalls = t.stalls(t0 + Duration::from_secs(31), STALL_AFTER, STALL_REPEAT);
        assert_eq!(stalls.len(), 1);
        assert_eq!(stalls[0].session, "s");
        assert_eq!(stalls[0].pid, 7);
        assert_eq!(stalls[0].awaiting_user, 0);
        // Not repeated until the repeat interval passes.
        assert!(t.stalls(t0 + Duration::from_secs(50), STALL_AFTER, STALL_REPEAT).is_empty());
        assert_eq!(t.stalls(t0 + Duration::from_secs(95), STALL_AFTER, STALL_REPEAT).len(), 1);
        // Output resets it.
        t.output("s", 1, 10, t0 + Duration::from_secs(100));
        assert!(t.stalls(t0 + Duration::from_secs(120), STALL_AFTER, STALL_REPEAT).is_empty());
        t.turn_end("s", t0 + Duration::from_secs(121));
        assert!(t.stalls(t0 + Duration::from_secs(600), STALL_AFTER, STALL_REPEAT).is_empty());
    }

    #[test]
    fn a_pending_approval_is_reported_on_the_stall() {
        let mut t = Tracker::default();
        let t0 = Instant::now();
        t.turn_start("s", t0);
        t.awaiting("s", 1);
        let stalls = t.stalls(t0 + Duration::from_secs(40), STALL_AFTER, STALL_REPEAT);
        assert_eq!(stalls[0].awaiting_user, 1);
        t.awaiting("s", -1);
        t.awaiting("s", -1);
        assert_eq!(t.sessions["s"].awaiting_user, 0, "never below zero");
    }

    #[test]
    fn first_output_latency_is_measured_from_the_oldest_unanswered_write() {
        let mut t = Tracker::default();
        let t0 = Instant::now();
        t.write("s", 10, t0);
        t.write("s", 10, t0 + Duration::from_secs(1));
        assert_eq!(t.output("s", 1, 5, t0 + Duration::from_secs(3)), Some(Duration::from_secs(3)));
        assert_eq!(t.output("s", 1, 5, t0 + Duration::from_secs(4)), None, "only the first output counts");
    }

    #[test]
    fn a_late_exit_of_a_replaced_child_is_ignored() {
        let mut t = Tracker::default();
        let t0 = Instant::now();
        t.spawn("s", 1, t0);
        t.spawn("s", 2, t0 + Duration::from_secs(1));
        assert_eq!(t.exit("s", 1, t0 + Duration::from_secs(2)), None);
        let summary = t.exit("s", 2, t0 + Duration::from_secs(5)).unwrap();
        assert_eq!(summary.lifetime, Duration::from_secs(4));
    }

    #[test]
    fn frontend_turn_events_drive_the_tracker() {
        let mut t = Tracker::default();
        let now = Instant::now();
        apply_frontend_event(&mut t, "turn.start", &json!({"session": "s"}), now);
        apply_frontend_event(&mut t, "approval.pending", &json!({"session": "s"}), now);
        assert_eq!(t.sessions["s"].awaiting_user, 1);
        apply_frontend_event(&mut t, "turn.end", &json!({"session": "s"}), now);
        assert!(t.sessions["s"].turn_started.is_none());
        apply_frontend_event(&mut t, "turn.start", &json!({}), now); // no session: ignored
    }

    #[test]
    fn op_kinds_carry_no_content() {
        assert_eq!(line_kind("\"ContextReport\"").as_deref(), Some("ContextReport"));
        assert_eq!(line_kind("{\"UserInput\":\"my secret prompt\"}").as_deref(), Some("UserInput"));
        assert_eq!(
            line_kind("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"session/prompt\",\"params\":{}}").as_deref(),
            Some("session/prompt")
        );
        assert_eq!(line_kind("plain text"), None);
    }

    #[test]
    fn event_names_are_restricted() {
        assert!(valid_event("turn.first_token"));
        assert!(!valid_event("Turn"));
        assert!(!valid_event(""));
        assert!(!valid_event("a b"));
        assert!(!valid_event(&"a".repeat(80)));
    }

    #[test]
    fn blocked_ui_submission_does_not_block_the_recovery_deadline() {
        let (entered, started) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        let queue = probe_worker(move |seq, reply| {
            entered.send(seq).unwrap();
            blocked.recv_timeout(Duration::from_secs(5)).unwrap();
            let _ = reply.send(());
        }).unwrap();
        let mut probe = MainProbe::start(&queue, 7).unwrap();
        assert_eq!(started.recv_timeout(Duration::from_secs(2)).unwrap(), 7);
        let deadline = probe.sent + Duration::from_secs(40);
        let mut checks = Vec::new();
        for now in [deadline - Duration::from_millis(1), deadline, deadline + PROBE_EVERY] {
            assert_eq!(probe.poll(now, |waited| checks.push(waited)), Some(false));
        }
        assert_eq!(checks, [Duration::from_secs(40)]);
        release.send(()).unwrap();
    }

    #[test]
    fn answered_and_cancelled_probes_never_restart_the_app() {
        let (queue, requests) = mpsc::sync_channel(1);
        let mut first = MainProbe::start(&queue, 1).unwrap();
        requests.recv().unwrap().1.send(()).unwrap();
        let late = first.sent + Duration::from_secs(60);
        assert_eq!(first.poll(late, |_| panic!("answered")), Some(true));
        assert_eq!(first.poll(late, |_| panic!("waiting for page")), Some(true));
        let mut retry = MainProbe::start(&queue, 1).unwrap();
        drop(requests.recv().unwrap());
        assert_eq!(retry.poll(late, |_| panic!("shutdown")), None);
    }

    #[test]
    fn missed_web_ping_retries_before_warning_then_at_normal_cadence() {
        let mut next = PROBE_LIMIT / 2;
        let retry = Duration::from_secs(1);
        assert!(!retry_web_ping(true, false, Duration::from_millis(999), &mut next));
        assert!(!retry_web_ping(false, false, retry, &mut next));
        assert!(retry_web_ping(true, false, retry, &mut next));
        assert!(!retry_web_ping(true, false, PROBE_LIMIT, &mut next));
        assert!(retry_web_ping(true, false, Duration::from_secs(6), &mut next));
        assert!(!retry_web_ping(true, true, Duration::from_secs(11), &mut next));
    }

    #[test]
    fn watchdog_reports_at_growing_intervals() {
        let mut reported = 0;
        assert!(!next_report(Duration::from_secs(1), &mut reported));
        assert!(next_report(Duration::from_secs(2), &mut reported));
        assert!(!next_report(Duration::from_secs(5), &mut reported));
        assert!(next_report(Duration::from_secs(10), &mut reported));
        assert!(next_report(Duration::from_secs(30), &mut reported));
        assert!(next_report(Duration::from_secs(60), &mut reported));
        assert!(!next_report(Duration::from_secs(100), &mut reported));
        assert!(next_report(Duration::from_secs(120), &mut reported));
    }

    #[test]
    fn the_global_logger_writes_json_lines() {
        let dir = tmp("global");
        let path = dir.join("logs").join(LOG_FILE);
        // Another test may have installed one first; only assert when we did.
        if install(path.clone()) {
            info("test.event", json!({ "session": "s1", "bytes": 12 }));
            log_limited("k", 1, Duration::from_secs(60), Level::Info, "test.limited", json!({}));
            log_limited("k", 1, Duration::from_secs(60), Level::Info, "test.limited", json!({}));
            let text = std::fs::read_to_string(&path).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            assert_eq!(lines.len(), 2);
            let first: Value = serde_json::from_str(lines[0]).unwrap();
            assert_eq!(first["event"], "test.event");
            assert_eq!(first["bytes"], 12);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
