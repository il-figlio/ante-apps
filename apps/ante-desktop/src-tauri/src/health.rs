//! Read-only health snapshot for the title-bar / sidebar indicator (F2).
//!
//! One command, [`health_snapshot`], reads state other modules already keep:
//! plugin service registry, the Markets rate-limit breaker, the watchdog's
//! unresponsive timer and the last freeze-relaunch marker. It spawns nothing,
//! probes nothing and takes each lock only long enough to copy. Engine
//! (Ante harness) state lives in the webview and is merged there.

use crate::plugins::plugin_services::{HealthRow, ServiceState, RESTART_DELAYS};
use serde::Serialize;
use std::time::{Duration, Instant};

/// A freeze relaunch older than this is history, not health.
const FREEZE_MEMORY_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceHealthState {
    Starting,
    Running,
    /// Running but its last health polls failed (a restart follows after three).
    Unhealthy,
    /// Exited after being ready; an automatic restart is pending or under way.
    Restarting,
    /// Exited after being ready and the restart budget is spent.
    Exhausted,
    /// Exited without ever becoming ready (a failed start).
    Exited,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceHealth {
    pub plugin_id: String,
    pub service_id: String,
    pub project: Option<String>,
    pub state: ServiceHealthState,
    pub missed_polls: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketsHealth {
    /// Seconds left in the shared 429 pause; None when calls may go out.
    pub paused_for_secs: Option<u64>,
    pub strikes: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogHealth {
    /// How long the watchdog has seen the app unresponsive (0 when fine).
    pub unresponsive_ms: u64,
    /// Wall-clock ms of the last freeze relaunch within the last day.
    pub last_freeze_recovery_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshot {
    pub at: i64,
    pub services: Vec<ServiceHealth>,
    pub markets: MarketsHealth,
    pub watchdog: WatchdogHealth,
}

fn classify(row: &HealthRow) -> ServiceHealthState {
    match row.status.state {
        ServiceState::Starting => ServiceHealthState::Starting,
        ServiceState::Running if row.missed_polls > 0 => ServiceHealthState::Unhealthy,
        ServiceState::Running => ServiceHealthState::Running,
        ServiceState::Exited if !row.was_ready => ServiceHealthState::Exited,
        ServiceState::Exited if (row.restarts_used as usize) < RESTART_DELAYS.len() => {
            ServiceHealthState::Restarting
        }
        ServiceState::Exited => ServiceHealthState::Exhausted,
    }
}

/// Pure assembly, so every combination is testable without globals.
pub(crate) fn build_snapshot(
    rows: &[HealthRow],
    paused_for_secs: Option<u64>,
    strikes: u32,
    unresponsive: Duration,
    last_relaunch_ms: Option<i64>,
    now_ms: i64,
) -> HealthSnapshot {
    HealthSnapshot {
        at: now_ms,
        services: rows
            .iter()
            .map(|row| ServiceHealth {
                plugin_id: row.status.plugin_id.clone(),
                service_id: row.status.service_id.clone(),
                project: row.status.project.clone(),
                state: classify(row),
                missed_polls: row.missed_polls,
                error: row.status.error.clone(),
            })
            .collect(),
        markets: MarketsHealth { paused_for_secs, strikes },
        watchdog: WatchdogHealth {
            unresponsive_ms: unresponsive.as_millis().min(u64::MAX as u128) as u64,
            last_freeze_recovery_at: last_relaunch_ms
                .filter(|at| *at <= now_ms && now_ms - *at <= FREEZE_MEMORY_MS),
        },
    }
}

/// Reads the live state. Cheap and non-blocking: safe to call every 5 s.
#[tauri::command]
pub async fn health_snapshot(app: tauri::AppHandle) -> HealthSnapshot {
    let rows = crate::plugins::plugin_services::health_rows();
    let paused = crate::markets_bridge::RATE_LIMIT.remaining(Instant::now());
    build_snapshot(
        &rows,
        paused,
        crate::markets_bridge::RATE_LIMIT.strikes(),
        crate::app_log::unresponsive_for(),
        crate::freeze_recovery::last_relaunch_ms(&app),
        crate::session_store::now_millis(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::plugin_services::ServiceStatus;

    fn row(state: ServiceState, was_ready: bool, missed: u32, used: u32) -> HealthRow {
        HealthRow {
            status: ServiceStatus {
                plugin_id: "slides".into(),
                service_id: "dev".into(),
                state,
                url: "http://127.0.0.1:1".into(),
                port: 1,
                project: None,
                started_at: 0,
                error: None,
            },
            missed_polls: missed,
            was_ready,
            restarts_used: used,
        }
    }

    fn state(r: HealthRow) -> ServiceHealthState {
        build_snapshot(&[r], None, 0, Duration::ZERO, None, 1).services[0].state
    }

    #[test]
    fn every_service_state_combination_is_classified() {
        use ServiceHealthState::*;
        use ServiceState as S;
        assert_eq!(state(row(S::Starting, false, 0, 0)), Starting);
        assert_eq!(state(row(S::Running, true, 0, 0)), Running);
        assert_eq!(state(row(S::Running, true, 1, 0)), Unhealthy);
        assert_eq!(state(row(S::Running, true, 2, 2)), Unhealthy);
        assert_eq!(state(row(S::Exited, false, 0, 0)), Exited);
        assert_eq!(state(row(S::Exited, true, 0, 0)), Restarting);
        assert_eq!(state(row(S::Exited, true, 0, 2)), Restarting);
        assert_eq!(state(row(S::Exited, true, 0, RESTART_DELAYS.len() as u32)), Exhausted);
    }

    #[test]
    fn markets_and_watchdog_pass_through() {
        let s = build_snapshot(&[], Some(20), 2, Duration::from_millis(41_500), None, 1_000);
        assert_eq!(s.markets, MarketsHealth { paused_for_secs: Some(20), strikes: 2 });
        assert_eq!(s.watchdog.unresponsive_ms, 41_500);
        assert!(s.services.is_empty());
        let quiet = build_snapshot(&[], None, 0, Duration::ZERO, None, 1_000);
        assert_eq!(quiet.markets.paused_for_secs, None);
        assert_eq!(quiet.watchdog.unresponsive_ms, 0);
    }

    #[test]
    fn a_freeze_relaunch_is_remembered_for_a_day_only() {
        let now = 10 * FREEZE_MEMORY_MS;
        let recent = build_snapshot(&[], None, 0, Duration::ZERO, Some(now - 1000), now);
        assert_eq!(recent.watchdog.last_freeze_recovery_at, Some(now - 1000));
        let old = build_snapshot(&[], None, 0, Duration::ZERO, Some(now - FREEZE_MEMORY_MS - 1), now);
        assert_eq!(old.watchdog.last_freeze_recovery_at, None);
        let future = build_snapshot(&[], None, 0, Duration::ZERO, Some(now + 5), now);
        assert_eq!(future.watchdog.last_freeze_recovery_at, None);
    }

    #[test]
    fn the_snapshot_serializes_camel_case_with_lowercase_states() {
        let s = build_snapshot(&[row(ServiceState::Exited, true, 0, 3)], None, 0, Duration::ZERO, None, 1);
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["services"][0]["state"], "exhausted");
        assert_eq!(json["services"][0]["pluginId"], "slides");
        assert_eq!(json["watchdog"]["unresponsiveMs"], 0);
        assert!(json["markets"]["pausedForSecs"].is_null());
    }
}
