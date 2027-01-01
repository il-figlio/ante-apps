//! Narrow bridge from the Markets view to the user's own `ante-markets` MCP
//! server (read-only Hyperliquid public data and paper grid research).
//!
//! Contract:
//! - The server is whatever `mcp_servers["ante-markets"]` in Ante's
//!   `settings.json` says (`command`, `args`, `env`). Only that one entry is
//!   read, and its env values are never returned to the frontend.
//! - Only the tools in [`TOOLS`] can be called. Wallet, address and dashboard
//!   HTML tools are deliberately absent, and `enabled_tools` in the entry is
//!   honoured. The Rust alerts engine alone uses [`ALERT_TOOLS`], which adds
//!   the public read-only `hl_address`; the webview never reaches it.
//! - Each spawned call starts the server, sends `initialize`, the
//!   `initialized` notification and one `tools/call`, closes stdin, and reads
//!   the answers. The server finishes in-flight calls on EOF, so nothing
//!   interleaves.
//! - A server-reported error (`isError`) is returned as `Err(text)`; the
//!   frontend shows it as an explicit unavailable state.
//!
//! Data plane (Milestone L, R4). Every caller in the app (Markets list,
//! detail, sparklines, menu bar ticker, alerts engine) reaches the server
//! through [`run_call_in`], so one process-wide front sits there:
//! 1. **Single-flight**: identical `(server, tool, arguments)` calls already
//!    in progress share the one answer instead of spawning again.
//! 2. **Short TTL cache** ([`cache_ttl`]): successful answers only, in memory
//!    only (never on disk), bounded in entries and bytes. Errors are never
//!    cached. `strategy_*` (local files; one of them writes) is never cached.
//! 3. **One limiter**: at most [`MAX_SPAWNS_IN_FLIGHT`] server processes at
//!    once and at least [`SPAWN_SPACING`] between two spawns. Time spent
//!    waiting counts against the caller's own timeout.
//! 4. **Shared circuit breaker** ([`RATE_LIMIT`]): after Hyperliquid answers
//!    HTTP 429 every network tool fails at once with "rate limited, retrying
//!    in N s" until the pause ends, without spawning. Repeated 429s right
//!    after a pause lengthen it (20 → 40 → 80 → 160 s); a Retry-After the
//!    server reports is honoured up to 5 min; any success resets it.
//!
//! Why spawn-per-call stays behind that front instead of one long-lived
//! server: the answer is the same either way for the 429s (the front, not the
//! process model, is what stops duplicate requests), and the measured cost of
//! one spawn is about 0.2–0.35 s on an M-series Mac with a warm `node` (the
//! very first spawn of the bundled Node after install took ~12 s, which a
//! long-lived process would only move, not remove). With the cache and
//! single-flight the number of spawns drops to at most one per distinct
//! request per TTL. A long-lived process would add lifecycle work (restart on
//! crash or settings change, id multiplexing, orphan reaping on quit) that
//! overlaps Lane 0's service supervisor. Revisit if `markets.call` logs show
//! spawn time dominating.
//!
//! The pure parts (parsing, validation, cache, limiter, breaker) have no Tauri
//! dependency; logging goes through `crate::app_log`, a no-op in tests.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const SERVER_NAME: &str = "ante-markets";

/// Every tool the Markets view may call. All are read-only except
/// `strategy_save`, which writes one JSON file in the server's data directory
/// and only on an explicit user action.
pub const TOOLS: [&str; 9] = [
    "hl_markets",
    "hl_market",
    // K-2/K-3: market search (core, builder, spot) and server-side indicators.
    // Both read public data only; they back the `markets.search` and
    // `markets.indicators` agent actions and the watchlist's add-market search.
    "hl_search",
    "hl_indicators",
    "grid_signals",
    "grid_simulate",
    "strategy_save",
    "strategy_list",
    "strategy_get",
];

/// What the Rust alerts engine (`markets_alerts`) may call. It adds the public,
/// read-only `hl_address` (liquidation distance of listed addresses) and is
/// never reachable from the webview: `markets_call` only uses [`TOOLS`].
pub const ALERT_TOOLS: [&str; 3] = ["hl_markets", "hl_market", "hl_address"];

/// Hyperliquid answers HTTP 429 when one IP sends too many requests. The
/// server reports it as "Hyperliquid answered HTTP 429".
///
/// Only that exact phrase counts: an unrelated "HTTP 429" in a server message
/// (a different host, a log line) must not pause every Markets call.
pub fn is_rate_limited(error: &str) -> bool {
    error.contains("Hyperliquid answered HTTP 429")
}

/// Marker of [`rate_limit_error`]'s text, which is what callers see once the
/// pause is running (the raw 429 has already been turned into it).
const PAUSE_MARKER: &str = "Hyperliquid is rate limiting this network";

/// True for the text [`rate_limit_error`] produces.
pub fn is_rate_limit_pause(error: &str) -> bool {
    error.contains(PAUSE_MARKER)
}

/// Tools that only touch the server's own data directory and never reach
/// Hyperliquid: the rate-limit pause does not apply to them.
pub const LOCAL_TOOLS: [&str; 3] = ["strategy_save", "strategy_list", "strategy_get"];

/// Whether `tool` talks to Hyperliquid (and so waits out a 429 pause).
pub fn uses_network(tool: &str) -> bool {
    !LOCAL_TOOLS.contains(&tool)
}

/// How long to stop calling Hyperliquid after a 429 before trying again.
pub const RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(20);

/// The unavailable answer during a rate-limit cooldown, with the seconds left.
pub fn rate_limit_error(seconds_left: u64) -> String {
    json!({
        "status": "unavailable",
        "error": format!(
            "{PAUSE_MARKER} (HTTP 429: too many requests from this IP, \
             including other apps and agents here). Markets is pausing and will retry in {} s.",
            seconds_left.max(1)
        )
    })
    .to_string()
}

/// Longest pause that repeated 429s escalate to (20 → 40 → 80 → 160 s).
pub const RATE_LIMIT_MAX_COOLDOWN: Duration = Duration::from_secs(160);
/// A 429 within this long after the previous pause ended counts as "still
/// limited" and doubles the next pause.
const ESCALATE_WINDOW: Duration = Duration::from_secs(120);
/// Upper bound on a server-reported Retry-After that the pause honours.
const MAX_ASKED_PAUSE: Duration = Duration::from_secs(300);

struct CooldownState {
    until: Option<Instant>,
    /// Consecutive 429 pauses without a success in between.
    strikes: u32,
    /// When the last pause ended (for escalation).
    last_end: Option<Instant>,
}

/// A process-wide pause after a 429, so a burst of refreshes (list, sparklines,
/// menu bar, alerts) stops piling onto a limit that is already tripped.
pub struct Cooldown {
    state: Mutex<CooldownState>,
    base: Duration,
}

impl Cooldown {
    pub const fn new() -> Self {
        Self::with_base(RATE_LIMIT_COOLDOWN)
    }

