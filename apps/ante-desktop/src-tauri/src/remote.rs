//! Remote host connections. The renderer receives machine metadata, never the
//! saved bearer credential. Workspace requests never fall back to local calls.
use crate::remote_forward::{ForwardView, Forwards};
use crate::remote_ssh::{self, Job, JobView, SshTarget, Tunnel, Tunnels};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

#[derive(Default)]
pub struct RemoteConnections {
    store: Mutex<()>,
    tunnels: Tunnels,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    forwards: Forwards,
    /// Capabilities each host last advertised, so a method is callable only if it is both
    /// allow-listed here and advertised there.
    capabilities: Mutex<HashMap<String, Vec<String>>>,
}

impl RemoteConnections {
    pub fn shutdown(&self) {
        if let Ok(jobs) = self.jobs.lock() {
            for job in jobs.values() {
                job.cancel();
            }
        }
        self.tunnels.clear();
        self.forwards.clear();
    }
    fn job(&self, id: &str) -> Result<Arc<Job>, String> {
        self.jobs
            .lock()
            .map_err(|_| "Connection setup is unavailable")?
            .get(id)
            .cloned()
            .ok_or_else(|| "Connection setup has expired".into())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredMachine {
    id: String,
    name: String,
    endpoint: String,
    environment_id: String,
    token: String,
    #[serde(default)]
    ssh: Option<SshTarget>,
    /// Display provenance only. Never use this to authorize provider actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sandbox_provider: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    id: String,
    name: String,
    endpoint: String,
    environment_id: String,
    ssh: Option<SshTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_provider: Option<String>,
}

impl StoredMachine {
    fn public(&self) -> Machine {
        Machine {
            id: self.id.clone(),
            name: self.name.clone(),
            endpoint: self.endpoint.clone(),
            environment_id: self.environment_id.clone(),
            ssh: self.ssh.clone(),
            sandbox_provider: self.sandbox_provider.clone(),
        }
    }
}

fn endpoint(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim()).map_err(|_| "Enter a valid host URL")?;
    let host = url.host_str().ok_or("Host URL has no hostname")?;
    let loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback)) {
        return Err("Use HTTPS, or an HTTP loopback address forwarded through SSH".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("Host URL must contain only the scheme, hostname, and port".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn read(path: &Path) -> Result<Vec<StoredMachine>, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Remote connection store is invalid".into())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn write(path: &Path, machines: &[StoredMachine]) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing connection directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!("remote-machines-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec(machines).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        std::fs::rename(&temporary, path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

/// Hosts split large session syncs into pieces below this cap
/// (`host/sync-transfer.ts`), so it bounds memory without limiting transcripts.
const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;

fn rpc(
    endpoint: &str,
    token: &str,
    environment_id: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(30))
        .build();
    let payload = json!({ "version": 1, "environmentId": environment_id, "method": method, "params": params });
    let response = agent
        .post(&format!("{endpoint}/rpc"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string());
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(_, response)) => response,
        Err(ureq::Error::Transport(error)) if connection_refused(&error) => {
            return Err(
                "Machine is unreachable. Check the host and SSH tunnel, then reconnect.".into(),
            )
        }
        Err(_) => {
            return Err("The host request did not complete. Retry to confirm its result.".into())
        }
    };
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("Host response is too large".into());
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid host response")?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(format!("Host rejected request: {error}"));
    }
    if status != 200 {
        return Err(format!("Host returned HTTP {status}"));
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| "Invalid host response".into())
}

// Only a refused connection proves the local forwarding listener is gone.
// A slow request or an interrupted response says nothing about SSH health.
fn connection_refused(error: &ureq::Transport) -> bool {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(error) = source {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::ConnectionRefused)
        {
            return true;
        }
        source = error.source();
    }
    false
}

fn store_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("remote-machines.json"))
}

