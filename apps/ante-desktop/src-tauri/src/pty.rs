use std::collections::HashMap;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::io::{AsRawFd, IntoRawFd, OwnedFd};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::dirs_home;
use crate::fs::expand_home;

const DATA_EVENT: &str = "pty-data";
const EXIT_EVENT: &str = "pty-exit";
const READ_CHUNK: usize = 32 * 1024;
/// Cap how often a busy PTY hops the webview. Each `emit` is a JS eval; a
/// flood of small reads was thousands per second and froze input.
const PTY_COALESCE: Duration = Duration::from_millis(8);
#[cfg(unix)]
const KILL_ESCALATE: Duration = Duration::from_secs(1);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyData {
    id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyExit {
    id: String,
    code: Option<i32>,
}

/// Input a terminal may have waiting for its program to read.
const INPUT_LIMIT: usize = 16 * 1024 * 1024;

/// Writing to a terminal blocks once its program stops reading (macOS holds
/// about 1 KB), so one thread per terminal writes, in the order `send` was
/// called, and the caller never waits.
struct PtyInput {
    queue: mpsc::Sender<Vec<u8>>,
    waiting: Arc<AtomicUsize>,
    failed: Arc<OnceLock<String>>,
}

impl PtyInput {
    /// `on_error` hears about input that was accepted and then not delivered.
    fn new(
        mut writer: impl Write + Send + 'static,
        on_error: impl FnOnce(&str) + Send + 'static,
    ) -> Self {
        let (queue, input) = mpsc::channel::<Vec<u8>>();
        let waiting = Arc::new(AtomicUsize::new(0));
        let failed = Arc::new(OnceLock::new());
        let (left, failure) = (waiting.clone(), failed.clone());
        thread::spawn(move || {
            for bytes in input {
                let written = writer.write_all(&bytes).and_then(|_| writer.flush());
                left.fetch_sub(bytes.len(), Ordering::SeqCst);
                if let Err(error) = written {
                    let message = failure.get_or_init(|| format!("Failed to write to terminal: {error}"));
                    on_error(message);
                    return;
                }
            }
        });
        Self { queue, waiting, failed }
    }

    /// Takes all of `bytes` or, with an error, none of it.
    fn send(&self, bytes: Vec<u8>) -> Result<(), String> {
        if let Some(error) = self.failed.get() {
            return Err(error.clone());
        }
        let len = bytes.len();
        if self.waiting.fetch_add(len, Ordering::SeqCst) + len > INPUT_LIMIT {
            self.waiting.fetch_sub(len, Ordering::SeqCst);
            return Err("Input not sent: more than 16 MB is waiting for this terminal's program to read it.".into());
        }
        self.queue
            .send(bytes)
            .map_err(|_| "Failed to write to terminal: it has closed".to_string())
    }
}

/// Tells the terminal's own screen that accepted input was lost, unless the
/// program has exited: then the exit is the news.
fn report_lost_input(app: &AppHandle, id: &str, pid: u32, error: &str) {
    thread::sleep(Duration::from_millis(300));
    let live = app.try_state::<PtyHost>().and_then(|host| host.get(id));
    if live.is_some_and(|live| live.pid == pid) {
        emit_pty_data(app, id, format!("\r\n\x1b[31m{error}\x1b[0m\r\n").as_bytes());
    }
}

struct LivePty {
    cwd: std::path::PathBuf,
    input: PtyInput,
    #[cfg(unix)]
    master_fd: i32,
    #[cfg(windows)]
    master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
    pid: u32,
}

#[derive(Default)]
struct Sessions {
    live: HashMap<String, Arc<LivePty>>,
    /// Spawns still under way. A kill, or a newer spawn, takes the ticket away
    /// and the terminal that then arrives is stopped instead of installed.
    starting: HashMap<String, u64>,
    tickets: u64,
}

#[derive(Default)]
pub struct PtyHost {
    sessions: Mutex<Sessions>,
}

impl PtyHost {
    fn lock(&self) -> std::sync::MutexGuard<'_, Sessions> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn has_working_dir(&self, path: &std::path::Path) -> bool {
        self.lock()
            .live
            .values()
            .any(|live| crate::worktrees::contains_working_dir(path, &live.cwd))
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// Reserves `id` and returns the ticket `install` needs and the terminal it replaces.
    fn begin_spawn(&self, id: &str) -> (u64, Option<Arc<LivePty>>) {
        let mut sessions = self.lock();
        sessions.tickets += 1;
        let ticket = sessions.tickets;
        sessions.starting.insert(id.to_string(), ticket);
        (ticket, sessions.live.remove(id))
    }

    /// False when the spawn was cancelled; the caller then stops the terminal.
    fn install(&self, id: &str, ticket: u64, live: &Arc<LivePty>) -> bool {
        let mut sessions = self.lock();
        if sessions.starting.get(id) != Some(&ticket) {
            return false;
        }
        sessions.starting.remove(id);
        sessions.live.insert(id.to_string(), live.clone());
        true
    }

    fn get(&self, id: &str) -> Option<Arc<LivePty>> {
        self.lock().live.get(id).cloned()
    }

    fn remove(&self, id: &str) -> Option<Arc<LivePty>> {
        let mut sessions = self.lock();
        sessions.starting.remove(id);
        sessions.live.remove(id)
    }

    fn remove_if_pid(&self, id: &str, pid: u32) -> Option<Arc<LivePty>> {
        let mut sessions = self.lock();
        if sessions.live.get(id).map(|live| live.pid) != Some(pid) {
            return None;
        }
        sessions.live.remove(id)
    }

    pub(crate) fn kill_all(&self) {
        let kids: Vec<Arc<LivePty>> = {
            let mut sessions = self.lock();
            sessions.starting.clear();
            sessions.live.drain().map(|(_, live)| live).collect()
        };
        let pids: Vec<u32> = kids.iter().map(|live| live.pid).collect();
        for live in kids {
            #[cfg(unix)]
            {
                hangup(live.pid);
                close_fd(live.master_fd);
            }
            #[cfg(not(unix))]
            drop(live);
        }
        // Quit and `Drop` both exit the process, so the SIGKILL has to land
        // before this returns. `terminate`'s detached escalate thread never gets
        // to run, and every shell is its own `setsid` session that outlives us.
        crate::harness::terminate_all(&pids);
    }
}

impl Drop for PtyHost {
    fn drop(&mut self) {
        self.kill_all();
    }
}

/// Off the main thread: `gui_search_path` can wait seconds on the first
/// login-shell read. Callers await this before they write to the terminal.
#[tauri::command]
pub async fn pty_spawn(
    app: AppHandle,
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    crate::background_work::blocking(move || {
        let workdir = working_dir(&cwd);
        let _reservation = crate::worktree_lifecycle::reserve_spawn(&workdir)?;
        #[cfg(unix)]
        {
            spawn_unix(app, id, workdir, cols.max(2), rows.max(2), None)
        }

        #[cfg(windows)]
        {
            spawn_windows(app, id, workdir, cols.max(2), rows.max(2))
        }

        #[cfg(not(any(unix, windows)))]
        {
            let _ = (app, id, cols, rows);
            Err("Terminals are not supported on this platform.".into())
        }
    })
    .await
}

/// Reserves `id` for a new terminal and stops the one it replaces.
fn begin_spawn(app: &AppHandle, id: &str) -> u64 {
    let (ticket, prev) = app.state::<PtyHost>().begin_spawn(id);
    if let Some(prev) = prev {
        terminate(prev.pid);
        #[cfg(unix)]
        close_fd(prev.master_fd);
    }
    ticket
}

const SPAWN_CANCELLED: &str = "Terminal start was cancelled";

/// A terminal on a remote machine: `ssh -tt` to the machine's SSH target, in the project folder,
/// inside tmux when the machine has it. Owner-only: a desktop UI command with no phone route.
#[cfg(unix)]
#[tauri::command]
pub async fn pty_spawn_remote(
    app: AppHandle,
    id: String,
    machine_id: String,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    crate::remote_gate::require(&app)?;
    crate::background_work::blocking(move || {
        let target = crate::remote::machine_ssh_target(&app, &machine_id)?;
        let args = crate::remote_ssh::terminal_ssh_args(&target, &cwd, &id)?;
        let workdir = dirs_home()
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("/"));
        spawn_unix(app, id, workdir, cols.max(2), rows.max(2), Some(("ssh".into(), args)))
    })
    .await
}

