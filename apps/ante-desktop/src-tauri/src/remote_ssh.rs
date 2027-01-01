use crate::ssh_askpass::Askpass;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, PoisonError,
};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTarget {
    pub target: String,
    pub port: Option<u16>,
    pub remote_port: u16,
}

pub fn validate_target(target: &str, port: Option<u16>) -> Result<String, String> {
    let target = target.trim();
    if target.is_empty()
        || target.len() > 255
        || target.starts_with('-')
        || port == Some(0)
        || !target
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-@:[ ]+".contains(&b) && b != b' ')
        || target.matches('@').count() > 1
        || target.starts_with('@')
        || target.ends_with('@')
    {
        return Err(
            "Enter an SSH hostname or alias, such as user@my-mac-mini, and a valid port.".into(),
        );
    }
    Ok(target.into())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub id: String,
    pub message: String,
    pub confirm: bool,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub message: String,
    pub prompt: Option<Prompt>,
    pub done: bool,
    pub error: Option<String>,
    pub machine: Option<crate::remote::Machine>,
}
struct JobData {
    view: JobView,
    answer: Option<String>,
}
pub struct Job {
    inner: Mutex<JobData>,
    pub cancelled: AtomicBool,
}
impl Job {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(JobData {
                view: JobView {
                    id: uuid::Uuid::new_v4().to_string(),
                    message: "Connecting to SSH and setting up Ante Host…".into(),
                    prompt: None,
                    done: false,
                    error: None,
                    machine: None,
                },
                answer: None,
            }),
            cancelled: AtomicBool::new(false),
        })
    }
    pub fn view(&self) -> JobView {
        self.inner.lock().unwrap().view.clone()
    }
    pub fn message(&self, text: &str) {
        self.inner.lock().unwrap().view.message = text.into();
    }
    pub fn complete(&self, action: impl FnOnce() -> Result<crate::remote::Machine, String>) {
        let mut inner = self.inner.lock().unwrap();
        let result = if self.cancelled.load(Ordering::Relaxed) {
            Err("Connection cancelled".into())
        } else {
            action()
        };
        inner.view.done = true;
        inner.view.prompt = None;
        inner.answer = None;
        match result {
            Ok(machine) => {
                inner.view.message = "Connected".into();
                inner.view.machine = Some(machine);
            }
            Err(error) => inner.view.error = Some(error),
        }
    }
    pub fn cancel(&self) {
        let inner = self.inner.lock().unwrap();
        if !inner.view.done {
            self.cancelled.store(true, Ordering::Relaxed);
        }
    }
    pub fn answer(&self, id: &str, answer: String) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "SSH prompt is unavailable")?;
        let prompt = inner
            .view
            .prompt
            .as_ref()
            .filter(|p| p.id == id)
            .ok_or("This SSH prompt has expired")?;
        if answer.len() > 8192
            || answer.contains(['\n', '\r', '\0'])
            || (prompt.confirm && answer != "yes" && answer != "no")
        {
            return Err("Invalid SSH prompt response".into());
        }
        inner.answer = Some(answer);
        Ok(())
    }
    fn prompt(&self, message: String, confirm: bool) -> Option<String> {
        let deadline = Instant::now() + Duration::from_secs(120);
        {
            let mut inner = self.inner.lock().unwrap();
            inner.answer = None;
            inner.view.prompt = Some(Prompt {
                id: uuid::Uuid::new_v4().to_string(),
                message,
                confirm,
            });
        }
        loop {
            let mut inner = self.inner.lock().unwrap();
            if self.cancelled.load(Ordering::Relaxed)
                || Instant::now() >= deadline
                || inner.view.done
            {
                inner.view.prompt = None;
                inner.answer = None;
                return None;
            }
            if let Some(answer) = inner.answer.take() {
                inner.view.prompt = None;
                return Some(answer);
            }
            drop(inner);
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    pub fn askpass(self: &Arc<Self>) -> Result<Askpass, String> {
        let job = self.clone();
        Askpass::start(move |message, confirm| job.prompt(message, confirm))
    }
}

/// exe.dev's ED25519 host key. exe.dev and every `<vm>.exe.xyz` present this one key; its fingerprint,
/// SHA256:hKl7ytOK/C1HkneM+C3Y7F571sKpuXdNvvQ+C1WDi6I, is the one exe.dev publishes at
/// https://exe.dev/docs/faq/host-key.
pub const EXE_HOST_KEY: &str =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINSTINaL9QSpFQg2CaCbux/Pwh5fLvPGSyA24zaCTaei";

/// exe.dev and its VMs, whose host key the app pins instead of asking the owner to trust it.
pub fn exe_host(target: &str) -> bool {
    let host = target.rsplit('@').next().unwrap_or(target);
    host == "exe.dev" || host.ends_with(".exe.xyz")
}

/// Options that pin exe.dev's published host key. They must precede the general options: OpenSSH keeps
/// the first value it sees for each option, so these override `StrictHostKeyChecking=ask` below.
fn pinned_host_key_args(target: &str) -> Vec<String> {
    if !exe_host(target) {
        return Vec::new();
    }
    [
        "StrictHostKeyChecking=yes".to_string(),
        "HostKeyAlias=exe.dev".into(),
        format!("KnownHostsCommand=/bin/echo exe.dev {EXE_HOST_KEY}"),
        "UserKnownHostsFile=/dev/null".into(),
        "GlobalKnownHostsFile=/dev/null".into(),
    ]
    .into_iter()
    .flat_map(|option| ["-o".to_string(), option])
    .collect()
}

pub(crate) fn command(target: &SshTarget, interactive: bool) -> Command {
    let mut command = Command::new("ssh");
    command.args(pinned_host_key_args(&target.target));
    command.args([
        "-T",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ConnectionAttempts=1",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "StrictHostKeyChecking=ask",
        "-o",
        "NumberOfPasswordPrompts=3",
        "-o",
        "ForkAfterAuthentication=no",
    ]);
    command.args([
        "-o",
        if interactive {
            "BatchMode=no"
        } else {
            "BatchMode=yes"
        },
    ]);
    if let Some(port) = target.port {
        command.args(["-p", &port.to_string()]);
    }
    command
        .env("LC_ALL", "C")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

/// The only forward the desktop ever asks for: loopback on both ends. Never `0.0.0.0`, `-R` or `-D`.
pub fn forward_spec(local: u16, remote: u16) -> String {
    format!("127.0.0.1:{local}:127.0.0.1:{remote}")
}

/// A terminal session id: it becomes part of a tmux session name.
pub fn valid_terminal_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A remote working directory: absolute, plain text, bounded. It is always shell-quoted.
pub fn valid_remote_cwd(cwd: &str) -> bool {
    cwd.starts_with('/')
        && cwd.len() <= 1024
        && !cwd.chars().any(|c| c.is_control())
}

/// The remote command a terminal runs: tmux when present (so it survives a dropped link and
/// re-attaches), otherwise a login shell. Built only from a validated path and id.
pub fn remote_terminal_command(cwd: &str, id: &str) -> Result<String, String> {
    if !valid_remote_cwd(cwd) {
        return Err("Invalid remote folder".into());
    }
    if !valid_terminal_id(id) {
        return Err("Invalid terminal id".into());
    }
    let dir = shell_quote(cwd);
    Ok(format!(
        "if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ante-{id} -c {dir}; else cd -- {dir} && exec \"${{SHELL:-/bin/sh}}\" -l; fi"
    ))
}

/// Arguments for an interactive `ssh -tt` terminal. The same hardening as every other SSH use:
/// no agent forwarding, no X11, no local commands, host keys checked; prompts appear in the
/// terminal itself. No `-A`, `-R` or `-D`.
pub fn terminal_ssh_args(target: &SshTarget, cwd: &str, id: &str) -> Result<Vec<String>, String> {
    let remote = remote_terminal_command(cwd, id)?;
    let mut args = pinned_host_key_args(&target.target);
    args.extend([
        "-tt", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ForwardAgent=no",
        "-o", "ForwardX11=no", "-o", "ControlMaster=no", "-o", "ControlPath=none",
        "-o", "PermitLocalCommand=no", "-o", "StrictHostKeyChecking=ask",
    ]
    .iter()
    .map(|a| a.to_string()));
    if let Some(port) = target.port {
        args.extend(["-p".into(), port.to_string()]);
    }
    args.extend(["--".into(), target.target.clone(), remote]);
    Ok(args)
}

fn capture(mut reader: impl Read + Send + 'static) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0; 4096];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            let remaining = (64 * 1024usize).saturating_sub(output.len());
            output.extend_from_slice(&buffer[..count.min(remaining)]);
        }
        output
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostPlatform {
    Unix,
    Windows,
}

const PLATFORM_PROBE: &[&str] = &["echo", "ANTE_DESKTOP_PLATFORM", "$env:OS", "%OS%", "$OS"];

fn parse_platform(output: &str) -> Result<HostPlatform, String> {
    let marker = output
        .rsplit_once("ANTE_DESKTOP_PLATFORM")
        .ok_or("Could not identify the remote shell. Use cmd.exe, PowerShell, or a Unix shell.")?
        .1;
    Ok(
        if marker
            .split_whitespace()
            .any(|word| word.eq_ignore_ascii_case("Windows_NT"))
        {
            HostPlatform::Windows
        } else {
            HostPlatform::Unix
        },
    )
}

pub fn detect_platform(
    target: &SshTarget,
    job: &Arc<Job>,
    askpass: &Askpass,
) -> Result<HostPlatform, String> {
    job.message("Checking the remote machine…");
    let output = run_remote_command(
        target,
        String::new(),
        job,
        askpass,
        command(target, true),
        PLATFORM_PROBE,
    )?;
    parse_platform(&output)
}

fn powershell_encoded(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Keep the remote command below cmd.exe's length limit. The actual script is
/// read from UTF-8 stdin as a single block, rather than evaluated line by line.
fn powershell_reader() -> String {
    // Prefer this shell's built-in modules if the SSH environment inherited
    // PowerShell 7 module paths through an intermediate process.
    powershell_encoded("$env:PSModulePath = $PSHOME + '\\Modules;' + $env:PSModulePath; $ErrorActionPreference = 'Stop'; [Console]::InputEncoding = [Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); try { & ([ScriptBlock]::Create([Console]::In.ReadToEnd())) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }")
}

pub fn run_script(
    target: &SshTarget,
    platform: HostPlatform,
    script: String,
    job: &Arc<Job>,
    askpass: &Askpass,
) -> Result<String, String> {
    if platform == HostPlatform::Windows {
        let encoded = powershell_reader();
        run_remote_command(
            target,
            script,
            job,
            askpass,
            command(target, true),
            &[
                "powershell.exe",
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                &encoded,
            ],
        )
    } else {
        run_script_with_command(target, script, job, askpass, command(target, true))
    }
}

fn run_script_with_command(
    target: &SshTarget,
    script: String,
    job: &Arc<Job>,
    askpass: &Askpass,
    command: Command,
) -> Result<String, String> {
    run_remote_command(target, script, job, askpass, command, &["sh", "-l", "-s"])
}

fn run_remote_command(
    target: &SshTarget,
    script: String,
    job: &Arc<Job>,
    askpass: &Askpass,
    command: Command,
    remote: &[&str],
) -> Result<String, String> {
    run_remote_input(
        target,
        script.into_bytes(),
        job,
        askpass,
        command,
        remote,
        Duration::from_secs(300),
        None,
    )
}

/// Runs `remote` over SSH with `input` on its stdin. With `progress`, the
/// job message reports how much of the input has been sent, and a failed
/// write is an error even if the remote command exits successfully.
#[allow(clippy::too_many_arguments)]
fn run_remote_input(
    target: &SshTarget,
    input: Vec<u8>,
    job: &Arc<Job>,
    askpass: &Askpass,
    mut command: Command,
    remote: &[&str],
    timeout: Duration,
    progress: Option<String>,
) -> Result<String, String> {
    if job.cancelled.load(Ordering::Relaxed) {
        return Err("Connection cancelled".into());
    }
    askpass.configure(&mut command)?;
    command.args(["--", &target.target]).args(remote);
    crate::disclaim::apply(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start OpenSSH: {e}"))?;
    let stdout = capture(child.stdout.take().unwrap());
    let stderr = capture(child.stderr.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let checked_write = progress.is_some();
    let writer_job = job.clone();
    let writer = std::thread::spawn(move || -> std::io::Result<()> {
        let Some(label) = progress else {
            return stdin.write_all(&input);
        };
        let total = input.len().max(1);
        let mut sent = 0;
        let mut reported = None;
        for chunk in input.chunks(256 * 1024) {
            stdin.write_all(chunk)?;
            sent += chunk.len();
            let percent = sent * 100 / total;
            if reported != Some(percent) {
                writer_job.message(&format!("{label} {percent}%"));
                reported = Some(percent);
            }
        }
        Ok(())
    });
    let deadline = Instant::now() + timeout;
    let result = loop {
        if job.cancelled.load(Ordering::Relaxed) || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break Err(if job.cancelled.load(Ordering::Relaxed) {
                "Connection cancelled"
            } else {
                "SSH setup timed out. Check the host's network connection and try again."
            }
            .to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status.success()),
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(error.to_string());
            }
        }
    };
    let written = writer
        .join()
        .unwrap_or_else(|_| Err(std::io::Error::other("input writer panicked")));
    let output = String::from_utf8_lossy(&stdout.join().unwrap_or_default()).to_string();
    let errors = String::from_utf8_lossy(&stderr.join().unwrap_or_default()).to_string();
    if !result? {
        return Err(format!(
            "SSH setup failed: {}",
            errors.trim().chars().take(4000).collect::<String>()
        ));
    }
    if checked_write {
        written.map_err(|e| format!("SSH upload was interrupted: {e}"))?;
    }
    Ok(output)
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}
fn powershell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Host package targets produced by `host/package.mjs`.
const HOST_TARGETS: &[&str] = &[
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "win32-arm64",
    "win32-x64",
];

#[cfg(debug_assertions)]
pub const HOST_PACKAGES_ENV: &str = "ANTE_HOST_PACKAGES_DIR";

/// A host package uploaded to `~/.ante-host/upload/<upload_name>` that
/// the bootstrap verifies against `sha256` and installs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedPackage {
    pub file_name: String,
    pub sha256: String,
    pub upload_name: String,
}

fn package_file_name(target: &str) -> String {
    let extension = if target.starts_with("win32-") {
        "zip"
    } else {
        "tar.gz"
    };
    format!("ante-host-{target}.{extension}")
}

/// Release builds must never upload a package from a writable development checkout.
pub fn host_package_dirs(bundled: Option<PathBuf>) -> Vec<PathBuf> {
    #[cfg(not(debug_assertions))]
    return bundled.into_iter().collect();

    #[cfg(debug_assertions)]
    {
        let mut dirs: Vec<_> = bundled.into_iter().collect();
        if let Some(dir) = std::env::var_os(HOST_PACKAGES_ENV).filter(|dir| !dir.is_empty()) {
            dirs.push(PathBuf::from(dir));
        }
        dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/host-packages"));
        dirs
    }
}

pub fn locate_host_package(target: &str, dirs: &[PathBuf]) -> Result<PathBuf, String> {
    let file = package_file_name(target);
    dirs.iter()
        .map(|dir| dir.join(&file))
        .find(|path| path.is_file())
        .ok_or_else(|| {
            if !cfg!(debug_assertions) {
                return format!("This build of Ante Desktop does not include an Ante Host package for {target}.");
            }
            let searched = dirs
                .iter()
                .map(|dir| dir.display().to_string())
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "No Ante Host package for {target} is available to upload. In the Ante Desktop source folder, run `npm run host:package -- --target {target}` (or `npm run host:package -- --all`), then reconnect. Searched: {searched}."
            )
        })
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Reads a package and its checksum. A `.sha256` file written next to the
/// package by `host/package.mjs` must agree, which catches stale packages.
fn load_host_package(path: &Path) -> Result<(Vec<u8>, String), String> {
    let bytes = std::fs::read(path).map_err(|e| {
        format!(
            "Could not read the Ante Host package {}: {e}",
            path.display()
        )
    })?;
    let sha256 = sha256_hex(&bytes);
    let mut sidecar = path.as_os_str().to_owned();
    sidecar.push(".sha256");
    if let Ok(text) = std::fs::read_to_string(PathBuf::from(sidecar)) {
        if text.split_whitespace().next() != Some(sha256.as_str()) {
            return Err(format!(
                "The Ante Host package {} does not match its .sha256 file. Rebuild it with `npm run host:package`.",
                path.display()
            ));
        }
    }
    Ok((bytes, sha256))
}

const PROBE_MARKER: &str = "ANTE_HOST_PROBE";
const UNIX_PROBE: &str = r#"case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) OS=unsupported ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) ARCH=unsupported ;; esac
INSTALLED=0
[ -x "$HOME/.ante-host/bin/ante-host" ] && INSTALLED=1
echo "ANTE_HOST_PROBE $OS-$ARCH $INSTALLED"
"#;
const WINDOWS_PROBE: &str = r#"$arch = $env:PROCESSOR_ARCHITEW6432
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
switch ("$arch".ToUpperInvariant()) { 'AMD64' { $target = 'win32-x64' } 'ARM64' { $target = 'win32-arm64' } default { $target = 'win32-unsupported' } }
$pointer = Join-Path (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ante-host') 'runtime-path'
$installed = if (Test-Path -LiteralPath $pointer) { 1 } else { 0 }
Write-Output "ANTE_HOST_PROBE $target $installed"
"#;

/// Parses `ANTE_HOST_PROBE <target> <installed>`, ignoring login-shell noise.
fn parse_probe(output: &str) -> Result<(String, bool), String> {
    output
        .lines()
        .rev()
        .find_map(|line| {
            let mut words = line.split_whitespace();
            (words.next() == Some(PROBE_MARKER)).then_some(())?;
            let target = words.next()?.to_string();
            let installed = match words.next()? {
                "1" => true,
                "0" => false,
                _ => return None,
            };
            Some((target, installed))
        })
        .ok_or_else(|| "Could not identify the remote machine's platform.".into())
}

fn valid_upload_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with(['-', '.'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// The remote command that writes stdin to `~/.ante-host/upload/<name>`.
/// OpenSSH joins these words with spaces for the remote login shell, so every
/// word is a fixed token or quoted; the script itself has no single quotes.
fn upload_remote_args(platform: HostPlatform, name: &str) -> Result<Vec<String>, String> {
    if !valid_upload_name(name) {
        return Err("Invalid host package upload name".into());
    }
    Ok(match platform {
        HostPlatform::Unix => vec![
            "sh".into(),
            "-c".into(),
            shell_quote(concat!(
                "set -eu; umask 077; D=\"$HOME/.ante-host/upload\"; mkdir -p \"$D\"; ",
                // Leftovers from interrupted setups.
                "find \"$D\" -type f -mmin +60 -exec rm -f {} + 2>/dev/null || true; ",
                "cat > \"$D/$1.part\"; mv -f \"$D/$1.part\" \"$D/$1\""
            )),
            "ante-upload".into(),
            shell_quote(name),
        ],
        HostPlatform::Windows => vec![
            "powershell.exe".into(),
            "-NoLogo".into(),
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-EncodedCommand".into(),
            powershell_encoded(&format!(
                "$ErrorActionPreference = 'Stop'; $d = Join-Path (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ante-host') 'upload'; New-Item -ItemType Directory -Force -Path $d | Out-Null; $p = Join-Path $d {}; $f = [IO.File]::Open(\"$p.part\", 'Create', 'Write', 'None'); try {{ [Console]::OpenStandardInput().CopyTo($f) }} finally {{ $f.Dispose() }}; Move-Item -Force -LiteralPath \"$p.part\" -Destination $p",
                powershell_quote(name)
            )),
        ],
    })
}

/// Uploads this desktop's host package when the bootstrap will install one:
/// on a first install or a forced upgrade. Nothing is ever downloaded on the
/// remote, and a missing package is an error that names the build command.
pub fn stage_host_package(
    target: &SshTarget,
    platform: HostPlatform,
    force_upgrade: bool,
    package_dirs: &[PathBuf],
    job: &Arc<Job>,
    askpass: &Askpass,
) -> Result<Option<StagedPackage>, String> {
    job.message("Checking for Ante Host on the machine…");
    let probe = match platform {
        HostPlatform::Unix => UNIX_PROBE,
        HostPlatform::Windows => WINDOWS_PROBE,
    };
    let (host_target, installed) =
        parse_probe(&run_script(target, platform, probe.into(), job, askpass)?)?;
    if installed && !force_upgrade {
        return Ok(None);
    }
    if !HOST_TARGETS.contains(&host_target.as_str()) {
        return Err(match platform {
            HostPlatform::Unix => format!(
                "Ante Host supports Linux and macOS on x64 or arm64; this machine reported {host_target}."
            ),
            HostPlatform::Windows => "Ante Host requires x64 or ARM64 Windows.".into(),
        });
    }
    let path = locate_host_package(&host_target, package_dirs)?;
    let (bytes, sha256) = load_host_package(&path)?;
    let file_name = package_file_name(&host_target);
    let upload_name = format!("{}-{file_name}", uuid::Uuid::new_v4().simple());
    let label = format!(
        "Uploading Ante Host ({} MB)…",
        bytes.len().div_ceil(1024 * 1024)
    );
    job.message(&label);
    let remote = upload_remote_args(platform, &upload_name)?;
    let remote: Vec<&str> = remote.iter().map(String::as_str).collect();
    run_remote_input(
        target,
        bytes,
        job,
        askpass,
        command(target, true),
        &remote,
        Duration::from_secs(30 * 60),
        Some(label),
    )?;
    Ok(Some(StagedPackage {
        file_name,
        sha256,
        upload_name,
    }))
}

pub fn bootstrap_script(platform: HostPlatform, package: Option<&StagedPackage>) -> String {
    let template = match platform {
        HostPlatform::Unix => include_str!("remote_bootstrap.sh"),
        HostPlatform::Windows => include_str!("remote_bootstrap.ps1"),
    };
    bootstrap_script_from_template(platform, template, package)
}

fn bootstrap_script_from_template(
    platform: HostPlatform,
    template: &str,
    package: Option<&StagedPackage>,
) -> String {
    let version = env!("CARGO_PKG_VERSION");
    let (file, sha256, upload) = package
        .map(|p| {
            (
                p.file_name.as_str(),
                p.sha256.as_str(),
                p.upload_name.as_str(),
            )
        })
        .unwrap_or_default();
    match platform {
        // include_str! preserves checkout line endings, including Windows CRLF.
        HostPlatform::Unix => template
            .replace("\r\n", "\n")
            .replace("@@VERSION@@", &shell_quote(version))
            .replace("@@PACKAGE_FILE@@", &shell_quote(file))
            .replace("@@PACKAGE_SHA256@@", &shell_quote(sha256))
            .replace("@@UPLOAD_NAME@@", &shell_quote(upload)),
        HostPlatform::Windows => template
            .replace("@@VERSION@@", &powershell_quote(version))
            .replace("@@PACKAGE_FILE@@", &powershell_quote(file))
            .replace("@@PACKAGE_SHA256@@", &powershell_quote(sha256))
            .replace("@@UPLOAD_NAME@@", &powershell_quote(upload))
            .replace("@@ACL@@", include_str!("../../host/windows-acl.ps1")),
    }
}

pub fn upgrade_script(
    platform: HostPlatform,
    port: u16,
    package: Option<&StagedPackage>,
) -> String {
    let script = bootstrap_script(platform, package);
    match platform {
        HostPlatform::Unix => {
            format!("ANTE_DESKTOP_HOST_FORCE_UPGRADE=1\nANTE_DESKTOP_HOST_PORT={port}\n{script}")
        }
        HostPlatform::Windows => format!(
            "$env:ANTE_DESKTOP_HOST_FORCE_UPGRADE = '1'\n$env:ANTE_DESKTOP_HOST_PORT = '{port}'\n{script}"
        ),
    }
}

pub fn pairing_script(platform: HostPlatform, name: &str) -> String {
    match platform {
        HostPlatform::Unix => format!("set -eu\n\"$HOME/.ante-host/bin/ante-host\" pair --name {} --json\n", shell_quote(name)),
        HostPlatform::Windows => format!("$ErrorActionPreference = 'Stop'\n$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ante-host'\n$runtime = [IO.File]::ReadAllText((Join-Path $base 'runtime-path')).Trim()\n& (Join-Path $runtime 'node.exe') (Join-Path $runtime 'host.mjs') pair --name {} --json\nif ($LASTEXITCODE -ne 0) {{ throw 'Host pairing failed.' }}\n", powershell_quote(name)),
    }
}

pub struct Tunnel {
    child: Child,
    pub port: u16,
    stderr: Arc<Mutex<String>>,
}
impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Tunnel {
    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
    pub fn is_alive(&mut self) -> bool {
        self.alive()
    }
    pub fn start(
        target: &SshTarget,
        job: Option<&Arc<Job>>,
        askpass: Option<&Askpass>,
    ) -> Result<Self, String> {
        Self::start_with_command(target, job, askpass, command(target, askpass.is_some()))
    }

    /// A port forward to `target.remote_port` on a chosen loopback port (`None`: any free one).
    /// One `ssh -N -L` child per forward: with no shared master this authenticates by key or
    /// agent only (BatchMode), exactly like the control tunnel after setup.
    pub fn start_forward(
        target: &SshTarget,
        local_port: Option<u16>,
        askpass: Option<&Askpass>,
    ) -> Result<Self, String> {
        Self::start_on(
            target,
            local_port,
            None,
            askpass,
            command(target, askpass.is_some()),
        )
    }

    fn start_with_command(
        target: &SshTarget,
        job: Option<&Arc<Job>>,
        askpass: Option<&Askpass>,
        command: Command,
    ) -> Result<Self, String> {
        Self::start_on(target, None, job, askpass, command)
    }

    fn start_on(
        target: &SshTarget,
        local_port: Option<u16>,
        job: Option<&Arc<Job>>,
        askpass: Option<&Askpass>,
        mut command: Command,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", local_port.unwrap_or(0)))
            .map_err(|e| format!("Local port is not available: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        if let Some(askpass) = askpass {
            askpass.configure(&mut command)?;
        }
        command.args([
            "-N",
            "-L",
            &forward_spec(port, target.remote_port),
            "--",
            &target.target,
        ]);
        command.stdin(Stdio::null()).stdout(Stdio::null());
        drop(listener);
        crate::disclaim::apply(&mut command);
        let mut child = command
            .spawn()
            .map_err(|e| format!("Could not start OpenSSH: {e}"))?;
        let mut reader = child.stderr.take().unwrap();
        let stderr = Arc::new(Mutex::new(String::new()));
        let errors = stderr.clone();
        std::thread::spawn(move || {
            let mut buffer = [0; 2048];
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                let mut errors = errors.lock().unwrap();
                if errors.len() < 8192 {
                    errors.push_str(&String::from_utf8_lossy(&buffer[..count]));
                }
            }
        });
        let mut tunnel = Self {
            child,
            port,
            stderr,
        };
        let deadline = Instant::now() + Duration::from_secs(if job.is_some() { 150 } else { 20 });
        loop {
            if job.is_some_and(|j| j.cancelled.load(Ordering::Relaxed)) {
                return Err("Connection cancelled".into());
            }
            if !tunnel.alive() {
                return Err(format!(
                    "SSH connection failed: {}. Open Settings → Connections and reconnect to check access.",
                    tunnel.stderr.lock().unwrap().trim()
                ));
            }
            if TcpStream::connect_timeout(
                &([127, 0, 0, 1], port).into(),
                Duration::from_millis(100),
            )
            .is_ok()
            {
                return Ok(tunnel);
            }
            if Instant::now() >= deadline {
                return Err(
                    "SSH timed out. Open Settings → Connections and reconnect to authenticate."
                        .into(),
                );
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[derive(Default)]
struct Slot {
    tunnel: Option<Tunnel>,
    failure: Option<(Instant, String)>,
    generation: u64,
}

pub struct TunnelLease {
    pub endpoint: String,
    slot: Arc<Mutex<Slot>>,
    generation: u64,
}

/// Each machine has its own lock: restarting one machine's tunnel (up to
/// 20 seconds) must not block requests to other machines.
#[derive(Default)]
pub struct Tunnels {
    slots: Mutex<HashMap<String, Arc<Mutex<Slot>>>>,
}
impl Tunnels {
    fn slots(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Mutex<Slot>>>> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub fn insert(&self, id: String, tunnel: Tunnel) {
        // A fresh slot never waits for a reconnect in progress; that attempt's
        // tunnel is dropped with the replaced slot.
        let slot = Slot {
            tunnel: Some(tunnel),
            failure: None,
            generation: 1,
        };
        let old = self.slots().insert(id, Arc::new(Mutex::new(slot)));
        drop(old);
    }
    pub fn remove(&self, id: &str) {
        let old = self.slots().remove(id);
        drop(old);
    }
    pub fn endpoint(&self, id: &str, target: &SshTarget) -> Result<TunnelLease, String> {
        let slot = self.slots().entry(id.into()).or_default().clone();
        let mut current = slot.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(tunnel) = current.tunnel.as_mut() {
            if tunnel.alive() {
                return Ok(TunnelLease {
                    endpoint: format!("http://127.0.0.1:{}", tunnel.port),
                    slot: slot.clone(),
                    generation: current.generation,
                });
            }
        }
        current.tunnel = None;
        if let Some((when, error)) = &current.failure {
            if when.elapsed() < Duration::from_secs(10) {
                return Err(error.clone());
            }
        }
        match Tunnel::start(target, None, None) {
            Ok(tunnel) => {
                let endpoint = format!("http://127.0.0.1:{}", tunnel.port);
                current.failure = None;
                current.generation = current.generation.wrapping_add(1);
                current.tunnel = Some(tunnel);
                Ok(TunnelLease {
                    endpoint,
                    slot: slot.clone(),
                    generation: current.generation,
                })
            }
            Err(error) => {
                current.failure = Some((Instant::now(), error.clone()));
                Err(error)
            }
        }
    }
    pub fn invalidate(&self, id: &str, lease: &TunnelLease) {
        let Some(slot) = self.slots().get(id).cloned() else {
            return;
        };
        if !Arc::ptr_eq(&slot, &lease.slot) {
            return;
        }
        let mut current = slot.lock().unwrap_or_else(PoisonError::into_inner);
        if current.generation == lease.generation {
            current.tunnel = None;
            current.failure = None;
        }
    }
    pub fn clear(&self) {
        let old = std::mem::take(&mut *self.slots());
        drop(old);
    }
}

/// How this desktop appears in the host's device list.
pub fn device_name() -> String {
    #[cfg(not(windows))]
    let run = |program: &str, args: &[&str]| {
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
    };
    #[cfg(target_os = "macos")]
    let name = run("scutil", &["--get", "ComputerName"]).or_else(|| run("hostname", &[]));
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    #[cfg(not(any(target_os = "macos", windows)))]
    let name = std::fs::read_to_string("/etc/hostname")
        .ok()
        .or_else(|| run("hostname", &[]));
    let name: String = name
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    if name.is_empty() {
        "Ante Desktop".into()
    } else {
        format!("Ante Desktop on {name}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exe_hosts_get_the_published_key_pinned_ahead_of_the_trust_prompt() {
        let target = |t: &str| SshTarget { target: t.into(), port: None, remote_port: 3774 };
        for exe in ["exe.dev", "agents-1.exe.xyz", "me@agents-1.exe.xyz", "vm+bloggy@vm.exe.xyz"] {
            let args: Vec<String> = command(&target(exe), true)
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            let strict = args.iter().position(|a| a == "StrictHostKeyChecking=yes");
            let ask = args.iter().position(|a| a == "StrictHostKeyChecking=ask");
            // OpenSSH keeps the first value, so the pin must come before the general "ask".
            assert!(strict.unwrap() < ask.unwrap(), "{exe}: {args:?}");
            assert!(args.contains(&format!("KnownHostsCommand=/bin/echo exe.dev {EXE_HOST_KEY}")));
            let terminal = terminal_ssh_args(&target(exe), "/home/exedev", "t1").unwrap();
            assert_eq!(terminal[1], "StrictHostKeyChecking=yes", "{exe}: {terminal:?}");
        }
        for other in ["me@home", "exe.xyz.example.com", "notexe.dev", "box.exe.xyz.evil.com"] {
            let args: Vec<String> = command(&target(other), true)
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(!args.iter().any(|a| a.contains("exe.dev")), "{other}: {args:?}");
        }
    }

    #[test]
    fn forwards_bind_loopback_only() {
        assert_eq!(forward_spec(5173, 5173), "127.0.0.1:5173:127.0.0.1:5173");
        assert!(forward_spec(1, 2).starts_with("127.0.0.1:"));
        assert!(!forward_spec(1, 2).contains("0.0.0.0"));
    }

    #[test]
    fn terminal_commands_are_quoted_and_hardened() {
        let target = SshTarget { target: "me@box".into(), port: Some(2200), remote_port: 3774 };
        let args = terminal_ssh_args(&target, "/srv/it's; rm -rf /", "t-1").unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("ForwardAgent=no") && joined.contains("ForwardX11=no"));
        assert!(!args.iter().any(|a| a == "-A" || a == "-R" || a == "-D" || a.starts_with("-L")));
        assert!(args.contains(&"-p".to_string()) && args.contains(&"2200".to_string()));
        let remote = args.last().unwrap();
        assert!(remote.contains("'/srv/it'\\''s; rm -rf /'"), "{remote}");
        assert!(remote.contains("tmux new-session -A -s ante-t-1"));
        assert_eq!(args[args.len() - 2], "me@box");
        for bad in ["relative", "/a\nb", "/a\0b", ""] {
            assert!(terminal_ssh_args(&target, bad, "t").is_err(), "{bad:?}");
        }
        for id in ["", "a b", "a;b", "../x", &"x".repeat(65)] {
            assert!(terminal_ssh_args(&target, "/ok", id).is_err(), "{id:?}");
        }
    }

    // A fake "ssh" that just listens on the requested local port, so the forward lifecycle runs
    // without any network or real machine.
    #[test]
    fn a_forward_uses_the_requested_loopback_port_and_dies_with_its_handle() {
        let free = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let target = SshTarget { target: "fake".into(), port: None, remote_port: 5173 };
        let mut fake = Command::new("python3");
        fake.args(["-u", "-c", "import socket,sys,time\nspec=sys.argv[sys.argv.index('-L')+1]\nlocal=int(spec.split(':')[1])\nassert spec.startswith('127.0.0.1:') and spec.endswith(':127.0.0.1:5173')\ns=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('127.0.0.1',local));s.listen();time.sleep(30)"]);
        fake.stderr(Stdio::piped());
        let mut tunnel = Tunnel::start_on(&target, Some(port), None, None, fake).unwrap();
        assert_eq!(tunnel.port, port);
        assert!(tunnel.is_alive());
        drop(tunnel);
        // A busy local port is refused rather than silently moved.
        let busy = TcpListener::bind("127.0.0.1:0").unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        assert!(Tunnel::start_forward(&target, Some(busy_port), None).is_err());
    }
    #[test]
    fn stale_requests_cannot_invalidate_a_newer_tunnel() {
        let tunnels = Tunnels::default();
        let slot = |generation| {
            Arc::new(Mutex::new(Slot {
                tunnel: None,
                failure: Some((Instant::now(), "keep".into())),
                generation,
            }))
        };
        let old = slot(1);
        tunnels.slots().insert("host".into(), old.clone());
        let old_lease = TunnelLease {
            endpoint: String::new(),
            slot: old,
            generation: 1,
        };
        let newer = slot(2);
        tunnels.slots().insert("host".into(), newer.clone());
        tunnels.invalidate("host", &old_lease);
        assert!(newer.lock().unwrap().failure.is_some());
        let stale_lease = TunnelLease {
            endpoint: String::new(),
            slot: newer.clone(),
            generation: 1,
        };
        tunnels.invalidate("host", &stale_lease);
        assert!(newer.lock().unwrap().failure.is_some());
        tunnels.invalidate(
            "host",
            &TunnelLease {
                generation: 2,
                ..stale_lease
            },
        );
        assert!(newer.lock().unwrap().failure.is_none());
    }
    // scripts/test-remote-ssh.py creates an isolated sshd, host and keypair.
    // This test uses the production tunnel lifecycle and shell transport.
    #[test]
    #[ignore = "requires the isolated loopback SSH fixture"]
    fn loopback_transport_preserves_host_and_reconnects() {
        let required = |key| std::env::var(key).expect("Run scripts/test-remote-ssh.py");
        let target = SshTarget {
            target: required("ANTE_DESKTOP_TEST_SSH_TARGET"),
            port: Some(required("ANTE_DESKTOP_TEST_SSH_PORT").parse().unwrap()),
            remote_port: required("ANTE_DESKTOP_TEST_HOST_PORT").parse().unwrap(),
        };
        let make_command = || {
            let mut command = command(&target, false);
            command.args([
                "-F",
                "/dev/null",
                "-i",
                &required("ANTE_DESKTOP_TEST_SSH_KEY"),
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                &format!(
                    "UserKnownHostsFile={}",
                    required("ANTE_DESKTOP_TEST_KNOWN_HOSTS")
                ),
            ]);
            command
        };
        let job = Job::new();
        let askpass = job.askpass().unwrap();
        let detected = run_remote_command(
            &target,
            String::new(),
            &job,
            &askpass,
            make_command(),
            PLATFORM_PROBE,
        )
        .unwrap();
        assert_eq!(parse_platform(&detected).unwrap(), HostPlatform::Unix);
        let output = run_script_with_command(
            &target,
            "printf 'remote-script-ok\\n'\n".into(),
            &job,
            &askpass,
            make_command(),
        )
        .unwrap();
        assert_eq!(output.trim(), "remote-script-ok");
        let environment = required("ANTE_DESKTOP_TEST_ENVIRONMENT");
        for _ in 0..2 {
            let tunnel = Tunnel::start_with_command(&target, None, None, make_command()).unwrap();
            let response = ureq::post(&format!("http://127.0.0.1:{}/rpc", tunnel.port))
                .set(
                    "Authorization",
                    &format!("Bearer {}", required("ANTE_DESKTOP_TEST_TOKEN")),
                )
                .send_string(r#"{"version":1,"method":"environment.describe"}"#)
                .unwrap();
            let value: serde_json::Value = serde_json::from_reader(response.into_reader()).unwrap();
            assert_eq!(value["result"]["environmentId"], environment);
            drop(tunnel);
            // A client disappearing must not kill the independently owned host.
            assert!(TcpStream::connect(("127.0.0.1", target.remote_port)).is_ok());
        }
    }
    #[test]
    fn ssh_targets_cannot_inject_options_or_shell_commands() {
        for target in [
            "home",
            "me@mac-mini.local",
            "user@192.168.1.4",
            "user@[::1]",
        ] {
            assert!(validate_target(target, None).is_ok());
        }
        for target in [
            "",
            "-oProxyCommand=bad",
            "host;touch /tmp/x",
            "host\nname",
            "$(whoami)",
            "user@host command",
            "host/../../x",
            "ssh://user@host",
            "a@b@c",
        ] {
            assert!(validate_target(target, None).is_err(), "{target}");
        }
        assert!(validate_target("host", Some(0)).is_err());
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }
    #[test]
    fn unix_bootstrap_accepts_windows_checkout_line_endings() {
        let lf_template = include_str!("remote_bootstrap.sh").replace("\r\n", "\n");
        let crlf_template = lf_template.replace('\n', "\r\n");
        let script = bootstrap_script_from_template(HostPlatform::Unix, &crlf_template, None);
        assert!(script.starts_with("set -eu\n"));
        assert!(!script.contains('\r'));
        assert_eq!(
            script,
            bootstrap_script_from_template(HostPlatform::Unix, &lf_template, None)
        );
    }
    #[test]
    fn bootstrap_is_versioned_and_only_explicit_upgrade_restarts_the_host() {
        let script = bootstrap_script(HostPlatform::Unix, None);
        assert!(!script.contains('\r'));
        assert!(!script.contains("@@"));
        assert!(script.contains("checksum mismatch"));
        assert!(script.contains("\"$FORCE_UPGRADE\" = 1"));
        assert!(script.contains("service uninstall"));
        assert!(upgrade_script(HostPlatform::Unix, 3774, None)
            .starts_with("ANTE_DESKTOP_HOST_FORCE_UPGRADE=1"));
        assert!(!upgrade_script(HostPlatform::Unix, 3774, None).contains('\r'));
        assert!(upgrade_script(HostPlatform::Windows, 3774, None)
            .starts_with("$env:ANTE_DESKTOP_HOST_FORCE_UPGRADE = '1'"));
    }

    fn staged(file_name: &str) -> StagedPackage {
        StagedPackage {
            file_name: file_name.into(),
            sha256: "ab".repeat(32),
            upload_name: format!("0123abcd-{file_name}"),
        }
    }

    #[test]
    fn bootstrap_never_downloads_from_upstream() {
        let unix = staged("ante-host-linux-x64.tar.gz");
        let windows = staged("ante-host-win32-x64.zip");
        for script in [
            bootstrap_script(HostPlatform::Unix, None),
            bootstrap_script(HostPlatform::Unix, Some(&unix)),
            upgrade_script(HostPlatform::Unix, 3774, Some(&unix)),
            bootstrap_script(HostPlatform::Windows, None),
            bootstrap_script(HostPlatform::Windows, Some(&windows)),
            upgrade_script(HostPlatform::Windows, 3774, Some(&windows)),
        ] {
            assert!(!script.contains("@@"));
            for forbidden in [
                "hardbeat920",
                "github.com",
                "http",
                "curl",
                "wget",
                "Download-",
                crate::desktop_compatibility::TEST_UPSTREAM_HOST,
            ] {
                assert!(!script.contains(forbidden), "{forbidden}");
            }
        }
        let script = bootstrap_script(HostPlatform::Unix, Some(&unix));
        assert!(script.contains(&format!("PACKAGE_SHA256='{}'", "ab".repeat(32))));
        assert!(script.contains("UPLOAD_NAME='0123abcd-ante-host-linux-x64.tar.gz'"));
        let script = bootstrap_script(HostPlatform::Windows, Some(&windows));
        assert!(script.contains("$uploadName = '0123abcd-ante-host-win32-x64.zip'"));
        assert!(bootstrap_script(HostPlatform::Unix, None).contains("UPLOAD_NAME=''"));
    }

    #[test]
    fn upload_command_is_quoted_and_rejects_unsafe_names() {
        let args = upload_remote_args(
            HostPlatform::Unix,
            "0123abcd-ante-host-linux-x64.tar.gz",
        )
        .unwrap();
        assert_eq!(args[..2], ["sh", "-c"]);
        // The script is one single-quoted word without inner quotes, so it
        // survives sh, bash, zsh, fish and csh login shells unchanged.
        assert!(args[2].starts_with('\'') && args[2].ends_with('\''));
        assert!(!args[2][1..args[2].len() - 1].contains(['\'', '\\', '!']));
        assert_eq!(args[4], "'0123abcd-ante-host-linux-x64.tar.gz'");
        let args = upload_remote_args(
            HostPlatform::Windows,
            "0123abcd-ante-host-win32-x64.zip",
        )
        .unwrap();
        assert_eq!(args[0], "powershell.exe");
        assert!(args[5]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)));
        assert!(args.join(" ").len() < 4096);
        for name in [
            "",
            "x'; rm -rf ~; '",
            "$(id)",
            "a b",
            "../escape",
            "-flag",
            ".hidden",
            "a/b",
            "a\nb",
        ] {
            assert!(
                upload_remote_args(HostPlatform::Unix, name).is_err(),
                "{name:?}"
            );
            assert!(
                upload_remote_args(HostPlatform::Windows, name).is_err(),
                "{name:?}"
            );
        }
    }

    #[test]
    fn host_package_search_prefers_bundle_and_excludes_release_fallbacks() {
        let bundled = PathBuf::from("Resources/host-packages");
        let dirs = host_package_dirs(Some(bundled.clone()));
        assert_eq!(dirs.first(), Some(&bundled));
        if !cfg!(debug_assertions) {
            assert_eq!(dirs, [bundled]);
            assert!(host_package_dirs(None).is_empty());
            let error = locate_host_package("linux-arm64", &[]).unwrap_err();
            assert!(error.contains("linux-arm64") && !error.contains("npm"));
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    fn missing_host_package_names_the_build_command() {
        let dir = std::env::temp_dir().join(format!("ante-no-packages-{}", uuid::Uuid::new_v4()));
        let error = locate_host_package("linux-arm64", std::slice::from_ref(&dir)).unwrap_err();
        assert!(
            error.contains("No Ante Host package for linux-arm64"),
            "{error}"
        );
        assert!(
            error.contains("npm run host:package -- --target linux-arm64"),
            "{error}"
        );
        assert!(error.contains(&dir.display().to_string()), "{error}");
        assert!(!error.contains("http"));
    }

    #[test]
    fn host_probe_output_is_parsed_after_login_noise() {
        assert_eq!(
            parse_probe("Welcome!\nANTE_HOST_PROBE linux-x64 0\n").unwrap(),
            ("linux-x64".into(), false)
        );
        assert_eq!(
            parse_probe("ANTE_HOST_PROBE win32-arm64 1\r\n").unwrap(),
            ("win32-arm64".into(), true)
        );
        assert!(parse_probe("ANTE_HOST_PROBE linux-x64 maybe\n").is_err());
        assert!(parse_probe("nothing here").is_err());
        assert_eq!(
            package_file_name("win32-x64"),
            "ante-host-win32-x64.zip"
        );
        assert_eq!(
            package_file_name("darwin-arm64"),
            "ante-host-darwin-arm64.tar.gz"
        );
    }

    /// Runs the real upload command and bootstrap against a temporary HOME
    /// with a fake package, as a login shell would receive them over SSH.
    #[cfg(unix)]
    #[test]
    fn uploaded_package_is_verified_and_installed() {
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "linux" => "linux",
            _ => return,
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            _ => return,
        };
        let root = std::env::temp_dir().join(format!("ante-host-upload-{}", uuid::Uuid::new_v4()));
        let home = root.join("home");
        let package = root.join("package");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&package).unwrap();
        let version = env!("CARGO_PKG_VERSION");
        let launcher = package.join("ante-host");
        std::fs::write(
            &launcher,
            format!("#!/bin/sh\ncase \"$1\" in --version) echo {version} ;; connection-info) echo '{{\"port\":3774}}' ;; esac\n"),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let file_name = format!("ante-host-{os}-{arch}.tar.gz");
        let archive = root.join(&file_name);
        assert!(Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&package)
            .arg(".")
            .status()
            .unwrap()
            .success());
        let bytes = std::fs::read(&archive).unwrap();
        let run = |command: &str, input: &[u8]| {
            let mut child = Command::new("sh")
                .args(["-c", command])
                .env("HOME", &home)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(input).unwrap();
            child.wait_with_output().unwrap()
        };
        let upload = |name: &str| {
            // OpenSSH sends the words joined by spaces to the login shell.
            let output = run(
                &upload_remote_args(HostPlatform::Unix, name)
                    .unwrap()
                    .join(" "),
                &bytes,
            );
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        let uploads = home.join(".ante-host/upload");

        // A wrong checksum is rejected and the upload is removed.
        let mut package = StagedPackage {
            file_name: file_name.clone(),
            sha256: "0".repeat(64),
            upload_name: format!("bad-{file_name}"),
        };
        upload(&package.upload_name);
        assert_eq!(
            std::fs::read(uploads.join(&package.upload_name)).unwrap(),
            bytes
        );
        let output = run(
            "sh -s",
            bootstrap_script(HostPlatform::Unix, Some(&package)).as_bytes(),
        );
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("checksum mismatch"));
        assert!(!uploads.join(&package.upload_name).exists());
        assert!(!home.join(".ante-host/bin/ante-host").exists());

        // Without an upload, a first install fails clearly instead of downloading.
        let output = run(
            "sh -s",
            bootstrap_script(HostPlatform::Unix, None).as_bytes(),
        );
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("no package was uploaded"));

        package.sha256 = sha256_hex(&bytes);
        package.upload_name = format!("good-{file_name}");
        upload(&package.upload_name);
        let output = run(
            "sh -s",
            bootstrap_script(HostPlatform::Unix, Some(&package)).as_bytes(),
        );
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            r#"{"port":3774}"#
        );
        assert!(!uploads.join(&package.upload_name).exists());
        let installed = Command::new(home.join(".ante-host/bin/ante-host"))
            .arg("--version")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&installed.stdout).trim(), version);
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn remote_platform_probe_handles_cmd_powershell_and_unix() {
        assert_eq!(
            parse_platform("ANTE_DESKTOP_PLATFORM $env:OS Windows_NT $OS\r\n").unwrap(),
            HostPlatform::Windows
        );
        assert_eq!(
            parse_platform("ANTE_DESKTOP_PLATFORM\r\nWindows_NT\r\n%OS%\r\n").unwrap(),
            HostPlatform::Windows
        );
        assert_eq!(
            parse_platform("ANTE_DESKTOP_PLATFORM :OS %OS%\n").unwrap(),
            HostPlatform::Unix
        );
        assert!(parse_platform("unrecognized shell").is_err());
        assert!(powershell_reader().len() < 4096);
        let script = bootstrap_script(HostPlatform::Windows, None);
        assert!(!script.contains("@@"));
        assert!(script.contains("checksum mismatch"));
        assert!(script.contains("Protect-AnteDirectory"));
        assert!(pairing_script(HostPlatform::Windows, "Nick's $PC").contains("'Nick''s $PC'"));
    }
    #[cfg(windows)]
    #[test]
    fn windows_shells_detect_the_platform_and_accept_utf8_scripts() {
        for (program, args) in [
            ("cmd.exe", vec!["/D", "/C"]),
            (
                "powershell.exe",
                vec!["-NoProfile", "-NonInteractive", "-Command"],
            ),
        ] {
            let output = Command::new(program)
                .env_remove("PSModulePath")
                .args(args)
                .arg(PLATFORM_PROBE.join(" "))
                .output()
                .unwrap();
            assert!(output.status.success());
            assert_eq!(
                parse_platform(&String::from_utf8_lossy(&output.stdout)).unwrap(),
                HostPlatform::Windows
            );
        }
        let mut child = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                &powershell_reader(),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all("Write-Output '日本語 🖥'\n".as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "日本語 🖥");
    }
    #[test]
    fn device_names_are_bounded_single_lines() {
        let name = device_name();
        assert!(name.starts_with("Ante"));
        assert!(name.chars().count() <= 100);
        assert!(!name.chars().any(char::is_control));
    }
    #[test]
    fn answers_must_match_the_current_prompt() {
        let job = Job::new();
        assert!(job.answer("old", "yes".into()).is_err());
        let waiter = job.clone();
        let thread = std::thread::spawn(move || waiter.prompt("Trust this host?".into(), true));
        while job.view().prompt.is_none() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let prompt = job.view().prompt.unwrap();
        assert!(job.answer(&prompt.id, "arbitrary".into()).is_err());
        job.answer(&prompt.id, "yes".into()).unwrap();
        assert_eq!(thread.join().unwrap(), Some("yes".into()));
        assert!(job.answer(&prompt.id, "yes".into()).is_err());
    }
}
