//! Served plugins (Milestone J, J-2a): a plugin's `services[]` entry is a
//! local server the host supervises and the preview pane shows.
//!
//! * One instance per (plugin dir, service id, project). The host bind-probes
//!   a free `127.0.0.1` port and starts `run` in its own process group with the
//!   plugin command environment (never app tokens) plus `ANTE_SERVICE_ID`,
//!   `ANTE_SERVICE_HOST=127.0.0.1` and `ANTE_SERVICE_PORT`; cwd = the project
//!   (home outside one). stdout/stderr go to the plugin log.
//! * Ready when `GET http://127.0.0.1:<port><readyPath>` answers below 500
//!   within `startTimeoutSec`; otherwise the group is killed and the error
//!   carries the log tail. Concurrent starts of one key share a single spawn
//!   (a per-key gate), so there is no "stopped (duplicate)" loser.
//! * A service that was ready and then exits on its own is restarted with
//!   backoff (0.5 s, 2 s, 5 s; at most 3 per 2 minutes), logging
//!   `service.restart`; [`health`] (polled while its panel is open) restarts
//!   one that has not answered 3 polls in a row (a busy single-threaded
//!   server must not be killed for one slow reply). A stop is never restarted.
//! * Stopped (TERM to the group, KILL after 5 s) on disable / untrust / change
//!   / removal ([`crate::plugins`] calls [`stop`]), `plugin_service_stop`, and
//!   [`stop_all`] at app exit. A pid record per instance lets the next launch
//!   kill what a crashed app left behind ([`reap_orphans`]).
//! * Only active (valid, trusted, enabled) plugins may start one; the check is
//!   `crate::plugins::prepare_service_launch`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(crate) const HOST: &str = "127.0.0.1";
/// Emitted (no payload) whenever a service starts, becomes ready, exits or stops.
pub(crate) const SERVICES_EVENT: &str = "ante-plugin-services-changed";
const STOP_GRACE: Duration = Duration::from_secs(5);
const TAIL_BYTES: usize = 4096;
const POLL: Duration = Duration::from_millis(100);
/// How long one health probe waits for the ready path (shortened under test).
const HEALTH_PROBE: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(5) };
/// Consecutive failed health polls (one probe each, ~15 s apart) before a
/// running service is restarted.
pub(crate) const UNHEALTHY_POLLS: u32 = 3;
/// A restart that found its crashed instance replaced, stopped or the app
/// shutting down gives up with this message instead of spawning.
const SUPERSEDED: &str = "restart superseded";
/// Set by [`stop_all`]: no restart may spawn once the app is exiting.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
/// Pauses before automatic restarts 1, 2 and 3 of an unexpectedly exited service.
pub(crate) const RESTART_DELAYS: [Duration; 3] =
    [Duration::from_millis(500), Duration::from_secs(2), Duration::from_secs(5)];
