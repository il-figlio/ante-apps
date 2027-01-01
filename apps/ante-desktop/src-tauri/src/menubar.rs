//! Customizable menu bar (Milestone H, H-3): the pure half.
//!
//! `menubar.json` in the app data directory holds an ordered list of
//! `{ itemId, enabled }`, an optional title item (the text shown next to the
//! icon), the Markets ticker coins and an `enabled` switch for the macOS icon.
//! This file owns the config format (parse, migrate, normalize, atomic save),
//! which entries a config produces, title formatting and the refresh gate.
//! `tray.rs` is the Tauri glue around it. Nothing here touches Tauri, so the
//! tests run without a window.
//!
//! Item ids: the built-ins in [`BUILTIN`] plus plugin items namespaced
//! `plugin:<plugin id>:<item id>` (from a plugin manifest's `menuBar[]`).
//!
//! Quick actions (Milestone I, I-4): with `quickActions` on (the default; a
//! file without the key reads as on, and the version stays 1) the Notes,
//! Automations and Markets entries carry submenu rows ([`Entry::children`])
//! whose ids start with [`QUICK_PREFIX`]; see [`QuickAction`].

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

pub const FILE: &str = "menubar.json";
pub const VERSION: u32 = 1;

pub const SHOW_APP: &str = "show-app";
pub const NEW_SESSION: &str = "new-session";
pub const QUICK_COMPOSER: &str = "quick-composer";
pub const OPEN_MARKETS: &str = "open-markets";
pub const OPEN_NOTES: &str = "open-notes";
pub const OPEN_AUTOMATIONS: &str = "open-automations";
pub const RUNNING_SESSIONS: &str = "running-sessions";
pub const NEXT_REMINDER: &str = "next-reminder";
pub const PAUSE_ALERTS: &str = "pause-alerts";
/// Shows the Markets ticker text as a menu row; it is also a title source.
pub const MARKETS_TICKER: &str = "markets-ticker";

pub const BUILTIN: [&str; 10] = [
    SHOW_APP,
    NEW_SESSION,
    QUICK_COMPOSER,
    OPEN_MARKETS,
    OPEN_NOTES,
    OPEN_AUTOMATIONS,
    RUNNING_SESSIONS,
    NEXT_REMINDER,
    PAUSE_ALERTS,
    MARKETS_TICKER,
];

/// Nothing refreshes faster than this, whatever a plugin asks for.
pub const MIN_INTERVAL_SEC: u64 = 15;
pub const TICKER_INTERVAL_SEC: u64 = 30;
pub const MAX_COINS: usize = 5;
pub const DEFAULT_COIN: &str = "BTC";
/// Plugin values are one short line in the menu bar.
pub const MAX_VALUE_CHARS: usize = 40;
/// How often the runtime wakes. A gap far beyond this means the Mac slept.
pub const TICK_MS: i64 = 5_000;
pub const SLEEP_GAP_MS: i64 = 45_000;
const MAX_ITEMS: usize = 64;
const MAX_ID_LEN: usize = 140;
pub const DASH: &str = "—";
/// Submenu rows list at most this many automations or coins.
pub const MAX_QUICK_ROWS: usize = 8;
/// Ids of quick-action submenu rows.
pub const QUICK_PREFIX: &str = "qa:";

// ---------------------------------------------------------------------------
// Config

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemPref {
    pub item_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuBarConfig {
    pub version: u32,
    /// Whether the app's own menu bar item is shown (macOS; the Windows tray
    /// always exists because it is the way back to hidden windows).
    pub enabled: bool,
    pub items: Vec<ItemPref>,
    pub title_item_id: Option<String>,
    pub ticker_coins: Vec<String>,
    /// Notes, Automations and Markets show their quick actions as submenus.
    #[serde(default = "default_true")]
    pub quick_actions: bool,
}

fn default_true() -> bool {
    true
}

impl Default for MenuBarConfig {
    fn default() -> Self {
        normalize(MenuBarConfig {
            version: VERSION,
            enabled: cfg!(windows),
            items: Vec::new(),
            title_item_id: None,
            ticker_coins: vec![DEFAULT_COIN.to_string()],
            quick_actions: true,
        })
    }
}

fn default_enabled(id: &str) -> bool {
    id != MARKETS_TICKER
}

/// `plugin:<id>:<item>` where both parts are manifest ids.
pub fn is_plugin_item_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("plugin:") else { return false };
    let mut parts = rest.split(':');
    let (Some(plugin), Some(item), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    valid_part(plugin) && valid_part(item)
}

fn valid_part(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && id.len() <= 64
}

pub fn plugin_item_id(plugin_id: &str, item_id: &str) -> String {
    format!("plugin:{plugin_id}:{item_id}")
}

pub fn is_known_shape(id: &str) -> bool {
    id.len() <= MAX_ID_LEN && (BUILTIN.contains(&id) || is_plugin_item_id(id))
}

/// A coin as Hyperliquid names it (`BTC`, `kPEPE`, `xyz:TSLA`): short, no
/// whitespace or control characters.
pub fn sanitize_coin(raw: &str) -> Option<String> {
    let coin = raw.trim();
    let ok = !coin.is_empty()
        && coin.len() <= 16
        && coin
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | ':' | '_'));
    ok.then(|| coin.to_string())
}

/// Drops unknown/duplicate ids, keeps plugin prefs even while the plugin is
/// absent (it may come back), appends any built-in the file lacks, and keeps
/// the title and coins sane. Idempotent.
pub fn normalize(mut config: MenuBarConfig) -> MenuBarConfig {
    config.version = VERSION;
    let mut seen = std::collections::BTreeSet::new();
    config
        .items
        .retain(|item| is_known_shape(&item.item_id) && seen.insert(item.item_id.clone()));
    config.items.truncate(MAX_ITEMS);
    for id in BUILTIN {
        if !seen.contains(id) {
            config.items.push(ItemPref { item_id: id.to_string(), enabled: default_enabled(id) });
        }
    }
    config.title_item_id = config.title_item_id.filter(|id| is_known_shape(id));
    let mut coins: Vec<String> = Vec::new();
    for coin in config.ticker_coins.iter().filter_map(|c| sanitize_coin(c)) {
        if !coins.iter().any(|c| c.eq_ignore_ascii_case(&coin)) {
            coins.push(coin);
        }
    }
    coins.truncate(MAX_COINS);
    if coins.is_empty() {
        coins.push(DEFAULT_COIN.to_string());
    }
    config.ticker_coins = coins;
    config
}

