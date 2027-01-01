//! Host-side command ledger for phone requests that change state.
//!
//! A phone retries a command with the same ID after a lost reply. This file
//! remembers, across a desktop restart, what became of each command ID:
//!
//! * `Accepted`: recorded before the request is handed to a window. Nothing
//!   was dispatched, so a retry may run it.
//! * `Dispatched`: handed to a window; the outcome is not known. A retry in the
//!   same desktop run goes back to the window (which answers from its own
//!   receipts). After a restart it is answered "outcome unknown": the turn may
//!   or may not have started, and replaying could do it twice.
//! * `Unknown`: it was dispatched and the host then lost the window that held
//!   it (closed, reloaded) or the desktop slept. Never replayed.
//! * `Done`: finished with a result, which a retry returns unchanged.
//!
//! The same ID with a different input digest is refused. This is at-most-once
//! dispatch with an honest "unknown" in the gap, not exactly-once delivery.
//!
//! # Retention boundary
//!
//! * An entry lives `MAX_AGE_MS` (7 days). At most `MAX_ENTRIES` (500) are kept; over that, the
//!   oldest *settled* entries (`Done`, or `Accepted` by an earlier run, which was never handed to
//!   a window) are dropped first. An unresolved entry (`Dispatched`, `Unknown`, or `Accepted` in
//!   this run) is never dropped to make room.
//! * Only age drops an unresolved entry. When `MAX_UNRESOLVED` (500) are unresolved, a new
//!   command is refused with `SATURATED` (code `ledger_saturated`) before anything is recorded
//!   or dispatched; nothing is evicted to make room.
//! * Every entry the ledger forgets except a never-dispatched `Accepted` leaves a tombstone: a
//!   64-bit digest of the command ID and when it was forgotten (no input, no result). A retry of
//!   a tombstoned ID is refused with `EXPIRED` ("Outcome unknown…"), never run again.
//!   Tombstones live `TOMBSTONE_AGE_MS` (30 days), at most `MAX_TOMBSTONES`; one is evicted early
//!   only once older than `TOMBSTONE_MIN_AGE_MS` (2 days, twice the phone's 24-hour retry
//!   window). If none is that old the ledger is saturated instead of forgetting.
//! * So an ID is refused, replayed or reported unknown for at least 7 + 2 days after it was
//!   dispatched, and up to 37. Past that it is unknown to the desktop; the phone stops retrying an
//!   ID after 24 hours, so it never sends one that old.
//! * A command is dispatched only when its `Dispatched` record is on disk: `dispatched` refuses a
//!   command with no `Accepted` record, and a failed write refuses it.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const FILE: &str = "mobile-commands.json";
const MAX_ENTRIES: usize = 500;
/// Commands whose outcome is open at once; a new one past this is refused (`SATURATED`).
const MAX_UNRESOLVED: usize = 500;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_AGE_MS: i64 = 7 * DAY_MS;
const MAX_TOMBSTONES: usize = 8192;
const TOMBSTONE_AGE_MS: i64 = 30 * DAY_MS;
/// A tombstone younger than this is never evicted for room: the ledger saturates instead.
const TOMBSTONE_MIN_AGE_MS: i64 = 2 * DAY_MS;
/// A larger result is not kept; a retry then reports "outcome unknown".
const MAX_RESULT_BYTES: usize = 64 * 1024;

pub const OUTCOME_UNKNOWN: &str = "Outcome unknown: the desktop restarted while handling this request. \
Check the conversation before sending it again.";
/// The window that held a dispatched request is gone, or the desktop slept: the
/// request may have run. Starts with "Outcome unknown", which the phone reads.
pub const OUTCOME_UNKNOWN_LOST: &str = "Outcome unknown: the desktop lost track of this request \
(its window closed or reloaded, or the desktop slept). Check the conversation before sending it again.";
pub const ID_REUSED: &str = "Command ID was already used with different input";
/// The ledger cannot take another command without forgetting one whose outcome is open.
/// Nothing was recorded or run. `compat::error_code` gives `ledger_saturated`.
pub const SATURATED: &str = "Too many unresolved phone commands on Ante Desktop, so this one was not \
started. Check the recent conversations on the desktop; unresolved records clear after 7 days.";
/// A retry of an ID the ledger has forgotten (it keeps a tombstone): it may have run, so it is
/// never run again. Starts with "Outcome unknown", which the phone reads.
pub const EXPIRED: &str = "Outcome unknown: this request is older than the desktop keeps results for. \
Check the conversation before sending it again.";
/// `dispatched` found no acceptance record for the command: refused, never handed to a window.
/// The file was found damaged and the damage marker could not be written: until it is, no phone
/// command is taken (an old ID could otherwise run again after the next restart). Carries no
/// refusal code, so the phone keeps its ID (N2).
pub const DAMAGE_NOT_SAVED: &str = "Ante Desktop cannot take phone commands: its record of them is damaged \
and the repair could not be saved. Free some disk space and restart Ante Desktop.";
pub const NOT_RECORDED: &str = "Cannot record the request: the desktop has no record of accepting it, so it did not run.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Accepted,
    Dispatched,
    Unknown,
    Done,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    digest: String,
    state: State,
    at: i64,
    /// The desktop run that dispatched it.
    boot: String,
    #[serde(default)]
    result: Option<Value>,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// Not seen, or accepted but never dispatched: run it.
    Run,
    /// Dispatched in this run and still unresolved: hand it to the window again.
    Rerun,
    Replay(Value),
}

pub struct Ledger {
    path: PathBuf,
    boot: String,
    entries: BTreeMap<String, Entry>,
    /// Forgotten command IDs (`tombstone_key`) and when they were forgotten.
    tombstones: BTreeMap<String, i64>,
    /// When the file was found damaged (unreadable or not JSON). Every outcome recorded before
    /// then is lost, so an ID the phone made before it is refused as unknown, never run as new.
    damaged_at: Option<i64>,
    /// The damage marker is not on disk yet: every new command is refused until it is.
    marker_unsaved: bool,
    /// Where the damaged file still has to be copied to. Nothing is saved over it before that.
    uncopied: Option<PathBuf>,
    /// The mode each open send was last handed to its window with, and when. The window's receipt
    /// is tied to that mode. In memory only: a restart loses the window's receipts too.
    handed: BTreeMap<String, (Value, u64)>,
}