#[tauri::command(async)]
pub fn remote_machines(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
) -> Result<Vec<Machine>, String> {
    crate::remote_gate::require(&app)?;
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    Ok(read(&store_path(&app)?)?
        .iter()
        .map(StoredMachine::public)
        .collect())
}

#[tauri::command(async)]
pub fn remote_connect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    name: String,
    url: String,
    token: String,
) -> Result<Machine, String> {
    crate::remote_gate::require(&app)?;
    let endpoint = endpoint(&url)?;
    let token = token.trim().to_string();
    if token.len() != 43
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Enter the device token issued by ante-host pair".into());
    }
    let descriptor = rpc(&endpoint, &token, None, "environment.describe", json!({}))?;
    if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
        return Err("This host uses an incompatible protocol version".into());
    }
    let environment_id = descriptor
        .get("environmentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("Host identity is missing")?
        .to_string();
    let name = if name.trim().is_empty() {
        descriptor
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Remote machine")
            .to_string()
    } else {
        name.trim().chars().take(100).collect()
    };
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    let path = store_path(&app)?;
    let mut machines = read(&path)?;
    let existing = machines.iter().find(|m| m.environment_id == environment_id);
    let id = existing
        .map(|m| m.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let machine = StoredMachine {
        id: id.clone(),
        name,
        endpoint,
        environment_id,
        token,
        ssh: existing.and_then(|m| m.ssh.clone()),
        sandbox_provider: existing.and_then(|m| m.sandbox_provider.clone()),
    };
    machines.retain(|m| m.id != id);
    machines.push(machine.clone());
    write(&path, &machines)?;
    Ok(machine.public())
}

#[tauri::command(async)]
pub fn remote_disconnect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
) -> Result<(), String> {
    crate::remote_gate::require(&app)?;
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    let path = store_path(&app)?;
    let mut machines = read(&path)?;
    machines.retain(|m| m.id != machine_id);
    write(&path, &machines)?;
    state.tunnels.remove(&machine_id);
    state.forwards.close_machine(&machine_id);
    if let Ok(mut caps) = state.capabilities.lock() {
        caps.remove(&machine_id);
    }
    Ok(())
}

#[tauri::command(async)]
pub fn remote_request(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    method: String,
    params: Value,
) -> Result<Value, String> {
    crate::remote_gate::require(&app)?;
    let machine_level = machine_method_capability(&method).is_some();
    if !machine_level && !supported_remote_method(&method) {
        return Err("Unsupported remote operation".into());
    }
    let machine = {
        let _guard = state
            .store
            .lock()
            .map_err(|_| "Connection store is locked")?;
        read(&store_path(&app)?)?
            .into_iter()
            .find(|m| m.id == machine_id)
            .ok_or("Machine is no longer connected")?
    };
    let tunnel_lease = if let Some(target) = &machine.ssh {
        Some(state.tunnels.endpoint(&machine.id, target)?)
    } else {
        None
    };
    let endpoint = tunnel_lease
        .as_ref()
        .map(|lease| lease.endpoint.as_str())
        .unwrap_or(&machine.endpoint);
    if machine_level {
        let known = state
            .capabilities
            .lock()
            .map_err(|_| "Capability cache is unavailable")?
            .get(&machine.id)
            .cloned();
        let caps = match known {
            Some(caps) => caps,
            None => {
                let described = rpc(
                    endpoint,
                    &machine.token,
                    Some(&machine.environment_id),
                    "environment.describe",
                    json!({ "supportedProviders": [] }),
                )?;
                let caps = capabilities_of(&described);
                if let Ok(mut cache) = state.capabilities.lock() {
                    cache.insert(machine.id.clone(), caps.clone());
                }
                caps
            }
        };
        if !method_callable(&method, &caps) {
            return Err(
                "This machine's Ante Host does not support that yet. Update the host from Settings > Connections.".into(),
            );
        }
    }
    let response = rpc(
        endpoint,
        &machine.token,
        Some(&machine.environment_id),
        &method,
        params,
    );
    if response
        .as_ref()
        .err()
        .is_some_and(|error| error.starts_with("Machine is unreachable"))
    {
        if let Some(lease) = &tunnel_lease {
            state.tunnels.invalidate(&machine.id, lease);
        }
    }
    let result = response?;
    if method == "environment.describe" {
        if let Ok(mut cache) = state.capabilities.lock() {
            cache.insert(machine.id.clone(), capabilities_of(&result));
        }
    }
    if method == "environment.describe"
        && result.get("environmentId").and_then(Value::as_str)
            != Some(machine.environment_id.as_str())
    {
        return Err("Host identity changed. Add this machine again before continuing.".into());
    }
    Ok(result)
}

