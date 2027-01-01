//! Tray icon and customizable menu bar item (Milestone H, H-3).
//!
//! Windows: the tray is the way back to a window that closing hid (closing a
//! window hides it so the harness children keep running, and a hidden window
//! drops off the taskbar). macOS: a second status item (`ante-menubar`, next
//! to the Ante agent one) that is off until the user turns it on in
//! Settings › Menu bar.
//!
//! The menu is rebuilt from `menubar.json` (see `menubar.rs`) whenever the
//! config changes, a plugin is (un)trusted/enabled/reloaded, or a value the
//! rows show changes. One runtime thread wakes every 5 s: it renders (cheap,
//! only touching the tray when the text changed) and starts the refreshes the
//! gate allows (Markets ticker 30 s, plugin values at their own interval,
//! never under 15 s, none right after the Mac slept).
//!
//! Quick actions (I-4): with `quickActions` on, Notes, Automations and Markets
//! are submenus (their own row first, then the actions). macOS opens the one
//! menu on left and right click alike (Tauri has no separate right-click tray
//! menu there), so the submenus are the right-click equivalent. The
//! Automations rows refresh on the tick, at most every 15 s.

use crate::menubar::{self, Context, Gate, MenuBarConfig, QuickAction, QuickAutomation};
use crate::plugins::{self, MenuAction, MenuContribution};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Listener, Manager, Wry};

pub const CHANGED_EVENT: &str = "ante-menubar-changed";
/// Sent to one window after a menu click that needs the UI (new session, open
/// Markets, open a plugin panel).
pub const ACTION_EVENT: &str = "ante-menubar-action";
const ID_PREFIX: &str = "mb:";
const SUBMENU_PREFIX: &str = "mbsub:";
/// The attempts/busy key for the Automations submenu's list.
const AUTOMATIONS_KEY: &str = "qa:automations";
const QUIT: &str = "tray_quit";
const ALERTS_FILE: &str = "markets-alerts.json";
const MARKETS_TIMEOUT: Duration = Duration::from_secs(20);
const CONTRIBUTION_REFRESH_TICKS: u32 = 12;

#[cfg(target_os = "macos")]
const TRAY_ID: &str = "ante-menubar";
#[cfg(not(target_os = "macos"))]
const TRAY_ID: &str = "main";

struct Fetched {
    /// What the value was fetched for (the coins list for the ticker).
    key: String,
    text: Option<String>,
    at_ms: i64,
}

#[derive(Default)]
struct Inner {
    config: Option<MenuBarConfig>,
    contributions: Vec<MenuContribution>,
    values: HashMap<String, Fetched>,
    /// Enabled automations for the quick-action submenu (last good read).
    automations: Vec<QuickAutomation>,
    attempts: HashMap<String, i64>,
    busy: HashSet<String>,
    last_tick_ms: Option<i64>,
    ticks_since_contributions: u32,
    rendered_menu: String,
    rendered_title: Option<String>,
    rendered_visible: Option<bool>,
}

#[derive(Default)]
struct Runtime(Mutex<Inner>);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    data_dir(app).map(|d| d.join(menubar::FILE))
}

fn alerts_path(app: &AppHandle) -> Option<PathBuf> {
    data_dir(app).map(|d| d.join(ALERTS_FILE))
}

fn runtime(app: &AppHandle) -> tauri::State<'_, Runtime> {
    app.state::<Runtime>()
}

fn lock<'a>(rt: &'a Runtime) -> std::sync::MutexGuard<'a, Inner> {
    rt.0.lock().unwrap_or_else(|e| e.into_inner())
}

fn ticker_interval() -> u64 {
    menubar::TICKER_INTERVAL_SEC
}

fn item_interval(config: &MenuBarConfig, contributions: &[MenuContribution], id: &str) -> u64 {
    let _ = config;
    if id == menubar::MARKETS_TICKER {
        ticker_interval()
    } else {
        contributions
            .iter()
            .find(|c| c.item.item_id == id)
            .map_or(menubar::MIN_INTERVAL_SEC, |c| c.item.interval_sec)
    }
}

