use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::dirs_home;
use crate::nofollow::{find, Found};

pub(crate) const MAX_TEXT_FILE_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const MAX_ATTACHMENT_EMBED_BYTES: u64 = 20 * 1024 * 1024;
pub(crate) const MAX_PREVIEW_BYTES: u64 = 25 * 1024 * 1024;
const MAX_DOCUMENT_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_GENERATED_IMAGE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_GENERATED_IMAGE_DATA_BYTES: u64 = MAX_GENERATED_IMAGE_BYTES * 4 / 3 + 4;
const GENERATED_IMAGE_DIR: &str = "generated-images";

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedImageAsset {
    path: String,
    mime_type: String,
    size: u64,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLocation {
    path: String,
    identity: String,
}

/// Resolve a project by filesystem identity when its directory was renamed.
///
/// A rename preserves the directory identity. We only inspect direct siblings
/// of the missing path, which keeps this bounded and avoids a filesystem watch
/// or a broad disk search.
#[tauri::command(async)]
pub fn resolve_project_location(
    path: String,
    identity: Option<String>,
) -> Result<Option<ProjectLocation>, String> {
    resolve_project_location_sync(&path, identity.as_deref())
}

fn resolve_project_location_sync(
    path: &str,
    identity: Option<&str>,
) -> Result<Option<ProjectLocation>, String> {
    let path = expand_home(path);
    if path.is_dir() {
        let identity = directory_identity(&path)?;
        return Ok(Some(ProjectLocation {
            path: path_to_js(&path),
            identity,
        }));
    }

    let Some(identity) = identity.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let Some(parent) = path.parent() else {
        return Ok(None);
    };
    let entries = match std::fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries.flatten() {
        let candidate = entry.path();
        if !candidate.is_dir() {
            continue;
        }
        let Ok(candidate_identity) = directory_identity(&candidate) else {
            continue;
        };
        if candidate_identity == identity {
            return Ok(Some(ProjectLocation {
                path: path_to_js(&candidate),
                identity: candidate_identity,
            }));
        }
    }
    Ok(None)
}

#[cfg(unix)]
fn directory_identity(path: &Path) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;

    let metadata = std::fs::metadata(path).map_err(|error| error.to_string())?;
    Ok(format!("unix:{}:{}", metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn directory_identity(path: &Path) -> Result<String, String> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };

    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .map_err(|error| error.to_string())?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let succeeded = unsafe {
        GetFileInformationByHandle(file.as_raw_handle() as _, std::ptr::addr_of_mut!(info))
    };
    if succeeded == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok(format!(
        "windows:{}:{file_index}",
        info.dwVolumeSerialNumber
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
    ignored: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmpInterjectionAnchor {
    id: String,
    after_assistant_text: String,
    after_occurrence: usize,
    after_assistant_text_concat: String,
    after_concat_occurrence: usize,
    /// A directly following text-only answer can have been coalesced into the
    /// parent block by old builds. Require both full texts before splitting it.
    following_assistant_text: Option<String>,
    following_assistant_text_concat: Option<String>,
    text: String,
    custom_type: String,
    severity: Option<String>,
}

/// One active-path assistant message in file order. Both join forms of its
/// text parts are alternatives for the same message, never two messages.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct OmpAssistantText {
    text: String,
    concat: String,
}

/// Recover displayed OMP custom messages that older Ante Desktop builds omitted
/// from their persisted transcript. The provider id is already stored with the
/// session; matching the original JSONL keeps the repair deterministic instead
/// of guessing from neighbouring reasoning text.
#[tauri::command(async)]
pub fn omp_session_interjections(
    provider_session_id: String,
) -> Result<Vec<OmpInterjectionAnchor>, String> {
    let Some(path) = omp_session_path(&provider_session_id)? else {
        return Ok(Vec::new());
    };
    parse_omp_interjections(&path)
}

#[tauri::command(async)]
pub fn omp_active_assistant_texts(
    provider_session_id: String,
) -> Result<Vec<OmpAssistantText>, String> {
    let Some(path) = omp_session_path(&provider_session_id)? else {
        return Ok(Vec::new());
    };
    active_omp_assistant_texts(&path)
}

/// Recover Bash commands that older UI builds saved as a bare "Shell" row.
/// Claude's own transcript retains the complete tool input by tool-use id.
#[tauri::command(async)]
pub fn claude_shell_commands(
    app: AppHandle,
    provider_session_id: String,
    provider_account_id: Option<String>,
    tool_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    if provider_session_id.is_empty()
        || !provider_session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("Invalid Claude provider session id".into());
    }
    if tool_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let config_dir = match provider_account_id.as_deref() {
        Some(id) if id != "default" => crate::harness::provider_account_path(&app, "claude", id)?,
        _ => match std::env::var_os("CLAUDE_CONFIG_DIR") {
            Some(path) => PathBuf::from(path),
            None => {
                PathBuf::from(dirs_home().ok_or("Home directory is unavailable")?).join(".claude")
            }
        },
    };
    let transcript_name = format!("{provider_session_id}.jsonl");
    let root = config_dir.join("projects");
    let Some(path) = std::fs::read_dir(root).ok().and_then(|projects| {
        projects.flatten().find_map(|project| {
            let candidate = project.path().join(&transcript_name);
            candidate.is_file().then_some(candidate)
        })
    }) else {
        return Ok(HashMap::new());
    };
    claude_shell_commands_from_file(&path, &tool_ids)
}

fn claude_shell_commands_from_file(
    path: &Path,
    tool_ids: &[String],
) -> Result<HashMap<String, String>, String> {
    let wanted: HashSet<&str> = tool_ids.iter().map(String::as_str).collect();
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut commands = HashMap::new();
    for line in BufReader::new(file).lines() {
        let line = line.map_err(|error| error.to_string())?;
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if record.get("type").and_then(serde_json::Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(content) = record
            .pointer("/message/content")
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        for block in content {
            let Some(id) = block.get("id").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if wanted.contains(id)
                && block.get("name").and_then(serde_json::Value::as_str) == Some("Bash")
            {
                if let Some(command) = block
                    .pointer("/input/command")
                    .and_then(serde_json::Value::as_str)
                    .filter(|command| !command.trim().is_empty())
                {
                    commands.insert(id.to_owned(), command.to_owned());
                }
            }
        }
        if commands.len() == wanted.len() {
            break;
        }
    }
    Ok(commands)
}

fn omp_session_path(provider_session_id: &str) -> Result<Option<PathBuf>, String> {
    if provider_session_id.is_empty()
        || !provider_session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("Invalid OMP provider session id".into());
    }
    let root = dirs_home()
        .map(PathBuf::from)
        .ok_or("Home directory is unavailable")?
        .join(".omp/agent/sessions");
    Ok(find_omp_session_file(&root, provider_session_id))
}

fn find_omp_session_file(root: &Path, provider_session_id: &str) -> Option<PathBuf> {
    let suffix = format!("_{provider_session_id}.jsonl");
    let projects = std::fs::read_dir(root).ok()?;
    for project in projects.flatten() {
        let path = project.path();
        if path.is_file()
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(&suffix))
        {
            return Some(path);
        }
        if !path.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(path) else {
            continue;
        };
        for entry in entries.flatten() {
            let candidate = entry.path();
            if candidate.is_file()
                && candidate
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(&suffix))
            {
                return Some(candidate);
            }
        }
    }
    None
}

fn omp_message_text(value: &serde_json::Value, separator: &str) -> String {
    if let Some(text) = value.as_str() {
        return text.to_owned();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| {
            (part.get("type").and_then(serde_json::Value::as_str) == Some("text"))
                .then(|| part.get("text").and_then(serde_json::Value::as_str))
                .flatten()
        })
        .collect::<Vec<_>>()
        .join(separator)
}

fn read_omp_entries(path: &Path) -> Result<Vec<serde_json::Value>, String> {
    let file = std::fs::File::open(path).map_err(|error| format!("{}: {error}", path.display()))?;
    let mut entries = Vec::new();
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        entries.push(value);
    }
    Ok(entries)
}

fn omp_active_ids(entries: &[serde_json::Value]) -> HashSet<&str> {
    let nodes: HashMap<_, _> = entries
        .iter()
        .filter_map(|value| value["id"].as_str().map(|id| (id, value)))
        .collect();
    let mut active = HashSet::new();
    let mut cursor = entries.last().and_then(|value| value["id"].as_str());
    while let Some(id) = cursor {
        if !active.insert(id) {
            break;
        }
        cursor = nodes.get(id).and_then(|value| value["parentId"].as_str());
    }
    active
}

// Return the ordered sequence, not per-text counts: a status split may only
// be merged with the message at its own source position.
fn active_omp_assistant_texts(path: &Path) -> Result<Vec<OmpAssistantText>, String> {
    let entries = read_omp_entries(path)?;
    let active = omp_active_ids(&entries);
    Ok(entries
        .iter()
        .filter(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["id"].as_str().is_some_and(|id| active.contains(id))
        })
        .map(|value| {
            let content = &value["message"]["content"];
            OmpAssistantText {
                text: omp_message_text(content, "\n"),
                concat: omp_message_text(content, ""),
            }
        })
        .filter(|message| !message.text.trim().is_empty())
        .collect())
}

fn parse_omp_interjections(path: &Path) -> Result<Vec<OmpInterjectionAnchor>, String> {
    let entries = read_omp_entries(path)?;
    let nodes: HashMap<_, _> = entries
        .iter()
        .filter_map(|value| value["id"].as_str().map(|id| (id, value)))
        .collect();
    let active = omp_active_ids(&entries);
    let mut assistants: HashMap<&str, (String, usize, String, usize)> = HashMap::new();
    let mut occurrences: HashMap<String, usize> = HashMap::new();
    let mut concat_occurrences: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<OmpInterjectionAnchor> = Vec::new();
    // Metadata and compaction participate in ancestry, not anchor text.
    // Keep file order for occurrences and notes, but exclude abandoned branches.
    for value in &entries {
        if !value["id"].as_str().is_some_and(|id| active.contains(id)) {
            continue;
        }
        match value.get("type").and_then(serde_json::Value::as_str) {
            Some("message")
                if value
                    .pointer("/message/role")
                    .and_then(serde_json::Value::as_str)
                    == Some("assistant") =>
            {
                let Some(id) = value.get("id").and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let text = omp_message_text(&value["message"]["content"], "\n");
                let concat_text = omp_message_text(&value["message"]["content"], "");
                if text.trim().is_empty() {
                    continue;
                }
                if let Some(anchor) = out.last_mut() {
                    let text_only = value["message"]["content"]
                        .as_array()
                        .is_some_and(|parts| parts.iter().all(|part| part["type"] == "text"));
                    if text_only
                        && value.get("parentId").and_then(serde_json::Value::as_str)
                            == Some(anchor.id.as_str())
                    {
                        anchor.following_assistant_text = Some(text.clone());
                        anchor.following_assistant_text_concat = Some(concat_text.clone());
                    }
                }
                let occurrence = occurrences.entry(text.clone()).or_default();
                *occurrence += 1;
                let concat_occurrence = concat_occurrences.entry(concat_text.clone()).or_default();
                *concat_occurrence += 1;
                assistants.insert(id, (text, *occurrence, concat_text, *concat_occurrence));
            }
            Some("custom_message")
                if value.get("display").and_then(serde_json::Value::as_bool) == Some(true) =>
            {
                let Some(id) = value.get("id").and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let Some(parent_id) = value.get("parentId").and_then(serde_json::Value::as_str)
                else {
                    continue;
                };
                let mut ancestor = Some(parent_id);
                let mut seen = HashSet::new();
                let mut assistant = None;
                while let Some(id) = ancestor {
                    if !active.contains(id) || !seen.insert(id) {
                        break;
                    }
                    if let Some(found) = assistants.get(id) {
                        assistant = Some(found);
                        break;
                    }
                    let Some(parent) = nodes.get(id) else { break };
                    if matches!(
                        parent
                            .pointer("/message/role")
                            .and_then(serde_json::Value::as_str),
                        Some("user" | "assistant")
                    ) {
                        break;
                    }
                    ancestor = parent["parentId"].as_str();
                }
                let Some((after_assistant_text, after_occurrence, concat_text, concat_occurrence)) =
                    assistant
                else {
                    continue;
                };
                let custom_type = value
                    .get("customType")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("custom")
                    .to_owned();
                let mut severity = None;
                let mut note_bodies = Vec::new();
                if custom_type == "advisor" {
                    for note in value
                        .pointer("/details/notes")
                        .and_then(serde_json::Value::as_array)
                        .into_iter()
                        .flatten()
                    {
                        if let Some(body) = note.get("note").and_then(serde_json::Value::as_str) {
                            note_bodies.push(body);
                        }
                        let next = note.get("severity").and_then(serde_json::Value::as_str);
                        if next == Some("blocker")
                            || (next == Some("concern") && severity.as_deref() != Some("blocker"))
                            || (next == Some("nit") && severity.is_none())
                        {
                            severity = next.map(str::to_owned);
                        }
                    }
                }
                let text = if note_bodies.is_empty() {
                    omp_message_text(&value["content"], "\n")
                } else {
                    note_bodies.join("\n\n")
                };
                // Tool results, metadata and note chains seal the same preceding
                // assistant prose. Notes resolving there stack in source order.
                out.push(OmpInterjectionAnchor {
                    id: id.to_owned(),
                    after_assistant_text: after_assistant_text.clone(),
                    after_occurrence: *after_occurrence,
                    after_assistant_text_concat: concat_text.clone(),
                    after_concat_occurrence: *concat_occurrence,
                    following_assistant_text: None,
                    following_assistant_text_concat: None,
                    text,
                    custom_type,
                    severity,
                });
            }
            _ => {}
        }
    }
    Ok(out)
}

/// Immediate children of `path` (project tree). Folders first, then files.
#[tauri::command(async)]
pub fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    list_dir_sync(&expand_home(&path))
}

pub(crate) fn list_dir_sync(dir: &Path) -> Result<Vec<DirEntry>, String> {
    let reader = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;

    let mut out = Vec::new();
    for ent in reader {
        let Ok(ent) = ent else { continue };
        let name = ent.file_name();
        let Some(name) = name.to_str() else { continue };
        if name == ".DS_Store" {
            continue;
        }
        let path = ent.path();
        let is_dir = ent
            .file_type()
            .map(|t| t.is_dir() || (t.is_symlink() && path.is_dir()))
            .unwrap_or_else(|_| path.is_dir());
        out.push(DirEntry {
            ignored: false,
            name: name.to_string(),
            path: path_to_js(&path),
            is_dir,
        });
    }
    Ok(mark_and_sort(dir, out))
}

fn mark_and_sort(dir: &Path, mut out: Vec<DirEntry>) -> Vec<DirEntry> {
    let names: Vec<&str> = out.iter().map(|e| e.name.as_str()).collect();
    let ignored = git_ignored_names(dir, &names).unwrap_or_else(|| {
        let ignore = Ignore::load(dir);
        names
            .iter()
            .filter(|n| ignore.matches(n))
            .map(|n| n.to_string())
            .collect()
    });
    for entry in &mut out {
        entry.ignored = entry.name == ".git" || ignored.contains(&entry.name);
    }

    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| compare_natural_names(&a.name, &b.name))
    });
    out
}

fn compare_natural_names(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    let (a, b) = (a.as_bytes(), b.as_bytes());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let a_start = i;
            let b_start = j;
            while i < a.len() && a[i].is_ascii_digit() {
                i += 1;
            }
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let a_digits = &a[a_start..i];
            let b_digits = &b[b_start..j];
            let a_value = a_digits
                .iter()
                .position(|digit| *digit != b'0')
                .map_or(&a_digits[a_digits.len()..], |start| &a_digits[start..]);
            let b_value = b_digits
                .iter()
                .position(|digit| *digit != b'0')
                .map_or(&b_digits[b_digits.len()..], |start| &b_digits[start..]);
            let order = a_value
                .len()
                .cmp(&b_value.len())
                .then_with(|| a_value.cmp(b_value));
            if order != Ordering::Equal {
                return order;
            }
        } else {
            let order = a[i].to_ascii_lowercase().cmp(&b[j].to_ascii_lowercase());
            if order != Ordering::Equal {
                return order;
            }
            i += 1;
            j += 1;
        }
    }
    (a.len() - i).cmp(&(b.len() - j)).then_with(|| a.cmp(b))
}

const MAX_PROJECT_FILES: usize = 20_000;
const MAX_WALK_DIRS: usize = 4_000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFile {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) relative: String,
}

/// Workspace files for Quick Open. Prefer `git ls-files` (gitignore-aware,
/// index-backed); otherwise a bounded walk that never descends into vendor dirs.
#[tauri::command]
pub async fn list_project_files(cwd: String) -> Result<Vec<ProjectFile>, String> {
    crate::background_work::read(move || list_project_files_sync(&cwd))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn list_project_files_sync(cwd: &str) -> Result<Vec<ProjectFile>, String> {
    list_project_files_sync_cancellable(cwd, None)
}

/// Same listing, but aborts as soon as `cancel` is set.
///
/// Both halves of the enumeration can outlast a cancelled search on their own,
/// so both take the flag: `git ls-files` and the walk it falls back to. The
/// walk is the one that can run for minutes, but the listing is the one that
/// can hold a hundred megabytes, so neither is left uninterruptible.
pub(crate) fn list_project_files_sync_cancellable(
    cwd: &str,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<ProjectFile>, String> {
    let root = expand_home(cwd);
    if !root.is_dir() {
        return Err(format!("{}: Not a directory", root.display()));
    }
    // The walk below takes the names in whatever a link leads to.
    crate::phone_places::real_folder(&root)?;
    if !is_indexable_root(&root) {
        return Ok(Vec::new());
    }
    if cancel.is_some_and(|token| token.load(Ordering::Acquire)) {
        return Ok(Vec::new());
    }
    if let Some(files) = git_ls_files(&root, cancel) {
        return Ok(files);
    }
    // `git_ls_files` returns `None` for "not a git repo", truncation, and
    // cancel. The first two should walk; cancel must not, or a cancelled
    // `ls-files` would start enumerating the tree it just avoided.
    if cancel.is_some_and(|token| token.load(Ordering::Acquire)) {
        return Ok(Vec::new());
    }
    Ok(walk_project_files(&root, cancel.into()))
}

const CHECK_IGNORE_SOME_MATCHED: i32 = 0;
const CHECK_IGNORE_NONE_MATCHED: i32 = 1;

fn git_ignored_names(dir: &Path, names: &[&str]) -> Option<HashSet<String>> {
    if names.is_empty() {
        return Some(HashSet::new());
    }
    // git-contain: exempt (check-ignore reads patterns only; no filter, no worktree file)
    let mut cmd = git_cmd();
    cmd.arg("-C")
        .arg(dir)
        .args(["check-ignore", "--stdin", "-z"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Exempt from containment, not from disclaim: these run on the owner's login-shell PATH, where
    // `git` can be the owner's own wrapper, and must be their own TCC-responsible process (V1/V2).
    crate::disclaim::apply(&mut cmd);
    let mut child = cmd.spawn().ok()?;

    let mut input = Vec::with_capacity(names.iter().map(|n| n.len() + 1).sum());
    for name in names {
        input.extend_from_slice(name.as_bytes());
        input.push(0);
    }
    let mut stdin = child.stdin.take()?;
    // Write on a separate thread: a large listing can fill the stdout pipe
    // while git still waits for stdin, which would deadlock a serial writer.
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output().ok()?;
    writer.join().ok()?.ok()?;

    if !matches!(
        output.status.code(),
        Some(CHECK_IGNORE_SOME_MATCHED | CHECK_IGNORE_NONE_MATCHED)
    ) {
        return None;
    }
    Some(
        output
            .stdout
            .split(|b| *b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect(),
    )
}

/// Ceiling for one `git ls-files` listing. A 2M-file monorepo emits roughly
/// 120 MB of NUL-separated paths; past this the walk takes over, which is
/// bounded by `MAX_PROJECT_FILES` and cancellable.
const MAX_LS_FILES_BYTES: usize = 8 * 1024 * 1024;

fn git_ls_files(root: &Path, cancel: Option<&AtomicBool>) -> Option<Vec<ProjectFile>> {
    // Routed through the bounded reader rather than `Command::output()`: this
    // is the path a cancelled search actually takes, because a repository with
    // a git index never reaches the walk. `output()` buffers the whole listing
    // before anything can look at it, so on a large monorepo it held ~100 MB
    // and ran to completion with no way to interrupt it — the exact cost the
    // walk's cancel check was added to avoid, one function earlier.
    let (raw, truncated) = git_output_capped(
        root,
        &["ls-files", "-co", "--exclude-standard", "-z"],
        MAX_LS_FILES_BYTES,
        cancel,
    )?;
    if truncated {
        // A partial listing would silently hide files from search. Fall back to
        // the walk, which is bounded by its own budget.
        return None;
    }

    let mut files = Vec::new();
    for rel in raw.split(|b| *b == 0) {
        if cancel.is_some_and(|token| token.load(Ordering::Acquire)) {
            return Some(Vec::new());
        }
        if rel.is_empty() {
            continue;
        }
        let relative = path_to_js(Path::new(String::from_utf8_lossy(rel).as_ref()));
        if relative.ends_with('/') || path_has_skipped_dir(&relative) {
            continue;
        }
        let path = root.join(&relative);
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == ".DS_Store" {
            continue;
        }
        files.push(ProjectFile {
            name: name.to_string(),
            path: path_to_js(&path),
            relative,
        });
        if files.len() >= MAX_PROJECT_FILES {
            break;
        }
    }
    Some(files)
}

#[derive(Debug, Clone, Default)]
pub(crate) struct GitInfo {
    pub branch: Option<String>,
    pub repo: Option<String>,
}

/// `git_info_for` costs up to three `git` subprocesses, and it sits inside
/// both `session_upsert` (which runs every time a transcript is persisted) and
/// `list_by_project` (every project switch). Caching it for a beat keeps a
/// busy session from respawning git on every keystroke-driven save; the branch
/// can lag by at most `GIT_INFO_TTL`, which only affects a label.
const GIT_INFO_TTL: Duration = Duration::from_secs(3);

static GIT_INFO_CACHE: Mutex<Option<HashMap<PathBuf, (Instant, GitInfo)>>> = Mutex::new(None);

pub(crate) fn git_info_for(root: &Path) -> GitInfo {
    if let Ok(mut guard) = GIT_INFO_CACHE.lock() {
        let cache = guard.get_or_insert_with(HashMap::new);
        cache.retain(|_, (at, _)| at.elapsed() < GIT_INFO_TTL);
        if let Some((_, info)) = cache.get(root) {
            return info.clone();
        }
    }
    let info = git_info_uncached(root);
    if let Ok(mut guard) = GIT_INFO_CACHE.lock() {
        guard
            .get_or_insert_with(HashMap::new)
            .insert(root.to_path_buf(), (Instant::now(), info.clone()));
    }
    info
}

fn git_info_uncached(root: &Path) -> GitInfo {
    let Some(top) = git_stdout(root, &["rev-parse", "--show-toplevel"])
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
    else {
        return GitInfo {
            branch: None,
            repo: file_name(root),
        };
    };
    GitInfo {
        branch: git_branch(&top),
        repo: git_origin_repo(&top).or_else(|| file_name(&top)),
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffStats {
    pub files: i64,
    pub additions: i64,
    pub deletions: i64,
}

/// Uncommitted line counts for the opened folder: staged + unstaged vs HEAD,
/// plus untracked (gitignore-aware) files counted as additions.
#[tauri::command]
pub async fn git_diff_stats(cwd: String) -> Result<GitDiffStats, String> {
    crate::background_work::read(move || git_diff_stats_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub relative: String,
    pub status: String,
    pub additions: i64,
    pub deletions: i64,
    pub staged: bool,
    pub unstaged: bool,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffIndex {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub files: Vec<GitChangedFile>,
    pub additions: i64,
    pub deletions: i64,
    pub remote: Option<String>,
    pub upstream: Option<String>,
    pub default_branch: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub ahead_of_default: i64,
    pub head_pushed: bool,
}

/// Changed files in the opened folder, with per-file line counts and status.
#[tauri::command]
pub async fn git_diff_index(cwd: String) -> Result<GitDiffIndex, String> {
    crate::background_work::read(move || git_diff_index_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())
}

/// Changed files and counts without branch/upstream synchronization metadata.
#[tauri::command]
pub async fn git_diff_files(cwd: String) -> Result<GitDiffIndex, String> {
    crate::background_work::read(move || git_diff_files_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub path: String,
    pub relative: String,
    pub status: String,
    pub original: String,
    pub current: String,
    pub binary: bool,
    pub too_large: bool,
    /// The file in the project is a symbolic link; `current` is the path in it.
    pub link: bool,
}

/// Contents for one changed file. Staged diffs compare HEAD to the index;
/// unstaged diffs compare the index to the working tree.
#[tauri::command]
pub async fn git_file_diff(
    cwd: String,
    relative: String,
    staged: bool,
) -> Result<GitFileDiff, String> {
    crate::background_work::read(move || git_file_diff_for(&expand_home(&cwd), &relative, staged))
        .await
        .map_err(|e| e.to_string())?
}

const GIT_HISTORY_DEFAULT: u32 = 200;
const GIT_HISTORY_MAX: u32 = 500;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryRef {
    pub name: String,
    pub kind: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryCommit {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub timestamp: i64,
    pub subject: String,
    pub refs: Vec<GitHistoryRef>,
    pub head: bool,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHistory {
    pub head: Option<String>,
    pub commits: Vec<GitHistoryCommit>,
}

/// Recent commits for the Graph view: HEAD, upstream, and the default
/// branch. Newest first, with parent SHAs for the graph.
#[tauri::command]
pub async fn git_history(cwd: String, limit: Option<u32>) -> Result<GitHistory, String> {
    crate::background_work::read(move || git_history_for(&expand_home(&cwd), limit))
        .await
        .map_err(|e| e.to_string())?
}

/// Files changed in one commit (first parent / root).
#[tauri::command]
pub async fn git_commit_files(cwd: String, sha: String) -> Result<Vec<GitChangedFile>, String> {
    crate::background_work::read(move || git_commit_files_for(&expand_home(&cwd), &sha))
        .await
        .map_err(|e| e.to_string())?
}

/// Parent vs commit contents for one path in a historical commit.
#[tauri::command]
pub async fn git_commit_file_diff(
    cwd: String,
    sha: String,
    relative: String,
) -> Result<GitFileDiff, String> {
    crate::background_work::read(move || {
        git_commit_file_diff_for(&expand_home(&cwd), &sha, &relative)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stage a changed file (`git add`).
#[tauri::command]
pub async fn git_stage_file(cwd: String, relative: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_stage_file_for(&expand_home(&cwd), &relative))
        .await
        .map_err(|e| e.to_string())?
}

/// Write `contents` into the index for one path, leaving the working tree alone.
#[tauri::command]
pub async fn git_stage_contents(
    cwd: String,
    relative: String,
    contents: String,
    shown: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_stage_contents_for(&expand_home(&cwd), &relative, contents.as_bytes(), shown.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Unstage a file (`git restore --staged`).
#[tauri::command]
pub async fn git_unstage_file(cwd: String, relative: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_unstage_file_for(&expand_home(&cwd), &relative)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What each file holds now, for a question about discarding it. The answer goes back with `git_discard_file`.
#[tauri::command]
pub async fn git_discard_versions(cwd: String, relatives: Vec<String>) -> Result<Vec<DiscardVersion>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        relatives
            .into_iter()
            .map(|relative| match discard_version(&root, &relative) {
                Ok(version) => DiscardVersion { relative, version: Some(version), problem: None },
                Err(problem) => DiscardVersion { relative, version: None, problem: Some(problem) },
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Discard one file's unstaged changes (restore from the index, or delete if untracked), only if it still is the
/// `version` that the person was asked about. Otherwise it is kept, and the answer says why.
#[tauri::command]
pub async fn git_discard_file(cwd: String, relative: String, version: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_discard_file_for(&expand_home(&cwd), &relative, &version)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stage every changed file in the repo.
#[tauri::command]
pub async fn git_stage_all(cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _one = hold_index_writes();
        git_checked(&expand_home(&cwd), &["add", "-A", "--", "."])
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Unstage every staged file.
#[tauri::command]
pub async fn git_unstage_all(cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _one = hold_index_writes();
        git_checked(&expand_home(&cwd), &["restore", "--staged", "--", "."])
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStagedContext {
    pub branch: Option<String>,
    pub summary: String,
    pub patch: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileLocation {
    pub root: String,
    pub relative: String,
}

/// Locate each file's own checkout, including files whose parents were deleted.
#[tauri::command]
pub async fn git_locate_files(paths: Vec<String>) -> Result<Vec<Option<GitFileLocation>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .map(|path| git_locate_file(&expand_home(path)))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Staged diff (or unstaged vs HEAD if nothing is staged) for commit text generation.
#[tauri::command]
pub async fn git_staged_context(
    cwd: String,
    paths: Option<Vec<String>>,
) -> Result<GitStagedContext, String> {
    tauri::async_runtime::spawn_blocking(move || match paths {
        Some(paths) => git_selected_context_for(&expand_home(&cwd), &paths),
        None => git_staged_context_for(&expand_home(&cwd)),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Create a commit from the current index, or rewrite HEAD with it when `amend` is set.
#[tauri::command]
pub async fn git_commit(
    app: AppHandle,
    cwd: String,
    message: String,
    amend: bool,
    paths: Option<Vec<String>>,
    head: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        notify_hooks_skipped(&app, &root);
        if let Some(paths) = paths {
            if amend {
                return Err("Selected-file commits cannot amend HEAD".into());
            }
            git_commit_selected_for(&root, &message, &paths)
        } else if amend {
            git_commit_amend_for(&root, &message, head.as_deref())
        } else {
            git_commit_for(&root, &message)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Once per project and app run: tell the UI that the owner's own repo hooks do not run in a project a
/// phone session has used (`ante-desktop:git-hooks-skipped`, payload `{ "cwd": ... }`). The commit still
/// goes ahead; see SECURITY.md "Sandbox phone turns".
fn notify_hooks_skipped(app: &AppHandle, root: &Path) {
    use tauri::Emitter;
    static TOLD: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    if !crate::git_harden::hooks_skipped_for(root) {
        return;
    }
    {
        let mut told = TOLD.lock().unwrap_or_else(|e| e.into_inner());
        if told.iter().any(|t| t == root) {
            return;
        }
        told.push(root.to_path_buf());
    }
    let _ = app.emit("ante-desktop:git-hooks-skipped", serde_json::json!({ "cwd": root.to_string_lossy() }));
}

/// Full message (subject and body) of the commit at HEAD.
#[tauri::command]
pub async fn git_head_message(cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_head_message_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())?
}

/// Push the current branch to its upstream, or set upstream on first push.
#[tauri::command]
pub async fn git_push(cwd: String, branch: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_push_shown(&expand_home(&cwd), branch.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Fast-forward the current branch from its upstream.
#[tauri::command]
pub async fn git_pull(cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_pull_split(&expand_home(&cwd), &["--ff-only"])
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Pull incoming commits, then push local commits.
#[tauri::command]
pub async fn git_sync(cwd: String, branch: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_sync_shown(&expand_home(&cwd), branch.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitRangeContext {
    pub base: String,
    pub head: String,
    pub commit_summary: String,
    pub diff_summary: String,
    pub diff_patch: String,
}

/// Commits and diff between the default branch and HEAD, for PR text generation.
#[tauri::command]
pub async fn git_range_context(cwd: String) -> Result<GitRangeContext, String> {
    tauri::async_runtime::spawn_blocking(move || git_range_context_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitPr {
    pub number: i64,
    pub title: String,
    pub url: String,
    pub state: String,
}

/// Latest pull request for the current branch, if `gh` can see one.
#[tauri::command]
pub async fn git_pr_status(cwd: String) -> Result<Option<GitPr>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(git_pr_status_for(&expand_home(&cwd))))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
struct GitPrCreateInput {
    title: String,
    body: String,
    base: String,
    head: String,
}

/// Create a GitHub pull request with `gh` and return its URL.
#[tauri::command]
pub async fn git_pr_create(
    cwd: String,
    title: String,
    body: String,
    base: String,
    head: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_pr_create_for(
            &expand_home(&cwd),
            &GitPrCreateInput {
                title,
                body,
                base,
                head,
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubLabel {
    pub name: String,
    pub color: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAssignee {
    pub login: String,
    pub avatar_url: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWorkItem {
    pub kind: String,
    pub number: i64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub state_reason: String,
    pub created_at: String,
    pub updated_at: String,
    pub labels: Vec<GitHubLabel>,
    pub assignees: Vec<GitHubAssignee>,
    pub draft: bool,
    pub repo: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubStatus {
    pub connected: bool,
    pub installed: bool,
    pub authenticated: bool,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitHubStarStatus {
    Starred,
    NotStarred,
    Unavailable,
}

const ANTE_DESKTOP_STAR_ENDPOINT: &str = "/user/starred/AntigmaLabs/ante";

/// Whether the GitHub CLI is installed and has an active authenticated account.
#[tauri::command]
pub async fn git_github_status() -> Result<GitHubStatus, String> {
    tauri::async_runtime::spawn_blocking(git_github_status_for)
        .await
        .map_err(|error| error.to_string())
}

fn git_github_status_for() -> GitHubStatus {
    let Some(program) = crate::harness::resolve_gui_binary("gh") else {
        return GitHubStatus {
            connected: false,
            installed: false,
            authenticated: false,
        };
    };
    let mut cmd = Command::new(program);
    cmd.args(["auth", "status", "--active", "--hostname", "github.com"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_PAGER", "cat")
        .env("GIT_PAGER", "cat");
    crate::harness::apply_gui_env(&mut cmd);
    crate::hide_window_console(&mut cmd);
    crate::disclaim::apply(&mut cmd);
    let authenticated = cmd
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    GitHubStatus {
        connected: authenticated,
        installed: true,
        authenticated,
    }
}

/// Whether the active GitHub CLI account has starred the Ante repository (AntigmaLabs/ante).
#[tauri::command]
pub async fn github_ante_star_status() -> Result<GitHubStarStatus, String> {
    tauri::async_runtime::spawn_blocking(github_ante_star_status_for)
        .await
        .map_err(|error| error.to_string())
}

fn github_ante_star_status_for() -> GitHubStarStatus {
    let result = gh_run(
        Path::new("."),
        &["api", "--silent", ANTE_DESKTOP_STAR_ENDPOINT],
        true,
    );
    github_star_status_from_result(result)
}

fn github_star_status_from_result(result: Result<String, String>) -> GitHubStarStatus {
    match result {
        Ok(_) => GitHubStarStatus::Starred,
        Err(error) if error.contains("HTTP 404") => GitHubStarStatus::NotStarred,
        Err(_) => GitHubStarStatus::Unavailable,
    }
}

/// Star the Ante repository (AntigmaLabs/ante) for the active GitHub CLI account.
#[tauri::command]
pub async fn github_star_ante() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        gh_run(
            Path::new("."),
            &["api", "--silent", "--method", "PUT", ANTE_DESKTOP_STAR_ENDPOINT],
            true,
        )
        .map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// `owner/repo` for the GitHub remote of this working copy, via `gh`.
#[tauri::command]
pub async fn git_github_repo(cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_github_repo_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())?
}

/// The GitHub repository of this working copy's `origin` remote.
#[tauri::command]
pub async fn git_github_repositories(cwd: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || git_github_repositories_for(&expand_home(&cwd)))
        .await
        .map_err(|e| e.to_string())?
}

/// Open issues or pull requests for one GitHub repository, via `gh`.
#[tauri::command]
pub async fn git_github_work_items(
    cwd: String,
    repo: String,
    kind: String,
    assigned_to_me: bool,
    state: String,
    search: String,
    limit: Option<u32>,
) -> Result<Vec<GitHubWorkItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_work_items_for(
            &expand_home(&cwd),
            &repo,
            &kind,
            assigned_to_me,
            &state,
            &search,
            limit.unwrap_or(40),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One issue or pull request by number, used when session navigation misses
/// the existing Inbox cache.
#[tauri::command]
pub async fn git_github_work_item(
    cwd: String,
    repo: String,
    kind: String,
    number: i64,
) -> Result<GitHubWorkItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_work_item_for(&expand_home(&cwd), &repo, &kind, number)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWorkItemDetails {
    pub body: String,
    pub author: String,
    pub author_avatar_url: String,
    pub base_ref_name: String,
    pub head_ref_name: String,
    pub head_ref_oid: String,
    pub review_decision: String,
}

/// Issue or pull request body for the inbox detail pane.
#[tauri::command]
pub async fn git_github_work_item_details(
    cwd: String,
    repo: String,
    kind: String,
    number: i64,
) -> Result<GitHubWorkItemDetails, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_work_item_details_for(&expand_home(&cwd), &repo, &kind, number)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWorkItemComment {
    pub id: String,
    pub kind: String,
    pub author: String,
    pub author_avatar_url: String,
    pub body: String,
    pub created_at: String,
    pub url: String,
    pub state: String,
    pub path: String,
    pub line: Option<i64>,
    pub resolved: bool,
    pub thread_id: String,
    pub replies: Vec<GitHubWorkItemComment>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWorkItemCommit {
    pub oid: String,
    pub message_headline: String,
    pub author: String,
    pub committed_date: String,
    pub url: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWorkItemThread {
    pub comments: Vec<GitHubWorkItemComment>,
    pub commits: Vec<GitHubWorkItemCommit>,
    pub truncated: bool,
    pub review_decision: String,
    pub base_ref_name: String,
    pub head_ref_name: String,
}

/// Conversation for the inbox detail pane: comments, reviews, and review threads.
#[tauri::command]
pub async fn git_github_work_item_thread(
    cwd: String,
    repo: String,
    kind: String,
    number: i64,
) -> Result<GitHubWorkItemThread, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_work_item_thread_for(&expand_home(&cwd), &repo, &kind, number)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Post a conversation comment, or a reply on a review thread.
#[tauri::command]
pub async fn git_github_work_item_comment(
    cwd: String,
    repo: String,
    kind: String,
    number: i64,
    body: String,
    in_reply_to: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_work_item_comment_for(
            &expand_home(&cwd),
            &repo,
            &kind,
            number,
            &body,
            &in_reply_to,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Merge or change the lifecycle state of a GitHub pull request via `gh`.
#[tauri::command]
pub async fn git_github_pr_action(
    cwd: String,
    repo: String,
    number: i64,
    action: String,
    head: Option<String>,
) -> Result<GitHubWorkItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_pr_action_for(&expand_home(&cwd), &repo, number, &action, head.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrFile {
    pub path: String,
    pub additions: i64,
    pub deletions: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrDiff {
    pub additions: i64,
    pub deletions: i64,
    pub files: Vec<GitHubPrFile>,
    pub patch: String,
    pub truncated: bool,
    /// The commit whose changes these are.
    pub head_ref_oid: String,
}

const MAX_PR_DIFF_BYTES: usize = 2 * 1024 * 1024;

/// Unified diff and file stats for a pull request, via `gh`.
/// When `full_context` is true, prefer a large-context `git diff` between the PR OIDs.
#[tauri::command]
pub async fn git_github_pr_diff(
    cwd: String,
    repo: String,
    number: i64,
    full_context: Option<bool>,
) -> Result<GitHubPrDiff, String> {
    let full_context = full_context.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git_github_pr_diff_for(&expand_home(&cwd), &repo, number, full_context)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrCheck {
    pub name: String,
    pub workflow: String,
    pub state: String,
    pub url: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrChecks {
    pub head_oid: String,
    pub checks: Vec<GitHubPrCheck>,
}

/// CI checks for one pull request, targeted explicitly by `repo` and `number` via `gh`.
#[tauri::command]
pub async fn git_github_pr_checks(
    cwd: String,
    repo: String,
    number: i64,
) -> Result<GitHubPrChecks, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_github_pr_checks_for(&expand_home(&cwd), &repo, number)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCheckDetails {
    steps: Vec<GitHubCheckStep>,
    annotations: Vec<GitHubCheckAnnotation>,
    notice: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct GitHubCheckStep {
    name: String,
    state: String,
    started_at: Option<String>,
    completed_at: Option<String>,
}

#[derive(Serialize, Deserialize, Debug)]
struct GitHubCheckAnnotation {
    #[serde(default)]
    path: String,
    #[serde(default, rename(deserialize = "start_line"))]
    line: u64,
    #[serde(default)]
    message: String,
    #[serde(default, rename(deserialize = "annotation_level"))]
    level: String,
}

#[tauri::command]
pub async fn git_github_check_details(
    cwd: String,
    repo: String,
    job_id: String,
) -> Result<GitHubCheckDetails, String> {
    tauri::async_runtime::spawn_blocking(move || {
        github_check_details_with(&repo, &job_id, |endpoint| {
            gh_checked(
                &expand_home(&cwd),
                &["api", "--hostname", "github.com", endpoint],
            )
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn github_check_details_with(
    repo: &str,
    job_id: &str,
    mut fetch: impl FnMut(&str) -> Result<String, String>,
) -> Result<GitHubCheckDetails, String> {
    let (owner, name) = split_github_repo(repo)?;
    // Only repository slugs and numeric IDs can enter API paths.
    if [&owner, &name].iter().any(|part| {
        matches!(part.as_str(), "." | "..")
            || !part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    }) || job_id.parse::<u64>().ok().filter(|id| *id > 0).is_none()
        || !job_id.bytes().all(|c| c.is_ascii_digit())
    {
        return Err("Invalid GitHub repository or job ID".into());
    }
    #[derive(Deserialize)]
    struct Step {
        name: String,
        status: String,
        conclusion: Option<String>,
        started_at: Option<String>,
        completed_at: Option<String>,
    }
    #[derive(Deserialize)]
    struct Job {
        id: u64,
        #[serde(default)]
        steps: Vec<Step>,
        check_run_url: Option<String>,
    }
    let prefix = format!("repos/{owner}/{name}");
    let json = fetch(&format!("{prefix}/actions/jobs/{job_id}"))?;
    let job: Job = serde_json::from_str(&json).map_err(|error| error.to_string())?;
    if job.id.to_string() != job_id {
        return Err("GitHub returned a different job".into());
    }
    let mut details = GitHubCheckDetails {
        steps: job
            .steps
            .into_iter()
            .map(|step| GitHubCheckStep {
                name: step.name,
                state: github_check_state(
                    &step.status,
                    step.conclusion.as_deref().unwrap_or_default(),
                ),
                started_at: step.started_at,
                completed_at: step.completed_at,
            })
            .collect(),
        annotations: vec![],
        notice: None,
    };
    let check_prefix = format!("https://api.github.com/{prefix}/check-runs/");
    let check_id = job
        .check_run_url
        .as_deref()
        .and_then(|value| value.strip_prefix(&check_prefix))
        .filter(|value| !value.is_empty() && value.bytes().all(|c| c.is_ascii_digit()));
    if let Some(check_id) = check_id {
        let annotations = fetch(&format!(
            "{prefix}/check-runs/{check_id}/annotations?per_page=100"
        ))
        .and_then(|json| {
            serde_json::from_str::<Vec<GitHubCheckAnnotation>>(&json)
                .map_err(|error| error.to_string())
        });
        match annotations {
            Ok(annotations) => {
                if annotations.len() == 100 {
                    details.notice = Some(
                        "Showing the first 100 annotations. View the full log on GitHub for more."
                            .into(),
                    );
                }
                details.annotations = annotations;
            }
            Err(_) => {
                details.notice =
                    Some("Could not load error annotations. View the full log on GitHub.".into())
            }
        }
    } else {
        details.notice =
            Some("Error annotations are unavailable. View the full log on GitHub.".into());
    }
    Ok(details)
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
    pub current: Option<String>,
    pub detached: bool,
    pub branches: Vec<GitBranchEntry>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchEntry {
    pub name: String,
    pub current: bool,
    pub remote: Option<String>,
}

/// Local branches, plus remote-only branches that can be checked out.
#[tauri::command]
pub async fn git_branches(cwd: String) -> Result<GitBranches, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(git_branches_for(&expand_home(&cwd))))
        .await
        .map_err(|e| e.to_string())?
}

/// Switch to an existing local branch, or create a local tracking branch from a remote.
#[tauri::command]
pub async fn git_checkout(
    cwd: String,
    name: String,
    remote: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_checkout_for(&expand_home(&cwd), &name, remote.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Create a branch from HEAD and switch to it.
#[tauri::command]
pub async fn git_create_branch(cwd: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_create_branch_for(&expand_home(&cwd), &name))
        .await
        .map_err(|e| e.to_string())?
}

/// Stash tracked and untracked local changes so a checkout can proceed.
#[tauri::command]
pub async fn git_stash(cwd: String, message: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_stash_for(&expand_home(&cwd), message.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn git_diff_stats_for(root: &Path) -> GitDiffStats {
    if !git_is_work_tree(root) {
        return GitDiffStats::default();
    }
    let mut files: HashMap<String, FileAcc> = HashMap::new();
    if let Some(text) = git_run(
        root,
        &[
            "diff",
            "-z",
            "--no-ext-diff",
            "--numstat",
            "HEAD",
            "--",
            ".",
        ],
    ) {
        add_numstat_map(&text, &mut files);
    } else {
        if let Some(text) = git_run(
            root,
            &["diff", "-z", "--no-ext-diff", "--numstat", "--", "."],
        ) {
            add_numstat_map(&text, &mut files);
        }
        if let Some(text) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--no-ext-diff",
                "--cached",
                "--numstat",
                "--",
                ".",
            ],
        ) {
            add_numstat_map(&text, &mut files);
        }
    }
    add_untracked_map(root, &mut files);
    let mut additions = 0i64;
    let mut deletions = 0i64;
    for acc in files.values() {
        additions += acc.additions;
        deletions += acc.deletions;
    }
    GitDiffStats {
        files: files.len() as i64,
        additions,
        deletions,
    }
}

#[derive(Clone, Default)]
struct FileAcc {
    additions: i64,
    deletions: i64,
    untracked: bool,
    staged: bool,
    unstaged: bool,
}

pub(crate) fn git_diff_index_for(root: &Path) -> GitDiffIndex {
    git_diff_index_with(root, true)
}

/// File list + counts only. Skips ahead/behind/remote lookups used by Git chrome.
pub(crate) fn git_diff_files_for(root: &Path) -> GitDiffIndex {
    git_diff_index_with(root, false)
}

fn git_diff_index_with(root: &Path, include_sync: bool) -> GitDiffIndex {
    let mut files: HashMap<String, FileAcc> = HashMap::new();
    let mut statuses: HashMap<String, &'static str> = HashMap::new();

    if let Some(text) = git_run(
        root,
        &[
            "diff",
            "-z",
            "--relative",
            "--no-ext-diff",
            "--numstat",
            "HEAD",
            "--",
            ".",
        ],
    ) {
        add_numstat_map(&text, &mut files);
        if let Some(names) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--relative",
                "--no-ext-diff",
                "--name-status",
                "--no-renames",
                "HEAD",
                "--",
                ".",
            ],
        ) {
            add_name_status(&names, &mut statuses);
        }
    } else {
        if let Some(text) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--relative",
                "--no-ext-diff",
                "--numstat",
                "--",
                ".",
            ],
        ) {
            add_numstat_map(&text, &mut files);
        }
        if let Some(text) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--relative",
                "--no-ext-diff",
                "--cached",
                "--numstat",
                "--",
                ".",
            ],
        ) {
            add_numstat_map(&text, &mut files);
        }
        if let Some(names) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--relative",
                "--no-ext-diff",
                "--name-status",
                "--no-renames",
                "--",
                ".",
            ],
        ) {
            add_name_status(&names, &mut statuses);
        }
        if let Some(names) = git_run(
            root,
            &[
                "diff",
                "-z",
                "--relative",
                "--no-ext-diff",
                "--cached",
                "--name-status",
                "--no-renames",
                "--",
                ".",
            ],
        ) {
            add_name_status(&names, &mut statuses);
        }
    }
    add_untracked_map(root, &mut files);
    mark_cached_and_unstaged(root, &mut files);

    let mut out = Vec::with_capacity(files.len());
    let mut additions = 0i64;
    let mut deletions = 0i64;
    for (relative, acc) in files {
        additions += acc.additions;
        deletions += acc.deletions;
        let abs = root.join(&relative);
        let status = if acc.untracked {
            "untracked"
        } else if let Some(status) = statuses.get(&relative) {
            *status
        } else if std::fs::symlink_metadata(&abs).is_err() {
            "deleted"
        } else {
            "modified"
        };
        out.push(GitChangedFile {
            path: path_to_js(&abs),
            relative,
            status: status.to_string(),
            additions: acc.additions,
            deletions: acc.deletions,
            staged: acc.staged,
            unstaged: acc.untracked || acc.unstaged,
        });
    }
    out.sort_by(|a, b| a.relative.cmp(&b.relative));
    let sync = if include_sync {
        git_sync_for(root)
    } else {
        GitSync::default()
    };
    GitDiffIndex {
        branch: git_branch(root),
        head: git_stdout(root, &["rev-parse", "HEAD"]),
        files: out,
        additions,
        deletions,
        remote: sync.remote,
        upstream: sync.upstream,
        default_branch: sync.default_branch,
        ahead: sync.ahead,
        behind: sync.behind,
        ahead_of_default: sync.ahead_of_default,
        head_pushed: sync.head_pushed,
    }
}

fn add_numstat_map(text: &str, files: &mut HashMap<String, FileAcc>) {
    // `git diff -z --numstat` ends each record with NUL. A rename is
    // `add <TAB> del <TAB> <NUL> old <NUL> new <NUL>`; every other record is
    // `add <TAB> del <TAB> path <NUL>`. The path itself may contain spaces,
    // quotes, tabs, or non-ASCII bytes, which a newline listing would C-quote.
    let mut fields = text.split('\0');
    while let Some(record) = fields.next() {
        if record.is_empty() {
            continue;
        }
        let mut parts = record.splitn(3, '\t');
        let Some(add) = parts.next() else { continue };
        let Some(del) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        let path = if path.is_empty() {
            let _previous = fields.next();
            match fields.next() {
                Some(destination) if !destination.is_empty() => destination,
                _ => continue,
            }
        } else {
            path
        };
        // By exactly this name: spaces at its ends and " => " belong to it.
        let relative = path.to_string();
        if relative.is_empty() {
            continue;
        }
        let entry = files.entry(relative).or_default();
        if add != "-" && del != "-" {
            entry.additions += add.parse::<i64>().unwrap_or(0);
            entry.deletions += del.parse::<i64>().unwrap_or(0);
        }
    }
}

fn add_name_status(text: &str, statuses: &mut HashMap<String, &'static str>) {
    // `--no-renames -z` is `status <NUL> path <NUL>`, repeated.
    let mut fields = text.split('\0');
    while let Some(code) = fields.next() {
        if code.is_empty() {
            continue;
        }
        let Some(path) = fields.next() else {
            break;
        };
        let status = match code.as_bytes().first() {
            Some(b'A') => "added",
            Some(b'D') => "deleted",
            Some(b'M' | b'T') => "modified",
            _ => continue,
        };
        let relative = path.to_string();
        if !relative.is_empty() {
            statuses.insert(relative, status);
        }
    }
}

const MAX_UNTRACKED_BYTES: u64 = 1024 * 1024;

fn add_untracked_map(root: &Path, files: &mut HashMap<String, FileAcc>) {
    let Some(stdout) = git_run(
        root,
        &["ls-files", "-o", "--exclude-standard", "-z", "--", "."],
    ) else {
        return;
    };
    for rel in stdout.split('\0') {
        if rel.is_empty() {
            continue;
        }
        let relative = path_to_js(Path::new(rel));
        let entry = files.entry(relative.clone()).or_default();
        entry.untracked = true;
        if entry.additions == 0 {
            entry.additions = text_line_count(root, rel);
        }
    }
}

fn text_line_count(root: &Path, relative: &str) -> i64 {
    let mut bytes = Vec::new();
    match find(root, Path::new(relative)) {
        Ok(Found::Link(target)) => bytes = target,
        Ok(Found::File(file)) => {
            if file.take(MAX_UNTRACKED_BYTES + 1).read_to_end(&mut bytes).is_err() {
                return 0;
            }
        }
        _ => return 0,
    }
    if bytes.is_empty() || bytes.len() as u64 > MAX_UNTRACKED_BYTES || bytes.contains(&0) {
        return 0;
    }
    let mut lines = 1i64;
    for byte in &bytes {
        if *byte == b'\n' {
            lines += 1;
        }
    }
    if bytes.last() == Some(&b'\n') {
        lines -= 1;
    }
    lines
}

fn mark_cached_and_unstaged(root: &Path, files: &mut HashMap<String, FileAcc>) {
    if let Some(names) = git_run(
        root,
        &[
            "diff",
            "-z",
            "--relative",
            "--cached",
            "--name-only",
            "--no-renames",
            "--",
            ".",
        ],
    ) {
        for line in names.split('\0') {
            let relative = line.to_string();
            if !relative.is_empty() {
                files.entry(relative).or_default().staged = true;
            }
        }
    }
    if let Some(names) = git_run(
        root,
        &[
            "diff",
            "-z",
            "--relative",
            "--name-only",
            "--no-renames",
            "--",
            ".",
        ],
    ) {
        for line in names.split('\0') {
            let relative = line.to_string();
            if !relative.is_empty() {
                files.entry(relative).or_default().unstaged = true;
            }
        }
    }
}

fn git_file_diff_for(root: &Path, relative: &str, staged: bool) -> Result<GitFileDiff, String> {
    let relative = resolve_repo_path(root, relative)?;
    let abs = root.join(&relative);
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }

    // `./`: from this folder, which may be inside the repository. `:0:`, or a name such as `1:a` is read as another stage.
    let index_spec = format!(":0:./{relative}");
    let named = name_settings(root, &relative)?;
    let blob = |spec: &str| git_output(root, &with(named, &["cat-file", "-p", spec]));
    let here = find(root, Path::new(&relative));
    let link = matches!(here, Ok(Found::Link(_)));
    let (original, current) = if staged {
        let head_spec = format!("HEAD:./{relative}");
        (blob(&head_spec), blob(&index_spec))
    } else {
        // As git has it: a link is the path in it, and never what is there.
        let current = match here {
            Ok(Found::Link(target)) => Some(target),
            Ok(Found::File(file)) => {
                let mut bytes = Vec::new();
                let read = file.take(MAX_TEXT_FILE_BYTES + 1).read_to_end(&mut bytes);
                Some(read.map(|_| bytes).unwrap_or_default())
            }
            Ok(Found::Nothing | Found::Other) => None,
            Err(_) => Some(Vec::new()),
        };
        (blob(&index_spec), current)
    };
    let had_original = original.is_some();
    let had_current = current.is_some();
    let orig = original.unwrap_or_default();
    let current = current.unwrap_or_default();
    // Text in another encoding too: a part of it that is staged would put U+FFFD for what cannot be read here.
    let binary = [&orig, &current].iter().any(|bytes| bytes.contains(&0) || std::str::from_utf8(bytes).is_err());
    let too_large =
        orig.len() as u64 > MAX_TEXT_FILE_BYTES || current.len() as u64 > MAX_TEXT_FILE_BYTES;
    let status = if !had_original && had_current {
        if staged {
            "added"
        } else {
            "untracked"
        }
    } else if had_original && !had_current {
        "deleted"
    } else {
        "modified"
    };
    let (original_text, current_text) = if binary || too_large {
        (String::new(), String::new())
    } else {
        (
            String::from_utf8_lossy(&orig).into_owned(),
            String::from_utf8_lossy(&current).into_owned(),
        )
    };
    Ok(GitFileDiff {
        path: path_to_js(&abs),
        relative,
        status: status.to_string(),
        original: original_text,
        current: current_text,
        binary,
        too_large,
        link,
    })
}

/// Tips for the Graph filter: current HEAD, its upstream, and
/// the repo default branch. Omits `refs/stash` and unmerged local branches.
fn git_history_tips(root: &Path) -> Vec<String> {
    let mut tips = vec!["HEAD".to_string()];
    if git_stdout(root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_some() {
        tips.push("@{upstream}".to_string());
    }
    if let Some(remote) = git_remote_name(root) {
        if let Some(branch) = git_default_branch(root, Some(remote.as_str())) {
            let spec = format!("refs/remotes/{remote}/{branch}");
            if git_ref_exists(root, &spec) {
                tips.push(spec);
            }
        }
    }
    tips
}

fn git_history_for(root: &Path, limit: Option<u32>) -> Result<GitHistory, String> {
    if !git_is_work_tree(root) {
        return Ok(GitHistory::default());
    }
    let n = limit
        .unwrap_or(GIT_HISTORY_DEFAULT)
        .clamp(1, GIT_HISTORY_MAX);
    let count = n.to_string();
    let head = git_stdout(root, &["rev-parse", "HEAD"]);
    let remotes = git_remote_names(root);
    let tips = git_history_tips(root);
    let mut args = vec![
        "log".to_string(),
        "--topo-order".to_string(),
        "--decorate=short".to_string(),
        "--max-count".to_string(),
        count,
        "--format=%H%x00%h%x00%P%x00%an%x00%at%x00%D%x00%s%x1e".to_string(),
    ];
    args.extend(tips);
    let args_ref: Vec<&str> = args.iter().map(String::as_str).collect();
    let Some(text) = git_run(root, &args_ref) else {
        return Ok(GitHistory {
            head,
            commits: Vec::new(),
        });
    };
    Ok(GitHistory {
        commits: parse_git_history_log(&text, head.as_deref(), &remotes),
        head,
    })
}

fn parse_git_history_log(
    text: &str,
    head: Option<&str>,
    remotes: &[String],
) -> Vec<GitHistoryCommit> {
    let mut commits = Vec::new();
    for record in text.split('\u{1e}') {
        let record = record.trim();
        if record.is_empty() {
            continue;
        }
        let mut fields = record.split('\0');
        let Some(sha) = fields.next() else { continue };
        let Some(short_sha) = fields.next() else {
            continue;
        };
        let Some(parents) = fields.next() else {
            continue;
        };
        let Some(author) = fields.next() else {
            continue;
        };
        let Some(timestamp) = fields.next() else {
            continue;
        };
        let Some(decorations) = fields.next() else {
            continue;
        };
        let subject = fields.next().unwrap_or("");
        if sha.is_empty() {
            continue;
        }
        let (is_head, refs) = parse_git_decorations(decorations, head, sha, remotes);
        commits.push(GitHistoryCommit {
            sha: sha.to_string(),
            short_sha: if short_sha.is_empty() {
                sha.chars().take(7).collect()
            } else {
                short_sha.to_string()
            },
            parents: parents.split_whitespace().map(str::to_string).collect(),
            author: author.to_string(),
            timestamp: timestamp.parse().unwrap_or(0),
            subject: subject.to_string(),
            refs,
            head: is_head,
        });
    }
    commits
}

fn parse_git_decorations(
    raw: &str,
    head: Option<&str>,
    sha: &str,
    remotes: &[String],
) -> (bool, Vec<GitHistoryRef>) {
    let mut is_head = head == Some(sha);
    let mut refs = Vec::new();
    for part in raw.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some(name) = part.strip_prefix("HEAD -> ") {
            is_head = true;
            if !name.is_empty() {
                refs.push(GitHistoryRef {
                    name: name.to_string(),
                    kind: "local".into(),
                });
            }
        } else if part == "HEAD" {
            is_head = true;
        } else if let Some(tag) = part.strip_prefix("tag: ") {
            if !tag.is_empty() {
                refs.push(GitHistoryRef {
                    name: tag.to_string(),
                    kind: "tag".into(),
                });
            }
        } else if part.ends_with("/HEAD") {
            continue;
        } else if remotes
            .iter()
            .any(|remote| part == remote || part.starts_with(&format!("{remote}/")))
        {
            refs.push(GitHistoryRef {
                name: part.to_string(),
                kind: "remote".into(),
            });
        } else {
            refs.push(GitHistoryRef {
                name: part.to_string(),
                kind: "local".into(),
            });
        }
    }
    (is_head, refs)
}

fn git_remote_names(root: &Path) -> Vec<String> {
    git_run(root, &["remote"])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.starts_with('-'))
        .map(str::to_string)
        .collect()
}

fn git_peel_commit(root: &Path, spec: &str) -> Result<String, String> {
    let spec = spec.trim();
    if spec.len() < 4 || spec.len() > 40 || !spec.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid commit".into());
    }
    let peeled = format!("{spec}^{{commit}}");
    git_stdout(root, &["rev-parse", "--verify", &peeled]).ok_or_else(|| "Unknown commit".into())
}

fn git_commit_files_for(root: &Path, sha: &str) -> Result<Vec<GitChangedFile>, String> {
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }
    let sha = git_peel_commit(root, sha)?;
    let mut files: HashMap<String, FileAcc> = HashMap::new();
    let mut statuses: HashMap<String, &'static str> = HashMap::new();
    if let Some(text) = git_run(
        root,
        &[
            "diff-tree",
            "-z",
            "--no-commit-id",
            "-r",
            "--root",
            "--no-renames",
            "--numstat",
            &sha,
        ],
    ) {
        add_numstat_map(&text, &mut files);
    }
    if let Some(names) = git_run(
        root,
        &[
            "diff-tree",
            "-z",
            "--no-commit-id",
            "-r",
            "--root",
            "--no-renames",
            "--name-status",
            &sha,
        ],
    ) {
        add_name_status(&names, &mut statuses);
    }
    let mut out = Vec::with_capacity(files.len().max(statuses.len()));
    let mut seen = HashSet::new();
    // `diff-tree` names files from the top of the repository, also when the project is a folder in it.
    let top = git_top(root)?;
    for (relative, acc) in files {
        seen.insert(relative.clone());
        let status = statuses.get(&relative).copied().unwrap_or("modified");
        out.push(GitChangedFile {
            path: path_to_js(&top.join(&relative)),
            relative,
            status: status.to_string(),
            additions: acc.additions,
            deletions: acc.deletions,
            staged: false,
            unstaged: false,
        });
    }
    for (relative, status) in statuses {
        if seen.contains(&relative) {
            continue;
        }
        out.push(GitChangedFile {
            path: path_to_js(&top.join(&relative)),
            relative,
            status: status.to_string(),
            additions: 0,
            deletions: 0,
            staged: false,
            unstaged: false,
        });
    }
    out.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(out)
}

fn git_commit_file_diff_for(root: &Path, sha: &str, relative: &str) -> Result<GitFileDiff, String> {
    let relative = resolve_repo_path(root, relative)?;
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }
    let sha = git_peel_commit(root, sha)?;
    let parent = git_stdout(root, &["rev-parse", "--verify", &format!("{sha}^")]);
    // The name is the commit's own, from `git_commit_files_for`.
    let blob = |spec: &str| git_output(root, &with(EXACT_NAMES, &["cat-file", "-p", spec]));
    let original_bytes = match &parent {
        Some(parent) => blob(&format!("{parent}:{relative}")).unwrap_or_default(),
        None => Vec::new(),
    };
    let current_bytes = blob(&format!("{sha}:{relative}")).unwrap_or_default();
    let binary = original_bytes.contains(&0) || current_bytes.contains(&0);
    let too_large = original_bytes.len() as u64 > MAX_TEXT_FILE_BYTES
        || current_bytes.len() as u64 > MAX_TEXT_FILE_BYTES;
    let status = if original_bytes.is_empty() && !current_bytes.is_empty() {
        "added"
    } else if !original_bytes.is_empty() && current_bytes.is_empty() {
        "deleted"
    } else {
        "modified"
    };
    let (original, current) = if binary || too_large {
        (String::new(), String::new())
    } else {
        (
            String::from_utf8_lossy(&original_bytes).into_owned(),
            String::from_utf8_lossy(&current_bytes).into_owned(),
        )
    };
    Ok(GitFileDiff {
        path: path_to_js(&git_top(root)?.join(&relative)),
        relative,
        status: status.to_string(),
        original,
        current,
        binary,
        too_large,
        link: false,
    })
}

/// One at a time, so that what is staged stays what a comparison found.
static INDEX_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn hold_index_writes() -> std::sync::MutexGuard<'static, ()> {
    INDEX_WRITES.lock().unwrap_or_else(|e| e.into_inner())
}

fn git_stage_file_for(root: &Path, relative: &str) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    let _one = hold_index_writes();
    let relative = resolve_repo_path(root, relative)?;
    git_checked(root, &with(name_settings(root, &relative)?, &["--literal-pathspecs", "add", "--", &relative]))
}

/// `shown`: the staged text that the diff on the screen began from. `contents` was made from it and replaces all of it,
/// so what was staged since would be gone.
fn git_stage_contents_for(root: &Path, relative: &str, contents: &[u8], shown: Option<&str>) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    let _one = hold_index_writes();
    let relative = resolve_repo_path(root, relative)?;
    let named = name_settings(root, &relative)?;
    let staged = git_output(root, &with(named, &["cat-file", "-p", &format!(":0:./{relative}")])).unwrap_or_default();
    let mode = git_index_mode(root, named, &relative).unwrap_or_else(|| "100644".into());
    let mut here = Vec::new();
    let link = match find(root, Path::new(&relative)) {
        Ok(Found::File(mut file)) => file.read_to_end(&mut here).is_err(),
        Ok(Found::Link(_)) => true,
        _ => false,
    };
    if link || mode == "120000" {
        return Err("This is a symbolic link, so a part of it cannot be staged. Stage the whole file.".into());
    }
    if [&staged, &here].iter().any(|bytes| std::str::from_utf8(bytes).is_err()) {
        return Err("This file is not UTF-8 text, so a part of it cannot be staged without damage. Stage the whole file.".into());
    }
    if let Some(shown) = shown {
        let lines = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
        if lines(&String::from_utf8_lossy(&staged)) != lines(shown) {
            return Err("What is staged of this file changed meanwhile. Look at the new changes and stage again.".into());
        }
    }
    if contents.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err("File too large".into());
    }
    let hash = git_hash_object(root, &relative, contents)?;
    // `--cacheinfo` takes the name from the top of the repository, also when the project is a folder in it.
    let name = format!("{}{relative}", git_prefix(root)?);
    exact_name(&name)?;
    git_checked(root, &with(named, &["update-index", "--add", "--cacheinfo", &mode, &hash, &name]))
}

fn git_index_mode(root: &Path, named: &[&str], relative: &str) -> Option<String> {
    let out = git_run(root, &with(named, &["--literal-pathspecs", "ls-files", "--stage", "--", relative]))?;
    let mode = out.lines().next()?.split_whitespace().next()?;
    if mode.len() == 6 && mode.bytes().all(|b| b.is_ascii_digit()) {
        Some(mode.to_string())
    } else {
        None
    }
}

fn git_hash_object(root: &Path, relative: &str, contents: &[u8]) -> Result<String, String> {
    let mut cmd = git_cmd();
    cmd.arg("--no-pager")
        .arg("-C")
        .arg(root)
        .args(["hash-object", "-w", "--path", relative, "--stdin"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    // The path chooses the filter that the bytes go through.
    let mut cmd = crate::git_harden::contain(&cmd)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "hash-object stdin".to_string())?;
    stdin.write_all(contents).map_err(|e| e.to_string())?;
    drop(stdin);
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let msg = stderr.trim();
        if !msg.is_empty() {
            return Err(msg.to_string());
        }
        let msg = stdout.trim();
        if !msg.is_empty() {
            return Err(msg.to_string());
        }
        return Err("git hash-object failed".into());
    }
    let hash = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if hash.len() != 40 && hash.len() != 64 {
        return Err("git hash-object returned an invalid hash".into());
    }
    Ok(hash)
}

fn git_unstage_file_for(root: &Path, relative: &str) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    let _one = hold_index_writes();
    let relative = resolve_repo_path(root, relative)?;
    git_checked(
        root,
        &with(name_settings(root, &relative)?, &["--literal-pathspecs", "restore", "--staged", "--", &relative]),
    )
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardVersion {
    relative: String,
    version: Option<String>,
    /// Why it cannot be discarded.
    problem: Option<String>,
}

const MISSING: &str = "missing";

/// The file itself, and not one behind a linked folder.
fn discard_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    exact_name(relative)?;
    let parts = relative.trim_end_matches('/');
    if parts.is_empty()
        || parts.starts_with('/')
        || parts.contains('\0')
        || parts.split('/').any(|part| part.is_empty() || part == "." || part == ".." || part.eq_ignore_ascii_case(".git"))
    {
        return Err("Invalid path".into());
    }
    let abs = root.join(parts);
    // A folder on the way that is a link would lead to a file of another place.
    let mut parent = abs.parent().ok_or("Invalid path")?;
    while !parent.exists() {
        parent = parent.parent().ok_or("Invalid path")?;
    }
    let real = |path: &Path| std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()));
    if real(parent)? != real(root)?.join(parent.strip_prefix(root).map_err(|_| "Invalid path")?) {
        return Err(format!("{relative} is behind a linked folder, so it was not discarded."));
    }
    Ok(abs)
}

/// What is at `path`: its kind, its mode and a hash of its bytes. Nothing there is a version too; what cannot be
/// read is an error, and never the same as anything.
fn file_version(path: &Path, name: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let failed = |e: std::io::Error| format!("{name} could not be read, so it was not discarded: {e}");
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return Ok(MISSING.into()),
        Err(e) => return Err(failed(e)),
    };
    let mut hash = Sha256::new();
    if meta.file_type().is_symlink() {
        hash.update(std::fs::read_link(path).map_err(failed)?.as_os_str().as_encoded_bytes());
        return Ok(format!("link:{:x}", hash.finalize()));
    }
    if meta.is_dir() {
        return Err(format!("{name} is a folder, often another repository, so it was not discarded. Delete it in the Finder if you no longer need it."));
    }
    if !meta.is_file() {
        return Err(format!("{name} is not an ordinary file, so it was not discarded."));
    }
    #[cfg(unix)]
    let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o7777;
    #[cfg(not(unix))]
    let mode = 0;
    std::io::copy(&mut crate::nofollow::open(path).map_err(failed)?, &mut hash).map_err(failed)?;
    Ok(format!("file:{mode:o}:{:x}", hash.finalize()))
}

/// Moves `from` to `to`, and fails where something is there already.
pub(crate) fn rename_to_free(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let text = |path: &Path| std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other);
        let (source, target) = (text(from)?, text(to)?);
        if unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) } == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
            return Err(error);
        }
    }
    // An external drive without that call, or another system. A link cannot replace anything either.
    match std::fs::hard_link(from, to) {
        Ok(()) => return std::fs::remove_file(from),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => return Err(e),
        Err(_) => {}
    }
    if std::fs::symlink_metadata(to).is_ok() {
        return Err(ErrorKind::AlreadyExists.into());
    }
    std::fs::rename(from, to)
}

/// Whether git tracks it. No answer is not "untracked": that would delete the file.
fn is_tracked(root: &Path, relative: &str) -> Result<bool, String> {
    let unknown = "Git could not say whether the file is tracked, so it was not discarded.";
    let tracked = git_output(root, &with(name_settings(root, relative)?, &["--literal-pathspecs", "ls-files", "-z", "--", relative]))
        .map(|names| !names.is_empty())
        .ok_or(unknown)?;
    if !tracked {
        if let Some(name) = other_spelling(root, relative).ok_or(unknown)? {
            return Err(format!("{relative} is the same file as {name}, which Git tracks, so it was not discarded here. Use the line of {name}."));
        }
    }
    Ok(tracked)
}

/// What the person is asked about: what the file holds, and whether it will be restored or deleted.
fn agreed_version(tracked: bool, held: &str) -> String {
    format!("{}:{held}", if tracked { "tracked" } else { "untracked" })
}

fn discard_version(root: &Path, relative: &str) -> Result<String, String> {
    let abs = discard_path(root, relative)?;
    Ok(agreed_version(is_tracked(root, relative)?, &file_version(&abs, relative)?))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DiscardStep {
    Compared,
    MovedAside,
}

fn git_discard_file_for(root: &Path, relative: &str, version: &str) -> Result<Option<String>, String> {
    git_discard_file_with(root, relative, version, |_| ())
}

/// The file is moved aside first and looked at there, where nobody writes by its name any more. Only when it is the
/// version that was agreed to is it restored or deleted; otherwise it is moved back.
fn git_discard_file_with(
    root: &Path,
    relative: &str,
    version: &str,
    mut at: impl FnMut(DiscardStep),
) -> Result<Option<String>, String> {
    crate::git_settings::ask_first(root)?;
    // The app's own saves wait.
    let _one = TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let abs = discard_path(root, relative)?;
    let changed = || Ok(Some(format!("{relative} changed since you were asked, so it was not discarded.")));
    let tracked = is_tracked(root, relative)?;
    let held = file_version(&abs, relative)?;
    if agreed_version(tracked, &held) != version {
        return changed();
    }
    at(DiscardStep::Compared);
    // Does not write over a file: one that was made meanwhile stays.
    let named = name_settings(root, relative)?;
    let restore = || git_checked(root, &with(named, &["checkout-index", "--", relative]));
    if held == MISSING {
        if !tracked {
            return Ok(None);
        }
        return match restore() {
            Err(_) if std::fs::symlink_metadata(&abs).is_ok() => changed(),
            result => result.map(|()| None),
        };
    }
    let name = abs.file_name().unwrap_or_default().to_string_lossy();
    let short: String = name.chars().take(40).collect();
    let aside_name = format!(".ante-discard-{}-{short}", Uuid::new_v4().simple());
    let aside = abs.with_file_name(&aside_name);
    // Without the name of the person's file. After a crash the moved file is found by this.
    let id = &aside_name[..aside_name.len() - short.len() - 1];
    crate::app_log::info("discard.moving_aside", serde_json::json!({ "as": id }));
    std::fs::rename(&abs, &aside).map_err(|e| format!("{relative} was not discarded: {e}"))?;
    at(DiscardStep::MovedAside);
    let back = |why: String| match rename_to_free(&aside, &abs) {
        Ok(()) => why,
        Err(_) => {
            crate::app_log::warn("discard.left_aside", serde_json::json!({ "as": id }));
            format!("{why} Another file took its place meanwhile, so it is kept beside it as {aside_name}.")
        }
    };
    match file_version(&aside, relative) {
        Ok(now) if now == held => {}
        Ok(_) => return Ok(Some(back(format!("{relative} changed since you were asked, so it was not discarded.")))),
        Err(problem) => return Err(back(problem)),
    }
    let mut kept = None;
    if tracked {
        if let Err(problem) = restore() {
            if std::fs::symlink_metadata(&abs).is_err() {
                return Err(back(format!("{relative} was not discarded: {problem}")));
            }
            // What was agreed to goes, and what is there now was written since.
            kept = changed()?;
        }
    }
    std::fs::remove_file(&aside).map_err(|e| format!("{relative} was discarded, but its old version is still there as {aside_name}: {e}"))?;
    Ok(kept)
}

fn git_staged_context_for(root: &Path) -> Result<GitStagedContext, String> {
    let mut summary = git_run(root, &["diff", "--cached", "--stat", "--", "."]).unwrap_or_default();
    let mut patch =
        git_run(root, &["diff", "--cached", "--no-ext-diff", "--", "."]).unwrap_or_default();

    if summary.trim().is_empty() && patch.trim().is_empty() {
        summary = git_run(root, &["diff", "HEAD", "--stat", "--", "."]).unwrap_or_default();
        patch = git_run(root, &["diff", "HEAD", "--no-ext-diff", "--", "."]).unwrap_or_default();
        if let Some(untracked) = git_run(root, &["ls-files", "--others", "--exclude-standard"]) {
            let names = untracked.trim();
            if !names.is_empty() {
                if !summary.trim().is_empty() {
                    summary.push('\n');
                }
                summary.push_str("Untracked files:\n");
                summary.push_str(names);
            }
        }
    }

    if summary.trim().is_empty() && patch.trim().is_empty() {
        return Err("No changes to summarize".into());
    }

    Ok(GitStagedContext {
        branch: git_branch(root),
        summary,
        patch,
    })
}

fn git_locate_file(path: &Path) -> Result<Option<GitFileLocation>, String> {
    if !path.is_absolute() || path.as_os_str().to_string_lossy().contains('\0') {
        return Err("Invalid file path".into());
    }
    let mut parent = path.parent().ok_or("Invalid file path")?;
    while !parent.is_dir() {
        parent = parent.parent().ok_or("File has no existing parent")?;
    }
    // Canonicalize parents rather than the file: deleted files still have a
    // location, and a tracked symlink belongs to the checkout holding the link.
    let directory = std::fs::canonicalize(parent).map_err(|e| e.to_string())?;
    let actual = directory.join(path.strip_prefix(parent).map_err(|e| e.to_string())?);
    // git-contain: exempt (rev-parse --show-toplevel)
    let mut cmd = git_cmd();
    cmd.args(["-C"])
        .arg(&directory)
        .args(["rev-parse", "--show-toplevel"]);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr);
        return if error.contains("not a git repository") {
            Ok(None)
        } else {
            Err(error.trim().into())
        };
    }
    let top = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
    let top = Path::new(top.trim_end_matches(['\r', '\n']));
    let repo = std::fs::canonicalize(top).map_err(|e| e.to_string())?;
    let relative = actual.strip_prefix(&repo).map_err(|e| e.to_string())?;
    Ok(Some(GitFileLocation {
        // Git supplies a usable Windows path without canonicalize's verbatim prefix.
        root: path_to_js(top),
        relative: path_to_js(relative),
    }))
}

/// A selection names literal files in exactly one checkout, never a directory
/// or a pathspec that can widen the commit to other files or repositories.
fn git_selected_paths(root: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("Select at least one file".into());
    }
    let canonical_root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut selected = Vec::new();
    for path in paths {
        exact_name(path)?;
        let relative = path_to_js(Path::new(path));
        if relative.contains('\0')
            || Path::new(&relative).is_absolute()
            || Path::new(&relative)
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
            || relative.split('/').any(|part| {
                part.is_empty() || matches!(part, "." | "..") || part.eq_ignore_ascii_case(".git")
            })
        {
            return Err("Invalid selected file path".into());
        }
        let target = canonical_root.join(&relative);
        let exists = match std::fs::symlink_metadata(&target) {
            Ok(entry) if entry.is_dir() => {
                return Err("Select files rather than directories".into())
            }
            Ok(_) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => return Err(error.to_string()),
        };
        let location = git_locate_file(&canonical_root.join(&relative))?
            .ok_or("Selected file is outside Git")?;
        if std::fs::canonicalize(&location.root).map_err(|e| e.to_string())? != canonical_root {
            return Err("Selected files must belong to this repository".into());
        }
        let named = name_settings(root, &relative)?;
        let tracked = git_output(root, &with(named, &["--literal-pathspecs", "ls-files", "-z", "--", &relative]))
            .ok_or("Could not validate selected files")?;
        if tracked
            .split(|byte| *byte == 0)
            .any(|entry| !entry.is_empty() && entry != relative.as_bytes())
        {
            return Err("Select files rather than directories".into());
        }
        let head_type = git_stdout(root, &with(named, &["cat-file", "-t", &format!("HEAD:{relative}")]));
        if head_type.as_deref() == Some("tree") {
            return Err("Select files rather than directories".into());
        }
        if !exists && tracked.is_empty() && head_type.as_deref() != Some("blob") {
            return Err("Selected file does not exist in this repository".into());
        }
        if !selected.contains(&relative) {
            selected.push(relative);
        }
    }
    Ok(selected)
}

fn git_commit_selected_for(root: &Path, message: &str, paths: &[String]) -> Result<(), String> {
    if message.trim().is_empty() {
        return Err("Commit message cannot be empty".into());
    }
    let paths = git_selected_paths(root, paths)?;
    let existing: Vec<&str> = paths
        .iter()
        .filter(|path| std::fs::symlink_metadata(root.join(path)).is_ok())
        .map(String::as_str)
        .collect();
    let named = names_settings(root, &paths)?;
    if !existing.is_empty() {
        let mut add = with(named, &["--literal-pathspecs", "add", "-A", "--"]);
        add.extend(existing);
        git_checked(root, &add)?;
    }
    // --only takes the chosen working-tree files and preserves every other
    // staged entry. Add existing files to make new files eligible for --only;
    // already-staged deletions no longer match `git add` but do match `commit`.
    let mut args = with(named, &["--literal-pathspecs", "commit", "--only", "--cleanup=strip", "-m", message.trim(), "--"]);
    args.extend(paths.iter().map(String::as_str));
    commit_checked(root, &args).map_err(with_signing_hint)
}

struct GitSelectionIndex(PathBuf);

impl Drop for GitSelectionIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn git_selected_context_for(root: &Path, paths: &[String]) -> Result<GitStagedContext, String> {
    crate::git_settings::ask_first(root)?;
    let paths = git_selected_paths(root, paths)?;
    let index_dir = std::env::temp_dir().join(format!("ante-git-selection-{}", Uuid::new_v4()));
    let directory = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let directory = {
        use std::os::unix::fs::DirBuilderExt;
        let mut directory = directory;
        directory.mode(0o700);
        directory
    };
    directory.create(&index_dir).map_err(|e| e.to_string())?;
    let index = GitSelectionIndex(index_dir);
    let run = |args: &[&str]| -> Result<String, String> {
        let mut cmd = git_cmd();
        cmd.arg("--literal-pathspecs")
            .arg("-C")
            .arg(root)
            .args(crate::git_harden::with_ignore_submodules(args))
            .env("GIT_INDEX_FILE", index.0.join("index"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("PATH", crate::harness::gui_search_path());
        let output = crate::git_harden::contain(&cmd)?.output().map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().into());
        }
        String::from_utf8(output.stdout).map_err(|e| e.to_string())
    };
    if git_stdout(root, &["rev-parse", "--verify", "HEAD"]).is_some() {
        run(&["read-tree", "HEAD"])?;
    } else {
        run(&["read-tree", "--empty"])?;
    }
    crate::git_harden::vet_gitlinks(root)?;
    let mut add = with(names_settings(root, &paths)?, &["add", "-A", "--"]);
    add.extend(paths.iter().map(String::as_str));
    run(&add)?;
    Ok(GitStagedContext {
        branch: git_branch(root),
        summary: run(&["diff", "--cached", "--stat", "--no-renames"])?,
        patch: run(&[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
        ])?,
    })
}

fn git_commit_for(root: &Path, message: &str) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    git_commit_args(root, message, &[])
}

/// `shown`: the commit the person chose to change. Another one there by now is somebody else's work.
fn git_commit_amend_for(root: &Path, message: &str, shown: Option<&str>) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    if shown.is_none() || git_stdout(root, &["rev-parse", "HEAD"]).as_deref() != shown {
        return Err("The last commit is no longer the one that was shown. Look at it and choose Amend again.".into());
    }
    git_commit_args(root, message, &["--amend"])
}

fn git_commit_args(root: &Path, message: &str, extra: &[&str]) -> Result<(), String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("Commit message cannot be empty".into());
    }
    let mut args = vec!["commit"];
    args.extend_from_slice(extra);
    args.extend(["--cleanup=strip", "-m", message]);
    commit_checked(root, &args).map_err(with_signing_hint)
}

/// A commit, signed in a step of its own where a phone turn may have changed the project.
fn commit_checked(root: &Path, args: &[&str]) -> Result<(), String> {
    if !crate::git_harden::signs_apart(root)? {
        return git_checked(root, args);
    }
    if let Some(step) = unfinished(root) {
        return Err(format!("A {step} is not finished here, and Ante cannot sign its commit in a project that a phone session has used. Finish it in a terminal."));
    }
    crate::git_harden::vet_gitlinks(root)?;
    let run = |args: &[&str], input: Option<&[u8]>, env: &[(&str, &str)]| {
        let mut cmd = git_cmd_for_args(args);
        cmd.arg("--no-pager").arg("-C").arg(root).args(args).env("GIT_OPTIONAL_LOCKS", "0").env("GIT_TERMINAL_PROMPT", "0").envs(env.iter().copied());
        let mut cmd = crate::git_harden::contain(&cmd)?;
        cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        if let (Some(mut to), Some(text)) = (child.stdin.take(), input) {
            // An early end of Git shows in what it answers.
            let _ = to.write_all(text);
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(out.stdout);
        }
        let (error, said) = (String::from_utf8_lossy(&out.stderr), String::from_utf8_lossy(&out.stdout));
        Err(if error.trim().is_empty() { said.trim().to_string() } else { error.trim().to_string() })
    };
    crate::git_sign::commit(&run, args)
}

/// Explain why signing fails here when the same commit works in a terminal.
fn with_signing_hint(error: String) -> String {
    if !error.contains("failed to sign") && !error.contains("ssh-keygen") {
        return error;
    }
    format!(
        "{error}\n\nGit couldn't sign this commit. Ante Desktop runs git without a terminal, \
         so your signer needs a GUI passphrase prompt (e.g. pinentry-mac) or an unlocked agent."
    )
}

fn git_head_message_for(root: &Path) -> Result<String, String> {
    git_stdout(root, &["log", "-1", "--pretty=%B"]).ok_or_else(|| "No commits yet".to_string())
}

/// The branch that is checked out. An error when it is not the one that the person was shown.
fn shown_branch(root: &Path, shown: Option<&str>) -> Result<Option<String>, String> {
    let branch = git_stdout(root, &["symbolic-ref", "-q", "HEAD"]).and_then(|name| name.strip_prefix("refs/heads/").map(str::to_string));
    // Without a branch the short name of the commit is shown.
    match shown.filter(|shown| git_branch(root).as_deref() != Some(shown)) {
        Some(shown) => Err(format!("The branch here is now {}, and no longer {shown}, which was shown. Nothing was sent. Look at it and try again.", branch.as_deref().unwrap_or("none"))),
        None => Ok(branch),
    }
}

/// Where a push of `branch` goes: the remote and the branch there, as Git's own settings say. It is named in full, so that the
/// branch that was looked at is sent, whatever `HEAD` names by then.
fn goes_out_to(root: &Path, branch: &str) -> Result<(String, String), String> {
    let set = |key: &str| git_stdout(root, &["config", "--get", key]);
    let own = |last: &str| set(&format!("branch.{branch}.{last}"));
    let (from, merge) = (own("remote"), own("merge").and_then(|name| name.strip_prefix("refs/heads/").map(str::to_string)));
    let remote = own("pushRemote").or_else(|| set("remote.pushDefault")).or_else(|| from.clone()).or_else(|| git_remote_name(root)).ok_or("No git remote to push to")?;
    let way = set("push.default").unwrap_or_else(|| "simple".into()).to_ascii_lowercase();
    let same = from.as_deref() == Some(remote.as_str());
    let to = match (way.as_str(), merge) {
        ("nothing", _) => return Err("Your Git settings say that a push without a named branch sends nothing (push.default).".into()),
        ("upstream" | "tracking", Some(merge)) if same => merge,
        ("upstream" | "tracking", _) => return Err(format!("{branch} is not connected with a branch on {remote}, which your Git settings ask for (push.default). Nothing was pushed.")),
        ("simple", Some(merge)) if same && merge != branch => return Err(format!("{branch} is connected with {merge} on {remote}, which has another name, so Git does not say where it goes. Nothing was pushed. Push it in a terminal, or set push.default to upstream.")),
        _ => branch.to_string(),
    };
    Ok((remote, to))
}

#[cfg(test)]
fn git_push_for(root: &Path) -> Result<(), String> {
    git_push_shown(root, None)
}

fn git_push_shown(root: &Path, shown: Option<&str>) -> Result<(), String> {
    crate::git_settings::ask_first_to_connect(root)?;
    let branch = shown_branch(root, shown)?;
    if let Some(step) = unfinished(root) {
        return Err(format!("A {step} is not finished here, so nothing was pushed. Finish it, or run `git {step} --abort` in a terminal."));
    }
    let connected = git_stdout(root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_some();
    if !crate::git_harden::phone_exposed_here(root) {
        if connected {
            return git_checked(root, &["push"]);
        }
        let remote = git_remote_name(root).ok_or_else(|| "No git remote to push to".to_string())?;
        return git_checked(root, &["push", "-u", &remote, "HEAD"]);
    }
    // A phone turn can write the branches here, and `HEAD`. So one branch is sent, by its name.
    let branch = branch.ok_or("No branch is checked out here, so nothing was pushed.")?;
    let (remote, to) = if connected {
        goes_out_to(root, &branch)?
    } else {
        (git_remote_name(root).ok_or("No git remote to push to")?, branch.clone())
    };
    git_checked(root, &["push", &remote, &format!("refs/heads/{branch}:refs/heads/{to}")])?;
    if connected {
        return Ok(());
    }
    // In two steps: the one that sends may not write the settings. A clone of one branch keeps no copy of others, and `branch`
    // connects only with a copy. What `push -u` writes is the same.
    let steps = if git_stdout(root, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{remote}/{branch}")]).is_some() {
        vec![vec!["branch".to_string(), format!("--set-upstream-to={remote}/{branch}"), branch.clone()]]
    } else {
        [("remote", remote.clone()), ("merge", format!("refs/heads/{branch}"))].map(|(name, value)| vec!["config".into(), "--local".into(), format!("branch.{branch}.{name}"), value]).into()
    };
    for step in steps {
        if let Err(why) = git_checked(root, &step.iter().map(String::as_str).collect::<Vec<_>>()) {
            // The branch is on the server. The next push does this again, and what comes after a push goes on.
            crate::app_log::warn("git.not_connected", serde_json::json!({ "why": why }));
            break;
        }
    }
    Ok(())
}

/// `git pull <merge_flags>`, split, so that what was fetched is compared with the files here before it is merged.
/// In a project a phone turn can have written (round 12, R11-F1) it also has to be:
/// the owner runs `fetch` (network and credentials, no worktree write, hardened so it never recurses),
/// then the integration step `merge <merge_flags> FETCH_HEAD` runs through `git_harden::contain`, under
/// `sandbox-exec` with no hooks, so a filter in a gitlinked nested repository runs with no more reach
/// than the phone turn that planted it. It knows the merge by its exact arguments.
fn git_pull_split(root: &Path, merge_flags: &[&str]) -> Result<(), String> {
    crate::git_settings::ask_first_to_connect(root)?;
    let exposed = crate::git_harden::phone_exposed_here(root);
    git_checked(root, &["fetch"])?;
    let incoming = fetched_for_merge(root)?;
    let mut args = vec!["pull"];
    args.extend_from_slice(merge_flags);
    let rebase = (!exposed && !merge_flags.contains(&"--ff-only")).then(|| pull_rebases(root)).flatten();
    // Nothing to merge, or too much: git says so itself.
    if !exposed && (incoming.is_empty() || (rebase.is_some() && incoming.len() > 1)) {
        return git_checked(root, &args);
    }
    let ancestor = |old: &str, new: &str| git_output(root, &["merge-base", "--is-ancestor", old, new]).is_some();
    let rebase = rebase.filter(|_| !ancestor("HEAD", &incoming[0]) && !ancestor(&incoming[0], "HEAD"));
    // As `pull` does: commits that the other side has dropped are not brought back.
    let from = rebase.map(|_| {
        git_stdout(root, &["merge-base", "--fork-point", "@{upstream}", "HEAD"])
            .filter(|fork| !ancestor(fork, &incoming[0]))
            .unwrap_or_else(|| incoming[0].clone())
    });
    let replayed = from.as_deref().map(|from| replayed_names(root, from, rebase == Some(Some("--rebase-merges")))).transpose()?;
    let mut taken = Vec::new();
    for commit in &incoming {
        taken.extend(in_the_way(root, commit, replayed.as_ref())?);
    }
    if !taken.is_empty() {
        let more = taken.len().saturating_sub(5);
        taken.truncate(5);
        let more = if more > 0 { format!(" and {more} more") } else { String::new() };
        return Err(format!(
            "{} their own {}{more}, and what is there now is not in Git, so nothing was merged. Move or rename yours first, then pull again.",
            if rebase.is_some() { "The incoming commits, or yours that the rebase would repeat, bring" } else { "The incoming commits bring" },
            taken.join(", ")
        ));
    }
    // A merge commit would have to be signed, and the sandbox has no key.
    if exposed && !merge_flags.contains(&"--ff-only") && !incoming.iter().all(|new| ancestor("HEAD", new) || ancestor(new, "HEAD")) && !matches!(crate::git_harden::signs_apart(root), Ok(false)) {
        return Err("Both sides have new commits, and Ante cannot sign the merge in a project that a phone session has used. Nothing was merged or pushed. Run `git pull` in a terminal, then sync again.".into());
    }
    for commit in &incoming {
        crate::git_harden::lfs_ready(root, commit)?;
    }
    let before = unfinished(root);
    let result = if let (Some(kind), Some(from)) = (rebase, &from) {
        let mut args = vec!["rebase"];
        args.extend(kind);
        args.extend(["--onto", &incoming[0], from]);
        git_checked(root, &args)
    } else {
        let mut args = vec!["merge"];
        args.extend_from_slice(merge_flags);
        args.push("FETCH_HEAD");
        git_checked(root, &args)
    };
    result.map_err(|error| match unfinished(root) {
        Some(step) if before.is_none() => {
            let next = if step == "rebase" { "run `git rebase --continue` in a terminal" } else { "commit" };
            format!("The {step} stopped halfway, and nothing was pushed. To go on, settle the files that Git names, stage them and {next}. To go back to how it was, run `git {step} --abort` in a terminal.\n\n{error}")
        }
        _ => error,
    })
}

/// The rebase or merge that waits in this checkout for the person to finish it.
fn unfinished(root: &Path) -> Option<&'static str> {
    let there = |name: &str| git_stdout(root, &["rev-parse", "--git-path", name]).is_some_and(|path| root.join(path).exists());
    if there("rebase-merge") || there("rebase-apply") {
        Some("rebase")
    } else {
        there("MERGE_HEAD").then_some("merge")
    }
}

/// Every file that a rebase of `from..HEAD` can write or delete on the way, also one that a later commit takes back.
fn replayed_names(root: &Path, from: &str, merges: bool) -> Result<BTreeSet<String>, String> {
    let range = format!("{from}..HEAD");
    let list = |args: &[&str]| git_output(root, args).ok_or("Git could not list the files of your own commits, so nothing was merged.");
    let names = |listed: Vec<u8>| -> Vec<String> {
        let names = listed.split(|byte| *byte == 0).map(|name| String::from_utf8_lossy(name).trim_start_matches('\n').to_string());
        names.filter(|name| !name.is_empty()).collect()
    };
    let mut found: BTreeSet<String> = names(list(&[
        "-c", "log.showRoot=true", "log", "--format=", "--no-relative", "--no-renames", "--no-ext-diff", "--name-only", "-m", "-z", &range,
    ])?)
    .into_iter()
    .collect();
    if merges {
        // It goes back to where a merged branch began.
        let commits = String::from_utf8_lossy(&list(&["rev-list", "--boundary", &range])?).into_owned();
        for start in commits.lines().filter_map(|line| line.strip_prefix('-')) {
            found.extend(names(list(&["ls-tree", "-r", "--full-tree", "--name-only", "-z", start])?));
        }
    }
    Ok(found)
}

fn is_object_name(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The commits that the last fetch marked for this branch.
fn fetched_for_merge(root: &Path) -> Result<Vec<String>, String> {
    let path = git_stdout(root, &["rev-parse", "--git-path", "FETCH_HEAD"]).ok_or("Git could not say what it fetched, so nothing was merged.")?;
    let listed = std::fs::read_to_string(root.join(path)).map_err(|e| format!("What was fetched could not be read, so nothing was merged: {e}"))?;
    Ok(listed.lines().filter_map(|line| line.split_once("\t\t")).map(|(commit, _)| commit.to_string()).filter(|commit| is_object_name(commit)).collect())
}

/// The options for the rebase, when this branch or all of them are set to pull with one.
fn pull_rebases(root: &Path) -> Option<Option<&'static str>> {
    let set = |key: &str| git_stdout(root, &["config", "--get", key]);
    let value = git_head_branch(root).and_then(|branch| set(&format!("branch.{branch}.rebase"))).or_else(|| set("pull.rebase"))?;
    match value.to_ascii_lowercase().as_str() {
        "" | "false" | "no" | "off" | "0" => None,
        "merges" | "m" => Some(Some("--rebase-merges")),
        _ => Some(None),
    }
}

/// What a merge of `commit` (or a rebase onto it) would write over although git does not have it. Git refuses that only
/// for files it does not ignore, and `merge --no-overwrite-ignore` only counts for a fast-forward.
/// `replayed`: for a rebase, the files of the commits that it repeats.
fn in_the_way(root: &Path, commit: &str, replayed: Option<&BTreeSet<String>>) -> Result<Vec<String>, String> {
    let list = |args: &[&str]| -> Result<BTreeSet<String>, String> {
        let listed = git_output(root, args).ok_or("Git could not compare the incoming files with yours, so nothing was merged.")?;
        Ok(listed.split(|byte| *byte == 0).filter(|name| !name.is_empty()).map(|name| String::from_utf8_lossy(name).into_owned()).collect())
    };
    let diff = |filter: &str, from: &str| list(&["diff", "--no-relative", "--no-renames", "--no-ext-diff", "--name-only", filter, "-z", from, commit]);
    let (mut added, mut gone) = (BTreeSet::new(), BTreeSet::new());
    if git_stdout(root, &["rev-parse", "--verify", "HEAD"]).is_none() {
        added = list(&["ls-tree", "-r", "--full-tree", "--name-only", "-z", commit])?;
    } else {
        added.extend(diff("--diff-filter=A", "HEAD")?);
        gone.extend(diff("--diff-filter=D", "HEAD")?);
        // One that was taken out of git here stays out, unless the other side changed it.
        if let Some(base) = git_stdout(root, &["merge-base", "HEAD", commit]).filter(|_| replayed.is_none()) {
            let changed = diff("--diff-filter=AMT", &base)?;
            added.retain(|name| changed.contains(name));
        }
    }
    let top = root.join(git_run(root, &["rev-parse", "--show-cdup"]).unwrap_or_default().trim_end_matches(['\r', '\n']));
    let mut found = BTreeMap::new();
    for name in added.iter().chain(replayed.into_iter().flatten()) {
        for end in name.match_indices('/').map(|(at, _)| at).chain([name.len()]) {
            let part = &name[..end];
            match std::fs::symlink_metadata(top.join(part)) {
                // The folder of the file. Where the file itself goes, a folder is in the way.
                Ok(meta) if meta.is_dir() && end < name.len() => {}
                Ok(meta) => {
                    found.insert(part.to_string(), meta);
                    break;
                }
                Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => break,
                Err(e) => return Err(format!("{part} could not be looked at, so nothing was merged: {e}")),
            }
        }
    }
    let ours = |meta: &std::fs::Metadata| {
        // Tracked under another spelling, which the incoming side changes.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            gone.iter().any(|name| std::fs::symlink_metadata(top.join(name)).is_ok_and(|other| (other.dev(), other.ino()) == (meta.dev(), meta.ino())))
        }
        #[cfg(not(unix))]
        {
            let _ = meta;
            false
        }
    };
    let mut taken = Vec::new();
    for (name, meta) in found {
        let look = |args: &[&str]| {
            git_output(&top, &[&["--literal-pathspecs", "ls-files", "-z"], args, &["--", &name]].concat())
                .map(|names| !names.is_empty())
                .ok_or("Git could not say whether a file is tracked, so nothing was merged.")
        };
        if if meta.is_dir() { look(&["--others"])? } else { !look(&[])? && !ours(&meta) && !(replayed.is_some_and(|names| names.contains(&name)) && matches!(other_spelling(&top, &name), Some(Some(_)))) } {
            taken.push(name);
        }
    }
    Ok(taken)
}

#[cfg(test)]
fn git_sync_changes_for(root: &Path) -> Result<(), String> {
    git_sync_shown(root, None)
}

fn git_sync_shown(root: &Path, shown: Option<&str>) -> Result<(), String> {
    crate::git_settings::ask_first_to_connect(root)?;
    let branch = shown_branch(root, shown)?;
    if unfinished(root).is_some() {
        return git_push_shown(root, branch.as_deref()); // Says so.
    }
    if git_stdout(root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_some() {
        git_pull_split(root, &["--no-edit", "--ff"]).map_err(with_signing_hint)?;
    }
    git_push_shown(root, branch.as_deref())
}

fn git_range_context_for(root: &Path) -> Result<GitRangeContext, String> {
    let head = git_branch(root).ok_or_else(|| "Not on a branch".to_string())?;
    let remote = git_remote_name(root);
    let default_branch = git_default_branch(root, remote.as_deref())
        .ok_or_else(|| "Could not resolve the default branch".to_string())?;
    // By its full name: a branch can be called as an option is.
    let base_ref = remote
        .as_ref()
        .map(|remote| format!("refs/remotes/{remote}/{default_branch}"))
        .filter(|name| git_ref_exists(root, name))
        .unwrap_or_else(|| format!("refs/heads/{default_branch}"));
    let spec = format!("{base_ref}...HEAD");
    let commit_summary =
        git_run(root, &["log", "--format=%s", "--end-of-options", &format!("{base_ref}..HEAD")]).unwrap_or_default();
    let diff_summary = git_run(root, &["diff", "--stat", "--end-of-options", &spec]).unwrap_or_default();
    let diff_patch = git_run(root, &["diff", "--no-ext-diff", "--end-of-options", &spec]).unwrap_or_default();
    if commit_summary.trim().is_empty() && diff_patch.trim().is_empty() {
        return Err("No commits to include in a pull request".into());
    }
    Ok(GitRangeContext {
        base: default_branch,
        head,
        commit_summary,
        diff_summary,
        diff_patch,
    })
}

fn git_pr_status_for(root: &Path) -> Option<GitPr> {
    let branch = git_branch(root)?;
    let repo = git_github_repo_for(root).ok()?;
    let head = github_pr_head_filter(&repo, &branch)?;
    let json = gh_stdout(
        root,
        &[
            "pr",
            "list",
            "--head",
            &head,
            "--json",
            "number,title,url,state",
            "--limit",
            "20",
            "--state",
            "all",
        ],
    )?;
    parse_gh_pr_list(&json)
}

fn github_pr_head_filter(repo: &str, branch: &str) -> Option<String> {
    let (owner, _) = split_github_repo(repo).ok()?;
    Some(format!("{owner}:{branch}"))
}

fn git_github_repo_for(root: &Path) -> Result<String, String> {
    let json = gh_checked(root, &["repo", "view", "--json", "nameWithOwner"])?;
    #[derive(Deserialize)]
    struct View {
        #[serde(rename = "nameWithOwner")]
        name_with_owner: String,
    }
    let view: View = serde_json::from_str(&json).map_err(|error| error.to_string())?;
    let slug = view.name_with_owner.trim();
    if slug.is_empty() || !slug.contains('/') {
        return Err("GitHub did not return a repository".into());
    }
    Ok(slug.to_string())
}

/// The GitHub repository this working copy publishes to: the `origin` remote
/// (or, without one, the first remote). The fork parent is deliberately not
/// included; `gh repo view` follows `remote.upstream.gh-resolved` and would
/// bring in a parent's pull requests the user never asked to watch.
fn git_github_repositories_for(root: &Path) -> Result<Vec<String>, String> {
    let remote = if git_stdout(root, &["remote", "get-url", "origin"]).is_some() {
        "origin".to_string()
    } else {
        git_remote_name(root).ok_or("This project has no git remote")?
    };
    let url = git_stdout(root, &["remote", "get-url", &remote])
        .ok_or_else(|| format!("Could not read the {remote} remote"))?;
    let repo = parse_github_remote_url(&url)
        .ok_or_else(|| format!("The {remote} remote is not a GitHub repository"))?;
    Ok(vec![repo])
}

/// `owner/name` from a GitHub remote URL: https, `ssh://`, and scp-style
/// (`git@github.com:owner/name.git`) forms on github.com. GitHub Enterprise
/// hosts are not supported by the rest of the GitHub integration, so they
/// yield `None`.
fn parse_github_remote_url(url: &str) -> Option<String> {
    let url = url.trim();
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let (authority, path) = rest.split_once('/')?;
        let authority = authority.rsplit('@').next()?;
        let host = authority.split(':').next()?;
        (host, path)
    } else {
        let (authority, path) = url.split_once(':')?;
        (authority.rsplit('@').next()?, path)
    };
    if !matches!(
        host.to_ascii_lowercase().as_str(),
        "github.com" | "www.github.com" | "ssh.github.com"
    ) {
        return None;
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, name) = path.split_once('/')?;
    let valid = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !valid(owner) || !valid(name) {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

fn git_github_work_items_for(
    root: &Path,
    repo: &str,
    kind: &str,
    assigned_to_me: bool,
    state: &str,
    search: &str,
    limit: u32,
) -> Result<Vec<GitHubWorkItem>, String> {
    let kind = kind.trim();
    if kind != "issue" && kind != "pr" {
        return Err("Unknown GitHub task kind".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let state = if state.trim().eq_ignore_ascii_case("all") {
        "all"
    } else {
        "open"
    };
    let limit = limit.clamp(1, 100).to_string();
    let fields = if kind == "pr" {
        "number,title,url,state,createdAt,updatedAt,labels,assignees,isDraft"
    } else {
        "number,title,url,state,stateReason,createdAt,updatedAt,labels,assignees"
    };
    let mut args = vec![
        kind.to_string(),
        "list".into(),
        "--state".into(),
        state.into(),
        "--limit".into(),
        limit,
        "--repo".into(),
        repo.clone(),
        "--json".into(),
        fields.into(),
    ];
    if assigned_to_me {
        args.push("--assignee".into());
        args.push("@me".into());
    }
    let search = search.trim();
    if !search.is_empty() {
        args.push("--search".into());
        args.push(search.to_string());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let json = gh_checked(root, &refs)?;
    parse_github_work_items(&json, kind, &repo)
}

fn git_github_work_item_for(
    root: &Path,
    repo: &str,
    kind: &str,
    number: i64,
) -> Result<GitHubWorkItem, String> {
    let kind = kind.trim();
    if kind != "issue" && kind != "pr" {
        return Err("Unknown GitHub task kind".into());
    }
    if number <= 0 {
        return Err("GitHub task number must be positive".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let number = number.to_string();
    let fields = if kind == "pr" {
        "number,title,url,state,createdAt,updatedAt,labels,assignees,isDraft"
    } else {
        "number,title,url,state,stateReason,createdAt,updatedAt,labels,assignees"
    };
    let json = gh_checked(
        root,
        &[kind, "view", &number, "--repo", &repo, "--json", fields],
    )?;
    parse_github_work_item(&json, kind, &repo)
}

/// `head`: the commit that was shown. A merge names it, so GitHub refuses when another one is there by then.
fn github_pr_action_args(repo: &str, number: i64, action: &str, head: Option<&str>) -> Result<Vec<String>, String> {
    if number <= 0 {
        return Err("GitHub pull request number must be positive".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let number = number.to_string();
    let args = match action.trim() {
        "merge" => vec!["pr", "merge", &number, "--repo", &repo, "--merge"],
        "squash" => vec!["pr", "merge", &number, "--repo", &repo, "--squash"],
        "rebase" => vec!["pr", "merge", &number, "--repo", &repo, "--rebase"],
        "draft" => vec!["pr", "ready", &number, "--repo", &repo, "--undo"],
        "ready" => vec!["pr", "ready", &number, "--repo", &repo],
        "close" => vec!["pr", "close", &number, "--repo", &repo],
        "reopen" => vec!["pr", "reopen", &number, "--repo", &repo],
        _ => return Err("Unknown GitHub pull request action".into()),
    };
    let mut args = args;
    if args[1] == "merge" {
        let head = head.filter(|head| matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()));
        args.extend(["--match-head-commit", head.ok_or("Ante doesn’t know yet which commit was shown. Wait until the pull request has loaded, then merge.")?]);
    }
    Ok(args.into_iter().map(str::to_string).collect())
}

fn git_github_pr_action_for(
    root: &Path,
    repo: &str,
    number: i64,
    action: &str,
    head: Option<&str>,
) -> Result<GitHubWorkItem, String> {
    let args = github_pr_action_args(repo, number, action, head)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // Successful mutation commands do not always write to stdout. Their exit
    // status confirms the action ran; the follow-up view fetches the new state.
    gh_run(root, &refs, true)?;
    git_github_work_item_for(root, repo, "pr", number)
}

fn git_github_work_item_details_for(
    root: &Path,
    repo: &str,
    kind: &str,
    number: i64,
) -> Result<GitHubWorkItemDetails, String> {
    let kind = kind.trim();
    if kind != "issue" && kind != "pr" {
        return Err("Unknown GitHub task kind".into());
    }
    if number <= 0 {
        return Err("Invalid GitHub item number".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let number = number.to_string();
    let fields = if kind == "pr" {
        "body,author,baseRefName,headRefName,headRefOid,reviewDecision"
    } else {
        "body,author"
    };
    let json = gh_checked(
        root,
        &[kind, "view", &number, "--repo", &repo, "--json", fields],
    )?;
    parse_github_work_item_details(&json)
}

fn parse_github_work_item_details(json: &str) -> Result<GitHubWorkItemDetails, String> {
    #[derive(Deserialize)]
    struct Author {
        #[serde(default)]
        login: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        #[serde(default)]
        body: String,
        #[serde(default)]
        author: Option<Author>,
        #[serde(default)]
        base_ref_name: String,
        #[serde(default)]
        head_ref_name: String,
        #[serde(default)]
        head_ref_oid: String,
        #[serde(default)]
        review_decision: Option<String>,
    }
    let row: Row = serde_json::from_str(json).map_err(|error| error.to_string())?;
    let author = row.author.map(|author| author.login).unwrap_or_default();
    let author_avatar_url = github_avatar_url(&author);
    Ok(GitHubWorkItemDetails {
        body: row.body,
        author,
        author_avatar_url,
        base_ref_name: row.base_ref_name,
        head_ref_name: row.head_ref_name,
        head_ref_oid: row.head_ref_oid,
        review_decision: row.review_decision.unwrap_or_default(),
    })
}

const GITHUB_ISSUE_THREAD_QUERY: &str = r#"
query InboxIssueThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(last: 40) {
        totalCount
        nodes {
          id
          author { login }
          body
          createdAt
          url
          isMinimized
        }
      }
    }
  }
}
"#;

const GITHUB_PR_THREAD_QUERY: &str = r#"
query InboxPullRequestThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      baseRefName
      headRefName
      commits(last: 40) {
        totalCount
        nodes {
          commit {
            oid
            messageHeadline
            committedDate
            url
            author {
              name
              user { login }
            }
          }
        }
      }
      comments(last: 40) {
        totalCount
        nodes {
          id
          author { login }
          body
          createdAt
          url
          isMinimized
        }
      }
      reviews(last: 40) {
        totalCount
        nodes {
          id
          author { login }
          body
          state
          submittedAt
          url
        }
      }
      reviewThreads(last: 20) {
        totalCount
        nodes {
          id
          isResolved
          path
          comments(first: 8) {
            totalCount
            nodes {
              id
              author { login }
              body
              createdAt
              url
              path
              line
              originalLine
              isMinimized
            }
          }
        }
      }
    }
  }
}
"#;

const GITHUB_REVIEW_REPLY_MUTATION: &str = r#"
mutation InboxReviewReply($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $threadId
    body: $body
  }) {
    comment { url }
  }
}
"#;

fn git_github_work_item_thread_for(
    root: &Path,
    repo: &str,
    kind: &str,
    number: i64,
) -> Result<GitHubWorkItemThread, String> {
    let kind = kind.trim();
    if kind != "issue" && kind != "pr" {
        return Err("Unknown GitHub task kind".into());
    }
    if number <= 0 {
        return Err("Invalid GitHub item number".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let query = if kind == "pr" {
        GITHUB_PR_THREAD_QUERY
    } else {
        GITHUB_ISSUE_THREAD_QUERY
    };
    let owner_field = format!("owner={owner}");
    let name_field = format!("name={name}");
    let number_field = format!("number={number}");
    let json = gh_checked(
        root,
        &[
            "api",
            "graphql",
            "-f",
            &format!("query={query}"),
            "-F",
            &owner_field,
            "-F",
            &name_field,
            "-F",
            &number_field,
        ],
    )?;
    parse_github_work_item_thread(&json, kind)
}

fn github_comment_input<'a>(
    kind: &'a str,
    number: i64,
    body: &'a str,
) -> Result<(&'a str, &'a str), String> {
    let kind = kind.trim();
    if kind != "issue" && kind != "pr" {
        return Err("Unknown GitHub task kind".into());
    }
    if number <= 0 {
        return Err("Invalid GitHub item number".into());
    }
    let body = body.trim();
    if body.is_empty() {
        return Err("Comment cannot be empty".into());
    }
    Ok((kind, body))
}

fn git_github_work_item_comment_for(
    root: &Path,
    repo: &str,
    kind: &str,
    number: i64,
    body: &str,
    in_reply_to: &str,
) -> Result<String, String> {
    let (kind, body) = github_comment_input(kind, number, body)?;
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let reply = in_reply_to.trim();
    if !reply.is_empty() {
        return git_github_review_reply_for(root, reply, body);
    }
    let number = number.to_string();
    with_temp_markdown(body, |path| {
        let output = gh_checked(
            root,
            &[
                kind,
                "comment",
                &number,
                "--repo",
                &repo,
                "--body-file",
                path,
            ],
        )?;
        github_url_from_output(&output, "GitHub did not return a comment URL")
    })
}

fn git_github_review_reply_for(root: &Path, thread_id: &str, body: &str) -> Result<String, String> {
    if !valid_github_node_id(thread_id) {
        return Err("Invalid review thread".into());
    }
    let thread_field = format!("threadId={thread_id}");
    with_temp_markdown(body, |path| {
        let body_field = format!("body=@{path}");
        let json = gh_checked(
            root,
            &[
                "api",
                "graphql",
                "-f",
                &format!("query={GITHUB_REVIEW_REPLY_MUTATION}"),
                "-F",
                &thread_field,
                "-F",
                &body_field,
            ],
        )?;
        parse_github_review_reply_url(&json)
    })
}

fn with_temp_markdown(
    body: &str,
    run: impl FnOnce(&str) -> Result<String, String>,
) -> Result<String, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("ante-comment-{stamp}.md"));
    std::fs::write(&path, body).map_err(|error| error.to_string())?;
    let path_str = path.to_string_lossy().into_owned();
    let result = run(&path_str);
    let _ = std::fs::remove_file(&path);
    result
}

fn valid_github_node_id(id: &str) -> bool {
    let id = id.trim();
    !id.is_empty()
        && id.len() < 256
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '='))
}

fn github_url_from_output(output: &str, missing: &str) -> Result<String, String> {
    output
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.starts_with("http://") || line.starts_with("https://"))
        .map(str::to_string)
        .ok_or_else(|| {
            if output.trim().is_empty() {
                missing.to_string()
            } else {
                output.trim().to_string()
            }
        })
}

fn parse_github_review_reply_url(json: &str) -> Result<String, String> {
    let value: serde_json::Value = serde_json::from_str(json).map_err(|error| error.to_string())?;
    if let Some(message) = value
        .get("errors")
        .and_then(|errors| errors.as_array())
        .and_then(|errors| errors.first())
        .and_then(|error| error.get("message"))
        .and_then(|message| message.as_str())
        .map(str::trim)
        .filter(|message| !message.is_empty())
    {
        return Err(message.to_string());
    }
    let url = value
        .pointer("/data/addPullRequestReviewThreadReply/comment/url")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim();
    if url.starts_with("http://") || url.starts_with("https://") {
        return Ok(url.to_string());
    }
    Err("GitHub did not return a comment URL".into())
}

fn split_github_repo(slug: &str) -> Result<(String, String), String> {
    let slug = slug.trim();
    let Some((owner, name)) = slug.split_once('/') else {
        return Err("GitHub did not return a repository".into());
    };
    let owner = owner.trim();
    let name = name.trim();
    if owner.is_empty()
        || name.is_empty()
        || name.contains('/')
        || owner.chars().any(char::is_whitespace)
        || name.chars().any(char::is_whitespace)
    {
        return Err("GitHub did not return a repository".into());
    }
    Ok((owner.to_string(), name.to_string()))
}

#[derive(Deserialize)]
struct GithubGraphqlEnvelope {
    #[serde(default)]
    data: Option<GithubGraphqlData>,
    #[serde(default)]
    errors: Vec<GithubGraphqlError>,
}

#[derive(Deserialize)]
struct GithubGraphqlError {
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
struct GithubGraphqlData {
    repository: Option<GithubGraphqlRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlRepository {
    issue: Option<GithubGraphqlIssue>,
    pull_request: Option<GithubGraphqlPullRequest>,
}

#[derive(Deserialize)]
struct GithubGraphqlIssue {
    #[serde(default)]
    comments: GithubGraphqlNodes<GithubGraphqlComment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlPullRequest {
    #[serde(default)]
    review_decision: Option<String>,
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    commits: GithubGraphqlNodes<GithubGraphqlCommitNode>,
    #[serde(default)]
    comments: GithubGraphqlNodes<GithubGraphqlComment>,
    #[serde(default)]
    reviews: GithubGraphqlNodes<GithubGraphqlReview>,
    #[serde(default)]
    review_threads: GithubGraphqlNodes<GithubGraphqlReviewThread>,
}

#[derive(Deserialize)]
struct GithubGraphqlCommitNode {
    commit: GithubGraphqlCommit,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlCommit {
    #[serde(default)]
    oid: String,
    #[serde(default)]
    message_headline: String,
    #[serde(default)]
    committed_date: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    author: Option<GithubGraphqlCommitAuthor>,
}

#[derive(Deserialize)]
struct GithubGraphqlCommitAuthor {
    #[serde(default)]
    name: String,
    #[serde(default)]
    user: Option<GithubGraphqlActor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlNodes<T> {
    total_count: i64,
    nodes: Vec<T>,
}

impl<T> Default for GithubGraphqlNodes<T> {
    fn default() -> Self {
        Self {
            total_count: 0,
            nodes: Vec::new(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlComment {
    #[serde(default)]
    id: String,
    #[serde(default)]
    author: Option<GithubGraphqlActor>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    is_minimized: bool,
    #[serde(default)]
    path: String,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    original_line: Option<i64>,
}

#[derive(Deserialize)]
struct GithubGraphqlReview {
    #[serde(default)]
    id: String,
    #[serde(default)]
    author: Option<GithubGraphqlActor>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    state: String,
    #[serde(default, rename = "submittedAt")]
    submitted_at: Option<String>,
    #[serde(default)]
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubGraphqlReviewThread {
    #[serde(default)]
    id: String,
    #[serde(default)]
    is_resolved: bool,
    #[serde(default)]
    path: String,
    #[serde(default)]
    comments: GithubGraphqlNodes<GithubGraphqlComment>,
}

#[derive(Deserialize)]
struct GithubGraphqlActor {
    #[serde(default)]
    login: String,
}

fn parse_github_work_item_thread(json: &str, kind: &str) -> Result<GitHubWorkItemThread, String> {
    let envelope: GithubGraphqlEnvelope =
        serde_json::from_str(json).map_err(|error| error.to_string())?;
    let graphql_error = envelope
        .errors
        .iter()
        .map(|error| error.message.trim())
        .find(|message| !message.is_empty())
        .map(str::to_string);
    let Some(repository) = envelope.data.and_then(|data| data.repository) else {
        return Err(graphql_error.unwrap_or_else(|| "GitHub item not found".into()));
    };

    let mut comments = Vec::new();
    let mut commits = Vec::new();
    let mut truncated = false;
    let mut review_decision = String::new();
    let mut base_ref_name = String::new();
    let mut head_ref_name = String::new();

    if kind == "pr" {
        let Some(pull) = repository.pull_request else {
            return Err(graphql_error.unwrap_or_else(|| "GitHub pull request not found".into()));
        };
        review_decision = pull.review_decision.unwrap_or_default();
        base_ref_name = pull.base_ref_name;
        head_ref_name = pull.head_ref_name;
        truncated |= github_nodes_truncated(&pull.commits);
        commits.extend(pull.commits.nodes.into_iter().filter_map(|node| {
            let commit = node.commit;
            if commit.oid.trim().is_empty() || commit.committed_date.trim().is_empty() {
                return None;
            }
            let author = commit
                .author
                .map(|author| {
                    author
                        .user
                        .map(|user| user.login)
                        .filter(|login| !login.trim().is_empty())
                        .unwrap_or(author.name)
                })
                .unwrap_or_default();
            Some(GitHubWorkItemCommit {
                oid: commit.oid,
                message_headline: commit.message_headline,
                author,
                committed_date: commit.committed_date,
                url: commit.url,
            })
        }));
        truncated |= github_nodes_truncated(&pull.comments);
        comments.extend(
            pull.comments
                .nodes
                .into_iter()
                .filter_map(github_issue_comment),
        );
        truncated |= github_nodes_truncated(&pull.reviews);
        comments.extend(
            pull.reviews
                .nodes
                .into_iter()
                .filter_map(github_review_comment),
        );
        truncated |= github_nodes_truncated(&pull.review_threads);
        comments.extend(
            pull.review_threads
                .nodes
                .into_iter()
                .filter_map(github_review_thread),
        );
    } else {
        let Some(issue) = repository.issue else {
            return Err(graphql_error.unwrap_or_else(|| "GitHub issue not found".into()));
        };
        truncated |= github_nodes_truncated(&issue.comments);
        comments.extend(
            issue
                .comments
                .nodes
                .into_iter()
                .filter_map(github_issue_comment),
        );
    }

    comments.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(GitHubWorkItemThread {
        comments,
        commits,
        truncated,
        review_decision,
        base_ref_name,
        head_ref_name,
    })
}

fn github_nodes_truncated<T>(nodes: &GithubGraphqlNodes<T>) -> bool {
    (nodes.nodes.len() as i64) < nodes.total_count
}

fn github_actor_login(author: Option<GithubGraphqlActor>) -> String {
    author
        .map(|author| author.login)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn github_comment_id(kind: &str, id: &str, author: &str, created_at: &str) -> String {
    let id = id.trim();
    if !id.is_empty() {
        return id.to_string();
    }
    format!("{kind}:{author}:{created_at}")
}

fn github_issue_comment(comment: GithubGraphqlComment) -> Option<GitHubWorkItemComment> {
    github_mapped_comment(comment, "comment", "", false)
}

fn github_mapped_comment(
    comment: GithubGraphqlComment,
    kind: &str,
    fallback_path: &str,
    resolved: bool,
) -> Option<GitHubWorkItemComment> {
    if comment.is_minimized {
        return None;
    }
    let author = github_actor_login(comment.author);
    let created_at = comment.created_at.trim().to_string();
    let path = if comment.path.trim().is_empty() {
        fallback_path.trim().to_string()
    } else {
        comment.path.trim().to_string()
    };
    Some(GitHubWorkItemComment {
        id: github_comment_id(kind, &comment.id, &author, &created_at),
        kind: kind.to_string(),
        author_avatar_url: github_avatar_url(&author),
        author,
        body: comment.body,
        created_at,
        url: comment.url,
        state: String::new(),
        path,
        line: comment.line.or(comment.original_line),
        resolved,
        thread_id: String::new(),
        replies: Vec::new(),
    })
}

fn github_review_comment(review: GithubGraphqlReview) -> Option<GitHubWorkItemComment> {
    let state = review.state.trim().to_uppercase();
    if state.is_empty() || state == "PENDING" {
        return None;
    }
    let body = review.body.trim();
    if state == "COMMENTED" && body.is_empty() {
        return None;
    }
    let created_at = review
        .submitted_at
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    if created_at.is_empty() {
        return None;
    }
    let author = github_actor_login(review.author);
    Some(GitHubWorkItemComment {
        id: github_comment_id("review", &review.id, &author, &created_at),
        kind: "review".into(),
        author_avatar_url: github_avatar_url(&author),
        author,
        body: review.body,
        created_at,
        url: review.url,
        state,
        path: String::new(),
        line: None,
        resolved: false,
        thread_id: String::new(),
        replies: Vec::new(),
    })
}

fn github_review_thread(thread: GithubGraphqlReviewThread) -> Option<GitHubWorkItemComment> {
    let thread_id = thread.id.trim().to_string();
    let mut mapped = thread.comments.nodes.into_iter().filter_map(|comment| {
        github_mapped_comment(comment, "review_comment", &thread.path, thread.is_resolved)
    });
    let mut first = mapped.next()?;
    first.thread_id = thread_id.clone();
    first.replies = mapped
        .map(|mut reply| {
            reply.thread_id = thread_id.clone();
            reply
        })
        .collect();
    Some(first)
}

fn github_avatar_url(login: &str) -> String {
    let login = login.trim();
    if login.is_empty() {
        return String::new();
    }
    let mut encoded = String::with_capacity(login.len());
    for byte in login.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    format!("https://avatars.githubusercontent.com/{encoded}?s=64")
}

const PR_FULL_CONTEXT_LINES: &str = "999999";

fn git_github_pr_diff_for(
    root: &Path,
    repo: &str,
    number: i64,
    full_context: bool,
) -> Result<GitHubPrDiff, String> {
    if number <= 0 {
        return Err("Invalid pull request number".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let number = number.to_string();
    let fields = if full_context {
        "files,additions,deletions,baseRefOid,headRefOid"
    } else {
        "files,additions,deletions,headRefOid"
    };
    let json = gh_run(
        root,
        &["pr", "view", &number, "--repo", &repo, "--json", fields],
        false,
    )?;
    let mut diff = parse_github_pr_diff_meta(&json)?;
    let (patch, truncated) = if full_context {
        let (base, head) = parse_github_pr_oids(&json)?;
        git_diff_full_context(root, &base, &head)?
    } else {
        (
            gh_run(root, &["pr", "diff", &number, "--repo", &repo], true)?,
            false,
        )
    };
    if truncated || patch.len() > MAX_PR_DIFF_BYTES {
        diff.truncated = true;
    } else {
        diff.patch = patch;
    }
    if diff.additions == 0 && diff.deletions == 0 {
        diff.additions = diff.files.iter().map(|file| file.additions).sum();
        diff.deletions = diff.files.iter().map(|file| file.deletions).sum();
    }
    Ok(diff)
}

fn parse_github_pr_oids(json: &str) -> Result<(String, String), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        base_ref_oid: String,
        head_ref_oid: String,
    }
    let row: Row = serde_json::from_str(json).map_err(|error| error.to_string())?;
    let base = row.base_ref_oid.trim();
    let head = row.head_ref_oid.trim();
    if base.is_empty() || head.is_empty() {
        return Err("Pull request is missing base or head commit".into());
    }
    Ok((base.to_string(), head.to_string()))
}

fn git_github_pr_checks_for(
    root: &Path,
    repo: &str,
    number: i64,
) -> Result<GitHubPrChecks, String> {
    let args = github_pr_checks_args(repo, number)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let json = gh_checked(root, &refs)?;
    parse_github_pr_checks(&json)
}

fn github_pr_checks_args(repo: &str, number: i64) -> Result<Vec<String>, String> {
    if number <= 0 {
        return Err("GitHub pull request number must be positive".into());
    }
    let (owner, name) = split_github_repo(repo)?;
    let repo = format!("{owner}/{name}");
    let number = number.to_string();
    Ok(vec![
        "pr".into(),
        "view".into(),
        number,
        "--repo".into(),
        repo,
        "--json".into(),
        "headRefOid,statusCheckRollup".into(),
    ])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitHubStatusCheckRow {
    #[serde(default, rename = "__typename")]
    typename: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    context: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    workflow_name: String,
    #[serde(default)]
    details_url: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    completed_at: Option<String>,
}

fn parse_github_pr_checks(json: &str) -> Result<GitHubPrChecks, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        #[serde(default)]
        head_ref_oid: String,
        #[serde(default)]
        status_check_rollup: Option<Vec<GitHubStatusCheckRow>>,
    }
    let row: Row = serde_json::from_str(json).map_err(|error| error.to_string())?;
    let head_oid = row.head_ref_oid.trim().to_string();
    if head_oid.is_empty() {
        return Err("Pull request is missing head commit".into());
    }
    Ok(GitHubPrChecks {
        head_oid,
        checks: row
            .status_check_rollup
            .unwrap_or_default()
            .into_iter()
            .map(github_pr_check_from_row)
            .collect(),
    })
}

fn github_pr_check_from_row(row: GitHubStatusCheckRow) -> GitHubPrCheck {
    let is_status_context = if row.typename.is_empty() {
        !row.context.is_empty()
    } else {
        row.typename.eq_ignore_ascii_case("StatusContext")
    };
    if is_status_context {
        return GitHubPrCheck {
            name: row.context,
            workflow: String::new(),
            state: github_check_conclusion_state(&row.state),
            url: row.target_url.filter(|url| !url.trim().is_empty()),
            started_at: row.created_at,
            completed_at: None,
        };
    }
    GitHubPrCheck {
        name: row.name,
        workflow: row.workflow_name,
        state: github_check_state(&row.status, row.conclusion.as_deref().unwrap_or_default()),
        url: row.details_url.filter(|url| !url.trim().is_empty()),
        started_at: row.started_at,
        completed_at: row.completed_at,
    }
}

/// An unfinished CheckRun reports its execution state instead of a stale
/// conclusion. Only a completed or entirely missing status trusts the
/// conclusion; any other nonempty status stays unknown.
fn github_check_state(status: &str, conclusion: &str) -> String {
    match status.trim().to_ascii_uppercase().as_str() {
        "QUEUED" | "IN_PROGRESS" | "PENDING" | "WAITING" | "REQUESTED" => {
            return "pending".into();
        }
        "COMPLETED" | "" => return github_check_conclusion_state(conclusion),
        _ => {}
    }
    "unknown".into()
}

fn github_check_conclusion_state(value: &str) -> String {
    match value.trim().to_ascii_uppercase().as_str() {
        "SUCCESS" => "pass".into(),
        "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => "fail".into(),
        "QUEUED" | "IN_PROGRESS" | "PENDING" | "WAITING" | "REQUESTED" => "pending".into(),
        "NEUTRAL" | "SKIPPED" => "skipping".into(),
        "CANCELLED" => "cancel".into(),
        _ => "unknown".into(),
    }
}

fn git_diff_full_context(root: &Path, base: &str, head: &str) -> Result<(String, bool), String> {
    ensure_git_commit(root, base)?;
    ensure_git_commit(root, head)?;
    ensure_merge_base(root, base, head)?;
    let context = format!("-U{PR_FULL_CONTEXT_LINES}");
    let three_dot = format!("{base}...{head}");
    let (bytes, truncated) = git_output_capped(
        root,
        &[
            // Names as they are, not `"a/caf\303\251"`.
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            &context,
            &three_dot,
        ],
        MAX_PR_DIFF_BYTES,
        None,
    )
    .ok_or_else(|| format!("git diff failed for {base}...{head}"))?;
    if truncated {
        return Ok((String::new(), true));
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), false))
}

/// Whether it fetched is seen by what is there afterwards. Only a question for the person stops here.
fn fetch_or_ask(root: &Path, args: &[&str]) -> Result<(), String> {
    match git_checked(root, args) {
        Err(why) if why.starts_with(crate::project_files::REFUSAL_PREFIX) => Err(why),
        _ => Ok(()),
    }
}

fn ensure_merge_base(root: &Path, base: &str, head: &str) -> Result<(), String> {
    if merge_base_exists(root, base, head) {
        return Ok(());
    }
    if let Some(remote) = github_fetch_remote(root) {
        for deepen in ["50", "200", "800"] {
            fetch_or_ask(root, &["fetch", "--no-tags", "--deepen", deepen, &remote])?;
            if merge_base_exists(root, base, head) {
                return Ok(());
            }
        }
    }
    Err(format!(
        "Cannot find a merge base for {base} and {head}. Fetch more history and try again."
    ))
}

fn merge_base_exists(root: &Path, base: &str, head: &str) -> bool {
    git_output(root, &["merge-base", base, head]).is_some()
}

fn ensure_git_commit(root: &Path, oid: &str) -> Result<(), String> {
    let spec = format!("{oid}^{{commit}}");
    if git_output(root, &["cat-file", "-e", &spec]).is_some() {
        return Ok(());
    }
    if let Some(remote) = github_fetch_remote(root) {
        fetch_or_ask(root, &["fetch", "--no-tags", "--depth", "1", &remote, oid])?;
    }
    if git_output(root, &["cat-file", "-e", &spec]).is_some() {
        return Ok(());
    }
    Err(format!(
        "Missing git commit {oid}. Fetch the pull request refs and try again."
    ))
}

fn github_fetch_remote(root: &Path) -> Option<String> {
    if let Some(name) = gh_resolved_remote(root) {
        return Some(name);
    }
    if let Some(url) = gh_repo_view_url(root) {
        if let Some(name) = remote_matching_github_url(root, &url) {
            return Some(name);
        }
    }
    git_remote_name(root)
}

fn gh_resolved_remote(root: &Path) -> Option<String> {
    let listed = git_stdout(
        root,
        &["config", "--get-regexp", r"remote\..*\.gh-resolved"],
    )?;
    for line in listed.lines() {
        let key = line.split_whitespace().next()?;
        let name = key.strip_prefix("remote.")?.strip_suffix(".gh-resolved")?;
        if !name.is_empty() && !name.starts_with('-') {
            return Some(name.to_string());
        }
    }
    None
}

fn gh_repo_view_url(root: &Path) -> Option<String> {
    let text = gh_stdout(root, &["repo", "view", "--json", "url"])?;
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()?
        .get("url")?
        .as_str()
        .map(str::to_owned)
        .filter(|url| !url.trim().is_empty())
}

fn remote_matching_github_url(root: &Path, url: &str) -> Option<String> {
    let remotes = git_stdout(root, &["remote", "-v"])?;
    let wanted = normalize_github_remote_url(url);
    for line in remotes.lines() {
        let mut parts = line.split_whitespace();
        let name = parts.next()?;
        let remote_url = parts.next()?;
        if normalize_github_remote_url(remote_url) == wanted {
            return Some(name.to_string());
        }
    }
    None
}

fn normalize_github_remote_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some((_, rest)) = trimmed.split_once("github.com:") {
        return format!(
            "github.com/{}",
            rest.trim_start_matches('/').to_ascii_lowercase()
        );
    }
    if let Some((_, rest)) = trimmed.split_once("github.com/") {
        return format!(
            "github.com/{}",
            rest.trim_start_matches('/').to_ascii_lowercase()
        );
    }
    trimmed.to_ascii_lowercase()
}

fn parse_github_pr_diff_meta(json: &str) -> Result<GitHubPrDiff, String> {
    #[derive(Deserialize)]
    struct FileRow {
        path: String,
        #[serde(default)]
        additions: i64,
        #[serde(default)]
        deletions: i64,
    }
    #[derive(Deserialize)]
    struct Row {
        #[serde(default)]
        additions: i64,
        #[serde(default)]
        deletions: i64,
        #[serde(default)]
        files: Vec<FileRow>,
        #[serde(default, rename = "headRefOid")]
        head_ref_oid: String,
    }
    let row: Row = serde_json::from_str(json).map_err(|error| error.to_string())?;
    Ok(GitHubPrDiff {
        head_ref_oid: row.head_ref_oid,
        additions: row.additions,
        deletions: row.deletions,
        files: row
            .files
            .into_iter()
            .map(|file| GitHubPrFile {
                path: file.path,
                additions: file.additions,
                deletions: file.deletions,
            })
            .collect(),
        patch: String::new(),
        truncated: false,
    })
}

fn parse_github_work_items(
    json: &str,
    kind: &str,
    repo: &str,
) -> Result<Vec<GitHubWorkItem>, String> {
    #[derive(Deserialize)]
    struct RowLabel {
        name: String,
        #[serde(default)]
        color: String,
    }
    #[derive(Deserialize)]
    struct RowAssignee {
        login: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        number: i64,
        title: String,
        url: String,
        state: String,
        #[serde(default)]
        state_reason: String,
        #[serde(default)]
        created_at: String,
        #[serde(default)]
        updated_at: String,
        #[serde(default)]
        labels: Vec<RowLabel>,
        #[serde(default)]
        assignees: Vec<RowAssignee>,
        #[serde(default)]
        is_draft: bool,
    }
    let rows: Vec<Row> = serde_json::from_str(json).map_err(|error| error.to_string())?;
    Ok(rows
        .into_iter()
        .map(|row| GitHubWorkItem {
            kind: kind.to_string(),
            number: row.number,
            title: row.title,
            url: row.url,
            state: row.state.to_lowercase(),
            state_reason: row.state_reason.to_lowercase(),
            created_at: row.created_at,
            updated_at: row.updated_at,
            labels: row
                .labels
                .into_iter()
                .map(|label| GitHubLabel {
                    name: label.name,
                    color: label.color,
                })
                .collect(),
            assignees: row
                .assignees
                .into_iter()
                .map(|assignee| GitHubAssignee {
                    avatar_url: github_avatar_url(&assignee.login),
                    login: assignee.login,
                })
                .collect(),
            draft: row.is_draft,
            repo: repo.to_string(),
        })
        .collect())
}

fn parse_github_work_item(json: &str, kind: &str, repo: &str) -> Result<GitHubWorkItem, String> {
    let wrapped = format!("[{json}]");
    parse_github_work_items(&wrapped, kind, repo)?
        .into_iter()
        .next()
        .ok_or_else(|| "GitHub did not return a work item".into())
}

fn parse_gh_pr_list(json: &str) -> Option<GitPr> {
    #[derive(Deserialize)]
    struct Row {
        number: i64,
        title: String,
        url: String,
        state: String,
    }
    let rows: Vec<Row> = serde_json::from_str(json).ok()?;
    let mut best: Option<GitPr> = None;
    for row in rows {
        let pr = GitPr {
            number: row.number,
            title: row.title,
            url: row.url,
            state: row.state.to_lowercase(),
        };
        if pr.state == "open" {
            return Some(pr);
        }
        if best.is_none() {
            best = Some(pr);
        }
    }
    best
}

fn git_pr_create_for(root: &Path, input: &GitPrCreateInput) -> Result<String, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("Pull request title cannot be empty".into());
    }
    crate::git_settings::ask_first(root)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let body_path = std::env::temp_dir().join(format!("ante-pr-{stamp}.md"));
    std::fs::write(&body_path, input.body.trim()).map_err(|e| e.to_string())?;
    let result = gh_checked(
        root,
        &[
            "pr",
            "create",
            "--title",
            title,
            "--body-file",
            &body_path.to_string_lossy(),
            "--base",
            input.base.trim(),
            "--head",
            input.head.trim(),
        ],
    );
    let _ = std::fs::remove_file(&body_path);
    result.and_then(|output| {
        output
            .lines()
            .rev()
            .find(|line| line.starts_with("http://") || line.starts_with("https://"))
            .map(|line| line.trim().to_string())
            .ok_or_else(|| {
                if output.trim().is_empty() {
                    "gh returned no pull request URL".into()
                } else {
                    output
                }
            })
    })
}

fn gh_stdout(root: &Path, args: &[&str]) -> Option<String> {
    gh_run(root, args, false).ok()
}

fn gh_checked(root: &Path, args: &[&str]) -> Result<String, String> {
    gh_run(root, args, false)
}

struct GitHubRateLimitBackoff {
    until: SystemTime,
    error: String,
}

// Shared by all webviews, including background Inbox and PR checks requests.
static GITHUB_RATE_LIMIT_BACKOFF: Mutex<Option<GitHubRateLimitBackoff>> = Mutex::new(None);

pub(crate) fn gh_run(root: &Path, args: &[&str], allow_empty: bool) -> Result<String, String> {
    gh_with_backoff(
        &GITHUB_RATE_LIMIT_BACKOFF,
        args,
        allow_empty,
        |args, allow_empty| gh_run_raw(root, args, allow_empty),
    )
}

fn github_rate_limit_error(
    backoff: &mut Option<GitHubRateLimitBackoff>,
    now: SystemTime,
) -> Option<String> {
    if let Some(active) = backoff.as_ref().filter(|active| now < active.until) {
        return Some(active.error.clone());
    }
    *backoff = None;
    None
}

fn gh_with_backoff(
    backoff: &Mutex<Option<GitHubRateLimitBackoff>>,
    args: &[&str],
    allow_empty: bool,
    mut run: impl FnMut(&[&str], bool) -> Result<String, String>,
) -> Result<String, String> {
    if let Ok(mut slot) = backoff.lock() {
        if let Some(error) = github_rate_limit_error(&mut slot, SystemTime::now()) {
            return Err(error);
        }
    }
    let result = run(args, allow_empty);
    let Err(error) = &result else {
        return result;
    };
    let message = error.to_lowercase();
    let primary = message.contains("api rate limit") && message.contains("exceeded");
    let secondary = message.contains("secondary rate limit") || message.contains("abuse detection");
    if !primary && !secondary {
        return result;
    }
    // Stop other requests immediately and resolve the reset once. If GitHub
    // cannot return it, retry after a minute rather than hammering the API.
    if let Ok(mut slot) = backoff.lock() {
        if github_rate_limit_error(&mut slot, SystemTime::now()).is_some() {
            return result;
        }
        *slot = Some(GitHubRateLimitBackoff {
            until: SystemTime::now() + Duration::from_secs(60),
            error: error.clone(),
        });
    } else {
        return result;
    }
    if primary && message.contains("graphql") {
        // The REST /rate_limit endpoint can disagree with the live GraphQL
        // quota. Query the same resource that reported the exhausted budget.
        let reset = run(
            &[
                "api",
                "graphql",
                "-f",
                "query=query { rateLimit { remaining resetAt } }",
            ],
            false,
        )
        .and_then(|json| parse_github_rate_limit_backoff(&json));
        if let Ok(until) = reset {
            if let Ok(mut slot) = backoff.lock() {
                *slot = until
                    .filter(|until| *until > SystemTime::now())
                    .map(|until| GitHubRateLimitBackoff {
                        until,
                        error: error.clone(),
                    });
            }
        }
    }
    result
}

fn parse_github_rate_limit_backoff(json: &str) -> Result<Option<SystemTime>, String> {
    let response: serde_json::Value =
        serde_json::from_str(json).map_err(|error| error.to_string())?;
    let rate = &response["data"]["rateLimit"];
    let remaining = rate["remaining"]
        .as_u64()
        .ok_or("GitHub did not return its remaining quota")?;
    if remaining > 0 {
        return Ok(None);
    }
    let reset = rate["resetAt"]
        .as_str()
        .ok_or("GitHub did not return its rate-limit reset")?;
    let reset = time::OffsetDateTime::parse(reset, &time::format_description::well_known::Rfc3339)
        .map_err(|error| error.to_string())?
        .unix_timestamp();
    let seconds = u64::try_from(reset).map_err(|error| error.to_string())?;
    UNIX_EPOCH
        .checked_add(Duration::from_secs(seconds.saturating_add(1)))
        .map(Some)
        .ok_or_else(|| "Invalid GitHub rate-limit reset".into())
}

/// Where `gh` runs. One that is told its repository needs none here, and gets a place that has none: which project happens to be
/// open says nothing about it.
fn gh_place<'a>(root: &'a Path, args: &[&str]) -> &'a Path {
    if args.first() == Some(&"api") || args.contains(&"--repo") { Path::new(std::path::MAIN_SEPARATOR_STR) } else { root }
}

fn gh_run_raw(root: &Path, args: &[&str], allow_empty: bool) -> Result<String, String> {
    let root = gh_place(root, args);
    let program = crate::harness::resolve_gui_binary("gh")
        .ok_or_else(|| "GitHub CLI (`gh`) is not installed.".to_string())?;
    let mut cmd = Command::new(&program);
    cmd.current_dir(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_PAGER", "cat")
        .env("GIT_PAGER", "cat");
    gh_run_with(cmd, root, args, allow_empty)
}

fn gh_run_with(mut cmd: Command, root: &Path, args: &[&str], allow_empty: bool) -> Result<String, String> {
    // `gh` starts its own git in the project: same hardening (round 11, P5).
    crate::harness::apply_gui_env(&mut cmd);
    crate::git_harden::harden_env(&mut cmd, root)?;
    let mut cmd = crate::git_harden::contain_tool(&cmd, root)?;
    crate::hide_window_console(&mut cmd);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            "GitHub CLI (`gh`) is not installed.".to_string()
        } else {
            error.to_string()
        }
    })?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() {
            if allow_empty {
                return Ok(String::new());
            }
            return Err("gh returned no output".into());
        }
        return Ok(text);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("gh {} failed", args.join(" "))
    };
    Err(detail)
}

/// Git's answers are read as UTF-8, and a name that is not has this mark where its bytes were. It names no file, or another.
pub(crate) fn exact_name(relative: &str) -> Result<(), String> {
    if relative.contains('\u{FFFD}') {
        return Err(format!("The name of {relative} cannot be read exactly, so nothing was done with it. Use Git in a terminal."));
    }
    Ok(())
}

/// Git takes a name byte for byte. Without it, git on a Mac turns the names it is given into composed letters.
pub(crate) const EXACT_NAMES: &[&str] = &["-c", "core.precomposeunicode=false"];

pub(crate) fn with<'a>(settings: &[&'a str], args: &[&'a str]) -> Vec<&'a str> {
    [settings, args].concat()
}

/// The settings with which git finds `relative`, a name from its own list. A Mac stores one file under both spellings
/// of an accented letter, and git keeps the one it was given. With git's default an entry in the decomposed spelling is
/// listed, but cannot be named, and its file is listed again as untracked. `EXACT_NAMES` for all would do the same to
/// a composed entry whose file is decomposed on the disk. So it is looked up, and the second listing is refused:
/// discarding that "untracked" file would delete the tracked one.
pub(crate) fn name_settings(root: &Path, relative: &str) -> Result<&'static [&'static str], String> {
    if !cfg!(target_os = "macos") || relative.is_ascii() {
        return Ok(&[]);
    }
    let entries = |settings: &[&str], name: &str| {
        git_output(root, &with(settings, &["--literal-pathspecs", "ls-files", "-z", "--", name]))
            .ok_or_else(|| format!("Git could not look up {relative}, so nothing was done with it."))
    };
    let holds = |names: &[u8]| names.split(|byte| *byte == 0).any(|name| name == relative.as_bytes());
    let found = entries(&[], relative)?;
    if holds(&found) {
        return Ok(&[]);
    }
    if holds(&entries(EXACT_NAMES, relative)?)
        || git_output(root, &with(EXACT_NAMES, &["cat-file", "-e", &format!("HEAD:./{relative}")])).is_some()
    {
        return Ok(EXACT_NAMES);
    }
    if !found.is_empty() {
        // Named decomposed, and tracked composed: git finds it by itself.
        return Ok(&[]);
    }
    match other_spelling(root, relative) {
        None => Err(format!("Git could not look up {relative}, so nothing was done with it.")),
        Some(None) => Ok(&[]),
        Some(Some(_)) => Err(format!("{relative} is in the list twice, because Git has its accented letters in another form. It is a tracked file, so nothing was done with it here. Use its other line.")),
    }
}

/// The name under which git tracks this very file, when a disk takes both names for one. None: git did not answer.
fn other_spelling(root: &Path, relative: &str) -> Option<Option<String>> {
    #[cfg(unix)]
    if let Ok(meta) = std::fs::symlink_metadata(root.join(relative)) {
        use std::os::unix::fs::MetadataExt;
        let listed = git_output(root, &with(EXACT_NAMES, &["ls-files", "-z", "--", "."]))?;
        for name in listed.split(|byte| *byte == 0).filter_map(|name| std::str::from_utf8(name).ok()) {
            // Between two plain names only the case can differ.
            if name.is_empty() || name == relative || (name.is_ascii() && relative.is_ascii() && !name.eq_ignore_ascii_case(relative)) {
                continue;
            }
            if std::fs::symlink_metadata(root.join(name)).is_ok_and(|other| (other.dev(), other.ino()) == (meta.dev(), meta.ino())) {
                return Some(Some(name.to_string()));
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (root, relative);
    Some(None)
}

/// As `name_settings`, for one command with several names.
fn names_settings(root: &Path, names: &[String]) -> Result<&'static [&'static str], String> {
    for name in names {
        let settings = name_settings(root, name)?;
        if !settings.is_empty() {
            return Ok(settings);
        }
    }
    Ok(&[])
}

/// Where this folder is in its repository: empty, or with a `/` at the end.
pub(crate) fn git_prefix(root: &Path) -> Result<String, String> {
    git_run(root, &["rev-parse", "--show-prefix"])
        .map(|prefix| prefix.trim_end_matches(['\r', '\n']).to_string())
        .ok_or_else(|| "Git could not say where this folder is in its repository, so nothing was done.".into())
}

/// The top folder of the repository, spelled as `root` is.
fn git_top(root: &Path) -> Result<PathBuf, String> {
    let depth = git_prefix(root)?.split('/').filter(|part| !part.is_empty()).count();
    Ok(root.ancestors().nth(depth).unwrap_or(root).to_path_buf())
}

/// A file of the repository, by exactly the name that git gave.
pub(crate) fn resolve_repo_path(root: &Path, relative: &str) -> Result<String, String> {
    exact_name(relative)?;
    let relative = path_to_js(Path::new(relative));
    if relative.is_empty()
        || relative.starts_with('/')
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "..")
    {
        return Err("Invalid path".into());
    }
    let abs = root.join(&relative);
    if !abs.starts_with(root) {
        return Err("Invalid path".into());
    }
    Ok(relative)
}

/// Any git can start a filter: in an LFS repo `status`, `diff`, `add`, and
/// checkouts all run `git-lfs`, which a Finder launch's bare PATH lacks. The
/// cached search path finds it without waiting on the login shell.
fn git_cmd() -> Command {
    git_cmd_hooks(false)
}

/// Hardened (see `git_harden`): never recurse into a submodule or nested repository, never run the repo's
/// fsmonitor. `allow_hooks` only for the owner's own commit, push, checkout flows.
fn git_cmd_hooks(allow_hooks: bool) -> Command {
    let mut cmd = Command::new("git");
    crate::git_harden::harden(&mut cmd, allow_hooks);
    crate::background_work::configure_child(&mut cmd);
    crate::hide_window_console(&mut cmd);
    cmd.env("PATH", crate::harness::cached_gui_search_path());
    cmd
}

fn git_cmd_for_args_with_path(args: &[&str], gui_path: impl FnOnce() -> String) -> Command {
    let mut cmd = git_cmd_hooks(crate::git_harden::runs_hooks(args));
    if matches!(
        crate::git_harden::subcommand(args),
        Some("commit" | "push" | "pull" | "fetch" | "clone")
    ) {
        // Signers, hooks, and credential helpers may only be on the login-shell PATH.
        cmd.env("PATH", gui_path());
    }
    cmd
}

fn git_cmd_for_args(args: &[&str]) -> Command {
    git_cmd_for_args_with_path(args, crate::harness::gui_search_path)
}

pub(crate) fn git_checked(root: &Path, args: &[&str]) -> Result<(), String> {
    if crate::git_harden::touches_worktree(args) {
        crate::git_harden::vet_gitlinks(root)?;
    }
    let mut cmd = git_cmd_for_args(args);
    cmd.arg("--no-pager")
        .arg("-C")
        .arg(root)
        .args(crate::git_harden::with_ignore_submodules(args))
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    let output = crate::git_harden::contain(&cmd)?.output().map_err(|e| e.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let msg = stderr.trim();
    if !msg.is_empty() {
        return Err(with_host_hint(msg));
    }
    let msg = stdout.trim();
    if !msg.is_empty() {
        return Err(msg.to_string());
    }
    Err(format!("git {} failed", args.join(" ")))
}

/// `ssh` can ask about a new server only in a terminal.
fn with_host_hint(error: &str) -> String {
    if !error.contains("Host key verification failed") {
        return error.to_string();
    }
    format!("This Mac does not know the server yet, or its key has changed. Run `git fetch` once in a terminal, compare the key that it shows, and try again.\n\n{error}")
}

fn git_run(root: &Path, args: &[&str]) -> Option<String> {
    git_output(root, args).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn git_output(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    if crate::git_harden::touches_worktree(args) && crate::git_harden::vet_gitlinks(root).is_err() {
        return None;
    }
    let mut cmd = git_cmd_for_args(args);
    cmd.arg("--no-pager")
        .arg("-C")
        .arg(root)
        .args(crate::git_harden::with_ignore_submodules(args))
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    let output = crate::git_harden::contain(&cmd).ok()?.output().ok()?;
    if git_status_ok(&output.status, args) {
        return Some(output.stdout);
    }
    None
}

/// Queued 8 KiB chunks allowed between the git reader and the consumer.
///
/// `max_bytes` caps the buffer being built, not what the reader can run ahead:
/// with an unbounded channel a slow or descheduled consumer lets the reader
/// queue output with no limit at all. A small bound instead lets git's own
/// stdout pipe (16 KiB on macOS, 64 KiB on Linux) fill and stall the child, so
/// a read now holds `max_bytes` plus this queue, one scratch chunk, and the
/// kernel's pipe — not `max_bytes` alone.
///
/// Cancelling is unaffected: the receiver is dropped on return, which unblocks
/// a reader parked in `send`. A reader parked in `read` instead is a different
/// case, and `stop` explains why that one is left detached.
const GIT_OUTPUT_QUEUE_CHUNKS: usize = 16;

pub(crate) fn git_output_capped(
    root: &Path,
    args: &[&str],
    max_bytes: usize,
    cancel: Option<&AtomicBool>,
) -> Option<(Vec<u8>, bool)> {
    let mut cmd = git_cmd();
    cmd.arg("--no-pager")
        .arg("-C")
        .arg(root)
        .args(crate::git_harden::with_ignore_submodules(args))
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    let mut child = crate::git_harden::contain(&cmd)
        .ok()?
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let (sender, receiver) = mpsc::sync_channel(GIT_OUTPUT_QUEUE_CHUNKS);
    let reader = thread::Builder::new()
        .name("git-output-reader".to_string())
        .spawn(move || {
            let mut chunk = vec![0u8; 8192];
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) => {
                        let _ = sender.send(Ok(Vec::new()));
                        break;
                    }
                    Ok(read) => {
                        if sender.send(Ok(chunk[..read].to_vec())).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = sender.send(Err(error));
                        break;
                    }
                }
            }
        });
    let mut reader = match reader {
        Ok(reader) => Some(reader),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    let stop = |child: &mut std::process::Child, reader: &mut Option<thread::JoinHandle<()>>| {
        let _ = child.kill();
        let _ = child.wait();
        // Dropping the handle detaches the reader. A killed git process can leave
        // a shell descendant holding the pipe, so joining here would re-block the
        // cancelled search until that unrelated descendant exits.
        reader.take();
    };

    let mut buf = Vec::new();
    loop {
        if cancel.is_some_and(|token| token.load(Ordering::Acquire)) {
            stop(&mut child, &mut reader);
            return None;
        }
        match receiver.recv_timeout(Duration::from_millis(100)) {
            Ok(Ok(chunk)) if chunk.is_empty() => break,
            Ok(Ok(chunk)) => {
                let remaining = max_bytes.saturating_sub(buf.len());
                if chunk.len() > remaining {
                    buf.extend_from_slice(&chunk[..remaining]);
                    stop(&mut child, &mut reader);
                    return Some((buf, true));
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(Err(_)) => {
                stop(&mut child, &mut reader);
                return None;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if cancel.is_some_and(|token| token.load(Ordering::Acquire)) {
                    stop(&mut child, &mut reader);
                    return None;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                stop(&mut child, &mut reader);
                return None;
            }
        }
    }
    let _ = reader.take().map(thread::JoinHandle::join);
    let status = child.wait().ok()?;
    if git_status_ok(&status, args) {
        Some((buf, false))
    } else {
        None
    }
}

fn git_status_ok(status: &std::process::ExitStatus, args: &[&str]) -> bool {
    status.success()
        || (status.code() == Some(1) && matches!(args.first().copied(), Some("diff" | "grep")))
}

fn git_branch(root: &Path) -> Option<String> {
    git_head_branch(root).or_else(|| git_stdout(root, &["rev-parse", "--short", "HEAD"]))
}

fn git_head_branch(root: &Path) -> Option<String> {
    // Not with `--short`: beside a tag of the same name that answers `heads/name`.
    let name = git_stdout(root, &["symbolic-ref", "HEAD"])?;
    name.strip_prefix("refs/heads/").filter(|branch| *branch != "HEAD" && !branch.starts_with('-')).map(str::to_string)
}

fn git_is_work_tree(root: &Path) -> bool {
    git_stdout(root, &["rev-parse", "--is-inside-work-tree"]).as_deref() == Some("true")
}

fn git_branches_for(root: &Path) -> GitBranches {
    if !git_is_work_tree(root) {
        return GitBranches::default();
    }

    let current_branch = git_head_branch(root);
    let head_sha = git_stdout(root, &["rev-parse", "--short", "HEAD"]);
    let detached = current_branch.is_none() && head_sha.is_some();
    let current = current_branch.clone().or(head_sha);

    let mut branches = Vec::new();
    let mut local_names = HashSet::new();
    if let Some(text) = git_run(
        root,
        &[
            "for-each-ref",
            "--format=%(refname:short)\t%(HEAD)",
            "refs/heads",
        ],
    ) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let (name, head) = line.split_once('\t').unwrap_or((line, ""));
            if name.is_empty() {
                continue;
            }
            local_names.insert(name.to_string());
            branches.push(GitBranchEntry {
                name: name.to_string(),
                current: head.trim() == "*",
                remote: None,
            });
        }
    }

    if let Some(name) = &current_branch {
        if !local_names.contains(name) {
            local_names.insert(name.clone());
            branches.push(GitBranchEntry {
                name: name.clone(),
                current: true,
                remote: None,
            });
        }
    }

    if let Some(text) = git_run(
        root,
        &["for-each-ref", "--format=%(refname:short)", "refs/remotes"],
    ) {
        for line in text.lines() {
            let full = line.trim();
            if full.is_empty() {
                continue;
            }
            let Some((remote, name)) = full.split_once('/') else {
                continue;
            };
            if remote.is_empty() || name.is_empty() || name == "HEAD" || name.ends_with("/HEAD") {
                continue;
            }
            if local_names.contains(name) {
                continue;
            }
            branches.push(GitBranchEntry {
                name: name.to_string(),
                current: false,
                remote: Some(remote.to_string()),
            });
        }
    }

    branches.sort_by(|a, b| {
        b.current
            .cmp(&a.current)
            .then(a.remote.is_some().cmp(&b.remote.is_some()))
            .then_with(|| {
                a.name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase())
            })
            .then_with(|| a.remote.cmp(&b.remote))
    });

    GitBranches {
        current,
        detached,
        branches,
    }
}

fn git_checkout_for(root: &Path, name: &str, remote: Option<&str>) -> Result<String, String> {
    crate::git_settings::ask_first(root)?;
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }
    let name = git_branch_name(root, name)?;
    if git_head_branch(root).as_deref() == Some(name.as_str()) {
        return Ok(name);
    }
    nothing_left_behind(root)?;
    if let Some(remote) = remote.map(str::trim).filter(|value| !value.is_empty()) {
        switch_to_remote(root, remote, &name)?;
        return Ok(name);
    }
    if git_ref_exists(root, &format!("refs/heads/{name}")) {
        crate::git_harden::lfs_ready(root, &format!("refs/heads/{name}"))?;
        git_switch(root, &["checkout", "--no-overwrite-ignore", &name])?;
        return Ok(name);
    }
    if let Some(remote) = git_remote_name(root) {
        let spec = format!("refs/remotes/{remote}/{name}");
        if git_ref_exists(root, &spec) {
            switch_to_remote(root, &remote, &name)?;
            return Ok(name);
        }
    }
    Err(format!("Branch {name} not found"))
}

/// A new branch for one of a remote.
fn switch_to_remote(root: &Path, remote: &str, name: &str) -> Result<(), String> {
    let from = format!("{remote}/{name}");
    if !crate::git_harden::phone_exposed_here(root) {
        return git_switch(root, &["checkout", "--no-overwrite-ignore", "--track", &from]);
    }
    // In two steps: the one that writes the files may not write the settings.
    crate::git_harden::lfs_ready(root, &format!("refs/remotes/{from}"))?;
    git_checked(root, &["branch", "--track", "--", name, &from])?;
    git_switch(root, &["checkout", "--no-overwrite-ignore", name]).inspect_err(|_| {
        let _ = git_checked(root, &["branch", "-D", "--", name]);
    })
}

/// Git leaves an unfinished merge or rebase, and commits that are on no branch, with no more than a warning.
fn nothing_left_behind(root: &Path) -> Result<(), String> {
    if let Some(step) = unfinished(root) {
        return Err(format!("A {step} is not finished here. Finish it first, or run `git {step} --abort` in a terminal to go back to how it was."));
    }
    if git_head_branch(root).is_some() || git_stdout(root, &["rev-parse", "--verify", "HEAD"]).is_none() {
        return Ok(());
    }
    match git_stdout(root, &["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"]).as_deref() {
        Some("0") => Ok(()),
        Some(count) => Err(format!(
            "{} here on no branch, and would be lost from view. Create a branch for {} first, then switch.",
            if count == "1" { "1 commit is".to_string() } else { format!("{count} commits are") },
            if count == "1" { "it" } else { "them" }
        )),
        None => Err("Git could not say whether the commits here are on a branch, so nothing was switched.".into()),
    }
}

fn git_create_branch_for(root: &Path, name: &str) -> Result<String, String> {
    crate::git_settings::ask_first(root)?;
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }
    let name = git_branch_name(root, name)?;
    if git_ref_exists(root, &format!("refs/heads/{name}"))
        || git_head_branch(root).as_deref() == Some(name.as_str())
    {
        return Err(format!("Branch {name} already exists"));
    }
    if unfinished(root) == Some("merge") {
        // `checkout -b` would forget the merge. This only gives the commit here another name.
        git_checked(root, &["branch", "--no-track", &name, "HEAD"])?;
        git_checked(root, &["symbolic-ref", "-m", "create branch", "HEAD", &format!("refs/heads/{name}")])?;
        return Ok(name);
    }
    // With `branch.autoSetupMerge=always` Git would write the settings, which this step may not.
    if crate::git_harden::phone_exposed_here(root) {
        git_switch(root, &["checkout", "--no-track", "-b", &name])?;
    } else {
        git_switch(root, &["checkout", "-b", &name])?;
    }
    Ok(name)
}

fn git_stash_for(root: &Path, message: Option<&str>) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    if !git_is_work_tree(root) {
        return Err("Not a git repository".into());
    }
    if let Some(name) = ignored_in_place(root)? {
        return Err(format!("{name} has files that Git ignores, in the place of a file that Git has. A stash would delete them. Move them first."));
    }
    match message.map(str::trim).filter(|value| !value.is_empty()) {
        Some(message) => git_checked(
            root,
            &["stash", "push", "--include-untracked", "-m", message],
        ),
        None => git_checked(root, &["stash", "push", "--include-untracked"]),
    }
}

/// Ignored files where the last commit has a file, or a folder: a stash puts that back and does not take them along.
fn ignored_in_place(root: &Path) -> Result<Option<String>, String> {
    let unknown = "Git could not compare your files with the last commit, so nothing was stashed.";
    if git_stdout(root, &["rev-parse", "--verify", "HEAD"]).is_none() {
        return Ok(None);
    }
    let top = root.join(git_run(root, &["rev-parse", "--show-cdup"]).unwrap_or_default().trim_end_matches(['\r', '\n']));
    let changed = git_output(root, &["diff", "--no-relative", "--no-renames", "--no-ext-diff", "--name-only", "-z", "HEAD"]).ok_or(unknown)?;
    let mut places = BTreeSet::new();
    for name in changed.split(|byte| *byte == 0).filter_map(|name| std::str::from_utf8(name).ok()).filter(|name| !name.is_empty()) {
        for end in name.match_indices('/').map(|(at, _)| at).chain([name.len()]) {
            match std::fs::symlink_metadata(top.join(&name[..end])) {
                Ok(meta) if meta.is_dir() && end < name.len() => {}
                // A file in the place of a folder, or a folder in the place of a file.
                Ok(meta) if meta.is_dir() || end < name.len() => {
                    places.insert(&name[..end]);
                    break;
                }
                _ => break,
            }
        }
    }
    for place in places {
        let listed = git_output(&top, &["--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", place]).ok_or(unknown)?;
        if !listed.is_empty() {
            return Ok(Some(place.to_string()));
        }
    }
    Ok(None)
}

fn git_switch(root: &Path, args: &[&str]) -> Result<(), String> {
    git_checked(root, args).map_err(|err| match overwritten_ignored(root, &err) {
        // A stash does not take these, so "commit or stash" would lead nowhere.
        Some(names) => format!("Git ignores {names} here, and the other branch has its own. Move or rename yours first, then switch."),
        None => map_local_changes_err(err),
    })
}

/// The files in git's refusal of a checkout, when all of them are ignored ones.
fn overwritten_ignored(root: &Path, err: &str) -> Option<String> {
    let (_, list) = err.split_once("untracked working tree files would be overwritten")?;
    let names: Vec<&str> = list.lines().skip(1).map_while(|line| line.strip_prefix('\t')).collect();
    let ignored = git_ignored_names(root, &names)?;
    (!names.is_empty() && names.iter().all(|name| ignored.contains(*name))).then(|| names.join(", "))
}

fn map_local_changes_err(err: String) -> String {
    if checkout_blocked_by_changes(&err) {
        "Your local changes would be overwritten. Commit or stash them first.".into()
    } else {
        err
    }
}

fn checkout_blocked_by_changes(err: &str) -> bool {
    let text = err.to_ascii_lowercase();
    text.contains("would be overwritten")
        || text.contains("commit your changes or stash")
        || text.contains("please move or remove them before")
}

fn git_branch_name(root: &Path, name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Branch name cannot be empty".into());
    }
    // git-contain: exempt (check-ref-format)
    let mut cmd = git_cmd();
    cmd.arg("-C")
        .arg(root)
        .args(["check-ref-format", "--branch", name])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!("'{name}' is not a valid branch name"));
    }
    let normalized = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if normalized.is_empty() {
        return Err(format!("'{name}' is not a valid branch name"));
    }
    Ok(normalized)
}

fn git_origin_repo(root: &Path) -> Option<String> {
    git_url_repo_name(&git_stdout(root, &["remote", "get-url", "origin"])?)
}

#[derive(Default)]
struct GitSync {
    remote: Option<String>,
    upstream: Option<String>,
    default_branch: Option<String>,
    ahead: i64,
    behind: i64,
    ahead_of_default: i64,
    head_pushed: bool,
}

fn git_sync_for(root: &Path) -> GitSync {
    let remote = git_remote_name(root);
    let upstream = git_stdout(root, &["rev-parse", "--abbrev-ref", "@{upstream}"]);
    let default_branch = git_default_branch(root, remote.as_deref());
    let default_ref = match (&remote, &default_branch) {
        (Some(remote), Some(branch)) => Some(format!("refs/remotes/{remote}/{branch}")),
        _ => None,
    };
    let (ahead, behind) = if upstream.is_some() {
        git_ahead_behind(root, "@{upstream}")
    } else if let Some(base) = default_ref.as_deref() {
        git_ahead_behind(root, base)
    } else {
        (0, 0)
    };
    let ahead_of_default = if let Some(base) = default_ref.as_deref() {
        git_ahead_behind(root, base).0
    } else {
        ahead
    };
    let head_pushed = git_stdout(
        root,
        &[
            "for-each-ref",
            "--count=1",
            "--contains",
            "HEAD",
            "refs/remotes",
        ],
    )
    .is_some();
    GitSync {
        remote,
        upstream,
        default_branch,
        ahead,
        behind,
        ahead_of_default,
        head_pushed,
    }
}

pub(crate) fn git_remote_name(root: &Path) -> Option<String> {
    let remotes = git_stdout(root, &["remote"])?;
    let mut names = remotes
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.starts_with('-'));
    let first = names.next()?.to_string();
    if first == "origin" || names.any(|name| name == "origin") {
        return Some("origin".into());
    }
    Some(first)
}

fn git_default_branch(root: &Path, remote: Option<&str>) -> Option<String> {
    if let Some(remote) = remote {
        let head = git_stdout(root, &["symbolic-ref", &format!("refs/remotes/{remote}/HEAD")]);
        // It is a text in a file, and can name anything.
        let name = head.as_deref().and_then(|head| head.strip_prefix(&format!("refs/remotes/{remote}/")));
        if let Some(name) = name.filter(|name| !name.starts_with('-')) {
            return Some(name.to_string());
        }
        for name in ["main", "master"] {
            if git_ref_exists(root, &format!("refs/remotes/{remote}/{name}")) {
                return Some(name.to_string());
            }
        }
    }
    for name in ["main", "master"] {
        if git_ref_exists(root, &format!("refs/heads/{name}")) {
            return Some(name.to_string());
        }
    }
    None
}

fn git_ref_exists(root: &Path, spec: &str) -> bool {
    git_output(root, &["show-ref", "--verify", "--quiet", spec]).is_some()
}

fn git_ahead_behind(root: &Path, base: &str) -> (i64, i64) {
    let spec = format!("{base}...HEAD");
    let Some(text) = git_stdout(root, &["rev-list", "--left-right", "--count", "--end-of-options", &spec]) else {
        return (0, 0);
    };
    let mut parts = text.split_whitespace();
    let behind = parts
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let ahead = parts
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    (ahead, behind)
}

pub(crate) fn git_stdout(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = git_cmd();
    cmd.arg("-C").arg(root).args(crate::git_harden::with_ignore_submodules(args));
    let output = crate::git_harden::contain(&cmd).ok()?.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn file_name(path: &Path) -> Option<String> {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// When a file walk should stop early.
///
/// The flag variant is what a search uses. `AfterEntries` exists so the
/// per-entry check can be tested without a thread and a sleep: setting the flag
/// from outside only proves the walk stops *somewhere*, which the up-front
/// check would satisfy on its own, and timing a real cancellation is flaky on
/// loaded CI.
#[derive(Clone, Copy)]
enum WalkStop<'a> {
    Never,
    Flag(&'a AtomicBool),
    #[cfg(test)]
    AfterEntries(usize),
}

impl<'a> WalkStop<'a> {
    fn stopped(&self, _entries: usize) -> bool {
        match self {
            WalkStop::Never => false,
            WalkStop::Flag(flag) => flag.load(Ordering::Acquire),
            #[cfg(test)]
            WalkStop::AfterEntries(limit) => _entries >= *limit,
        }
    }
}

impl<'a> From<Option<&'a AtomicBool>> for WalkStop<'a> {
    fn from(cancel: Option<&'a AtomicBool>) -> Self {
        match cancel {
            Some(flag) => WalkStop::Flag(flag),
            None => WalkStop::Never,
        }
    }
}

fn walk_project_files(root: &Path, stop: WalkStop<'_>) -> Vec<ProjectFile> {
    let ignore = Ignore::load(root);
    let mut files = Vec::new();
    let mut dirs = vec![root.to_path_buf()];
    let mut visited = 0usize;
    let mut seen = 0usize;

    while let Some(dir) = dirs.pop() {
        if stop.stopped(seen) {
            break;
        }
        visited += 1;
        if visited > MAX_WALK_DIRS || files.len() >= MAX_PROJECT_FILES {
            break;
        }
        let Ok(reader) = std::fs::read_dir(&dir) else {
            continue;
        };
        for ent in reader {
            seen += 1;
            if stop.stopped(seen) {
                return files;
            }
            let Ok(ent) = ent else { continue };
            let name = ent.file_name();
            let Some(name) = name.to_str() else { continue };
            if name == ".DS_Store" {
                continue;
            }
            let path = ent.path();
            let is_dir = match ent.file_type() {
                Ok(t) if t.is_symlink() => continue,
                Ok(t) => t.is_dir(),
                Err(_) => path.is_dir(),
            };
            if is_dir {
                if skip_walk_dir_name(name) || ignore.matches(name) || is_private_dir(&path) {
                    continue;
                }
                dirs.push(path);
                continue;
            }
            if ignore.matches(name) {
                continue;
            }
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            let relative = path_to_js(relative);
            files.push(ProjectFile {
                name: name.to_string(),
                path: path_to_js(&path),
                relative,
            });
            if files.len() >= MAX_PROJECT_FILES {
                break;
            }
        }
    }
    files
}

fn skip_walk_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | "out"
            | ".next"
            | ".nuxt"
            | ".output"
            | ".cache"
            | ".turbo"
            | ".parcel-cache"
            | ".vercel"
            | ".svelte-kit"
            | "coverage"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".tox"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".gradle"
            | ".idea"
            | "Pods"
            | "vendor"
            | "bower_components"
            | ".yarn"
            | ".pnpm-store"
    )
}

fn path_has_skipped_dir(relative: &str) -> bool {
    relative
        .split(std::path::is_separator)
        .any(skip_walk_dir_name)
}

/// Directories the OS guards behind a consent prompt. macOS pops "would like to
/// access data from other apps" the first time a process reads another app's
/// container, and the grant is per-folder — so a walk that brushes past a few of
/// them prompts again on every launch. Nothing in here is a user project, so the
/// indexer treats them as if they did not exist.
fn is_private_dir(path: &Path) -> bool {
    if path.extension().is_some_and(|ext| ext == "app") {
        return true;
    }
    if !cfg!(target_os = "macos") {
        return false;
    }
    let guarded = [
        dirs_home().map(|home| PathBuf::from(home).join("Library")),
        dirs_home().map(|home| PathBuf::from(home).join(".Trash")),
        Some(PathBuf::from("/Library")),
        Some(PathBuf::from("/System")),
    ];
    guarded
        .iter()
        .flatten()
        .any(|guarded| path == guarded.as_path())
}

/// Roots too broad to index. Walking a home or volume root is never useful for
/// Quick Open — it buries project files under tens of thousands of dotfiles and
/// caches — and it is the one thing guaranteed to reach a private dir.
fn is_indexable_root(root: &Path) -> bool {
    if is_private_dir(root) {
        return false;
    }
    if root.parent().is_none() {
        return false;
    }
    let too_broad = [
        dirs_home().map(PathBuf::from),
        Some(PathBuf::from("/Users")),
        Some(PathBuf::from("/Applications")),
        Some(PathBuf::from("/Volumes")),
        Some(PathBuf::from("/home")),
    ];
    !too_broad
        .iter()
        .flatten()
        .any(|broad| root == broad.as_path())
}

fn resolve_under(parent: &Path, name: &str) -> Result<PathBuf, String> {
    if name.starts_with('/') || name.starts_with('\\') {
        return Err("A file or folder name cannot start with a slash.".into());
    }

    let trimmed = name.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed.chars().all(char::is_whitespace) {
        return Err("A file or folder name must be provided.".into());
    }

    let mut dest = parent.to_path_buf();
    for segment in trimmed.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." || segment.len() > 255 {
            return Err(format!(
                "The name {trimmed} is not valid as a file or folder name. Please choose a different name."
            ));
        }
        dest.push(segment);
    }

    if !dest.starts_with(parent) {
        return Err("Invalid path".into());
    }
    Ok(dest)
}

fn file_label(path: &Path, fallback: &str) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(fallback)
        .to_string()
}

fn already_exists(label: &str) -> String {
    format!(
        "A file or folder {label} already exists at this location. Please choose a different name."
    )
}

/// Create a file or folder under `parent`. `name` may contain `/` or `\` to
/// nest. Returns the created path.
#[tauri::command(async)]
pub fn create_path(parent: String, name: String, is_dir: bool) -> Result<String, String> {
    let parent_dir = expand_home(&parent);
    let dest = resolve_under(&parent_dir, &name)?;
    let label = file_label(&dest, &name);

    if taken(&dest) {
        return Err(already_exists(&label));
    }

    if is_dir {
        std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    } else {
        if let Some(dir) = dest.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::File::create_new(&dest).map_err(|e| {
            if e.kind() == ErrorKind::AlreadyExists {
                already_exists(&label)
            } else {
                e.to_string()
            }
        })?;
    }

    Ok(dest.to_string_lossy().into_owned())
}

pub(crate) fn expand_home(path: &str) -> PathBuf {
    if path == "~" {
        return dirs_home()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(path));
    }
    let rest = path.strip_prefix("~/").or_else(|| {
        if cfg!(windows) {
            path.strip_prefix("~\\")
        } else {
            None
        }
    });
    if let Some(rest) = rest {
        if let Some(home) = dirs_home() {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

pub(crate) fn path_to_js(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text.into_owned()
    }
}

#[cfg(all(test, unix))]
#[test]
fn preserves_unix_backslash_filenames() {
    assert_eq!(path_to_js(Path::new(r"/tmp/a\b.txt")), r"/tmp/a\b.txt");
    assert_eq!(expand_home(r"~\literal"), PathBuf::from(r"~\literal"));
}

/// Name-only `.gitignore` subset for directories outside a git repository.
/// Inside a repository `git check-ignore` is the source of truth.
struct Ignore {
    exact: HashSet<String>,
    suffixes: Vec<String>,
}

impl Ignore {
    fn load(from: &Path) -> Self {
        let mut exact = HashSet::from([".git".into()]);
        let mut suffixes = Vec::new();
        let root = project_root(from);
        if let Ok(text) = std::fs::read_to_string(root.join(".gitignore")) {
            for raw in text.lines() {
                let line = raw.trim();
                if line.is_empty() || line.starts_with('#') || line.starts_with('!') {
                    continue;
                }
                let line = line.trim_end_matches('/');
                if line.contains('/') {
                    continue;
                }
                if let Some(ext) = line.strip_prefix("*.") {
                    if !ext.is_empty() && !ext.contains('*') {
                        suffixes.push(format!(".{ext}"));
                    }
                    continue;
                }
                exact.insert(line.to_string());
            }
        }
        Self { exact, suffixes }
    }

    fn matches(&self, name: &str) -> bool {
        self.exact.contains(name) || self.suffixes.iter().any(|s| name.ends_with(s))
    }
}

fn project_root(start: &Path) -> PathBuf {
    let mut dir = start;
    loop {
        if dir.join(".git").exists() || dir.join(".gitignore").exists() {
            return dir.to_path_buf();
        }
        match dir.parent() {
            Some(parent) => dir = parent,
            None => return start.to_path_buf(),
        }
    }
}

/// Clone `url` into `parent`/`<repo-name>` and return the new directory.
#[tauri::command]
pub async fn clone_repo(url: String, parent: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || clone_repo_sync(&url, &parent))
        .await
        .map_err(|e| e.to_string())?
}

fn clone_repo_sync(url: &str, parent: &str) -> Result<String, String> {
    let url = url.trim();
    if !is_git_url(url) {
        return Err("Enter an https, ssh, or git URL".into());
    }
    let name = repo_name(url)?;
    let dest = expand_home(parent).join(&name);
    if dest.exists() {
        return Err(format!("{} already exists", dest.display()));
    }
    let dest_str = dest.to_str().ok_or("Invalid destination path")?;
    crate::git_harden::may_clone_into(dest.parent().unwrap_or(&dest))?;
    // git-contain: exempt (clone into a new folder: `may_clone_into` has asked, and it needs the owner's credentials)
    let mut cmd = git_cmd_for_args(&["clone"]);
    cmd.args(["clone", "--", url, dest_str]);
    // A clone runs the owner's credential helper, which is their code, not the app's.
    crate::disclaim::apply(&mut cmd);
    let output = cmd
        .output()
        .map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                "git is not installed".into()
            } else {
                format!("git clone failed: {e}")
            }
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("git clone failed");
        return Err(msg.trim().to_string());
    }
    Ok(dest.to_string_lossy().into_owned())
}

fn is_git_url(url: &str) -> bool {
    url.starts_with("https://")
        || url.starts_with("http://")
        || url.starts_with("git@")
        || url.starts_with("ssh://")
        || url.starts_with("git://")
}

fn repo_name(url: &str) -> Result<String, String> {
    git_url_repo_name(url).ok_or_else(|| "Could not infer repository name from URL".into())
}

fn git_url_repo_name(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let name = trimmed.rsplit(['/', ':']).next().unwrap_or("").trim();
    if name.is_empty() || name == "." || name == ".." || name.contains(['\\', '/']) {
        return None;
    }
    Some(name.to_string())
}

/// First few lines of a text file for tool previews.
#[tauri::command(async)]
pub fn read_file_preview(
    path: String,
    max_lines: usize,
    start_line: Option<usize>,
) -> Result<Vec<String>, String> {
    use std::io::{BufRead, BufReader};

    let path = expand_home(&path);
    let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }

    let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let reader = BufReader::new(file);
    let limit = max_lines.clamp(1, 12);
    let start = start_line.unwrap_or(1).max(1);
    let mut lines = Vec::new();
    for (i, line) in reader.lines().enumerate() {
        let line_no = i + 1;
        if line_no < start {
            continue;
        }
        if lines.len() >= limit {
            break;
        }
        let mut line = line.map_err(|e| e.to_string())?;
        if line.contains('\0') {
            return Err("Binary file".into());
        }
        if line.len() > 200 {
            let mut end = 199;
            while !line.is_char_boundary(end) {
                end -= 1;
            }
            line.truncate(end);
            line.push('…');
        }
        lines.push(line);
    }
    Ok(lines)
}

const MAX_STAT_FILES: usize = 64;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMtime {
    path: String,
    mtime_ms: Option<u64>,
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

/// Metadata only — used to notice disk changes on currently open editors.
#[tauri::command(async)]
pub fn stat_files(paths: Vec<String>) -> Result<Vec<FileMtime>, String> {
    if paths.len() > MAX_STAT_FILES {
        return Err("Too many paths".into());
    }
    Ok(paths
        .into_iter()
        .map(|path| {
            let expanded = expand_home(&path);
            let mtime_ms = std::fs::metadata(&expanded)
                .ok()
                .filter(|meta| meta.is_file())
                .and_then(|meta| file_mtime_ms(&meta));
            FileMtime { path, mtime_ms }
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
}

/// Metadata for files the composer is attaching (picker, drop, paste).
#[tauri::command(async)]
pub fn inspect_paths(paths: Vec<String>) -> Vec<PathInfo> {
    paths
        .into_iter()
        .filter_map(|path| inspect_path_sync(&path))
        .collect()
}

fn inspect_path_sync(path: &str) -> Option<PathInfo> {
    let path = expand_home(path);
    let meta = std::fs::metadata(&path).ok()?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(path.to_str().unwrap_or("attachment"))
        .to_string();
    Some(PathInfo {
        path: path_to_js(&path),
        name,
        size: meta.len(),
        is_dir: meta.is_dir(),
    })
}

/// Base64-encode a file so vision images can be sent inline over ACP.
#[tauri::command]
pub async fn read_file_base64(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_file_base64_sync(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn read_file_base64_sync(path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    if meta.len() > MAX_ATTACHMENT_EMBED_BYTES {
        return Err(format!(
            "File is too large to attach inline (maximum {} MB).",
            MAX_ATTACHMENT_EMBED_BYTES / 1024 / 1024
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        bytes,
    ))
}

/// Video containers the chat can stream; mirrors `VIDEO_MIME_TYPES` in the UI.
const STREAMABLE_VIDEO_EXTENSIONS: &[&str] = &[
    "mp4", "m4v", "mov", "webm", "ogv", "avi", "mkv", "mpg", "mpeg", "3gp", "3g2",
];

/// Let the asset protocol serve one local video, so a chat can stream it with
/// range requests instead of reading the whole file into memory. Only that
/// file, and only a video container, joins the scope. Returns the canonical
/// path the caller should load.
#[tauri::command]
pub fn allow_video_stream(app: AppHandle, path: String) -> Result<String, String> {
    let path = expand_home(&path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let video = is_streamable_video(&path);
    if !video || !path.is_file() {
        return Err("Not a video file".into());
    }
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn is_streamable_video(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| STREAMABLE_VIDEO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// Read a file as raw bytes for the image viewer.
///
/// Returns an `ipc::Response`, which reaches the webview as an ArrayBuffer, so
/// previews skip the 33% base64 inflation that inline attachments pay. The
/// caller decides what the bytes are by sniffing them; this only guards size.
#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || read_binary_file_sync(&path))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn read_binary_file_sync(path: &str) -> Result<Vec<u8>, String> {
    let path = expand_home(path);
    let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    if meta.len() > MAX_PREVIEW_BYTES {
        return Err(format!(
            "File is too large to preview (maximum {} MB).",
            MAX_PREVIEW_BYTES / 1024 / 1024
        ));
    }
    std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Read an image that a Markdown document in a project shows.
///
/// The document is untrusted, so `path` must be relative to `root` and the
/// file must resolve inside it with symlinks followed: a README cannot pull in
/// a file from elsewhere on disk. The caller sniffs the bytes, as for
/// `read_binary_file`.
#[tauri::command]
pub async fn read_project_image(
    root: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_project_image_sync(Path::new(&root), Path::new(&path))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn read_project_image_sync(root: &Path, path: &Path) -> Result<Vec<u8>, String> {
    use std::path::Component;
    if !path
        .components()
        .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err("Image path must stay inside the project".into());
    }
    let root = std::fs::canonicalize(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let joined = root.join(path);
    let file = std::fs::canonicalize(&joined).map_err(|e| format!("{}: {e}", joined.display()))?;
    if !file.starts_with(&root) {
        return Err("Image is outside the project".into());
    }
    let Ok(Found::File(handle)) = find(&root, file.strip_prefix(&root).unwrap_or(&file)) else {
        return Err("Not a file".into());
    };
    let meta = handle
        .metadata()
        .map_err(|e| format!("{}: {e}", file.display()))?;
    let too_large = || {
        format!(
            "Image is too large to show (maximum {} MB).",
            MAX_DOCUMENT_IMAGE_BYTES / 1024 / 1024
        )
    };
    if meta.len() > MAX_DOCUMENT_IMAGE_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    handle
        .take(MAX_DOCUMENT_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("{}: {e}", file.display()))?;
    if bytes.len() as u64 > MAX_DOCUMENT_IMAGE_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// Persist a pasted blob so that it has a real path. `keep`: a chat will point to it, so it goes to the
/// app's own folder; macOS empties the temporary one.
#[tauri::command]
pub async fn write_attachment(app: AppHandle, name: String, data: String, keep: Option<bool>) -> Result<String, String> {
    let dir = if keep == Some(true) {
        app.path().app_data_dir().map_err(|e| e.to_string())?.join(STAGED_ATTACHMENT_DIR).join("pasted")
    } else {
        std::env::temp_dir().join("ante-desktop-attachments")
    };
    tauri::async_runtime::spawn_blocking(move || write_attachment_sync(&dir, &name, &data))
        .await
        .map_err(|e| e.to_string())?
}

fn write_attachment_sync(dir: &Path, name: &str, data: &str) -> Result<String, String> {
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
        .map_err(|_| "Attachment data is not valid base64.".to_string())?;
    if bytes.len() as u64 > MAX_ATTACHMENT_EMBED_BYTES {
        return Err(format!(
            "File is too large to attach (maximum {} MB).",
            MAX_ATTACHMENT_EMBED_BYTES / 1024 / 1024
        ));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = dir.join(format!(
        "{}-{}-{}",
        std::process::id(),
        stamp,
        safe_attachment_name(name)
    ));
    // A pasted screenshot can be a picture of whatever was on screen, so keep
    // it owner-only rather than at the umask default of 0644 in a shared /tmp.
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&path)
        .and_then(|mut file| file.write_all(&bytes))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

const STAGED_ATTACHMENT_DIR: &str = "attachments";

/// Copy an attachment into a durable, app-owned location before an agent is
/// told about it. Dropped screenshots live under macOS `TemporaryItems`, which
/// the system deletes within seconds, and pasted images have no file at all.
/// `path` is copied when it still exists; otherwise `data` (base64) is written.
#[tauri::command]
pub async fn stage_attachment(
    app: AppHandle,
    session_id: String,
    name: String,
    path: Option<String>,
    data: Option<String>,
) -> Result<String, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(STAGED_ATTACHMENT_DIR);
    tauri::async_runtime::spawn_blocking(move || {
        stage_attachment_sync(&root, &session_id, &name, path.as_deref(), data.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn stage_attachment_sync(
    root: &Path,
    session_id: &str,
    name: &str,
    source: Option<&str>,
    data: Option<&str>,
) -> Result<String, String> {
    let copied = match source.map(str::trim).filter(|path| !path.is_empty()) {
        Some(path) => match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => {
                if meta.len() > MAX_ATTACHMENT_EMBED_BYTES {
                    return Err(format!(
                        "File is too large to attach (maximum {} MB).",
                        MAX_ATTACHMENT_EMBED_BYTES / 1024 / 1024
                    ));
                }
                std::fs::read(path).ok()
            }
            _ => None,
        },
        None => None,
    };
    let bytes = match copied {
        Some(bytes) => bytes,
        None => {
            let encoded = data.ok_or_else(|| {
                "The attached file is no longer on disk. Attach it again.".to_string()
            })?;
            let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
                .map_err(|_| "Attachment data is not valid base64.".to_string())?;
            if bytes.len() as u64 > MAX_ATTACHMENT_EMBED_BYTES {
                return Err(format!(
                    "File is too large to attach (maximum {} MB).",
                    MAX_ATTACHMENT_EMBED_BYTES / 1024 / 1024
                ));
            }
            bytes
        }
    };
    let session_dir: String = session_id
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' { ch } else { '-' })
        .collect();
    let dir = root.join(if session_dir.trim_matches('-').is_empty() {
        "session"
    } else {
        session_dir.as_str()
    });
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for private in [root, dir.as_path()] {
            let _ = std::fs::set_permissions(private, std::fs::Permissions::from_mode(0o700));
        }
    }
    let destination = dir.join(format!("{}-{}", Uuid::new_v4(), safe_attachment_name(name)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&destination)
        .and_then(|mut file| file.write_all(&bytes))
        .map_err(|e| format!("{}: {e}", destination.display()))?;
    Ok(destination.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_generated_image(
    app: AppHandle,
    data: String,
    name: String,
) -> Result<GeneratedImageAsset, String> {
    tauri::async_runtime::spawn_blocking(move || save_generated_image_sync(&app, &data, &name))
        .await
        .map_err(|e| e.to_string())?
}

fn save_generated_image_sync(
    app: &AppHandle,
    data: &str,
    name: &str,
) -> Result<GeneratedImageAsset, String> {
    if data.len() as u64 > MAX_GENERATED_IMAGE_DATA_BYTES {
        return Err(format!(
            "Generated image is too large (maximum {} MB).",
            MAX_GENERATED_IMAGE_BYTES / 1024 / 1024
        ));
    }
    let encoded: String = data
        .chars()
        .filter(|ch| !ch.is_ascii_whitespace())
        .collect();
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
        .map_err(|_| "Generated image data is not valid base64.".to_string())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_GENERATED_IMAGE_BYTES {
        return Err(format!(
            "Generated image is too large (maximum {} MB).",
            MAX_GENERATED_IMAGE_BYTES / 1024 / 1024
        ));
    }
    if !is_png(&bytes) {
        return Err("Generated image data is not a PNG image.".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(GENERATED_IMAGE_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe_name = safe_attachment_name(name);
    let destination = dir.join(format!("{}-{}.png", Uuid::new_v4(), safe_name));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .map_err(|e| format!("{}: {e}", destination.display()))?;
    if let Err(error) = file.write_all(&bytes) {
        let _ = std::fs::remove_file(&destination);
        return Err(format!("{}: {error}", destination.display()));
    }
    Ok(GeneratedImageAsset {
        path: destination.to_string_lossy().into_owned(),
        mime_type: "image/png".into(),
        size: bytes.len() as u64,
    })
}

#[tauri::command]
pub async fn delete_generated_images(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_generated_images_sync(&app, &paths))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn delete_generated_images_sync(
    app: &AppHandle,
    paths: &[String],
) -> Result<(), String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(GENERATED_IMAGE_DIR)
        .canonicalize()
        .map_err(|error| format!("Generated image directory is unavailable: {error}"))?;
    for path in paths {
        let candidate = match PathBuf::from(path).canonicalize() {
            Ok(candidate) => candidate,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        if !candidate.starts_with(&root) || !candidate.is_file() {
            return Err("Invalid generated image path".into());
        }
        std::fs::remove_file(candidate).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
}

fn safe_attachment_name(name: &str) -> String {
    let leaf = Path::new(name)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    let cleaned: String = leaf
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim_matches('-');
    if trimmed.is_empty() {
        "attachment".into()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// Read a reasonably sized UTF-8 file for the editor.
#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_text_file_sync(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn read_text_file_sync(path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    let file = std::fs::File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    text_of(file, &path)
}

fn text_of(file: std::fs::File, path: &Path) -> Result<String, String> {
    let mut bytes = Vec::new();
    file.take(MAX_TEXT_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err(format!(
            "File is too large to edit (maximum {} MB).",
            MAX_TEXT_FILE_BYTES / 1024 / 1024
        ));
    }
    if bytes.contains(&0) {
        return Err("Binary files cannot be edited.".into());
    }
    String::from_utf8(bytes).map_err(|_| "File is not valid UTF-8.".into())
}

/// A path a paired phone named under a project's working copy, refused when it
/// resolves outside it, through `..` or a symlink alike. The real root, and the way from there without any link: a
/// turn can swap a part of it for a link, so it is only read with `find` and `list`, which follow none. What is in a
/// `.git` is not there for a phone: its settings can hold a token.
fn inside_root(root: &str, worktree: Option<&str>, relative: &str) -> Result<(PathBuf, PathBuf), String> {
    let project = expand_home(root);
    let (given, root) = match worktree {
        Some(tree) => {
            let tree = expand_home(tree);
            let real = crate::git_harden::worktree_of(&project, &tree)?;
            (tree, real)
        }
        None => {
            let real = crate::phone_places::Places::now().real(&project)?.ok_or("Project folder is unavailable")?;
            (project, real)
        }
    };
    let missing = || "No such file or folder".to_string();
    let asked = Path::new(relative);
    let asked = asked.strip_prefix(&given).or_else(|_| asked.strip_prefix(&root)).unwrap_or(asked);
    let path = root.join(relative).canonicalize().map_err(|_| missing())?;
    let relative = path.strip_prefix(&root).map_err(|_| "That is outside the project")?.to_path_buf();
    if asked.iter().chain(relative.iter()).any(is_git_folder) {
        return Err(missing());
    }
    Ok((root, relative))
}

fn is_git_folder(name: &std::ffi::OsStr) -> bool {
    folded_name(name).as_deref() == Some(".git")
}

/// A folder in a project's working copy, for the phone's file browser. Hides
/// the repository's own `.git`.
#[tauri::command(async)]
pub fn mobile_list_dir(root: String, worktree: Option<String>, relative: String) -> Result<Vec<DirEntry>, String> {
    let (root, relative) = inside_root(&root, worktree.as_deref(), &relative)?;
    list_inside(&root, &relative)
}

fn list_inside(root: &Path, relative: &Path) -> Result<Vec<DirEntry>, String> {
    let dir = root.join(relative);
    let names = crate::nofollow::list(root, relative).map_err(|e| format!("{}: {e}", dir.display()))?;
    let entries = names.into_iter().filter_map(|(name, folder)| {
        let path = dir.join(&name);
        // A link is a folder only where the phone can open it as one.
        let linked = || std::fs::canonicalize(&path).is_ok_and(|real| real.starts_with(root) && real.is_dir());
        Some(DirEntry { ignored: false, name: name.to_str()?.to_string(), path: path_to_js(&path), is_dir: folder || linked() })
    });
    Ok(mark_and_sort(&dir, entries.filter(|entry| entry.name != ".DS_Store" && !is_git_folder(entry.name.as_ref())).collect()))
}

/// A text file in a project's working copy, for the phone's file browser.
#[tauri::command]
pub async fn mobile_read_text_file(root: String, worktree: Option<String>, relative: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        mobile_read_sync(&root, worktree.as_deref(), &relative)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn mobile_read_sync(root: &str, worktree: Option<&str>, relative: &str) -> Result<String, String> {
    let (root, relative) = inside_root(root, worktree, relative)?;
    read_inside(&root, &relative)
}

fn read_inside(root: &Path, relative: &Path) -> Result<String, String> {
    match find(root, relative).map_err(|e| format!("{}: {e}", relative.display()))? {
        Found::File(file) => text_of(file, relative),
        _ => Err("Not a file".into()),
    }
}

/// A name as the volume may take it: it holds no two names that differ only in letter case or in how a letter is
/// written, and to APFS `ſ` is an `s`. Folds more than any volume does, so at worst a question is asked too many. None if it is not text.
fn folded_name(name: &std::ffi::OsStr) -> Option<String> {
    use unicode_normalization::UnicodeNormalization;
    // Older volumes leave these out.
    let ignored = |c: &char| matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}');
    Some(name.to_str()?.nfkd().filter(|c| !ignored(c)).collect::<String>().to_uppercase().to_lowercase())
}

/// Whether every path leads into `root`, links followed, and to none of the files and folders there that run or
/// steer programs: `.git` and those of `project_files`. A file that is not there yet counts by its folder; a link to nothing does not lead inside.
#[tauri::command(async)]
pub fn paths_inside(root: String, paths: Vec<String>) -> bool {
    let kept = |path: &Path| {
        path.components().any(|c| {
            let Some(asked) = folded_name(c.as_os_str()) else { return true };
            asked == ".git" || crate::project_files::guarded_names().any(|name| asked == name.to_lowercase())
        })
    };
    let asked = expand_home(&root);
    let Ok(root) = std::fs::canonicalize(&asked) else { return false };
    let inside = |path: &String| {
        let path = root.join(path);
        // By the name asked for too: `.codex` may be a link to an ordinary folder of the project.
        let named = path.strip_prefix(&root).or_else(|_| path.strip_prefix(&asked)).unwrap_or(&path);
        if path.components().any(|c| c == std::path::Component::ParentDir) || kept(named) {
            return false;
        }
        let Some(there) = path.ancestors().find(|p| p.symlink_metadata().is_ok()) else { return false };
        let Ok(real) = std::fs::canonicalize(there) else { return false };
        let Ok(rest) = path.strip_prefix(there) else { return false };
        let real = if rest.as_os_str().is_empty() { real } else { real.join(rest) };
        real.strip_prefix(&root).is_ok_and(|rel| !kept(rel))
    };
    !paths.is_empty() && paths.iter().all(inside)
}

/// Atomically replace a text file from a temporary file in the same directory. With `expected`, only while the
/// file still holds that text, whatever its line endings; false when it does not, and nothing is written then.
/// It is compared right before the rename. Another program can still write in the moment between the two.
#[tauri::command]
pub async fn write_text_file(path: String, content: String, expected: Option<String>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || write_text_file_sync(&path, &content, expected.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// One at a time, so that two editors of this app never write between each other's comparison and rename. Renaming,
/// moving and deleting take it too: a write is either there before, or finds that its file is gone.
static TEXT_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn hold_text_writes() -> std::sync::MutexGuard<'static, ()> {
    TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner())
}

fn holds_text(path: &Path, expected: &str) -> bool {
    let lines = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    std::fs::read_to_string(path).is_ok_and(|now| now == expected || lines(&now) == lines(expected))
}

fn write_text_file_sync(path: &str, content: &str, expected: Option<&str>) -> Result<bool, String> {
    write_text_file_with(path, content, expected, || ())
}

/// `written`: called when the new text is in its temporary file.
fn write_text_file_with(path: &str, content: &str, expected: Option<&str>, written: impl FnOnce()) -> Result<bool, String> {
    let _one = TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    if content.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err(format!(
            "File is too large to save (maximum {} MB).",
            MAX_TEXT_FILE_BYTES / 1024 / 1024
        ));
    }

    let requested = expand_home(path);
    let destination = if requested.exists() {
        std::fs::canonicalize(&requested).map_err(|e| format!("{}: {e}", requested.display()))?
    } else {
        requested
    };
    if destination.is_dir() {
        return Err("Cannot save text to a directory.".into());
    }

    let unchanged = || expected.is_none_or(|text| holds_text(&destination, text));
    if !unchanged() {
        return Ok(false);
    }

    let parent = destination
        .parent()
        .ok_or_else(|| "File has no parent directory.".to_string())?;
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Invalid file name.".to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();

    let mut temporary = None;
    for attempt in 0..100 {
        let candidate = parent.join(format!(
            ".{name}.ante-{}-{stamp}-{attempt}.tmp",
            std::process::id()
        ));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temporary = Some((candidate, file));
                break;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("{}: {error}", candidate.display())),
        }
    }

    let (temporary_path, mut file) =
        temporary.ok_or_else(|| "Could not create a temporary save file.".to_string())?;
    let write_result = (|| -> Result<bool, String> {
        file.write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
        let original = crate::nofollow::open(&destination).ok();
        crate::keep_meta::attributes(original.as_ref(), &file);
        file.sync_all().map_err(|e| e.to_string())?;
        if let Ok(meta) = std::fs::metadata(&destination) {
            std::fs::set_permissions(&temporary_path, meta.permissions())
                .map_err(|e| e.to_string())?;
        }
        written();
        if !unchanged() {
            return Ok(false);
        }
        std::fs::rename(&temporary_path, &destination).map_err(|e| e.to_string())?;
        crate::keep_meta::access_list(original.as_ref(), &file);
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(true)
    })();

    if write_result != Ok(true) {
        let _ = std::fs::remove_file(&temporary_path);
    }
    write_result
}

/// Something is there, also a link that leads nowhere: writing to or renaming onto that would follow or replace it.
fn taken(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// One entry under two spellings of its name. A link is not the file that it points to.
fn same_entry(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let Ok(a_meta) = std::fs::symlink_metadata(a) else {
        return false;
    };
    let Ok(b_meta) = std::fs::symlink_metadata(b) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a_meta.dev() == b_meta.dev() && a_meta.ino() == b_meta.ino()
    }
    #[cfg(not(unix))]
    {
        if a_meta.is_symlink() || b_meta.is_symlink() {
            return false;
        }
        match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(left), Ok(right)) => left == right,
            _ => false,
        }
    }
}

fn split_stem_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    }
}

fn unique_name_in(dir: &Path, name: &str) -> String {
    let (stem, ext) = split_stem_ext(name);
    let mut n = 0u32;
    loop {
        let candidate = match n {
            0 => name.to_string(),
            1 => format!("{stem} copy{ext}"),
            _ => format!("{stem} copy {n}{ext}"),
        };
        if !taken(&dir.join(&candidate)) {
            return candidate;
        }
        n += 1;
        if n > 1000 {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            return format!("{stem} copy {stamp}{ext}");
        }
    }
}

/// A link is copied as a link, as Finder does: not what it leads to, which can be outside the project or the folder itself.
fn copy_recursive(from: &Path, to: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(from).map_err(|e| format!("{}: {e}", from.display()))?;
    #[cfg(unix)]
    if meta.is_symlink() {
        return std::fs::read_link(from).and_then(|target| std::os::unix::fs::symlink(target, to)).map_err(|e| format!("{}: {e}", to.display()));
    }
    #[cfg(not(unix))]
    let meta = if meta.is_symlink() { std::fs::metadata(from).map_err(|e| format!("{}: {e}", from.display()))? } else { meta };
    if meta.is_dir() {
        std::fs::create_dir(to).map_err(|e| format!("{}: {e}", to.display()))?;
        for ent in std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))? {
            let ent = ent.map_err(|e| e.to_string())?;
            copy_recursive(&ent.path(), &to.join(ent.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to)
            .map(|_| ())
            .map_err(|e| format!("{}: {e}", to.display()))
    }
}

fn rename_path_sync(path: &str, name: &str) -> Result<String, String> {
    let _one = TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let from = expand_home(path);
    if !taken(&from) {
        return Err(format!("{}: No such file or directory", from.display()));
    }
    let parent = from
        .parent()
        .ok_or_else(|| "File has no parent directory.".to_string())?;
    let dest = resolve_under(parent, name)?;
    if same_entry(&from, &dest) {
        if from == dest {
            return Ok(from.to_string_lossy().into_owned());
        }
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp = parent.join(format!(
            ".{}.ante-rename-{stamp}",
            file_label(&from, "tmp")
        ));
        std::fs::rename(&from, &tmp).map_err(|e| e.to_string())?;
        if let Err(e) = std::fs::rename(&tmp, &dest) {
            let _ = std::fs::rename(&tmp, &from);
            return Err(e.to_string());
        }
        return Ok(dest.to_string_lossy().into_owned());
    }
    if taken(&dest) {
        return Err(already_exists(&file_label(&dest, name)));
    }
    if dest.starts_with(&from) {
        return Err("Cannot move a folder into itself.".into());
    }
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&from, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Rename `path` to `name` (relative to the current parent; `/` nests).
#[tauri::command]
pub async fn rename_path(path: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || rename_path_sync(&path, &name))
        .await
        .map_err(|e| e.to_string())?
}

/// Into the Trash, unless the person was asked and said permanently. With "Not moved to the Trash" it is still there.
fn delete_path_sync(path: &str, permanently: bool) -> Result<(), String> {
    let _one = TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let path = expand_home(path);
    if !taken(&path) {
        return Err(format!("{}: No such file or directory", path.display()));
    }
    if !permanently {
        return crate::trash::put(&path).map_err(|why| format!("Not moved to the Trash: {why}"));
    }
    if path.is_dir() {
        std::fs::remove_dir_all(&path).map_err(|e| format!("{}: {e}", path.display()))
    } else {
        std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))
    }
}

#[tauri::command]
pub async fn delete_path(path: String, permanently: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_path_sync(&path, permanently.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

fn dir_contains(dir: &Path, dest_parent: &Path) -> bool {
    let dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let dest_parent =
        std::fs::canonicalize(dest_parent).unwrap_or_else(|_| dest_parent.to_path_buf());
    dest_parent.starts_with(&dir)
}

fn copy_path_sync(from: &str, dest_parent: &str) -> Result<String, String> {
    let from = expand_home(from);
    if !from.exists() {
        return Err(format!("{}: No such file or directory", from.display()));
    }
    let dest_parent = expand_home(dest_parent);
    if !dest_parent.is_dir() {
        return Err(format!("{} is not a folder", dest_parent.display()));
    }
    if from.is_dir() && dir_contains(&from, &dest_parent) {
        return Err("Cannot paste a folder into itself.".into());
    }
    let name = unique_name_in(
        &dest_parent,
        &file_label(&from, from.to_str().unwrap_or("copy")),
    );
    let dest = dest_parent.join(&name);
    copy_recursive(&from, &dest)?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn copy_path(from: String, dest_parent: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || copy_path_sync(&from, &dest_parent))
        .await
        .map_err(|e| e.to_string())?
}

fn move_path_sync(from: &str, dest_parent: &str) -> Result<String, String> {
    let _one = TEXT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let from = expand_home(from);
    if !taken(&from) {
        return Err(format!("{}: No such file or directory", from.display()));
    }
    let dest_parent = expand_home(dest_parent);
    if !dest_parent.is_dir() {
        return Err(format!("{} is not a folder", dest_parent.display()));
    }
    if from.is_dir() && dir_contains(&from, &dest_parent) {
        return Err("Cannot paste a folder into itself.".into());
    }
    let name = file_label(&from, from.to_str().unwrap_or("item"));
    let dest = dest_parent.join(&name);
    if same_entry(&from, &dest) {
        return Ok(from.to_string_lossy().into_owned());
    }
    if taken(&dest) {
        return Err(already_exists(&name));
    }
    std::fs::rename(&from, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn move_path(from: String, dest_parent: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || move_path_sync(&from, &dest_parent))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), String> {
    // On Linux `xdg-open` can stay alive until the file manager window closes;
    // waiting on it from the main thread hangs the UI.
    tauri::async_runtime::spawn_blocking(move || reveal_path_sync(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn reveal_path_sync(path: &str) -> Result<(), String> {
    let path = expand_home(path);
    if !path.exists() {
        return Err(format!("{}: No such file or directory", path.display()));
    }
    #[cfg(target_os = "macos")]
    {
        let path_str = path.to_str().ok_or_else(|| "Invalid path".to_string())?;
        let status = Command::new("open")
            .args(["-R", path_str])
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("Could not reveal in Finder.".into());
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // explorer.exe returns 1 even when it opened the folder.
        let path_str = path.to_string_lossy().replace('/', "\\");
        // `.arg` would wrap the whole `/select,...` switch in quotes when the
        // path has spaces; explorer ignores a quoted switch and opens its
        // default folder instead. Only the path itself may be quoted.
        Command::new("explorer")
            .raw_arg(format!("/select,\"{path_str}\""))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let parent = path
            .parent()
            .ok_or_else(|| "File has no parent directory.".to_string())?;
        let status = Command::new("xdg-open")
            .arg(parent)
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("Could not open the containing folder.".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn open_path_with_default_app(path: String) -> Result<(), String> {
    // The Tauri opener command needs a static path scope, and its detached
    // launcher cannot report a failing `open` process back to the UI.
    tauri::async_runtime::spawn_blocking(move || {
        let path = expand_home(&path);
        if !path.is_absolute() {
            return Err("Expected an absolute file path".to_string());
        }
        std::fs::metadata(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        open::that(&path).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(all(test, unix))]
#[path = "fs/settings/tests.rs"]
mod settings_tests;

#[cfg(all(test, target_os = "macos"))]
#[path = "fs/phone/tests.rs"]
mod phone_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_that_ssh_does_not_know_gets_a_sentence() {
        let said = "No ED25519 host key is known for x.\r\nHost key verification failed.\r\nfatal: Could not read from remote repository.";
        assert!(with_host_hint(said).starts_with("This Mac does not know the server") && with_host_hint(said).ends_with(said));
        assert_eq!(with_host_hint("fatal: other"), "fatal: other");
    }

    /// A project that a phone turn has used, with a remote: what the buttons of the window do there.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_phone_project_is_pushed_switched_and_synced() {
        struct Clear;
        impl Drop for Clear {
            fn drop(&mut self) {
                crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
            }
        }
        let _clear = Clear;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (root, up, other) = (base.join("project"), base.join("up.git"), base.join("other"));
        let plain = |at: &Path, args: &[&str]| {
            let out = std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", "-C"]).arg(at).args(args).output().unwrap();
            assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        std::fs::create_dir_all(&root).unwrap();
        plain(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        plain(&root, &["add", "-A"]);
        plain(&root, &["commit", "-q", "-m", "one"]);
        plain(&base, &["clone", "-q", "--bare", "project", "up.git"]);
        plain(&base, &["clone", "-q", "up.git", "other"]);
        plain(&other, &["push", "-q", "origin", "HEAD:refs/heads/topic"]);
        plain(&root, &["remote", "add", "origin", up.to_str().unwrap()]);
        for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgSign", "false")] {
            plain(&root, &["config", key, value]);
        }
        let data = base.join("appdata");
        std::fs::create_dir_all(&data).unwrap();
        crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(crate::git_harden::Ctx { app_data: data.clone(), pairing: false }));
        crate::phone_sandbox::mark_touched(&crate::phone_sandbox::touched_file(&data), &root).unwrap();
        assert!(crate::git_harden::phone_exposed_here(&root));
        crate::git_settings::allow_for_test(&root);
        // The question names the settings as they are, and these steps change them.
        let again = || drop(crate::git_settings::allow_for_test(&root));

        git_push_for(&root).unwrap();
        assert_eq!(plain(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/main");
        again();
        git_checked(&root, &["fetch"]).unwrap();
        assert_eq!(git_checkout_for(&root, "topic", Some("origin")).unwrap(), "topic");
        assert_eq!(plain(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/topic");
        again();
        git_checkout_for(&root, "main", None).unwrap();

        // Both sides have something new.
        let theirs = |name: &str| {
            std::fs::write(other.join(name), "x\n").unwrap();
            plain(&other, &["add", "-A"]);
            plain(&other, &["commit", "-q", "-m", name]);
            plain(&other, &["pull", "-q", "--no-rebase", "--no-edit"]);
            plain(&other, &["push", "-q", "origin", "HEAD:main"]);
        };
        let ours = |name: &str| {
            std::fs::write(root.join(name), "x\n").unwrap();
            plain(&root, &["add", "-A"]);
            plain(&root, &["commit", "-q", "-m", name]);
        };
        theirs("theirs-1");
        ours("ours-1");
        git_sync_changes_for(&root).unwrap();
        assert!(root.join("theirs-1").exists());
        assert_eq!(plain(&up, &["rev-parse", "main"]), plain(&root, &["rev-parse", "main"]));

        // The same where commits are signed: nothing is left halfway.
        plain(&root, &["config", "commit.gpgSign", "true"]);
        again();
        theirs("theirs-2");
        ours("ours-2");
        let before = (plain(&root, &["rev-parse", "HEAD"]), plain(&up, &["rev-parse", "main"]));
        let why = git_sync_changes_for(&root).unwrap_err();
        assert!(why.contains("cannot sign the merge"), "{why}");
        assert_eq!((plain(&root, &["rev-parse", "HEAD"]), plain(&up, &["rev-parse", "main"])), before);
        assert!(unfinished(&root).is_none() && plain(&root, &["status", "--porcelain"]).is_empty());
        // Only theirs is new: there is nothing to sign.
        plain(&root, &["reset", "-q", "--hard", "HEAD~1"]);
        git_sync_changes_for(&root).unwrap();
        assert!(root.join("theirs-2").exists());
    }

    #[test]
    fn only_video_containers_can_join_the_stream_scope() {
        use std::path::Path;
        assert!(is_streamable_video(Path::new("/clips/demo.MP4")));
        assert!(is_streamable_video(Path::new("/clips/demo.webm")));
        for path in [
            "/home/me/.ssh/id_rsa",
            "/notes/a.md",
            "/shot.png",
            "/mp4",
            "/a.mp4.txt",
        ] {
            assert!(!is_streamable_video(Path::new(path)), "{path}");
        }
    }
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn github_rate_limit_blocks_other_commands_until_reset() {
        let backoff = Mutex::new(None);
        let error = "GraphQL: API rate limit already exceeded for user ID 1.";
        let mut calls = 0;
        let result = gh_with_backoff(&backoff, &["pr", "list"], false, |args, _| {
            calls += 1;
            if args[0] == "api" {
                Ok(
                    r#"{"data":{"rateLimit":{"remaining":0,"resetAt":"2099-01-01T00:00:00Z"}}}"#
                        .into(),
                )
            } else {
                Err(error.into())
            }
        });
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(calls, 2);
        assert_eq!(
            gh_with_backoff(&backoff, &["issue", "view", "42"], false, |_, _| {
                panic!("No command may reach GitHub before the reset")
            })
            .unwrap_err(),
            error
        );
        backoff.lock().unwrap().as_mut().unwrap().until =
            SystemTime::now() - Duration::from_secs(1);
        assert_eq!(
            gh_with_backoff(&backoff, &["pr", "list"], false, |_, _| Ok("fresh".into())).unwrap(),
            "fresh"
        );
        assert!(backoff.lock().unwrap().is_none());
    }

    #[test]
    fn github_rate_limit_probe_failure_still_pauses_requests() {
        let backoff = Mutex::new(None);
        let mut calls = 0;
        assert!(gh_with_backoff(&backoff, &["pr", "list"], false, |_, _| {
            calls += 1;
            if calls == 1 {
                Err("GraphQL: API rate limit already exceeded".into())
            } else {
                Err("offline".into())
            }
        })
        .is_err());
        assert_eq!(calls, 2);
        assert!(gh_with_backoff(&backoff, &["pr", "view"], false, |_, _| {
            panic!("A failed reset lookup must not cause a request storm")
        })
        .is_err());
    }

    #[test]
    fn github_secondary_rate_limit_pauses_without_a_quota_probe() {
        let backoff = Mutex::new(None);
        let mut calls = 0;
        assert!(gh_with_backoff(&backoff, &["pr", "list"], false, |_, _| {
            calls += 1;
            Err("You have exceeded a secondary rate limit".into())
        })
        .is_err());
        assert_eq!(calls, 1);
        assert!(backoff.lock().unwrap().is_some());
    }

    #[test]
    fn github_network_errors_do_not_pause_other_commands() {
        let backoff = Mutex::new(None);
        assert!(gh_with_backoff(&backoff, &["pr", "list"], false, |_, _| {
            Err("error connecting to api.github.com".into())
        })
        .is_err());
        assert!(backoff.lock().unwrap().is_none());
        assert!(gh_with_backoff(&backoff, &["pr", "view"], false, |_, _| {
            Ok("fresh".into())
        })
        .is_ok());
    }

    #[test]
    fn github_rate_limit_reset_parser_requires_valid_quota_data() {
        let reset = parse_github_rate_limit_backoff(
            r#"{"data":{"rateLimit":{"remaining":0,"resetAt":"2026-10-06T13:48:40Z"}}}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(reset, UNIX_EPOCH + Duration::from_secs(1791294521));
        assert!(
            parse_github_rate_limit_backoff(r#"{"data":{"rateLimit":{"remaining":10}}}"#)
                .unwrap()
                .is_none()
        );
        assert!(parse_github_rate_limit_backoff(r#"{"errors":[{"message":"offline"}]}"#).is_err());
        assert!(parse_github_rate_limit_backoff(
            r#"{"data":{"rateLimit":{"remaining":0,"resetAt":"invalid"}}}"#
        )
        .is_err());
    }

    #[test]
    fn claude_shell_commands_match_only_requested_bash_tool_ids() {
        let dir = tmp("claude-shell-commands");
        let path = dir.0.join("session.jsonl");
        let records = [
            serde_json::json!({"type":"assistant","message":{"content":[
                {"type":"tool_use","id":"toolu_one","name":"Bash","input":{"command":"npm test"}},
                {"type":"tool_use","id":"toolu_read","name":"Read","input":{"command":"ignore"}}
            ]}}),
            serde_json::json!({"type":"assistant","message":{"content":[
                {"type":"tool_use","id":"toolu_two","name":"Bash","input":{"command":"git status"}}
            ]}}),
        ];
        std::fs::write(&path, records.map(|record| record.to_string()).join("\n")).unwrap();
        let commands =
            claude_shell_commands_from_file(&path, &["toolu_one".into(), "toolu_read".into()])
                .unwrap();
        assert_eq!(
            commands,
            HashMap::from([("toolu_one".into(), "npm test".into())])
        );
    }

    fn assistant_text(text: &str, concat: &str) -> OmpAssistantText {
        OmpAssistantText {
            text: text.into(),
            concat: concat.into(),
        }
    }

    #[test]
    fn generated_image_validation_accepts_png_only() {
        assert!(is_png(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        assert!(!is_png(&[0xff, 0xd8, 0xff, 0x00]));
        assert!(!is_png(b"<html>"));
        assert!(!is_png(&[]));
    }

    #[test]
    fn github_star_status_distinguishes_a_missing_star_from_an_unavailable_check() {
        assert_eq!(
            github_star_status_from_result(Ok(String::new())),
            GitHubStarStatus::Starred
        );
        assert_eq!(
            github_star_status_from_result(Err("gh: Not Found (HTTP 404)".into())),
            GitHubStarStatus::NotStarred
        );
        assert_eq!(
            github_star_status_from_result(Err("GitHub CLI is not installed".into())),
            GitHubStarStatus::Unavailable
        );
    }

    #[test]
    fn omp_active_assistant_texts_keep_active_message_order_with_both_forms() {
        let dir = tmp("omp-active-texts");
        let path = dir.0.join("session.jsonl");
        let records = [
            serde_json::json!({"type":"message","id":"u","message":{"role":"user","content":"User only"}}),
            serde_json::json!({"type":"message","id":"abandoned","parentId":"u","message":{"role":"assistant","content":"Off branch"}}),
            serde_json::json!({"type":"message","id":"a","parentId":"u","message":{"role":"assistant","content":[{"type":"text","text":"First."},{"type":"thinking","thinking":"Hidden"},{"type":"text","text":"Second."}]}}),
            serde_json::json!({"type":"message","id":"tool","parentId":"a","message":{"role":"assistant","content":[{"type":"toolCall","name":"read"}]}}),
            serde_json::json!({"type":"message","id":"b","parentId":"tool","message":{"role":"assistant","content":"Plain"}}),
            serde_json::json!({"type":"custom_message","id":"note","parentId":"b","content":"Note only"}),
        ];
        let jsonl = records.iter().map(|v| format!("{v}\n")).collect::<String>();
        std::fs::write(&path, jsonl).unwrap();
        assert_eq!(
            active_omp_assistant_texts(&path).unwrap(),
            [
                assistant_text("First.\nSecond.", "First.Second."),
                assistant_text("Plain", "Plain"),
            ]
        );
    }

    #[test]
    fn omp_active_assistant_texts_repeat_equal_messages_in_file_order() {
        let dir = tmp("omp-active-texts-repeats");
        let path = dir.0.join("session.jsonl");
        let records = [
            serde_json::json!({"type":"message","id":"a","message":{"role":"assistant","content":"First."}}),
            serde_json::json!({"type":"message","id":"off","parentId":"a","message":{"role":"assistant","content":"First.Second."}}),
            serde_json::json!({"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"text","text":"Second."}]}}),
            serde_json::json!({"type":"message","id":"c","parentId":"b","message":{"role":"assistant","content":"First.Second."}}),
            serde_json::json!({"type":"message","id":"d","parentId":"c","message":{"role":"assistant","content":"First.Second."}}),
        ];
        std::fs::write(
            &path,
            records.iter().map(|v| format!("{v}\n")).collect::<String>(),
        )
        .unwrap();
        assert_eq!(
            active_omp_assistant_texts(&path).unwrap(),
            [
                assistant_text("First.", "First."),
                assistant_text("Second.", "Second."),
                assistant_text("First.Second.", "First.Second."),
                assistant_text("First.Second.", "First.Second."),
            ]
        );
    }

    #[test]
    fn omp_interjections_require_displayed_assistant_anchors() {
        let dir = tmp("omp-interjections");
        let path = dir.0.join("session.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"message\",\"id\":\"u\",\"message\":{\"role\":\"user\",\"content\":\"Go\"}}\n",
                "{\"type\":\"custom_message\",\"id\":\"orphan\",\"parentId\":\"u\",\"display\":true}\n",
                "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"orphan\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Answer\"}]}}\n",
                "{\"type\":\"custom_message\",\"id\":\"hidden\",\"parentId\":\"a1\",\"display\":false}\n",
                "invalid partial line\n",
                "{\"type\":\"message\",\"id\":\"a2\",\"parentId\":\"hidden\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Answer\"}]}}\n",
                "{\"type\":\"custom_message\",\"id\":\"review\",\"parentId\":\"a2\",\"display\":true,\"customType\":\"advisor\",\"details\":{\"notes\":[{\"note\":\"First\",\"severity\":\"nit\"},{\"note\":\"Second\",\"severity\":\"blocker\"}]}}\n",
                "{\"type\":\"message\",\"id\":\"a3\",\"parentId\":\"review\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Checked\"}]}}\n",
            ),
        )
        .unwrap();
        let anchors = parse_omp_interjections(&path).unwrap();
        assert_eq!(anchors.len(), 1);
        assert_eq!(anchors[0].after_assistant_text, "Answer");
        assert_eq!(anchors[0].after_occurrence, 2);
        assert_eq!(
            anchors[0].following_assistant_text.as_deref(),
            Some("Checked")
        );
        assert_eq!(anchors[0].text, "First\n\nSecond");
        assert_eq!(anchors[0].severity.as_deref(), Some("blocker"));
    }

    #[test]
    fn omp_interjections_do_not_coalesce_across_reasoning() {
        let dir = tmp("omp-interjections-reasoning");
        let path = dir.0.join("session.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"message\",\"id\":\"a\",\"message\":{\"role\":\"assistant\",\"content\":\"Answer\"}}\n",
                "{\"type\":\"custom_message\",\"id\":\"review\",\"parentId\":\"a\",\"display\":true,\"content\":\"Check\"}\n",
                "{\"type\":\"message\",\"id\":\"b\",\"parentId\":\"review\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"Wait\"},{\"type\":\"text\",\"text\":\"Checked\"}]}}\n",
            ),
        )
        .unwrap();
        let anchors = parse_omp_interjections(&path).unwrap();
        assert_eq!(anchors[0].following_assistant_text, None);
        assert_eq!(anchors[0].text, "Check");
    }
    #[test]
    fn omp_interjections_follow_active_ancestry_and_keep_text_forms() {
        let dir = tmp("omp-interjections-ancestry");
        let path = dir.0.join("session.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"message\",\"id\":\"a\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"One\"},{\"type\":\"text\",\"text\":\"Two\"}]}}\n",
                "{\"type\":\"custom_message\",\"id\":\"abandoned\",\"parentId\":\"a\",\"display\":true,\"content\":\"Wrong branch\"}\n",
                "{\"type\":\"message\",\"id\":\"t\",\"parentId\":\"a\",\"message\":{\"role\":\"toolResult\",\"content\":\"Done\"}}\n",
                "{\"type\":\"custom_message\",\"id\":\"first\",\"parentId\":\"t\",\"display\":true,\"content\":\"First\"}\n",
                "{\"type\":\"custom_message\",\"id\":\"second\",\"parentId\":\"first\",\"display\":true,\"content\":\"Second\"}\n",
                "{\"type\":\"compaction\",\"id\":\"meta\",\"parentId\":\"second\"}\n",
                "{\"type\":\"custom_message\",\"id\":\"third\",\"parentId\":\"meta\",\"display\":true,\"content\":\"Third\"}\n",
                "{\"type\":\"message\",\"id\":\"b\",\"parentId\":\"third\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Three\"},{\"type\":\"text\",\"text\":\"Four\"}]}}\n",
            ),
        )
        .unwrap();
        let anchors = parse_omp_interjections(&path).unwrap();
        assert_eq!(
            anchors.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        for anchor in &anchors {
            assert_eq!(anchor.after_assistant_text, "One\nTwo");
            assert_eq!(anchor.after_assistant_text_concat, "OneTwo");
            assert_eq!(anchor.after_occurrence, 1);
            assert_eq!(anchor.after_concat_occurrence, 1);
        }
        assert_eq!(anchors[0].following_assistant_text, None);
        assert_eq!(anchors[1].following_assistant_text, None);
        assert_eq!(
            anchors[2].following_assistant_text.as_deref(),
            Some("Three\nFour")
        );
        assert_eq!(
            anchors[2].following_assistant_text_concat.as_deref(),
            Some("ThreeFour")
        );
    }

    #[test]
    fn omp_interjections_do_not_cross_users_or_empty_assistant_messages() {
        let dir = tmp("omp-interjections-barriers");
        let path = dir.0.join("session.jsonl");
        for role in ["user", "assistant"] {
            let records = [
                serde_json::json!({"type":"message","id":"a","message":{"role":"assistant","content":"Earlier"}}),
                serde_json::json!({"type":"message","id":"barrier","parentId":"a","message":{"role":role,"content":[]}}),
                serde_json::json!({"type":"message","id":"tool","parentId":"barrier","message":{"role":"toolResult","content":"Done"}}),
                serde_json::json!({"type":"custom_message","id":"note","parentId":"tool","display":true,"content":"Note"}),
            ];
            let jsonl = records.map(|record| record.to_string()).join("\n");
            std::fs::write(&path, jsonl).unwrap();
            assert!(parse_omp_interjections(&path).unwrap().is_empty());
        }
    }

    #[test]
    fn stat_files_returns_mtime_for_existing_files_only() {
        let dir = tmp("stat-files");
        let path = dir.0.join("notes.md");
        std::fs::write(&path, "hi\n").unwrap();
        let path_string = path.to_string_lossy().into_owned();
        let missing = dir.0.join("gone.md").to_string_lossy().into_owned();

        let stats = stat_files(vec![path_string.clone(), missing.clone()]).unwrap();
        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0].path, path_string);
        assert!(stats[0].mtime_ms.is_some());
        assert_eq!(stats[1].path, missing);
        assert!(stats[1].mtime_ms.is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn saving_keeps_the_tags_and_the_access_list_of_a_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let run = |program: &str, args: &[&str], path: &Path| {
            let out = Command::new(program).args(args).arg(path).output().unwrap();
            assert!(out.status.success(), "{program}: {out:?}");
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let writers: [(&str, fn(&Path)); 3] = [
            ("a.txt", |path| assert!(write_text_file_with(path.to_str().unwrap(), "new", Some("{}"), || ()).unwrap())),
            ("note.md", |path| crate::item_files::atomic_write(path, "new").unwrap()),
            ("mcp.json", |path| crate::mcp::write_test_server(path)),
        ];
        for (name, write) in writers {
            let path = dir.path().join(name);
            std::fs::write(&path, "{}").unwrap();
            for tag in ["example.tag", "com.apple.quarantine"] {
                run("/usr/bin/xattr", &["-w", tag, "0081;00000000;Test;"], &path);
            }
            run("/bin/chmod", &["+a", "everyone allow readattr"], &path);
            if name == "a.txt" {
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
            }
            write(&path);
            assert_ne!(std::fs::read_to_string(&path).unwrap(), "{}", "{name}");
            for tag in ["example.tag", "com.apple.quarantine"] {
                assert!(run("/usr/bin/xattr", &["-p", tag], &path).starts_with("0081;"), "{name} {tag}");
            }
            assert!(run("/bin/ls", &["-le"], &path).contains("allow readattr"), "{name}");
        }
    }

    #[test]
    fn project_location_follows_a_sibling_rename() {
        let parent = tmp("project-location-rename");
        let original = parent.0.join("ante-desktop");
        let renamed = parent.0.join("ante-personal");
        std::fs::create_dir(&original).unwrap();

        let first = resolve_project_location_sync(&path_to_js(&original), None)
            .unwrap()
            .unwrap();
        assert_eq!(first.path, path_to_js(&original));

        std::fs::rename(&original, &renamed).unwrap();
        let resolved = resolve_project_location_sync(&path_to_js(&original), Some(&first.identity))
            .unwrap()
            .unwrap();
        assert_eq!(resolved.path, path_to_js(&renamed));
        assert_eq!(resolved.identity, first.identity);
    }

    #[test]
    fn project_location_does_not_guess_without_a_saved_identity() {
        let parent = tmp("project-location-missing");
        let missing = parent.0.join("old-name");
        std::fs::create_dir(parent.0.join("some-project")).unwrap();

        assert_eq!(
            resolve_project_location_sync(&path_to_js(&missing), None).unwrap(),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_path_is_inside_only_by_where_it_leads() {
        use std::os::unix::fs::symlink;
        let dir = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("ante-inside-{}", uuid::Uuid::new_v4()));
        let root = dir.join("p");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.ts"), "x").unwrap();
        symlink(&dir, root.join("out")).unwrap();
        symlink(dir.join("nothing"), root.join("dangling")).unwrap();
        symlink("src", root.join(".codex")).unwrap();
        symlink("src", root.join(".agents")).unwrap();
        let ask = |paths: &[&str]| paths_inside(root.to_string_lossy().into_owned(), paths.iter().map(|p| p.to_string()).collect());
        let absolute = root.join("src/new/b.ts").to_string_lossy().into_owned();
        assert!(ask(&["src/a.ts", "src/new/b.ts", &absolute]));
        let outside = dir.join("x.ts").to_string_lossy().into_owned();
        for bad in [outside.as_str(), "../x.ts", "src/../../x.ts", "out/x.ts", "dangling", ".git/hooks/pre-commit", ".codex/config.toml", ".agents/x"] {
            assert!(!ask(&["src/a.ts", bad]), "{bad}");
        }
        for kept in [".claude/settings.json", ".ante/settings.json", ".cursor/hooks.json", ".gemini/settings.json", ".opencode/x", ".pi/x", ".omp/x", ".mcp.json", "sub/.mcp.json", "opencode.json", "opencode.jsonc"] {
            assert!(!ask(&[kept]), "{kept}");
        }
        assert!(ask(&["src/claude.ts", "mcp.json", "src/.env"]));
        assert!(!ask(&[]));
        // Every single character that this volume takes for one of a guarded name.
        let guarded = [".mcp.json", ".cursor", ".agents", "opencode.jsonc", ".git", ".pi"];
        for name in guarded {
            std::fs::create_dir_all(root.join("names").join(name)).unwrap();
        }
        let mut others = 0;
        for c in (0x80..0x3000).chain(0xa640..0xa800).chain(0xfb00..0xfb07).chain(0xff00..0xff60).filter_map(char::from_u32) {
            for name in guarded {
                for (at, _) in name.char_indices() {
                    for with in [format!("{}{c}{}", &name[..at], &name[at + 1..]), format!("{}{c}{}", &name[..at], &name[at..])] {
                        if root.join("names").join(&with).exists() {
                            others += 1;
                            assert!(!ask(&[&with]), "{with:?} is {name}");
                        }
                    }
                }
            }
        }
        if cfg!(target_os = "macos") {
            assert!(others > 0, "this volume tells all of them apart");
        }
        assert!(!ask(&[".mcp.j\u{17f}on"]) && !ask(&[".MCP.json"]));
        // Its capital is a plain I. Some volumes take the two for one.
        assert!(!ask(&[".p\u{131}"]));
        assert!(ask(&["src/größe.ts", "src/日本.md"]));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn editor_text_files_round_trip_without_leaving_a_temporary_file() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("ante-editor-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("example.rs");
        std::fs::write(&path, "fn old() {}\n").unwrap();
        let path_string = path.to_string_lossy().into_owned();

        assert_eq!(read_text_file_sync(&path_string).unwrap(), "fn old() {}\n");
        write_text_file_sync(&path_string, "fn new() {}\n", None).unwrap();
        assert_eq!(read_text_file_sync(&path_string).unwrap(), "fn new() {}\n");

        // With what it was typed over: written while the file holds that, with any line endings.
        std::fs::write(&path, "one\r\ntwo\r\n").unwrap();
        assert_eq!(write_text_file_sync(&path_string, "mine\r\n", Some("one\ntwo\n")), Ok(true));
        assert_eq!(write_text_file_sync(&path_string, "stale\n", Some("one\ntwo\n")), Ok(false));
        assert_eq!(read_text_file_sync(&path_string).unwrap(), "mine\r\n");
        // Changed by an agent while the new text was being written.
        let raced = write_text_file_with(&path_string, "stale\n", Some("mine\n"), || std::fs::write(&path, "the agent's\n").unwrap());
        assert_eq!(raced, Ok(false));
        assert_eq!(read_text_file_sync(&path_string).unwrap(), "the agent's\n");
        // Deleted meanwhile: it does not come back by itself.
        let gone = dir.join("gone.rs").to_string_lossy().into_owned();
        assert_eq!(write_text_file_sync(&gone, "x", Some("y")), Ok(false));

        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("example.rs")]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn binary_reads_return_bytes_and_refuse_directories() {
        let dir = tmp("binary-read");
        let file = dir.0.join("shot.png");
        std::fs::write(&file, [0x89, b'P', b'N', b'G', 0x0d]).unwrap();

        let bytes = read_binary_file_sync(&file.to_string_lossy()).unwrap();
        assert_eq!(bytes, vec![0x89, b'P', b'N', b'G', 0x0d]);
        assert!(read_binary_file_sync(&dir.0.to_string_lossy()).is_err());
    }

    #[test]
    fn project_images_read_only_inside_the_project() {
        let dir = tmp("project-image");
        let root = dir.0.join("repo");
        std::fs::create_dir_all(root.join(".github/readme")).unwrap();
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        std::fs::write(root.join(".github/readme/hero.png"), png).unwrap();
        std::fs::write(dir.0.join("secret.png"), b"secret").unwrap();

        let read = |path: &str| read_project_image_sync(&root, Path::new(path));
        assert_eq!(read(".github/readme/hero.png").unwrap(), png);
        assert_eq!(read("./.github/readme/hero.png").unwrap(), png);
        assert!(read("../secret.png").is_err());
        assert!(read(".github/../../secret.png").is_err());
        assert!(read(&dir.0.join("secret.png").to_string_lossy()).is_err());
        assert!(read(".github").is_err());
        assert!(read("").is_err());
        assert!(read("missing.png").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn project_images_refuse_symlinks_out_of_the_project() {
        let dir = tmp("project-image-link");
        let root = dir.0.join("repo");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(dir.0.join("secret.png"), b"secret").unwrap();
        std::fs::write(root.join("docs/inside.png"), b"inside").unwrap();
        std::os::unix::fs::symlink(dir.0.join("secret.png"), root.join("leak.png")).unwrap();
        std::os::unix::fs::symlink(&dir.0, root.join("outside")).unwrap();
        std::os::unix::fs::symlink(root.join("docs/inside.png"), root.join("alias.png")).unwrap();

        let read = |path: &str| read_project_image_sync(&root, Path::new(path));
        assert!(read("leak.png").is_err());
        assert!(read("outside/secret.png").is_err());
        assert_eq!(read("alias.png").unwrap(), b"inside");
    }

    #[test]
    fn project_images_refuse_oversized_files() {
        let dir = tmp("project-image-size");
        let file = std::fs::File::create(dir.0.join("huge.png")).unwrap();
        file.set_len(MAX_DOCUMENT_IMAGE_BYTES + 1).unwrap();
        let error = read_project_image_sync(&dir.0, Path::new("huge.png")).unwrap_err();
        assert!(error.contains("too large"), "{error}");
    }

    #[test]
    fn inspect_paths_reports_files_and_directories() {
        let dir = tmp("inspect-paths");
        let file = dir.0.join("notes.md");
        std::fs::write(&file, "hello\n").unwrap();
        let infos = inspect_paths(vec![
            file.to_string_lossy().into_owned(),
            dir.0.to_string_lossy().into_owned(),
        ]);
        assert_eq!(infos.len(), 2);
        let notes = infos.iter().find(|info| info.name == "notes.md").unwrap();
        assert!(!notes.is_dir);
        assert_eq!(notes.size, 6);
        let folder = infos.iter().find(|info| info.is_dir).unwrap();
        assert_eq!(folder.path, path_to_js(&dir.0));
    }

    #[test]
    fn attachment_bytes_round_trip_through_temp_dir() {
        let encoded =
            read_file_base64_sync(&write_attachment_sync(&std::env::temp_dir().join("ante-desktop-attachments"), "shot.png", "aGVsbG8=").unwrap()).unwrap();
        assert_eq!(encoded, "aGVsbG8=");
        assert_eq!(safe_attachment_name("../../secret.png"), "secret.png");
        assert_eq!(safe_attachment_name(""), "attachment");
    }

    #[test]
    fn staged_attachment_copies_the_file_and_survives_its_source() {
        let root = tmp("stage-root");
        let source_dir = tmp("stage-source");
        let source = source_dir.0.join("Screenshot 1.png");
        std::fs::write(&source, b"png-bytes").unwrap();
        let staged = stage_attachment_sync(
            &root.0,
            "sess/1",
            "Screenshot 1.png",
            Some(&source.to_string_lossy()),
            None,
        )
        .unwrap();
        std::fs::remove_file(&source).unwrap();
        assert_eq!(std::fs::read(&staged).unwrap(), b"png-bytes");
        assert!(Path::new(&staged).starts_with(root.0.join("sess-1")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(Path::new(&staged)), 0o600);
            assert_eq!(mode(Path::new(&staged).parent().unwrap()), 0o700);
        }
    }

    #[test]
    fn staged_attachment_falls_back_to_pasted_data_when_the_source_is_gone() {
        let root = tmp("stage-data");
        let pasted = stage_attachment_sync(&root.0, "s", "image.png", None, Some("aGVsbG8=")).unwrap();
        assert_eq!(std::fs::read(&pasted).unwrap(), b"hello");
        let vanished = stage_attachment_sync(
            &root.0,
            "s",
            "image.png",
            Some("/nonexistent/TemporaryItems/shot.png"),
            Some("aGVsbG8="),
        )
        .unwrap();
        assert_eq!(std::fs::read(&vanished).unwrap(), b"hello");
        assert!(stage_attachment_sync(&root.0, "s", "x.png", Some("/nonexistent/x.png"), None).is_err());
    }

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmp(label: &str) -> Tmp {
        loop {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ante-{label}-{}-{stamp}-{seq}",
                std::process::id()
            ));
            match std::fs::create_dir(&dir) {
                Ok(()) => return Tmp(dir),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("{}", error),
            }
        }
    }

    #[test]
    fn file_preview_cuts_long_lines_between_characters() {
        let root = tmp("preview-multibyte");
        let path = root.0.join("notes.txt");
        // Byte 199 falls inside a two-byte character.
        std::fs::write(&path, "é".repeat(150)).unwrap();
        let lines = read_file_preview(path.to_string_lossy().into_owned(), 3, None).unwrap();
        assert_eq!(lines, vec![format!("{}…", "é".repeat(99))]);
    }

    #[test]
    fn split_stem_ext_keeps_dotfiles_whole() {
        assert_eq!(split_stem_ext("foo.ts"), ("foo", ".ts"));
        assert_eq!(split_stem_ext("foo.d.ts"), ("foo.d", ".ts"));
        assert_eq!(split_stem_ext(".gitignore"), (".gitignore", ""));
        assert_eq!(split_stem_ext("Makefile"), ("Makefile", ""));
    }

    #[test]
    fn rename_delete_and_copy_round_trip() {
        let dir = tmp("tree");
        let file = dir.0.join("notes.md");
        std::fs::write(&file, "hi\n").unwrap();
        let file_s = file.to_string_lossy().into_owned();
        let parent = dir.0.to_string_lossy().into_owned();

        let renamed = rename_path_sync(&file_s, "readme.md").unwrap();
        assert!(Path::new(&renamed).ends_with("readme.md"));
        assert!(!file.exists());
        assert_eq!(std::fs::read_to_string(&renamed).unwrap(), "hi\n");

        let copied = copy_path_sync(&renamed, &parent).unwrap();
        assert!(Path::new(&copied).ends_with("readme copy.md"));
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "hi\n");

        let nested = dir.0.join("docs");
        std::fs::create_dir(&nested).unwrap();
        let moved = move_path_sync(&copied, &nested.to_string_lossy()).unwrap();
        assert!(Path::new(&moved).ends_with("docs/readme copy.md"));
        assert!(!Path::new(&copied).exists());

        delete_path_sync(&renamed, true).unwrap();
        assert!(!Path::new(&renamed).exists());
        delete_path_sync(&nested.to_string_lossy(), true).unwrap();
        assert!(!nested.exists());
    }

    #[test]
    fn a_deleted_file_or_folder_goes_to_the_trash_and_stays_when_it_cannot() {
        let dir = tmp("trashed");
        let at = |name: &str| dir.0.join(name).to_string_lossy().into_owned();
        std::fs::create_dir(dir.0.join("docs")).unwrap();
        std::fs::write(dir.0.join("docs/a.txt"), "mine\n").unwrap();
        std::fs::write(dir.0.join("b.txt"), "mine\n").unwrap();
        for name in ["docs", "b.txt"] {
            assert!(delete_path_sync(&at(name), false).unwrap_err().starts_with("Not moved to the Trash: "));
        }
        assert!(dir.0.join("docs/a.txt").exists() && dir.0.join("b.txt").exists());
        std::fs::create_dir(dir.0.join("trash")).unwrap();
        for name in ["docs", "b.txt"] {
            delete_path_sync(&at(name), false).unwrap();
            assert!(!dir.0.join(name).exists());
        }
        assert_eq!(std::fs::read_to_string(dir.0.join("trash/docs/a.txt")).unwrap(), "mine\n");
        assert!(dir.0.join("trash/b.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_never_taken_for_the_file_it_points_to() {
        use std::os::unix::fs::symlink;
        let dir = tmp("links");
        let at = |name: &str| dir.0.join(name).to_string_lossy().into_owned();
        std::fs::write(dir.0.join("real.txt"), "mine\n").unwrap();
        symlink("real.txt", dir.0.join("link.txt")).unwrap();
        symlink("nowhere", dir.0.join("dangling.txt")).unwrap();
        // The same file through the link: renaming would replace the one with the other.
        assert!(rename_path_sync(&at("link.txt"), "real.txt").is_err());
        assert!(rename_path_sync(&at("real.txt"), "link.txt").is_err());
        assert!(rename_path_sync(&at("real.txt"), "dangling.txt").is_err());
        // A link to a folder goes; the folder stays.
        std::fs::create_dir(dir.0.join("folder")).unwrap();
        std::fs::write(dir.0.join("folder/inside.txt"), "mine\n").unwrap();
        symlink("folder", dir.0.join("folder-link")).unwrap();
        delete_path_sync(&at("folder-link"), true).unwrap();
        assert!(dir.0.join("folder/inside.txt").exists() && !taken(&dir.0.join("folder-link")));
        assert!(create_path(dir.0.to_string_lossy().into_owned(), "dangling.txt".into(), false).is_err());
        assert_ne!(unique_name_in(&dir.0, "dangling.txt"), "dangling.txt");
        std::fs::create_dir(dir.0.join("sub")).unwrap();
        symlink("nowhere", dir.0.join("sub/real.txt")).unwrap();
        assert!(move_path_sync(&at("real.txt"), &at("sub")).is_err());
        delete_path_sync(&at("link.txt"), true).unwrap();
        delete_path_sync(&at("dangling.txt"), true).unwrap();
        assert_eq!(std::fs::read_to_string(dir.0.join("real.txt")).unwrap(), "mine\n");
        assert!(std::fs::symlink_metadata(dir.0.join("sub/real.txt")).unwrap().is_symlink());
    }

    #[test]
    fn copy_folder_gets_a_unique_name_and_rejects_paste_into_self() {
        let dir = tmp("folder");
        let src = dir.0.join("src");
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join("a.rs"), "fn a() {}\n").unwrap();
        let parent = dir.0.to_string_lossy().into_owned();
        let src_s = src.to_string_lossy().into_owned();

        let copied = copy_path_sync(&src_s, &parent).unwrap();
        assert!(Path::new(&copied).ends_with("src copy"));
        assert!(Path::new(&copied).join("a.rs").exists());

        let err = copy_path_sync(&src_s, &src_s).unwrap_err();
        assert!(err.contains("itself"));
    }

    #[cfg(unix)]
    #[test]
    fn a_copied_link_stays_a_link() {
        use std::os::unix::fs::symlink;
        let dir = tmp("copied-links");
        std::fs::write(dir.0.join("outside.txt"), "private\n").unwrap();
        let src = dir.0.join("src");
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join("a.txt"), "a\n").unwrap();
        symlink("../outside.txt", src.join("link")).unwrap();
        symlink("nowhere", src.join("dangling")).unwrap();
        // One that leads to its own folder would never end.
        symlink("..", src.join("up")).unwrap();
        let copied = PathBuf::from(copy_path_sync(src.to_str().unwrap(), dir.0.to_str().unwrap()).unwrap());
        for (name, target) in [("link", "../outside.txt"), ("dangling", "nowhere"), ("up", "..")] {
            assert_eq!(std::fs::read_link(copied.join(name)).unwrap(), Path::new(target));
        }
        assert_eq!(std::fs::read_to_string(copied.join("a.txt")).unwrap(), "a\n");
        assert!(std::fs::read_link(copy_path_sync(src.join("link").to_str().unwrap(), dir.0.to_str().unwrap()).unwrap()).is_ok());
    }

    /// What a repository from elsewhere, such as an unpacked archive, can hold.
    #[cfg(unix)]
    #[test]
    fn a_branch_name_never_becomes_an_option_of_git() {
        let dir = tmp("option-names");
        let root = dir.0.join("repo");
        std::fs::create_dir(&root).unwrap();
        assert!(init_git_commit(&root, &[("a.txt", "one\n")]));
        for args in [&["remote", "add", "origin", "https://example.invalid/x"][..], &["update-ref", "refs/remotes/origin/main", "HEAD"], &["checkout", "-b", "topic"]] {
            assert!(git(&root, args));
        }
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        assert!(git(&root, &["commit", "-am", "planted text"]));
        let refs = root.join(".git/refs/remotes/origin");
        std::fs::write(refs.join("HEAD"), "ref: refs/remotes/origin/main\n").unwrap();
        assert_eq!(git_default_branch(&root, Some("origin")).as_deref(), Some("main"));
        let shown = git_range_context_for(&root).unwrap();
        assert!(shown.base == "main" && shown.commit_summary.contains("planted text") && shown.diff_patch.contains("+two"));

        let outside = dir.0.join("outside");
        for (at, target) in [("refs/heads/--output=x", "x..HEAD"), ("refs/remotes/origin/--output=x", "x..HEAD"), ("refs/remotes/origin/--output=x", "x...HEAD")] {
            std::fs::write(&outside, "mine\n").unwrap();
            let _ = std::fs::remove_file(root.join(target));
            std::os::unix::fs::symlink(&outside, root.join(target)).unwrap();
            std::fs::write(refs.join("HEAD"), format!("ref: {at}\n")).unwrap();
            // Also one that is there: a file can have any name.
            std::fs::write(refs.join("--output=x"), format!("{}\n", git_stdout(&root, &["rev-parse", "HEAD~1"]).unwrap())).unwrap();
            assert_eq!(git_default_branch(&root, Some("origin")).as_deref(), Some("main"), "{at}");
            let _ = (git_range_context_for(&root), git_history_for(&root, None), git_sync_for(&root));
            assert_eq!(std::fs::read_to_string(&outside).unwrap(), "mine\n", "{at}");
        }
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/--output=x\n").unwrap();
        assert_eq!(git_head_branch(&root), None);
    }

    #[test]
    fn only_a_commit_id_is_taken_from_what_a_fetch_wrote() {
        let dir = tmp("fetch-head");
        assert!(init_git_commit(&dir.0, &[("a.txt", "one\n")]));
        let id = git_stdout(&dir.0, &["rev-parse", "HEAD"]).unwrap();
        std::fs::write(dir.0.join(".git/FETCH_HEAD"), format!("{id}\t\tbranch 'main' of x\n--output=x\t\tbranch\n{id}\tnot-for-merge\tbranch\nabc\t\tbranch\n")).unwrap();
        assert_eq!(fetched_for_merge(&dir.0).unwrap(), [id]);
    }

    #[cfg(unix)]
    #[test]
    fn reading_a_repository_runs_no_program_that_it_names() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp("named-programs");
        let (root, ran, tool) = (dir.0.join("repo"), dir.0.join("ran"), dir.0.join("tool.sh"));
        std::fs::create_dir(&root).unwrap();
        assert!(init_git_commit(&root, &[("a.txt", "one\n")]));
        std::fs::write(&tool, format!("#!/bin/sh\ntouch '{}'\nexit 1\n", ran.display())).unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tool = tool.to_str().unwrap();
        let control = |args: &[&str]| {
            let _ = git(&root, args);
            assert!(ran.exists(), "git by itself runs it: {args:?}");
            std::fs::remove_file(&ran).unwrap();
        };
        // A commit with a signature, and settings that have it checked by a program.
        let text = git_run(&root, &["cat-file", "commit", "HEAD"]).unwrap();
        let signed = text.replacen("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n eA==\n -----END PGP SIGNATURE-----\n\n", 1);
        std::fs::write(dir.0.join("commit"), signed).unwrap();
        let id = git_stdout(&root, &["hash-object", "-t", "commit", "-w", dir.0.join("commit").to_str().unwrap()]).unwrap();
        assert!(git(&root, &["update-ref", "HEAD", &id]));
        for (key, value) in [("log.showSignature", "true"), ("gpg.program", tool)] {
            assert!(git(&root, &["config", key, value]));
        }
        control(&["log", "-1"]);
        assert_eq!(git_history_for(&root, None).unwrap().commits.len(), 1);
        assert!(!ran.exists(), "history");

        // A clone that says it is partial, with a file missing, and a program to fetch it with.
        let blob = git_stdout(&root, &["rev-parse", "HEAD:a.txt"]).unwrap();
        std::fs::remove_file(root.join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
        for (key, value) in [
            ("core.repositoryformatversion", "1"), ("extensions.partialClone", "origin"), ("remote.origin.url", dir.0.to_str().unwrap()),
            ("remote.origin.promisor", "true"), ("remote.origin.uploadpack", tool),
        ] {
            assert!(git(&root, &["config", key, value]));
        }
        control(&["cat-file", "-p", &blob]);
        assert!(git_output(&root, &["cat-file", "-p", &blob]).is_none());
        let _ = (git_file_diff_for(&root, "a.txt", false), git_diff_index_for(&root));
        assert!(!ran.exists(), "a missing file");
        // The same setting from a file that is included.
        assert!(git(&root, &["config", "--unset", "remote.origin.uploadpack"]));
        std::fs::write(dir.0.join("more"), format!("[remote \"origin\"]\n\tuploadpack = {tool}\n")).unwrap();
        assert!(git(&root, &["config", "include.path", dir.0.join("more").to_str().unwrap()]));
        control(&["cat-file", "-p", &blob]);
        assert!(git_output(&root, &["cat-file", "-p", &blob]).is_none() && !ran.exists());
        assert!(git(&root, &["config", "--unset", "include.path"]));

        // The address itself is a program, also when another setting only turns it into one.
        let ext = format!("ext::{tool}");
        for settings in [
            vec![("protocol.ext.allow", "always"), ("remote.origin.url", ext.as_str())],
            vec![("remote.origin.url", "https://example.invalid/r"), (&format!("url.{ext}.insteadOf"), "https://example.invalid/r")],
        ] {
            for (key, value) in settings {
                assert!(git(&root, &["config", key, value]));
            }
            control(&["cat-file", "-p", &blob]);
            assert!(git_output(&root, &["cat-file", "-p", &blob]).is_none() && !ran.exists());
        }
        for section in [format!("url.{ext}"), "protocol.ext".into()] {
            assert!(git(&root, &["config", "--remove-section", &section]));
        }

        // A server that asks for a password, and a program that gives it.
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/r", server.local_addr().unwrap());
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            for stream in server.incoming() {
                let Ok(mut stream) = stream else { return };
                let _ = stream.read(&mut [0; 4096]);
                let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"r\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            }
        });
        // An empty helper: none of this Mac's own is asked.
        for (key, value) in [("remote.origin.url", url.as_str()), ("core.askPass", tool), ("credential.helper", "")] {
            assert!(git(&root, &["config", key, value]));
        }
        control(&["cat-file", "-p", &blob]);
        assert!(git_output(&root, &["cat-file", "-p", &blob]).is_none() && !ran.exists());
    }

    /// An ordinary partial clone still gets what it left out.
    #[test]
    fn a_partial_clone_still_fetches_what_is_missing() {
        let dir = tmp("partial");
        let (from, to) = (dir.0.join("from"), dir.0.join("to"));
        std::fs::create_dir(&from).unwrap();
        assert!(init_git_commit(&from, &[("a.txt", "one\n")]) && git(&from, &["config", "uploadpack.allowFilter", "true"]));
        assert!(git(&from, &["config", "uploadpack.allowAnySHA1InWant", "true"]));
        let url = format!("file://{}", from.display());
        assert!(git(&dir.0, &["clone", "-q", "--no-checkout", "--filter=blob:none", &url, to.to_str().unwrap()]));
        // Each of these alone stops it. Without a URL of its own, git takes the name of a remote for one.
        for (key, value) in [
            ("core.askPass", "/x"), ("protocol.ext.allow", "always"), ("url.https://x/.insteadOf", "https://y/"),
            ("gc.recentObjectsHook", "/x"), ("remote.other.promisor", "true"), ("remote.origin.url", "ext::x"),
        ] {
            assert!(git(&to, &["config", "--add", key, value]));
            assert!(git_output(&to, &["cat-file", "-p", "HEAD:a.txt"]).is_none(), "{key}");
            assert!(git(&to, &["config", "--unset", key, &format!("^{}", value.replace('.', "\\."))]));
        }
        // From a folder of this Mac only what the person asked for, and allowed. A look fetches from other computers
        // (`a_partial_clone_with_hooks_still_fetches_what_is_missing`).
        assert!(git_output(&to, &["cat-file", "-p", "HEAD:a.txt"]).is_none());
        assert!(git_checked(&to, &["checkout", "main"]).is_err());
        crate::git_settings::allow_for_test(&to);
        assert!(git_output(&to, &["cat-file", "-p", "HEAD:a.txt"]).is_none());
        git_checked(&to, &["checkout", "main"]).unwrap();
        assert_eq!(std::fs::read_to_string(to.join("a.txt")).unwrap(), "one\n");
    }

    /// Without a `.git` it is a folder, whatever is in it. Also where no phone was ever paired.
    #[test]
    fn a_folder_that_looks_like_a_repository_is_none() {
        let dir = tmp("looks-bare");
        let root = dir.0.join("folder");
        std::fs::create_dir(&root).unwrap();
        assert!(git(&root, &["init", "-q", "--bare", "."]) && git(&root, &["config", "core.bare", "false"]));
        assert!(git(&root, &["config", "core.worktree", root.to_str().unwrap()]));
        std::fs::create_dir(root.join("sub")).unwrap();
        for at in [root.clone(), root.join("sub")] {
            assert!(git(&at, &["rev-parse", "--absolute-git-dir"]));
            assert!(git_output(&at, &["status", "--porcelain"]).is_none(), "{}", at.display());
        }
        // Nothing in it is dangerous, but it does not say that it is bare.
        assert!(git(&root, &["config", "--unset", "core.worktree"]) && git(&root, &["config", "--unset", "core.bare"]));
        assert!(git(&root, &["rev-parse", "--absolute-git-dir"]));
        assert!(git_output(&root, &["for-each-ref"]).is_none());
        assert!(git(&root, &["config", "core.bare", "true"]) && git_output(&root, &["for-each-ref"]).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn copy_rejects_paste_into_self_through_a_symlink_alias() {
        let dir = tmp("folder-alias");
        let src = dir.0.join("src");
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join("a.rs"), "fn a() {}\n").unwrap();
        let alias = dir.0.join("alias");
        std::os::unix::fs::symlink(&src, &alias).unwrap();
        let src_s = src.to_string_lossy().into_owned();
        let alias_s = alias.to_string_lossy().into_owned();

        let err = copy_path_sync(&src_s, &alias_s).unwrap_err();
        assert!(err.contains("itself"));
        let err = move_path_sync(&src_s, &alias_s).unwrap_err();
        assert!(err.contains("itself"));
    }

    fn relative_paths(files: &[ProjectFile]) -> Vec<&str> {
        files.iter().map(|f| f.relative.as_str()).collect()
    }

    #[test]
    fn walk_skips_vendor_dirs_and_gitignore_names() {
        let dir = tmp("index-walk");
        std::fs::write(dir.0.join("app.ts"), "x\n").unwrap();
        std::fs::create_dir_all(dir.0.join("src")).unwrap();
        std::fs::write(dir.0.join("src").join("main.ts"), "x\n").unwrap();
        std::fs::create_dir_all(dir.0.join("node_modules").join("pkg")).unwrap();
        std::fs::write(
            dir.0.join("node_modules").join("pkg").join("index.js"),
            "x\n",
        )
        .unwrap();
        std::fs::write(dir.0.join(".gitignore"), "secret.txt\n").unwrap();
        std::fs::write(dir.0.join("secret.txt"), "nope\n").unwrap();

        let files = walk_project_files(&dir.0, WalkStop::Never);
        let paths = relative_paths(&files);
        assert!(paths.contains(&"app.ts"));
        assert!(paths.contains(&"src/main.ts"));
        assert!(paths.contains(&".gitignore"));
        assert!(!paths.iter().any(|r| r.contains("node_modules")));
        assert!(!paths.contains(&"secret.txt"));
    }

    #[test]
    fn walk_stops_early_when_cancelled() {
        let dir = tmp("index-walk-cancelled");
        for index in 0..64 {
            std::fs::create_dir_all(dir.0.join(format!("dir{index}"))).unwrap();
            std::fs::write(dir.0.join(format!("dir{index}")).join("app.ts"), "x\n").unwrap();
        }
        let uncancelled = walk_project_files(&dir.0, WalkStop::Never);
        assert_eq!(uncancelled.len(), 64);

        let cancel = AtomicBool::new(true);
        assert!(walk_project_files(&dir.0, WalkStop::Flag(&cancel)).is_empty());
        // The same walk when nothing is cancelled must still see every file.
        let live = AtomicBool::new(false);
        assert_eq!(walk_project_files(&dir.0, WalkStop::Flag(&live)).len(), 64);
    }

    #[test]
    fn walk_stops_between_entries_not_only_before_the_first_directory() {
        let dir = tmp("index-walk-midway");
        // Flat, so the entries the walk accepts are files: a tree of
        // directories would be pushed, not collected, and stopping midway would
        // still look empty.
        for index in 0..64 {
            std::fs::write(dir.0.join(format!("file{index}.ts")), "x\n").unwrap();
        }
        let all = walk_project_files(&dir.0, WalkStop::Never);
        assert_eq!(all.len(), 64);

        // Stopping partway through the first directory's entries is the only
        // outcome that distinguishes the per-entry check from the up-front one:
        // no up-front check yields all 64, a check that fires on the first
        // directory yields 0.
        let midway = walk_project_files(&dir.0, WalkStop::AfterEntries(5));
        assert!(
            !midway.is_empty() && midway.len() < all.len(),
            "expected a partial listing, got {} of {}",
            midway.len(),
            all.len()
        );
    }

    #[test]
    fn walk_skips_app_bundles() {
        let dir = tmp("index-bundle");
        std::fs::write(dir.0.join("app.ts"), "x\n").unwrap();
        let bundle = dir.0.join("Some.app").join("Contents");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("Info.plist"), "x\n").unwrap();

        let files = walk_project_files(&dir.0, WalkStop::Never);
        let paths = relative_paths(&files);
        assert!(paths.contains(&"app.ts"));
        assert!(!paths.iter().any(|r| r.contains("Some.app")));
    }

    #[test]
    fn home_root_is_not_indexed() {
        let Some(home) = dirs_home() else { return };
        let files = list_project_files_sync(&home).unwrap();
        assert!(files.is_empty());
        assert!(list_project_files_sync("~").unwrap().is_empty());
        assert!(!is_indexable_root(Path::new("/")));
    }

    #[test]
    fn project_dirs_stay_indexable() {
        let dir = tmp("index-root");
        assert!(is_indexable_root(&dir.0));
    }

    fn ignored_names(entries: &[DirEntry]) -> Vec<String> {
        entries
            .iter()
            .filter(|e| e.ignored)
            .map(|e| e.name.clone())
            .collect()
    }

    fn is_ignored(dir: &Path, name: &str) -> bool {
        ignored_names(&list_dir_sync(dir).unwrap())
            .iter()
            .any(|n| n == name)
    }

    #[test]
    fn inside_root_refuses_paths_that_leave_the_project() {
        let dir = tmp("mobile-inside-root");
        let project = dir.0.join("project");
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(project.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(dir.0.join("secret"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.0.join("secret"), project.join("link")).unwrap();
        let root = project.to_string_lossy();

        assert!(inside_root(&root, None, "src/main.rs").is_ok());
        assert!(inside_root(&root, None, "").is_ok());
        assert!(inside_root(&root, None, "../secret").is_err());
        assert!(inside_root(&root, None, &dir.0.join("secret").to_string_lossy()).is_err());
        #[cfg(unix)]
        assert!(inside_root(&root, None, "link").is_err());
    }

    /// A project with links, and a file beside it that no phone may read.
    #[cfg(unix)]
    fn project_with_links(label: &str) -> (Tmp, PathBuf) {
        use std::os::unix::fs::symlink;
        let dir = tmp(label);
        let project = dir.0.join("project");
        let out = dir.0.join("out");
        for folder in [project.join("sub"), project.join("moved"), out.clone()] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(out.join("secret"), "SECRET one\nSECRET two\n").unwrap();
        std::fs::write(out.join("inner.txt"), "SECRET inner\n").unwrap();
        for name in ["was-file", "was-file-staged", "sub/a.txt", "moved/inner.txt"] {
            std::fs::write(project.join(name), "mine\n").unwrap();
        }
        symlink("sub/a.txt", project.join("tracked-link")).unwrap();
        for args in [&["init", "-q"][..], &["config", "user.email", "t@t"], &["config", "user.name", "t"], &["add", "."], &["commit", "-qm", "init"]] {
            assert!(git_run(&project, args).is_some() || Command::new("git").args(args).current_dir(&project).status().unwrap().success(), "{args:?}");
        }
        for name in ["was-file", "was-file-staged", "tracked-link"] {
            std::fs::remove_file(project.join(name)).unwrap();
            symlink("../out/secret", project.join(name)).unwrap();
        }
        assert!(Command::new("git").args(["add", "was-file-staged"]).current_dir(&project).status().unwrap().success());
        std::fs::remove_dir_all(project.join("moved")).unwrap();
        symlink("../out", project.join("moved")).unwrap();
        symlink(out.join("secret"), project.join("new-link")).unwrap();
        symlink("sub/a.txt", project.join("near-link")).unwrap();
        symlink("nowhere", project.join("dangling")).unwrap();
        let fifo = std::ffi::CString::new(project.join("fifo").to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        (dir, project)
    }

    #[cfg(unix)]
    #[test]
    fn changes_show_the_path_in_a_link_and_never_its_target() {
        let (dir, project) = project_with_links("diff-links");
        // As `mobileProjectChanges` does it: the list, then the diff of each file.
        let index = git_diff_files_for(&project);
        let mut seen = BTreeMap::new();
        for file in &index.files {
            for staged in [false, true] {
                let diff = git_file_diff_for(&project, &file.relative, staged).unwrap();
                assert!(!format!("{diff:?}").contains("SECRET"), "{diff:?}");
                if staged != file.unstaged {
                    seen.insert(file.relative.as_str(), (file.status.as_str(), diff.current, diff.link, file.additions));
                }
            }
        }
        let away = dir.0.join("out/secret").to_string_lossy().into_owned();
        let link = |status, text: &str, lines| Some((status, text.to_string(), true, lines));
        assert_eq!(seen.remove("new-link"), link("untracked", &away, 1));
        assert_eq!(seen.remove("near-link"), link("untracked", "sub/a.txt", 1));
        assert_eq!(seen.remove("dangling"), link("untracked", "nowhere", 1));
        assert_eq!(seen.remove("moved"), link("untracked", "../out", 1));
        assert_eq!(seen.remove("tracked-link"), link("modified", "../out/secret", 1));
        for name in ["was-file", "was-file-staged"] {
            let (_, text, is_link, _) = seen.remove(name).unwrap();
            assert_eq!((text.as_str(), is_link), ("../out/secret", true), "{name}");
        }
        assert_eq!(seen.remove("moved/inner.txt"), Some(("deleted", String::new(), false, 0)));
        assert!(seen.is_empty(), "{seen:?}");
        // Not listed by git, and asked for by name it does not hang.
        assert_eq!(git_file_diff_for(&project, "fifo", false).unwrap().current, "");
        assert_eq!(git_file_diff_for(&project, "moved/secret", false).unwrap().current, "");
        assert_eq!((text_line_count(&project, "moved/secret"), text_line_count(&project, "fifo")), (0, 0));

        // A part of a link cannot be staged: that would make a file of it, or put the target's text in.
        for name in ["new-link", "tracked-link", "was-file"] {
            let refused = git_stage_contents_for(&project, name, b"SECRET one\n", None).unwrap_err();
            assert!(refused.contains("symbolic link"), "{refused}");
        }
        git_stage_file_for(&project, "new-link").unwrap();
        assert_eq!(git_file_diff_for(&project, "new-link", true).unwrap().current, away);

        // Discard takes the link, and leaves what it led to.
        for name in ["dangling", "near-link", "was-file", "tracked-link"] {
            let version = discard_version(&project, name).unwrap();
            assert_eq!(git_discard_file_for(&project, name, &version), Ok(None), "{name}");
        }
        assert!(discard_version(&project, "moved/inner.txt").is_err());
        assert_eq!(std::fs::read_to_string(project.join("was-file")).unwrap(), "mine\n");
        assert_eq!(std::fs::read_link(project.join("tracked-link")).unwrap(), Path::new("sub/a.txt"));
        assert_eq!(std::fs::read_to_string(project.join("sub/a.txt")).unwrap(), "mine\n");
        assert_eq!(std::fs::read_to_string(dir.0.join("out/secret")).unwrap(), "SECRET one\nSECRET two\n");
    }

    #[cfg(unix)]
    #[test]
    fn the_phone_opens_files_and_folders_of_the_project_only() {
        let (dir, project) = project_with_links("mobile-links");
        let root = project.to_string_lossy().into_owned();
        let read = |name: &str| mobile_read_sync(&root, None, name);
        assert_eq!(read("sub/a.txt").unwrap(), "mine\n");
        assert_eq!(read("near-link").unwrap(), "mine\n");
        for name in ["new-link", "was-file", "moved/inner.txt", "dangling", "fifo", "sub", "", "../out/secret"] {
            assert!(read(name).is_err(), "{name}");
        }
        for name in ["new-link", "moved/inner.txt", "../out/secret"] {
            assert_eq!(read(name).unwrap_err(), "That is outside the project", "{name}");
        }
        std::os::unix::fs::symlink("sub", project.join("near-folder")).unwrap();
        let listed = mobile_list_dir(root.clone(), None, String::new()).unwrap();
        let folders: Vec<_> = listed.iter().filter(|e| e.is_dir).map(|e| e.name.as_str()).collect();
        assert_eq!(folders, ["near-folder", "sub"], "a link out of the project is no folder");
        assert!(listed.iter().any(|e| e.name == "moved") && listed.iter().all(|e| e.name != ".git"));
        assert_eq!(mobile_list_dir(root.clone(), None, "near-folder".into()).unwrap()[0].name, "a.txt");
        assert!(mobile_list_dir(root.clone(), None, "moved".into()).is_err());

        // Nothing of a `.git`, by whatever name it is asked for.
        for folder in ["nested/.git", "upper/.GIT", "linked"] {
            std::fs::create_dir_all(project.join(folder)).unwrap();
        }
        std::os::unix::fs::symlink("../sub", project.join("linked/.git")).unwrap();
        std::fs::create_dir(project.join(".github")).unwrap();
        for name in ["nested/.git/config", "upper/.GIT/config", ".gitignore", ".github/a.yml", "sub/.git"] {
            std::fs::write(project.join(name), "text\n").unwrap();
        }
        std::os::unix::fs::symlink(".git/config", project.join("to-config")).unwrap();
        std::os::unix::fs::symlink(".git", project.join("to-git")).unwrap();
        let whole = project.join(".git/config").to_string_lossy().into_owned();
        for name in [".git/config", ".GIT/config", "./.git/config", "sub/../.git/config", "to-config", "to-git/config", "nested/.git/config", "upper/.GIT/config", "linked/.git/a.txt", "sub/.git", &whole] {
            assert_eq!(read(name).unwrap_err(), "No such file or folder", "{name}");
        }
        for name in [".git", "to-git", "nested/.git", ".git/refs"] {
            assert_eq!(mobile_list_dir(root.clone(), None, name.into()).err().unwrap(), "No such file or folder", "{name}");
        }
        assert!(mobile_list_dir(root.clone(), None, "nested".into()).unwrap().is_empty());
        for name in [".gitignore", ".github/a.yml"] {
            assert_eq!(read(name).unwrap(), "text\n", "{name}");
        }

        // A turn swaps a file, or its folder, for a link after it was found to be in the project.
        std::fs::create_dir(project.join("swapped")).unwrap();
        for name in ["swap", "swapped/inner.txt"] {
            std::fs::write(project.join(name), "mine\n").unwrap();
        }
        let found = |name: &str| inside_root(&root, None, name).unwrap();
        let (file, inner, folder) = (found("swap"), found("swapped/inner.txt"), found("swapped"));
        assert_eq!(read_inside(&inner.0, &inner.1).unwrap(), "mine\n");
        assert_eq!(list_inside(&folder.0, &folder.1).unwrap().len(), 1);
        std::fs::remove_file(project.join("swap")).unwrap();
        std::fs::remove_dir_all(project.join("swapped")).unwrap();
        std::os::unix::fs::symlink(dir.0.join("out/secret"), project.join("swap")).unwrap();
        std::os::unix::fs::symlink(dir.0.join("out"), project.join("swapped")).unwrap();
        for (root, relative) in [&file, &inner] {
            assert!(read_inside(root, relative).is_err(), "{relative:?}");
        }
        assert!(list_inside(&folder.0, &folder.1).is_err());
    }

    #[test]
    fn list_dir_sorts_numbered_names_naturally_with_folders_first() {
        let dir = tmp("list-dir-natural-sort");
        for name in [
            "chapter-100.md",
            "chapter-11.md",
            "chapter-09.md",
            "chapter-10.md",
            "Chapter-2.md",
        ] {
            std::fs::write(dir.0.join(name), "").unwrap();
        }
        for name in ["volume-10", "volume-2"] {
            std::fs::create_dir(dir.0.join(name)).unwrap();
        }

        let names: Vec<_> = list_dir_sync(&dir.0)
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(
            names,
            [
                "volume-2",
                "volume-10",
                "Chapter-2.md",
                "chapter-09.md",
                "chapter-10.md",
                "chapter-11.md",
                "chapter-100.md",
            ]
        );
    }

    #[test]
    fn natural_name_sort_handles_multiple_and_large_numbers() {
        let mut names = [
            "part-2-chapter-10",
            "part-10-chapter-1",
            "part-2-chapter-2",
            "part-2-chapter-999999999999999999999999999999",
        ];
        names.sort_by(|a, b| compare_natural_names(a, b));
        assert_eq!(
            names,
            [
                "part-2-chapter-2",
                "part-2-chapter-10",
                "part-2-chapter-999999999999999999999999999999",
                "part-10-chapter-1",
            ]
        );
    }

    #[test]
    fn list_dir_marks_ignored_with_git_semantics() {
        let dir = tmp("list-dir-git");
        let init = Command::new("git")
            .args(["init"])
            .current_dir(&dir.0)
            .output();
        let Ok(init) = init else { return };
        if !init.status.success() {
            return;
        }
        std::fs::write(
            dir.0.join(".gitignore"),
            "*.zzlog\n!keep.zzlog\n/zz-dist\nzz-build/\nnested/*.zztmp\n",
        )
        .unwrap();
        std::fs::write(dir.0.join("a.zzlog"), "x\n").unwrap();
        std::fs::write(dir.0.join("keep.zzlog"), "x\n").unwrap();
        std::fs::write(dir.0.join("zz-build"), "x\n").unwrap();
        std::fs::create_dir_all(dir.0.join("zz-dist")).unwrap();
        std::fs::create_dir_all(dir.0.join("src").join("zz-dist")).unwrap();
        std::fs::create_dir_all(dir.0.join("nested")).unwrap();
        std::fs::write(dir.0.join("nested").join("x.zztmp"), "x\n").unwrap();
        std::fs::write(dir.0.join("nested").join("x.txt"), "x\n").unwrap();

        assert!(is_ignored(&dir.0, ".git"));
        assert!(is_ignored(&dir.0, "a.zzlog"));
        assert!(!is_ignored(&dir.0, "keep.zzlog"));
        assert!(is_ignored(&dir.0, "zz-dist"));
        assert!(!is_ignored(&dir.0.join("src"), "zz-dist"));
        assert!(!is_ignored(&dir.0, "zz-build"));
        assert!(is_ignored(&dir.0.join("nested"), "x.zztmp"));
        assert!(!is_ignored(&dir.0.join("nested"), "x.txt"));
    }

    #[test]
    fn list_dir_falls_back_to_name_parser_outside_git() {
        let dir = tmp("list-dir-plain");
        std::fs::write(dir.0.join(".gitignore"), "secret.txt\n*.log\n").unwrap();
        std::fs::write(dir.0.join("secret.txt"), "x\n").unwrap();
        std::fs::write(dir.0.join("a.log"), "x\n").unwrap();
        std::fs::write(dir.0.join("app.ts"), "x\n").unwrap();

        let mut ignored = ignored_names(&list_dir_sync(&dir.0).unwrap());
        ignored.sort_unstable();
        assert_eq!(ignored, vec!["a.log", "secret.txt"]);
    }

    #[test]
    fn git_ls_files_includes_untracked_and_drops_ignored() {
        let dir = tmp("index-git");
        std::fs::write(dir.0.join("tracked.ts"), "x\n").unwrap();
        std::fs::write(dir.0.join("loose.ts"), "x\n").unwrap();
        std::fs::write(dir.0.join(".gitignore"), "ignored.ts\nnode_modules\n").unwrap();
        std::fs::write(dir.0.join("ignored.ts"), "x\n").unwrap();
        std::fs::create_dir_all(dir.0.join("node_modules")).unwrap();
        std::fs::write(dir.0.join("node_modules").join("pkg.js"), "x\n").unwrap();

        let init = Command::new("git")
            .args(["init"])
            .current_dir(&dir.0)
            .output();
        let Ok(init) = init else { return };
        if !init.status.success() {
            return;
        }
        let add = Command::new("git")
            .args(["add", "tracked.ts", ".gitignore"])
            .current_dir(&dir.0)
            .status();
        if add.map(|s| !s.success()).unwrap_or(true) {
            return;
        }

        let files = list_project_files_sync(&dir.0.to_string_lossy()).unwrap();
        let paths = relative_paths(&files);
        assert!(paths.contains(&"tracked.ts"));
        assert!(paths.contains(&"loose.ts"));
        assert!(!paths.contains(&"ignored.ts"));
        assert!(!paths.iter().any(|r| r.contains("node_modules")));
    }

    #[test]
    fn a_cancelled_git_listing_does_not_return_the_index() {
        let dir = tmp("index-git-cancel");
        if !init_git_commit(&dir.0, &[("tracked.ts", "x\n")]) {
            return;
        }
        let cancel = AtomicBool::new(true);
        assert!(
            git_ls_files(&dir.0, Some(&cancel)).is_none(),
            "cancelled ls-files must not look like a missing git index"
        );
        // The walk still sees the file, so falling through after a cancelled
        // `git_ls_files` would reintroduce the listing the cancel was meant
        // to drop.
        assert!(walk_project_files(&dir.0, WalkStop::Never)
            .iter()
            .any(|file| file.relative == "tracked.ts"));
        let files =
            list_project_files_sync_cancellable(&dir.0.to_string_lossy(), Some(&cancel)).unwrap();
        assert!(files.is_empty());
        assert!(git_ls_files(&dir.0, None)
            .unwrap()
            .iter()
            .any(|file| file.relative == "tracked.ts"));
    }

    fn init_git(dir: &Path, branch: &str, origin: Option<&str>) -> bool {
        let init = Command::new("git").args(["init"]).current_dir(dir).output();
        let Ok(init) = init else { return false };
        if !init.status.success() {
            return false;
        }
        let head = Command::new("git")
            .args(["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")])
            .current_dir(dir)
            .status();
        if head.map(|status| !status.success()).unwrap_or(true) {
            return false;
        }
        if let Some(url) = origin {
            let remote = Command::new("git")
                .args(["remote", "add", "origin", url])
                .current_dir(dir)
                .status();
            if remote.map(|status| !status.success()).unwrap_or(true) {
                return false;
            }
        }
        git(dir, &["config", "user.name", "Ante Desktop"])
            && git(dir, &["config", "user.email", "ante-desktop@test"])
            && git(dir, &["config", "commit.gpgsign", "false"])
            && git(dir, &["config", "core.autocrlf", "false"])
    }

    #[test]
    fn git_info_reads_branch_and_origin_repo() {
        let dir = tmp("git-info");
        if !init_git(
            &dir.0,
            "fix-sidebar",
            Some("https://github.com/acme/widget.git"),
        ) {
            return;
        }
        let info = git_info_for(&dir.0);
        assert_eq!(info.branch.as_deref(), Some("fix-sidebar"));
        assert_eq!(info.repo.as_deref(), Some("widget"));
    }

    #[test]
    fn git_info_falls_back_to_folder_name_without_origin() {
        let dir = tmp("git-info-local");
        if !init_git(&dir.0, "main", None) {
            return;
        }
        let info = git_info_for(&dir.0);
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert_eq!(
            info.repo.as_deref(),
            dir.0.file_name().and_then(|name| name.to_str())
        );
    }

    fn git(dir: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args([
                "-c",
                "user.name=Ante Desktop",
                "-c",
                "user.email=ante-desktop@test",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Ante Desktop")
            .env("GIT_AUTHOR_EMAIL", "ante-desktop@test")
            .env("GIT_COMMITTER_NAME", "Ante Desktop")
            .env("GIT_COMMITTER_EMAIL", "ante-desktop@test")
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn init_git_commit(dir: &Path, files: &[(&str, &str)]) -> bool {
        if !init_git(dir, "main", None) {
            return false;
        }
        for (name, contents) in files {
            if std::fs::write(dir.join(name), contents).is_err() {
                return false;
            }
        }
        git(dir, &["add", "."]) && git(dir, &["commit", "-m", "init"])
    }

    #[test]
    fn selected_commit_preserves_other_staged_files() {
        let repo = tmp("selected-commit");
        assert!(init_git_commit(
            &repo.0,
            &[("chosen.txt", "old\n"), ("other.txt", "old\n")]
        ));
        std::fs::write(repo.0.join("other.txt"), "unrelated staged\n").unwrap();
        assert!(git(&repo.0, &["add", "other.txt"]));
        std::fs::write(repo.0.join("chosen.txt"), "partial staging\n").unwrap();
        assert!(git(&repo.0, &["add", "chosen.txt"]));
        std::fs::write(repo.0.join("chosen.txt"), "chosen working tree\n").unwrap();

        git_commit_selected_for(&repo.0, "Selected only", &["chosen.txt".into()]).unwrap();
        assert_eq!(
            git_stdout(&repo.0, &["show", "HEAD:chosen.txt"]).as_deref(),
            Some("chosen working tree")
        );
        assert_eq!(
            git_stdout(&repo.0, &["show", "HEAD:other.txt"]).as_deref(),
            Some("old")
        );
        assert_eq!(
            git_stdout(&repo.0, &["show", ":other.txt"]).as_deref(),
            Some("unrelated staged")
        );
        assert_eq!(
            git_stdout(&repo.0, &["diff", "--cached", "--name-only"]).as_deref(),
            Some("other.txt")
        );
        // The existing whole-index workflow remains available to other panels.
        git_commit_for(&repo.0, "Remaining staged work").unwrap();
        assert_eq!(
            git_stdout(&repo.0, &["show", "HEAD:other.txt"]).as_deref(),
            Some("unrelated staged")
        );
    }

    #[test]
    fn selected_context_keeps_index_and_excluded_content_private() {
        let repo = tmp("selected-context");
        assert!(init_git_commit(
            &repo.0,
            &[
                ("chosen.txt", "old\n"),
                ("secret.txt", "old\n"),
                ("deleted.txt", "gone\n")
            ]
        ));
        std::fs::write(repo.0.join("secret.txt"), "EXCLUDED_SECRET\n").unwrap();
        std::fs::write(repo.0.join("chosen.txt"), "partial staging\n").unwrap();
        assert!(git(&repo.0, &["add", "."]));
        std::fs::write(repo.0.join("chosen.txt"), "selected work\n").unwrap();
        std::fs::write(repo.0.join("new.txt"), "selected new\n").unwrap();
        std::fs::remove_file(repo.0.join("deleted.txt")).unwrap();
        assert!(git(&repo.0, &["add", "deleted.txt"]));
        let index = std::fs::read(repo.0.join(".git/index")).unwrap();
        let head = git_stdout(&repo.0, &["rev-parse", "HEAD"]);
        let paths = vec!["chosen.txt".into(), "new.txt".into(), "deleted.txt".into()];

        let context = git_selected_context_for(&repo.0, &paths).unwrap();
        assert!(context.patch.contains("+selected work"));
        assert!(context.patch.contains("+selected new"));
        assert!(context.patch.contains("-gone"));
        assert!(!context.patch.contains("EXCLUDED_SECRET"));
        assert!(!context.summary.contains("secret.txt"));
        assert_eq!(std::fs::read(repo.0.join(".git/index")).unwrap(), index);
        assert_eq!(git_stdout(&repo.0, &["rev-parse", "HEAD"]), head);

        git_commit_selected_for(&repo.0, "Add and delete selected files", &paths).unwrap();
        assert_eq!(
            git_stdout(&repo.0, &["show", "HEAD:new.txt"]).as_deref(),
            Some("selected new")
        );
        assert!(git_stdout(&repo.0, &["show", "HEAD:deleted.txt"]).is_none());
        assert_eq!(
            git_stdout(&repo.0, &["show", ":secret.txt"]).as_deref(),
            Some("EXCLUDED_SECRET")
        );
    }

    #[test]
    fn selected_files_work_without_a_head() {
        let repo = tmp("selected-unborn");
        assert!(init_git(&repo.0, "main", None));
        std::fs::write(repo.0.join("chosen.txt"), "chosen\n").unwrap();
        std::fs::write(repo.0.join("other.txt"), "other\n").unwrap();
        assert!(git(&repo.0, &["add", "other.txt"]));
        let paths = vec!["chosen.txt".into()];
        assert!(git_selected_context_for(&repo.0, &paths)
            .unwrap()
            .patch
            .contains("+chosen"));
        git_commit_selected_for(&repo.0, "First selected commit", &paths).unwrap();
        assert_eq!(
            git_stdout(&repo.0, &["ls-tree", "--name-only", "HEAD"]).as_deref(),
            Some("chosen.txt")
        );
        assert_eq!(
            git_stdout(&repo.0, &["diff", "--cached", "--name-only"]).as_deref(),
            Some("other.txt")
        );
    }

    #[test]
    fn selected_paths_reject_directories_and_other_repositories_before_staging() {
        let repo = tmp("selected-invalid");
        assert!(init_git_commit(&repo.0, &[("chosen.txt", "old\n")]));
        let nested = repo.0.join("nested");
        std::fs::create_dir(&nested).unwrap();
        assert!(init_git_commit(&nested, &[("file.txt", "nested\n")]));
        std::fs::create_dir(repo.0.join("missing-folder")).unwrap();
        std::fs::write(repo.0.join("missing-folder/child.txt"), "child\n").unwrap();
        assert!(git(&repo.0, &["add", "missing-folder/child.txt"]));
        std::fs::remove_dir_all(repo.0.join("missing-folder")).unwrap();
        std::fs::write(repo.0.join("chosen.txt"), "unstaged\n").unwrap();
        let index = std::fs::read(repo.0.join(".git/index")).unwrap();
        for invalid in [
            "",
            "../escape",
            ".git/config",
            "./chosen.txt",
            "nested/file.txt",
            "missing-folder",
            "absent.txt",
        ] {
            let paths = vec!["chosen.txt".into(), invalid.into()];
            assert!(
                git_commit_selected_for(&repo.0, "Invalid", &paths).is_err(),
                "{invalid}"
            );
            assert!(
                git_selected_context_for(&repo.0, &paths).is_err(),
                "{invalid}"
            );
            assert_eq!(std::fs::read(repo.0.join(".git/index")).unwrap(), index);
        }
        assert!(git_commit_selected_for(&repo.0, "Empty", &[]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn selected_filenames_are_literal() {
        let repo = tmp("selected-literal");
        assert!(init_git_commit(&repo.0, &[("other.txt", "old\n")]));
        std::fs::write(repo.0.join("other.txt"), "excluded\n").unwrap();
        let paths: Vec<String> = [
            "*",
            ":(glob)*",
            "-flag",
            "line\nbreak",
            "back\\slash",
            "hello é.txt",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        for path in &paths {
            std::fs::write(repo.0.join(path), "literal file\n").unwrap();
        }
        git_commit_selected_for(&repo.0, "Literal filenames", &paths).unwrap();
        assert_eq!(
            git_stdout(&repo.0, &["show", "HEAD:other.txt"]).as_deref(),
            Some("old")
        );
        for path in paths {
            assert_eq!(
                git_stdout(&repo.0, &["show", &format!("HEAD:{path}")]).as_deref(),
                Some("literal file")
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn selected_symlinks_do_not_read_or_commit_outside_files() {
        use std::os::unix::fs::symlink;
        let repo = tmp("selected-symlinks");
        let outside = tmp("selected-outside");
        assert!(init_git_commit(&repo.0, &[("chosen.txt", "old\n")]));
        std::fs::write(outside.0.join("secret.txt"), "OUTSIDE_SECRET\n").unwrap();
        symlink(outside.0.join("secret.txt"), repo.0.join("file-link")).unwrap();
        symlink(&outside.0, repo.0.join("dir-link")).unwrap();
        let context = git_selected_context_for(&repo.0, &["file-link".into()]).unwrap();
        assert!(!context.patch.contains("OUTSIDE_SECRET"));
        assert!(context.patch.contains("new file mode 120000"));
        assert!(git_selected_context_for(&repo.0, &["dir-link/secret.txt".into()]).is_err());
        assert!(
            git_commit_selected_for(&repo.0, "Escape", &["dir-link/secret.txt".into()]).is_err()
        );
    }

    #[test]
    fn locate_files_distinguishes_repos_worktrees_and_deleted_parents() {
        let home = tmp("locate-files");
        let a = home.0.join("a");
        let b = home.0.join("b");
        std::fs::create_dir(&a).unwrap();
        std::fs::create_dir(&b).unwrap();
        assert!(init_git_commit(&a, &[("file.txt", "a\n")]));
        assert!(init_git_commit(&b, &[("file.txt", "b\n")]));
        let tree = home.0.join("worktree");
        assert!(git(
            &a,
            &["worktree", "add", "-b", "other", tree.to_str().unwrap()]
        ));
        for (root, relative) in [
            (&a, "deleted/folder/file.txt"),
            (&b, "file.txt"),
            (&tree, "file.txt"),
        ] {
            let canonical = std::fs::canonicalize(root).unwrap();
            let location = git_locate_file(&root.join(relative)).unwrap().unwrap();
            assert_eq!(std::fs::canonicalize(&location.root).unwrap(), canonical);
            assert_eq!(location.relative, relative);
        }
        assert_eq!(git_locate_file(&home.0.join("outside.txt")).unwrap(), None);
    }

    #[test]
    fn git_diff_stats_are_zero_outside_a_repo() {
        let dir = tmp("git-diff-none");
        std::fs::write(dir.0.join("notes.txt"), "hello\n").unwrap();
        assert_eq!(
            git_diff_stats_for(&dir.0),
            GitDiffStats {
                files: 0,
                additions: 0,
                deletions: 0
            }
        );
    }

    #[test]
    fn git_diff_stats_count_unstaged_and_untracked() {
        let dir = tmp("git-diff-dirty");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\nbeta\ngamma\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "alpha\ngamma\ndelta\n").unwrap();
        std::fs::write(dir.0.join("new.txt"), "hello\nworld\n").unwrap();
        std::fs::write(dir.0.join("ignored.txt"), "nope\n").unwrap();
        std::fs::write(dir.0.join(".gitignore"), "ignored.txt\n").unwrap();

        let stats = git_diff_stats_for(&dir.0);
        // a.txt: -beta +delta; new.txt: +2; .gitignore: +1 untracked
        assert_eq!(stats.files, 3);
        assert_eq!(stats.additions, 4);
        assert_eq!(stats.deletions, 1);
    }

    #[test]
    fn git_diff_stats_are_zero_when_clean() {
        let dir = tmp("git-diff-clean");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        assert_eq!(
            git_diff_stats_for(&dir.0),
            GitDiffStats {
                files: 0,
                additions: 0,
                deletions: 0
            }
        );
    }

    #[test]
    fn git_diff_index_lists_modified_and_untracked() {
        let dir = tmp("git-diff-index");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\nbeta\ngamma\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "alpha\ngamma\ndelta\n").unwrap();
        std::fs::write(dir.0.join("new.txt"), "hello\nworld\n").unwrap();

        let index = git_diff_index_for(&dir.0);
        assert_eq!(index.branch.as_deref(), Some("main"));
        assert_eq!(index.files.len(), 2);

        let modified = index
            .files
            .iter()
            .find(|file| file.relative == "a.txt")
            .unwrap();
        assert_eq!(modified.status, "modified");
        assert_eq!(modified.additions, 1);
        assert_eq!(modified.deletions, 1);

        let untracked = index
            .files
            .iter()
            .find(|file| file.relative == "new.txt")
            .unwrap();
        assert_eq!(untracked.status, "untracked");
        assert_eq!(untracked.additions, 2);
        assert_eq!(untracked.deletions, 0);
    }

    #[test]
    fn git_diff_index_keeps_literal_non_ascii_paths() {
        let dir = tmp("git-diff-quoted-path");
        if !init_git_commit(&dir.0, &[("한글.md", "before\n"), ("my file.txt", "one\n")]) {
            return;
        }
        // Default quoting would otherwise hand the Changes view a C-escaped name.
        assert!(git(&dir.0, &["config", "core.quotePath", "true"]));
        std::fs::write(dir.0.join("한글.md"), "before\nafter\n").unwrap();
        std::fs::write(dir.0.join("my file.txt"), "one\ntwo\n").unwrap();

        let index = git_diff_index_for(&dir.0);
        let hangul = index
            .files
            .iter()
            .find(|file| file.relative == "한글.md")
            .unwrap();
        assert_eq!(hangul.status, "modified");
        assert_eq!(hangul.additions, 1);
        assert!(hangul.unstaged);
        assert!(!hangul.relative.contains('\\'));

        let spaced = index
            .files
            .iter()
            .find(|file| file.relative == "my file.txt")
            .unwrap();
        assert_eq!(spaced.status, "modified");
        assert_eq!(spaced.additions, 1);

        let diff = git_file_diff_for(&dir.0, "한글.md", false).unwrap();
        assert_eq!(diff.relative, "한글.md");
        assert!(diff.current.contains("after"));
    }

    #[test]
    fn git_diff_files_keep_paths_relative_to_nested_workspace() {
        let dir = tmp("git-diff-nested-workspace");
        let workspace = dir.0.join("sub");
        std::fs::create_dir_all(workspace.join("sub")).unwrap();
        assert!(init_git_commit(
            &dir.0,
            &[("sub/file.txt", "original\n"), ("sub/second.txt", "old\n")],
        ));
        std::fs::write(workspace.join("file.txt"), "staged\n").unwrap();
        assert!(git(&dir.0, &["add", "--", "sub/file.txt"]));
        std::fs::write(workspace.join("second.txt"), "unstaged\n").unwrap();
        // Without --relative this collides with the tracked sub/file.txt key.
        std::fs::write(workspace.join("sub/file.txt"), "untracked\n").unwrap();

        let changes = git_diff_files_for(&workspace);
        assert_eq!(changes.files.len(), 3);
        for (relative, staged, unstaged) in [
            ("file.txt", true, false),
            ("second.txt", false, true),
            ("sub/file.txt", false, true),
        ] {
            let file = changes
                .files
                .iter()
                .find(|file| file.relative == relative)
                .unwrap();
            assert_eq!(file.path, path_to_js(&workspace.join(relative)));
            assert_eq!((file.staged, file.unstaged), (staged, unstaged));
        }
        let staged = git_file_diff_for(&workspace, "file.txt", true).unwrap();
        assert_eq!(staged.original, "original\n");
        assert_eq!(staged.current, "staged\n");
    }

    #[test]
    fn git_file_diff_returns_both_sides() {
        let dir = tmp("git-file-diff");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\nbeta\ngamma\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "alpha\ngamma\ndelta\n").unwrap();

        let diff = git_file_diff_for(&dir.0, "a.txt", false).unwrap();
        assert_eq!(diff.status, "modified");
        assert_eq!(diff.original, "alpha\nbeta\ngamma\n");
        assert_eq!(diff.current, "alpha\ngamma\ndelta\n");
        assert!(!diff.binary);
        assert!(!diff.too_large);
    }

    #[test]
    fn git_file_diff_staged_reads_head_and_index() {
        let dir = tmp("git-file-diff-staged");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();

        let diff = git_file_diff_for(&dir.0, "a.txt", true).unwrap();
        assert_eq!(diff.status, "modified");
        assert_eq!(diff.original, "alpha\n");
        assert_eq!(diff.current, "beta\n");
    }

    #[test]
    fn git_file_diff_staged_handles_additions_and_deletions() {
        let dir = tmp("git-file-diff-staged-status");
        if !init_git_commit(&dir.0, &[("gone.txt", "old\n")]) {
            return;
        }
        std::fs::write(dir.0.join("new.txt"), "new\n").unwrap();
        std::fs::remove_file(dir.0.join("gone.txt")).unwrap();
        assert!(git(&dir.0, &["add", "-A"]));

        let added = git_file_diff_for(&dir.0, "new.txt", true).unwrap();
        assert_eq!(added.status, "added");
        assert_eq!(added.original, "");
        assert_eq!(added.current, "new\n");

        let deleted = git_file_diff_for(&dir.0, "gone.txt", true).unwrap();
        assert_eq!(deleted.status, "deleted");
        assert_eq!(deleted.original, "old\n");
        assert_eq!(deleted.current, "");
    }

    #[test]
    fn git_file_diff_separates_staged_and_unstaged_changes() {
        let dir = tmp("git-file-diff-partial");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\nbeta\ngamma\ndelta\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "alpha\nBETA\ngamma\nDELTA\n").unwrap();
        git_stage_contents_for(&dir.0, "a.txt", b"alpha\nBETA\ngamma\ndelta\n", None).unwrap();

        let staged = git_file_diff_for(&dir.0, "a.txt", true).unwrap();
        assert_eq!(staged.original, "alpha\nbeta\ngamma\ndelta\n");
        assert_eq!(staged.current, "alpha\nBETA\ngamma\ndelta\n");

        let unstaged = git_file_diff_for(&dir.0, "a.txt", false).unwrap();
        assert_eq!(unstaged.original, "alpha\nBETA\ngamma\ndelta\n");
        assert_eq!(unstaged.current, "alpha\nBETA\ngamma\nDELTA\n");
    }

    #[test]
    fn git_file_diff_untracked_has_empty_original() {
        let dir = tmp("git-file-diff-new");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("new.txt"), "hello\n").unwrap();

        let diff = git_file_diff_for(&dir.0, "new.txt", false).unwrap();
        assert_eq!(diff.status, "untracked");
        assert_eq!(diff.original, "");
        assert_eq!(diff.current, "hello\n");
    }

    #[test]
    fn git_file_diff_deleted_has_empty_current() {
        let dir = tmp("git-file-diff-del");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::remove_file(dir.0.join("a.txt")).unwrap();

        let diff = git_file_diff_for(&dir.0, "a.txt", false).unwrap();
        assert_eq!(diff.status, "deleted");
        assert_eq!(diff.original, "alpha\n");
        assert_eq!(diff.current, "");
    }

    #[test]
    fn git_file_diff_rejects_path_escape() {
        let dir = tmp("git-file-diff-escape");
        assert!(git_file_diff_for(&dir.0, "../secret.txt", false).is_err());
    }

    #[test]
    fn git_file_diff_rejects_outside_a_repo() {
        let dir = tmp("git-file-diff-none");
        std::fs::write(dir.0.join("notes.txt"), "hello\n").unwrap();
        assert!(git_file_diff_for(&dir.0, "notes.txt", false).is_err());
    }

    #[test]
    fn parse_git_decorations_classifies_head_local_remote_and_tags() {
        let remotes = vec!["origin".to_string()];
        let (head, refs) = parse_git_decorations(
            "HEAD -> main, origin/main, origin/HEAD, tag: v0.1.30, fix/foo",
            Some("abc"),
            "abc",
            &remotes,
        );
        assert!(head);
        assert_eq!(
            refs,
            vec![
                GitHistoryRef {
                    name: "main".into(),
                    kind: "local".into()
                },
                GitHistoryRef {
                    name: "origin/main".into(),
                    kind: "remote".into()
                },
                GitHistoryRef {
                    name: "v0.1.30".into(),
                    kind: "tag".into()
                },
                GitHistoryRef {
                    name: "fix/foo".into(),
                    kind: "local".into()
                },
            ]
        );
    }

    #[test]
    fn git_history_lists_commits_parents_and_head() {
        let dir = tmp("git-history");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "second"]));

        let history = git_history_for(&dir.0, Some(10)).unwrap();
        assert_eq!(history.commits.len(), 2);
        assert_eq!(history.commits[0].subject, "second");
        assert_eq!(history.commits[1].subject, "init");
        assert_eq!(
            history.commits[0].parents,
            vec![history.commits[1].sha.clone()]
        );
        assert!(history.commits[0].head);
        assert!(!history.commits[1].head);
        assert!(history.commits[0]
            .refs
            .iter()
            .any(|r| r.kind == "local" && r.name == "main"));
    }

    #[test]
    fn git_history_empty_outside_a_repo() {
        let dir = tmp("git-history-none");
        assert_eq!(
            git_history_for(&dir.0, None).unwrap(),
            GitHistory::default()
        );
    }

    #[test]
    fn git_commit_diff_reads_parent_and_current() {
        let dir = tmp("git-commit-diff");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "update a"]));
        let history = git_history_for(&dir.0, Some(1)).unwrap();
        let sha = &history.commits[0].sha;

        let files = git_commit_files_for(&dir.0, sha).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].relative, "a.txt");
        assert_eq!(files[0].status, "modified");
        assert_eq!(files[0].path, path_to_js(&dir.0.join("a.txt")));

        let diff = git_commit_file_diff_for(&dir.0, sha, "a.txt").unwrap();
        assert_eq!(diff.original, "alpha\n");
        assert_eq!(diff.current, "beta\n");
        assert_eq!(diff.status, "modified");
        assert_eq!(diff.path, path_to_js(&dir.0.join("a.txt")));
    }

    #[test]
    fn git_commit_diff_root_commit_is_added() {
        let dir = tmp("git-commit-root");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        let history = git_history_for(&dir.0, Some(1)).unwrap();
        let sha = &history.commits[0].sha;
        let files = git_commit_files_for(&dir.0, sha).unwrap();
        assert_eq!(files[0].status, "added");
        let diff = git_commit_file_diff_for(&dir.0, sha, "a.txt").unwrap();
        assert_eq!(diff.original, "");
        assert_eq!(diff.current, "alpha\n");
        assert_eq!(diff.status, "added");
    }

    #[test]
    fn git_commit_diff_rejects_bad_sha_and_path() {
        let dir = tmp("git-commit-bad");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        assert!(git_commit_files_for(&dir.0, "../oops").is_err());
        assert!(git_commit_files_for(&dir.0, "not-hex!").is_err());
        let history = git_history_for(&dir.0, Some(1)).unwrap();
        let sha = &history.commits[0].sha;
        assert!(git_commit_file_diff_for(&dir.0, sha, "../secret.txt").is_err());
    }

    #[test]
    fn git_history_records_merge_parents() {
        let dir = tmp("git-history-merge");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        assert!(git(&dir.0, &["checkout", "-b", "feature"]));
        std::fs::write(dir.0.join("feat.txt"), "one\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "feature work"]));
        assert!(git(&dir.0, &["checkout", "main"]));
        std::fs::write(dir.0.join("main.txt"), "two\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "main work"]));
        assert!(git(
            &dir.0,
            &["merge", "feature", "--no-ff", "-m", "Merge feature"]
        ));

        let history = git_history_for(&dir.0, Some(20)).unwrap();
        let merge = history
            .commits
            .iter()
            .find(|commit| commit.subject == "Merge feature")
            .unwrap();
        assert_eq!(merge.parents.len(), 2);
    }

    #[test]
    fn git_history_skips_stash_and_unmerged_branches() {
        let dir = tmp("git-history-auto");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        assert!(git(&dir.0, &["checkout", "-b", "feature"]));
        std::fs::write(dir.0.join("feat.txt"), "one\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "feature only"]));
        std::fs::write(dir.0.join("wip.txt"), "stash me\n").unwrap();
        assert!(git(&dir.0, &["stash", "push", "-u", "-m", "wip stash"]));
        assert!(git(&dir.0, &["checkout", "main"]));
        std::fs::write(dir.0.join("main.txt"), "two\n").unwrap();
        assert!(git(&dir.0, &["add", "."]));
        assert!(git(&dir.0, &["commit", "-m", "main only"]));

        let history = git_history_for(&dir.0, Some(20)).unwrap();
        let subjects: Vec<&str> = history
            .commits
            .iter()
            .map(|commit| commit.subject.as_str())
            .collect();
        assert!(subjects.contains(&"main only"));
        assert!(subjects.contains(&"init"));
        assert!(!subjects.iter().any(|s| s.contains("feature only")));
        assert!(!subjects
            .iter()
            .any(|s| s.contains("wip stash") || s.contains("WIP on")));
        assert!(!history
            .commits
            .iter()
            .any(|commit| commit.refs.iter().any(|r| r.name.contains("stash"))));
    }

    #[test]
    fn git_stage_and_unstage_file() {
        let dir = tmp("git-stage");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        let staged = git_diff_index_for(&dir.0)
            .files
            .into_iter()
            .find(|file| file.relative == "a.txt")
            .unwrap();
        assert!(staged.staged);
        assert!(!staged.unstaged);

        git_unstage_file_for(&dir.0, "a.txt").unwrap();
        let unstaged = git_diff_index_for(&dir.0)
            .files
            .into_iter()
            .find(|file| file.relative == "a.txt")
            .unwrap();
        assert!(!unstaged.staged);
        assert!(unstaged.unstaged);
    }

    #[test]
    fn git_stage_and_unstage_directory() {
        let dir = tmp("git-stage-directory");
        std::fs::create_dir_all(dir.0.join("src/nested")).unwrap();
        std::fs::create_dir_all(dir.0.join("src-other")).unwrap();
        if !init_git_commit(
            &dir.0,
            &[
                ("src/app.ts", "before\n"),
                ("src/nested/deleted.ts", "delete me\n"),
                ("src-other/app.ts", "before\n"),
                ("ready.txt", "before\n"),
                (".gitignore", "src/ignored.txt\n"),
            ],
        ) {
            return;
        }
        std::fs::write(dir.0.join("src/app.ts"), "after\n").unwrap();
        std::fs::remove_dir_all(dir.0.join("src/nested")).unwrap();
        std::fs::create_dir_all(dir.0.join("src/added")).unwrap();
        std::fs::write(dir.0.join("src/added/new.ts"), "new\n").unwrap();
        std::fs::write(dir.0.join("src/ignored.txt"), "ignored\n").unwrap();
        std::fs::write(dir.0.join("src-other/app.ts"), "outside\n").unwrap();
        std::fs::write(dir.0.join("ready.txt"), "ready\n").unwrap();
        git_stage_file_for(&dir.0, "ready.txt").unwrap();

        git_stage_file_for(&dir.0, "src").unwrap();
        let index = git_diff_index_for(&dir.0);
        assert_eq!(index.files.len(), 5);
        for file in &index.files {
            let in_folder = file.relative.starts_with("src/");
            assert_eq!(file.staged, in_folder || file.relative == "ready.txt");
            assert_eq!(file.unstaged, file.relative == "src-other/app.ts");
        }

        git_unstage_file_for(&dir.0, "src").unwrap();
        let index = git_diff_index_for(&dir.0);
        assert_eq!(index.files.len(), 5);
        for file in &index.files {
            assert_eq!(file.staged, file.relative == "ready.txt");
            assert_eq!(file.unstaged, file.relative != "ready.txt");
        }
        assert_eq!(
            std::fs::read_to_string(dir.0.join("src/app.ts")).unwrap(),
            "after\n"
        );
        assert!(!dir.0.join("src/nested").exists());
    }

    #[test]
    fn git_stage_and_unstage_deleted_directory() {
        let dir = tmp("git-stage-deleted-directory");
        std::fs::create_dir_all(dir.0.join("deleted/nested")).unwrap();
        if !init_git_commit(&dir.0, &[("deleted/nested/file.ts", "before\n")]) {
            return;
        }
        std::fs::remove_dir_all(dir.0.join("deleted")).unwrap();
        git_stage_file_for(&dir.0, "deleted").unwrap();
        let index = git_diff_index_for(&dir.0);
        assert_eq!(index.files.len(), 1);
        assert!(index.files[0].staged);
        assert!(!index.files[0].unstaged);

        git_unstage_file_for(&dir.0, "deleted").unwrap();
        let index = git_diff_index_for(&dir.0);
        assert_eq!(index.files.len(), 1);
        assert!(!index.files[0].staged);
        assert!(index.files[0].unstaged);
        assert!(!dir.0.join("deleted").exists());
    }

    #[cfg(unix)]
    #[test]
    fn git_stage_and_unstage_literal_directory_names() {
        for folder in ["*", "folder?", "[ab]", ":(glob)*"] {
            let dir = tmp("git-stage-literal-directory");
            for directory in [folder, "a", "folderx"] {
                std::fs::create_dir(dir.0.join(directory)).unwrap();
            }
            let inside = format!("{folder}/inside.txt");
            let tracked = [
                inside.as_str(),
                "a/other.txt",
                "folderx/other.txt",
                "ready.txt",
            ];
            let initial: Vec<_> = tracked.iter().map(|path| (*path, "before\n")).collect();
            if !init_git_commit(&dir.0, &initial) {
                return;
            }
            for path in tracked {
                std::fs::write(dir.0.join(path), "after\n").unwrap();
            }
            std::fs::write(dir.0.join("private.txt"), "unrelated untracked data\n").unwrap();
            let staged_paths = || {
                git_run(&dir.0, &["diff", "--cached", "--name-only", "-z"])
                    .unwrap()
                    .split('\0')
                    .filter(|path| !path.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            };

            git_stage_file_for(&dir.0, "ready.txt").unwrap();
            git_stage_file_for(&dir.0, folder).unwrap();
            let mut expected = vec![inside.clone(), "ready.txt".to_string()];
            expected.sort();
            assert_eq!(staged_paths(), expected, "stage folder {folder}");

            git_unstage_file_for(&dir.0, folder).unwrap();
            assert_eq!(staged_paths(), vec!["ready.txt"], "unstage folder {folder}");
            assert_eq!(
                std::fs::read_to_string(dir.0.join(&inside)).unwrap(),
                "after\n"
            );
        }
    }

    #[test]
    fn git_stage_contents_stages_partial_hunk() {
        let dir = tmp("git-stage-contents");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\nbeta\ngamma\ndelta\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "alpha\nBETA\ngamma\nDELTA\n").unwrap();
        let shown = Some("alpha\r\nbeta\r\ngamma\r\ndelta\r\n");
        git_stage_contents_for(&dir.0, "a.txt", b"alpha\nBETA\ngamma\ndelta\n", shown).unwrap();
        // Made from what was staged before: it would take that back.
        let refused = git_stage_contents_for(&dir.0, "a.txt", b"alpha\nbeta\ngamma\nDELTA\n", shown).unwrap_err();
        assert!(refused.contains("changed meanwhile"));
        assert!(git_stage_contents_for(&dir.0, "new.txt", b"x\n", Some("")).is_ok());
        assert!(git_stage_contents_for(&dir.0, "new.txt", b"y\n", Some("")).is_err());

        let file = git_diff_index_for(&dir.0)
            .files
            .into_iter()
            .find(|file| file.relative == "a.txt")
            .unwrap();
        assert!(file.staged);
        assert!(file.unstaged);

        let diff = git_file_diff_for(&dir.0, "a.txt", false).unwrap();
        assert_eq!(diff.original, "alpha\nBETA\ngamma\ndelta\n");
        assert_eq!(diff.current, "alpha\nBETA\ngamma\nDELTA\n");
    }

    fn discard_now(root: &Path, relative: &str) {
        let version = discard_version(root, relative).unwrap();
        assert_eq!(git_discard_file_for(root, relative, &version).unwrap(), None);
        assert!(asides(root).is_empty());
    }

    fn asides(root: &Path) -> Vec<String> {
        std::fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".ante-discard-"))
            .collect()
    }

    /// A committed `café.txt` that is decomposed on the disk, and in git's list as `decomposed` says; and a plain `é.txt`.
    #[cfg(target_os = "macos")]
    fn accents(label: &str, decomposed: bool) -> (Tmp, &'static str) {
        let dir = tmp(label);
        assert!(init_git_commit(&dir.0, &[("é.txt", "head\n")]));
        std::fs::write(dir.0.join("cafe\u{301}.txt"), "head\n").unwrap();
        let setting = format!("core.precomposeunicode={}", !decomposed);
        assert!(git(&dir.0, &["-c", &setting, "add", "."]) && git(&dir.0, &["-c", &setting, "commit", "-m", "accents"]));
        assert!(git(&dir.0, &["config", "core.precomposeunicode", "true"]));
        (dir, if decomposed { "cafe\u{301}.txt" } else { "caf\u{e9}.txt" })
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accented_names_work_in_both_spellings_from_the_list_to_the_discard() {
        for decomposed in [false, true] {
            let (dir, name) = accents("accents", decomposed);
            let root = &dir.0;
            let read = |name: &str| std::fs::read_to_string(root.join(name)).unwrap();
            for name in [name, "é.txt"] {
                std::fs::write(root.join(name), "mine\n").unwrap();
            }
            let row = |name: &str| git_diff_index_for(root).files.into_iter().find(|file| file.relative == name).unwrap();
            for name in [name, "é.txt"] {
                let file = row(name);
                assert_eq!((file.status.as_str(), file.staged), ("modified", false), "{decomposed} {name}");
                let diff = git_file_diff_for(root, name, false).unwrap();
                assert_eq!((diff.original.as_str(), diff.current.as_str()), ("head\n", "mine\n"));
                git_stage_file_for(root, name).unwrap();
                assert!(row(name).staged, "{decomposed} {name}");
                git_unstage_file_for(root, name).unwrap();
                assert!(!row(name).staged && row(name).unstaged, "{decomposed} {name}");
                assert_eq!(read(name), "mine\n");
            }
            // With the entry decomposed git lists the file a second time, as untracked. Discarding that would delete it.
            for twin in git_diff_index_for(root).files.iter().filter(|file| file.status == "untracked") {
                assert!(discard_version(root, &twin.relative).unwrap_err().contains("twice"));
                assert!(git_discard_file_for(root, &twin.relative, "untracked:").map_or(true, |kept| kept.is_some()));
            }
            assert_eq!(read(name), "mine\n");
            for name in [name, "é.txt"] {
                discard_now(root, name);
                assert_eq!(read(name), "head\n", "{decomposed} {name}");
            }
        }
    }

    #[test]
    fn a_commit_names_its_files_from_the_top_of_the_repository() {
        let dir = tmp("commit-paths");
        std::fs::create_dir(dir.0.join("app")).unwrap();
        assert!(init_git_commit(&dir.0, &[("top.txt", "1\n"), ("app/a.txt", "1\n")]));
        let sha = git_run(&dir.0, &["rev-parse", "HEAD"]).unwrap();
        let files = git_commit_files_for(&dir.0.join("app"), sha.trim()).unwrap();
        for relative in ["top.txt", "app/a.txt"] {
            let file = files.iter().find(|file| file.relative == relative).unwrap();
            assert_eq!(std::fs::read_to_string(&file.path).unwrap(), "1\n", "{relative}");
        }
    }

    #[test]
    fn a_pull_request_diff_has_the_names_as_they_are() {
        let dir = tmp("pr-names");
        assert!(init_git_commit(&dir.0, &[("é.txt", "1\n")]));
        assert!(git(&dir.0, &["config", "core.quotePath", "true"]));
        std::fs::write(dir.0.join("é.txt"), "2\n").unwrap();
        assert!(git(&dir.0, &["commit", "-am", "two"]));
        let (patch, _) = git_diff_full_context(&dir.0, "HEAD~1", "HEAD").unwrap();
        assert!(patch.contains("+++ b/é.txt"), "{patch}");
    }

    #[test]
    fn switching_a_branch_keeps_an_ignored_file_that_the_other_branch_has() {
        let dir = tmp("ignored-switch");
        assert!(init_git_commit(&dir.0, &[("a.txt", "1\n")]));
        assert!(git(&dir.0, &["checkout", "-b", "other"]));
        std::fs::write(dir.0.join(".env"), "theirs\n").unwrap();
        assert!(git(&dir.0, &["add", ".env"]) && git(&dir.0, &["commit", "-m", "env"]) && git(&dir.0, &["checkout", "main"]));
        std::fs::write(dir.0.join(".gitignore"), ".env\n").unwrap();
        std::fs::write(dir.0.join(".env"), "mine\n").unwrap();
        let error = git_checkout_for(&dir.0, "other", None).unwrap_err();
        assert!(error.contains(".env") && error.contains("Move or rename yours"), "{error}");
        assert_eq!(std::fs::read_to_string(dir.0.join(".env")).unwrap(), "mine\n");
        std::fs::remove_file(dir.0.join(".env")).unwrap();
        git_checkout_for(&dir.0, "other", None).unwrap();
    }

    #[test]
    fn a_pull_never_writes_over_a_file_that_git_does_not_have() {
        let dir = tmp("pull-ignored");
        let theirs = dir.0.join("theirs");
        std::fs::create_dir_all(theirs.join("sub")).unwrap();
        assert!(init_git_commit(&theirs, &[(".gitignore", ".env\ncfg\nout\n*.key\n"), ("sub/a.txt", "a\n"), ("Name.txt", "same\n")]));
        let put = |root: &Path, name: &str, text: &str| {
            std::fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
            std::fs::write(root.join(name), text).unwrap();
        };
        let commit = |root: &Path, args: &[&str]| {
            git_checked(root, args).unwrap();
            git_checked(root, &["commit", "-m", "next"]).unwrap();
        };
        // What the incoming commit brings, and what is here.
        let cases = [(".env", ".env"), ("cfg/a", "cfg"), ("out", "out/mine"), ("sub/x.key", "sub/x.key")];
        for (n, (incoming, here)) in cases.iter().enumerate() {
            for (kind, flags) in [("ff", &["--ff-only"][..]), ("merge", &["--no-edit", "--ff"]), ("rebase", &["--no-edit", "--ff"])] {
                let label = format!("{incoming} {kind}");
                let (up, mine) = (dir.0.join(format!("up{n}{kind}")), dir.0.join(format!("mine{n}{kind}")));
                git_checked(&dir.0, &["clone", "-q", theirs.to_str().unwrap(), up.to_str().unwrap()]).unwrap();
                git_checked(&dir.0, &["clone", "-q", up.to_str().unwrap(), mine.to_str().unwrap()]).unwrap();
                crate::git_settings::allow_for_test(&up);
                crate::git_settings::allow_for_test(&mine);
                for root in [&up, &mine] {
                    for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")] {
                        git_checked(root, &["config", key, value]).unwrap();
                    }
                }
                if kind == "rebase" {
                    git_checked(&mine, &["config", "pull.rebase", "true"]).unwrap();
                }
                put(&up, incoming, "theirs\n");
                put(&up, "plain.txt", "theirs\n");
                commit(&up, &["add", "-f", incoming, "plain.txt"]);
                if kind != "ff" {
                    put(&mine, "local.txt", "local\n");
                    commit(&mine, &["add", "local.txt"]);
                }
                put(&mine, here, "mine\n");
                // From a folder in it as well.
                let error = git_pull_split(&if n % 2 == 0 { mine.clone() } else { mine.join("sub") }, flags).unwrap_err();
                assert!(error.contains(incoming.split('/').next().unwrap()) && error.contains("nothing was merged"), "{label}: {error}");
                assert_eq!(std::fs::read_to_string(mine.join(here)).unwrap(), "mine\n", "{label}");
                assert!(!mine.join("plain.txt").exists(), "{label}");
                // Out of the way: it goes through, and a rebase makes no merge.
                std::fs::remove_file(mine.join(here)).unwrap();
                let _ = std::fs::remove_dir(mine.join("out"));
                git_pull_split(&mine, flags).unwrap();
                assert_eq!(std::fs::read_to_string(mine.join(incoming)).unwrap(), "theirs\n", "{label}");
                let merges = git_stdout(&mine, &["rev-list", "--merges", "--count", "HEAD"]).unwrap();
                assert_eq!(merges, if kind == "merge" { "1" } else { "0" }, "{label}");
            }
        }
        // A tracked file whose name only changes its case is not in the way.
        let mine = dir.0.join("case");
        git_checked(&dir.0, &["clone", "-q", theirs.to_str().unwrap(), mine.to_str().unwrap()]).unwrap();
        crate::git_settings::allow_for_test(&mine);
        commit(&theirs, &["mv", "Name.txt", "NAME.txt"]);
        git_pull_split(&mine, &["--ff-only"]).unwrap();
        assert!(git_stdout(&mine, &["ls-files"]).unwrap().contains("NAME.txt"));
        // Taken out of git here and ignored: the merge leaves it, so it is in nobody's way.
        put(&theirs, "kept.txt", "old\n");
        commit(&theirs, &["add", "."]);
        git_pull_split(&mine, &["--ff-only"]).unwrap();
        for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")] {
            git_checked(&mine, &["config", key, value]).unwrap();
        }
        put(&mine, ".gitignore", "kept.txt\n");
        git_checked(&mine, &["add", ".gitignore"]).unwrap();
        commit(&mine, &["rm", "-q", "--cached", "kept.txt"]);
        put(&theirs, "more.txt", "more\n");
        commit(&theirs, &["add", "."]);
        git_pull_split(&mine, &["--no-edit", "--ff"]).unwrap();
        assert_eq!(std::fs::read_to_string(mine.join("kept.txt")).unwrap(), "old\n");
    }

    #[test]
    fn a_switch_leaves_no_commits_and_no_unfinished_merge_behind() {
        let dir = tmp("switch-detached");
        assert!(init_git_commit(&dir.0, &[("a.txt", "a\n")]));
        let root = &dir.0;
        let run = |args: &[&str]| git_checked(root, args).unwrap();
        let commit = |text: &str| {
            std::fs::write(root.join("a.txt"), text).unwrap();
            git_checked(root, &["commit", "-qam", "next"]).unwrap();
        };
        let main = git_head_branch(root).unwrap();
        run(&["checkout", "-q", "--detach"]);
        assert_eq!(git_checkout_for(root, &main, None).unwrap(), main);
        run(&["checkout", "-q", "--detach"]);
        commit("detached\n");
        let head = git_stdout(root, &["rev-parse", "HEAD"]);
        assert!(git_checkout_for(root, &main, None).unwrap_err().contains("Create a branch"));
        assert_eq!(git_stdout(root, &["rev-parse", "HEAD"]), head);
        git_create_branch_for(root, "rescued").unwrap();
        git_checkout_for(root, &main, None).unwrap();
        assert_eq!(git_stdout(root, &["rev-parse", "rescued"]), head);
        // A merge with a conflict, resolved and not committed yet.
        commit("main\n");
        assert!(git_checked(root, &["merge", "rescued"]).is_err());
        std::fs::write(root.join("a.txt"), "both\n").unwrap();
        run(&["add", "a.txt"]);
        assert!(git_checkout_for(root, "rescued", None).unwrap_err().contains("merge is not finished"));
        git_create_branch_for(root, "merged").unwrap();
        assert_eq!((git_head_branch(root).as_deref(), unfinished(root)), (Some("merged"), Some("merge")));
        run(&["commit", "-qm", "merge"]);
        assert_eq!(git_stdout(root, &["rev-list", "--merges", "--count", "HEAD"]).as_deref(), Some("1"));
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "both\n");
        // A rebase with a conflict: resolved and committed by hand, it is on no branch.
        commit("later\n");
        assert!(git_checked(root, &["rebase", "--onto", &main, "HEAD~1"]).is_err());
        std::fs::write(root.join("a.txt"), "resolved\n").unwrap();
        run(&["add", "a.txt"]);
        run(&["commit", "-qm", "resolved"]);
        assert!(git_checkout_for(root, &main, None).unwrap_err().contains("rebase is not finished"));
        git_create_branch_for(root, "kept").unwrap();
        run(&["rebase", "--abort"]);
        assert!(git_stdout(root, &["show", "kept:a.txt"]).unwrap().contains("resolved"));
    }

    #[test]
    fn a_part_of_a_file_in_another_encoding_is_not_staged() {
        let dir = tmp("latin1");
        assert!(init_git_commit(&dir.0, &[("a.txt", "a\n"), ("b.txt", "b\n")]));
        let old = b"caf\xe9\none\n";
        std::fs::write(dir.0.join("a.txt"), old).unwrap();
        git_checked(&dir.0, &["commit", "-qam", "latin"]).unwrap();
        let staged = || git_output(&dir.0, &["cat-file", "-p", ":0:a.txt"]).unwrap();
        for now in [&b"caf\xe9\ntwo\n"[..], b"cafe\ntwo\n"] {
            std::fs::write(dir.0.join("a.txt"), now).unwrap();
            let diff = git_file_diff_for(&dir.0, "a.txt", false).unwrap();
            assert!(diff.binary && diff.original.is_empty());
            let shown = String::from_utf8_lossy(old).into_owned();
            for shown in [Some(shown.as_str()), None] {
                assert!(git_stage_contents_for(&dir.0, "a.txt", "caf\u{fffd}\ntwo\n".as_bytes(), shown).unwrap_err().contains("whole file"));
            }
            assert_eq!(staged(), old);
        }
        // Only the file on the disk is in another encoding.
        std::fs::write(dir.0.join("b.txt"), b"b\xe9\n").unwrap();
        assert!(git_file_diff_for(&dir.0, "b.txt", false).unwrap().binary);
        assert!(git_stage_contents_for(&dir.0, "b.txt", "b\u{fffd}\n".as_bytes(), Some("b\n")).is_err());
    }

    #[test]
    fn a_stash_leaves_ignored_files_in_the_place_of_tracked_ones() {
        let dir = tmp("stash-ignored");
        assert!(init_git_commit(&dir.0, &[(".gitignore", "*.key\nout\n"), ("conf", "tracked\n"), ("a.txt", "a\n")]));
        std::fs::create_dir(dir.0.join("out")).unwrap();
        std::fs::write(dir.0.join("out/x"), "x\n").unwrap();
        git_checked(&dir.0, &["add", "-f", "out/x"]).unwrap();
        git_checked(&dir.0, &["commit", "-qm", "out"]).unwrap();
        std::fs::remove_file(dir.0.join("conf")).unwrap();
        std::fs::create_dir(dir.0.join("conf")).unwrap();
        std::fs::write(dir.0.join("conf/a.key"), "mine\n").unwrap();
        std::fs::write(dir.0.join("a.txt"), "changed\n").unwrap();
        assert!(git_stash_for(&dir.0, None).unwrap_err().contains("conf has files"));
        assert_eq!(std::fs::read_to_string(dir.0.join("conf/a.key")).unwrap(), "mine\n");
        // The reverse: an ignored file where a tracked folder was.
        std::fs::remove_dir_all(dir.0.join("conf")).unwrap();
        std::fs::write(dir.0.join("conf"), "tracked\n").unwrap();
        std::fs::remove_dir_all(dir.0.join("out")).unwrap();
        std::fs::write(dir.0.join("out"), "mine\n").unwrap();
        assert!(git_stash_for(&dir.0, None).unwrap_err().contains("out has files"));
        std::fs::remove_file(dir.0.join("out")).unwrap();
        git_stash_for(&dir.0, None).unwrap();
        assert_eq!(std::fs::read_to_string(dir.0.join("a.txt")).unwrap(), "a\n");
    }

    #[test]
    fn a_rebase_leaves_files_that_the_repeated_commits_had_and_took_out() {
        let dir = tmp("rebase-replay");
        let theirs = dir.0.join("theirs");
        std::fs::create_dir_all(&theirs).unwrap();
        assert!(init_git_commit(&theirs, &[("a.txt", "a\n"), ("Name.txt", "same\n")]));
        let config = |root: &Path| {
            for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false"), ("pull.rebase", "true")] {
                git_checked(root, &["config", key, value]).unwrap();
            }
        };
        config(&theirs);
        let pair = |name: &str| {
            let (up, mine) = (dir.0.join(format!("{name}.git")), dir.0.join(name));
            git_checked(&dir.0, &["clone", "-q", "--bare", theirs.to_str().unwrap(), up.to_str().unwrap()]).unwrap();
            git_checked(&dir.0, &["clone", "-q", up.to_str().unwrap(), mine.to_str().unwrap()]).unwrap();
            crate::git_settings::allow_for_test(&mine);
            config(&mine);
            (up, mine)
        };
        let commit = |root: &Path| git_checked(root, &["commit", "-q", "-m", "next"]).unwrap();
        // A teammate pushes `text` as `name`.
        let push = |up: &Path, name: &str, text: &str| {
            let other = up.with_extension("other");
            git_checked(&dir.0, &["clone", "-q", up.to_str().unwrap(), other.to_str().unwrap()]).unwrap();
            crate::git_settings::allow_for_test(&other);
            config(&other);
            std::fs::write(other.join(name), text).unwrap();
            git_checked(&other, &["add", "."]).unwrap();
            commit(&other);
            git_checked(&other, &["push", "-q"]).unwrap();
        };
        // The rule comes from the other side, from here, or from both.
        for (case, (here, there)) in [(false, true), (true, false), (true, true)].into_iter().enumerate() {
            for merges in [false, true] {
                let (up, mine) = pair(&format!("m{case}{merges}"));
                if merges {
                    git_checked(&mine, &["config", "pull.rebase", "merges"]).unwrap();
                }
                std::fs::create_dir(mine.join("cfg")).unwrap();
                std::fs::write(mine.join(".env"), "KEY=old\n").unwrap();
                std::fs::write(mine.join("cfg/key"), "old\n").unwrap();
                git_checked(&mine, &["add", "."]).unwrap();
                commit(&mine);
                git_checked(&mine, &["rm", "-q", "-r", "--cached", ".env", "cfg"]).unwrap();
                if here {
                    std::fs::write(mine.join(".gitignore"), ".env\ncfg\n").unwrap();
                    git_checked(&mine, &["add", ".gitignore"]).unwrap();
                }
                commit(&mine);
                std::fs::write(mine.join(".env"), "KEY=new\n").unwrap();
                push(&up, if there { ".gitignore" } else { "b.txt" }, ".env\ncfg\n");
                let (head, pushed) = (git_stdout(&mine, &["rev-parse", "HEAD"]), git_stdout(&up, &["rev-parse", "HEAD"]));
                let error = git_sync_changes_for(&mine).unwrap_err();
                assert!(error.contains(".env") && error.contains("cfg") && error.contains("nothing was merged"), "{case}: {error}");
                assert_eq!(std::fs::read_to_string(mine.join(".env")).unwrap(), "KEY=new\n");
                assert_eq!(std::fs::read_to_string(mine.join("cfg/key")).unwrap(), "old\n");
                assert_eq!((git_stdout(&mine, &["rev-parse", "HEAD"]), unfinished(&mine)), (head, None));
                assert_eq!(git_stdout(&up, &["rev-parse", "HEAD"]), pushed);
                if here != there {
                    // Out of the way, it goes through.
                    std::fs::remove_file(mine.join(".env")).unwrap();
                    std::fs::remove_dir_all(mine.join("cfg")).unwrap();
                    git_sync_changes_for(&mine).unwrap();
                    assert_eq!(git_stdout(&up, &["rev-parse", "HEAD"]), git_stdout(&mine, &["rev-parse", "HEAD"]));
                }
            }
        }
        // Commits that change, delete and rename tracked files are no obstacle.
        let (up, mine) = pair("plain");
        std::fs::write(mine.join("new.txt"), "new\n").unwrap();
        git_checked(&mine, &["add", "."]).unwrap();
        git_checked(&mine, &["mv", "Name.txt", "NAME.txt"]).unwrap();
        commit(&mine);
        git_checked(&mine, &["mv", "new.txt", "moved.txt"]).unwrap();
        git_checked(&mine, &["rm", "-q", "a.txt"]).unwrap();
        git_checked(&mine, &["mv", "NAME.txt", "Name.txt"]).unwrap();
        commit(&mine);
        push(&up, "b.txt", "b\n");
        git_sync_changes_for(&mine).unwrap();
        assert!(mine.join("b.txt").exists() && mine.join("moved.txt").exists() && !mine.join("a.txt").exists());
        // One that stops halfway says so, and nothing is pushed then or by a second try.
        for rebase in ["true", "false"] {
            let (up, mine) = pair(&format!("conflict-{rebase}"));
            git_checked(&mine, &["config", "pull.rebase", rebase]).unwrap();
            std::fs::write(mine.join("a.txt"), "mine\n").unwrap();
            git_checked(&mine, &["add", "."]).unwrap();
            commit(&mine);
            push(&up, "a.txt", "theirs\n");
            let pushed = git_stdout(&up, &["rev-parse", "HEAD"]);
            let step = if rebase == "true" { "rebase" } else { "merge" };
            let error = git_sync_changes_for(&mine).unwrap_err();
            assert!(error.contains(&format!("The {step} stopped halfway")) && error.contains(&format!("git {step} --abort")), "{error}");
            for again in [git_sync_changes_for(&mine), git_push_for(&mine)] {
                assert!(again.unwrap_err().contains("not finished here"));
            }
            assert_eq!(git_stdout(&up, &["rev-parse", "HEAD"]), pushed);
            git_checked(&mine, &[step, "--abort"]).unwrap();
            assert_eq!(std::fs::read_to_string(mine.join("a.txt")).unwrap(), "mine\n");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_tracked_file_listed_again_in_another_case_is_not_discarded_as_new() {
        let dir = tmp("discard-case");
        assert!(init_git_commit(&dir.0, &[("Readme.md", "head\n"), ("other.md", "head\n")]));
        git_checked(&dir.0, &["config", "core.ignorecase", "false"]).unwrap();
        std::fs::rename(dir.0.join("Readme.md"), dir.0.join("README.md")).unwrap();
        if !dir.0.join("Readme.md").exists() {
            return; // This disk keeps the two apart.
        }
        assert!(git_diff_files_for(&dir.0).files.iter().any(|file| file.relative == "README.md"));
        assert!(discard_version(&dir.0, "README.md").unwrap_err().contains("same file as Readme.md"));
        let held = file_version(&dir.0.join("README.md"), "README.md").unwrap();
        assert!(git_discard_file_with(&dir.0, "README.md", &agreed_version(false, &held), |_| ()).is_err());
        assert_eq!(std::fs::read_to_string(dir.0.join("README.md")).unwrap(), "head\n");
        // A new file is discarded as before.
        std::fs::write(dir.0.join("new.md"), "new\n").unwrap();
        let version = discard_version(&dir.0, "new.md").unwrap();
        assert_eq!(git_discard_file_with(&dir.0, "new.md", &version, |_| ()), Ok(None));
        assert!(!dir.0.join("new.md").exists());
    }

    #[test]
    fn of_two_windows_that_stage_the_same_file_at_once_only_one_does() {
        let dir = tmp("stage-race");
        assert!(init_git_commit(&dir.0, &[("a.txt", "head\n")]));
        for round in 0..5 {
            let shown = String::from_utf8(git_output(&dir.0, &["show", ":0:a.txt"]).unwrap()).unwrap();
            let start = std::sync::Barrier::new(4);
            let staged: Vec<_> = std::thread::scope(|scope| {
                let windows: Vec<_> = (0..4)
                    .map(|window| {
                        let (start, shown, root) = (&start, &shown, &dir.0);
                        scope.spawn(move || {
                            start.wait();
                            git_stage_contents_for(root, "a.txt", format!("{round} {window}\n").as_bytes(), Some(shown))
                        })
                    })
                    .collect();
                windows.into_iter().map(|window| window.join().unwrap()).collect()
            });
            let refused = staged.iter().filter(|result| result.as_ref().is_err_and(|why| why.contains("changed meanwhile"))).count();
            assert_eq!((staged.iter().filter(|result| result.is_ok()).count(), refused), (1, 3), "{staged:?}");
            let winner = staged.iter().position(Result::is_ok).unwrap();
            assert_eq!(git_output(&dir.0, &["show", ":0:a.txt"]).unwrap(), format!("{round} {winner}\n").into_bytes());
        }
    }

    #[test]
    fn git_discard_keeps_what_was_written_after_the_question() {
        let dir = tmp("git-discard-changed");
        // Not text, and larger than the diff shows.
        let big = |last: u8| [vec![0u8; 9 * 1024 * 1024], vec![last]].concat();
        if !init_git_commit(&dir.0, &[("a.bin", "a"), ("b.txt", "b"), ("gone.txt", "g")]) {
            return;
        }
        let at = |name: &str| dir.0.join(name);
        std::fs::write(at("a.bin"), big(1)).unwrap();
        std::fs::write(at("b.txt"), "asked").unwrap();
        std::fs::write(at("new.bin"), big(1)).unwrap();
        std::fs::remove_file(at("gone.txt")).unwrap();
        let version = |name: &str| discard_version(&dir.0, name).unwrap();
        let (a, b, new, gone) = (version("a.bin"), version("b.txt"), version("new.bin"), version("gone.txt"));

        // While the question is open.
        std::fs::write(at("a.bin"), big(2)).unwrap();
        std::fs::write(at("gone.txt"), "written again").unwrap();
        for (name, asked) in [("a.bin", &a), ("gone.txt", &gone)] {
            assert!(git_discard_file_for(&dir.0, name, asked).unwrap().unwrap().contains("changed since you were asked"));
        }
        assert_eq!(std::fs::read(at("a.bin")).unwrap(), big(2));
        assert_eq!(std::fs::read_to_string(at("gone.txt")).unwrap(), "written again");

        // Between the look and the move: it is moved back.
        for (name, asked) in [("b.txt", &b), ("new.bin", &new)] {
            let kept = git_discard_file_with(&dir.0, name, asked, |step| {
                if step == DiscardStep::Compared {
                    std::fs::write(at(name), "newer").unwrap();
                }
            });
            assert!(kept.unwrap().is_some());
            assert_eq!(std::fs::read_to_string(at(name)).unwrap(), "newer");
        }
        assert!(asides(&dir.0).is_empty());

        // Made again after the move: what is there stays, for a tracked file and for another one.
        for name in ["b.txt", "new.bin"] {
            let kept = git_discard_file_with(&dir.0, name, &version(name), |step| {
                if step == DiscardStep::MovedAside {
                    std::fs::write(at(name), "made again").unwrap();
                }
            });
            assert_eq!(kept.unwrap().is_some(), name == "b.txt");
            assert_eq!(std::fs::read_to_string(at(name)).unwrap(), "made again");
        }
        assert!(asides(&dir.0).is_empty());

        // Both: neither version is lost.
        let kept = git_discard_file_with(&dir.0, "b.txt", &version("b.txt"), |step| {
            std::fs::write(at("b.txt"), if step == DiscardStep::Compared { "second" } else { "third" }).unwrap();
        });
        let left = asides(&dir.0);
        assert!(kept.unwrap().unwrap().contains(&left[0]));
        assert_eq!(std::fs::read_to_string(at(&left[0])).unwrap(), "second");
        assert_eq!(std::fs::read_to_string(at("b.txt")).unwrap(), "third");
        std::fs::remove_file(at(&left[0])).unwrap();

        // Agreed: the deleted file comes back.
        std::fs::remove_file(at("gone.txt")).unwrap();
        discard_now(&dir.0, "gone.txt");
        assert_eq!(std::fs::read_to_string(at("gone.txt")).unwrap(), "g");
    }

    #[test]
    fn git_discard_refuses_what_it_cannot_compare_and_takes_names_as_they_are() {
        let dir = tmp("git-discard-refuses");
        if !init_git_commit(&dir.0, &[("a.txt", "a"), ("b.txt", "b"), ("[ab].txt", "c")]) {
            return;
        }
        let at = |name: &str| dir.0.join(name);
        for name in ["a.txt", "b.txt", "[ab].txt", "x => b.txt", " b.txt"] {
            std::fs::write(at(name), "mine").unwrap();
        }
        for name in ["[ab].txt", "x => b.txt", " b.txt"] {
            discard_now(&dir.0, name);
        }
        assert_eq!(std::fs::read_to_string(at("a.txt")).unwrap(), "mine");
        assert_eq!(std::fs::read_to_string(at("b.txt")).unwrap(), "mine");
        assert_eq!(std::fs::read_to_string(at("[ab].txt")).unwrap(), "c");
        assert!(!at("x => b.txt").exists() && !at(" b.txt").exists());

        std::fs::create_dir(at("folder")).unwrap();
        std::fs::write(at("folder/inside"), "x").unwrap();
        assert!(file_version(&at("folder"), "folder").unwrap_err().contains("is a folder"));
        assert!(git_discard_file_for(&dir.0, "folder/", "anything").is_err());
        assert!(at("folder/inside").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            symlink(at("folder"), at("linked")).unwrap();
            assert!(git_discard_file_for(&dir.0, "linked/inside", &agreed_version(false, &file_version(&at("folder/inside"), "x").unwrap())).is_err());
            assert!(at("folder/inside").exists());
            // A link is taken away itself, not what it leads to.
            discard_now(&dir.0, "linked");
            assert!(at("folder/inside").exists());
            let agreed = discard_version(&dir.0, "a.txt").unwrap();
            std::fs::set_permissions(at("a.txt"), std::fs::Permissions::from_mode(0o000)).unwrap();
            assert!(file_version(&at("a.txt"), "a.txt").is_err());
            assert!(git_discard_file_for(&dir.0, "a.txt", &agreed).is_err());
            std::fs::set_permissions(at("a.txt"), std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        // A git that does not answer is not an untracked file.
        let agreed = discard_version(&dir.0, "a.txt").unwrap();
        std::fs::write(at(".git/index"), "broken").unwrap();
        assert!(git_discard_file_for(&dir.0, "a.txt", &agreed).is_err());
        assert_eq!(std::fs::read_to_string(at("a.txt")).unwrap(), "mine");
        assert!(asides(&dir.0).is_empty());
    }

    #[test]
    fn a_file_is_taken_by_exactly_the_name_that_git_gave() {
        let dir = tmp("git-literal-names");
        if !init_git_commit(&dir.0, &[(".gitignore", "/report.txt\n"), (" report.txt", "one\n"), ("b.txt", "one\n"), ("end.txt ", "one\n")]) {
            return;
        }
        let at = |name: &str| dir.0.join(name);
        let read = |name: &str| std::fs::read_to_string(at(name)).unwrap();
        let named = [" report.txt", "x => b.txt", "end.txt "];
        for name in named {
            std::fs::write(at(name), format!("{name}\n")).unwrap();
        }
        for other in ["report.txt", "b.txt", "end.txt"] {
            std::fs::write(at(other), "not to be touched\n").unwrap();
        }
        // From the list, through the preview and staging, to the question and the discard, as `discardAsked.ts` does it.
        let files = git_diff_files_for(&dir.0).files;
        let mut listed: Vec<&str> = files.iter().map(|file| file.relative.as_str()).collect();
        listed.sort();
        assert_eq!(listed, [" report.txt", "b.txt", "end.txt", "end.txt ", "x => b.txt"]);
        for name in named {
            let file = files.iter().find(|file| file.relative == name).unwrap();
            assert_eq!(file.additions, 1, "{name}");
            assert_eq!(git_file_diff_for(&dir.0, &file.relative, false).unwrap().current, format!("{name}\n"));
            git_stage_file_for(&dir.0, &file.relative).unwrap();
            let staged = git_run(&dir.0, &["diff", "--cached", "--name-only", "-z"]).unwrap();
            assert_eq!(staged.trim_end_matches('\0'), name);
            assert_eq!(git_file_diff_for(&dir.0, &file.relative, true).unwrap().current, format!("{name}\n"));
            git_unstage_file_for(&dir.0, &file.relative).unwrap();
            discard_now(&dir.0, &file.relative);
        }
        assert!(!at("x => b.txt").exists());
        assert_eq!((read(" report.txt").as_str(), read("end.txt ").as_str()), ("one\n", "one\n"));
        for other in ["report.txt", "b.txt", "end.txt"] {
            assert_eq!(read(other), "not to be touched\n");
        }
        // What is left of a name that is not UTF-8. It could be any of several files.
        std::fs::write(at("\u{FFFD}.txt"), "x").unwrap();
        for refused in [
            git_file_diff_for(&dir.0, "\u{FFFD}.txt", false).map(|_| ()),
            git_stage_file_for(&dir.0, "\u{FFFD}.txt"),
            git_discard_file_for(&dir.0, "\u{FFFD}.txt", "anything").map(|_| ()),
            git_selected_paths(&dir.0, &["\u{FFFD}.txt".into()]).map(|_| ()),
        ] {
            assert!(refused.unwrap_err().contains("cannot be read exactly"));
        }
    }

    #[test]
    fn a_file_that_git_no_longer_tracks_is_not_deleted_for_an_answer_about_restoring_it() {
        let dir = tmp("git-discard-untracked");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "mine\n").unwrap();
        let version = discard_version(&dir.0, "a.txt").unwrap();
        git_checked(&dir.0, &["rm", "--cached", "-q", "a.txt"]).unwrap();
        assert!(git_discard_file_for(&dir.0, "a.txt", &version).unwrap().unwrap().contains("changed since"));
        assert_eq!(std::fs::read_to_string(dir.0.join("a.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn a_project_inside_a_repository_stages_a_part_of_its_own_file() {
        let dir = tmp("git-stage-subfolder");
        std::fs::create_dir(dir.0.join(" app")).unwrap();
        if !init_git_commit(&dir.0, &[("a.txt", "outer\n"), (" app/a.txt", "one\ntwo\n")]) {
            return;
        }
        let project = dir.0.join(" app");
        std::fs::write(project.join("a.txt"), "ONE\nTWO\n").unwrap();
        assert_eq!(git_file_diff_for(&project, "a.txt", false).unwrap().original, "one\ntwo\n");
        git_stage_contents_for(&project, "a.txt", b"ONE\ntwo\n", Some("one\ntwo\n")).unwrap();
        assert_eq!(git_run(&dir.0, &["show", ":a.txt"]).unwrap(), "outer\n");
        assert_eq!(git_run(&dir.0, &["show", ": app/a.txt"]).unwrap(), "ONE\ntwo\n");
    }

    #[test]
    fn git_discard_restores_tracked_and_deletes_untracked() {
        let dir = tmp("git-discard");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        std::fs::write(dir.0.join("new.txt"), "hello\n").unwrap();

        discard_now(&dir.0, "a.txt");
        discard_now(&dir.0, "new.txt");

        assert_eq!(
            std::fs::read_to_string(dir.0.join("a.txt")).unwrap(),
            "alpha\n"
        );
        assert!(!dir.0.join("new.txt").exists());
        assert!(git_diff_index_for(&dir.0).files.is_empty());
    }

    #[test]
    fn git_discard_all_restores_unstaged_and_keeps_staged() {
        let dir = tmp("git-discard-all");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n"), ("b.txt", "one\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        std::fs::write(dir.0.join("b.txt"), "two\n").unwrap();
        git_stage_file_for(&dir.0, "b.txt").unwrap();
        std::fs::write(dir.0.join("b.txt"), "three\n").unwrap();
        std::fs::write(dir.0.join("new.txt"), "hello\n").unwrap();

        for file in ["a.txt", "b.txt", "new.txt"] {
            discard_now(&dir.0, file);
        }

        assert_eq!(
            std::fs::read_to_string(dir.0.join("a.txt")).unwrap(),
            "alpha\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join("b.txt")).unwrap(),
            "two\n"
        );
        assert!(!dir.0.join("new.txt").exists());
        let file = git_diff_index_for(&dir.0)
            .files
            .into_iter()
            .find(|file| file.relative == "b.txt")
            .unwrap();
        assert!(file.staged);
        assert!(!file.unstaged);
        assert!(git_diff_index_for(&dir.0)
            .files
            .iter()
            .all(|file| !file.unstaged));
    }

    #[test]
    fn git_discard_keeps_staged_hunks() {
        let dir = tmp("git-discard-staged");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        std::fs::write(dir.0.join("a.txt"), "gamma\n").unwrap();
        discard_now(&dir.0, "a.txt");
        assert_eq!(
            std::fs::read_to_string(dir.0.join("a.txt")).unwrap(),
            "beta\n"
        );
        let file = git_diff_index_for(&dir.0)
            .files
            .into_iter()
            .find(|file| file.relative == "a.txt")
            .unwrap();
        assert!(file.staged);
        assert!(!file.unstaged);
    }

    #[test]
    fn git_commit_clears_staged_files() {
        let dir = tmp("git-commit");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        git_commit_for(&dir.0, "update a").unwrap();
        let index = git_diff_index_for(&dir.0);
        assert!(index.files.is_empty());
        assert_eq!(index.head, git_stdout(&dir.0, &["rev-parse", "HEAD"]));
        assert_eq!(
            git_stdout(&dir.0, &["log", "-1", "--pretty=%s"]).as_deref(),
            Some("update a")
        );
    }

    #[test]
    fn git_commit_rejects_empty_message() {
        let dir = tmp("git-commit-empty");
        assert!(git_commit_for(&dir.0, "   ").is_err());
    }

    #[test]
    fn a_rename_waits_for_a_write_that_is_under_way() {
        let dir = tmp("rename-during-write");
        let (old, new) = (dir.0.join("old.txt"), dir.0.join("new.txt"));
        std::fs::write(&old, "one").unwrap();
        let path = old.to_str().unwrap().to_string();
        let mut renaming = None;
        let from = path.clone();
        let wrote = write_text_file_with(&path, "two", Some("one"), || {
            let (tell, told) = std::sync::mpsc::channel();
            renaming = Some(std::thread::spawn(move || {
                tell.send(()).unwrap();
                rename_path_sync(&from, "new.txt")
            }));
            told.recv().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            assert!(old.exists() && !new.exists(), "renamed before the text had arrived");
        });
        assert_eq!(wrote, Ok(true));
        renaming.unwrap().join().unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&new).unwrap(), "two");
        assert!(!old.exists());
    }

    #[test]
    fn git_commit_amend_rewrites_head_with_staged_changes() {
        let dir = tmp("git-commit-amend");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        let shown = git_stdout(&dir.0, &["rev-parse", "HEAD"]);
        git_commit_amend_for(&dir.0, "amended", shown.as_deref()).unwrap();
        // The commit that was shown is gone, and no commit named is no answer.
        assert!(git_commit_amend_for(&dir.0, "over another", shown.as_deref()).is_err());
        assert!(git_commit_amend_for(&dir.0, "over any", None).is_err());
        assert!(git_diff_index_for(&dir.0).files.is_empty());
        assert_eq!(
            git_stdout(&dir.0, &["rev-list", "--count", "HEAD"]).as_deref(),
            Some("1")
        );
        assert_eq!(
            git_stdout(&dir.0, &["log", "-1", "--pretty=%s"]).as_deref(),
            Some("amended")
        );
        assert_eq!(
            git_stdout(&dir.0, &["show", "HEAD:a.txt"]).as_deref(),
            Some("beta")
        );
    }

    #[test]
    fn git_commit_amend_rewords_without_staged_changes() {
        let dir = tmp("git-commit-reword");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        let shown = git_stdout(&dir.0, &["rev-parse", "HEAD"]);
        git_commit_amend_for(&dir.0, "reworded", shown.as_deref()).unwrap();
        assert_eq!(
            git_stdout(&dir.0, &["rev-list", "--count", "HEAD"]).as_deref(),
            Some("1")
        );
        assert_eq!(
            git_stdout(&dir.0, &["log", "-1", "--pretty=%s"]).as_deref(),
            Some("reworded")
        );
    }

    #[test]
    fn git_head_message_returns_subject_and_body() {
        let dir = tmp("git-head-message");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        git_commit_for(&dir.0, "Subject line\n\nBody text").unwrap();
        assert_eq!(
            git_head_message_for(&dir.0).unwrap(),
            "Subject line\n\nBody text"
        );
    }

    #[test]
    fn git_head_message_fails_without_commits() {
        let dir = tmp("git-head-message-empty");
        if !init_git(&dir.0, "main", None) {
            return;
        }
        assert!(git_head_message_for(&dir.0).is_err());
    }

    #[test]
    fn git_staged_context_reads_cached_diff() {
        let dir = tmp("git-staged-context");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&dir.0, "a.txt").unwrap();
        let context = git_staged_context_for(&dir.0).unwrap();
        assert_eq!(context.branch.as_deref(), Some("main"));
        assert!(context.summary.contains("a.txt"));
        assert!(context.patch.contains("beta"));
    }

    #[test]
    fn git_staged_context_falls_back_to_unstaged() {
        let dir = tmp("git-staged-unstaged");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "gamma\n").unwrap();
        let context = git_staged_context_for(&dir.0).unwrap();
        assert!(context.patch.contains("gamma"));
    }

    #[test]
    fn git_sync_counts_unpushed_commits() {
        let repo = tmp("git-ahead-repo");
        let origin = tmp("git-ahead-origin");
        if !init_git_commit(&repo.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        if Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&origin.0)
            .status()
            .map(|status| !status.success())
            .unwrap_or(true)
        {
            return;
        }
        let origin_url = origin.0.to_string_lossy().into_owned();
        if !git(&repo.0, &["remote", "add", "origin", &origin_url])
            || !git(&repo.0, &["push", "-u", "origin", "main"])
        {
            return;
        }
        crate::git_settings::allow_for_test(&repo.0);
        std::fs::write(repo.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&repo.0, "a.txt").unwrap();
        git_commit_for(&repo.0, "second").unwrap();
        let index = git_diff_index_for(&repo.0);
        assert_eq!(index.remote.as_deref(), Some("origin"));
        assert_eq!(index.upstream.as_deref(), Some("origin/main"));
        assert_eq!(index.default_branch.as_deref(), Some("main"));
        assert_eq!(index.ahead, 1);
        assert_eq!(index.behind, 0);
        assert_eq!(index.ahead_of_default, 1);
    }

    #[test]
    fn git_sync_counts_feature_branch_without_upstream() {
        let repo = tmp("git-feature-repo");
        let origin = tmp("git-feature-origin");
        if !init_git_commit(&repo.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        if Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&origin.0)
            .status()
            .map(|status| !status.success())
            .unwrap_or(true)
        {
            return;
        }
        let origin_url = origin.0.to_string_lossy().into_owned();
        if !git(&repo.0, &["remote", "add", "origin", &origin_url])
            || !git(&repo.0, &["push", "-u", "origin", "main"])
            || !git(&repo.0, &["checkout", "-b", "feature"])
        {
            return;
        }
        crate::git_settings::allow_for_test(&repo.0);
        std::fs::write(repo.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&repo.0, "a.txt").unwrap();
        git_commit_for(&repo.0, "feature work").unwrap();
        let index = git_diff_index_for(&repo.0);
        assert_eq!(index.branch.as_deref(), Some("feature"));
        assert_eq!(index.upstream, None);
        assert_eq!(index.ahead, 1);
        assert_eq!(index.ahead_of_default, 1);
        let range = git_range_context_for(&repo.0).unwrap();
        assert_eq!(range.base, "main");
        assert_eq!(range.head, "feature");
        assert!(range.commit_summary.contains("feature work"));
    }

    #[test]
    fn git_sync_marks_head_pushed_without_upstream() {
        let repo = tmp("git-pushed-repo");
        let origin = tmp("git-pushed-origin");
        if !init_git_commit(&repo.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        if Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&origin.0)
            .status()
            .map(|status| !status.success())
            .unwrap_or(true)
        {
            return;
        }
        let origin_url = origin.0.to_string_lossy().into_owned();
        if !git(&repo.0, &["remote", "add", "origin", &origin_url])
            || !git(&repo.0, &["push", "-u", "origin", "main"])
            || !git(&repo.0, &["checkout", "-b", "feature"])
        {
            return;
        }
        // Its remote is a folder of this Mac, which is asked about.
        crate::git_settings::allow_for_test(&repo.0);
        std::fs::write(repo.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&repo.0, "a.txt").unwrap();
        git_commit_for(&repo.0, "feature work").unwrap();
        assert!(!git_diff_index_for(&repo.0).head_pushed);
        if !git(&repo.0, &["push", "origin", "feature"]) {
            return;
        }
        let index = git_diff_index_for(&repo.0);
        assert_eq!(index.upstream, None);
        assert!(index.head_pushed);
    }

    #[test]
    fn git_sync_pulls_then_pushes() {
        let origin = tmp("git-sync-origin");
        let a = tmp("git-sync-a");
        let b = tmp("git-sync-b");
        if !init_git_commit(&a.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        if Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&origin.0)
            .status()
            .map(|status| !status.success())
            .unwrap_or(true)
        {
            return;
        }
        let origin_url = origin.0.to_string_lossy().into_owned();
        if !git(&a.0, &["remote", "add", "origin", &origin_url])
            || !git(&a.0, &["push", "-u", "origin", "main"])
            || !git(&origin.0, &["symbolic-ref", "HEAD", "refs/heads/main"])
            || Command::new("git")
                .args(["clone", "-b", "main", &origin_url, "."])
                .current_dir(&b.0)
                .status()
                .map(|status| !status.success())
                .unwrap_or(true)
            || !git(&b.0, &["config", "user.name", "Ante Desktop"])
            || !git(&b.0, &["config", "user.email", "ante-desktop@test"])
            || !git(&b.0, &["config", "commit.gpgsign", "false"])
            || !git(&b.0, &["config", "core.autocrlf", "false"])
            || !git(&b.0, &["checkout", "--", "."])
        {
            return;
        }

        crate::git_settings::allow_for_test(&a.0);
        crate::git_settings::allow_for_test(&b.0);
        std::fs::write(a.0.join("a.txt"), "beta\n").unwrap();
        git_stage_file_for(&a.0, "a.txt").unwrap();
        git_commit_for(&a.0, "from-a").unwrap();
        git_sync_changes_for(&a.0).unwrap();

        git_sync_changes_for(&b.0).unwrap();
        assert_eq!(
            std::fs::read_to_string(b.0.join("a.txt")).unwrap(),
            "beta\n"
        );
        assert_eq!(git_diff_index_for(&b.0).ahead, 0);
        assert_eq!(git_diff_index_for(&b.0).behind, 0);

        std::fs::write(b.0.join("b.txt"), "from-b\n").unwrap();
        git_stage_file_for(&b.0, "b.txt").unwrap();
        git_commit_for(&b.0, "from-b").unwrap();
        std::fs::write(a.0.join("c.txt"), "from-a-again\n").unwrap();
        git_stage_file_for(&a.0, "c.txt").unwrap();
        git_commit_for(&a.0, "from-a-again").unwrap();
        git_sync_changes_for(&a.0).unwrap();
        git_sync_changes_for(&b.0).unwrap();
        assert!(b.0.join("c.txt").exists());
        git_sync_changes_for(&a.0).unwrap();
        assert!(a.0.join("b.txt").exists());
    }

    #[test]
    fn parse_gh_pr_list_prefers_open() {
        let json = r#"[{"number":2,"title":"Old","url":"https://example.com/2","state":"MERGED"},{"number":3,"title":"Now","url":"https://example.com/3","state":"OPEN"}]"#;
        let pr = parse_gh_pr_list(json).unwrap();
        assert_eq!(pr.number, 3);
        assert_eq!(pr.state, "open");
        assert_eq!(pr.title, "Now");
    }

    #[test]
    fn pr_head_filter_qualifies_branch_with_repo_owner() {
        assert_eq!(
            github_pr_head_filter("example-org/ante-desktop", "main").as_deref(),
            Some("example-org:main")
        );
    }

    #[test]
    fn parse_github_remote_url_reads_every_common_form() {
        for url in [
            "https://github.com/example-org/ante-apps.git",
            "https://github.com/example-org/ante-apps",
            "https://github.com/example-org/ante-apps/",
            "https://user:token@github.com/example-org/ante-apps.git",
            "git@github.com:example-org/ante-apps.git",
            "ssh://git@github.com/example-org/ante-apps.git",
            "ssh://git@ssh.github.com:443/example-org/ante-apps.git",
            "  git@GitHub.com:example-org/ante-apps  ",
        ] {
            assert_eq!(
                parse_github_remote_url(url).as_deref(),
                Some("example-org/ante-apps"),
                "{url}"
            );
        }
    }

    #[test]
    fn parse_github_remote_url_rejects_other_hosts_and_shapes() {
        for url in [
            "https://gitlab.com/acme/web.git",
            "git@git.example.com:acme/web.git",
            "https://github.example.com/acme/web.git",
            "https://github.com/acme",
            "https://github.com/acme/web/extra",
            "/Users/me/local/repo",
            "",
        ] {
            assert_eq!(parse_github_remote_url(url), None, "{url}");
        }
    }

    #[test]
    fn github_repositories_use_origin_and_skip_the_fork_parent() {
        let dir = std::env::temp_dir().join(format!("ante-origin-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        git_checked(&dir, &["init", "-b", "main"]).unwrap();
        git_checked(
            &dir,
            &["remote", "add", "upstream", "https://github.com/parent/app.git"],
        )
        .unwrap();
        assert_eq!(
            git_github_repositories_for(&dir).unwrap(),
            vec!["parent/app"]
        );
        git_checked(
            &dir,
            &["remote", "add", "origin", "git@github.com:me/app-fork.git"],
        )
        .unwrap();
        assert_eq!(
            git_github_repositories_for(&dir).unwrap(),
            vec!["me/app-fork"]
        );
        git_checked(&dir, &["remote", "set-url", "origin", "https://gitlab.com/me/x.git"])
            .unwrap();
        assert!(git_github_repositories_for(&dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_github_work_items_maps_issue_fields() {
        let json = r#"[{
            "number": 5138,
            "title": "Promo codes fail to apply",
            "url": "https://github.com/acme/web/issues/5138",
            "state": "OPEN",
            "stateReason": "",
            "createdAt": "2026-08-20T09:00:00Z",
            "updatedAt": "2026-08-27T08:00:00Z",
            "labels": [{"name": "bug", "color": "d73a4a"}],
            "assignees": [{"login": "maya"}]
        }]"#;
        let items = parse_github_work_items(json, "issue", "acme/web").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "issue");
        assert_eq!(items[0].number, 5138);
        assert_eq!(items[0].state, "open");
        assert_eq!(items[0].state_reason, "");
        assert_eq!(items[0].repo, "acme/web");
        assert_eq!(items[0].labels[0].name, "bug");
        assert_eq!(items[0].assignees[0].login, "maya");
        assert_eq!(
            items[0].assignees[0].avatar_url,
            "https://avatars.githubusercontent.com/maya?s=64"
        );
        assert!(!items[0].draft);
        let payload = serde_json::to_value(&items[0]).unwrap();
        assert_eq!(payload["createdAt"], "2026-08-20T09:00:00Z");
        assert_eq!(payload["updatedAt"], "2026-08-27T08:00:00Z");
    }

    #[test]
    fn parse_github_work_items_reads_issue_state_reason() {
        let json = r#"[{
            "number": 42,
            "title": "Ship the fix",
            "url": "https://github.com/acme/web/issues/42",
            "state": "CLOSED",
            "stateReason": "COMPLETED"
        }]"#;
        let items = parse_github_work_items(json, "issue", "acme/web").unwrap();
        assert_eq!(items[0].state, "closed");
        assert_eq!(items[0].state_reason, "completed");
        assert_eq!(
            serde_json::to_value(&items[0]).unwrap()["stateReason"],
            "completed"
        );
    }

    #[test]
    fn parse_github_work_items_reads_draft_prs() {
        let json = r#"[{
            "number": 12,
            "title": "WIP checkout",
            "url": "https://github.com/acme/web/pull/12",
            "state": "OPEN",
            "isDraft": true
        }]"#;
        let items = parse_github_work_items(json, "pr", "acme/web").unwrap();
        assert_eq!(items[0].kind, "pr");
        assert!(items[0].draft);
        assert!(items[0].labels.is_empty());
        assert_eq!(items[0].repo, "acme/web");
    }

    #[test]
    fn github_work_item_creation_time_reaches_frontend() {
        for (kind, resource) in [("pr", "pull"), ("issue", "issues")] {
            let json = r#"{
            "number": 12,
            "title": "Checkout",
            "url": "https://github.com/acme/web/pull/12",
            "state": "OPEN",
            "createdAt": "2026-09-01T08:00:00Z",
            "updatedAt": "2026-09-11T08:00:00Z"
        }"#;
            let json = json.replace("/pull/", &format!("/{resource}/"));
            let item = parse_github_work_item(&json, kind, "acme/web").unwrap();
            let payload = serde_json::to_value(item).unwrap();
            assert_eq!(payload["kind"], kind);
            assert_eq!(payload["createdAt"], "2026-09-01T08:00:00Z");
            assert_eq!(payload["updatedAt"], "2026-09-11T08:00:00Z");
        }
    }

    #[test]
    fn parse_github_work_item_reads_view_shape() {
        let json = r#"{
            "number": 12,
            "title": "WIP checkout",
            "url": "https://github.com/acme/web/pull/12",
            "state": "OPEN",
            "isDraft": true
        }"#;
        let item = parse_github_work_item(json, "pr", "acme/web").unwrap();
        assert_eq!(item.number, 12);
        assert_eq!(item.kind, "pr");
        assert_eq!(item.repo, "acme/web");
        assert!(item.draft);
    }

    #[test]
    fn parse_github_work_item_details_reads_body_and_author() {
        let json = r#"{
            "body": "Steps to reproduce",
            "author": {"login": "maya"}
        }"#;
        let details = parse_github_work_item_details(json).unwrap();
        assert_eq!(details.body, "Steps to reproduce");
        assert_eq!(details.author, "maya");
        assert_eq!(
            details.author_avatar_url,
            "https://avatars.githubusercontent.com/maya?s=64"
        );
        assert_eq!(details.base_ref_name, "");
        assert_eq!(details.review_decision, "");
    }

    #[test]
    fn parse_github_work_item_details_reads_pr_review_meta() {
        let json = r#"{
            "body": "Move the banner",
            "author": {"login": "ayush-porwal"},
            "baseRefName": "main",
            "headRefName": "agent-terminal",
            "headRefOid": "abc123",
            "reviewDecision": "REVIEW_REQUIRED"
        }"#;
        let details = parse_github_work_item_details(json).unwrap();
        assert_eq!(details.base_ref_name, "main");
        assert_eq!(details.head_ref_name, "agent-terminal");
        assert_eq!(details.head_ref_oid, "abc123");
        assert_eq!(details.review_decision, "REVIEW_REQUIRED");
    }

    #[test]
    fn split_github_repo_reads_owner_and_name() {
        assert_eq!(
            split_github_repo(" example-org/ante-desktop ").unwrap(),
            ("example-org".into(), "ante-desktop".into())
        );
        assert!(split_github_repo("ante-desktop").is_err());
        assert!(split_github_repo("acme/web extra").is_err());
    }

    #[test]
    fn github_pr_actions_map_to_non_interactive_gh_commands() {
        assert_eq!(
            github_pr_action_args("acme/web", 42, "squash", Some(&"a".repeat(40))).unwrap(),
            ["pr", "merge", "42", "--repo", "acme/web", "--squash", "--match-head-commit", &"a".repeat(40)]
        );
        for action in ["merge", "squash", "rebase"] {
            for head in [None, Some(""), Some("--admin"), Some("abc")] {
                assert!(github_pr_action_args("acme/web", 42, action, head).unwrap_err().contains("which commit"), "{action} {head:?}");
            }
        }
        assert_eq!(
            github_pr_action_args("acme/web", 42, "draft", None).unwrap(),
            ["pr", "ready", "42", "--repo", "acme/web", "--undo"]
        );
        assert_eq!(
            github_pr_action_args("acme/web", 42, "reopen", None).unwrap(),
            ["pr", "reopen", "42", "--repo", "acme/web"]
        );
        assert!(github_pr_action_args("acme/web", 42, "delete", None).is_err());
        assert!(github_pr_action_args("acme/web", 0, "merge", Some(&"a".repeat(40))).is_err());
        assert!(github_pr_action_args("invalid", 42, "merge", Some(&"a".repeat(40))).is_err());
    }

    #[test]
    fn parse_github_work_item_thread_merges_conversation() {
        let json = r#"{
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewDecision": "APPROVED",
                        "baseRefName": "main",
                        "headRefName": "agent-terminal",
                        "commits": {
                            "totalCount": 2,
                            "nodes": [
                                {
                                    "commit": {
                                        "oid": "abcdef123456",
                                        "messageHeadline": "Show linked activity",
                                        "committedDate": "2026-08-31T11:45:00Z",
                                        "url": "https://github.com/acme/web/commit/abcdef123456",
                                        "author": {
                                            "name": "Maya Smith",
                                            "user": {"login": "maya"}
                                        }
                                    }
                                }
                            ]
                        },
                        "comments": {
                            "totalCount": 50,
                            "nodes": [
                                {
                                    "id": "IC_1",
                                    "author": {"login": "maya"},
                                    "body": "Looks good",
                                    "createdAt": "2026-08-31T10:00:00Z",
                                    "url": "https://github.com/acme/web/pull/1#issuecomment-1",
                                    "isMinimized": false
                                },
                                {
                                    "id": "IC_hidden",
                                    "author": {"login": "bot"},
                                    "body": "hidden",
                                    "createdAt": "2026-08-31T10:05:00Z",
                                    "isMinimized": true
                                }
                            ]
                        },
                        "reviews": {
                            "totalCount": 2,
                            "nodes": [
                                {
                                    "id": "PRR_empty",
                                    "author": {"login": "ada"},
                                    "body": "",
                                    "state": "COMMENTED",
                                    "submittedAt": "2026-08-31T11:00:00Z"
                                },
                                {
                                    "id": "PRR_2",
                                    "author": {"login": "ada"},
                                    "body": "Ship it",
                                    "state": "APPROVED",
                                    "submittedAt": "2026-08-31T12:00:00Z",
                                    "url": "https://github.com/acme/web/pull/1#pullrequestreview-2"
                                }
                            ]
                        },
                        "reviewThreads": {
                            "totalCount": 1,
                            "nodes": [
                                {
                                    "id": "PRRT_1",
                                    "isResolved": true,
                                    "path": "src/app.ts",
                                    "comments": {
                                        "totalCount": 2,
                                        "nodes": [
                                            {
                                                "id": "PRRC_1",
                                                "author": {"login": "lin"},
                                                "body": "Nit: name",
                                                "createdAt": "2026-08-31T11:30:00Z",
                                                "url": "https://github.com/acme/web/pull/1#discussion_r1",
                                                "path": "src/app.ts",
                                                "line": 12,
                                                "isMinimized": false
                                            },
                                            {
                                                "id": "PRRC_2",
                                                "author": {"login": "maya"},
                                                "body": "Fixed",
                                                "createdAt": "2026-08-31T11:40:00Z",
                                                "path": "src/app.ts",
                                                "line": 12,
                                                "isMinimized": false
                                            }
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        }"#;
        let thread = parse_github_work_item_thread(json, "pr").unwrap();
        assert!(thread.truncated);
        assert_eq!(thread.review_decision, "APPROVED");
        assert_eq!(thread.base_ref_name, "main");
        assert_eq!(thread.head_ref_name, "agent-terminal");
        assert_eq!(thread.commits.len(), 1);
        assert_eq!(thread.commits[0].oid, "abcdef123456");
        assert_eq!(thread.commits[0].message_headline, "Show linked activity");
        assert_eq!(thread.commits[0].author, "maya");
        assert_eq!(
            thread
                .comments
                .iter()
                .map(|comment| comment.id.as_str())
                .collect::<Vec<_>>(),
            ["IC_1", "PRRC_1", "PRR_2"]
        );
        assert_eq!(thread.comments[1].kind, "review_comment");
        assert_eq!(thread.comments[1].path, "src/app.ts");
        assert_eq!(thread.comments[1].line, Some(12));
        assert_eq!(thread.comments[1].thread_id, "PRRT_1");
        assert!(thread.comments[1].resolved);
        assert_eq!(thread.comments[1].replies.len(), 1);
        assert_eq!(thread.comments[1].replies[0].author, "maya");
        assert_eq!(thread.comments[1].replies[0].thread_id, "PRRT_1");
        assert_eq!(thread.comments[2].kind, "review");
        assert_eq!(thread.comments[2].state, "APPROVED");
    }

    #[test]
    fn parse_github_work_item_thread_reads_issue_comments() {
        let json = r#"{
            "data": {
                "repository": {
                    "issue": {
                        "comments": {
                            "totalCount": 1,
                            "nodes": [
                                {
                                    "id": "IC_9",
                                    "author": {"login": "maya"},
                                    "body": "Still happens",
                                    "createdAt": "2026-08-31T09:00:00Z"
                                }
                            ]
                        }
                    }
                }
            }
        }"#;
        let thread = parse_github_work_item_thread(json, "issue").unwrap();
        assert!(!thread.truncated);
        assert_eq!(thread.comments.len(), 1);
        assert_eq!(thread.comments[0].author, "maya");
        assert_eq!(thread.comments[0].body, "Still happens");
    }

    #[test]
    fn github_comment_input_rejects_empty_or_unknown() {
        assert_eq!(
            github_comment_input("issue", 12, "Looks good").unwrap(),
            ("issue", "Looks good")
        );
        assert!(github_comment_input("issue", 12, "  ").is_err());
        assert!(github_comment_input("gist", 12, "Hi").is_err());
        assert!(github_comment_input("pr", 0, "Hi").is_err());
    }

    #[test]
    fn valid_github_node_id_allows_graphql_ids() {
        assert!(valid_github_node_id("PRRT_kwDOBQfyJc5nX8x-"));
        assert!(valid_github_node_id("IC_kwDOA=="));
        assert!(!valid_github_node_id(""));
        assert!(!valid_github_node_id("thread id"));
        assert!(!valid_github_node_id("id\nPRRT_1"));
    }

    #[test]
    fn github_url_from_output_reads_the_last_http_line() {
        assert_eq!(
            github_url_from_output(
                "Posted\nhttps://github.com/acme/web/issues/1#issuecomment-9\n",
                "missing"
            )
            .unwrap(),
            "https://github.com/acme/web/issues/1#issuecomment-9"
        );
        assert_eq!(
            github_url_from_output("", "GitHub did not return a comment URL").unwrap_err(),
            "GitHub did not return a comment URL"
        );
    }

    #[test]
    fn parse_github_review_reply_url_reads_graphql() {
        let json = r#"{
            "data": {
                "addPullRequestReviewThreadReply": {
                    "comment": { "url": "https://github.com/acme/web/pull/1#discussion_r9" }
                }
            }
        }"#;
        assert_eq!(
            parse_github_review_reply_url(json).unwrap(),
            "https://github.com/acme/web/pull/1#discussion_r9"
        );
        let error = parse_github_review_reply_url(
            r#"{"data":null,"errors":[{"message":"Could not resolve to a node"}]}"#,
        )
        .unwrap_err();
        assert!(error.contains("Could not resolve to a node"));
    }

    #[test]
    fn parse_github_work_item_thread_reads_graphql_errors() {
        let json = r#"{
            "data": {"repository": null},
            "errors": [{"message": "Could not resolve to a Repository"}]
        }"#;
        let error = parse_github_work_item_thread(json, "pr").unwrap_err();
        assert!(error.contains("Could not resolve to a Repository"));
    }

    #[test]
    fn github_avatar_url_encodes_bot_logins() {
        assert_eq!(
            github_avatar_url("dependabot[bot]"),
            "https://avatars.githubusercontent.com/dependabot%5Bbot%5D?s=64"
        );
        assert_eq!(github_avatar_url("  "), "");
    }

    #[test]
    fn parse_github_pr_diff_meta_reads_files_and_totals() {
        let json = r#"{
            "additions": 971,
            "deletions": 225,
            "headRefOid": "abc123",
            "files": [
                {"path": "next.config.ts", "additions": 4, "deletions": 0},
                {"path": "package.json", "additions": 2, "deletions": 2}
            ]
        }"#;
        let diff = parse_github_pr_diff_meta(json).unwrap();
        assert_eq!(diff.additions, 971);
        assert_eq!(diff.deletions, 225);
        assert_eq!(diff.head_ref_oid, "abc123");
        assert_eq!(diff.files.len(), 2);
        assert_eq!(diff.files[0].path, "next.config.ts");
        assert_eq!(diff.files[0].additions, 4);
        assert_eq!(diff.patch, "");
        assert!(!diff.truncated);
    }

    #[test]
    fn parse_github_pr_oids_reads_base_and_head() {
        let json = r#"{
            "baseRefOid": "aaa111",
            "headRefOid": "bbb222",
            "files": []
        }"#;
        assert_eq!(
            parse_github_pr_oids(json).unwrap(),
            ("aaa111".into(), "bbb222".into())
        );
    }

    #[test]
    fn github_status_context_keeps_its_report_time() {
        let checks = parse_github_pr_checks(
            r#"{
            "headRefOid": "abc",
            "statusCheckRollup": [{
                "__typename": "StatusContext", "context": "External tests",
                "state": "SUCCESS", "createdAt": "2030-01-01T10:00:00Z",
                "targetUrl": "https://ci.example/project/web"
            }]
        }"#,
        )
        .unwrap();
        assert_eq!(
            checks.checks[0].started_at.as_deref(),
            Some("2030-01-01T10:00:00Z")
        );
    }

    #[test]
    fn github_pr_checks_args_target_repo_and_number() {
        assert_eq!(
            github_pr_checks_args("acme/web", 42).unwrap(),
            [
                "pr",
                "view",
                "42",
                "--repo",
                "acme/web",
                "--json",
                "headRefOid,statusCheckRollup"
            ]
        );
        assert!(github_pr_checks_args("acme/web", 0).is_err());
        assert!(github_pr_checks_args("invalid", 42).is_err());
    }

    #[test]
    fn github_check_details_reads_steps_and_failure_annotations() {
        let details = github_check_details_with("acme/web", "123", |path| {
            match path {
                "repos/acme/web/actions/jobs/123" => Ok(r#"{
                    "id":123, "status":"completed", "conclusion":"failure",
                    "check_run_url":"https://api.github.com/repos/acme/web/check-runs/456",
                    "steps":[
                        {"name":"Install","status":"completed","conclusion":"success"},
                        {"name":"Run tests","status":"completed","conclusion":"failure",
                         "started_at":"2030-01-01T10:00:00Z","completed_at":"2030-01-01T10:00:12Z"}
                    ]
                }"#.into()),
                "repos/acme/web/check-runs/456/annotations?per_page=100" => Ok(r#"[
                    {"path":"src/app.test.ts","start_line":42,"message":"Expected 2, received 1","annotation_level":"failure"}
                ]"#.into()),
                _ => panic!("Unexpected request: {path}"),
            }
        }).unwrap();
        assert_eq!(details.steps[0].state, "pass");
        assert_eq!(details.steps[1].state, "fail");
        assert_eq!(details.steps[1].name, "Run tests");
        assert_eq!(details.annotations[0].message, "Expected 2, received 1");
        assert_eq!(details.annotations[0].line, 42);
        assert!(details.notice.is_none());
    }

    #[test]
    fn parse_github_pr_checks_maps_check_run_states() {
        let json = r#"{
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {
                    "__typename": "CheckRun",
                    "name": "build",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "workflowName": "CI",
                    "detailsUrl": "https://github.com/acme/web/actions/runs/1",
                    "startedAt": "2026-09-16T10:00:00Z",
                    "completedAt": "2026-09-16T10:05:00Z"
                },
                {
                    "__typename": "CheckRun",
                    "name": "e2e",
                    "status": "IN_PROGRESS",
                    "conclusion": "FAILURE",
                    "workflowName": "E2E",
                    "detailsUrl": "https://github.com/acme/web/actions/runs/2",
                    "startedAt": "2026-09-16T11:00:00Z"
                },
                {
                    "__typename": "CheckRun",
                    "name": "scan",
                    "status": "COMPLETED",
                    "conclusion": "ACTION_REQUIRED"
                }
            ]
        }"#;
        let checks = parse_github_pr_checks(json).unwrap();
        assert_eq!(checks.head_oid, "abc123");
        assert_eq!(checks.checks.len(), 3);
        let build = &checks.checks[0];
        assert_eq!(build.name, "build");
        assert_eq!(build.state, "pass");
        assert_eq!(build.workflow, "CI");
        assert_eq!(
            build.url.as_deref(),
            Some("https://github.com/acme/web/actions/runs/1")
        );
        assert_eq!(build.started_at.as_deref(), Some("2026-09-16T10:00:00Z"));
        assert_eq!(build.completed_at.as_deref(), Some("2026-09-16T10:05:00Z"));
        let e2e = &checks.checks[1];
        assert_eq!(e2e.state, "pending");
        assert_eq!(e2e.completed_at, None);
        assert_eq!(checks.checks[2].state, "fail");
    }

    #[test]
    fn parse_github_pr_checks_maps_status_context_states() {
        let json = r#"{
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {
                    "__typename": "StatusContext",
                    "context": "ci/lab",
                    "state": "SUCCESS",
                    "targetUrl": "https://ci.example.com/1"
                },
                {
                    "__typename": "StatusContext",
                    "context": "security/scan",
                    "state": "FAILURE",
                    "targetUrl": "https://ci.example.com/2"
                },
                {
                    "__typename": "StatusContext",
                    "context": "legacy/status",
                    "state": "PENDING"
                }
            ]
        }"#;
        let checks = parse_github_pr_checks(json).unwrap();
        let lab = &checks.checks[0];
        assert_eq!(lab.name, "ci/lab");
        assert_eq!(lab.state, "pass");
        assert_eq!(lab.workflow, "");
        assert_eq!(lab.url.as_deref(), Some("https://ci.example.com/1"));
        assert_eq!(lab.started_at, None);
        assert_eq!(lab.completed_at, None);
        assert_eq!(checks.checks[1].state, "fail");
        let legacy = &checks.checks[2];
        assert_eq!(legacy.state, "pending");
        assert_eq!(legacy.url, None);
    }

    #[test]
    fn parse_github_pr_checks_combines_rollup_states_and_unknown_values() {
        let json = r#"{
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "SKIPPED"},
                {"__typename": "CheckRun", "name": "announce", "status": "COMPLETED", "conclusion": "CANCELLED"},
                {"__typename": "CheckRun", "name": "unit", "status": "COMPLETED", "conclusion": "TIMED_OUT"},
                {"__typename": "CheckRun", "name": "stale", "status": "COMPLETED", "conclusion": "STALE"},
                {"__typename": "StatusContext", "context": "deploy/expected", "state": "EXPECTED"},
                {"__typename": "CheckRun", "name": "plan", "status": "QUEUED", "conclusion": "SUCCESS"}
            ]
        }"#;
        let checks = parse_github_pr_checks(json).unwrap();
        let states: Vec<&str> = checks.checks.iter().map(|c| c.state.as_str()).collect();
        assert_eq!(
            states,
            ["skipping", "cancel", "fail", "unknown", "unknown", "pending"]
        );
    }

    #[test]
    fn parse_github_pr_checks_unknown_status_never_trusts_conclusion() {
        let json = r#"{
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {
                    "__typename": "CheckRun",
                    "name": "mystery",
                    "status": "RUNNING",
                    "conclusion": "SUCCESS"
                },
                {"__typename": "CheckRun", "name": "done", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"__typename": "CheckRun", "name": "legacy", "conclusion": "SUCCESS"}
            ]
        }"#;
        let checks = parse_github_pr_checks(json).unwrap();
        assert_eq!(checks.checks[0].state, "unknown");
        assert_eq!(checks.checks[1].state, "pass");
        assert_eq!(checks.checks[2].state, "pass");
    }

    #[test]
    fn parse_github_pr_checks_treats_missing_rollup_as_empty() {
        let checks = parse_github_pr_checks(r#"{"headRefOid": "abc123"}"#).unwrap();
        assert_eq!(checks.head_oid, "abc123");
        assert!(checks.checks.is_empty());
        let null_checks =
            parse_github_pr_checks(r#"{"headRefOid": "abc123", "statusCheckRollup": null}"#)
                .unwrap();
        assert!(null_checks.checks.is_empty());
    }

    #[test]
    fn parse_github_pr_checks_fills_missing_check_data() {
        let json = r#"{
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {"__typename": "CheckRun", "status": "COMPLETED"},
                {"__typename": "CheckRun", "name": "legacy", "conclusion": "SUCCESS"},
                {"context": "fallback/status", "state": "SUCCESS"}
            ]
        }"#;
        let checks = parse_github_pr_checks(json).unwrap();
        let bare = &checks.checks[0];
        assert_eq!(bare.name, "");
        assert_eq!(bare.workflow, "");
        assert_eq!(bare.state, "unknown");
        assert_eq!(bare.url, None);
        assert_eq!(bare.started_at, None);
        assert_eq!(bare.completed_at, None);
        assert_eq!(checks.checks[1].state, "pass");
        let fallback = &checks.checks[2];
        assert_eq!(fallback.name, "fallback/status");
        assert_eq!(fallback.state, "pass");
        assert_eq!(fallback.workflow, "");
    }

    #[test]
    fn parse_github_pr_checks_rejects_invalid_responses() {
        assert!(parse_github_pr_checks("not json").is_err());
        assert!(parse_github_pr_checks(r#"{"statusCheckRollup": []}"#).is_err());
        assert!(parse_github_pr_checks(r#"{"headRefOid": "", "statusCheckRollup": []}"#).is_err());
        assert!(
            parse_github_pr_checks(r#"{"headRefOid": "abc", "statusCheckRollup": ["nope"]}"#)
                .is_err()
        );
    }

    #[test]
    fn git_diff_full_context_includes_distant_lines() {
        let dir = tmp("git-full-context");
        let original = (1..=40)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        if !init_git_commit(&dir.0, &[("big.txt", &original)]) {
            return;
        }
        let base = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let updated = original.replace("line-30", "LINE-30");
        std::fs::write(dir.0.join("big.txt"), &updated).unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "edit"]) {
            return;
        }
        let head = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let (patch, truncated) = git_diff_full_context(&dir.0, &base, &head).unwrap();
        assert!(!truncated);
        assert!(
            patch.contains("line-1"),
            "expected distant context in patch:\n{patch}"
        );
        assert!(patch.contains("LINE-30"), "expected changed line:\n{patch}");
        let default = git_run(&dir.0, &["diff", &base, &head]).unwrap_or_default();
        assert!(
            !default.contains("line-1"),
            "default context should omit distant lines"
        );
    }

    #[test]
    fn git_diff_full_context_uses_canonical_plain_output() {
        let dir = tmp("git-full-context-canonical");
        if !init_git_commit(&dir.0, &[("file.txt", "alpha\n")]) {
            return;
        }
        let base = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        std::fs::write(dir.0.join("file.txt"), "beta\n").unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "edit"]) {
            return;
        }
        let head = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let helper = dir.0.join("ext-diff.sh");
        std::fs::write(&helper, "#!/bin/sh\necho EXTERNAL\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&helper).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&helper, permissions).unwrap();
        }
        if !git(&dir.0, &["config", "color.ui", "always"])
            || !git(&dir.0, &["config", "color.diff", "always"])
            || !git(&dir.0, &["config", "diff.noprefix", "true"])
            || !git(
                &dir.0,
                &["config", "diff.external", &helper.to_string_lossy()],
            )
        {
            return;
        }
        let raw = git_run(&dir.0, &["diff", &format!("{base}...{head}")]).unwrap_or_default();
        assert!(
            raw.contains("EXTERNAL") || !raw.contains("diff --git a/file.txt b/file.txt"),
            "hostile git settings should change a default diff:\n{raw}"
        );
        let (patch, truncated) = git_diff_full_context(&dir.0, &base, &head).unwrap();
        assert!(!truncated);
        assert!(
            patch.contains("diff --git a/file.txt b/file.txt"),
            "expected canonical prefixes:\n{patch}"
        );
        assert!(
            !patch.contains('\u{1b}') && !patch.contains("EXTERNAL"),
            "expected plain git diff output:\n{patch}"
        );
    }

    #[test]
    fn git_diff_full_context_errors_without_a_merge_base() {
        let dir = tmp("git-full-context-unrelated");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        let base = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        if !git(&dir.0, &["checkout", "--orphan", "other"]) {
            return;
        }
        let _ = std::fs::remove_file(dir.0.join("a.txt"));
        std::fs::write(dir.0.join("b.txt"), "beta\n").unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "other"]) {
            return;
        }
        let head = git_run(&dir.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        assert!(git_run(&dir.0, &["merge-base", &base, &head]).is_none());
        let two_dot = git_run(&dir.0, &["diff", &base, &head]).unwrap_or_default();
        assert!(
            two_dot.contains("alpha") || two_dot.contains("beta"),
            "two-dot should invent a comparison:\n{two_dot}"
        );
        let err = git_diff_full_context(&dir.0, &base, &head).unwrap_err();
        assert!(
            err.to_lowercase().contains("merge base"),
            "expected merge-base error, got {err}"
        );
    }

    #[test]
    fn ensure_git_commit_fetches_from_gh_resolved_remote() {
        let remote = tmp("git-full-context-upstream");
        if !init_git_commit(&remote.0, &[("note.txt", "hello\n")]) {
            return;
        }
        let oid = git_run(&remote.0, &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let decoy = tmp("git-full-context-origin");
        if !init_git_commit(&decoy.0, &[("other.txt", "decoy\n")]) {
            return;
        }
        let local = tmp("git-full-context-local");
        if !init_git_commit(&local.0, &[("local.txt", "local\n")]) {
            return;
        }
        let upstream_url = remote.0.to_string_lossy().into_owned();
        let origin_url = decoy.0.to_string_lossy().into_owned();
        if !git(&local.0, &["remote", "add", "origin", &origin_url])
            || !git(&local.0, &["remote", "add", "upstream", &upstream_url])
            || !git(&local.0, &["config", "remote.upstream.gh-resolved", "base"])
        {
            return;
        }
        assert_eq!(github_fetch_remote(&local.0).as_deref(), Some("upstream"));
        let spec = format!("{oid}^{{commit}}");
        assert!(git_output(&local.0, &["cat-file", "-e", &spec]).is_none());
        crate::git_settings::allow_for_test(&local.0);
        ensure_git_commit(&local.0, &oid).unwrap();
        assert!(git_output(&local.0, &["cat-file", "-e", &spec]).is_some());
    }

    #[test]
    fn a_question_from_the_fetch_for_a_pull_request_is_passed_on() {
        let remote = tmp("git-context-question-remote");
        let local = tmp("git-context-question-local");
        if !init_git_commit(&remote.0, &[("note.txt", "hello\n")]) || !init_git_commit(&local.0, &[("local.txt", "local\n")]) {
            return;
        }
        let oid = git_run(&remote.0, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        assert!(git(&local.0, &["remote", "add", "origin", &remote.0.to_string_lossy()]));
        let asks = |result: Result<(), String>| result.unwrap_err().starts_with(crate::project_files::REFUSAL_PREFIX);
        assert!(asks(ensure_git_commit(&local.0, &oid)));
        assert!(asks(ensure_merge_base(&local.0, "HEAD", &oid)));
    }

    #[test]
    fn git_output_capped_keeps_queued_chunks_complete_and_ordered() {
        let dir = tmp("git-output-bounded-queue");
        // ~200 KiB, comfortably past the 128 KiB the reader queue can hold, so
        // the reader is guaranteed to park in `send` while the consumer is
        // behind. Every other cap test here uses a cap below a single 8 KiB
        // chunk, which never fills one queue slot and so cannot catch a lost,
        // duplicated, or reordered chunk.
        let body: String = (0..12_000).map(|index| format!("line {index}\n")).collect();
        if !init_git_commit(&dir.0, &[("many.txt", &body)]) {
            return;
        }

        let (full, truncated) =
            git_output_capped(&dir.0, &["show", ":many.txt"], 1 << 20, None).unwrap();
        assert!(!truncated);
        assert_eq!(full, body.as_bytes(), "queued chunks lost or reordered");

        // Spans several chunks and lands mid-line.
        let (capped, truncated) =
            git_output_capped(&dir.0, &["show", ":many.txt"], 24_576, None).unwrap();
        assert!(truncated);
        assert_eq!(capped, body.as_bytes()[..24_576]);
    }

    #[test]
    fn git_output_capped_stops_before_buffering_the_rest() {
        let dir = tmp("git-output-capped");
        let big = "x".repeat(80_000);
        if !init_git_commit(&dir.0, &[("big.txt", &format!("{big}\n"))]) {
            return;
        }
        std::fs::write(dir.0.join("big.txt"), format!("y{big}\n")).unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "edit"]) {
            return;
        }
        let (bytes, truncated) =
            git_output_capped(&dir.0, &["diff", "HEAD~1", "HEAD"], 1024, None).unwrap();
        assert!(truncated);
        assert!(bytes.len() <= 1024);
        let (head, truncated) =
            git_output_capped(&dir.0, &["rev-parse", "HEAD"], 1024, None).unwrap();
        assert!(!truncated);
        assert!(!head.is_empty());
    }

    fn git_cmd_path(cmd: &Command) -> Vec<PathBuf> {
        let path = cmd
            .get_envs()
            .find(|(key, _)| *key == std::ffi::OsStr::new("PATH"))
            .and_then(|(_, value)| value)
            .expect("git should get an explicit PATH");
        std::env::split_paths(path).collect()
    }

    /// git-lfs and other filters live in Homebrew dirs a Finder launch lacks.
    #[test]
    fn read_only_git_cmd_path_adds_fixed_dirs_to_inherited_path() {
        let path = git_cmd_path(&git_cmd());
        assert!(path.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(path.contains(&PathBuf::from("/usr/local/bin")));
        if let Some(inherited) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&inherited) {
                assert!(path.contains(&dir), "missing inherited {dir:?}");
            }
        }
    }

    #[test]
    fn local_git_never_resolves_login_shell_path() {
        for action in ["status", "diff", "add", "restore", "cat-file"] {
            let cmd = git_cmd_for_args_with_path(&[action], || {
                panic!("local git must not resolve the login-shell PATH")
            });
            assert!(git_cmd_path(&cmd).contains(&PathBuf::from("/opt/homebrew/bin")));
        }
    }

    #[test]
    fn git_actions_that_need_helpers_use_login_shell_path() {
        for action in ["commit", "push", "pull", "fetch", "clone"] {
            let cmd = git_cmd_for_args_with_path(&[action], || "gui-git-path".into());
            assert!(cmd.get_envs().any(|(key, value)| {
                key == std::ffi::OsStr::new("PATH")
                    && value == Some(std::ffi::OsStr::new("gui-git-path"))
            }));
        }
    }

    #[test]
    fn signing_hint_ignores_other_errors() {
        let error = "nothing to commit, working tree clean".to_string();
        assert_eq!(with_signing_hint(error.clone()), error);
    }

    #[test]
    fn git_commit_reports_signing_failure_with_hint() {
        let dir = tmp("git-commit-signing");
        if !init_git_commit(&dir.0, &[("a.txt", "a\n")]) {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "b\n").unwrap();
        for args in [
            ["config", "commit.gpgsign", "true"],
            ["config", "gpg.format", "openpgp"],
            ["config", "gpg.program", "/nonexistent/ante-gpg"],
        ] {
            assert!(git(&dir.0, &args));
        }
        assert!(git(&dir.0, &["add", "."]));
        assert!(git_commit_for(&dir.0, "signed").unwrap_err().starts_with("PROJECT_FILES:"));
        crate::git_settings::allow_for_test(&dir.0);
        let error = git_commit_for(&dir.0, "signed").unwrap_err();
        assert!(error.contains("Git couldn't sign this commit"), "{error}");
    }

    #[test]
    fn git_output_capped_cancels_a_silent_child() {
        let dir = tmp("git-output-cancel-silent");
        if !init_git_commit(&dir.0, &[("a.txt", "a\n")]) {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let setter = cancel.clone();
        let setter_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(150));
            setter.store(true, Ordering::Release);
        });
        let started = Instant::now();

        let result = git_output_capped(
            &dir.0,
            &["-c", "alias.slow=!sleep 5", "slow"],
            1024,
            Some(&cancel),
        );
        setter_thread.join().unwrap();

        assert!(result.is_none());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn git_stage_rejects_path_escape() {
        let dir = tmp("git-stage-escape");
        assert!(git_stage_file_for(&dir.0, "../secret.txt").is_err());
        assert!(git_discard_file_for(&dir.0, "../secret.txt", MISSING).is_err());
    }

    #[test]
    fn git_branches_empty_outside_a_repo() {
        let dir = tmp("git-branches-none");
        std::fs::write(dir.0.join("notes.txt"), "hello\n").unwrap();
        assert_eq!(git_branches_for(&dir.0), GitBranches::default());
    }

    #[test]
    fn git_branches_lists_unborn_head() {
        let dir = tmp("git-branches-unborn");
        if !init_git(&dir.0, "main", None) {
            return;
        }
        let listed = git_branches_for(&dir.0);
        assert_eq!(listed.current.as_deref(), Some("main"));
        assert!(!listed.detached);
        assert!(listed
            .branches
            .iter()
            .any(|branch| { branch.name == "main" && branch.current && branch.remote.is_none() }));
    }

    #[test]
    fn git_create_and_checkout_branch() {
        let dir = tmp("git-branch-switch");
        if !init_git_commit(&dir.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        assert_eq!(
            git_create_branch_for(&dir.0, "feat/picker").unwrap(),
            "feat/picker"
        );
        let listed = git_branches_for(&dir.0);
        assert_eq!(listed.current.as_deref(), Some("feat/picker"));
        assert_eq!(git_checkout_for(&dir.0, "main", None).unwrap(), "main");
        assert_eq!(git_head_branch(&dir.0).as_deref(), Some("main"));
        assert!(git_create_branch_for(&dir.0, "feat/picker").is_err());
        assert!(git_create_branch_for(&dir.0, "bad name").is_err());
        assert!(git_checkout_for(&dir.0, "missing", None).is_err());
    }

    #[test]
    fn git_stash_lets_checkout_proceed() {
        let dir = tmp("git-stash-checkout");
        if !init_git_commit(&dir.0, &[("a.txt", "main\n")]) {
            return;
        }
        if git_create_branch_for(&dir.0, "feature").is_err() {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "feature\n").unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "feature"]) {
            return;
        }
        if git_checkout_for(&dir.0, "main", None).is_err() {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "dirty\n").unwrap();
        let err = git_checkout_for(&dir.0, "feature", None).unwrap_err();
        assert!(checkout_blocked_by_changes(&err), "{err}");
        git_stash_for(&dir.0, Some("wip")).unwrap();
        assert_eq!(
            git_checkout_for(&dir.0, "feature", None).unwrap(),
            "feature"
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join("a.txt")).unwrap(),
            "feature\n"
        );
    }

    #[test]
    fn git_stash_includes_untracked_that_block_checkout() {
        let dir = tmp("git-stash-untracked");
        if !init_git_commit(&dir.0, &[("a.txt", "main\n")]) {
            return;
        }
        if git_create_branch_for(&dir.0, "feature").is_err() {
            return;
        }
        std::fs::write(dir.0.join("new.txt"), "on-feature\n").unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "add new"]) {
            return;
        }
        if git_checkout_for(&dir.0, "main", None).is_err() {
            return;
        }
        std::fs::write(dir.0.join("new.txt"), "untracked\n").unwrap();
        let err = git_checkout_for(&dir.0, "feature", None).unwrap_err();
        assert!(checkout_blocked_by_changes(&err), "{err}");
        git_stash_for(&dir.0, None).unwrap();
        assert_eq!(
            git_checkout_for(&dir.0, "feature", None).unwrap(),
            "feature"
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join("new.txt")).unwrap(),
            "on-feature\n"
        );
    }

    #[test]
    fn git_commit_lets_checkout_proceed() {
        let dir = tmp("git-commit-checkout");
        if !init_git_commit(&dir.0, &[("a.txt", "main\n")]) {
            return;
        }
        if git_create_branch_for(&dir.0, "feature").is_err() {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "feature\n").unwrap();
        if !git(&dir.0, &["add", "."]) || !git(&dir.0, &["commit", "-m", "feature"]) {
            return;
        }
        if git_checkout_for(&dir.0, "main", None).is_err() {
            return;
        }
        std::fs::write(dir.0.join("a.txt"), "dirty\n").unwrap();
        git_checked(&dir.0, &["add", "-A", "--", "."]).unwrap();
        git_commit_for(&dir.0, "save dirty").unwrap();
        assert_eq!(
            git_checkout_for(&dir.0, "feature", None).unwrap(),
            "feature"
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join("a.txt")).unwrap(),
            "feature\n"
        );
    }

    #[test]
    fn git_branches_lists_remote_only_branch() {
        let repo = tmp("git-branch-remote-repo");
        let origin = tmp("git-branch-remote-origin");
        if !init_git_commit(&repo.0, &[("a.txt", "alpha\n")]) {
            return;
        }
        if Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&origin.0)
            .status()
            .map(|status| !status.success())
            .unwrap_or(true)
        {
            return;
        }
        let origin_url = origin.0.to_string_lossy().into_owned();
        if !git(&repo.0, &["remote", "add", "origin", &origin_url])
            || !git(&repo.0, &["push", "-u", "origin", "main"])
        {
            return;
        }
        crate::git_settings::allow_for_test(&repo.0);
        git_create_branch_for(&repo.0, "feature").unwrap();
        if !git(&repo.0, &["push", "-u", "origin", "feature"])
            || git_checkout_for(&repo.0, "main", None).is_err()
            || !git(&repo.0, &["branch", "-D", "feature"])
        {
            return;
        }
        let listed = git_branches_for(&repo.0);
        assert_eq!(listed.current.as_deref(), Some("main"));
        let remote = listed
            .branches
            .iter()
            .find(|branch| branch.name == "feature")
            .unwrap();
        assert_eq!(remote.remote.as_deref(), Some("origin"));
        assert!(!listed
            .branches
            .iter()
            .any(|branch| branch.name == "main" && branch.remote.is_some()));
        assert_eq!(
            git_checkout_for(&repo.0, "feature", Some("origin")).unwrap(),
            "feature"
        );
        assert_eq!(git_head_branch(&repo.0).as_deref(), Some("feature"));
    }
}
