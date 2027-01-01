//! Sandboxes: machines the app can create on a provider, then connect as remote machines
//! (docs/ante/SANDBOXES.md). The first provider is exe.dev. A sandbox becomes a workspace through the
//! existing SSH setup (`remote_ssh_begin` with its SSH destination), so everything after creation (host
//! install, tunnel, sessions, terminals, ports) is the remote-machines code, unchanged.
//!
//! exe.dev's API is its SSH command line. The app runs those commands either as `ssh exe.dev <command>`
//! with the owner's own SSH key and a pinned exe.dev host key, or, when the owner saved an exe.dev API
//! token, as `POST https://exe.dev/exec` with that token. The token stays in a 0600 file in the app data
//! directory and never reaches the renderer.
//!
//! Safety rules: every name, tag and size is validated to plain characters before it becomes part of a
//! command. Inventory alone never authorizes setup or teardown.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Inventory filter for scoped tokens, not an ownership claim.
pub const MANAGED_TAG: &str = "ante-desktop";
const EXE_EXEC: &str = "https://exe.dev/exec";
const TOKEN_FILE: &str = "exe-token";
/// `new` may take minutes on exe.dev's side; everything else answers within 30 s.
const CREATE_TIMEOUT: Duration = Duration::from_secs(600);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sandbox {
    pub provider: &'static str,
    pub name: String,
    pub status: String,
    /// What to pass to `remote_ssh_begin` as the target. May carry a user (`vm+name@vm.exe.xyz`).
    pub ssh_target: String,
    pub https_url: Option<String>,
    pub region: Option<String>,
    pub tags: Vec<String>,
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub provider: &'static str,
    /// "token" when an exe.dev API token is saved, otherwise "ssh" (the owner's `ssh exe.dev`).
    pub auth: &'static str,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOptions {
    pub name: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub cpu: Option<u8>,
    pub memory_gb: Option<u16>,
    pub disk_gb: Option<u16>,
}