/// Parses `menubar.json`. Unversioned files (v0) may list bare id strings in
/// `items` (all enabled) and call the title `title`; both migrate to v1.
/// A file from a newer app version is an error (the caller keeps defaults and
/// does not overwrite it).
pub fn parse(text: &str) -> Result<MenuBarConfig, String> {
    let value: Value = serde_json::from_str(text).map_err(|e| format!("menubar.json: {e}"))?;
    let object = value.as_object().ok_or("menubar.json is not an object")?;
    let version = object.get("version").and_then(Value::as_u64).unwrap_or(0);
    if version > u64::from(VERSION) {
        return Err(format!("menubar.json version {version} is newer than this app reads"));
    }
    let items = match object.get("items") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(list)) => list
            .iter()
            .filter_map(|entry| match entry {
                Value::String(id) => Some(ItemPref { item_id: id.clone(), enabled: true }),
                Value::Object(map) => Some(ItemPref {
                    item_id: map.get("itemId")?.as_str()?.to_string(),
                    enabled: map.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                }),
                _ => None,
            })
            .collect(),
        Some(_) => return Err("menubar.json: items must be a list".into()),
    };
    let title_item_id = object
        .get("titleItemId")
        .or_else(|| object.get("title"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let ticker_coins = object
        .get("tickerCoins")
        .or_else(|| object.get("coins"))
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let enabled = object.get("enabled").and_then(Value::as_bool).unwrap_or(cfg!(windows));
    let quick_actions = object.get("quickActions").and_then(Value::as_bool).unwrap_or(true);
    Ok(normalize(MenuBarConfig {
        version: VERSION,
        enabled,
        items,
        title_item_id,
        ticker_coins,
        quick_actions,
    }))
}

/// Missing, unreadable or newer-than-known files give the defaults.
pub fn load(path: &Path) -> MenuBarConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| parse(&text).ok())
        .unwrap_or_default()
}

/// Atomic: write a sibling temp file, then rename over the target.
pub fn save(path: &Path, config: &MenuBarConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::kept::before_replacing(path, |bytes| std::str::from_utf8(bytes).is_ok_and(|text| parse(text).is_ok()))?;
    let tmp = path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Plugin items the file does not list yet (a plugin was just trusted) join
/// at the end, enabled. Not written back until the user next saves.
pub fn with_plugin_items(mut config: MenuBarConfig, plugin_item_ids: &[String]) -> MenuBarConfig {
    for id in plugin_item_ids {
        if is_plugin_item_id(id) && !config.items.iter().any(|i| &i.item_id == id) {
            config.items.push(ItemPref { item_id: id.clone(), enabled: true });
        }
    }
    config
}

/// One thing a person, an agent or the watchlist changes.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Change {
    Enabled { on: bool },
    QuickActions { on: bool },
    Title { item_id: Option<String> },
    Coins { coins: Vec<String> },
    Item { item_id: String, on: bool },
    /// Puts the item on the other side of `past`, the row next to it on screen.
    Move { item_id: String, past: String, down: bool },
    /// Shows this coin first in the title and turns on all it needs.
    TickerCoin { coin: String },
}

pub fn apply(mut config: MenuBarConfig, change: Change) -> MenuBarConfig {
    let at = |items: &[ItemPref], id: &str| items.iter().position(|item| item.item_id == id);
    match change {
        Change::Enabled { on } => config.enabled = on,
        Change::QuickActions { on } => config.quick_actions = on,
        Change::Title { item_id } => config.title_item_id = item_id,
        Change::Coins { coins } => config.ticker_coins = coins,
        Change::Item { item_id, on } => {
            if let Some(i) = at(&config.items, &item_id) {
                config.items[i].enabled = on;
            }
        }
        Change::Move { item_id, past, down } => {
            if let (Some(a), Some(b)) = (at(&config.items, &item_id), at(&config.items, &past)) {
                // Already there when another window moved it meanwhile.
                if (a < b) == down {
                    config.items.swap(a, b);
                }
            }
        }
        Change::TickerCoin { coin } => {
            config.enabled = true;
            config.title_item_id = Some(MARKETS_TICKER.to_string());
            config.ticker_coins.retain(|c| !c.eq_ignore_ascii_case(&coin));
            config.ticker_coins.insert(0, coin);
            if let Some(i) = at(&config.items, MARKETS_TICKER) {
                config.items[i].enabled = true;
            }
        }
    }
    normalize(config)
}

/// Applies the change to what is set now and saves it. The caller holds the lock on `current`.
pub fn change(
    current: &mut Option<MenuBarConfig>,
    path: &Path,
    plugin_item_ids: &[String],
    change: Change,
) -> Result<(), String> {
    let config = current.clone().unwrap_or_else(|| load(path));
    let config = apply(with_plugin_items(config, plugin_item_ids), change);
    save(path, &config)?;
    *current = Some(config);
    Ok(())
}

// ---------------------------------------------------------------------------
// Entries

/// A plugin's `menuBar[]` item that is active (trusted + enabled).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginMenuItem {
    pub item_id: String,
    pub title: String,
    pub has_value: bool,
    pub interval_sec: u64,
}

/// An enabled automation the Automations submenu can run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickAutomation {
    pub id: String,
    pub name: String,
}

pub struct Context<'a> {
    pub markets_configured: bool,
    pub alerts_available: bool,
    pub alerts_paused: bool,
    pub quick_composer_available: bool,
    pub running_sessions: usize,
    /// Pre-formatted, e.g. "Review PR (in 12 min)"; None: nothing pending.
    pub next_reminder: Option<&'a str>,
    pub plugin_items: &'a [PluginMenuItem],
    /// Display text per item id (already staleness-checked).
    pub values: &'a HashMap<String, String>,
    /// Enabled automations, for the Automations submenu.
    pub automations: &'a [QuickAutomation],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub label: String,
    pub clickable: bool,
    /// Quick actions: the entry is a submenu whose first row is the entry
    /// itself. Empty for a plain row.
    pub children: Vec<Entry>,
}

fn entry(id: &str, label: impl Into<String>, clickable: bool) -> Entry {
    Entry { id: id.to_string(), label: label.into(), clickable, children: Vec::new() }
}