/// Machine-level methods (REMOTE_MACHINES_SPEC.md 1.3) and the capability each needs. The desktop
/// calls them; no phone method maps to any of them (the mobile router has no row for these names).
pub const MACHINE_METHODS: &[(&str, &str)] = &[
    ("bootstrap.recipes", "bootstrap.recipes"),
    ("bootstrap.plan", "bootstrap.recipes"),
    ("bootstrap.run", "bootstrap.recipes"),
    ("bootstrap.status", "bootstrap.recipes"),
    ("bootstrap.projects", "bootstrap.recipes"),
    ("machine.stats", "machine.stats"),
    ("ports.list", "ports"),
    ("auth.providers", "auth.broker"),
    ("auth.status", "auth.broker"),
    ("auth.statusAll", "auth.broker"),
    ("auth.begin", "auth.broker"),
    ("auth.poll", "auth.broker"),
    ("auth.cancel", "auth.broker"),
    ("auth.revoke", "auth.broker"),
    ("auth.revokeAll", "auth.broker"),
    ("vault.list", "vault"),
    ("vault.put", "vault"),
    ("vault.delete", "vault"),
    ("actions.list", "actions.privileged"),
    ("actions.decide", "actions.privileged"),
    // Remote browser, dev-server sharing and host-level approvals (REMOTE_MACHINES_SPEC.md section 8).
    ("hostApprovals.list", "approvals.host"),
    ("hostApprovals.decide", "approvals.host"),
    ("browser.status", "browser"),
    ("browser.viewer.open", "browser"),
    ("browser.viewer.close", "browser"),
    ("browser.entry.begin", "browser"),
    ("browser.entry.heartbeat", "browser"),
    ("browser.entry.hold", "browser"),
    ("browser.entry.done", "browser"),
    ("browser.entry.discard", "browser"),
    ("tunnel.settings.get", "tunnel.share"),
    ("tunnel.settings.set", "tunnel.share"),
    ("tunnel.share.request", "tunnel.share"),
    ("tunnel.credentials", "tunnel.share"),
    ("tunnel.list", "tunnel.share"),
    ("tunnel.revoke", "tunnel.share"),
];

fn machine_method_capability(method: &str) -> Option<&'static str> {
    MACHINE_METHODS.iter().find(|(m, _)| *m == method).map(|(_, c)| *c)
}

/// Whether a method may be sent to a host advertising `capabilities`. Non-machine methods keep
/// their existing rule (allow-listed only).
fn method_callable(method: &str, capabilities: &[String]) -> bool {
    match machine_method_capability(method) {
        Some(needed) => capabilities.iter().any(|c| c == needed),
        None => supported_remote_method(method),
    }
}

