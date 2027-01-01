//! Tauri commands for the Markets view. The logic lives in `markets_bridge`
//! (pure, separately tested); this file only resolves Ante's settings path and
//! applies the GUI PATH so `node` resolves from a Finder launch.

use crate::markets_bridge as bridge;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Simulations fetch candles and funding before replaying, so allow longer
/// than a list refresh.
const CALL_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketsStatus {
    pub(crate) configured: bool,
    pub(crate) reason: String,
}

pub(crate) fn settings_path() -> Result<PathBuf, String> {
    if let Some(home) = std::env::var_os("ANTE_HOME") {
        if !home.is_empty() {
            return Ok(PathBuf::from(home).join("settings.json"));
        }
    }
    let home = crate::dirs_home().ok_or("Could not determine the home directory")?;
    Ok(PathBuf::from(home).join(".ante").join("settings.json"))
}

/// Whether `ante-markets` is configured in Ante's settings. No secrets leave.
#[tauri::command(async)]
pub fn markets_status() -> MarketsStatus {
    let status = match settings_path() {
        Ok(path) => bridge::status_from_path(&path),
        Err(reason) => bridge::Status {
            configured: false,
            reason,
        },
    };
    MarketsStatus {
        configured: status.configured,
        reason: status.reason,
    }
}

/// The process-wide pause after Hyperliquid answers HTTP 429. It is the data
/// plane's breaker ([`bridge::RATE_LIMIT`]), so the view, the menu bar and the
/// alerts engine (which also reads and trips it by this name) share one pause.
pub(crate) use bridge::RATE_LIMIT as COOLDOWN;

/// One `ante-markets` call through the allow-list. The bridge's data plane
/// (cache, single-flight, limiter, 429 breaker) sits behind `run_call`; this
/// only resolves the server entry. During a pause, network tools fail at once
/// with the reason, before even reading the settings file.
fn run(tool: &str, arguments: &Value, timeout: Duration) -> Result<String, String> {
    // The pause is for Hyperliquid; strategy_* tools only read and write local files.
    if bridge::uses_network(tool) {
        if let Some(left) = COOLDOWN.remaining(std::time::Instant::now()) {
            return Err(bridge::rate_limit_error(left));
        }
    }
    let text = bridge::read_settings_text(&settings_path()?)?;
    let settings: Value = crate::mcp::parse_json_or_jsonc(&text)
        .ok_or("Ante's settings file is not valid JSON")?;
    let spec = bridge::server_spec(&settings)?;
    bridge::run_call(&spec, tool, arguments, timeout, |command| {
        crate::harness::apply_gui_env(command)
    })
}

/// Call one allow-listed `ante-markets` tool and return its JSON text.
#[tauri::command(async)]
pub fn markets_call(tool: String, arguments: Value) -> Result<String, String> {
    run(&tool, &arguments, CALL_TIMEOUT)
}

// ---------------------------------------------------------------------------
// H-1: the bundled ante-markets server (Settings › Markets)
// ---------------------------------------------------------------------------

/// The server's entry point inside `markets-mcp/` (the app's resources in a
/// packaged build, `apps/markets-mcp` in the repo for debug builds).
const BUNDLED_BIN: &str = "bin/ante-markets.mjs";

/// Absolute path of the bundled `ante-markets.mjs`. Debug builds prefer the
/// repo copy (what `tauri dev` runs against); packaged builds use
/// `Resources/markets-mcp/` (see `bundle.resources` in tauri.conf.json).
pub(crate) fn bundled_server_bin(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    // S2: the Markets extension's own runtime comes first.
    if let Some(path) = extension_server_bin(app) {
        return Some(path);
    }
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("markets-mcp").join(BUNDLED_BIN));
    // An installed .app (debug builds are installed too) must point at its own
    // bundled copy, never at the source checkout it was built from.
    let in_app_bundle = std::env::current_exe()
        .ok()
        .is_some_and(|exe| exe.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app")));
    if in_app_bundle {
        if let Some(path) = resource.as_ref().filter(|p| p.is_file()) {
            return Some(path.clone());
        }
    }
    if cfg!(debug_assertions) {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../markets-mcp")
            .join(BUNDLED_BIN);
        if repo.is_file() {
            return Some(std::fs::canonicalize(&repo).unwrap_or(repo));
        }
    }
    resource
}