/// What a quick-action row asks for. The ids are `qa:<kind>[:<arg>]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuickAction {
    /// `new-item {itemKind}`: note, todo or ticket.
    NewItem(&'static str),
    /// `open-view {view: "notes", board: true}`.
    OpenBoard,
    /// `run-automation {id}`.
    RunAutomation(String),
    /// `open-view {view: "markets", coin}`.
    OpenCoin(String),
    /// Same as the Pause alerts item.
    ToggleAlerts,
}

const NEW_ITEMS: [(&str, &str); 3] = [("note", "New note"), ("todo", "New to-do"), ("ticket", "New ticket")];

pub fn quick_action(id: &str) -> Option<QuickAction> {
    let rest = id.strip_prefix(QUICK_PREFIX)?;
    if let Some(kind) = rest.strip_prefix("new-item:") {
        return NEW_ITEMS.iter().find(|(k, _)| *k == kind).map(|(k, _)| QuickAction::NewItem(k));
    }
    if rest == "open-board" {
        return Some(QuickAction::OpenBoard);
    }
    if rest == "pause-alerts" {
        return Some(QuickAction::ToggleAlerts);
    }
    if let Some(auto) = rest.strip_prefix("run-automation:").filter(|s| !s.is_empty()) {
        return Some(QuickAction::RunAutomation(auto.to_string()));
    }
    let coin = rest.strip_prefix("open-coin:").and_then(sanitize_coin)?;
    Some(QuickAction::OpenCoin(coin))
}

fn quick(id: &str, label: impl Into<String>) -> Entry {
    entry(&format!("{QUICK_PREFIX}{id}"), label, true)
}

fn short_label(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        return "Untitled automation".to_string();
    }
    if line.chars().count() > 32 {
        format!("{}…", line.chars().take(31).collect::<String>())
    } else {
        line.to_string()
    }
}

/// The submenu rows for a built-in, after the entry itself. Empty: no submenu.
fn quick_children(id: &str, ctx: &Context, config: &MenuBarConfig) -> Vec<Entry> {
    match id {
        OPEN_NOTES => {
            let mut rows: Vec<Entry> =
                NEW_ITEMS.iter().map(|(kind, label)| quick(&format!("new-item:{kind}"), *label)).collect();
            rows.push(quick("open-board", "Open board"));
            rows
        }
        OPEN_AUTOMATIONS => {
            let rows: Vec<Entry> = ctx
                .automations
                .iter()
                .take(MAX_QUICK_ROWS)
                .map(|a| quick(&format!("run-automation:{}", a.id), format!("Run {}", short_label(&a.name))))
                .collect();
            if rows.is_empty() {
                vec![entry(&format!("{QUICK_PREFIX}none"), "No enabled automations", false)]
            } else {
                rows
            }
        }
        OPEN_MARKETS => {
            let mut rows = Vec::new();
            if ctx.alerts_available {
                rows.push(quick(
                    "pause-alerts",
                    if ctx.alerts_paused { "Resume alerts" } else { "Pause alerts" },
                ));
            }
            rows.extend(
                config
                    .ticker_coins
                    .iter()
                    .take(MAX_QUICK_ROWS)
                    .map(|coin| quick(&format!("open-coin:{coin}"), format!("Open {coin}"))),
            );
            rows
        }
        _ => Vec::new(),
    }
}

/// Every id a row produces, submenu rows included (for the diff gate).
pub fn entries_key(entries: &[Entry]) -> String {
    fn push(out: &mut Vec<String>, entry: &Entry, depth: usize) {
        out.push(format!("{depth}\u{1}{}\u{1}{}\u{1}{}", entry.id, entry.label, entry.clickable));
        for child in &entry.children {
            push(out, child, depth + 1);
        }
    }
    let mut out = Vec::new();
    for entry in entries {
        push(&mut out, entry, 0);
    }
    out.join("\u{2}")
}

/// The menu rows `config` produces now: enabled items in order, minus those
/// that do not apply (Markets not configured, no alerts file, plugin gone).
pub fn entries(config: &MenuBarConfig, ctx: &Context) -> Vec<Entry> {
    let mut out = Vec::new();
    for pref in config.items.iter().filter(|p| p.enabled) {
        let id = pref.item_id.as_str();
        match id {
            SHOW_APP => out.push(entry(id, "Show Ante Desktop", true)),
            NEW_SESSION => out.push(entry(id, "New session", true)),
            QUICK_COMPOSER if ctx.quick_composer_available => {
                out.push(entry(id, "Quick composer", true))
            }
            OPEN_MARKETS if ctx.markets_configured => out.push(entry(id, "Open Markets", true)),
            OPEN_NOTES => out.push(entry(id, "Open Notes", true)),
            OPEN_AUTOMATIONS => out.push(entry(id, "Open Automations", true)),
            RUNNING_SESSIONS => out.push(entry(
                id,
                match ctx.running_sessions {
                    0 => "No running sessions".to_string(),
                    1 => "1 running session".to_string(),
                    n => format!("{n} running sessions"),
                },
                true,
            )),
            NEXT_REMINDER => out.push(match ctx.next_reminder {
                Some(text) => entry(id, format!("Next reminder: {text}"), true),
                None => entry(id, "No reminders", false),
            }),
            PAUSE_ALERTS if ctx.alerts_available => out.push(entry(
                id,
                if ctx.alerts_paused { "Resume alerts" } else { "Pause alerts" },
                true,
            )),
            MARKETS_TICKER if ctx.markets_configured => out.push(entry(
                id,
                ctx.values.get(id).map_or(DASH, String::as_str),
                false,
            )),
            _ => {
                if let Some(item) = ctx.plugin_items.iter().find(|i| i.item_id == id) {
                    let label = if item.has_value {
                        let value = ctx.values.get(id).map_or(DASH, String::as_str);
                        format!("{}: {value}", item.title)
                    } else {
                        item.title.clone()
                    };
                    out.push(entry(id, label, true));
                }
            }
        }
    }
    if config.quick_actions {
        for row in out.iter_mut() {
            row.children = quick_children(&row.id, ctx, config);
        }
    }
    out
}

/// The title next to the icon: the chosen item's display text, `—` while it
/// has none (never a stale number), nothing when the item does not apply.
pub fn title_text(config: &MenuBarConfig, ctx: &Context) -> Option<String> {
    let id = config.title_item_id.as_deref()?;
    let applies = if id == MARKETS_TICKER {
        ctx.markets_configured
    } else {
        ctx.plugin_items.iter().any(|i| i.item_id == id && i.has_value)
    };
    applies.then(|| ctx.values.get(id).cloned().unwrap_or_else(|| DASH.to_string()))
}

