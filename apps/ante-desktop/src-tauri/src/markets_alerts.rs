//! Markets alerts (Milestone H, H-2).
//!
//! Rules live in `<app data>/markets-alerts.json` (`schemaVersion` 1, atomic
//! writes, one process-wide lock). The UI owns the rule definitions; the
//! engine owns `armed`, `lastFiredAt`, `lastCheckedAt` and `lastError`.
//!
//! Evaluation runs from the background scheduler every [`INTERVAL`] (and on
//! "Test alerts now"): one `hl_markets` call for the coins (plus `hl_market`
//! stats for a coin outside the top 100), and `hl_address` only for
//! liquidation-distance rules, through the markets bridge's alerts-only
//! allowlist ([`bridge::ALERT_TOOLS`]). The webview never reaches
//! `hl_address`.
//!
//! Semantics (pure, see [`step`]):
//! * a rule fires once when its condition is met while armed, then disarms;
//! * it re-arms only after the value clears the threshold by a hysteresis
//!   band ([`rearm_band`]);
//! * live or unavailable: a failed fetch or a missing number never fires and
//!   never re-arms; it only records the error.
//!
//! No market number is stored: the file holds thresholds and timestamps only.

use crate::markets_bridge as bridge;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

pub(crate) const FILE: &str = "markets-alerts.json";
pub(crate) const SCHEMA_VERSION: u32 = 1;
pub(crate) const NOTIFICATION_PREFIX: &str = "markets-alert:";
/// Sent to the window that should open Markets after a notification click.
const OPEN_EVENT: &str = "ante-desktop:markets-alert-open";
/// Sent to every window when the rules or their switches changed.
const CHANGED_EVENT: &str = "ante-markets-alerts-changed";
const INTERVAL: Duration = Duration::from_secs(5 * 60);
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RULES: usize = 100;
const HOURS_PER_YEAR: f64 = 24.0 * 365.0;
/// Price rules re-arm 0.2 % on the other side of the threshold.
const PRICE_BAND: f64 = 0.002;
/// Percent rules (change, funding APR, liquidation distance) re-arm 10 % of
/// the threshold away from it.
const PERCENT_BAND: f64 = 0.10;

// ---------------------------------------------------------------------------
// Rules and file
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AlertKind {
    /// Price at or above `threshold` (USD).
    PriceAbove,
    /// Price at or below `threshold` (USD).
    PriceBelow,
    /// |24h change| at or beyond `threshold` percent.
    Change24h,
    /// |funding| at or beyond `threshold` percent APR (hourly rate × 8760).
    Funding,
    /// Some position of `address` (or its `coin` position) within
    /// `threshold` percent of its liquidation price.
    LiqDistance,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertRule {
    pub id: String,
    pub kind: AlertKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    pub threshold: f64,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default = "yes")]
    pub armed: bool,
    #[serde(default)]
    pub last_fired_at: Option<i64>,
    #[serde(default)]
    pub last_checked_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertsFile {
    pub schema_version: u32,
    pub rules: Vec<AlertRule>,
    /// Set from the menu bar's "Pause alerts" item; no pass fires while true.
    #[serde(default)]
    pub alerts_paused: bool,
    /// Opt-in (S2): the scheduler checks alerts in the background only after
    /// the user turned this on in Markets › Alerts. Off by default, also for
    /// files written before the flag existed.
    #[serde(default)]
    pub background_enabled: bool,
}

impl Default for AlertsFile {
    fn default() -> Self {
        Self { schema_version: SCHEMA_VERSION, rules: Vec::new(), alerts_paused: false, background_enabled: false }
    }
}

pub(crate) fn is_coin(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "@:._-".contains(c))
}

pub(crate) fn is_address(value: &str) -> bool {
    value.len() == 42
        && value.starts_with("0x")
        && value[2..].chars().all(|c| c.is_ascii_hexdigit())
}

fn valid_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Checks one rule's definition (not its engine state).
pub(crate) fn validate_rule(rule: &AlertRule) -> Result<(), String> {
    if !valid_id(&rule.id) {
        return Err("An alert has an invalid id".into());
    }
    if !rule.threshold.is_finite() || rule.threshold <= 0.0 {
        return Err("An alert threshold must be a positive number".into());
    }
    match rule.kind {
        AlertKind::LiqDistance => {
            if !rule.address.as_deref().is_some_and(is_address) {
                return Err("A liquidation alert needs a 0x… public address".into());
            }
            if rule.coin.as_deref().is_some_and(|c| !is_coin(c)) {
                return Err("The alert's coin is not a market name".into());
            }
            if rule.threshold > 100.0 {
                return Err("A liquidation distance is at most 100 %".into());
            }
        }
        _ => {
            if !rule.coin.as_deref().is_some_and(is_coin) {
                return Err("This alert needs a market (e.g. BTC)".into());
            }
            if rule.address.is_some() {
                return Err("Only liquidation alerts take an address".into());
            }
        }
    }
    Ok(())
}

/// Whether two rules describe the same condition (engine state is kept only
/// across saves that do not change it).
fn same_condition(a: &AlertRule, b: &AlertRule) -> bool {
    a.kind == b.kind
        && a.coin == b.coin
        && a.address == b.address
        && a.threshold == b.threshold
        && a.enabled == b.enabled
}

/// Read the file. Missing → empty. Unreadable or a newer schema → `Err`, and
/// callers must leave the file untouched.
pub(crate) fn read_file(path: &Path) -> Result<AlertsFile, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(AlertsFile::default()),
        Err(_) => return Err(format!("{} could not be read", path.display())),
    };
    let root: Value = serde_json::from_slice(&bytes)
        .map_err(|_| format!("{} is not valid JSON; it was left untouched", path.display()))?;
    let version = root.get("schemaVersion").and_then(Value::as_u64);
    if version != Some(SCHEMA_VERSION as u64) {
        return Err(format!(
            "{} has an unsupported schemaVersion; it was left untouched",
            path.display()
        ));
    }
    serde_json::from_value(root)
        .map_err(|_| format!("{} has unreadable rules; it was left untouched", path.display()))
}

fn write_file(path: &Path, file: &AlertsFile) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid alerts path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec_pretty(file).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(".{FILE}.{}.tmp", uuid::Uuid::new_v4()));
    let result = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Could not save alerts: {e}"))
}

/// Serializes every read-modify-write of the alerts file in this process.
static FILE_LOCK: Mutex<()> = Mutex::new(());

/// One thing the person changes in the list of alerts.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RuleChange {
    Add { rule: AlertRule },
    /// The condition only: whether the alert is on stays as it is.
    Edit { rule: AlertRule },
    Enable { id: String, enabled: bool },
    Remove { id: String },
}