    /// A pause whose first step is `base` (tests use a short one).
    pub const fn with_base(base: Duration) -> Self {
        Cooldown {
            state: Mutex::new(CooldownState {
                until: None,
                strikes: 0,
                last_end: None,
            }),
            base,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, CooldownState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Seconds left in the pause, rounded up; None when calls may go out.
    pub fn remaining(&self, now: Instant) -> Option<u64> {
        let mut state = self.lock();
        match state.until {
            Some(at) if at > now => Some((at - now).as_secs_f64().ceil() as u64),
            Some(at) => {
                state.until = None;
                state.last_end = Some(at);
                None
            }
            None => None,
        }
    }

    pub fn trip(&self, now: Instant) {
        self.trip_at_least(now, None);
    }

    /// Start (or extend) the pause and return its length from `now`. While a
    /// pause is running another trip only extends it to `asked` (several
    /// callers seeing the same 429 is one strike, not many). A trip soon after
    /// the previous pause ended doubles the pause, up to
    /// [`RATE_LIMIT_MAX_COOLDOWN`]. `asked` (a server-reported Retry-After) is
    /// honoured up to 5 minutes.
    pub fn trip_at_least(&self, now: Instant, asked: Option<Duration>) -> Duration {
        let asked = asked.unwrap_or(Duration::ZERO).min(MAX_ASKED_PAUSE);
        let mut state = self.lock();
        if let Some(at) = state.until {
            if at > now {
                let until = at.max(now + asked);
                state.until = Some(until);
                return until - now;
            }
            state.last_end = Some(at);
        }
        let recent = state
            .last_end
            .is_some_and(|end| now.saturating_duration_since(end) <= ESCALATE_WINDOW);
        state.strikes = if recent && state.strikes > 0 {
            state.strikes.saturating_add(1)
        } else {
            1
        };
        let step = self
            .base
            .saturating_mul(1u32 << (state.strikes - 1).min(8))
            .min(RATE_LIMIT_MAX_COOLDOWN.max(self.base));
        let pause = step.max(asked);
        state.until = Some(now + pause);
        pause
    }

    /// A network call succeeded: the next 429 starts again at the base pause.
    pub fn note_success(&self) {
        let mut state = self.lock();
        state.strikes = 0;
        state.last_end = None;
    }

    /// Consecutive pauses so far (for the log).
    pub fn strikes(&self) -> u32 {
        self.lock().strikes
    }
}

/// The one breaker every Markets caller shares (`markets::COOLDOWN` is this).
pub static RATE_LIMIT: Cooldown = Cooldown::new();

/// Seconds the server says Hyperliquid asked us to wait ("asked to wait N s",
/// written by `hyperliquid.mjs` when Retry-After exceeds its own retry cap).
pub fn asked_wait(error: &str) -> Option<Duration> {
    let rest = &error[error.find("asked to wait ")? + "asked to wait ".len()..];
    let digits: String = rest
        .chars()
        .take_while(char::is_ascii_digit)
        .take(6)
        .collect();
    digits.parse::<u64>().ok().map(Duration::from_secs)
}

const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;
const MAX_ARGS_BYTES: usize = 16 * 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Server-reported error text is shown to the user; keep it short.
const MAX_ERROR_CHARS: usize = 500;

#[derive(Debug, PartialEq, Eq)]
pub struct ServerSpec {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub enabled_tools: Option<Vec<String>>,
}

/// Whether Markets is available, with a short non-secret reason when not.
#[derive(Debug, PartialEq, Eq)]
pub struct Status {
    pub configured: bool,
    pub reason: String,
}

fn valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && key.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Extract and validate the `ante-markets` entry from a parsed `settings.json`.
pub fn server_spec(settings: &Value) -> Result<ServerSpec, String> {
    let entry = settings
        .get("mcp_servers")
        .and_then(|servers| servers.get(SERVER_NAME))
        .ok_or_else(|| {
            format!("{SERVER_NAME} is not listed under mcp_servers in Ante's settings")
        })?;
    let entry = entry
        .as_object()
        .ok_or_else(|| format!("The {SERVER_NAME} settings entry is not an object"))?;
    if entry.get("disabled").and_then(Value::as_bool) == Some(true)
        || entry.get("enabled").and_then(Value::as_bool) == Some(false)
    {
        return Err(format!("{SERVER_NAME} is disabled in Ante's settings"));
    }
    let command = entry
        .get("command")
        .and_then(Value::as_str)
        .filter(|c| !c.trim().is_empty() && !c.contains('\0'))
        .ok_or_else(|| format!("The {SERVER_NAME} entry has no command"))?
        .to_string();
    let args = match entry.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 32 => items
            .iter()
            .map(|item| {
                item.as_str()
                    .filter(|a| a.len() <= 4096 && !a.contains('\0'))
                    .map(str::to_string)
                    .ok_or_else(|| format!("The {SERVER_NAME} args must be short strings"))
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err(format!("The {SERVER_NAME} args are not a short list")),
    };
    let env = match entry.get("env") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Object(map)) if map.len() <= 32 => map
            .iter()
            .map(|(key, value)| {
                let value = value
                    .as_str()
                    .filter(|v| v.len() <= 4096 && !v.contains('\0'))
                    .ok_or_else(|| format!("The {SERVER_NAME} env values must be strings"))?;
                if !valid_env_key(key) {
                    return Err(format!("The {SERVER_NAME} env has an invalid name"));
                }
                Ok((key.clone(), value.to_string()))
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err(format!("The {SERVER_NAME} env is not an object")),
    };
    let enabled_tools = match entry.get("enabled_tools") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
        ),
        Some(_) => return Err(format!("The {SERVER_NAME} enabled_tools is not a list")),
    };
    Ok(ServerSpec {
        command,
        args,
        env,
        enabled_tools,
    })
}

/// Read `settings.json` (size-capped) and report whether Markets is configured.
/// Reasons never contain paths from the entry or any env value.
pub fn status_from_settings_text(text: &str) -> Status {
    match crate::mcp::parse_json_or_jsonc(text).ok_or(()) {
        Err(_) => Status {
            configured: false,
            reason: "Ante's settings file is not valid JSON".into(),
        },
        Ok(settings) => match server_spec(&settings) {
            Ok(_) => Status {
                configured: true,
                reason: String::new(),
            },
            Err(reason) => Status {
                configured: false,
                reason,
            },
        },
    }
}

pub fn read_settings_text(path: &std::path::Path) -> Result<String, String> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("Ante's settings file does not exist".into())
        }
        Err(_) => return Err("Ante's settings file could not be read".into()),
    };
    if !meta.is_file() || meta.len() > MAX_SETTINGS_BYTES {
        return Err("Ante's settings file is not a readable file of a sensible size".into());
    }
    std::fs::read_to_string(path).map_err(|_| "Ante's settings file could not be read".into())
}

pub fn status_from_path(path: &std::path::Path) -> Status {
    match read_settings_text(path) {
        Ok(text) => status_from_settings_text(&text),
        Err(reason) => Status {
            configured: false,
            reason,
        },
    }
}

/// Check a call before anything is spawned.
pub fn validate_call(spec: &ServerSpec, tool: &str, arguments: &Value) -> Result<(), String> {
    validate_call_in(spec, tool, arguments, &TOOLS)
}

/// [`validate_call`] against a caller-chosen allowlist ([`TOOLS`] or
/// [`ALERT_TOOLS`]).
pub fn validate_call_in(
    spec: &ServerSpec,
    tool: &str,
    arguments: &Value,
    allowed: &[&str],
) -> Result<(), String> {
    if !allowed.contains(&tool) {
        return Err(format!("Tool {tool} is not available to the Markets view"));
    }
    if let Some(enabled) = &spec.enabled_tools {
        if !enabled.iter().any(|name| name == tool) {
            return Err(format!(
                "Tool {tool} is not enabled for {SERVER_NAME} in Ante's settings"
            ));
        }
    }
    if !arguments.is_object() {
        return Err("Tool arguments must be an object".into());
    }
    if arguments.to_string().len() > MAX_ARGS_BYTES {
        return Err("Tool arguments are too large".into());
    }
    Ok(())
}

