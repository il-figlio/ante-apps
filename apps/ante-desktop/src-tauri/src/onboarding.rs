//! First-run onboarding (backend), including installing `ante`.
//!
//! Ante Desktop does not ship the `ante` CLI. First run offers to install
//! Antigma's current stable release from `download.ante.run` (the manifest
//! and archives behind `curl -fsSL https://ante.run/install.sh | bash`) to
//! `~/.ante/bin/ante`, or the user runs that installer themselves. The rules
//! this module keeps:
//!
//! * The release manifest must point at `https://download.ante.run/releases/`;
//!   the archive must match the manifest's size and SHA-256 and contain only
//!   `ante`; the binary must carry Team ID [`TEAM_ID`] (`codesign`) and report
//!   the manifest's version before it is copied. Failure is closed: nothing is
//!   installed. The installer script is never run.
//! * The copy is atomic (temp file in the destination directory, then rename),
//!   mode 0755, never a downgrade, never an in-place write of a possibly
//!   running binary, and an existing install is never moved or deleted (an
//!   accepted upgrade keeps the old file as a hard link `<name>.prev-<ver>`).
//!   A symlinked destination is left alone.
//! * Nothing here reads or writes `~/.ante/auth`, `credentials`,
//!   `catalog.json` or `settings.json`.
//! * PATH setup is opt-in, idempotent and reversible: a symlink into
//!   `~/.local/bin` when that directory is on the login PATH, otherwise one
//!   marked line appended to `~/.zshrc` (`~/.bash_profile` for bash).
//!
//! State lives in `<app data>/onboarding.json`. [`pinned_ante_bin`] is the hook
//! `harness::resolve_ante` consults before its normal search order.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

pub(crate) const SCHEMA: u32 = 1;
/// Apple Team ID of Antigma's signed `ante` releases.
pub(crate) const TEAM_ID: &str = "TZYFHM3WFF";
/// Must equal `identifier` in `tauri.conf.json` (checked by a test): Tauri's
/// `app_data_dir` is `<platform data dir>/<identifier>`.
const APP_IDENTIFIER: &str = "xyz.roguelitelabs.ante-desktop";
const STATE_FILE: &str = "onboarding.json";
/// Marks the one PATH line this module writes.
pub(crate) const PATH_MARKER: &str = "ante-desktop:path";
const LEGACY_PATH_MARKER: &str = crate::desktop_compatibility::SHELL_MARKER;

const PATH_NOTE: &str = " (added by Ante Desktop; delete this line to undo)";
const LEGACY_PATH_NOTE: &str = crate::desktop_compatibility::SHELL_UNDO_MARKER.split_at(LEGACY_PATH_MARKER.len()).1;

/// Match the exact export for this destination, not mentions of the marker
/// in comments, other shell commands, or an installation in a different dir.
fn managed_export(line: &str, export: &str) -> bool {
    let Some(comment) = line.trim().strip_prefix(export).and_then(|tail| tail.strip_prefix(" # ")) else {
        return false;
    };
    let marker = comment.strip_suffix(PATH_NOTE).or_else(|| comment.strip_suffix(LEGACY_PATH_NOTE)).unwrap_or(comment);
    matches!(marker, PATH_MARKER | LEGACY_PATH_MARKER)
}

const VERSION_TIMEOUT: Duration = Duration::from_secs(3);

/// Serializes read-modify-write of `onboarding.json`.
static STATE_LOCK: Mutex<()> = Mutex::new(());

// ---------------------------------------------------------------------------
// Versions

/// `major.minor.patch[-pre]`, ordered like semver (a pre-release sorts before
/// its release; build metadata is ignored).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Version {
    nums: [u64; 3],
    pre: Option<String>,
}

impl Version {
    pub(crate) fn parse_token(token: &str) -> Option<Version> {
        let token = token.trim().trim_start_matches('v');
        let token = token.split('+').next().unwrap_or(token);
        let (core, pre) = match token.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (token, None),
        };
        let mut nums = [0u64; 3];
        let mut count = 0;
        for part in core.split('.') {
            if count == 3 || part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            nums[count] = part.parse().ok()?;
            count += 1;
        }
        if count < 2 {
            return None;
        }
        let pre = match pre {
            Some(p) if p.is_empty() || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') => {
                return None
            }
            Some(p) => Some(p.to_string()),
            None => None,
        };
        Some(Version { nums, pre })
    }

    /// The first version-looking word of `ante --version` output
    /// ("ante 0.3.4", "ante 0.3.4 (abc123 2026-11-09)").
    pub(crate) fn parse_output(output: &str) -> Option<Version> {
        output.split_whitespace().find_map(Version::parse_token)
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.nums[0], self.nums[1], self.nums[2])?;
        if let Some(pre) = &self.pre {
            write!(f, "-{pre}")?;
        }
        Ok(())
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.nums.cmp(&other.nums).then_with(|| match (&self.pre, &other.pre) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(a), Some(b)) => cmp_pre(a, b),
        })
    }
}

fn cmp_pre(a: &str, b: &str) -> Ordering {
    let mut a = a.split('.');
    let mut b = b.split('.');
    loop {
        match (a.next(), b.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
                    (Ok(x), Ok(y)) => x.cmp(&y),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Paths and persisted state

/// Where `onboarding.json` lives. `ANTE_DESKTOP_DATA_DIR` redirects it (used to
/// simulate a fresh user without touching the real app data).
pub(crate) fn app_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("ANTE_DESKTOP_DATA_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    app_data_dir_for(&crate::dirs_home()?)
}

/// The app's real data folder (where Tauri keeps plugins/state.json), never
/// redirected by `ANTE_DESKTOP_DATA_DIR`: used by the plugin MCP launcher,
/// whose environment comes from whoever started `ante`.
pub(crate) fn default_app_data_dir() -> Option<PathBuf> {
    app_data_dir_for(&crate::dirs_home()?)
}

fn app_data_dir_for(home: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        Some(Path::new(home).join("Library/Application Support").join(APP_IDENTIFIER))
    }
    #[cfg(windows)]
    {
        let _ = home;
        std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join(APP_IDENTIFIER))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let base = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(home).join(".local/share"));
        Some(base.join(APP_IDENTIFIER))
    }
}

/// The app's resource directory without an `AppHandle`: `Contents/Resources`
/// of the running `.app`, or (debug builds) the source checkout.
pub(crate) fn resource_dir() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var_os("ANTE_DESKTOP_RESOURCE_DIR").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(dir));
        }
    }
    let exe = std::env::current_exe().ok()?;
    if exe.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app")) {
        let dir = exe.parent()?.parent()?.join("Resources");
        if dir.is_dir() {
            return Some(dir);
        }
    }
    if cfg!(debug_assertions) {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources");
        if repo.is_dir() {
            return Some(repo);
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Installed,
    Existing,
    Skipped,
}

/// The persisted `onboarding.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Stored {
    pub schema: u32,
    pub completed_at: Option<i64>,
    pub mode: Option<Mode>,
    pub ante_bin: Option<String>,
    pub workspace_root: Option<String>,
    /// Version this app installed (`bundledVersion` in files from builds that
    /// shipped ante inside the app).
    #[serde(alias = "bundledVersion")]
    pub installed_version: Option<String>,
    /// Whether this user already used the app/ante when onboarding first ran,
    /// frozen so installing ante during onboarding does not flip it.
    pub existing_at_start: Option<bool>,
    /// The data folder was empty when the app first started (`note_first_start`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub empty_at_first_start: bool,
    /// A custom install folder that did not exist until this app created it
    /// for ante; the only non-default folder PATH setup will accept.
    pub created_install_dir: Option<String>,
}