#[cfg(test)]
thread_local! {
    /// Test hook: makes `save` fail, as a full disk would.
    static FAIL_SAVES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Allowance for the phone's clock running ahead of the desktop's when judging a command ID's
/// creation time against `damaged_at`.
const CLOCK_SKEW_MS: i64 = 10 * 60 * 1000;

/// The phone's command IDs start with its creation time in base-36 milliseconds
/// (`makeCommandId`: `<ms36>-<random>-<random>`, after the host's `<device>:` prefix).
fn created_ms(command: &str) -> Option<i64> {
    let request = command.rsplit_once(':').map_or(command, |(_, r)| r);
    i64::from_str_radix(request.split('-').next()?, 36).ok()
}

/// The file: entries and tombstones. Version 1 was the bare entry map; it still opens.
#[derive(Serialize, Deserialize)]
struct OnDisk {
    v: u8,
    entries: BTreeMap<String, Entry>,
    #[serde(default)]
    tombstones: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    damaged_at: Option<i64>,
}

/// 64 bits of SHA-256 of the command ID: enough to refuse a forgotten ID, and names nothing.
fn tombstone_key(command: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"ante-ledger-tombstone\0");
    hasher.update(command.as_bytes());
    hasher.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Digest of the method and the phone's own params, key order ignored. A send's `shownMode` is left out: it says what
/// the phone showed at that press, and a retry after the mode changed is still the same message.
pub fn input_digest(method: &str, params: &Value) -> String {
    fn canonical(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let sorted: BTreeMap<_, _> = map.iter().map(|(k, v)| (k.clone(), canonical(v))).collect();
                Value::Object(sorted.into_iter().collect())
            }
            Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
            other => other.clone(),
        }
    }
    let mut input = canonical(params);
    if method == "conversation.send" {
        if let Some(map) = input.as_object_mut() {
            map.remove("shownMode");
        }
    }
    let mut hasher = Sha256::new();
    hasher.update(method.as_bytes());
    hasher.update([0]);
    hasher.update(input.to_string().as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

impl Ledger {
    /// A missing file is an empty ledger (old installs have none). A file that exists but cannot be
    /// read or parsed is damaged: its outcomes are lost, so every command created before now is
    /// treated as unknown (`damaged_at`), not as never seen.
    pub fn open(dir: &Path, now: i64) -> Self {
        let path = dir.join(FILE);
        let read = std::fs::read(&path);
        let missing = matches!(&read, Err(e) if e.kind() == std::io::ErrorKind::NotFound);
        let parsed = read.ok().and_then(|bytes| {
            serde_json::from_slice::<OnDisk>(&bytes)
                .map(|disk| (disk.entries, disk.tombstones, disk.damaged_at))
                .or_else(|_| serde_json::from_slice::<BTreeMap<String, Entry>>(&bytes).map(|e| (e, BTreeMap::new(), None)))
                .ok()
        });
        let damaged = !missing && parsed.is_none();
        let (entries, tombstones, damaged_at) = parsed.unwrap_or_default();
        let mut ledger = Self {
            path,
            boot: uuid::Uuid::new_v4().to_string(),
            entries,
            tombstones,
            damaged_at: if damaged { Some(now) } else { damaged_at },
            marker_unsaved: false,
            uncopied: None,
            handed: BTreeMap::new(),
        };
        if damaged {
            // N2: the damaged file is copied aside for the record (never moved), and then replaced
            // atomically by a file carrying the marker. Until that write succeeds the damaged file
            // stays where it is, so the next start finds it damaged again; meanwhile no new
            // command is taken.
            ledger.uncopied = Some(ledger.path.with_extension(format!("damaged-{now}.json")));
            ledger.marker_unsaved = ledger.save().is_err();
        }
        let before = (ledger.entries.len(), ledger.tombstones.len());
        ledger.prune(now);
        // What expired becomes tombstones on disk now, not only in this run's memory.
        if before != (ledger.entries.len(), ledger.tombstones.len()) {
            let _ = ledger.save();
        }
        ledger
    }

    /// A command the phone created before the file was found damaged (or whose creation time
    /// cannot be read): its record may have been in the lost file.
    ///
    /// Bounds (RC2-L1, documented, not closed): the creation time is the PHONE's clock, so this
    /// holds only while the phone's clock is no more than `CLOCK_SKEW_MS` ahead of the desktop's;
    /// and the marker expires with the tombstones (`TOMBSTONE_AGE_MS`, 30 days), after which a
    /// phone that still holds a pre-damage ID could have it run as new. The phone keeps such IDs
    /// only while the user has neither reconciled nor dismissed them.
    fn lost_to_damage(&self, command: &str) -> bool {
        self.damaged_at.is_some_and(|at| created_ms(command).is_none_or(|created| created <= at + CLOCK_SKEW_MS))
    }

    /// Unresolved: its outcome is open. `Accepted` by an earlier run was never dispatched (the
    /// dispatch is on disk before the hand-off), so it is settled.
    fn unresolved(&self, entry: &Entry) -> bool {
        match entry.state {
            State::Dispatched | State::Unknown => true,
            State::Accepted => entry.boot == self.boot,
            State::Done => false,
        }
    }

    /// Forgets an entry; one that may have run leaves a tombstone so its ID is never run again.
    fn drop_entry(&mut self, command: &str, now: i64) {
        if let Some(entry) = self.entries.remove(command) {
            let never_dispatched = entry.state == State::Accepted;
            if !never_dispatched {
                self.tombstones.insert(tombstone_key(command), now);
            }
        }
    }

    /// Applies the retention boundary (module docs). Never drops an unresolved entry for room.
    fn prune(&mut self, now: i64) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, entry)| now - entry.at > MAX_AGE_MS)
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            self.drop_entry(&key, now);
        }
        while self.entries.len() > MAX_ENTRIES {
            let oldest = self
                .entries
                .iter()
                .filter(|(_, e)| !self.unresolved(e))
                .min_by_key(|(_, e)| e.at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(key) => self.drop_entry(&key, now),
                None => break,
            }
        }
        self.tombstones.retain(|_, at| now - *at <= TOMBSTONE_AGE_MS);
        // The phone stops retrying long before tombstones expire; the damage marker goes with them.
        if self.damaged_at.is_some_and(|at| now - at > TOMBSTONE_AGE_MS) {
            self.damaged_at = None;
        }
        while self.tombstones.len() > MAX_TOMBSTONES {
            let oldest = self
                .tombstones
                .iter()
                .filter(|(_, at)| now - **at > TOMBSTONE_MIN_AGE_MS)
                .min_by_key(|(_, at)| **at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(key) => self.tombstones.remove(&key),
                None => break,
            };
        }
    }

    /// Whether a new command can be taken without forgetting an open outcome or a young tombstone.
    fn saturated(&self) -> bool {
        self.entries.values().filter(|e| self.unresolved(e)).count() >= MAX_UNRESOLVED
            || self.tombstones.len() > MAX_TOMBSTONES
    }

    fn save(&self) -> Result<(), String> {
        #[cfg(test)]
        if FAIL_SAVES.with(|fail| fail.get()) {
            return Err("No space left on device (injected)".into());
        }
        if let Some(copy) = self.uncopied.as_deref().filter(|copy| std::fs::symlink_metadata(copy).is_err()) {
            std::fs::hard_link(&self.path, copy)
                .or_else(|_| std::fs::copy(&self.path, copy).map(|_| ()).inspect_err(|_| drop(std::fs::remove_file(copy))))
                .map_err(|e| e.to_string())?;
        }
        let parent = self.path.parent().ok_or("Invalid mobile settings path")?;
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let temporary = parent.join(format!(".mobile-commands-{}.json", uuid::Uuid::new_v4()));
        let disk = OnDisk { v: 2, entries: self.entries.clone(), tombstones: self.tombstones.clone(), damaged_at: self.damaged_at };
        // Durable before it counts: the data is synced before the rename, and the directory after,
        // so a crash leaves the old file or the new one, never an empty or torn one.
        {
            use std::io::Write;
            let mut file = std::fs::File::create(&temporary).map_err(|e| e.to_string())?;
            file.write_all(&serde_json::to_vec(&disk).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
        }
        std::fs::rename(&temporary, &self.path).map_err(|e| e.to_string())?;
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    }

    /// The newest commands as opaque, message-free records for the support bundle: hashed command
    /// and device ids, the stage the ledger last confirmed, and when. Never the input or result.
    pub fn diagnostics(&self, limit: usize) -> Vec<Value> {
        let mut entries: Vec<(&String, &Entry)> = self.entries.iter().collect();
        entries.sort_by(|a, b| b.1.at.cmp(&a.1.at));
        entries
            .into_iter()
            .take(limit)
            .map(|(command, entry)| {
                let device = command.split(':').next().unwrap_or("");
                let stage = match entry.state {
                    State::Accepted => "accepted",
                    State::Dispatched => "dispatched",
                    State::Unknown => "outcome_unknown",
                    State::Done => "completed",
                };
                serde_json::json!({
                    "command": super::compat::opaque_id("command", command),
                    "device": super::compat::opaque_id("device", device),
                    "stage": stage,
                    "at": crate::app_log::iso(entry.at),
                    "sameBoot": entry.boot == self.boot,
                })
            })
            .collect()
    }

    /// What to do with a request. Refuses a reused ID with different input and
    /// a dispatch whose outcome a restart lost.
    pub fn check(&self, command: &str, digest: &str) -> Result<Verdict, String> {
        let Some(entry) = self.entries.get(command) else {
            if self.marker_unsaved {
                return Err(DAMAGE_NOT_SAVED.into());
            }
            if self.tombstones.contains_key(&tombstone_key(command)) {
                return Err(EXPIRED.into());
            }
            if self.lost_to_damage(command) {
                return Err(OUTCOME_UNKNOWN_LOST.into());
            }
            return Ok(Verdict::Run);
        };
        if entry.digest != digest {
            return Err(ID_REUSED.into());
        }
        match entry.state {
            State::Accepted => Ok(Verdict::Run),
            State::Done => entry
                .result
                .clone()
                .map(Verdict::Replay)
                .ok_or_else(|| OUTCOME_UNKNOWN.to_string()),
            State::Dispatched if entry.boot == self.boot => Ok(Verdict::Rerun),
            State::Dispatched => Err(OUTCOME_UNKNOWN.into()),
            State::Unknown => Err(OUTCOME_UNKNOWN_LOST.into()),
        }
    }

    /// Persists acceptance. Called before the request is handed to a window; a
    /// failure to write refuses the request rather than dispatch unrecorded.
    ///
    /// Refuses (`SATURATED`) rather than make room by forgetting an open outcome, and refuses a
    /// forgotten ID (`EXPIRED`). The new entry is never what `prune` drops.
    pub fn accept(&mut self, command: &str, digest: &str, now: i64) -> Result<(), String> {
        if self.marker_unsaved {
            // Try again: the disk may have room now.
            if self.save().is_err() {
                return Err(DAMAGE_NOT_SAVED.into());
            }
            self.marker_unsaved = false;
        }
        self.prune(now);
        if self.tombstones.contains_key(&tombstone_key(command)) {
            return Err(EXPIRED.into());
        }
        if !self.entries.contains_key(command) && self.lost_to_damage(command) {
            return Err(OUTCOME_UNKNOWN_LOST.into());
        }
        let previous = self.entries.get(command).cloned();
        if previous.as_ref().is_some_and(|e| e.state != State::Accepted) {
            // Only `check`'s `Run` verdict leads here; anything else is not a fresh acceptance.
            return Err(NOT_RECORDED.into());
        }
        if previous.is_none() && self.saturated() {
            return Err(SATURATED.into());
        }
        self.entries.insert(
            command.into(),
            Entry { digest: digest.into(), state: State::Accepted, at: now, boot: self.boot.clone(), result: None },
        );
        // Room for it comes from settled entries only: the new entry is unresolved, never dropped.
        self.prune(now);
        self.save().map_err(|error| {
            match previous {
                Some(entry) => self.entries.insert(command.into(), entry),
                None => self.entries.remove(command),
            };
            format!("Cannot record the request: {error}")
        })
    }

    /// Persists that the request is about to be handed to a window. Called
    /// before the hand-off: if it cannot be written the request is refused,
    /// since an `Accepted` record left on disk would let a retry after a
    /// restart run a command the window may already have run.
    ///
    /// Only an `Accepted` entry of this run can be dispatched: a missing record (never accepted,
    /// or forgotten) is refused, never dispatched unrecorded.
    pub fn dispatched(&mut self, command: &str) -> Result<(), String> {
        let boot = self.boot.clone();
        match self.entries.get_mut(command) {
            Some(entry) if entry.state == State::Accepted && entry.boot == boot => entry.state = State::Dispatched,
            _ => return Err(NOT_RECORDED.into()),
        }
        if let Err(error) = self.save() {
            if let Some(entry) = self.entries.get_mut(command) {
                entry.state = State::Accepted;
            }
            return Err(format!("Cannot record the request: {error}"));
        }
        Ok(())
    }

    /// A send goes to its window with this mode (null: none named). Records of sends that are no
    /// longer open are dropped here, so there are never more than open commands.
    pub fn handed_over(&mut self, command: &str, mode: Value, now: u64) {
        let entries = &self.entries;
        self.handed.retain(|key, _| {
            entries
                .get(key)
                .is_some_and(|e| e.state == State::Dispatched)
        });
        self.handed.insert(command.into(), (mode, now));
    }

    /// Whether the window may hold a receipt for this send under another mode.
    pub fn handed_in_other_mode(&self, command: &str, mode: &Value) -> bool {
        self.handed
            .get(command)
            .is_some_and(|(handed, _)| handed != mode)
    }

    pub fn handed_at(&self, command: &str) -> Option<u64> {
        self.handed.get(command).map(|(_, at)| *at)
    }

    /// The window reported a failure, so it keeps no receipt for the send any more.
    pub fn handed_failed(&mut self, command: &str) {
        self.handed.remove(command);
    }

    /// Whether this ledger knows, or might know, the command: an entry, a tombstone, an ID the
    /// damage may have lost, or a damage marker not yet on disk. A refusal raised before the
    /// ledger lookup is coded (settles the phone's ID) only when this is false (M1).
    pub fn may_know(&self, command: &str) -> bool {
        self.marker_unsaved
            || self.entries.contains_key(command)
            || self.tombstones.contains_key(&tombstone_key(command))
            || self.lost_to_damage(command)
    }

    /// What this desktop knows of a command, for `command.status`. Never the input or result.
    pub fn status(&self, command: &str) -> &'static str {
        match self.entries.get(command).map(|e| e.state) {
            None if self.tombstones.contains_key(&tombstone_key(command)) => "expired",
            None => "none",
            Some(State::Accepted) => "accepted",
            Some(State::Dispatched) => "dispatched",
            Some(State::Unknown) => "unknown",
            Some(State::Done) => "completed",
        }
    }

    /// The window that held a dispatched request is gone, or the desktop
    /// slept, and nothing says how it ended.
    pub fn mark_unknown(&mut self, command: &str) {
        if let Some(entry) = self.entries.get_mut(command) {
            if matches!(entry.state, State::Accepted | State::Dispatched) {
                entry.state = State::Unknown;
                let _ = self.save();
            }
        }
    }

    /// After the desktop slept: every request this run dispatched and never saw
    /// finish is unknown now. Returns how many.
    pub fn reconcile_after_wake(&mut self) -> usize {
        let boot = self.boot.clone();
        let mut changed = 0;
        for entry in self.entries.values_mut() {
            if entry.state == State::Dispatched && entry.boot == boot {
                entry.state = State::Unknown;
                changed += 1;
            }
        }
        if changed > 0 {
            let _ = self.save();
        }
        changed
    }

    pub fn complete(&mut self, command: &str, result: &Value) {
        if let Some(entry) = self.entries.get_mut(command) {
            entry.state = State::Done;
            entry.result = (result.to_string().len() <= MAX_RESULT_BYTES).then(|| result.clone());
            let _ = self.save();
        }
    }

    /// The window reported a failure or could not be reached: nothing is known
    /// to have happened, so the ID may run again.
    pub fn forget(&mut self, command: &str) {
        if self.entries.remove(command).is_some() {
            let _ = self.save();
        }
    }
}