const GONE: &str = "This alert was deleted in another window";

/// Apply `change` to the rules stored now. Engine state survives for rules
/// whose condition did not change; a new or changed rule starts armed with no
/// history.
pub(crate) fn change_rules(path: &Path, change: RuleChange) -> Result<AlertsFile, String> {
    if let RuleChange::Add { rule } | RuleChange::Edit { rule } = &change {
        validate_rule(rule)?;
    }
    let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
    let mut file = read_file(path)?;
    let at = |id: &str| file.rules.iter().position(|r| r.id == id);
    match change {
        RuleChange::Add { rule } => {
            if at(&rule.id).is_some() {
                return Err("Two alerts share an id".into());
            }
            if file.rules.len() >= MAX_RULES {
                return Err(format!("At most {MAX_RULES} alerts"));
            }
            file.rules.push(fresh(rule));
        }
        RuleChange::Edit { mut rule } => {
            let i = at(&rule.id).ok_or(GONE)?;
            rule.enabled = file.rules[i].enabled;
            if !same_condition(&file.rules[i], &rule) {
                file.rules[i] = fresh(rule);
            }
        }
        RuleChange::Enable { id, enabled } => {
            let i = at(&id).ok_or(GONE)?;
            if file.rules[i].enabled != enabled {
                file.rules[i] = fresh(AlertRule { enabled, ..file.rules[i].clone() });
            }
        }
        RuleChange::Remove { id } => file.rules.retain(|r| r.id != id),
    }
    write_file(path, &file)?;
    Ok(file)
}

/// Armed, with no history.
fn fresh(rule: AlertRule) -> AlertRule {
    AlertRule { armed: true, last_fired_at: None, last_checked_at: None, last_error: None, ..rule }
}

// ---------------------------------------------------------------------------
// Pure evaluation
// ---------------------------------------------------------------------------

/// Live numbers for one coin, as `hl_markets` reports them (fractions; the
/// funding rate is hourly).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct CoinReading {
    pub price: Option<f64>,
    pub change24h: Option<f64>,
    pub funding: Option<f64>,
}

/// One open position of a public address.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Position {
    pub coin: String,
    pub mark: Option<f64>,
    pub liquidation: Option<f64>,
}

/// Hourly funding rate → percent APR, the same conversion the server's
/// `fundingAprPct` and the view use.
pub(crate) fn funding_apr_pct(hourly: f64) -> f64 {
    hourly * HOURS_PER_YEAR * 100.0
}

/// Percent distance from mark to liquidation, or `None` without both.
pub(crate) fn liq_distance_pct(position: &Position) -> Option<f64> {
    let (mark, liq) = (position.mark?, position.liquidation?);
    (mark > 0.0 && liq.is_finite()).then(|| ((mark - liq).abs() / mark) * 100.0)
}

/// The number a rule compares, or why it is unavailable.
pub(crate) fn coin_metric(kind: AlertKind, reading: &CoinReading) -> Result<f64, String> {
    let value = match kind {
        AlertKind::PriceAbove | AlertKind::PriceBelow => reading.price,
        AlertKind::Change24h => reading.change24h.map(|c| (c * 100.0).abs()),
        AlertKind::Funding => reading.funding.map(|f| funding_apr_pct(f).abs()),
        AlertKind::LiqDistance => None,
    };
    value
        .filter(|v| v.is_finite())
        .ok_or_else(|| "The markets server reported no value for this market".into())
}

/// The smallest liquidation distance among `positions` (only `coin`'s when
/// given). A live answer with no position cannot be near liquidation:
/// `+∞` (it clears, never fires).
pub(crate) fn address_metric(positions: &[Position], coin: Option<&str>) -> Result<f64, String> {
    let relevant: Vec<&Position> = positions
        .iter()
        .filter(|p| coin.is_none_or(|c| p.coin.eq_ignore_ascii_case(c)))
        .collect();
    if relevant.is_empty() {
        return Ok(f64::INFINITY);
    }
    let distances: Vec<f64> = relevant.iter().filter_map(|p| liq_distance_pct(p)).collect();
    if distances.is_empty() {
        // Positions exist but none reports a liquidation price (e.g. fully
        // collateralised): nothing to measure, so nothing near liquidation.
        return Ok(f64::INFINITY);
    }
    Ok(distances.into_iter().fold(f64::INFINITY, f64::min))
}

/// Absolute distance from the threshold the value must clear to re-arm.
pub(crate) fn rearm_band(kind: AlertKind, threshold: f64) -> f64 {
    match kind {
        AlertKind::PriceAbove | AlertKind::PriceBelow => threshold.abs() * PRICE_BAND,
        _ => threshold.abs() * PERCENT_BAND,
    }
}

fn condition_met(kind: AlertKind, value: f64, threshold: f64) -> bool {
    match kind {
        AlertKind::PriceAbove | AlertKind::Change24h | AlertKind::Funding => value >= threshold,
        AlertKind::PriceBelow | AlertKind::LiqDistance => value <= threshold,
    }
}