/// `<app data>/extensions/markets/runtime/markets-mcp/bin/ante-markets.mjs`
/// when the Markets extension is installed.
pub(crate) fn extension_server_bin(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    let data = app.path().app_data_dir().ok()?;
    extension_server_bin_under(&data)
}

pub(crate) fn extension_server_bin_under(app_data: &Path) -> Option<PathBuf> {
    let xp = crate::plugins::extensions::ExtPaths::under(app_data);
    let bin = xp.runtime(MARKETS_EXTENSION).join("markets-mcp").join(BUNDLED_BIN);
    bin.is_file().then_some(bin)
}

/// The extension id that carries Markets (`markets-mcp` runtime + the gate).
pub(crate) const MARKETS_EXTENSION: &str = "markets";

/// Whether the base UI shows Markets and its background work may run: the
/// Markets extension is installed and active, or this build still ships
/// `Resources/markets-mcp` (older bundled builds; debug builds read the repo).
pub(crate) fn feature_available(app: &tauri::AppHandle) -> bool {
    use tauri::Manager;
    let Ok(data) = app.path().app_data_dir() else { return false };
    let xp = crate::plugins::extensions::ExtPaths::under(&data);
    if crate::plugins::extensions::extension_active(&xp, MARKETS_EXTENSION) {
        return true;
    }
    let shipped = app
        .path()
        .resource_dir()
        .ok()
        .is_some_and(|dir| dir.join("markets-mcp").join(BUNDLED_BIN).is_file());
    shipped || (cfg!(debug_assertions) && Path::new(env!("CARGO_MANIFEST_DIR")).join("../../markets-mcp").join(BUNDLED_BIN).is_file())
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketsFeature {
    pub available: bool,
    /// The Markets extension specifically (not a legacy bundled copy).
    pub extension_installed: bool,
}

/// The base UI's gate for the Markets view, rail entry and menu items.
#[tauri::command(async)]
pub fn markets_feature(app: tauri::AppHandle) -> MarketsFeature {
    MarketsFeature { available: feature_available(&app), extension_installed: extension_server_bin(&app).is_some() }
}

/// What Settings › Markets shows. Never contains env values.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketsServerReport {
    /// Ante's user settings file.
    settings_path: String,
    /// Same answer as `markets_status` (the Markets view gate).
    configured: bool,
    reason: String,
    /// `mcp_servers["ante-markets"]` exists at all.
    entry: bool,
    command: Option<String>,
    /// The script the entry runs, when it names one.
    server_path: Option<String>,
    server_file_exists: Option<bool>,
    uses_bundled: bool,
    bundled_path: Option<String>,
    bundled_exists: bool,
    /// The Node that runs the server: the app's bundled Node (system `node`
    /// only in builds without one).
    node_path: Option<String>,
    /// settings.json has comments: "Use bundled" shows a snippet instead.
    has_comments: bool,
}

/// The script an entry runs: the first path-like argument, else a path-like
/// command (a server started directly, not through `node`).
fn entry_script(command: &str, args: &[String]) -> Option<String> {
    let path_like = |value: &str| {
        !value.starts_with('-') && (value.contains('/') || value.contains('\\'))
    };
    args.iter()
        .find(|arg| path_like(arg))
        .cloned()
        .or_else(|| {
            let name = Path::new(command)
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or_default();
            (path_like(command) && !name.eq_ignore_ascii_case("node")).then(|| command.to_owned())
        })
}

fn same_file(a: &Path, b: &Path) -> bool {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    canon(a) == canon(b)
}