/// A VM name or tag: lowercase letters, digits and inner hyphens, at most 63 characters. Nothing that a
/// shell or exe.dev's own parser could read as a flag, a separator or a quote.
fn valid_word(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && *bytes.last().unwrap() != b'-'
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn word(value: &str, what: &str) -> Result<String, String> {
    let value = value.trim();
    if valid_word(value) {
        Ok(value.into())
    } else {
        Err(format!(
            "A {what} uses lowercase letters, digits and hyphens, starts with a letter and is at most 63 characters."
        ))
    }
}

/// The exe.dev command for `new`, as separate words. Always JSON, always tagged, never emails the owner.
fn create_args(options: &CreateOptions) -> Result<Vec<String>, String> {
    let mut args = vec!["new".to_string(), "--json".into(), "--no-email".into()];
    if let Some(name) = options.name.as_deref().filter(|n| !n.trim().is_empty()) {
        args.push(format!("--name={}", word(name, "VM name")?));
    }
    let mut tags = vec![MANAGED_TAG.to_string()];
    for tag in &options.tags {
        let tag = word(tag, "tag")?;
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    if tags.len() > 8 {
        return Err("Use at most six extra tags.".into());
    }
    args.push(format!("--tag={}", tags.join(",")));
    if let Some(cpu) = options.cpu {
        if !(1..=32).contains(&cpu) {
            return Err("CPUs must be between 1 and 32.".into());
        }
        args.push(format!("--cpu={cpu}"));
    }
    if let Some(memory) = options.memory_gb {
        if !(1..=256).contains(&memory) {
            return Err("Memory must be between 1 and 256 GB.".into());
        }
        args.push(format!("--memory={memory}GB"));
    }
    if let Some(disk) = options.disk_gb {
        if !(10..=2000).contains(&disk) {
            return Err("Disk must be between 10 and 2000 GB.".into());
        }
        args.push(format!("--disk={disk}GB"));
    }
    Ok(args)
}

fn string(record: &Value, key: &str) -> Option<String> {
    record
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// One VM record from `ls --json` or `new --json`. Records without a usable name or SSH destination are
/// dropped rather than shown with a guessed address.
fn parse_vm(record: &Value) -> Option<Sandbox> {
    let name = string(record, "vm_name").filter(|n| valid_word(n))?;
    let ssh_target = string(record, "ssh_dest")
        .or_else(|| string(record, "ssh_host"))
        .filter(|t| crate::remote_ssh::validate_target(t, None).is_ok())?;
    let tags: Vec<String> = record
        .get("tags")
        .and_then(Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(|t| t.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Some(Sandbox {
        provider: "exe",
        status: string(record, "status").unwrap_or_else(|| "running".into()),
        https_url: string(record, "https_url").filter(|u| u.starts_with("https://")),
        region: string(record, "region"),
        created_at: string(record, "created_at"),
        receipt: None,
        tags,
        ssh_target,
        name,
    })
}

/// exe.dev reports refusals as `{"error": "..."}`, sometimes with a success status.
fn exe_error(body: &Value) -> Option<String> {
    let error = body.get("error")?.as_str()?.trim();
    Some(if error.contains("not allowed by token permissions") {
        "The saved exe.dev token does not allow this command. Create one with new and ls, or remove it to use ssh exe.dev.".into()
    } else {
        format!("exe.dev: {}", error.chars().take(300).collect::<String>())
    })
}

fn parse_body(text: &str) -> Result<Value, String> {
    let trimmed = text.trim();
    if trimmed.starts_with("Please complete registration") {
        return Err(
            "This SSH key has no exe.dev account yet. Run ssh exe.dev in Terminal once to sign up."
                .into(),
        );
    }
    let value: Value = serde_json::from_str(trimmed).map_err(|_| {
        let first = trimmed
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(200)
            .collect::<String>();
        if first.is_empty() {
            "exe.dev returned nothing".to_string()
        } else {
            format!("exe.dev: {first}")
        }
    })?;
    match exe_error(&value) {
        Some(error) => Err(error),
        None => Ok(value),
    }
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn read_token(app: &AppHandle) -> Result<Option<String>, String> {
    match std::fs::read_to_string(data_dir(app)?.join(TOKEN_FILE)) {
        Ok(raw) => Ok(Some(raw.trim().to_string()).filter(|t| !t.is_empty())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn write_private(path: &std::path::Path, contents: &str) -> Result<(), String> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    file.write_all(contents.as_bytes())
        .map_err(|e| e.to_string())
}

fn run_https(token: &str, args: &[String], timeout: Duration) -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(timeout)
        .redirects(0)
        .build();
    let response = agent
        .post(EXE_EXEC)
        .set("Authorization", &format!("Bearer {token}"))
        .send_string(&args.join(" "));
    let body = match response {
        Ok(response) => response.into_string(),
        Err(ureq::Error::Status(401, _)) => {
            return Err("exe.dev refused the saved token. Save a new one or remove it.".into())
        }
        Err(ureq::Error::Status(429, _)) => {
            return Err("exe.dev is rate limiting this key. Try again in a minute.".into())
        }
        Err(ureq::Error::Status(_, response)) => response.into_string(),
        Err(_) => return Err("Could not reach exe.dev".into()),
    }
    .map_err(|_| "exe.dev returned an unreadable response".to_string())?;
    parse_body(&body)
}

fn run_ssh(args: &[String], timeout: Duration) -> Result<Value, String> {
    let target = crate::remote_ssh::SshTarget {
        target: "exe.dev".into(),
        port: None,
        remote_port: 0,
    };
    // `command` pins exe.dev's published host key for this target.
    let mut command = crate::remote_ssh::command(&target, false);
    command
        .args(["--", "exe.dev"])
        .args(args)
        .stdin(std::process::Stdio::null());
    crate::disclaim::apply(&mut command);
    let child = command
        .spawn()
        .map_err(|_| "Could not start ssh. Install the OpenSSH client.".to_string())?;
    let (sender, receiver) = std::sync::mpsc::channel();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    let output = match receiver.recv_timeout(timeout) {
        Ok(output) => output.map_err(|e| e.to_string())?,
        Err(_) => {
            #[cfg(unix)]
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
            let _ = pid;
            return Err("exe.dev did not answer in time".into());
        }
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    if !stdout.trim().is_empty() {
        return parse_body(&stdout);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if stderr.contains("Permission denied") {
        return Err("exe.dev did not accept your SSH keys. Check that ssh exe.dev works in Terminal, or save an exe.dev API token.".into());
    }
    if stderr.contains("Host key verification failed")
        || stderr.contains("REMOTE HOST IDENTIFICATION")
    {
        return Err(
            "exe.dev's host key did not match the published one, so the app stopped.".into(),
        );
    }
    parse_body(&stderr)
}

#[tauri::command]
pub fn sandbox_status(app: AppHandle) -> Result<Vec<ProviderStatus>, String> {
    crate::remote_gate::require(&app)?;
    Ok(vec![ProviderStatus {
        provider: "exe",
        auth: if read_token(&app)?.is_some() {
            "token"
        } else {
            "ssh"
        },
    }])
}

/// Saves an exe.dev API token (`ssh exe.dev ssh-key generate-api-key --cmds=new,ls`), or removes it when
/// `token` is empty, which switches back to `ssh exe.dev`.
#[tauri::command(async)]
pub fn sandbox_set_exe_token(app: AppHandle, token: String) -> Result<Vec<ProviderStatus>, String> {
    crate::remote_gate::require(&app)?;
    let path = data_dir(&app)?.join(TOKEN_FILE);
    let token = token.trim();
    if token.is_empty() {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    } else {
        if token.len() > 4096 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("That does not look like an exe.dev token.".into());
        }
        // Check it before keeping it.
        run_https(token, &["ls".into(), "--json".into()], COMMAND_TIMEOUT)?;
        write_private(&path, token)?;
    }
    sandbox_status(app)
}

// exe.dev reuses names and shares a host key across VMs. A receipt is valid for one
// setup and one project upload in this process. Never reconstruct it from inventory.
struct Creation {
    vm: Sandbox,
    account: [u8; 32],
    issued: Instant,
}

static PENDING: LazyLock<Mutex<HashMap<String, Creation>>> = LazyLock::new(Default::default);
static UPLOADS: LazyLock<Mutex<HashMap<String, Creation>>> = LazyLock::new(Default::default);
const UNVERIFIED: &str =
    "Cannot verify this new sandbox. Check exe.dev for VMs that may still be billing.";

fn account(token: Option<&str>) -> Result<[u8; 32], String> {
    // SSH is required for bootstrap even when a scoped API token handles creation.
    // Compare the entire SSH account description without storing its contents.
    let identity = run_ssh(&["whoami".into(), "--json".into()], COMMAND_TIMEOUT)?;
    if !identity.as_object().is_some_and(|o| !o.is_empty()) {
        return Err(UNVERIFIED.into());
    }
    Ok(Sha256::new()
        .chain_update(identity.to_string())
        .chain_update([0])
        .chain_update(token.unwrap_or_default())
        .finalize()
        .into())
}

impl Creation {
    fn matches(&self, account: &[u8; 32], listed: &Value) -> bool {
        let Some(vms) = listed.get("vms").and_then(Value::as_array) else {
            return false;
        };
        let mut candidates = vms.iter().filter(|row| {
            string(row, "vm_name").as_ref() == Some(&self.vm.name)
                || string(row, "ssh_dest")
                    .or_else(|| string(row, "ssh_host"))
                    .as_ref()
                    == Some(&self.vm.ssh_target)
        });
        let Some(mut vm) = candidates
            .next()
            .filter(|row| row["status"] == "running")
            .and_then(parse_vm)
        else {
            return false;
        };
        vm.tags.sort();
        self.account == *account
            && candidates.next().is_none()
            && vm.name == self.vm.name
            && vm.ssh_target == self.vm.ssh_target
            && vm.created_at == self.vm.created_at
            && vm.tags == self.vm.tags
    }

    fn verify(&self, app: &AppHandle) -> Result<(), String> {
        let token = read_token(app)?;
        let current = account(token.as_deref())?;
        let args = ["ls".into(), "--json".into()];
        if let Some(token) = token {
            if !self.matches(&current, &run_https(&token, &args, COMMAND_TIMEOUT)?) {
                return Err(UNVERIFIED.into());
            }
        }
        if !self.matches(&current, &run_ssh(&args, COMMAND_TIMEOUT)?) {
            return Err(UNVERIFIED.into());
        }
        Ok(())
    }
}

fn receipts(
    store: &Mutex<HashMap<String, Creation>>,
) -> Result<std::sync::MutexGuard<'_, HashMap<String, Creation>>, String> {
    let mut entries = store.lock().map_err(|_| UNVERIFIED)?;
    entries.retain(|_, entry| entry.issued.elapsed() < Duration::from_secs(1800));
    Ok(entries)
}

#[tauri::command(async)]
pub fn sandbox_create(app: AppHandle, mut options: CreateOptions) -> Result<Sandbox, String> {
    crate::remote_gate::require(&app)?;
    let nonce = format!("mc-{}", uuid::Uuid::new_v4().simple());
    options.tags.push(nonce.clone());
    let args = create_args(&options)?;
    let token = read_token(&app)?;
    let account = account(token.as_deref())?;
    let body = match token {
        Some(token) => run_https(&token, &args, CREATE_TIMEOUT)?,
        None => run_ssh(&args, CREATE_TIMEOUT)?,
    };
    let mut vm = parse_vm(&body).ok_or(UNVERIFIED)?;
    vm.tags.sort();
    if options
        .name
        .as_deref()
        .map(str::trim)
        .is_some_and(|name| !name.is_empty() && name != vm.name)
        || vm.created_at.is_none()
        || !vm.tags.contains(&nonce)
        || !vm.tags.iter().any(|t| t == MANAGED_TAG)
        || (vm.ssh_target != format!("{}.exe.xyz", vm.name)
            && vm.ssh_target != format!("vm+{}@vm.exe.xyz", vm.name))
    {
        return Err(UNVERIFIED.into());
    }
    let receipt = uuid::Uuid::new_v4().to_string();
    receipts(&PENDING)?.insert(
        receipt.clone(),
        Creation {
            vm: vm.clone(),
            account,
            issued: Instant::now(),
        },
    );
    vm.receipt = Some(receipt);
    Ok(vm)
}

#[tauri::command(async)]
pub fn sandbox_connect(app: AppHandle, receipt: String) -> Result<String, String> {
    crate::remote_gate::require(&app)?;
    let creation = receipts(&PENDING)?.remove(&receipt).ok_or(UNVERIFIED)?;
    creation.verify(&app)?;
    let job = crate::remote::begin_machine(
        app,
        creation.vm.ssh_target.clone(),
        creation.vm.name.clone(),
        None,
        Some(creation.vm.provider.into()),
    )?;
    receipts(&UPLOADS)?.insert(job.clone(), creation);
    Ok(job)
}

/// A local project copied onto a machine: where it is, and the commit it is checked out at.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushedProject {
    pub cwd: String,
    pub commit: String,
}

/// The folder name a project gets under `~/projects` on the machine.
fn project_folder(local: &std::path::Path) -> String {
    let name: String = local
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .take(64)
        .collect();
    let name = name.trim_matches(|c| c == '.' || c == '-').to_string();
    if name.is_empty() {
        "project".into()
    } else {
        name
    }
}

// Only forward plain repository addresses, never local paths, URL credentials or signed queries.
fn shareable_origin(origin: &str) -> bool {
    let Some((host, path)) = origin
        .strip_prefix("https://")
        .and_then(|s| s.split_once('/'))
        .or_else(|| origin.strip_prefix("git@").and_then(|s| s.split_once(':')))
        .or_else(|| {
            origin
                .strip_prefix("ssh://git@")
                .and_then(|s| s.split_once('/'))
        })
    else {
        return false;
    };
    origin.len() <= 500
        && !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        && !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'/'))
}

/// The script the machine runs with the bundle on stdin. A new folder is cloned and left detached at
/// `commit`; an existing checkout only fetches, so it never touches work already there.
fn push_script(upload: &str, folder: &str, commit: &str, origin: Option<&str>) -> String {
    use crate::remote_ssh::shell_quote;
    let origin = origin
        .filter(|url| shareable_origin(url))
        .map(|url| {
            format!(
                "git -C \"$D\" remote set-url origin {} 2>/dev/null || true; ",
                shell_quote(url)
            )
        })
        .unwrap_or_else(|| "git -C \"$D\" remote remove origin; ".into());
    format!(
        "set -eu; umask 077; U=\"$HOME/.ante-host/upload\"; mkdir -p \"$U\" \"$HOME/projects\"; \
         F=\"$U/{upload}.bundle\"; trap 'rm -f \"$F\"' EXIT; cat > \"$F\"; D=\"$HOME/projects/{folder}\"; \
         if [ -d \"$D/.git\" ]; then git -C \"$D\" fetch -q \"$F\" '+HEAD:refs/ante-desktop/head' '+refs/heads/*:refs/remotes/ante-desktop/*'; \
         else git clone -q --no-checkout \"$F\" \"$D\"; git -C \"$D\" checkout -q --detach {commit}; {origin}fi; \
         git -C \"$D\" cat-file -e {commit}^{{commit}}; printf '%s\\n' \"$D\""
    )
}

/// Copies a local Git project onto a connected machine as a bundle over its SSH connection, so local
/// commits that were never pushed still arrive and the machine needs no Git credentials. Returns the
/// folder on the machine, which the caller then opens as a project there.
#[tauri::command(async)]
pub fn sandbox_push_project(
    app: AppHandle,
    job_id: String,
    machine_id: String,
    project_cwd: String,
    commit: Option<String>,
) -> Result<PushedProject, String> {
    crate::remote_gate::require(&app)?;
    let creation = receipts(&UPLOADS)?.remove(&job_id).ok_or(UNVERIFIED)?;
    let target = crate::remote::sandbox_job_target(&app, &job_id, &machine_id)?;
    if target.target != creation.vm.ssh_target || target.port.is_some() {
        return Err(UNVERIFIED.into());
    }
    let local =
        std::fs::canonicalize(&project_cwd).map_err(|_| "That project folder does not exist")?;
    let wanted = commit.as_deref().unwrap_or("HEAD");
    let hex = |value: &str, lengths: &[usize]| {
        lengths.contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit())
    };
    if wanted != "HEAD" && !hex(wanted, &(7..=64).collect::<Vec<_>>()) {
        return Err("Give a commit as its hexadecimal id".into());
    }
    let commit = crate::fs::git_stdout(
        &local,
        &["rev-parse", "--verify", &format!("{wanted}^{{commit}}")],
    )
    .filter(|full| hex(full, &[40, 64]))
    .ok_or("That commit is not in the project's Git history")?;
    let origin = crate::fs::git_stdout(&local, &["remote", "get-url", "origin"]);
    let upload = uuid::Uuid::new_v4().simple().to_string();
    let bundle = std::env::temp_dir().join(format!("ante-desktop-{upload}.bundle"));
    let created = crate::fs::git_checked(
        &local,
        &[
            "bundle",
            "create",
            &bundle.to_string_lossy(),
            "HEAD",
            "--branches",
        ],
    );
    let result = (|| {
        created.map_err(|e| format!("Could not package the project: {e}"))?;
        let file = std::fs::File::open(&bundle).map_err(|e| e.to_string())?;
        let script = push_script(&upload, &project_folder(&local), &commit, origin.as_deref());
        creation.verify(&app)?;
        let mut command = crate::remote_ssh::command(&target, false);
        command
            .args([
                "--",
                &target.target,
                &format!("sh -c {}", crate::remote_ssh::shell_quote(&script)),
            ])
            .stdin(file);
        crate::disclaim::apply(&mut command);
        let output = command
            .output()
            .map_err(|_| "Could not start ssh".to_string())?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        match stdout.lines().last().map(str::trim) {
            Some(cwd) if output.status.success() && cwd.starts_with('/') => Ok(PushedProject {
                cwd: cwd.into(),
                commit: commit.clone(),
            }),
            _ => Err(format!(
                "Could not copy the project to the machine: {}",
                String::from_utf8_lossy(&output.stderr)
                    .trim()
                    .chars()
                    .take(300)
                    .collect::<String>()
            )),
        }
    })();
    let _ = std::fs::remove_file(&bundle);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn words_refuse_anything_a_parser_could_split_or_read_as_a_flag() {
        for ok in ["a", "swarm-ante-3", "mcsbx-c32bc4"] {
            assert!(valid_word(ok), "{ok}");
        }
        for bad in [
            "",
            "-rm",
            "a b",
            "a;rm",
            "A",
            "a_b",
            "1abc",
            "abc-",
            "a=b",
            "a,b",
            &"a".repeat(64),
        ] {
            assert!(!valid_word(bad), "{bad:?}");
        }
    }

    #[test]
    fn create_always_tags_the_vm_as_managed_and_never_emails() {
        let args = create_args(&CreateOptions {
            name: Some("swarm-1".into()),
            tags: vec!["swarm-x".into(), "ante-desktop".into()],
            cpu: Some(4),
            memory_gb: Some(16),
            disk_gb: None,
        })
        .unwrap();
        assert_eq!(
            args,
            [
                "new",
                "--json",
                "--no-email",
                "--name=swarm-1",
                "--tag=ante-desktop,swarm-x",
                "--cpu=4",
                "--memory=16GB"
            ]
        );
        assert_eq!(
            create_args(&CreateOptions::default()).unwrap(),
            ["new", "--json", "--no-email", "--tag=ante-desktop"]
        );
        let bad_tag = CreateOptions {
            tags: vec!["x --integration=evil".into()],
            ..Default::default()
        };
        assert!(create_args(&bad_tag).is_err());
        let bad_cpu = CreateOptions {
            cpu: Some(0),
            ..Default::default()
        };
        assert!(create_args(&bad_cpu).is_err());
    }

    #[test]
    fn parses_the_records_exe_dev_returns() {
        // Shape captured from `new --json` on 2026-12-10 (VM since deleted).
        let created = json!({"vm_name":"mcsbx-c32bc4","tags":["mc-sandbox-test"],"ssh_dest":"mcsbx-c32bc4.exe.xyz",
            "ssh_host":"mcsbx-c32bc4.exe.xyz","ssh_port":22,"https_url":"https://mcsbx-c32bc4.exe.xyz",
            "created_at":"2026-12-10T17:14:09Z","egress_policy":"all"});
        let vm = parse_vm(&created).unwrap();
        assert_eq!(vm.ssh_target, "mcsbx-c32bc4.exe.xyz");
        assert_eq!(vm.status, "running");
        assert!(vm.receipt.is_none());
        // A routed destination keeps its user prefix.
        let routed = json!({"vm_name":"bloggy","ssh_dest":"vm+bloggy@vm.exe.xyz","status":"stopped","tags":["ante-desktop"]});
        let vm = parse_vm(&routed).unwrap();
        assert_eq!(
            (vm.ssh_target.as_str(), vm.status.as_str(), vm.receipt),
            ("vm+bloggy@vm.exe.xyz", "stopped", None)
        );
        // Nothing usable to connect to: dropped, not guessed.
        assert!(parse_vm(&json!({"vm_name":"x"})).is_none());
        assert!(parse_vm(&json!({"vm_name":"x","ssh_dest":"-oProxyCommand=evil"})).is_none());
    }

    #[test]
    fn a_creation_requires_one_unchanged_vm_on_the_same_account() {
        let row = json!({"vm_name":"worker", "ssh_dest":"worker.exe.xyz", "created_at":"2026-01-02T00:00:00Z", "status":"running", "tags":["ante-desktop","mc-fresh"]});
        let creation = Creation {
            vm: parse_vm(&row).unwrap(),
            account: [1; 32],
            issued: Instant::now(),
        };
        let listed = json!({"vms":[row]});
        assert!(creation.matches(&[1; 32], &listed));
        assert!(!creation.matches(&[2; 32], &listed));
        assert!(!creation.matches(&[1; 32], &json!({"vms":[row,row]})));
        for (field, value) in [
            ("created_at", json!("later")),
            ("ssh_dest", json!("other.exe.xyz")),
            ("tags", json!(["ante-desktop"])),
            ("tags", json!(["ante-desktop", "mc-fresh", "box"])),
            ("status", json!("stopped")),
        ] {
            let mut changed = listed.clone();
            changed["vms"][0][field] = value;
            assert!(!creation.matches(&[1; 32], &changed), "{field}");
        }
    }

    #[test]
    fn exe_errors_become_messages() {
        assert!(parse_body("{\"vms\":[]}").is_ok());
        assert!(
            parse_body("{\"error\":\"command not allowed by token permissions\"}")
                .unwrap_err()
                .contains("token does not allow")
        );
        assert!(
            parse_body("Please complete registration by running: ssh exe.dev")
                .unwrap_err()
                .contains("Run ssh exe.dev")
        );
        assert_eq!(parse_body("").unwrap_err(), "exe.dev returned nothing");
    }

    #[test]
    fn upload_only_shares_plain_git_addresses() {
        for url in [
            "https://example.org/a/b.git",
            "ssh://git@example.org/a/b.git",
            "git@example.org:a/b.git",
        ] {
            assert!(shareable_origin(url));
        }
        for url in [
            "https://user:fixture@example.org/a",
            "https://fixture@example.org/a",
            "https://example.org/a?sig=fixture",
            "ssh://git:fixture@example.org/a",
            "git@example.org:a#fixture",
            "/local/repo",
        ] {
            let script = push_script("u1", "repo", "0123abcd", Some(url));
            assert!(!script.contains(url));
            assert!(script.contains("remote remove origin"));
        }
    }

    #[test]
    fn push_folder_names_are_plain_and_the_script_only_fetches_into_an_existing_checkout() {
        assert_eq!(
            project_folder(std::path::Path::new("/Users/me/My App's")),
            "My-App-s"
        );
        assert_eq!(project_folder(std::path::Path::new("/")), "project");
        assert_eq!(project_folder(std::path::Path::new("/x/..")), "project");
        let script = push_script("u1", "repo", "0123abcd", Some("git@github.com:me/repo.git"));
        let existing = script
            .split("then ")
            .nth(1)
            .unwrap()
            .split("; else")
            .next()
            .unwrap();
        assert!(existing.starts_with("git -C \"$D\" fetch"), "{existing}");
        assert!(
            !existing.contains("checkout"),
            "an existing checkout must not change: {existing}"
        );
        assert!(script.contains("'git@github.com:me/repo.git'"));
    }
}