fn condition_cleared(kind: AlertKind, value: f64, threshold: f64) -> bool {
    let band = rearm_band(kind, threshold);
    match kind {
        AlertKind::PriceAbove | AlertKind::Change24h | AlertKind::Funding => {
            value < threshold - band
        }
        AlertKind::PriceBelow | AlertKind::LiqDistance => value > threshold + band,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Disabled,
    /// The fetch failed or had no value: nothing changed but `lastError`.
    Unavailable,
    Fired,
    /// Armed, condition not met.
    Armed,
    /// Already fired; waiting for the value to clear.
    Waiting,
    Rearmed,
}

/// Advance one rule with this tick's reading. Returns what happened; only
/// `Fired` should notify.
pub(crate) fn step(rule: &mut AlertRule, reading: Result<f64, String>, now: i64) -> Outcome {
    if !rule.enabled {
        return Outcome::Disabled;
    }
    rule.last_checked_at = Some(now);
    let value = match reading {
        Ok(value) if !value.is_nan() => value,
        Ok(_) => {
            rule.last_error = Some("The markets server reported no value".into());
            return Outcome::Unavailable;
        }
        Err(error) => {
            rule.last_error = Some(error.chars().take(300).collect());
            return Outcome::Unavailable;
        }
    };
    rule.last_error = None;
    if rule.armed {
        if condition_met(rule.kind, value, rule.threshold) {
            rule.armed = false;
            rule.last_fired_at = Some(now);
            return Outcome::Fired;
        }
        Outcome::Armed
    } else if condition_cleared(rule.kind, value, rule.threshold) {
        rule.armed = true;
        Outcome::Rearmed
    } else {
        Outcome::Waiting
    }
}

fn format_number(value: f64) -> String {
    let abs = value.abs();
    let digits = if abs >= 1000.0 {
        0
    } else if abs >= 1.0 {
        2
    } else {
        6
    };
    let text = format!("{value:.digits$}");
    if digits == 0 {
        // Thousands separators for readability.
        let (sign, body) = text.strip_prefix('-').map_or(("", text.as_str()), |b| ("-", b));
        let mut out = String::new();
        for (i, c) in body.chars().enumerate() {
            if i > 0 && (body.len() - i) % 3 == 0 {
                out.push(',');
            }
            out.push(c);
        }
        format!("{sign}{out}")
    } else {
        text
    }
}

fn short_address(address: &str) -> String {
    if address.len() > 12 {
        format!("{}…{}", &address[..6], &address[address.len() - 4..])
    } else {
        address.to_string()
    }
}

/// Notification `(subtitle, body)` for a rule that fired at `value`.
pub(crate) fn describe_fire(rule: &AlertRule, value: f64) -> (String, String) {
    // Notification text never shows a builder prefix (`xyz:TSLA` reads `TSLA`).
    let coin = rule.coin.as_deref().map(crate::menubar::display_coin).unwrap_or_default();
    let threshold = rule.threshold;
    match rule.kind {
        AlertKind::PriceAbove => (
            format!("{coin} above {}", format_number(threshold)),
            format!("{coin} is at {} (alert: above {}).", format_number(value), format_number(threshold)),
        ),
        AlertKind::PriceBelow => (
            format!("{coin} below {}", format_number(threshold)),
            format!("{coin} is at {} (alert: below {}).", format_number(value), format_number(threshold)),
        ),
        AlertKind::Change24h => (
            format!("{coin} moved {value:.1} % in 24h"),
            format!("24h change is beyond ±{threshold} %."),
        ),
        AlertKind::Funding => (
            format!("{coin} funding {value:.1} % APR"),
            format!("Funding is beyond {threshold} % APR (either side)."),
        ),
        AlertKind::LiqDistance => {
            let who = short_address(rule.address.as_deref().unwrap_or_default());
            let what = if coin.is_empty() { "A position".to_string() } else { format!("The {coin} position") };
            (
                format!("{who} near liquidation"),
                format!("{what} is {value:.1} % from liquidation (alert: {threshold} %)."),
            )
        }
    }
}

// ---------------------------------------------------------------------------
// Feed parsing
// ---------------------------------------------------------------------------

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|v| v.is_finite())
}

fn parse_root(text: &str) -> Result<Value, String> {
    let root: Value = serde_json::from_str(text)
        .map_err(|_| "The markets server returned something that is not JSON".to_string())?;
    if !root.get("fetchedAt").is_some_and(Value::is_string) {
        return Err("The markets answer had no timestamp".into());
    }
    Ok(root)
}

fn reading_of(row: &Value) -> CoinReading {
    CoinReading {
        price: number(row.get("price")),
        change24h: number(row.get("change24h")),
        funding: number(row.get("funding")),
    }
}

/// `hl_markets` → coin → reading.
pub(crate) fn parse_markets(text: &str) -> Result<BTreeMap<String, CoinReading>, String> {
    let root = parse_root(text)?;
    let rows = root
        .get("markets")
        .and_then(Value::as_array)
        .ok_or("The markets list was missing")?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let coin = row.get("coin")?.as_str()?;
            is_coin(coin).then(|| (coin.to_string(), reading_of(row)))
        })
        .collect())
}

/// `hl_market` with `sections: ["stats"]` → reading.
pub(crate) fn parse_market_stats(text: &str) -> Result<CoinReading, String> {
    let root = parse_root(text)?;
    let stats = root.get("stats").ok_or("The market answer had no stats")?;
    if stats.get("status").and_then(Value::as_str) == Some("unavailable") {
        return Err(stats
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Market stats are unavailable")
            .to_string());
    }
    Ok(reading_of(stats))
}

/// `hl_address` → positions (mark = |position value / size|).
pub(crate) fn parse_address(text: &str) -> Result<Vec<Position>, String> {
    let root = parse_root(text)?;
    let rows = root
        .get("positions")
        .and_then(Value::as_array)
        .ok_or("The address answer had no positions list")?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let coin = row.get("coin")?.as_str()?.to_string();
            let size = number(row.get("size")).filter(|s| *s != 0.0);
            let value = number(row.get("value"));
            let mark = size.zip(value).map(|(s, v)| (v / s).abs());
            Some(Position { coin, mark, liquidation: number(row.get("liquidation")) })
        })
        .collect())
}

/// One evaluation pass result for a rule (what "Test alerts now" shows).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleReport {
    pub id: String,
    pub outcome: Outcome,
    pub error: Option<String>,
}

pub(crate) struct Fire {
    pub rule: AlertRule,
    pub value: f64,
}

/// Fetch what the enabled rules need through `call(tool, args)` and step every
/// rule. Pure apart from `call`, so tests drive it with canned answers.
pub(crate) fn evaluate(
    rules: &mut [AlertRule],
    now: i64,
    mut call: impl FnMut(&str, &Value) -> Result<String, String>,
) -> (Vec<RuleReport>, Vec<Fire>) {
    let coins: BTreeSet<String> = rules
        .iter()
        .filter(|r| r.enabled && r.kind != AlertKind::LiqDistance)
        .filter_map(|r| r.coin.clone())
        .collect();
    let addresses: BTreeSet<String> = rules
        .iter()
        .filter(|r| r.enabled && r.kind == AlertKind::LiqDistance)
        .filter_map(|r| r.address.clone())
        .collect();
    let mut readings: BTreeMap<String, Result<CoinReading, String>> = BTreeMap::new();
    if !coins.is_empty() {
        let list = call(
            "hl_markets",
            &json!({"sort": "volume", "order": "desc", "limit": 100}),
        )
        .and_then(|text| parse_markets(&text));
        for coin in &coins {
            let reading = match &list {
                Ok(map) => match map.get(coin) {
                    Some(reading) => Ok(*reading),
                    // Outside the top 100 by volume: ask for that market alone.
                    None => call("hl_market", &json!({"coin": coin, "sections": ["stats"]}))
                        .and_then(|text| parse_market_stats(&text)),
                },
                Err(error) => Err(error.clone()),
            };
            readings.insert(coin.clone(), reading);
        }
    }
    let mut positions: BTreeMap<String, Result<Vec<Position>, String>> = BTreeMap::new();
    for address in &addresses {
        let answer = call("hl_address", &json!({"address": address}))
            .and_then(|text| parse_address(&text));
        positions.insert(address.clone(), answer);
    }
    let mut reports = Vec::new();
    let mut fires = Vec::new();
    for rule in rules.iter_mut() {
        let reading = match rule.kind {
            AlertKind::LiqDistance => match rule.address.as_ref().and_then(|a| positions.get(a)) {
                Some(Ok(list)) => address_metric(list, rule.coin.as_deref()),
                Some(Err(error)) => Err(error.clone()),
                None => Err("No address".into()),
            },
            kind => match rule.coin.as_ref().and_then(|c| readings.get(c)) {
                Some(Ok(reading)) => coin_metric(kind, reading),
                Some(Err(error)) => Err(error.clone()),
                None => Err("No market".into()),
            },
        };
        let value = reading.as_ref().ok().copied();
        let outcome = step(rule, reading, now);
        if outcome == Outcome::Fired {
            if let Some(value) = value {
                fires.push(Fire { rule: rule.clone(), value });
            }
        }
        reports.push(RuleReport { id: rule.id.clone(), outcome, error: rule.last_error.clone() });
    }
    (reports, fires)
}

