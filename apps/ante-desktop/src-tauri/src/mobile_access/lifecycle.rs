//! Window, sleep and power behaviour of the phone gateway.
//!
//! Phone work runs in a workspace webview. This file holds the pure rules the
//! gateway uses to say honestly whether that is possible right now, and what
//! became of a request when the window or the machine went away:
//!
//! * a window that has not published its catalog for `STALE_AFTER_MS` is not
//!   answering (reloading, hung, throttled) and owns nothing;
//! * no workspace window at all means no phone request can run: say so;
//! * a wall-clock jump much longer than the heartbeat means the machine slept;
//! * a macOS power assertion is held only while a phone turn is running;
//! * a macOS process activity (no App Nap, sleep still allowed) is held while phone access is
//!   on and a phone turn is running, so the hidden owner webview is not throttled.
use serde_json::{json, Value};
use std::{collections::HashMap, process::Child, time::Duration};

/// The window publishes its catalog every 3 s; five missed polls and it is not answering.
pub const STALE_AFTER_MS: u64 = 15_000;
/// A window must claim a request (`mobile_ack`) within this, or it did not run.
pub const ACK_WAIT: Duration = Duration::from_secs(8);
/// The whole wait for a window's reply (the phone's own bound is above this).
pub const REPLY_WAIT: Duration = Duration::from_secs(25);
/// The host's heartbeat: wake detection and the power assertion run on it.
pub const BEAT: Duration = Duration::from_secs(5);
/// A heartbeat this much later than due means the machine slept in between.
pub const WAKE_GAP_MS: u64 = 30_000;

pub const NO_WINDOW: &str =
    "No Ante window is open on the desktop, so nothing can run this. Open Ante on the desktop and try again.";
pub const NOT_RESPONDING: &str =
    "The desktop's Ante window is not responding (it may be reloading or stuck). Nothing ran; try again in a moment.";
pub const NOT_RUN_CLOSED: &str = "That desktop window was closed; the request did not run.";
pub const NOT_RUN_RELOADED: &str = "That desktop window was reloaded; the request did not run.";
pub const NOT_RUN_UNANSWERED: &str =
    "The desktop window did not pick this request up in time; the request did not run.";
pub const NOT_RUN_SLEEP: &str = "The desktop went to sleep before a window picked this request up; the request did not run.";
pub const UNKNOWN_CLOSED: &str = "Outcome unknown: that desktop window was closed while it was handling this request. \
Check the conversation before sending it again.";
pub const UNKNOWN_RELOADED: &str = "Outcome unknown: that desktop window was reloaded while it was handling this request. \
Check the conversation before sending it again.";
pub const UNKNOWN_SLEEP: &str = "Outcome unknown: the desktop went to sleep while it was handling this request. \
Check the conversation before sending it again.";
/// Claimed by the window but no reply in time. The request may still finish, and
/// asking again with the same message is safe (the window keeps a receipt).
/// The window failed after it had submitted the work: it may have run (RC2-F1c).
pub const UNKNOWN_AFTER_SUBMIT: &str = "Outcome unknown: the desktop window failed after it had started this request. \
Check the conversation before sending it again.";
pub const STILL_WORKING: &str =
    "The desktop accepted this request but did not answer in time. It may still finish; sending the same message again will not run it twice.";

/// Whether a window's catalog is recent. A window with no recorded time (it
/// predates the timestamp) counts as fresh, so nothing is hidden by mistake.
pub fn is_fresh(published: &HashMap<String, u64>, window: &str, now: u64) -> bool {
    published
        .get(window)
        .is_none_or(|at| now.saturating_sub(*at) <= STALE_AFTER_MS)
}

/// What the phone is told about the desktop as a whole: whether any workspace
/// window can answer, and if not, why.
pub fn desktop_availability(
    windows: &[String],
    published: &HashMap<String, u64>,
    now: u64,
) -> Value {
    let fresh = windows.iter().filter(|w| is_fresh(published, w, now)).count();
    if windows.is_empty() {
        json!({"available": false, "reason": NO_WINDOW, "windows": 0})
    } else if fresh == 0 {
        json!({"available": false, "reason": NOT_RESPONDING, "windows": windows.len()})
    } else {
        json!({"available": true, "windows": fresh})
    }
}