// ---------------------------------------------------------------------------
// Title formatting

/// 97123 -> "97.1k", 3456 -> "3.46k", 123.456 -> "123.5", 0.4567 -> "0.4567".
pub fn compact_price(price: f64) -> String {
    if !price.is_finite() {
        return DASH.to_string();
    }
    let a = price.abs();
    if a >= 1e9 {
        format!("{:.2}B", price / 1e9)
    } else if a >= 1e6 {
        format!("{:.2}M", price / 1e6)
    } else if a >= 1e4 {
        format!("{:.1}k", price / 1e3)
    } else if a >= 1e3 {
        format!("{:.2}k", price / 1e3)
    } else if a >= 100.0 {
        format!("{price:.1}")
    } else if a >= 1.0 {
        format!("{price:.2}")
    } else if a >= 0.01 {
        format!("{price:.4}")
    } else {
        format!("{price:.6}")
    }
}

/// `fraction` is 0.012 for +1.2%. "▲1.2%", "▼0.8%", "0.0%" when it rounds to 0.
pub fn compact_change(fraction: f64) -> String {
    if !fraction.is_finite() {
        return DASH.to_string();
    }
    let pct = fraction * 100.0;
    if pct.abs() >= 100.0 {
        return format!("{}{:.0}%", if pct > 0.0 { "▲" } else { "▼" }, pct.abs());
    }
    let rounded = (pct.abs() * 10.0).round() / 10.0;
    if rounded == 0.0 {
        "0.0%".to_string()
    } else {
        format!("{}{rounded:.1}%", if pct > 0.0 { "▲" } else { "▼" })
    }
}

/// One coin: "BTC 97.1k ▲1.2%". A missing price is "BTC —"; a missing change
/// is left out.
pub fn coin_text(coin: &str, price: Option<f64>, change: Option<f64>) -> String {
    match price.filter(|p| p.is_finite()) {
        None => format!("{coin} {DASH}"),
        Some(price) => match change.filter(|c| c.is_finite()) {
            Some(change) => format!("{coin} {} {}", compact_price(price), compact_change(change)),
            None => format!("{coin} {}", compact_price(price)),
        },
    }
}

/// A builder-market name (`xyz:TSLA`): a lower-case venue, a colon, the asset.
fn split_builder(coin: &str) -> Option<(&str, &str)> {
    let (dex, asset) = coin.split_once(':')?;
    let venue_ok = dex.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        && dex.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    (venue_ok && !asset.is_empty()).then_some((dex, asset))
}

/// How a coin reads in the menu bar and the Markets view: never with a builder
/// prefix, and a k-prefixed market (price per 1000 units) as `PEPE ×1000`.
/// `xyz:TSLA` → `TSLA`, `kPEPE` → `PEPE ×1000`, `BTC` → `BTC`.
pub fn display_coin(coin: &str) -> String {
    let asset = split_builder(coin).map_or(coin, |(_, asset)| asset);
    let mut chars = asset.chars();
    let scaled = chars.next() == Some('k')
        && asset.len() > 1
        && asset[1..].chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    if scaled {
        format!("{} \u{00d7}1000", &asset[1..])
    } else {
        asset.to_string()
    }
}

/// Splits ticker coins into core perps (answered by one `hl_markets` list) and
/// builder markets (`dex:ASSET`, which that list does not hold).
pub fn split_ticker_coins(coins: &[String]) -> (Vec<String>, Vec<String>) {
    coins.iter().cloned().partition(|coin| split_builder(coin).is_none())
}

/// The `stats` object of an `hl_market` answer (a row with `coin`, `price`,
/// `mark`, `change24h`), or None when the answer has none.
pub fn stats_row(text: &str) -> Option<Value> {
    let root: Value = serde_json::from_str(text).ok()?;
    let stats = root.get("stats")?;
    (stats.get("coin").and_then(Value::as_str).is_some()).then(|| stats.clone())
}

/// Builds the ticker text for `coins` from an `hl_markets` answer
/// (`{ markets: [{ coin, price, change24h }] }`). Err when the answer is not
/// that shape or holds none of the coins.
pub fn ticker_from_markets(text: &str, coins: &[String]) -> Result<String, String> {
    ticker_from_rows(Some(text), &[], coins)
}

/// [`ticker_from_markets`] with extra rows (builder-market stats) next to the
/// list. `list` is None when no core perp was asked for.
pub fn ticker_from_rows(list: Option<&str>, extra: &[Value], coins: &[String]) -> Result<String, String> {
    let mut rows: Vec<Value> = match list {
        Some(text) => {
            let root: Value = serde_json::from_str(text).map_err(|_| "unreadable markets answer")?;
            root.get("markets")
                .and_then(Value::as_array)
                .ok_or("the markets list was missing")?
                .clone()
        }
        None => Vec::new(),
    };
    rows.extend(extra.iter().cloned());
    let mut parts = Vec::new();
    let mut found = false;
    for coin in coins {
        let row = rows.iter().find(|r| {
            r.get("coin").and_then(Value::as_str).is_some_and(|c| c.eq_ignore_ascii_case(coin))
        });
        match row {
            Some(row) => {
                let name = row.get("coin").and_then(Value::as_str).unwrap_or(coin);
                let price = row
                    .get("price")
                    .and_then(Value::as_f64)
                    .or_else(|| row.get("mark").and_then(Value::as_f64));
                found |= price.is_some();
                parts.push(coin_text(&display_coin(name), price, row.get("change24h").and_then(Value::as_f64)));
            }
            None => parts.push(coin_text(&display_coin(coin), None, None)),
        }
    }
    if !found {
        return Err("none of the coins have a price".into());
    }
    Ok(parts.join("  "))
}

