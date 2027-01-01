//! ⌥I then Space opens Ante Desktop from any app, even when it is not running.
//!
//! The chord is two steps: ⌥I arms it, and Space within [`WINDOW`] fires it.
//! Space is claimed globally only while armed, so typing is never swallowed.
//!
//! Installed builds (a real `.app`) run this same binary as a small background
//! agent (`<exe> launch-agent`) from a per-user LaunchAgent. The agent owns the
//! chord and opens the bundle with LaunchServices, which launches the app or
//! brings the running one forward (the `Reopen` handler shows hidden windows).
//! Unbundled builds (`tauri dev`) cannot be launched that way, so the running
//! app claims the chord itself instead. Only one of the two ever claims it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

/// How long Space completes the chord after ⌥I.
pub const WINDOW: Duration = Duration::from_millis(1000);
/// argv[1] that turns the app binary into the background agent.
pub const AGENT_ARG: &str = "launch-agent";
pub const AGENT_LABEL: &str = "xyz.roguelitelabs.ante-desktop.launcher";

/// The two-step chord, independent of who claims the keys.
#[derive(Debug, Default)]
pub struct Chord {
    armed_at: Option<Instant>,
    generation: u64,
}

impl Chord {
    pub fn is_armed(&self) -> bool {
        self.armed_at.is_some()
    }

    /// ⌥I pressed. Returns the generation a later [`Chord::expire`] must match.
    pub fn arm(&mut self, now: Instant) -> u64 {
        self.armed_at = Some(now);
        self.generation += 1;
        self.generation
    }

    /// Space pressed. True when it completes an armed chord in time. Always disarms.
    pub fn follow(&mut self, now: Instant) -> bool {
        match self.armed_at.take() {
            Some(at) => now.saturating_duration_since(at) <= WINDOW,
            None => false,
        }
    }

    /// The window ran out. True when this arming was still live (release Space).
    pub fn expire(&mut self, generation: u64) -> bool {
        if self.generation == generation && self.armed_at.is_some() {
            self.armed_at = None;
            true
        } else {
            false
        }
    }
}

fn lead() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT), Code::KeyI)
}

fn follow_key() -> Shortcut {
    Shortcut::new(None, Code::Space)
}

/// `/…/Ante Desktop.app/Contents/MacOS/<exe>` → `/…/Ante Desktop.app`.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    if macos.file_name()? != "MacOS" {
        return None;
    }
    let contents = macos.parent()?;
    if contents.file_name()? != "Contents" {
        return None;
    }
    let app = contents.parent()?;
    if app.extension()? != "app" {
        return None;
    }
    Some(app.to_path_buf())
}

/// A LaunchAgent must point at a copy that will still be there after login:
/// not a mounted DMG, a translocated quarantine copy, or a cargo build dir.
pub fn agent_eligible(app: &Path) -> bool {
    let path = app.to_string_lossy();
    !path.starts_with("/Volumes/")
        && !path.contains("/AppTranslocation/")
        && !path.contains("/target/")
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn agent_plist(exe: &Path) -> String {
    let exe = xml_escape(&exe.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>{AGENT_ARG}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
    )
}

fn launchctl(args: &[&str]) -> bool {
    std::process::Command::new("/bin/launchctl")
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn domain() -> String {
    // SAFETY: getuid has no preconditions.
    format!("gui/{}", unsafe { libc::getuid() })
}

/// Only installed builds take over the login shortcut. Retire the old label even when disabled.
fn sync_agent(dir: &Path, exe: Option<&Path>, ctl: impl Fn(&[&str]) -> bool) -> Result<(), String> {
    let legacy = format!("{}.launcher", crate::data_migration::LEGACY_BUNDLE_ID);
    let migration = remove_agent(dir, &legacy, &ctl);
    let Some(exe) = exe else {
        remove_agent(dir, AGENT_LABEL, &ctl)?;
        return migration.map(|_| ());
    };
    let migrated = migration?;
    let path = dir.join(format!("{AGENT_LABEL}.plist"));
    let wanted = agent_plist(exe);
    let current = std::fs::read_to_string(&path).ok();
    let service = format!("{}/{AGENT_LABEL}", domain());
    let changed = current.as_deref() != Some(wanted.as_str());
    if changed {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
        }
        let tmp = path.with_extension("plist.tmp");
        std::fs::write(&tmp, &wanted).map_err(|err| err.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|err| err.to_string())?;
    }
    let loaded = ctl(&["print", &service]);
    // The new job may already have exited successfully after losing ⌥I to the old one.
    if (changed || migrated) && loaded && !ctl(&["bootout", &service]) {
        return Err("Could not unload the launcher agent".into());
    }
    if changed || migrated || !loaded {
        let plist = path.to_string_lossy();
        if !ctl(&["bootstrap", &domain(), &plist]) {
            return Err("launchctl could not start the launcher agent".into());
        }
    }
    Ok(())
}

fn remove_agent(dir: &Path, label: &str, ctl: &impl Fn(&[&str]) -> bool) -> Result<bool, String> {
    let service = format!("{}/{label}", domain());
    let loaded = ctl(&["print", &service]);
    if loaded && !ctl(&["bootout", &service]) && ctl(&["print", &service]) {
        return Err(format!("Could not unload {label}"));
    }
    match std::fs::remove_file(dir.join(format!("{label}.plist"))) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(loaded),
        Err(err) => Err(format!("Could not remove {label}: {err}")),
    }
}