#[cfg(not(unix))]
#[tauri::command]
pub async fn pty_spawn_remote(
    _id: String,
    _machine_id: String,
    _cwd: String,
    _cols: u16,
    _rows: u16,
) -> Result<(), String> {
    crate::remote_gate::require_built()?;
    Err("Remote terminals are not supported on this platform yet.".into())
}

/// Synchronous on purpose: async commands may overtake each other, and typed
/// input must stay in order. It only queues, so it cannot block.
#[tauri::command]
pub fn pty_write(host: State<PtyHost>, id: String, data: String) -> Result<(), String> {
    host.get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?
        .input
        .send(data.into_bytes())
}

#[tauri::command]
pub fn pty_resize(host: State<PtyHost>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let live = host
        .get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?;
    #[cfg(unix)]
    {
        resize_fd(live.master_fd, cols.max(2), rows.max(2))
    }
    #[cfg(windows)]
    {
        let master = live.master.lock().unwrap_or_else(|e| e.into_inner());
        master
            .resize(portable_pty::PtySize {
                rows: rows.max(2),
                cols: cols.max(2),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| format!("Failed to resize terminal: {err}"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (live, cols, rows);
        Err("Terminals are not supported on this platform.".into())
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PtyStatus {
    foreground: Option<String>,
}

/// Off the main thread: outside Linux a running command costs a `ps` fork,
/// and the title poll calls it once a second for every open terminal.
#[tauri::command(async)]
pub fn pty_status(host: State<'_, PtyHost>, id: String) -> Result<PtyStatus, String> {
    let live = host
        .get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?;
    #[cfg(unix)]
    {
        let foreground = foreground_label(live.master_fd, live.pid);
        Ok(PtyStatus { foreground })
    }
    #[cfg(not(unix))]
    {
        let _ = live;
        Ok(PtyStatus { foreground: None })
    }
}

#[tauri::command]
pub fn pty_kill(host: State<PtyHost>, id: String) -> Result<(), String> {
    if let Some(live) = host.remove(&id) {
        terminate(live.pid);
        #[cfg(unix)]
        close_fd(live.master_fd);
    }
    Ok(())
}

/// Off the main thread: `kill_all` waits for the shells to die before it
/// returns, and a window close calls this while the app keeps running.
#[tauri::command(async)]
pub fn pty_kill_all(host: State<'_, PtyHost>) -> Result<(), String> {
    host.kill_all();
    Ok(())
}

#[cfg(unix)]
fn spawn_unix(
    app: AppHandle,
    id: String,
    workdir: std::path::PathBuf,
    cols: u16,
    rows: u16,
    program: Option<(String, Vec<String>)>,
) -> Result<(), String> {
    use std::fs::File;
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    let ticket = begin_spawn(&app, &id);
    let (shell, args) = program.unwrap_or_else(default_shell);
    let (master, slave) = open_pty(cols, rows)?;

    let mut cmd = Command::new(&shell);
    cmd.args(&args)
        .current_dir(&workdir)
        .stdin(dup_fd(slave.as_raw_fd())?)
        .stdout(dup_fd(slave.as_raw_fd())?)
        .stderr(dup_fd(slave.as_raw_fd())?)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("COLORFGBG", "15;0")
        .env("TERM_PROGRAM", "AnteDesktop")
        .env("PATH", crate::harness::gui_search_path());
    if let Some(home) = dirs_home() {
        cmd.env("HOME", &home);
    }
    cmd.env("PWD", &workdir);

    // setsid() already creates a new session and process group. Calling
    // process_group(0) first makes the child a group leader, so setsid()
    // fails with EPERM ("Operation not permitted").
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            // Controlling tty is best-effort; the shell still runs without it.
            let _ = libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            Ok(())
        });
    }

    // The terminal runs whatever the owner (or an agent in it) types: its own TCC-responsible process.
    // After the `pre_exec` above so `setsid` and the controlling tty are set before the exec.
    crate::disclaim::apply(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start {shell}: {e}"))?;
    drop(slave);
    let pid = child.id();

    let copies = dup_fd(master.as_raw_fd()).and_then(|a| Ok((a, dup_fd(master.as_raw_fd())?)));
    let (reader, writer) = match copies {
        Ok((reader, writer)) => (File::from(reader), File::from(writer)),
        Err(error) => {
            abandon(pid, child);
            return Err(error);
        }
    };

    let (lost_app, lost_id) = (app.clone(), id.clone());
    let live = Arc::new(LivePty {
        cwd: workdir,
        input: PtyInput::new(writer, move |error| report_lost_input(&lost_app, &lost_id, pid, error)),
        master_fd: master.as_raw_fd(),
        pid,
    });
    if !app.state::<PtyHost>().install(&id, ticket, &live) {
        abandon(pid, child);
        return Err(SPAWN_CANCELLED.into());
    }
    // Closed by whoever takes the terminal out of the host.
    let _ = master.into_raw_fd();

    let data_app = app.clone();
    let data_id = id.clone();
    thread::spawn(move || {
        let mut file = reader;
        let fd = file.as_raw_fd();
        let mut buf = vec![0_u8; READ_CHUNK];
        let mut acc = Vec::with_capacity(READ_CHUNK);
        let mut last_emit = Instant::now();
        loop {
            if acc.is_empty() {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        acc.extend_from_slice(&buf[..n]);
                        last_emit = Instant::now();
                    }
                    Err(_) => break,
                }
            } else if pty_should_flush(acc.len(), last_emit.elapsed())
                || !wait_readable(fd, PTY_COALESCE.saturating_sub(last_emit.elapsed()))
            {
                emit_pty_data(&data_app, &data_id, &acc);
                acc.clear();
                last_emit = Instant::now();
            } else {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => acc.extend_from_slice(&buf[..n]),
                    Err(_) => break,
                }
            }
        }
        emit_pty_data(&data_app, &data_id, &acc);
    });

    let wait_app = app;
    let wait_id = id;
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|status| status.code());
        // Only announce this child. A remount/respawn reuses the id, and the
        // previous wait thread must not paint "[process exited]" on the new PTY
        // or yank the replacement out of the host map.
        let emit = if let Some(host) = wait_app.try_state::<PtyHost>() {
            if let Some(live) = host.remove_if_pid(&wait_id, pid) {
                close_fd(live.master_fd);
                true
            } else {
                false
            }
        } else {
            false
        };
        if emit {
            let _ = wait_app.emit(EXIT_EVENT, PtyExit { id: wait_id, code });
        }
    });

    Ok(())
}