fn capabilities_of(describe: &Value) -> Vec<String> {
    describe
        .get("capabilities")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|c| c.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

fn supported_remote_method(method: &str) -> bool {
    matches!(
        method,
        "environment.describe"
            | "projects.list"
            | "projects.browse"
            | "projects.open"
            | "models.list"
            | "sessions.list"
            | "sessions.update"
            | "sessions.delete"
            | "sessions.sync"
            | "sessions.syncChunk"
            | "commands.dispatch"
            | "attachments.upload"
            | "attachments.read"
            | "devices.revokeSelf"
            | "git.diff"
            | "git.branches"
            | "git.switch"
            | "git.createBranch"
            | "git.worktrees"
            | "git.worktreeCreate"
            | "files.read"
            | "files.list"
            | "files.index"
            | "workspace.run"
            | "files.search"
            | "files.searchContent"
            | "files.create"
            | "files.write"
            | "git.index"
            | "git.fileDiff"
            | "git.action"
    )
}

/// The remote browser, sharing and host-approval methods. Desktop only: the phone router never forwards them, and
/// the host refuses any call that names another origin (host/method-policy.ts lists the same methods).
#[cfg(test)]
pub(crate) const REMOTE_BROWSER_METHODS: &[&str] = &[
    "hostApprovals.list",
    "hostApprovals.decide",
    "browser.status",
    "browser.viewer.open",
    "browser.viewer.close",
    "browser.entry.begin",
    "browser.entry.heartbeat",
    "browser.entry.hold",
    "browser.entry.done",
    "browser.entry.discard",
    "tunnel.settings.get",
    "tunnel.settings.set",
    "tunnel.share.request",
    "tunnel.credentials",
    "tunnel.list",
    "tunnel.revoke",
];

/// Ports the viewer forward must never reach: SSH, the host itself, the browser relay and raw VNC. The viewer is
/// the host's own web client on a port it chose; anything else is not a viewer.
fn viewer_forward_allowed(remote_port: u16, host_port: u16) -> Result<(), String> {
    if remote_port < 1024
        || remote_port == host_port
        || (19988..=19997).contains(&remote_port)
        || (5900..=5999).contains(&remote_port)
        || remote_port == 2222
    {
        return Err("That port cannot be opened as a viewer".into());
    }
    Ok(())
}

/// The viewer's address. Loopback only; the password travels to this machine's own webview and nowhere else.
pub(crate) fn viewer_url(local_port: u16, password: &str, view_only: bool) -> String {
    let encoded: String = password
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect();
    format!(
        "http://127.0.0.1:{local_port}/vnc.html?autoconnect=1&resize=scale&password={encoded}{}",
        if view_only { "&view_only=1" } else { "" }
    )
}

/// Opens the remote browser viewer's forward (over the lane-R3 `Forwards`). Refuses the ports that are control
/// surfaces; close it with `remote_forward_close`.
#[tauri::command(async)]
pub fn remote_viewer_forward_open(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    remote_port: u16,
) -> Result<ForwardView, String> {
    crate::remote_gate::require(&app)?;
    let machine = stored_machine(&app, &state, &machine_id)?;
    let target = machine
        .ssh
        .ok_or("The remote browser needs an SSH or Tailscale SSH connection")?;
    viewer_forward_allowed(remote_port, target.remote_port)?;
    state.forwards.open(&machine.id, &target, remote_port)
}

/// Opens the viewer in its own window, not a preview tab. Closing it emits `remote-browser-closed` so the
/// renderer can hold the owner entry (the agent stays shut out until the owner decides).
#[tauri::command]
pub fn remote_browser_window_open(
    app: AppHandle,
    machine_id: String,
    local_port: u16,
    password: String,
    view_only: bool,
) -> Result<(), String> {
    crate::remote_gate::require(&app)?;
    if local_port < 1024 {
        return Err("Invalid viewer port".into());
    }
    let label = format!("remote-browser-{}", machine_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>());
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.close();
    }
    let url = viewer_url(local_port, &password, view_only)
        .parse()
        .map_err(|_| "Invalid viewer address")?;
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
        .title(if view_only {
            "Remote browser (watching)"
        } else {
            "Remote browser: you are in control"
        })
        .inner_size(1280.0, 860.0)
        .build()
        .map_err(|e| e.to_string())?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = handle.emit("remote-browser-closed", &machine_id);
        }
    });
    Ok(())
}