/// The three newline-delimited JSON-RPC messages for one call (ids 1 and 2).
pub fn request_script(tool: &str, arguments: &Value) -> String {
    let messages = [
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "ante-desktop-markets", "version": "1"}}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": tool, "arguments": arguments}}),
    ];
    let mut script = String::new();
    for message in messages {
        script.push_str(&message.to_string());
        script.push('\n');
    }
    script
}

/// Find the `tools/call` answer (id 2) in the server's output.
pub fn parse_output(output: &str) -> Result<String, String> {
    for line in output.lines() {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if message.get("id") != Some(&json!(2)) {
            continue;
        }
        if let Some(error) = message.get("error") {
            let text = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("The MCP server returned an error");
            let text: String = text.chars().take(MAX_ERROR_CHARS).collect();
            return Err(json!({"status": "unavailable", "error": text}).to_string());
        }
        let result = message
            .get("result")
            .ok_or("The MCP server sent no result")?;
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find_map(|i| i.get("text").and_then(Value::as_str))
            })
            .ok_or("The MCP server sent no text content")?;
        return if result.get("isError").and_then(Value::as_bool) == Some(true) {
            Err(text.chars().take(MAX_ERROR_CHARS).collect())
        } else {
            Ok(text.to_string())
        };
    }
    Err(json!({"status": "unavailable", "error": "The MCP server did not answer"}).to_string())
}

/// Run one call. `configure` lets the caller add the GUI PATH etc.; the
/// entry's own env is applied after it.
pub fn run_call(
    spec: &ServerSpec,
    tool: &str,
    arguments: &Value,
    timeout: Duration,
    configure: impl FnOnce(&mut Command),
) -> Result<String, String> {
    run_call_in(spec, tool, arguments, timeout, &TOOLS, configure)
}

/// [`run_call`] against a caller-chosen allowlist. Only the alerts engine
/// passes [`ALERT_TOOLS`]. Goes through the process-wide data plane (cache,
/// single-flight, limiter, 429 breaker; see the module docs).
pub fn run_call_in(
    spec: &ServerSpec,
    tool: &str,
    arguments: &Value,
    timeout: Duration,
    allowed: &[&str],
    configure: impl FnOnce(&mut Command),
) -> Result<String, String> {
    plane().call(spec, tool, arguments, timeout, allowed, configure)
}

/// Start the server once and exchange one call. No validation, caching or
/// limiting here: [`Plane::call`] does that first.
fn spawn_call(
    spec: &ServerSpec,
    tool: &str,
    arguments: &Value,
    timeout: Duration,
    configure: impl FnOnce(&mut Command),
) -> Result<String, String> {
    let mut command = Command::new(&spec.command);
    command
        .args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure(&mut command);
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    crate::disclaim::apply(&mut command);
    let mut child = command.spawn().map_err(|_| {
        format!("Could not start the {SERVER_NAME} server (is its command installed?)")
    })?;
    let script = request_script(tool, arguments);
    if let Some(mut stdin) = child.stdin.take() {
        // The server may exit early; its answer (or lack of one) is handled below.
        let _ = stdin.write_all(script.as_bytes());
    }
    let stdout = child.stdout.take().ok_or("No server output")?;
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let mut reader = BufReader::new(stdout.take(MAX_OUTPUT_BYTES as u64));
        let mut line = String::new();
        while let Ok(n) = reader.read_line(&mut line) {
            if n == 0 {
                break;
            }
            text.push_str(&line);
            // Answer received: do not wait for the server to exit.
            let answered = serde_json::from_str::<Value>(&line)
                .map(|m| m.get("id") == Some(&json!(2)))
                .unwrap_or(false);
            line.clear();
            if answered {
                break;
            }
        }
        let _ = sender.send(text);
    });
    let received = receiver.recv_timeout(timeout);
    // The call is over either way; never leave the server running.
    let _ = child.kill();
    let _ = child.wait();
    let output = received.map_err(|_| timeout_error())?;
    parse_output(&output)
}

fn timeout_error() -> String {
    json!({"status": "unavailable", "error": "The markets server did not answer in time"})
        .to_string()
}

// ---------------------------------------------------------------------------
// Data plane: cache, single-flight, limiter, breaker (module docs, R4)
// ---------------------------------------------------------------------------

/// At most this many `ante-markets` processes run at once, app-wide.
pub const MAX_SPAWNS_IN_FLIGHT: usize = 4;
/// At least this long between two spawns, app-wide.
pub const SPAWN_SPACING: Duration = Duration::from_millis(150);
const CACHE_MAX_ENTRIES: usize = 64;
const CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
/// Larger answers are passed through but not kept.
const CACHE_MAX_ENTRY_BYTES: usize = 2 * 1024 * 1024;

const TTL_LIVE: Duration = Duration::from_secs(5);
const TTL_CANDLES: Duration = Duration::from_secs(20);
const TTL_META: Duration = Duration::from_secs(300);

/// How long a successful answer may be reused. None: never cached and never
/// shared (the `strategy_*` tools touch local files and `strategy_save`
/// writes; unknown tools are not guessed at).
///
/// - list, one market's live detail, a public address: 5 s (the fastest UI
///   refresh is 10 s, so this only merges near-simultaneous callers);
/// - candle-derived answers (sparklines, indicators, signals, replays): 20 s;
/// - symbol search: 5 min.
pub fn cache_ttl(tool: &str, arguments: &Value) -> Option<Duration> {
    match tool {
        "hl_markets" | "hl_address" => Some(TTL_LIVE),
        "hl_market" => {
            let candles_only = arguments
                .get("sections")
                .and_then(Value::as_array)
                .is_some_and(|s| s.len() == 1 && s[0] == "candles");
            Some(if candles_only { TTL_CANDLES } else { TTL_LIVE })
        }
        "hl_indicators" | "grid_signals" | "grid_simulate" => Some(TTL_CANDLES),
        "hl_search" => Some(TTL_META),
        _ => None,
    }
}

/// JSON with object keys sorted, so `{"a":1,"b":2}` and `{"b":2,"a":1}` are
/// one key (serde_json keeps insertion order in this crate).
fn canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                canonical_json(&map[key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical_json(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// Cache / single-flight key. The server spec (command, args and env) enters
/// only as a hash, so env values are never held in a key or logged; two
/// different servers never share answers.
fn call_key(spec: &ServerSpec, tool: &str, arguments: &Value) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    spec.command.hash(&mut hasher);
    spec.args.hash(&mut hasher);
    spec.env.hash(&mut hasher);
    let mut key = format!("{:016x}|{tool}|", hasher.finish());
    canonical_json(arguments, &mut key);
    key
}

struct CacheEntry {
    value: String,
    stored: Instant,
    expires: Instant,
}

/// Bounded in-memory answer cache. Nothing here ever reaches the disk.
struct Cache {
    entries: HashMap<String, CacheEntry>,
    bytes: usize,
    max_entries: usize,
    max_bytes: usize,
    max_entry_bytes: usize,
}

impl Cache {
    fn new(max_entries: usize, max_bytes: usize, max_entry_bytes: usize) -> Self {
        Cache {
            entries: HashMap::new(),
            bytes: 0,
            max_entries,
            max_bytes,
            max_entry_bytes,
        }
    }

    fn remove(&mut self, key: &str) {
        if let Some(old) = self.entries.remove(key) {
            self.bytes -= old.value.len();
        }
    }

    /// A live entry, or None (an expired one is dropped). Never serves an
    /// entry at or past its expiry.
    fn get(&mut self, key: &str, now: Instant) -> Option<String> {
        match self.entries.get(key) {
            Some(entry) if now < entry.expires => Some(entry.value.clone()),
            Some(_) => {
                self.remove(key);
                None
            }
            None => None,
        }
    }

    fn put(&mut self, key: String, value: String, ttl: Duration, now: Instant) {
        if ttl.is_zero() || value.len() > self.max_entry_bytes || value.len() > self.max_bytes {
            return;
        }
        self.remove(&key);
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| now >= e.expires)
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            self.remove(&k);
        }
        while self.entries.len() >= self.max_entries || self.bytes + value.len() > self.max_bytes {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.stored)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.remove(&oldest);
        }
        self.bytes += value.len();
        self.entries.insert(
            key,
            CacheEntry {
                value,
                stored: now,
                expires: now + ttl,
            },
        );
    }
}