/// Marks each project `available: false` with a reason when only windows that
/// are not answering list it. Items of a fresh window are left untouched.
pub fn annotate_projects(
    catalog: &mut Value,
    catalogs: &HashMap<String, Value>,
    published: &HashMap<String, u64>,
    now: u64,
) {
    let live: Vec<&Value> = catalogs
        .iter()
        .filter(|(window, _)| is_fresh(published, window, now))
        .map(|(_, catalog)| catalog)
        .collect();
    let Some(projects) = catalog["projects"].as_array_mut() else {
        return;
    };
    for project in projects {
        let id = project["id"].clone();
        let answered = live
            .iter()
            .any(|c| c["projects"].as_array().is_some_and(|list| list.iter().any(|p| p["id"] == id)));
        if !answered {
            project["available"] = json!(false);
            project["unavailableReason"] = json!(NOT_RESPONDING);
        }
    }
}

/// The machine slept if the wall clock moved on by far more than a beat.
pub fn woke(last_ms: u64, now_ms: u64) -> bool {
    now_ms.saturating_sub(last_ms) >= WAKE_GAP_MS
}

/// Whether the Mac should be kept from idle sleep: the owner allows it and a
/// phone turn is running (a busy session whose turn came from the phone, in a
/// window that is answering) or a state-changing phone request is in flight.
pub fn wants_awake(
    keep_awake: bool,
    catalogs: &HashMap<String, Value>,
    published: &HashMap<String, u64>,
    now: u64,
    mutating_in_flight: usize,
) -> bool {
    if !keep_awake {
        return false;
    }
    mutating_in_flight > 0 || phone_turn_running(catalogs, published, now)
}

/// A busy session or ante whose turn came from the phone, in a window that is answering.
pub fn phone_turn_running(
    catalogs: &HashMap<String, Value>,
    published: &HashMap<String, u64>,
    now: u64,
) -> bool {
    catalogs
        .iter()
        .filter(|(window, _)| is_fresh(published, window, now))
        .any(|(_, catalog)| {
            ["sessions", crate::desktop_compatibility::AGENTS].iter().any(|field| {
                catalog[*field].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item["busy"] == true && item["turnOrigin"] == "phone")
                })
            })
        })
}

/// Whether the hidden owner webview must be kept out of App Nap: phone access is on and a
/// phone turn is running (or a state-changing phone request is in flight). Unlike
/// `wants_awake` this does not depend on the owner's keep-awake choice: it keeps the webview's
/// timers and network at full speed, and does not stop the Mac from sleeping.
pub fn wants_activity(
    phone_access_on: bool,
    catalogs: &HashMap<String, Value>,
    published: &HashMap<String, u64>,
    now: u64,
    mutating_in_flight: usize,
) -> bool {
    phone_access_on && (mutating_in_flight > 0 || phone_turn_running(catalogs, published, now))
}

/// How an App Nap hold is taken and dropped. The macOS backend is `ProcessActivity`; tests
/// use a counting one.
pub trait ActivityBackend: Send {
    fn begin(&mut self) -> bool;
    fn end(&mut self);
}

/// Holds at most one process activity, only while wanted. Idempotent both ways.
pub struct ActivityGuard {
    held: bool,
    backend: Box<dyn ActivityBackend>,
}

impl ActivityGuard {
    pub fn new() -> Self {
        Self::with(Box::new(ProcessActivity::default()))
    }
    pub fn with(backend: Box<dyn ActivityBackend>) -> Self {
        Self { held: false, backend }
    }
    /// Begins the activity when wanted and not held; ends it when not wanted and held.
    /// Returns whether an activity is held.
    pub fn set(&mut self, hold: bool) -> bool {
        if hold && !self.held {
            self.held = self.backend.begin();
        } else if !hold && self.held {
            self.backend.end();
            self.held = false;
        }
        self.held
    }
    pub fn holding(&self) -> bool {
        self.held
    }
}

impl Drop for ActivityGuard {
    fn drop(&mut self) {
        self.set(false);
    }
}

/// `NSProcessInfo beginActivityWithOptions:reason:` with
/// `NSActivityUserInitiatedAllowingIdleSystemSleep`: App Nap stays off for this process, and
/// idle system sleep stays allowed (the option clears `NSActivityIdleSystemSleepDisabled`;
/// the `keepAwake` caffeinate assertion is what prevents sleep). Elsewhere nothing is held.
#[cfg(target_os = "macos")]
#[derive(Default)]
pub struct ProcessActivity {
    token: Option<objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_foundation::NSObjectProtocol>>>,
}
// NSProcessInfo activities may be begun and ended from any thread.
#[cfg(target_os = "macos")]
unsafe impl Send for ProcessActivity {}
#[cfg(target_os = "macos")]
impl ActivityBackend for ProcessActivity {
    fn begin(&mut self) -> bool {
        use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
        let reason = NSString::from_str("Ante is running a phone turn");
        self.token = Some(NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
            &reason,
        ));
        true
    }
    fn end(&mut self) {
        if let Some(token) = self.token.take() {
            // SAFETY: the token came from beginActivityWithOptions:reason:.
            unsafe { objc2_foundation::NSProcessInfo::processInfo().endActivity(&token) };
        }
    }
}
#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct ProcessActivity;
#[cfg(not(target_os = "macos"))]
impl ActivityBackend for ProcessActivity {
    fn begin(&mut self) -> bool {
        false
    }
    fn end(&mut self) {}
}