fn load(dir: &Path) -> Stored {
    std::fs::read_to_string(dir.join(STATE_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save(dir: &Path, state: &Stored) -> Result<(), String> {
    let mut state = state.clone();
    state.schema = SCHEMA;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let text = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    let file = dir.join(STATE_FILE);
    crate::kept::before_replacing(&file, |bytes| serde_json::from_slice::<Stored>(bytes).is_ok())?;
    write_atomic(&file, text.as_bytes())
}

#[cfg(test)]
pub(crate) fn resave(dir: &Path) -> Result<(), String> {
    save(dir, &load(dir))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("path has no parent")?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: {e}", path.display()));
    }
    Ok(())
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// `anteBin` from `onboarding.json` if that file is still an executable.
pub(crate) fn pinned_ante_bin() -> Option<PathBuf> {
    pinned_ante_bin_in(&app_data_dir()?)
}

fn pinned_ante_bin_in(dir: &Path) -> Option<PathBuf> {
    let path = PathBuf::from(load(dir).ante_bin?);
    is_executable_file(&path).then_some(path)
}

/// Entries the app itself writes on every launch, before onboarding can run;
/// they say nothing about a previous user.
/// `note_first_start` settles this without a list, which a new file would make wrong; this one is for a folder that
/// an earlier version made.
const STARTUP_ENTRIES: [&str; 12] = [
    STATE_FILE,
    ".window-state.json",
    ".DS_Store",
    "plugins",
    "logs",
    "schedule-owner.json",
    "menubar.json",
    "project-logos",
    "instance.lock",
    "keychain-carry-over.json",
    "origin-migration.json",
    "mobile-commands.json",
];

/// Before the app writes anything: an empty data folder is a new user, whatever this and later starts put in it until
/// the setup has asked.
pub(crate) fn note_first_start(dir: &Path) {
    let empty = match std::fs::read_dir(dir) {
        Ok(entries) => entries.flatten().all(|entry| entry.file_name() == ".DS_Store"),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };
    if empty {
        if let Err(error) = save(dir, &Stored { empty_at_first_start: true, ..Stored::default() }) {
            eprintln!("The first start could not be noted: {error}");
        }
    }
}

/// True when `dir` holds anything a real session leaves behind.
fn app_data_has_content(dir: &Path) -> bool {
    if load(dir).empty_at_first_start {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        if STARTUP_ENTRIES.contains(&name.as_str()) || name.starts_with(".onboarding.json.tmp-") {
            return false;
        }
        // The session database is created at launch; only a grown one counts.
        if let Some(database) = crate::desktop_storage::database_prefix(&name) {
            return name == database
                && entry.metadata().is_ok_and(|m| m.len() > 512 * 1024);
        }
        if matches!(name.as_str(), "backgrounds" | "checkpoints") {
            return std::fs::read_dir(entry.path()).is_ok_and(|mut d| d.next().is_some());
        }
        true
    })
}

// ---------------------------------------------------------------------------
// Probing a binary

/// `<path> --version`, parsed. None on failure/timeout. Runs only binaries the
/// caller already trusts (the user's own install, or a verified bundled copy).
fn probe_version(path: &Path) -> Option<Version> {
    let mut cmd = Command::new(path);
    cmd.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    crate::harness::apply_gui_env(&mut cmd);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    crate::disclaim::apply(&mut cmd);
    let child = cmd.spawn().ok()?;
    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(VERSION_TIMEOUT) {
        Ok(Ok(output)) if output.status.success() => {
            Version::parse_output(&String::from_utf8_lossy(&output.stdout))
        }
        Ok(_) => None,
        Err(_) => {
            #[cfg(unix)]
            // SAFETY: plain syscall on the process group we created above.
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
            let _ = pid;
            None
        }
    }
}

/// Parses `codesign -dv --verbose=2` output (stderr) for the Team ID.
pub(crate) fn team_id_from_codesign(output: &str) -> Option<&str> {
    output.lines().find_map(|line| line.trim().strip_prefix("TeamIdentifier=")).map(str::trim)
}

/// The single `-R=` argument that pins a signature to Apple's chain and our Team ID.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn anchored_requirement_arg() -> String {
    format!("-R={}", anchored_requirement())
}

/// Apple's chain, a Developer ID Application leaf (the marker OID
/// 1.2.840.113635.100.6.1.13, so "Apple Development" certificates, which any
/// team member can mint, are rejected), and our Team ID.
pub(crate) fn anchored_requirement() -> String {
    format!(
        "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] \
         and certificate leaf[subject.OU] = \"{TEAM_ID}\""
    )
}

/// Fails unless `path`'s signature is intact and its Team ID is [`TEAM_ID`].
#[cfg(target_os = "macos")]
fn verify_codesign(path: &Path) -> Result<(), String> {
    let strict = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run codesign: {e}"))?;
    if !strict.status.success() {
        return Err(format!(
            "code signature of {} is not valid: {}",
            path.display(),
            String::from_utf8_lossy(&strict.stderr).trim()
        ));
    }
    // Anchor the Team ID to Apple's chain: the TeamIdentifier string alone can
    // be forged by a self-signed certificate. One argv element, no shell.
    let anchored = Command::new("/usr/bin/codesign")
        .arg("--verify")
        .arg("--strict")
        .arg(anchored_requirement_arg())
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run codesign: {e}"))?;
    if !anchored.status.success() {
        return Err(format!(
            "{} is not signed by Apple-anchored team {TEAM_ID}: {}",
            path.display(),
            String::from_utf8_lossy(&anchored.stderr).trim()
        ));
    }
    let details = Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2"])
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run codesign: {e}"))?;
    let text = String::from_utf8_lossy(&details.stderr);
    match team_id_from_codesign(&text) {
        Some(TEAM_ID) => Ok(()),
        Some(other) => Err(format!("{} is signed by team {other}, expected {TEAM_ID}", path.display())),
        None => Err(format!("{} has no Team ID; expected {TEAM_ID}", path.display())),
    }
}

#[cfg(not(target_os = "macos"))]
fn verify_codesign(_path: &Path) -> Result<(), String> {
    Err("ante can only be verified and installed from the app on macOS".into())
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("{}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

// ---------------------------------------------------------------------------
// Official release (ante.run)
//
// The same manifest and archives `curl -fsSL https://ante.run/install.sh | bash`
// uses. The script itself is never run: the manifest is validated, the archive
// is checked against its size and SHA-256, the single `ante` entry is read in
// memory, and the extracted binary must pass the Apple-anchored Team ID check
// and report the manifest's version before anything reaches the destination.

/// Stable-channel manifest published by Antigma.
pub(crate) const MANIFEST_URL: &str = "https://download.ante.run/channels/stable/manifest.json";
/// Antigma's own installer, shown to users who prefer Terminal. Never run here.
pub(crate) const INSTALL_SCRIPT_URL: &str = "https://ante.run/install.sh";
const RELEASE_HOST: &str = "download.ante.run";
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_BINARY_BYTES: u64 = 128 * 1024 * 1024;
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(15);
const ARCHIVE_TIMEOUT: Duration = Duration::from_secs(180);

/// One platform's entry of a validated release manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Release {
    pub version: Version,
    pub target: &'static str,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

/// Manifest key for this machine. Only macOS: the Team ID check that guards
/// every install is macOS-only, so elsewhere users run Antigma's installer.
fn release_target(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x86_64"),
        _ => None,
    }
}

fn this_target() -> Option<&'static str> {
    release_target(std::env::consts::OS, std::env::consts::ARCH)
}

fn release_unavailable(why: &str) -> String {
    format!("the official ante release could not be verified ({why})")
}

/// Accepts only an `ante` release whose archive for `target` lives under
/// `https://download.ante.run/releases/<version>/` with a sane size and hash.
pub(crate) fn validate_manifest(manifest: &serde_json::Value, target: &'static str) -> Result<Release, String> {
    if manifest.get("binary_name").and_then(|v| v.as_str()) != Some("ante") {
        return Err(release_unavailable("not an ante manifest"));
    }
    let raw_version = manifest.get("version").and_then(|v| v.as_str()).unwrap_or_default();
    let version = Version::parse_token(raw_version)
        .filter(|_| raw_version.starts_with('v') && !raw_version.contains(['/', '+']))
        .ok_or_else(|| release_unavailable("bad version"))?;
    let entry = manifest
        .get("binaries")
        .and_then(|b| b.get(target))
        .ok_or_else(|| release_unavailable("no build for this Mac"))?;
    let sha256 = entry
        .get("sha256")
        .and_then(|v| v.as_str())
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        .ok_or_else(|| release_unavailable("bad checksum"))?
        .to_string();
    let size = entry
        .get("size")
        .and_then(|v| v.as_u64())
        .filter(|s| (1024..=MAX_ARCHIVE_BYTES).contains(s))
        .ok_or_else(|| release_unavailable("bad size"))?;
    let raw_url = entry.get("url").and_then(|v| v.as_str()).unwrap_or_default();
    let url = url::Url::parse(raw_url).map_err(|_| release_unavailable("bad url"))?;
    let file = url.path_segments().and_then(|mut s| s.next_back()).unwrap_or_default();
    let file_ok = file.starts_with("ante-")
        && file.ends_with(".tar.gz")
        && file.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    if url.scheme() != "https"
        || url.host_str() != Some(RELEASE_HOST)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().starts_with(&format!("/releases/{raw_version}/"))
        || !file_ok
    {
        return Err(release_unavailable("unexpected download location"));
    }
    Ok(Release { version, target, url: url.to_string(), sha256, size })
}

/// HTTPS only and no redirects, so every byte comes from `download.ante.run`.
fn release_agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(timeout).redirects(0).https_only(true).build()
}

fn download(url: &str, max_bytes: u64, timeout: Duration) -> Result<Vec<u8>, String> {
    let response = release_agent(timeout).get(url).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => release_unavailable(&format!("HTTP {code}")),
        ureq::Error::Transport(t) => format!("could not reach {RELEASE_HOST}: {t}"),
    })?;
    if response.header("content-length").and_then(|l| l.parse::<u64>().ok()).is_some_and(|l| l > max_bytes) {
        return Err(release_unavailable("download too large"));
    }
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("downloading from {RELEASE_HOST}: {e}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(release_unavailable("download too large"));
    }
    Ok(bytes)
}

/// The current stable release for this Mac.
pub(crate) fn fetch_release() -> Result<Release, String> {
    let target = this_target().ok_or("installing ante from the app is supported on macOS only")?;
    let bytes = download(MANIFEST_URL, MAX_MANIFEST_BYTES, MANIFEST_TIMEOUT)?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| release_unavailable("manifest is not JSON"))?;
    validate_manifest(&manifest, target)
}

/// The one `ante` file in a release archive, read in memory. Anything else in
/// the archive (other files, links, devices, nested paths) is refused.
pub(crate) fn extract_ante(archive: &[u8]) -> Result<Vec<u8>, String> {
    let gz = flate2::read::GzDecoder::new(archive);
    let mut tar = tar::Archive::new(gz.take(MAX_BINARY_BYTES + 16 * 1024 * 1024));
    let entries = tar.entries().map_err(|_| release_unavailable("archive is unreadable"))?;
    let mut binary: Option<Vec<u8>> = None;
    for entry in entries {
        let mut entry = entry.map_err(|_| release_unavailable("archive is unreadable"))?;
        let path = entry.path().map_err(|_| release_unavailable("archive is unreadable"))?.into_owned();
        let named_ante = path == Path::new("ante") || path == Path::new("./ante");
        if !named_ante || !entry.header().entry_type().is_file() || binary.is_some() {
            return Err(release_unavailable("unexpected archive contents"));
        }
        if entry.size() > MAX_BINARY_BYTES {
            return Err(release_unavailable("binary too large"));
        }
        let mut bytes = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut bytes).map_err(|_| release_unavailable("archive is unreadable"))?;
        binary = Some(bytes);
    }
    binary.filter(|b| !b.is_empty()).ok_or_else(|| release_unavailable("no ante in the archive"))
}

/// A verified-by-hash binary on disk, ready for [`install_from`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Staged {
    pub bin: PathBuf,
    pub version: Version,
    pub sha256: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Checks `archive` against the release and writes its `ante` to
/// `<work>/ante` (mode 0755). `work` is a private scratch folder, never the
/// install destination.
pub(crate) fn stage_release(archive: &[u8], release: &Release, work: &Path) -> Result<Staged, String> {
    if archive.len() as u64 != release.size || sha256_hex(archive) != release.sha256 {
        return Err(release_unavailable("the download does not match the published SHA-256"));
    }
    let binary = extract_ante(archive)?;
    std::fs::create_dir_all(work).map_err(|e| format!("{}: {e}", work.display()))?;
    let bin = work.join("ante");
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&bin)
        .map_err(|e| format!("{}: {e}", bin.display()))?;
    file.write_all(&binary).map_err(|e| format!("{}: {e}", bin.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    file.sync_all().map_err(|e| e.to_string())?;
    Ok(Staged { bin, version: release.version.clone(), sha256: sha256_hex(&binary) })
}

/// A scratch folder under the system temp dir, removed on drop.
struct WorkDir(PathBuf);

impl WorkDir {
    fn new() -> Result<WorkDir, String> {
        let dir = std::env::temp_dir().join(format!("ante-desktop-install-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        Ok(WorkDir(dir))
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InstallOutcome {
    pub bin: PathBuf,
    pub version: Version,
    /// False when an equal or newer binary was already at the destination.
    pub installed: bool,
}

/// Seams so tests need neither `codesign` nor runnable binaries.
pub(crate) struct Probes<'a> {
    pub verify: &'a dyn Fn(&Path) -> Result<(), String>,
    pub version_of: &'a dyn Fn(&Path) -> Option<Version>,
}

/// What is at the destination today.
enum Existing {
    Absent,
    Older(Version),
    Current(Version),
}

fn existing_at(dest: &Path, version: &Version, probes: &Probes) -> Result<Existing, String> {
    match std::fs::symlink_metadata(dest) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("{} is a symlink; not replacing it", dest.display()))
        }
        Ok(meta) if !meta.is_file() => Err(format!("{} exists and is not a file", dest.display())),
        Ok(_) => {
            let existing = (probes.version_of)(dest).ok_or_else(|| {
                format!("could not read the version of the ante at {}; not replacing it", dest.display())
            })?;
            Ok(if &existing >= version { Existing::Current(existing) } else { Existing::Older(existing) })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Existing::Absent),
        Err(e) => Err(format!("{}: {e}", dest.display())),
    }
}

/// Copies the staged binary to `dest` once its hash, signature and reported
/// version check out. See the module docs for the guarantees.
pub(crate) fn install_from(staged: &Staged, dest: &Path, probes: &Probes) -> Result<InstallOutcome, String> {
    if sha256_file(&staged.bin)? != staged.sha256 {
        return Err("the downloaded ante changed on disk before install (SHA-256 mismatch); not installing".into());
    }
    (probes.verify)(&staged.bin)?;
    match (probes.version_of)(&staged.bin) {
        Some(reported) if reported == staged.version => {}
        Some(reported) => {
            return Err(format!("the downloaded ante reports {reported}, the release says {}; not installing", staged.version))
        }
        None => return Err("the downloaded ante did not report its version; not installing".into()),
    }

    let name = dest.file_name().and_then(|n| n.to_str()).ok_or("destination has no file name")?.to_string();
    let parent = dest.parent().ok_or("destination has no parent directory")?;
    let previous = match existing_at(dest, &staged.version, probes)? {
        Existing::Current(existing) => {
            return Ok(InstallOutcome { bin: dest.to_path_buf(), version: existing, installed: false })
        }
        Existing::Older(existing) => Some(existing),
        Existing::Absent => None,
    };

    std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let tmp = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4().simple()));
    let copied = (|| -> Result<(), String> {
        let mut from = std::fs::File::open(&staged.bin).map_err(|e| format!("{}: {e}", staged.bin.display()))?;
        let mut to = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::io::copy(&mut from, &mut to).map_err(|e| format!("copying ante: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            to.set_permissions(std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        }
        to.sync_all().map_err(|e| e.to_string())?;
        drop(to);
        if sha256_file(&tmp)? != staged.sha256 {
            return Err("the copy of ante does not match the downloaded binary".into());
        }
        (probes.verify)(&tmp)
    })();
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }

    // Keep the replaced binary reachable (hard link: no data copy, and the
    // running process's inode is untouched by the rename below).
    if let Some(previous) = &previous {
        let keep = parent.join(format!("{name}.prev-{previous}"));
        if std::fs::symlink_metadata(&keep).is_err() {
            // A copy is for disks without hard links.
            let copy = || std::fs::copy(dest, &keep).map(|_| ()).inspect_err(|_| drop(std::fs::remove_file(&keep)));
            if let Err(e) = std::fs::hard_link(dest, &keep).or_else(|_| copy()) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("the ante that is there could not be kept as {}, so it was not replaced: {e}", keep.display()));
            }
        }
    }
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: {e}", dest.display()));
    }
    Ok(InstallOutcome { bin: dest.to_path_buf(), version: staged.version.clone(), installed: true })
}

