use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use crate::session_store::{now_millis, validate_id, SessionStore};

pub(crate) const CHANGED: &str = "ante-desktop:automations-changed";

const MAX_NAME: usize = 200;
const MAX_PROMPT: usize = 1_000_000;
const MAX_TRIGGERS: usize = 20;
const MAX_RUNS_PER_AUTOMATION: i64 = 100;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    id: String,
    name: String,
    prompt: String,
    harness: String,
    model: String,
    #[serde(default)]
    model_settings: HashMap<String, String>,
    cwd: String,
    workspace_mode: String,
    #[serde(default)]
    worktree_cwd: String,
    #[serde(default)]
    session_folder_id: String,
    reuse_session: bool,
    runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    trigger_kind: String,
    #[serde(default)]
    trigger_event: String,
    schedule_kind: String,
    minute: i64,
    time: String,
    day_of_week: i64,
    #[serde(default)]
    triggers: Option<Vec<AutomationTrigger>>,
    missed_run_grace_minutes: i64,
    enabled: bool,
    next_run_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_session_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

/// What a save changes: these parts, from this version on. Every other part stays as it is now.
#[derive(Clone, Debug, Deserialize)]
pub struct AutomationChange {
    parts: Vec<String>,
    from: Automation,
}

#[derive(Clone, Debug, Serialize)]
pub struct SavedAutomation {
    #[serde(flatten)]
    automation: Automation,
    /// Nothing was saved: someone else changed these parts since.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    conflicts: Vec<&'static str>,
}

/// Compared in `automations.ts`.
const AUTOMATION_CHANGED: &str = "This automation changed since you saw it.";

/// Fields that only mean something together. The same list is in `automations.ts`.
const PARTS: &[(&str, &[&str])] = &[
    ("name", &["name"]),
    ("prompt", &["prompt"]),
    ("agent", &["harness", "model", "modelSettings"]),
    ("place", &["cwd", "workspaceMode", "worktreeCwd", "sessionFolderId"]),
    ("session", &["reuseSession"]),
    ("access", &["runtimeMode"]),
    ("schedule", &["triggerKind", "triggerEvent", "scheduleKind", "minute", "time", "dayOfWeek", "triggers"]),
    ("grace", &["missedRunGraceMinutes"]),
    ("enabled", &["enabled"]),
];

/// The automation as it is now with the changed parts of `input`, and the parts that others changed too.
fn apply_change(
    now: &Automation,
    input: &AutomationUpsert,
    change: &AutomationChange,
) -> Result<(AutomationUpsert, Vec<&'static str>), String> {
    let json = |value: serde_json::Result<serde_json::Value>| value.map_err(|error| error.to_string());
    let (current, from) = (json(serde_json::to_value(now))?, json(serde_json::to_value(&change.from))?);
    let (wanted, mut merged) = (json(serde_json::to_value(input))?, current.clone());
    let changes = |part: &str| change.parts.iter().any(|name| name == part);
    let mut conflicts = Vec::new();
    for (part, fields) in PARTS {
        let moved = fields.iter().any(|field| current[field] != from[field]);
        if changes(part) {
            if moved && fields.iter().any(|field| current[field] != wanted[field]) {
                conflicts.push(*part);
            }
            for field in *fields {
                merged[field] = wanted[field].clone();
            }
        } else if *part == "schedule" && moved && changes("enabled") && input.enabled {
            // Turning it on starts a schedule that this person has not seen.
            conflicts.push(*part);
        }
    }
    if changes("schedule") || changes("enabled") {
        merged["nextRunAt"] = wanted["nextRunAt"].clone();
    }
    Ok((serde_json::from_value(merged).map_err(|error| error.to_string())?, conflicts))
}