/// A power assertion that exists only while held: a child process whose life is
/// the assertion's. On macOS that is `caffeinate -i -w <this pid>` (no idle
/// sleep; it also exits if this app does). Elsewhere nothing is held, and
/// `holding` says so.
pub struct PowerGuard {
    child: Option<Child>,
    spawn: Box<dyn Fn() -> Option<Child> + Send>,
}

impl PowerGuard {
    pub fn new() -> Self {
        Self::with(Box::new(spawn_assertion))
    }
    pub fn with(spawn: Box<dyn Fn() -> Option<Child> + Send>) -> Self {
        Self { child: None, spawn }
    }
    /// Takes or drops the assertion. A child that died on its own is replaced
    /// while still wanted. Returns whether an assertion is held.
    pub fn set(&mut self, hold: bool) -> bool {
        if let Some(child) = &mut self.child {
            if !matches!(child.try_wait(), Ok(None)) {
                self.child = None;
            }
        }
        if hold && self.child.is_none() {
            self.child = (self.spawn)();
        }
        if !hold {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        self.holding()
    }
    pub fn holding(&self) -> bool {
        self.child.is_some()
    }
}

impl Drop for PowerGuard {
    fn drop(&mut self) {
        self.set(false);
    }
}

#[cfg(target_os = "macos")]
fn spawn_assertion() -> Option<Child> {
    std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-w", &std::process::id().to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()
}
#[cfg(not(target_os = "macos"))]
fn spawn_assertion() -> Option<Child> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn published(entries: &[(&str, u64)]) -> HashMap<String, u64> {
        entries.iter().map(|(w, at)| (w.to_string(), *at)).collect()
    }

    struct Counting(std::sync::Arc<std::sync::Mutex<(u32, u32)>>);
    impl ActivityBackend for Counting {
        fn begin(&mut self) -> bool {
            self.0.lock().unwrap().0 += 1;
            true
        }
        fn end(&mut self) {
            self.0.lock().unwrap().1 += 1;
        }
    }

    #[test]
    fn the_app_nap_hold_follows_phone_access_and_a_running_phone_turn() {
        let map = published(&[("w", 1_000)]);
        let turn = |origin: &str, busy: bool| -> HashMap<String, Value> {
            [("w".to_string(), json!({"sessions":[{"busy":busy,"turnOrigin":origin}]}))].into()
        };
        assert!(wants_activity(true, &turn("phone", true), &map, 1_000, 0));
        assert!(!wants_activity(false, &turn("phone", true), &map, 1_000, 0), "phone access off");
        assert!(!wants_activity(true, &turn("desktop", true), &map, 1_000, 0), "not a phone turn");
        assert!(!wants_activity(true, &turn("phone", false), &map, 1_000, 0), "idle");
        assert!(!wants_activity(true, &turn("phone", true), &map, 1_000 + STALE_AFTER_MS + 1, 0), "stale window");
        assert!(wants_activity(true, &HashMap::new(), &map, 1_000, 1), "a send in flight");
        // It does not depend on keep-awake: that one stays off while the activity is wanted.
        assert!(!wants_awake(false, &turn("phone", true), &map, 1_000, 0));
    }

    #[test]
    fn the_activity_guard_begins_once_and_ends_once() {
        let counts = std::sync::Arc::new(std::sync::Mutex::new((0, 0)));
        let mut guard = ActivityGuard::with(Box::new(Counting(counts.clone())));
        assert!(!guard.set(false), "nothing to end");
        assert_eq!(*counts.lock().unwrap(), (0, 0));
        assert!(guard.set(true));
        assert!(guard.set(true), "still held, not begun again");
        assert_eq!(*counts.lock().unwrap(), (1, 0));
        assert!(!guard.set(false));
        assert!(!guard.set(false), "not ended twice");
        assert_eq!(*counts.lock().unwrap(), (1, 1));
        assert!(guard.set(true), "a later turn takes a new hold");
        drop(guard);
        assert_eq!(*counts.lock().unwrap(), (2, 2), "dropping ends it");
    }

