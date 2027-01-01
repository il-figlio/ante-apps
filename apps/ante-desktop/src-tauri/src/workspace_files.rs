//! `.ante/` workspace files (Milestone G-5): the rules files appended to every
//! session, and the worktree setup and swarm check hooks.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

/// Each rules file is cut at this many bytes (with a marker).
pub const RULES_CAP: usize = 32 * 1024;
const TRUNCATED: &str = "\n\n[truncated: file exceeds 32 KB]";
const RULES_FILE: &str = "AGENTS.md";
const SETUP_LOG: &str = "ante-worktree-setup.log";
pub const HOOK_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Bytes of a hook's combined output kept, oldest first (a tail).
const CHECK_OUTPUT_CAP: usize = 4096;
/// How long output readers may take to finish after the hook's group is gone.
const DRAIN_GRACE: Duration = Duration::from_secs(2);
pub const SETUP_EVENT: &str = "worktree-setup";

/// Read a rules file: trimmed, empty means absent, capped. When `root` is
/// given the file must resolve (symlinks followed) to a place inside it.
pub fn read_rules_file(path: &Path, root: Option<&Path>) -> Option<String> {
    let real = std::fs::canonicalize(path).ok()?;
    // Without a link on the way: one that was put there since would lead out.
    let file = match root {
        Some(root) => {
            let root = std::fs::canonicalize(root).ok()?;
            crate::nofollow::find(&root, real.strip_prefix(&root).ok()?).ok()?
        }
        None => crate::nofollow::find(real.parent()?, Path::new(real.file_name()?)).ok()?,
    };
    let crate::nofollow::Found::File(file) = file else { return None };
    let mut bytes = Vec::new();
    file.take(RULES_CAP as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let over = bytes.len() > RULES_CAP;
    bytes.truncate(RULES_CAP);
    // A cut can land inside a character; drop the partial one.
    let mut text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => {
            let valid = error.utf8_error().valid_up_to();
            String::from_utf8_lossy(&error.as_bytes()[..valid]).into_owned()
        }
    };
    text = text.trim().to_owned();
    if text.is_empty() {
        return None;
    }
    if over {
        text.push_str(TRUNCATED);
    }
    Some(text)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRules {
    /// The block to append to rules; empty when there are no files.
    pub text: String,
    /// Changes whenever the text does; empty when there is no text.
    pub hash: String,
}

/// App-data file first, then the project's, then each active (trusted and
/// enabled) plugin's `instructions.md` under "## Plugin <id>" (same cap, and
/// a symlink out of the plugin folder is refused). `app_dir` is the app data
/// dir, which also holds `plugins/`.
pub fn assemble_rules(app_dir: Option<&Path>, project: Option<&Path>) -> WorkspaceRules {
    let mut sections = Vec::new();
    if let Some(text) = app_dir.and_then(|dir| read_rules_file(&dir.join(RULES_FILE), Some(dir))) {
        sections.push(format!(
            "## Your rules for every project (app AGENTS.md)\n{text}"
        ));
    }
    if let Some(project) = project {
        if let Some(text) = read_rules_file(&project.join(".ante").join(RULES_FILE), Some(project))
        {
            sections.push(format!(
                "## Rules for this project (.ante/AGENTS.md)\n{text}"
            ));
        }
    }
    if let Some(app_dir) = app_dir {
        for (id, file, dir) in crate::plugins::instruction_files(app_dir, project) {
            if let Some(text) = read_rules_file(&file, Some(&dir)) {
                sections.push(format!("## Plugin {id}\n{text}"));
            }
        }
    }
    if sections.is_empty() {
        return WorkspaceRules {
            text: String::new(),
            hash: String::new(),
        };
    }
    let text = format!(
        "<workspace_rules>\nThe user keeps these standing rules; follow them.\n\n{}\n</workspace_rules>",
        sections.join("\n\n")
    );
    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
    WorkspaceRules {
        text,
        hash: hash[..16].to_owned(),
    }
}

#[tauri::command(async)]
pub fn workspace_rules(app: AppHandle, project: Option<String>) -> WorkspaceRules {
    let app_dir = app.path().app_data_dir().ok();
    let project = project
        .filter(|p| !p.trim().is_empty())
        .map(|p| crate::fs::expand_home(&p));
    assemble_rules(app_dir.as_deref(), project.as_deref())
}

// ---- project hooks ----

#[derive(Clone, Copy)]
pub(crate) enum ProjectHook {
    WorktreeSetup,
    SwarmCheck,
}

impl ProjectHook {
    fn name(self) -> &'static str {
        match self {
            Self::WorktreeSetup => "worktree-setup",
            Self::SwarmCheck => "swarm-check",
        }
    }

    fn missing(self) -> String {
        format!("This project has no .ante/{}", self.name())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum SetupOutcome {
    Succeeded,
    Failed(Option<i32>),
    TimedOut,
    SpawnError(String),
}

/// How a hook's output is captured while it runs.
enum Sink {
    /// `stdout` and `stderr` share one file offset, preserving write order, for
    /// a persistent log.
    Log(File),
    /// `stdout` and `stderr` drain through pipes into a bounded tail (the last
    /// `cap` bytes, kept as well as write order across the two streams allows).
    Ring(usize),
}

/// Keeps the last `cap` bytes written to it, dropping the oldest first.
struct Ring {
    buf: VecDeque<u8>,
    cap: usize,
}

impl Ring {
    fn new(cap: usize) -> Ring {
        Ring {
            buf: VecDeque::new(),
            cap,
        }
    }
    fn push(&mut self, data: &[u8]) {
        if data.len() >= self.cap {
            self.buf.clear();
            self.buf
                .extend(data[data.len() - self.cap..].iter().copied());
            return;
        }
        while self.buf.len() + data.len() > self.cap {
            self.buf.pop_front();
        }
        self.buf.extend(data.iter().copied());
    }
    fn text(&self) -> String {
        let bytes: Vec<u8> = self.buf.iter().copied().collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

#[cfg(unix)]
fn drain<R: Read + std::os::fd::AsRawFd>(
    mut source: R,
    ring: &std::sync::Mutex<Ring>,
    stop: &AtomicBool,
) {
    let fd = source.as_raw_fd();
    // Only the read end is nonblocking; the child can write as usual.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return;
    }
    drain_output(|chunk| source.read(chunk), ring, stop);
}

#[cfg(windows)]
fn drain<R: Read + std::os::windows::io::AsRawHandle>(
    mut source: R,
    ring: &std::sync::Mutex<Ring>,
    stop: &AtomicBool,
) {
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;

    // These pipes have one reader each. Reading only what is already buffered
    // keeps the read cancellable even if an inherited write handle stays open.
    drain_output(
        |chunk| {
            let mut available = 0;
            let ok = unsafe {
                PeekNamedPipe(
                    source.as_raw_handle(),
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut available,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            if available == 0 {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            let len = chunk.len().min(available as usize);
            source.read(&mut chunk[..len])
        },
        ring,
        stop,
    );
}

fn drain_output(
    mut read: impl FnMut(&mut [u8]) -> io::Result<usize>,
    ring: &std::sync::Mutex<Ring>,
    stop: &AtomicBool,
) {
    let mut chunk = [0u8; 8 * 1024];
    while !stop.load(Ordering::Relaxed) {
        match read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => ring.lock().unwrap().push(&chunk[..n]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }
}

/// SIGKILL the leader's whole process group. The group outlives the leader
/// while any member is alive, so this still reaches children after the leader
/// is reaped. Children that changed their own process group are not covered.
#[cfg(unix)]
fn kill_group(pid: u32) {
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

/// Run the script at `script` in `worktree`, capturing output through `sink` and
/// stopping it at `limit`. Returns the outcome and, for [`Sink::Ring`], the
/// bounded output tail. When the leader exits (normally or on timeout) its
/// process group is killed so background children do not outlive it; children
/// that left the group are not tracked. On Windows the tree is stopped by its
/// job's kill-on-close.
fn run_script(
    script: &Path,
    project_root: &Path,
    worktree: &Path,
    sink: Sink,
    limit: Duration,
    #[cfg(windows)] hook: ProjectHook,
) -> (SetupOutcome, Option<String>) {
    let cap = match &sink {
        Sink::Ring(cap) => Some(*cap),
        Sink::Log(_) => None,
    };
    let mut command = Command::new(script);
    command
        .current_dir(worktree)
        .env("ANTE_PROJECT_ROOT", project_root)
        .env("ANTE_WORKTREE", worktree)
        .stdin(Stdio::null());
    match sink {
        Sink::Log(out) => match out.try_clone() {
            Ok(err) => {
                command.stdout(Stdio::from(out)).stderr(Stdio::from(err));
            }
            Err(error) => return (SetupOutcome::SpawnError(error.to_string()), None),
        },
        Sink::Ring(_) => {
            command.stdout(Stdio::piped()).stderr(Stdio::piped());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    crate::disclaim::apply(&mut command);
    #[cfg(windows)]
    let mut job = None;
    #[cfg(windows)]
    let child = match hook {
        ProjectHook::WorktreeSetup => command.spawn(),
        ProjectHook::SwarmCheck => {
            crate::windows::spawn_in_own_job(&mut command).map(|(child, handle)| {
                job = Some(handle);
                child
            })
        }
    };
    #[cfg(not(windows))]
    let child = command.spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => return (SetupOutcome::SpawnError(error.to_string()), None),
    };
    // Drain each stream while the hook runs, so a full pipe cannot block it.
    let collector = cap.map(|cap| {
        let ring = std::sync::Arc::new(std::sync::Mutex::new(Ring::new(cap)));
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let mut threads = Vec::new();
        if let Some(out) = child.stdout.take() {
            let ring = ring.clone();
            let stop = stop.clone();
            threads.push(thread::spawn(move || drain(out, &ring, &stop)));
        }
        if let Some(err) = child.stderr.take() {
            let ring = ring.clone();
            let stop = stop.clone();
            threads.push(thread::spawn(move || drain(err, &ring, &stop)));
        }
        (ring, stop, threads)
    });
    let started = Instant::now();
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // Stop the tree before draining so lingering write-ends close: on
                // Unix SIGKILL the group; on Windows the job kills it on close.
                #[cfg(unix)]
                kill_group(child.id());
                #[cfg(windows)]
                drop(job.take());
                break if status.success() {
                    SetupOutcome::Succeeded
                } else {
                    SetupOutcome::Failed(status.code())
                };
            }
            Ok(None) if started.elapsed() >= limit => {
                #[cfg(unix)]
                kill_group(child.id());
                #[cfg(windows)]
                drop(job.take());
                let _ = child.kill();
                let _ = child.wait();
                break SetupOutcome::TimedOut;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(error) => {
                #[cfg(unix)]
                kill_group(child.id());
                #[cfg(windows)]
                drop(job.take());
                break SetupOutcome::SpawnError(error.to_string());
            }
        }
    };
    // Give the drains time to consume buffered output. If a child outside the
    // group still holds a write end open, stop the readers and close their pipes.
    let output = collector.map(|(ring, stop, threads)| {
        let deadline = Instant::now() + DRAIN_GRACE;
        while threads.iter().any(|t| !t.is_finished()) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        stop.store(true, Ordering::Relaxed);
        for thread in threads {
            let _ = thread.join();
        }
        let text = ring.lock().unwrap().text();
        text
    });
    (outcome, output)
}

fn snapshot_dir() -> io::Result<tempfile::TempDir> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
    }
    #[cfg(not(unix))]
    {
        tempfile::tempdir()
    }
}

/// Stage the approved bytes in a private temp snapshot (dir and file `0700`, in
/// the app's temp, not the worktree) and run *that*, so a hook script swapped on
/// disk after approval cannot change what executes.
fn run_approved(
    bytes: &[u8],
    hook: ProjectHook,
    project_root: &Path,
    worktree: &Path,
    sink: Sink,
    limit: Duration,
) -> (SetupOutcome, Option<String>) {
    let dir = match snapshot_dir() {
        Ok(dir) => dir,
        Err(error) => {
            return (
                SetupOutcome::SpawnError(format!("Could not create a private temp dir: {error}")),
                None,
            )
        }
    };
    let snapshot = match write_snapshot(dir.path(), hook, bytes) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            return (
                SetupOutcome::SpawnError(format!(
                    "Could not stage the approved {}: {error}",
                    hook.name()
                )),
                None,
            )
        }
    };
    // The snapshot (not the mutable project path) is what runs; it is removed
    // when `dir` drops after the process group is gone and the drains joined.
    run_script(
        &snapshot,
        project_root,
        worktree,
        sink,
        limit,
        #[cfg(windows)]
        hook,
    )
}

/// Write `bytes` to a private executable file in the `0700` temp dir `dir`.
fn write_snapshot(dir: &Path, hook: ProjectHook, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let path = dir.join(hook.name());
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    options.open(&path)?.write_all(bytes)?;
    Ok(path)
}

fn run_setup(
    project_root: &Path,
    worktree: &Path,
    log: &Path,
    limit: Duration,
    bytes: &[u8],
) -> SetupOutcome {
    // Only a new file: a link left at this name would be written through.
    match File::create_new(log) {
        Ok(out) => {
            run_approved(
                bytes,
                ProjectHook::WorktreeSetup,
                project_root,
                worktree,
                Sink::Log(out),
                limit,
            )
            .0
        }
        Err(error) => SetupOutcome::SpawnError(error.to_string()),
    }
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SetupEvent {
    pub worktree: String,
    pub project: String,
    /// started | succeeded | failed | timeout | skipped | needs-approval
    pub status: &'static str,
    pub message: String,
    pub log_path: String,
    /// needs-approval: the script, its SHA-256 (sent back to approve) and the
    /// full text for review.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

// ---- hook script approval ----
//
// A cloned repo's `.ante/worktree-setup` or `.ante/swarm-check` is code from
// whoever wrote the repo, so it runs only after the user approved that exact
// content for that project. Approvals live next to plugin trust
// (`<app data>/plugins/state.json`: canonical project → SHA-256 of the script).

/// A hook must fit in its approval preview in full.
#[cfg(any(unix, test))]
const MAX_SCRIPT: u64 = 256 * 1024;
#[cfg(any(unix, test))]
const SCRIPT_TOO_LARGE: &str = "The hook script exceeds the 256 KiB approval preview limit";

#[derive(Debug, PartialEq, Eq)]
pub enum SetupApproval {
    /// Approved for this project; the bytes that were hashed, which the caller
    /// must run (never the path again, which could have been swapped).
    Approved(Vec<u8>),
    Needed {
        hash: String,
        preview: String,
    },
}

/// Open each component below the selected project by directory handle, so a
/// substituted symlink cannot redirect the read outside the project.
#[cfg(unix)]
fn read_script(project: &Path, hook: ProjectHook) -> Result<Option<String>, String> {
    use std::ffi::{CStr, CString};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    fn open_component(dir: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
        // Callers pass a single component; openat never follows a symlink here.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | flags,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A successful openat returns a new fd owned by this File.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    let root = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY)
        .open(project)
        .map_err(|e| e.to_string())?;
    let script = project.join(".ante").join(hook.name());
    let name = CString::new(hook.name()).expect("hook names have no NUL bytes");
    let file = match open_component(&root, c".ante", libc::O_DIRECTORY)
        // Don't block opening a FIFO in place of the hook.
        .and_then(|dir| open_component(&dir, &name, libc::O_NONBLOCK))
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Could not open {}: {error}", script.display())),
    };
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("The hook script is not a regular file".into());
    }
    if meta.permissions().mode() & 0o111 == 0 {
        return Err(format!(
            "{} is not executable (chmod +x it)",
            script.display()
        ));
    }
    if meta.len() > MAX_SCRIPT {
        return Err(SCRIPT_TOO_LARGE.into());
    }
    read_script_bytes(file).map(Some)
}

/// Without a containment-safe open here (Windows reparse points), hooks are
/// refused rather than read; a project without one is unaffected.
#[cfg(not(unix))]
fn read_script(project: &Path, hook: ProjectHook) -> Result<Option<String>, String> {
    let ante = project.join(".ante");
    if std::fs::symlink_metadata(ante.join(hook.name())).is_err()
        && std::fs::symlink_metadata(&ante).map_or(true, |m| m.is_dir())
    {
        return Ok(None);
    }
    Err("Project hooks are not supported on this platform yet".into())
}

#[cfg(any(unix, test))]
fn read_script_bytes(source: impl Read) -> Result<String, String> {
    // The file can grow after the metadata check. Read only one extra byte to
    // distinguish an exact fit from an oversized script.
    let mut bytes = Vec::new();
    source
        .take(MAX_SCRIPT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_SCRIPT {
        return Err(SCRIPT_TOO_LARGE.into());
    }
    String::from_utf8(bytes).map_err(|_| "The hook script must be UTF-8 text to preview it".into())
}

fn script_hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Whether `project`'s `script` matches the approval in `state_file`.
fn setup_approval(
    state_file: &Path,
    project: &Path,
    hook: ProjectHook,
) -> Result<Option<SetupApproval>, String> {
    let Some(preview) = read_script(project, hook)? else {
        return Ok(None);
    };
    let hash = script_hash(preview.as_bytes());
    let state = crate::plugins::PluginState::load(state_file);
    let key = crate::plugins::path_key(&canonical(project));
    let approvals = match hook {
        ProjectHook::WorktreeSetup => state.setup_scripts,
        ProjectHook::SwarmCheck => state.swarm_checks,
    };
    if approvals.get(&key) == Some(&hash) {
        Ok(Some(SetupApproval::Approved(preview.into_bytes())))
    } else {
        Ok(Some(SetupApproval::Needed { hash, preview }))
    }
}

pub(crate) fn plugin_state_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(crate::plugins::Paths::under(&dir).state_file)
}

/// The user reviewed `project`'s script at `hash`: record it, if the script
/// on disk is still exactly that one.
pub(crate) fn approve_setup(
    app: &AppHandle,
    project: &Path,
    hash: &str,
    hook: ProjectHook,
) -> Result<(), String> {
    crate::plugins::update_state(app, |state| record_approval(state, project, hash, hook))
}

fn record_approval(
    state: &mut crate::plugins::PluginState,
    project: &Path,
    hash: &str,
    hook: ProjectHook,
) -> Result<(), String> {
    let script = read_script(project, hook)?.ok_or_else(|| hook.missing())?;
    let current = script_hash(script.as_bytes());
    if current != hash {
        return Err(format!(
            "The {} script changed after you reviewed it. Review it again.",
            hook.name()
        ));
    }
    let approvals = match hook {
        ProjectHook::WorktreeSetup => &mut state.setup_scripts,
        ProjectHook::SwarmCheck => &mut state.swarm_checks,
    };
    approvals.insert(
        crate::plugins::path_key(&canonical(project)),
        hash.to_owned(),
    );
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum SwarmCheck {
    Passed { output: String },
    Failed { output: String },
    Skipped { output: String },
    NeedsApproval { hash: String, preview: String },
}

pub(crate) fn run_swarm_check(
    state_file: &Path,
    project: &Path,
    worktree: &Path,
    limit: Duration,
) -> Result<SwarmCheck, String> {
    let hook = ProjectHook::SwarmCheck;
    // Hash and read once; the run uses these bytes, never the mutable path again.
    let bytes = match setup_approval(state_file, project, hook) {
        Ok(None) => {
            return Ok(SwarmCheck::Skipped {
                output: hook.missing(),
            });
        }
        Ok(Some(SetupApproval::Needed { hash, preview })) => {
            return Ok(SwarmCheck::NeedsApproval { hash, preview });
        }
        Ok(Some(SetupApproval::Approved(bytes))) => bytes,
        Err(error) => return Ok(SwarmCheck::Skipped { output: error }),
    };
    // Output drains through pipes into a bounded ring, keeping the last
    // CHECK_OUTPUT_CAP bytes (write order across streams kept as best as a
    // pipe allows) rather than growing an unbounded temp file.
    let (outcome, tail) = run_approved(
        &bytes,
        hook,
        project,
        worktree,
        Sink::Ring(CHECK_OUTPUT_CAP),
        limit,
    );
    let tail = tail.unwrap_or_default();
    Ok(match outcome {
        SetupOutcome::Succeeded => SwarmCheck::Passed { output: tail },
        SetupOutcome::Failed(code) => SwarmCheck::Failed {
            output: if tail.is_empty() {
                format!(
                    "Swarm check failed (exit {}).",
                    code.map_or("signal".into(), |c| c.to_string())
                )
            } else {
                tail
            },
        },
        SetupOutcome::TimedOut => SwarmCheck::Failed {
            output: format!("Swarm check timed out.\n{tail}"),
        },
        SetupOutcome::SpawnError(error) => SwarmCheck::Failed {
            output: format!("Swarm check could not run: {error}"),
        },
    })
}

fn git_dir(worktree: &Path) -> Option<PathBuf> {
    // git-contain: exempt (rev-parse --absolute-git-dir)
    let mut command = Command::new("git");
    crate::git_harden::harden(&mut command, false);
    let out = command
        .arg("-C")
        .arg(worktree)
        .args(["rev-parse", "--absolute-git-dir"])
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
}

/// After a worktree is created: run `.ante/worktree-setup` once, in the
/// background. Failure never touches the worktree; it is reported by event.
pub fn spawn_worktree_setup(app: AppHandle, project_root: PathBuf, worktree: PathBuf) {
    let hook = ProjectHook::WorktreeSetup;
    let Some(state_file) = plugin_state_file(&app) else {
        return;
    };
    let approved_bytes = match setup_approval(&state_file, &project_root, hook) {
        Ok(None) => return,
        Ok(Some(SetupApproval::Approved(bytes))) => bytes,
        Ok(Some(SetupApproval::Needed { hash, preview })) => {
            let script = project_root.join(".ante").join(hook.name());
            let _ = app.emit(
                SETUP_EVENT,
                SetupEvent {
                    worktree: worktree.display().to_string(),
                    project: project_root.display().to_string(),
                    status: "needs-approval",
                    message: "This project has a worktree setup script. Review it before it runs."
                        .into(),
                    script_path: Some(script.display().to_string()),
                    script_hash: Some(hash),
                    preview: Some(preview),
                    ..Default::default()
                },
            );
            return;
        }
        Err(error) => {
            let _ = app.emit(
                SETUP_EVENT,
                SetupEvent {
                    worktree: worktree.display().to_string(),
                    project: project_root.display().to_string(),
                    status: "skipped",
                    message: format!("Worktree setup was not run: {error}"),
                    ..Default::default()
                },
            );
            return;
        }
    };
    std::thread::spawn(move || {
        // The worktree's own git dir goes away with it, so "once" survives a
        // recovered creation but not a deleted-and-recreated worktree.
        let Some(dir) = git_dir(&worktree) else {
            return;
        };
        let log = dir.join(SETUP_LOG);
        if log.exists() {
            return;
        }
        let event = |status: &'static str, message: String| SetupEvent {
            worktree: worktree.display().to_string(),
            project: project_root.display().to_string(),
            status,
            message,
            log_path: log.display().to_string(),
            ..Default::default()
        };
        let _ = app.emit(
            SETUP_EVENT,
            event("started", "Running .ante/worktree-setup".into()),
        );
        let outcome = run_setup(
            &project_root,
            &worktree,
            &log,
            HOOK_TIMEOUT,
            &approved_bytes,
        );
        let done = match outcome {
            SetupOutcome::Succeeded => event("succeeded", "Worktree setup finished".into()),
            SetupOutcome::Failed(code) => event(
                "failed",
                format!(
                    "Worktree setup failed (exit {}). The worktree was kept.",
                    code.map_or("signal".into(), |c| c.to_string())
                ),
            ),
            SetupOutcome::TimedOut => event(
                "timeout",
                "Worktree setup was stopped after 10 minutes. The worktree was kept.".into(),
            ),
            SetupOutcome::SpawnError(error) => {
                event("failed", format!("Worktree setup could not start: {error}"))
            }
        };
        let _ = app.emit(SETUP_EVENT, done);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Dir {
            let dir = std::env::temp_dir().join(format!("ante-wsfiles-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join(".ante")).unwrap();
            Dir(std::fs::canonicalize(&dir).unwrap())
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn rules_are_trimmed_and_empty_is_absent() {
        let d = Dir::new();
        let f = d.0.join(".ante/AGENTS.md");
        std::fs::write(&f, "  \n\n").unwrap();
        assert_eq!(read_rules_file(&f, Some(&d.0)), None);
        std::fs::write(&f, "\n be kind \n").unwrap();
        assert_eq!(read_rules_file(&f, Some(&d.0)).as_deref(), Some("be kind"));
        assert_eq!(read_rules_file(&d.0.join("nope.md"), Some(&d.0)), None);
    }

    #[test]
    fn rules_are_capped_with_a_marker_on_a_char_boundary() {
        let d = Dir::new();
        let f = d.0.join(".ante/AGENTS.md");
        std::fs::write(&f, "é".repeat(RULES_CAP)).unwrap();
        let text = read_rules_file(&f, Some(&d.0)).unwrap();
        assert!(text.ends_with(TRUNCATED));
        assert!(text.len() <= RULES_CAP + TRUNCATED.len());
        std::fs::write(&f, "a".repeat(RULES_CAP)).unwrap();
        assert!(!read_rules_file(&f, Some(&d.0))
            .unwrap()
            .contains("truncated"));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_leaving_the_project_is_refused() {
        let d = Dir::new();
        let outside = Dir::new();
        std::fs::write(outside.0.join("secret.md"), "secret").unwrap();
        let link = d.0.join(".ante/AGENTS.md");
        std::os::unix::fs::symlink(outside.0.join("secret.md"), &link).unwrap();
        assert_eq!(read_rules_file(&link, Some(&d.0)), None);
        // A link that stays inside is fine.
        std::fs::remove_file(&link).unwrap();
        std::fs::write(d.0.join("real.md"), "ok").unwrap();
        std::os::unix::fs::symlink(d.0.join("real.md"), &link).unwrap();
        assert_eq!(read_rules_file(&link, Some(&d.0)).as_deref(), Some("ok"));
    }

    #[test]
    fn assembly_orders_app_then_project_and_hash_tracks_content() {
        let app = Dir::new();
        let proj = Dir::new();
        assert_eq!(assemble_rules(Some(&app.0), Some(&proj.0)).text, "");
        std::fs::write(proj.0.join(".ante/AGENTS.md"), "PROJECT").unwrap();
        std::fs::write(app.0.join("AGENTS.md"), "APP").unwrap();
        let a = assemble_rules(Some(&app.0), Some(&proj.0));
        assert!(a.text.find("APP").unwrap() < a.text.find("PROJECT").unwrap());
        std::fs::write(proj.0.join(".ante/AGENTS.md"), "PROJECT2").unwrap();
        let b = assemble_rules(Some(&app.0), Some(&proj.0));
        assert_ne!(a.hash, b.hash);
        assert_eq!(b, assemble_rules(Some(&app.0), Some(&proj.0)));
    }

    #[test]
    fn active_plugin_instructions_follow_the_agents_files() {
        let app = Dir::new();
        let proj = Dir::new();
        std::fs::write(proj.0.join(".ante/AGENTS.md"), "PROJECT").unwrap();
        let plugin = |root: &Path, id: &str, text: &str| {
            let dir = root.join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(
                dir.join("ante-plugin.json"),
                format!(r#"{{"schemaVersion":1,"id":"{id}","name":"P"}}"#),
            )
            .unwrap();
            std::fs::write(dir.join("instructions.md"), text).unwrap();
            dir
        };
        // A user plugin (trusted by being the user's) applies; an untrusted
        // project plugin does not.
        plugin(&app.0.join("plugins"), "mine", "USER PLUGIN");
        plugin(&proj.0.join(".ante/plugins"), "theirs", "PROJECT PLUGIN");
        let a = assemble_rules(Some(&app.0), Some(&proj.0));
        assert!(
            a.text.find("PROJECT").unwrap() < a.text.find("## Plugin mine\nUSER PLUGIN").unwrap()
        );
        assert!(!a.text.contains("PROJECT PLUGIN"));
        // Trusting the project plugin adds it (and changes the hash).
        let paths = crate::plugins::Paths::under(&app.0);
        let found = crate::plugins::discover(Some(&proj.0), &paths.user_root);
        let theirs = found.iter().find(|p| p.id == "theirs").unwrap();
        let mut state = crate::plugins::PluginState::default();
        state
            .trust
            .entry(crate::plugins::path_key(&proj.0))
            .or_default()
            .insert(
                "theirs".into(),
                theirs.loaded.as_ref().unwrap().hash.clone(),
            );
        state.save(&paths.state_file).unwrap();
        let b = assemble_rules(Some(&app.0), Some(&proj.0));
        assert!(b.text.contains("## Plugin theirs\nPROJECT PLUGIN"));
        assert_ne!(a.hash, b.hash);
        // Disabled plugins drop out.
        state.disabled.insert("user:mine".into());
        state.save(&paths.state_file).unwrap();
        assert!(!assemble_rules(Some(&app.0), Some(&proj.0))
            .text
            .contains("USER PLUGIN"));
        // Capped like any rules file.
        plugin(&app.0.join("plugins"), "big", &"x".repeat(RULES_CAP + 10));
        let c = assemble_rules(Some(&app.0), Some(&proj.0));
        assert!(c.text.contains("## Plugin big") && c.text.contains(TRUNCATED.trim()));
    }

    #[cfg(unix)]
    fn fingerprint(script: &Path) -> String {
        script_hash(&std::fs::read(script).unwrap())
    }

    #[cfg(unix)]
    fn script(d: &Dir, body: &str, mode: u32) -> PathBuf {
        hook_script(d, ProjectHook::WorktreeSetup, body, mode)
    }

    #[cfg(unix)]
    fn hook_script(d: &Dir, hook: ProjectHook, body: &str, mode: u32) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = d.0.join(".ante").join(hook.name());
        std::fs::write(&p, body).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
        p
    }

    #[cfg(unix)]
    #[test]
    fn hook_read_covers_absent_non_executable_and_executable() {
        let d = Dir::new();
        let hook = ProjectHook::WorktreeSetup;
        assert_eq!(read_script(&d.0, hook).unwrap(), None);
        script(&d, "#!/bin/sh\n", 0o644);
        assert!(read_script(&d.0, hook).unwrap_err().contains("chmod +x"));
        script(&d, "#!/bin/sh\n", 0o755);
        assert_eq!(
            read_script(&d.0, hook).unwrap().as_deref(),
            Some("#!/bin/sh\n")
        );
    }

    #[cfg(unix)]
    #[test]
    fn hook_read_refuses_symlinks_below_the_project_root() {
        use std::os::unix::fs::symlink;

        let project = Dir::new();
        let outside = Dir::new();
        let hook = ProjectHook::SwarmCheck;
        let external_hook = hook_script(&outside, hook, "#!/bin/sh\necho outside\n", 0o755);
        let ante = project.0.join(".ante");
        let local_hook = ante.join(hook.name());

        symlink(&external_hook, &local_hook).unwrap();
        assert!(read_script(&project.0, hook).is_err());
        std::fs::remove_file(local_hook).unwrap();

        std::fs::remove_dir(&ante).unwrap();
        symlink(outside.0.join(".ante"), &ante).unwrap();
        assert!(read_script(&project.0, hook).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn setup_script_needs_approval_of_its_exact_content() {
        let d = Dir::new();
        let hook = ProjectHook::WorktreeSetup;
        let data = Dir::new();
        let state_file = data.0.join("plugins/state.json");
        let full = format!(
            "#!/bin/sh\n{}",
            (1..=50).map(|i| format!("echo {i}\n")).collect::<String>()
        );
        script(&d, &full, 0o755);
        let Some(SetupApproval::Needed { hash, preview }) =
            setup_approval(&state_file, &d.0, hook).unwrap()
        else {
            panic!("a new script must need approval")
        };
        assert_eq!(hash.len(), 64);
        // Approving covers the whole script, so the preview is the whole script.
        assert_eq!(preview, full);
        // Approved for this project (keyed by the canonical path): the approval
        // check hands back the exact bytes it hashed, for running a snapshot.
        let mut state = crate::plugins::PluginState::default();
        state
            .setup_scripts
            .insert(crate::plugins::path_key(&d.0), hash.clone());
        state.save(&state_file).unwrap();
        let Some(SetupApproval::Approved(bytes)) = setup_approval(&state_file, &d.0, hook).unwrap()
        else {
            panic!("an approved script must be returned")
        };
        assert_eq!(bytes, full.as_bytes());
        // Through a symlinked project path too.
        let link = data.0.join("link");
        std::os::unix::fs::symlink(&d.0, &link).unwrap();
        assert!(matches!(
            setup_approval(&state_file, &link, hook).unwrap(),
            Some(SetupApproval::Approved(_))
        ));
        // Another project with the same script is not approved.
        let other = Dir::new();
        script(&other, &full, 0o755);
        assert!(matches!(
            setup_approval(&state_file, &other.0, hook).unwrap(),
            Some(SetupApproval::Needed { .. })
        ));
        // A changed script asks again.
        script(&d, "#!/bin/sh\necho changed\n", 0o755);
        let Some(SetupApproval::Needed {
            hash: next,
            preview,
        }) = setup_approval(&state_file, &d.0, hook).unwrap()
        else {
            panic!("a changed script must need approval again")
        };
        assert_ne!(next, hash);
        assert_eq!(preview, "#!/bin/sh\necho changed\n");
    }

    #[cfg(unix)]
    #[test]
    fn hook_snapshot_is_private_and_refuses_to_overwrite() {
        use std::os::unix::fs::PermissionsExt;

        let dir = snapshot_dir().unwrap();
        let hook = ProjectHook::SwarmCheck;
        let path = write_snapshot(dir.path(), hook, b"approved").unwrap();
        for private in [dir.path(), &path] {
            assert_eq!(
                private.metadata().unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        let error = write_snapshot(dir.path(), hook, b"replacement").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(path).unwrap(), b"approved");
    }

    #[test]
    fn hook_read_stops_one_byte_past_the_limit_even_if_the_file_grows() {
        // Model a file that grows past the limit after its metadata was checked.
        let mut input = io::Cursor::new(vec![b'x'; 256 * 1024 + 4096]);
        assert_eq!(read_script_bytes(&mut input).unwrap_err(), SCRIPT_TOO_LARGE);
        assert_eq!(input.position(), 256 * 1024 + 1);
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_previews_the_full_limit_and_skips_oversized_scripts() {
        let project = Dir::new();
        let worktree = Dir::new();
        let state_file = project.0.join("state.json");
        let hook = ProjectHook::SwarmCheck;
        let run = || run_swarm_check(&state_file, &project.0, &worktree.0, HOOK_TIMEOUT).unwrap();

        let prefix = "#!/bin/sh\ntouch ran\n#";
        let body = format!("{prefix}{}é", "x".repeat(256 * 1024 - prefix.len() - 2));
        hook_script(&project, hook, &body, 0o755);
        assert!(matches!(run(), SwarmCheck::NeedsApproval { preview, .. } if preview == body));

        let path = hook_script(&project, hook, &(body + "\n"), 0o755);
        let mut state = crate::plugins::PluginState::default();
        let hash = fingerprint(&path);
        assert_eq!(
            record_approval(&mut state, &project.0, &hash, hook).unwrap_err(),
            SCRIPT_TOO_LARGE
        );
        // Even a matching approval saved before the limit changed cannot run it.
        state
            .swarm_checks
            .insert(crate::plugins::path_key(&project.0), hash);
        state.save(&state_file).unwrap();
        assert_eq!(
            serde_json::to_value(run()).unwrap(),
            serde_json::json!({"state": "skipped", "output": SCRIPT_TOO_LARGE})
        );
        assert!(!worktree.0.join("ran").exists());
    }

    #[cfg(unix)]
    #[test]
    fn setup_runs_in_the_worktree_with_env_and_logs_output() {
        let d = Dir::new();
        let wt = Dir::new();
        let bytes = b"#!/bin/sh\npwd; echo $ANTE_PROJECT_ROOT; echo $ANTE_WORKTREE\n".to_vec();
        script(&d, std::str::from_utf8(&bytes).unwrap(), 0o755);
        let log = wt.0.join("log");
        let out = run_setup(&d.0, &wt.0, &log, Duration::from_secs(10), &bytes);
        assert_eq!(out, SetupOutcome::Succeeded);
        let text = std::fs::read_to_string(&log).unwrap();
        assert_eq!(text.lines().count(), 3);
        // The setup ran from the approved bytes staged in a temp snapshot, not
        // the project path, so ANTE_WORKTREE still points at the worktree.
        assert!(text.contains(d.0.to_str().unwrap()) && text.contains(wt.0.to_str().unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn setup_failure_and_timeout_are_reported() {
        let d = Dir::new();
        let wt = Dir::new();
        let log = wt.0.join("log");
        let bad = b"#!/bin/sh\necho bad >&2\nexit 3\n".to_vec();
        assert_eq!(
            run_setup(&d.0, &wt.0, &log, Duration::from_secs(10), &bad),
            SetupOutcome::Failed(Some(3))
        );
        assert!(std::fs::read_to_string(&log).unwrap().contains("bad"));
        let sleep = b"#!/bin/sh\nsleep 30\n".to_vec();
        let t = Instant::now();
        assert_eq!(
            run_setup(&d.0, &wt.0, &wt.0.join("log2"), Duration::from_millis(300), &sleep),
            SetupOutcome::TimedOut
        );
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn setup_writes_its_log_through_no_link() {
        let d = Dir::new();
        let wt = Dir::new();
        let touch = b"#!/bin/sh\ntouch ran\n".to_vec();
        let run = |log: &Path| run_setup(&d.0, &wt.0, log, Duration::from_secs(10), &touch);
        for there in [false, true] {
            let target = wt.0.join(format!("target-{there}"));
            if there {
                std::fs::write(&target, "mine").unwrap();
            }
            let log = wt.0.join(format!("log-{there}"));
            std::os::unix::fs::symlink(&target, &log).unwrap();
            assert!(matches!(run(&log), SetupOutcome::SpawnError(_)));
            assert_eq!(std::fs::read_to_string(&target).ok(), there.then(|| "mine".into()));
        }
        assert!(!wt.0.join("ran").exists(), "without a log it does not run");
        assert_eq!(run(&wt.0.join("log")), SetupOutcome::Succeeded);
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_skips_missing_and_non_executable_scripts() {
        let project = Dir::new();
        let worktree = Dir::new();
        let state_file = project.0.join("state.json");
        let run = || run_swarm_check(&state_file, &project.0, &worktree.0, HOOK_TIMEOUT).unwrap();
        assert_eq!(
            serde_json::to_value(run()).unwrap(),
            serde_json::json!({"state": "skipped", "output": "This project has no .ante/swarm-check"})
        );
        hook_script(&project, ProjectHook::SwarmCheck, "#!/bin/sh\n", 0o644);
        assert!(matches!(run(), SwarmCheck::Skipped { output } if output.contains("chmod +x")));
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_approval_is_separate_and_tracks_exact_content() {
        let project = Dir::new();
        let worktree = Dir::new();
        let state_file = project.0.join("state.json");
        let hook = ProjectHook::SwarmCheck;
        let setup = ProjectHook::WorktreeSetup;
        let body = "#!/bin/sh\ntouch ran\n";
        hook_script(&project, setup, body, 0o755);
        let check_path = hook_script(&project, hook, body, 0o755);
        let initial_hash = fingerprint(&check_path);
        let run = || run_swarm_check(&state_file, &project.0, &worktree.0, HOOK_TIMEOUT).unwrap();
        let mut state = crate::plugins::PluginState::default();
        record_approval(&mut state, &project.0, &initial_hash, setup).unwrap();
        // Simulate a state file written before swarmChecks existed.
        let mut legacy = serde_json::to_value(&state).unwrap();
        legacy
            .as_object_mut()
            .unwrap()
            .remove("swarmChecks")
            .unwrap();
        std::fs::write(&state_file, legacy.to_string()).unwrap();
        assert_eq!(
            serde_json::to_value(run()).unwrap(),
            serde_json::json!({"state": "needs-approval", "hash": initial_hash, "preview": body})
        );
        assert!(!worktree.0.join("ran").exists());

        state.setup_scripts.clear();
        record_approval(&mut state, &project.0, &initial_hash, hook).unwrap();
        state.save(&state_file).unwrap();
        assert!(matches!(
            setup_approval(&state_file, &project.0, setup).unwrap(),
            Some(SetupApproval::Needed { .. })
        ));
        let changed = "#!/bin/sh\ntouch changed\n";
        hook_script(&project, hook, changed, 0o755);
        assert!(record_approval(&mut state, &project.0, &initial_hash, hook).is_err());
        let SwarmCheck::NeedsApproval { hash, preview } = run() else {
            panic!("a changed swarm check must need a fresh approval");
        };
        assert_ne!(hash, initial_hash);
        assert_eq!(preview, changed);
        assert!(!worktree.0.join("changed").exists());
    }

    #[cfg(unix)]
    fn approve_and_run_check(body: &str, worktree: &Dir, limit: Duration) -> SwarmCheck {
        let project = Dir::new();
        let state_file = project.0.join("state.json");
        let hook = ProjectHook::SwarmCheck;
        let path = hook_script(&project, hook, body, 0o755);
        let hash = fingerprint(&path);
        let mut state = crate::plugins::PluginState::default();
        record_approval(&mut state, &project.0, &hash, hook).unwrap();
        state.save(&state_file).unwrap();
        run_swarm_check(&state_file, &project.0, &worktree.0, limit).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn approved_swarm_check_runs_in_worktree_and_combines_output() {
        let worktree = Dir::new();
        // stdout and stderr now arrive through separate pipes, so their relative
        // order is not guaranteed; keep one message per stream and assert on the
        // set rather than the interleaving.
        let check = approve_and_run_check(
            "#!/bin/sh\nset -eu\ntest \"$(pwd -P)\" = \"$ANTE_WORKTREE\"\n\
             test \"$ANTE_PROJECT_ROOT\" != \"$ANTE_WORKTREE\"\n\
             if read line; then exit 1; fi\necho first; echo second\n",
            &worktree,
            HOOK_TIMEOUT,
        );
        let SwarmCheck::Passed { output } = check else {
            panic!("the approved check should pass")
        };
        let mut lines: Vec<&str> = output.lines().collect();
        lines.sort_unstable();
        assert_eq!(lines, vec!["first", "second"]);
        // stdin is /dev/null: `read` sees EOF, so the exit 1 branch is skipped.
        assert!(!output.contains("stdin"));
    }

    #[cfg(unix)]
    #[test]
    fn failing_swarm_check_returns_only_the_output_tail() {
        let worktree = Dir::new();
        // All on one stream, so the kept tail is deterministic (the two streams
        // share no offset once they are separate pipes). 8 + 5000 + 11 bytes, the
        // ring keeps the last CHECK_OUTPUT_CAP, dropping the leading "discarded".
        let check = approve_and_run_check(
            "#!/bin/sh\nprintf 'discarded\\n'; printf '%05000d' 0; printf 'thefailure\\n'; exit 3\n",
            &worktree,
            HOOK_TIMEOUT,
        );
        let expected = format!("{}thefailure\n", "0".repeat(4085));
        assert_eq!(expected.len(), CHECK_OUTPUT_CAP);
        assert_eq!(
            serde_json::to_value(check).unwrap(),
            serde_json::json!({"state": "failed", "output": expected})
        );
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_runs_the_approved_bytes_not_the_current_path() {
        // The security property: what runs is a snapshot of the bytes that were
        // approved, never the mutable project path read later. Capture $0 into
        // the worktree (which outlives the temp snapshot) and check it is a
        // private temp copy, not the project's .ante/swarm-check.
        let project = Dir::new();
        let worktree = Dir::new();
        let state_file = project.0.join("state.json");
        let hook = ProjectHook::SwarmCheck;
        let script_path = hook_script(
            &project,
            hook,
            "#!/bin/sh\nprintf '%s\\n' \"$0\" > ranpath\nprintf 'approved\\n' > ran\n",
            0o755,
        );
        let hash = fingerprint(&script_path);
        let mut state = crate::plugins::PluginState::default();
        record_approval(&mut state, &project.0, &hash, hook).unwrap();
        state.save(&state_file).unwrap();
        let check = run_swarm_check(&state_file, &project.0, &worktree.0, HOOK_TIMEOUT).unwrap();
        assert!(matches!(check, SwarmCheck::Passed { .. }));
        let ran = std::fs::read_to_string(worktree.0.join("ran")).unwrap();
        assert_eq!(ran.trim_end(), "approved");
        let exec_path = PathBuf::from(
            std::fs::read_to_string(worktree.0.join("ranpath"))
                .unwrap()
                .trim(),
        );
        assert_ne!(exec_path, script_path);
        assert!(
            exec_path.starts_with(std::env::temp_dir()),
            "the script must run from a private snapshot, got {}",
            exec_path.display()
        );
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_refuses_a_script_swapped_after_approval() {
        // Approve bytes, then swap the file on disk for different bytes before
        // running: the run must refuse, never execute the swapped bytes.
        let project = Dir::new();
        let worktree = Dir::new();
        let state_file = project.0.join("state.json");
        let hook = ProjectHook::SwarmCheck;
        let script_path = hook_script(&project, hook, "#!/bin/sh\ntouch approved_ran\n", 0o755);
        let hash = fingerprint(&script_path);
        let mut state = crate::plugins::PluginState::default();
        record_approval(&mut state, &project.0, &hash, hook).unwrap();
        state.save(&state_file).unwrap();
        hook_script(&project, hook, "#!/bin/sh\ntouch swapped_ran\n", 0o755);
        let check = run_swarm_check(&state_file, &project.0, &worktree.0, HOOK_TIMEOUT).unwrap();
        assert!(
            matches!(check, SwarmCheck::NeedsApproval { .. }),
            "a swapped script must ask for a fresh approval"
        );
        assert!(!worktree.0.join("approved_ran").exists());
        assert!(!worktree.0.join("swapped_ran").exists());
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_normal_exit_kills_background_children() {
        // A background child still in the process group must not outlive the
        // leader once it exits normally: the group is killed after it returns.
        let worktree = Dir::new();
        let check = approve_and_run_check(
            "#!/bin/sh\n(sleep 1; touch survived) &\necho started\nexit 0\n",
            &worktree,
            HOOK_TIMEOUT,
        );
        assert!(matches!(check, SwarmCheck::Passed { .. }));
        // Long enough that the child would have written the file if it lived.
        std::thread::sleep(Duration::from_millis(1800));
        assert!(
            !worktree.0.join("survived").exists(),
            "a background child survived the leader's normal exit"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_child_that_leaves_the_group_cannot_keep_the_drains_open() {
        // Signal readiness only after leaving the group. Probe both pipes only
        // after the check returns: a detached reader would still accept writes.
        let body = r#"#!/bin/sh
perl -e '
    use POSIX qw(setsid);
    use Errno qw(EPIPE);
    alarm 30;
    setsid() >= 0 or die $!;
    open my $ready, ">", "ready" or die $!;
    close $ready;
    select undef, undef, undef, 0.01 until -e "probe";
    $SIG{PIPE} = "IGNORE";
    # A program that something else starts at this moment has a copy of every pipe until it runs. The copies go; a reader that
    # was left behind would stay.
    my ($out_closed, $err_closed);
    for (1 .. 200) {
        $out_closed ||= !defined(syswrite STDOUT, "o") && $! == EPIPE;
        $err_closed ||= !defined(syswrite STDERR, "e") && $! == EPIPE;
        last if $out_closed && $err_closed;
        select undef, undef, undef, 0.05;
    }
    open my $result, ">", "result.tmp" or die $!;
    print $result $out_closed && $err_closed ? "closed" : "still open";
    close $result;
    rename "result.tmp", "result" or die $!;
' &
while [ ! -e ready ]; do sleep 0.02; done
echo started
"#;
        for _ in 0..3 {
            let worktree = Dir::new();
            let started = Instant::now();
            let check = approve_and_run_check(body, &worktree, Duration::from_secs(5));
            assert!(matches!(check, SwarmCheck::Passed { output } if output == "started\n"));
            assert!(started.elapsed() < Duration::from_secs(5));
            std::fs::write(worktree.0.join("probe"), b"").unwrap();
            let result = worktree.0.join("result");
            let deadline = Instant::now() + Duration::from_secs(20);
            while !result.exists() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(std::fs::read_to_string(result).unwrap(), "closed");
        }
    }

    #[cfg(unix)]
    #[test]
    fn swarm_check_timeout_stops_the_process_group() {
        let worktree = Dir::new();
        let started = Instant::now();
        let check = approve_and_run_check(
            "#!/bin/sh\n(sleep 5; touch survived) &\necho started\nwait\n",
            &worktree,
            // Time enough to start a shell on a busy Mac, and far less than the child sleeps.
            Duration::from_millis(1500),
        );
        assert!(started.elapsed() < Duration::from_secs(5), "it waited for the child");
        assert!(
            matches!(check, SwarmCheck::Failed { output } if output == "Swarm check timed out.\nstarted\n")
        );
        std::thread::sleep(Duration::from_millis(6500).saturating_sub(started.elapsed()));
        assert!(!worktree.0.join("survived").exists());
    }
}