// ---------------------------------------------------------------------------
// PATH opt-in

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "method", rename_all = "kebab-case")]
pub(crate) enum PathSetup {
    /// The install directory is already on the login PATH.
    AlreadyOnPath,
    Symlink { link: String },
    ShellProfile { file: String, added: bool },
    /// `~/.local/bin` already has an unrelated `ante`; left untouched.
    Skipped { reason: String },
}

fn path_has(login_path: Option<&str>, dir: &Path) -> bool {
    login_path.is_some_and(|p| std::env::split_paths(p).any(|entry| entry == dir))
}

/// Every login-profile file this module may write to or remove its line from.
const PROFILE_FILES: [&str; 4] = [".zshrc", ".bash_profile", ".bash_login", ".profile"];

fn is_bash(shell: Option<&str>) -> bool {
    shell.is_some_and(|s| Path::new(s).file_name().is_some_and(|n| n.to_string_lossy().contains("bash")))
}

/// Files that could already hold our marked line for `shell`'s family.
fn profile_candidates(home: &Path, shell: Option<&str>) -> Vec<PathBuf> {
    let names: &[&str] = if is_bash(shell) { &[".bash_profile", ".bash_login", ".profile"] } else { &[".zshrc"] };
    names.iter().map(|n| home.join(n)).collect()
}

/// zsh: `~/.zshrc`. bash reads only the FIRST of `.bash_profile`, `.bash_login`,
/// `.profile` that exists, so append there (creating `.bash_profile` only when
/// none exist) instead of shadowing an existing `~/.profile`.
fn shell_profile(home: &Path, shell: Option<&str>) -> PathBuf {
    let candidates = profile_candidates(home, shell);
    candidates
        .iter()
        .find(|p| std::fs::symlink_metadata(p).is_ok())
        .or(candidates.first())
        .cloned()
        .unwrap_or_else(|| home.join(".zshrc"))
}

/// Names this module itself writes into an install folder.
fn is_install_artifact(name: &str) -> bool {
    name == "ante" || name.starts_with("ante.prev-") || name.starts_with(".ante.tmp-")
}

/// PATH setup puts a whole folder on PATH, so it is limited to the default
/// `~/.ante/bin`, or a folder this app created for the install that still
/// holds nothing but ante. A pre-existing folder such as `~/Downloads` is
/// refused: anything later dropped there would shadow system commands.
fn check_path_dir_eligible(home: &Path, dir: &Path, created_dir: Option<&Path>) -> Result<(), String> {
    if dir == home.join(".ante/bin") {
        return Ok(());
    }
    let created = created_dir.is_some_and(|c| c == dir)
        && std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
        && std::fs::read_dir(dir).is_ok_and(|entries| {
            entries.filter_map(Result::ok).all(|e| is_install_artifact(&e.file_name().to_string_lossy()))
        });
    if created {
        return Ok(());
    }
    Err(format!(
        "not adding {} to your PATH: only ~/.ante/bin, or a new folder Ante Desktop created for ante, \
         can be added. Install to ~/.ante/bin, or add the folder yourself if you trust everything in it.",
        dir.display()
    ))
}

/// Refuses PATH edits for folders an attacker (or another user) could swap a
/// binary into: the folder and every existing parent up to `$HOME` must be
/// inside `$HOME`, owned by this user and not group/world-writable.
fn check_path_dir_trusted(home: &Path, dir: &Path) -> Result<(), String> {
    let refuse = |why: &str| {
        Err(format!(
            "not adding {} to your PATH: {why}. Add it yourself if you trust that folder.",
            dir.display()
        ))
    };
    let canonical_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut cursor = Some(dir);
    // Walk up to the nearest existing folder (the install may not have created it yet).
    while let Some(c) = cursor {
        if std::fs::symlink_metadata(c).is_ok() {
            break;
        }
        cursor = c.parent();
    }
    let Some(existing) = cursor else { return refuse("it does not exist") };
    let canonical = std::fs::canonicalize(existing).map_err(|e| format!("{}: {e}", existing.display()))?;
    if !canonical.starts_with(&canonical_home) && !existing.starts_with(home) {
        return refuse("it is outside your home folder");
    }
    if !canonical.starts_with(&canonical_home) {
        return refuse("it resolves to a location outside your home folder");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions and cannot fail.
        let me = unsafe { libc::geteuid() };
        let mut at = canonical.as_path();
        // `$HOME` itself is the user's own business (some systems ship it 0775).
        while at != canonical_home {
            let meta = std::fs::metadata(at).map_err(|e| format!("{}: {e}", at.display()))?;
            if meta.uid() != me {
                return refuse(&format!("{} is not owned by you", at.display()));
            }
            if meta.mode() & 0o022 != 0 {
                return refuse(&format!("{} is writable by other users", at.display()));
            }
            match at.parent() {
                Some(parent) if parent.starts_with(&canonical_home) => at = parent,
                _ => break,
            }
        }
    }
    Ok(())
}

fn path_export(home: &Path, dir: &Path) -> Result<String, String> {
    let shown = match dir.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "$HOME".to_string(),
        Ok(rest) => format!("$HOME/{}", rest.to_string_lossy()),
        Err(_) => dir.to_string_lossy().into_owned(),
    };
    if shown.contains(['"', '\\', '`', '\n', '\r']) || shown.replace("$HOME", "").contains('$') {
        return Err(format!("not adding {} to a shell profile: unsafe characters in the path", dir.display()));
    }
    Ok(format!("export PATH=\"{shown}:$PATH\""))
}

/// Opt-in PATH setup for the directory holding `dest`.
pub(crate) fn add_to_path(
    home: &Path,
    dest: &Path,
    created_dir: Option<&Path>,
    login_path: Option<&str>,
    shell: Option<&str>,
) -> Result<PathSetup, String> {
    let dir = dest.parent().ok_or("destination has no parent directory")?;
    if path_has(login_path, dir) {
        return Ok(PathSetup::AlreadyOnPath);
    }
    check_path_dir_trusted(home, dir)?;
    check_path_dir_eligible(home, dir, created_dir)?;
    let local_bin = home.join(".local/bin");
    if local_bin.is_dir() && path_has(login_path, &local_bin) {
        let link = local_bin.join(dest.file_name().ok_or("destination has no file name")?);
        return match std::fs::symlink_metadata(&link) {
            Ok(meta) if meta.file_type().is_symlink() && std::fs::read_link(&link).ok().as_deref() == Some(dest) => {
                Ok(PathSetup::Symlink { link: link.to_string_lossy().into_owned() })
            }
            Ok(_) => Ok(PathSetup::Skipped {
                reason: format!("{} already exists; left as is", link.display()),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                #[cfg(unix)]
                {
                    std::os::unix::fs::symlink(dest, &link).map_err(|e| format!("{}: {e}", link.display()))?;
                    Ok(PathSetup::Symlink { link: link.to_string_lossy().into_owned() })
                }
                #[cfg(not(unix))]
                {
                    Err("symlinks are not supported here".into())
                }
            }
            Err(e) => Err(format!("{}: {e}", link.display())),
        };
    }
    let export = path_export(home, dir)?;
    // Already added (possibly to a different profile than we would pick now)?
    for existing in profile_candidates(home, shell) {
        let marked = std::fs::read_to_string(&existing).is_ok_and(|t| t.lines().any(|line| managed_export(line, &export)));
        if marked {
            return Ok(PathSetup::ShellProfile { file: existing.to_string_lossy().into_owned(), added: false });
        }
    }
    let rc = shell_profile(home, shell);
    let added = append_marked_line(&rc, &export)?;
    Ok(PathSetup::ShellProfile { file: rc.to_string_lossy().into_owned(), added })
}

/// Appends the marked export unless already present. True when written.
fn append_marked_line(rc: &Path, export: &str) -> Result<bool, String> {
    let existing = match std::fs::read_to_string(rc) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{}: {e}", rc.display())),
    };
    if existing.lines().any(|line| managed_export(line, export)) {
        return Ok(false);
    }
    let mut out = String::new();
    if !existing.is_empty() && !existing.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(&format!("{export} # {PATH_MARKER}{PATH_NOTE}\n"));
    // Append in place: keeps symlinked dotfiles and permissions intact.
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(rc)
        .and_then(|mut f| f.write_all(out.as_bytes()))
        .map_err(|e| format!("{}: {e}", rc.display()))?;
    Ok(true)
}

/// Removes marked lines from `rc`. True when something was removed.
fn remove_marked_lines(rc: &Path, export: &str) -> Result<bool, String> {
    let Ok(text) = std::fs::read_to_string(rc) else { return Ok(false) };
    let kept: String = text.split_inclusive('\n').filter(|line| !managed_export(line, export)).collect();
    if kept.len() == text.len() {
        return Ok(false);
    }
    // Write through a symlinked profile instead of replacing the link.
    let real = std::fs::canonicalize(rc).map_err(|e| format!("{}: {e}", rc.display()))?;
    let mode = std::fs::metadata(&real).ok().map(|m| m.permissions());
    write_atomic(&real, kept.as_bytes())?;
    if let Some(mode) = mode {
        let _ = std::fs::set_permissions(&real, mode);
    }
    Ok(true)
}

/// Undoes [`add_to_path`]: the marked profile lines (any file in [`PROFILE_FILES`]) and a
/// `~/.local/bin` symlink that points at `dest`. Returns what was removed.
pub(crate) fn remove_path_setup(home: &Path, dest: &Path) -> Result<Vec<String>, String> {
    let mut removed = Vec::new();
    let dir = dest.parent().ok_or("destination has no parent directory")?;
    let export = path_export(home, dir)?;
    for rc in PROFILE_FILES.iter().map(|n| home.join(n)) {
        if remove_marked_lines(&rc, &export)? {
            removed.push(rc.to_string_lossy().into_owned());
        }
    }
    if let Some(name) = dest.file_name() {
        let link = home.join(".local/bin").join(name);
        if std::fs::read_link(&link).ok().as_deref() == Some(dest) {
            std::fs::remove_file(&link).map_err(|e| format!("{}: {e}", link.display()))?;
            removed.push(link.to_string_lossy().into_owned());
        }
    }
    Ok(removed)
}

// ---------------------------------------------------------------------------
// Workspace

fn expand_home(path: &str, home: &Path) -> PathBuf {
    match path.strip_prefix("~") {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
        _ => PathBuf::from(path),
    }
}

