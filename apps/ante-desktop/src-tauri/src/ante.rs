//! Each Ante keeps its files in the app's data folder, never in a repo: it
//! works in repos with full file access, so a soul kept there could be
//! rewritten outside the app's controlled CLI or by a pull request.
//!
//! ```text
//! <app data>/antes/
//! ├── index.json            from when each project had its own Ante:
//! │                         folder id → the project keys it answered for
//! └── <ante id>/
//!     ├── SOUL.md           who it is; edited by the user or at their request
//!     ├── MEMORY.md         what it has learned; loads into every turn
//!     ├── habits.json       what it does on its own, on a schedule
//!     └── memory/           topic notes read on demand, and archive.md
//! ```
//!
//! An Ante is not tied to a project, so its folder is named by its own id. One
//! that was a project's Ante passes that project along until its old folder
//! has moved under its id.
//!
//! Signed files. The soul, habits, memory and topic notes are what a later
//! habit run (full-access) loads, and a phone turn at `auto` can edit files
//! anywhere. So each Ante folder carries `.manifest.json`: the SHA-256 of every
//! tracked file (SOUL.md, MEMORY.md, habits.json, memory/*.md) under an HMAC
//! keyed from the keychain. `save` (the app's own write) updates the manifest
//! and keeps the last signed copy as `<file>.signed`. A file changed any other
//! way no longer matches: `verify` reports it, a habit run is refused, a
//! desktop turn does not load the soul, and the owner reviews a diff on the
//! desktop and accepts (re-signs) or reverts (restores the `.signed` copy).
//! Nothing is signed at launch: an Ante folder without a valid manifest, such
//! as one copied from the old app or written before manifests existed, stays
//! for the owner to review once and Accept.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

/// Where Antes lived before they had their name; moved on first use.
const LEGACY_DIR: &str = "agents";
const INDEX_FILE: &str = "index.json";
const SOUL_FILE: &str = "SOUL.md";
const MEMORY_FILE: &str = "MEMORY.md";
const MEMORY_DIR: &str = "memory";
const HABITS_FILE: &str = "habits.json";
/// The Ante's pixel identity (look); see packages/ante-identity.
const IDENTITY_FILE: &str = "identity.json";
/// Larger than anything that would load: the soul and memory both have far
/// smaller prompt budgets, this only stops a runaway write.
const FILE_MAX: usize = 256 * 1024;
pub const CONFLICT: &str = "conflict";
const MANIFEST_FILE: &str = ".manifest.json";
const MANIFEST_VERSION: u32 = 1;
/// A tracked file's last signed copy sits beside it with this extension appended.
const SIGNED_EXT: &str = "signed";
/// A file added outside the app is set aside under this extension on Revert.
const REJECTED_EXT: &str = "rejected";

/// Serializes index updates, so two Antes opening at once cannot both read
/// the old index and drop each other's entry.
static INDEX_LOCK: Mutex<()> = Mutex::new(());

/// All windows share this store. Keep initialization and hash-checked writes
/// serialized so only one caller can save over a version of a file.
static FILES_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Default, Serialize, Deserialize)]
struct AgentIndex {
    #[serde(default)]
    agents: Vec<AgentEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AgentEntry {
    id: String,
    /// Project keys (normalized paths) its project's Ante answered for.
    projects: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFile {
    /// Absent when the file does not exist yet.
    pub text: Option<String>,
    /// Hash of the text, or of "" for a missing file.
    pub hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFiles {
    pub id: String,
    pub dir: String,
    /// Absent until the app seeds it; the seed needs the user's old settings.
    pub soul: Option<String>,
    pub soul_hash: String,
    pub memory: String,
    pub memory_hash: String,
    pub memory_path: String,
    /// Topic notes under memory/, by name without `.md`; not the archive.
    pub topics: Vec<String>,
}

/// The files the app reads and writes for an agent, relative to its folder:
/// SOUL.md, MEMORY.md, habits.json, identity.json, or one `memory/<name>.md`. Nothing nested, nothing
/// hidden, so a path from the agent's CLI can never leave the folder.
fn resolve_file(dir: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative == SOUL_FILE
        || relative == MEMORY_FILE
        || relative == HABITS_FILE
        || relative == IDENTITY_FILE
    {
        return Ok(dir.join(relative));
    }
    let name = relative
        .strip_prefix("memory/")
        .and_then(|rest| rest.strip_suffix(".md"))
        .ok_or_else(|| format!("Not an agent file: {relative}"))?;
    let valid = !name.is_empty()
        && name.len() <= 80
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '-' | '_'));
    if !valid {
        return Err(format!("Not an agent file: {relative}"));
    }
    Ok(dir.join(MEMORY_DIR).join(format!("{name}.md")))
}

fn topics(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.join(MEMORY_DIR))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_file())
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let topic = name.strip_suffix(".md")?.to_string();
                    (topic != "archive" && !topic.starts_with('.')).then_some(topic)
                })
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn antes_root(app: &AppHandle) -> Result<PathBuf, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let root = crate::desktop_storage::agents(&data);
    let legacy = data.join(LEGACY_DIR);
    if !root.exists() && legacy.join(INDEX_FILE).is_file() {
        let _ = std::fs::rename(&legacy, &root);
    }
    Ok(root)
}

