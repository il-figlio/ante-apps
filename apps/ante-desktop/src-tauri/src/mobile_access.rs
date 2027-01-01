//! A paired phone controls the workspace through its owning app window.
//! No arbitrary Tauri commands or direct session database writes are exposed.
#[cfg(feature = "phone-pairing")]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
#[cfg(any(feature = "phone-pairing", test))]
use ante_desktop_mobile_link::refusal::split_error;
use ante_desktop_mobile_link::{
    now, refusal::refusal, Address, Gate, Identity, ListenScope, Network, SourcePolicy, SourceRules, PORT,
    VERSION,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::oneshot;

pub mod compat;
pub mod host_exec;
pub mod ledger;
pub mod lifecycle;
pub mod operator;
#[cfg(any(feature = "phone-pairing", test))]
use operator::SourceKind;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    fingerprint: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    enabled: bool,
    #[serde(default)]
    open_router: bool,
    #[serde(default)]
    remote_address: String,
    #[serde(default)]
    devices: Vec<Device>,
    /// Runtime sub-flags; all default off and nothing reads them yet.
    #[serde(default)]
    approvals: bool,
    #[serde(default)]
    push: bool,
    #[serde(default)]
    git_local: bool,
    #[serde(default)]
    keep_awake: bool,
    /// "Let your phone talk to your chief Ante": the owner's opt-in to the
    /// operator link. Off by default; with it off the operator RPCs, the
    /// operator capabilities and the chief's conversation are not offered.
    #[serde(default)]
    operator_link: bool,
    /// "Sandbox phone turns": a phone-origin harness turn runs under
    /// `sandbox-exec` (phone_sandbox.rs). On by default, including for a file
    /// written before the setting existed; off means a paired phone acts as the
    /// owner's macOS user.
    #[serde(default = "default_true")]
    sandbox_phone_turns: bool,
    /// `None` (the key is absent, as in every file written before this
    /// setting) means "the default computed at runtime"; see
    /// `effective_listen_mode`. Saving a choice makes it explicit.
    #[serde(default)]
    listen_mode: Option<ListenMode>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum ListenMode {
    #[serde(rename = "tailscale")]
    Tailscale,
    #[serde(rename = "tailscale+lan")]
    TailscaleLan,
}
impl ListenMode {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "tailscale" => Ok(Self::Tailscale),
            "tailscale+lan" => Ok(Self::TailscaleLan),
            _ => Err("Unknown listen mode".into()),
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Tailscale => "tailscale",
            Self::TailscaleLan => "tailscale+lan",
        }
    }
    fn scope(self) -> ListenScope {
        match self {
            Self::Tailscale => ListenScope::Tailscale,
            Self::TailscaleLan => ListenScope::TailscaleAndLan,
        }
    }
}
fn is_tailnet(ip: IpAddr) -> bool {
    let ip = ante_desktop_mobile_link::canonical(ip);
    let v4 = Network { addr: IpAddr::V4(Ipv4Addr::new(100, 64, 0, 0)), prefix: 10 };
    let v6 = Network { addr: IpAddr::V6(Ipv6Addr::new(0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0)), prefix: 48 };
    v4.contains(ip) || v6.contains(ip)
}
/// The saved mode, or: "tailscale" when a tailnet interface exists at
/// startup, otherwise "tailscale+lan" (so a Mac without Tailscale still works).
fn effective_listen_mode(saved: Option<ListenMode>, interfaces: &[IpAddr]) -> ListenMode {
    saved.unwrap_or(if interfaces.iter().any(|ip| matches!(ip, IpAddr::V4(_)) && is_tailnet(*ip)) {
        ListenMode::Tailscale
    } else {
        ListenMode::TailscaleLan
    })
}
/// Makes the effective mode explicit in `config` when none is saved, so the
/// policy, the invitation and the UI all read the same value even if Tailscale
/// comes or goes later. Returns whether `config` changed.
fn pin_listen_mode(config: &mut Config, interfaces: &[IpAddr]) -> bool {
    if config.listen_mode.is_some() {
        return false;
    }
    config.listen_mode = Some(effective_listen_mode(None, interfaces));
    true
}
fn interface_ips() -> Vec<IpAddr> {
    if_addrs::get_if_addrs().unwrap_or_default().into_iter().map(|i| i.ip()).collect()
}
/// The source rules for a config: the mode's scope, and, in LAN mode, the
/// network of a configured remote address that is an IP literal.
fn source_rules(config: &Config, mode: ListenMode) -> SourceRules {
    let extra = Address::parse(&config.remote_address)
        .ok()
        .and_then(|a| a.host.parse::<IpAddr>().ok())
        .map(|ip| vec![Network::around(ip)])
        .unwrap_or_default();
    SourceRules {
        scope: mode.scope(),
        // Loopback only in debug builds (tests, local dev, iOS simulator).
        allow_loopback: cfg!(debug_assertions),
        extra,
    }
}
/// Features the phone may use. Each needs its Config flag AND its RPC to
/// exist in this build; M-3 flips the RPC constants as the RPCs land.
const RPC_APPROVALS: bool = false;
const RPC_PUSH: bool = false;
const RPC_SCOPES: bool = false;
const RPC_JOURNAL: bool = false;
const RPC_FOCUS: bool = false;
const RPC_STATS: bool = false;
fn capabilities(config: &Config) -> Vec<&'static str> {
    [
        ("approvals", config.approvals && RPC_APPROVALS),
        ("push", config.push && RPC_PUSH),
        ("scopes", RPC_SCOPES),
        ("journal", RPC_JOURNAL),
        ("focus", RPC_FOCUS),
        ("stats", RPC_STATS),
    ]
    .into_iter()
    .filter_map(|(name, on)| on.then_some(name))
    .collect()
}
fn default_true() -> bool {
    true
}
impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            open_router: false,
            remote_address: String::new(),
            devices: Vec::new(),
            approvals: false,
            push: false,
            git_local: false,
            keep_awake: false,
            operator_link: false,
            sandbox_phone_turns: true,
            listen_mode: None,
        }
    }
}
struct Invitation {
    expires: u64,
}
struct Pending {
    /// Pairing ID, not the fingerprint: re-enrolling must not revive a request.
    device_id: String,
    window: String,
    reply: oneshot::Sender<Value>,
    /// The device-scoped command ID, for the ledger.
    command_id: Option<String>,
    /// The window has claimed it (`mobile_ack`). Until then it has not started,
    /// and a window that never claims it, or is gone, leaves it not run.
    acked: bool,
    /// A retry of a command already dispatched in this run (`Verdict::Rerun`). The first
    /// attempt may have run, so this one going unclaimed or failing says nothing about it:
    /// its outcome stays open (dispatched, or unknown once the window is gone), never freed.
    retry: bool,
}
/// A phone watching a conversation through the window that owns it.
struct Watcher {
    window: String,
    peer: String,
    /// Where the phone is connected from: what it may watch depends on it.
    source: IpAddr,
    conversation: String,
    sink: ante_desktop_mobile_link::WatchSink,
    /// Sequence and host identity stamped on each frame (host_exec.rs).
    stream: host_exec::Stream,
}
struct Inner {
    watches: HashMap<String, Watcher>,
    config: Config,
    identity: Option<Identity>,
    endpoint: Option<quinn::Endpoint>,
    invitations: HashMap<String, Invitation>,
    catalogs: HashMap<String, Value>,
    /// When each window last published its catalog (ms): a window that stops is not answering.
    published: HashMap<String, u64>,
    /// The page load each window reported (`mobile_window_ready`); a new one is a reload.
    ready: HashMap<String, String>,
    /// The window each dispatched command went to, so a retry goes to the same one.
    dispatched: HashMap<String, String>,
    pending: HashMap<String, Pending>,
    router_address: Option<Address>,
    router_status: String,
    router_started: bool,
    /// Why the saved settings were not used at this start.
    problem: Option<String>,
    /// What each paired device last said about itself (by device id), in memory only.
    clients: HashMap<String, compat::ClientInfo>,
    /// Recent failures as codes (never messages), for the support bundle.
    errors: std::collections::VecDeque<compat::ErrorRecord>,
}
#[derive(Clone)]
pub struct MobileHost {
    inner: Arc<Mutex<Inner>>,
    gate: Gate,
    path: PathBuf,
    policy: SourcePolicy,
    /// Attention feed, approvals queue and audit log (operator link).
    operator: operator::SharedStore,
    /// What became of each state-changing command ID, kept across restarts.
    ledger: Arc<Mutex<ledger::Ledger>>,
    /// Held only while a phone turn runs and the owner allows it.
    power: Arc<Mutex<lifecycle::PowerGuard>>,
    /// App Nap hold for the hidden owner webview while a phone turn runs (lifecycle.rs).
    activity: Arc<Mutex<lifecycle::ActivityGuard>>,
}
/// Phone pairing is compiled in only with the `phone-pairing` cargo feature
/// (default off). While this is false nothing listens at launch, even for a
/// profile that enabled pairing earlier, and the UI gate is
/// `PHONE_PAIRING_ENABLED` in MobileSettings.tsx.
pub const PHONE_PAIRING_ENABLED: bool = cfg!(feature = "phone-pairing");

/// The router port mapping only runs when the app was launched with
/// `ANTE_MOBILE_ROUTER=1`, whatever the config file says.
fn router_env_allowed() -> bool {
    router_allowed_by(std::env::var("ANTE_MOBILE_ROUTER").ok().as_deref())
}
fn router_allowed_by(value: Option<&str>) -> bool {
    value == Some("1")
}

/// The pairing settings in the data folder `data`.
pub(crate) fn config_path(data: &std::path::Path) -> std::path::PathBuf {
    data.join("mobile-access.json")
}
/// The keychain account of the desktop's mobile identity, keyed by its settings file.
pub(crate) fn identity_account(config: &std::path::Path) -> String {
    format!("desktop:{}", config.display())
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let path = config_path(&app.path().app_data_dir().map_err(|e| e.to_string())?);
    let (mut config, problem) = read_config(&path);
    let enabled = config.enabled;
    crate::git_harden::configure(
        app.path().app_data_dir().ok().and_then(|p| std::fs::canonicalize(&p).ok().or(Some(p))),
        PHONE_PAIRING_ENABLED && config.enabled,
    );
    if enabled && pin_listen_mode(&mut config, &interface_ips()) {
        // Best effort: the pinned value is in memory either way.
        let _ = write_config(&path, &config);
    }
    let gate = Gate::default();
    let policy = SourcePolicy::new(source_rules(
        &config,
        effective_listen_mode(config.listen_mode, &interface_ips()),
    ));
    for device in &config.devices {
        gate.allow(device.fingerprint.clone(), None);
    }
    let operator = Arc::new(Mutex::new(operator::Store::open(
        path.parent().ok_or("Invalid mobile settings path")?,
    )));
    let ledger = Arc::new(Mutex::new(ledger::Ledger::open(
        path.parent().ok_or("Invalid mobile settings path")?,
        operator::now_ms() as i64,
    )));
    let host = MobileHost {
        operator,
        ledger,
        power: Arc::new(Mutex::new(lifecycle::PowerGuard::new())),
        activity: Arc::new(Mutex::new(lifecycle::ActivityGuard::new())),
        inner: Arc::new(Mutex::new(Inner {
            config,
            identity: None,
            endpoint: None,
            invitations: HashMap::new(),
            catalogs: HashMap::new(),
            published: HashMap::new(),
            ready: HashMap::new(),
            dispatched: HashMap::new(),
            pending: HashMap::new(),
            watches: HashMap::new(),
            router_address: None,
            router_status: "Off".into(),
            router_started: false,
            problem,
            clients: HashMap::new(),
            errors: std::collections::VecDeque::new(),
        })),
        gate,
        path,
        policy,
    };
    app.manage(host.clone());
    heartbeat(app, &host);
    #[cfg(feature = "phone-pairing")]
    if enabled {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = start(&app, &host).await {
                host.inner.lock().unwrap().router_status = error;
            }
        });
    }
    Ok(())
}
fn save(host: &MobileHost, config: &Config) -> Result<(), String> {
    write_config(&host.path, config)?;
    crate::git_harden::set_pairing(PHONE_PAIRING_ENABLED && config.enabled);
    Ok(())
}
/// The saved settings. A file that cannot be read is kept beside, and phone access is then off: the app must start.
fn read_config(path: &std::path::Path) -> (Config, Option<String>) {
    let error = match std::fs::read(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return (Config::default(), None),
        Err(error) => error.to_string(),
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(config) => return (config, None),
            Err(error) => error.to_string(),
        },
    };
    let aside = path.with_file_name(format!("mobile-access.damaged-{}.json", uuid::Uuid::new_v4().simple()));
    let kept = match std::fs::rename(path, &aside) {
        Ok(()) => format!("The old file is kept as {}.", aside.display()),
        Err(error) => format!("The old file could not be moved aside: {error}."),
    };
    crate::app_log::warn("mobile.settings_damaged", json!({ "error": error }));
    (Config::default(), Some(format!("The phone settings could not be read, so phone access is off and phones must be paired again. {kept}")))
}
fn write_config(path: &std::path::Path, config: &Config) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid mobile settings path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(".mobile-access-{}.json", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(config).map_err(|e| e.to_string())?;
    let written = std::fs::File::create_new(&temporary)
        .and_then(|mut file| std::io::Write::write_all(&mut file, &bytes).and_then(|()| file.sync_all()))
        .and_then(|()| std::fs::rename(&temporary, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written.map_err(|e| e.to_string())
}
/// Why pairing stops when the old app's identity was not brought over at the launch carry-over.
#[cfg(feature = "phone-pairing")]
const NOT_CARRIED_OVER: &str = "Your phones were paired with the previous version of Ante Desktop, and its pairing was not brought over, \
so they must be paired again. Remove each phone in Settings \u{203a} Connections \u{203a} Your phones \
(Remove phone), then invite it again.";

#[cfg(feature = "phone-pairing")]
fn identity(host: &MobileHost) -> Result<Identity, String> {
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    if let Some(identity) = &inner.identity {
        return Ok(identity.clone());
    }
    let account = identity_account(&host.path);
    // The rename moved this item; without carrying it over, a desktop with paired phones would find
    // no identity and refuse to start one, and every pairing would have to be made again. On macOS
    // the launch carry-over (keychain_rename::run_at_launch) has already settled it.
    crate::keychain_rename::carry_over(crate::keychain_rename::MOBILE_LINK_SERVICE, &account)
        .map_err(|_| "Cannot access the desktop mobile identity in Keychain. Allow access and retry.")?;
    let entry = keyring::Entry::new(crate::keychain_rename::MOBILE_LINK_SERVICE, &account).map_err(|e| e.to_string())?;
    let identity = match entry.get_password() {
        Ok(value) => {
            serde_json::from_str(&value).map_err(|_| "Saved desktop mobile identity is invalid")?
        }
        Err(keyring::Error::NoEntry) => {
            if !inner.config.devices.is_empty() {
                use crate::keychain_rename::{recorded, Outcome, MOBILE_LINK_SERVICE};
                // Never invent one: the paired phones trust the identity Ante Desktop kept.
                if matches!(recorded(MOBILE_LINK_SERVICE, &account), Some(Outcome::Denied | Outcome::Skipped)) {
                    return Err(NOT_CARRIED_OVER.into());
                }
                return Err("Desktop mobile identity is missing. Remove paired devices before creating a new identity.".into());
            }
            let identity = Identity::generate()?;
            entry
                .set_password(&serde_json::to_string(&identity).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            identity
        }
        Err(error) => return Err(format!("Cannot read desktop mobile identity: {error}")),
    };
    inner.identity = Some(identity.clone());
    Ok(identity)
}
fn addresses(inner: &Inner) -> Vec<Address> {
    let interfaces = interface_ips();
    let mode = effective_listen_mode(inner.config.listen_mode, &interfaces);
    order_addresses(
        Address::parse(&inner.config.remote_address).ok(),
        inner.router_address.clone(),
        &interfaces,
        mode,
    )
}
/// Invitation candidates: the configured remote address, the router mapping,
/// then tailnet addresses, then (not in "tailscale" mode) LAN addresses.
fn order_addresses(
    remote: Option<Address>,
    router: Option<Address>,
    interfaces: &[IpAddr],
    mode: ListenMode,
) -> Vec<Address> {
    let usable = |ip: &&IpAddr| {
        !(ip.is_loopback()
            || ip.is_unspecified()
            || matches!(ip, IpAddr::V6(v) if v.is_unicast_link_local()))
    };
    let at = |ip: &IpAddr| Address { host: ip.to_string(), port: PORT };
    let mut result: Vec<Address> = remote.into_iter().chain(router).collect();
    let usable: Vec<&IpAddr> = interfaces.iter().filter(usable).collect();
    result.extend(usable.iter().filter(|ip| is_tailnet(***ip)).map(|ip| at(ip)));
    if mode == ListenMode::TailscaleLan {
        // Only addresses the source policy would admit: a global (public)
        // address of this Mac is refused, so inviting a phone to it is a dead end.
        let lan = SourceRules { scope: ListenScope::TailscaleAndLan, allow_loopback: false, extra: Vec::new() };
        result.extend(
            usable
                .iter()
                .filter(|ip| !is_tailnet(***ip) && ante_desktop_mobile_link::source_allowed(&lan, ***ip))
                .map(|ip| at(ip)),
        );
    }
    let mut seen = Vec::new();
    result.retain(|a| {
        let new = !seen.contains(a);
        if new {
            seen.push(a.clone());
        }
        new
    });
    result.truncate(16);
    result
}
fn name() -> String {
    hostname::get()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
/// Commands that change phone access (settings, invitations, revoking) come
/// from workspace windows only, never a plugin panel or a quick composer.
fn require_workspace(label: &str) -> Result<(), String> {
    if crate::window::is_workspace_window(label) {
        Ok(())
    } else {
        Err("Only workspace windows can change phone access".into())
    }
}
#[tauri::command]
pub fn mobile_status(host: State<'_, MobileHost>) -> Result<Value, String> {
    let inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    Ok(
        json!({"enabled":inner.config.enabled,"listening":inner.endpoint.is_some(),"name":name(),"fingerprint":inner.identity.as_ref().and_then(|v| v.fingerprint().ok()),"addresses":addresses(&inner),"devices":inner.config.devices,"openRouter":inner.config.open_router&&router_env_allowed(),"routerAllowed":router_env_allowed(),"remoteAddress":inner.config.remote_address,"listenMode":effective_listen_mode(inner.config.listen_mode,&interface_ips()).as_str(),"listenModeIsDefault":inner.config.listen_mode.is_none(),"routerStatus":inner.router_status,"problem":inner.problem,"operatorLink":inner.config.operator_link,"sandboxPhoneTurns":inner.config.sandbox_phone_turns,"keepAwake":inner.config.keep_awake}),
    )
}
// This is the only QUIC server entry point. A runtime refusal in a shared
// Tauri command is not a link boundary for the server or its RPC handlers.
#[cfg(feature = "phone-pairing")]
async fn start(app: &AppHandle, host: &MobileHost) -> Result<(), String> {
    let identity = identity(host)?;
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    if !inner.config.enabled || inner.endpoint.is_some() {
        return Ok(());
    }
    let endpoint = bind_listener(host, &identity)?;
    inner.endpoint = Some(endpoint.clone());
    drop(inner);
    serve(app, host, endpoint);
    crate::mobile_router::restart(host);
    Ok(())
}
#[cfg(feature = "phone-pairing")]
fn bind_listener(host: &MobileHost, identity: &Identity) -> Result<quinn::Endpoint, String> {
    ante_desktop_mobile_link::server_endpoint(
        identity,
        host.gate.clone(),
        format!("[::]:{PORT}").parse().unwrap(),
    )
}
#[cfg(feature = "phone-pairing")]
fn serve(app: &AppHandle, host: &MobileHost, endpoint: quinn::Endpoint) {
    let service = host.clone();
    let watching = host.clone();
    let app = app.clone();
    let watch_app = app.clone();
    tauri::async_runtime::spawn(ante_desktop_mobile_link::serve_with_source(
        endpoint,
        host.gate.clone(),
        host.policy.clone(),
        move |peer, source, connection_id, request| {
            let host = service.clone();
            let app = app.clone();
            async move { handle(&app, &host, &peer, source, connection_id, request).await }
        },
        move |peer, source, request, sink| {
            let host = watching.clone();
            let app = watch_app.clone();
            async move { watch(&app, &host, &peer, source, request, sink) }
        },
    ));
}
/// Turning phone access on is refused while pairing is hidden; turning it
/// off (or saving it off) always works.
fn configure_allowed(enabled: bool) -> Result<(), String> {
    if enabled && !PHONE_PAIRING_ENABLED {
        return Err("Phone pairing is not available in this build".into());
    }
    Ok(())
}
#[tauri::command]
pub async fn mobile_configure(
    window: WebviewWindow,
    _app: AppHandle,
    host: State<'_, MobileHost>,
    enabled: bool,
    open_router: bool,
    // None: the saved address stays.
    remote_address: Option<String>,
    listen_mode: Option<String>,
) -> Result<(), String> {
    require_workspace(window.label())?;
    configure_allowed(enabled)?;
    let listen_mode = listen_mode.as_deref().map(ListenMode::parse).transpose()?;
    let remote_address = remote_address.map(|address| address.trim().to_string());
    if let Some(address) = remote_address.as_deref().filter(|address| !address.is_empty()) {
        Address::parse(address)?;
    }
    // A failed Keychain read or bind must not opt the user into listening on the next launch.
    #[cfg(feature = "phone-pairing")]
    let identity = enabled.then(|| identity(&host)).transpose()?;
    let mut closing = None;
    {
        let mut inner = host
            .inner
            .lock()
            .map_err(|_| "Mobile service unavailable")?;
        #[cfg(feature = "phone-pairing")]
        let listener = identity
            .filter(|_| inner.endpoint.is_none())
            .map(|id| bind_listener(&host, &id))
            .transpose()?;
        let mut config = Config {
            enabled,
            open_router: open_router && router_env_allowed(),
            remote_address: remote_address.unwrap_or_else(|| inner.config.remote_address.clone()),
            listen_mode: listen_mode.or(inner.config.listen_mode),
            ..inner.config.clone()
        };
        if enabled {
            pin_listen_mode(&mut config, &interface_ips());
        }
        save(&host, &config)?;
        host.policy.set(source_rules(
            &config,
            effective_listen_mode(config.listen_mode, &interface_ips()),
        ), &host.gate);
        inner.config = config;
        end_refused_watches(&host, &mut inner);
        #[cfg(feature = "phone-pairing")]
        if let Some(endpoint) = listener {
            inner.endpoint = Some(endpoint.clone());
            serve(&_app, &host, endpoint);
        }
        if !enabled {
            closing = inner.endpoint.take();
            for key in inner.invitations.keys() {
                host.gate.remove(key);
            }
            inner.invitations.clear();
            if let Ok(mut ledger) = host.ledger.lock() {
                fail_pending(
                    &mut inner,
                    &mut ledger,
                    |_| true,
                    "Phone access was turned off; the request did not run.",
                    "Outcome unknown: phone access was turned off while this request was being handled. Check the conversation before sending it again.",
                );
            }
            inner.watches.clear();
        }
    }
    if let Some(endpoint) = closing {
        close_listener(endpoint).await;
    }
    #[cfg(feature = "phone-pairing")]
    crate::mobile_router::restart(&host);
    Ok(())
}
async fn close_listener(endpoint: quinn::Endpoint) {
    let addr = endpoint.local_addr();
    endpoint.close(1_u32.into(), b"Mobile access disabled");
    // Dropping the last handle wakes Quinn's driver; even wait_idle returns before
    // the driver releases the socket. Bound the wait if another app takes the port.
    drop(endpoint);
    if let Ok(addr) = addr {
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            while std::net::UdpSocket::bind(addr)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::AddrInUse)
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
    }
}
/// Sent to every window when "Sandbox phone turns" changes.
pub(crate) const SANDBOX_SETTING_EVENT: &str = "ante-sandbox-phone-turns";
/// Whether phone-origin harness turns run in the sandbox. Fails closed: an
/// unavailable service or an unmanaged state counts as on.
#[tauri::command]
pub fn mobile_sandbox_phone_turns(app: AppHandle) -> bool {
    app.try_state::<MobileHost>()
        .and_then(|host| host.inner.lock().ok().map(|inner| inner.config.sandbox_phone_turns))
        .unwrap_or(true)
}
/// The owner's choice for "Sandbox phone turns". Turning it off is the owner's
/// accepted-risk mode ("a paired phone acts as you"); the settings dialog
/// confirms it, and only workspace windows may change it.
#[tauri::command]
pub fn mobile_set_sandbox_phone_turns(
    app: AppHandle,
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    enabled: bool,
) -> Result<(), String> {
    require_workspace(window.label())?;
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    let config = Config { sandbox_phone_turns: enabled, ..inner.config.clone() };
    save(&host, &config)?;
    inner.config = config;
    drop(inner);
    // Turned on: a live process that was started unsandboxed (setting off) must not be reused by a
    // phone turn (round 10, R9-F3). End them; the next turn restarts and resumes.
    if enabled {
        if let Some(harness) = app.try_state::<crate::harness::HarnessHost>() {
            let _ = crate::harness::end_unsandboxed_children(&harness);
        }
    }
    // Every window re-reads it: each keeps its own cache of the setting (S2).
    let _ = app.emit(SANDBOX_SETTING_EVENT, enabled);
    Ok(())
}
/// The owner's opt-in to the operator link ("Let your phone talk to your chief
/// Ante"). The confirmation is the settings dialog's; this only stores it, and
/// only workspace windows may.
#[tauri::command]
pub fn mobile_set_operator_link(
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    enabled: bool,
) -> Result<(), String> {
    require_workspace(window.label())?;
    configure_allowed(enabled)?;
    host.set_operator_link(enabled)
}
#[tauri::command]
pub fn mobile_invite(window: WebviewWindow, host: State<'_, MobileHost>) -> Result<Value, String> {
    require_workspace(window.label())?;
    invite(&host)
}
fn invite_ready(host: &MobileHost) -> Result<(), String> {
    let inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    if !inner.config.enabled || inner.endpoint.is_none() {
        return Err("Enable mobile access first".into());
    }
    Ok(())
}
fn invite(host: &MobileHost) -> Result<Value, String> {
    // Refuse before the identity is touched: it may create a keychain item.
    invite_ready(host)?;
    #[cfg(not(feature = "phone-pairing"))]
    return Err("Phone pairing is not available in this build".into());
    #[cfg(feature = "phone-pairing")]
    invite_for_phone(host)
}

#[cfg(feature = "phone-pairing")]
fn invite_for_phone(host: &MobileHost) -> Result<Value, String> {
    let identity = identity(host)?;
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    if !inner.config.enabled || inner.endpoint.is_none() {
        return Err("Enable mobile access first".into());
    }
    let join = Identity::generate()?;
    let key = join.fingerprint()?;
    let expires = now() + 15 * 60;
    let invitation = json!({"version":VERSION,"name":name(),"fingerprint":identity.fingerprint()?,"addresses":addresses(&inner),"identity":join,"expires":expires});
    let code = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&invitation).map_err(|e| e.to_string())?);
    // One visible invitation at a time; closing or replacing it revokes its key.
    for key in inner.invitations.keys() {
        host.gate.remove(key);
    }
    inner.invitations.clear();
    host.gate.allow(key.clone(), Some(expires));
    inner.invitations.insert(key, Invitation { expires });
    // The words the phone shows for this invitation, from the certificate served here, not the link.
    let phrase = ante_desktop_mobile_link::phrase(&identity.certificate_der()?);
    Ok(json!({"url":format!("ante-mobile://pair?i={code}"),"expires":expires,"phrase":phrase}))
}
#[tauri::command]
pub fn mobile_cancel_invite(window: WebviewWindow, host: State<'_, MobileHost>) {
    if require_workspace(window.label()).is_err() {
        return;
    }
    let mut inner = host.inner.lock().unwrap();
    for key in inner.invitations.keys() {
        host.gate.remove(key);
    }
    inner.invitations.clear();
}
#[tauri::command]
pub fn mobile_revoke(
    app: AppHandle,
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    device_id: String,
) -> Result<(), String> {
    require_workspace(window.label())?;
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    let (device, saved) = revoke_device(&host, &mut inner, &device_id);
    if let Some(device) = device {
        revoke_effects(&app, &host, &mut inner, &device);
    }
    saved
}
/// A device that is already gone is saved again: the last removal may not have reached the disk.
fn revoke_device(host: &MobileHost, inner: &mut Inner, device_id: &str) -> (Option<Device>, Result<(), String>) {
    match inner.config.devices.iter().find(|v| v.id == device_id).cloned() {
        Some(device) => {
            let saved = drop_device(host, inner, &device, None);
            (Some(device), saved)
        }
        None => (None, save(host, &inner.config).map_err(unsaved_removal)),
    }
}
fn unsaved_removal(error: String) -> String {
    format!("The phone is removed, but that could not be saved, so it may return after a restart: {error}")
}
/// Ends a device's access, then records it. In that order: a full disk must not leave a
/// phone the owner just removed connected and authorised.
fn drop_device(host: &MobileHost, inner: &mut Inner, device: &Device, replying: Option<usize>) -> Result<(), String> {
    host.gate.remove_except(&device.fingerprint, replying);
    inner.config.devices.retain(|v| v.id != device.id);
    save(host, &inner.config).map_err(unsaved_removal)
}
// Both removal paths hold inner across the config change and cleanup, serializing
// them with mobile_ack. A claim that won the race may already have run.
fn revoke_requests(host: &MobileHost, inner: &mut Inner, device_id: &str) {
    if let Ok(mut ledger) = host.ledger.lock() {
        fail_pending(
            inner,
            &mut ledger,
            |pending| pending.device_id == device_id,
            "Phone removed; the request did not run.",
            "Outcome unknown: phone removed while the request was being handled.",
        );
    }
}
/// After dropping transport access, fail requests, stop watches and expire pending approvals.
fn revoke_effects(app: &AppHandle, host: &MobileHost, inner: &mut Inner, device: &Device) {
    revoke_requests(host, inner, &device.id);
    stop_device_watches(app, inner, &device.fingerprint);
    if let Ok(mut store) = host.operator.lock() {
        if store.revoke_device(&device.id, operator::now_ms()) > 0 {
            let _ = app.emit("ante-operator-approvals-changed", json!({}));
        }
    }
}
/// Ends every watch a device holds and tells the window each ran through.
fn stop_device_watches(app: &AppHandle, inner: &mut Inner, peer: &str) {
    let ids: Vec<String> = inner
        .watches
        .iter()
        .filter(|(_, watch)| watch.peer == peer)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        if let Some(watch) = inner.watches.remove(&id) {
            let _ = app.emit_to(watch.window.as_str(), "ante-mobile-watch", json!({"id":id,"action":"stop"}));
        }
    }
}
/// Why a watch may not go on, by the rules a new one is held to (`watch`).
fn watch_refusal(host: &MobileHost, inner: &Inner, watch: &Watcher) -> Option<&'static str> {
    if !inner.config.enabled || !host.policy.admits(watch.source) {
        return Some("Mobile access disabled");
    }
    if !inner.config.devices.iter().any(|device| device.fingerprint == watch.peer) {
        return Some("Device revoked or not paired");
    }
    operator::ante_refusal(
        &inner.catalogs,
        operator::SourceKind::of(watch.source),
        inner.config.operator_link,
        &json!({"conversationId":watch.conversation}),
    )
}
/// Tells the phone why its watch ends. With a full queue the reason waits behind the frames in it, off the caller's
/// thread; it is dropped when the phone's stream ends, which closes the queue.
fn end_watch(watch: Watcher, reason: &str) {
    use tokio::sync::mpsc::error::TrySendError;
    if let Err(TrySendError::Full(last)) = watch.sink.try_send(json!({"error": reason})) {
        let sink = watch.sink;
        tauri::async_runtime::spawn(async move {
            let _ = sink.send(last).await;
        });
    }
}
/// Ends every watch that would be refused now: the opt-in, the listen mode or whose session it
/// is has changed. The phone is told why; the window learns from `mobile_push`'s "gone".
fn end_refused_watches(host: &MobileHost, inner: &mut Inner) {
    // A build without phones has no watches, and must not carry the phone rules (`binaryLeaksPhone`).
    if !cfg!(any(feature = "phone-pairing", test)) {
        return;
    }
    let refused: Vec<(String, &'static str)> = inner
        .watches
        .iter()
        .filter_map(|(id, watch)| Some((id.clone(), watch_refusal(host, inner, watch)?)))
        .collect();
    for (id, reason) in refused {
        if let Some(watch) = inner.watches.remove(&id) {
            end_watch(watch, reason);
        }
    }
}
#[tauri::command]
pub fn mobile_publish(
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    catalog: Value,
) -> Result<(), String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can publish mobile data".into());
    }
    if !catalog["projects"].is_array()
        || !catalog[crate::desktop_compatibility::AGENTS].is_array()
        || !catalog["sessions"].is_array()
    {
        return Err("Invalid mobile catalog".into());
    }
    host.publish(window.label(), catalog)
}
/// The window claims a request it was sent. True means it may run it: the
/// request is still pending here and was sent to this window. False means it
/// timed out, failed or went elsewhere, and the window must not run it.
#[tauri::command]
pub fn mobile_ack(window: WebviewWindow, host: State<'_, MobileHost>, id: String) -> bool {
    claim(&mut host.inner.lock().unwrap(), window.label(), &id)
}
fn claim(inner: &mut Inner, window: &str, id: &str) -> bool {
    match inner.pending.get_mut(id) {
        Some(pending) if pending.window == window
            && inner.config.devices.iter().any(|device| device.id == pending.device_id) => {
            pending.acked = true;
            true
        }
        _ => false,
    }
}
/// A page reports it has loaded, with a value new to that load. A different
/// value from the last means the window reloaded: what it was handling is gone.
#[tauri::command]
pub fn mobile_window_ready(window: WebviewWindow, host: State<'_, MobileHost>, generation: String) {
    if !crate::window::is_workspace_window(window.label()) || generation.len() > 64 {
        return;
    }
    let reloaded = host
        .inner
        .lock()
        .unwrap()
        .ready
        .get(window.label())
        .is_some_and(|previous| *previous != generation);
    if reloaded {
        host.window_gone(
            window.label(),
            lifecycle::NOT_RUN_RELOADED,
            lifecycle::UNKNOWN_RELOADED,
            "That desktop window was reloaded.",
        );
    }
    host.inner.lock().unwrap().ready.insert(window.label().into(), generation);
}
/// A workspace window was destroyed: its phone requests fail now, not after a timeout.
pub fn window_closed(app: &AppHandle, label: &str) {
    if let Some(host) = app.try_state::<MobileHost>() {
        host.window_gone(
            label,
            lifecycle::NOT_RUN_CLOSED,
            lifecycle::UNKNOWN_CLOSED,
            "That desktop window was closed.",
        );
        operator::window_closed(app, &host, label);
    }
}
/// Fails the matching requests still pending.
/// One a window had claimed may have run (outcome unknown, never replayed); one
/// it had not claimed did not run, and its ID is free again. Returns how many.
fn fail_pending(
    inner: &mut Inner,
    ledger: &mut ledger::Ledger,
    matches: impl Fn(&Pending) -> bool,
    not_run: &str,
    unknown: &str,
) -> usize {
    let ids: Vec<String> = inner
        .pending
        .iter()
        .filter(|(_, pending)| matches(pending))
        .map(|(id, _)| id.clone())
        .collect();
    for id in &ids {
        let Some(pending) = inner.pending.remove(id) else { continue };
        // A retry stands for a first attempt that may have run: treat it as claimed.
        let acked = pending.acked || pending.retry;
        if let Some(command) = &pending.command_id {
            if acked {
                ledger.mark_unknown(command);
            } else {
                ledger.forget(command);
                inner.dispatched.remove(command);
            }
        }
        let (error, outcome) = if acked { (unknown, "unknown") } else { (not_run, "notRun") };
        let _ = pending.reply.send(json!({"ok": false, "error": error, "outcome": outcome}));
    }
    ids.len()
}
impl MobileHost {
    /// Everything about phone access that a support bundle may carry by default: versions,
    /// opaque ids, stages, timestamps and error codes. No names, paths, addresses, fingerprints,
    /// secrets, conversation content or error messages.
    pub(crate) fn diagnostics_snapshot(&self) -> Value {
        let now = operator::now_ms();
        let (devices, errors, windows, enabled, listen) = {
            let Ok(inner) = self.inner.lock() else { return Value::Null };
            let devices: Vec<Value> = inner
                .config
                .devices
                .iter()
                .map(|device| {
                    let client = inner.clients.get(&device.id).map(|c| {
                        json!({
                            "app": c.app_version, "build": c.build, "js": c.js,
                            "protocol": c.protocol, "features": c.features, "requires": c.requires,
                            "reportedAt": crate::app_log::iso(c.reported_at as i64),
                        })
                    });
                    json!({"id": compat::opaque_id("device", &device.id), "client": client})
                })
                .collect();
            let errors: Vec<Value> = inner.errors.iter().rev().map(compat::error_json).collect();
            let windows: Vec<Value> = inner
                .catalogs
                .keys()
                .map(|w| {
                    let fresh = lifecycle::is_fresh(&inner.published, w, now);
                    json!({"id": compat::opaque_id("window", w), "fresh": fresh})
                })
                .collect();
            (devices, errors, windows, inner.config.enabled, format!("{:?}", inner.config.listen_mode))
        };
        let commands = self.ledger.lock().map(|l| l.diagnostics(50)).unwrap_or_default();
        let approvals = self
            .operator
            .lock()
            .map(|mut store| store.diagnostics(now))
            .unwrap_or(Value::Null);
        json!({
            "schema": 1,
            "transport": {
                "protocol": VERSION,
                "alpn": String::from_utf8_lossy(ante_desktop_mobile_link::ALPN),
                "quic": "quinn 0.11",
                "pairingBuiltIn": PHONE_PAIRING_ENABLED,
                "enabled": enabled,
                "listenMode": listen,
            },
            "desktopFeatures": compat::DESKTOP_FEATURES,
            "devices": devices,
            "windows": windows,
            "commands": commands,
            "approvals": approvals,
            "errors": errors,
        })
    }
    /// The ids of the devices that are paired right now.
    pub(crate) fn paired_device_ids(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|inner| inner.config.devices.iter().map(|d| d.id.clone()).collect())
            .unwrap_or_default()
    }
    /// A window is gone or reloaded: forget what it published, fail what it held,
    /// and tell anyone watching through it.
    fn window_gone(&self, label: &str, not_run: &str, unknown: &str, watch_error: &str) {
        let Ok(mut inner) = self.inner.lock() else { return };
        inner.catalogs.remove(label);
        inner.published.remove(label);
        inner.ready.remove(label);
        if let Ok(mut ledger) = self.ledger.lock() {
            fail_pending(&mut inner, &mut ledger, |p| p.window == label, not_run, unknown);
            // RC-F4: a request past the reply wait has left `pending` but is still dispatched to
            // this window and pinned to it. The window (or the page it reloads into) can no longer
            // say how it ended, so it is unknown, and its pin goes: a retry is refused (no pin),
            // never rerun into the reloaded page.
            let orphaned: Vec<String> = inner
                .dispatched
                .iter()
                .filter(|(_, window)| window.as_str() == label)
                .map(|(command, _)| command.clone())
                .collect();
            for command in orphaned {
                ledger.mark_unknown(&command);
                inner.dispatched.remove(&command);
            }
        }
        let gone: Vec<String> = inner
            .watches
            .iter()
            .filter(|(_, watch)| watch.window == label)
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            if let Some(watch) = inner.watches.remove(&id) {
                end_watch(watch, watch_error);
            }
        }
    }
}
/// The host's heartbeat: notices the machine slept, and holds a power assertion
/// only while a phone turn runs.
fn heartbeat(app: &AppHandle, host: &MobileHost) {
    let app = app.clone();
    let host = host.clone();
    tauri::async_runtime::spawn(async move {
        let mut last = operator::now_ms();
        loop {
            tokio::time::sleep(lifecycle::BEAT).await;
            let now = operator::now_ms();
            if lifecycle::woke(last, now) {
                host.woke();
            }
            last = now;
            host.hold_power(&app, now);
        }
    });
}
impl MobileHost {
    /// The desktop slept: nothing ran while it did. What was pending is failed
    /// (not run if no window had claimed it, else unknown) and every dispatched
    /// command that never finished is unknown, whatever its window says later.
    fn woke(&self) {
        let Ok(mut inner) = self.inner.lock() else { return };
        if let Ok(mut ledger) = self.ledger.lock() {
            fail_pending(&mut inner, &mut ledger, |_| true, lifecycle::NOT_RUN_SLEEP, lifecycle::UNKNOWN_SLEEP);
            ledger.reconcile_after_wake();
        }
        inner.dispatched.clear();
    }
    fn hold_power(&self, app: &AppHandle, now: u64) {
        let (want, active) = {
            let Ok(mut inner) = self.inner.lock() else { return };
            inner.catalogs.retain(|window, _| app.get_webview_window(window).is_some());
            if let Ok(ledger) = self.ledger.lock() {
                drop_stale_waits(&mut inner.pending, &ledger, now);
            }
            // A send kept only for its late reply holds nothing awake; a running turn does (catalogs).
            let mutating = inner
                .pending
                .values()
                .filter(|pending| pending.command_id.is_some() && !wait_over(pending))
                .count();
            (
                lifecycle::wants_awake(inner.config.keep_awake, &inner.catalogs, &inner.published, now, mutating),
                lifecycle::wants_activity(inner.config.enabled, &inner.catalogs, &inner.published, now, mutating),
            )
        };
        if let Ok(mut activity) = self.activity.lock() {
            activity.set(active);
        }
        if let Ok(mut power) = self.power.lock() {
            power.set(want);
        }
    }
}
/// The owner's choice to keep the Mac awake while a phone turn runs. Only
/// workspace windows may change it.
#[tauri::command]
pub fn mobile_set_keep_awake(
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    enabled: bool,
) -> Result<(), String> {
    require_workspace(window.label())?;
    let mut inner = host.inner.lock().map_err(|_| "Mobile service unavailable")?;
    let config = Config { keep_awake: enabled, ..inner.config.clone() };
    save(&host, &config)?;
    inner.config = config;
    Ok(())
}
#[tauri::command]
pub fn mobile_reply(
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    id: String,
    response: Value,
) {
    host.deliver_reply(window.label(), &id, response);
}
/// Whether closing this workspace window should hide it and keep it as the owner of phone
/// work (host_exec.rs): phone access is on and it is the last workspace window. The close
/// handler then hides instead of destroying, so its turns, harness children and watches go on.
#[tauri::command]
pub fn mobile_keep_owner(window: WebviewWindow, host: State<'_, MobileHost>) -> bool {
    if !crate::window::is_workspace_window(window.label()) {
        return false;
    }
    let others = crate::window::workspace_windows(window.app_handle())
        .iter()
        .filter(|other| other.label() != window.label())
        .count();
    host.keeps_owner(others)
}
impl MobileHost {
    fn set_operator_link(&self, enabled: bool) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "Mobile service unavailable")?;
        let config = Config { operator_link: enabled, ..inner.config.clone() };
        save(self, &config)?;
        inner.config = config;
        // Anything the phone was watching of the chief's, or of what it started, ends with the opt-in.
        end_refused_watches(self, &mut inner);
        Ok(())
    }
    /// Keeps a window's catalog. It may name a new owner for a session a phone is watching.
    fn publish(&self, window: &str, catalog: Value) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "Mobile service unavailable")?;
        inner.published.insert(window.into(), operator::now_ms());
        inner.catalogs.insert(window.into(), catalog);
        end_refused_watches(self, &mut inner);
        Ok(())
    }
    /// Hands a watching phone its next update, if it may still have it.
    fn push(&self, window: &str, id: &str, update: &Value) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "Mobile service unavailable")?;
        end_refused_watches(self, &mut inner);
        let watch = inner
            .watches
            .get_mut(id)
            .filter(|watch| watch.window == window)
            .ok_or("gone")?;
        // Numbered only once delivered: a refused frame is sent again under the same number.
        match watch.sink.try_send(watch.stream.stamp(update)) {
            Ok(()) => {
                watch.stream.sent();
                Ok(())
            }
            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => Err("busy".into()),
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                inner.watches.remove(id);
                Err("gone".into())
            }
        }
    }
    /// Hands the owning window's reply to the waiting request; another window's is ignored.
    fn deliver_reply(&self, window: &str, id: &str, response: Value) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if !inner.pending.get(id).is_some_and(|pending| pending.window == window) {
            return false;
        }
        let Some(pending) = inner.pending.remove(id) else {
            return false;
        };
        let command = pending.command_id.clone();
        let Err(response) = pending.reply.send(response) else {
            return true;
        };
        // Nobody waits for it any more. A receipt still settles the command, so a retry replays it
        // whatever mode the phone shows by then. Anything else leaves the outcome open.
        if let Some(command) = command {
            if let Ok(mut ledger) = self.ledger.lock() {
                let pinned = inner
                    .dispatched
                    .get(&command)
                    .is_some_and(|pin| pin == window);
                if is_late_receipt(&response) {
                    if pinned && ledger.status(&command) == "dispatched" {
                        ledger.complete(&command, &response["result"]);
                        inner.dispatched.remove(&command);
                    }
                } else if response["ok"] != true && !in_flight(&inner.pending, &command) {
                    // The window dropped its receipt: the next retry may go to it in any mode.
                    ledger.handed_failed(&command);
                }
            }
        }
        false
    }
    /// Whether this peer is a paired phone the desktop is currently answering.
    #[cfg(feature = "phone-pairing")]
    fn answers(&self, peer: &str, source: IpAddr) -> bool {
        self.policy.admits(source)
            && self.inner.lock().is_ok_and(|inner| {
                inner.config.enabled && inner.config.devices.iter().any(|d| d.fingerprint == peer)
            })
    }
    fn keeps_owner(&self, other_workspace_windows: usize) -> bool {
        let on = self.inner.lock().is_ok_and(|inner| inner.config.enabled);
        host_exec::keep_as_owner(PHONE_PAIRING_ENABLED && on, other_workspace_windows)
    }
}
/// The owning window's next update for a watch. "busy" means the phone has not
/// taken the last ones yet: keep the baseline and send again later.
#[tauri::command]
pub fn mobile_push(
    window: WebviewWindow,
    host: State<'_, MobileHost>,
    id: String,
    update: Value,
) -> Result<(), String> {
    host.push(window.label(), &id, &update)
}
/// A phone starts watching a conversation. The owning window sends its state,
/// then every change, through `mobile_push` until the phone or window goes.
#[cfg(feature = "phone-pairing")]
fn watch(
    app: &AppHandle,
    host: &MobileHost,
    peer: &str,
    source: IpAddr,
    request: Value,
    sink: ante_desktop_mobile_link::WatchSink,
) -> Result<(), String> {
    compat::check_version(&request["version"], VERSION)?;
    if request["method"] != "conversation.watch" {
        return Err("Unsupported mobile operation".into());
    }
    let conversation = request["params"]["conversationId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 256)
        .ok_or("Missing workspace item")?
        .to_string();
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Mobile service unavailable")?;
    if !inner.config.enabled || !host.policy.admits(source) {
        return Err("Mobile access disabled".into());
    }
    if !inner
        .config
        .devices
        .iter()
        .any(|device| device.fingerprint == peer)
    {
        return Err("Device revoked or not paired".into());
    }
    inner.watches.retain(|_, watch| !watch.sink.is_closed());
    if inner
        .watches
        .values()
        .filter(|watch| watch.peer == peer)
        .count()
        >= 4
    {
        return Err("Desktop is busy; try again".into());
    }
    // An Ante's conversation, watched or not, is Tailscale-only (and the chief's needs the opt-in).
    {
        let mut store = host.operator.lock().map_err(|_| "Mobile service unavailable")?;
        operator::gate_ante(
            &mut store,
            &inner.catalogs,
            SourceKind::of(source),
            inner.config.operator_link,
            "conversation.watch",
            &json!({"conversationId":conversation}),
            operator::now_ms(),
        )?;
    }
    merged_catalog(app, &mut inner);
    if inner.catalogs.is_empty() {
        return Err(lifecycle::NO_WINDOW.into());
    }
    let window = pick_owner(&inner.catalogs, "conversation.watch", &conversation)
        .ok_or("This workspace item is no longer available")?;
    let window = settle_owner(
        &inner,
        window,
        "conversation.watch",
        &conversation,
        None,
        |_| true,
        operator::now_ms(),
    )?;
    let id = uuid::Uuid::new_v4().to_string();
    app.emit_to(
        window.as_str(),
        "ante-mobile-watch",
        json!({
            "id": id,
            "conversationId": conversation,
            "action": "start",
            // Where the phone wants the watch to open: its latest turns, or on
            // from the first turn it already has.
            "tail": request["params"]["tail"].as_u64(),
            "from": request["params"]["from"].as_str().filter(|from| from.len() <= 256),
            // Opt in: older phones continue receiving complete changed turns.
            "incremental": request["params"]["incremental"] == true,
        }),
    )
    .map_err(|_| "Desktop window is unavailable")?;
    inner.watches.insert(
        id.clone(),
        Watcher {
            window: window.clone(),
            peer: peer.into(),
            source,
            conversation: conversation.clone(),
            sink: sink.clone(),
            stream: host_exec::Stream::default(),
        },
    );
    drop(inner);
    // End the watch with the phone or the window, whichever goes first.
    let host = host.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = sink.closed() => break,
                _ = tokio::time::sleep(Duration::from_secs(5)) => {
                    let watching = host.inner.lock().is_ok_and(|inner| inner.watches.contains_key(&id));
                    if !watching || app.get_webview_window(&window).is_none() {
                        break;
                    }
                }
            }
        }
        if let Ok(mut inner) = host.inner.lock() {
            inner.watches.remove(&id);
        }
        let _ = app.emit_to(
            window.as_str(),
            "ante-mobile-watch",
            json!({"id":id,"action":"stop"}),
        );
    });
    Ok(())
}
fn merged_catalog(app: &AppHandle, inner: &mut Inner) -> Value {
    compat::without_turn_devices(catalog_with_devices(app, inner))
}

