//! Release gate for remote machines (round 12). Remote machines (SSH, Tailscale or LAN hosts, `ante --serve`)
//! stay off until H2 (the owner-side race on `.git/config`) is fixed and a real-host Stage all / stash run has
//! passed. Two layers, both default off:
//!
//! 1. The `remote-machines` cargo feature. Without it every remote command refuses with [`UNAVAILABLE`] and
//!    the UI (Vite define `__ANTE_REMOTE_MACHINES__`) hides every entry point. Release builds never enable it.
//! 2. With the feature, the owner must also turn on the experimental setting (Settings > Connections). The
//!    choice lives in the app data directory, so the backend enforces it, not only the UI.
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::remote::RemoteConnections;

pub const UNAVAILABLE: &str = "Remote machines are not available in this build.";
pub const DISABLED: &str =
    "Remote machines are experimental and turned off. Turn them on in Settings > Connections.";
const FLAG_FILE: &str = "remote-machines-enabled";

/// Whether this binary was built with remote machines.
pub const fn built() -> bool {
    cfg!(feature = "remote-machines")
}

/// Pure decision: the build flag first, then the owner's setting.
pub fn decide(built: bool, enabled: bool) -> Result<(), String> {
    if !built {
        Err(UNAVAILABLE.into())
    } else if !enabled {
        Err(DISABLED.into())
    } else {
        Ok(())
    }
}

/// For commands that cannot act without an existing connection or job: refuses in a build without the feature.
pub fn require_built() -> Result<(), String> {
    if built() {
        Ok(())
    } else {
        Err(UNAVAILABLE.into())
    }
}

fn flag_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(FLAG_FILE))
}

fn enabled(app: &AppHandle) -> bool {
    built() && flag_path(app).map(|p| p.is_file()).unwrap_or(false)
}

/// For every command that adds, connects to or uses a machine.
pub fn require(app: &AppHandle) -> Result<(), String> {
    decide(built(), enabled(app))
}

#[derive(Serialize)]
pub struct GateView {
    pub built: bool,
    pub enabled: bool,
}

#[tauri::command]
pub fn remote_machines_gate(app: AppHandle) -> GateView {
    GateView {
        built: built(),
        enabled: enabled(&app),
    }
}

/// The owner's experimental switch. Turning it off also closes live setup jobs, tunnels and forwards.
#[tauri::command]
pub fn remote_machines_set_enabled(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    enabled: bool,
) -> Result<GateView, String> {
    require_built()?;
    let path = flag_path(&app)?;
    if enabled {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, b"1").map_err(|e| e.to_string())?;
    } else {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        state.shutdown();
    }
    Ok(remote_machines_gate(app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_without_the_feature_refuses_whatever_the_setting() {
        assert_eq!(decide(false, true).unwrap_err(), UNAVAILABLE);
        assert_eq!(decide(false, false).unwrap_err(), UNAVAILABLE);
    }

    #[test]
    fn a_build_with_the_feature_still_needs_the_owner_setting() {
        assert_eq!(decide(true, false).unwrap_err(), DISABLED);
        assert!(decide(true, true).is_ok());
    }

    #[test]
    fn the_feature_is_off_by_default() {
        assert_eq!(built(), cfg!(feature = "remote-machines"));
        #[cfg(not(feature = "remote-machines"))]
        {
            assert_eq!(require_built().unwrap_err(), UNAVAILABLE);
            assert!(UNAVAILABLE.contains("not available in this build"));
        }
        #[cfg(feature = "remote-machines")]
        assert!(require_built().is_ok());
    }

    /// Every command that reaches a machine opens with the gate, so the feature flag cannot be bypassed from the
    /// renderer. Source scan: new `remote_*` and `sandbox_*` commands must call `remote_gate` first.
    #[test]
    fn every_remote_command_opens_with_the_gate() {
        let remote = include_str!("remote.rs");
        let pty = include_str!("pty.rs");
        let sandboxes = include_str!("sandboxes.rs");
        for (source, file) in [(remote, "remote.rs"), (pty, "pty.rs"), (sandboxes, "sandboxes.rs")] {
            let mut rest = source;
            while let Some(at) = rest.find("#[tauri::command") {
                rest = &rest[at..];
                let open = rest.find('{').expect("a body");
                let header = &rest[..open];
                let name = header.split("fn ").nth(1).and_then(|s| s.split('(').next()).unwrap_or("?").trim();
                let after = &rest[open..];
                if name.starts_with("sandbox_") {
                    assert!(after[1..].trim_start().starts_with("crate::remote_gate::require(&app)?;"), "{file}: {name} must check the owner setting first");
                } else if name.starts_with("remote_") || name == "pty_spawn_remote" {
                    let body: String = after.lines().take(12).collect::<Vec<_>>().join("\n");
                    assert!(body.contains("remote_gate::require"), "{file}: {name} must open with remote_gate::require");
                }
                rest = &rest[open..];
            }
        }
    }
}