/// Pure report from the settings file contents (or the reason it is
/// unreadable), the bundled script and the resolved `node`.
pub(crate) fn server_report(
    settings_path: &Path,
    settings_text: Result<String, String>,
    bundled: Option<&Path>,
    node: Option<&Path>,
) -> MarketsServerReport {
    let mut report = MarketsServerReport {
        settings_path: settings_path.to_string_lossy().into_owned(),
        configured: false,
        reason: String::new(),
        entry: false,
        command: None,
        server_path: None,
        server_file_exists: None,
        uses_bundled: false,
        bundled_path: bundled.map(|p| p.to_string_lossy().into_owned()),
        bundled_exists: bundled.is_some_and(Path::is_file),
        node_path: node.map(|p| p.to_string_lossy().into_owned()),
        has_comments: false,
    };
    let text = match settings_text {
        Ok(text) => text,
        Err(reason) => {
            report.reason = reason;
            return report;
        }
    };
    let status = bridge::status_from_settings_text(&text);
    report.configured = status.configured;
    report.reason = status.reason;
    report.has_comments = crate::mcp::has_jsonc_syntax(&text);
    let Some(entry) = crate::mcp::parse_json_or_jsonc(&text)
        .and_then(|root| root.get("mcp_servers")?.get(bridge::SERVER_NAME).cloned())
    else {
        return report;
    };
    report.entry = true;
    let command = entry.get("command").and_then(Value::as_str).map(str::to_owned);
    let args: Vec<String> = entry
        .get("args")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    if let Some(script) = command.as_deref().and_then(|c| entry_script(c, &args)) {
        let path = Path::new(&script);
        report.server_file_exists = Some(path.is_file());
        report.uses_bundled = bundled.is_some_and(|b| same_file(path, b));
        report.server_path = Some(script);
    }
    report.command = command;
    if report.configured && report.server_file_exists == Some(false) {
        // Configured on paper, but the script is gone (e.g. a removed worktree).
        report.reason = "server file missing".into();
    }
    report
}

/// The `mcp_servers["ante-markets"]` command/args for the bundled server.
pub(crate) fn bundled_entry(bin: &Path, node: Option<&Path>) -> Value {
    let command = node
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "node".into());
    serde_json::json!({"command": command, "args": [bin.to_string_lossy()]})
}

/// Register or repoint `ante-markets` in `settings` at the bundled script.
/// Only `command`/`args` of an existing entry change (env, enabled_tools and
/// every other key stay); a settings file with comments is never rewritten.
pub(crate) fn use_bundled_at(
    settings: &Path,
    bin: &Path,
    node: Option<&Path>,
) -> Result<crate::mcp::AppToolsSync, String> {
    if !bin.is_file() {
        return Err(format!(
            "The bundled ante-markets server was not found at {}",
            bin.display()
        ));
    }
    crate::mcp::set_stdio_server(settings, bridge::SERVER_NAME, bundled_entry(bin, node))
}

/// Settings › Markets status.
#[tauri::command(async)]
pub fn markets_server_report(app: tauri::AppHandle) -> Result<MarketsServerReport, String> {
    let path = settings_path()?;
    let text = bridge::read_settings_text(&path);
    let bundled = bundled_server_bin(&app);
    // S2: the Node bundled with the app, not whatever `node` is on PATH.
    let node = crate::plugins::runtime_node();
    Ok(server_report(&path, text, bundled.as_deref(), node.as_deref()))
}