/// Stops a shell that never made it into the host, and reaps it.
#[cfg(unix)]
fn abandon(pid: u32, mut child: std::process::Child) {
    terminate(pid);
    thread::spawn(move || child.wait());
}

#[cfg(windows)]
fn spawn_windows(
    app: AppHandle,
    id: String,
    workdir: std::path::PathBuf,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};

    let ticket = begin_spawn(&app, &id);
    let (shell, args) = default_shell();
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| format!("Failed to open terminal: {err}"))?;

    let mut cmd = CommandBuilder::new(&shell);
    cmd.args(&args);
    cmd.cwd(&workdir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("COLORFGBG", "15;0");
    cmd.env("TERM_PROGRAM", "AnteDesktop");
    cmd.env("PATH", crate::harness::gui_search_path());
    if let Some(home) = dirs_home() {
        cmd.env("HOME", &home);
        cmd.env("USERPROFILE", &home);
    }
    cmd.env("PWD", workdir.to_string_lossy().as_ref());

    let mut child = crate::windows::spawn_pty(pair.slave.as_ref(), cmd)
        .map_err(|err| format!("Failed to start {shell}: {err}"))?;
    let pid = child.process_id().unwrap_or(0);
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("Failed to read terminal: {err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("Failed to write to terminal: {err}"))?;

    let (lost_app, lost_id) = (app.clone(), id.clone());
    let live = Arc::new(LivePty {
        cwd: workdir.clone(),
        input: PtyInput::new(writer, move |error| report_lost_input(&lost_app, &lost_id, pid, error)),
        master: Mutex::new(pair.master),
        pid,
    });
    if !app.state::<PtyHost>().install(&id, ticket, &live) {
        terminate(pid);
        thread::spawn(move || child.wait());
        return Err(SPAWN_CANCELLED.into());
    }

    let data_app = app.clone();
    let data_id = id.clone();
    thread::spawn(move || {
        let mut buf = vec![0_u8; READ_CHUNK];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    // ponytail: caps bridge traffic at 125 emits/s; use a timed
                    // drain only if sustained PTY throughput becomes limiting.
                    thread::sleep(PTY_COALESCE);
                    emit_pty_data(&data_app, &data_id, &buf[..n]);
                }
                Err(_) => break,
            }
        }
    });

    let wait_app = app;
    let wait_id = id;
    thread::spawn(move || {
        let code = child.wait().ok().map(|status| status.exit_code() as i32);
        let emit = if let Some(host) = wait_app.try_state::<PtyHost>() {
            host.remove_if_pid(&wait_id, pid).is_some()
        } else {
            false
        };
        if emit {
            let _ = wait_app.emit(EXIT_EVENT, PtyExit { id: wait_id, code });
        }
    });

    Ok(())
}