fn start_ssh_job(
    app: AppHandle,
    target: SshTarget,
    name: String,
    existing: Option<StoredMachine>,
    upgrade: bool,
    sandbox_provider: Option<String>,
) -> Result<String, String> {
    let job = Job::new();
    let id = job.view().id;
    {
        let state = app.state::<RemoteConnections>();
        let mut jobs = state
            .jobs
            .lock()
            .map_err(|_| "Connection setup is unavailable")?;
        if jobs.values().any(|job| !job.view().done) {
            return Err(
                "Another SSH connection is being set up. Finish or cancel it first.".into(),
            );
        }
        jobs.retain(|_, job| !job.view().done);
        jobs.insert(id.clone(), job.clone());
    }
    // Packaged builds may carry host packages in their resources.
    let package_dirs = remote_ssh::host_package_dirs(
        app.path()
            .resource_dir()
            .ok()
            .map(|dir| dir.join("host-packages")),
    );
    std::thread::spawn(move || {
        let prepared = (|| -> Result<(StoredMachine, Tunnel), String> {
            let askpass = job.askpass()?;
            let mut target = target;
            let mut machine = if let Some(mut existing) = existing {
                if upgrade {
                    let platform = remote_ssh::detect_platform(&target, &job, &askpass)?;
                    let package = remote_ssh::stage_host_package(
                        &target,
                        platform,
                        true,
                        &package_dirs,
                        &job,
                        &askpass,
                    )?;
                    job.message("Updating Ante Host on the machine…");
                    let output = remote_ssh::run_script(
                        &target,
                        platform,
                        remote_ssh::upgrade_script(platform, target.remote_port, package.as_ref()),
                        &job,
                        &askpass,
                    )?;
                    let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                        .map_err(|_| "Host update returned an invalid response")?;
                    target.remote_port = info
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|v| u16::try_from(v).ok())
                        .filter(|p| *p > 0)
                        .ok_or("Host did not report a valid port")?;
                    existing.ssh = Some(target.clone());
                } else {
                    job.message("Reconnecting to the machine…");
                }
                existing
            } else {
                let platform = remote_ssh::detect_platform(&target, &job, &askpass)?;
                let package = remote_ssh::stage_host_package(
                    &target,
                    platform,
                    false,
                    &package_dirs,
                    &job,
                    &askpass,
                )?;
                job.message("Installing or starting Ante Host…");
                let output = remote_ssh::run_script(
                    &target,
                    platform,
                    remote_ssh::bootstrap_script(platform, package.as_ref()),
                    &job,
                    &askpass,
                )?;
                let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                    .map_err(|_| "Host setup returned an invalid response")?;
                target.remote_port = info
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|p| *p > 0)
                    .ok_or("Host did not report a valid port")?;
                job.message("Pairing this desktop with the host…");
                let pair = remote_ssh::run_script(
                    &target,
                    platform,
                    remote_ssh::pairing_script(platform, &remote_ssh::device_name()),
                    &job,
                    &askpass,
                )?;
                let pair: Value = serde_json::from_str(pair.lines().last().unwrap_or(""))
                    .map_err(|_| "Host pairing returned an invalid response")?;
                let token = pair
                    .get("token")
                    .and_then(Value::as_str)
                    .filter(|s| {
                        s.len() == 43
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                    .ok_or("Host returned an invalid device credential")?
                    .to_string();
                let environment_id = pair
                    .get("environmentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or("Host identity is missing")?
                    .to_string();
                StoredMachine {
                    id: uuid::Uuid::new_v4().to_string(),
                    name,
                    endpoint: format!("ssh://{}", target.target),
                    environment_id,
                    token,
                    ssh: Some(target.clone()),
                    sandbox_provider,
                }
            };
            job.message("Opening the secure connection…");
            let tunnel = Tunnel::start(&target, Some(&job), Some(&askpass))?;
            let descriptor = rpc(
                &format!("http://127.0.0.1:{}", tunnel.port),
                &machine.token,
                Some(&machine.environment_id),
                "environment.describe",
                json!({}),
            )?;
            if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
                return Err("This host uses an incompatible protocol version".into());
            }
            if descriptor.get("environmentId").and_then(Value::as_str)
                != Some(&machine.environment_id)
            {
                return Err(
                    "Host identity changed. Remove this connection and add the machine again."
                        .into(),
                );
            }
            if upgrade {
                let capabilities = descriptor.get("capabilities").and_then(Value::as_array);
                let supports = |name: &str| {
                    capabilities.is_some_and(|entries| {
                        entries.iter().any(|entry| entry.as_str() == Some(name))
                    })
                };
                if !supports("git.index")
                    || !supports("files.list")
                    || !supports("files.create")
                    || !supports("files.searchContent")
                {
                    return Err("The installed host package still lacks Explorer and Changes. Install a newer Ante Desktop release with updated host packages.".into());
                }
            }
            if machine.name.trim().is_empty() {
                machine.name = descriptor
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&target.target)
                    .chars()
                    .take(100)
                    .collect();
            }
            Ok((machine, tunnel))
        })();
        job.complete(|| {
            let (mut machine, tunnel) = prepared?;
            let state = app.state::<RemoteConnections>();
            let _guard = state
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            let path = store_path(&app)?;
            let mut machines = read(&path)?;
            if let Some(old) = machines
                .iter()
                .find(|m| m.environment_id == machine.environment_id)
            {
                machine.id = old.id.clone();
                machine.sandbox_provider = old.sandbox_provider.clone();
            }
            machines.retain(|m| m.id != machine.id);
            machines.push(machine.clone());
            write(&path, &machines)?;
            state.tunnels.insert(machine.id.clone(), tunnel);
            Ok(machine.public())
        });
    });
    Ok(id)
}