/// With the phone that started each running turn, which is not for a phone to see.
fn catalog_with_devices(app: &AppHandle, inner: &mut Inner) -> Value {
    inner
        .catalogs
        .retain(|window, _| app.get_webview_window(window).is_some());
    let mut result = json!({"projects":[],(crate::desktop_compatibility::AGENTS):[],"sessions":[]});
    for field in ["projects", crate::desktop_compatibility::AGENTS, "sessions"] {
        let mut items = HashMap::new();
        for catalog in inner.catalogs.values() {
            for item in catalog[field].as_array().into_iter().flatten() {
                if let Some(id) = item["id"].as_str() {
                    let rank = |value: &Value| {
                        (
                            value["busy"] == true,
                            value["live"] == true,
                            value["updatedAt"].as_u64(),
                        )
                    };
                    if items
                        .get(id)
                        .is_none_or(|previous| rank(item) > rank(previous))
                    {
                        items.insert(id.to_owned(), item.clone());
                    }
                }
            }
        }
        let mut items: Vec<_> = items.into_values().collect();
        items.sort_by(|a, b| {
            if field == "sessions" {
                return b["updatedAt"].as_u64().cmp(&a["updatedAt"].as_u64());
            }
            a["name"]
                .as_str()
                .unwrap_or("")
                .cmp(b["name"].as_str().unwrap_or(""))
        });
        result[field] = json!(items);
    }
    // The running desktop version, for the phone's What's new. A short version string only.
    if let Some(version) = inner.catalogs.values().find_map(|c| {
        c["desktopVersion"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 32 && v.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '+')))
            .map(str::to_owned)
    }) {
        result["desktopVersion"] = json!(version);
    }
    result
}
/// How many of a project's sessions the workspace poll carries; the sessions
/// sheet pages through the rest with `sessions.list`.
const RECENT_SESSIONS: usize = 20;
const SESSION_PAGE_MAX: usize = 100;

/// The workspace poll's sessions: each project's most recent, every busy one,
/// and every Ante's. `sessions` is newest first, as `merged_catalog` sorts it.
fn recent_sessions(sessions: &Value) -> Vec<Value> {
    let mut per_project: HashMap<&str, usize> = HashMap::new();
    sessions
        .as_array()
        .into_iter()
        .flatten()
        .filter(|session| {
            let count = per_project
                .entry(session["projectId"].as_str().unwrap_or(""))
                .or_default();
            *count += 1;
            *count <= RECENT_SESSIONS || session["busy"] == true || session[crate::desktop_compatibility::PHONE_ID].is_string()
        })
        .cloned()
        .collect()
}