/// Validates and creates the workspace folder; returns the path to store.
fn prepare_workspace(home: &Path, path: &str) -> Result<PathBuf, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("choose a folder".into());
    }
    let dir = expand_home(path, home);
    if !dir.is_absolute() {
        return Err("the workspace folder must be an absolute path".into());
    }
    if dir.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err("the workspace folder path may not contain . or ..".into());
    }
    let dir: PathBuf = dir.components().collect();
    if dir.parent().is_none() || dir == home || home.starts_with(&dir) {
        return Err("choose a folder inside your home directory, not the home directory itself".into());
    }
    // Resolve symlinks before creating anything: a link inside $HOME that points
    // elsewhere must not let the workspace (or its parents) land outside it.
    let canonical_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let inside_home = |p: &Path| p.starts_with(&canonical_home) && p != canonical_home;
    let outside = || "choose a folder inside your home directory, not the home directory itself".to_string();
    let mut nearest = dir.as_path();
    while std::fs::symlink_metadata(nearest).is_err() {
        match nearest.parent() {
            Some(parent) => nearest = parent,
            None => break,
        }
    }
    let resolved_parent = std::fs::canonicalize(nearest).map_err(|e| format!("{}: {e}", nearest.display()))?;
    if !(resolved_parent.starts_with(&canonical_home) && (resolved_parent != canonical_home || nearest != dir)) {
        return Err(outside());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let canonical = std::fs::canonicalize(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if !inside_home(&canonical) {
        return Err(outside());
    }
    if !canonical.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    Ok(canonical)
}

// ---------------------------------------------------------------------------
// State view

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Detected {
    pub path: Option<String>,
    pub version: Option<String>,
}

/// Whether this app can install `ante` itself (macOS on Apple Silicon or Intel).
/// No network: the release is looked up only when the engine step asks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallSupport {
    pub supported: bool,
    /// Antigma's installer, for users who prefer Terminal (or other systems).
    pub script_url: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingState {
    schema: u32,
    completed_at: Option<i64>,
    mode: Option<Mode>,
    ante_bin: Option<String>,
    workspace_root: Option<String>,
    installed_version: Option<String>,
    detected: Detected,
    install: InstallSupport,
    first_run: bool,
    is_existing_user: bool,
}

fn install_support(target: Option<&'static str>) -> InstallSupport {
    InstallSupport { supported: target.is_some(), script_url: INSTALL_SCRIPT_URL }
}

fn view(stored: &Stored, detected: Detected, install: InstallSupport, existing_now: bool) -> OnboardingState {
    OnboardingState {
        schema: SCHEMA,
        completed_at: stored.completed_at,
        mode: stored.mode,
        ante_bin: stored.ante_bin.clone(),
        workspace_root: stored.workspace_root.clone(),
        installed_version: stored.installed_version.clone(),
        detected,
        install,
        first_run: stored.completed_at.is_none(),
        is_existing_user: stored.existing_at_start.unwrap_or(existing_now),
    }
}

/// Debug builds only: `ANTE_DESKTOP_SIMULATE_FRESH=1` makes this machine look
/// like a Mac that has never had `ante`: no engine is detected (so the user is
/// not "existing" and sees the full flow), an install lands in
/// `<ANTE_DESKTOP_DATA_DIR>/sim-home/.ante/bin` instead of `~/.ante/bin`, and
/// PATH setup is refused. Release builds ignore the variable.
fn simulate_fresh_from(value: Option<&std::ffi::OsStr>, debug: bool) -> bool {
    debug && value.is_some_and(|v| !v.is_empty() && v != "0")
}

pub(crate) fn simulate_fresh() -> bool {
    simulate_fresh_from(
        std::env::var_os("ANTE_DESKTOP_SIMULATE_FRESH").as_deref(),
        cfg!(debug_assertions),
    )
}

/// The "home" installs write under. Real home normally; a folder inside the
/// redirected data dir when simulating, so nothing under `~/.ante` is touched.
fn install_home() -> Result<PathBuf, String> {
    if simulate_fresh() {
        let dir = app_data_dir().ok_or("simulating a fresh user needs ANTE_DESKTOP_DATA_DIR")?;
        if std::env::var_os("ANTE_DESKTOP_DATA_DIR").filter(|v| !v.is_empty()).is_none() {
            return Err("ANTE_DESKTOP_SIMULATE_FRESH requires ANTE_DESKTOP_DATA_DIR".into());
        }
        return Ok(dir.join("sim-home"));
    }
    home_dir()
}

/// Is an `ante` already on this machine (always false when simulating)?
fn ante_present_now() -> bool {
    !simulate_fresh() && crate::harness::resolve_ante_unpinned().is_some()
}

fn detect() -> Detected {
    if simulate_fresh() {
        return Detected { path: None, version: None };
    }
    let path = crate::harness::resolve_ante_unpinned();
    let version = path.as_deref().and_then(probe_version).map(|v| v.to_string());
    Detected { path: path.map(|p| p.to_string_lossy().into_owned()), version }
}

/// Completed users never see the engine step, so their first render must not
/// spawn `ante`: report the stored binary (no version) and skip the probe.
fn detected_for(stored: &Stored, probe: impl FnOnce() -> Detected) -> Detected {
    if stored.completed_at.is_some() {
        Detected { path: stored.ante_bin.clone(), version: None }
    } else {
        probe()
    }
}

fn state_at(dir: &Path, target: Option<&'static str>, detected: Detected) -> OnboardingState {
    let mut stored = load(dir);
    let existing_now = app_data_has_content(dir) || detected.path.is_some();
    if stored.existing_at_start.is_none() {
        stored.existing_at_start = Some(existing_now);
        let _ = save(dir, &stored);
    }
    view(&stored, detected, install_support(target), existing_now)
}

/// The `dest` argument is a FOLDER (default `~/.ante/bin`); the binary is
/// `<dest>/ante`.
fn install_dest(home: &Path, dest: Option<&str>) -> Result<PathBuf, String> {
    let dir = match dest.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => expand_home(d, home),
        None => home.join(".ante/bin"),
    };
    if !dir.is_absolute() {
        return Err("the install folder must be an absolute path".into());
    }
    if dir.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err("the install folder path may not contain . or ..".into());
    }
    Ok(dir.components().collect::<PathBuf>().join("ante"))
}

fn data_dir() -> Result<PathBuf, String> {
    app_data_dir().ok_or_else(|| "could not locate the app data folder".to_string())
}

fn home_dir() -> Result<PathBuf, String> {
    crate::dirs_home().map(PathBuf::from).ok_or_else(|| "could not locate your home folder".to_string())
}

// ---------------------------------------------------------------------------
// Commands

#[tauri::command(async)]
pub fn onboarding_state() -> Result<OnboardingState, String> {
    let dir = data_dir()?;
    // Read what is stored under the lock, but never spawn `ante --version`
    // (up to a few seconds) while holding it.
    let stored = {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load(&dir)
    };
    let detected = detected_for(&stored, detect);
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    Ok(state_at(&dir, this_target(), detected))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    ante_bin: String,
    version: String,
    /// False when an equal or newer ante was already at the destination.
    installed: bool,
    path_setup: Option<PathSetup>,
}

/// What the engine step shows before installing: the current stable release.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseView {
    version: String,
    size: u64,
    url: String,
    manifest_url: &'static str,
}

/// Looks up Antigma's current stable `ante` for this Mac (network, up to 15 s).
#[tauri::command(async)]
pub fn onboarding_ante_release() -> Result<ReleaseView, String> {
    let release = fetch_release()?;
    Ok(ReleaseView {
        version: release.version.to_string(),
        size: release.size,
        url: release.url,
        manifest_url: MANIFEST_URL,
    })
}