/// Write the engine state of `evaluated` back into the file, for rules whose
/// condition the UI has not changed meanwhile. Returns the fires that belong
/// to rules still present and unchanged (only those may notify).
pub(crate) fn persist_state(
    path: &Path,
    evaluated: &[AlertRule],
    fires: Vec<Fire>,
) -> Result<Vec<Fire>, String> {
    let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
    let mut file = read_file(path)?;
    let by_id: BTreeMap<_, _> = evaluated.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut kept = BTreeSet::new();
    for rule in &mut file.rules {
        if let Some(new) = by_id.get(rule.id.as_str()) {
            if same_condition(rule, new) {
                rule.armed = new.armed;
                rule.last_fired_at = new.last_fired_at;
                rule.last_checked_at = new.last_checked_at;
                rule.last_error = new.last_error.clone();
                kept.insert(rule.id.clone());
            }
        }
    }
    write_file(path, &file)?;
    if file.alerts_paused {
        // Paused while this pass was fetching: keep the state, send nothing.
        return Ok(Vec::new());
    }
    Ok(fires.into_iter().filter(|f| kept.contains(&f.rule.id)).collect())
}

/// Read the pause flag (`None` when there is no readable alerts file).
pub(crate) fn read_paused(path: &Path) -> Option<bool> {
    let _guard = FILE_LOCK.lock().ok()?;
    if !path.is_file() {
        return None;
    }
    read_file(path).ok().map(|file| file.alerts_paused)
}

/// Set the pause flag under the same lock as every other write, creating the
/// file (with no rules) when it does not exist yet.
pub(crate) fn set_paused(path: &Path, paused: bool) -> Result<AlertsFile, String> {
    let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
    let mut file = read_file(path)?;
    file.alerts_paused = paused;
    write_file(path, &file)?;
    Ok(file)
}

/// Turn background checking on or off (the opt-in and its stop control).
pub(crate) fn set_background(path: &Path, enabled: bool) -> Result<AlertsFile, String> {
    let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
    let mut file = read_file(path)?;
    file.background_enabled = enabled;
    write_file(path, &file)?;
    Ok(file)
}

/// Whether the scheduler may start a background pass: explicitly enabled,
/// not paused, and some rule is on. No file: no.
pub(crate) fn background_wanted(path: &Path) -> bool {
    let Ok(_guard) = FILE_LOCK.lock() else { return false };
    path.is_file()
        && read_file(path).is_ok_and(|f| f.background_enabled && !f.alerts_paused && f.rules.iter().any(|r| r.enabled))
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

pub(crate) fn alerts_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(FILE))
        .map_err(|_| "The app data folder was not found".into())
}