fn coins_key(config: &MenuBarConfig) -> String {
    config.ticker_coins.join(",")
}

// ---------------------------------------------------------------------------
// Install

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    app.manage(Runtime::default());
    let config = config_path(app).map(|p| menubar::load(&p)).unwrap_or_default();
    {
        let rt = runtime(app);
        let mut inner = lock(&rt);
        inner.config = Some(config.clone());
        inner.contributions = plugins::menu_contributions(app);
    }
    let menu = build_menu(app, &entries_for(app, &config))?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Ante Desktop")
        .menu(&menu)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == QUIT {
                crate::window::request_quit(app);
            } else if let Some(item) = id.strip_prefix(ID_PREFIX) {
                activate(app, item);
            }
        });
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon(menu_icon()).icon_as_template(true).show_menu_on_left_click(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
        // Left click reopens; the menu stays on the right button.
        tray = tray.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = crate::window::show_hidden_or_open_new(tray.app_handle());
            }
        });
        if let Some(icon) = app.default_window_icon().cloned() {
            tray = tray.icon(icon);
        }
    }
    let tray = tray.build(app)?;
    #[cfg(target_os = "macos")]
    let _ = tray.set_visible(config.enabled);
    #[cfg(not(target_os = "macos"))]
    let _ = &tray;

    // Plugin trust / enable / reload / file changes.
    let handle = app.clone();
    app.listen_any(plugins::CHANGED_EVENT, move |_| {
        let contributions = plugins::menu_contributions(&handle);
        lock(&runtime(&handle)).contributions = contributions;
        render(&handle);
    });

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        loop {
            tick(&handle);
            std::thread::sleep(Duration::from_millis(menubar::TICK_MS as u64));
        }
    });
    Ok(())
}