/// One call in progress that identical callers wait on.
struct Flight {
    answer: Mutex<Option<Result<String, String>>>,
    done: Condvar,
}

impl Flight {
    fn new() -> Self {
        Flight {
            answer: Mutex::new(None),
            done: Condvar::new(),
        }
    }

    fn publish(&self, answer: Result<String, String>) {
        let mut slot = self.answer.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(answer);
        }
        self.done.notify_all();
    }

    fn wait(&self, deadline: Instant) -> Result<String, String> {
        let mut slot = self.answer.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(answer) = slot.as_ref() {
                return answer.clone();
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(timeout_error());
            }
            slot = self
                .done
                .wait_timeout(slot, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

/// Concurrency cap plus minimum spacing between spawns.
struct Gate {
    state: Mutex<GateState>,
    freed: Condvar,
    max_in_flight: usize,
    spacing: Duration,
}

struct GateState {
    in_flight: usize,
    next_start: Option<Instant>,
}

struct Permit<'a>(&'a Gate);

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        state.in_flight = state.in_flight.saturating_sub(1);
        self.0.freed.notify_all();
    }
}

impl Gate {
    fn new(max_in_flight: usize, spacing: Duration) -> Self {
        Gate {
            state: Mutex::new(GateState {
                in_flight: 0,
                next_start: None,
            }),
            freed: Condvar::new(),
            max_in_flight: max_in_flight.max(1),
            spacing,
        }
    }

    /// Wait for a slot and the spacing; None if that cannot happen by
    /// `deadline` (nothing is reserved then).
    fn acquire(&self, deadline: Instant) -> Option<Permit<'_>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.in_flight >= self.max_in_flight {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            state = self
                .freed
                .wait_timeout(state, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        let now = Instant::now();
        let start = state.next_start.map_or(now, |at| at.max(now));
        if start >= deadline {
            return None;
        }
        state.next_start = Some(start + self.spacing);
        state.in_flight += 1;
        drop(state);
        let permit = Permit(self);
        let wait = start.saturating_duration_since(Instant::now());
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
        Some(permit)
    }
}

/// Removes the flight from the table and wakes its waiters even if the
/// leader unwinds; a normal finish publishes the real answer first.
struct LeadGuard<'s> {
    flights: &'s Mutex<HashMap<String, Arc<Flight>>>,
    key: String,
    flight: Arc<Flight>,
}

impl Drop for LeadGuard<'_> {
    fn drop(&mut self) {
        self.flight.publish(Err(
            json!({"status": "unavailable", "error": "The markets call was interrupted"})
                .to_string(),
        ));
        let mut flights = self.flights.lock().unwrap_or_else(|e| e.into_inner());
        if flights
            .get(&self.key)
            .is_some_and(|f| Arc::ptr_eq(f, &self.flight))
        {
            flights.remove(&self.key);
        }
    }
}

/// How a call was answered, for `markets.call`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    Cache,
    Shared,
    Spawn,
    Paused,
}

impl Source {
    fn as_str(self) -> &'static str {
        match self {
            Source::Cache => "hit",
            Source::Shared => "shared",
            Source::Spawn => "miss",
            Source::Paused => "paused",
        }
    }
}

type TtlFn = fn(&str, &Value) -> Option<Duration>;

/// The front every call goes through. One global instance ([`plane`]); tests
/// build their own with their own breaker so they never pause each other.
pub(crate) struct Plane<'a> {
    cache: Mutex<Cache>,
    flights: Mutex<HashMap<String, Arc<Flight>>>,
    gate: Gate,
    breaker: &'a Cooldown,
    ttl: TtlFn,
}

fn plane() -> &'static Plane<'static> {
    static PLANE: OnceLock<Plane<'static>> = OnceLock::new();
    PLANE.get_or_init(|| Plane::new(&RATE_LIMIT, MAX_SPAWNS_IN_FLIGHT, SPAWN_SPACING, cache_ttl))
}

fn log_call(tool: &str, source: Source, ok: bool, wait: Duration, spawn: Duration) {
    // Cache hits can be frequent; keep the line count bounded.
    crate::app_log::log_limited(
        "markets.call",
        120,
        Duration::from_secs(60),
        crate::app_log::Level::Info,
        "markets.call",
        json!({
            "tool": tool,
            "cache": source.as_str(),
            "ok": ok,
            "wait_ms": crate::app_log::ms(wait),
            "spawn_ms": crate::app_log::ms(spawn),
        }),
    );
}

impl<'a> Plane<'a> {
    fn new(breaker: &'a Cooldown, max_in_flight: usize, spacing: Duration, ttl: TtlFn) -> Self {
        Plane {
            cache: Mutex::new(Cache::new(
                CACHE_MAX_ENTRIES,
                CACHE_MAX_BYTES,
                CACHE_MAX_ENTRY_BYTES,
            )),
            flights: Mutex::new(HashMap::new()),
            gate: Gate::new(max_in_flight, spacing),
            breaker,
            ttl,
        }
    }

    fn paused(&self, tool: &str) -> Option<String> {
        if !uses_network(tool) {
            return None;
        }
        self.breaker.remaining(Instant::now()).map(rate_limit_error)
    }

    /// Validate, then answer from the cache, an identical call in flight, or
    /// one new spawn behind the limiter and breaker.
    pub(crate) fn call(
        &self,
        spec: &ServerSpec,
        tool: &str,
        arguments: &Value,
        timeout: Duration,
        allowed: &[&str],
        configure: impl FnOnce(&mut Command),
    ) -> Result<String, String> {
        // The allowlist and enabled_tools always come first: a cached answer
        // from the alerts path can never reach a webview caller.
        validate_call_in(spec, tool, arguments, allowed)?;
        let started = Instant::now();
        let deadline = started + timeout;
        let ttl = (self.ttl)(tool, arguments);
        let key = ttl.map(|_| call_key(spec, tool, arguments));
        if let Some(key) = &key {
            let hit = self
                .cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(key, started);
            if let Some(value) = hit {
                log_call(tool, Source::Cache, true, Duration::ZERO, Duration::ZERO);
                return Ok(value);
            }
        }
        if let Some(error) = self.paused(tool) {
            log_call(tool, Source::Paused, false, Duration::ZERO, Duration::ZERO);
            return Err(error);
        }
        let Some(key) = key else {
            return self.lead(spec, tool, arguments, deadline, None, configure);
        };
        let (flight, leader) = {
            let mut flights = self.flights.lock().unwrap_or_else(|e| e.into_inner());
            match flights.get(&key) {
                Some(flight) => (flight.clone(), false),
                None => {
                    let flight = Arc::new(Flight::new());
                    flights.insert(key.clone(), flight.clone());
                    (flight, true)
                }
            }
        };
        if !leader {
            let answer = flight.wait(deadline);
            log_call(
                tool,
                Source::Shared,
                answer.is_ok(),
                started.elapsed(),
                Duration::ZERO,
            );
            return answer;
        }
        let guard = LeadGuard {
            flights: &self.flights,
            key: key.clone(),
            flight: flight.clone(),
        };
        let answer = self.lead(
            spec,
            tool,
            arguments,
            deadline,
            Some((key, ttl.unwrap_or_default())),
            configure,
        );
        flight.publish(answer.clone());
        drop(guard);
        answer
    }