pub(crate) fn announce(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

const PAUSED: &str = "Alerts are paused. Resume them from the menu bar.";

static RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_RUN: Mutex<Option<Instant>> = Mutex::new(None);

/// One full pass: read, fetch, step, persist, then notify (claim before
/// notify, so a crash never repeats a notification).
fn run_pass(app: &AppHandle, sound: bool) -> Result<Vec<RuleReport>, String> {
    let path = alerts_path(app)?;
    let mut rules = {
        let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
        let file = read_file(&path)?;
        if file.alerts_paused {
            return Err(PAUSED.into());
        }
        file.rules
    };
    if !rules.iter().any(|r| r.enabled) {
        return Ok(rules
            .iter()
            .map(|r| RuleReport { id: r.id.clone(), outcome: Outcome::Disabled, error: None })
            .collect());
    }
    let now = crate::session_store::now_millis();
    let spec = bridge::read_settings_text(&crate::markets::settings_path()?).and_then(|text| {
        let settings: Value = crate::mcp::parse_json_or_jsonc(&text)
            .ok_or_else(|| "Ante's settings file is not valid JSON".to_string())?;
        bridge::server_spec(&settings)
    });
    let mut limiter = RateLimitGuard::default();
    let (reports, fires) = evaluate(&mut rules, now, |tool, args| {
        limiter.call(tool, args, |tool, args| {
            if tool == "hl_address" {
                let spec = spec.as_ref().map_err(Clone::clone)?;
                bridge::run_call_in(spec, tool, args, CALL_TIMEOUT, &bridge::ALERT_TOOLS, |command| {
                    crate::harness::apply_gui_env(command)
                })
            } else {
                // hl_markets / hl_market go through the Markets view's path,
                // so they honour (and start) the process-wide 429 pause.
                crate::markets::call_blocking(tool, args, CALL_TIMEOUT)
            }
        })
    });
    let fires = persist_state(&path, &rules, fires)?;
    for fire in fires {
        let (subtitle, body) = describe_fire(&fire.rule, fire.value);
        let target = match fire.rule.kind {
            AlertKind::LiqDistance => fire.rule.address.clone().unwrap_or_default(),
            _ => fire.rule.coin.clone().unwrap_or_default(),
        };
        let identifier = format!("{NOTIFICATION_PREFIX}{}:{target}", fire.rule.id);
        // No permission: the rule still records lastFiredAt for the view.
        let _ = tauri::async_runtime::block_on(crate::notifications::show_notification(
            app.clone(),
            identifier,
            "Markets alert".into(),
            subtitle,
            body,
            sound,
        ));
    }
    Ok(reports)
}

/// Pause for `hl_address`, the one alert tool outside the Markets view's
/// allow-list (`markets::call_blocking` carries its own process-wide pause).
static ADDRESS_COOLDOWN: bridge::Cooldown = bridge::Cooldown::new();

/// The plain sentence of a rate-limit answer (the bridge reports it as
/// `{"status":"unavailable","error":"..."}` JSON).
fn plain_error(error: &str) -> String {
    serde_json::from_str::<Value>(error)
        .ok()
        .and_then(|value| value.get("error").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| error.to_string())
}

/// Stops one alerts pass from piling onto a Hyperliquid 429: after any call is
/// rate limited, the rest of the pass fails at once with the same reason, and
/// `hl_address` waits out its own pause across passes.
#[derive(Default)]
pub(crate) struct RateLimitGuard {
    limited: Option<String>,
}

impl RateLimitGuard {
    pub(crate) fn call(
        &mut self,
        tool: &str,
        args: &Value,
        run: impl FnOnce(&str, &Value) -> Result<String, String>,
    ) -> Result<String, String> {
        if let Some(reason) = &self.limited {
            return Err(reason.clone());
        }
        let is_address = tool == "hl_address";
        if is_address {
            // Same host and IP as the Markets view: honour its pause too.
            let now = Instant::now();
            let left = ADDRESS_COOLDOWN.remaining(now).or_else(|| crate::markets::COOLDOWN.remaining(now));
            if let Some(left) = left {
                let reason = plain_error(&bridge::rate_limit_error(left));
                self.limited = Some(reason.clone());
                return Err(reason);
            }
        }
        match run(tool, args) {
            Err(error) if bridge::is_rate_limited(&error) || bridge::is_rate_limit_pause(&error) => {
                if is_address {
                    ADDRESS_COOLDOWN.trip(Instant::now());
                    crate::markets::COOLDOWN.trip(Instant::now());
                }
                let reason = plain_error(&error);
                self.limited = Some(reason.clone());
                Err(reason)
            }
            other => other,
        }
    }
}

/// Clears [`RUNNING`] even if a pass panics, so alerts never wedge off.
struct RunningGuard;

impl Drop for RunningGuard {
    fn drop(&mut self) {
        if let Ok(mut last) = LAST_RUN.lock() {
            *last = Some(Instant::now());
        }
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Run a pass unless one is already running. Blocking: call it from a plain
/// thread, never from an async runtime worker (notifications use `block_on`).
fn guarded_pass(app: &AppHandle, sound: bool) -> Result<Vec<RuleReport>, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("Alerts are being checked already".into());
    }
    let _running = RunningGuard;
    run_pass(app, sound)
}

/// Called from the background scheduler tick (schedule owner only). Starts a
/// pass on its own thread every [`INTERVAL`] so slow fetches never delay
/// reminders.
pub(crate) fn schedule_tick(app: &AppHandle, sound: bool) {
    let due = LAST_RUN
        .lock()
        .map(|last| last.is_none_or(|at| at.elapsed() >= INTERVAL))
        .unwrap_or(false);
    if !due || RUNNING.load(Ordering::SeqCst) {
        return;
    }
    // S2: background work is opt-in, and only while Markets is installed.
    let wanted = alerts_path(app).is_ok_and(|p| background_wanted(&p));
    if !wanted || !crate::markets::feature_available(app) {
        return;
    }
    if let Ok(mut last) = LAST_RUN.lock() {
        *last = Some(Instant::now());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = guarded_pass(&app, sound) {
            if error != PAUSED {
                eprintln!("Markets alerts: {error}");
            }
        }
    });
}

#[tauri::command(async)]
pub fn markets_alerts_load(app: AppHandle) -> Result<AlertsFile, String> {
    let path = alerts_path(&app)?;
    let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
    read_file(&path)
}

#[tauri::command(async)]
pub fn markets_alerts_change(app: AppHandle, change: RuleChange) -> Result<AlertsFile, String> {
    let file = change_rules(&alerts_path(&app)?, change)?;
    announce(&app);
    Ok(file)
}

/// "Test alerts now": the same pass the scheduler runs, right away, on its
/// own thread (the pass blocks on subprocesses and on notifications).
#[tauri::command]
pub async fn markets_alerts_test(app: AppHandle) -> Result<Vec<RuleReport>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let sound = crate::background_schedule::sound_preference(&app);
        let _ = tx.send(guarded_pass(&app, sound));
    });
    rx.await.map_err(|_| "The alerts check stopped unexpectedly".to_string())?
}

/// What Markets › Alerts shows about background checking.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundStatus {
    pub background_enabled: bool,
    pub paused: bool,
    /// A pass is running now.
    pub running: bool,
    /// Seconds since the last background pass started (this launch).
    pub last_run_secs_ago: Option<u64>,
    pub interval_secs: u64,
    /// The Markets extension is installed and active.
    pub available: bool,
}

#[tauri::command(async)]
pub fn markets_alerts_status(app: AppHandle) -> Result<BackgroundStatus, String> {
    let path = alerts_path(&app)?;
    let file = {
        let _guard = FILE_LOCK.lock().map_err(|_| "Alerts are unavailable")?;
        read_file(&path)?
    };
    Ok(BackgroundStatus {
        background_enabled: file.background_enabled,
        paused: file.alerts_paused,
        running: RUNNING.load(Ordering::SeqCst),
        last_run_secs_ago: LAST_RUN.lock().ok().and_then(|l| l.map(|at| at.elapsed().as_secs())),
        interval_secs: INTERVAL.as_secs(),
        available: crate::markets::feature_available(&app),
    })
}

/// Start or stop background alert checks (the explicit opt-in).
#[tauri::command(async)]
pub fn markets_alerts_set_background(app: AppHandle, enabled: bool) -> Result<AlertsFile, String> {
    let file = set_background(&alerts_path(&app)?, enabled)?;
    announce(&app);
    Ok(file)
}

/// Pause or resume alerts (Markets › Alerts and the menu bar).
#[tauri::command(async)]
pub fn markets_alerts_set_paused(app: AppHandle, paused: bool) -> Result<AlertsFile, String> {
    let file = set_paused(&alerts_path(&app)?, paused)?;
    announce(&app);
    Ok(file)
}

// --- Notification click → Markets at that coin/address ----------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenTarget {
    pub coin: Option<String>,
    pub address: Option<String>,
    #[serde(skip)]
    window_label: Option<String>,
}

static PENDING_OPEN: Mutex<Option<OpenTarget>> = Mutex::new(None);

/// `<rule id>:<coin|address>` → target.
pub(crate) fn parse_identifier(rest: &str) -> Option<OpenTarget> {
    let (id, target) = rest.split_once(':')?;
    if !valid_id(id) {
        return None;
    }
    if is_address(target) {
        Some(OpenTarget { coin: None, address: Some(target.into()), window_label: None })
    } else if is_coin(target) {
        Some(OpenTarget { coin: Some(target.into()), address: None, window_label: None })
    } else {
        None
    }
}