/// A plugin value command's answer: a string, or `{ "text": "..." }`
/// (`value` is accepted too). One trimmed line of at most 40 characters.
pub fn plugin_value_text(output: &Value) -> Result<String, String> {
    let raw = match output {
        Value::String(s) => s.as_str(),
        Value::Object(map) => map
            .get("text")
            .or_else(|| map.get("value"))
            .and_then(Value::as_str)
            .ok_or("the value command must answer a string or {\"text\": ...}")?,
        _ => return Err("the value command must answer a string or {\"text\": ...}".into()),
    };
    let line: String = raw.lines().next().unwrap_or("").trim().chars().filter(|c| !c.is_control()).collect();
    if line.is_empty() {
        return Err("the value command answered no text".into());
    }
    if line.chars().count() > MAX_VALUE_CHARS {
        let cut: String = line.chars().take(MAX_VALUE_CHARS - 1).collect();
        return Ok(format!("{cut}…"));
    }
    Ok(line)
}

// ---------------------------------------------------------------------------
// Refresh gating

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    /// Fetch now.
    Run,
    /// Too soon for this item's interval.
    Wait,
    /// The gap since the last tick says the Mac slept: do nothing this tick
    /// (values age out to "—" on their own; the next tick refreshes).
    Slept,
}

/// Wall-clock milliseconds throughout (a monotonic clock stops while the Mac
/// sleeps, which would hide exactly the gap this looks for).
pub fn gate(last_tick_ms: Option<i64>, now_ms: i64, last_attempt_ms: Option<i64>, interval_sec: u64) -> Gate {
    if last_tick_ms.is_some_and(|t| now_ms - t > SLEEP_GAP_MS) {
        return Gate::Slept;
    }
    let interval_ms = (interval_sec.max(MIN_INTERVAL_SEC) as i64) * 1000;
    match last_attempt_ms {
        Some(attempt) if now_ms >= attempt && now_ms - attempt < interval_ms => Gate::Wait,
        _ => Gate::Run,
    }
}

/// The value to show: the text while it is at most two intervals old, else
/// `—`. A failure (`text: None`) is `—` too.
pub fn display_value(text: Option<&str>, fetched_at_ms: i64, now_ms: i64, interval_sec: u64) -> String {
    let max_age = (interval_sec.max(MIN_INTERVAL_SEC) as i64) * 2000;
    match text {
        Some(text) if now_ms >= fetched_at_ms && now_ms - fetched_at_ms <= max_age => text.to_string(),
        _ => DASH.to_string(),
    }
}