    /// Spawn once behind the gate; cache a success, turn a 429 into the
    /// shared pause.
    fn lead(
        &self,
        spec: &ServerSpec,
        tool: &str,
        arguments: &Value,
        deadline: Instant,
        cache_as: Option<(String, Duration)>,
        configure: impl FnOnce(&mut Command),
    ) -> Result<String, String> {
        let queued = Instant::now();
        let Some(permit) = self.gate.acquire(deadline) else {
            log_call(tool, Source::Spawn, false, queued.elapsed(), Duration::ZERO);
            return Err(timeout_error());
        };
        let wait = queued.elapsed();
        // A 429 may have arrived while this call waited for its slot.
        if let Some(error) = self.paused(tool) {
            drop(permit);
            log_call(tool, Source::Paused, false, wait, Duration::ZERO);
            return Err(error);
        }
        let spawned = Instant::now();
        let left = deadline.saturating_duration_since(spawned);
        let result = spawn_call(spec, tool, arguments, left, configure);
        let spawn = spawned.elapsed();
        drop(permit);
        let result = match result {
            Err(error) if uses_network(tool) && is_rate_limited(&error) => {
                let pause = self
                    .breaker
                    .trip_at_least(Instant::now(), asked_wait(&error));
                crate::app_log::warn(
                    "markets.rate_limited",
                    json!({
                        "tool": tool,
                        "pause_s": pause.as_secs_f64().ceil() as u64,
                        "strikes": self.breaker.strikes(),
                    }),
                );
                Err(rate_limit_error(pause.as_secs_f64().ceil() as u64))
            }
            Ok(value) => {
                if uses_network(tool) {
                    self.breaker.note_success();
                }
                if let Some((key, ttl)) = cache_as {
                    self.cache.lock().unwrap_or_else(|e| e.into_inner()).put(
                        key,
                        value.clone(),
                        ttl,
                        Instant::now(),
                    );
                }
                Ok(value)
            }
            other => other,
        };
        log_call(tool, Source::Spawn, result.is_ok(), wait, spawn);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(entry: Value) -> Value {
        json!({"mcp_servers": {"ante-markets": entry}, "other": {"secret": "x"}})
    }

    #[test]
    fn reads_only_the_markets_entry() {
        let spec = server_spec(&settings(json!({
            "command": "node", "args": ["/srv/markets.mjs"], "env": {"ANTE_MARKETS_DATA_DIR": "/tmp/d"}
        })))
        .unwrap();
        assert_eq!(spec.command, "node");
        assert_eq!(spec.args, vec!["/srv/markets.mjs"]);
        assert_eq!(
            spec.env,
            vec![("ANTE_MARKETS_DATA_DIR".into(), "/tmp/d".into())]
        );
        assert_eq!(spec.enabled_tools, None);
    }

    #[test]
    fn missing_disabled_and_malformed_entries_are_not_configured() {
        let missing = status_from_settings_text(r#"{"mcp_servers":{"other":{"command":"x"}}}"#);
        assert!(!missing.configured && missing.reason.contains("not listed"));
        for entry in [
            json!({"command": "node", "disabled": true}),
            json!({"command": "node", "enabled": false}),
            json!({"command": ""}),
            json!({"command": "node", "args": "x"}),
            json!({"command": "node", "args": [1]}),
            json!({"command": "node", "env": {"1BAD": "x"}}),
            json!({"command": "node", "env": {"A": 1}}),
            json!("node"),
        ] {
            assert!(server_spec(&settings(entry.clone())).is_err(), "{entry}");
        }
        assert!(!status_from_settings_text("{nope").configured);
        // A commented settings file (Ante accepts JSONC) still configures it.
        let commented =
            "{\n  // mine\n  \"mcp_servers\": {\"ante-markets\": {\"command\": \"node\",}},\n}";
        assert!(
            status_from_settings_text(commented).configured,
            "{commented}"
        );
        assert!(
            status_from_settings_text(&settings(json!({"command": "node"})).to_string()).configured
        );
    }

    #[test]
    fn reasons_never_leak_env_values() {
        let text = settings(json!({"command": "", "env": {"TOKEN": "hunter2"}})).to_string();
        assert!(!status_from_settings_text(&text).reason.contains("hunter2"));
    }

    #[test]
    fn calls_are_limited_to_the_allowlist_and_enabled_tools() {
        let mut spec = server_spec(&settings(json!({"command": "node"}))).unwrap();
        for tool in TOOLS {
            assert!(validate_call(&spec, tool, &json!({})).is_ok(), "{tool}");
        }
        for tool in ["hl_address", "dashboard", "exchange", "", "../x"] {
            assert!(validate_call(&spec, tool, &json!({})).is_err(), "{tool}");
        }
        assert!(validate_call(&spec, "hl_markets", &json!([])).is_err());
        assert!(validate_call(&spec, "hl_markets", &json!({"x": "a".repeat(20_000)})).is_err());
        spec.enabled_tools = Some(vec!["hl_markets".into()]);
        assert!(validate_call(&spec, "hl_markets", &json!({})).is_ok());
        assert!(validate_call(&spec, "strategy_save", &json!({})).is_err());
    }

    #[test]
    fn search_and_indicators_are_allowlisted_read_only_tools() {
        let spec = server_spec(&settings(json!({"command": "node"}))).unwrap();
        for tool in ["hl_search", "hl_indicators"] {
            assert!(TOOLS.contains(&tool));
            assert!(
                validate_call(&spec, tool, &json!({"query": "tsla"})).is_ok(),
                "{tool}"
            );
            assert!(
                !ALERT_TOOLS.contains(&tool),
                "{tool} is for the Markets view only"
            );
        }
        let mut limited = spec;
        limited.enabled_tools = Some(vec!["hl_markets".into()]);
        assert!(validate_call(&limited, "hl_search", &json!({})).is_err());
    }

    #[test]
    fn a_429_pauses_calls_with_a_plain_reason() {
        use std::time::Instant;
        assert!(is_rate_limited(
            "{\"status\":\"unavailable\",\"error\":\"Hyperliquid answered HTTP 429\"}"
        ));
        assert!(is_rate_limited(
            "No live data for xyz:TSLA: Hyperliquid answered HTTP 429"
        ));
        assert!(!is_rate_limited("Hyperliquid answered HTTP 500"));
        // Only Hyperliquid's own 429 counts.
        assert!(!is_rate_limited("proxy.example answered HTTP 429"));
        assert!(!is_rate_limited("grid step 4290 of HTTP 429-lines"));
        // The pause text is recognised separately, and is not itself a fresh 429.
        assert!(is_rate_limit_pause(&rate_limit_error(3)));
        assert!(!is_rate_limited(&rate_limit_error(3)));
        // Local-only tools never wait on the pause.
        for tool in ["strategy_save", "strategy_list", "strategy_get"] {
            assert!(!uses_network(tool), "{tool}");
        }
        for tool in TOOLS.iter().filter(|t| !t.starts_with("strategy_")) {
            assert!(uses_network(tool), "{tool}");
        }
        assert!(uses_network("hl_address"));
        let cooldown = Cooldown::new();
        let now = Instant::now();
        assert_eq!(cooldown.remaining(now), None);
        cooldown.trip(now);
        assert_eq!(cooldown.remaining(now), Some(20));
        assert_eq!(cooldown.remaining(now + Duration::from_secs(5)), Some(15));
        assert_eq!(cooldown.remaining(now + Duration::from_secs(21)), None);
        assert_eq!(cooldown.remaining(now), None, "an expired pause is cleared");
        let text = rate_limit_error(7);
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["status"], "unavailable");
        let message = parsed["error"].as_str().unwrap();
        assert!(message.contains("HTTP 429") && message.contains("7 s"));
        // The frontend shows the `error` text, not the JSON.
        assert!(!message.contains('{'));
    }

    #[test]
    fn hl_address_is_only_in_the_alerts_allowlist() {
        let spec = server_spec(&settings(json!({"command": "node"}))).unwrap();
        let args = json!({"address": "0x0000000000000000000000000000000000000001"});
        assert!(validate_call(&spec, "hl_address", &args).is_err());
        assert!(validate_call_in(&spec, "hl_address", &args, &ALERT_TOOLS).is_ok());
        for tool in ["strategy_save", "grid_simulate", "dashboard"] {
            assert!(
                validate_call_in(&spec, tool, &json!({}), &ALERT_TOOLS).is_err(),
                "{tool}"
            );
        }
        // enabled_tools still applies to the alerts path.
        let mut limited = spec;
        limited.enabled_tools = Some(vec!["hl_markets".into()]);
        assert!(validate_call_in(&limited, "hl_address", &args, &ALERT_TOOLS).is_err());
    }

    #[test]
    fn script_has_handshake_then_one_call() {
        let script = request_script("hl_markets", &json!({"limit": 5}));
        let lines: Vec<Value> = script
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["method"], "initialize");
        assert_eq!(lines[1]["method"], "notifications/initialized");
        assert!(lines[1].get("id").is_none());
        assert_eq!(lines[2]["params"]["name"], "hl_markets");
        assert_eq!(lines[2]["params"]["arguments"]["limit"], 5);
    }