fn working_dir(cwd: &str) -> std::path::PathBuf {
    let path = expand_home(cwd);
    if path.is_dir() {
        return path;
    }
    dirs_home().map(std::path::PathBuf::from).unwrap_or(path)
}

fn default_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        if let Ok(comspec) = std::env::var("COMSPEC") {
            if !comspec.is_empty() {
                return (comspec, Vec::new());
            }
        }
        ("powershell.exe".into(), vec!["-NoLogo".into()])
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|shell| !shell.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh".into()
                } else {
                    "/bin/bash".into()
                }
            });
        let args = login_args(&shell)
            .iter()
            .map(|arg| (*arg).to_string())
            .collect();
        (shell, args)
    }
}

#[cfg(not(windows))]
fn login_args(shell: &str) -> &'static [&'static str] {
    match std::path::Path::new(shell)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or(shell)
    {
        "zsh" | "bash" | "sh" | "fish" => &["-l"],
        _ => &[],
    }
}

/// The hangup a closing shell expects, without `terminate`'s escalation.
#[cfg(unix)]
fn hangup(pid: u32) {
    if pid == 0 || pid == 1 {
        return;
    }
    let ipid = pid as i32;
    unsafe {
        libc::kill(ipid, libc::SIGHUP);
        libc::kill(-ipid, libc::SIGHUP);
    }
}