#[tauri::command(async)]
pub fn remote_ssh_begin(
    app: AppHandle,
    target: String,
    name: String,
    port: Option<u16>,
) -> Result<String, String> {
    begin_machine(app, target, name, port, None)
}

pub(crate) fn begin_machine(
    app: AppHandle,
    target: String,
    name: String,
    port: Option<u16>,
    sandbox_provider: Option<String>,
) -> Result<String, String> {
    crate::remote_gate::require(&app)?;
    let target = remote_ssh::validate_target(&target, port)?;
    start_ssh_job(
        app,
        SshTarget {
            target,
            port,
            remote_port: 3774,
        },
        name.trim().chars().take(100).collect(),
        None,
        false,
        sandbox_provider,
    )
}

#[tauri::command(async)]
pub fn remote_ssh_reconnect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    upgrade: Option<bool>,
) -> Result<String, String> {
    crate::remote_gate::require(&app)?;
    let machine = {
        let _guard = state
            .store
            .lock()
            .map_err(|_| "Connection store is locked")?;
        read(&store_path(&app)?)?
            .into_iter()
            .find(|m| m.id == machine_id)
            .ok_or("Machine is no longer connected")?
    };
    let target = machine
        .ssh
        .clone()
        .ok_or("This connection does not use SSH")?;
    start_ssh_job(
        app,
        target,
        machine.name.clone(),
        Some(machine),
        upgrade.unwrap_or(false),
        None,
    )
}

#[tauri::command]
pub fn remote_ssh_poll(
    state: State<'_, RemoteConnections>,
    job_id: String,
) -> Result<JobView, String> {
    crate::remote_gate::require_built()?;
    Ok(state.job(&job_id)?.view())
}

#[tauri::command]
pub fn remote_ssh_answer(
    state: State<'_, RemoteConnections>,
    job_id: String,
    prompt_id: String,
    answer: String,
) -> Result<(), String> {
    crate::remote_gate::require_built()?;
    state.job(&job_id)?.answer(&prompt_id, answer)
}

#[tauri::command]
pub fn remote_ssh_cancel(
    state: State<'_, RemoteConnections>,
    job_id: String,
) -> Result<(), String> {
    crate::remote_gate::require_built()?;
    state.job(&job_id)?.cancel();
    Ok(())
}

