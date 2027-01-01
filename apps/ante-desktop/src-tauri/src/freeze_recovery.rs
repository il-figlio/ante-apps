//! Freeze recovery: when the app's main thread stays blocked for more than
//! [`FREEZE_AFTER`] the watchdog (see `app_log::watchdog`) logs
//! `watchdog.freeze_recovery`, leaves a marker, starts a fresh copy of the app
//! (detached, a second after this one is gone) and exits. The next launch
//! shows a one-time notice (`app_take_freeze_notice`).
//!
//! Loop guard: at most one automatic relaunch per [`RELAUNCH_COOLDOWN`]
//! (a freeze inside that window is only logged). Off switch: the file
//! `<app data>/freeze-recovery.off` (`app_set_freeze_recovery`) or the
//! environment variable `ANTE_DESKTOP_FREEZE_RECOVERY=0`. Unbundled dev
//! builds are never relaunched.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// How long the main thread may stay blocked before the app restarts itself.
/// Well past the ~20 s the watchdog already logs as `main_thread_blocked`:
/// a nested native modal loop (open/save panel, drag) also starves the probe
/// and must not be mistaken for a freeze.
pub const FREEZE_AFTER: Duration = Duration::from_secs(40);
pub const RELAUNCH_COOLDOWN: Duration = Duration::from_secs(10 * 60);
const NOTICE_FILE: &str = "freeze-recovery.json";
const LAST_RELAUNCH_FILE: &str = "freeze-relaunch.json";
const OFF_FILE: &str = "freeze-recovery.off";

#[derive(Serialize, Deserialize)]
struct Notice {
    at: i64,
    waited_ms: u64,
}