fn terminate(pid: u32) {
    if pid == 0 || pid == 1 {
        return;
    }
    #[cfg(unix)]
    {
        let ipid = pid as i32;
        unsafe {
            libc::kill(ipid, libc::SIGHUP);
            libc::kill(-ipid, libc::SIGHUP);
            libc::kill(ipid, libc::SIGTERM);
            libc::kill(-ipid, libc::SIGTERM);
        }
        thread::spawn(move || {
            thread::sleep(KILL_ESCALATE);
            unsafe {
                libc::kill(ipid, libc::SIGKILL);
                libc::kill(-ipid, libc::SIGKILL);
            }
        });
    }
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("taskkill");
        crate::hide_window_console(&mut cmd);
        let _ = cmd
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

/// Both ends are close-on-exec from the start. A copy that reached another
/// child would keep the shell alive after a crash, and would let a sandboxed
/// phone turn type into this terminal.
#[cfg(unix)]
pub(crate) fn open_pty(cols: u16, rows: u16) -> Result<(OwnedFd, OwnedFd), String> {
    use std::os::unix::io::FromRawFd;
    let flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
    let master = unsafe { libc::posix_openpt(flags) };
    if master < 0 {
        return Err(os_err("Failed to open terminal"));
    }
    let master = unsafe { OwnedFd::from_raw_fd(master) };
    let fd = master.as_raw_fd();
    if unsafe { libc::grantpt(fd) } != 0 || unsafe { libc::unlockpt(fd) } != 0 {
        return Err(os_err("Failed to unlock terminal"));
    }
    let name = slave_name(fd)?;
    let slave = unsafe { libc::open(name.as_ptr(), flags) };
    if slave < 0 {
        return Err(os_err("Failed to open terminal slave"));
    }
    let slave = unsafe { OwnedFd::from_raw_fd(slave) };
    resize_fd(fd, cols, rows)?;
    Ok((master, slave))
}

#[cfg(unix)]
fn slave_name(master: i32) -> Result<std::ffi::CString, String> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let mut buf = vec![0 as libc::c_char; 64];
        let ret = unsafe { libc::ptsname_r(master, buf.as_mut_ptr(), buf.len()) };
        if ret != 0 {
            return Err(os_err("Failed to resolve terminal name"));
        }
        let last = buf.len() - 1;
        buf[last] = 0;
        Ok(unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }.to_owned())
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let ptr = unsafe { libc::ptsname(master) };
        if ptr.is_null() {
            return Err(os_err("Failed to resolve terminal name"));
        }
        Ok(unsafe { std::ffi::CStr::from_ptr(ptr) }.to_owned())
    }
}