#[derive(Default)]
pub struct LaunchHotkeyState {
    chord: Mutex<Chord>,
    in_app: Mutex<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchHotkeyStatus {
    /// "agent": works when the app is closed; "in-app": only while it runs; "off".
    mode: &'static str,
    error: Option<String>,
}

pub fn init(app: &AppHandle) {
    app.manage(LaunchHotkeyState::default());
}

fn set_in_app(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<LaunchHotkeyState>();
    let mut claimed = state.in_app.lock().map_err(|err| err.to_string())?;
    if *claimed == enabled {
        return Ok(());
    }
    let shortcuts = app.global_shortcut();
    if enabled {
        shortcuts
            .register(lead())
            .map_err(|err| format!("Could not claim ⌥I: {err}"))?;
    } else {
        let _ = shortcuts.unregister(lead());
        let _ = shortcuts.unregister(follow_key());
    }
    *claimed = enabled;
    Ok(())
}

/// Workspace windows report the setting on boot and on change. Idempotent.
#[tauri::command]
pub fn launch_hotkey_set_enabled(app: AppHandle, enabled: bool) -> LaunchHotkeyStatus {
    let bundle = std::env::current_exe()
        .ok()
        .and_then(|exe| bundle_of(&exe).map(|app| (exe, app)))
        .filter(|(_, app)| agent_eligible(app));
    let agent = bundle.map(|(exe, _)| {
        let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
        let dir = PathBuf::from(home).join("Library/LaunchAgents");
        sync_agent(&dir, enabled.then_some(exe.as_path()), launchctl)
    });
    if !enabled {
        let error = set_in_app(&app, false).err().or(agent.and_then(Result::err));
        return LaunchHotkeyStatus { mode: "off", error };
    }
    let mut agent_error = None;
    if let Some(result) = agent {
        match result {
            Ok(()) => {
                let _ = set_in_app(&app, false);
                return LaunchHotkeyStatus { mode: "agent", error: None };
            }
            Err(err) => agent_error = Some(err),
        }
    }
    match set_in_app(&app, true) {
        Ok(()) => LaunchHotkeyStatus { mode: "in-app", error: agent_error },
        Err(err) => LaunchHotkeyStatus { mode: "off", error: Some(err) },
    }
}

/// Whether the global-shortcut handler should route this press here.
pub fn claims(shortcut: &Shortcut) -> bool {
    shortcut.id() == lead().id() || shortcut.id() == follow_key().id()
}

/// Called on its own thread from the global-shortcut handler: arming sleeps
/// through the window before releasing Space.
pub fn handle(app: &AppHandle, shortcut: &Shortcut) {
    let Some(state) = app.try_state::<LaunchHotkeyState>() else {
        return;
    };
    if shortcut.id() == lead().id() {
        let generation = {
            let Ok(mut chord) = state.chord.lock() else { return };
            if chord.is_armed() {
                return;
            }
            chord.arm(Instant::now())
        };
        if app.global_shortcut().register(follow_key()).is_err() {
            if let Ok(mut chord) = state.chord.lock() {
                chord.expire(generation);
            }
            return;
        }
        std::thread::sleep(WINDOW);
        let expired = state
            .chord
            .lock()
            .map(|mut chord| chord.expire(generation))
            .unwrap_or(false);
        if expired {
            let _ = app.global_shortcut().unregister(follow_key());
        }
        return;
    }
    if shortcut.id() == follow_key().id() {
        let _ = app.global_shortcut().unregister(follow_key());
        let fire = state
            .chord
            .lock()
            .map(|mut chord| chord.follow(Instant::now()))
            .unwrap_or(false);
        if fire {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = crate::window::show_hidden_or_open_new(&handle);
            });
        }
    }
}

pub mod agent {
    //! `<exe> launch-agent`: no Dock icon, no windows, only the chord.
    use super::{bundle_of, Chord, AGENT_ARG, WINDOW};
    use dispatch2::{DispatchQueue, DispatchTime};
    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::time::Instant;