pub fn content_hash(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Write beside the target and rename over it, so a crash mid-write leaves
/// the old file whole. Owner-only, since memory can hold personal details.
fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;

    let temp = path.with_extension("md.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temp)
        .map_err(|e| format!("{}: {e}", temp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A temporary file left by an older version may have wider permissions.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("{}: {e}", temp.display()))?;
    }
    file.write_all(text.as_bytes())
        .map_err(|e| format!("{}: {e}", temp.display()))?;
    drop(file);
    std::fs::rename(&temp, path).map_err(|e| format!("{}: {e}", path.display()))
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn read_index(root: &Path) -> AgentIndex {
    std::fs::read_to_string(root.join(INDEX_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The Ante's folder, created with an empty memory on first use. An Ante that
/// was a project's own takes over that project's folder the first time.
fn agent_dir(root: &Path, ante: &str, legacy_project: Option<&str>) -> Result<PathBuf, String> {
    if !valid_id(ante) {
        return Err("Not an Ante agent id".into());
    }
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let dir = root.join(ante);
    let fresh = !dir.exists();
    if let Some(project) = legacy_project.filter(|project| !project.trim().is_empty()) {
        adopt_legacy_folder(root, &dir, project)?;
    }
    std::fs::create_dir_all(dir.join(MEMORY_DIR)).map_err(|e| format!("{}: {e}", dir.display()))?;
    let memory = dir.join(MEMORY_FILE);
    if !memory.exists() {
        write_atomic(&memory, "")?;
    }
    // A new Ante starts with a manifest: nothing it holds is unsigned.
    if fresh && !dir.join(MANIFEST_FILE).exists() {
        sign_all(root, &dir)?;
    }
    Ok(dir)
}

/// Moves the folder the project's Ante had to `dir`, once, and drops it from
/// the index so no other Ante can take it too.
fn adopt_legacy_folder(root: &Path, dir: &Path, project: &str) -> Result<(), String> {
    let _guard = INDEX_LOCK.lock().map_err(|e| e.to_string())?;
    let mut index = read_index(root);
    let Some(position) = index
        .agents
        .iter()
        .position(|entry| valid_id(&entry.id) && entry.projects.iter().any(|key| key == project))
    else {
        return Ok(());
    };
    let entry = index.agents.remove(position);
    let legacy = root.join(&entry.id);
    if !dir.exists() && legacy.is_dir() && legacy != dir {
        std::fs::rename(&legacy, dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(&index).map_err(|e| e.to_string())?;
    let path = root.join(INDEX_FILE);
    let temp = root.join("index.json.tmp");
    std::fs::write(&temp, text).map_err(|e| format!("{}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("{}: {e}", path.display()))
}

fn load(root: &Path, ante: &str, legacy_project: Option<&str>) -> Result<AgentFiles, String> {
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, ante, legacy_project)?;
    let soul = read_optional(&dir.join(SOUL_FILE))?;
    let memory_path = dir.join(MEMORY_FILE);
    let memory = read_optional(&memory_path)?.unwrap_or_default();
    Ok(AgentFiles {
        id: ante.to_string(),
        soul_hash: content_hash(soul.as_deref().unwrap_or("")),
        soul,
        memory_hash: content_hash(&memory),
        memory,
        memory_path: memory_path.to_string_lossy().into_owned(),
        topics: topics(&dir),
        dir: dir.to_string_lossy().into_owned(),
    })
}

fn read(
    root: &Path,
    ante: &str,
    legacy_project: Option<&str>,
    relative: &str,
) -> Result<AgentFile, String> {
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, ante, legacy_project)?;
    let text = read_optional(&resolve_file(&dir, relative)?)?;
    Ok(AgentFile {
        hash: content_hash(text.as_deref().unwrap_or("")),
        text,
    })
}

/// Saves only over the text the editor opened, so the user never overwrites
/// what the agent wrote while they were typing. No hash means overwrite.
fn save(
    root: &Path,
    ante: &str,
    legacy_project: Option<&str>,
    relative: &str,
    text: &str,
    expected_hash: Option<&str>,
) -> Result<String, String> {
    if text.len() > FILE_MAX {
        return Err(format!("{relative} is too large"));
    }
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, ante, legacy_project)?;
    let path = resolve_file(&dir, relative)?;
    if let Some(expected) = expected_hash {
        let current = read_optional(&path)?.unwrap_or_default();
        if content_hash(&current) != expected {
            return Err(CONFLICT.into());
        }
    }
    // The manifest as it stands, and whether this file matched it before the write: the app
    // never signs over a file that was changed outside it, nor under a manifest that fails.
    let key = signing_key(root);
    let signed_before = tracked(relative).then(|| read_manifest(&dir, &key)).flatten().and_then(|files| {
        let now = std::fs::read(&path).ok().map(|bytes| hash_bytes(&bytes));
        (files.get(relative) == now.as_ref()).then_some(files)
    });
    write_atomic(&path, text)?;
    if let Some(mut files) = signed_before {
        files.insert(relative.to_owned(), hash_bytes(text.as_bytes()));
        // A failed signature leaves the file unsigned, which the next check reports.
        let _ = write_atomic(&signed_copy(&path), text);
        let _ = write_manifest(&dir, &key, &files);
    }
    Ok(content_hash(text))
}

// ---------------------------------------------------------------------------
// Signed files

fn hash_bytes(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The files that are signed: the soul, habits, memory and topic notes.
fn tracked(relative: &str) -> bool {
    relative == SOUL_FILE
        || relative == MEMORY_FILE
        || relative == HABITS_FILE
        || (relative.starts_with("memory/") && relative.ends_with(".md"))
}

/// The key that signs the manifests: a keychain key of its own (not the
/// approvals key), 32 bytes, fetched once per run.
fn signing_key(root: &Path) -> Vec<u8> {
    static CACHE: Mutex<Vec<(PathBuf, Vec<u8>)>> = Mutex::new(Vec::new());
    if cfg!(test) {
        return crate::integrity::keychain_key("ante-files");
    }
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, key)) = cache.iter().find(|(path, _)| path == root) {
        return key.clone();
    }
    let key = crate::integrity::keychain_key(&signing_account(root));
    cache.push((root.to_path_buf(), key.clone()));
    key
}

fn signing_account(root: &Path) -> String {
    format!("ante-files:{}", root.display())
}

/// The signing key's keychain account for the data folder `data` (keychain_rename carries it).
pub(crate) fn signing_account_in(data: &Path) -> String {
    signing_account(&crate::desktop_storage::agents(&data))
}

fn signed_copy(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{SIGNED_EXT}"));
    path.with_file_name(name)
}

/// Every tracked file now on disk, by relative path, with the hash of its bytes.
fn tracked_files(dir: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for name in [SOUL_FILE, MEMORY_FILE, HABITS_FILE] {
        if let Ok(bytes) = std::fs::read(dir.join(name)) {
            out.insert(name.to_owned(), hash_bytes(&bytes));
        }
    }
    if let Ok(entries) = std::fs::read_dir(dir.join(MEMORY_DIR)) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".md") && entry.path().is_file() {
                if let Ok(bytes) = std::fs::read(entry.path()) {
                    out.insert(format!("{MEMORY_DIR}/{name}"), hash_bytes(&bytes));
                }
            }
        }
    }
    out
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    v: u32,
    files: BTreeMap<String, String>,
    mac: String,
}

fn manifest_mac(key: &[u8], files: &BTreeMap<String, String>) -> String {
    let body = serde_json::to_vec(&(MANIFEST_VERSION, files)).unwrap_or_default();
    crate::integrity::hex(&crate::integrity::hmac_sha256(key, &body))
}

/// The signed hashes, or none when the manifest is missing, malformed or its MAC does not match.
fn read_manifest(dir: &Path, key: &[u8]) -> Option<BTreeMap<String, String>> {
    let text = std::fs::read_to_string(dir.join(MANIFEST_FILE)).ok()?;
    let manifest: Manifest = serde_json::from_str(&text).ok()?;
    (manifest.v == MANIFEST_VERSION
        && crate::integrity::constant_time_eq(manifest.mac.as_bytes(), manifest_mac(key, &manifest.files).as_bytes()))
    .then_some(manifest.files)
}

fn write_manifest(dir: &Path, key: &[u8], files: &BTreeMap<String, String>) -> Result<(), String> {
    let manifest = Manifest { v: MANIFEST_VERSION, mac: manifest_mac(key, files), files: files.clone() };
    let text = serde_json::to_string(&manifest).map_err(|e| e.to_string())?;
    write_atomic(&dir.join(MANIFEST_FILE), &text)
}

/// Signs what is on disk now: the manifest, and a `.signed` copy of every tracked file
/// (copies of files that are gone are dropped).
fn sign_all(root: &Path, dir: &Path) -> Result<(), String> {
    sign_these(root, dir, tracked_files(dir))
}

/// Signs `files` by the hashes given, whatever has been written to them since.
fn sign_these(root: &Path, dir: &Path, files: BTreeMap<String, String>) -> Result<(), String> {
    for (relative, hash) in &files {
        let path = dir.join(relative);
        // Changed since: the next check finds it, and there is no copy to go back to.
        if let Some(bytes) = std::fs::read(&path).ok().filter(|bytes| hash_bytes(bytes) == *hash) {
            let copy = signed_copy(&path);
            let temp = copy.with_extension("signed.tmp");
            std::fs::write(&temp, bytes).map_err(|e| format!("{}: {e}", temp.display()))?;
            std::fs::rename(&temp, &copy).map_err(|e| format!("{}: {e}", copy.display()))?;
        }
    }
    for folder in [dir.to_path_buf(), dir.join(MEMORY_DIR)] {
        if let Ok(entries) = std::fs::read_dir(&folder) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some(SIGNED_EXT) {
                    continue;
                }
                let original = path.with_extension("");
                let relative = original.strip_prefix(dir).map(|r| r.to_string_lossy().replace('\\', "/"));
                if relative.map(|r| !files.contains_key(&r)).unwrap_or(true) {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
    write_manifest(dir, &signing_key(root), &files)
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub file: String,
    /// `modified`, `added`, `removed`, or `unsigned` (the manifest is missing or fails its check).
    pub kind: &'static str,
    /// What is on disk now; absent when removed.
    pub current: Option<String>,
    /// The last signed text, when its `.signed` copy still matches the manifest.
    pub signed: Option<String>,
    /// Revert can restore it (a signed copy exists) or set it aside (a file that was added).
    pub revertible: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub ok: bool,
    /// `valid`, or `missing` / `invalid` (no trusted state: only Accept can follow).
    pub manifest: &'static str,
    pub changes: Vec<Change>,
    /// Every file now on disk with the hash of its bytes. Accept gives it back, and signs only that.
    pub seen: BTreeMap<String, String>,
}

fn lossy(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let mut text = String::from_utf8_lossy(&bytes[..bytes.len().min(FILE_MAX)]).into_owned();
    if bytes.len() > FILE_MAX {
        text.push_str(&format!("\n(Only the first {} KB of {} KB are shown. The rest is signed too.)", FILE_MAX / 1024, bytes.len().div_ceil(1024)));
    }
    Some(text)
}

fn verify_in(root: &Path, ante: &str) -> Result<Report, String> {
    if !valid_id(ante) {
        return Err("Not an Ante agent id".into());
    }
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = root.join(ante);
    let now = tracked_files(&dir);
    let key = signing_key(root);
    let manifest_present = dir.join(MANIFEST_FILE).exists();
    let Some(signed) = read_manifest(&dir, &key) else {
        // No trusted state. Nothing to protect when there are no files at all.
        let changes: Vec<Change> = now
            .keys()
            .map(|file| Change {
                file: file.clone(),
                kind: "unsigned",
                current: lossy(&dir.join(file)),
                signed: None,
                revertible: false,
            })
            .collect();
        return Ok(Report {
            ok: changes.is_empty(),
            manifest: if manifest_present { "invalid" } else { "missing" },
            changes,
            seen: now,
        });
    };
    let mut changes = Vec::new();
    let backup = |file: &str| -> Option<String> {
        let copy = signed_copy(&dir.join(file));
        let bytes = std::fs::read(copy).ok()?;
        (signed.get(file) == Some(&hash_bytes(&bytes))).then(|| String::from_utf8_lossy(&bytes).into_owned())
    };
    for (file, hash) in &signed {
        match now.get(file) {
            Some(current) if current == hash => {}
            Some(_) => {
                let before = backup(file);
                changes.push(Change {
                    file: file.clone(),
                    kind: "modified",
                    current: lossy(&dir.join(file)),
                    revertible: before.is_some(),
                    signed: before,
                });
            }
            None => {
                let before = backup(file);
                changes.push(Change {
                    file: file.clone(),
                    kind: "removed",
                    current: None,
                    revertible: before.is_some(),
                    signed: before,
                });
            }
        }
    }
    for file in now.keys().filter(|file| !signed.contains_key(*file)) {
        changes.push(Change {
            file: file.clone(),
            kind: "added",
            current: lossy(&dir.join(file)),
            signed: None,
            revertible: true,
        });
    }
    Ok(Report { ok: changes.is_empty(), manifest: "valid", changes, seen: now })
}

/// The owner's decision on files that changed outside the app: `accept` signs what was shown
/// (`seen`), and nothing when a file differs from it by now; `revert` puts the last signed copies back and sets added files aside. Revert changes
/// nothing unless every change can be reverted.
fn review_in(root: &Path, ante: &str, decision: &str, seen: Option<&BTreeMap<String, String>>) -> Result<Report, String> {
    let report = verify_in(root, ante)?;
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = root.join(ante);
    match decision {
        "accept" => {
            let now = tracked_files(&dir);
            if seen != Some(&now) {
                return Err("These files changed while you were reading. Look at them again.".into());
            }
            sign_these(root, &dir, now)?
        }
        "revert" => {
            if report.manifest != "valid" || report.changes.iter().any(|change| !change.revertible) {
                return Err("This cannot be reverted: there is no signed copy of every changed file. Accept the files or fix them by hand.".into());
            }
            for change in &report.changes {
                let path = dir.join(&change.file);
                match (change.kind, &change.signed) {
                    ("added", _) => {
                        let mut name = path.file_name().unwrap_or_default().to_os_string();
                        name.push(format!(".{REJECTED_EXT}"));
                        std::fs::rename(&path, path.with_file_name(name))
                            .map_err(|e| format!("{}: {e}", path.display()))?;
                    }
                    (_, Some(text)) => {
                        if let Some(parent) = path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        write_atomic(&path, text)?;
                    }
                    _ => return Err("This cannot be reverted".into()),
                }
            }
        }
        _ => return Err("Unknown decision".into()),
    }
    drop(_guard);
    verify_in(root, ante)
}

#[tauri::command]
pub async fn ante_verify(app: AppHandle, ante: String) -> Result<Report, String> {
    let root = antes_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || verify_in(&root, &ante))
        .await
        .map_err(|e| e.to_string())?
}

/// `decision`: "accept" or "revert". Desktop windows only (the phone has no route to this).
#[tauri::command]
pub async fn ante_review(app: AppHandle, ante: String, decision: String, seen: Option<BTreeMap<String, String>>) -> Result<Report, String> {
    let root = antes_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || review_in(&root, &ante, &decision, seen.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ante_load(
    app: AppHandle,
    ante: String,
    legacy_project: Option<String>,
) -> Result<AgentFiles, String> {
    let root = antes_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || load(&root, &ante, legacy_project.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// An Ante's saved identity.json, read without side effects: no folder is
/// created, no legacy folder adopted, no index rewritten and nothing signed.
/// A name lookup or an avatar can run on any path, before files are reviewed,
/// so this must never change the agent's folder. `None` when there is none.
fn peek_identity(root: &Path, ante: &str) -> Result<Option<String>, String> {
    if !valid_id(ante) {
        return Err("Not an Ante agent id".into());
    }
    let dir = root.join(ante);
    // A folder that is not a real directory (absent, a file, a link) holds no identity.
    if !std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
        return Ok(None);
    }
    let path = dir.join(IDENTITY_FILE);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && (meta.len() as usize) <= FILE_MAX => read_optional(&path),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// Reads identity.json with no side effects (see `peek_identity`). Uses the
/// Antes folder as it stands: it does not move a legacy folder into place.
#[tauri::command]
pub async fn ante_peek_identity(app: AppHandle, ante: String) -> Result<Option<String>, String> {
    let root = crate::desktop_storage::agents(&app.path().app_data_dir().map_err(|e| e.to_string())?);
    tauri::async_runtime::spawn_blocking(move || peek_identity(&root, &ante))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ante_read(
    app: AppHandle,
    ante: String,
    legacy_project: Option<String>,
    path: String,
) -> Result<AgentFile, String> {
    let root = antes_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        read(&root, &ante, legacy_project.as_deref(), &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ante_save(
    app: AppHandle,
    ante: String,
    legacy_project: Option<String>,
    path: String,
    text: String,
    expected_hash: Option<String>,
) -> Result<String, String> {
    let root = antes_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        save(
            &root,
            &ante,
            legacy_project.as_deref(),
            &path,
            &text,
            expected_hash.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {

    #[test]
    fn peeking_an_identity_never_touches_the_folder() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        // A legacy project folder in the index, unadopted, with no manifest.
        std::fs::create_dir_all(root.join("legacy")).unwrap();
        std::fs::write(root.join("legacy").join(SOUL_FILE), "soul").unwrap();
        let index = r#"{"agents":[{"id":"legacy","projects":["/p"]}]}"#;
        std::fs::write(root.join(INDEX_FILE), index).unwrap();
        assert_eq!(peek_identity(root, "fresh").unwrap(), None);
        assert!(!root.join("fresh").exists());
        assert_eq!(std::fs::read_to_string(root.join(INDEX_FILE)).unwrap(), index);
        assert!(!root.join("legacy").join(MANIFEST_FILE).exists());
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a").join(IDENTITY_FILE), "{\"v\":1}").unwrap();
        assert_eq!(peek_identity(root, "a").unwrap().as_deref(), Some("{\"v\":1}"));
        assert!(!root.join("a").join(MEMORY_FILE).exists());
        assert!(!root.join("a").join(MANIFEST_FILE).exists());
        assert!(peek_identity(root, "../a").is_err());
    }
    use super::*;

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("ante-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn creates_one_folder_per_ante_with_empty_memory() {
        let root = temp_root();
        let first = load(&root, "ante-a", None).unwrap();
        let again = load(&root, "ante-a", None).unwrap();
        let other = load(&root, "ante-b", None).unwrap();
        assert_eq!(first.id, "ante-a");
        assert_eq!(first.dir, again.dir);
        assert_ne!(first.dir, other.dir);
        assert_eq!(first.soul, None);
        assert_eq!(first.memory, "");
        assert!(Path::new(&first.dir).join("memory").is_dir());
        assert!(load(&root, "../x", None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn takes_over_the_folder_its_project_had_once() {
        let root = temp_root();
        let old = root.join("old-id");
        std::fs::create_dir_all(old.join("memory")).unwrap();
        std::fs::write(old.join(MEMORY_FILE), "- kept").unwrap();
        std::fs::write(
            root.join(INDEX_FILE),
            r#"{"agents":[{"id":"old-id","projects":["/code/app"]}]}"#,
        )
        .unwrap();
        let adopted = load(&root, "ante-a", Some("/code/app")).unwrap();
        assert_eq!(adopted.memory, "- kept");
        assert!(!old.exists());
        // Another Ante naming the same project starts fresh.
        let other = load(&root, "ante-b", Some("/code/app")).unwrap();
        assert_eq!(other.memory, "");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_to_overwrite_a_changed_file() {
        let root = temp_root();
        let files = load(&root, "m", None).unwrap();
        let hash = save(
            &root,
            "m",
            None,
            MEMORY_FILE,
            "- a",
            Some(&files.memory_hash),
        )
        .unwrap();
        assert_eq!(
            save(
                &root,
                "m",
                None,
                MEMORY_FILE,
                "- b",
                Some(&files.memory_hash)
            ),
            Err(CONFLICT.into())
        );
        save(&root, "m", None, MEMORY_FILE, "- c", Some(&hash)).unwrap();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        let loaded = load(&root, "m", None).unwrap();
        assert_eq!(loaded.memory, "- c");
        assert_eq!(loaded.soul.as_deref(), Some("soul"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn writes_private_files_even_with_a_leftover_public_temp_file() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_root();
        let path = root.join(MEMORY_FILE);
        write_atomic(&path, "private memory").unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let temp = path.with_extension("md.tmp");
        std::fs::write(&temp, "leftover").unwrap();
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_atomic(&path, "new private memory").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "new private memory"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!temp.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_habit_claims_only_save_over_a_version_once() {
        use std::sync::{Arc, Barrier};

        let root = temp_root();
        let hash = save(&root, "m", None, HABITS_FILE, "[]", None).unwrap();
        let barrier = Arc::new(Barrier::new(8));
        let claims: Vec<_> = (0..8)
            .map(|index| {
                let root = root.clone();
                let hash = hash.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let text = format!("[{{\"claimedBy\":{index}}}]");
                    barrier.wait();
                    let result = save(&root, "m", None, HABITS_FILE, &text, Some(&hash));
                    (text, result)
                })
            })
            .collect();
        let results: Vec<_> = claims
            .into_iter()
            .map(|claim| claim.join().unwrap())
            .collect();
        let winners: Vec<_> = results
            .iter()
            .filter(|(_, result)| result.is_ok())
            .collect();
        assert_eq!(winners.len(), 1);
        for (_, result) in results.iter().filter(|(_, result)| result.is_err()) {
            assert_eq!(result.as_ref().unwrap_err(), CONFLICT);
        }
        let saved = read(&root, "m", None, HABITS_FILE).unwrap();
        assert_eq!(saved.text.as_ref(), Some(&winners[0].0));
        assert_eq!(saved.hash, content_hash(&winners[0].0));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_and_writes_topics_inside_the_folder_only() {
        let root = temp_root();
        save(&root, "m", None, "memory/releases.md", "# Releases", None).unwrap();
        save(&root, "m", None, "memory/archive.md", "- old", None).unwrap();
        let loaded = load(&root, "m", None).unwrap();
        assert_eq!(loaded.topics, vec!["releases".to_string()]);
        let topic = read(&root, "m", None, "memory/releases.md").unwrap();
        assert_eq!(topic.text.as_deref(), Some("# Releases"));
        assert_eq!(read(&root, "m", None, "memory/none.md").unwrap().text, None);
        save(&root, "m", None, "habits.json", "[]", None).unwrap();
        for path in [
            "../x.md",
            "memory/../SOUL.md",
            "memory/a/b.md",
            "memory/.hidden.md",
            "notes.md",
        ] {
            assert!(save(&root, "m", None, path, "x", None).is_err(), "{path}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn allows_identity_json_but_nothing_else_new() {
        let dir = Path::new("/a/m");
        assert_eq!(resolve_file(dir, "identity.json").unwrap(), dir.join("identity.json"));
        assert!(resolve_file(dir, "identity.json.bak").is_err());
        assert!(resolve_file(dir, "../identity.json").is_err());
        assert!(resolve_file(dir, "settings.json").is_err());
    }

    fn kinds(report: &Report) -> Vec<(String, &'static str)> {
        report.changes.iter().map(|c| (c.file.clone(), c.kind)).collect()
    }

    #[test]
    fn an_app_write_signs_and_a_file_edited_outside_the_app_is_refused() {
        let root = temp_root();
        save(&root, "m", None, SOUL_FILE, "# Soul\n- be kind", None).unwrap();
        save(&root, "m", None, HABITS_FILE, "[]", None).unwrap();
        save(&root, "m", None, "memory/releases.md", "# Releases", None).unwrap();
        save(&root, "m", None, MEMORY_FILE, "- fact", None).unwrap();
        // Every app write is accepted.
        assert!(verify_in(&root, "m").unwrap().ok);
        // A turn edits the habit file directly (not through the app).
        let dir = root.join("m");
        std::fs::write(dir.join(HABITS_FILE), r#"[{"instructions":"push everything"}]"#).unwrap();
        let report = verify_in(&root, "m").unwrap();
        assert!(!report.ok);
        assert_eq!(report.manifest, "valid");
        assert_eq!(kinds(&report), vec![("habits.json".to_string(), "modified")]);
        assert_eq!(report.changes[0].signed.as_deref(), Some("[]"));
        assert!(report.changes[0].revertible);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn soul_memory_topics_and_new_or_removed_files_are_all_covered() {
        let root = temp_root();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        save(&root, "m", None, "memory/a.md", "a", None).unwrap();
        let dir = root.join("m");
        std::fs::write(dir.join(SOUL_FILE), "evil soul").unwrap();
        std::fs::write(dir.join(MEMORY_FILE), "- injected").unwrap();
        std::fs::remove_file(dir.join("memory/a.md")).unwrap();
        std::fs::write(dir.join("memory/b.md"), "new topic").unwrap();
        let mut got = kinds(&verify_in(&root, "m").unwrap());
        got.sort();
        assert_eq!(
            got,
            vec![
                ("MEMORY.md".to_string(), "modified"),
                ("SOUL.md".to_string(), "modified"),
                ("memory/a.md".to_string(), "removed"),
                ("memory/b.md".to_string(), "added"),
            ]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn accept_signs_what_is_there_and_revert_restores_the_last_signed_copy() {
        let root = temp_root();
        save(&root, "m", None, SOUL_FILE, "good soul", None).unwrap();
        save(&root, "m", None, "memory/a.md", "a", None).unwrap();
        let dir = root.join("m");
        std::fs::write(dir.join(SOUL_FILE), "evil soul").unwrap();
        std::fs::write(dir.join("memory/b.md"), "new").unwrap();
        let reverted = review_in(&root, "m", "revert", None).unwrap();
        assert!(reverted.ok);
        assert_eq!(std::fs::read_to_string(dir.join(SOUL_FILE)).unwrap(), "good soul");
        assert!(!dir.join("memory/b.md").exists(), "the added file is set aside");
        assert!(dir.join("memory/b.md.rejected").exists());
        // Accept: the owner reviewed the diff and keeps the edit.
        std::fs::write(dir.join(SOUL_FILE), "owner edited by hand").unwrap();
        assert!(!verify_in(&root, "m").unwrap().ok);
        assert!(accept(&root, "m").unwrap().ok);
        assert_eq!(std::fs::read_to_string(dir.join(SOUL_FILE)).unwrap(), "owner edited by hand");
        assert!(review_in(&root, "m", "bogus", None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Accepts what a check just showed, as the dialog does.
    fn accept(root: &Path, ante: &str) -> Result<Report, String> {
        let seen = verify_in(root, ante)?.seen;
        review_in(root, ante, "accept", Some(&seen))
    }

    #[test]
    fn accept_signs_only_what_was_shown() {
        let root = temp_root();
        save(&root, "m", None, HABITS_FILE, "[]", None).unwrap();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        let dir = root.join("m");
        std::fs::write(dir.join(HABITS_FILE), "[a]").unwrap();
        let shown = verify_in(&root, "m").unwrap().seen;
        // The same length, another file, one more file, one less: none of it was shown.
        let undo: [(&str, Option<&str>, Option<&str>); 4] =
            [(HABITS_FILE, Some("[b]"), Some("[a]")), (SOUL_FILE, Some("evil"), Some("soul")), ("memory/x.md", Some("x"), None), (SOUL_FILE, None, Some("soul"))];
        for (file, then, before) in undo {
            let put = |text: Option<&str>| {
                std::fs::create_dir_all(dir.join(MEMORY_DIR)).unwrap();
                match text {
                    Some(text) => std::fs::write(dir.join(file), text).unwrap(),
                    None => std::fs::remove_file(dir.join(file)).unwrap(),
                }
            };
            put(then);
            assert!(review_in(&root, "m", "accept", Some(&shown)).unwrap_err().contains("changed while"), "{file} {then:?}");
            assert!(!verify_in(&root, "m").unwrap().ok, "nothing was signed");
            put(before);
        }
        assert!(review_in(&root, "m", "accept", None).is_err(), "nothing was shown");
        assert!(review_in(&root, "m", "accept", Some(&shown)).unwrap().ok);
        // Written between the check and the copy: signed is what was given.
        std::fs::write(dir.join(HABITS_FILE), "[c]").unwrap();
        sign_these(&root, &dir, shown).unwrap();
        assert!(!verify_in(&root, "m").unwrap().ok);
        assert_eq!(std::fs::read_to_string(signed_copy(&dir.join(HABITS_FILE))).unwrap(), "[a]", "what a revert brings back");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_long_file_says_that_it_is_not_shown_whole() {
        let root = temp_root();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        std::fs::write(root.join("m").join(SOUL_FILE), "x".repeat(FILE_MAX + 1)).unwrap();
        let shown = verify_in(&root, "m").unwrap().changes[0].current.clone().unwrap();
        assert!(shown.ends_with("The rest is signed too.)"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_app_never_signs_over_a_file_changed_outside_it() {
        let root = temp_root();
        save(&root, "m", None, HABITS_FILE, "[]", None).unwrap();
        let dir = root.join("m");
        std::fs::write(dir.join(HABITS_FILE), "[tampered]").unwrap();
        // The scheduler (or the habit panel) writes the file back: that must not launder the edit.
        save(&root, "m", None, HABITS_FILE, "[tampered, then rewritten by the app]", None).unwrap();
        let report = verify_in(&root, "m").unwrap();
        assert!(!report.ok);
        assert_eq!(kinds(&report), vec![("habits.json".to_string(), "modified")]);
        // And a file saved under a manifest that fails is left unsigned too.
        std::fs::remove_file(dir.join(MANIFEST_FILE)).unwrap();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        let report = verify_in(&root, "m").unwrap();
        assert_eq!(report.manifest, "missing");
        assert!(!report.ok);
        assert!(report.changes.iter().all(|c| c.kind == "unsigned" && !c.revertible));
        assert!(review_in(&root, "m", "revert", None).is_err());
        assert!(accept(&root, "m").unwrap().ok);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_forged_or_edited_manifest_fails_its_check() {
        let root = temp_root();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        let dir = root.join("m");
        // Rewrite the soul and the manifest's hash to match: the MAC no longer holds.
        std::fs::write(dir.join(SOUL_FILE), "evil").unwrap();
        let text = std::fs::read_to_string(dir.join(MANIFEST_FILE)).unwrap();
        let mut manifest: Manifest = serde_json::from_str(&text).unwrap();
        manifest.files.insert(SOUL_FILE.into(), hash_bytes(b"evil"));
        std::fs::write(dir.join(MANIFEST_FILE), serde_json::to_string(&manifest).unwrap()).unwrap();
        let report = verify_in(&root, "m").unwrap();
        assert!(!report.ok);
        assert_eq!(report.manifest, "invalid");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_ante_with_no_manifest_and_no_signed_copies_waits_for_review() {
        let root = temp_root();
        // Written before manifests existed, or signed and then stripped of its
        // manifest and every `.signed` copy: the two cannot be told apart.
        let dir = root.join("old");
        std::fs::create_dir_all(dir.join("memory")).unwrap();
        std::fs::write(dir.join(SOUL_FILE), "soul").unwrap();
        std::fs::write(dir.join(HABITS_FILE), "[evil]").unwrap();
        std::fs::write(dir.join("memory/t.md"), "t").unwrap();
        let report = verify_in(&root, "old").unwrap();
        assert!(!report.ok);
        assert_eq!(report.manifest, "missing");
        // Only the owner's Accept signs it.
        assert!(accept(&root, "old").unwrap().ok);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_new_ante_starts_signed_and_other_files_are_not_tracked() {
        let root = temp_root();
        load(&root, "fresh", None).unwrap();
        assert!(verify_in(&root, "fresh").unwrap().ok);
        // identity.json is not a tracked file; a missing Ante has nothing to protect.
        std::fs::write(root.join("fresh").join(IDENTITY_FILE), "{}").unwrap();
        assert!(verify_in(&root, "fresh").unwrap().ok);
        assert!(verify_in(&root, "nobody").unwrap().ok);
        assert!(verify_in(&root, "../x").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