/// One page of a project's sessions, newest first, optionally matching a query
/// against title, model and branch.
fn session_page(sessions: &Value, params: &Value) -> Value {
    let project = params["projectId"].as_str().unwrap_or("");
    let query = params["query"].as_str().unwrap_or("").trim().to_lowercase();
    let offset = params["offset"].as_u64().unwrap_or(0) as usize;
    let limit = (params["limit"].as_u64().unwrap_or(30) as usize).clamp(1, SESSION_PAGE_MAX);
    // The Sessions screen's filters: active since a time, and providers left out.
    let since = params["since"].as_f64().unwrap_or(0.0);
    let hidden: Vec<&str> = params["hiddenHarnesses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let matches: Vec<&Value> = sessions
        .as_array()
        .into_iter()
        .flatten()
        .filter(|session| session["projectId"] == project)
        .filter(|session| since <= 0.0 || session["updatedAt"].as_f64().unwrap_or(0.0) >= since)
        .filter(|session| {
            !session["harness"]
                .as_str()
                .is_some_and(|harness| hidden.contains(&harness))
        })
        .filter(|session| {
            query.is_empty()
                || ["title", "model", "branch"].iter().any(|field| {
                    session[*field]
                        .as_str()
                        .is_some_and(|value| value.to_lowercase().contains(&query))
                })
        })
        .collect();
    let page: Vec<&Value> = matches.iter().skip(offset).take(limit).copied().collect();
    json!({
        "sessions": page,
        "hasMore": offset + page.len() < matches.len(),
    })
}

fn pick_owner(catalogs: &HashMap<String, Value>, method: &str, entity: &str) -> Option<String> {
    catalogs
        .iter()
        .filter_map(|(window, catalog)| {
            let (field, id) = if method == "session.start" || method == "project.changes" {
                ("projects", entity)
            } else if let Some(ante) = entity.strip_prefix(crate::desktop_compatibility::PHONE_PREFIX) {
                (crate::desktop_compatibility::AGENTS, ante)
            } else {
                ("sessions", entity)
            };
            catalog[field]
                .as_array()?
                .iter()
                .find(|item| item["id"] == id)
                .map(|item| {
                    let rank = if item["busy"] == true {
                        3
                    } else if item["live"] == true {
                        2
                    } else {
                        1
                    };
                    (window, rank)
                })
        })
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(a.0)))
        .map(|(window, _)| window.clone())
}
fn session_id(command_id: &str) -> String {
    let digest = Sha256::digest(format!("{}{command_id}", crate::desktop_storage::MOBILE_SESSION_PREFIX));
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    // UUID version 8 reserves the custom data format used here.
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}
fn enroll(
    host: &MobileHost,
    inner: &mut Inner,
    peer: &str,
    params: &Value,
) -> Result<Value, String> {
    let invitation = inner
        .invitations
        .get(peer)
        .ok_or("Invitation already used or revoked")?;
    if invitation.expires <= now() {
        return Err("Invitation expired".into());
    }
    let certificate = params["certificate"]
        .as_str()
        .ok_or("Missing device identity")?;
    let proof = params["proof"].as_str().ok_or("Missing device proof")?;
    let fingerprint = ante_desktop_mobile_link::verify_proof(certificate, peer, proof)?;
    let name = params["name"]
        .as_str()
        .unwrap_or("Phone")
        .trim()
        .chars()
        .take(80)
        .collect::<String>();
    let id = uuid::Uuid::new_v4().to_string();
    let mut config = inner.config.clone();
    let (replaced, kept): (Vec<_>, Vec<_>) =
        config.devices.into_iter().partition(|device| device.fingerprint == fingerprint);
    config.devices = kept;
    config.devices.push(Device {
        id: id.clone(),
        name,
        fingerprint: fingerprint.clone(),
    });
    save(host, &config)?;
    inner.config = config;
    // Nothing can answer for the old record any more: end what waits on it now.
    for old in &replaced {
        revoke_requests(host, inner, &old.id);
        if let Ok(mut store) = host.operator.lock() {
            store.revoke_device(&old.id, operator::now_ms());
        }
    }
    inner.invitations.remove(peer);
    // Not `remove`: the enrolment reply is still going out on this connection.
    host.gate.forget(peer);
    host.gate.allow(fingerprint, None);
    Ok(
        json!({"deviceId":id,"name":crate::mobile_access::name(),"fingerprint":inner.identity.as_ref().unwrap().fingerprint()?,"addresses":addresses(inner)}),
    )
}
const DESKTOP_ONLY: &str = "Do this on the desktop";
const FULL_ACCESS: &str = "full-access";
const FULL_ACCESS_REFUSAL: &str = "This session has full access; steer it on the desktop";
const UNKNOWN_MODE_REFUSAL: &str = "This agent's access mode is not known yet; try again in a moment or use the desktop";
fn published_full_access(catalogs: &HashMap<String, Value>, id: &str) -> bool {
    catalogs.values().any(|catalog| {
        catalog["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| item["id"] == id && is_full_access(&item["runtimeMode"]))
    })
}
/// Harnesses that honour the runtime mode, so a phone turn's cap holds
/// (src/features/antes/model/turnOrigin.ts PHONE_SAFE_HARNESSES): fx, pi and omp ignore
/// the mode (they behave like full-access), and the others have no verified contract.
/// Pinned by a TS test.
const PHONE_SAFE_HARNESSES: [&str; 3] = ["claude", "codex", "ante"];
const UNSAFE_HARNESS_REFUSAL: &str = "This agent can only be used from the desktop";
fn phone_safe_harness(value: &Value) -> bool {
    value.as_str().is_some_and(|id| PHONE_SAFE_HARNESSES.contains(&id))
}
/// A named harness must be a safe one; an unnamed one is the project's default (or the session's).
fn harness_refused(value: &Value) -> bool {
    !value.is_null() && !phone_safe_harness(value)
}
/// Above what a phone-origin turn may run in: the cap is `auto` (owner decision), so
/// full-access and anything unknown or malformed.
fn exceeds_phone_mode(value: &Value) -> bool {
    !value.as_str().is_some_and(|mode| {
        matches!(mode.trim().to_ascii_lowercase().as_str(), "supervised" | "auto-accept-edits" | "auto")
    })
}
const ABOVE_CAP_REFUSAL: &str =
    "This session runs above what the phone may steer; answer it on the desktop";
const RAISE_REFUSAL: &str = "This session's access can only be raised on the desktop";
const BUSY_REFUSAL: &str = "This session is busy; change it on the desktop";
const REMOTE_REFUSAL: &str = "This remote session can only be used from the desktop";
/// The published state of the running turn (from its grant, never the transcript): `turnMode` is
/// the mode it actually runs in, `turnOrigin` whose it is, `busy` whether it runs, and `phoneCap`
/// the most a phone may run this session in (auto in a listed project; supervised for an Ante or
/// chief chat and outside the projects). A missing or malformed field fails closed.
fn is_busy(item: &Value) -> bool {
    item["busy"] != json!(false)
}
/// A mode's place in the ladder, after normalising; unknown modes have none.
fn mode_rank(value: &Value) -> Option<u8> {
    match value.as_str()?.trim().to_ascii_lowercase().as_str() {
        "supervised" => Some(0),
        "auto-accept-edits" => Some(1),
        "auto" => Some(2),
        "full-access" => Some(3),
        _ => None,
    }
}
/// Whether `mode` is above `cap`. An unknown mode, a missing cap, or a cap above what a phone
/// may use counts as above (fail closed).
fn above_cap(mode: &Value, cap: &Value) -> bool {
    match (mode_rank(mode), mode_rank(cap)) {
        // A cap above `auto` (full-access) is not one a phone has.
        (Some(mode), Some(cap)) if cap <= 2 => mode > cap,
        _ => true,
    }
}
/// Sending into a running turn above the session's `phoneCap` is refused (the chief's chat at
/// auto, a session outside the listed projects, full access); an idle session starts its own
/// clamped turn.
fn send_above_cap(item: &Value) -> bool {
    is_busy(item) && above_cap(&item["turnMode"], &item["phoneCap"])
}
/// Answering a question decides what a running turn does next: refused for a turn above the
/// session's `phoneCap`, and for a turn the phone does not own (`turnOrigin` must be phone).
fn answer_above_cap(item: &Value) -> bool {
    above_cap(&item["turnMode"], &item["phoneCap"]) || item["turnOrigin"] != "phone"
}
/// A configure that raises the standing mode above `phoneCap` (lowering or keeping is fine).
fn configure_raises_above_cap(requested: &Value, item: &Value) -> bool {
    !requested.is_null() && above_cap(requested, &item["runtimeMode"]) && above_cap(requested, &item["phoneCap"])
}
fn is_full_access(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|mode| mode.trim().eq_ignore_ascii_case(FULL_ACCESS))
}
/// The mode the phone showed when a message was sent, as the window gets it. The window runs the turn no higher
/// (`turnOrigin.ts`). A value that is no phone mode counts as supervised; a missing one is an older phone.
fn settle_shown_mode(method: &str, params: &mut Value) {
    let known = |mode: &Value| matches!(mode.as_str(), Some("supervised" | "auto-accept-edits" | "auto"));
    if method == "conversation.send" && params.get("shownMode").is_some_and(|mode| !known(mode)) {
        params["shownMode"] = json!("supervised");
    }
}
/// Limits no scope lifts (MOBILE_PLAN 2.4). The per-device full-access switch
/// belongs to a later step and counts as off. Runs before routing to a window;
/// a refusal is an ordinary error reply.
fn hard_limits(method: &str, params: &Value, catalogs: &HashMap<String, Value>) -> Result<(), String> {
    match method {
        "session.start" | "session.configure" if harness_refused(&params["harness"]) => {
            Err(UNSAFE_HARNESS_REFUSAL.into())
        }
        // No harness named: the project's default applies.
        "session.start"
            if params["harness"].is_null()
                && catalogs.values().any(|catalog| {
                    catalog["projects"].as_array().into_iter().flatten().any(|item| {
                        item["id"] == params["projectId"] && harness_refused(&item["defaultHarness"])
                    })
                }) =>
        {
            Err(UNSAFE_HARNESS_REFUSAL.into())
        }
        // A worktree is created on disk: the desktop's alone, as `worktrees.create` is for an app action.
        "session.start" if params["workspaceMode"] == "worktree" => Err(DESKTOP_ONLY.into()),
        "session.start" | "session.configure" if is_full_access(&params["runtimeMode"]) => {
            Err("Full access can only be set on the desktop".into())
        }
        // A phone may choose up to `auto`; full access (and anything unknown) stays on the desktop.
        "session.start" | "session.configure"
            if !params["runtimeMode"].is_null()
                && exceeds_phone_mode(&params["runtimeMode"]) =>
        {
            Err("This permission mode can only be set on the desktop".into())
        }
        // A remote (SSH) project takes no phone input: its turns carry no origin.
        "session.start"
            if catalogs.values().any(|catalog| {
                catalog["projects"].as_array().into_iter().flatten().any(|item| {
                    item["id"] == params["projectId"] && item["remote"] == json!(true)
                })
            }) =>
        {
            Err(REMOTE_REFUSAL.into())
        }
        // The id is derived from the phone's request id, so a replayed request
        // names a session that may already exist; never one published as full access.
        "session.start" if params["sessionId"].as_str().is_some_and(|id| published_full_access(catalogs, id)) => {
            Err(FULL_ACCESS_REFUSAL.into())
        }
        "conversation.send"
        | "session.resumeUsage"
        | "session.resumeUsageAtReset"
        | "session.answerQuestion"
        | "session.keepQuestionOpen"
        | "session.configure"
        | "session.cancel"
        | "session.rename"
        | "session.archive" => {
            let question = matches!(method, "session.answerQuestion" | "session.keepQuestionOpen");
            let configure = method == "session.configure";
            // cancel, rename and archive change no turn's authority: only the remote refusal applies.
            let steering = !matches!(method, "session.cancel" | "session.rename" | "session.archive");
            let conversation = params["conversationId"].as_str().unwrap_or("");
            let mut ids = vec![conversation.to_owned()];
            let mut items: Vec<&Value> = Vec::new();
            // An Ante's conversation runs in a session the Ante names. The catalog
            // publishes that session's mode on the Ante item (antes are not in
            // `sessions`), so an Ante whose mode is unknown is refused: fail closed.
            if let Some(ante) = conversation.strip_prefix(crate::desktop_compatibility::PHONE_PREFIX) {
                let mut known = false;
                for catalog in catalogs.values() {
                    for item in catalog[crate::desktop_compatibility::AGENTS].as_array().into_iter().flatten() {
                        if item["id"] == ante {
                            if steering && item["runtimeMode"].as_str().is_none_or(|mode| mode.trim().is_empty()) {
                                return Err(UNKNOWN_MODE_REFUSAL.into());
                            }
                            known = true;
                            items.push(item);
                            if let Some(id) = item["sessionId"].as_str() {
                                ids.push(id.to_owned());
                            }
                        }
                    }
                }
                if !known {
                    return Err(UNKNOWN_MODE_REFUSAL.into());
                }
            }
            // A plain session id absent from every catalog passes this check, but
            // `pick_owner` then refuses it (no window owns it), so it never reaches
            // a window; a session the phone just started is routable once published.
            // Any window publishing it as refused is enough to refuse.
            for catalog in catalogs.values() {
                for item in catalog["sessions"].as_array().into_iter().flatten() {
                    if ids.iter().any(|id| item["id"] == id.as_str()) {
                        items.push(item);
                    }
                }
            }
            for item in items {
                if item["remote"] == json!(true) {
                    return Err(REMOTE_REFUSAL.into());
                }
                if !steering {
                    continue;
                }
                if is_full_access(&item["runtimeMode"]) {
                    return Err(FULL_ACCESS_REFUSAL.into());
                }
                if harness_refused(&item["harness"]) {
                    return Err(UNSAFE_HARNESS_REFUSAL.into());
                }
                // A phone reconfigures only an idle session: the running turn keeps the mode and
                // harness it began with, and a change under it would hide what it is running as.
                if configure && is_busy(item) {
                    return Err(BUSY_REFUSAL.into());
                }
                if question && answer_above_cap(item) {
                    return Err(ABOVE_CAP_REFUSAL.into());
                }
                if configure && configure_raises_above_cap(&params["runtimeMode"], item) {
                    return Err(RAISE_REFUSAL.into());
                }
                if !question && !configure && send_above_cap(item) {
                    return Err(ABOVE_CAP_REFUSAL.into());
                }
            }
            Ok(())
        }
        // A remote (SSH) project takes no phone git action either.
        "project.gitAction"
            if catalogs.values().any(|catalog| {
                catalog["projects"].as_array().into_iter().flatten().any(|item| {
                    item["id"] == params["projectId"] && item["remote"] == json!(true)
                })
            }) =>
        {
            Err(REMOTE_REFUSAL.into())
        }
        "project.gitAction" => {
            let flagged = |key: &str| !matches!(params[key], Value::Null | Value::Bool(false));
            match params["action"].as_str() {
                Some("stage" | "unstage" | "stageAll" | "unstageAll") => Ok(()),
                // It would hand the changes to an agent outside the phone sandbox.
                Some("generate") => Err("Type the commit message here, or generate one on the desktop".into()),
                Some("commit") if !flagged("push") && !flagged("createPr") => Ok(()),
                _ => Err(DESKTOP_ONLY.into()),
            }
        }
        "session.delete" => Err(DESKTOP_ONLY.into()),
        _ => Ok(()),
    }
}
/// Every method `handle` forwards to a desktop window. Anything else (besides the methods `handle` answers
/// itself and `operator::METHODS`) is refused as unsupported. The METHOD_POLICY table in the tests must
/// name every entry, so a new method cannot be added without a policy decision.
/// What a phone on the LAN (not Tailscale) may call: pair, watch, stop, and use ordinary
/// project sessions, under the same clamps as over Tailscale (owner decision, G1). The chief,
/// the Antes (their conversations, and sessions they started), the operator RPCs and approvals
/// stay Tailscale-only (`operator::gate_ante`, `operator::call`). Project git actions, rename and
/// archive also need Tailscale. A method not listed here is refused from LAN with
/// `requires Tailscale`; the METHOD_POLICY table in the tests pins this list method by method.
pub(crate) const LAN_METHODS: &[&str] = &[
    "device.enroll",
    "device.leave",
    "workspace.list",
    "sessions.list",
    "conversation.watch",
    "conversation.read",
    "conversation.older",
    "models.list",
    "accounts.usage",
    "project.changes",
    "project.worktrees",
    "project.files",
    "project.file",
    "project.search",
    "project.fileHighlight",
    "project.git",
    "session.start",
    "session.configure",
    "conversation.send",
    "session.answerQuestion",
    "session.keepQuestionOpen",
    "session.resumeUsage",
    "session.resumeUsageAtReset",
    "session.cancel",
];
/// Refuses a method that a LAN source may not call.
fn lan_gate(source: operator::SourceKind, method: &str) -> Result<(), String> {
    if source.is_tailscale() || LAN_METHODS.contains(&method) {
        Ok(())
    } else {
        Err(operator::REQUIRES_TAILSCALE.into())
    }
}
/// What a LAN phone is shown: no Antes, no chief, and none of the sessions an Ante runs in or started.
fn lan_view(catalog: &mut Value, catalogs: &HashMap<String, Value>) {
    catalog[crate::desktop_compatibility::AGENTS] = json!([]);
    catalog["chiefAnteId"] = Value::Null;
    if let Some(sessions) = catalog["sessions"].as_array() {
        let kept: Vec<Value> = sessions
            .iter()
            .filter(|item| !operator::targets_ante(&json!({"conversationId": item["id"]}), catalogs))
            .cloned()
            .collect();
        catalog["sessions"] = json!(kept);
    }
}
pub(crate) const ROUTED_METHODS: &[&str] = &[
    "conversation.read",
    "command.status",
    "conversation.older",
    "models.list",
    "accounts.usage",
    "session.configure",
    "project.changes",
    "project.worktrees",
    "project.files",
    "project.file",
    "project.search",
    "project.fileHighlight",
    "project.git",
    "project.gitAction",
    "session.start",
    "conversation.send",
    "session.answerQuestion",
    "session.keepQuestionOpen",
    "session.resumeUsage",
    "session.resumeUsageAtReset",
    "session.cancel",
    "session.rename",
    "session.delete",
    "session.archive",
];

/// Routed methods that change state: each is recorded in the command ledger so
/// a retry after a lost reply is deduplicated, not run twice.
pub(crate) const LEDGERED_METHODS: &[&str] = &[
    "session.start",
    "conversation.send",
    "session.configure",
    "session.answerQuestion",
    "session.keepQuestionOpen",
    "session.resumeUsage",
    "session.resumeUsageAtReset",
    "session.cancel",
    "session.rename",
    "session.delete",
    "session.archive",
    "project.gitAction",
];

/// The phone's request ID is one of these characters, at most 128 of them
/// (the phone's `makeCommandId` writes `[a-z0-9-]`). The command ID the host
/// builds from it, `{device id}:{request id}`, is therefore at most 36 + 1 + 128
/// characters of `[A-Za-z0-9_:-]`, which session persistence accepts as a
/// request ID (`isPersistableRequestId`). It is never used as a path.
fn command_id(device_id: &str, request_id: Option<&str>) -> Result<String, String> {
    let request_id = request_id
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .ok_or("Missing command ID")?;
    Ok(format!("{device_id}:{request_id}"))
}

/// The routed methods that can start or change a harness turn. Reads, watches, project browsing
/// and housekeeping (cancel, rename, delete, archive) are not in it.
pub(crate) const MUTATING_PHONE_METHODS: &[&str] = &[
    "session.start",
    "conversation.send",
    "session.configure",
    "session.answerQuestion",
    "session.keepQuestionOpen",
    "session.resumeUsage",
    "session.resumeUsageAtReset",
];

/// The protocol version this desktop speaks (the envelope's `version`).
pub(crate) fn protocol_version() -> u32 {
    VERSION
}
/// `handle_request`, remembering a failure as a structured record (a code, the stage it stopped
/// at, opaque ids; never the message) for the support bundle.
#[cfg(feature = "phone-pairing")]
async fn handle(
    app: &AppHandle,
    host: &MobileHost,
    peer: &str,
    source: IpAddr,
    connection_id: usize,
    request: Value,
) -> Result<Value, String> {
    let method = request["method"].as_str().unwrap_or("").chars().take(48).collect::<String>();
    let request_id = request["id"].as_str().map(str::to_owned);
    let result = handle_request(app, host, peer, source, connection_id, request).await;
    if let Err(message) = &result {
        if let Ok(mut inner) = host.inner.lock() {
            let device = inner.config.devices.iter().find(|d| d.fingerprint == peer).map(|d| d.id.clone());
            let code = compat::error_code(split_error(message).2);
            let record = compat::ErrorRecord {
                at: operator::now_ms(),
                code,
                method,
                stage: compat::error_stage(code),
                command: device
                    .as_deref()
                    .zip(request_id.as_deref())
                    .map(|(d, r)| compat::opaque_id("command", &format!("{d}:{r}"))),
                device: device.map(|d| compat::opaque_id("device", &d)),
            };
            compat::push_error(&mut inner.errors, record);
        }
    }
    result
}
// A completed command proves submission, not permission to read its receipt now.
#[cfg(feature = "phone-pairing")]
fn authorize_verdict(
    host: &MobileHost,
    inner: &Inner,
    source: SourceKind,
    method: &str,
    params: &Value,
    verdict: ledger::Verdict,
) -> Result<ledger::Verdict, String> {
    let mut store = host.operator.lock().map_err(|_| "Mobile service unavailable")?;
    operator::gate_ante(
        &mut store,
        &inner.catalogs,
        source,
        inner.config.operator_link,
        method,
        params,
        operator::now_ms(),
    )
    // Only a new command can be refused with a code meaning nothing ran.
    .map_err(|e| match verdict {
        ledger::Verdict::Run => refusal("refused", e),
        _ => e,
    })?;
    Ok(verdict)
}
#[cfg(feature = "phone-pairing")]
async fn handle_request(
    app: &AppHandle,
    host: &MobileHost,
    peer: &str,
    source: IpAddr,
    connection_id: usize,
    request: Value,
) -> Result<Value, String> {
    // Refusals that mean "nothing ran" carry a code the phone may settle on (N1); every other
    // error (outcome unknown, still handling, a lock failure) carries none and keeps the phone's ID.
    compat::check_version(&request["version"], VERSION)
        .map_err(|e| version_refusal(request["method"].as_str(), e))?;
    let method = request["method"].as_str().ok_or_else(|| refusal("invalid", "Invalid mobile method"))?;
    let mut params = request["params"].clone();
    if !params.is_object() {
        return Err(refusal("invalid", "Invalid mobile parameters"));
    }
    // A refusal raised before the ledger lookup is coded only when the ledger cannot know this
    // command (M1): a retry of one that ran before a lost reply must never be told "not run".
    let early = |device: Option<&str>, code: &'static str, error: String| -> String {
        if !LEDGERED_METHODS.contains(&method) {
            return refusal(code, error);
        }
        let ledger = host.ledger.lock().ok();
        pre_ledger_refusal(ledger.as_deref(), device, request["id"].as_str(), code, error)
    };
    // A window getter is a blocking round trip to the main thread, and the synchronous mobile
    // commands take `inner` on the main thread. It MUST run before the lock: asking while holding
    // it left each side waiting for the other and froze the app (as in `preview::snapshot_with`).
    let visibility: HashMap<String, bool> = if method == "workspace.list" && host.answers(peer, source) {
        crate::window::workspace_windows(app)
            .iter()
            .filter_map(|window| Some((window.label().to_owned(), window.is_visible().ok()?)))
            .collect()
    } else {
        HashMap::new()
    };
    // For `command.status`: the command asked about (`{device}:{requestId}`) and its request ID.
    let mut status_of: Option<(String, String)> = None;
    // A retry of a send dispatched in this run, and the refusal it would get as new work.
    let send_retry: bool;
    let mut refused_send: Option<String> = None;
    let (receiver, command_id, ledgered) = {
        let mut inner = host
            .inner
            .lock()
            .map_err(|_| "Mobile service unavailable")?;
        if !inner.config.enabled || !host.policy.admits(source) {
            // Pairings are kept while access is off, so the device and its ledger are still known.
            let device = inner.config.devices.iter().find(|d| d.fingerprint == peer).map(|d| d.id.clone());
            return Err(early(device.as_deref(), "unavailable", "Mobile access disabled".into()));
        }
        let source = SourceKind::of(source);
        if method == "device.enroll" {
            let reply = enroll(host, &mut inner, peer, &params)?;
            // Pairing a known phone again may have ended approvals of its old record.
            let _ = app.emit("ante-operator-approvals-changed", json!({}));
            return Ok(reply);
        }
        let device = inner
            .config
            .devices
            .iter()
            .find(|device| device.fingerprint == peer)
            // No device: its commands cannot be looked up, so a ledgered method's refusal is uncoded.
            .ok_or_else(|| early(None, "unavailable", "Device revoked or not paired".into()))?
            .clone();
        if method == "device.leave" {
            let saved = drop_device(host, &mut inner, &device, Some(connection_id));
            revoke_effects(app, host, &mut inner, &device);
            return saved.map(|()| Value::Null);
        }
        if operator::is_operator_method(method) {
            let reply = {
                let mut store = host.operator.lock().map_err(|_| "Mobile service unavailable")?;
                operator::call_as(
                    &mut store,
                    &inner.catalogs,
                    source,
                    inner.config.operator_link,
                    method,
                    &params,
                    operator::now_ms(),
                    Some(&device.id),
                    request["id"].as_str(),
                )?
            };
            if let Some(approval) = &reply.decided {
                operator::announce_decision(app, approval);
            }
            return Ok(reply.result);
        }
        if let Err(error) = lan_gate(source, method) {
            host.operator
                .lock()
                .map_err(|_| "Mobile service unavailable")?
                .record(method, "refused", Some(operator::REQUIRES_TAILSCALE), operator::now_ms());
            return Err(early(Some(&device.id), "unavailable", error.into()));
        }
        if method == "workspace.list" {
            // The phone's description of itself (optional: an old phone sends none).
            if let Some(info) = compat::parse_client(&params, operator::now_ms()) {
                inner.clients.insert(device.id.clone(), info);
            }
            let mut catalog = catalog_with_devices(app, &mut inner);
            if !source.is_tailscale() {
                lan_view(&mut catalog, &inner.catalogs);
            }
            catalog["sessions"] = json!(recent_sessions(&catalog["sessions"]));
            catalog["addresses"] = json!(addresses(&inner));
            // Whether anything on the desktop can run phone work right now, and why not.
            let now = operator::now_ms();
            let windows: Vec<String> = inner.catalogs.keys().cloned().collect();
            lifecycle::annotate_projects(&mut catalog, &inner.catalogs, &inner.published, now);
            catalog["desktop"] = lifecycle::desktop_availability(&windows, &inner.published, now);
            // Which host runs this phone's work and whether a window is showing it.
            let (visible, hidden) = windows.iter().fold((0, 0), |(v, h), label| {
                match visibility.get(label) {
                    Some(true) => (v + 1, h),
                    Some(false) => (v, h + 1),
                    None => (v, h),
                }
            });
            catalog["host"] = host_exec::host_report(&name(), visible, hidden);
            let mut caps = capabilities(&inner.config);
            // Only over Tailscale: a LAN phone is not told about the chief at all.
            if source.is_tailscale() {
                caps.extend(operator::capabilities(
                    PHONE_PAIRING_ENABLED && inner.config.enabled,
                    inner.config.operator_link,
                    &inner.catalogs,
                ));
                for cap in operator::tool_approval_capabilities(
                    PHONE_PAIRING_ENABLED && inner.config.enabled,
                    inner.config.operator_link,
                ) {
                    if !caps.contains(&cap) {
                        caps.push(cap);
                    }
                }
            }
            // Who decides an approval its turn raises, said before the phone submits work.
            let link = if !source.is_tailscale() {
                compat::ApprovalLink::NeedsTailscale
            } else if !caps.contains(&"toolApprovals") {
                compat::ApprovalLink::NeedsOperatorLink
            } else {
                compat::ApprovalLink::Ok
            };
            compat::annotate_approval_routes(&mut catalog, link, &device.id);
            let mut catalog = compat::without_turn_devices(catalog);
            catalog["compat"] = compat::desktop_report();
            catalog["capabilities"] = json!(caps);
            return Ok(catalog);
        }
        if method == "sessions.list" {
            let mut catalog = merged_catalog(app, &mut inner);
            if !source.is_tailscale() {
                lan_view(&mut catalog, &inner.catalogs);
            }
            return Ok(session_page(&catalog["sessions"], &params));
        }
        // What became of a command the phone was told has an unknown outcome. Only this device's
        // own commands (the ID is scoped by the connection's device, not the body). Answered from
        // the ledger, and, when that cannot settle it, by asking the window that owns the
        // conversation whether a turn, queued message or session carries the command ID. A read:
        // nothing is recorded, marked or run.
        if method == "command.status" {
            let original = params["method"].as_str().unwrap_or("");
            if !LEDGERED_METHODS.contains(&original) {
                return Err("Unsupported command".into());
            }
            let request_id = params["requestId"].as_str().unwrap_or("").to_owned();
            let target = command_id(&device.id, Some(&request_id))?;
            let state = host.ledger.lock().map_err(|_| "Mobile service unavailable")?.status(&target);
            let busy = in_flight(&inner.pending, &target) && !reply_wait_over(&inner.pending, &target);
            // A `completed` ledger entry is only a receipt (the window accepted the submission):
            // the window is still asked whether the turn ran.
            let routed = status_params(original, &target, &params, &inner.catalogs);
            let Some(routed) = routed.filter(|_| !busy && !inner.catalogs.is_empty()) else {
                return Ok(ledger::reconcile_report(&request_id, state, busy, None));
            };
            params = routed;
            status_of = Some((target, request_id));
        }
        // A phone that has said it needs something this desktop lacks is refused before any work
        // is accepted (an old phone that said nothing is not).
        compat::check_work(MUTATING_PHONE_METHODS.contains(&method), inner.clients.get(&device.id))
            .map_err(|e| early(Some(&device.id), "refused", e))?;
        let command_id = command_id(&device.id, request["id"].as_str()).map_err(|e| refusal("invalid", e))?;
        // Never hand the same command to a window twice at once: a retry that
        // arrives while the first attempt is still with a window waits for it.
        // A send whose reply wait is over goes on, as if it had left `pending`.
        let late_send =
            method == "conversation.send" && reply_wait_over(&inner.pending, &command_id);
        if in_flight(&inner.pending, &command_id) && !late_send {
            return Err("The desktop is still handling this request. Wait for it to finish.".into());
        }
        // The phone's own input, before the host adds the session ID and origin.
        let digest = ledger::input_digest(method, &params);
        let ledgered = LEDGERED_METHODS.contains(&method);
        let verdict = if ledgered {
            let ledger = host.ledger.lock().map_err(|_| "Mobile service unavailable")?;
            ledger
                .check(&command_id, &digest)
                .map_err(|e| if e == ledger::ID_REUSED { refusal("invalid", e) } else { e })?
        } else {
            ledger::Verdict::Run
        };
        if method == "session.start" {
            params["sessionId"] = json!(session_id(&command_id));
        }
        let rerun = match authorize_verdict(host, &inner, source, method, &params, verdict)? {
            ledger::Verdict::Replay(result) => return Ok(with_ack(result, true, operator::now_ms())),
            ledger::Verdict::Rerun => true,
            ledger::Verdict::Run => false,
        };
        // A retry of a command dispatched in this run may already have run: from here on every
        // error it gets is "outcome unknown" (no code), never a refusal the phone settles on (M2).
        let refuse = |code: &'static str, error: String| if rerun { error } else { refusal(code, error) };
        send_retry = rerun && method == "conversation.send";
        let mut method = method;
        if let Err(error) = hard_limits(method, &params, &inner.catalogs) {
            // The session's mode may have changed after the window took the message. The message is
            // not handed over again: the same window is only asked whether it already has it.
            let Some(lookup) =
                refused_send_lookup(send_retry, &error, &command_id, &params, &inner.catalogs)
            else {
                return Err(refuse("invalid", error));
            };
            params = lookup;
            method = "command.status";
            refused_send = Some(error);
        } else if send_retry
            && host
                .ledger
                .lock()
                .is_ok_and(|ledger| ledger.handed_in_other_mode(&command_id, &sent_mode(&params)))
        {
            // The window got this message and has not reported a failure. Its receipt is tied to
            // the mode shown then, so a retry with another mode would be rejected as different input.
            // Only ask whether it has the message; without proof the outcome stays open.
            params = status_params(method, &command_id, &params, &inner.catalogs)
                .ok_or_else(|| lifecycle::STILL_WORKING.to_string())?;
            method = "command.status";
            refused_send = Some(lifecycle::STILL_WORKING.into());
        }
        settle_shown_mode(method, &mut params);
        // Every request through here is the phone's; Lane CHIEF's clamps read
        // this, and a phone cannot set it to anything else.
        params["origin"] = json!("phone");
        if !ROUTED_METHODS.contains(&method) {
            return Err(refuse("invalid", "Unsupported mobile operation".into()));
        }
        if inner
            .pending
            .values()
            .filter(|pending| !wait_over(pending))
            .count()
            >= 16
        {
            return Err(refuse("unavailable", "Desktop is busy; try again".into()));
        }
        let catalog = merged_catalog(app, &mut inner);
        // The model sheet asks about a conversation when it has one, else a
        // project, and goes to the window that owns whichever it named.
        let route = match method {
            "models.list" if params["conversationId"].is_string() => "conversation.read",
            "command.status" if params["projectId"].is_string() => "project.changes",
            "command.status" => "conversation.read",
            "models.list"
            | "accounts.usage"
            | "project.worktrees"
            | "project.files"
            | "project.file"
            | "project.search"
            | "project.fileHighlight"
            | "project.git"
            | "project.gitAction" => "project.changes",
            _ => method,
        };
        let entity = if route == "session.start" || route == "project.changes" {
            params["projectId"].as_str()
        } else {
            params["conversationId"].as_str()
        }
        .ok_or_else(|| refuse("invalid", "Missing workspace item".into()))?;
        if inner.catalogs.is_empty() {
            return Err(refuse("unavailable", lifecycle::NO_WINDOW.into()));
        }
        let owner = pick_owner(&inner.catalogs, route, entity)
            .ok_or_else(|| refuse("refused", "This workspace item is no longer available".into()))?;
        // Only a window that is answering, and a retry goes to the window the
        // first attempt went to, so two windows never both run the same command.
        let owner = settle_owner(
            &inner,
            owner,
            route,
            entity,
            rerun.then_some(command_id.as_str()),
            |window| app.get_webview_window(window).is_some(),
            operator::now_ms(),
        )
        // A retry's refusal is "outcome unknown" (its first attempt may have run): no code.
        .map_err(|e| refuse("unavailable", e))?;
        drop(catalog);
        // Rust's own record that a phone request reached this conversation: the spawn that
        // follows is sandboxed whatever the webview's cache says (S2).
        // Only a request that starts, steers, answers, resumes or configures a turn marks the
        // session: a phone that is just looking must not turn the desktop's own turns sandboxed (R7-F4).
        if MUTATING_PHONE_METHODS.contains(&method) {
            crate::phone_sandbox::mark_phone_request(&harness_session_ids(&inner.catalogs, &params));
        }
        // Persist acceptance before dispatch, so a restart can tell a request it
        // never started from one it may have.
        if ledgered && !rerun {
            let mut ledger = host.ledger.lock().map_err(|_| "Mobile service unavailable")?;
            // Room for this command's window pin comes from settled commands only: a pin whose
            // command is still open is what sends its retry back to the same window.
            if !make_pin_room(&mut inner.dispatched, &ledger, MAX_PINS) {
                return Err(refusal("unavailable", "Desktop is busy; try again"));
            }
            ledger.accept(&command_id, &digest, operator::now_ms() as i64).map_err(accept_refusal)?;
        }
        // Recorded as dispatched before the window can see it (and so before it can claim
        // it): a restart after this point answers "outcome unknown", never runs it again.
        if ledgered && !rerun {
            // A failed dispatch record leaves the entry `Accepted`: never handed to a window.
            host.ledger
                .lock()
                .map_err(|_| "Mobile service unavailable")?
                .dispatched(&command_id)
                .map_err(|e| refusal("not_run", e))?;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (send, receive) = oneshot::channel();
        inner.pending.insert(
            id.clone(),
            Pending {
                device_id: device.id.clone(),
                window: owner.clone(),
                reply: send,
                command_id: Some(command_id.clone()),
                acked: false,
                retry: rerun,
            },
        );
        if app
            .emit_to(
                owner.as_str(),
                "ante-mobile-request",
                json!({"id":id,"commandId":command_id,"method":method,"params":params}),
            )
            .is_err()
        {
            inner.pending.remove(&id);
            if ledgered {
                let mut ledger = host.ledger.lock().map_err(|_| "Mobile service unavailable")?;
                if rerun {
                    // The first attempt went to this window and may have run.
                    ledger.mark_unknown(&command_id);
                    return Err(lifecycle::UNKNOWN_CLOSED.into());
                }
                ledger.forget(&command_id);
            }
            return Err(refusal("unavailable", "Desktop window is unavailable"));
        }
        if ledgered {
            // Never evicted here: room was made (from settled pins only) before acceptance.
            inner.dispatched.insert(command_id.clone(), owner.clone());
            if method == "conversation.send" {
                if let Ok(mut ledger) = host.ledger.lock() {
                    ledger.handed_over(&command_id, sent_mode(&params), operator::now_ms());
                }
            }
        }
        ((id, receive), command_id, ledgered)
    };
    let (pending_id, mut reply) = receiver;
    // Bounded stages: the window must claim the request quickly (else it did
    // not run), then answer within the reply wait (else it may still finish).
    let response = match tokio::time::timeout(lifecycle::ACK_WAIT, &mut reply).await {
        Ok(answered) => Ok(answered),
        Err(_) => {
            // Decided under the lock `mobile_ack` takes: a claim either lands
            // first (keep waiting) or finds the request gone and the window
            // does not run it.
            //
            // The ledger entry is forgotten under the same `inner` lock (lock order inner, then
            // ledger, as in routing): a retry, which routes under `inner`, either comes before
            // (and waits in `in_flight`) or after, and then finds no entry and runs as new. It can
            // never be dispatched as a `Rerun` in between and then lose its record to this forget.
            let claimed = {
                let mut inner = host.inner.lock().unwrap();
                match inner.pending.get(&pending_id) {
                    Some(pending) if !pending.acked && !pending.retry => {
                        inner.pending.remove(&pending_id);
                        inner.dispatched.remove(&command_id);
                        if ledgered {
                            if let Ok(mut ledger) = host.ledger.lock() {
                                ledger.forget(&command_id);
                            }
                        }
                        false
                    }
                    _ => true,
                }
            };
            if !claimed {
                return Err(refusal("not_run", lifecycle::NOT_RUN_UNANSWERED));
            }
            tokio::time::timeout(lifecycle::REPLY_WAIT - lifecycle::ACK_WAIT, &mut reply).await
        }
    };
    let mut response = response;
    // Only a real hand-over of a send is kept for a late reply, never the read that asks about one.
    let handed_send = method == "conversation.send" && refused_send.is_none();
    // A claimed request with no reply stays dispatched: the window may still
    // finish it, and a retry goes back to it (it keeps a receipt). A failure the
    // host itself raised (`outcome`) has already settled the ledger. Settled under
    // one `inner` lock, as the timeout branch is, so a retry sees before or after.
    {
        let mut inner = host.inner.lock().unwrap();
        if response.is_err() {
            if let Some(answer) =
                end_reply_wait(&mut inner.pending, &pending_id, handed_send, &mut reply)
            {
                response = Ok(Ok(answer));
            }
        } else {
            inner.pending.remove(&pending_id);
        }
        let receipt = match (&response, &refused_send) {
            (Ok(Ok(answer)), Some(error)) => Some(receipt_reply(answer, error)),
            _ => None,
        };
        if let Some(receipt) = receipt {
            response = Ok(Ok(receipt));
        }
        if ledgered {
            if let Ok(mut ledger) = host.ledger.lock() {
                if let Ok(Ok(reply)) = &response {
                    if handed_send && reply["ok"] != true {
                        ledger.handed_failed(&command_id);
                    }
                    settle_reply(
                        &mut ledger,
                        &mut inner.dispatched,
                        &command_id,
                        send_retry,
                        reply,
                    );
                }
            }
        }
    }
    let response = response
        .map_err(|_| lifecycle::STILL_WORKING)?
        .map_err(|_| "Desktop window closed")?;
    if !host.gate.admits(peer) {
        return Err("Device revoked".into());
    }
    if let Some((target, request_id)) = status_of {
        // Read the ledger again: the answer reflects the moment after the window looked.
        let state = host.ledger.lock().map_err(|_| "Mobile service unavailable")?.status(&target);
        let busy = {
            let inner = host
                .inner
                .lock()
                .map_err(|_| "Mobile service unavailable")?;
            in_flight(&inner.pending, &target) && !reply_wait_over(&inner.pending, &target)
        };
        let evidence = (response["ok"] == true).then_some(&response["result"]);
        return Ok(ledger::reconcile_report(&request_id, state, busy, evidence));
    }
    if response["ok"] == true {
        Ok(with_ack(response["result"].clone(), ledgered, operator::now_ms()))
    } else {
        Err(reply_failure(send_retry, &response))
    }
}