    struct Agent {
        manager: GlobalHotKeyManager,
        lead: HotKey,
        follow: HotKey,
        chord: Chord,
        app: PathBuf,
    }

    thread_local! {
        static AGENT: RefCell<Option<Agent>> = const { RefCell::new(None) };
    }

    pub fn maybe_run() -> Option<i32> {
        (std::env::args().nth(1).as_deref() == Some(AGENT_ARG)).then(run)
    }

    fn run() -> i32 {
        let Some(mtm) = MainThreadMarker::new() else {
            return 1;
        };
        let Some(app) = std::env::current_exe().ok().and_then(|exe| bundle_of(&exe)) else {
            eprintln!("launch-agent: not running from an app bundle");
            // Exit 0 so launchd's KeepAlive does not respawn it in a loop.
            return 0;
        };
        let ns_app = NSApplication::sharedApplication(mtm);
        ns_app.setActivationPolicy(NSApplicationActivationPolicy::Prohibited);
        let manager = match GlobalHotKeyManager::new() {
            Ok(manager) => manager,
            Err(err) => {
                eprintln!("launch-agent: {err}");
                return 0;
            }
        };
        let lead = HotKey::new(Some(Modifiers::ALT), Code::KeyI);
        let follow = HotKey::new(None, Code::Space);
        if let Err(err) = manager.register(lead) {
            eprintln!("launch-agent: could not claim ⌥I: {err}");
            return 0;
        }
        let poll_app = app.clone();
        AGENT.with(|slot| {
            *slot.borrow_mut() = Some(Agent { manager, lead, follow, chord: Chord::default(), app });
        });
        GlobalHotKeyEvent::set_event_handler(Some(on_event));
        spawn_schedule_poller(poll_app);
        ns_app.run();
        0
    }