/// The answer to `command.status`: what this desktop knows of a command whose outcome the phone
/// was told is unknown, so the phone can check before it sends anything again.
///
/// * `state` is the ledger's (`Ledger::status`), `in_flight` whether a window holds it now.
///   A ledger `completed` means only that the window accepted the submission (a saved message, a
///   created session): a host receipt, not proof that the runtime ran it.
/// * `evidence` is the owning window's look at the conversation (`commandEvidence` on the web
///   side), including the execution `stage` it read from session state (`turnReadyAt`, busy, the
///   queue, approval blocks, the turn's recorded end). `None` when no window could be asked.
///
/// The verdict, from strongest evidence down:
/// * `ran`: the turn carrying this command ID started (provider accepted it or output exists)
///   and its end was recorded. The only verdict that says the work was done.
/// * `inProgress`: a window holds the request now, or it is queued, starting, running or waiting
///   for an approval (`stage` says which).
/// * `failed`: the turn's recorded ending was a failure or an interruption.
/// * `received`: the desktop has it (a saved message, a created session, or an accepted
///   submission) with no sign that it started; or it started and has no recorded end.
/// * `notRun`: accepted and never handed to a window. The only verdict that frees a resend.
/// * `noTrace`: dispatched, but the conversation holds nothing for it (a restart can lose a turn
///   not yet saved, so this is not proof).
/// * `unknown`: nothing could be checked, or the ledger forgot the ID (`expired`).
///
/// Never the input, the result or any conversation text.
pub fn reconcile_report(request_id: &str, state: &str, in_flight: bool, evidence: Option<&Value>) -> Value {
    const STAGES: [&str; 9] =
        ["received", "queued", "starting", "running", "waiting_approval", "completed", "failed", "interrupted", "incomplete"];
    let checked = evidence.is_some_and(|e| e["checked"] == true);
    let found = checked && evidence.is_some_and(|e| e["found"] == true);
    let stage = evidence
        .filter(|_| found)
        .and_then(|e| e["stage"].as_str())
        .filter(|s| STAGES.contains(s))
        // An older window reports `found` without a stage: a record, not execution.
        .or(found.then_some("received"));
    let verdict = if in_flight {
        "inProgress"
    } else {
        match stage {
            Some("completed") => "ran",
            Some("queued" | "starting" | "running" | "waiting_approval") => "inProgress",
            Some("failed" | "interrupted") => "failed",
            Some(_) => "received",
            None if state == "completed" => "received",
            None if state == "accepted" => "notRun",
            None if checked && state != "expired" => "noTrace",
            None => "unknown",
        }
    };
    let evidence = evidence.filter(|_| checked).map(|e| {
        serde_json::json!({
            "found": found,
            "where": e["where"].as_str().filter(|w| matches!(*w, "turn" | "queued" | "session")),
            "sessionId": e["sessionId"].as_str().filter(|id| id.len() <= 128),
            "busy": e["busy"] == true,
            "latestTurnIsThis": e["latestTurnIsThis"] == true,
            "stage": stage,
            "executed": found && e["executed"] == true,
        })
    });
    serde_json::json!({
        "requestId": request_id,
        "ledger": state,
        "inFlight": in_flight,
        "stage": stage,
        "evidence": evidence,
        "verdict": verdict,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("ante-ledger-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }
    const CMD: &str = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:m1x2y3-abc-def";

    #[test]
    fn a_damaged_file_makes_earlier_commands_unknown_not_new() {
        let d = dir("damaged");
        let now: i64 = 2_000_000_000_000;
        let ms36 = |ms: i64| {
            let mut n = ms as u64;
            let mut out = Vec::new();
            while n > 0 {
                out.push(std::char::from_digit((n % 36) as u32, 36).unwrap());
                n /= 36;
            }
            out.iter().rev().collect::<String>()
        };
        let before = format!("dev:{}-a-b", ms36(now - 60_000));
        let after = format!("dev:{}-a-b", ms36(now + 60 * 60 * 1000));
        // A missing file is an empty ledger: everything runs.
        assert!(matches!(Ledger::open(&d, now).check(&before, "d"), Ok(Verdict::Run)));
        std::fs::write(d.join(FILE), b"{ torn").unwrap();
        let mut ledger = Ledger::open(&d, now);
        // A command made before the damage may have been in the lost file: unknown, never rerun.
        assert_eq!(ledger.check(&before, "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert_eq!(ledger.accept(&before, "d", now), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        // An unreadable ID is refused too (fail closed); a command made after it runs.
        assert_eq!(ledger.check("dev:not_base36!-x", "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert!(matches!(ledger.check(&after, "d"), Ok(Verdict::Run)));
        // The marker is on disk: a restart keeps refusing, and the damaged file is kept aside.
        let reopened = Ledger::open(&d, now + 1);
        assert_eq!(reopened.check(&before, "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert!(std::fs::read_dir(&d).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().contains("damaged-")));
        // It expires with the tombstones.
        let much_later = Ledger::open(&d, now + TOMBSTONE_AGE_MS + 1);
        assert!(matches!(much_later.check(&before, "d"), Ok(Verdict::Run)));
    }

    #[test]
    fn a_damage_marker_that_cannot_be_saved_refuses_new_work_and_keeps_the_damaged_file() {
        let d = dir("damaged-unsaved");
        let now: i64 = 2_000_000_000_000;
        std::fs::write(d.join(FILE), b"{ torn").unwrap();
        FAIL_SAVES.with(|fail| fail.set(true));
        let mut ledger = Ledger::open(&d, now);
        // Nothing new is taken while the marker is not on disk.
        assert_eq!(ledger.check("dev:zzzzzzzzz-a-b", "d"), Err(DAMAGE_NOT_SAVED.to_string()));
        assert_eq!(ledger.accept("dev:zzzzzzzzz-a-b", "d", now), Err(DAMAGE_NOT_SAVED.to_string()));
        // The damaged file was not moved: the next start still sees the damage.
        assert_eq!(std::fs::read(d.join(FILE)).unwrap(), b"{ torn");
        FAIL_SAVES.with(|fail| fail.set(false));
        let reopened = Ledger::open(&d, now + 1);
        assert_eq!(reopened.damaged_at, Some(now + 1), "damage seen again after a failed save");
        // Once the disk has room, the next acceptance saves the marker and goes ahead.
        assert!(ledger.accept("dev:zzzzzzzzz-a-b", "d", now).is_ok());
        let on_disk: OnDisk = serde_json::from_slice(&std::fs::read(d.join(FILE)).unwrap()).unwrap();
        assert_eq!(on_disk.damaged_at, Some(now));
    }

    #[test]
    fn a_damaged_file_that_cannot_be_copied_aside_is_not_replaced() {
        let d = dir("damaged-uncopied");
        std::fs::write(d.join(FILE), b"{ torn").unwrap();
        let mut ledger = Ledger::open(&d, 5);
        std::fs::write(d.join(FILE), b"{ torn").unwrap();
        ledger.uncopied = Some(d.join("no such folder/copy.json"));
        assert!(ledger.save().is_err());
        assert_eq!(std::fs::read(d.join(FILE)).unwrap(), b"{ torn");
        ledger.uncopied = Some(d.join("copy.json"));
        ledger.save().unwrap();
        ledger.save().unwrap();
        assert_eq!(std::fs::read(d.join("copy.json")).unwrap(), b"{ torn");
    }

    #[test]
    fn saves_are_synced_whole_files() {
        let src = include_str!("ledger.rs");
        let save = src.split("fn save(&self)").nth(1).unwrap().split("pub fn diagnostics").next().unwrap();
        assert!(save.contains("sync_all()"), "data synced before the rename");
        assert!(save.find("sync_all()").unwrap() < save.find("std::fs::rename").unwrap());
    }

    /// Reproduction: 500 unresolved entries, `accept` inserts a 501st as Accepted, `prune`
    /// removes that newest entry (the only settled one), and `dispatched` found nothing and
    /// returned Ok, so the command would be handed to a window with no durable record.
    #[test]
    fn the_501st_command_is_never_dispatched_without_a_record() {
        let d = dir("repro-501");
        let mut ledger = Ledger::open(&d, 0);
        for index in 0..MAX_ENTRIES {
            let id = format!("dev:u{index}");
            ledger.accept(&id, "d", index as i64).unwrap();
            ledger.dispatched(&id).unwrap();
        }
        let accepted = ledger.accept("dev:new", "d", 1_000);
        let dispatched = ledger.dispatched("dev:new");
        assert!(
            accepted.is_err() || dispatched.is_err() || ledger.status("dev:new") == "dispatched",
            "dispatch allowed with no record: accept={accepted:?} dispatched={dispatched:?} status={}",
            ledger.status("dev:new")
        );
    }

    #[test]
    fn digest_ignores_key_order_but_not_input() {
        let a = input_digest("conversation.send", &json!({"conversationId":"c","text":"hi"}));
        assert_eq!(a, input_digest("conversation.send", &json!({"text":"hi","conversationId":"c"})));
        assert_ne!(a, input_digest("conversation.send", &json!({"conversationId":"c","text":"bye"})));
        assert_ne!(a, input_digest("session.start", &json!({"conversationId":"c","text":"hi"})));
        // The question an answer is for is part of it.
        let answer = |asked: &str| input_digest("session.answerQuestion", &json!({"requestId":1,"asked":asked}));
        assert_ne!(answer("one"), answer("other"));
        // A retry after the mode on the phone changed is still the same message. Only for a send.
        for mode in ["supervised", "auto"] {
            assert_eq!(a, input_digest("conversation.send", &json!({"conversationId":"c","text":"hi","shownMode":mode})));
        }
        assert_ne!(
            input_digest("session.start", &json!({"text":"hi"})),
            input_digest("session.start", &json!({"text":"hi","shownMode":"auto"}))
        );
    }

    #[test]
    fn lost_ack_before_acceptance_runs_the_command() {
        let d = dir("before");
        let ledger = Ledger::open(&d, 1);
        assert_eq!(ledger.check(CMD, "d1"), Ok(Verdict::Run));
    }

    #[test]
    fn lost_ack_after_acceptance_before_dispatch_is_safe_to_run_after_restart() {
        let d = dir("accepted");
        Ledger::open(&d, 1).accept(CMD, "d1", 1).unwrap();
        let restarted = Ledger::open(&d, 2);
        assert_eq!(restarted.check(CMD, "d1"), Ok(Verdict::Run));
    }

    #[test]
    fn lost_ack_after_dispatch_is_unknown_after_restart_but_rerun_in_the_same_run() {
        let d = dir("dispatched");
        let mut first = Ledger::open(&d, 1);
        first.accept(CMD, "d1", 1).unwrap();
        first.dispatched(CMD).unwrap();
        // Same run: the window still holds its own receipt for it.
        assert_eq!(first.check(CMD, "d1"), Ok(Verdict::Rerun));
        // Restart: never replayed.
        let restarted = Ledger::open(&d, 2);
        assert_eq!(restarted.check(CMD, "d1"), Err(OUTCOME_UNKNOWN.to_string()));
    }

    #[test]
    fn lost_ack_after_completion_returns_the_original_result_across_restart() {
        let d = dir("done");
        let mut first = Ledger::open(&d, 1);
        first.accept(CMD, "d1", 1).unwrap();
        first.dispatched(CMD).unwrap();
        first.complete(CMD, &json!({"sessionId":"s1"}));
        let restarted = Ledger::open(&d, 2);
        assert_eq!(restarted.check(CMD, "d1"), Ok(Verdict::Replay(json!({"sessionId":"s1"}))));
    }

    #[test]
    fn a_result_too_large_to_keep_reports_unknown_not_a_replay() {
        let d = dir("big");
        let mut ledger = Ledger::open(&d, 1);
        ledger.accept(CMD, "d1", 1).unwrap();
        ledger.dispatched(CMD).unwrap();
        ledger.complete(CMD, &json!({"blob":"x".repeat(MAX_RESULT_BYTES)}));
        assert_eq!(ledger.check(CMD, "d1"), Err(OUTCOME_UNKNOWN.to_string()));
    }

    #[test]
    fn reusing_an_id_with_different_input_is_refused_in_every_state() {
        let d = dir("reuse");
        let mut ledger = Ledger::open(&d, 1);
        ledger.accept(CMD, "d1", 1).unwrap();
        assert_eq!(ledger.check(CMD, "d2"), Err(ID_REUSED.to_string()));
        ledger.dispatched(CMD).unwrap();
        assert_eq!(ledger.check(CMD, "d2"), Err(ID_REUSED.to_string()));
        ledger.complete(CMD, &json!(null));
        assert_eq!(ledger.check(CMD, "d2"), Err(ID_REUSED.to_string()));
    }

    #[test]
    fn a_lost_window_or_a_sleep_makes_a_dispatched_command_unknown_even_in_the_same_run() {
        let d = dir("lost");
        let mut ledger = Ledger::open(&d, 1);
        ledger.accept(CMD, "d1", 1).unwrap();
        ledger.dispatched(CMD).unwrap();
        ledger.mark_unknown(CMD);
        assert_eq!(ledger.check(CMD, "d1"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert!(OUTCOME_UNKNOWN_LOST.starts_with("Outcome unknown"));
        // Survives a restart; a finished command is never downgraded.
        assert_eq!(Ledger::open(&d, 2).check(CMD, "d1"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        let other = "dev:done";
        ledger.accept(other, "d", 1).unwrap();
        ledger.dispatched(other).unwrap();
        ledger.complete(other, &json!({"ok":1}));
        ledger.mark_unknown(other);
        assert_eq!(ledger.check(other, "d"), Ok(Verdict::Replay(json!({"ok":1}))));
    }

    #[test]
    fn waking_reconciles_only_this_runs_unfinished_dispatches() {
        let d = dir("wake");
        let mut ledger = Ledger::open(&d, 1);
        for (id, finish) in [("dev:a", false), ("dev:b", true)] {
            ledger.accept(id, "d", 1).unwrap();
            ledger.dispatched(id).unwrap();
            if finish {
                ledger.complete(id, &json!(null));
            }
        }
        ledger.accept("dev:c", "d", 1).unwrap(); // accepted, never dispatched
        assert_eq!(ledger.reconcile_after_wake(), 1);
        assert_eq!(ledger.check("dev:a", "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert_eq!(ledger.check("dev:b", "d"), Ok(Verdict::Replay(json!(null))));
        assert_eq!(ledger.check("dev:c", "d"), Ok(Verdict::Run));
        assert_eq!(ledger.reconcile_after_wake(), 0);
    }

    #[test]
    fn a_reported_failure_frees_the_id_to_run_again() {
        let d = dir("forget");
        let mut ledger = Ledger::open(&d, 1);
        ledger.accept(CMD, "d1", 1).unwrap();
        ledger.dispatched(CMD).unwrap();
        ledger.forget(CMD);
        assert_eq!(Ledger::open(&d, 2).check(CMD, "d1"), Ok(Verdict::Run));
    }

    #[test]
    fn an_old_install_without_a_ledger_or_with_a_corrupt_one_opens_empty() {
        let d = dir("old");
        assert_eq!(Ledger::open(&d, 1).check(CMD, "d1"), Ok(Verdict::Run));
        std::fs::write(d.join(FILE), b"not json").unwrap();
        assert_eq!(Ledger::open(&d, 1).check(CMD, "d1"), Ok(Verdict::Run));
    }

    #[test]
    fn reconcile_report_says_ran_only_on_execution_evidence_and_never_echoes_free_text() {
        let ev = |stage: &str, executed: bool| {
            json!({"checked": true, "found": true, "where": "turn", "sessionId": "s1", "busy": false,
                   "latestTurnIsThis": true, "stage": stage, "executed": executed, "text": "secret"})
        };
        let r = reconcile_report("rq", "completed", false, Some(&ev("completed", true)));
        assert_eq!(r["verdict"], "ran");
        assert_eq!(r["stage"], "completed");
        assert_eq!(r["evidence"]["sessionId"], "s1");
        assert!(!r.to_string().contains("secret"));
        for (stage, verdict) in [
            ("queued", "inProgress"),
            ("starting", "inProgress"),
            ("running", "inProgress"),
            ("waiting_approval", "inProgress"),
            ("failed", "failed"),
            ("interrupted", "failed"),
            ("received", "received"),
            ("incomplete", "received"),
        ] {
            let r = reconcile_report("rq", "completed", false, Some(&ev(stage, false)));
            assert_eq!(r["verdict"], verdict, "{stage}");
            assert_eq!(r["stage"], stage);
        }
        // A successful submission alone (the ledger's `completed`) is a receipt, not a run.
        assert_eq!(reconcile_report("rq", "completed", false, None)["verdict"], "received");
        // An older window: found, no stage. A record, never "ran".
        let old = json!({"checked": true, "found": true, "where": "turn", "sessionId": "s1"});
        assert_eq!(reconcile_report("rq", "unknown", false, Some(&old))["verdict"], "received");
        let odd_stage = json!({"checked": true, "found": true, "stage": "done!"});
        assert_eq!(reconcile_report("rq", "unknown", false, Some(&odd_stage))["stage"], "received");
        assert_eq!(reconcile_report("rq", "dispatched", true, None)["verdict"], "inProgress");
        assert_eq!(reconcile_report("rq", "accepted", false, None)["verdict"], "notRun");
        let none = json!({"checked": true, "found": false, "where": null, "sessionId": "s1"});
        assert_eq!(reconcile_report("rq", "unknown", false, Some(&none))["verdict"], "noTrace");
        assert_eq!(reconcile_report("rq", "dispatched", false, Some(&none))["verdict"], "noTrace");
        assert_eq!(reconcile_report("rq", "expired", false, Some(&none))["verdict"], "unknown");
        let unchecked = json!({"checked": false});
        assert_eq!(reconcile_report("rq", "unknown", false, None)["verdict"], "unknown");
        assert_eq!(reconcile_report("rq", "none", false, Some(&unchecked))["verdict"], "unknown");
        assert_eq!(reconcile_report("rq", "none", false, Some(&unchecked))["evidence"], Value::Null);
        let odd = json!({"checked": true, "found": false, "where": "/etc/passwd"});
        assert_eq!(reconcile_report("rq", "unknown", false, Some(&odd))["evidence"]["where"], Value::Null);
    }

    fn done(ledger: &mut Ledger, id: &str, at: i64) {
        ledger.accept(id, "d", at).unwrap();
        ledger.dispatched(id).unwrap();
        ledger.complete(id, &json!({"sessionId": id}));
    }

    #[test]
    fn the_bound_drops_settled_entries_before_open_ones() {
        let d = dir("bound-open");
        let mut ledger = Ledger::open(&d, 0);
        // The oldest entry is one whose outcome is unknown: it must survive the cap.
        ledger.accept("dev:open", "d", 0).unwrap();
        ledger.dispatched("dev:open").unwrap();
        ledger.mark_unknown("dev:open");
        for index in 1..=MAX_ENTRIES {
            done(&mut ledger, &format!("dev:c{index}"), index as i64);
        }
        ledger.prune(MAX_ENTRIES as i64);
        assert_eq!(ledger.entries.len(), MAX_ENTRIES);
        assert_eq!(ledger.check("dev:open", "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
        assert!(!ledger.entries.contains_key("dev:c1"));
        // The dropped one is refused, never run again.
        assert_eq!(ledger.check("dev:c1", "d"), Err(EXPIRED.to_string()));
    }

    #[test]
    fn the_501st_unresolved_command_is_refused_truthfully_and_nothing_is_forgotten() {
        let d = dir("501");
        let mut ledger = Ledger::open(&d, 0);
        for index in 0..MAX_UNRESOLVED {
            let id = format!("dev:u{index}");
            ledger.accept(&id, "d", index as i64).unwrap();
            ledger.dispatched(&id).unwrap();
        }
        let error = ledger.accept("dev:new", "d", 1_000).unwrap_err();
        assert_eq!(error, SATURATED);
        assert_eq!(super::super::compat::error_code(&error), "ledger_saturated");
        assert_eq!(ledger.status("dev:new"), "none");
        assert_eq!(ledger.dispatched("dev:new"), Err(NOT_RECORDED.to_string()));
        // Every open outcome is still on disk.
        let restarted = Ledger::open(&d, 2_000);
        assert_eq!(restarted.entries.len(), MAX_UNRESOLVED);
        assert_eq!(restarted.check("dev:u0", "d"), Err(OUTCOME_UNKNOWN.to_string()));
        // Once one resolves, there is room again.
        ledger.complete("dev:u0", &json!(null));
        ledger.accept("dev:new", "d", 1_001).unwrap();
        ledger.dispatched("dev:new").unwrap();
        assert_eq!(ledger.status("dev:new"), "dispatched");
    }

    #[test]
    fn mixed_settled_and_unresolved_entries_keep_every_open_outcome() {
        let d = dir("mixed");
        let mut ledger = Ledger::open(&d, 0);
        for index in 0..300 {
            let id = format!("dev:u{index}");
            ledger.accept(&id, "d", index).unwrap();
            ledger.dispatched(&id).unwrap();
            if index % 2 == 0 {
                ledger.mark_unknown(&id);
            }
        }
        for index in 0..400 {
            done(&mut ledger, &format!("dev:s{index}"), 300 + index);
        }
        assert!(ledger.entries.len() <= MAX_ENTRIES);
        for index in 0..300 {
            let expected = if index % 2 == 0 { "unknown" } else { "dispatched" };
            assert_eq!(ledger.status(&format!("dev:u{index}")), expected);
        }
        // The oldest settled ones went first, as tombstones; the newest still replay.
        assert_eq!(ledger.check("dev:s0", "d"), Err(EXPIRED.to_string()));
        assert_eq!(ledger.status("dev:s0"), "expired");
        assert_eq!(ledger.check("dev:s399", "d"), Ok(Verdict::Replay(json!({"sessionId": "dev:s399"}))));
        // A settled command never-dispatched from an earlier run is dropped without a tombstone.
        let restarted = Ledger::open(&d, 1_000);
        assert_eq!(restarted.check("dev:s0", "d"), Err(EXPIRED.to_string()));
        assert_eq!(restarted.check("dev:u1", "d"), Err(OUTCOME_UNKNOWN.to_string()));
        assert_eq!(restarted.check("dev:u0", "d"), Err(OUTCOME_UNKNOWN_LOST.to_string()));
    }

    #[test]
    fn an_acceptance_that_cannot_be_recorded_is_refused_and_leaves_nothing() {
        let d = dir("accept-fail");
        let mut ledger = Ledger::open(&d, 1);
        std::fs::remove_dir_all(&d).unwrap();
        std::fs::write(&d, b"x").unwrap();
        assert!(ledger.accept(CMD, "d1", 1).unwrap_err().starts_with("Cannot record the request"));
        assert_eq!(ledger.status(CMD), "none");
        assert_eq!(ledger.dispatched(CMD), Err(NOT_RECORDED.to_string()));
        let _ = std::fs::remove_file(&d);
    }

    #[test]
    fn restart_then_retry_replays_results_and_refuses_open_or_forgotten_ones() {
        let d = dir("restart-retry");
        let mut first = Ledger::open(&d, 0);
        done(&mut first, "dev:done", 0);
        first.accept("dev:open", "d", 0).unwrap();
        first.dispatched("dev:open").unwrap();
        first.accept("dev:never", "d", 0).unwrap();
        for index in 0..MAX_ENTRIES {
            done(&mut first, &format!("dev:f{index}"), 1 + index as i64);
        }
        assert_eq!(first.status("dev:done"), "expired");
        let mut second = Ledger::open(&d, 10_000);
        assert_eq!(second.check("dev:done", "d"), Err(EXPIRED.to_string()));
        assert!(second.accept("dev:done", "d", 10_000).is_err(), "a forgotten ID is never accepted again");
        assert_eq!(second.check("dev:open", "d"), Err(OUTCOME_UNKNOWN.to_string()));
        let last = format!("dev:f{}", MAX_ENTRIES - 1);
        assert_eq!(second.check(&last, "d"), Ok(Verdict::Replay(json!({"sessionId": last}))));
        // Accepted by the earlier run, never dispatched: runs, and is recorded anew.
        assert_eq!(second.check("dev:never", "d"), Ok(Verdict::Run));
        second.accept("dev:never", "d", 10_000).unwrap();
        second.dispatched("dev:never").unwrap();
        // A dispatch the earlier run accepted is not this run's to dispatch without accepting again.
        let mut third = Ledger::open(&d, 20_000);
        third.entries.get_mut("dev:never").unwrap().state = State::Accepted;
        assert_eq!(third.dispatched("dev:never"), Err(NOT_RECORDED.to_string()));
    }

    #[test]
    fn an_expired_id_is_refused_not_rerun_and_the_tombstone_outlives_the_entry() {
        let d = dir("expired");
        let mut ledger = Ledger::open(&d, 0);
        done(&mut ledger, "dev:old", 0);
        ledger.accept("dev:lost", "d", 0).unwrap();
        ledger.dispatched("dev:lost").unwrap();
        let later = MAX_AGE_MS + 1;
        let reopened = Ledger::open(&d, later);
        assert!(reopened.entries.is_empty());
        for id in ["dev:old", "dev:lost"] {
            assert_eq!(reopened.check(id, "d"), Err(EXPIRED.to_string()), "{id}");
            assert!(EXPIRED.starts_with("Outcome unknown"));
        }
        // The tombstone names nothing.
        let disk = std::fs::read_to_string(d.join(FILE)).unwrap();
        assert!(!disk.contains("dev:old"));
        // Past the tombstone age the ID is unknown to the desktop (the phone stopped retrying long before).
        assert_eq!(Ledger::open(&d, later + TOMBSTONE_AGE_MS + 1).check("dev:old", "d"), Ok(Verdict::Run));
    }

    #[test]
    fn may_know_covers_entries_tombstones_and_damage() {
        let dir = std::env::temp_dir().join(format!("ante-ledger-mk-{}", uuid::Uuid::new_v4()));
        let mut ledger = Ledger::open(&dir, 0);
        assert!(!ledger.may_know("d:new"));
        ledger.accept("d:a", "x", 1).unwrap();
        assert!(ledger.may_know("d:a"));
        ledger.tombstones.insert(tombstone_key("d:t"), 1);
        assert!(ledger.may_know("d:t"));
        ledger.marker_unsaved = true;
        assert!(ledger.may_know("d:new"), "an unsaved damage marker: anything might be known");
        ledger.marker_unsaved = false;
        ledger.damaged_at = Some(i64::MAX / 2);
        assert!(ledger.may_know("d:new"), "an ID the damage may have lost");
    }
    #[test]
    fn young_tombstones_are_never_evicted_for_room_the_ledger_saturates_instead() {
        let d = dir("tomb-cap");
        let mut ledger = Ledger::open(&d, 0);
        for index in 0..=MAX_TOMBSTONES {
            ledger.tombstones.insert(format!("{index:016x}"), DAY_MS);
        }
        assert_eq!(ledger.accept("dev:x", "d", DAY_MS + 1), Err(SATURATED.to_string()));
        assert_eq!(ledger.tombstones.len(), MAX_TOMBSTONES + 1);
        // Once old enough to be past the phone's retry window, the oldest may go.
        ledger.accept("dev:x", "d", DAY_MS + TOMBSTONE_MIN_AGE_MS + 1).unwrap();
        assert_eq!(ledger.tombstones.len(), MAX_TOMBSTONES);
    }

    #[test]
    fn a_version_one_file_still_opens() {
        let d = dir("v1");
        let v1 = json!({CMD: {"digest":"d1","state":"done","at":1,"boot":"b","result":{"sessionId":"s"}}});
        std::fs::write(d.join(FILE), v1.to_string()).unwrap();
        assert_eq!(Ledger::open(&d, 2).check(CMD, "d1"), Ok(Verdict::Replay(json!({"sessionId":"s"}))));
    }

    #[test]
    fn status_reports_each_state_and_nothing_else() {
        let d = dir("status");
        let mut ledger = Ledger::open(&d, 1);
        assert_eq!(ledger.status(CMD), "none");
        ledger.accept(CMD, "d1", 1).unwrap();
        assert_eq!(ledger.status(CMD), "accepted");
        ledger.dispatched(CMD).unwrap();
        assert_eq!(ledger.status(CMD), "dispatched");
        ledger.mark_unknown(CMD);
        assert_eq!(ledger.status(CMD), "unknown");
        ledger.complete(CMD, &json!({"sessionId":"s"}));
        assert_eq!(ledger.status(CMD), "completed");
    }

    #[test]
    fn a_dispatch_that_cannot_be_recorded_is_refused_and_stays_accepted() {
        let d = dir("dispatch-fail");
        let mut ledger = Ledger::open(&d, 1);
        ledger.accept(CMD, "d1", 1).unwrap();
        // Make the folder unwritable by replacing it with a file.
        std::fs::remove_dir_all(&d).unwrap();
        std::fs::write(&d, b"x").unwrap();
        assert!(ledger.dispatched(CMD).is_err());
        assert_eq!(ledger.status(CMD), "accepted");
        let _ = std::fs::remove_file(&d);
    }

    #[test]
    fn entries_expire_and_the_ledger_is_bounded() {
        let d = dir("bounds");
        let mut ledger = Ledger::open(&d, 0);
        for index in 0..(MAX_ENTRIES + 20) {
            done(&mut ledger, &format!("dev:c{index}"), index as i64);
        }
        ledger.prune((MAX_ENTRIES + 20) as i64);
        assert_eq!(ledger.entries.len(), MAX_ENTRIES);
        assert!(!ledger.entries.contains_key("dev:c0"));
        assert_eq!(Ledger::open(&d, MAX_AGE_MS + 1_000).entries.len(), 0);
    }
}