    #[test]
    fn a_failed_begin_is_not_held_and_is_retried() {
        struct Never(std::sync::Arc<std::sync::Mutex<u32>>);
        impl ActivityBackend for Never {
            fn begin(&mut self) -> bool {
                *self.0.lock().unwrap() += 1;
                false
            }
            fn end(&mut self) {
                panic!("nothing was begun");
            }
        }
        let tries = std::sync::Arc::new(std::sync::Mutex::new(0));
        let mut guard = ActivityGuard::with(Box::new(Never(tries.clone())));
        assert!(!guard.set(true));
        assert!(!guard.set(true));
        assert!(!guard.set(false));
        assert_eq!(*tries.lock().unwrap(), 2);
    }

    #[test]
    fn a_window_is_fresh_until_five_polls_are_missed() {
        let map = published(&[("a", 100_000)]);
        assert!(is_fresh(&map, "a", 100_000 + STALE_AFTER_MS));
        assert!(!is_fresh(&map, "a", 100_000 + STALE_AFTER_MS + 1));
        assert!(is_fresh(&map, "never-published", 999_999_999));
    }

    #[test]
    fn availability_names_why_nothing_can_run() {
        let map = published(&[("a", 100_000)]);
        let none = desktop_availability(&[], &map, 100_000);
        assert_eq!(none["available"], false);
        assert_eq!(none["reason"], NO_WINDOW);
        let stuck = desktop_availability(&["a".into()], &map, 200_000);
        assert_eq!(stuck["available"], false);
        assert_eq!(stuck["reason"], NOT_RESPONDING);
        let ok = desktop_availability(&["a".into(), "b".into()], &map, 200_000);
        assert_eq!(ok, json!({"available": true, "windows": 1}));
    }

    #[test]
    fn a_project_only_a_stuck_window_lists_is_marked_unavailable() {
        let catalogs: HashMap<String, Value> = [
            ("main".to_string(), json!({"projects":[{"id":"p1"}]})),
            ("second".to_string(), json!({"projects":[{"id":"p2"}]})),
        ]
        .into();
        let map = published(&[("main", 100_000), ("second", 150_000)]);
        let mut merged = json!({"projects":[{"id":"p1"},{"id":"p2"}]});
        annotate_projects(&mut merged, &catalogs, &map, 150_000 + STALE_AFTER_MS);
        assert_eq!(merged["projects"][0]["available"], false);
        assert_eq!(merged["projects"][0]["unavailableReason"], NOT_RESPONDING);
        assert!(merged["projects"][1].get("available").is_none() || merged["projects"][1]["available"] != false);
    }

    #[test]
    fn a_long_wall_clock_gap_is_a_sleep_and_a_normal_beat_is_not() {
        assert!(!woke(1_000_000, 1_000_000 + BEAT.as_millis() as u64 + 500));
        assert!(woke(1_000_000, 1_000_000 + WAKE_GAP_MS));
        assert!(!woke(1_000_000, 900_000)); // the clock moved back: not a wake
    }

    #[test]
    fn the_mac_is_held_awake_only_for_a_running_phone_turn_the_owner_allowed() {
        let busy_phone = |origin: &str, busy: bool| -> HashMap<String, Value> {
            [("w".to_string(), json!({"sessions":[{"id":"s","busy":busy,"turnOrigin":origin}],(crate::desktop_compatibility::AGENTS):[]}))].into()
        };
        let map = published(&[("w", 1_000)]);
        assert!(wants_awake(true, &busy_phone("phone", true), &map, 1_000, 0));
        assert!(!wants_awake(false, &busy_phone("phone", true), &map, 1_000, 0), "owner turned it off");
        assert!(!wants_awake(true, &busy_phone("desktop", true), &map, 1_000, 0), "a desktop turn is not ours to hold for");
        assert!(!wants_awake(true, &busy_phone("phone", false), &map, 1_000, 0), "idle");
        assert!(!wants_awake(true, &busy_phone("phone", true), &map, 1_000 + STALE_AFTER_MS + 1, 0), "a stuck window must not pin the Mac");
        assert!(wants_awake(true, &HashMap::new(), &map, 1_000, 1), "a send in flight");
    }

    #[test]
    fn the_assertion_is_a_child_that_exists_only_while_held() {
        let mut guard = PowerGuard::with(Box::new(|| {
            std::process::Command::new("sleep").arg("60").spawn().ok()
        }));
        assert!(!guard.holding());
        assert!(guard.set(true));
        assert!(guard.set(true), "holding twice keeps the one child");
        assert!(!guard.set(false));
        assert!(!guard.holding());
        // A child that dies on its own is replaced while still wanted.
        let mut flaky = PowerGuard::with(Box::new(|| std::process::Command::new("true").spawn().ok()));
        flaky.set(true);
        std::thread::sleep(Duration::from_millis(100));
        assert!(flaky.set(true));
        flaky.set(false);
    }
}