#[derive(Serialize, Deserialize)]
struct LastRelaunch {
    at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeNotice {
    pub at: i64,
    pub waited_ms: u64,
    /// The app log, for the notice's "Open log" link.
    pub log_path: Option<String>,
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn now_ms() -> i64 {
    crate::session_store::now_millis()
}

pub(crate) fn enabled_in(dir: &Path, env: Option<&str>) -> bool {
    if matches!(env, Some("0" | "false" | "off")) {
        return false;
    }
    !dir.join(OFF_FILE).exists()
}

/// One automatic relaunch per cooldown: true when `last` is absent or old enough.
pub(crate) fn relaunch_allowed(last_ms: Option<i64>, now_ms: i64) -> bool {
    match last_ms {
        None => true,
        Some(last) => now_ms.saturating_sub(last) >= RELAUNCH_COOLDOWN.as_millis() as i64,
    }
}

/// The detached command that starts a fresh copy a moment after this process
/// has gone, or None when this is not an installed app (dev builds).
pub(crate) fn relaunch_command(exe: &Path) -> Option<(String, Vec<String>)> {
    #[cfg(target_os = "macos")]
    {
        let bundle = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app"))?;
        Some((
            "/bin/sh".into(),
            vec![
                "-c".into(),
                "sleep 1; exec /usr/bin/open -n -a \"$0\"".into(),
                bundle.to_string_lossy().into_owned(),
            ],
        ))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Unbundled Linux builds: only relaunch an installed binary, never a cargo target dir.
        if exe.components().any(|c| c.as_os_str() == "target") {
            return None;
        }
        Some(("/bin/sh".into(), vec!["-c".into(), "sleep 1; exec \"$0\"".into(), exe.to_string_lossy().into_owned()]))
    }
    #[cfg(windows)]
    {
        if exe.components().any(|c| c.as_os_str() == "target") {
            return None;
        }
        Some((
            "cmd".into(),
            vec!["/C".into(), format!("timeout /t 1 /nobreak >nul & start \"\" \"{}\"", exe.display())],
        ))
    }
}

fn read_last(dir: &Path) -> Option<i64> {
    let raw = std::fs::read(dir.join(LAST_RELAUNCH_FILE)).ok()?;
    serde_json::from_slice::<LastRelaunch>(&raw).ok().map(|l| l.at)
}

fn spawn_detached(program: &str, args: &[String]) -> std::io::Result<()> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn().map(|_| ())
}

/// When the last freeze relaunch happened (ms since epoch), for the health strip.
pub(crate) fn last_relaunch_ms(app: &AppHandle) -> Option<i64> {
    data_dir(app).and_then(|dir| read_last(&dir))
}

/// Called by the watchdog thread while the main thread has been blocked for
/// `waited`. Relaunches and exits when allowed; otherwise logs why not.
pub fn on_main_thread_frozen(app: &AppHandle, waited: Duration, seq: u64) {
    let Some(dir) = data_dir(app) else { return };
    let skipped = |reason: &str| {
        crate::app_log::log_limited(
            "watchdog.freeze_skipped",
            1,
            Duration::from_secs(600),
            crate::app_log::Level::Warn,
            "watchdog.freeze_recovery_skipped",
            json!({ "reason": reason, "waited_ms": crate::app_log::ms(waited), "seq": seq }),
        );
    };
    if !enabled_in(&dir, std::env::var("ANTE_DESKTOP_FREEZE_RECOVERY").ok().as_deref()) {
        return skipped("disabled");
    }
    if !relaunch_allowed(read_last(&dir), now_ms()) {
        return skipped("recent_relaunch");
    }
    let Some((program, args)) = std::env::current_exe().ok().and_then(|exe| relaunch_command(&exe)) else {
        return skipped("not_bundled");
    };
    crate::app_log::error(
        "watchdog.freeze_recovery",
        json!({
            "waited_ms": crate::app_log::ms(waited),
            "blocked_ms": crate::app_log::ms(waited),
            "threshold_ms": crate::app_log::ms(FREEZE_AFTER),
            "seq": seq,
            "preview_lock_held": crate::preview::lock_held(app),
        }),
    );
    let at = now_ms();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(
        dir.join(NOTICE_FILE),
        serde_json::to_vec(&Notice { at, waited_ms: crate::app_log::ms(waited) }).unwrap_or_default(),
    );
    let _ = std::fs::write(
        dir.join(LAST_RELAUNCH_FILE),
        serde_json::to_vec(&LastRelaunch { at }).unwrap_or_default(),
    );
    if let Err(error) = spawn_detached(&program, &args) {
        let _ = std::fs::remove_file(dir.join(NOTICE_FILE));
        crate::app_log::error("watchdog.freeze_relaunch_failed", json!({ "error": error.to_string() }));
        return;
    }
    crate::app_log::info("app.exit", json!({ "why": "freeze_recovery" }));
    // The main thread is stuck, so the normal exit path (which runs on it)
    // cannot be used. Plugin services this run started are reaped by the new
    // run from their pid records.
    #[cfg(unix)]
    // SAFETY: terminates the process immediately; nothing is left to clean up
    // that this thread could reach.
    unsafe {
        libc::_exit(0)
    }
    #[cfg(not(unix))]
    std::process::exit(0)
}

/// The notice for a launch that follows a freeze recovery, once.
#[tauri::command(async)]
pub fn app_take_freeze_notice(app: AppHandle) -> Option<FreezeNotice> {
    let dir = data_dir(&app)?;
    let path = dir.join(NOTICE_FILE);
    let raw = std::fs::read(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let notice: Notice = serde_json::from_slice(&raw).ok()?;
    // A marker from long ago (an interrupted launch) is not news.
    if now_ms().saturating_sub(notice.at) > 60 * 60 * 1000 {
        return None;
    }
    Some(FreezeNotice {
        at: notice.at,
        waited_ms: notice.waited_ms,
        log_path: crate::app_log::log_path(&app).map(|p| p.to_string_lossy().into_owned()),
    })
}

#[tauri::command(async)]
pub fn app_freeze_recovery_enabled(app: AppHandle) -> bool {
    data_dir(&app).is_none_or(|dir| enabled_in(&dir, std::env::var("ANTE_DESKTOP_FREEZE_RECOVERY").ok().as_deref()))
}

#[tauri::command(async)]
pub fn app_set_freeze_recovery(app: AppHandle, enabled: bool) -> Result<(), String> {
    let dir = data_dir(&app).ok_or("No app data directory")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let off = dir.join(OFF_FILE);
    if enabled {
        match std::fs::remove_file(&off) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    } else {
        std::fs::write(&off, b"").map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn at_most_one_relaunch_per_ten_minutes() {
        let now = 10_000_000;
        assert!(relaunch_allowed(None, now));
        assert!(!relaunch_allowed(Some(now - 9 * 60_000), now));
        assert!(relaunch_allowed(Some(now - 10 * 60_000), now));
    }

    #[test]
    fn the_off_file_and_env_disable_it() {
        let dir = std::env::temp_dir().join(format!("ante-freeze-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(enabled_in(&dir, None));
        assert!(!enabled_in(&dir, Some("0")));
        assert!(enabled_in(&dir, Some("1")));
        std::fs::write(dir.join(OFF_FILE), b"").unwrap();
        assert!(!enabled_in(&dir, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn relaunch_opens_a_new_instance_of_the_bundle_and_skips_dev_builds() {
        let exe = Path::new("/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop");
        let (program, args) = relaunch_command(exe).unwrap();
        assert_eq!(program, "/bin/sh");
        assert!(args[1].contains("open -n -a"));
        assert_eq!(args[2], "/Applications/Ante Desktop.app");
        assert!(relaunch_command(Path::new("/repo/target/debug/ante-desktop")).is_none());
    }
}