fn stored_machine(
    app: &AppHandle,
    state: &RemoteConnections,
    machine_id: &str,
) -> Result<StoredMachine, String> {
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    read(&store_path(app)?)?
        .into_iter()
        .find(|m| m.id == machine_id)
        .ok_or_else(|| "Machine is no longer connected".into())
}

/// Forwards a remote dev-server port to loopback and returns where to open it. Owner-only: this is
/// a Tauri command from the desktop UI, and no mobile method maps to it.
#[tauri::command(async)]
pub fn remote_forward_open(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    remote_port: u16,
) -> Result<ForwardView, String> {
    crate::remote_gate::require(&app)?;
    let machine = stored_machine(&app, &state, &machine_id)?;
    let target = machine.ssh.ok_or("Port forwarding needs an SSH connection")?;
    state.forwards.open(&machine.id, &target, remote_port)
}

#[tauri::command]
pub fn remote_forward_close(
    state: State<'_, RemoteConnections>,
    machine_id: String,
    remote_port: u16,
) -> Result<bool, String> {
    crate::remote_gate::require_built()?;
    Ok(state.forwards.close(&machine_id, remote_port))
}

#[tauri::command]
pub fn remote_forward_list(
    state: State<'_, RemoteConnections>,
    machine_id: String,
) -> Result<Vec<ForwardView>, String> {
    crate::remote_gate::require_built()?;
    Ok(state.forwards.list(&machine_id))
}

pub fn sandbox_job_target(
    app: &AppHandle,
    job_id: &str,
    machine_id: &str,
) -> Result<SshTarget, String> {
    let state = app.state::<RemoteConnections>();
    let job = state.job(job_id)?.view();
    let machine = stored_machine(app, &state, machine_id)?;
    if !job.done
        || !job
            .machine
            .is_some_and(|m| m.id == machine.id && m.environment_id == machine.environment_id)
    {
        return Err("This machine did not complete sandbox setup.".into());
    }
    machine
        .ssh
        .ok_or_else(|| "Sandbox setup requires SSH.".into())
}