pub(crate) const RESTART_WINDOW: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceState {
    Starting,
    Running,
    Exited,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct ServiceKey {
    /// Canonical plugin dir.
    pub plugin_dir: PathBuf,
    pub service_id: String,
    /// The project it runs for (None: outside any project).
    pub project: Option<PathBuf>,
}

/// Everything needed to start one instance (built by
/// `crate::plugins::prepare_service_launch` after the trust check).
#[derive(Debug, Clone)]
pub(crate) struct Launch {
    pub key: ServiceKey,
    pub plugin_id: String,
    /// The plugin's trust hash when it was checked: a changed plugin restarts.
    pub hash: String,
    pub exe: PathBuf,
    pub cwd: PathBuf,
    pub ready_path: String,
    pub timeout: Duration,
    pub log_dir: PathBuf,
    /// Where pid records go (None: none, for tests).
    pub pid_dir: Option<PathBuf>,
    pub path_env: Option<String>,
    /// Where to look again whether the plugin may still run, before it is started by itself (None: for tests).
    pub paths: Option<crate::plugins::Paths>,
}

impl Launch {
    /// Why this may not be started again: the plugin was turned off, is no longer trusted, changed, or is gone.
    fn refused(&self) -> Option<String> {
        let paths = self.paths.as_ref()?;
        match crate::plugins::prepare_service_launch(paths, self.key.project.as_deref(), &self.plugin_id, &self.key.service_id, None) {
            Err(why) => Some(why),
            Ok(now) => (now.hash != self.hash || now.key != self.key).then(|| "The plugin changed".into()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub plugin_id: String,
    pub service_id: String,
    pub state: ServiceState,
    /// `http://127.0.0.1:<port>` (no trailing slash; append a panel path).
    pub url: String,
    pub port: u16,
    pub project: Option<String>,
    pub started_at: i64,
    /// Why it exited or failed to start (with the log tail).
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub url: String,
    pub state: ServiceState,
}

struct Proc {
    child: Child,
    exited: bool,
}

struct Instance {
    key: ServiceKey,
    plugin_id: String,
    hash: String,
    port: u16,
    pid: u32,
    started_at: i64,
    proc: Mutex<Proc>,
    state: Mutex<ServiceState>,
    error: Mutex<Option<String>>,
    tail: Arc<Mutex<VecDeque<u8>>>,
    pid_file: Option<PathBuf>,
    log_dir: PathBuf,
    /// How it was started, so an automatic restart needs no new trust check.
    launch: Launch,
    /// Reached `Running` at least once (a crash before that is a failed start).
    was_ready: AtomicBool,
    /// Consecutive failed health polls of this instance (a new instance starts at 0).
    missed_polls: AtomicU32,
}

impl Instance {
    fn state(&self) -> ServiceState {
        *self.state.lock().unwrap()
    }

    fn url(&self) -> String {
        format!("http://{HOST}:{}", self.port)
    }

    fn tail_text(&self) -> String {
        let bytes: Vec<u8> = self.tail.lock().unwrap().iter().copied().collect();
        let text = String::from_utf8_lossy(&bytes);
        text.trim().to_string()
    }

    fn exited(&self) -> bool {
        self.proc.lock().unwrap().exited
    }

    fn set_exited(&self, error: Option<String>) {
        *self.state.lock().unwrap() = ServiceState::Exited;
        if error.is_some() {
            let mut slot = self.error.lock().unwrap();
            if slot.is_none() {
                *slot = error;
            }
        }
        notify();
    }

    fn status(&self) -> ServiceStatus {
        ServiceStatus {
            plugin_id: self.plugin_id.clone(),
            service_id: self.key.service_id.clone(),
            state: self.state(),
            url: self.url(),
            port: self.port,
            project: self.key.project.as_deref().map(crate::plugins::path_key),
            started_at: self.started_at,
            error: self.error.lock().unwrap().clone(),
        }
    }
}

static REGISTRY: LazyLock<Mutex<HashMap<ServiceKey, Arc<Instance>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NOTIFY: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

fn notify() {
    if let Some(notify) = NOTIFY.get() {
        notify();
    }
}

/// Called once at launch: emits [`SERVICES_EVENT`] on every state change and
/// kills services a crashed previous run left behind.
pub(crate) fn init(app: &tauri::AppHandle, pid_dir: &Path) {
    use tauri::Emitter;
    let handle = app.clone();
    let _ = NOTIFY.set(Box::new(move || {
        let _ = handle.emit(SERVICES_EVENT, ());
    }));
    let dir = pid_dir.to_path_buf();
    std::thread::spawn(move || reap_orphans(&dir));
}

// ---------------------------------------------------------------------------
// Process helpers

#[cfg(unix)]
fn signal_group(pid: u32, signal: libc::c_int) {
    // SAFETY: plain syscall on a group this module created; callers only
    // signal while the leader is unreaped (its pid cannot be reused).
    unsafe {
        libc::kill(-(pid as libc::pid_t), signal);
    }
}

/// Stable ports keep a service's browser origin (and so its localStorage)
/// the same across launches. Range chosen away from common dev ports.
const STABLE_PORT_BASE: u16 = 41_000;
const STABLE_PORT_SPAN: u16 = 8_000;

/// The preferred port for a service: FNV-1a over the plugin's full canonical
/// directory, the service and the project, mapped into the stable range. The
/// whole path (not just the folder name) keeps a project plugin that happens
/// to share a name with a bundled one from sharing its browser origin. Deterministic across runs and Rust versions.
pub(crate) fn preferred_port(key: &ServiceKey) -> u16 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            hash ^= u64::from(*b);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    };
    let plugin_dir = std::fs::canonicalize(&key.plugin_dir).unwrap_or_else(|_| key.plugin_dir.clone());
    feed(plugin_dir.to_string_lossy().as_bytes());
    feed(key.service_id.as_bytes());
    if let Some(project) = &key.project {
        feed(project.to_string_lossy().as_bytes());
    }
    STABLE_PORT_BASE + (hash % u64::from(STABLE_PORT_SPAN)) as u16
}

/// The stable port when it is free right now, otherwise any free port.
pub(crate) fn port_for(key: &ServiceKey, avoid_preferred: bool) -> Result<u16, String> {
    if !avoid_preferred {
        let preferred = preferred_port(key);
        if TcpListener::bind((HOST, preferred)).is_ok() {
            return Ok(preferred);
        }
    }
    free_port()
}

/// A free loopback port (bind-probe; the listener is closed before use).
pub(crate) fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind((HOST, 0)).map_err(|e| format!("No free port: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("No free port: {e}"))
}

/// One `GET` of `path` on the port: the status code, if anything answered.
pub(crate) fn probe(port: u16, path: &str, wait: Duration) -> Option<u16> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    let wait = wait.max(Duration::from_millis(200));
    stream.set_read_timeout(Some(wait)).ok()?;
    stream.set_write_timeout(Some(Duration::from_secs(1))).ok()?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {HOST}:{port}\r\nUser-Agent: AnteDesktop\r\nAccept: */*\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut head = Vec::new();
    let mut buf = [0u8; 256];
    while head.len() < 512 && !head.contains(&b'\n') {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
    }
    let line = String::from_utf8_lossy(&head);
    let mut parts = line.split_whitespace();
    if !parts.next()?.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse().ok()
}

fn pump(mut from: impl Read + Send + 'static, log_dir: PathBuf, plugin_id: String, tail: Arc<Mutex<VecDeque<u8>>>) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match from.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &buf[..n];
                    crate::plugins::append_log(&log_dir, &plugin_id, &String::from_utf8_lossy(chunk));
                    let mut tail = tail.lock().unwrap();
                    tail.extend(chunk.iter().copied());
                    let excess = tail.len().saturating_sub(TAIL_BYTES);
                    tail.drain(..excess);
                }
            }
        }
    });
}

fn log_line(launch_log: &Path, plugin_id: &str, text: &str) {
    crate::plugins::append_log(
        launch_log,
        plugin_id,
        &format!("[{}] {text}\n", crate::plugins::utc_stamp(crate::session_store::now_millis())),
    );
}

/// One line in the app log for a service event (ids, ports, durations only).
fn app_event(level: crate::app_log::Level, event: &str, key: &ServiceKey, plugin_id: &str, extra: serde_json::Value) {
    let mut fields = serde_json::json!({ "plugin": plugin_id, "service": key.service_id });
    if let (Some(base), Some(more)) = (fields.as_object_mut(), extra.as_object()) {
        for (k, v) in more {
            base.insert(k.clone(), v.clone());
        }
    }
    crate::app_log::log(level, event, fields);
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PidRecord {
    pid: u32,
    /// Process start time (seconds) so a reused pid is never killed.
    start: Option<u64>,
    plugin_id: String,
    service_id: String,
    /// The app process that started it: this run's own records are never
    /// reaped (the reaper runs while this run may already be starting services).
    #[serde(default)]
    app_pid: Option<u32>,
}

/// When the process `pid` started (seconds since the epoch on macOS, clock
/// ticks since boot on Linux): enough to tell a reused pid apart.
#[cfg(target_os = "macos")]
pub(crate) fn process_start(pid: u32) -> Option<u64> {
    // SAFETY: proc_pidinfo fills the zeroed struct we own, bounded by its size.
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let n = libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        );
        (n == size).then(|| info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn process_start(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn process_start(_pid: u32) -> Option<u64> {
    None
}

/// Kills the process groups recorded by a previous run that are still alive
/// (same pid, same start time, still a group leader), then clears the records.
/// Records written by this run, or of a service in this run's registry, are
/// left alone (checked per record, since services may start meanwhile).
pub(crate) fn reap_orphans(pid_dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(pid_dir) else { return 0 };
    let this_run = std::process::id();
    let mut killed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let record = std::fs::read(&path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<PidRecord>(&raw).ok());
        if let Some(record) = record {
            if record.app_pid == Some(this_run)
                || REGISTRY.lock().unwrap().values().any(|i| i.pid == record.pid)
            {
                continue;
            }
            #[cfg(unix)]
            {
                let same = record.start.is_some() && process_start(record.pid) == record.start;
                // SAFETY: getpgid only reads.
                let leader = unsafe { libc::getpgid(record.pid as libc::pid_t) } == record.pid as libc::pid_t;
                if same && leader {
                    signal_group(record.pid, libc::SIGKILL);
                    killed += 1;
                }
            }
        }
        let _ = std::fs::remove_file(&path);
    }
    killed
}

// ---------------------------------------------------------------------------
// Lifecycle

fn spawn(launch: &Launch, port: u16) -> Result<Arc<Instance>, String> {
    let mut cmd = Command::new(&launch.exe);
    cmd.current_dir(&launch.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    for key in crate::plugins::PASS_ENV {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    if let Some(path) = &launch.path_env {
        cmd.env("PATH", path);
    } else if let Some(path) = std::env::var_os("PATH") {
        cmd.env("PATH", path);
    }
    crate::plugins::apply_runtime_env(&mut cmd, &launch.key.plugin_dir);
    cmd.env("ANTE_PLUGIN_ID", &launch.plugin_id)
        .env("ANTE_PLUGIN_DIR", &launch.key.plugin_dir)
        .env(
            "ANTE_PROJECT_ROOT",
            launch.key.project.as_ref().map(|p| p.as_os_str().to_owned()).unwrap_or_default(),
        )
        .env("ANTE_SERVICE_ID", &launch.key.service_id)
        .env("ANTE_SERVICE_HOST", HOST)
        .env("ANTE_SERVICE_PORT", port.to_string());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    crate::disclaim::apply_cleared(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", launch.exe.display()))?;
    let pid = child.id();
    let tail = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(out) = child.stdout.take() {
        pump(out, launch.log_dir.clone(), launch.plugin_id.clone(), tail.clone());
    }
    if let Some(err) = child.stderr.take() {
        pump(err, launch.log_dir.clone(), launch.plugin_id.clone(), tail.clone());
    }
    let pid_file = launch.pid_dir.as_ref().and_then(|dir| {
        std::fs::create_dir_all(dir).ok()?;
        let path = dir.join(format!("{pid}.json"));
        let record = PidRecord {
            pid,
            start: process_start(pid),
            plugin_id: launch.plugin_id.clone(),
            service_id: launch.key.service_id.clone(),
            app_pid: Some(std::process::id()),
        };
        std::fs::write(&path, serde_json::to_vec(&record).ok()?).ok()?;
        Some(path)
    });
    log_line(
        &launch.log_dir,
        &launch.plugin_id,
        &format!("service {} started on {HOST}:{port} (pid {pid})", launch.key.service_id),
    );
    app_event(
        crate::app_log::Level::Info,
        "service.spawn",
        &launch.key,
        &launch.plugin_id,
        serde_json::json!({ "pid": pid, "port": port, "timeout_s": launch.timeout.as_secs() }),
    );
    let instance = Arc::new(Instance {
        key: launch.key.clone(),
        plugin_id: launch.plugin_id.clone(),
        hash: launch.hash.clone(),
        port,
        pid,
        started_at: crate::session_store::now_millis(),
        proc: Mutex::new(Proc { child, exited: false }),
        state: Mutex::new(ServiceState::Starting),
        error: Mutex::new(None),
        tail,
        pid_file,
        log_dir: launch.log_dir.clone(),
        launch: launch.clone(),
        was_ready: AtomicBool::new(false),
        missed_polls: AtomicU32::new(0),
    });
    monitor(instance.clone(), launch.log_dir.clone());
    Ok(instance)
}

/// Watches the leader: once it exits, the rest of its group is killed (so no
/// server outlives it holding the port), it is reaped and the state is `exited`.
fn monitor(instance: Arc<Instance>, log_dir: PathBuf) {
    std::thread::spawn(move || {
        let code = loop {
            {
                let mut proc = instance.proc.lock().unwrap();
                if proc.exited {
                    break None;
                }
                #[cfg(unix)]
                let gone = match crate::plugins::exited_unreaped(instance.pid) {
                    Some(true) => {
                        signal_group(instance.pid, libc::SIGKILL);
                        true
                    }
                    Some(false) => false,
                    None => true,
                };
                #[cfg(not(unix))]
                let gone = true;
                if gone {
                    let status = if cfg!(unix) {
                        proc.child.wait().ok().map(Some)
                    } else {
                        proc.child.try_wait().ok()
                    };
                    match status {
                        Some(Some(status)) => {
                            proc.exited = true;
                            break Some(status.code());
                        }
                        Some(None) => {}
                        None => {
                            proc.exited = true;
                            break Some(None);
                        }
                    }
                }
            }
            std::thread::sleep(POLL);
        };
        if let Some(path) = &instance.pid_file {
            let _ = std::fs::remove_file(path);
        }
        let how = match code.flatten() {
            Some(c) => format!("exit {c}"),
            None => "signal".to_string(),
        };
        log_line(
            &log_dir,
            &instance.plugin_id,
            &format!("service {} exited ({how})", instance.key.service_id),
        );
        app_event(
            if instance.state() == ServiceState::Exited { crate::app_log::Level::Info } else { crate::app_log::Level::Warn },
            "service.exit",
            &instance.key,
            &instance.plugin_id,
            serde_json::json!({
                "pid": instance.pid,
                "port": instance.port,
                "how": how,
                "expected": instance.state() == ServiceState::Exited,
                "lifetime_ms": (crate::session_store::now_millis() - instance.started_at).max(0),
            }),
        );
        let unexpected = instance.state() != ServiceState::Exited;
        let error = unexpected.then(|| {
            let tail = instance.tail_text();
            if tail.is_empty() {
                format!("Service \"{}\" exited ({how})", instance.key.service_id)
            } else {
                format!("Service \"{}\" exited ({how}). Log tail:\n{tail}", instance.key.service_id)
            }
        });
        instance.set_exited(error);
        if unexpected && instance.was_ready.load(Ordering::SeqCst) {
            schedule_restart(instance);
        }
    });
}

/// History of automatic restarts per service key (this run).
static RESTARTS: LazyLock<Mutex<HashMap<ServiceKey, Vec<Instant>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Next restart for a service whose recent restarts are `history`: its attempt
/// number (1-based) and the pause before it, or None once three have been used
/// inside [`RESTART_WINDOW`]. Records the attempt when it grants one.
pub(crate) fn restart_plan(history: &mut Vec<Instant>, now: Instant) -> Option<(u32, Duration)> {
    history.retain(|at| now.saturating_duration_since(*at) < RESTART_WINDOW);
    let used = history.len();
    let delay = *RESTART_DELAYS.get(used)?;
    history.push(now);
    Some((used as u32 + 1, delay))
}

fn plan_restart(key: &ServiceKey) -> Option<(u32, Duration)> {
    let mut all = RESTARTS.lock().unwrap();
    restart_plan(all.entry(key.clone()).or_default(), Instant::now())
}

/// Restarts a service that exited on its own after it had been ready: with
/// backoff, up to three times, only while nothing stopped or replaced it.
fn schedule_restart(instance: Arc<Instance>) {
    std::thread::spawn(move || {
        let key = instance.key.clone();
        let lifetime_ms = (crate::session_store::now_millis() - instance.started_at).max(0);
        loop {
            let Some((attempt, delay)) = plan_restart(&key) else {
                app_event(
                    crate::app_log::Level::Error,
                    "service.restart_exhausted",
                    &key,
                    &instance.plugin_id,
                    serde_json::json!({ "lifetime_ms": lifetime_ms }),
                );
                return;
            };
            app_event(
                crate::app_log::Level::Warn,
                "service.restart",
                &key,
                &instance.plugin_id,
                serde_json::json!({ "attempt": attempt, "delay_ms": crate::app_log::ms(delay), "reason": "exited", "lifetime_ms": lifetime_ms }),
            );
            std::thread::sleep(delay);
            // Stopped (removed) or restarted by someone else meanwhile: leave
            // it. `start_checked` repeats this check under the start gate.
            if !restart_is_current(&instance, SHUTTING_DOWN.load(Ordering::SeqCst)) {
                return;
            }
            if let Some(error) = instance.launch.refused() {
                app_event(
                    crate::app_log::Level::Warn,
                    "service.restart_refused",
                    &key,
                    &instance.plugin_id,
                    serde_json::json!({ "attempt": attempt, "error": error }),
                );
                remove_if_same(&instance);
                notify();
                return;
            }
            match start_checked(&instance.launch, Some(&instance)) {
                Ok(started) => {
                    app_event(
                        crate::app_log::Level::Info,
                        "service.restarted",
                        &key,
                        &instance.plugin_id,
                        serde_json::json!({ "attempt": attempt, "url_port": started.url.rsplit(':').next() }),
                    );
                    return;
                }
                Err(error) if error == SUPERSEDED => return,
                Err(error) => app_event(
                    crate::app_log::Level::Warn,
                    "service.restart_failed",
                    &key,
                    &instance.plugin_id,
                    serde_json::json!({ "attempt": attempt, "error": error }),
                ),
            }
        }
    });
}

/// True while `dead` is still the registry's exited entry for its key and the
/// app is not shutting down: the only case in which a restart may spawn.
fn restart_is_current(dead: &Arc<Instance>, shutting_down: bool) -> bool {
    !shutting_down
        && REGISTRY
            .lock()
            .unwrap()
            .get(&dead.key)
            .is_some_and(|i| Arc::ptr_eq(i, dead) && i.state() == ServiceState::Exited)
}

/// TERM to the group, KILL after 5 s; returns once the leader is reaped (or
/// gave up after a further 2 s).
fn terminate(instance: &Instance) {
    #[cfg(unix)]
    {
        {
            let proc = instance.proc.lock().unwrap();
            if !proc.exited {
                signal_group(instance.pid, libc::SIGTERM);
            }
        }
        if !wait_exit(instance, STOP_GRACE) {
            {
                let proc = instance.proc.lock().unwrap();
                if !proc.exited {
                    signal_group(instance.pid, libc::SIGKILL);
                }
            }
            wait_exit(instance, Duration::from_secs(2));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = instance.proc.lock().unwrap().child.kill();
        wait_exit(instance, Duration::from_secs(2));
    }
}

fn wait_exit(instance: &Instance, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if instance.exited() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    instance.exited()
}

fn stop_instance(instance: &Arc<Instance>, why: &str) {
    if instance.state() != ServiceState::Exited || !instance.exited() {
        // Mark first so the monitor does not record a crash.
        *instance.state.lock().unwrap() = ServiceState::Exited;
        let stopping = Instant::now();
        terminate(instance);
        app_event(
            crate::app_log::Level::Info,
            "service.stop",
            &instance.key,
            &instance.plugin_id,
            serde_json::json!({ "why": why, "pid": instance.pid, "stop_ms": crate::app_log::ms(stopping.elapsed()) }),
        );
        log_line(
            &instance.log_dir,
            &instance.plugin_id,
            &format!("service {} stopped ({why})", instance.key.service_id),
        );
        notify();
    }
}

fn remove_if_same(instance: &Arc<Instance>) {
    let mut registry = REGISTRY.lock().unwrap();
    if registry.get(&instance.key).is_some_and(|i| Arc::ptr_eq(i, instance)) {
        registry.remove(&instance.key);
    }
}

fn mentions_port_in_use(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("eaddrinuse") || lower.contains("address already in use")
}

fn stopped_while_starting(instance: &Instance) -> String {
    instance
        .error
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| format!("Service \"{}\" was stopped while it was starting", instance.key.service_id))
}

/// Waits until `instance` answers on its ready path, exits, or times out
/// (then it is killed). Only the caller that spawned it drives it; others
/// wait on its state.
fn drive_ready(instance: &Arc<Instance>, launch: &Launch) -> Result<(), String> {
    let deadline = Instant::now() + launch.timeout;
    loop {
        if instance.exited() {
            // Let the monitor record why.
            for _ in 0..20 {
                if instance.state() == ServiceState::Exited {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            return Err(instance
                .error
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| format!("Service \"{}\" exited before it was ready", launch.key.service_id)));
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            let tail = instance.tail_text();
            let message = format!(
                "Service \"{}\" did not answer GET {} within {}s{}",
                launch.key.service_id,
                launch.ready_path,
                launch.timeout.as_secs(),
                if tail.is_empty() { String::new() } else { format!(". Log tail:\n{tail}") }
            );
            *instance.error.lock().unwrap() = Some(message.clone());
            app_event(
                crate::app_log::Level::Error,
                "service.start_timeout",
                &launch.key,
                &launch.plugin_id,
                serde_json::json!({ "port": instance.port, "timeout_s": launch.timeout.as_secs(), "tail": tail }),
            );
            stop_instance(instance, "timeout");
            log_line(&launch.log_dir, &launch.plugin_id, &format!("service {} start timed out", launch.key.service_id));
            return Err(message);
        }
        // Stopped meanwhile (stop() marks Exited before its group is gone):
        // give up instead of probing a dying server in a tight loop.
        if instance.state() == ServiceState::Exited {
            return Err(stopped_while_starting(instance));
        }
        if probe(instance.port, &launch.ready_path, left.min(Duration::from_secs(5))).is_some_and(|s| s < 500) {
            let mut state = instance.state.lock().unwrap();
            if *state == ServiceState::Starting {
                *state = ServiceState::Running;
                drop(state);
                instance.was_ready.store(true, Ordering::SeqCst);
                app_event(
                    crate::app_log::Level::Info,
                    "service.ready",
                    &launch.key,
                    &launch.plugin_id,
                    serde_json::json!({
                        "port": instance.port,
                        "ready_ms": (crate::session_store::now_millis() - instance.started_at).max(0),
                    }),
                );
                notify();
                return Ok(());
            }
            drop(state);
            return Err(stopped_while_starting(instance));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Waits on an instance another caller is starting.
fn await_ready(instance: &Arc<Instance>, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout + Duration::from_secs(10);
    while Instant::now() < deadline {
        match instance.state() {
            ServiceState::Running => return Ok(()),
            ServiceState::Exited => {
                return Err(instance
                    .error
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| format!("Service \"{}\" stopped", instance.key.service_id)))
            }
            ServiceState::Starting => std::thread::sleep(POLL),
        }
    }
    Err(format!("Service \"{}\" is still starting", instance.key.service_id))
}

/// One gate per service key: concurrent `start`s queue on it for the short
/// check-spawn-register step, so only one process is ever spawned and the
/// others find it registered (and wait for it to become ready).
static START_GATES: LazyLock<Mutex<HashMap<ServiceKey, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn start_gate(key: &ServiceKey) -> Arc<Mutex<()>> {
    START_GATES.lock().unwrap().entry(key.clone()).or_default().clone()
}

/// Starts (or reuses) the instance for `launch.key`. Blocks until it is ready
/// or failed; call it off the main thread.
pub(crate) fn start(launch: &Launch) -> Result<Started, String> {
    start_checked(launch, None)
}

/// [`start`]; with `restarting`, spawns only if that crashed instance is still
/// the registered one (re-checked under the gate) and the app is not exiting.
fn start_checked(launch: &Launch, restarting: Option<&Arc<Instance>>) -> Result<Started, String> {
    let mut restarting = restarting;
    let mut retried = false;
    loop {
        let gate = start_gate(&launch.key);
        let guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dead) = restarting.take() {
            if !restart_is_current(dead, SHUTTING_DOWN.load(Ordering::SeqCst)) {
                return Err(SUPERSEDED.to_string());
            }
        }
        let existing = REGISTRY.lock().unwrap().get(&launch.key).cloned();
        if let Some(instance) = existing {
            if instance.hash != launch.hash {
                stop_instance(&instance, "plugin changed");
                remove_if_same(&instance);
                continue;
            }
            match instance.state() {
                ServiceState::Running if !instance.exited() => {
                    return Ok(Started { url: instance.url(), state: ServiceState::Running })
                }
                ServiceState::Starting => {
                    // Someone else's start: wait for it without holding the gate.
                    drop(guard);
                    await_ready(&instance, launch.timeout)?;
                    return Ok(Started { url: instance.url(), state: ServiceState::Running });
                }
                _ => remove_if_same(&instance),
            }
        }
        let port = port_for(&launch.key, retried)?;
        if SHUTTING_DOWN.load(Ordering::SeqCst) {
            return Err("Cannot start a service during shutdown".into());
        }
        let instance = spawn(launch, port)?;
        {
            let mut registry = REGISTRY.lock().unwrap();
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                drop(registry);
                stop_instance(&instance, "app shutdown");
                return Err("Cannot start a service during shutdown".into());
            }
            // Unreachable while the gate is held; kept as a guard against a
            // start that bypasses it.
            let raced = registry
                .get(&launch.key)
                .is_some_and(|other| other.state() != ServiceState::Exited);
            if raced {
                drop(registry);
                stop_instance(&instance, "duplicate");
                continue;
            }
            registry.insert(launch.key.clone(), instance.clone());
        }
        drop(guard);
        notify();
        match drive_ready(&instance, launch) {
            Ok(()) => return Ok(Started { url: instance.url(), state: ServiceState::Running }),
            Err(error) if !retried && mentions_port_in_use(&error) => {
                // The probed port was taken in between: once more on a new one.
                retried = true;
                remove_if_same(&instance);
            }
            Err(error) => return Err(error),
        }
    }
}

/// What [`health`] found.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthReport {
    /// `none` (never started this run), `starting`, `running` or `exited`.
    pub state: String,
    /// The service answered its ready path (a `running` service that did not
    /// is restarted, see `restarted`).
    pub healthy: bool,
    /// This call restarted it: reload the page.
    pub restarted: bool,
    pub url: Option<String>,
    pub error: Option<String>,
}

fn find_key(plugin_id: &str, service_id: &str, project: &Option<PathBuf>) -> Option<ServiceKey> {
    REGISTRY
        .lock()
        .unwrap()
        .values()
        .find(|i| i.plugin_id == plugin_id && i.key.service_id == service_id && &i.key.project == project)
        .map(|i| i.key.clone())
}

/// One probe of a service's ready path (a slow reply is not a failure until
/// [`HEALTH_PROBE`]); a running service that missed [`UNHEALTHY_POLLS`] polls
/// in a row is restarted within the shared restart budget.
pub(crate) fn health(key: &ServiceKey) -> HealthReport {
    let Some(instance) = REGISTRY.lock().unwrap().get(key).cloned() else {
        return HealthReport { state: "none".into(), healthy: false, restarted: false, url: None, error: None };
    };
    let report = |state: &str, healthy: bool, restarted: bool, instance: &Instance, error: Option<String>| HealthReport {
        state: state.into(),
        healthy,
        restarted,
        url: Some(instance.url()),
        error,
    };
    match instance.state() {
        ServiceState::Starting => report("starting", false, false, &instance, None),
        ServiceState::Exited => {
            let error = instance.error.lock().unwrap().clone();
            report("exited", false, false, &instance, error)
        }
        ServiceState::Running => {
            let ready = instance.launch.ready_path.clone();
            let answered = probe(instance.port, &ready, HEALTH_PROBE).is_some_and(|s| s < 500);
            if instance.exited() || instance.state() != ServiceState::Running {
                return report("running", false, false, &instance, None);
            }
            if answered {
                instance.missed_polls.store(0, Ordering::SeqCst);
                return report("running", true, false, &instance, None);
            }
            let misses = instance.missed_polls.fetch_add(1, Ordering::SeqCst) + 1;
            app_event(
                crate::app_log::Level::Warn,
                "service.unhealthy",
                &instance.key,
                &instance.plugin_id,
                serde_json::json!({ "port": instance.port, "ready_path": ready, "misses": misses, "restart_after": UNHEALTHY_POLLS }),
            );
            if misses < UNHEALTHY_POLLS {
                // Busy, not necessarily dead (a single-threaded server mid-export).
                return report("running", false, false, &instance, None);
            }
            let Some((attempt, _)) = plan_restart(&instance.key) else {
                let message = format!(
                    "Service \"{}\" stopped answering and has been restarted too often. Log tail:\n{}",
                    instance.key.service_id,
                    instance.tail_text()
                );
                return report("running", false, false, &instance, Some(message));
            };
            app_event(
                crate::app_log::Level::Warn,
                "service.restart",
                &instance.key,
                &instance.plugin_id,
                serde_json::json!({ "attempt": attempt, "reason": "unhealthy" }),
            );
            let launch = instance.launch.clone();
            stop_instance(&instance, "unhealthy");
            remove_if_same(&instance);
            match start(&launch) {
                Ok(started) => HealthReport {
                    state: "running".into(),
                    healthy: true,
                    restarted: true,
                    url: Some(started.url),
                    error: None,
                },
                Err(error) => HealthReport {
                    state: "exited".into(),
                    healthy: false,
                    restarted: false,
                    url: None,
                    error: Some(error),
                },
            }
        }
    }
}

/// Stops one instance; false when none was running.
pub(crate) fn stop(key: &ServiceKey) -> bool {
    let Some(instance) = REGISTRY.lock().unwrap().get(key).cloned() else { return false };
    let was_live = !instance.exited();
    stop_instance(&instance, "stopped");
    remove_if_same(&instance);
    was_live
}

/// (key, plugin id, trust hash) of every instance that is not exited.
pub(crate) fn live() -> Vec<(ServiceKey, String, String)> {
    REGISTRY
        .lock()
        .unwrap()
        .values()
        .filter(|i| i.state() != ServiceState::Exited)
        .map(|i| (i.key.clone(), i.plugin_id.clone(), i.hash.clone()))
        .collect()
}

/// Like [`live`], with those that exited: one of them may be about to start again.
pub(crate) fn known() -> Vec<(ServiceKey, String, String)> {
    REGISTRY.lock().unwrap().values().map(|i| (i.key.clone(), i.plugin_id.clone(), i.hash.clone())).collect()
}

/// Every instance this run started (exited ones keep their error until the
/// next start), sorted by plugin then service.
pub(crate) fn list() -> Vec<ServiceStatus> {
    let mut out: Vec<ServiceStatus> =
        REGISTRY.lock().unwrap().values().map(|i| i.status()).collect();
    out.sort_by(|a, b| (&a.plugin_id, &a.service_id, &a.project).cmp(&(&b.plugin_id, &b.service_id, &b.project)));
    out
}

/// One service as the health strip sees it.
pub(crate) struct HealthRow {
    pub status: ServiceStatus,
    /// Consecutive failed health polls of this instance.
    pub missed_polls: u32,
    /// Reached `Running` at least once (an exit before that is a failed start).
    pub was_ready: bool,
    /// Automatic restarts used inside the current [`RESTART_WINDOW`].
    pub restarts_used: u32,
}

/// Read-only view for the health strip. Takes the registry lock briefly; spawns
/// nothing and probes nothing.
pub(crate) fn health_rows() -> Vec<HealthRow> {
    let now = Instant::now();
    let instances: Vec<Arc<Instance>> = REGISTRY.lock().unwrap().values().cloned().collect();
    let restarts = RESTARTS.lock().unwrap();
    instances
        .iter()
        .map(|i| HealthRow {
            status: i.status(),
            missed_polls: i.missed_polls.load(Ordering::SeqCst),
            was_ready: i.was_ready.load(Ordering::SeqCst),
            restarts_used: restarts.get(&i.key).map_or(0, |h| {
                h.iter().filter(|at| now.saturating_duration_since(**at) < RESTART_WINDOW).count() as u32
            }),
        })
        .collect()
}

/// App exit: TERM every group at once, KILL whatever is left after 5 s.
pub fn stop_all() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    // This is the desktop's exit hook for both kinds of long-lived helpers.
    crate::ui_browse::shutdown_all();
    let instances: Vec<Arc<Instance>> = REGISTRY.lock().unwrap().drain().map(|(_, i)| i).collect();
    stop_many(&instances);
}

fn stop_many(instances: &[Arc<Instance>]) {
    for instance in instances {
        *instance.state.lock().unwrap() = ServiceState::Exited;
        #[cfg(unix)]
        {
            let proc = instance.proc.lock().unwrap();
            if !proc.exited {
                signal_group(instance.pid, libc::SIGTERM);
            }
        }
        #[cfg(not(unix))]
        let _ = instance.proc.lock().unwrap().child.kill();
    }
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline && instances.iter().any(|i: &Arc<Instance>| !i.exited()) {
        std::thread::sleep(Duration::from_millis(20));
    }
    #[cfg(unix)]
    for instance in instances {
        let proc = instance.proc.lock().unwrap();
        if !proc.exited {
            signal_group(instance.pid, libc::SIGKILL);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline && instances.iter().any(|i: &Arc<Instance>| !i.exited()) {
        std::thread::sleep(Duration::from_millis(20));
    }
}

// ---------------------------------------------------------------------------
// Tauri commands

fn project_and_paths(
    app: &tauri::AppHandle,
    cwd: Option<&str>,
) -> Result<(Option<PathBuf>, crate::plugins::Paths), String> {
    Ok((crate::plugins::project_of(cwd), crate::plugins::paths(app)?))
}

/// Starts (or reuses) a plugin's service and waits until it answers.
#[tauri::command]
pub async fn plugin_service_start(
    app: tauri::AppHandle,
    cwd: Option<String>,
    plugin_id: String,
    service_id: String,
) -> Result<Started, String> {
    let (project, paths) = project_and_paths(&app, cwd.as_deref())?;
    crate::plugins::watch_project(&app, project.as_deref());
    let began = Instant::now();
    let (log_plugin, log_service) = (plugin_id.clone(), service_id.clone());
    let result = tauri::async_runtime::spawn_blocking(move || {
        let launch = crate::plugins::prepare_service_launch(
            &paths,
            project.as_deref(),
            &plugin_id,
            &service_id,
            Some(crate::harness::gui_search_path()),
        )?;
        let prepared = began.elapsed();
        let started = start(&launch);
        Ok::<_, String>((started, prepared))
    })
    .await
    .map_err(|e| e.to_string())?;
    let (started, prepared) = match result {
        Ok(pair) => pair,
        Err(error) => {
            crate::app_log::warn(
                "service.start_refused",
                serde_json::json!({ "plugin": log_plugin, "service": log_service, "error": error }),
            );
            return Err(error);
        }
    };
    let total = began.elapsed();
    crate::app_log::log(
        if started.is_err() || total >= Duration::from_secs(1) {
            crate::app_log::Level::Warn
        } else {
            crate::app_log::Level::Info
        },
        "service.start_command",
        serde_json::json!({
            "plugin": log_plugin,
            "service": log_service,
            "ok": started.is_ok(),
            "prepare_ms": crate::app_log::ms(prepared),
            "total_ms": crate::app_log::ms(total),
            "error": started.as_ref().err(),
        }),
    );
    started
}

/// Stops a plugin's service for this project; false when it was not running.
#[tauri::command]
pub async fn plugin_service_stop(
    app: tauri::AppHandle,
    cwd: Option<String>,
    plugin_id: String,
    service_id: String,
) -> Result<bool, String> {
    let (project, _) = project_and_paths(&app, cwd.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let keys: Vec<ServiceKey> = known()
            .into_iter()
            .filter(|(key, id, _)| id == &plugin_id && key.service_id == service_id && key.project == project)
            .map(|(key, _, _)| key)
            .collect();
        let mut stopped = false;
        for key in keys {
            stopped |= stop(&key);
        }
        Ok(stopped)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Probes a service while its panel is open; a wedged one is restarted
/// (see [`health`]). Cheap: one loopback GET.
#[tauri::command]
pub async fn plugin_service_health(
    app: tauri::AppHandle,
    cwd: Option<String>,
    plugin_id: String,
    service_id: String,
) -> Result<HealthReport, String> {
    let (project, _) = project_and_paths(&app, cwd.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || match find_key(&plugin_id, &service_id, &project) {
        Some(key) => health(&key),
        None => HealthReport { state: "none".into(), healthy: false, restarted: false, url: None, error: None },
    })
    .await
    .map_err(|e| e.to_string())
}

/// Instances for this project (or outside any project when `cwd` is empty).
#[tauri::command(async)]
pub fn plugin_services(app: tauri::AppHandle, cwd: Option<String>) -> Result<Vec<ServiceStatus>, String> {
    let (project, _) = project_and_paths(&app, cwd.as_deref())?;
    let project = project.as_deref().map(crate::plugins::path_key);
    Ok(list().into_iter().filter(|s| s.project == project).collect())
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(label: &str) -> Tmp {
        let dir = std::env::temp_dir().join(format!("ante-svc-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Tmp(std::fs::canonicalize(&dir).unwrap())
    }

    fn script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(format!("svc-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn launch(t: &Tmp, exe: PathBuf, timeout: Duration) -> Launch {
        Launch {
            key: ServiceKey {
                plugin_dir: t.0.clone(),
                service_id: format!("s-{}", uuid::Uuid::new_v4()),
                project: Some(t.0.clone()),
            },
            plugin_id: "svc".into(),
            hash: "h1".into(),
            exe,
            cwd: t.0.clone(),
            ready_path: "/".into(),
            timeout,
            log_dir: t.0.join("logs"),
            pid_dir: Some(t.0.join("logs/services")),
            path_env: Some("/usr/bin:/bin:/usr/sbin:/sbin".into()),
            paths: None,
        }
    }

    fn alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks existence.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn python() -> Option<&'static str> {
        ["/usr/bin/python3"].into_iter().find(|p| Path::new(p).is_file())
    }

    /// A tiny HTTP server on $ANTE_SERVICE_PORT that also starts a background
    /// child (to check the whole group dies) and records its env.
    fn server_script(t: &Tmp) -> Option<PathBuf> {
        let py = python()?;
        Some(script(
            &t.0,
            &format!(
                "#!/bin/sh\nsleep 300 &\necho $! > \"$PWD/child.pid\"\nenv > \"$PWD/env.txt\"\necho serving on $ANTE_SERVICE_PORT\nexec {py} -c 'import http.server,os,socketserver\nclass H(http.server.BaseHTTPRequestHandler):\n  def do_GET(self):\n    self.send_response(200); self.end_headers(); self.wfile.write(b\"ok\")\n  def log_message(self,*a): pass\nhttp.server.HTTPServer((os.environ[\"ANTE_SERVICE_HOST\"], int(os.environ[\"ANTE_SERVICE_PORT\"])), H).serve_forever()'\n"
            ),
        ))
    }

    #[test]
    fn preferred_port_is_stable_and_in_range() {
        let key = ServiceKey {
            plugin_dir: PathBuf::from("/data/plugins/slides"),
            service_id: "editor".into(),
            project: Some(PathBuf::from("/Users/a/deck")),
        };
        let port = preferred_port(&key);
        assert_eq!(port, preferred_port(&key.clone()));
        assert!((STABLE_PORT_BASE..STABLE_PORT_BASE + STABLE_PORT_SPAN).contains(&port));
        let other = ServiceKey { project: Some(PathBuf::from("/Users/a/other")), ..key.clone() };
        assert_ne!(preferred_port(&other), port, "different projects should usually differ");
        // Same folder name, different location (a project plugin shadowing a
        // bundled one): a different origin.
        let shadow = ServiceKey { plugin_dir: PathBuf::from("/Users/a/deck/.ante/plugins/slides"), ..key.clone() };
        assert_ne!(preferred_port(&shadow), port, "same-named plugin in another folder must not share a port");
        // Symlinked spellings of one directory agree.
        let t = tmp("portcanon");
        let real = t.0.join("real/slides");
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(t.0.join("real"), t.0.join("alias")).unwrap();
        let a = ServiceKey { plugin_dir: real, ..key.clone() };
        let b = ServiceKey { plugin_dir: t.0.join("alias/slides"), ..key.clone() };
        assert_eq!(preferred_port(&a), preferred_port(&b));
    }

    #[test]
    fn port_for_falls_back_when_preferred_is_taken() {
        let key = ServiceKey {
            plugin_dir: PathBuf::from("/data/plugins/taken"),
            service_id: "svc".into(),
            project: None,
        };
        let held = TcpListener::bind((HOST, preferred_port(&key)));
        let port = port_for(&key, false).unwrap();
        if held.is_ok() {
            assert_ne!(port, preferred_port(&key));
        }
        assert_ne!(port_for(&key, true).unwrap(), 0);
    }

    #[test]
    fn free_port_is_bindable_loopback() {
        let port = free_port().unwrap();
        assert!(port > 0);
        assert!(TcpListener::bind((HOST, port)).is_ok());
        // Nothing listens there: no answer.
        assert_eq!(probe(port, "/", Duration::from_millis(200)), None);
    }

    #[test]
    fn service_starts_is_reused_and_stop_kills_the_group() {
        let t = tmp("run");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        let first = start(&l).unwrap();
        assert_eq!(first.state, ServiceState::Running);
        assert!(first.url.starts_with("http://127.0.0.1:"));
        let port: u16 = first.url.rsplit(':').next().unwrap().parse().unwrap();
        assert_eq!(probe(port, "/", Duration::from_secs(2)), Some(200));
        // Env: service vars set, app tokens dropped, cwd = project.
        let env = std::fs::read_to_string(t.0.join("env.txt")).unwrap();
        assert!(env.contains(&format!("ANTE_SERVICE_PORT={port}")));
        assert!(env.contains("ANTE_SERVICE_HOST=127.0.0.1"));
        assert!(env.contains(&format!("ANTE_SERVICE_ID={}", l.key.service_id)));
        assert!(!env.contains("ANTE_DESKTOP_APP_TOKEN"));
        // A pid record exists while it runs.
        assert_eq!(std::fs::read_dir(t.0.join("logs/services")).unwrap().count(), 1);
        // Second open reuses it.
        let second = start(&l).unwrap();
        assert_eq!(second.url, first.url);
        assert_eq!(list().iter().filter(|s| s.service_id == l.key.service_id).count(), 1);
        let child: u32 = std::fs::read_to_string(t.0.join("child.pid")).unwrap().trim().parse().unwrap();
        assert!(alive(child));
        // Stop: leader and background child are gone, the port is free.
        assert!(stop(&l.key));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!alive(child), "background child survived the stop");
        assert_eq!(probe(port, "/", Duration::from_millis(300)), None);
        assert!(!live().iter().any(|(k, _, _)| k == &l.key));
        assert!(!stop(&l.key));
        let log = crate::plugins::read_log(&l.log_dir, "svc", 64 * 1024);
        assert!(log.contains("serving on") && log.contains("started on"), "{log}");
        // The pid record is removed with the process.
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(std::fs::read_dir(t.0.join("logs/services")).unwrap().count(), 0);
    }

    #[test]
    fn a_changed_plugin_restarts_its_service() {
        let t = tmp("rehash");
        let Some(exe) = server_script(&t) else { return };
        let mut l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        let first_child: u32 = std::fs::read_to_string(t.0.join("child.pid")).unwrap().trim().parse().unwrap();
        l.hash = "h2".into();
        let second = start(&l).unwrap();
        assert_eq!(second.state, ServiceState::Running);
        std::thread::sleep(Duration::from_millis(300));
        assert!(!alive(first_child), "the old instance kept running");
        assert!(stop(&l.key));
    }

    #[test]
    fn a_stop_during_start_ends_the_start_without_waiting_for_the_group() {
        let t = tmp("stopstart");
        // Ignores TERM (so stop() waits its grace period) and never listens.
        let Some(py) = python() else { return };
        let exe = script(
            &t.0,
            &format!("#!/bin/sh\nexec {py} -c 'import signal,time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nopen(\"ignoring\", \"w\").close()\ntime.sleep(60)'\n"),
        );
        let l = launch(&t, exe, Duration::from_secs(30));
        let starter = {
            let l = l.clone();
            std::thread::spawn(move || start(&l))
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !t.0.join("ignoring").exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let stopping = Instant::now();
        let stopper = {
            let key = l.key.clone();
            std::thread::spawn(move || stop(&key))
        };
        let error = starter.join().unwrap().unwrap_err();
        let start_took = stopping.elapsed();
        // Before the fix it waited out stop()'s 5 s grace period.
        assert!(start_took < Duration::from_secs(2), "start waited {start_took:?}");
        assert!(stopper.join().unwrap());
        assert!(error.contains("stopped"), "{error}");
    }

    #[test]
    fn a_server_that_never_answers_fails_with_the_log_tail() {
        let t = tmp("timeout");
        let exe = script(&t.0, "#!/bin/sh\necho 'setup step: configure the editor' >&2\nsleep 300 &\necho $! > \"$PWD/child.pid\"\nsleep 300\n");
        // The deadline starts at spawn, so it must leave a cold, loaded machine
        // time to exec the script and for its stderr to reach the log tail; a
        // 1 s budget made the tail and child.pid assertions race the shell.
        let l = launch(&t, exe, Duration::from_secs(4));
        let started = Instant::now();
        let error = start(&l).unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
        assert!(error.contains("did not answer") && error.contains("within 4s"), "{error}");
        assert!(error.contains("setup step: configure the editor"), "{error}");
        let child: u32 = std::fs::read_to_string(t.0.join("child.pid")).unwrap().trim().parse().unwrap();
        // The group was signalled before start() returned; an orphan may take a
        // moment to be reaped, so poll instead of sleeping a fixed time.
        let reaped = Instant::now() + Duration::from_secs(5);
        while alive(child) && Instant::now() < reaped {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!alive(child), "group survived the timeout");
        let status = list().into_iter().find(|s| s.service_id == l.key.service_id).unwrap();
        assert_eq!(status.state, ServiceState::Exited);
        assert!(status.error.unwrap().contains("did not answer"));
    }

    #[test]
    fn a_crash_before_ready_reports_exit_and_tail() {
        let t = tmp("crash");
        let exe = script(&t.0, "#!/bin/sh\necho 'No editor configured. Steps: 1, 2, 3' >&2\nexit 3\n");
        let l = launch(&t, exe, Duration::from_secs(10));
        let error = start(&l).unwrap_err();
        assert!(error.contains("exit 3") && error.contains("Steps: 1, 2, 3"), "{error}");
        // No auto-restart: it stays exited.
        std::thread::sleep(Duration::from_millis(300));
        let status = list().into_iter().find(|s| s.service_id == l.key.service_id).unwrap();
        assert_eq!(status.state, ServiceState::Exited);
    }

    #[test]
    fn orphans_of_a_crashed_run_are_killed_once() {
        let t = tmp("orphans");
        let dir = t.0.join("services");
        std::fs::create_dir_all(&dir).unwrap();
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("300");
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        let record = PidRecord { pid, start: process_start(pid), plugin_id: "x".into(), service_id: "y".into(), app_pid: None };
        std::fs::write(dir.join(format!("{pid}.json")), serde_json::to_vec(&record).unwrap()).unwrap();
        // A record whose pid was reused (start time differs) is not killed.
        let other = PidRecord { pid: std::process::id(), start: Some(1), plugin_id: "x".into(), service_id: "z".into(), app_pid: Some(1) };
        std::fs::write(dir.join("other.json"), serde_json::to_vec(&other).unwrap()).unwrap();
        // A service this run started (its record names this app) is kept.
        let mut own_cmd = std::process::Command::new("sleep");
        own_cmd.arg("30");
        own_cmd.process_group(0);
        let mut own = own_cmd.spawn().unwrap();
        let own_pid = own.id();
        let mine = PidRecord { pid: own_pid, start: process_start(own_pid), plugin_id: "x".into(), service_id: "w".into(), app_pid: Some(std::process::id()) };
        std::fs::write(dir.join(format!("{own_pid}.json")), serde_json::to_vec(&mine).unwrap()).unwrap();
        assert_eq!(reap_orphans(&dir), 1);
        let status = child.wait().unwrap();
        assert!(!status.success());
        assert!(own.try_wait().unwrap().is_none(), "this run's service was reaped");
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from(format!("{own_pid}.json"))]);
        assert_eq!(reap_orphans(&dir), 0);
        let _ = own.kill();
        let _ = own.wait();
    }

    #[test]
    fn stop_all_stops_everything() {
        let t = tmp("all");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        let child: u32 = std::fs::read_to_string(t.0.join("child.pid")).unwrap().trim().parse().unwrap();
        // stop_all() drains the whole registry; other tests run in parallel,
        // so this drains only its own instance through the same path.
        let mine = REGISTRY.lock().unwrap().remove(&l.key).unwrap();
        stop_many(&[mine]);
        std::thread::sleep(Duration::from_millis(300));
        assert!(!alive(child));
        assert!(list().iter().all(|s| s.service_id != l.key.service_id));
    }

    #[test]
    fn restart_plan_backs_off_then_gives_up_inside_the_window() {
        let t0 = Instant::now();
        let mut history = Vec::new();
        assert_eq!(restart_plan(&mut history, t0), Some((1, Duration::from_millis(500))));
        assert_eq!(restart_plan(&mut history, t0 + Duration::from_secs(1)), Some((2, Duration::from_secs(2))));
        assert_eq!(restart_plan(&mut history, t0 + Duration::from_secs(2)), Some((3, Duration::from_secs(5))));
        assert_eq!(restart_plan(&mut history, t0 + Duration::from_secs(3)), None);
        // Old attempts age out of the window.
        let later = t0 + RESTART_WINDOW + Duration::from_secs(10);
        assert_eq!(restart_plan(&mut history, later), Some((1, Duration::from_millis(500))));
    }

    #[test]
    fn concurrent_starts_share_one_spawn() {
        let t = tmp("gate");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        let handles: Vec<_> = (0..5)
            .map(|_| {
                let l = l.clone();
                std::thread::spawn(move || start(&l))
            })
            .collect();
        let urls: Vec<String> = handles.into_iter().map(|h| h.join().unwrap().unwrap().url).collect();
        assert!(urls.iter().all(|u| u == &urls[0]), "{urls:?}");
        assert_eq!(std::fs::read_dir(t.0.join("logs/services")).unwrap().count(), 1, "more than one process was spawned");
        let log = crate::plugins::read_log(&l.log_dir, "svc", 64 * 1024);
        assert!(!log.contains("(duplicate)"), "{log}");
        assert_eq!(log.matches("started on").count(), 1, "{log}");
        assert!(stop(&l.key));
    }

    #[test]
    fn a_service_that_crashes_after_it_was_ready_is_restarted() {
        let t = tmp("selfheal");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        let first = REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap();
        signal_group(first.pid, libc::SIGKILL);
        let deadline = Instant::now() + Duration::from_secs(15);
        let revived = loop {
            let current = REGISTRY.lock().unwrap().get(&l.key).cloned();
            if let Some(i) = current {
                if i.pid != first.pid && i.state() == ServiceState::Running {
                    break Some(i);
                }
            }
            if Instant::now() > deadline {
                break None;
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let revived = revived.expect("the service was not restarted");
        assert_eq!(probe(revived.port, "/", Duration::from_secs(2)), Some(200));
        assert!(stop(&l.key));
    }

    #[test]
    fn a_stopped_service_is_never_restarted() {
        let t = tmp("nostop");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        assert!(stop(&l.key));
        std::thread::sleep(Duration::from_millis(1500));
        assert!(REGISTRY.lock().unwrap().get(&l.key).is_none());
        assert!(live().iter().all(|(k, _, _)| k != &l.key));
    }

    #[test]
    fn health_restarts_a_service_that_is_alive_but_not_answering() {
        let t = tmp("wedged");
        let Some(py) = python() else { return };
        // Answers 200, except that a process named in ./wedge hangs every request.
        let exe = script(
            &t.0,
            &format!(
                "#!/bin/sh\nexec {py} -c 'import http.server,os,time\nclass H(http.server.BaseHTTPRequestHandler):\n  def do_GET(self):\n    try:\n      if open(\"wedge\").read().strip()==str(os.getpid()): time.sleep(120)\n    except OSError: pass\n    self.send_response(200); self.end_headers(); self.wfile.write(b\"ok\")\n  def log_message(self,*a): pass\nhttp.server.ThreadingHTTPServer((os.environ[\"ANTE_SERVICE_HOST\"], int(os.environ[\"ANTE_SERVICE_PORT\"])), H).serve_forever()'\n"
            ),
        );
        let l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        let healthy = health(&l.key);
        assert!(healthy.healthy && !healthy.restarted, "{healthy:?}");
        let wedged = REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap();
        std::fs::write(t.0.join("wedge"), wedged.pid.to_string()).unwrap();
        // Two missed polls only warn; a recovery resets the count.
        for _ in 0..2 {
            let miss = health(&l.key);
            assert!(!miss.restarted && !miss.healthy && miss.state == "running", "{miss:?}");
        }
        assert_eq!(wedged.missed_polls.load(Ordering::SeqCst), 2);
        std::fs::remove_file(t.0.join("wedge")).unwrap();
        let recovered = health(&l.key);
        assert!(recovered.healthy && !recovered.restarted, "{recovered:?}");
        assert_eq!(wedged.missed_polls.load(Ordering::SeqCst), 0);
        // Three in a row restart it.
        std::fs::write(t.0.join("wedge"), wedged.pid.to_string()).unwrap();
        for _ in 0..2 {
            assert!(!health(&l.key).restarted);
        }
        let report = health(&l.key);
        assert!(report.restarted && report.healthy, "{report:?}");
        let fresh = REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap();
        assert_ne!(fresh.pid, wedged.pid);
        // A new instance starts with a clean count.
        assert_eq!(fresh.missed_polls.load(Ordering::SeqCst), 0);
        assert_eq!(health(&ServiceKey { service_id: "never".into(), ..l.key.clone() }).state, "none");
        assert!(stop(&l.key));
    }

    #[test]
    fn a_restart_only_spawns_for_the_crashed_instance_it_was_scheduled_for() {
        let t = tmp("superseded");
        let Some(exe) = server_script(&t) else { return };
        let l = launch(&t, exe, Duration::from_secs(20));
        start(&l).unwrap();
        let first = REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap();
        // A live instance is not a crashed one: nothing to restart.
        assert!(!restart_is_current(&first, false));
        assert_eq!(start_checked(&l, Some(&first)).unwrap_err(), SUPERSEDED);
        // Crashed and still registered: current, unless the app is exiting.
        stop_instance(&first, "test");
        assert!(restart_is_current(&first, false));
        assert!(!restart_is_current(&first, true));
        // Replaced by a newer instance: the old restart must not spawn another.
        start(&l).unwrap();
        let second = REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(!restart_is_current(&first, false));
        assert_eq!(start_checked(&l, Some(&first)).unwrap_err(), SUPERSEDED);
        assert!(Arc::ptr_eq(&REGISTRY.lock().unwrap().get(&l.key).cloned().unwrap(), &second));
        assert!(stop(&l.key));
        // Removed (stopped): also superseded.
        assert!(!restart_is_current(&first, false));
    }
}