#[cfg(unix)]
fn resize_fd(fd: i32, cols: u16, rows: u16) -> Result<(), String> {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    if unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &size) } != 0 {
        return Err(os_err("Failed to resize terminal"));
    }
    Ok(())
}

/// Close-on-exec, and above stdio: `dup2` onto the same number would keep the flag.
#[cfg(unix)]
pub(crate) fn dup_fd(fd: i32) -> Result<OwnedFd, String> {
    use std::os::unix::io::FromRawFd;
    let next = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
    if next < 0 {
        return Err(os_err("Failed to duplicate terminal"));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(next) })
}

#[cfg(unix)]
fn close_fd(fd: i32) {
    if fd >= 0 {
        unsafe {
            libc::close(fd);
        }
    }
}

#[cfg(unix)]
fn os_err(ctx: &str) -> String {
    format!("{ctx}: {}", std::io::Error::last_os_error())
}

fn emit_pty_data(app: &AppHandle, id: &str, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
    let _ = app.emit(
        DATA_EVENT,
        PtyData {
            id: id.to_string(),
            data,
        },
    );
}

#[cfg(unix)]
fn pty_should_flush(buffered: usize, since: Duration) -> bool {
    buffered >= READ_CHUNK || since >= PTY_COALESCE
}

#[cfg(unix)]
fn wait_readable(fd: i32, timeout: Duration) -> bool {
    if timeout.is_zero() {
        return false;
    }
    let mut pollfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    unsafe { libc::poll(&mut pollfd, 1, ms) > 0 }
}

#[cfg(unix)]
fn foreground_label(master_fd: i32, shell_pid: u32) -> Option<String> {
    let mut pgrp: libc::pid_t = 0;
    if unsafe { libc::ioctl(master_fd, libc::TIOCGPGRP, &mut pgrp) } != 0 {
        return None;
    }
    let pid = pgrp;
    // An idle shell owns the foreground; settle that before any lookup.
    if pid <= 0 || pid == shell_pid as i32 {
        return None;
    }
    let label = process_label(pid)?;
    if is_shell_name(&label) {
        return None;
    }
    Some(label)
}

#[cfg(unix)]
fn process_label(pid: i32) -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Some(label) = proc_cmdline_label(pid) {
        return Some(label);
    }
    ps_label(pid)
}