    #[test]
    fn output_parsing_separates_data_from_errors() {
        let ok = r#"{"jsonrpc":"2.0","id":1,"result":{}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"a\":1}"}]}}"#;
        assert_eq!(parse_output(ok).unwrap(), "{\"a\":1}");
        let tool_error = r#"{"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"{\"status\":\"unavailable\",\"error\":\"down\"}"}]}}"#;
        assert!(parse_output(tool_error).unwrap_err().contains("down"));
        let rpc_error =
            r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Unknown tool"}}"#;
        assert!(parse_output(rpc_error)
            .unwrap_err()
            .contains("Unknown tool"));
        assert!(parse_output("garbage\n")
            .unwrap_err()
            .contains("did not answer"));
        assert!(parse_output("").is_err());
    }

    /// Spawns a throwaway shell "server" so the process plumbing is covered
    /// without the real MCP server or any network.
    #[cfg(unix)]
    #[test]
    fn run_call_exchanges_with_a_child_and_times_out() {
        let answer = r#"printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"pong"}]}}'; cat >/dev/null"#;
        let spec = ServerSpec {
            command: "sh".into(),
            args: vec!["-c".into(), answer.into()],
            env: vec![],
            enabled_tools: None,
        };
        let out = run_call(
            &spec,
            "strategy_list",
            &json!({}),
            Duration::from_secs(5),
            |_| {},
        );
        assert_eq!(out.unwrap(), "pong");

        // A server that answers but keeps running must not cost the full timeout.
        let lingering = ServerSpec {
            command: "sh".into(),
            args: vec!["-c".into(), format!("{answer}; sleep 30")],
            env: vec![],
            enabled_tools: None,
        };
        let started = std::time::Instant::now();
        let out = run_call(
            &lingering,
            "strategy_list",
            &json!({}),
            Duration::from_secs(10),
            |_| {},
        );
        assert_eq!(out.unwrap(), "pong");
        assert!(started.elapsed() < Duration::from_secs(5));

        let hang = ServerSpec {
            command: "sh".into(),
            args: vec!["-c".into(), "sleep 30".into()],
            env: vec![],
            enabled_tools: None,
        };
        let err = run_call(
            &hang,
            "strategy_list",
            &json!({}),
            Duration::from_millis(300),
            |_| {},
        )
        .unwrap_err();
        assert!(err.contains("in time"));

        let missing = ServerSpec {
            command: "/nonexistent/ante-markets-test".into(),
            args: vec![],
            env: vec![],
            enabled_tools: None,
        };
        assert!(run_call(
            &missing,
            "strategy_list",
            &json!({}),
            Duration::from_secs(1),
            |_| {}
        )
        .unwrap_err()
        .contains("Could not start"));
    }

    // ---- data plane (L1) -------------------------------------------------

    use std::sync::atomic::{AtomicUsize, Ordering};