/// "Use bundled ante-markets": only ever on this explicit click, never at launch.
#[tauri::command(async)]
pub fn markets_use_bundled(app: tauri::AppHandle) -> Result<crate::mcp::AppToolsSync, String> {
    let bin = bundled_server_bin(&app).ok_or("The app's resources folder was not found")?;
    // S2: the Node bundled with the app, not whatever `node` is on PATH.
    let node = crate::plugins::runtime_node();
    use_bundled_at(&settings_path()?, &bin, node.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A temp Ante home holding `settings.json` and a fake bundled server.
    fn temp_home(settings: Option<&str>) -> (PathBuf, PathBuf, PathBuf) {
        let home = std::env::temp_dir().join(format!("ante-markets-{}", uuid::Uuid::new_v4()));
        let bin = home.join("Resources/markets-mcp/bin/ante-markets.mjs");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, "// server").unwrap();
        let path = home.join("settings.json");
        if let Some(text) = settings {
            std::fs::write(&path, text).unwrap();
        }
        (home, path, bin)
    }

    fn report_for(path: &Path, bin: &Path) -> MarketsServerReport {
        server_report(
            path,
            bridge::read_settings_text(path),
            Some(bin),
            Some(Path::new("/opt/homebrew/bin/node")),
        )
    }

    #[test]
    fn fresh_install_registers_the_bundled_server_in_one_step() {
        let (home, path, bin) = temp_home(None);
        let before = report_for(&path, &bin);
        assert!(!before.configured && !before.entry && before.bundled_exists);
        let node = Path::new("/opt/homebrew/bin/node");
        assert_eq!(use_bundled_at(&path, &bin, Some(node)).unwrap().status, "changed");
        let after = report_for(&path, &bin);
        assert!(after.configured, "{}", after.reason);
        assert!(after.uses_bundled && after.server_file_exists == Some(true));
        assert_eq!(after.command.as_deref(), Some("/opt/homebrew/bin/node"));
        // The Markets view gate passes on the same file.
        assert!(bridge::status_from_path(&path).configured);
        assert_eq!(use_bundled_at(&path, &bin, Some(node)).unwrap().status, "unchanged");
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn repointing_keeps_env_enabled_tools_and_other_servers() {
        let (home, path, bin) = temp_home(Some(
            r#"{"theme":"dark","mcp_servers":{"keep":{"command":"x"},"ante-markets":{"command":"node","args":["/gone/worktree/bin/ante-markets.mjs"],"env":{"ANTE_MARKETS_DATA_DIR":"/d"},"enabled_tools":["hl_markets"],"timeout":30}}}"#,
        ));
        let before = report_for(&path, &bin);
        assert!(before.entry && !before.uses_bundled);
        assert_eq!(before.server_file_exists, Some(false));
        assert_eq!(before.reason, "server file missing");
        assert_eq!(use_bundled_at(&path, &bin, None).unwrap().status, "changed");
        let root: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let entry = &root["mcp_servers"]["ante-markets"];
        assert_eq!(entry["command"], "node");
        assert_eq!(entry["args"], serde_json::json!([bin.to_string_lossy()]));
        assert_eq!(entry["env"]["ANTE_MARKETS_DATA_DIR"], "/d");
        assert_eq!(entry["enabled_tools"], serde_json::json!(["hl_markets"]));
        assert_eq!(entry["timeout"], 30);
        assert_eq!(root["mcp_servers"]["keep"]["command"], "x");
        assert_eq!(root["theme"], "dark");
        let after = report_for(&path, &bin);
        assert!(after.uses_bundled && after.configured && after.reason.is_empty());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_commented_settings_file_is_never_rewritten() {
        let text = "{\n  // mine\n  \"mcp_servers\": {}\n}\n";
        let (home, path, bin) = temp_home(Some(text));
        let report = report_for(&path, &bin);
        assert!(report.has_comments && !report.entry);
        let sync = use_bundled_at(&path, &bin, None).unwrap();
        assert_eq!(sync.status, "has-comments");
        let snippet: Value = serde_json::from_str(sync.snippet.as_deref().unwrap()).unwrap();
        assert_eq!(snippet["mcp_servers"]["ante-markets"]["command"], "node");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_missing_bundle_is_refused_and_writes_nothing() {
        let (home, path, _) = temp_home(None);
        let missing = home.join("nope/ante-markets.mjs");
        assert!(use_bundled_at(&path, &missing, None).is_err());
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn entry_script_finds_the_server_path() {
        let args = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            entry_script("node", &args(&["--no-warnings", "/a/bin/ante-markets.mjs"])).as_deref(),
            Some("/a/bin/ante-markets.mjs")
        );
        assert_eq!(
            entry_script("/a/bin/ante-markets", &args(&[])).as_deref(),
            Some("/a/bin/ante-markets")
        );
        assert_eq!(entry_script("/usr/local/bin/node", &args(&[])), None);
        assert_eq!(entry_script("npx", &args(&["ante-markets"])), None);
    }

    #[test]
    fn reports_never_carry_env_values() {
        let (home, path, bin) = temp_home(Some(
            r#"{"mcp_servers":{"ante-markets":{"command":"node","args":["/x.mjs"],"env":{"TOKEN":"hunter2"}}}}"#,
        ));
        let json = serde_json::to_string(&report_for(&path, &bin)).unwrap();
        assert!(!json.contains("hunter2"));
        let _ = std::fs::remove_dir_all(home);
    }

    fn caller(f: impl Fn(&str, &Value, Duration) -> Result<String, String> + Send + Sync + 'static) -> Caller {
        std::sync::Arc::new(f)
    }

    const LIST: &str = r#"{"markets":[{"coin":"BTC","price":100.0,"change24h":0.01},{"coin":"xyz:TSLA","price":200.0,"change24h":0.02}]}"#;

    #[test]
    fn builder_coins_take_one_call_that_names_them() {
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let seen = calls.clone();
        let coins = vec!["BTC".to_string(), "xyz:TSLA".to_string()];
        let text = ticker_text_with(
            &coins,
            Duration::from_secs(5),
            caller(move |tool, args, _| {
                seen.lock().unwrap().push((tool.to_string(), args.clone()));
                Ok(LIST.to_string())
            }),
        )
        .unwrap();
        assert!(text.contains("BTC") && text.contains("TSLA"), "{text}");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "hl_markets");
        assert_eq!(calls[0].1["coins"], serde_json::json!(["BTC", "xyz:TSLA"]));
    }

    #[test]
    fn an_older_server_falls_back_to_parallel_builder_calls_under_one_deadline() {
        let coins: Vec<String> = ["BTC", "xyz:TSLA", "abc:NVDA", "def:AAPL", "ghi:MSFT", "jkl:AMZN"].map(String::from).to_vec();
        let started = std::time::Instant::now();
        let text = ticker_text_with(
            &coins,
            Duration::from_secs(5),
            caller(|tool, args, _| {
                if tool == "hl_markets" && args.get("coins").is_some() {
                    return Err("invalid_input: unknown argument coins".into());
                }
                std::thread::sleep(Duration::from_millis(300));
                if tool == "hl_markets" {
                    return Ok(LIST.to_string());
                }
                let coin = args["coin"].as_str().unwrap();
                Ok(format!(r#"{{"stats":{{"coin":"{coin}","price":5.0,"change24h":0.0}}}}"#))
            }),
        )
        .unwrap();
        // Six 300 ms calls in sequence would take 1.8 s; in parallel about 0.3 s.
        assert!(started.elapsed() < Duration::from_millis(1200), "{:?}", started.elapsed());
        assert!(text.contains("NVDA") && text.contains("AMZN"), "{text}");
    }

    #[test]
    fn a_slow_server_cannot_hold_the_tick_past_its_deadline() {
        let coins: Vec<String> = ["BTC", "xyz:TSLA"].map(String::from).to_vec();
        let started = std::time::Instant::now();
        let result = ticker_text_with(
            &coins,
            Duration::from_millis(400),
            caller(|tool, args, _| {
                if args.get("coins").is_some() {
                    return Err("invalid_input".into());
                }
                if tool == "hl_markets" {
                    return Ok(LIST.to_string());
                }
                std::thread::sleep(Duration::from_secs(3));
                Ok(String::new())
            }),
        );
        assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
        // The core list answered, so the ticker still renders what it has.
        assert!(result.is_ok(), "{result:?}");
    }

    #[test]
    fn a_rate_limit_stops_the_tick_without_a_fallback_storm() {
        let coins: Vec<String> = ["xyz:TSLA"].map(String::from).to_vec();
        let n = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = n.clone();
        let err = ticker_text_with(
            &coins,
            Duration::from_secs(5),
            caller(move |_, _, _| {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Err(bridge::rate_limit_error(20))
            }),
        )
        .unwrap_err();
        assert!(bridge::is_rate_limit_pause(&err));
        assert_eq!(n.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}

/// Same as [`markets_call`] for in-process callers (the menu bar ticker).
pub(crate) fn call_blocking(tool: &str, arguments: &Value, timeout: Duration) -> Result<String, String> {
    run(tool, arguments, timeout)
}

type Caller = std::sync::Arc<dyn Fn(&str, &Value, Duration) -> Result<String, String> + Send + Sync>;

/// Runs the calls at the same time and returns their answers in order. Any call
/// still running at `deadline` is reported as timed out (its own timeout, set
/// to what is left, ends it shortly after).
fn parallel_calls(caller: &Caller, jobs: Vec<(&'static str, Value)>, deadline: std::time::Instant) -> Vec<Result<String, String>> {
    let count = jobs.len();
    let (tx, rx) = std::sync::mpsc::channel();
    for (index, (tool, args)) in jobs.into_iter().enumerate() {
        let tx = tx.clone();
        let caller = caller.clone();
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        std::thread::spawn(move || {
            let _ = tx.send((index, caller(tool, &args, left)));
        });
    }
    drop(tx);
    let mut out: Vec<Result<String, String>> = (0..count).map(|_| Err("timed out".to_string())).collect();
    for _ in 0..count {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left) {
            Ok((index, answer)) => out[index] = answer,
            Err(_) => break,
        }
    }
    out
}

/// [`ticker_text_blocking`] over an injectable caller. The whole tick shares
/// one `timeout`: with builder markets it makes ONE `hl_markets` call that
/// names the coins; a server that does not know that argument is answered with
/// parallel per-market calls under the same deadline, never a sequential chain.
fn ticker_text_with(coins: &[String], timeout: Duration, caller: Caller) -> Result<String, String> {
    let deadline = std::time::Instant::now() + timeout;
    let left = || deadline.saturating_duration_since(std::time::Instant::now());
    let (core, builders) = crate::menubar::split_ticker_coins(coins);
    let list_args = serde_json::json!({ "sort": "volume", "order": "desc", "limit": 100 });
    if builders.is_empty() {
        let list = caller("hl_markets", &list_args, left())?;
        return crate::menubar::ticker_from_rows(Some(&list), &[], coins);
    }
    let named = serde_json::json!({ "sort": "volume", "order": "desc", "limit": 100, "coins": coins });
    match caller("hl_markets", &named, left()) {
        Ok(text) => return crate::menubar::ticker_from_rows(Some(&text), &[], coins),
        Err(error) if bridge::is_rate_limited(&error) || bridge::is_rate_limit_pause(&error) => return Err(error),
        Err(_) => {} // an older server without `coins`
    }
    let mut jobs: Vec<(&'static str, Value)> = Vec::new();
    if !core.is_empty() {
        jobs.push(("hl_markets", list_args));
    }
    for coin in &builders {
        jobs.push(("hl_market", serde_json::json!({ "coin": coin, "sections": ["stats"] })));
    }
    let mut answers = parallel_calls(&caller, jobs, deadline).into_iter();
    let list = if core.is_empty() { None } else { Some(answers.next().unwrap_or_else(|| Err("timed out".into()))?) };
    let extra: Vec<Value> = answers
        .filter_map(|answer| answer.ok().and_then(|text| crate::menubar::stats_row(&text)))
        .collect();
    crate::menubar::ticker_from_rows(list.as_deref(), &extra, coins)
}

/// The menu bar ticker text for `coins`, within one overall `timeout`. Labels
/// never show a builder prefix.
pub(crate) fn ticker_text_blocking(coins: &[String], timeout: Duration) -> Result<String, String> {
    ticker_text_with(coins, timeout, std::sync::Arc::new(|tool, args, timeout| call_blocking(tool, args, timeout)))
}

/// Whether `ante-markets` is configured (menu bar item availability).
pub(crate) fn is_configured() -> bool {
    markets_status().configured
}