/// What a window's reply does to the command's ledger entry.
fn settle_ledger(ledger: &mut ledger::Ledger, command_id: &str, reply: &Value) {
    match reply {
        // A host-raised outcome already settled the ledger.
        reply if reply["outcome"].is_string() => {}
        // RC2-F1c: the window failed after it submitted the work (persisting the session,
        // publishing the catalog). It may have run: never forgotten.
        reply if failed_after_submit(reply) => ledger.mark_unknown(command_id),
        // RC-F1: "still running" is not an outcome. Recording it as done would replay
        // `{pending: true}` to every later poll forever; left Dispatched (and pinned),
        // the poll reruns to the same window, whose job table answers it.
        reply if still_running(reply) => {}
        reply if reply["ok"] == true => ledger.complete(command_id, &reply["result"]),
        _ => ledger.forget(command_id),
    }
}
/// The read that asks a window whether it already has a message, for a send retry that the
/// session's current mode refuses. None: not such a retry, so the refusal stands as it is.
fn refused_send_lookup(
    send_retry: bool,
    error: &str,
    command_id: &str,
    params: &Value,
    catalogs: &HashMap<String, Value>,
) -> Option<Value> {
    if !send_retry || !matches!(error, FULL_ACCESS_REFUSAL | ABOVE_CAP_REFUSAL) {
        return None;
    }
    status_params("conversation.send", command_id, params, catalogs)
}
/// The answer to that read, as the reply to the send: a receipt only when the window has the
/// message as a turn or in its queue, else the refusal. A host-raised outcome stays as it is.
fn receipt_reply(reply: &Value, error: &str) -> Value {
    if reply["outcome"].is_string() {
        return reply.clone();
    }
    let evidence = &reply["result"];
    let held = reply["ok"] == true
        && evidence["checked"] == true
        && evidence["found"] == true
        && matches!(evidence["where"].as_str(), Some("turn" | "queued"));
    match evidence["sessionId"].as_str().filter(|_| held) {
        Some(id) => json!({"ok": true, "result": {"sessionId": id}}),
        None => json!({"ok": false, "error": error}),
    }
}
/// A plain failure: the window submitted nothing for this attempt.
fn failed_before_submit(reply: &Value) -> bool {
    reply["ok"] != true && !reply["outcome"].is_string() && !failed_after_submit(reply)
}
/// Settles the ledger entry and the window pin. A send retry's plain failure says nothing about
/// the first attempt, so both are kept. Other methods settle as before: a git poll's failure is
/// the job's own outcome.
fn settle_reply(
    ledger: &mut ledger::Ledger,
    pins: &mut HashMap<String, String>,
    command_id: &str,
    send_retry: bool,
    reply: &Value,
) {
    if send_retry && failed_before_submit(reply) {
        return;
    }
    settle_ledger(ledger, command_id, reply);
    if !still_running(reply) {
        pins.remove(command_id);
    }
}
/// `window_failure`, but a send retry's plain failure carries no code: the first attempt may have run.
fn reply_failure(send_retry: bool, response: &Value) -> String {
    if send_retry && failed_before_submit(response) {
        return response["error"]
            .as_str()
            .unwrap_or("Desktop request failed")
            .to_string();
    }
    window_failure(response)
}
/// A window's `ok:false` reply that came after it had submitted the work.
fn failed_after_submit(reply: &Value) -> bool {
    reply["ok"] != true && reply["afterSubmit"] == true
}
/// What the phone is told about a window's failed reply. A host-raised outcome is `notRun` (coded)
/// or `unknown` (not); a failure after the submit is "outcome unknown"; any other failure came
/// before the window submitted anything, and the ledger forgot the ID: `failed`.
fn window_failure(response: &Value) -> String {
    let error = response["error"].as_str().unwrap_or("Desktop request failed").to_string();
    match response["outcome"].as_str() {
        Some("notRun") => refusal("not_run", error),
        Some(_) => error,
        // The window's own message is kept: it is the only account of what failed (RC4-F1).
        None if failed_after_submit(response) => format!("{} (window said: {error})", lifecycle::UNKNOWN_AFTER_SUBMIT),
        None => refusal("failed", error),
    }
}
/// A refusal raised before the ledger lookup, for a ledgered method (M1). Coded only when the
/// ledger cannot know the command: a known, tombstoned or possibly-lost ID, an unknown device or
/// an unavailable ledger gets the message alone, so the phone keeps the ID for a later retry.
/// A malformed request ID names nothing the ledger could hold, so its refusal stays coded.
fn pre_ledger_refusal(
    ledger: Option<&ledger::Ledger>,
    device: Option<&str>,
    request_id: Option<&str>,
    code: &str,
    error: String,
) -> String {
    let (Some(ledger), Some(device)) = (ledger, device) else {
        return error;
    };
    match command_id(device, request_id) {
        Ok(command) if ledger.may_know(&command) => error,
        _ => refusal(code, error),
    }
}
/// A refused protocol version (L2). The device is not known yet, so the ledger cannot say whether
/// a ledgered command's ID ran before: that refusal is uncoded and the phone keeps the ID.
fn version_refusal(method: Option<&str>, error: String) -> String {
    match method {
        Some(method) if LEDGERED_METHODS.contains(&method) => error,
        _ => refusal("refused", error),
    }
}
/// `Ledger::accept`'s refusals: a full ledger is "not now"; a failed write or a missing record
/// means nothing was accepted; an expired or damaged ID is "outcome unknown" (no code).
fn accept_refusal(error: String) -> String {
    if error == ledger::SATURATED {
        refusal("unavailable", error)
    } else if error.starts_with("Outcome unknown") {
        error
    } else {
        refusal("not_run", error)
    }
}

/// The window-side `command.status` request: the sessions to look in and the entity that picks
/// the owning window. A `session.start` is checked by its project (the phone has no conversation
/// for it yet) and the session ID this gateway derives from the command ID; a send by its
/// conversation (never a body `sessionId`). None: nothing a window could be asked about.
fn status_params(original: &str, target: &str, params: &Value, catalogs: &HashMap<String, Value>) -> Option<Value> {
    let (sessions, field) = match original {
        "session.start" => (vec![session_id(target)], "projectId"),
        "conversation.send" => (
            harness_session_ids(catalogs, &json!({"conversationId": params["conversationId"]})),
            "conversationId",
        ),
        _ => return None,
    };
    let entity = params[field].as_str().filter(|_| !sessions.is_empty())?;
    let mut routed = json!({"target": target, "method": original, "sessionIds": sessions});
    routed[field] = json!(entity);
    Some(routed)
}
/// The window claimed this request and nobody waits for its reply any more.
fn wait_over(pending: &Pending) -> bool {
    pending.acked && pending.reply.is_closed()
}
/// Whether a window still has this command, with no phone request waiting for any of its replies.
fn reply_wait_over(pending: &HashMap<String, Pending>, command_id: &str) -> bool {
    in_flight(pending, command_id)
        && pending
            .values()
            .filter(|p| p.command_id.as_deref() == Some(command_id))
            .all(wait_over)
}
/// Ends a reply wait that ran out, under the `inner` lock. Returns a reply that landed just before
/// the lock was taken. A send the window claimed stays listed, so that its late reply can still
/// settle the ledger (`deliver_reply`); anything else is dropped and can no longer be claimed.
fn end_reply_wait(
    pending: &mut HashMap<String, Pending>,
    id: &str,
    handed_send: bool,
    reply: &mut oneshot::Receiver<Value>,
) -> Option<Value> {
    if let Ok(answer) = reply.try_recv() {
        pending.remove(id);
        return Some(answer);
    }
    if handed_send && pending.get(id).is_some_and(|p| p.acked) {
        // One per command: an earlier attempt shares the window's receipt with this one.
        let command = pending.get(id).and_then(|p| p.command_id.clone());
        pending.retain(|key, p| key.as_str() == id || !wait_over(p) || p.command_id != command);
        reply.close();
    } else {
        pending.remove(id);
    }
    None
}
/// How long after its hand-over a send is kept for a late reply. After that a retry still finds out
/// by asking the window.
const LATE_REPLY_MS: u64 = 10 * 60 * 1000;
/// Drops requests nobody waits for once a late reply is no longer expected, so a window that never
/// answers does not keep them. The ledger entry and the window pin stay: the outcome is still open.
fn drop_stale_waits(pending: &mut HashMap<String, Pending>, ledger: &ledger::Ledger, now: u64) {
    pending.retain(|_, p| {
        !wait_over(p)
            || p.command_id
                .as_deref()
                .and_then(|command| ledger.handed_at(command))
                .is_some_and(|at| now.saturating_sub(at) <= LATE_REPLY_MS)
    });
}
/// The mode a send goes to its window with (`settle_shown_mode`); null when the phone named none.
fn sent_mode(params: &Value) -> Value {
    let mut shown = json!({});
    if let Some(mode) = params.get("shownMode") {
        shown["shownMode"] = mode.clone();
    }
    settle_shown_mode("conversation.send", &mut shown);
    shown["shownMode"].clone()
}
/// Whether a reply nobody waited for proves that the window took the work: a success naming the
/// session. The answer to a `command.status` read (it has `checked`) is not a receipt.
fn is_late_receipt(reply: &Value) -> bool {
    reply["ok"] == true
        && !reply["outcome"].is_string()
        && !still_running(reply)
        && reply["result"]["checked"].is_null()
        && reply["result"]["sessionId"].is_string()
}
/// Whether a request with this command ID is already with a window.
fn in_flight(pending: &HashMap<String, Pending>, command_id: &str) -> bool {
    pending.values().any(|p| p.command_id.as_deref() == Some(command_id))
}
/// The window a request goes to: a retry goes where the first attempt went (if
/// that window is gone the first attempt's outcome is unknown, never re-run
/// elsewhere); a new request goes to the window `pick_owner` chose if it is
/// answering, else to an answering one that owns the item, else it is refused.
/// A successful reply that says the work is still running (a long git action answered
/// `{pending: true}`): not an outcome, so the ledger must not record it as done.
fn still_running(reply: &Value) -> bool {
    reply["ok"] == true && reply["result"]["pending"] == true
}

/// At most this many window pins (`Inner::dispatched`) are kept.
const MAX_PINS: usize = 512;

/// Makes room for one more window pin. Only pins of settled commands (the ledger no longer has
/// them accepted or dispatched) are dropped; a pin of an open command is never dropped, since it
/// is what sends that command's retry back to the window that may have run it. Returns false
/// when there is still no room: the new command is refused.
fn make_pin_room(pins: &mut HashMap<String, String>, ledger: &ledger::Ledger, cap: usize) -> bool {
    if pins.len() < cap {
        return true;
    }
    pins.retain(|command, _| matches!(ledger.status(command), "accepted" | "dispatched"));
    pins.len() < cap
}

fn settle_owner(
    inner: &Inner,
    picked: String,
    route: &str,
    entity: &str,
    retry_of: Option<&str>,
    exists: impl Fn(&str) -> bool,
    now: u64,
) -> Result<String, String> {
    if let Some(command) = retry_of {
        // A retry of a dispatched command goes only to the window the first attempt went to.
        // With no pin there is no telling which window that was: refuse, never pick another.
        return match inner.dispatched.get(command) {
            Some(pinned) if exists(pinned) => Ok(pinned.clone()),
            _ => Err(lifecycle::UNKNOWN_CLOSED.into()),
        };
    }
    if lifecycle::is_fresh(&inner.published, &picked, now) {
        return Ok(picked);
    }
    let answering: HashMap<String, Value> = inner
        .catalogs
        .iter()
        .filter(|(window, _)| lifecycle::is_fresh(&inner.published, window, now))
        .map(|(window, catalog)| (window.clone(), catalog.clone()))
        .collect();
    pick_owner(&answering, route, entity).ok_or_else(|| lifecycle::NOT_RESPONDING.into())
}
/// A state-changing request's reply says the host durably recorded it before it
/// ran. Older phones ignore the field.
fn with_ack(mut result: Value, ledgered: bool, at: u64) -> Value {
    if ledgered {
        if let Some(object) = result.as_object_mut() {
            object.entry("ack").or_insert(json!({"stage": "accepted", "durable": true, "at": at}));
        }
        host_exec::stamp_ack(&mut result);
    }
    result
}
/// Every id a harness session for this request may go by: the request's
/// `conversationId` and `sessionId`, and the `sessionId` of the catalog item
/// (an Ante's conversation) that `conversationId` names.
fn harness_session_ids(catalogs: &HashMap<String, Value>, params: &Value) -> Vec<String> {
    let mut ids: Vec<String> = ["conversationId", "sessionId"]
        .iter()
        .filter_map(|k| params[*k].as_str().map(str::to_string))
        .collect();
    if let Some(conversation) = params["conversationId"].as_str() {
        // Paired conversation IDs include a prefix. Catalog items use the bare ID.
        let ante = conversation.strip_prefix(crate::desktop_compatibility::PHONE_PREFIX).unwrap_or(conversation);
        for catalog in catalogs.values() {
            for (list, id) in [("sessions", conversation), (crate::desktop_compatibility::AGENTS, ante)] {
                for item in catalog[list].as_array().into_iter().flatten() {
                    if item["id"] == id {
                        if let Some(sid) = item["sessionId"].as_str() {
                            ids.push(sid.to_string());
                        }
                    }
                }
            }
        }
    }
    ids
}

#[cfg(any(feature = "phone-pairing", test))]
pub(super) fn router_config(host: &MobileHost) -> bool {
    let inner = host.inner.lock().unwrap();
    inner.config.enabled
        && inner.config.open_router
        && router_env_allowed()
        && inner.endpoint.is_some()
}
#[cfg(feature = "phone-pairing")]
pub(super) fn router_result(host: &MobileHost, address: Option<Address>, status: String) {
    let mut inner = host.inner.lock().unwrap();
    inner.router_address = address;
    inner.router_status = status;
}
#[cfg(feature = "phone-pairing")]
pub(super) fn router_claim(host: &MobileHost) -> bool {
    let mut inner = host.inner.lock().unwrap();
    if inner.router_started {
        false
    } else {
        inner.router_started = true;
        true
    }
}