/// "in 12 min" style relative time for the Next reminder row.
pub fn relative_due(due_ms: i64, now_ms: i64) -> String {
    let delta = due_ms - now_ms;
    if delta <= 0 {
        return "due now".to_string();
    }
    let minutes = (delta + 59_999) / 60_000;
    if minutes < 60 {
        format!("in {minutes} min")
    } else if minutes < 48 * 60 {
        let hours = (minutes + 30) / 60;
        format!("in {hours} h")
    } else {
        format!("in {} d", (minutes + 720) / 1440)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ids(config: &MenuBarConfig) -> Vec<&str> {
        config.items.iter().map(|i| i.item_id.as_str()).collect()
    }

    #[test]
    fn default_has_all_builtins_and_btc() {
        let config = MenuBarConfig::default();
        assert_eq!(ids(&config), BUILTIN.to_vec());
        assert_eq!(config.ticker_coins, vec!["BTC"]);
        assert_eq!(config.title_item_id, None);
        assert!(config.items.iter().any(|i| i.item_id == MARKETS_TICKER && !i.enabled));
        assert!(config.items.iter().any(|i| i.item_id == SHOW_APP && i.enabled));
    }

    #[test]
    fn a_change_keeps_what_others_set() {
        let dir = std::env::temp_dir().join(format!("ante-menubar-{}", uuid::Uuid::new_v4()));
        let path = dir.join(FILE);
        let mut current = None;
        let plugin = ["plugin:acme:status".to_string()];
        // The watchlist and a row's menu change the coins and the title while Settings is open.
        change(&mut current, &path, &plugin, Change::Coins { coins: vec!["SOL".into(), "HYPE".into()] }).unwrap();
        change(&mut current, &path, &plugin, Change::TickerCoin { coin: "hype".into() }).unwrap();
        change(&mut current, &path, &plugin, Change::Item { item_id: OPEN_NOTES.into(), on: false }).unwrap();
        change(&mut current, &path, &plugin, Change::QuickActions { on: false }).unwrap();
        let saved = load(&path);
        assert_eq!(current.as_ref(), Some(&saved));
        assert_eq!(saved.ticker_coins, vec!["hype", "SOL"]);
        assert_eq!(saved.title_item_id.as_deref(), Some(MARKETS_TICKER));
        assert!(saved.enabled && !saved.quick_actions);
        let on = |id: &str| saved.items.iter().find(|i| i.item_id == id).unwrap().enabled;
        assert!(on(MARKETS_TICKER) && !on(OPEN_NOTES));
        // A plugin item the file did not list yet can be switched off.
        change(&mut current, &path, &plugin, Change::Item { item_id: plugin[0].clone(), on: false }).unwrap();
        assert!(load(&path).items.iter().any(|i| i.item_id == plugin[0] && !i.enabled));
        // After a restart the file is what a change starts from.
        change(&mut None, &path, &plugin, Change::Title { item_id: None }).unwrap();
        assert_eq!(load(&path).title_item_id, None);
        assert_eq!(load(&path).ticker_coins, vec!["hype", "SOL"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn moving_twice_does_not_move_back() {
        let down = || Change::Move { item_id: SHOW_APP.into(), past: NEW_SESSION.into(), down: true };
        let once = apply(MenuBarConfig::default(), down());
        assert_eq!(&ids(&once)[..2], [NEW_SESSION, SHOW_APP]);
        assert_eq!(apply(once.clone(), down()), once);
        let up = Change::Move { item_id: SHOW_APP.into(), past: NEW_SESSION.into(), down: false };
        assert_eq!(apply(once, up), MenuBarConfig::default());
    }

    #[test]
    fn the_webview_can_name_every_change() {
        for value in [
            json!({"kind":"enabled","on":true}),
            json!({"kind":"quickActions","on":true}),
            json!({"kind":"title","itemId":null}),
            json!({"kind":"coins","coins":["BTC"]}),
            json!({"kind":"item","itemId":"show-app","on":true}),
            json!({"kind":"move","itemId":"show-app","past":"new-session","down":true}),
            json!({"kind":"tickerCoin","coin":"BTC"}),
        ] {
            serde_json::from_value::<Change>(value).unwrap();
        }
    }

    #[test]
    fn parse_v1_keeps_order_and_flags() {
        let text = r#"{"version":1,"enabled":true,"items":[
            {"itemId":"new-session","enabled":false},{"itemId":"show-app","enabled":true},
            {"itemId":"plugin:acme:status","enabled":true}],
            "titleItemId":"markets-ticker","tickerCoins":["eth","BTC"]}"#;
        let config = parse(text).unwrap();
        assert_eq!(&ids(&config)[..3], ["new-session", "show-app", "plugin:acme:status"]);
        assert!(!config.items[0].enabled);
        assert_eq!(config.items.len(), 3 + BUILTIN.len() - 2);
        assert_eq!(config.title_item_id.as_deref(), Some("markets-ticker"));
        assert_eq!(config.ticker_coins, vec!["eth", "BTC"]);
        assert!(config.enabled);
    }

    #[test]
    fn parse_migrates_unversioned_files() {
        let config = parse(r#"{"items":["open-markets","show-app"],"title":"markets-ticker","coins":["SOL"]}"#).unwrap();
        assert_eq!(config.version, VERSION);
        assert_eq!(&ids(&config)[..2], ["open-markets", "show-app"]);
        assert!(config.items[0].enabled);
        assert_eq!(config.title_item_id.as_deref(), Some("markets-ticker"));
        assert_eq!(config.ticker_coins, vec!["SOL"]);
    }

    #[test]
    fn parse_rejects_newer_versions_and_junk() {
        assert!(parse(r#"{"version":2}"#).unwrap_err().contains("newer"));
        assert!(parse("[1]").is_err());
        assert!(parse("nope").is_err());
        assert!(parse(r#"{"items":3}"#).is_err());
    }

    #[test]
    fn normalize_cleans_items_title_and_coins() {
        let config = normalize(MenuBarConfig {
            version: 9,
            enabled: false,
            items: vec![
                ItemPref { item_id: "show-app".into(), enabled: false },
                ItemPref { item_id: "show-app".into(), enabled: true },
                ItemPref { item_id: "bogus".into(), enabled: true },
                ItemPref { item_id: "plugin:Bad:x".into(), enabled: true },
                ItemPref { item_id: "plugin:ok:x".into(), enabled: true },
            ],
            title_item_id: Some("plugin:Bad:x".into()),
            ticker_coins: ["btc", "BTC", "a b", "", "ETH", "SOL", "ARB", "OP", "DOGE"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            quick_actions: true,
        });
        assert_eq!(config.version, VERSION);
        assert_eq!(&ids(&config)[..2], ["show-app", "plugin:ok:x"]);
        assert!(!config.items[0].enabled, "first duplicate wins");
        assert_eq!(config.title_item_id, None);
        assert_eq!(config.ticker_coins, vec!["btc", "ETH", "SOL", "ARB", "OP"]);
        assert_eq!(normalize(config.clone()), config);
        assert_eq!(normalize(MenuBarConfig { ticker_coins: vec![], ..config }).ticker_coins, vec!["BTC"]);
    }

    #[test]
    fn save_is_atomic_and_round_trips() {
        let dir = std::env::temp_dir().join(format!("ante-menubar-{}", std::process::id()));
        let path = dir.join(FILE);
        let mut config = MenuBarConfig::default();
        config.items[1].enabled = false;
        config.title_item_id = Some(MARKETS_TICKER.into());
        save(&path, &config).unwrap();
        assert_eq!(load(&path), config);
        let leftovers = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(leftovers, 1, "no temp files left behind");
        std::fs::write(&path, "{broken").unwrap();
        assert_eq!(load(&path), MenuBarConfig::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn price_and_change_are_compact() {
        assert_eq!(compact_price(97_123.0), "97.1k");
        assert_eq!(compact_price(3_456.0), "3.46k");
        assert_eq!(compact_price(123.456), "123.5");
        assert_eq!(compact_price(12.345), "12.35");
        assert_eq!(compact_price(0.4567), "0.4567");
        assert_eq!(compact_price(0.00001234), "0.000012");
        assert_eq!(compact_price(2_500_000.0), "2.50M");
        assert_eq!(compact_price(f64::NAN), "—");
        assert_eq!(compact_change(0.012), "▲1.2%");
        assert_eq!(compact_change(-0.0081), "▼0.8%");
        assert_eq!(compact_change(0.00001), "0.0%");
        assert_eq!(compact_change(1.5), "▲150%");
        assert_eq!(compact_change(f64::INFINITY), "—");
    }

    #[test]
    fn ticker_text_for_several_coins() {
        let answer = r#"{"markets":[
            {"coin":"BTC","price":97123.4,"change24h":0.0121},
            {"coin":"ETH","price":3456.7,"change24h":-0.004},
            {"coin":"kPEPE","mark":0.0123}]}"#;
        let coins = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(ticker_from_markets(answer, &coins(&["BTC"])).unwrap(), "BTC 97.1k ▲1.2%");
        assert_eq!(
            ticker_from_markets(answer, &coins(&["btc", "ETH", "kpepe", "NOPE"])).unwrap(),
            "BTC 97.1k ▲1.2%  ETH 3.46k ▼0.4%  PEPE ×1000 0.0123  NOPE —"
        );
        assert!(ticker_from_markets(answer, &coins(&["NOPE"])).is_err());
        assert!(ticker_from_markets("{}", &coins(&["BTC"])).is_err());
        assert!(ticker_from_markets("x", &coins(&["BTC"])).is_err());
    }

    #[test]
    fn coins_never_show_a_builder_prefix() {
        assert_eq!(display_coin("xyz:TSLA"), "TSLA");
        assert_eq!(display_coin("kPEPE"), "PEPE ×1000");
        assert_eq!(display_coin("flx:kPEPE"), "PEPE ×1000");
        assert_eq!(display_coin("BTC"), "BTC");
        assert_eq!(display_coin("kaito"), "kaito");
        assert_eq!(display_coin("@107"), "@107");
        let coins = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let (core, builders) = split_ticker_coins(&coins(&["BTC", "xyz:TSLA", "kPEPE", "vntl:SPACEX"]));
        assert_eq!(core, ["BTC", "kPEPE"]);
        assert_eq!(builders, ["xyz:TSLA", "vntl:SPACEX"]);
    }

    #[test]
    fn builder_rows_join_the_list_and_read_without_the_prefix() {
        let list = r#"{"markets":[{"coin":"BTC","price":97123.4,"change24h":0.0121}]}"#;
        let stats = stats_row(
            r#"{"coin":"xyz:TSLA","stats":{"coin":"xyz:TSLA","dex":"xyz","price":390.6,"change24h":0.03}}"#,
        )
        .unwrap();
        let coins = vec!["BTC".to_string(), "xyz:TSLA".to_string(), "xyz:GONE".to_string()];
        let text = ticker_from_rows(Some(list), &[stats.clone()], &coins).unwrap();
        assert_eq!(text, "BTC 97.1k ▲1.2%  TSLA 390.6 ▲3.0%  GONE —");
        assert!(!text.contains("xyz"));
        // Builder markets only: no list needed.
        let only = vec!["xyz:TSLA".to_string()];
        assert_eq!(ticker_from_rows(None, &[stats], &only).unwrap(), "TSLA 390.6 ▲3.0%");
        assert!(ticker_from_rows(None, &[], &only).is_err());
        assert!(stats_row("{}").is_none());
        assert!(stats_row("x").is_none());
    }

    #[test]
    fn plugin_values_are_one_short_line() {
        assert_eq!(plugin_value_text(&json!("  3 open \nsecond")).unwrap(), "3 open");
        assert_eq!(plugin_value_text(&json!({"text": "ok"})).unwrap(), "ok");
        assert!(plugin_value_text(&json!(5)).is_err());
        assert!(plugin_value_text(&json!({"n": 1})).is_err());
        assert!(plugin_value_text(&json!("  ")).is_err());
        let long = plugin_value_text(&json!("x".repeat(100))).unwrap();
        assert_eq!(long.chars().count(), MAX_VALUE_CHARS);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn gate_waits_for_the_interval_and_never_beats_15_seconds() {
        let t = 1_000_000;
        assert_eq!(gate(None, t, None, 30), Gate::Run);
        assert_eq!(gate(Some(t - 5_000), t, Some(t - 29_000), 30), Gate::Wait);
        assert_eq!(gate(Some(t - 5_000), t, Some(t - 30_000), 30), Gate::Run);
        // A plugin asking for 1 s is held to 15 s.
        assert_eq!(gate(Some(t - 5_000), t, Some(t - 14_000), 1), Gate::Wait);
        assert_eq!(gate(Some(t - 5_000), t, Some(t - 15_000), 1), Gate::Run);
        // A clock that went backwards does not wedge the item.
        assert_eq!(gate(Some(t - 5_000), t, Some(t + 60_000), 30), Gate::Run);
    }

    #[test]
    fn gate_skips_the_tick_after_a_sleep() {
        let t = 5_000_000;
        assert_eq!(gate(Some(t - 3_600_000), t, Some(t - 3_700_000), 30), Gate::Slept);
        assert_eq!(gate(Some(t - SLEEP_GAP_MS - 1), t, None, 30), Gate::Slept);
        assert_eq!(gate(Some(t - SLEEP_GAP_MS), t, None, 30), Gate::Run);
    }

    #[test]
    fn stale_or_failed_values_show_a_dash() {
        let now = 1_000_000;
        assert_eq!(display_value(Some("BTC 1"), now - 59_000, now, 30), "BTC 1");
        assert_eq!(display_value(Some("BTC 1"), now - 60_000, now, 30), "BTC 1");
        assert_eq!(display_value(Some("BTC 1"), now - 60_001, now, 30), "—");
        assert_eq!(display_value(None, now, now, 30), "—");
        // The 15 s floor applies to the age limit too.
        assert_eq!(display_value(Some("x"), now - 31_000, now, 1), "—");
    }

    fn ctx<'a>(values: &'a HashMap<String, String>, plugins: &'a [PluginMenuItem]) -> Context<'a> {
        Context {
            markets_configured: true,
            alerts_available: true,
            alerts_paused: false,
            quick_composer_available: true,
            running_sessions: 2,
            next_reminder: Some("Review (in 5 min)"),
            plugin_items: plugins,
            values,
            automations: &[],
        }
    }

    #[test]
    fn entries_follow_config_order_and_availability() {
        let values = HashMap::new();
        let plugins = vec![PluginMenuItem {
            item_id: "plugin:acme:ci".into(),
            title: "CI".into(),
            has_value: true,
            interval_sec: 60,
        }];
        let mut config = MenuBarConfig::default();
        config.items.insert(0, ItemPref { item_id: "plugin:acme:ci".into(), enabled: true });
        config.items.insert(1, ItemPref { item_id: "plugin:gone:x".into(), enabled: true });
        config.items.iter_mut().find(|i| i.item_id == NEW_SESSION).unwrap().enabled = false;
        let labels = |ctx: &Context| entries(&config, ctx).into_iter().map(|e| e.label).collect::<Vec<_>>();
        assert_eq!(
            labels(&ctx(&values, &plugins)),
            [
                "CI: —",
                "Show Ante Desktop",
                "Quick composer",
                "Open Markets",
                "Open Notes",
                "Open Automations",
                "2 running sessions",
                "Next reminder: Review (in 5 min)",
                "Pause alerts",
            ]
        );
        let mut bare = ctx(&values, &plugins);
        bare.markets_configured = false;
        bare.alerts_available = false;
        bare.quick_composer_available = false;
        bare.running_sessions = 0;
        bare.next_reminder = None;
        assert_eq!(
            labels(&bare),
            [
                "CI: —",
                "Show Ante Desktop",
                "Open Notes",
                "Open Automations",
                "No running sessions",
                "No reminders"
            ]
        );
        let mut paused = ctx(&values, &plugins);
        paused.alerts_paused = true;
        assert!(labels(&paused).contains(&"Resume alerts".to_string()));
    }

    #[test]
    fn title_shows_value_dash_or_nothing() {
        let mut values = HashMap::new();
        let plugins = vec![
            PluginMenuItem { item_id: "plugin:a:v".into(), title: "V".into(), has_value: true, interval_sec: 30 },
            PluginMenuItem { item_id: "plugin:a:n".into(), title: "N".into(), has_value: false, interval_sec: 0 },
        ];
        let mut config = MenuBarConfig::default();
        assert_eq!(title_text(&config, &ctx(&values, &plugins)), None);
        config.title_item_id = Some(MARKETS_TICKER.into());
        assert_eq!(title_text(&config, &ctx(&values, &plugins)).as_deref(), Some("—"));
        values.insert(MARKETS_TICKER.into(), "BTC 97.1k ▲1.2%".into());
        assert_eq!(title_text(&config, &ctx(&values, &plugins)).as_deref(), Some("BTC 97.1k ▲1.2%"));
        let mut off = ctx(&values, &plugins);
        off.markets_configured = false;
        assert_eq!(title_text(&config, &off), None);
        config.title_item_id = Some("plugin:a:v".into());
        assert_eq!(title_text(&config, &ctx(&values, &plugins)).as_deref(), Some("—"));
        config.title_item_id = Some("plugin:a:n".into());
        assert_eq!(title_text(&config, &ctx(&values, &plugins)), None, "no value command, no title");
    }

    #[test]
    fn new_plugin_items_join_enabled_at_the_end() {
        let config = with_plugin_items(
            MenuBarConfig::default(),
            &["plugin:a:x".to_string(), "show-app".to_string(), "plugin:a:x".to_string()],
        );
        assert_eq!(config.items.len(), BUILTIN.len() + 1);
        let last = config.items.last().unwrap();
        assert_eq!((last.item_id.as_str(), last.enabled), ("plugin:a:x", true));
    }

    #[test]
    fn quick_actions_default_on_and_read_from_the_file() {
        assert!(MenuBarConfig::default().quick_actions);
        assert!(parse(r#"{"version":1,"items":[]}"#).unwrap().quick_actions, "missing = true");
        let off = parse(r#"{"version":1,"items":[],"quickActions":false}"#).unwrap();
        assert!(!off.quick_actions);
        assert_eq!(off.version, VERSION);
        let json = serde_json::to_value(&off).unwrap();
        assert_eq!(json["quickActions"], json!(false));
        let back: MenuBarConfig = serde_json::from_value(json!({
            "version": 1, "enabled": true, "items": [], "titleItemId": null, "tickerCoins": ["BTC"]
        }))
        .unwrap();
        assert!(back.quick_actions, "serde default for files written before I-4");
    }

    #[test]
    fn old_files_gain_the_new_builtins_enabled() {
        let config = parse(r#"{"version":1,"items":[{"itemId":"show-app","enabled":true}]}"#).unwrap();
        for id in [OPEN_NOTES, OPEN_AUTOMATIONS] {
            assert!(config.items.iter().any(|i| i.item_id == id && i.enabled), "{id}");
        }
    }

    fn quick_ctx<'a>(
        values: &'a HashMap<String, String>,
        automations: &'a [QuickAutomation],
    ) -> Context<'a> {
        Context { automations, ..ctx(values, &[]) }
    }

    #[test]
    fn quick_actions_make_three_submenus() {
        let values = HashMap::new();
        let autos: Vec<QuickAutomation> = (0..10)
            .map(|i| QuickAutomation { id: format!("a{i}"), name: format!("Job {i}") })
            .collect();
        let mut config = MenuBarConfig::default();
        config.ticker_coins = vec!["BTC".into(), "ETH".into()];
        let rows = entries(&config, &quick_ctx(&values, &autos));
        let children = |id: &str| -> Vec<String> {
            rows.iter().find(|e| e.id == id).unwrap().children.iter().map(|c| c.label.clone()).collect()
        };
        assert_eq!(children(OPEN_NOTES), ["New note", "New to-do", "New ticket", "Open board"]);
        let runs = children(OPEN_AUTOMATIONS);
        assert_eq!(runs.len(), MAX_QUICK_ROWS);
        assert_eq!(runs[0], "Run Job 0");
        assert_eq!(children(OPEN_MARKETS), ["Pause alerts", "Open BTC", "Open ETH"]);
        assert!(rows.iter().filter(|e| !e.children.is_empty()).count() == 3);
        assert!(children(SHOW_APP).is_empty());

        let none = entries(&config, &quick_ctx(&values, &[]));
        let empty = &none.iter().find(|e| e.id == OPEN_AUTOMATIONS).unwrap().children;
        assert_eq!(empty.len(), 1);
        assert!(!empty[0].clickable);

        config.quick_actions = false;
        let flat = entries(&config, &quick_ctx(&values, &autos));
        assert!(flat.iter().all(|e| e.children.is_empty()), "old flat menu when off");
        assert_eq!(flat.len(), rows.len());
    }

    #[test]
    fn quick_action_ids_round_trip() {
        let values = HashMap::new();
        let autos = [QuickAutomation { id: "a1".into(), name: "Nightly".into() }];
        let config = MenuBarConfig::default();
        for row in entries(&config, &quick_ctx(&values, &autos)) {
            for child in row.children.iter().filter(|c| c.clickable) {
                assert!(quick_action(&child.id).is_some(), "{}", child.id);
            }
        }
        assert_eq!(quick_action("qa:new-item:todo"), Some(QuickAction::NewItem("todo")));
        assert_eq!(quick_action("qa:new-item:folder"), None);
        assert_eq!(quick_action("qa:open-board"), Some(QuickAction::OpenBoard));
        assert_eq!(quick_action("qa:run-automation:a1"), Some(QuickAction::RunAutomation("a1".into())));
        assert_eq!(quick_action("qa:run-automation:"), None);
        assert_eq!(quick_action("qa:open-coin:xyz:TSLA"), Some(QuickAction::OpenCoin("xyz:TSLA".into())));
        assert_eq!(quick_action("qa:open-coin:bad coin"), None);
        assert_eq!(quick_action("qa:pause-alerts"), Some(QuickAction::ToggleAlerts));
        assert_eq!(quick_action("open-notes"), None);
    }

    #[test]
    fn entries_key_changes_with_submenu_rows() {
        let values = HashMap::new();
        let config = MenuBarConfig::default();
        let a = entries_key(&entries(&config, &quick_ctx(&values, &[])));
        let autos = [QuickAutomation { id: "a1".into(), name: "Nightly".into() }];
        let b = entries_key(&entries(&config, &quick_ctx(&values, &autos)));
        assert_ne!(a, b);
        assert_eq!(a, entries_key(&entries(&config, &quick_ctx(&values, &[]))));
    }

    #[test]
    fn relative_due_reads_naturally() {
        assert_eq!(relative_due(0, 1000), "due now");
        assert_eq!(relative_due(1_000 + 61_000, 1_000), "in 2 min");
        assert_eq!(relative_due(3 * 3_600_000, 0), "in 3 h");
        assert_eq!(relative_due(3 * 86_400_000, 0), "in 3 d");
    }
}
