//! App-wide limit on running agent turns. Every window asks here before a
//! turn starts, so one count covers all of them; a window that closes or
//! reloads gives its slots back.
//!
//! The policy matches `src/integrations/harness/core/turnScheduler.ts`: a FIFO
//! line per machine, a per-machine limit (its processor count unless set), an
//! optional overall limit, 0 holds new turns, raising a limit admits waiters
//! and lowering one never stops a running turn. Both implementations replay
//! `turnSlotScenarios.json` in their tests. Which turns are exempt (steers,
//! nested sends, Delegate leads) is decided by the renderer, which simply does
//! not ask for those.
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// The machine key of every turn that runs on this computer.
pub const LOCAL_MACHINE: &str = "local";
/// Every window listens for this; the payload is a full [`Snapshot`].
const EVENT: &str = "turn-slots";
const LIMIT_MAX: u32 = 1024;
const ID_MAX: usize = 256;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// Cap across all machines; `None` leaves only the per-machine limits.
    #[serde(default)]
    pub overall: Option<u32>,
    /// Explicit limits; an unlisted machine runs one turn per processor.
    #[serde(default)]
    pub machines: BTreeMap<String, u32>,
}

impl Limits {
    fn clamped(mut self) -> Self {
        self.overall = self.overall.map(|limit| limit.min(LIMIT_MAX));
        self.machines
            .retain(|machine, _| !machine.is_empty() && machine.len() <= ID_MAX);
        for limit in self.machines.values_mut() {
            *limit = (*limit).min(LIMIT_MAX);
        }
        self
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Machine,
    Overall,
}

/// Why a waiting turn has not started.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    pub machine: String,
    pub ahead: u32,
    pub limit: u32,
    pub scope: Scope,
    pub running: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Status {
    Running,
    Waiting(Wait),
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunningEntry {
    pub ticket: String,
    pub machine: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaitingEntry {
    pub ticket: String,
    #[serde(flatten)]
    pub wait: Wait,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u64,
    pub limits: Limits,
    pub capacity: BTreeMap<String, u32>,
    pub running: Vec<RunningEntry>,
    pub waiting: Vec<WaitingEntry>,
}

struct Ticket {
    machine: String,
    owner: String,
    seq: u64,
    running: bool,
}

/// The pure ledger: no IO, so it is tested directly.
#[derive(Default)]
pub struct Ledger {
    tickets: HashMap<String, Ticket>,
    seq: u64,
    version: u64,
    limits: Limits,
    capacity: BTreeMap<String, u32>,
}

fn automatic(processors: u32) -> u32 {
    processors.clamp(1, LIMIT_MAX)
}

impl Ledger {
    pub fn new(capacity: BTreeMap<String, u32>, limits: Limits) -> Self {
        Self {
            capacity: capacity
                .into_iter()
                .map(|(m, n)| (m, automatic(n)))
                .collect(),
            limits: limits.clamped(),
            ..Self::default()
        }
    }

    pub fn limit_for(&self, machine: &str) -> u32 {
        self.limits
            .machines
            .get(machine)
            .or_else(|| self.capacity.get(machine))
            .copied()
            .unwrap_or(1)
    }

    #[cfg_attr(not(test), allow(dead_code))] // For remote machines, once scheduled.
    pub fn set_capacity(&mut self, machine: &str, processors: u32) -> Vec<String> {
        self.capacity
            .insert(machine.to_string(), automatic(processors));
        self.changed()
    }

    pub fn set_limits(&mut self, limits: Limits) -> Vec<String> {
        self.limits = limits.clamped();
        self.changed()
    }

    /// Asking again with the same ticket is harmless.
    pub fn acquire(&mut self, id: &str, machine: &str, owner: &str) -> Status {
        if !self.tickets.contains_key(id) {
            self.seq += 1;
            self.tickets.insert(
                id.to_string(),
                Ticket {
                    machine: machine.to_string(),
                    owner: owner.to_string(),
                    seq: self.seq,
                    running: false,
                },
            );
            self.admit();
            self.version += 1;
        }
        self.status(id).unwrap_or(Status::Running)
    }

    pub fn release(&mut self, id: &str) -> Vec<String> {
        if self.tickets.remove(id).is_none() {
            return Vec::new();
        }
        self.changed()
    }

    pub fn release_owner(&mut self, owner: &str) -> Vec<String> {
        let before = self.tickets.len();
        self.tickets.retain(|_, ticket| ticket.owner != owner);
        if self.tickets.len() == before {
            return Vec::new();
        }
        self.changed()
    }

    /// A machine went away: returns (dropped waiters, released running, granted).
    #[cfg_attr(not(test), allow(dead_code))] // Remote turns are not scheduled yet.
    pub fn forget_machine(&mut self, machine: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
        let mut gone: Vec<(u64, String, bool)> = self
            .tickets
            .iter()
            .filter(|(_, ticket)| ticket.machine == machine)
            .map(|(id, ticket)| (ticket.seq, id.clone(), ticket.running))
            .collect();
        gone.sort();
        let had_capacity = self.capacity.remove(machine).is_some();
        if gone.is_empty() && !had_capacity {
            return (Vec::new(), Vec::new(), Vec::new());
        }
        let (mut dropped, mut released) = (Vec::new(), Vec::new());
        for (_, id, running) in gone {
            self.tickets.remove(&id);
            if running {
                released.push(id)
            } else {
                dropped.push(id)
            }
        }
        (dropped, released, self.changed())
    }

    pub fn status(&self, id: &str) -> Option<Status> {
        let ticket = self.tickets.get(id)?;
        Some(if ticket.running {
            Status::Running
        } else {
            Status::Waiting(self.wait_of(ticket))
        })
    }

    pub fn snapshot(&self) -> Snapshot {
        let mut ordered: Vec<(&String, &Ticket)> = self.tickets.iter().collect();
        ordered.sort_by_key(|(_, ticket)| ticket.seq);
        Snapshot {
            version: self.version,
            limits: self.limits.clone(),
            capacity: self.capacity.clone(),
            running: ordered
                .iter()
                .filter(|(_, ticket)| ticket.running)
                .map(|(id, ticket)| RunningEntry {
                    ticket: (*id).clone(),
                    machine: ticket.machine.clone(),
                })
                .collect(),
            waiting: ordered
                .iter()
                .filter(|(_, ticket)| !ticket.running)
                .map(|(id, ticket)| WaitingEntry {
                    ticket: (*id).clone(),
                    wait: self.wait_of(ticket),
                })
                .collect(),
        }
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    fn changed(&mut self) -> Vec<String> {
        let granted = self.admit();
        self.version += 1;
        granted
    }

    fn running_on(&self, machine: &str) -> u32 {
        self.tickets
            .values()
            .filter(|ticket| ticket.running && ticket.machine == machine)
            .count() as u32
    }

    fn running_total(&self) -> u32 {
        self.tickets
            .values()
            .filter(|ticket| ticket.running)
            .count() as u32
    }

    /// FIFO per machine; across machines the earliest head with room goes first.
    fn admit(&mut self) -> Vec<String> {
        let mut granted = Vec::new();
        loop {
            if self
                .limits
                .overall
                .is_some_and(|overall| self.running_total() >= overall)
            {
                break;
            }
            let mut heads: HashMap<&str, (&String, u64)> = HashMap::new();
            for (id, ticket) in &self.tickets {
                if ticket.running {
                    continue;
                }
                let head = heads
                    .entry(ticket.machine.as_str())
                    .or_insert((id, ticket.seq));
                if ticket.seq < head.1 {
                    *head = (id, ticket.seq);
                }
            }
            let next = heads
                .iter()
                .filter(|(machine, _)| self.running_on(machine) < self.limit_for(machine))
                .min_by_key(|(_, (_, seq))| *seq)
                .map(|(_, (id, _))| (*id).clone());
            let Some(next) = next else { break };
            if let Some(ticket) = self.tickets.get_mut(&next) {
                ticket.running = true;
            }
            granted.push(next);
        }
        granted
    }

    fn wait_of(&self, ticket: &Ticket) -> Wait {
        let machine_limit = self.limit_for(&ticket.machine);
        let machine_running = self.running_on(&ticket.machine);
        let earlier = self
            .tickets
            .values()
            .filter(|other| !other.running && other.seq < ticket.seq);
        match self.limits.overall {
            Some(overall) if machine_running < machine_limit => Wait {
                machine: ticket.machine.clone(),
                ahead: earlier.count() as u32,
                limit: overall,
                scope: Scope::Overall,
                running: self.running_total(),
            },
            _ => Wait {
                machine: ticket.machine.clone(),
                ahead: earlier
                    .filter(|other| other.machine == ticket.machine)
                    .count() as u32,
                limit: machine_limit,
                scope: Scope::Machine,
                running: machine_running,
            },
        }
    }
}

/// Managed state: the ledger behind a lock.
pub struct TurnSlots {
    ledger: Mutex<Ledger>,
}

impl TurnSlots {
    pub fn new() -> Self {
        let processors = std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(1);
        Self {
            ledger: Mutex::new(Ledger::new(
                BTreeMap::from([(LOCAL_MACHINE.to_string(), processors)]),
                Limits::default(),
            )),
        }
    }

    /// Run `change`; publish the new state to every window if it changed.
    fn update<T>(
        &self,
        app: &AppHandle,
        change: impl FnOnce(&mut Ledger) -> T,
    ) -> Result<(T, Snapshot), String> {
        let mut ledger = self
            .ledger
            .lock()
            .map_err(|_| "Turn scheduler unavailable")?;
        let before = ledger.version();
        let result = change(&mut ledger);
        let snapshot = ledger.snapshot();
        drop(ledger);
        if snapshot.version != before {
            let _ = app.emit(EVENT, &snapshot);
        }
        Ok((result, snapshot))
    }
}

fn check_id(kind: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > ID_MAX {
        return Err(format!("Invalid {kind}"));
    }
    Ok(())
}

/// Ask for a slot. The snapshot says whether the ticket runs or waits; later
/// changes arrive as `turn-slots` events.
#[tauri::command(async)]
pub fn turn_slot_acquire(
    app: AppHandle,
    window: WebviewWindow,
    slots: State<'_, TurnSlots>,
    ticket: String,
    machine: String,
) -> Result<Snapshot, String> {
    check_id("ticket", &ticket)?;
    check_id("machine", &machine)?;
    let owner = window.label().to_string();
    slots
        .update(&app, |ledger| ledger.acquire(&ticket, &machine, &owner))
        .map(|(_, snapshot)| snapshot)
}

/// The turn ended, failed, or was cancelled while waiting.
#[tauri::command(async)]
pub fn turn_slot_release(
    app: AppHandle,
    slots: State<'_, TurnSlots>,
    ticket: String,
) -> Result<(), String> {
    slots
        .update(&app, |ledger| ledger.release(&ticket))
        .map(|_| ())
}

#[tauri::command(async)]
pub fn turn_slots_configure(
    app: AppHandle,
    slots: State<'_, TurnSlots>,
    limits: Limits,
) -> Result<Snapshot, String> {
    slots
        .update(&app, |ledger| ledger.set_limits(limits))
        .map(|(_, snapshot)| snapshot)
}

#[tauri::command(async)]
pub fn turn_slots_snapshot(slots: State<'_, TurnSlots>) -> Result<Snapshot, String> {
    Ok(slots
        .ledger
        .lock()
        .map_err(|_| "Turn scheduler unavailable")?
        .snapshot())
}

/// A page (re)loaded in this window: whatever the previous page held is gone.
#[tauri::command(async)]
pub fn turn_slots_window_ready(
    app: AppHandle,
    window: WebviewWindow,
    slots: State<'_, TurnSlots>,
) -> Result<Snapshot, String> {
    let owner = window.label().to_string();
    slots
        .update(&app, |ledger| ledger.release_owner(&owner))
        .map(|(_, snapshot)| snapshot)
}

pub fn window_closed(app: &AppHandle, label: &str) {
    if let Some(slots) = app.try_state::<TurnSlots>() {
        let _ = slots.update(app, |ledger| ledger.release_owner(label));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const SCENARIOS: &str =
        include_str!("../../src/integrations/harness/core/turnSlotScenarios.json");

    fn status_json(status: Option<Status>) -> Value {
        match status {
            None => Value::Null,
            Some(Status::Running) => Value::String("running".into()),
            Some(Status::Waiting(wait)) => serde_json::json!({
                "ahead": wait.ahead,
                "limit": wait.limit,
                "scope": wait.scope,
                "running": wait.running,
            }),
        }
    }

    fn strings(value: &Value) -> Vec<String> {
        value
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn text<'a>(step: &'a Value, key: &str) -> &'a str {
        step[key].as_str().unwrap_or_default()
    }

    #[test]
    fn the_ledger_agrees_with_every_shared_scenario() {
        let all: Value = serde_json::from_str(SCENARIOS).expect("scenarios parse");
        let scenarios = all["scenarios"].as_array().expect("scenario list");
        assert!(scenarios.len() >= 10);
        for scenario in scenarios {
            let name = scenario["name"].as_str().unwrap_or_default();
            let capacity: BTreeMap<String, u32> =
                serde_json::from_value(scenario["capacity"].clone()).unwrap_or_default();
            let limits: Limits =
                serde_json::from_value(scenario["limits"].clone()).unwrap_or_default();
            let mut ledger = Ledger::new(capacity, limits);
            for (index, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
                let at = format!("{name} step {index}");
                let before = ledger.version();
                match text(step, "op") {
                    "acquire" => {
                        let got = ledger.acquire(
                            text(step, "ticket"),
                            text(step, "machine"),
                            text(step, "owner"),
                        );
                        assert_eq!(status_json(Some(got)), step["expect"], "{at}");
                    }
                    "status" => {
                        assert_eq!(
                            status_json(ledger.status(text(step, "ticket"))),
                            step["expect"],
                            "{at}"
                        );
                    }
                    "release" => assert_eq!(
                        ledger.release(text(step, "ticket")),
                        strings(&step["granted"]),
                        "{at}"
                    ),
                    "releaseOwner" => {
                        assert_eq!(
                            ledger.release_owner(text(step, "owner")),
                            strings(&step["granted"]),
                            "{at}"
                        )
                    }
                    "limits" => {
                        let limits: Limits =
                            serde_json::from_value(step["limits"].clone()).unwrap();
                        assert_eq!(ledger.set_limits(limits), strings(&step["granted"]), "{at}");
                    }
                    "capacity" => {
                        let processors = step["processors"].as_u64().unwrap() as u32;
                        assert_eq!(
                            ledger.set_capacity(text(step, "machine"), processors),
                            strings(&step["granted"]),
                            "{at}"
                        );
                    }
                    "forgetMachine" => {
                        let (dropped, released, granted) =
                            ledger.forget_machine(text(step, "machine"));
                        assert_eq!(dropped, strings(&step["dropped"]), "{at}");
                        assert_eq!(released, strings(&step["released"]), "{at}");
                        assert_eq!(granted, strings(&step["granted"]), "{at}");
                    }
                    "state" => {
                        let snapshot = ledger.snapshot();
                        let running: Vec<String> =
                            snapshot.running.into_iter().map(|e| e.ticket).collect();
                        let waiting: Vec<String> =
                            snapshot.waiting.into_iter().map(|e| e.ticket).collect();
                        assert_eq!(running, strings(&step["running"]), "{at}");
                        assert_eq!(waiting, strings(&step["waiting"]), "{at}");
                    }
                    other => panic!("unknown op {other}"),
                }
                assert!(ledger.version() >= before, "{at}");
            }
        }
    }

    #[test]
    fn the_snapshot_wire_shape_matches_the_renderer() {
        let mut ledger = Ledger::new(BTreeMap::from([("local".into(), 1)]), Limits::default());
        ledger.acquire("a", "local", "main");
        ledger.acquire("b", "local", "main");
        let value = serde_json::to_value(ledger.snapshot()).unwrap();
        assert_eq!(
            value["limits"],
            serde_json::json!({"overall": null, "machines": {}})
        );
        assert_eq!(value["capacity"], serde_json::json!({"local": 1}));
        assert_eq!(
            value["running"],
            serde_json::json!([{"ticket": "a", "machine": "local"}])
        );
        assert_eq!(
            value["waiting"],
            serde_json::json!([{"ticket": "b", "machine": "local", "ahead": 0, "limit": 1, "scope": "machine", "running": 1}])
        );
        let limits: Limits = serde_json::from_value(
            serde_json::json!({"overall": 5000, "machines": {"local": 2, "": 3}}),
        )
        .unwrap();
        assert_eq!(limits.clamped().overall, Some(LIMIT_MAX));
    }

    #[test]
    fn a_window_that_goes_away_only_frees_its_own_tickets() {
        let mut ledger = Ledger::new(BTreeMap::from([("local".into(), 1)]), Limits::default());
        ledger.acquire("main-turn", "local", "main");
        ledger.acquire("other-turn", "local", "window-2");
        assert!(ledger.release_owner("window-3").is_empty());
        assert_eq!(ledger.release_owner("main"), vec!["other-turn".to_string()]);
        assert_eq!(ledger.status("other-turn"), Some(Status::Running));
    }
}