/// What a save stores, checked. With conflicts nothing is stored.
fn to_save(
    previous: Option<&Automation>,
    input: AutomationUpsert,
    change: Option<&AutomationChange>,
    now: i64,
) -> Result<(AutomationUpsert, Vec<&'static str>), String> {
    let sets_time = change.is_none_or(|change| change.parts.iter().any(|part| part == "schedule" || part == "enabled"));
    validate_upsert(&input, now, sets_time)?;
    match (previous, change) {
        (None, None) => Ok((input, Vec::new())),
        (None, Some(_)) => Err("This automation was deleted.".into()),
        (Some(_), None) => Err("This automation is there already. Open it again to change it.".into()),
        (Some(previous), Some(change)) => {
            let (merged, conflicts) = apply_change(previous, &input, change)?;
            if conflicts.is_empty() {
                validate_upsert(&merged, now, sets_time)?;
            }
            Ok((merged, conflicts))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpsert {
    id: String,
    name: String,
    prompt: String,
    harness: String,
    model: String,
    #[serde(default)]
    model_settings: HashMap<String, String>,
    cwd: String,
    workspace_mode: String,
    #[serde(default)]
    worktree_cwd: String,
    #[serde(default)]
    session_folder_id: String,
    #[serde(default)]
    reuse_session: bool,
    runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    trigger_kind: String,
    #[serde(default)]
    trigger_event: String,
    schedule_kind: String,
    minute: i64,
    time: String,
    day_of_week: i64,
    #[serde(default)]
    triggers: Option<Vec<AutomationTrigger>>,
    missed_run_grace_minutes: i64,
    #[serde(default = "default_true")]
    enabled: bool,
    next_run_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    id: String,
    automation_id: String,
    trigger: String,
    scheduled_for: i64,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<i64>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTrigger {
    #[serde(default)]
    id: String,
    kind: String,
    #[serde(default)]
    event: String,
    #[serde(default = "default_schedule_kind")]
    schedule_kind: String,
    #[serde(default)]
    minute: i64,
    #[serde(default = "default_time")]
    time: String,
    #[serde(default = "default_day_of_week")]
    day_of_week: i64,
    #[serde(default)]
    repos: Vec<String>,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    branch: String,
    #[serde(default = "default_actor")]
    actor: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DueAutomationRun {
    automation: Automation,
    run: AutomationRun,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationEventClaim {
    event_key: String,
    event_kind: String,
    event: String,
    scheduled_for: i64,
    prompt: String,
}

fn default_true() -> bool {
    true
}

fn default_trigger_kind() -> String {
    "time".into()
}

fn default_schedule_kind() -> String {
    "weekdays".into()
}

fn default_time() -> String {
    "09:00".into()
}

fn default_day_of_week() -> i64 {
    1
}

fn default_actor() -> String {
    "anyone".into()
}

pub(crate) fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS automations (
           id TEXT PRIMARY KEY,
           definition_json TEXT NOT NULL,
           enabled INTEGER NOT NULL,
           next_run_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS automations_due_idx
           ON automations (enabled, next_run_at);
         CREATE TABLE IF NOT EXISTS automation_runs (
           id TEXT PRIMARY KEY,
           automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
           created_at INTEGER NOT NULL,
           run_json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS automation_runs_history_idx
           ON automation_runs (automation_id, created_at DESC);
         CREATE TABLE IF NOT EXISTS automation_event_claims (
           automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
           event_key TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           PRIMARY KEY (automation_id, event_key)
         );",
    )?;

    // Backfill claims from pre-ledger run history. Invalid legacy rows should not
    // prevent the session store from opening.
    let mut statement =
        conn.prepare("SELECT automation_id, created_at, run_json FROM automation_runs")?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut claims = Vec::new();
    for row in rows {
        let (automation_id, created_at, raw) = row?;
        if let Ok(run) = serde_json::from_str::<AutomationRun>(&raw) {
            if let Some(event_key) = run.event_key {
                claims.push((automation_id, event_key, created_at));
            }
        }
    }
    drop(statement);
    for (automation_id, event_key, created_at) in claims {
        conn.execute(
            "INSERT OR IGNORE INTO automation_event_claims
             (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
            params![automation_id, event_key, created_at],
        )?;
    }
    Ok(())
}

/// `sets_time`: this save says when the next run is. A time that stays as it was can have passed: the automation is
/// paused, or its run is due and is about to be claimed.
fn validate_upsert(input: &AutomationUpsert, now: i64, sets_time: bool) -> Result<(), String> {
    validate_id(&input.id, "automation")?;
    if input.name.trim().is_empty() || input.name.len() > MAX_NAME {
        return Err("Automation name is required and must be under 200 characters.".into());
    }
    if input.prompt.trim().is_empty() || input.prompt.len() > MAX_PROMPT {
        return Err("Automation prompt is required.".into());
    }
    if input.cwd.trim().is_empty() {
        return Err("Choose a project for this automation.".into());
    }
    if !matches!(
        input.workspace_mode.as_str(),
        "current" | "worktree" | "existing"
    ) {
        return Err("Invalid automation workspace mode.".into());
    }
    if input.workspace_mode == "existing" {
        let path = input.worktree_cwd.trim();
        if path.is_empty() || path.len() > 1_000 {
            return Err("Choose an existing worktree for this automation.".into());
        }
    }
    if input.session_folder_id.len() > 80 {
        return Err("Invalid automation session folder.".into());
    }
    if !matches!(
        input.runtime_mode.as_str(),
        "supervised" | "auto-accept-edits" | "auto" | "full-access"
    ) {
        return Err("Invalid automation run mode.".into());
    }
    if !matches!(
        input.trigger_kind.as_str(),
        "time" | "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if input.trigger_event.len() > 200 {
        return Err("Invalid automation trigger event.".into());
    }
    if !matches!(
        input.schedule_kind.as_str(),
        "hourly" | "daily" | "weekdays" | "weekly"
    ) {
        return Err("Invalid automation schedule.".into());
    }
    if !(0..=59).contains(&input.minute)
        || !(0..=6).contains(&input.day_of_week)
        || !valid_time(&input.time)
    {
        return Err("Invalid automation time.".into());
    }
    if !(0..=43_200).contains(&input.missed_run_grace_minutes) {
        return Err("Invalid missed-run grace period.".into());
    }
    if sets_time && input.next_run_at <= now {
        return Err("The next automation run must be in the future.".into());
    }
    if let Some(triggers) = &input.triggers {
        if triggers.len() > MAX_TRIGGERS {
            return Err("Too many automation triggers.".into());
        }
        for trigger in triggers {
            validate_trigger(trigger)?;
        }
    }
    Ok(())
}

fn validate_trigger(trigger: &AutomationTrigger) -> Result<(), String> {
    if !matches!(
        trigger.kind.as_str(),
        "time" | "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if trigger.event.len() > 200
        || trigger.repo.len() > 400
        || trigger.branch.len() > 400
        || trigger.actor.len() > 200
        || trigger.repos.len() > 50
        || trigger.repos.iter().any(|repo| repo.len() > 400)
    {
        return Err("Invalid automation trigger event.".into());
    }
    if !matches!(
        trigger.schedule_kind.as_str(),
        "hourly" | "daily" | "weekdays" | "weekly"
    ) {
        return Err("Invalid automation schedule.".into());
    }
    if !(0..=59).contains(&trigger.minute)
        || !(0..=6).contains(&trigger.day_of_week)
        || !valid_time(&trigger.time)
    {
        return Err("Invalid automation time.".into());
    }
    Ok(())
}

fn hydrate_triggers(automation: &mut Automation) {
    if automation.triggers.is_some() {
        return;
    }
    automation.triggers = Some(vec![legacy_trigger(automation)]);
}

fn legacy_trigger(automation: &Automation) -> AutomationTrigger {
    trigger_from_fields(
        &automation.id,
        &automation.trigger_kind,
        &automation.trigger_event,
        &automation.schedule_kind,
        automation.minute,
        &automation.time,
        automation.day_of_week,
    )
}

fn has_time_trigger(automation: &Automation) -> bool {
    match &automation.triggers {
        Some(triggers) => triggers.iter().any(|trigger| trigger.kind == "time"),
        None => automation.trigger_kind == "time",
    }
}

fn normalize_triggers(input: &AutomationUpsert) -> Vec<AutomationTrigger> {
    let mut triggers = input.triggers.clone().unwrap_or_else(|| {
        vec![trigger_from_fields(
            &input.id,
            &input.trigger_kind,
            &input.trigger_event,
            &input.schedule_kind,
            input.minute,
            &input.time,
            input.day_of_week,
        )]
    });
    for trigger in &mut triggers {
        if trigger.id.trim().is_empty() {
            trigger.id = Uuid::new_v4().to_string();
        }
        trigger.event = trigger.event.trim().to_string();
        trigger.repo = trigger.repo.trim().to_string();
        trigger.branch = trigger.branch.trim().to_string();
        trigger.actor = trigger.actor.trim().to_string();
        if trigger.actor.is_empty() {
            trigger.actor = default_actor();
        }
        trigger.repos = trigger
            .repos
            .iter()
            .map(|repo| repo.trim().to_string())
            .filter(|repo| !repo.is_empty())
            .collect();
    }
    triggers
}

fn trigger_from_fields(
    id: &str,
    kind: &str,
    event: &str,
    schedule_kind: &str,
    minute: i64,
    time: &str,
    day_of_week: i64,
) -> AutomationTrigger {
    AutomationTrigger {
        id: format!("{id}:legacy"),
        kind: kind.to_string(),
        event: if event.is_empty() {
            schedule_kind.to_string()
        } else {
            event.to_string()
        },
        schedule_kind: schedule_kind.to_string(),
        minute,
        time: time.to_string(),
        day_of_week,
        repos: Vec::new(),
        repo: String::new(),
        branch: String::new(),
        actor: default_actor(),
    }
}

fn parse_automation(value: String) -> Result<Automation, String> {
    let mut automation: Automation =
        serde_json::from_str(&value).map_err(|error| error.to_string())?;
    hydrate_triggers(&mut automation);
    Ok(automation)
}

fn valid_time(value: &str) -> bool {
    let Some((hour, minute)) = value.split_once(':') else {
        return false;
    };
    hour.len() == 2
        && minute.len() == 2
        && hour.parse::<u8>().is_ok_and(|value| value < 24)
        && minute.parse::<u8>().is_ok_and(|value| value < 60)
}

fn list(conn: &Connection) -> Result<Vec<Automation>, String> {
    let mut statement = conn
        .prepare("SELECT definition_json FROM automations ORDER BY updated_at DESC, id")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| {
        let value = row.map_err(|error| error.to_string())?;
        parse_automation(value)
    })
    .collect()
}

/// True when an enabled automation with a time trigger is due. Read-only; the
/// background scheduler uses it to wake the webview, which owns the claim.
pub(crate) fn has_due_time_automation(conn: &Connection, now: i64) -> Result<bool, String> {
    let mut statement = conn
        .prepare("SELECT definition_json FROM automations WHERE enabled = 1 AND next_run_at <= ?1")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([now], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    for row in rows {
        let raw = row.map_err(|error| error.to_string())?;
        if let Ok(mut automation) = parse_automation(raw) {
            hydrate_triggers(&mut automation);
            if has_time_trigger(&automation) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn get(conn: &Connection, id: &str) -> Result<Option<Automation>, String> {
    let raw = conn
        .query_row(
            "SELECT definition_json FROM automations WHERE id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    raw.map(parse_automation).transpose()
}

fn write_automation(conn: &Connection, automation: &Automation) -> Result<(), String> {
    let raw = serde_json::to_string(automation).map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           definition_json = excluded.definition_json,
           enabled = excluded.enabled,
           next_run_at = excluded.next_run_at,
           updated_at = excluded.updated_at",
        params![
            automation.id,
            raw,
            automation.enabled,
            automation.next_run_at,
            automation.updated_at
        ],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn write_run(conn: &Connection, run: &AutomationRun) -> Result<(), String> {
    let raw = serde_json::to_string(run).map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO automation_runs (id, automation_id, created_at, run_json)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET run_json = excluded.run_json",
        params![run.id, run.automation_id, run.created_at, raw],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn new_run(
    automation_id: &str,
    trigger: &str,
    scheduled_for: i64,
    now: i64,
    prompt: &str,
) -> AutomationRun {
    AutomationRun {
        id: Uuid::new_v4().to_string(),
        automation_id: automation_id.to_string(),
        trigger: trigger.to_string(),
        scheduled_for,
        created_at: now,
        started_at: None,
        completed_at: None,
        status: "pending".into(),
        session_id: None,
        error: None,
        event_key: None,
        event_kind: None,
        event: None,
        prompt: Some(prompt.to_string()),
    }
}

fn new_event_run(
    automation_id: &str,
    event_key: &str,
    event_kind: &str,
    event: &str,
    scheduled_for: i64,
    now: i64,
    prompt: &str,
) -> AutomationRun {
    let mut run = new_run(automation_id, "event", scheduled_for, now, prompt);
    run.event_key = Some(event_key.to_string());
    run.event_kind = Some(event_kind.to_string());
    run.event = Some(event.to_string());
    run
}

fn validate_event_key(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 400
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'/' | b'.')
        })
    {
        return Err("Invalid automation event key.".into());
    }
    Ok(())
}

fn has_event_trigger(automation: &Automation, kind: &str, event: &str) -> bool {
    match &automation.triggers {
        Some(triggers) => triggers
            .iter()
            .any(|trigger| trigger.kind == kind && trigger.event == event),
        None => automation.trigger_kind == kind && automation.trigger_event == event,
    }
}

fn list_runs(conn: &Connection, automation_id: &str) -> Result<Vec<AutomationRun>, String> {
    let mut statement = conn
        .prepare(
            "SELECT run_json FROM automation_runs WHERE automation_id = ?1
             ORDER BY created_at DESC LIMIT 100",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([automation_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| {
        let value = row.map_err(|error| error.to_string())?;
        serde_json::from_str(&value).map_err(|error| error.to_string())
    })
    .collect()
}

fn trim_history(conn: &Connection, automation_id: &str) -> Result<(), String> {
    let mut statement = conn
        .prepare(
            "SELECT id, run_json FROM automation_runs WHERE automation_id = ?1
             ORDER BY created_at DESC, id DESC",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([automation_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?;
    let mut delete_ids = Vec::new();
    for (index, row) in rows.enumerate() {
        let (id, raw) = row.map_err(|error| error.to_string())?;
        if index < MAX_RUNS_PER_AUTOMATION as usize {
            continue;
        }
        let run: AutomationRun = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        if matches!(
            run.status.as_str(),
            "succeeded" | "failed" | "skipped" | "cancelled"
        ) {
            delete_ids.push(id);
        }
    }
    drop(statement);
    for id in delete_ids {
        conn.execute("DELETE FROM automation_runs WHERE id = ?1", [id])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn apply_run_summary(automation: &mut Automation, run: &AutomationRun) {
    if automation
        .last_run_at
        .is_none_or(|last_run_at| run.created_at >= last_run_at)
    {
        automation.last_run_at = Some(run.created_at);
        automation.last_run_status = Some(run.status.clone());
        automation.last_run_error = run.error.clone();
        if run.session_id.is_some() {
            automation.last_session_id = run.session_id.clone();
        }
    }
}

#[tauri::command(async)]
pub fn automations_list(store: State<'_, SessionStore>) -> Result<Vec<Automation>, String> {
    let conn = store.lock_conn()?;
    list(&conn)
}

#[tauri::command(async)]
pub fn automations_upsert(
    app: AppHandle,
    store: State<'_, SessionStore>,
    automation: AutomationUpsert,
    change: Option<AutomationChange>,
) -> Result<SavedAutomation, String> {
    let now = now_millis();
    let conn = store.lock_conn()?;
    let previous = get(&conn, &automation.id)?;
    let (automation, conflicts) = to_save(previous.as_ref(), automation, change.as_ref(), now)?;
    if let (Some(previous), false) = (&previous, conflicts.is_empty()) {
        return Ok(SavedAutomation { automation: previous.clone(), conflicts });
    }
    let triggers = Some(normalize_triggers(&automation));
    let created_at = previous
        .as_ref()
        .map(|value| value.created_at)
        .unwrap_or(now);
    let updated_at = next_version(previous.as_ref(), now);
    let worktree_cwd = if automation.workspace_mode == "existing" {
        automation.worktree_cwd.trim().to_string()
    } else {
        String::new()
    };
    let saved = Automation {
        id: automation.id,
        name: automation.name.trim().to_string(),
        prompt: automation.prompt,
        harness: automation.harness,
        model: automation.model,
        model_settings: automation.model_settings,
        cwd: automation.cwd,
        workspace_mode: automation.workspace_mode,
        worktree_cwd,
        session_folder_id: automation.session_folder_id.trim().to_string(),
        reuse_session: automation.reuse_session,
        runtime_mode: automation.runtime_mode,
        trigger_kind: automation.trigger_kind,
        trigger_event: automation.trigger_event.trim().to_string(),
        schedule_kind: automation.schedule_kind,
        minute: automation.minute,
        time: automation.time,
        day_of_week: automation.day_of_week,
        triggers,
        missed_run_grace_minutes: automation.missed_run_grace_minutes,
        enabled: automation.enabled,
        next_run_at: automation.next_run_at,
        last_run_at: previous.as_ref().and_then(|value| value.last_run_at),
        last_run_status: previous
            .as_ref()
            .and_then(|value| value.last_run_status.clone()),
        last_run_error: previous
            .as_ref()
            .and_then(|value| value.last_run_error.clone()),
        last_session_id: previous.and_then(|value| value.last_session_id),
        created_at,
        updated_at,
    };
    write_automation(&conn, &saved)?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(SavedAutomation { automation: saved, conflicts: vec![] })
}

/// `updated_at` of a save: a later one each time, also when two come at once or the clock was set back.
fn next_version(previous: Option<&Automation>, now: i64) -> i64 {
    previous.map_or(now, |previous| now.max(previous.updated_at + 1))
}

/// Deletes the automation, with its runs, only while it is the version of `updated_at`. Only a save moves that: a run
/// that starts, ends or is scheduled does not.
fn delete_shown(conn: &Connection, id: &str, updated_at: i64) -> Result<(), String> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|error| error.to_string())?;
    let now: Option<i64> = tx
        .query_row("SELECT updated_at FROM automations WHERE id = ?1", [id], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    if now.is_some_and(|now| now != updated_at) {
        return Err(AUTOMATION_CHANGED.into());
    }
    tx.execute("DELETE FROM automations WHERE id = ?1", [id])
        .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn automations_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    updated_at: i64,
) -> Result<(), String> {
    validate_id(&id, "automation")?;
    let conn = store.lock_conn()?;
    delete_shown(&conn, &id, updated_at)?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command(async)]
pub fn automation_runs_list(
    store: State<'_, SessionStore>,
    automation_id: String,
) -> Result<Vec<AutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    let conn = store.lock_conn()?;
    let mut runs = list_runs(&conn, &automation_id)?;
    // Launch prompts can be large and are only needed by restart recovery, not
    // by the run-history surface.
    for run in &mut runs {
        run.prompt = None;
    }
    Ok(runs)
}

#[tauri::command(async)]
pub fn automation_runs_recover(
    app: AppHandle,
    store: State<'_, SessionStore>,
    started_before: i64,
    now: i64,
) -> Result<Vec<DueAutomationRun>, String> {
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut statement = tx
        .prepare(
            "SELECT run_json FROM automation_runs WHERE created_at <= ?1
             ORDER BY created_at, id",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([started_before], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    let mut runs = Vec::new();
    for row in rows {
        let raw = row.map_err(|error| error.to_string())?;
        runs.push(serde_json::from_str::<AutomationRun>(&raw).map_err(|error| error.to_string())?);
    }
    drop(statement);

    let mut due = Vec::new();
    let mut changed = false;
    let mut changed_automation_ids = Vec::new();
    for mut run in runs {
        if run.status != "pending" && run.status != "running" {
            continue;
        }
        let Some(mut automation) = get(&tx, &run.automation_id)? else {
            continue;
        };
        if run.status == "running" {
            run.status = "cancelled".into();
            run.completed_at = Some(now);
            run.error = Some("Interrupted when Ante Desktop last stopped.".into());
            apply_run_summary(&mut automation, &run);
            write_run(&tx, &run)?;
            write_automation(&tx, &automation)?;
            changed_automation_ids.push(run.automation_id.clone());
            changed = true;
            continue;
        }
        if run.trigger == "event"
            && run
                .prompt
                .as_deref()
                .is_none_or(|prompt| prompt.trim().is_empty())
        {
            run.status = "failed".into();
            run.completed_at = Some(now);
            run.error = Some("The Inbox event prompt was not available after restart.".into());
            apply_run_summary(&mut automation, &run);
            write_run(&tx, &run)?;
            write_automation(&tx, &automation)?;
            changed_automation_ids.push(run.automation_id.clone());
            changed = true;
            continue;
        }
        due.push(DueAutomationRun { automation, run });
    }
    changed_automation_ids.sort();
    changed_automation_ids.dedup();
    for automation_id in changed_automation_ids {
        trim_history(&tx, &automation_id)?;
    }
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    if changed || !due.is_empty() {
        let _ = app.emit(CHANGED, ());
    }
    Ok(due)
}

#[tauri::command(async)]
pub fn automation_run_now(
    app: AppHandle,
    store: State<'_, SessionStore>,
    automation_id: String,
    now: i64,
) -> Result<AutomationRun, String> {
    validate_id(&automation_id, "automation")?;
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    let run = new_run(&automation_id, "manual", now, now, &automation.prompt);
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = None;
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

#[tauri::command(async)]
pub fn automations_claim_due(
    app: AppHandle,
    store: State<'_, SessionStore>,
    automation_id: String,
    expected_next_run_at: i64,
    next_run_at: i64,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    if next_run_at <= expected_next_run_at {
        return Err("The following automation occurrence must advance the schedule.".into());
    }
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let current = get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    if !has_time_trigger(&current) {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let claimed = tx
        .execute(
            "UPDATE automations SET next_run_at = ?1
             WHERE id = ?2 AND enabled = 1 AND next_run_at = ?3 AND next_run_at <= ?4",
            params![next_run_at, automation_id, expected_next_run_at, now],
        )
        .map_err(|error| error.to_string())?;
    if claimed == 0 {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    automation.next_run_at = next_run_at;
    let mut run = new_run(
        &automation_id,
        "scheduled",
        expected_next_run_at,
        now,
        &automation.prompt,
    );
    let grace_ms = automation.missed_run_grace_minutes.saturating_mul(60_000);
    let missed = now.saturating_sub(expected_next_run_at);
    let dispatch = missed <= grace_ms;
    if !dispatch {
        run.status = "skipped".into();
        run.completed_at = Some(now);
        run.error = Some("Missed the scheduled run beyond its grace period.".into());
    }
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = run.error.clone();
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(Some(DueAutomationRun { automation, run }))
}

#[tauri::command(async)]
pub fn automations_claim_event(
    app: AppHandle,
    store: State<'_, SessionStore>,
    automation_id: String,
    claim: AutomationEventClaim,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    validate_event_key(&claim.event_key)?;
    if !matches!(
        claim.event_kind.as_str(),
        "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if claim.event.is_empty() || claim.event.len() > 200 {
        return Err("Invalid automation trigger event.".into());
    }
    if claim.prompt.trim().is_empty() || claim.prompt.len() > MAX_PROMPT + 10_000 {
        return Err("Invalid automation run prompt.".into());
    }
    let scheduled_for = if claim.scheduled_for > 0 {
        claim.scheduled_for
    } else {
        now
    };
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    if !automation.enabled || !has_event_trigger(&automation, &claim.event_kind, &claim.event) {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let claimed = tx
        .execute(
            "INSERT OR IGNORE INTO automation_event_claims
             (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
            params![automation_id, claim.event_key, now],
        )
        .map_err(|error| error.to_string())?;
    if claimed == 0 {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let run = new_event_run(
        &automation_id,
        &claim.event_key,
        &claim.event_kind,
        &claim.event,
        scheduled_for,
        now,
        &claim.prompt,
    );
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = None;
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(Some(DueAutomationRun { automation, run }))
}

#[tauri::command(async)]
pub fn automation_run_update(
    app: AppHandle,
    store: State<'_, SessionStore>,
    run_id: String,
    status: String,
    session_id: Option<String>,
    error: Option<String>,
    now: i64,
) -> Result<AutomationRun, String> {
    validate_id(&run_id, "automation run")?;
    if let Some(session_id) = session_id.as_deref() {
        validate_id(session_id, "session")?;
    }
    if !matches!(
        status.as_str(),
        "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"
    ) {
        return Err("Invalid automation run status.".into());
    }
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let raw = tx
        .query_row(
            "SELECT run_json FROM automation_runs WHERE id = ?1",
            [&run_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Automation run not found.".to_string())?;
    let mut run: AutomationRun = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    run.status = status;
    if run.status == "running" && run.started_at.is_none() {
        run.started_at = Some(now);
    }
    if matches!(
        run.status.as_str(),
        "succeeded" | "failed" | "skipped" | "cancelled"
    ) {
        run.completed_at = Some(now);
    }
    if session_id.is_some() {
        run.session_id = session_id;
    }
    run.error = error.filter(|value| !value.trim().is_empty());
    let mut automation =
        get(&tx, &run.automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    apply_run_summary(&mut automation, &run);
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &run.automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_time_automations_are_detected_without_claiming() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut automation: Automation = serde_json::from_value(serde_json::json!({
            "id": "a1", "name": "N", "prompt": "p", "harness": "ante", "model": "m",
            "cwd": "/x", "workspaceMode": "local", "reuseSession": false,
            "runtimeMode": "supervised", "scheduleKind": "daily", "minute": 0,
            "time": "09:00", "dayOfWeek": 1, "missedRunGraceMinutes": 5,
            "enabled": true, "nextRunAt": 100, "createdAt": 1, "updatedAt": 1
        }))
        .unwrap();
        hydrate_triggers(&mut automation);
        write_automation(&conn, &automation).unwrap();
        assert!(!has_due_time_automation(&conn, 99).unwrap());
        assert!(has_due_time_automation(&conn, 100).unwrap());
        assert!(has_due_time_automation(&conn, 100).unwrap(), "read-only: still due");
        automation.enabled = false;
        write_automation(&conn, &automation).unwrap();
        assert!(!has_due_time_automation(&conn, 500).unwrap());
    }

    #[test]
    fn a_delete_takes_only_the_version_that_was_shown() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut automation: Automation = serde_json::from_value(serde_json::json!({
            "id": "a1", "name": "N", "prompt": "p", "harness": "ante", "model": "m",
            "cwd": "/x", "workspaceMode": "local", "reuseSession": false,
            "runtimeMode": "supervised", "scheduleKind": "daily", "minute": 0,
            "time": "09:00", "dayOfWeek": 1, "missedRunGraceMinutes": 5,
            "enabled": true, "nextRunAt": 100, "createdAt": 1, "updatedAt": 10
        }))
        .unwrap();
        write_automation(&conn, &automation).unwrap();
        write_run(&conn, &new_run("a1", "manual", 20, 20, "p")).unwrap();

        // Edited after the question opened, even in the same moment: nothing goes, nor its runs.
        automation.prompt = "new".into();
        automation.updated_at = next_version(Some(&automation), 10);
        write_automation(&conn, &automation).unwrap();
        assert_eq!(delete_shown(&conn, "a1", 10).unwrap_err(), AUTOMATION_CHANGED);
        assert_eq!(get(&conn, "a1").unwrap().unwrap().prompt, "new");
        assert_eq!(list_runs(&conn, "a1").unwrap().len(), 1);

        // A run started, ended and moved the next one on: that is no edit.
        let mut run = new_run("a1", "scheduled", 100, 100, "new");
        run.status = "failed".into();
        run.error = Some("no".into());
        apply_run_summary(&mut automation, &run);
        automation.next_run_at = 200;
        write_run(&conn, &run).unwrap();
        write_automation(&conn, &automation).unwrap();
        let shown = automation.updated_at;
        delete_shown(&conn, "a1", shown).unwrap();
        assert!(get(&conn, "a1").unwrap().is_none());
        assert!(list_runs(&conn, "a1").unwrap().is_empty());
        // Gone already is what was asked for.
        delete_shown(&conn, "a1", shown).unwrap();
    }

    #[test]
    fn each_save_is_a_later_version() {
        let saved = |updated_at: i64| -> Automation {
            serde_json::from_value(serde_json::json!({
                "id": "a1", "name": "N", "prompt": "p", "harness": "ante", "model": "m",
                "cwd": "/x", "workspaceMode": "local", "reuseSession": false,
                "runtimeMode": "supervised", "scheduleKind": "daily", "minute": 0,
                "time": "09:00", "dayOfWeek": 1, "missedRunGraceMinutes": 5,
                "enabled": true, "nextRunAt": 100, "createdAt": 1, "updatedAt": updated_at
            }))
            .unwrap()
        };
        assert_eq!(next_version(None, 50), 50);
        assert_eq!(next_version(Some(&saved(10)), 50), 50);
        assert_eq!(next_version(Some(&saved(50)), 50), 51);
        assert_eq!(next_version(Some(&saved(90)), 50), 91);
    }

    /// The runs in this file write the automation again. None of them may count as an edit.
    #[test]
    fn only_a_save_moves_the_version() {
        let code = include_str!("automations.rs").split("mod tests").next().unwrap();
        assert_eq!(code.matches("updated_at,\n    };").count(), 1);
        assert_eq!(code.matches(".updated_at = ").count(), 0);
    }

    #[test]
    fn a_save_changes_only_what_the_person_changed() {
        let row = serde_json::json!({
            "id": "a1", "name": "N", "prompt": "p", "harness": "ante", "model": "m",
            "cwd": "/x", "workspaceMode": "local", "reuseSession": false,
            "runtimeMode": "supervised", "scheduleKind": "daily", "minute": 0,
            "time": "09:00", "dayOfWeek": 1, "missedRunGraceMinutes": 5,
            "enabled": true, "nextRunAt": 100, "createdAt": 1, "updatedAt": 1
        });
        let made = |changes: serde_json::Value| {
            let mut value = row.clone();
            for (key, change) in changes.as_object().unwrap() {
                value[key] = change.clone();
            }
            value
        };
        let run_from = |from: serde_json::Value, now: serde_json::Value, input: serde_json::Value, parts: &[&str]| {
            let change = AutomationChange {
                parts: parts.iter().map(|part| part.to_string()).collect(),
                from: serde_json::from_value(from).unwrap(),
            };
            apply_change(&serde_json::from_value(now).unwrap(), &serde_json::from_value(input).unwrap(), &change).unwrap()
        };
        let run = |now, input, parts: &[&str]| run_from(row.clone(), now, input, parts);
        let none = serde_json::json!({});
        // Paused elsewhere while this window still says Active: a new prompt does not turn it on.
        let paused = made(serde_json::json!({"enabled": false, "nextRunAt": 7}));
        let (saved, conflicts) = run(paused.clone(), made(serde_json::json!({"prompt": "new", "nextRunAt": 500})), &["prompt"]);
        assert!(conflicts.is_empty());
        assert_eq!((saved.prompt.as_str(), saved.enabled, saved.next_run_at), ("new", false, 7));
        // Both changed the prompt.
        let theirs = made(serde_json::json!({"prompt": "theirs"}));
        assert_eq!(run(theirs.clone(), made(serde_json::json!({"prompt": "mine"})), &["prompt"]).1, ["prompt"]);
        assert!(run(theirs.clone(), theirs, &["prompt"]).1.is_empty());
        // Turning on a schedule that was changed since is asked about; turning it off never is.
        let later = made(serde_json::json!({"time": "03:00", "enabled": false}));
        let off = made(serde_json::json!({"enabled": false}));
        assert_eq!(run_from(off, later.clone(), made(none.clone()), &["enabled"]).1, ["schedule"]);
        let (off, conflicts) = run(later, made(serde_json::json!({"enabled": false})), &["enabled"]);
        assert!(conflicts.is_empty() && !off.enabled && off.time == "03:00");
        // A schedule goes in whole, with its next run.
        let (moved, _) = run(made(none), made(serde_json::json!({"time": "10:00", "nextRunAt": 900})), &["schedule"]);
        assert_eq!((moved.time.as_str(), moved.next_run_at), ("10:00", 900));
        // Every field a window sends is in a part, so none is dropped without a word.
        let input = serde_json::to_value(serde_json::from_value::<AutomationUpsert>(row.clone()).unwrap()).unwrap();
        for field in input.as_object().unwrap().keys().filter(|field| !["id", "nextRunAt"].contains(&field.as_str())) {
            assert!(PARTS.iter().any(|(_, fields)| fields.contains(&field.as_str())), "{field}");
        }
    }

    #[test]
    fn a_time_that_has_passed_does_not_stop_an_edit() {
        let row = |enabled: bool, next: i64| {
            serde_json::json!({
                "id": "a", "name": "Audit", "prompt": "Look", "harness": "codex", "model": "m",
                "modelSettings": {}, "cwd": "/w", "workspaceMode": "current", "reuseSession": false, "runtimeMode": "supervised",
                "scheduleKind": "daily", "minute": 0, "time": "09:00", "dayOfWeek": 1,
                "missedRunGraceMinutes": 5, "enabled": enabled, "nextRunAt": next, "createdAt": 1, "updatedAt": 1
            })
        };
        let save = |stored: serde_json::Value, mut input: serde_json::Value, parts: &[&str]| {
            let change = AutomationChange {
                parts: parts.iter().map(|part| part.to_string()).collect(),
                from: serde_json::from_value(stored.clone()).unwrap(),
            };
            input["prompt"] = "Look twice".into();
            let stored: Automation = serde_json::from_value(stored).unwrap();
            to_save(Some(&stored), serde_json::from_value(input).unwrap(), Some(&change), 1_000).map(|(saved, conflicts)| {
                assert!(conflicts.is_empty());
                (saved.prompt, saved.enabled, saved.next_run_at)
            })
        };
        // Paused, and its time went by.
        assert_eq!(save(row(false, 10), row(false, 2_000), &["prompt"]), Ok(("Look twice".into(), false, 10)));
        // On, and it came due between opening and saving: that run is still to be claimed, so its time stays.
        assert_eq!(save(row(true, 990), row(true, 2_000), &["prompt"]), Ok(("Look twice".into(), true, 990)));
        // Turning it on takes the new time, so it does not run at once for the one that passed.
        assert_eq!(save(row(false, 10), row(true, 2_000), &["prompt", "enabled"]), Ok(("Look twice".into(), true, 2_000)));
        // A time that this save sets has to be to come.
        for parts in [["prompt", "enabled"], ["prompt", "schedule"]] {
            assert!(save(row(false, 10), row(true, 990), &parts).unwrap_err().contains("in the future"));
        }
        let new: AutomationUpsert = serde_json::from_value(row(true, 990)).unwrap();
        assert!(to_save(None, new, None, 1_000).unwrap_err().contains("in the future"));
    }

    #[test]
    fn validates_time_fields() {
        assert!(valid_time("09:30"));
        assert!(valid_time("23:59"));
        assert!(!valid_time("24:00"));
        assert!(!valid_time("9:30"));
    }

    #[test]
    fn existing_automations_default_to_time_triggers() {
        let automation = Automation {
            id: "automation-id".into(),
            name: "Audit".into(),
            prompt: "Review the repository".into(),
            harness: "codex".into(),
            model: "model".into(),
            model_settings: HashMap::new(),
            cwd: "/tmp".into(),
            workspace_mode: "worktree".into(),
            worktree_cwd: String::new(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "auto".into(),
            trigger_kind: "github".into(),
            trigger_event: "pull_request_opened".into(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 720,
            enabled: true,
            next_run_at: 1,
            last_run_at: None,
            last_run_status: None,
            last_run_error: None,
            last_session_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut stored = serde_json::to_value(automation).unwrap();
        stored
            .as_object_mut()
            .unwrap()
            .remove("triggerKind")
            .unwrap();
        stored
            .as_object_mut()
            .unwrap()
            .remove("triggerEvent")
            .unwrap();

        let restored: Automation = serde_json::from_value(stored).unwrap();
        assert_eq!(restored.trigger_kind, "time");
        assert!(restored.trigger_event.is_empty());
    }

    #[test]
    fn missing_triggers_hydrate_from_legacy_fields() {
        let automation = Automation {
            id: "automation-id".into(),
            name: "Audit".into(),
            prompt: "Review the repository".into(),
            harness: "codex".into(),
            model: "model".into(),
            model_settings: HashMap::new(),
            cwd: "/tmp".into(),
            workspace_mode: "worktree".into(),
            worktree_cwd: String::new(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "auto".into(),
            trigger_kind: "gitlab".into(),
            trigger_event: "merge_request_opened".into(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 720,
            enabled: true,
            next_run_at: 1,
            last_run_at: None,
            last_run_status: None,
            last_run_error: None,
            last_session_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut stored = serde_json::to_value(&automation).unwrap();
        stored.as_object_mut().unwrap().remove("triggers");
        let mut restored: Automation = serde_json::from_value(stored).unwrap();
        assert!(restored.triggers.is_none());
        hydrate_triggers(&mut restored);
        let triggers = restored.triggers.as_ref().unwrap();
        assert_eq!(triggers.len(), 1);
        assert_eq!(triggers[0].kind, "gitlab");
        assert_eq!(triggers[0].event, "merge_request_opened");
    }

    #[test]
    fn empty_triggers_stay_empty() {
        let mut restored: Automation = serde_json::from_value(serde_json::json!({
            "id": "automation-id",
            "name": "Audit",
            "prompt": "Review the repository",
            "harness": "codex",
            "model": "model",
            "cwd": "/tmp",
            "workspaceMode": "worktree",
            "reuseSession": false,
            "runtimeMode": "auto",
            "triggerKind": "time",
            "triggerEvent": "",
            "scheduleKind": "weekdays",
            "minute": 0,
            "time": "09:00",
            "dayOfWeek": 1,
            "triggers": [],
            "missedRunGraceMinutes": 720,
            "enabled": true,
            "nextRunAt": 1,
            "createdAt": 1,
            "updatedAt": 1
        }))
        .unwrap();
        hydrate_triggers(&mut restored);
        assert!(restored.triggers.as_ref().unwrap().is_empty());
    }

    #[test]
    fn trims_run_history_to_the_configured_limit() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        for index in 0..=MAX_RUNS_PER_AUTOMATION {
            let run = AutomationRun {
                id: format!("run-{index}"),
                automation_id: "automation-id".into(),
                trigger: "manual".into(),
                scheduled_for: index,
                created_at: index,
                started_at: None,
                completed_at: Some(index),
                status: "succeeded".into(),
                session_id: None,
                error: None,
                event_key: None,
                event_kind: None,
                event: None,
                prompt: Some("Run the automation".into()),
            };
            write_run(&conn, &run).unwrap();
        }

        trim_history(&conn, "automation-id").unwrap();

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id = 'automation-id'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_RUNS_PER_AUTOMATION);
    }

    #[test]
    fn trim_history_preserves_nonterminal_runs() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        for index in 0..=MAX_RUNS_PER_AUTOMATION {
            let run = AutomationRun {
                id: format!("run-{index}"),
                automation_id: "automation-id".into(),
                trigger: "manual".into(),
                scheduled_for: index,
                created_at: index,
                started_at: None,
                completed_at: None,
                status: "pending".into(),
                session_id: None,
                error: None,
                event_key: None,
                event_kind: None,
                event: None,
                prompt: Some("Run the automation".into()),
            };
            write_run(&conn, &run).unwrap();
        }

        trim_history(&conn, "automation-id").unwrap();

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id = 'automation-id'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_RUNS_PER_AUTOMATION + 1);
    }

    #[test]
    fn accepts_inbox_event_keys() {
        assert!(validate_event_key("github:pr:acme/web:12").is_ok());
        assert!(validate_event_key("linear:issue:eng-12").is_ok());
        assert!(validate_event_key("jira:issue:10042").is_ok());
        assert!(validate_event_key("azuredevops:pr:acme/web:12").is_ok());
        assert!(validate_event_key("").is_err());
        assert!(validate_event_key("github:pr:acme web:12").is_err());
    }

    #[test]
    fn accepts_jira_triggers() {
        let trigger = trigger_from_fields(
            "jira-trigger",
            "jira",
            "issue_created",
            "weekdays",
            0,
            "09:00",
            1,
        );
        assert!(validate_trigger(&trigger).is_ok());
    }

    #[test]
    fn accepts_azure_devops_triggers() {
        let trigger = trigger_from_fields(
            "trigger-id",
            "azuredevops",
            "pull_request_appeared",
            "weekdays",
            0,
            "09:00",
            1,
        );
        assert!(validate_trigger(&trigger).is_ok());
    }

    #[test]
    fn claims_each_event_key_once() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        let claim = || {
            conn.execute(
                "INSERT OR IGNORE INTO automation_event_claims
                 (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
                params!["automation-id", "github:pr:acme/web:12", 1],
            )
            .unwrap()
        };

        assert_eq!(claim(), 1);
        assert_eq!(claim(), 0);
    }
}