/// The SSH target of a machine, for the terminal spawner. Never the token.
pub fn machine_ssh_target(
    app: &AppHandle,
    machine_id: &str,
) -> Result<SshTarget, String> {
    let state = app.state::<RemoteConnections>();
    stored_machine(app, &state, machine_id)?
        .ssh
        .ok_or_else(|| "Terminals need an SSH connection".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_slow_host_does_not_look_like_a_dead_tunnel() {
        use std::{net::TcpListener, thread, time::Duration};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(200));
        });
        let error = ureq::get(&url)
            .timeout(Duration::from_millis(50))
            .call()
            .unwrap_err();
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a timeout")
        };
        assert!(!connection_refused(&error));
        server.join().unwrap();
        // A freed ephemeral port can be claimed by another parallel fixture.
        // Exercise ureq's actual wrapped I/O source without that port race.
        let error = ureq::Error::from(std::io::Error::from(std::io::ErrorKind::ConnectionRefused));
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a refused connection")
        };
        assert!(connection_refused(&error));
    }

    #[test]
    fn machine_methods_need_both_an_allow_list_row_and_an_advertised_capability() {
        let none: Vec<String> = vec![];
        let ports = vec!["ports".to_string()];
        // Old host: the machine method is not callable.
        assert!(!method_callable("ports.list", &none));
        assert!(method_callable("ports.list", &ports));
        // A capability for a different group does not unlock this one.
        assert!(!method_callable("machine.stats", &ports));
        assert!(!method_callable("actions.decide", &ports));
        // Unknown names are never callable, whatever the host says.
        let all: Vec<String> = MACHINE_METHODS.iter().map(|(_, c)| c.to_string()).collect();
        assert!(!method_callable("ports.arbitrary", &all));
        assert!(!method_callable("terminal.open", &all));
        // Existing methods keep their old rule and need no capability.
        assert!(method_callable("git.branches", &none));
        for (m, _) in MACHINE_METHODS {
            assert!(!supported_remote_method(m), "{m} must only be reachable through its capability");
        }
    }

    #[test]
    fn capabilities_are_read_from_a_describe_result() {
        let v = json!({ "capabilities": ["sessions", "ports"] });
        assert_eq!(capabilities_of(&v), vec!["sessions".to_string(), "ports".to_string()]);
        assert!(capabilities_of(&json!({})).is_empty());
    }

    #[test]
    fn a_machine_started_without_capabilities_stays_unsupported() {
        for (method, _) in MACHINE_METHODS {
            assert!(!method_callable(method, &[]), "{method}");
        }
    }
    #[test]
    fn desktop_forwards_supported_host_operations() {
        for method in [
            "git.branches",
            "git.switch",
            "git.createBranch",
            "git.worktrees",
            "git.worktreeCreate",
            "attachments.upload",
            "attachments.read",
        ] {
            assert!(supported_remote_method(method), "{method}");
        }
        assert!(!supported_remote_method("git.arbitrary"));
    }
    #[test]
    fn desktop_forwards_remote_browser_methods_and_nothing_else_new() {
        for method in REMOTE_BROWSER_METHODS {
            let (_, capability) = MACHINE_METHODS.iter().find(|(m, _)| m == method).expect(method);
            assert!(!supported_remote_method(method), "{method}");
            assert!(!method_callable(method, &[]), "{method}");
            assert!(method_callable(method, &[capability.to_string()]), "{method}");
        }
        for method in ["browser.arbitrary", "tunnel.anything", "approvals.reset", "browser", "tunnel."] {
            assert!(!supported_remote_method(method), "{method}");
        }
    }

    #[test]
    fn the_viewer_forward_never_reaches_control_ports() {
        for port in [22u16, 80, 1023, 3774, 19988, 19993, 19997, 5900, 5999, 2222] {
            assert!(viewer_forward_allowed(port, 3774).is_err(), "{port}");
        }
        assert!(viewer_forward_allowed(41234, 3774).is_ok());
        assert!(viewer_forward_allowed(6080, 3774).is_ok());
        // The machine's own host port, whatever it is.
        assert!(viewer_forward_allowed(4000, 4000).is_err());
    }

    #[test]
    fn the_viewer_address_is_loopback_and_encodes_the_password() {
        let url = viewer_url(51234, "a b&c=d/é", false);
        assert!(url.starts_with("http://127.0.0.1:51234/vnc.html?"));
        assert!(url.contains("password=a%20b%26c%3Dd%2F%C3%A9"));
        assert!(!url.contains("view_only"));
        assert!(viewer_url(1024, "x", true).ends_with("&view_only=1"));
        assert!(!viewer_url(1024, "x", true).contains("0.0.0.0"));
    }

    #[test]
    fn endpoints_require_an_encrypted_route_and_no_embedded_secrets() {
        assert_eq!(
            endpoint("http://127.0.0.1:3774/").unwrap(),
            "http://127.0.0.1:3774"
        );
        assert!(endpoint("http://[::1]:3774").is_ok());
        assert!(endpoint("https://host.example").is_ok());
        for url in [
            "http://192.168.1.5:3774",
            "file:///tmp/socket",
            "https://user:secret@host.example",
            "https://host.example/rpc",
            "https://host.example?token=secret",
            "https://host.example#secret",
        ] {
            assert!(endpoint(url).is_err(), "{url}");
        }
    }
    #[test]
    fn public_machine_metadata_never_contains_the_token() {
        let stored = StoredMachine {
            id: "id".into(),
            name: "server".into(),
            endpoint: "https://host.example".into(),
            environment_id: "env".into(),
            token: "secret".into(),
            ssh: None,
            sandbox_provider: Some("exe".into()),
        };
        let value = serde_json::to_string(&stored.public()).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&value).unwrap()["sandboxProvider"], "exe");
        assert!(!value.contains("secret"));
        assert!(!value.contains("token"));
    }
}