pub(crate) fn open_from_notification(app: &AppHandle, rest: &str) {
    let Some(mut target) = parse_identifier(rest) else { return };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let mut windows = handle.webview_windows();
        windows.retain(|label, _| crate::window::is_workspace_window(label));
        let window: Option<&WebviewWindow> = windows
            .values()
            .find(|w| w.is_focused().unwrap_or(false))
            .or_else(|| windows.get("main"))
            .or_else(|| windows.values().min_by_key(|w| w.label()));
        target.window_label = window.map(|w| w.label().to_string());
        if let Ok(mut pending) = PENDING_OPEN.lock() {
            *pending = Some(target);
        }
        if let Some(window) = window {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = window.emit(OPEN_EVENT, ());
        } else {
            // The new window takes the request when it mounts.
            let _ = crate::window::open_new_window(&handle);
        }
    });
}

/// The window chosen for a notification click takes the pending target.
#[tauri::command]
pub fn markets_alerts_take_open(app: AppHandle, window: WebviewWindow) -> Option<OpenTarget> {
    let mut pending = PENDING_OPEN.lock().ok()?;
    let mine = pending.as_ref().is_some_and(|target| {
        target
            .window_label
            .as_deref()
            .is_none_or(|label| label == window.label() || app.get_webview_window(label).is_none())
    });
    if mine {
        pending.take()
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn background_checks_are_opt_in_and_can_be_stopped() {
        let dir = std::env::temp_dir().join(format!("ante-alerts-optin-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        assert!(!background_wanted(&path), "no file: nothing runs");
        // A file from before the flag (rules on, not paused) stays off.
        std::fs::write(&path, r#"{"schemaVersion":1,"rules":[{"id":"a","kind":"priceAbove","coin":"BTC","threshold":1}]}"#).unwrap();
        assert!(!read_file(&path).unwrap().background_enabled);
        assert!(!background_wanted(&path));
        set_background(&path, true).unwrap();
        assert!(background_wanted(&path));
        // Saving rules keeps the choice; pausing or stopping turns it off.
        let add = RuleChange::Add { rule: AlertRule { id: "b".into(), ..rule(AlertKind::PriceAbove, 1.0) } };
        assert!(change_rules(&path, add).unwrap().background_enabled);
        set_paused(&path, true).unwrap();
        assert!(!background_wanted(&path));
        set_paused(&path, false).unwrap();
        set_background(&path, false).unwrap();
        assert!(!background_wanted(&path));
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    fn rule(kind: AlertKind, threshold: f64) -> AlertRule {
        AlertRule {
            id: "r1".into(),
            kind,
            coin: Some("BTC".into()),
            address: None,
            threshold,
            enabled: true,
            armed: true,
            last_fired_at: None,
            last_checked_at: None,
            last_error: None,
        }
    }

    fn liq_rule(threshold: f64) -> AlertRule {
        AlertRule {
            coin: None,
            address: Some(format!("0x{}", "ab".repeat(20))),
            ..rule(AlertKind::LiqDistance, threshold)
        }
    }

    #[test]
    fn fires_once_per_crossing_and_rearms_after_clearing() {
        let mut r = rule(AlertKind::PriceAbove, 100.0);
        assert_eq!(step(&mut r, Ok(99.0), 1), Outcome::Armed);
        assert_eq!(step(&mut r, Ok(100.0), 2), Outcome::Fired);
        assert_eq!(r.last_fired_at, Some(2));
        assert!(!r.armed);
        // Still above: no repeat.
        assert_eq!(step(&mut r, Ok(105.0), 3), Outcome::Waiting);
        // Dips inside the hysteresis band (0.2 %): still not re-armed.
        assert_eq!(step(&mut r, Ok(99.9), 4), Outcome::Waiting);
        assert_eq!(step(&mut r, Ok(100.1), 5), Outcome::Waiting);
        // Clears the band: re-arms, then a new crossing fires again.
        assert_eq!(step(&mut r, Ok(99.7), 6), Outcome::Rearmed);
        assert_eq!(step(&mut r, Ok(101.0), 7), Outcome::Fired);
        assert_eq!(r.last_fired_at, Some(7));
    }

    #[test]
    fn below_and_liquidation_rules_fire_on_the_low_side() {
        let mut r = rule(AlertKind::PriceBelow, 50.0);
        assert_eq!(step(&mut r, Ok(51.0), 1), Outcome::Armed);
        assert_eq!(step(&mut r, Ok(49.0), 2), Outcome::Fired);
        assert_eq!(step(&mut r, Ok(50.05), 3), Outcome::Waiting);
        assert_eq!(step(&mut r, Ok(50.2), 4), Outcome::Rearmed);

        let mut l = liq_rule(10.0);
        assert_eq!(step(&mut l, Ok(12.0), 1), Outcome::Armed);
        assert_eq!(step(&mut l, Ok(9.0), 2), Outcome::Fired);
        assert_eq!(step(&mut l, Ok(10.5), 3), Outcome::Waiting);
        assert_eq!(step(&mut l, Ok(11.5), 4), Outcome::Rearmed);
        // A closed position (no positions: +∞) clears.
        let mut l = liq_rule(10.0);
        l.armed = false;
        assert_eq!(step(&mut l, Ok(f64::INFINITY), 5), Outcome::Rearmed);
    }

    #[test]
    fn unavailable_never_fires_or_rearms() {
        let mut r = rule(AlertKind::PriceAbove, 100.0);
        assert_eq!(step(&mut r, Err("down".into()), 1), Outcome::Unavailable);
        assert!(r.armed && r.last_fired_at.is_none());
        assert_eq!(r.last_error.as_deref(), Some("down"));
        r.armed = false;
        assert_eq!(step(&mut r, Err("down".into()), 2), Outcome::Unavailable);
        assert!(!r.armed, "a failed fetch must not re-arm");
        assert_eq!(step(&mut r, Ok(f64::NAN), 3), Outcome::Unavailable);
        assert!(!r.armed);
        // A disabled rule is untouched.
        let mut d = rule(AlertKind::PriceAbove, 1.0);
        d.enabled = false;
        assert_eq!(step(&mut d, Ok(5.0), 4), Outcome::Disabled);
        assert!(d.armed && d.last_checked_at.is_none());
    }

    #[test]
    fn notification_text_uses_display_labels() {
        let mut r = rule(AlertKind::PriceAbove, 100.0);
        r.coin = Some("xyz:TSLA".into());
        let (subtitle, body) = describe_fire(&r, 101.5);
        assert!(subtitle.starts_with("TSLA above") && !subtitle.contains("xyz"), "{subtitle}");
        assert!(body.starts_with("TSLA is at") && !body.contains("xyz"), "{body}");
        r.coin = Some("kPEPE".into());
        r.kind = AlertKind::Change24h;
        let (subtitle, _) = describe_fire(&r, 5.0);
        assert_eq!(subtitle, "PEPE \u{00d7}1000 moved 5.0 % in 24h");
        let mut l = liq_rule(10.0);
        l.coin = Some("xyz:NVDA".into());
        assert!(describe_fire(&l, 8.0).1.starts_with("The NVDA position"));
    }

    #[test]
    fn one_429_stops_the_rest_of_the_pass() {
        let mut guard = RateLimitGuard::default();
        let mut calls = 0;
        let limited = bridge::rate_limit_error(20);
        let first = guard.call("hl_markets", &json!({}), |_, _| {
            calls += 1;
            Err(limited.clone())
        });
        let reason = first.unwrap_err();
        assert!(reason.contains("rate limiting") && !reason.starts_with('{'), "{reason}");
        let second = guard.call("hl_market", &json!({}), |_, _| {
            calls += 1;
            Ok("{}".into())
        });
        assert_eq!(second.unwrap_err(), reason);
        assert_eq!(calls, 1, "no further call goes out after a 429");
        // Other failures do not stop the pass.
        let mut guard = RateLimitGuard::default();
        assert!(guard.call("hl_markets", &json!({}), |_, _| Err("down".into())).is_err());
        assert_eq!(guard.call("hl_market", &json!({}), |_, _| Ok("ok".into())).unwrap(), "ok");
    }

    #[test]
    fn funding_is_compared_in_percent_apr_like_the_view() {
        // 0.00125 %/h (calm baseline) ≈ 10.95 % APR, as the server documents.
        assert!((funding_apr_pct(0.0000125) - 10.95).abs() < 1e-9);
        let reading = CoinReading { funding: Some(-0.0001), ..Default::default() };
        let apr = coin_metric(AlertKind::Funding, &reading).unwrap();
        assert!((apr - 87.6).abs() < 1e-9, "{apr}");
        let mut r = rule(AlertKind::Funding, 50.0);
        assert_eq!(step(&mut r, Ok(apr), 1), Outcome::Fired);
        let change = CoinReading { change24h: Some(-0.031), ..Default::default() };
        assert!((coin_metric(AlertKind::Change24h, &change).unwrap() - 3.1).abs() < 1e-9);
        assert!(coin_metric(AlertKind::PriceAbove, &CoinReading::default()).is_err());
    }

    #[test]
    fn liquidation_distance_uses_mark_from_value_over_size() {
        let text = json!({"fetchedAt": "2026-11-11T00:00:00Z", "positions": [
            {"coin": "BTC", "size": -2.0, "value": 200000.0, "liquidation": 110000.0},
            {"coin": "ETH", "size": 10.0, "value": 30000.0, "liquidation": 2850.0},
            {"coin": "SOL", "size": 5.0, "value": 500.0, "liquidation": null}
        ]})
        .to_string();
        let positions = parse_address(&text).unwrap();
        assert_eq!(positions[0].mark, Some(100000.0));
        // BTC 10 %, ETH 5 % → min 5 %.
        assert!((address_metric(&positions, None).unwrap() - 5.0).abs() < 1e-9);
        assert!((address_metric(&positions, Some("btc")).unwrap() - 10.0).abs() < 1e-9);
        assert_eq!(address_metric(&positions, Some("SOL")).unwrap(), f64::INFINITY);
        assert_eq!(address_metric(&[], None).unwrap(), f64::INFINITY);
        assert!(parse_address(r#"{"positions":[]}"#).is_err(), "no timestamp");
    }

    #[test]
    fn evaluate_fetches_once_and_reports_failures_as_unavailable() {
        let mut rules = vec![
            rule(AlertKind::PriceAbove, 90000.0),
            AlertRule { id: "r2".into(), coin: Some("RARE".into()), ..rule(AlertKind::PriceBelow, 5.0) },
            AlertRule { id: "r3".into(), ..liq_rule(10.0) },
        ];
        let mut calls = Vec::new();
        let (reports, fires) = evaluate(&mut rules, 9, |tool, args| {
            calls.push((tool.to_string(), args.clone()));
            match tool {
                "hl_markets" => Ok(json!({"fetchedAt": "x", "markets": [
                    {"coin": "BTC", "price": 97000.0, "change24h": 0.01, "funding": 0.00001}
                ]})
                .to_string()),
                "hl_market" => Ok(json!({"fetchedAt": "x", "coin": "RARE",
                    "stats": {"coin": "RARE", "price": 4.0}})
                .to_string()),
                _ => Err(r#"{"status":"unavailable","error":"Hyperliquid is unreachable."}"#.into()),
            }
        });
        let tools: Vec<&str> = calls.iter().map(|(t, _)| t.as_str()).collect();
        assert_eq!(tools, ["hl_markets", "hl_market", "hl_address"]);
        assert_eq!(calls[1].1["sections"], json!(["stats"]));
        assert_eq!(reports[0].outcome, Outcome::Fired);
        assert_eq!(reports[1].outcome, Outcome::Fired);
        assert_eq!(reports[2].outcome, Outcome::Unavailable);
        assert!(rules[2].armed);
        assert_eq!(fires.len(), 2);
        assert_eq!(fires[0].value, 97000.0);

        // The whole list failing makes every coin rule unavailable.
        let mut rules = vec![rule(AlertKind::PriceAbove, 1.0)];
        let (reports, fires) = evaluate(&mut rules, 10, |_, _| Err("down".into()));
        assert_eq!(reports[0].outcome, Outcome::Unavailable);
        assert!(fires.is_empty() && rules[0].armed);
    }

    fn add(rule: AlertRule) -> RuleChange {
        RuleChange::Add { rule }
    }

    fn edit(rule: AlertRule) -> RuleChange {
        RuleChange::Edit { rule }
    }

    #[test]
    fn a_change_leaves_alone_what_another_window_did() {
        let (dir, path) = temp_file();
        let named = |id: &str, threshold| AlertRule { id: id.into(), ..rule(AlertKind::PriceAbove, threshold) };
        let ids = |file: &AlertsFile| file.rules.iter().map(|r| r.id.clone()).collect::<Vec<_>>();
        change_rules(&path, add(named("btc", 1.0))).unwrap();
        // Another window adds one, then this one switches its own off.
        change_rules(&path, add(named("eth", 2.0))).unwrap();
        let file = change_rules(&path, RuleChange::Enable { id: "btc".into(), enabled: false }).unwrap();
        assert_eq!(ids(&file), ["btc", "eth"]);
        // An edit form that was opened while the alert was on does not turn it on again.
        let file = change_rules(&path, edit(named("btc", 5.0))).unwrap();
        assert!(!file.rules[0].enabled && file.rules[0].threshold == 5.0);
        // Deleted elsewhere: neither the switch nor an open form brings it back.
        change_rules(&path, RuleChange::Remove { id: "btc".into() }).unwrap();
        assert!(change_rules(&path, RuleChange::Enable { id: "btc".into(), enabled: true }).is_err());
        assert_eq!(change_rules(&path, edit(named("btc", 6.0))), Err(GONE.to_string()));
        let file = change_rules(&path, RuleChange::Remove { id: "btc".into() }).unwrap();
        assert_eq!(ids(&file), ["eth"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_webview_can_name_every_change() {
        for text in [
            r#"{"kind":"add","rule":{"id":"a","kind":"priceAbove","coin":"BTC","threshold":1}}"#,
            r#"{"kind":"edit","rule":{"id":"a","kind":"priceAbove","coin":"BTC","threshold":1}}"#,
            r#"{"kind":"enable","id":"a","enabled":false}"#,
            r#"{"kind":"remove","id":"a"}"#,
        ] {
            serde_json::from_str::<RuleChange>(text).unwrap();
        }
    }

    fn temp_file() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ante-alerts-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        (dir, path)
    }

    #[test]
    fn pause_flag_written_by_the_menu_bar_survives_saves_and_passes() {
        let (dir, path) = temp_file();
        let saved = change_rules(&path, add(rule(AlertKind::PriceAbove, 100.0))).unwrap();
        assert!(!saved.alerts_paused);
        set_paused(&path, true).unwrap();
        assert!(read_file(&path).unwrap().alerts_paused);
        let saved = change_rules(&path, edit(rule(AlertKind::PriceAbove, 200.0))).unwrap();
        assert!(saved.alerts_paused);
        let fire = Fire { rule: saved.rules[0].clone(), value: 250.0 };
        // A pause during a pass's fetch suppresses its notifications.
        assert!(persist_state(&path, &saved.rules, vec![fire]).unwrap().is_empty());
        assert_eq!(read_paused(&path), Some(true));
        // Pausing before any rule exists creates the file.
        let (dir2, fresh) = temp_file();
        assert_eq!(read_paused(&fresh), None);
        set_paused(&fresh, true).unwrap();
        assert_eq!(read_paused(&fresh), Some(true));
        let _ = std::fs::remove_dir_all(dir2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn saving_keeps_engine_state_only_for_unchanged_conditions() {
        let (dir, path) = temp_file();
        let saved = change_rules(&path, add(rule(AlertKind::PriceAbove, 100.0))).unwrap();
        assert_eq!(saved.schema_version, 1);
        // The engine fires it.
        let mut evaluated = saved.rules.clone();
        step(&mut evaluated[0], Ok(150.0), 5);
        let kept = persist_state(
            &path,
            &evaluated,
            vec![Fire { rule: evaluated[0].clone(), value: 150.0 }],
        )
        .unwrap();
        assert_eq!(kept.len(), 1);
        let on_disk = read_file(&path).unwrap();
        assert!(!on_disk.rules[0].armed && on_disk.rules[0].last_fired_at == Some(5));
        // The UI re-saves the same rule (state comes from disk, not the UI).
        let mut incoming = rule(AlertKind::PriceAbove, 100.0);
        incoming.armed = true;
        let again = change_rules(&path, edit(incoming)).unwrap();
        assert!(!again.rules[0].armed && again.rules[0].last_fired_at == Some(5));
        // A changed threshold starts fresh.
        let changed = change_rules(&path, edit(rule(AlertKind::PriceAbove, 120.0))).unwrap();
        assert!(changed.rules[0].armed && changed.rules[0].last_fired_at.is_none());
        // A fire for a rule the UI changed meanwhile is dropped.
        let kept = persist_state(
            &path,
            &evaluated,
            vec![Fire { rule: evaluated[0].clone(), value: 150.0 }],
        )
        .unwrap();
        assert!(kept.is_empty());
        assert!(read_file(&path).unwrap().rules[0].armed);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_rules_and_unreadable_files_are_refused() {
        let (dir, path) = temp_file();
        for bad in [
            AlertRule { id: "bad id".into(), ..rule(AlertKind::PriceAbove, 1.0) },
            rule(AlertKind::PriceAbove, 0.0),
            rule(AlertKind::PriceAbove, f64::NAN),
            AlertRule { coin: None, ..rule(AlertKind::Funding, 1.0) },
            AlertRule { coin: Some("BTC/USD".into()), ..rule(AlertKind::Funding, 1.0) },
            AlertRule { address: Some("0x12".into()), ..liq_rule(5.0) },
            liq_rule(150.0),
        ] {
            assert!(change_rules(&path, add(bad.clone())).is_err(), "{bad:?}");
            assert!(change_rules(&path, edit(bad.clone())).is_err(), "{bad:?}");
        }
        assert!(!path.exists());
        change_rules(&path, add(rule(AlertKind::PriceAbove, 1.0))).unwrap();
        assert!(change_rules(&path, add(rule(AlertKind::PriceBelow, 1.0))).is_err(), "same id");
        for text in ["{nope", r#"{"schemaVersion":2,"rules":[]}"#, r#"{"rules":[]}"#] {
            std::fs::write(&path, text).unwrap();
            assert!(read_file(&path).is_err());
            assert!(change_rules(&path, RuleChange::Remove { id: "r1".into() }).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "left untouched");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn notification_identifiers_round_trip_to_a_target() {
        let address = format!("0x{}", "ab".repeat(20));
        assert_eq!(parse_identifier("r1:BTC").unwrap().coin.as_deref(), Some("BTC"));
        assert_eq!(
            parse_identifier(&format!("r1:{address}")).unwrap().address.as_deref(),
            Some(address.as_str())
        );
        assert_eq!(parse_identifier("xyz:@107").unwrap().coin.as_deref(), Some("@107"));
        assert!(parse_identifier("r1").is_none());
        assert!(parse_identifier("bad id:BTC").is_none());
        assert!(parse_identifier("r1:BTC/x").is_none());
        let (subtitle, body) = describe_fire(&rule(AlertKind::PriceAbove, 97000.0), 97123.4);
        assert_eq!(subtitle, "BTC above 97,000");
        assert!(body.contains("97,123"));
    }
}