/// The same argv `ps -o args=` prints, read without forking a process.
#[cfg(target_os = "linux")]
fn proc_cmdline_label(pid: i32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let args = String::from_utf8_lossy(&raw).replace('\0', " ");
    command_label(args.trim())
}

#[cfg(unix)]
fn ps_label(pid: i32) -> Option<String> {
    use std::process::Command;
    let output = Command::new(if cfg!(target_os = "macos") { "/bin/ps" } else { "ps" })
        .args(["-p", &pid.to_string(), "-o", "args="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let args = raw.trim();
    if args.is_empty() {
        return None;
    }
    command_label(args)
}

#[cfg(unix)]
fn command_label(args: &str) -> Option<String> {
    let parts: Vec<&str> = args.split_whitespace().collect();
    if parts.is_empty() {
        return None;
    }
    let exe = parts[0];
    let base = std::path::Path::new(exe)
        .file_name()
        .and_then(|name| name.to_str())?;
    if is_interpreter(base) {
        for part in parts.iter().skip(1) {
            if part.starts_with('-') {
                continue;
            }
            let name = std::path::Path::new(part)
                .file_name()
                .and_then(|name| name.to_str())?;
            if !name.starts_with('-') {
                return Some(name.to_string());
            }
        }
    }
    Some(base.to_string())
}

#[cfg(unix)]
fn is_interpreter(name: &str) -> bool {
    matches!(
        name,
        "node" | "nodejs" | "python" | "python3" | "ruby" | "deno" | "bun"
    )
}

#[cfg(unix)]
fn is_shell_name(name: &str) -> bool {
    matches!(
        name,
        "zsh" | "bash" | "sh" | "fish" | "nu" | "dash" | "ksh" | "tcsh" | "zsh5"
    )
}

#[cfg(all(test, unix))]
mod label_tests {
    use super::*;

    #[test]
    fn command_label_prefers_cli_over_interpreter() {
        assert_eq!(
            command_label("node /usr/local/bin/npm run build"),
            Some("npm".into())
        );
        assert_eq!(command_label("cargo build"), Some("cargo".into()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_cmdline_labels_a_live_process() {
        assert!(proc_cmdline_label(std::process::id() as i32).is_some());
    }

    #[test]
    fn shell_names_are_ignored() {
        assert!(is_shell_name("zsh"));
        assert!(!is_shell_name("npm"));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn login_args_for_common_shells() {
        assert_eq!(login_args("/bin/zsh"), &["-l"]);
        assert_eq!(login_args("/bin/bash"), &["-l"]);
        assert_eq!(login_args("/usr/bin/fish"), &["-l"]);
        assert_eq!(login_args("/usr/local/bin/nu"), &[] as &[&str]);
    }

    #[test]
    fn pty_flush_waits_for_a_full_chunk_or_the_coalesce_window() {
        assert!(!pty_should_flush(1, Duration::from_millis(1)));
        assert!(pty_should_flush(READ_CHUNK, Duration::from_millis(1)));
        assert!(pty_should_flush(1, PTY_COALESCE));
    }

    #[test]
    fn terminal_descriptors_are_never_inherited() {
        use std::os::fd::AsRawFd;
        let (master, slave) = open_pty(80, 24).unwrap();
        let copy = dup_fd(master.as_raw_fd()).unwrap();
        for (name, fd) in [("master", master.as_raw_fd()), ("slave", slave.as_raw_fd()), ("copy", copy.as_raw_fd())] {
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            assert!(flags & libc::FD_CLOEXEC != 0, "{name} has F_GETFD {flags}");
        }
    }

    fn live(pid: u32) -> Arc<LivePty> {
        Arc::new(LivePty {
            cwd: std::path::PathBuf::from("/test"),
            input: PtyInput::new(std::io::sink(), |_| {}),
            master_fd: -1,
            pid,
        })
    }

    #[test]
    fn remove_if_pid_ignores_a_replaced_session() {
        let host = PtyHost::new();
        let (ticket, _) = host.begin_spawn("term");
        assert!(host.install("term", ticket, &live(42)));
        assert!(host.remove_if_pid("term", 7).is_none());
        assert!(host.get("term").is_some());
        assert!(host.remove_if_pid("term", 42).is_some());
        assert!(host.get("term").is_none());
    }

    #[test]
    fn a_kill_or_newer_spawn_cancels_a_terminal_still_starting() {
        let host = PtyHost::new();
        let (ticket, _) = host.begin_spawn("term");
        assert!(host.remove("term").is_none());
        assert!(!host.install("term", ticket, &live(1)), "killed while starting");

        let (ticket, _) = host.begin_spawn("term");
        host.kill_all();
        assert!(!host.install("term", ticket, &live(2)), "kill_all while starting");

        let (first, _) = host.begin_spawn("term");
        let (second, _) = host.begin_spawn("term");
        assert!(host.install("term", second, &live(3)));
        assert!(!host.install("term", first, &live(4)), "the older spawn finished last");
        assert_eq!(host.get("term").map(|live| live.pid), Some(3));
    }

    /// A program that never reads: `send` returns at once, everything typed
    /// arrives in order once it does read, and the writer ends with the terminal.
    #[test]
    fn input_to_a_program_that_is_not_reading_waits_in_order() {
        let (master, slave) = open_pty(80, 24).unwrap();
        unsafe {
            let mut raw: libc::termios = std::mem::zeroed();
            libc::tcgetattr(slave.as_raw_fd(), &mut raw);
            libc::cfmakeraw(&mut raw);
            libc::tcsetattr(slave.as_raw_fd(), libc::TCSANOW, &raw);
        }
        let input = master_input(&master, |_| {});
        let mut expected = Vec::new();
        let started = Instant::now();
        for n in 0..2_000 {
            let line = format!("{n:0>79}\n").into_bytes();
            expected.extend_from_slice(&line);
            input.send(line).unwrap();
        }
        assert!(started.elapsed() < Duration::from_secs(2), "send blocked");
        assert!(input.waiting.load(Ordering::SeqCst) > 100_000, "the terminal took it all; nothing was tested");
        let mut got = vec![0; expected.len()];
        std::fs::File::from(slave).read_exact(&mut got).unwrap();
        assert!(got == expected, "input was lost or reordered");
    }

    #[test]
    fn input_beyond_the_limit_is_refused_and_a_failed_write_is_reported() {
        struct Stuck(mpsc::Receiver<()>);
        impl Write for Stuck {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                let _ = self.0.recv();
                Err(std::io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (release, stuck) = mpsc::channel();
        let (tell, told) = mpsc::channel();
        let input = PtyInput::new(Stuck(stuck), move |error| tell.send(error.to_string()).unwrap());
        input.send(vec![b'x'; INPUT_LIMIT - 1]).unwrap();
        assert!(input.send(vec![b'y'; 2]).unwrap_err().starts_with("Input not sent"));
        input.send(vec![b'z'; 1]).unwrap();
        release.send(()).unwrap();
        let error = told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(error.starts_with("Failed to write to terminal"), "{error}");
        assert_eq!(input.send(b"later".to_vec()).unwrap_err(), error);
    }

    fn master_input(master: &OwnedFd, on_error: impl FnOnce(&str) + Send + 'static) -> PtyInput {
        PtyInput::new(std::fs::File::from(dup_fd(master.as_raw_fd()).unwrap()), on_error)
    }

    /// The thread blocked on a program that is not reading ends when it dies.
    #[test]
    fn a_blocked_writer_ends_with_the_program() {
        let (master, slave) = open_pty(80, 24).unwrap();
        let (tell, told) = mpsc::channel();
        let input = master_input(&master, move |_| tell.send(()).unwrap());
        for _ in 0..200 {
            input.send(b"a line the program never reads, long enough to fill the terminal\n".to_vec()).unwrap();
        }
        thread::sleep(Duration::from_millis(200));
        assert!(input.waiting.load(Ordering::SeqCst) > 0, "nothing was blocked");
        drop(slave);
        told.recv_timeout(Duration::from_secs(5)).expect("the writer thread leaked");
    }
}