    fn counter_file() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ante-markets-plane-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("spawns")
    }

    fn spawns(counter: &std::path::Path) -> usize {
        std::fs::read_to_string(counter)
            .map(|t| t.lines().count())
            .unwrap_or(0)
    }

    const PONG: &str =
        r#"{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"pong"}]}}"#;
    const LIMITED: &str = r#"{"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"Hyperliquid answered HTTP 429"}]}}"#;
    const DOWN: &str = r#"{"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"Hyperliquid answered HTTP 500"}]}}"#;

    /// A fake server that records each start in `counter`, waits `delay`, then
    /// prints `first` on its first start and `later` afterwards.
    fn fake_server(counter: &std::path::Path, delay: &str, first: &str, later: &str) -> ServerSpec {
        let script = format!(
            "n=$(cat \"$SPAWNS\" 2>/dev/null | wc -l | tr -d ' '); echo x >> \"$SPAWNS\"; sleep {delay}; \
             if [ \"$n\" -eq 0 ]; then printf '%s\\n' '{first}'; else printf '%s\\n' '{later}'; fi; cat >/dev/null"
        );
        ServerSpec {
            command: "sh".into(),
            args: vec!["-c".into(), script],
            env: vec![("SPAWNS".into(), counter.to_string_lossy().into_owned())],
            enabled_tools: None,
        }
    }

    fn share_only(_: &str, _: &Value) -> Option<Duration> {
        Some(Duration::ZERO)
    }

    fn short_ttl(_: &str, _: &Value) -> Option<Duration> {
        Some(Duration::from_millis(300))
    }

    #[cfg(unix)]
    #[test]
    fn twenty_concurrent_identical_calls_spawn_once() {
        // Through the real entry point and the global plane.
        let counter = counter_file();
        let spec = fake_server(&counter, "0.4", PONG, PONG);
        let barrier = std::sync::Barrier::new(20);
        let answers: Vec<Result<String, String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..20)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        run_call(
                            &spec,
                            "hl_markets",
                            &json!({"limit": 5}),
                            Duration::from_secs(10),
                            |_| {},
                        )
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert!(
            answers.iter().all(|a| a.as_deref() == Ok("pong")),
            "{answers:?}"
        );
        assert_eq!(spawns(&counter), 1);

        // Single-flight alone (no cache): a local plane whose answers expire at once.
        let counter = counter_file();
        let spec = fake_server(&counter, "0.4", PONG, PONG);
        let breaker = Cooldown::new();
        let plane = Plane::new(&breaker, 4, Duration::ZERO, share_only);
        let barrier = std::sync::Barrier::new(20);
        let ok = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..20 {
                scope.spawn(|| {
                    barrier.wait();
                    let a = plane.call(
                        &spec,
                        "hl_market",
                        &json!({"coin": "BTC"}),
                        Duration::from_secs(10),
                        &TOOLS,
                        |_| {},
                    );
                    if a.as_deref() == Ok("pong") {
                        ok.fetch_add(1, Ordering::SeqCst);
                    }
                });
            }
        });
        assert_eq!(ok.load(Ordering::SeqCst), 20);
        assert_eq!(spawns(&counter), 1);
        // Nothing was kept: the next call spawns again.
        plane
            .call(
                &spec,
                "hl_market",
                &json!({"coin": "BTC"}),
                Duration::from_secs(10),
                &TOOLS,
                |_| {},
            )
            .unwrap();
        assert_eq!(spawns(&counter), 2);
        assert!(plane.flights.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_429_blocks_every_network_spawn_for_the_pause_then_recovers() {
        let counter = counter_file();
        let spec = fake_server(&counter, "0", LIMITED, PONG);
        let breaker = Cooldown::with_base(Duration::from_millis(400));
        let plane = Plane::new(&breaker, 4, Duration::ZERO, cache_ttl);
        let call = |tool: &str, args: Value| {
            plane.call(&spec, tool, &args, Duration::from_secs(5), &TOOLS, |_| {})
        };
        let first = call("hl_markets", json!({})).unwrap_err();
        assert!(
            is_rate_limit_pause(&first) && !is_rate_limited(&first),
            "{first}"
        );
        assert_eq!(spawns(&counter), 1);
        let started = Instant::now();
        for tool in [
            "hl_markets",
            "hl_market",
            "hl_search",
            "hl_indicators",
            "grid_signals",
            "grid_simulate",
        ] {
            let err = call(tool, json!({"coin": "ETH"})).unwrap_err();
            assert!(is_rate_limit_pause(&err), "{tool}: {err}");
        }
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "no caller waits on the pause"
        );
        assert_eq!(spawns(&counter), 1, "nothing spawns while paused");
        // Local strategy files are not Hyperliquid: they still work.
        assert_eq!(call("strategy_list", json!({})).unwrap(), "pong");
        assert_eq!(spawns(&counter), 2);
        std::thread::sleep(Duration::from_millis(450));
        assert_eq!(call("hl_markets", json!({})).unwrap(), "pong");
        assert_eq!(spawns(&counter), 3);
        assert_eq!(breaker.strikes(), 0, "a success resets the escalation");
    }

    #[cfg(unix)]
    #[test]
    fn cached_answers_expire_and_errors_are_never_cached() {
        let counter = counter_file();
        let spec = fake_server(&counter, "0", PONG, PONG);
        let breaker = Cooldown::new();
        let plane = Plane::new(&breaker, 4, Duration::ZERO, short_ttl);
        let call = |args: Value| {
            plane.call(
                &spec,
                "hl_markets",
                &args,
                Duration::from_secs(5),
                &TOOLS,
                |_| {},
            )
        };
        assert_eq!(call(json!({"a": 1, "b": 2})).unwrap(), "pong");
        // Same arguments in another key order: one cache entry.
        assert_eq!(call(json!({"b": 2, "a": 1})).unwrap(), "pong");
        assert_eq!(spawns(&counter), 1);
        assert_eq!(call(json!({"a": 1, "b": 3})).unwrap(), "pong");
        assert_eq!(spawns(&counter), 2);
        std::thread::sleep(Duration::from_millis(350));
        assert_eq!(call(json!({"a": 1, "b": 2})).unwrap(), "pong");
        assert_eq!(spawns(&counter), 3, "never served past its TTL");

        let failing = counter_file();
        let down = fake_server(&failing, "0", DOWN, DOWN);
        for _ in 0..3 {
            let err = plane
                .call(
                    &down,
                    "hl_markets",
                    &json!({}),
                    Duration::from_secs(5),
                    &TOOLS,
                    |_| {},
                )
                .unwrap_err();
            assert!(
                err.contains("HTTP 500") && !is_rate_limit_pause(&err),
                "{err}"
            );
        }
        assert_eq!(spawns(&failing), 3);
        assert_eq!(
            breaker.remaining(Instant::now()),
            None,
            "a 500 does not pause"
        );

        // strategy_* is never cached or shared (strategy_save writes).
        let local = counter_file();
        let spec = fake_server(&local, "0", PONG, PONG);
        let plane = Plane::new(&breaker, 4, Duration::ZERO, cache_ttl);
        for _ in 0..2 {
            plane
                .call(
                    &spec,
                    "strategy_list",
                    &json!({}),
                    Duration::from_secs(5),
                    &TOOLS,
                    |_| {},
                )
                .unwrap();
        }
        assert_eq!(spawns(&local), 2);
    }

    #[cfg(unix)]
    #[test]
    fn the_allowlist_is_checked_before_the_cache() {
        let counter = counter_file();
        let spec = fake_server(&counter, "0", PONG, PONG);
        let breaker = Cooldown::new();
        let plane = Plane::new(&breaker, 4, Duration::ZERO, cache_ttl);
        let args = json!({"address": "0x0000000000000000000000000000000000000001"});
        // The alerts engine caches hl_address...
        assert_eq!(
            plane
                .call(
                    &spec,
                    "hl_address",
                    &args,
                    Duration::from_secs(5),
                    &ALERT_TOOLS,
                    |_| {}
                )
                .unwrap(),
            "pong"
        );
        // ...and the webview's allowlist still refuses it, cached or not.
        let err = plane
            .call(
                &spec,
                "hl_address",
                &args,
                Duration::from_secs(5),
                &TOOLS,
                |_| {},
            )
            .unwrap_err();
        assert!(err.contains("not available"), "{err}");
        let mut limited = fake_server(&counter, "0", PONG, PONG);
        limited.enabled_tools = Some(vec!["hl_markets".into()]);
        assert!(plane
            .call(
                &limited,
                "hl_address",
                &args,
                Duration::from_secs(5),
                &ALERT_TOOLS,
                |_| {}
            )
            .is_err());
        assert_eq!(spawns(&counter), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_waiting_caller_keeps_its_own_timeout() {
        let counter = counter_file();
        let spec = fake_server(&counter, "1", PONG, PONG);
        let breaker = Cooldown::new();
        let plane = Plane::new(&breaker, 4, Duration::ZERO, cache_ttl);
        std::thread::scope(|scope| {
            let leader = scope.spawn(|| {
                plane.call(
                    &spec,
                    "hl_markets",
                    &json!({}),
                    Duration::from_secs(5),
                    &TOOLS,
                    |_| {},
                )
            });
            std::thread::sleep(Duration::from_millis(150));
            let started = Instant::now();
            let err = plane
                .call(
                    &spec,
                    "hl_markets",
                    &json!({}),
                    Duration::from_millis(200),
                    &TOOLS,
                    |_| {},
                )
                .unwrap_err();
            assert!(err.contains("in time"), "{err}");
            assert!(started.elapsed() < Duration::from_millis(700));
            assert_eq!(leader.join().unwrap().unwrap(), "pong");
        });
        assert_eq!(spawns(&counter), 1);
    }

    #[test]
    fn the_gate_caps_concurrency_and_spaces_spawns() {
        let gate = Gate::new(2, Duration::ZERO);
        let running = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let _permit = gate
                        .acquire(Instant::now() + Duration::from_secs(5))
                        .unwrap();
                    let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(60));
                    running.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        assert_eq!(peak.load(Ordering::SeqCst), 2);

        let spaced = Gate::new(8, Duration::from_millis(100));
        let started = Instant::now();
        for _ in 0..3 {
            drop(spaced.acquire(started + Duration::from_secs(5)).unwrap());
        }
        assert!(
            started.elapsed() >= Duration::from_millis(200),
            "{:?}",
            started.elapsed()
        );
        // A slot that cannot start before the deadline is not taken.
        assert!(spaced
            .acquire(Instant::now() + Duration::from_millis(10))
            .is_none());
        let full = Gate::new(1, Duration::ZERO);
        let _held = full
            .acquire(Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert!(full
            .acquire(Instant::now() + Duration::from_millis(50))
            .is_none());
    }

    #[test]
    fn the_cache_is_bounded_and_never_serves_past_expiry() {
        let t0 = Instant::now();
        let mut cache = Cache::new(3, 100, 40);
        cache.put("a".into(), "1".repeat(10), Duration::from_secs(5), t0);
        assert_eq!(
            cache.get("a", t0 + Duration::from_millis(4999)).as_deref(),
            Some("1111111111")
        );
        assert_eq!(cache.get("a", t0 + Duration::from_secs(5)), None);
        assert!(cache.entries.is_empty() && cache.bytes == 0);
        for (i, key) in ["a", "b", "c", "d"].iter().enumerate() {
            cache.put(
                (*key).into(),
                "x".repeat(10),
                Duration::from_secs(60),
                t0 + Duration::from_millis(i as u64),
            );
        }
        assert_eq!(cache.entries.len(), 3);
        assert!(cache.get("a", t0).is_none(), "the oldest went first");
        cache.put("big".into(), "y".repeat(41), Duration::from_secs(60), t0);
        assert!(cache.get("big", t0).is_none(), "over the per-entry cap");
        for key in ["e", "f", "g"] {
            cache.put(
                key.into(),
                "z".repeat(40),
                Duration::from_secs(60),
                t0 + Duration::from_millis(10),
            );
        }
        assert!(cache.bytes <= 100, "{}", cache.bytes);
        assert_eq!(
            cache.bytes,
            cache.entries.values().map(|e| e.value.len()).sum::<usize>()
        );
        cache.put("zero".into(), "v".into(), Duration::ZERO, t0);
        assert!(cache.get("zero", t0).is_none());
    }

    #[test]
    fn keys_ignore_key_order_and_never_hold_env_values() {
        let spec = |env: &str| ServerSpec {
            command: "node".into(),
            args: vec!["/srv/m.mjs".into()],
            env: vec![("TOKEN".into(), env.into())],
            enabled_tools: None,
        };
        let a = call_key(
            &spec("hunter2"),
            "hl_market",
            &json!({"coin": "BTC", "sections": ["stats"], "n": {"y": 1, "x": 2}}),
        );
        let b = call_key(
            &spec("hunter2"),
            "hl_market",
            &json!({"n": {"x": 2, "y": 1}, "sections": ["stats"], "coin": "BTC"}),
        );
        assert_eq!(a, b);
        assert!(!a.contains("hunter2") && !a.contains("/srv"));
        assert_ne!(
            a,
            call_key(
                &spec("other"),
                "hl_market",
                &json!({"coin": "BTC", "sections": ["stats"], "n": {"y": 1, "x": 2}})
            )
        );
        assert_ne!(
            a,
            call_key(
                &spec("hunter2"),
                "hl_markets",
                &json!({"coin": "BTC", "sections": ["stats"], "n": {"y": 1, "x": 2}})
            )
        );
        // Array order is meaning, not formatting.
        assert_ne!(
            call_key(&spec("k"), "hl_markets", &json!({"coins": ["A", "B"]})),
            call_key(&spec("k"), "hl_markets", &json!({"coins": ["B", "A"]}))
        );
    }

    #[test]
    fn ttls_follow_the_kind_of_data() {
        assert_eq!(
            cache_ttl("hl_markets", &json!({})),
            Some(Duration::from_secs(5))
        );
        assert_eq!(
            cache_ttl("hl_market", &json!({"sections": ["stats", "book"]})),
            Some(Duration::from_secs(5))
        );
        assert_eq!(
            cache_ttl("hl_market", &json!({})),
            Some(Duration::from_secs(5))
        );
        assert_eq!(
            cache_ttl("hl_market", &json!({"sections": ["candles"]})),
            Some(Duration::from_secs(20))
        );
        assert_eq!(
            cache_ttl("hl_indicators", &json!({})),
            Some(Duration::from_secs(20))
        );
        assert_eq!(
            cache_ttl("hl_search", &json!({})),
            Some(Duration::from_secs(300))
        );
        assert_eq!(
            cache_ttl("hl_address", &json!({})),
            Some(Duration::from_secs(5))
        );
        for tool in [
            "strategy_save",
            "strategy_list",
            "strategy_get",
            "dashboard",
            "",
        ] {
            assert_eq!(cache_ttl(tool, &json!({})), None, "{tool}");
        }
    }

    #[test]
    fn repeated_429s_lengthen_the_pause_and_a_success_resets_it() {
        let t0 = Instant::now();
        let s = Duration::from_secs;
        let breaker = Cooldown::new();
        assert_eq!(breaker.trip_at_least(t0, None), s(20));
        // Another caller seeing the same 429 mid-pause is not a new strike.
        assert_eq!(breaker.trip_at_least(t0 + s(5), None), s(15));
        assert_eq!(breaker.strikes(), 1);
        // Limited again right after the pause: 40, 80, 160, then capped.
        assert_eq!(breaker.trip_at_least(t0 + s(30), None), s(40));
        assert_eq!(breaker.trip_at_least(t0 + s(80), None), s(80));
        assert_eq!(breaker.trip_at_least(t0 + s(170), None), s(160));
        assert_eq!(breaker.trip_at_least(t0 + s(340), None), s(160));
        assert_eq!(breaker.remaining(t0 + s(340)), Some(160));
        breaker.note_success();
        assert_eq!(breaker.trip_at_least(t0 + s(600), None), s(20));
        // Long after the last pause ended, a 429 starts over at 20 s.
        assert_eq!(breaker.trip_at_least(t0 + s(1000), None), s(20));
        // Retry-After wins when longer, capped at 5 minutes.
        let asked = Cooldown::new();
        assert_eq!(asked.trip_at_least(t0, Some(s(90))), s(90));
        assert_eq!(asked.trip_at_least(t0 + s(1), Some(s(1000))), s(300));
        assert_eq!(
            asked_wait("Hyperliquid answered HTTP 429 (asked to wait 30 s)"),
            Some(s(30))
        );
        assert_eq!(
            asked_wait("No live data for BTC: Hyperliquid answered HTTP 429 (still rate limited after 1 retry) (asked to wait 7 s)"),
            Some(s(7))
        );
        assert_eq!(asked_wait("Hyperliquid answered HTTP 429"), None);
        assert_eq!(asked_wait("asked to wait soon"), None);
    }
}