#[cfg(test)]
mod tests {
    /// Spec 8.7: the phone gets no remote-browser, tunnel or host-approval method. It sees at most what the desktop
    /// chooses to show it (an entry in progress, a share live), read-only. Entering secrets, ending an entry,
    /// deciding a commit or a share, and creating a share are desktop-only.
    #[test]
    fn damaged_settings_are_kept_beside_and_turn_phone_access_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = config_path(dir.path());
        assert!(read_config(&path).1.is_none());
        write_config(&path, &Config { enabled: true, ..Config::default() }).unwrap();
        assert!(read_config(&path).0.enabled);
        std::fs::write(&path, b"{\"enabled\":tr").unwrap();
        let (config, problem) = read_config(&path);
        assert!(!config.enabled && config.sandbox_phone_turns && problem.unwrap().contains("paired again"));
        let names: Vec<String> =
            std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert!(names.len() == 1 && names[0].starts_with("mobile-access.damaged-"), "{names:?}");
        assert_eq!(std::fs::read(dir.path().join(&names[0])).unwrap(), b"{\"enabled\":tr");
        // The next start is an ordinary one.
        assert!(read_config(&path).1.is_none());
    }

    #[test]
    fn the_phone_reaches_no_remote_browser_tunnel_or_host_approval_method() {
        let remote = crate::remote::REMOTE_BROWSER_METHODS;
        assert!(remote.len() >= 16);
        for list in [super::LAN_METHODS, super::ROUTED_METHODS, &super::operator::METHODS] {
            for method in list {
                assert!(
                    !["browser.", "tunnel.", "hostApprovals."].iter().any(|prefix| method.starts_with(prefix)),
                    "{method}"
                );
                assert!(!remote.contains(method), "{method}");
            }
        }
    }

    #[test]
    fn enabling_is_refused_while_phone_pairing_is_hidden() {
        assert!(super::configure_allowed(false).is_ok());
        assert_eq!(super::configure_allowed(true).is_ok(), super::PHONE_PAIRING_ENABLED);
    }

    #[tokio::test]
    async fn phone_can_reuse_listener_port_immediately_after_disconnect() {
        use ante_desktop_mobile_link::{exchange, serve, server_endpoint};

        let (host, _, phone) = fixture();
        let desktop = host.inner.lock().unwrap().identity.clone().unwrap();
        host.gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint = server_endpoint(&desktop, host.gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = endpoint.local_addr().unwrap();
        let server = tokio::spawn(serve(
            endpoint.clone(),
            host.gate.clone(),
            |_, request| async move { Ok(request) },
            |_, _, _| async move { Ok(()) },
        ));
        let addresses = [Address { host: addr.ip().to_string(), port: addr.port() }];
        exchange(&phone, &desktop.fingerprint().unwrap(), &addresses, json!("ping")).await.unwrap();
        close_listener(endpoint).await;
        server.await.unwrap();
        server_endpoint(&desktop, host.gate, addr).unwrap();
    }

    #[cfg(not(feature = "phone-pairing"))]
    #[test]
    fn saved_pairing_does_not_activate_in_a_plain_build() {
        let (host, _, _) = fixture(); // saved access on, no listener
        host.inner.lock().unwrap().identity = None;
        assert!(configure_allowed(true).is_err());
        assert!(invite(&host).is_err());
        assert!(!router_config(&host));
        assert!(!host.keeps_owner(0));
        let inner = host.inner.lock().unwrap();
        assert!(inner.identity.is_none());
        assert!(inner.endpoint.is_none());
    }

    use super::*;
    #[test]
    fn phone_pairing_is_compiled_out_without_the_feature() {
        assert_eq!(PHONE_PAIRING_ENABLED, cfg!(feature = "phone-pairing"));
        #[cfg(not(feature = "phone-pairing"))]
        {
            const _: () = assert!(!PHONE_PAIRING_ENABLED);
            assert!(configure_allowed(true).is_err());
        }
    }
    #[test]
    fn router_mapping_is_off_by_default_and_needs_the_environment_variable() {
        assert!(!Config::default().open_router);
        let old: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(!old.open_router && !old.approvals && !old.push && !old.git_local && !old.keep_awake);
        assert!(old.devices.is_empty());
        assert!(!router_allowed_by(None));
        assert!(!router_allowed_by(Some("")));
        assert!(!router_allowed_by(Some("0")));
        assert!(!router_allowed_by(Some("true")));
        assert!(router_allowed_by(Some("1")));
    }
    #[test]
    fn a_config_file_cannot_turn_the_router_on_without_the_variable() {
        let (host, _, _) = fixture();
        host.inner.lock().unwrap().config.open_router = true;
        // Environment variables are process-global, so the variable itself is covered by
        // `router_allowed_by` above; here the stored flag alone must not start a mapping.
        assert!(!router_allowed_by(None));
        assert!(!router_config(&host), "no endpoint and no variable: no mapping");
    }
    fn catalog(runtime_mode: &str) -> HashMap<String, Value> {
        HashMap::from([(
            "main".to_string(),
            json!({"sessions":[
                       {"id":"s","runtimeMode":runtime_mode,"turnMode":runtime_mode,"turnOrigin":"phone","busy":false,"phoneCap":"auto"},
                       {"id":"t","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"phone","busy":false,"phoneCap":"auto"}],
                   (crate::desktop_compatibility::AGENTS):[{"id":"m","sessionId":"s"}],"projects":[{"id":"p"}]}),
        )])
    }
    #[test]
    fn full_access_cannot_be_set_from_a_phone() {
        let none = HashMap::new();
        for method in ["session.start", "session.configure"] {
            for mode in ["full-access", " Full-Access "] {
                let error = hard_limits(method, &json!({"runtimeMode":mode}), &none).unwrap_err();
                assert!(error.contains("desktop"), "{method} {mode}: {error}");
            }
            assert!(hard_limits(method, &json!({"runtimeMode":"supervised"}), &none).is_ok());
            assert!(hard_limits(method, &json!({}), &none).is_ok());
        }
    }
    /// Shaped as `mobileCatalog` (src/features/mobile/model/mobileWorkspace.ts)
    /// publishes it: Ante sessions are NOT in `sessions`; the Ante item carries
    /// `sessionId` and the session's `runtimeMode`.
    fn real_catalog(ante: Value) -> HashMap<String, Value> {
        HashMap::from([(
            "main".to_string(),
            json!({"projects":[{"id":"p"}],"sessions":[{"id":"t","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"phone","busy":false,"phoneCap":"auto"}],(crate::desktop_compatibility::AGENTS):[ante]}),
        )])
    }
    #[test]
    fn an_invitation_is_refused_before_the_identity_is_touched() {
        let (host, _, _) = fixture();
        host.inner.lock().unwrap().identity = None;
        // Pairing is off and there is no endpoint: no keychain read or write.
        assert_eq!(invite(&host).unwrap_err(), "Enable mobile access first");
        assert!(host.inner.lock().unwrap().identity.is_none());
    }
    #[cfg(feature = "phone-pairing")]
    #[tokio::test]
    async fn phone_invite_targets_ante_mobile_and_replaces_the_previous_code() {
        let (host, old, _) = fixture();
        let desktop = host.inner.lock().unwrap().identity.clone().unwrap();
        let endpoint = ante_desktop_mobile_link::server_endpoint(&desktop, host.gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        host.inner.lock().unwrap().endpoint = Some(endpoint);
        let result = invite(&host).unwrap();
        let code = result["url"].as_str().unwrap().strip_prefix("ante-mobile://pair?i=").unwrap();
        assert!(!code.contains('='));
        let payload: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(code).unwrap()).unwrap();
        assert_eq!(payload["version"], 1);
        assert_eq!(payload["expires"], result["expires"]);
        assert_eq!(payload["fingerprint"], desktop.fingerprint().unwrap());
        // Beside the link, not in it: a swapped link cannot bring its own matching words.
        assert_eq!(result["phrase"], ante_desktop_mobile_link::phrase(&desktop.certificate_der().unwrap()));
        assert!(payload.get("phrase").is_none());
        let inner = host.inner.lock().unwrap();
        assert_eq!(inner.invitations.len(), 1);
        assert!(!inner.invitations.contains_key(&old.fingerprint().unwrap()));
    }
    #[test]
    fn an_ante_in_full_access_is_refused_and_an_unknown_mode_fails_closed() {
        let send = json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID});
        let full = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"full-access"}));
        assert!(hard_limits("conversation.send", &send, &full).unwrap_err().contains("full access"));
        // An Ante's session is created in `auto`, which is within the phone's cap: the phone may message it.
        let safe = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"auto","turnMode":"auto","turnOrigin":"phone","busy":false,"phoneCap":"auto"}));
        assert!(hard_limits("conversation.send", &send, &safe).is_ok());
        // The shape the catalog had before it published the mode: refuse.
        let no_mode = real_catalog(json!({"id":"m","sessionId":"ms"}));
        assert!(hard_limits("conversation.send", &send, &no_mode).unwrap_err().contains("not known"));
        // An Ante the catalog does not list, or no catalog at all.
        let other = real_catalog(json!({"id":"x","runtimeMode":"auto"}));
        assert!(hard_limits("conversation.send", &send, &other).is_err());
        assert!(hard_limits("conversation.send", &send, &HashMap::new()).is_err());
        // A plain id no catalog lists (a session the phone just started) still works.
        assert!(hard_limits("conversation.send", &json!({"conversationId":"fresh"}), &safe).is_ok());
    }
    #[test]
    fn answering_a_question_follows_the_send_limits_and_the_phone_cap() {
        for method in ["session.answerQuestion", "session.keepQuestionOpen", "session.resumeUsage", "session.resumeUsageAtReset"] {
            let params = json!({"conversationId":"s"});
            // Full access: never, whoever started the turn.
            assert!(hard_limits(method, &params, &catalog("full-access")).unwrap_err().contains("full access"), "{method}");
            assert!(hard_limits(method, &params, &catalog("supervised")).is_ok(), "{method}");
        }
        // The published turn: `turnMode` is the mode the running turn actually runs in (its grant),
        // not the session's current setting; `turnOrigin` whose turn it is.
        let item = |mode: &str, turn_mode: Option<&str>, origin: Option<&str>| {
            let mut session = json!({"id":"s","runtimeMode":mode,"busy":true,"phoneCap":"auto"});
            if let Some(turn_mode) = turn_mode {
                session["turnMode"] = json!(turn_mode);
            }
            if let Some(origin) = origin {
                session["turnOrigin"] = json!(origin);
            }
            HashMap::from([("main".to_string(), json!({"projects":[],"sessions":[session],(crate::desktop_compatibility::AGENTS):[]}))])
        };
        let params = json!({"conversationId":"s"});
        for method in ["session.answerQuestion", "session.keepQuestionOpen"] {
            // A turn the phone does not own, or whose origin is not published: refused at any mode.
            assert!(hard_limits(method, &params, &item("auto", Some("auto"), Some("desktop"))).unwrap_err().contains("above what the phone"), "{method}");
            assert!(hard_limits(method, &params, &item("supervised", Some("supervised"), Some("desktop"))).is_err(), "{method}");
            assert!(hard_limits(method, &params, &item("auto", Some("auto"), None)).is_err(), "{method}");
            // No published turn mode: refused.
            assert!(hard_limits(method, &params, &item("auto", None, Some("phone"))).is_err(), "{method}");
            // A phone turn at or below the cap: may answer.
            assert!(hard_limits(method, &params, &item("auto", Some("auto"), Some("phone"))).is_ok(), "{method}");
            assert!(hard_limits(method, &params, &item("supervised", Some("supervised"), Some("phone"))).is_ok(), "{method}");
            // The session was configured down after a full-access turn began: the turn's mode rules.
            assert!(hard_limits(method, &params, &item("auto", Some("full-access"), Some("phone"))).is_err(), "{method}");
        }
        // Sending into a running turn: refused above the cap by the turn's mode, whatever the session says now.
        assert!(hard_limits("conversation.send", &params, &item("auto", Some("full-access"), Some("phone"))).unwrap_err().contains("above what the phone"));
        assert!(hard_limits("conversation.send", &params, &item("auto", None, Some("phone"))).is_err());
        assert!(hard_limits("conversation.send", &params, &item("auto", Some("auto"), Some("desktop"))).is_ok());
        // An idle session starts its own turn (published busy false): not refused for a past turn's mode.
        let mut idle = item("auto", Some("full-access"), Some("desktop"));
        idle.get_mut("main").unwrap()["sessions"][0]["busy"] = json!(false);
        assert!(hard_limits("conversation.send", &params, &idle).is_ok());
        // An Ante's conversation: its mode and the turn's origin come from the ante item.
        let ante = |mode: &str, turn_mode: &str, origin: &str| {
            real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":mode,"turnMode":turn_mode,"turnOrigin":origin,"busy":true,"phoneCap":"supervised"}))
        };
        let send = json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID});
        assert!(hard_limits("session.answerQuestion", &send, &ante("auto", "auto", "desktop")).unwrap_err().contains("above what the phone"));
        assert!(hard_limits("session.answerQuestion", &send, &ante("supervised", "supervised", "phone")).is_ok());
        assert!(hard_limits("session.answerQuestion", &send, &ante("full-access", "full-access", "phone")).is_err());
        assert!(hard_limits("conversation.send", &send, &ante("auto", "full-access", "phone")).is_err());
    }
    #[test]
    fn the_chiefs_chat_at_auto_is_not_steered_into_or_answered_from_the_phone() {
        // Round 5 (Opus F2, Fable R4-F1): the chief's chat runs the desktop's turn at `auto` with cwd =
        // home. A fresh phone turn there would be supervised (`phoneCap`), so the phone may neither steer
        // into that turn nor answer its question, whoever started it.
        let chief = |busy: bool, turn_mode: &str, origin: &str, cap: Value| {
            let mut item = json!({"id":"m","sessionId":"ms","runtimeMode":"auto","turnMode":turn_mode,"turnOrigin":origin,"busy":busy});
            if !cap.is_null() {
                item["phoneCap"] = cap;
            }
            real_catalog(item)
        };
        let send = json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID});
        let busy_auto = chief(true, "auto", "desktop", json!("supervised"));
        assert!(hard_limits("conversation.send", &send, &busy_auto).unwrap_err().contains("above what the phone"));
        assert!(hard_limits("session.resumeUsage", &send, &busy_auto).is_err());
        for origin in ["desktop", "phone"] {
            let steered = chief(true, "auto", origin, json!("supervised"));
            for method in ["session.answerQuestion", "session.keepQuestionOpen"] {
                assert!(hard_limits(method, &send, &steered).unwrap_err().contains("above what the phone"), "{method} {origin}");
            }
        }
        // Idle: the phone's message starts its own supervised turn.
        assert!(hard_limits("conversation.send", &send, &chief(false, "auto", "desktop", json!("supervised"))).is_ok());
        // A supervised turn there is within the cap.
        assert!(hard_limits("conversation.send", &send, &chief(true, "supervised", "desktop", json!("supervised"))).is_ok());
        assert!(hard_limits("session.answerQuestion", &send, &chief(true, "supervised", "phone", json!("supervised"))).is_ok());
        // A missing, null, unknown or full-access cap fails closed.
        for cap in [json!(null), json!(""), json!("bogus"), json!("full-access"), json!(7)] {
            let item = chief(true, "supervised", "phone", cap.clone());
            assert!(hard_limits("conversation.send", &send, &item).is_err(), "{cap}");
            assert!(hard_limits("session.answerQuestion", &send, &item).is_err(), "{cap}");
        }
        // A listed project's session at auto, running a desktop auto turn: the phone may steer, and answer a phone turn.
        let listed = |origin: &str| {
            HashMap::from([(
                "main".to_string(),
                json!({"projects":[],(crate::desktop_compatibility::AGENTS):[],"sessions":[{"id":"s","runtimeMode":"auto","turnMode":"auto","turnOrigin":origin,"busy":true,"phoneCap":"auto"}]}),
            )])
        };
        let params = json!({"conversationId":"s"});
        assert!(hard_limits("conversation.send", &params, &listed("desktop")).is_ok());
        assert!(hard_limits("session.answerQuestion", &params, &listed("phone")).is_ok());
        assert!(hard_limits("session.answerQuestion", &params, &listed("desktop")).is_err());
    }
    #[test]
    fn a_configure_cannot_raise_a_sessions_mode_above_its_phone_cap() {
        let session = |mode: &str, cap: Value| {
            let mut item = json!({"id":"s","runtimeMode":mode,"turnMode":mode,"turnOrigin":"phone","busy":false});
            if !cap.is_null() {
                item["phoneCap"] = cap;
            }
            HashMap::from([("main".to_string(), json!({"projects":[],(crate::desktop_compatibility::AGENTS):[],"sessions":[item]}))])
        };
        let configure = |mode: &str| json!({"conversationId":"s","runtimeMode":mode});
        // Outside a listed project (cap supervised): raising is refused, keeping and lowering are not.
        let capped = session("supervised", json!("supervised"));
        assert!(hard_limits("session.configure", &configure("auto"), &capped).unwrap_err().contains("raised on the desktop"));
        assert!(hard_limits("session.configure", &configure("auto-accept-edits"), &capped).is_err());
        assert!(hard_limits("session.configure", &configure("supervised"), &capped).is_ok());
        assert!(hard_limits("session.configure", &configure("supervised"), &session("auto", json!("supervised"))).is_ok());
        // Not a raise: the session already runs at auto (the desktop set it); the phone may keep it.
        assert!(hard_limits("session.configure", &configure("auto"), &session("auto", json!("supervised"))).is_ok());
        // A listed project: up to auto.
        assert!(hard_limits("session.configure", &configure("auto"), &session("supervised", json!("auto"))).is_ok());
        // A missing cap fails closed for a raise; a configure that names no mode is unaffected.
        assert!(hard_limits("session.configure", &configure("auto"), &session("supervised", json!(null))).is_err());
        assert!(hard_limits("session.configure", &json!({"conversationId":"s","model":"x"}), &session("supervised", json!(null))).is_ok());
        // An Ante's conversation: its published cap is supervised.
        let chief = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"supervised","busy":false,"phoneCap":"supervised"}));
        assert!(hard_limits("session.configure", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID,"runtimeMode":"auto"}), &chief).is_err());
        assert!(hard_limits("session.configure", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID,"runtimeMode":"supervised"}), &chief).is_ok());
    }
    #[test]
    fn a_worktree_start_and_a_remote_projects_git_are_the_desktops() {
        let none = HashMap::new();
        for params in [json!({"projectId":"p","workspaceMode":"worktree"}), json!({"projectId":"p","workspaceMode":"worktree","runtimeMode":"supervised"})] {
            assert!(hard_limits("session.start", &params, &none).unwrap_err().contains("desktop"));
        }
        assert!(hard_limits("session.start", &json!({"projectId":"p","workspaceMode":"current"}), &none).is_ok());
        assert!(hard_limits("session.start", &json!({"projectId":"p"}), &none).is_ok());
        let remote = HashMap::from([("main".to_string(), json!({"projects":[{"id":"rp","remote":true}],"sessions":[],(crate::desktop_compatibility::AGENTS):[]}))]);
        assert!(hard_limits("project.gitAction", &json!({"projectId":"rp","action":"stage"}), &remote).unwrap_err().contains("remote"));
        assert!(hard_limits("project.gitAction", &json!({"projectId":"p","action":"stage"}), &remote).is_ok());
    }
    #[test]
    fn a_stored_session_in_a_remote_project_is_refused_before_the_web_runs_anything() {
        // `mobileSummary` publishes `remote` for sessions that are not open too, so rename (which the web ran
        // before its own remote check) and every other changing call stop here.
        let stored = HashMap::from([(
            "main".to_string(),
            json!({"projects":[{"id":"rp","remote":true}],(crate::desktop_compatibility::AGENTS):[],
                   "sessions":[{"id":"old","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"desktop","busy":false,"live":false,"phoneCap":"supervised","remote":true}]}),
        )]);
        for method in ["session.rename", "session.archive", "session.cancel", "conversation.send", "session.configure", "session.resumeUsage"] {
            let error = hard_limits(method, &json!({"conversationId":"old","title":"x"}), &stored).unwrap_err();
            assert!(error.contains("remote"), "{method}: {error}");
        }
        assert!(hard_limits("conversation.read", &json!({"conversationId":"old"}), &stored).is_ok());
    }
    #[test]
    fn configuring_is_refused_while_busy_full_access_or_remote() {
        let one = |extra: Value| {
            let mut session = json!({"id":"s","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"phone","busy":false,"phoneCap":"auto"});
            for (key, value) in extra.as_object().unwrap() {
                session[key] = value.clone();
            }
            HashMap::from([("main".to_string(), json!({"projects":[],"sessions":[session],(crate::desktop_compatibility::AGENTS):[]}))])
        };
        let params = json!({"conversationId":"s","runtimeMode":"auto"});
        let one = |extra: Value| {
            let mut catalogs = one(extra);
            catalogs.get_mut("main").unwrap()["sessions"][0]["phoneCap"] = json!("auto");
            catalogs
        };
        assert!(hard_limits("session.configure", &params, &one(json!({}))).is_ok());
        assert!(hard_limits("session.configure", &params, &one(json!({"busy":true}))).unwrap_err().contains("busy"));
        assert!(hard_limits("session.configure", &params, &one(json!({"busy":null}))).is_err());
        assert!(hard_limits("session.configure", &params, &one(json!({"runtimeMode":"full-access"}))).unwrap_err().contains("full access"));
        assert!(hard_limits("session.configure", &params, &one(json!({"remote":true}))).unwrap_err().contains("remote"));
        let ante = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"auto","busy":true}));
        assert!(hard_limits("session.configure", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID}), &ante).is_err());
    }
    #[test]
    fn every_phone_method_on_a_remote_session_or_project_is_refused() {
        let remote = HashMap::from([(
            "main".to_string(),
            json!({"projects":[{"id":"rp","remote":true},{"id":"p"}],
                   "sessions":[{"id":"r","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"phone","busy":false,"remote":true}],
                   (crate::desktop_compatibility::AGENTS):[]}),
        )]);
        for method in [
            "conversation.send", "session.resumeUsage", "session.resumeUsageAtReset", "session.answerQuestion",
            "session.keepQuestionOpen", "session.configure", "session.cancel", "session.rename", "session.archive",
        ] {
            let error = hard_limits(method, &json!({"conversationId":"r"}), &remote).unwrap_err();
            assert!(error.contains("remote"), "{method}: {error}");
        }
        assert!(hard_limits("session.start", &json!({"projectId":"rp"}), &remote).unwrap_err().contains("remote"));
        assert!(hard_limits("session.start", &json!({"projectId":"p"}), &remote).is_ok());
    }
    #[test]
    fn a_phone_may_only_use_harnesses_with_a_verified_permission_contract() {
        for harness in ["claude", "codex", "ante"] {
            assert!(hard_limits("session.start", &json!({"harness":harness,"projectId":"p"}), &HashMap::new()).is_ok(), "{harness}");
            assert!(hard_limits("session.configure", &json!({"harness":harness}), &HashMap::new()).is_ok(), "{harness}");
        }
        for harness in ["fx", "pi", "omp", "cursor", "grok", "hermes", "antigravity", "devin", "opencode", "nonsense"] {
            for method in ["session.start", "session.configure"] {
                let error = hard_limits(method, &json!({"harness":harness,"projectId":"p"}), &HashMap::new()).unwrap_err();
                assert!(error.contains("only be used from the desktop"), "{method} {harness}");
            }
        }
        // No harness named: the project's default decides.
        let projects = |harness: &str| {
            HashMap::from([("main".to_string(), json!({"projects":[{"id":"p","defaultHarness":harness}],"sessions":[],(crate::desktop_compatibility::AGENTS):[]}))])
        };
        assert!(hard_limits("session.start", &json!({"projectId":"p"}), &projects("fx")).is_err());
        assert!(hard_limits("session.start", &json!({"projectId":"p"}), &projects("claude")).is_ok());
        // Sending to, or answering in, a session on another harness.
        let sessions = |harness: &str| {
            HashMap::from([("main".to_string(), json!({"projects":[],"sessions":[{"id":"s","runtimeMode":"supervised","turnMode":"supervised","turnOrigin":"phone","busy":false,"phoneCap":"auto","harness":harness}],(crate::desktop_compatibility::AGENTS):[]}))])
        };
        for method in ["conversation.send", "session.resumeUsage", "session.answerQuestion"] {
            assert!(hard_limits(method, &json!({"conversationId":"s"}), &sessions("pi")).is_err(), "{method}");
            assert!(hard_limits(method, &json!({"conversationId":"s"}), &sessions("codex")).is_ok(), "{method}");
        }
        let ante = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"supervised","harness":"fx"}));
        assert!(hard_limits("conversation.send", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID}), &ante).is_err());
    }
    #[test]
    fn sending_to_a_full_access_session_is_refused() {
        let full = catalog("full-access");
        assert!(hard_limits("conversation.send", &json!({"conversationId":"s"}), &full).is_err());
        assert!(hard_limits("conversation.send", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID}), &full).is_err());
        assert!(hard_limits("conversation.send", &json!({"conversationId":"t"}), &full).is_ok());
        let safe = catalog("auto");
        assert!(hard_limits("conversation.send", &json!({"conversationId":"s"}), &safe).is_ok());
        // Reading and cancelling a full-access session stay possible.
        for method in ["conversation.read", "session.cancel"] {
            assert!(hard_limits(method, &json!({"conversationId":"s"}), &full).is_ok());
        }
    }
    #[test]
    fn a_replayed_session_start_cannot_reach_a_full_access_session() {
        let full = catalog("full-access");
        // `s` is published as full access; the server-derived id equals it.
        let replay = json!({"projectId":"p","sessionId":"s"});
        assert!(hard_limits("session.start", &replay, &full).unwrap_err().contains("full access"));
        // A fresh id, or one published as supervised, is not refused here.
        assert!(hard_limits("session.start", &json!({"projectId":"p","sessionId":"new"}), &full).is_ok());
        assert!(hard_limits("session.start", &json!({"projectId":"p","sessionId":"t"}), &full).is_ok());
        // Another window publishing it as full access is enough.
        let mut two = catalog("supervised");
        two.insert("other".into(), json!({"sessions":[{"id":"s","runtimeMode":" FULL-access"}],(crate::desktop_compatibility::AGENTS):[],"projects":[]}));
        assert!(hard_limits("session.start", &replay, &two).is_err());
    }
    #[test]
    fn a_phone_may_choose_up_to_auto_and_never_full_access() {
        let none = HashMap::new();
        for method in ["session.start", "session.configure"] {
            for mode in ["supervised", " Auto-Accept-Edits ", "auto", " AUTO "] {
                assert!(hard_limits(method, &json!({"runtimeMode":mode}), &none).is_ok(), "{mode}");
            }
            for mode in [json!("full-access"), json!("bypass"), json!(""), json!(3)] {
                assert!(hard_limits(method, &json!({"runtimeMode":mode}), &none).is_err(), "{mode}");
            }
            assert!(hard_limits(method, &json!({}), &none).is_ok());
        }
    }
    #[test]
    fn the_operator_link_opt_in_is_off_by_default_and_round_trips() {
        assert!(!Config::default().operator_link);
        // A file written before the setting existed has no key.
        let old: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(!old.operator_link);
        let on = Config { operator_link: true, ..Config::default() };
        let back: Config = serde_json::from_str(&serde_json::to_string(&on).unwrap()).unwrap();
        assert!(back.operator_link);
    }
    #[test]
    fn only_methods_that_start_or_change_a_turn_mark_a_session_for_the_sandbox() {
        for m in MUTATING_PHONE_METHODS {
            assert!(ROUTED_METHODS.contains(m), "{m} is not routed");
        }
        for read in [
            "conversation.read", "conversation.older", "models.list", "accounts.usage", "project.changes",
            "project.worktrees", "project.files", "project.file", "project.search", "project.fileHighlight",
            "project.git", "session.cancel", "session.rename", "session.delete", "session.archive",
        ] {
            assert!(!MUTATING_PHONE_METHODS.contains(&read), "{read} must not mark a session");
        }
        for m in ["session.start", "conversation.send", "session.configure", "session.answerQuestion", "session.resumeUsage"] {
            assert!(MUTATING_PHONE_METHODS.contains(&m), "{m}");
        }
    }
    #[test]
    fn a_routed_request_marks_the_conversation_and_the_session_of_its_catalog_item() {
        let catalogs = real_catalog(json!({"id":"m","sessionId":"ms","runtimeMode":"auto"}));
        let ids = harness_session_ids(&catalogs, &json!({"conversationId":"m"}));
        assert!(ids.contains(&"m".to_string()) && ids.contains(&"ms".to_string()));
        // As the phone names an Ante's chat: the session that runs it is marked, and looked in for a status check.
        let ids = harness_session_ids(&catalogs, &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID}));
        assert!(ids.contains(&"ms".to_string()), "{ids:?}");
        let routed = status_params("conversation.send", "cmd", &json!({"conversationId":crate::desktop_compatibility::TEST_CHAT_ID}), &catalogs).unwrap();
        assert!(routed["sessionIds"].as_array().unwrap().contains(&json!("ms")), "{routed}");
        let ids = harness_session_ids(&catalogs, &json!({"conversationId":"t","sessionId":"new"}));
        assert!(ids.contains(&"t".to_string()) && ids.contains(&"new".to_string()));
    }

    #[test]
    fn sandboxing_phone_turns_is_on_by_default_and_for_old_files_and_round_trips_off() {
        assert!(Config::default().sandbox_phone_turns);
        let old: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(old.sandbox_phone_turns);
        let off = Config { sandbox_phone_turns: false, ..Config::default() };
        let back: Config = serde_json::from_str(&serde_json::to_string(&off).unwrap()).unwrap();
        assert!(!back.sandbox_phone_turns);
    }
    #[test]
    fn the_phone_capabilities_do_not_collide_with_the_planned_approvals_one() {
        // `approvals` is M-3's (still off); the operator link's is `operatorApprovals`.
        assert!(!operator::capabilities(true, true, &HashMap::from([(
            "w".to_string(),
            json!({"chiefAnteId":"c",(crate::desktop_compatibility::AGENTS):[{"id":"c"}]})
        )])).contains(&"approvals"));
    }
    #[test]
    fn only_workspace_windows_may_change_phone_access() {
        assert!(require_workspace("main").is_ok());
        assert!(require_workspace("quick-composer").is_err());
        assert!(require_workspace("ante-chat").is_err());
        assert!(require_workspace("ante-chat-1").is_err());
    }
    #[test]
    fn git_actions_that_leave_the_machine_are_refused() {
        let none = HashMap::new();
        for action in ["push", "createPr", "sync", "pr", "surprise"] {
            let error = hard_limits("project.gitAction", &json!({"action":action}), &none).unwrap_err();
            assert_eq!(error, "Do this on the desktop", "{action}");
        }
        for params in [
            json!({"action":"commit","push":true}),
            json!({"action":"commit","createPr":true}),
            json!({"action":"commit","push":"yes"}),
            json!({}),
        ] {
            assert_eq!(hard_limits("project.gitAction", &params, &none).unwrap_err(), "Do this on the desktop");
        }
        assert!(hard_limits("project.gitAction", &json!({"action":"generate"}), &none).unwrap_err().starts_with("Type the commit message"));
        for params in [
            json!({"action":"stage"}),
            json!({"action":"unstage"}),
            json!({"action":"commit","message":"x"}),
            json!({"action":"commit","push":false,"createPr":false}),
        ] {
            assert!(hard_limits("project.gitAction", &params, &none).is_ok(), "{params}");
        }
    }
    #[test]
    fn sessions_cannot_be_deleted_from_a_phone() {
        let error = hard_limits("session.delete", &json!({"conversationId":"s"}), &catalog("auto")).unwrap_err();
        assert_eq!(error, "Do this on the desktop");
    }
    #[test]
    fn commands_prefer_the_live_busy_owner_and_choose_stably_between_idle_windows() {
        let catalogs = HashMap::from([
            (
                "main".into(),
                json!({"sessions":[{"id":"s","live":false}],"projects":[{"id":"p"}]}),
            ),
            (
                "workspace-1".into(),
                json!({"sessions":[{"id":"s","live":true,"busy":true}],"projects":[{"id":"p"}]}),
            ),
        ]);
        assert_eq!(
            pick_owner(&catalogs, "conversation.send", "s").as_deref(),
            Some("workspace-1")
        );
        assert_eq!(
            pick_owner(&catalogs, "session.start", "p").as_deref(),
            Some("main")
        );
        assert!(pick_owner(&catalogs, "conversation.read", "missing").is_none());
    }
    #[test]
    fn the_poll_carries_recent_sessions_and_pages_serve_the_rest() {
        let sessions: Vec<Value> = (0..30)
            .map(|i| json!({"id":format!("s{i}"),"projectId":"p","title":format!("Task {i}"),"busy":i == 25}))
            .chain([json!({"id":"m","projectId":"p",(crate::desktop_compatibility::PHONE_ID):crate::desktop_compatibility::SHORT_COMMAND})])
            .collect();
        let sessions = json!(sessions);
        let recent = recent_sessions(&sessions);
        assert_eq!(recent.len(), RECENT_SESSIONS + 2);
        assert!(recent.iter().any(|s| s["id"] == "s25"));

        let page = session_page(&sessions, &json!({"projectId":"p","offset":28,"limit":10}));
        assert_eq!(page["sessions"].as_array().unwrap().len(), 3);
        assert_eq!(page["hasMore"], false);
        let page = session_page(&sessions, &json!({"projectId":"p","limit":2}));
        assert_eq!(page["hasMore"], true);
        let found = session_page(&sessions, &json!({"projectId":"p","query":"task 2"}));
        assert_eq!(found["sessions"].as_array().unwrap().len(), 11);
        let filtered: Vec<Value> = [
            json!({"id":"a","projectId":"p","harness":"claude","updatedAt":200}),
            json!({"id":"b","projectId":"p","harness":"codex","updatedAt":300}),
            json!({"id":"c","projectId":"p","harness":"claude","updatedAt":100}),
        ]
        .into();
        let filtered = json!(filtered);
        let ids = |params: Value| -> Vec<String> {
            session_page(&filtered, &params)["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["id"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(ids(json!({"projectId":"p","since":150})), ["a", "b"]);
        assert_eq!(
            ids(json!({"projectId":"p","hiddenHarnesses":["codex"]})),
            ["a", "c"]
        );
        assert!(
            session_page(&sessions, &json!({"projectId":"q"}))["sessions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn command_ids_are_device_scoped_bounded_and_in_the_persisted_request_id_set() {
        let device = uuid::Uuid::new_v4().to_string();
        let id = command_id(&device, Some("m1x2y3-abc123_def")).unwrap();
        assert_eq!(id, format!("{device}:m1x2y3-abc123_def"));
        assert!(id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':')));
        assert!(id.len() <= 36 + 1 + 128);
        assert!(command_id(&device, Some(&"a".repeat(128))).is_ok());
        for bad in [None, Some(""), Some("a:b"), Some("../x"), Some("a b"), Some("a\nb")] {
            assert!(command_id(&device, bad).is_err(), "{bad:?}");
        }
        assert!(command_id(&device, Some(&"a".repeat(129))).is_err());
    }
    #[test]
    fn only_state_changing_routed_methods_are_ledgered() {
        for method in LEDGERED_METHODS {
            assert!(ROUTED_METHODS.contains(method), "{method}");
        }
        for method in MUTATING_PHONE_METHODS {
            assert!(LEDGERED_METHODS.contains(method), "{method}");
        }
        for read in ["conversation.read", "conversation.older", "project.files", "project.git"] {
            assert!(!LEDGERED_METHODS.contains(&read), "{read}");
        }
    }
    #[test]
    fn session_commands_have_stable_device_scoped_ids_across_restarts() {
        let id = session_id("device-a:request-a");
        assert_eq!(id, session_id("device-a:request-a"));
        assert_ne!(id, session_id("device-b:request-a"));
        assert!(uuid::Uuid::parse_str(&id).is_ok());
    }
    fn ips(values: &[&str]) -> Vec<IpAddr> {
        values.iter().map(|v| v.parse().unwrap()).collect()
    }
    fn hosts(list: Vec<Address>) -> Vec<String> {
        list.into_iter().map(|a| a.host).collect()
    }
    #[test]
    fn listen_mode_defaults_from_whether_a_tailnet_interface_exists() {
        let with = ips(&["192.168.1.4", "100.101.102.103"]);
        let without = ips(&["192.168.1.4", "fe80::1"]);
        assert_eq!(effective_listen_mode(None, &with), ListenMode::Tailscale);
        assert_eq!(effective_listen_mode(None, &without), ListenMode::TailscaleLan);
        assert_eq!(effective_listen_mode(Some(ListenMode::TailscaleLan), &with), ListenMode::TailscaleLan);
        assert_eq!(effective_listen_mode(Some(ListenMode::Tailscale), &without), ListenMode::Tailscale);
    }
    #[test]
    fn the_default_listen_mode_is_pinned_once_so_later_reads_agree() {
        let without = ips(&["192.168.1.4"]);
        let with = ips(&["192.168.1.4", "100.101.102.103"]);
        let mut config = Config { enabled: true, ..Config::default() };
        assert!(pin_listen_mode(&mut config, &without));
        assert_eq!(config.listen_mode, Some(ListenMode::TailscaleLan));
        // Tailscale appears later: the pinned mode (and so the policy, the
        // invitation and the UI that all read it) does not change.
        assert!(!pin_listen_mode(&mut config, &with));
        assert_eq!(effective_listen_mode(config.listen_mode, &with), ListenMode::TailscaleLan);
        let mut explicit = Config { listen_mode: Some(ListenMode::Tailscale), ..Config::default() };
        assert!(!pin_listen_mode(&mut explicit, &without));
        assert_eq!(explicit.listen_mode, Some(ListenMode::Tailscale));
    }
    #[test]
    fn lan_invitations_leave_out_global_addresses() {
        let interfaces = ips(&["192.168.1.4", "2001:db8::7", "203.0.113.5", "fd00::7", "100.101.102.103"]);
        let lan = order_addresses(None, None, &interfaces, ListenMode::TailscaleLan);
        assert_eq!(hosts(lan), ["100.101.102.103", "192.168.1.4", "fd00::7"]);
    }
    #[test]
    fn old_config_files_have_no_listen_mode_and_the_value_round_trips() {
        let old: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(old.listen_mode.is_none());
        let set: Config = serde_json::from_str(r#"{"enabled":true,"listenMode":"tailscale+lan"}"#).unwrap();
        assert_eq!(set.listen_mode, Some(ListenMode::TailscaleLan));
        assert!(serde_json::to_string(&set).unwrap().contains("\"tailscale+lan\""));
        assert!(ListenMode::parse("everyone").is_err());
    }
    #[test]
    fn invitation_candidates_go_remote_then_tailnet_then_lan() {
        let interfaces = ips(&["192.168.1.4", "100.101.102.103", "127.0.0.1", "fe80::1", "10.0.0.2"]);
        let remote = Address::parse("203.0.113.9:38416").ok();
        let lan = order_addresses(remote.clone(), None, &interfaces, ListenMode::TailscaleLan);
        assert_eq!(hosts(lan), ["203.0.113.9", "100.101.102.103", "192.168.1.4", "10.0.0.2"]);
        let only = order_addresses(remote, None, &interfaces, ListenMode::Tailscale);
        assert_eq!(hosts(only), ["203.0.113.9", "100.101.102.103"]);
        assert!(order_addresses(None, None, &ips(&["192.168.1.4"]), ListenMode::Tailscale).is_empty());
    }
    #[test]
    fn source_rules_follow_mode_and_remote_address_literal() {
        let mut config = Config { remote_address: "203.0.113.9:38416".into(), ..Config::default() };
        let rules = source_rules(&config, ListenMode::TailscaleLan);
        assert_eq!(rules.scope, ListenScope::TailscaleAndLan);
        assert_eq!(rules.extra.len(), 1);
        config.remote_address = "home.example.com:38416".into();
        assert!(source_rules(&config, ListenMode::Tailscale).extra.is_empty());
    }
    #[test]
    fn capabilities_are_empty_until_the_rpcs_exist_whatever_the_flags_say() {
        assert!(capabilities(&Config::default()).is_empty());
        let all = Config { approvals: true, push: true, git_local: true, keep_awake: true, ..Config::default() };
        assert!(capabilities(&all).is_empty());
    }
    fn fixture() -> (MobileHost, Identity, Identity) {
        let join = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let key = join.fingerprint().unwrap();
        let gate = Gate::default();
        gate.allow(key.clone(), Some(now() + 900));
        let path = std::env::temp_dir()
            .join(format!("ante-mobile-test-{}", uuid::Uuid::new_v4()))
            .join("settings.json");
        let mut invitations = HashMap::new();
        invitations.insert(
            key,
            Invitation {
                expires: now() + 900,
            },
        );
        let host = MobileHost {
            gate,
            path,
            policy: SourcePolicy::new(SourceRules::default()),
            operator: Arc::new(Mutex::new(operator::Store::open(&std::env::temp_dir().join(format!("ante-operator-{}", uuid::Uuid::new_v4()))))),
            ledger: Arc::new(Mutex::new(ledger::Ledger::open(&std::env::temp_dir().join(format!("ante-ledger-{}", uuid::Uuid::new_v4())), 0))),
            power: Arc::new(Mutex::new(lifecycle::PowerGuard::with(Box::new(|| None)))),
            activity: Arc::new(Mutex::new(lifecycle::ActivityGuard::with(Box::new(lifecycle::ProcessActivity::default())))),
            inner: Arc::new(Mutex::new(Inner {
                config: Config {
                    enabled: true,
                    ..Config::default()
                },
                identity: Some(Identity::generate().unwrap()),
                endpoint: None,
                invitations,
                catalogs: HashMap::new(),
                published: HashMap::new(),
                ready: HashMap::new(),
                dispatched: HashMap::new(),
                pending: HashMap::new(),
                watches: HashMap::new(),
                router_address: None,
                router_status: "Off".into(),
                problem: None,
                router_started: false,
                clients: HashMap::new(),
                errors: std::collections::VecDeque::new(),
            })),
        };
        (host, join, phone)
    }
    // ---- windows, sleep and the same command in two windows ----
    const DEVICE_CMD: &str = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:m1x2y3-abc-def";
    /// A request dispatched to `window`, recorded in the ledger as handle() does.
    fn dispatch(host: &MobileHost, id: &str, window: &str, command: &str, acked: bool) -> oneshot::Receiver<Value> {
        let (send, receive) = oneshot::channel();
        host.ledger.lock().unwrap().accept(command, "digest", 1).unwrap();
        let _ = host.ledger.lock().unwrap().dispatched(command);
        let mut inner = host.inner.lock().unwrap();
        inner.dispatched.insert(command.into(), window.into());
        inner.pending.insert(
            id.into(),
            Pending { device_id: command.split_once(':').unwrap().0.into(), window: window.into(), reply: send, command_id: Some(command.into()), acked, retry: false },
        );
        receive
    }
    #[test]
    fn closing_a_window_holding_an_unclaimed_retry_keeps_the_first_attempts_outcome_unknown() {
        let (host, _, _) = fixture();
        // The first attempt was dispatched and claimed, then its reply was lost; the phone
        // retried with the same ID and the retry went back to the same window.
        let _first = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        host.inner.lock().unwrap().pending.remove("r0");
        let (send, mut reply) = oneshot::channel();
        host.inner.lock().unwrap().pending.insert(
            "r1".into(),
            Pending { device_id: DEVICE_CMD.split_once(':').unwrap().0.into(), window: "w1".into(), reply: send, command_id: Some(DEVICE_CMD.into()), acked: false, retry: true },
        );
        host.window_gone("w1", lifecycle::NOT_RUN_CLOSED, lifecycle::UNKNOWN_CLOSED, "closed");
        let answer = reply.try_recv().unwrap();
        assert_eq!(answer["outcome"], "unknown");
        // Not freed: a third attempt must not run it as new.
        assert_eq!(
            host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"),
            Err(ledger::OUTCOME_UNKNOWN_LOST.to_string())
        );
    }
    #[test]
    fn a_phone_turn_completes_after_the_last_window_is_closed_while_phone_access_is_on() {
        // Phone access on and pairing compiled in: the last window is kept (hidden) as the owner.
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        host.inner.lock().unwrap().catalogs.insert("w1".into(), json!({"sessions": []}));
        let kept = host.keeps_owner(0);
        assert_eq!(kept, PHONE_PAIRING_ENABLED);
        if !kept {
            // Without the feature nothing listens, so there is no phone turn to keep.
            return;
        }
        // Kept: no Destroyed event, so `window_closed` never runs and nothing is failed.
        assert!(host.inner.lock().unwrap().pending.contains_key("r1"));
        // The hidden owner finishes the turn and replies as a visible one would.
        assert!(!host.deliver_reply("w2", "r1", json!({"ok": true})), "only the owner may answer");
        assert!(host.deliver_reply("w1", "r1", json!({"ok": true, "result": {"sessionId": "s1"}})));
        let answer = reply.try_recv().unwrap();
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["result"]["sessionId"], "s1");
        host.ledger.lock().unwrap().complete(DEVICE_CMD, &answer);
        // A retry with the same ID replays the recorded result instead of running again.
        assert!(matches!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Replay(_))));
        // The catalog the hidden owner published is still served.
        assert!(host.inner.lock().unwrap().catalogs.contains_key("w1"));
    }
    #[test]
    fn closing_the_last_window_with_phone_access_off_or_another_window_open_is_a_real_close() {
        let (host, _, _) = fixture();
        assert!(!host.keeps_owner(1));
        host.inner.lock().unwrap().config.enabled = false;
        assert!(!host.keeps_owner(0));
    }
    #[test]
    fn closing_a_window_fails_its_unclaimed_request_as_not_run_and_frees_the_id() {
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r1", "w1", DEVICE_CMD, false);
        host.inner.lock().unwrap().catalogs.insert("w1".into(), json!({}));
        host.window_gone("w1", lifecycle::NOT_RUN_CLOSED, lifecycle::UNKNOWN_CLOSED, "closed");
        let answer = reply.try_recv().unwrap();
        assert_eq!(answer["ok"], false);
        assert_eq!(answer["error"], "That desktop window was closed; the request did not run.");
        assert_eq!(answer["outcome"], "notRun");
        assert!(host.inner.lock().unwrap().pending.is_empty());
        assert!(host.inner.lock().unwrap().catalogs.is_empty());
        // Nothing ran, so the same command may run again.
        assert_eq!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Run));
    }
    #[test]
    fn closing_a_window_that_had_claimed_the_request_leaves_the_outcome_unknown_for_good() {
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        host.window_gone("w1", lifecycle::NOT_RUN_CLOSED, lifecycle::UNKNOWN_CLOSED, "closed");
        let answer = reply.try_recv().unwrap();
        assert!(answer["error"].as_str().unwrap().starts_with("Outcome unknown"));
        assert_eq!(answer["outcome"], "unknown");
        // Not replayed, in this run or after a restart.
        assert_eq!(
            host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"),
            Err(ledger::OUTCOME_UNKNOWN_LOST.to_string())
        );
    }
    #[test]
    fn a_reload_fails_what_the_old_page_held_but_leaves_other_windows_alone() {
        let (host, _, _) = fixture();
        let mut mine = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        let other = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:other-request";
        let mut theirs = dispatch(&host, "r2", "w2", other, true);
        host.window_gone("w1", lifecycle::NOT_RUN_RELOADED, lifecycle::UNKNOWN_RELOADED, "reloaded");
        assert!(mine.try_recv().unwrap()["error"].as_str().unwrap().contains("reloaded"));
        assert!(theirs.try_recv().is_err(), "the other window's request is untouched");
        assert!(host.inner.lock().unwrap().pending.contains_key("r2"));
    }
    fn phone(id: &str) -> Device {
        Device { id: id.into(), name: id.into(), fingerprint: format!("fingerprint-{id}") }
    }
    #[test]
    fn removal_before_claim_only_fails_the_originating_phones_request() {
        let (host, _, _) = fixture();
        host.inner.lock().unwrap().config.devices = vec![phone("a"), phone("b")];
        let mut mine = dispatch(&host, "r1", "w1", "a:id", false);
        let mut theirs = dispatch(&host, "r2", "w1", "b:id", false);
        let mut inner = host.inner.lock().unwrap();
        inner.config.devices.remove(0);
        // Even if ledger cleanup is unavailable, the stale request cannot run.
        assert!(!claim(&mut inner, "w1", "r1"));
        revoke_requests(&host, &mut inner, "a");
        assert!(!claim(&mut inner, "w1", "r1"));
        assert_eq!(mine.try_recv().unwrap()["outcome"], "notRun");
        assert!(!inner.dispatched.contains_key("a:id"));
        assert!(claim(&mut inner, "w1", "r2"));
        assert!(theirs.try_recv().is_err());
        assert!(inner.dispatched.contains_key("b:id"));
        let ledger = host.ledger.lock().unwrap();
        assert_eq!(ledger.check("a:id", "digest"), Ok(ledger::Verdict::Run));
        assert_eq!(ledger.status("b:id"), "dispatched");
    }
    #[test]
    fn removal_after_claim_or_during_retry_never_frees_the_command() {
        let (host, _, _) = fixture();
        host.inner.lock().unwrap().config.devices = vec![phone("a"), phone("b")];
        let mut claimed = dispatch(&host, "r1", "w1", "a:id", false);
        let mut retry = dispatch(&host, "r2", "w1", "a:retry", false);
        let _other = dispatch(&host, "r3", "w1", "b:id", true);
        let mut inner = host.inner.lock().unwrap();
        assert!(claim(&mut inner, "w1", "r1"));
        inner.pending.get_mut("r2").unwrap().retry = true;
        inner.config.devices.remove(0);
        revoke_requests(&host, &mut inner, "a");
        assert!(!claim(&mut inner, "w1", "r1"));
        assert!(!claim(&mut inner, "w1", "r2"));
        assert!(inner.pending["r3"].acked);
        assert_eq!(claimed.try_recv().unwrap()["outcome"], "unknown");
        assert_eq!(retry.try_recv().unwrap()["outcome"], "unknown");
        let ledger = host.ledger.lock().unwrap();
        for command in ["a:id", "a:retry"] {
            assert_eq!(ledger.check(command, "digest"), Err(ledger::OUTCOME_UNKNOWN_LOST.to_string()));
        }
        assert_eq!(ledger.status("b:id"), "dispatched");
    }
    /// Uses only interfaces older than the mode-change retry fix, so it passes with and without it:
    /// it pins the state that fix relies on, not the fix.
    #[test]
    fn a_held_send_is_reported_by_status_and_never_dispatched_twice_after_a_mode_change() {
        let (host, _, _) = fixture();
        let method = "conversation.send";
        let message = |mode: &str| json!({"conversationId":"s","text":"hi","shownMode":mode});
        let digest = ledger::input_digest(method, &message("auto"));
        let (device, request_id) = DEVICE_CMD.split_once(':').unwrap();
        let request = |id: &str, command: String| {
            let (send, receive) = oneshot::channel();
            host.inner.lock().unwrap().pending.insert(
                id.into(),
                Pending {
                    device_id: device.into(),
                    window: "w1".into(),
                    reply: send,
                    command_id: Some(command),
                    acked: false,
                    retry: false,
                },
            );
            receive
        };
        // The send is allowed, dispatched to w1 and claimed there; then its reply is lost.
        {
            let mut inner = host.inner.lock().unwrap();
            inner.config.devices.push(phone(device));
            inner.catalogs.insert(
                "w1".into(),
                json!({"sessions":[{"id":"s","runtimeMode":"auto","busy":false}]}),
            );
            assert!(hard_limits(method, &message("auto"), &inner.catalogs).is_ok());
            let mut ledger = host.ledger.lock().unwrap();
            ledger.accept(DEVICE_CMD, &digest, 1).unwrap();
            ledger.dispatched(DEVICE_CMD).unwrap();
            inner.dispatched.insert(DEVICE_CMD.into(), "w1".into());
        }
        let _lost = request("send", DEVICE_CMD.into());
        let routed = {
            let mut inner = host.inner.lock().unwrap();
            assert!(claim(&mut inner, "w1", "send"));
            assert!(
                in_flight(&inner.pending, DEVICE_CMD),
                "a retry waits while the window has it"
            );
            inner.pending.remove("send");

            // The mode changes. The retry is the same message, for the same window, and is refused as new work.
            inner.catalogs.insert(
                "w1".into(),
                json!({"sessions":[{"id":"s","runtimeMode":"full-access","busy":true}]}),
            );
            let retry = message("supervised");
            let mut ledger = host.ledger.lock().unwrap();
            assert_eq!(
                ledger.check(DEVICE_CMD, &ledger::input_digest(method, &retry)),
                Ok(ledger::Verdict::Rerun)
            );
            assert_eq!(
                hard_limits(method, &retry, &inner.catalogs),
                Err(FULL_ACCESS_REFUSAL.to_string())
            );
            assert_eq!(
                settle_owner(
                    &inner,
                    "w2".into(),
                    method,
                    "s",
                    Some(DEVICE_CMD),
                    |_| true,
                    10
                ),
                Ok("w1".to_string())
            );
            // It cannot be recorded as a second dispatch, and the first hand-off cannot be claimed again.
            assert!(ledger.accept(DEVICE_CMD, &digest, 2).is_err());
            assert!(ledger.dispatched(DEVICE_CMD).is_err());
            assert!(!claim(&mut inner, "w1", "send"));
            status_params(method, DEVICE_CMD, &retry, &inner.catalogs).unwrap()
        };
        assert_eq!(
            routed,
            json!({"target":DEVICE_CMD,"method":method,"conversationId":"s","sessionIds":["s"]})
        );

        // `command.status`, answered by the same window: it has the message and the turn is running.
        let mut reply = request("status", format!("{device}:status-1"));
        assert!(claim(&mut host.inner.lock().unwrap(), "w1", "status"));
        let evidence = json!({
            "checked":true,"found":true,"where":"turn","sessionId":"s","busy":true,
            "latestTurnIsThis":true,"stage":"running","executed":true
        });
        assert!(host.deliver_reply("w1", "status", json!({"ok":true,"result":evidence})));
        let answer = reply.try_recv().unwrap();
        let busy = in_flight(&host.inner.lock().unwrap().pending, DEVICE_CMD);
        let mut ledger = host.ledger.lock().unwrap();
        let report = ledger::reconcile_report(
            request_id,
            ledger.status(DEVICE_CMD),
            busy,
            Some(&answer["result"]),
        );
        assert_eq!(report["requestId"], request_id);
        assert_eq!(report["ledger"], "dispatched");
        assert_eq!(report["inFlight"], false);
        assert_eq!(report["evidence"]["found"], true);
        assert_eq!(report["verdict"], "inProgress");

        // Once the receipt is recorded, a retry replays it and still cannot be dispatched.
        ledger.complete(DEVICE_CMD, &json!({"sessionId":"s"}));
        assert_eq!(
            ledger.check(
                DEVICE_CMD,
                &ledger::input_digest(method, &message("supervised"))
            ),
            Ok(ledger::Verdict::Replay(json!({"sessionId":"s"})))
        );
        assert!(ledger.accept(DEVICE_CMD, &digest, 3).is_err());
        assert!(ledger.dispatched(DEVICE_CMD).is_err());
    }
    #[test]
    fn a_window_may_only_claim_a_request_that_is_still_pending_and_was_sent_to_it() {
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r1", "w1", DEVICE_CMD, false);
        let mut inner = host.inner.lock().unwrap();
        inner.config.devices.push(phone(DEVICE_CMD.split_once(':').unwrap().0));
        assert!(!claim(&mut inner, "w2", "r1"), "another window never runs it");
        assert!(!claim(&mut inner, "w1", "missing"));
        assert!(claim(&mut inner, "w1", "r1"));
        assert!(inner.pending["r1"].acked);
        // After the host gave up on it (timeout, wake, close) it is gone and cannot be claimed.
        inner.pending.remove("r1");
        assert!(!claim(&mut inner, "w1", "r1"), "a request the host failed must not run later");
    }
    #[test]
    fn the_same_command_is_never_with_two_windows_at_once_and_a_retry_goes_where_it_went() {
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        let mut inner = host.inner.lock().unwrap();
        assert!(in_flight(&inner.pending, DEVICE_CMD));
        assert!(!in_flight(&inner.pending, "someone-else:other"));
        // Both windows list the session; the picker prefers w2 now (say w1 went idle).
        inner.catalogs.insert("w1".into(), json!({"sessions":[{"id":"s","live":true}]}));
        inner.catalogs.insert("w2".into(), json!({"sessions":[{"id":"s","live":true,"busy":true}]}));
        let picked = pick_owner(&inner.catalogs, "conversation.send", "s").unwrap();
        assert_eq!(picked, "w2");
        // A retry of the command w1 holds still goes to w1 ...
        assert_eq!(
            settle_owner(&inner, picked.clone(), "conversation.send", "s", Some(DEVICE_CMD), |_| true, 10),
            Ok("w1".to_string())
        );
        // ... and if w1 is gone the answer is "unknown", never a second run in w2.
        assert_eq!(
            settle_owner(&inner, picked.clone(), "conversation.send", "s", Some(DEVICE_CMD), |w| w != "w1", 10),
            Err(lifecycle::UNKNOWN_CLOSED.to_string())
        );
        // A retry with no pin (it can no longer say where the first attempt went) is refused,
        // never sent to the picked window (R2).
        assert_eq!(
            settle_owner(&inner, picked.clone(), "conversation.send", "s", Some("dev:unpinned"), |_| true, 10),
            Err(lifecycle::UNKNOWN_CLOSED.to_string())
        );
        // A new command takes the picked window.
        assert_eq!(settle_owner(&inner, picked, "conversation.send", "s", None, |_| true, 10), Ok("w2".to_string()));
    }
    #[test]
    fn a_closed_window_makes_its_still_dispatched_commands_unknown_and_drops_their_pins() {
        // RC-F4: past the reply wait the request left `pending` but stayed dispatched and pinned.
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        let _other = dispatch(&host, "r2", "w2", "dev:other", true);
        host.inner.lock().unwrap().pending.clear();
        host.window_gone("w1", lifecycle::NOT_RUN_CLOSED, lifecycle::UNKNOWN_CLOSED, "closed");
        assert_eq!(host.ledger.lock().unwrap().status(DEVICE_CMD), "unknown");
        assert!(!host.inner.lock().unwrap().dispatched.contains_key(DEVICE_CMD));
        // A retry is not rerun into the reloaded page.
        assert_eq!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"), Err(ledger::OUTCOME_UNKNOWN_LOST.to_string()));
        // Another window's command is untouched.
        assert_eq!(host.ledger.lock().unwrap().status("dev:other"), "dispatched");
        assert_eq!(host.inner.lock().unwrap().dispatched.get("dev:other").map(String::as_str), Some("w2"));
    }
    #[test]
    fn a_window_failure_after_the_submit_is_outcome_unknown_and_keeps_the_ledger_entry() {
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        let failed = json!({"ok": false, "error": "Could not save the session", "afterSubmit": true});
        settle_ledger(&mut host.ledger.lock().unwrap(), DEVICE_CMD, &failed);
        // A retry with the same ID is never run as new.
        assert_eq!(
            host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"),
            Err(ledger::OUTCOME_UNKNOWN_LOST.to_string())
        );
        // The phone is told "outcome unknown", with no refusal code it could settle on.
        let told = window_failure(&failed);
        assert!(told.starts_with("Outcome unknown"), "{told}");
        assert_eq!(split_error(&told).1, None);
    }
    #[test]
    fn a_window_failure_before_the_submit_is_coded_failed_and_frees_the_id() {
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        let failed = json!({"ok": false, "error": "Project is no longer available"});
        settle_ledger(&mut host.ledger.lock().unwrap(), DEVICE_CMD, &failed);
        assert_eq!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Run));
        assert_eq!(split_error(&window_failure(&failed)), (Some("desktop"), Some("failed"), "Project is no longer available"));
        // Host-raised outcomes: not run is coded, unknown is not.
        let not_run = json!({"ok": false, "error": lifecycle::NOT_RUN_CLOSED, "outcome": "notRun"});
        assert_eq!(split_error(&window_failure(&not_run)).1, Some("not_run"));
        let unknown = json!({"ok": false, "error": lifecycle::UNKNOWN_CLOSED, "outcome": "unknown"});
        assert_eq!(split_error(&window_failure(&unknown)), (None, None, lifecycle::UNKNOWN_CLOSED));
    }
    #[test]
    fn a_refusal_before_the_ledger_lookup_is_coded_only_for_an_id_the_ledger_cannot_know() {
        // M1 repro, desktop side: A ran, its reply was lost, then access was turned off (or the
        // phone's compat check failed). A resend of A must not be told "not run".
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "a0", "w1", DEVICE_CMD, true);
        let (device, request) = DEVICE_CMD.split_once(':').unwrap();
        let ledger = host.ledger.lock().unwrap();
        let off = || "Mobile access disabled".to_string();
        assert_eq!(split_error(&pre_ledger_refusal(Some(&ledger), Some(device), Some(request), "unavailable", off())).1, None);
        // Completed (a replay), then marked unknown: still uncoded (tombstones: ledger.rs).
        drop(ledger);
        host.ledger.lock().unwrap().complete(DEVICE_CMD, &json!({"ok": true}));
        let ledger = host.ledger.lock().unwrap();
        assert_eq!(split_error(&pre_ledger_refusal(Some(&ledger), Some(device), Some(request), "refused", off())).1, None);
        drop(ledger);
        host.ledger.lock().unwrap().mark_unknown(DEVICE_CMD);
        let ledger = host.ledger.lock().unwrap();
        assert!(ledger.may_know(DEVICE_CMD));
        assert_eq!(split_error(&pre_ledger_refusal(Some(&ledger), Some(device), Some(request), "unavailable", off())).1, None);
        // A new ID the ledger has never seen keeps its code.
        let fresh = pre_ledger_refusal(Some(&ledger), Some(device), Some("fresh-id"), "unavailable", off());
        assert_eq!(split_error(&fresh), (Some("desktop"), Some("unavailable"), "Mobile access disabled"));
        // An unknown device or an unavailable ledger: uncoded.
        assert_eq!(split_error(&pre_ledger_refusal(Some(&ledger), None, Some("fresh-id"), "unavailable", off())).1, None);
        assert_eq!(split_error(&pre_ledger_refusal(None, Some(device), Some("fresh-id"), "unavailable", off())).1, None);
        // The call sites: every pre-ledger refusal goes through `early`, every post-check one through `refuse`.
        let src = include_str!("mobile_access.rs");
        let (code, _) = src.split_once("#[cfg(test)]").unwrap();
        let body = code.split("async fn handle_request(").nth(1).unwrap().split("let (pending_id, mut reply)").next().unwrap();
        let (before, after) = body.split_once("let verdict = if ledgered {").unwrap();
        for site in ["\"Mobile access disabled\"", "\"Device revoked or not paired\"", "compat::check_work"] {
            let at = before.find(site).unwrap();
            let start = before[..at].rfind('\n').unwrap();
            let stmt = before[start..].split(")?;").next().unwrap();
            assert!(stmt.contains("early("), "{site} must go through early()");
        }
        assert!(before.contains("Err(early(Some(&device.id), \"unavailable\", error.into()))"), "the LAN gate");
        // M2: after the check, no bare `refusal(` before the dispatch decision except the
        // non-rerun pin room, the dispatch record and the window hand-off (both only when !rerun).
        let checked = after.split_once("let refuse =").unwrap().1.split("drop(catalog);").next().unwrap();
        assert_eq!(checked.matches("refusal(").count(), 1, "every error after the ledger check goes through refuse()");
        assert!(after.contains("let refuse = |code: &'static str, error: String| if rerun { error } else { refusal(code, error) };"));
    }
    #[test]
    fn a_retry_of_a_dispatched_command_is_never_coded_after_an_access_off_refusal() {
        // M2 repro: A was dispatched in this run; its reply was lost; access went off and a
        // resend got (uncoded) "disabled"; access came back and the desktop is now busy. The
        // busy refusal of the retry is uncoded.
        let refuse = |rerun: bool, code: &'static str, error: String| if rerun { error } else { refusal(code, error) };
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "m2", "w1", DEVICE_CMD, true);
        let (device, request) = DEVICE_CMD.split_once(':').unwrap();
        {
            let ledger = host.ledger.lock().unwrap();
            let off = pre_ledger_refusal(Some(&ledger), Some(device), Some(request), "unavailable", "Mobile access disabled".into());
            assert_eq!(split_error(&off).1, None);
        }
        let verdict = host.ledger.lock().unwrap().check(DEVICE_CMD, "digest");
        assert_eq!(verdict, Ok(ledger::Verdict::Rerun));
        let busy = refuse(true, "unavailable", "Desktop is busy; try again".into());
        assert_eq!(split_error(&busy), (None, None, "Desktop is busy; try again"));
        assert_eq!(split_error(&refuse(false, "unavailable", "x".into())).1, Some("unavailable"));
    }
    #[test]
    fn a_window_failure_before_any_submit_keeps_git_s_message_and_frees_the_id() {
        // RC4-F1: `git commit` found nothing to commit. The window answers a plain failure (no
        // `afterSubmit`): coded `failed` with git's own message, and the ledger forgets the ID.
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "g0", "w1", DEVICE_CMD, true);
        let failed = json!({"ok": false, "error": "nothing to commit, working tree clean"});
        settle_ledger(&mut host.ledger.lock().unwrap(), DEVICE_CMD, &failed);
        assert_eq!(
            split_error(&window_failure(&failed)),
            (Some("desktop"), Some("failed"), "nothing to commit, working tree clean")
        );
        assert!(!host.ledger.lock().unwrap().may_know(DEVICE_CMD));
        // The same commit may be sent again.
        assert!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest").is_ok());
    }
    #[test]
    fn a_version_refusal_is_uncoded_for_ledgered_methods_only() {
        // L2: no device yet, so the ledger cannot say the ID never ran.
        let ledgered = version_refusal(Some("conversation.send"), "Update the phone".into());
        assert_eq!(split_error(&ledgered), (None, None, "Update the phone"));
        let read = version_refusal(Some("conversation.list"), "Update the phone".into());
        assert_eq!(split_error(&read).1, Some("refused"));
        assert_eq!(split_error(&version_refusal(None, "x".into())).1, Some("refused"));
    }
    #[test]
    fn a_cancel_that_fails_after_its_stop_is_outcome_unknown_and_keeps_its_id() {
        // M2: the window's cancel stopped the turn, then failed (`afterSubmit` in App.tsx).
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "c0", "w1", DEVICE_CMD, true);
        let failed = json!({"ok": false, "error": "Could not stop the provider process", "afterSubmit": true});
        settle_ledger(&mut host.ledger.lock().unwrap(), DEVICE_CMD, &failed);
        let answer = window_failure(&failed);
        assert_eq!(
            split_error(&answer),
            (None, None, format!("{} (window said: Could not stop the provider process)", lifecycle::UNKNOWN_AFTER_SUBMIT).as_str())
        );
        assert!(answer.starts_with("Outcome unknown"));
        // A second cancel with the same ID is never run again.
        assert!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest").is_err());
    }
    #[test]
    fn ledger_refusals_are_coded_only_when_nothing_ran() {
        assert_eq!(split_error(&accept_refusal(ledger::SATURATED.into())).1, Some("unavailable"));
        assert_eq!(split_error(&accept_refusal(ledger::NOT_RECORDED.into())).1, Some("not_run"));
        assert_eq!(split_error(&accept_refusal("Cannot record the request: disk full".into())).1, Some("not_run"));
        for unknown in [ledger::EXPIRED, ledger::OUTCOME_UNKNOWN_LOST] {
            assert_eq!(split_error(&accept_refusal(unknown.into())).1, None);
        }
    }
    #[test]
    fn a_pending_reply_is_not_an_outcome() {
        // RC-F1: `{pending: true}` from a long git action must not be completed in the ledger.
        assert!(still_running(&json!({"ok": true, "result": {"pending": true, "jobId": "j"}})));
        assert!(!still_running(&json!({"ok": true, "result": {"pending": false}})));
        assert!(!still_running(&json!({"ok": true, "result": {"done": true}})));
        assert!(!still_running(&json!({"ok": false, "result": {"pending": true}})));
        // Behaviour, not source: a pending reply leaves the entry dispatched.
        {
            let (host, _, _) = fixture();
            let _reply = dispatch(&host, "p0", "w1", DEVICE_CMD, true);
            settle_ledger(&mut host.ledger.lock().unwrap(), DEVICE_CMD, &json!({"ok": true, "result": {"pending": true}}));
            assert_eq!(host.ledger.lock().unwrap().status(DEVICE_CMD), "dispatched");
        }
        // The window pin follows: kept while the reply is pending, released once it settles.
        for send_retry in [false, true] {
            let (host, _, _) = fixture();
            let _reply = dispatch(&host, "p1", "w1", DEVICE_CMD, true);
            let mut inner = host.inner.lock().unwrap();
            let mut ledger = host.ledger.lock().unwrap();
            let pending = json!({"ok": true, "result": {"pending": true, "jobId": "j"}});
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                send_retry,
                &pending,
            );
            assert_eq!(ledger.status(DEVICE_CMD), "dispatched");
            assert_eq!(
                inner.dispatched.get(DEVICE_CMD).map(String::as_str),
                Some("w1"),
                "the pin is kept"
            );
            // The next poll goes to the pinned window even when another one is picked.
            assert_eq!(
                settle_owner(
                    &inner,
                    "w2".into(),
                    "project.changes",
                    "p",
                    Some(DEVICE_CMD),
                    |_| true,
                    10
                ),
                Ok("w1".to_string())
            );
            let settled = json!({"ok": true, "result": {"done": true}});
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                send_retry,
                &settled,
            );
            assert_eq!(ledger.status(DEVICE_CMD), "completed");
            assert!(
                !inner.dispatched.contains_key(DEVICE_CMD),
                "a settled reply releases the pin"
            );
        }
        // The rerun of the still-dispatched command goes back to its window (a Rerun verdict).
        let (host, _, _) = fixture();
        let _reply = dispatch(&host, "r1", "w1", DEVICE_CMD, true);
        assert!(matches!(host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Rerun)));
    }
    #[test]
    fn a_full_pin_table_drops_only_settled_pins_and_otherwise_refuses() {
        let (host, _, _) = fixture();
        let mut ledger = host.ledger.lock().unwrap();
        let mut pins = HashMap::new();
        // Four pins: two of open commands (accepted, dispatched), two of settled ones (done, forgotten).
        for (command, state) in [("d:a", "accepted"), ("d:b", "dispatched"), ("d:c", "done"), ("d:x", "gone")] {
            ledger.accept(command, "digest", 1).unwrap();
            if state != "accepted" {
                ledger.dispatched(command).unwrap();
            }
            match state {
                "done" => ledger.complete(command, &json!({"ok": true})),
                "gone" => ledger.forget(command),
                _ => {}
            }
            pins.insert(command.to_string(), "w1".to_string());
        }
        assert!(make_pin_room(&mut pins, &ledger, 8), "under the cap nothing is dropped");
        assert_eq!(pins.len(), 4);
        assert!(make_pin_room(&mut pins, &ledger, 4));
        let mut kept: Vec<_> = pins.keys().cloned().collect();
        kept.sort();
        assert_eq!(kept, vec!["d:a".to_string(), "d:b".to_string()], "open commands keep their window");
        // Only open pins left and the table is full: refuse rather than drop one.
        assert!(!make_pin_room(&mut pins, &ledger, 2));
        assert_eq!(pins.len(), 2);
    }
    #[test]
    fn no_window_getter_runs_while_the_routing_lock_is_held() {
        // A getter blocks on the main thread, which may itself be waiting for `inner`.
        let src = include_str!("mobile_access.rs");
        let (code, _) = src.split_once("#[cfg(test)]\nmod tests").unwrap();
        let handler = code.split("async fn handle_request(").nth(1).unwrap();
        let (before, locked) = handler.split_once("let (receiver, command_id, ledgered) = {").unwrap();
        assert!(before.contains(".is_visible()"));
        for getter in [".is_visible()", ".is_focused()", ".is_minimized()", ".url()", ".title()", ".inner_size()", ".scale_factor()"] {
            assert!(!locked.contains(getter), "{getter} under or after the routing lock");
        }
    }
    #[test]
    fn an_unclaimed_timeout_forgets_its_ledger_entry_under_the_routing_lock() {
        // R3: the forget happens inside the `inner` critical section that removes the pending
        // request, so a retry cannot be dispatched as a rerun in between and lose its record.
        let src = include_str!("mobile_access.rs");
        let (code, _) = src.split_once("#[cfg(test)]").unwrap();
        let branch = code.split("let claimed = {").nth(1).unwrap().split("if !claimed").next().unwrap();
        let lock = branch.find("host.inner.lock()").unwrap();
        let forget = branch.find("ledger.forget(&command_id)").expect("forget is inside the claimed block");
        assert!(lock < forget);
        let after = code.split("let claimed = {").nth(1).unwrap().split("if !claimed {").nth(1).unwrap().split("tokio::time::timeout").next().unwrap();
        assert!(!after.contains("forget"), "no second, separate lock to forget");
        // And no pin is ever cleared wholesale to make room.
        assert!(!code.contains("dispatched.clear();\n        }\n            inner.dispatched.insert"));
        assert!(code.contains("make_pin_room(&mut inner.dispatched"));
    }
    #[test]
    fn a_window_that_stopped_publishing_owns_nothing_while_an_answering_one_does() {
        let (host, _, _) = fixture();
        let mut inner = host.inner.lock().unwrap();
        inner.catalogs.insert("stuck".into(), json!({"sessions":[{"id":"s","live":true,"busy":true}]}));
        inner.catalogs.insert("fine".into(), json!({"sessions":[{"id":"s","live":true}]}));
        inner.published.insert("stuck".into(), 1_000);
        inner.published.insert("fine".into(), 1_000 + lifecycle::STALE_AFTER_MS * 10);
        let now = 1_000 + lifecycle::STALE_AFTER_MS * 10;
        let picked = pick_owner(&inner.catalogs, "conversation.send", "s").unwrap();
        assert_eq!(picked, "stuck");
        assert_eq!(
            settle_owner(&inner, picked, "conversation.send", "s", None, |_| true, now),
            Ok("fine".to_string())
        );
        // Only the stuck window knows a project: refused at once, not after a 25 s wait.
        inner.catalogs.insert("stuck".into(), json!({"projects":[{"id":"p"}]}));
        assert_eq!(
            settle_owner(&inner, "stuck".into(), "session.start", "p", None, |_| true, now),
            Err(lifecycle::NOT_RESPONDING.to_string())
        );
    }
    #[test]
    fn waking_from_sleep_fails_pending_requests_and_marks_dispatched_commands_unknown() {
        let (host, _, _) = fixture();
        let mut unclaimed = dispatch(&host, "r1", "w1", DEVICE_CMD, false);
        let other = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:long-running";
        let mut claimed = dispatch(&host, "r2", "w1", other, true);
        // A command whose window already answered and is not pending any more.
        let late = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:answered-late";
        host.ledger.lock().unwrap().accept(late, "digest", 1).unwrap();
        host.ledger.lock().unwrap().dispatched(late).unwrap();
        host.woke();
        assert_eq!(unclaimed.try_recv().unwrap()["outcome"], "notRun");
        assert!(claimed.try_recv().unwrap()["error"].as_str().unwrap().contains("went to sleep"));
        let ledger = host.ledger.lock().unwrap();
        assert_eq!(ledger.check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Run));
        assert_eq!(ledger.check(other, "digest"), Err(ledger::OUTCOME_UNKNOWN_LOST.to_string()));
        assert_eq!(ledger.check(late, "digest"), Err(ledger::OUTCOME_UNKNOWN_LOST.to_string()));
        assert!(host.inner.lock().unwrap().dispatched.is_empty());
    }
    #[test]
    fn the_replies_of_a_state_changing_request_say_it_was_recorded_and_older_phones_ignore_it() {
        let reply = with_ack(json!({"sessionId":"s1"}), true, 42);
        assert_eq!(reply["sessionId"], "s1");
        assert_eq!(reply["ack"], json!({"stage":"accepted","durable":true,"at":42,"bootId":host_exec::boot_id()}));
        assert_eq!(with_ack(json!({"sessionId":"s1"}), false, 42), json!({"sessionId":"s1"}));
        assert_eq!(with_ack(json!(null), true, 42), json!(null));
    }
    #[test]
    fn the_stage_timeouts_nest_inside_the_phones_wait() {
        assert!(lifecycle::ACK_WAIT < lifecycle::REPLY_WAIT);
        assert!(lifecycle::STALE_AFTER_MS >= 3_000 * 4, "the window publishes every 3 s");
        assert!(lifecycle::BEAT.as_millis() as u64 * 2 < lifecycle::WAKE_GAP_MS);
    }
    #[test]
    fn invitation_is_consumed_once_and_only_public_device_metadata_is_persisted() {
        let (host, join, phone) = fixture();
        let key = join.fingerprint().unwrap();
        let params = json!({"certificate":phone.certificate,"proof":phone.proof(&key).unwrap(),"name":"iPhone"});
        let mut inner = host.inner.lock().unwrap();
        let result = enroll(&host, &mut inner, &key, &params).unwrap();
        assert!(result["deviceId"].is_string());
        assert!(!host.gate.admits(&key));
        assert!(host.gate.admits(&phone.fingerprint().unwrap()));
        assert!(enroll(&host, &mut inner, &key, &params).is_err());
        let saved = std::fs::read_to_string(&host.path).unwrap();
        assert!(!saved.contains("privateKey") && !saved.contains(&phone.private_key));
        assert_eq!(inner.config.devices.len(), 1);
        std::fs::remove_dir_all(host.path.parent().unwrap()).unwrap();
    }
    #[test]
    fn removing_a_phone_ends_its_access_even_when_that_cannot_be_saved() {
        let (host, join, phone) = fixture();
        let key = join.fingerprint().unwrap();
        let params = json!({"certificate":phone.certificate,"proof":phone.proof(&key).unwrap()});
        let mut inner = host.inner.lock().unwrap();
        enroll(&host, &mut inner, &key, &params).unwrap();
        let device = inner.config.devices[0].clone();
        // A folder where the settings file belongs: the write fails as on a full disk.
        std::fs::remove_file(&host.path).unwrap();
        std::fs::create_dir_all(host.path.join("in-the-way")).unwrap();
        let error = drop_device(&host, &mut inner, &device, None).unwrap_err();
        assert!(error.contains("may return after a restart"), "{error}");
        assert!(!host.gate.admits(&device.fingerprint));
        assert!(inner.config.devices.is_empty());
        // Removing it again must not report success while the file still lists the phone.
        assert!(revoke_device(&host, &mut inner, &device.id).1.is_err());
        std::fs::remove_dir_all(&host.path).unwrap();
        assert!(revoke_device(&host, &mut inner, &device.id).1.is_ok());
        assert!(!std::fs::read_to_string(&host.path).unwrap().contains(&device.fingerprint));
        std::fs::remove_dir_all(host.path.parent().unwrap()).unwrap();
    }
    #[test]
    fn pairing_the_same_phone_again_ends_the_approvals_of_its_old_record() {
        let (host, join, phone) = fixture();
        let key = join.fingerprint().unwrap();
        let params = json!({"certificate":phone.certificate,"proof":phone.proof(&key).unwrap()});
        let mut inner = host.inner.lock().unwrap();
        let first = enroll(&host, &mut inner, &key, &params).unwrap();
        let waiting = host
            .operator
            .lock()
            .unwrap()
            .queue_tool_for_test(first["deviceId"].as_str().unwrap(), operator::now_ms());
        inner.invitations.insert(key.clone(), Invitation { expires: now() + 60 });
        let second = enroll(&host, &mut inner, &key, &params).unwrap();
        assert_ne!(first["deviceId"], second["deviceId"]);
        assert_eq!(inner.config.devices.len(), 1);
        assert_eq!(host.operator.lock().unwrap().status_for_test(&waiting), "expired");
        std::fs::remove_dir_all(host.path.parent().unwrap()).unwrap();
    }
    #[test]
    fn invalid_proof_or_expiration_does_not_consume_an_invitation_or_enroll_a_device() {
        let (host, join, phone) = fixture();
        let key = join.fingerprint().unwrap();
        let mut inner = host.inner.lock().unwrap();
        let params = json!({"certificate":phone.certificate,"proof":phone.proof("different-invitation").unwrap()});
        assert!(enroll(&host, &mut inner, &key, &params).is_err());
        assert!(inner.config.devices.is_empty() && inner.invitations.contains_key(&key));
        inner.invitations.get_mut(&key).unwrap().expires = now() - 1;
        let params = json!({"certificate":phone.certificate,"proof":phone.proof(&key).unwrap()});
        assert!(enroll(&host, &mut inner, &key, &params).is_err());
        assert!(inner.config.devices.is_empty() && !host.path.exists());
    }

    // ---- METHOD_POLICY: one row per accepted method (docs/ante/RELEASE_GATE.md 2.4) ----

    /// How `hard_limits` treats a mutating method: an explicit arm, proved by a hostile probe that it refuses,
    /// or a written reason why the method has none.
    enum Limit {
        None,
        Arm(fn() -> (Value, HashMap<String, Value>)),
        Reason(&'static str),
    }
    struct Policy {
        method: &'static str,
        mutates: bool,
        /// Today's behaviour for a source that is not Tailscale and names no Ante: served (true) or refused.
        lan_ok: bool,
        limit: Limit,
    }
    fn probe_full_access() -> (Value, HashMap<String, Value>) {
        (json!({"runtimeMode":"full-access"}), HashMap::new())
    }
    fn probe_full_access_session() -> (Value, HashMap<String, Value>) {
        (json!({"conversationId":"s"}), catalog("full-access"))
    }
    fn probe_git_push() -> (Value, HashMap<String, Value>) {
        (json!({"action":"push"}), HashMap::new())
    }
    fn probe_delete() -> (Value, HashMap<String, Value>) {
        (json!({"conversationId":"s"}), HashMap::new())
    }
    /// Every method the router accepts, ROUTED_METHODS and operator::METHODS and the ones `handle` answers itself.
    fn method_policy() -> Vec<Policy> {
        let p = |method, mutates, lan_ok, limit| Policy { method, mutates, lan_ok, limit };
        let read = |m| p(m, false, true, Limit::None);
        let op = |m| p(m, m == "attention.ack" || m == "approvals.decide", false, Limit::Reason("operator::call is Tailscale-only and owner opt-in; approvals.decide has its own decider rules"));
        vec![
            p("device.enroll", true, true, Limit::Reason("QR enrolment: an invitation plus the device key proof; pairing is a LAN-tier act")),
            p("device.leave", true, true, Limit::Reason("a phone removes only itself")),
            read("workspace.list"),
            read("sessions.list"),
            read("conversation.watch"),
            read("conversation.read"),
            read("conversation.older"),
            // A read of this device's own command record. Not in the LAN tier: that tier is the
            // owner's decision, and adding to it was not this change's to make.
            p("command.status", false, false, Limit::None),
            read("models.list"),
            read("accounts.usage"),
            read("project.changes"),
            read("project.worktrees"),
            read("project.files"),
            read("project.file"),
            read("project.search"),
            read("project.fileHighlight"),
            read("project.git"),
            p("session.configure", true, true, Limit::Arm(probe_full_access)),
            p("session.start", true, true, Limit::Arm(probe_full_access)),
            p("project.gitAction", true, false, Limit::Arm(probe_git_push)),
            p("conversation.send", true, true, Limit::Arm(probe_full_access_session)),
            p("session.answerQuestion", true, true, Limit::Arm(probe_full_access_session)),
            p("session.keepQuestionOpen", true, true, Limit::Arm(probe_full_access_session)),
            p("session.resumeUsage", true, true, Limit::Arm(probe_full_access_session)),
            p("session.resumeUsageAtReset", true, true, Limit::Arm(probe_full_access_session)),
            p("session.delete", true, false, Limit::Arm(probe_delete)),
            // No hard-limit arm: gap G5 (the same acts as app actions are desktop-only from a phone turn).
            p("session.cancel", true, true, Limit::Reason("G5: stop has no hard limit; sessions.stop is desktop-only as an app action")),
            p("session.rename", true, false, Limit::Reason("rename is harmless; no app-action twin that is stricter")),
            p("session.archive", true, false, Limit::Reason("G5: archive has no hard limit; sessions.archive is desktop-only as an app action")),
            op("chief.info"),
            op("attention.list"),
            op("attention.ack"),
            op("approvals.list"),
            op("approvals.decide"),
            op("audit.list"),
        ]
    }
    fn accepted_methods() -> Vec<String> {
        let mut names: Vec<String> = ROUTED_METHODS.iter().chain(operator::METHODS.iter()).map(|m| m.to_string()).collect();
        // The methods `handle` and `watch` answer themselves.
        for own in ["device.enroll", "device.leave", "workspace.list", "sessions.list", "conversation.watch"] {
            names.push(own.to_string());
        }
        names.sort();
        names.dedup();
        names
    }
    #[test]
    fn every_accepted_method_has_a_policy_row() {
        let mut rows: Vec<String> = method_policy().iter().map(|r| r.method.to_string()).collect();
        let total = rows.len();
        rows.sort();
        rows.dedup();
        assert_eq!(rows.len(), total, "a method has two policy rows");
        assert_eq!(rows, accepted_methods(), "METHOD_POLICY and the accepted methods differ: add or remove a row");
    }
    #[test]
    fn every_mutating_method_has_a_hard_limit_arm_or_a_written_reason() {
        for row in method_policy().iter().filter(|r| r.mutates) {
            match &row.limit {
                Limit::None => panic!("{} mutates and has neither a hard-limit arm nor a reason", row.method),
                Limit::Reason(text) => assert!(text.len() > 10, "{}: reason too short", row.method),
                Limit::Arm(probe) => {
                    let (params, catalogs) = probe();
                    assert!(
                        hard_limits(row.method, &params, &catalogs).is_err(),
                        "{}: its hostile probe {params} was not refused by hard_limits",
                        row.method
                    );
                }
            }
        }
    }
    #[test]
    fn a_read_only_method_row_does_not_claim_a_limit() {
        for row in method_policy().iter().filter(|r| !r.mutates && !operator::is_operator_method(r.method)) {
            assert!(matches!(row.limit, Limit::None), "{}", row.method);
        }
    }
    #[test]
    fn every_routed_method_on_an_ante_conversation_needs_tailscale_from_lan() {
        for method in ROUTED_METHODS {
            let mut store = operator::Store::open(&std::env::temp_dir().join(format!("policy-{}-{method}", std::process::id())));
            let params = json!({"conversationId":crate::desktop_compatibility::TEST_ANY_ID});
            let error = operator::gate_ante(&mut store, &HashMap::new(), operator::SourceKind::Lan, true, method, &params, 1_000).unwrap_err();
            assert_eq!(error, "requires Tailscale", "{method}");
        }
    }
    #[test]
    fn operator_methods_are_refused_from_lan() {
        for row in method_policy().iter().filter(|r| operator::is_operator_method(r.method)) {
            assert!(!row.lan_ok, "{}", row.method);
        }
    }
    #[test]
    fn mode_strings_are_matched_after_normalising() {
        let none = HashMap::new();
        for method in ["session.start", "session.configure"] {
            for bad in [
                json!("Full-Access"), json!(" full-access "), json!("full_access"), json!("FULLACCESS"),
                json!(""), json!(" "), json!(42), json!(true), json!(["supervised"]), json!({"mode":"supervised"}),
            ] {
                assert!(hard_limits(method, &json!({"runtimeMode":bad}), &none).is_err(), "{method} accepted {bad}");
            }
            for good in [json!("supervised"), json!("auto-accept-edits"), json!("auto"), json!(" AUTO "), json!(" Supervised "), Value::Null] {
                assert!(hard_limits(method, &json!({"runtimeMode":good}), &none).is_ok(), "{method} refused {good}");
            }
            assert!(hard_limits(method, &json!({}), &none).is_ok());
        }
    }
    #[test]
    fn git_flags_that_leave_the_machine_are_refused_in_any_truthy_shape() {
        let none = HashMap::new();
        for params in [
            json!({"action":"commit","push":1}),
            json!({"action":"commit","push":"true"}),
            json!({"action":"commit","push":"false"}),
            json!({"action":"commit","createPr":{}}),
            json!({"action":"commit","createPr":[]}),
            json!({"action":"commit","push":true,"createPr":true}),
            json!({"action":"Push"}),
            json!({"action":"sync"}),
            json!({"action":"pr"}),
            json!({"action":"createPr"}),
            json!({}),
        ] {
            assert!(hard_limits("project.gitAction", &params, &none).is_err(), "{params}");
        }
    }
    /// The LAN tier (owner decision, G1), pinned method by method. Over LAN a phone may pair, watch, stop
    /// and use ordinary project sessions, under the same clamps as over Tailscale. The chief, the Antes,
    /// the operator RPCs and approvals stay Tailscale-only; so do project git actions, rename and archive.
    /// This list is written out here on purpose: it is the owner's decision, not derived from LAN_METHODS.
    const LAN_TIER: [&str; 24] = [
        "device.enroll", "device.leave", "workspace.list", "sessions.list", "conversation.watch",
        "conversation.read", "conversation.older", "models.list", "accounts.usage",
        "project.changes", "project.worktrees", "project.files", "project.file", "project.search",
        "project.fileHighlight", "project.git",
        "session.start", "session.configure", "conversation.send", "session.answerQuestion",
        "session.keepQuestionOpen", "session.resumeUsage", "session.resumeUsageAtReset", "session.cancel",
    ];
    #[test]
    fn the_lan_tier_is_pinned_method_by_method() {
        use operator::SourceKind;
        let mut seen = Vec::new();
        for row in method_policy() {
            let expected = LAN_TIER.contains(&row.method);
            assert_eq!(row.lan_ok, expected, "{}: the policy table and the owner's LAN tier differ", row.method);
            // Over LAN: the router's gate serves exactly the tier. Operator methods are refused by
            // `operator::call` itself (see operator_methods_are_refused_from_lan), so the gate may pass them.
            if !operator::is_operator_method(row.method) {
                assert_eq!(lan_gate(SourceKind::Lan, row.method).is_ok(), expected, "{} over LAN", row.method);
            }
            // Tailscale is never restricted by the gate.
            assert!(lan_gate(SourceKind::Tailscale, row.method).is_ok(), "{} over Tailscale", row.method);
            seen.push(row.method);
        }
        assert_eq!(LAN_METHODS.len(), LAN_TIER.len());
        for method in LAN_METHODS {
            assert!(LAN_TIER.contains(method), "{method} is served over LAN but is not in the owner's tier");
        }
        // An unknown method is not served over LAN either.
        assert_eq!(lan_gate(SourceKind::Lan, "session.futureThing").unwrap_err(), "requires Tailscale");
        for method in LAN_TIER {
            assert!(seen.contains(&method), "{method} is in the tier but not in the policy table");
        }
    }
    /// A `session.start` status check names only the project: it is answered by the project's
    /// owner window, about the session derived from the command ID.
    #[test]
    fn command_status_for_a_start_resolves_by_project_and_the_derived_session() {
        let catalogs = HashMap::from([
            ("other".to_string(), json!({"projects":[{"id":"p2"}],"sessions":[]})),
            ("main".to_string(), json!({"projects":[{"id":"p1"}],"sessions":[]})),
        ]);
        let target = "dev:rq1";
        let routed = status_params("session.start", target, &json!({"projectId":"p1"}), &catalogs).unwrap();
        assert_eq!(routed["sessionIds"], json!([session_id(target)]));
        assert_eq!(routed["projectId"], "p1");
        assert!(routed.get("conversationId").is_none());
        // The route the router takes for it, and the owner it finds.
        assert!(routed["projectId"].is_string());
        assert_eq!(pick_owner(&catalogs, "project.changes", "p1").as_deref(), Some("main"));
        // No project named: nothing to ask; a send without its conversation known: nothing either.
        assert!(status_params("session.start", target, &json!({}), &catalogs).is_none());
        assert!(status_params("conversation.send", target, &json!({}), &catalogs).is_none());
        assert!(status_params("session.cancel", target, &json!({"projectId":"p1"}), &catalogs).is_none());
    }
    #[test]
    fn a_send_retry_before_the_late_reply_is_acknowledged_only_on_proof() {
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        {
            let mut inner = host.inner.lock().unwrap();
            assert!(
                !reply_wait_over(&inner.pending, DEVICE_CMD),
                "the phone still waits"
            );
            assert_eq!(
                end_reply_wait(&mut inner.pending, "r0", true, &mut reply),
                None
            );
            assert!(reply_wait_over(&inner.pending, DEVICE_CMD));
            let mut ledger = host.ledger.lock().unwrap();
            assert_eq!(
                ledger.check(DEVICE_CMD, "digest"),
                Ok(ledger::Verdict::Rerun)
            );
            // The window does not show the message yet: no acknowledgement, no code, still open.
            let missing =
                json!({"ok":true,"result":{"checked":true,"found":false,"sessionId":"s"}});
            let answer = receipt_reply(&missing, lifecycle::STILL_WORKING);
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                true,
                &answer,
            );
            assert_eq!(
                split_error(&reply_failure(true, &answer)),
                (None, None, lifecycle::STILL_WORKING)
            );
            assert_eq!(ledger.status(DEVICE_CMD), "dispatched");
            // Now it does: the retry is acknowledged.
            let found = json!({"ok":true,"result":{"checked":true,"found":true,"where":"turn","sessionId":"s"}});
            let answer = receipt_reply(&found, lifecycle::STILL_WORKING);
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                true,
                &answer,
            );
            assert_eq!(ledger.status(DEVICE_CMD), "completed");
        }
        // The first attempt's own reply comes last and changes nothing.
        host.deliver_reply("w1", "r0", json!({"ok":false,"error":"late"}));
        assert!(host.inner.lock().unwrap().pending.is_empty());
        assert_eq!(
            host.ledger.lock().unwrap().check(DEVICE_CMD, "digest"),
            Ok(ledger::Verdict::Replay(json!({"sessionId":"s"})))
        );
    }
    #[test]
    fn an_open_send_is_looked_up_only_in_another_mode_and_not_kept_forever() {
        assert_eq!(sent_mode(&json!({"shownMode":"full-access"})), "supervised");
        assert_eq!(sent_mode(&json!({"text":"hi"})), Value::Null);
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        {
            let mut inner = host.inner.lock().unwrap();
            let mut ledger = host.ledger.lock().unwrap();
            ledger.handed_over(DEVICE_CMD, json!("auto"), 1_000);
            let expired = 1_001 + LATE_REPLY_MS;
            drop_stale_waits(&mut inner.pending, &ledger, expired);
            assert!(
                inner.pending.contains_key("r0"),
                "a phone still waits for it"
            );
            end_reply_wait(&mut inner.pending, "r0", true, &mut reply);
            drop_stale_waits(&mut inner.pending, &ledger, expired - 1);
            assert!(inner.pending.contains_key("r0"));
            drop_stale_waits(&mut inner.pending, &ledger, expired);
            assert!(inner.pending.is_empty());
            // Still open and pinned. The unchanged retry is handed over; another mode is a lookup.
            assert_eq!(
                ledger.check(DEVICE_CMD, "digest"),
                Ok(ledger::Verdict::Rerun)
            );
            assert_eq!(
                inner.dispatched.get(DEVICE_CMD).map(String::as_str),
                Some("w1")
            );
            assert!(!ledger.handed_in_other_mode(DEVICE_CMD, &json!("auto")));
            assert!(ledger.handed_in_other_mode(DEVICE_CMD, &json!("supervised")));
        }
        // A late failure means the window has no receipt: a retry in another mode may be handed over.
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        host.ledger
            .lock()
            .unwrap()
            .handed_over(DEVICE_CMD, json!("auto"), 1_000);
        end_reply_wait(
            &mut host.inner.lock().unwrap().pending,
            "r0",
            true,
            &mut reply,
        );
        host.deliver_reply("w1", "r0", json!({"ok":false,"error":"not accepted"}));
        let ledger = host.ledger.lock().unwrap();
        assert!(!ledger.handed_in_other_mode(DEVICE_CMD, &json!("supervised")));
        assert_eq!(
            ledger.check(DEVICE_CMD, "digest"),
            Ok(ledger::Verdict::Rerun)
        );
    }
    #[test]
    fn an_ended_reply_wait_keeps_only_a_claimed_send() {
        for (acked, handed_send, kept) in [
            (true, true, true),
            (false, true, false),
            (true, false, false),
        ] {
            let (host, _, _) = fixture();
            let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, acked);
            let mut inner = host.inner.lock().unwrap();
            assert_eq!(
                end_reply_wait(&mut inner.pending, "r0", handed_send, &mut reply),
                None
            );
            assert_eq!(inner.pending.contains_key("r0"), kept);
        }
        // A reply that landed as the wait ran out is used, not lost.
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        let answer = json!({"ok":true,"result":{"sessionId":"s"}});
        assert!(host.deliver_reply("w1", "r0", answer.clone()));
        let mut inner = host.inner.lock().unwrap();
        assert_eq!(
            end_reply_wait(&mut inner.pending, "r0", true, &mut reply),
            Some(answer)
        );
        // A window that goes away with a kept send leaves it unknown.
        drop(inner);
        let (host, _, _) = fixture();
        let mut reply = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        end_reply_wait(
            &mut host.inner.lock().unwrap().pending,
            "r0",
            true,
            &mut reply,
        );
        host.window_gone(
            "w1",
            lifecycle::NOT_RUN_CLOSED,
            lifecycle::UNKNOWN_CLOSED,
            "closed",
        );
        assert_eq!(host.ledger.lock().unwrap().status(DEVICE_CMD), "unknown");
    }
    #[test]
    fn an_unknown_shown_mode_is_supervised_and_a_missing_one_stays_missing() {
        let settled = |method: &str, mut params: Value| {
            settle_shown_mode(method, &mut params);
            params
        };
        for mode in ["supervised", "auto-accept-edits", "auto"] {
            let params = json!({"conversationId":"c","shownMode":mode});
            assert_eq!(settled("conversation.send", params.clone()), params);
        }
        for mode in [json!("full-access"), json!("AUTO"), json!(""), json!(null), json!(2), json!({})] {
            assert_eq!(settled("conversation.send", json!({"shownMode":mode}))["shownMode"], "supervised");
        }
        assert_eq!(settled("conversation.send", json!({"text":"hi"})), json!({"text":"hi"}));
        assert_eq!(settled("session.start", json!({"shownMode":"x"})), json!({"shownMode":"x"}));
    }
    #[test]
    fn a_send_retry_after_a_mode_change_is_acknowledged_and_keeps_its_receipt() {
        let method = "conversation.send";
        let sent = json!({"conversationId":"s","text":"hi","shownMode":"auto"});
        let retried = json!({"conversationId":"s","text":"hi","shownMode":"supervised"});
        let digest = ledger::input_digest(method, &sent);
        let cases = [
            (
                json!({"id":"s","runtimeMode":"full-access","busy":false}),
                FULL_ACCESS_REFUSAL,
                "turn",
            ),
            (
                json!({"id":"s","runtimeMode":"auto","busy":true,"turnMode":"auto","phoneCap":"supervised"}),
                ABOVE_CAP_REFUSAL,
                "queued",
            ),
        ];
        for (changed, refused, place) in cases {
            let (host, _, _) = fixture();
            let attempt = |id: &str, retry: bool| {
                let (send, receive) = oneshot::channel();
                let mut inner = host.inner.lock().unwrap();
                inner.dispatched.insert(DEVICE_CMD.into(), "w1".into());
                inner.pending.insert(
                    id.into(),
                    Pending {
                        device_id: DEVICE_CMD.split_once(':').unwrap().0.into(),
                        window: "w1".into(),
                        reply: send,
                        command_id: Some(DEVICE_CMD.into()),
                        acked: true,
                        retry,
                    },
                );
                receive
            };
            // The first attempt is allowed and claimed by w1; its reply is lost.
            {
                let mut inner = host.inner.lock().unwrap();
                inner.catalogs.insert(
                    "w1".into(),
                    json!({"sessions":[{"id":"s","runtimeMode":"auto","busy":false}]}),
                );
                assert!(hard_limits(method, &sent, &inner.catalogs).is_ok());
                let mut ledger = host.ledger.lock().unwrap();
                ledger.accept(DEVICE_CMD, &digest, 1).unwrap();
                ledger.dispatched(DEVICE_CMD).unwrap();
            }
            let _first = attempt("r0", false);
            host.inner.lock().unwrap().pending.remove("r0");

            // The mode changes, and the phone retries under the same ID with the mode it shows now.
            {
                let mut inner = host.inner.lock().unwrap();
                inner
                    .catalogs
                    .insert("w1".into(), json!({"sessions":[changed]}));
                let retry_digest = ledger::input_digest(method, &retried);
                assert_eq!(
                    host.ledger.lock().unwrap().check(DEVICE_CMD, &retry_digest),
                    Ok(ledger::Verdict::Rerun)
                );
                let error = hard_limits(method, &retried, &inner.catalogs).unwrap_err();
                assert_eq!(error, refused);
                // Only a read goes out, to the window that has the message.
                assert_eq!(
                    refused_send_lookup(true, &error, DEVICE_CMD, &retried, &inner.catalogs),
                    Some(
                        json!({"target":DEVICE_CMD,"method":method,"conversationId":"s","sessionIds":["s"]})
                    )
                );
                assert_eq!(
                    settle_owner(
                        &inner,
                        "w2".into(),
                        "conversation.read",
                        "s",
                        Some(DEVICE_CMD),
                        |_| true,
                        10
                    ),
                    Ok("w1".to_string())
                );
            }
            let mut reply = attempt("r1", true);
            let evidence = json!({"checked":true,"found":true,"where":place,"sessionId":"s"});
            assert!(host.deliver_reply("w1", "r1", json!({"ok":true,"result":evidence})));
            let answer = receipt_reply(&reply.try_recv().unwrap(), refused);
            assert_eq!(answer, json!({"ok":true,"result":{"sessionId":"s"}}));
            let mut inner = host.inner.lock().unwrap();
            let mut ledger = host.ledger.lock().unwrap();
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                true,
                &answer,
            );

            // The receipt is kept: later retries replay it and no window is asked again.
            assert_eq!(ledger.status(DEVICE_CMD), "completed");
            assert!(!inner.dispatched.contains_key(DEVICE_CMD));
            for _ in 0..2 {
                assert_eq!(
                    ledger.check(DEVICE_CMD, &ledger::input_digest(method, &retried)),
                    Ok(ledger::Verdict::Replay(json!({"sessionId":"s"})))
                );
            }
            // Another message under the same ID is still refused.
            let other = json!({"conversationId":"s","text":"bye","shownMode":"supervised"});
            assert_eq!(
                ledger.check(DEVICE_CMD, &ledger::input_digest(method, &other)),
                Err(ledger::ID_REUSED.to_string())
            );
        }
    }
    /// Uses only interfaces older than the late-reply fix, so it compiles without it (and fails there).
    #[test]
    fn a_late_send_reply_is_kept_and_replayed_after_the_shown_mode_changes() {
        let method = "conversation.send";
        let message =
            |text: &str, mode: &str| json!({"conversationId":"s","text":text,"shownMode":mode});
        let digest = |text: &str, mode: &str| ledger::input_digest(method, &message(text, mode));
        let (host, _, _) = fixture();
        host.inner
            .lock()
            .unwrap()
            .config
            .devices
            .push(phone(DEVICE_CMD.split_once(':').unwrap().0));
        {
            let mut ledger = host.ledger.lock().unwrap();
            ledger.accept(DEVICE_CMD, &digest("hi", "auto"), 1).unwrap();
            ledger.dispatched(DEVICE_CMD).unwrap();
        }
        let (send, receive) = oneshot::channel();
        {
            let mut inner = host.inner.lock().unwrap();
            inner.dispatched.insert(DEVICE_CMD.into(), "w1".into());
            inner.pending.insert(
                "r0".into(),
                Pending {
                    device_id: DEVICE_CMD.split_once(':').unwrap().0.into(),
                    window: "w1".into(),
                    reply: send,
                    command_id: Some(DEVICE_CMD.into()),
                    acked: false,
                    retry: false,
                },
            );
            assert!(claim(&mut inner, "w1", "r0"));
        }
        // Nobody waits for the reply any more; then the window answers.
        drop(receive);
        let late = json!({"ok":true,"result":{"sessionId":"s"}});
        assert!(!host.deliver_reply("w2", "r0", late.clone()));
        assert_eq!(host.ledger.lock().unwrap().status(DEVICE_CMD), "dispatched");
        host.deliver_reply("w1", "r0", late);

        let inner = host.inner.lock().unwrap();
        let ledger = host.ledger.lock().unwrap();
        assert_eq!(ledger.status(DEVICE_CMD), "completed");
        assert!(!inner.dispatched.contains_key(DEVICE_CMD));
        assert!(!in_flight(&inner.pending, DEVICE_CMD));
        // The unchanged retry and the one with another mode both get the receipt.
        for mode in ["auto", "supervised"] {
            assert_eq!(
                ledger.check(DEVICE_CMD, &digest("hi", mode)),
                Ok(ledger::Verdict::Replay(json!({"sessionId":"s"})))
            );
        }
        // Another message under this ID is refused; the same text under a new ID is a new message.
        assert_eq!(
            ledger.check(DEVICE_CMD, &digest("bye", "supervised")),
            Err(ledger::ID_REUSED.to_string())
        );
        let new_id = format!("{DEVICE_CMD}-new");
        assert_eq!(
            ledger.check(&new_id, &digest("hi", "supervised")),
            Ok(ledger::Verdict::Run)
        );
    }
    #[test]
    fn a_late_reply_without_a_receipt_leaves_the_send_open() {
        for reply in [
            json!({"ok":false,"error":"Desktop could not accept the message"}),
            json!({"ok":false,"error":"Could not save","afterSubmit":true}),
            json!({"ok":true,"result":{"pending":true}}),
            json!({"ok":true,"result":{"checked":true,"found":false,"sessionId":"s"}}),
        ] {
            let (host, _, _) = fixture();
            drop(dispatch(&host, "r0", "w1", DEVICE_CMD, true));
            host.deliver_reply("w1", "r0", reply.clone());
            let inner = host.inner.lock().unwrap();
            let ledger = host.ledger.lock().unwrap();
            assert_eq!(
                ledger.check(DEVICE_CMD, "digest"),
                Ok(ledger::Verdict::Rerun),
                "{reply}"
            );
            assert_eq!(
                inner.dispatched.get(DEVICE_CMD).map(String::as_str),
                Some("w1")
            );
        }
    }
    #[test]
    fn a_refused_send_retry_without_proof_of_receipt_stays_open_and_unacknowledged() {
        let (host, _, _) = fixture();
        let _first = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        let mut inner = host.inner.lock().unwrap();
        inner.pending.clear();
        let mut ledger = host.ledger.lock().unwrap();
        for reply in [
            json!({"ok":true,"result":{"checked":true,"found":false,"where":null,"sessionId":"s"}}),
            json!({"ok":true,"result":{"checked":false}}),
            json!({"ok":true,"result":{"checked":true,"found":true,"where":"session","sessionId":"s"}}),
            json!({"ok":false,"error":"Could not read the session"}),
        ] {
            let answer = receipt_reply(&reply, FULL_ACCESS_REFUSAL);
            assert_eq!(answer, json!({"ok":false,"error":FULL_ACCESS_REFUSAL}));
            settle_reply(
                &mut ledger,
                &mut inner.dispatched,
                DEVICE_CMD,
                true,
                &answer,
            );
            // Not freed to run as new, still pinned, and no code the phone could settle on.
            assert_eq!(
                ledger.check(DEVICE_CMD, "digest"),
                Ok(ledger::Verdict::Rerun)
            );
            assert_eq!(
                inner.dispatched.get(DEVICE_CMD).map(String::as_str),
                Some("w1")
            );
            assert_eq!(
                split_error(&reply_failure(true, &answer)),
                (None, None, FULL_ACCESS_REFUSAL)
            );
        }
        // A first attempt, and a refusal that is not about the mode, get no lookup.
        let params = json!({"conversationId":"s","text":"hi"});
        assert!(refused_send_lookup(
            false,
            FULL_ACCESS_REFUSAL,
            DEVICE_CMD,
            &params,
            &inner.catalogs
        )
        .is_none());
        assert!(
            refused_send_lookup(true, REMOTE_REFUSAL, DEVICE_CMD, &params, &inner.catalogs)
                .is_none()
        );
        // A lost window stays unknown.
        let lost = json!({"ok":false,"error":lifecycle::UNKNOWN_CLOSED,"outcome":"unknown"});
        assert_eq!(receipt_reply(&lost, FULL_ACCESS_REFUSAL), lost);
        // The first attempt's own refusal still frees the ID and is coded.
        let failed = json!({"ok":false,"error":FULL_ACCESS_REFUSAL});
        settle_reply(
            &mut ledger,
            &mut inner.dispatched,
            DEVICE_CMD,
            false,
            &failed,
        );
        assert_eq!(ledger.check(DEVICE_CMD, "digest"), Ok(ledger::Verdict::Run));
        assert!(!inner.dispatched.contains_key(DEVICE_CMD));
        assert_eq!(
            split_error(&reply_failure(false, &failed)).1,
            Some("failed")
        );
    }
    #[cfg(feature = "phone-pairing")]
    #[test]
    fn an_open_send_retry_is_still_held_to_current_ante_access() {
        let (host, _, _) = fixture();
        let _first = dispatch(&host, "r0", "w1", DEVICE_CMD, true);
        let mut inner = host.inner.lock().unwrap();
        inner.config.operator_link = true;
        inner.catalogs.insert("w1".into(), json!({
            "sessions":[{"id":"app-ante-session-1"}],
            (crate::desktop_compatibility::AGENTS):[{"id":"chief","sessionId":"ante-session"}], "chiefAnteId":"chief"
        }));
        let params = json!({"conversationId":"app-ante-session-1","text":"hi"});
        let retry = |source| {
            let verdict = host
                .ledger
                .lock()
                .unwrap()
                .check(DEVICE_CMD, "digest")
                .unwrap();
            authorize_verdict(&host, &inner, source, "conversation.send", &params, verdict)
        };
        assert_eq!(
            retry(operator::SourceKind::Lan).unwrap_err(),
            "requires Tailscale"
        );
        assert_eq!(host.ledger.lock().unwrap().status(DEVICE_CMD), "dispatched");
        assert_eq!(
            retry(operator::SourceKind::Tailscale),
            Ok(ledger::Verdict::Rerun)
        );
    }
    /// `command.status` stays Tailscale-only (OPERATOR_LINK_CONTRACT.md, "Checking a command over
    /// LAN"): a LAN phone gets the stable `tailscale_required` refusal, which it turns into
    /// "Open Ante Desktop to check this message" and keeps the next send held back.
    #[test]
    fn command_status_is_refused_over_lan_with_a_stable_code() {
        use operator::SourceKind;
        let error = lan_gate(SourceKind::Lan, "command.status").unwrap_err();
        assert_eq!(compat::error_code(&error), "tailscale_required");
        assert!(lan_gate(SourceKind::Tailscale, "command.status").is_ok());
    }
    #[cfg(feature = "phone-pairing")]
    #[test]
    fn completed_send_rechecks_current_ante_access_without_consuming_the_receipt() {
        let (host, _, _) = fixture();
        let mut inner = host.inner.lock().unwrap();
        inner.catalogs.insert("main".into(), json!({
            "sessions":[{"id":"plain"},{"id":"ante-session"},{"id":"app-ante-session-1"}],
            (crate::desktop_compatibility::AGENTS):[{"id":"chief","sessionId":"ante-session"}], "chiefAnteId":"chief"
        }));
        let method = "conversation.send";
        for conversation in [crate::desktop_compatibility::TEST_CHIEF_ID, "app-ante-session-1", "plain"] {
            let params = json!({"conversationId":conversation,"text":"test"});
            let digest = ledger::input_digest(method, &params);
            let receipt = json!({"sessionId":conversation});
            let mut ledger = host.ledger.lock().unwrap();
            ledger.accept(DEVICE_CMD, &digest, 1).unwrap();
            ledger.dispatched(DEVICE_CMD).unwrap();
            ledger.complete(DEVICE_CMD, &receipt);
            drop(ledger);
            let retry = |inner: &Inner, source| {
                let verdict = host.ledger.lock().unwrap().check(DEVICE_CMD, &digest).unwrap();
                authorize_verdict(&host, inner, source, method, &params, verdict)
            };
            inner.config.operator_link = true;
            let expected = Ok(ledger::Verdict::Replay(receipt));
            let lan = retry(&inner, SourceKind::Lan);
            if conversation == "plain" {
                assert_eq!(lan, expected);
            } else {
                assert_eq!(lan.unwrap_err(), "requires Tailscale");
            }
            if conversation == crate::desktop_compatibility::TEST_CHIEF_ID {
                inner.config.operator_link = false;
                assert_eq!(retry(&inner, SourceKind::Tailscale).unwrap_err(), operator::LINK_OFF);
                inner.config.operator_link = true;
            }
            assert_eq!(retry(&inner, SourceKind::Tailscale), expected);
            host.ledger.lock().unwrap().forget(DEVICE_CMD);
        }
    }
    #[test]
    fn over_lan_ordinary_sessions_work_and_the_chief_and_antes_do_not() {
        use operator::SourceKind;
        let catalogs = HashMap::from([(
            "main".to_string(),
            json!({"projects":[{"id":"p"}],
                   "sessions":[{"id":"plain"},{"id":"ante-session"},{"id":"app-ante-session-1"},{"id":"app-app-ante-session-1-2"}],
                   (crate::desktop_compatibility::AGENTS):[{"id":"chief","name":"Ante","sessionId":"ante-session"}],
                   "chiefAnteId":"chief"}),
        )]);
        let gate = |source, method: &str, conversation: &str| {
            let mut store = operator::Store::open(&std::env::temp_dir().join(format!("lan-{}-{method}-{conversation}", std::process::id())));
            operator::gate_ante(&mut store, &catalogs, source, true, method, &json!({"conversationId":conversation}), 1_000)
        };
        for method in LAN_TIER.iter().filter(|m| !matches!(**m, "device.enroll" | "device.leave" | "workspace.list" | "sessions.list")) {
            // An ordinary project session: served over LAN.
            assert!(gate(SourceKind::Lan, method, "plain").is_ok(), "{method} on a plain session");
            // The chief's conversation, the Ante's session, what it started and what those started: Tailscale only.
            for conversation in [crate::desktop_compatibility::TEST_CHIEF_ID, "ante-session", "app-ante-session-1", "app-app-ante-session-1-2"] {
                assert_eq!(gate(SourceKind::Lan, method, conversation).unwrap_err(), "requires Tailscale", "{method} on {conversation}");
                assert!(gate(SourceKind::Tailscale, method, conversation).is_ok(), "{method} on {conversation} over Tailscale");
            }
        }
        // The catalog a LAN phone is served has no Antes, no chief, and none of their sessions.
        let mut catalog = catalogs["main"].clone();
        lan_view(&mut catalog, &catalogs);
        assert_eq!(catalog[crate::desktop_compatibility::AGENTS], json!([]));
        assert!(catalog["chiefAnteId"].is_null());
        let ids: Vec<&str> = catalog["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["plain"]);
        // The operator RPCs are refused from LAN whatever the opt-in.
        let mut store = operator::Store::open(&std::env::temp_dir().join(format!("lan-op-{}", std::process::id())));
        for method in operator::METHODS {
            let error = operator::call(&mut store, &catalogs, SourceKind::Lan, true, method, &json!({}), 1_000).unwrap_err();
            assert_eq!(error, "requires Tailscale", "{method}");
        }
    }
    #[test]
    fn a_lan_phone_is_not_shown_sessions_an_ante_or_a_habit_run_started() {
        let catalogs = HashMap::from([(
            "main".to_string(),
            json!({"projects":[],(crate::desktop_compatibility::AGENTS):[],"chiefAnteId":null,
                   "sessions":[{"id":"plain"},{"id":"app-run-9-x","anteId":"a1"},{"id":"run-9","anteId":"a1"},{"id":"old","anteId":"archived"}]}),
        )]);
        let mut catalog = catalogs["main"].clone();
        lan_view(&mut catalog, &catalogs);
        let ids: Vec<&str> = catalog["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["plain"]);
    }
    /// F9: what a LAN phone is shown and may watch of a habit's session once only the archive names its Ante.
    fn lan_after_cold_start(conn: &rusqlite::Connection) {
        use crate::session_owners::{owners, AnteConversation};
        let ids = ["plain", "app-plain-1", "app-run-1-req", "app-app-run-1-req-2"];
        let antes = vec![AnteConversation { id: "a1".into(), session_id: "conv".into() }];
        let found = owners(conn, antes, ids.iter().map(|id| id.to_string()).collect()).unwrap();
        // The Ante by name, not just "an Ante's".
        assert_eq!(found["app-run-1-req"], "a1");
        assert_eq!(found["app-app-run-1-req-2"], "a1");
        // As `mobileCatalog` publishes it.
        let sessions: Vec<Value> = ids
            .iter()
            .map(|id| match found.get(*id) {
                Some(ante) => json!({"id":id,"anteId":ante}),
                None => json!({"id":id}),
            })
            .collect();
        let (host, _, _) = fixture();
        host.publish("main", json!({"projects":[],(crate::desktop_compatibility::AGENTS):[{"id":"a1","sessionId":"conv"}],"chiefAnteId":"a1","sessions":sessions})).unwrap();
        let inner = host.inner.lock().unwrap();
        let mut shown = inner.catalogs["main"].clone();
        lan_view(&mut shown, &inner.catalogs);
        let shown: Vec<&str> = shown["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(shown, ["plain", "app-plain-1"]);
        let mut store = host.operator.lock().unwrap();
        for method in ["conversation.watch", "conversation.read", "conversation.older", "conversation.send"] {
            let mut gate = |id: &str| operator::gate_ante(&mut store, &inner.catalogs, SourceKind::Lan, true, method, &json!({"conversationId":id}), 1);
            assert_eq!(gate("app-run-1-req").unwrap_err(), operator::REQUIRES_TAILSCALE, "{method}");
            assert_eq!(gate("app-app-run-1-req-2").unwrap_err(), operator::REQUIRES_TAILSCALE, "{method}");
            assert!(gate("plain").is_ok() && gate("app-plain-1").is_ok(), "{method}");
        }
    }
    /// A copy that a window makes of a chat another one has (`refusedChats.ts`) is whoever's the chat was.
    #[test]
    fn the_copy_of_an_antes_chat_stays_off_the_lan() {
        use crate::session_owners::{note_launch, owners, AnteConversation};
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        note_launch(&conn, "app-run-1-req", "run-1", Some("a1".into())).unwrap();
        project_sessions(&conn);
        note_launch(&conn, "app-conv-antecopy-0a1b2c3d", "conv", Some("a1".into())).unwrap();
        note_launch(&conn, "app-reset-antecopy-0a1b2c3d", "reset", Some("unknown".into())).unwrap();
        let ids = ["app-plain-copy-0a1b2c3d", "app-app-run-1-req-copy-0a1b2c3d", "app-conv-antecopy-0a1b2c3d", "app-reset-antecopy-0a1b2c3d", "app-deleted-copy-0a1b2c3d"];
        let antes = vec![AnteConversation { id: "a1".into(), session_id: "conv".into() }];
        let found = owners(&conn, antes, ids.iter().map(|id| id.to_string()).collect()).unwrap();
        let sessions: Vec<Value> = ids.iter().map(|id| match found.get(*id) {
            Some(ante) => json!({"id":id,"anteId":ante}),
            None => json!({"id":id}),
        }).collect();
        let (host, _, _) = fixture();
        host.publish("main", json!({"projects":[],(crate::desktop_compatibility::AGENTS):[{"id":"a1","sessionId":"conv"}],"chiefAnteId":"a1","sessions":sessions})).unwrap();
        let inner = host.inner.lock().unwrap();
        let mut shown = inner.catalogs["main"].clone();
        lan_view(&mut shown, &inner.catalogs);
        assert_eq!(shown["sessions"], json!([{"id":"app-plain-copy-0a1b2c3d"}]));
        let mut operators = host.operator.lock().unwrap();
        for method in ["conversation.watch", "conversation.read", "conversation.older", "conversation.send"] {
            for id in &ids[1..] {
                let refused = operator::gate_ante(&mut operators, &inner.catalogs, SourceKind::Lan, true, method, &json!({"conversationId":id}), 1);
                assert_eq!(refused.unwrap_err(), operator::REQUIRES_TAILSCALE, "{method} {id}");
            }
        }
    }
    fn saved(id: &str, blocks: Value) -> crate::session_store::SessionUpsert {
        serde_json::from_value(json!({
            "id":id, "cwd":"/tmp/p", "harness":"codex", "model":"m", "modelSettings":{}, "runtimeMode":"default",
            "title":"T", "blocks":blocks
        }))
        .unwrap()
    }
    /// The Ante's chat with a habit's report first and more turns after it than one page holds.
    fn chat_past_the_report(conn: &rusqlite::Connection) {
        let mut blocks = vec![json!({"id":"report","role":"assistant","text":"Started a session.",(crate::desktop_compatibility::HABIT):{"id":"h","name":"H","at":1},
            (crate::desktop_compatibility::SPAWNED):[{"sessionId":"app-run-1-req","cwd":"/tmp/p","title":"T","harness":"codex","model":"m"}]})];
        blocks.extend((0..15).map(|i| json!({"id":format!("u{i}"),"role":"user","text":"next"})));
        crate::ante_transcript::upsert_with_mode(conn, &saved("conv", json!(blocks)), None, None, true, false).unwrap();
        let loaded = crate::ante_transcript::page(conn, "conv", None, None).unwrap().blocks;
        assert!(loaded.iter().all(|block| block["id"] != "report"), "the launch card is not on the loaded page");
    }
    fn project_sessions(conn: &rusqlite::Connection) {
        for id in ["plain", "app-plain-1", "app-run-1-req", "app-app-run-1-req-2"] {
            crate::session_store::upsert_session(conn, &saved(id, json!([{"id":"u","role":"user","text":"go"}]))).unwrap();
        }
    }
    #[test]
    fn a_habits_session_stays_off_the_lan_after_its_run_and_its_launch_card_are_gone() {
        let dir = std::env::temp_dir().join(format!("ante-owners-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let open = || crate::session_store::SessionStore::open(dir.join("test.db")).unwrap();
        {
            let store = open();
            let conn = store.lock_conn().unwrap();
            // The habit run `run-1` starts it; the run itself is never saved.
            crate::session_owners::note_launch(&conn, "app-run-1-req", "run-1", Some("a1".into())).unwrap();
            project_sessions(&conn);
            chat_past_the_report(&conn);
        }
        let store = open();
        lan_after_cold_start(&store.lock_conn().unwrap());
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn a_habits_session_from_a_released_version_is_recovered_from_the_archive() {
        let dir = std::env::temp_dir().join(format!("ante-owners-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let open = || crate::session_store::SessionStore::open(dir.join("test.db")).unwrap();
        {
            let store = open();
            let conn = store.lock_conn().unwrap();
            project_sessions(&conn);
            chat_past_the_report(&conn);
            // As a released version leaves the file.
            conn.execute("DROP TABLE session_owners", []).unwrap();
        }
        let store = open();
        let conn = store.lock_conn().unwrap();
        lan_after_cold_start(&conn);
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    // ---- F10: a watch ends when the phone may no longer have it ----
    const TAILNET: &str = "100.64.1.2";
    const LAN: &str = "192.168.1.9";
    /// A host with one paired phone, the link on, and a chief that started two sessions.
    fn watched_host() -> MobileHost {
        let (host, _, _) = fixture();
        host.policy.set(SourceRules { scope: ListenScope::TailscaleAndLan, ..SourceRules::default() }, &host.gate);
        host.inner.lock().unwrap().config.devices = vec![phone("d1")];
        host.set_operator_link(true).unwrap();
        host.publish("main", json!({"projects":[],"chiefAnteId":"chief",
            (crate::desktop_compatibility::AGENTS):[{"id":"chief","sessionId":"s-chief"},{"id":"other","sessionId":"s-other"}],
            "sessions":[{"id":"plain"},{"id":"app-s-chief-1"},{"id":"app-run-1","anteId":"chief"},{"id":"app-gone-1","anteId":"unknown"}]})).unwrap();
        host
    }
    fn watching(host: &MobileHost, conversation: &str, from: &str) -> tokio::sync::mpsc::Receiver<Value> {
        let (sink, frames) = tokio::sync::mpsc::channel(8);
        let mut inner = host.inner.lock().unwrap();
        let peer = inner.config.devices[0].fingerprint.clone();
        inner.watches.insert(conversation.into(), Watcher {
            window: "main".into(),
            peer,
            source: from.parse().unwrap(),
            conversation: conversation.into(),
            sink,
            stream: host_exec::Stream::default(),
        });
        frames
    }
    /// Ended: told why, sent nothing more, and the window is told to stop.
    fn assert_ended(host: &MobileHost, conversation: &str, frames: &mut tokio::sync::mpsc::Receiver<Value>, why: &str) {
        assert_eq!(host.push("main", conversation, &json!({"secret":1})).unwrap_err(), "gone", "{conversation}");
        assert_eq!(frames.try_recv().unwrap(), json!({"error":why}), "{conversation}");
        assert!(frames.try_recv().is_err(), "{conversation}");
    }
    #[test]
    fn turning_the_operator_link_off_ends_every_watch_of_the_chief_and_of_what_it_started() {
        let host = watched_host();
        let chiefs = [crate::desktop_compatibility::TEST_CHIEF_ID, "s-chief", "app-s-chief-1", "app-app-s-chief-1-2", "app-run-1", "app-gone-1"];
        let mut frames: Vec<_> = chiefs.iter().map(|id| (*id, watching(&host, id, TAILNET))).collect();
        let mut kept: Vec<_> = ["plain", "s-other"].iter().map(|id| (*id, watching(&host, id, TAILNET))).collect();
        for (id, frames) in &mut frames {
            host.push("main", id, &json!({"turns":[]})).unwrap();
            assert!(frames.try_recv().is_ok());
        }
        host.set_operator_link(false).unwrap();
        assert_eq!(host.inner.lock().unwrap().watches.len(), kept.len(), "ended at once, not at the next push");
        for (id, frames) in &mut frames {
            assert_ended(&host, id, frames, operator::LINK_OFF);
        }
        for (id, frames) in &mut kept {
            host.push("main", id, &json!({"turns":[]})).unwrap();
            assert!(frames.try_recv().is_ok(), "{id}");
        }
    }
    #[test]
    fn a_watch_with_a_full_queue_still_says_why_it_ended() {
        let endings: [(&str, fn(&MobileHost)); 2] = [
            (operator::LINK_OFF, |host| {
                host.set_operator_link(false).unwrap()
            }),
            ("closed", |host| {
                host.window_gone(
                    "main",
                    lifecycle::NOT_RUN_CLOSED,
                    lifecycle::UNKNOWN_CLOSED,
                    "closed",
                )
            }),
        ];
        for (why, end) in endings {
            let host = watched_host();
            let mut frames = watching(&host, "app-run-1", TAILNET);
            let room = frames.max_capacity();
            for n in 0..room {
                host.push("main", "app-run-1", &json!({"n":n})).unwrap();
            }
            assert_eq!(
                host.push("main", "app-run-1", &json!({})).unwrap_err(),
                "busy"
            );
            // Ends at once, without waiting for the phone.
            end(&host);
            assert!(host.inner.lock().unwrap().watches.is_empty());
            assert_eq!(
                host.push("main", "app-run-1", &json!({"secret":1}))
                    .unwrap_err(),
                "gone"
            );
            tauri::async_runtime::block_on(async {
                let wait = Duration::from_secs(5);
                for n in 0..room {
                    let frame = tokio::time::timeout(wait, frames.recv())
                        .await
                        .unwrap()
                        .unwrap();
                    assert_eq!(frame["n"], json!(n));
                }
                assert_eq!(
                    tokio::time::timeout(wait, frames.recv()).await.unwrap(),
                    Some(json!({"error":why}))
                );
                // The reason is the last frame, and the stream is let go.
                assert_eq!(
                    tokio::time::timeout(wait, frames.recv()).await.unwrap(),
                    None
                );
            });
        }
    }
    #[test]
    fn a_push_is_checked_against_what_the_phone_may_have_now() {
        // Each change is made behind the watch list's back: the push itself must notice.
        let host = watched_host();
        let mut child = watching(&host, "app-run-1", TAILNET);
        host.inner.lock().unwrap().config.operator_link = false;
        assert_ended(&host, "app-run-1", &mut child, operator::LINK_OFF);

        let host = watched_host();
        let mut plain = watching(&host, "plain", LAN);
        host.inner.lock().unwrap().config.devices.clear();
        assert_ended(&host, "plain", &mut plain, "Device revoked or not paired");

        let host = watched_host();
        let mut lan = watching(&host, "plain", LAN);
        let mut tailnet = watching(&host, "s-other", TAILNET);
        host.policy.set(SourceRules { scope: ListenScope::Tailscale, ..SourceRules::default() }, &host.gate);
        assert_ended(&host, "plain", &mut lan, "Mobile access disabled");
        host.push("main", "s-other", &json!({"turns":[]})).unwrap();
        assert!(tailnet.try_recv().is_ok());
    }
    #[test]
    fn a_watched_session_that_becomes_an_antes_ends_for_a_phone_that_may_not_have_it() {
        let host = watched_host();
        let mut lan = watching(&host, "plain", LAN);
        host.push("main", "plain", &json!({"turns":[]})).unwrap();
        assert!(lan.try_recv().is_ok());
        let owned = |ante: &str| json!({"projects":[],"chiefAnteId":"chief",(crate::desktop_compatibility::AGENTS):[{"id":"chief","sessionId":"s-chief"}],"sessions":[{"id":"plain","anteId":ante}]});
        host.publish("main", owned("other")).unwrap();
        assert!(host.inner.lock().unwrap().watches.is_empty());
        assert_ended(&host, "plain", &mut lan, operator::REQUIRES_TAILSCALE);

        // Over Tailscale only the chief's needs the opt-in.
        host.set_operator_link(false).unwrap();
        let mut tailnet = watching(&host, "plain", TAILNET);
        host.publish("main", owned("other")).unwrap();
        host.push("main", "plain", &json!({"turns":[]})).unwrap();
        assert!(tailnet.try_recv().is_ok());
        host.publish("main", owned("chief")).unwrap();
        assert_ended(&host, "plain", &mut tailnet, operator::LINK_OFF);
    }
    #[test]
    fn a_stored_integrity_key_must_decode_to_exactly_32_bytes() {
        assert!(operator::decode_key(&"ab".repeat(32)).is_some());
        for bad in ["".to_string(), "ab".repeat(31), "ab".repeat(33), "zz".repeat(32), "é".repeat(32)] {
            assert!(operator::decode_key(&bad).is_none(), "{bad}");
        }
    }
}