    // Carbon delivers hot keys on the main run loop, so the thread-local is ours.
    fn on_event(event: GlobalHotKeyEvent) {
        if event.state() != HotKeyState::Pressed {
            return;
        }
        AGENT.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(agent) = slot.as_mut() else { return };
            if event.id() == agent.lead.id() {
                if agent.chord.is_armed() {
                    return;
                }
                let generation = agent.chord.arm(Instant::now());
                if agent.manager.register(agent.follow).is_err() {
                    agent.chord.expire(generation);
                    return;
                }
                if let Ok(when) = DispatchTime::try_from(WINDOW) {
                    let _ = DispatchQueue::main().after(when, move || expire(generation));
                }
            } else if event.id() == agent.follow.id() {
                let _ = agent.manager.unregister(agent.follow);
                if agent.chord.follow(Instant::now()) {
                    let running = crate::background_schedule::agent_sees_app_running();
                    let _ = std::process::Command::new("/usr/bin/open")
                        .args(crate::background_schedule::agent_open_args(running, false))
                        .arg(&agent.app)
                        .spawn();
                }
            }
        });
    }

    const SCHEDULE_POLL: std::time::Duration = std::time::Duration::from_secs(60);

    /// F-8: reminders and automations fire from the app process. When the app
    /// is not running (no live schedule owner) and something is due, relaunch it
    /// hidden and in the background; it takes the schedule lock and fires.
    /// The agent never fires or writes anything itself.
    ///
    /// The SQLite read runs on its own thread, never the main queue, so a slow
    /// or locked database cannot stall the hotkey. A running app is never
    /// relaunched (see `owner_present`): `open` on it would send a Reopen.
    fn spawn_schedule_poller(app: PathBuf) {
        let _ = std::thread::Builder::new()
            .name("schedule-poll".into())
            .spawn(move || {
                use crate::background_schedule as schedule;
                let mut last: Option<Instant> = None;
                loop {
                    let now = Instant::now();
                    if schedule::relaunch_due(last, now) {
                        let due = schedule::agent_data_dir().is_some_and(|data| {
                            schedule::agent_should_relaunch(&data, crate::session_store::now_millis())
                        });
                        if due {
                            last = Some(now);
                            // No live owner, so only this agent is up: `-n`.
                            let _ = std::process::Command::new("/usr/bin/open")
                                .args(crate::background_schedule::agent_open_args(false, true))
                                .arg(&app)
                                .spawn();
                        }
                    }
                    std::thread::sleep(SCHEDULE_POLL);
                }
            });
    }

    fn expire(generation: u64) {
        AGENT.with(|slot| {
            if let Some(agent) = slot.borrow_mut().as_mut() {
                if agent.chord.expire(generation) {
                    let _ = agent.manager.unregister(agent.follow);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_within_the_window_fires_once() {
        let mut chord = Chord::default();
        let t0 = Instant::now();
        chord.arm(t0);
        assert!(chord.follow(t0 + Duration::from_millis(400)));
        assert!(!chord.follow(t0 + Duration::from_millis(500)), "disarmed after firing");
    }

    #[test]
    fn late_or_unarmed_space_does_nothing() {
        let mut chord = Chord::default();
        let t0 = Instant::now();
        assert!(!chord.follow(t0));
        chord.arm(t0);
        assert!(!chord.follow(t0 + WINDOW + Duration::from_millis(1)));
        assert!(!chord.is_armed());
    }

    #[test]
    fn a_stale_timer_cannot_cancel_a_newer_arming() {
        let mut chord = Chord::default();
        let t0 = Instant::now();
        let first = chord.arm(t0);
        assert!(chord.follow(t0));
        let second = chord.arm(t0 + Duration::from_millis(200));
        assert!(!chord.expire(first));
        assert!(chord.is_armed());
        assert!(chord.expire(second));
        assert!(!chord.is_armed());
    }

    #[test]
    fn finds_the_bundle_only_inside_contents_macos() {
        let exe = Path::new("/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop");
        assert_eq!(bundle_of(exe), Some(PathBuf::from("/Applications/Ante Desktop.app")));
        assert_eq!(bundle_of(Path::new("/repo/target/debug/ante-desktop")), None);
        assert_eq!(bundle_of(Path::new("/x/Foo.bundle/Contents/MacOS/foo")), None);
    }

    #[test]
    fn skips_bundles_that_will_not_survive_a_login() {
        assert!(agent_eligible(Path::new("/Applications/Ante Desktop.app")));
        assert!(!agent_eligible(Path::new("/Volumes/Ante Desktop/Ante Desktop.app")));
        assert!(!agent_eligible(Path::new(
            "/private/var/folders/x/AppTranslocation/ABC/d/Ante Desktop.app"
        )));
        assert!(!agent_eligible(Path::new("/repo/target/release/bundle/macos/Ante Desktop.app")));
    }

    #[test]
    fn migration_restarts_a_loaded_launcher_once_and_leaves_voice_alone() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let exe = Path::new("/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop");
        let old = crate::desktop_compatibility::LAUNCHER_LABEL;
        let legacy = dir.join(format!("{old}.plist"));
        let voice = dir.join(crate::desktop_compatibility::TEST_VOICE_PLIST);
        let current = dir.join(format!("{AGENT_LABEL}.plist"));
        std::fs::write(&legacy, "old").unwrap();
        std::fs::write(&voice, "voice").unwrap();
        std::fs::write(&current, agent_plist(exe)).unwrap();
        let calls = std::cell::RefCell::new(Vec::new());
        sync_agent(dir, Some(exe), |args| {
            if args[0] != "print" {
                calls.borrow_mut().push(args.join(" "));
            }
            true
        }).unwrap();
        assert_eq!(calls.into_inner(), [
            format!("bootout {}/{old}", domain()),
            format!("bootout {}/{AGENT_LABEL}", domain()),
            format!("bootstrap {} {}", domain(), current.display()),
        ]);
        assert!(!legacy.exists());
        assert!(voice.exists());
        sync_agent(dir, Some(exe), |args| {
            assert_eq!(args[0], "print");
            args[1].ends_with(AGENT_LABEL)
        }).unwrap();
    }

    #[test]
    fn disabling_removes_both_plists_without_starting_a_job() {
        let temp = tempfile::tempdir().unwrap();
        for label in [crate::desktop_compatibility::LAUNCHER_LABEL, AGENT_LABEL] {
            std::fs::write(temp.path().join(format!("{label}.plist")), "old").unwrap();
        }
        sync_agent(temp.path(), None, |args| {
            assert_eq!(args[0], "print");
            false
        }).unwrap();
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[test]
    fn failed_legacy_bootout_prevents_a_second_launcher() {
        let temp = tempfile::tempdir().unwrap();
        let result = sync_agent(temp.path(), Some(Path::new("/app")), |args| {
            assert!(args[1].ends_with(crate::desktop_compatibility::LAUNCHER_SUFFIX));
            args[0] == "print"
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[test]
    fn plist_runs_this_binary_as_the_agent_and_escapes_the_path() {
        let plist = agent_plist(Path::new("/Apps/A&B.app/Contents/MacOS/ante-desktop"));
        assert!(plist.contains("<string>/Apps/A&amp;B.app/Contents/MacOS/ante-desktop</string>"));
        assert!(plist.contains("<string>launch-agent</string>"));
        assert!(plist.contains(AGENT_LABEL));
        assert!(plist.contains("<key>RunAtLoad</key>"));
    }
}