/// A three-bar mark, drawn here so it differs from the Ante agent's icon.
#[cfg(target_os = "macos")]
fn menu_icon() -> tauri::image::Image<'static> {
    const SIZE: usize = 36;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    for (top, width) in [(9usize, 22usize), (17, 22), (25, 14)] {
        for y in top..top + 3 {
            for x in 7..7 + width {
                let at = (y * SIZE + x) * 4;
                rgba[at..at + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }
    tauri::image::Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

// ---------------------------------------------------------------------------
// Rendering

fn context_values(inner: &Inner, config: &MenuBarConfig, now: i64) -> HashMap<String, String> {
    let wanted = coins_key(config);
    inner
        .values
        .iter()
        .filter(|(id, fetched)| id.as_str() != menubar::MARKETS_TICKER || fetched.key == wanted)
        .map(|(id, fetched)| {
            let interval = item_interval(config, &inner.contributions, id);
            (
                id.clone(),
                menubar::display_value(fetched.text.as_deref(), fetched.at_ms, now, interval),
            )
        })
        .collect()
}

struct Snapshot {
    entries: Vec<menubar::Entry>,
    title: Option<String>,
}

fn snapshot(app: &AppHandle, config: &MenuBarConfig) -> Snapshot {
    let now = now_ms();
    let (values, plugin_items, automations) = {
        let rt = runtime(app);
        let inner = lock(&rt);
        (
            context_values(&inner, config, now),
            inner.contributions.iter().map(|c| c.item.clone()).collect::<Vec<_>>(),
            inner.automations.clone(),
        )
    };
    let ids: Vec<String> = plugin_items.iter().map(|i| i.item_id.clone()).collect();
    let config = &menubar::with_plugin_items(config.clone(), &ids);
    let alerts = alerts_path(app).and_then(|p| crate::markets_alerts::read_paused(&p));
    let reminder = crate::reminders::next_pending(app)
        .map(|(title, due)| format!("{} ({})", short(&title), menubar::relative_due(due, now)));
    let ctx = Context {
        markets_configured: crate::markets::is_configured(),
        alerts_available: alerts.is_some(),
        alerts_paused: alerts.unwrap_or(false),
        quick_composer_available: cfg!(target_os = "macos"),
        running_sessions: crate::session_store::in_flight_count(app),
        next_reminder: reminder.as_deref(),
        plugin_items: &plugin_items,
        values: &values,
        automations: &automations,
    };
    Snapshot { entries: menubar::entries(config, &ctx), title: menubar::title_text(config, &ctx) }
}

fn entries_for(app: &AppHandle, config: &MenuBarConfig) -> Vec<menubar::Entry> {
    snapshot(app, config).entries
}

fn short(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() > 32 {
        format!("{}…", line.chars().take(31).collect::<String>())
    } else {
        line.to_string()
    }
}

fn build_menu(app: &AppHandle, entries: &[menubar::Entry]) -> tauri::Result<Menu<Wry>> {
    let mut builder = MenuBuilder::new(app);
    for entry in entries {
        let item = MenuItemBuilder::with_id(format!("{ID_PREFIX}{}", entry.id), &entry.label)
            .enabled(entry.clickable)
            .build(app)?;
        if entry.children.is_empty() {
            builder = builder.item(&item);
            continue;
        }
        // The entry itself stays the first row of its submenu.
        let mut sub = SubmenuBuilder::with_id(app, format!("{SUBMENU_PREFIX}{}", entry.id), &entry.label)
            .item(&item)
            .separator();
        for child in &entry.children {
            let row = MenuItemBuilder::with_id(format!("{ID_PREFIX}{}", child.id), &child.label)
                .enabled(child.clickable)
                .build(app)?;
            sub = sub.item(&row);
        }
        builder = builder.item(&sub.build()?);
    }
    if !entries.is_empty() {
        builder = builder.separator();
    }
    let quit = MenuItemBuilder::with_id(QUIT, "Quit Ante Desktop").build(app)?;
    builder.item(&quit).build()
}

/// Brings the tray in line with config + current values. Touches the tray only
/// for what changed; runs on the main thread (menus are built there).
pub fn render(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || render_now(&handle));
}

fn render_now(app: &AppHandle) {
    let Some(config) = lock(&runtime(app)).config.clone() else { return };
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    let snap = snapshot(app, &config);
    let key = menubar::entries_key(&snap.entries);
    let (menu_changed, title_changed, visible_changed) = {
        let rt = runtime(app);
        let mut inner = lock(&rt);
        let menu_changed = inner.rendered_menu != key;
        let title_changed = inner.rendered_title != snap.title;
        let visible_changed = inner.rendered_visible != Some(config.enabled);
        inner.rendered_menu = key;
        inner.rendered_title = snap.title.clone();
        inner.rendered_visible = Some(config.enabled);
        (menu_changed, title_changed, visible_changed)
    };
    if menu_changed {
        if let Ok(menu) = build_menu(app, &snap.entries) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if title_changed {
            let _ = tray.set_title(snap.title.as_deref());
        }
        if visible_changed {
            let _ = tray.set_visible(config.enabled);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (title_changed, visible_changed);
}

// ---------------------------------------------------------------------------
// Refresh loop

enum Source {
    Ticker { coins: Vec<String> },
    Plugin(MenuContribution),
    Automations,
}

/// The tray fetches from this Rust thread whether or not the window is shown
/// (the menu bar must keep updating while the window is hidden), so it is NOT
/// gated on window visibility. It idles only on macOS with the item turned off.
fn tray_idle(macos: bool, enabled: bool) -> bool {
    macos && !enabled
}

fn tick(app: &AppHandle) {
    let now = now_ms();
    let mut due: Vec<(String, Source)> = Vec::new();
    {
        let rt = runtime(app);
        let mut inner = lock(&rt);
        let Some(config) = inner.config.clone() else { return };
        // macOS: the item is hidden, so fetch nothing (plugin commands, the
        // ticker) and skip the snapshot. Turning it on renders immediately.
        if tray_idle(cfg!(target_os = "macos"), config.enabled) {
            inner.last_tick_ms = None;
            return;
        }
        let ids: Vec<String> = inner.contributions.iter().map(|c| c.item.item_id.clone()).collect();
        let config = menubar::with_plugin_items(config, &ids);
        let previous = inner.last_tick_ms.replace(now);
        inner.ticks_since_contributions += 1;
        let refresh_contributions = inner.ticks_since_contributions >= CONTRIBUTION_REFRESH_TICKS;
        if refresh_contributions {
            inner.ticks_since_contributions = 0;
        }
        let wanted: Vec<String> = config
            .items
            .iter()
            .filter(|p| p.enabled)
            .map(|p| p.item_id.clone())
            .chain(config.title_item_id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let mut candidates: Vec<(String, Source)> = wanted
            .into_iter()
            .filter_map(|id| {
                if id == menubar::MARKETS_TICKER {
                    return Some((id, Source::Ticker { coins: config.ticker_coins.clone() }));
                }
                let contribution = inner
                    .contributions
                    .iter()
                    .find(|c| c.item.item_id == id && c.value_command.is_some())?;
                Some((id, Source::Plugin(contribution.clone())))
            })
            .collect();
        if config.quick_actions
            && config.items.iter().any(|p| p.enabled && p.item_id == menubar::OPEN_AUTOMATIONS)
        {
            candidates.push((AUTOMATIONS_KEY.to_string(), Source::Automations));
        }
        for (id, source) in candidates {
            if inner.busy.contains(&id) {
                continue;
            }
            let interval = if id == AUTOMATIONS_KEY {
                menubar::MIN_INTERVAL_SEC
            } else {
                item_interval(&config, &inner.contributions, &id)
            };
            match menubar::gate(previous, now, inner.attempts.get(&id).copied(), interval) {
                Gate::Run => {
                    inner.attempts.insert(id.clone(), now);
                    inner.busy.insert(id.clone());
                    due.push((id, source));
                }
                Gate::Wait | Gate::Slept => {}
            }
        }
        drop(inner);
        if refresh_contributions {
            let contributions = plugins::menu_contributions(app);
            lock(&rt).contributions = contributions;
        }
    }
    for (id, source) in due {
        let handle = app.clone();
        std::thread::spawn(move || {
            if let Source::Automations = source {
                let list = read_automations(&handle);
                {
                    let rt = runtime(&handle);
                    let mut inner = lock(&rt);
                    inner.busy.remove(&id);
                    // A failed read keeps the last good list.
                    if let Some(list) = list {
                        inner.automations = list;
                    }
                }
                render(&handle);
                return;
            }
            let (key, result) = match &source {
                Source::Ticker { coins } => (coins.join(","), fetch_ticker(coins)),
                Source::Plugin(contribution) => (String::new(), fetch_plugin(&handle, contribution)),
                Source::Automations => unreachable!(),
            };
            {
                let rt = runtime(&handle);
                let mut inner = lock(&rt);
                inner.busy.remove(&id);
                inner.values.insert(id, Fetched { key, text: result.ok(), at_ms: now_ms() });
            }
            render(&handle);
        });
    }
    render(app);
}

fn fetch_ticker(coins: &[String]) -> Result<String, String> {
    if !crate::markets::is_configured() {
        return Err("Markets is not configured".into());
    }
    // Core perps from one hl_markets call, builder markets one stats call each.
    crate::markets::ticker_text_blocking(coins, MARKETS_TIMEOUT)
}

/// Enabled automations in list order, read the way `automations_list` does.
fn read_automations(app: &AppHandle) -> Option<Vec<QuickAutomation>> {
    let store = app.try_state::<crate::session_store::SessionStore>()?;
    let list = crate::automations::automations_list(store).ok()?;
    let value = serde_json::to_value(list).ok()?;
    Some(quick_automations(&value))
}

fn quick_automations(list: &Value) -> Vec<QuickAutomation> {
    list.as_array()
        .map(|rows| {
            rows.iter()
                .filter(|row| row.get("enabled").and_then(Value::as_bool) == Some(true))
                .filter_map(|row| {
                    Some(QuickAutomation {
                        id: row.get("id")?.as_str()?.to_string(),
                        name: row.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    })
                })
                .take(menubar::MAX_QUICK_ROWS)
                .collect()
        })
        .unwrap_or_default()
}

fn fetch_plugin(app: &AppHandle, contribution: &MenuContribution) -> Result<String, String> {
    let command = contribution.value_command.as_deref().ok_or("no value command")?;
    let output = plugins::run_menu_command(app, contribution, command)?;
    menubar::plugin_value_text(&output)
}

// ---------------------------------------------------------------------------
// Clicks

fn first_window_label(app: &AppHandle) -> Option<String> {
    let windows = crate::window::workspace_windows(app);
    windows
        .iter()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.first())
        .map(|w| w.label().to_string())
}

/// Shows the app, then tells one window what to do. A window that had to be
/// created needs a moment before its listeners exist.
fn show_and_emit(app: &AppHandle, mut payload: Value) {
    let had_window = !crate::window::workspace_windows(app).is_empty();
    let _ = crate::window::show_hidden_or_open_new(app);
    let app = app.clone();
    std::thread::spawn(move || {
        if !had_window {
            std::thread::sleep(Duration::from_millis(2500));
        }
        if let Some(label) = first_window_label(&app) {
            payload["windowLabel"] = Value::String(label);
            let _ = app.emit(ACTION_EVENT, payload);
        }
    });
}

fn toggle_alerts(app: &AppHandle) {
    if let Some(path) = alerts_path(app) {
        if let Some(paused) = crate::markets_alerts::read_paused(&path) {
            if let Err(error) = crate::markets_alerts::set_paused(&path, !paused) {
                eprintln!("menu bar: could not change alerts: {error}");
            }
            crate::markets_alerts::announce(app);
            render(app);
        }
    }
}

/// The `ante-menubar-action` payload for a quick action that needs the UI.
fn quick_payload(action: &QuickAction) -> Value {
    match action {
        QuickAction::NewItem(kind) => json!({ "kind": "new-item", "itemKind": kind }),
        QuickAction::OpenBoard => json!({ "kind": "open-view", "view": "notes", "board": true }),
        QuickAction::RunAutomation(id) => json!({ "kind": "run-automation", "id": id }),
        QuickAction::OpenCoin(coin) => json!({ "kind": "open-view", "view": "markets", "coin": coin }),
        QuickAction::ToggleAlerts => json!({}),
    }
}

fn activate(app: &AppHandle, item_id: &str) {
    match item_id {
        menubar::SHOW_APP | menubar::RUNNING_SESSIONS | menubar::NEXT_REMINDER => {
            let _ = crate::window::show_hidden_or_open_new(app);
        }
        menubar::NEW_SESSION => show_and_emit(app, json!({ "kind": "new-session" })),
        menubar::OPEN_MARKETS => show_and_emit(app, json!({ "kind": "open-markets" })),
        menubar::OPEN_NOTES => show_and_emit(app, json!({ "kind": "open-view", "view": "notes" })),
        menubar::OPEN_AUTOMATIONS => {
            show_and_emit(app, json!({ "kind": "open-view", "view": "automations" }))
        }
        menubar::QUICK_COMPOSER => {
            #[cfg(target_os = "macos")]
            crate::quick_composer::open(app);
        }
        menubar::PAUSE_ALERTS => toggle_alerts(app),
        id if id.starts_with(menubar::QUICK_PREFIX) => match menubar::quick_action(id) {
            Some(QuickAction::ToggleAlerts) => toggle_alerts(app),
            Some(action) => show_and_emit(app, quick_payload(&action)),
            None => {}
        },
        id if menubar::is_plugin_item_id(id) => {
            let found = lock(&runtime(app))
                .contributions
                .iter()
                .find(|c| c.item.item_id == id)
                .cloned();
            let Some(contribution) = found else { return };
            match contribution.action.clone() {
                MenuAction::Command(command) => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        if let Err(error) = plugins::run_menu_command(&app, &contribution, &command) {
                            eprintln!("menu bar: plugin command failed: {error}");
                        }
                    });
                }
                MenuAction::Panel { id: panel_id, title } => show_and_emit(
                    app,
                    json!({
                        "kind": "panel",
                        "pluginId": contribution.plugin_id,
                        "panelId": panel_id,
                        "title": title,
                        "cwd": contribution.project_root.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    }),
                ),
                MenuAction::Prompt(prompt) => {
                    let _ = crate::window::show_hidden_or_open_new(app);
                    plugins::queue_menu_prompt(app, &contribution, &prompt);
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Settings commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableItem {
    id: String,
    label: String,
    plugin: bool,
    has_value: bool,
    /// Whether the row shows up now; `note` says why not.
    available: bool,
    note: Option<String>,
}

fn builtin_label(id: &str) -> &'static str {
    match id {
        menubar::SHOW_APP => "Show Ante Desktop",
        menubar::NEW_SESSION => "New session",
        menubar::QUICK_COMPOSER => "Quick composer",
        menubar::OPEN_MARKETS => "Open Markets",
        menubar::OPEN_NOTES => "Open Notes",
        menubar::OPEN_AUTOMATIONS => "Open Automations",
        menubar::RUNNING_SESSIONS => "Running sessions (count)",
        menubar::NEXT_REMINDER => "Next reminder",
        menubar::PAUSE_ALERTS => "Pause alerts",
        menubar::MARKETS_TICKER => "Markets ticker",
        _ => "",
    }
}

fn describe(app: &AppHandle) -> Value {
    let contributions = plugins::menu_contributions(app);
    let ids: Vec<String> = contributions.iter().map(|c| c.item.item_id.clone()).collect();
    let config = menubar::with_plugin_items(
        lock(&runtime(app)).config.clone().unwrap_or_default(),
        &ids,
    );
    let markets = crate::markets::is_configured();
    let alerts = alerts_path(app).and_then(|p| crate::markets_alerts::read_paused(&p)).is_some();
    let mut available: Vec<AvailableItem> = Vec::new();
    for id in menubar::BUILTIN {
        let (ok, note) = match id {
            menubar::OPEN_MARKETS | menubar::MARKETS_TICKER if !markets => {
                (false, Some("Needs the ante-markets MCP server".to_string()))
            }
            menubar::PAUSE_ALERTS if !alerts => {
                (false, Some("Hidden until Markets alerts exist".to_string()))
            }
            menubar::QUICK_COMPOSER if !cfg!(target_os = "macos") => {
                (false, Some("macOS only".to_string()))
            }
            _ => (true, None),
        };
        available.push(AvailableItem {
            id: id.to_string(),
            label: builtin_label(id).to_string(),
            plugin: false,
            has_value: id == menubar::MARKETS_TICKER,
            available: ok,
            note,
        });
    }
    for c in &contributions {
        available.push(AvailableItem {
            id: c.item.item_id.clone(),
            label: format!("{} ({})", c.item.title, c.plugin_id),
            plugin: true,
            has_value: c.item.has_value,
            available: true,
            note: None,
        });
    }
    json!({
        "config": config,
        "available": available,
        "platform": if cfg!(target_os = "macos") { "macos" } else { "windows" },
    })
}

#[tauri::command(async)]
pub fn menubar_get(app: AppHandle) -> Value {
    describe(&app)
}

#[tauri::command(async)]
pub fn menubar_change(app: AppHandle, change: menubar::Change) -> Result<Value, String> {
    let path = config_path(&app).ok_or("No app data directory.")?;
    let ids: Vec<String> = plugins::menu_contributions(&app).into_iter().map(|c| c.item.item_id).collect();
    menubar::change(&mut lock(&runtime(&app)).config, &path, &ids, change)?;
    let _ = app.emit(CHANGED_EVENT, ());
    render(&app);
    Ok(describe(&app))
}

#[derive(Serialize)]
pub struct Preview {
    text: Option<String>,
    error: Option<String>,
}

/// What the title would read for `config` right now (fetches once; the tray's
/// own refreshes stay on their schedule).
#[tauri::command(async)]
pub fn menubar_preview(app: AppHandle, config: MenuBarConfig) -> Preview {
    let config = menubar::normalize(config);
    let outcome: Result<Option<String>, String> = match config.title_item_id.as_deref() {
        None => Ok(None),
        Some(menubar::MARKETS_TICKER) => fetch_ticker(&config.ticker_coins).map(Some),
        Some(id) => match plugins::menu_contributions(&app)
            .into_iter()
            .find(|c| c.item.item_id == id && c.value_command.is_some())
        {
            Some(contribution) => fetch_plugin(&app, &contribution).map(Some),
            None => Err("That plugin item is not available (is the plugin trusted and enabled?)".into()),
        },
    };
    match outcome {
        Ok(text) => Preview { text, error: None },
        Err(error) => Preview { text: Some(menubar::DASH.to_string()), error: Some(error.chars().take(200).collect()) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_cover_every_builtin() {
        for id in menubar::BUILTIN {
            assert!(!builtin_label(id).is_empty(), "{id}");
        }
    }

    #[test]
    fn short_keeps_one_line_under_32_chars() {
        assert_eq!(short("  Review the PR\nsecond"), "Review the PR");
        let long = short(&"x".repeat(80));
        assert_eq!(long.chars().count(), 32);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn coins_key_follows_the_config() {
        let mut config = MenuBarConfig::default();
        config.ticker_coins = vec!["BTC".into(), "ETH".into()];
        assert_eq!(coins_key(&config), "BTC,ETH");
    }

    #[test]
    fn quick_payloads_match_the_webview_kinds() {
        assert_eq!(
            quick_payload(&QuickAction::NewItem("todo")),
            json!({ "kind": "new-item", "itemKind": "todo" })
        );
        assert_eq!(
            quick_payload(&QuickAction::RunAutomation("a1".into())),
            json!({ "kind": "run-automation", "id": "a1" })
        );
        assert_eq!(
            quick_payload(&QuickAction::OpenCoin("ETH".into())),
            json!({ "kind": "open-view", "view": "markets", "coin": "ETH" })
        );
        assert_eq!(
            quick_payload(&QuickAction::OpenBoard),
            json!({ "kind": "open-view", "view": "notes", "board": true })
        );
    }

    #[test]
    fn quick_automations_keep_enabled_rows_in_order_and_cap() {
        let mut rows = vec![json!({ "id": "off", "name": "Off", "enabled": false })];
        rows.extend((0..12).map(|i| json!({ "id": format!("a{i}"), "name": format!("Job {i}"), "enabled": true })));
        rows.push(json!({ "name": "no id", "enabled": true }));
        let list = quick_automations(&Value::Array(rows));
        assert_eq!(list.len(), menubar::MAX_QUICK_ROWS);
        assert_eq!(list[0], QuickAutomation { id: "a0".into(), name: "Job 0".into() });
        assert!(quick_automations(&json!({})).is_empty());
    }

    #[test]
    fn tray_idles_only_when_the_macos_item_is_off() {
        assert!(tray_idle(true, false));
        assert!(!tray_idle(true, true));
        // Other platforms keep ticking; window visibility never matters.
        assert!(!tray_idle(false, false));
        assert!(!tray_idle(false, true));
    }

    #[test]
    fn item_intervals_floor_at_the_ticker_and_plugin_values() {
        let config = MenuBarConfig::default();
        assert_eq!(item_interval(&config, &[], menubar::MARKETS_TICKER), 30);
        assert_eq!(item_interval(&config, &[], "plugin:a:b"), menubar::MIN_INTERVAL_SEC);
    }
}