#[tauri::command(async)]
pub fn onboarding_install_ante(dest: Option<String>, add_to_path: bool) -> Result<InstallResult, String> {
    let dir = data_dir()?;
    let home = install_home()?;
    let dest = install_dest(&home, dest.as_deref())?;
    let probes = Probes { verify: &verify_codesign, version_of: &probe_version };
    // Network and verification happen before the state lock is taken.
    let release = fetch_release()?;
    let work = WorkDir::new()?;
    let staged = match existing_at(&dest, &release.version, &probes)? {
        Existing::Current(_) => None,
        Existing::Absent | Existing::Older(_) => {
            let archive = download(&release.url, release.size, ARCHIVE_TIMEOUT)?;
            Some(stage_release(&archive, &release, &work.0)?)
        }
    };
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Freeze "existing user" before ante exists on disk because of us.
    let mut stored = load(&dir);
    if stored.existing_at_start.is_none() {
        stored.existing_at_start = Some(app_data_has_content(&dir) || ante_present_now());
    }
    let install_dir = dest.parent().ok_or("destination has no parent directory")?.to_path_buf();
    let dir_existed = std::fs::symlink_metadata(&install_dir).is_ok();
    let outcome = match &staged {
        Some(staged) => install_from(staged, &dest, &probes)?,
        None => match existing_at(&dest, &release.version, &probes)? {
            Existing::Current(version) => InstallOutcome { bin: dest.clone(), version, installed: false },
            _ => return Err("the ante at the destination changed while installing; try again".into()),
        },
    };
    drop(work);
    if !dir_existed {
        stored.created_install_dir = Some(install_dir.to_string_lossy().into_owned());
    }
    stored.ante_bin = Some(outcome.bin.to_string_lossy().into_owned());
    if outcome.installed {
        stored.installed_version = Some(outcome.version.to_string());
    }
    save(&dir, &stored)?;
    // A failed PATH step must not undo a good install.
    let path_setup = if add_to_path && simulate_fresh() {
        Some(PathSetup::Skipped { reason: "PATH setup is disabled while simulating a fresh user".into() })
    } else if add_to_path {
        let login = crate::harness::login_path();
        let shell = std::env::var("SHELL").ok();
        let created = stored.created_install_dir.as_deref().map(Path::new);
        match self::add_to_path(&home, &outcome.bin, created, login.as_deref(), shell.as_deref()) {
            Ok(setup) => Some(setup),
            Err(reason) => Some(PathSetup::Skipped { reason }),
        }
    } else {
        None
    };
    Ok(InstallResult {
        ante_bin: outcome.bin.to_string_lossy().into_owned(),
        version: outcome.version.to_string(),
        installed: outcome.installed,
        path_setup,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceResult {
    workspace_root: String,
}

#[tauri::command(async)]
pub fn onboarding_set_workspace(path: String) -> Result<WorkspaceResult, String> {
    let dir = data_dir()?;
    let home = home_dir()?;
    let workspace = prepare_workspace(&home, &path)?;
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(&dir);
    stored.workspace_root = Some(workspace.to_string_lossy().into_owned());
    save(&dir, &stored)?;
    Ok(WorkspaceResult { workspace_root: workspace.to_string_lossy().into_owned() })
}

#[tauri::command(async)]
pub fn onboarding_complete(mode: Mode) -> Result<OnboardingState, String> {
    let dir = data_dir()?;
    let detected = detect();
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(&dir);
    match mode {
        Mode::Installed => {
            let ok = stored.ante_bin.as_deref().is_some_and(|p| is_executable_file(Path::new(p)));
            if !ok {
                return Err("ante has not been installed yet".into());
            }
        }
        Mode::Existing => stored.ante_bin = detected.path.clone(),
        Mode::Skipped => {}
    }
    stored.mode = Some(mode);
    stored.completed_at = Some(crate::session_store::now_millis());
    if stored.existing_at_start.is_none() {
        stored.existing_at_start = Some(app_data_has_content(&dir) || detected.path.is_some());
    }
    save(&dir, &stored)?;
    Ok(state_at(&dir, this_target(), detected))
}

/// "Run onboarding again": reopens the first-run flow on the next start of
/// the window. Only `onboarding.json` is touched, and only to clear
/// `completedAt` and `mode`; the pinned engine path, workspace and everything
/// under `~/.ante` stay as they are. `existingAtStart` is set to false because
/// an existing user is routed straight past the flow, which would make the
/// reset a no-op.
fn reset_at(dir: &Path) -> Result<(), String> {
    let mut stored = load(dir);
    stored.completed_at = None;
    stored.mode = None;
    stored.existing_at_start = Some(false);
    save(dir, &stored)
}

#[tauri::command(async)]
pub fn onboarding_reset() -> Result<OnboardingState, String> {
    let dir = data_dir()?;
    let detected = detect();
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_at(&dir)?;
    Ok(state_at(&dir, this_target(), detected))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeStatus {
    pub available: bool,
    /// True when the Node comes from this app's resources, false for a system one.
    pub bundled: bool,
    pub path: Option<String>,
}

fn node_status_for(node: Option<PathBuf>, resources: Option<&Path>) -> NodeStatus {
    match node {
        Some(path) => NodeStatus {
            available: true,
            bundled: resources.is_some_and(|r| path.starts_with(r)),
            path: Some(path.to_string_lossy().into_owned()),
        },
        None => NodeStatus { available: false, bundled: false, path: None },
    }
}

/// Which Node the first-party plugins (Slides, Sheets) and Markets will run on.
/// Checks the file only; Node is not spawned.
#[tauri::command(async)]
pub fn onboarding_node_status() -> NodeStatus {
    node_status_for(crate::plugins::runtime_node(), resource_dir().as_deref())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovePathResult {
    removed: Vec<String>,
}

/// Undoes the PATH opt-in (marked profile lines and the `~/.local/bin` link).
#[tauri::command(async)]
pub fn onboarding_remove_path(dest: Option<String>) -> Result<RemovePathResult, String> {
    let home = home_dir()?;
    let dest = match dest.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(_) => install_dest(&home, dest.as_deref())?,
        None => load(&data_dir()?)
            .ante_bin
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".ante/bin/ante")),
    };
    Ok(RemovePathResult { removed: remove_path_setup(&home, &dest)? })
}

// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(label: &str) -> Tmp {
        let dir = std::env::temp_dir().join(format!("ante-onboarding-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Tmp(std::fs::canonicalize(&dir).unwrap())
    }
    fn v(s: &str) -> Version {
        Version::parse_token(s).unwrap()
    }

    /// A downloaded-and-extracted binary in `dir/ante`, as `stage_release` leaves it.
    fn make_staged(dir: &Path, body: &str, version: &str) -> Staged {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("ante"), body).unwrap();
        Staged { bin: dir.join("ante"), version: v(version), sha256: sha256_hex(body.as_bytes()) }
    }

    /// A gzip'd tar holding `entries` (name, bytes), like a release archive.
    fn tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, bytes) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, name, *bytes).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn manifest(version: &str, url: &str, sha: &str, size: u64) -> serde_json::Value {
        serde_json::json!({
            "version": version,
            "binary_name": "ante",
            "binaries": { "darwin-arm64": { "url": url, "sha256": sha, "size": size } },
        })
    }

    /// Fake `version_of`: reads "version=<x>" from the file's first line.
    fn fake_version(path: &Path) -> Option<Version> {
        let text = std::fs::read_to_string(path).ok()?;
        Version::parse_token(text.lines().next()?.strip_prefix("version=")?)
    }
    fn ok_verify(_: &Path) -> Result<(), String> {
        Ok(())
    }
    fn bad_verify(_: &Path) -> Result<(), String> {
        Err("wrong team".into())
    }
    fn install(staged: &Staged, dest: &Path) -> Result<InstallOutcome, String> {
        install_from(staged, dest, &Probes { verify: &ok_verify, version_of: &fake_version })
    }

    #[test]
    fn tauri_conf_identifier_matches() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], APP_IDENTIFIER);
    }

    #[test]
    fn version_parse_and_compare() {
        assert_eq!(Version::parse_output("ante 0.3.4\n"), Some(v("0.3.4")));
        assert_eq!(Version::parse_output("ante 0.3.4 (abc1234 2026-11-09)"), Some(v("0.3.4")));
        assert_eq!(Version::parse_output("ante v1.0"), Some(v("1.0.0")));
        assert_eq!(Version::parse_output("no version here"), None);
        assert_eq!(Version::parse_token("1.2.3.4"), None);
        assert_eq!(Version::parse_token("1"), None);
        assert_eq!(Version::parse_token("1.x.3"), None);
        assert!(v("0.3.10") > v("0.3.9"));
        assert!(v("0.10.0") > v("0.9.9"));
        assert!(v("1.0.0") > v("0.99.99"));
        assert!(v("0.3.4") == v("0.3.4+build7"));
        assert!(v("0.3.4-beta.1") < v("0.3.4"));
        assert!(v("0.3.4-beta.2") > v("0.3.4-beta.1"));
        assert!(v("0.3.4-beta.10") > v("0.3.4-beta.9"));
        assert!(v("0.3.4-alpha") < v("0.3.4-beta"));
        assert_eq!(v("0.3.4-rc.1").to_string(), "0.3.4-rc.1");
    }

    #[test]
    fn team_id_is_parsed_from_codesign_output() {
        let out = "Executable=/x/ante\nIdentifier=ai.antigma.ante\nTeamIdentifier=TZYFHM3WFF\nSealed Resources=none\n";
        assert_eq!(team_id_from_codesign(out), Some("TZYFHM3WFF"));
        assert_eq!(team_id_from_codesign("TeamIdentifier=not set\n"), Some("not set"));
        assert_eq!(team_id_from_codesign("Identifier=x\n"), None);
    }

    #[test]
    fn state_roundtrips_and_tolerates_junk() {
        let t = tmp("state");
        assert_eq!(load(&t.0), Stored::default());
        let state = Stored {
            schema: 0,
            completed_at: Some(1_700_000_000_000),
            mode: Some(Mode::Installed),
            ante_bin: Some("/h/.ante/bin/ante".into()),
            workspace_root: Some("/h/Ante".into()),
            installed_version: Some("0.3.4".into()),
            existing_at_start: Some(false),
            empty_at_first_start: true,
            created_install_dir: Some("/h/tools/ante".into()),
        };
        save(&t.0, &state).unwrap();
        let loaded = load(&t.0);
        assert_eq!(loaded, Stored { schema: SCHEMA, ..state });
        let raw: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(t.0.join(STATE_FILE)).unwrap()).unwrap();
        assert_eq!(raw["mode"], "installed");
        assert_eq!(raw["anteBin"], "/h/.ante/bin/ante");
        assert_eq!(raw["completedAt"], 1_700_000_000_000i64);
        // No temp files left behind.
        assert_eq!(std::fs::read_dir(&t.0).unwrap().count(), 1);
        std::fs::write(t.0.join(STATE_FILE), "{not json").unwrap();
        assert_eq!(load(&t.0), Stored::default());
        std::fs::write(t.0.join(STATE_FILE), r#"{"mode":"nonsense"}"#).unwrap();
        assert_eq!(load(&t.0), Stored::default());
        std::fs::write(t.0.join(STATE_FILE), r#"{"mode":"skipped","future":1}"#).unwrap();
        assert_eq!(load(&t.0).mode, Some(Mode::Skipped));
        // Files written by builds that bundled ante keep their recorded version.
        std::fs::write(t.0.join(STATE_FILE), r#"{"bundledVersion":"0.3.2"}"#).unwrap();
        assert_eq!(load(&t.0).installed_version.as_deref(), Some("0.3.2"));
    }

    #[test]
    fn pinned_bin_needs_an_executable() {
        let t = tmp("pin");
        assert_eq!(pinned_ante_bin_in(&t.0), None);
        let bin = t.0.join("ante");
        std::fs::write(&bin, "x").unwrap();
        let mut s = Stored { ante_bin: Some(bin.to_string_lossy().into_owned()), ..Default::default() };
        save(&t.0, &s).unwrap();
        #[cfg(unix)]
        {
            assert_eq!(pinned_ante_bin_in(&t.0), None); // not executable
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(pinned_ante_bin_in(&t.0), Some(bin.clone()));
        s.ante_bin = Some(t.0.join("gone").to_string_lossy().into_owned());
        save(&t.0, &s).unwrap();
        assert_eq!(pinned_ante_bin_in(&t.0), None);
    }

    #[test]
    fn existing_user_detection() {
        let t = tmp("existing");
        let missing = t.0.join("missing");
        assert!(!app_data_has_content(&missing));
        let data = t.0.join("data");
        std::fs::create_dir_all(&data).unwrap();
        assert!(!app_data_has_content(&data));
        // Launch-time files do not count.
        for name in [STATE_FILE, ".window-state.json", ".DS_Store", "schedule-owner.json", "menubar.json"] {
            std::fs::write(data.join(name), "{}").unwrap();
        }
        std::fs::create_dir_all(data.join("plugins/logs")).unwrap();
        std::fs::create_dir_all(data.join("backgrounds")).unwrap();
        std::fs::write(data.join("ante.db"), vec![0u8; 100 * 1024]).unwrap();
        std::fs::write(data.join("ante.db-wal"), vec![0u8; 4 * 1024 * 1024]).unwrap();
        assert!(!app_data_has_content(&data));
        // Real session leftovers do.
        std::fs::write(data.join("ante.db"), vec![0u8; 600 * 1024]).unwrap();
        assert!(app_data_has_content(&data));
        std::fs::write(data.join("ante.db"), vec![0u8; 1024]).unwrap();
        assert!(!app_data_has_content(&data));
        // Made at every start, and empty until a chat changes a file.
        std::fs::create_dir_all(data.join("checkpoints")).unwrap();
        std::fs::write(data.join("instance.lock"), "").unwrap();
        assert!(!app_data_has_content(&data));
        std::fs::create_dir_all(data.join("checkpoints/s1")).unwrap();
        assert!(app_data_has_content(&data));
    }

    #[test]
    fn a_new_user_is_asked_whatever_the_app_wrote_before_the_question() {
        let none = || Detected { path: None, version: None };
        let t = tmp("first-start");
        for (name, before) in [("missing", None), ("empty", Some(".DS_Store"))] {
            let data = t.0.join(name);
            if let Some(file) = before {
                std::fs::create_dir_all(&data).unwrap();
                std::fs::write(data.join(file), "").unwrap();
            }
            note_first_start(&data);
            // What this version writes, and what a later one may.
            crate::session_store::SessionStore::open(data.join("ante.db")).unwrap();
            std::fs::create_dir_all(data.join("checkpoints/s1")).unwrap();
            for file in ["instance.lock", "a-file-of-a-later-version.json"] {
                std::fs::write(data.join(file), "{}").unwrap();
            }
            // The app ended before the page asked, and starts again.
            note_first_start(&data);
            let state = state_at(&data, None, none());
            assert!(state.first_run && !state.is_existing_user, "{name}");
        }
        // Somebody who used the app before the setup existed.
        let used = t.0.join("used");
        std::fs::create_dir_all(used.join("sessions")).unwrap();
        note_first_start(&used);
        assert!(state_at(&used, None, none()).is_existing_user);
    }

    #[test]
    fn existing_user_is_frozen_at_first_state_read() {
        let t = tmp("frozen");
        let none = Detected { path: None, version: None };
        let found = Detected { path: Some("/x/ante".into()), version: Some("0.3.4".into()) };
        // Fresh user: nothing in app data, no ante.
        let s = state_at(&t.0, None, none.clone());
        assert!(s.first_run && !s.is_existing_user && s.mode.is_none());
        assert!(!s.install.supported);
        assert_eq!(load(&t.0).existing_at_start, Some(false));
        // ante shows up afterwards (our own install): still a fresh user.
        let s = state_at(&t.0, None, found.clone());
        assert!(!s.is_existing_user);
        assert_eq!(s.detected, found);
        // A different user whose machine already has ante.
        let t2 = tmp("frozen2");
        assert!(state_at(&t2.0, None, found).is_existing_user);
        // A different user with app data content only.
        let t3 = tmp("frozen3");
        std::fs::create_dir_all(t3.0.join("checkpoints/s1")).unwrap();
        assert!(state_at(&t3.0, None, none).is_existing_user);
    }

    #[test]
    fn install_is_offered_only_where_the_release_can_be_verified() {
        assert_eq!(release_target("macos", "aarch64"), Some("darwin-arm64"));
        assert_eq!(release_target("macos", "x86_64"), Some("darwin-x86_64"));
        assert_eq!(release_target("linux", "x86_64"), None);
        assert_eq!(release_target("windows", "x86_64"), None);
        let support = install_support(Some("darwin-arm64"));
        assert!(support.supported);
        assert_eq!(support.script_url, "https://ante.run/install.sh");
        assert!(!install_support(None).supported);
    }

    #[test]
    fn manifest_validation_accepts_only_official_release_archives() {
        let sha = "d25014411d877269e4f2fb7557f9d1a134b9efc1deacf153bd4a5d02fce42fe5";
        let url = "https://download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz";
        let release = validate_manifest(&manifest("v0.3.8", url, sha, 14_684_012), "darwin-arm64").unwrap();
        assert_eq!(release.version, v("0.3.8"));
        assert_eq!(release.url, url);
        assert_eq!((release.sha256.as_str(), release.size, release.target), (sha, 14_684_012, "darwin-arm64"));
        let refused = |m: serde_json::Value| validate_manifest(&m, "darwin-arm64").unwrap_err();
        assert!(refused(manifest("v0.3.8", url, sha, 1)).contains("bad size"));
        assert!(refused(manifest("v0.3.8", url, sha, MAX_ARCHIVE_BYTES + 1)).contains("bad size"));
        assert!(refused(manifest("v0.3.8", url, &sha.to_uppercase(), 2048)).contains("bad checksum"));
        assert!(refused(manifest("v0.3.8", url, "abc", 2048)).contains("bad checksum"));
        assert!(refused(manifest("0.3.8", url, sha, 2048)).contains("bad version"));
        assert!(refused(manifest("v0.3", url, sha, 2048)).contains("unexpected download location"));
        for bad in [
            "http://download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz",
            "https://evil.example/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz",
            "https://download.ante.run.evil.example/releases/v0.3.8/ante.tar.gz",
            "https://download.ante.run:8443/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz",
            "https://user@download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz",
            "https://download.ante.run/releases/v0.3.7/ante-v0.3.8-darwin-arm64.tar.gz",
            "https://download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz?x=1",
            "https://download.ante.run/releases/v0.3.8/other-v0.3.8.tar.gz",
            "https://download.ante.run/releases/v0.3.8/../../ante-v0.3.8.tar.gz",
            "not a url",
        ] {
            assert!(validate_manifest(&manifest("v0.3.8", bad, sha, 2048), "darwin-arm64").is_err(), "{bad}");
        }
        let mut wrong_name = manifest("v0.3.8", url, sha, 2048);
        wrong_name["binary_name"] = "other".into();
        assert!(refused(wrong_name).contains("not an ante manifest"));
        assert!(validate_manifest(&manifest("v0.3.8", url, sha, 2048), "darwin-x86_64").unwrap_err().contains("no build"));
    }

    #[test]
    fn extraction_takes_exactly_one_ante_file() {
        assert_eq!(extract_ante(&tar_gz(&[("ante", b"version=0.3.8\nbin")])).unwrap(), b"version=0.3.8\nbin");
        assert_eq!(extract_ante(&tar_gz(&[("./ante", b"x")])).unwrap(), b"x");
        for entries in [
            vec![("ante", &b"a"[..]), ("ante", &b"b"[..])],
            vec![("ante", &b"a"[..]), ("README", &b"b"[..])],
            vec![("bin/ante", &b"a"[..])],
            vec![("other", &b"a"[..])],
            vec![("ante", &b""[..])],
            vec![],
        ] {
            assert!(extract_ante(&tar_gz(&entries)).is_err(), "{entries:?}");
        }
        assert!(extract_ante(b"not gzip").is_err());
        // A symlink named ante is refused.
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Symlink);
        header.set_size(0);
        builder.append_link(&mut header, "ante", "/bin/sh").unwrap();
        let link = builder.into_inner().unwrap().finish().unwrap();
        assert!(extract_ante(&link).is_err());
    }

    #[test]
    fn staging_checks_the_published_size_and_hash() {
        let t = tmp("stage");
        let archive = tar_gz(&[("ante", b"version=0.3.8\nbin")]);
        let release = Release {
            version: v("0.3.8"),
            target: "darwin-arm64",
            url: "https://download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz".into(),
            sha256: sha256_hex(&archive),
            size: archive.len() as u64,
        };
        let staged = stage_release(&archive, &release, &t.0.join("work")).unwrap();
        assert_eq!(std::fs::read(&staged.bin).unwrap(), b"version=0.3.8\nbin");
        assert_eq!(staged.sha256, sha256_hex(b"version=0.3.8\nbin"));
        assert_eq!(staged.version, v("0.3.8"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&staged.bin).unwrap().permissions().mode() & 0o777, 0o755);
        }
        let mut tampered = archive.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(stage_release(&tampered, &release, &t.0.join("w2")).unwrap_err().contains("SHA-256"));
        assert!(stage_release(&archive[..archive.len() - 1], &release, &t.0.join("w3")).unwrap_err().contains("SHA-256"));
        assert!(!t.0.join("w2").exists() && !t.0.join("w3").exists());
    }

    #[test]
    fn install_into_empty_destination_is_atomic_and_executable() {
        let t = tmp("install");
        let staged = make_staged(&t.0.join("work"), "version=0.3.4\nbinary-bytes", "0.3.4");
        let dest = t.0.join("home/.ante/bin/ante");
        let out = install(&staged, &dest).unwrap();
        assert_eq!(out, InstallOutcome { bin: dest.clone(), version: v("0.3.4"), installed: true });
        assert_eq!(std::fs::read(&dest).unwrap(), std::fs::read(&staged.bin).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777, 0o755);
        }
        // Only the binary: no temp files left in the destination directory.
        let names: Vec<_> = std::fs::read_dir(dest.parent().unwrap()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("ante")]);
        // The staged file itself is untouched.
        assert_eq!(std::fs::read_to_string(&staged.bin).unwrap(), "version=0.3.4\nbinary-bytes");
    }

    #[test]
    fn install_never_downgrades_or_replaces_an_equal_version() {
        let t = tmp("nodowngrade");
        let staged = make_staged(&t.0.join("work"), "version=0.3.4\ndownloaded", "0.3.4");
        let dest = t.0.join("bin/ante");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        for existing in ["0.3.4", "0.3.5", "1.0.0", "0.3.4+local"] {
            std::fs::write(&dest, format!("version={existing}\nuser-owned")).unwrap();
            let out = install(&staged, &dest).unwrap();
            assert!(!out.installed, "{existing}");
            assert_eq!(out.version, v(existing));
            assert_eq!(std::fs::read_to_string(&dest).unwrap(), format!("version={existing}\nuser-owned"));
        }
        // A pre-release of the same version is older, so that one upgrades.
        std::fs::write(&dest, "version=0.3.4-beta.1\nold").unwrap();
        assert!(install(&staged, &dest).unwrap().installed);
        // Unknown existing version: leave it alone.
        std::fs::write(&dest, "not a version").unwrap();
        let err = install(&staged, &dest).unwrap_err();
        assert!(err.contains("could not read the version"), "{err}");
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "not a version");
    }

    #[cfg(unix)]
    #[test]
    fn a_binary_that_cannot_be_kept_is_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp("upgrade-unkept");
        let staged = make_staged(&t.0.join("work"), "version=0.4.0\nnew-bytes", "0.4.0");
        // With this version the name for the old one is too long for a file.
        let old = format!("version=0.3.4-{}\nold-bytes", "a".repeat(260));
        let dest = t.0.join("bin/ante");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, &old).unwrap();
        std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755)).unwrap();
        let error = install(&staged, &dest).err().unwrap();
        assert!(error.contains("could not be kept"), "{error}");
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), old);
        assert_eq!(std::fs::read_dir(t.0.join("bin")).unwrap().count(), 1);
    }

    #[test]
    fn upgrade_keeps_the_old_binary_and_never_writes_in_place() {
        let t = tmp("upgrade");
        let staged = make_staged(&t.0.join("work"), "version=0.4.0\nnew-bytes", "0.4.0");
        let dest = t.0.join("bin/ante");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, "version=0.3.4\nold-bytes").unwrap();
        // A "running" binary: an open handle on the old inode.
        let mut running = std::fs::File::open(&dest).unwrap();
        let out = install(&staged, &dest).unwrap();
        assert!(out.installed);
        assert_eq!(out.version, v("0.4.0"));
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "version=0.4.0\nnew-bytes");
        let mut old = String::new();
        running.read_to_string(&mut old).unwrap();
        assert_eq!(old, "version=0.3.4\nold-bytes");
        assert_eq!(std::fs::read_to_string(t.0.join("bin/ante.prev-0.3.4")).unwrap(), "version=0.3.4\nold-bytes");
    }

    #[test]
    fn install_fails_closed() {
        let t = tmp("closed");
        let work = t.0.join("work");
        let staged = make_staged(&work, "version=0.3.4\nx", "0.3.4");
        let dest = t.0.join("bin/ante");
        // Bad signature: nothing written, not even the directory.
        let err = install_from(&staged, &dest, &Probes { verify: &bad_verify, version_of: &fake_version }).unwrap_err();
        assert!(err.contains("wrong team"));
        assert!(!t.0.join("bin").exists());
        // Changed on disk after staging (hash mismatch).
        std::fs::write(&staged.bin, "version=0.3.4\ntampered").unwrap();
        let err = install(&staged, &dest).unwrap_err();
        assert!(err.contains("SHA-256"), "{err}");
        assert!(!t.0.join("bin").exists());
        // A binary that reports another version than the release, or none.
        let other = make_staged(&t.0.join("w2"), "version=0.3.3\nx", "0.3.4");
        assert!(install(&other, &dest).unwrap_err().contains("reports 0.3.3"));
        let silent = make_staged(&t.0.join("w3"), "no version\nx", "0.3.4");
        assert!(install(&silent, &dest).unwrap_err().contains("did not report"));
        assert!(!t.0.join("bin").exists());
        // A signature that fails only on the copy at the destination leaves no temp file.
        let staged = make_staged(&t.0.join("w4"), "version=0.3.4\nx", "0.3.4");
        let calls = std::cell::Cell::new(0);
        let verify = |_: &Path| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 { Err("copy invalid".to_string()) } else { Ok(()) }
        };
        let err = install_from(&staged, &dest, &Probes { verify: &verify, version_of: &fake_version }).unwrap_err();
        assert!(err.contains("copy invalid"));
        assert_eq!(std::fs::read_dir(t.0.join("bin")).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn install_leaves_symlinked_and_directory_destinations_alone() {
        let t = tmp("symlink");
        let staged = make_staged(&t.0.join("work"), "version=0.4.0\nx", "0.4.0");
        let real = t.0.join("elsewhere/ante");
        std::fs::create_dir_all(real.parent().unwrap()).unwrap();
        std::fs::write(&real, "version=0.1.0\nmine").unwrap();
        let dest = t.0.join("bin/ante");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real, &dest).unwrap();
        assert!(install(&staged, &dest).unwrap_err().contains("symlink"));
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "version=0.1.0\nmine");
        assert!(std::fs::symlink_metadata(&dest).unwrap().file_type().is_symlink());
        let dir_dest = t.0.join("bin/dir");
        std::fs::create_dir_all(&dir_dest).unwrap();
        assert!(install(&staged, &dir_dest).unwrap_err().contains("not a file"));
    }

    #[test]
    fn path_profile_line_is_marked_idempotent_and_removable() {
        let t = tmp("profile");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let dest = home.join(".ante/bin/ante");
        let zshrc = home.join(".zshrc");
        let original = "export FOO=1\nalias ll='ls -l'\n";
        std::fs::write(&zshrc, original).unwrap();

        let first = add_to_path(&home, &dest, None, Some("/usr/bin:/bin"), Some("/bin/zsh")).unwrap();
        assert_eq!(first, PathSetup::ShellProfile { file: zshrc.to_string_lossy().into_owned(), added: true });
        let after = std::fs::read_to_string(&zshrc).unwrap();
        assert!(after.starts_with(original));
        let added: Vec<_> = after[original.len()..].lines().collect();
        assert_eq!(added.len(), 1);
        assert!(added[0].starts_with("export PATH=\"$HOME/.ante/bin:$PATH\""), "{}", added[0]);
        assert!(added[0].contains(PATH_MARKER));

        // Second run is a no-op.
        let second = add_to_path(&home, &dest, None, Some("/usr/bin:/bin"), Some("/bin/zsh")).unwrap();
        assert_eq!(second, PathSetup::ShellProfile { file: zshrc.to_string_lossy().into_owned(), added: false });
        assert_eq!(std::fs::read_to_string(&zshrc).unwrap(), after);

        // Removal restores the file byte for byte and is itself idempotent.
        let removed = remove_path_setup(&home, &dest).unwrap();
        assert_eq!(removed, vec![zshrc.to_string_lossy().into_owned()]);
        assert_eq!(std::fs::read_to_string(&zshrc).unwrap(), original);
        assert!(remove_path_setup(&home, &dest).unwrap().is_empty());
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 1); // only .zshrc
    }

    #[test]
    fn path_setup_only_owns_the_exact_export_for_this_destination() {
        let t = tmp("profile-markers");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let dest = home.join(".ante/bin/ante");
        let rc = home.join(".zshrc");
        let original = include_str!("../../crates/desktop-compatibility/shell-profile.txt");
        std::fs::write(&rc, original).unwrap();
        let add = || add_to_path(&home, &dest, None, Some("/usr/bin"), Some("/bin/zsh")).unwrap();
        assert!(matches!(add(), PathSetup::ShellProfile { added: true, .. }));
        remove_path_setup(&home, &dest).unwrap();
        assert_eq!(std::fs::read_to_string(&rc).unwrap(), original);
        for suffix in ["ante-desktop:path", crate::desktop_compatibility::SHELL_MARKER, crate::desktop_compatibility::SHELL_UNDO_MARKER] {
            std::fs::write(&rc, format!("{original}export PATH=\"$HOME/.ante/bin:$PATH\" # {suffix}\n")).unwrap();
            assert!(matches!(add(), PathSetup::ShellProfile { added: false, .. }));
            remove_path_setup(&home, &dest).unwrap();
            assert_eq!(std::fs::read_to_string(&rc).unwrap(), original);
        }
    }

    #[test]
    fn path_profile_handles_missing_files_missing_newlines_and_bash() {
        let t = tmp("profile2");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let dest = home.join(".ante/bin/ante");
        // Bash, no existing profile.
        let r = add_to_path(&home, &dest, None, None, Some("/bin/bash")).unwrap();
        let bash = home.join(".bash_profile");
        assert_eq!(r, PathSetup::ShellProfile { file: bash.to_string_lossy().into_owned(), added: true });
        assert!(!home.join(".zshrc").exists());
        assert!(remove_path_setup(&home, &dest).unwrap().len() == 1);
        assert_eq!(std::fs::read_to_string(&bash).unwrap(), "");
        // zsh profile without a trailing newline gains exactly one separator.
        std::fs::write(home.join(".zshrc"), "export A=1").unwrap();
        add_to_path(&home, &dest, None, None, None).unwrap();
        let text = std::fs::read_to_string(home.join(".zshrc")).unwrap();
        assert!(text.starts_with("export A=1\nexport PATH="));
        assert_eq!(text.matches(PATH_MARKER).count(), 1);
        // Destination elsewhere (absolute) and unsafe characters.
        assert!(path_export(&home, Path::new("/opt/ante tools/bin")).unwrap().contains("\"/opt/ante tools/bin:$PATH\""));
        assert!(path_export(&home, Path::new("/opt/a\"b")).is_err());
        assert!(path_export(&home, Path::new("/opt/$(x)")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn path_prefers_a_local_bin_symlink_and_removes_only_its_own() {
        let t = tmp("symlinkpath");
        let home = t.0.join("home");
        let local = home.join(".local/bin");
        std::fs::create_dir_all(&local).unwrap();
        let dest = home.join(".ante/bin/ante");
        let login = format!("/usr/bin:{}", local.display());
        let r = add_to_path(&home, &dest, None, Some(&login), Some("/bin/zsh")).unwrap();
        let link = local.join("ante");
        assert_eq!(r, PathSetup::Symlink { link: link.to_string_lossy().into_owned() });
        assert_eq!(std::fs::read_link(&link).unwrap(), dest);
        assert!(!home.join(".zshrc").exists());
        // Idempotent.
        assert_eq!(add_to_path(&home, &dest, None, Some(&login), None).unwrap(), r);
        // Install dir already on PATH: nothing to do.
        let on_path = format!("{}:/usr/bin", dest.parent().unwrap().display());
        assert_eq!(add_to_path(&home, &dest, None, Some(&on_path), None).unwrap(), PathSetup::AlreadyOnPath);
        // ~/.local/bin not on the login PATH falls back to the profile.
        assert!(matches!(
            add_to_path(&home, &dest, None, Some("/usr/bin"), Some("/bin/zsh")).unwrap(),
            PathSetup::ShellProfile { added: true, .. }
        ));
        let removed = remove_path_setup(&home, &dest).unwrap();
        assert_eq!(removed.len(), 2);
        assert!(std::fs::symlink_metadata(&link).is_err());
        // A different file at the link location is never touched.
        std::fs::write(&link, "someone else's ante").unwrap();
        assert!(matches!(add_to_path(&home, &dest, None, Some(&login), None).unwrap(), PathSetup::Skipped { .. }));
        assert!(remove_path_setup(&home, &dest).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "someone else's ante");
    }

    #[cfg(unix)]
    #[test]
    fn profile_removal_writes_through_a_symlinked_dotfile() {
        let t = tmp("dotlink");
        let home = t.0.join("home");
        let dots = t.0.join("dotfiles");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&dots).unwrap();
        std::fs::write(dots.join("zshrc"), "export A=1\n").unwrap();
        std::os::unix::fs::symlink(dots.join("zshrc"), home.join(".zshrc")).unwrap();
        let dest = home.join(".ante/bin/ante");
        add_to_path(&home, &dest, None, None, None).unwrap();
        assert!(std::fs::read_to_string(dots.join("zshrc")).unwrap().contains(PATH_MARKER));
        remove_path_setup(&home, &dest).unwrap();
        assert!(std::fs::symlink_metadata(home.join(".zshrc")).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(dots.join("zshrc")).unwrap(), "export A=1\n");
    }

    #[test]
    fn profile_choice_follows_bash_login_order_and_never_shadows_profile() {
        let t = tmp("bashorder");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let dest = home.join(".ante/bin/ante");
        let bash = Some("/bin/bash");
        // Only ~/.profile exists: bash would ignore it if we created .bash_profile.
        std::fs::write(home.join(".profile"), "export P=1\n").unwrap();
        let r = add_to_path(&home, &dest, None, None, bash).unwrap();
        assert_eq!(r, PathSetup::ShellProfile { file: home.join(".profile").to_string_lossy().into_owned(), added: true });
        assert!(!home.join(".bash_profile").exists());
        // A later run is a no-op even if .bash_login appears afterwards.
        std::fs::write(home.join(".bash_login"), "").unwrap();
        assert!(matches!(add_to_path(&home, &dest, None, None, bash).unwrap(), PathSetup::ShellProfile { added: false, .. }));
        assert_eq!(std::fs::read_to_string(home.join(".bash_login")).unwrap(), "");
        // Removal finds the marker in any candidate.
        let removed = remove_path_setup(&home, &dest).unwrap();
        assert_eq!(removed, vec![home.join(".profile").to_string_lossy().into_owned()]);
        assert_eq!(std::fs::read_to_string(home.join(".profile")).unwrap(), "export P=1\n");
        // .bash_login beats .profile when .bash_profile is missing.
        let r = add_to_path(&home, &dest, None, None, bash).unwrap();
        assert_eq!(r, PathSetup::ShellProfile { file: home.join(".bash_login").to_string_lossy().into_owned(), added: true });
        // .bash_profile wins over both.
        remove_path_setup(&home, &dest).unwrap();
        std::fs::write(home.join(".bash_profile"), "").unwrap();
        let r = add_to_path(&home, &dest, None, None, bash).unwrap();
        assert_eq!(r, PathSetup::ShellProfile { file: home.join(".bash_profile").to_string_lossy().into_owned(), added: true });
    }

    #[cfg(unix)]
    #[test]
    fn path_is_refused_for_untrusted_folders() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp("trust");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        // Outside $HOME.
        let outside = t.0.join("elsewhere/bin/ante");
        let e = add_to_path(&home, &outside, None, None, Some("/bin/zsh")).unwrap_err();
        assert!(e.contains("outside your home"), "{e}");
        // Group/world-writable folder inside $HOME.
        let bin = home.join("shared/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o775)).unwrap();
        let e = add_to_path(&home, &bin.join("ante"), Some(&bin), None, Some("/bin/zsh")).unwrap_err();
        assert!(e.contains("writable by other users"), "{e}");
        assert!(!home.join(".zshrc").exists());
        // A writable PARENT is just as bad.
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(home.join("shared"), std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(add_to_path(&home, &bin.join("ante"), Some(&bin), None, Some("/bin/zsh")).is_err());
        std::fs::set_permissions(home.join("shared"), std::fs::Permissions::from_mode(0o755)).unwrap();
        // A symlink inside $HOME that leaves it.
        std::os::unix::fs::symlink(t.0.join("elsewhere"), home.join("link")).unwrap();
        std::fs::create_dir_all(t.0.join("elsewhere/bin")).unwrap();
        assert!(add_to_path(&home, &home.join("link/bin/ante"), Some(&home.join("link/bin")), None, Some("/bin/zsh")).is_err());
        // The trusted case still works.
        assert!(add_to_path(&home, &bin.join("ante"), Some(&bin), None, Some("/bin/zsh")).is_ok());
    }

    #[test]
    fn path_is_only_offered_for_the_default_or_an_app_created_folder() {
        let t = tmp("eligible");
        let home = t.0.join("home");
        let downloads = home.join("Downloads");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::write(downloads.join("installer.pkg"), "x").unwrap();
        std::fs::write(downloads.join("ante"), "bin").unwrap();
        // A pre-existing folder (e.g. ~/Downloads) is refused and nothing is written.
        let e = add_to_path(&home, &downloads.join("ante"), None, None, Some("/bin/zsh")).unwrap_err();
        assert!(e.contains("only ~/.ante/bin"), "{e}");
        assert!(!home.join(".zshrc").exists());
        // Even if it were recorded as created, foreign files disqualify it.
        assert!(add_to_path(&home, &downloads.join("ante"), Some(&downloads), None, Some("/bin/zsh")).is_err());
        // The ~/.local/bin symlink route is refused too.
        let local = home.join(".local/bin");
        std::fs::create_dir_all(&local).unwrap();
        let login = local.display().to_string();
        assert!(add_to_path(&home, &downloads.join("ante"), None, Some(&login), None).is_err());
        assert!(!local.join("ante").exists());
        // A folder the app created holding only ante (and a kept previous copy) is fine.
        let fresh = home.join("tools/ante");
        std::fs::create_dir_all(&fresh).unwrap();
        std::fs::write(fresh.join("ante"), "bin").unwrap();
        std::fs::write(fresh.join("ante.prev-0.1.0"), "old").unwrap();
        assert!(add_to_path(&home, &fresh.join("ante"), Some(&fresh), None, Some("/bin/zsh")).is_ok());
        // ...but not when it was not the app's own folder.
        let t2 = tmp("eligible2");
        let home2 = t2.0.join("home");
        let other = home2.join("tools/ante");
        std::fs::create_dir_all(&other).unwrap();
        assert!(add_to_path(&home2, &other.join("ante"), None, None, Some("/bin/zsh")).is_err());
        // The default folder needs no record.
        assert!(add_to_path(&home2, &home2.join(".ante/bin/ante"), None, None, Some("/bin/zsh")).is_ok());
    }

    #[test]
    fn completed_users_are_not_probed_for_ante() {
        let mut stored = Stored::default();
        let probe = || Detected { path: Some("/probed".into()), version: Some("9.9.9".into()) };
        assert_eq!(detected_for(&stored, probe).path.as_deref(), Some("/probed"));
        stored.completed_at = Some(1);
        stored.ante_bin = Some("/stored/ante".into());
        let d = detected_for(&stored, || panic!("must not spawn ante for a completed user"));
        assert_eq!(d, Detected { path: Some("/stored/ante".into()), version: None });
        stored.ante_bin = None;
        assert_eq!(detected_for(&stored, || panic!("no spawn")), Detected { path: None, version: None });
    }

    #[test]
    fn reset_reopens_onboarding_and_touches_only_the_state_file() {
        let t = tmp("reset");
        let none = Detected { path: None, version: None };
        // A completed existing user with a pinned engine and a workspace.
        let done = Stored {
            schema: SCHEMA,
            completed_at: Some(1_700_000_000_000),
            mode: Some(Mode::Installed),
            ante_bin: Some("/h/.ante/bin/ante".into()),
            workspace_root: Some("/h/Ante".into()),
            installed_version: Some("0.3.4".into()),
            existing_at_start: Some(true),
            empty_at_first_start: false,
            created_install_dir: None,
        };
        save(&t.0, &done).unwrap();
        // Neighbouring app data (and a lookalike) must survive byte for byte.
        std::fs::create_dir_all(t.0.join("checkpoints")).unwrap();
        std::fs::write(t.0.join("checkpoints/a"), "keep").unwrap();
        std::fs::write(t.0.join("ante.db"), "db").unwrap();
        std::fs::write(t.0.join("onboarding.json.bak"), "bak").unwrap();
        let before = |p: &str| std::fs::read(t.0.join(p)).unwrap();
        let (a, d, b) = (before("checkpoints/a"), before("ante.db"), before("onboarding.json.bak"));

        assert!(!state_at(&t.0, None, none.clone()).first_run);
        reset_at(&t.0).unwrap();

        let s = state_at(&t.0, None, none.clone());
        assert!(s.first_run, "completion is cleared");
        assert!(!s.is_existing_user, "the flow must be shown, not skipped");
        assert_eq!(s.mode, None);
        // Engine pin, workspace and version survive so the flow starts from them.
        assert_eq!(s.ante_bin.as_deref(), Some("/h/.ante/bin/ante"));
        assert_eq!(s.workspace_root.as_deref(), Some("/h/Ante"));
        assert_eq!(s.installed_version.as_deref(), Some("0.3.4"));

        assert_eq!(before("checkpoints/a"), a);
        assert_eq!(before("ante.db"), d);
        assert_eq!(before("onboarding.json.bak"), b);
        let mut names: Vec<String> = std::fs::read_dir(&t.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["ante.db", "checkpoints", "onboarding.json", "onboarding.json.bak"]);

        // Resetting twice, or on a fresh directory, is harmless.
        reset_at(&t.0).unwrap();
        let fresh = tmp("reset-fresh");
        reset_at(&fresh.0).unwrap();
        assert!(state_at(&fresh.0, None, none).first_run);
    }

    #[test]
    fn node_status_reports_bundled_system_and_missing() {
        let res = PathBuf::from("/App/Contents/Resources");
        let bundled = node_status_for(Some(res.join("node/bin/node")), Some(&res));
        assert!(bundled.available && bundled.bundled);
        let system = node_status_for(Some(PathBuf::from("/opt/homebrew/bin/node")), Some(&res));
        assert!(system.available && !system.bundled);
        assert_eq!(system.path.as_deref(), Some("/opt/homebrew/bin/node"));
        assert!(!node_status_for(Some(PathBuf::from("/usr/bin/node")), None).bundled);
        assert_eq!(
            node_status_for(None, Some(&res)),
            NodeStatus { available: false, bundled: false, path: None }
        );
    }

    #[test]
    fn simulate_fresh_is_opt_in_and_debug_only() {
        use std::ffi::OsStr;
        assert!(simulate_fresh_from(Some(OsStr::new("1")), true));
        assert!(!simulate_fresh_from(Some(OsStr::new("1")), false), "release builds ignore it");
        assert!(!simulate_fresh_from(None, true));
        assert!(!simulate_fresh_from(Some(OsStr::new("")), true));
        assert!(!simulate_fresh_from(Some(OsStr::new("0")), true));
        // Simulated installs resolve inside the redirected data dir, never ~/.ante.
        let sim_home = Path::new("/data/sim-home");
        assert_eq!(
            install_dest(sim_home, None).unwrap(),
            PathBuf::from("/data/sim-home/.ante/bin/ante")
        );
    }

    #[test]
    fn a_fresh_data_dir_gets_only_onboarding_json() {
        // What `scripts/fresh-user-check.mjs` relies on: pointing
        // ANTE_DESKTOP_DATA_DIR at an empty folder is a first run for a new
        // user, and reading the state writes nothing outside that folder.
        // (The env override itself is not set here: it is process-wide and
        // the plugin tests read the resource override in parallel.)
        let t = tmp("fresh");
        let s = state_at(&t.0, None, Detected { path: None, version: None });
        assert!(s.first_run && !s.is_existing_user && !s.install.supported);
        let names: Vec<_> = std::fs::read_dir(&t.0).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, [std::ffi::OsString::from(STATE_FILE)]);
    }

    #[cfg(unix)]
    #[test]
    fn workspace_symlinks_cannot_escape_home() {
        let t = tmp("wslink");
        let home = t.0.join("home");
        let outside = t.0.join("outside");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, home.join("escape")).unwrap();
        assert!(prepare_workspace(&home, "~/escape").is_err());
        assert!(prepare_workspace(&home, "~/escape/sub").is_err());
        assert!(!outside.join("sub").exists());
        // A link that stays inside $HOME resolves to its target.
        std::fs::create_dir_all(home.join("real")).unwrap();
        std::os::unix::fs::symlink(home.join("real"), home.join("alias")).unwrap();
        assert_eq!(prepare_workspace(&home, "~/alias").unwrap(), home.join("real"));
        // A link back to $HOME itself is refused.
        std::os::unix::fs::symlink(&home, home.join("self")).unwrap();
        assert!(prepare_workspace(&home, "~/self").is_err());
    }

    #[test]
    fn anchored_requirement_is_one_argument_pinned_to_apple_and_team() {
        let arg = anchored_requirement_arg();
        assert_eq!(
            arg,
            "-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] \
             and certificate leaf[subject.OU] = \"TZYFHM3WFF\""
        );
        assert!(arg.contains("and certificate leaf[subject.OU]"), "no doubled spaces or missing joins: {arg}");
        assert!(!arg.contains("  "), "{arg}");
    }

    #[test]
    fn workspace_validation() {
        let t = tmp("workspace");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let ws = prepare_workspace(&home, "~/Ante").unwrap();
        assert_eq!(ws, home.join("Ante"));
        assert!(ws.is_dir());
        assert_eq!(prepare_workspace(&home, &format!("{}/Work/ante", home.display())).unwrap(), home.join("Work/ante"));
        // Idempotent for an existing folder.
        assert_eq!(prepare_workspace(&home, "~/Ante").unwrap(), ws);
        for bad in ["", "  ", "relative/dir", "~", "/", "~/../x", "~/a/../b"] {
            assert!(prepare_workspace(&home, bad).is_err(), "{bad:?}");
        }
        assert!(prepare_workspace(&home, t.0.to_str().unwrap()).is_err()); // ancestor of home
        std::fs::write(home.join("afile"), "x").unwrap();
        assert!(prepare_workspace(&home, "~/afile").is_err());
        assert_eq!(expand_home("~/x", &home), home.join("x"));
        assert_eq!(expand_home("~x", &home), PathBuf::from("~x"));
    }

    /// The whole chain against the live `download.ante.run` (manifest, archive,
    /// hash, extraction, real codesign and `--version`), installing into a temp
    /// dir, never the real home. Network: opt in with
    /// `ANTE_DESKTOP_RELEASE_TEST=1 cargo test official_release`.
    #[cfg(target_os = "macos")]
    #[test]
    fn official_release_installs_with_real_verification() {
        if std::env::var_os("ANTE_DESKTOP_RELEASE_TEST").is_none_or(|v| v != "1") {
            return;
        }
        let release = fetch_release().unwrap();
        let archive = download(&release.url, release.size, ARCHIVE_TIMEOUT).unwrap();
        let t = tmp("real");
        let staged = stage_release(&archive, &release, &t.0.join("work")).unwrap();
        let probes = Probes { verify: &verify_codesign, version_of: &probe_version };
        let dest = t.0.join("bin/ante");
        let out = install_from(&staged, &dest, &probes).unwrap();
        assert!(out.installed);
        assert_eq!(probe_version(&dest), Some(release.version.clone()));
        // Second run: equal version, nothing replaced.
        assert!(!install_from(&staged, &dest, &probes).unwrap().installed);
        // A tampered binary fails its signature check before anything is written.
        let mut bytes = std::fs::read(&staged.bin).unwrap();
        let mid = bytes.len() / 2;
        bytes[mid] ^= 0xff;
        let bad = t.0.join("bad");
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::write(bad.join("ante"), &bytes).unwrap();
        let tampered = Staged { bin: bad.join("ante"), version: release.version.clone(), sha256: sha256_hex(&bytes) };
        let dest2 = t.0.join("bin2/ante");
        assert!(install_from(&tampered, &dest2, &probes).is_err());
        assert!(!dest2.exists());
        // Wrong Team ID is refused: the system's own signed binary is not Antigma's.
        assert!(verify_codesign(Path::new("/bin/ls")).is_err());
    }

    #[test]
    fn install_dest_is_a_folder() {
        let home = Path::new("/h");
        assert_eq!(install_dest(home, None).unwrap(), PathBuf::from("/h/.ante/bin/ante"));
        assert_eq!(install_dest(home, Some("")).unwrap(), PathBuf::from("/h/.ante/bin/ante"));
        assert_eq!(install_dest(home, Some("/h/tools/")).unwrap(), PathBuf::from("/h/tools/ante"));
        assert_eq!(install_dest(home, Some("~/bin")).unwrap(), PathBuf::from("/h/bin/ante"));
        assert!(install_dest(home, Some("rel/bin")).is_err());
        assert!(install_dest(home, Some("/h/../x")).is_err());
    }

    #[test]
    fn app_data_dir_matches_tauri_layout() {
        #[cfg(target_os = "macos")]
        assert_eq!(
            app_data_dir_for("/Users/u"),
            Some(PathBuf::from("/Users/u/Library/Application Support/xyz.roguelitelabs.ante-desktop"))
        );
    }
}
