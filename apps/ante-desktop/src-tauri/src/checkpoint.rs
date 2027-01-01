#[cfg(test)]
use std::collections::HashMap;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

#[cfg(test)]
use crate::fs::GitDiffStats;
use crate::nofollow::{find_below, settle, Found};
use crate::fs::{
    expand_home, git_checked, git_diff_files_for, name_settings, path_to_js, resolve_repo_path, with, GitChangedFile,
    GitDiffIndex, MAX_TEXT_FILE_BYTES,
};

const MAX_SNAPSHOT_FILES: usize = 500;

mod turn;

#[derive(Clone)]
pub struct CheckpointStore {
    root: PathBuf,
    gate: Arc<Mutex<()>>,
}

impl CheckpointStore {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            gate: Arc::new(Mutex::new(())),
        }
    }

    fn exclusive<T>(
        &self,
        operation: impl FnOnce(&Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = self
            .gate
            .lock()
            .map_err(|_| "Checkpoint store lock poisoned".to_string())?;
        operation(self)
    }

    fn session_dir(&self, session_id: &str) -> PathBuf {
        self.root.join(session_id)
    }

    fn ensure(&self, session_id: &str, cwd: &str) -> Result<(), String> {
        let root = project_root(cwd)?;
        let dir = self.session_dir(session_id);
        if let Some(manifest) = read_manifest(&dir)? {
            if same_cwd(&manifest.cwd, cwd) {
                return Ok(());
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
        std::fs::create_dir_all(dir.join("files")).map_err(|e| e.to_string())?;

        let mut files = BTreeMap::new();
        let mut tracked = BTreeSet::new();
        for file in git_diff_files_for(&root).files {
            if files.len() >= MAX_SNAPSHOT_FILES {
                break;
            }
            let Ok(relative) = resolve_repo_path(&root, &file.relative) else {
                continue;
            };
            if in_head(&root, &relative) {
                tracked.insert(relative.clone());
            }
            files.insert(relative.clone(), snapshot_file(&dir, &root, &relative)?);
        }
        write_manifest(
            &dir,
            &Manifest {
                cwd: root.to_string_lossy().into_owned(),
                files,
                touched: BTreeSet::new(),
                tracked,
                prepared: BTreeSet::new(),
                after: BTreeMap::new(),
                stats: BTreeMap::new(),
                diverged: BTreeSet::new(),
                applied: BTreeMap::new(),
            },
        )
    }

    fn prepare(&self, session_id: &str, cwd: &str, paths: &[String]) -> Result<(), String> {
        if self.has_turn_review(session_id, cwd)? {
            return Ok(());
        }
        if paths.is_empty() {
            return Ok(());
        }
        let root = project_root(cwd)?;
        let dir = self.session_dir(session_id);
        let mut manifest = match read_manifest(&dir)? {
            Some(manifest) if same_cwd(&manifest.cwd, cwd) => manifest,
            _ => return Ok(()),
        };

        let mut dirty = false;
        for path in paths {
            let Ok(relative) = relative_to_root(&root, path) else {
                continue;
            };
            // Keep the original pre-edit snapshot across later edits by this
            // session. The first tool-start event owns the safe undo boundary.
            if manifest.touched.contains(&relative) && manifest.prepared.contains(&relative) {
                if !after_matches_worktree(&dir, &root, &manifest, &relative)
                    && manifest.diverged.insert(relative)
                {
                    dirty = true;
                }
                continue;
            }
            if manifest.prepared.contains(&relative) {
                continue;
            }
            if manifest.touched.contains(&relative) {
                // Upgrade a legacy or completion-only claim by dropping its
                // untrusted state and starting at this real tool boundary.
                release_path(&mut manifest, &relative);
                dirty = true;
            }
            let before = snapshot_file(&dir, &root, &relative)?;
            if manifest.files.insert(relative.clone(), before) != Some(before) {
                dirty = true;
            }
            if manifest.prepared.insert(relative.clone()) {
                dirty = true;
            }
            if in_head(&root, &relative) && manifest.tracked.insert(relative) {
                dirty = true;
            }
        }
        if dirty {
            write_manifest(&dir, &manifest)?;
        }
        Ok(())
    }

    fn capture(&self, session_id: &str, cwd: &str, paths: &[String]) -> Result<(), String> {
        if self.capture_turn_paths(session_id, cwd, paths)? {
            return Ok(());
        }
        if paths.is_empty() {
            return Ok(());
        }
        let root = project_root(cwd)?;
        let dir = self.session_dir(session_id);
        let mut manifest = match read_manifest(&dir)? {
            Some(manifest) if same_cwd(&manifest.cwd, cwd) => manifest,
            _ => return Ok(()),
        };

        let mut dirty = false;
        for path in paths {
            if manifest.touched.len() >= MAX_SNAPSHOT_FILES {
                break;
            }
            let Ok(relative) = relative_to_root(&root, path) else {
                continue;
            };
            manifest.touched.insert(relative.clone());
            let tracked_in_head = in_head(&root, &relative);
            if tracked_in_head {
                manifest.tracked.insert(relative.clone());
            }
            if !manifest.files.contains_key(&relative)
                && !root.join(&relative).exists()
                && !tracked_in_head
            {
                // A completion without a matching prepare event is retained
                // for review but is deliberately not undoable.
                manifest
                    .files
                    .insert(relative.clone(), snapshot_file(&dir, &root, &relative)?);
            }
            let after = snapshot_after_file(&dir, &root, &relative)?;
            manifest.after.insert(relative.clone(), after);
            if let Some(stats) = calculate_session_stats(&dir, &manifest, &relative) {
                manifest.stats.insert(relative, stats);
            }
            dirty = true;
        }
        if dirty {
            write_manifest(&dir, &manifest)?;
        }
        Ok(())
    }

    fn status(&self, session_id: &str, cwd: &str) -> Result<CheckpointStatus, String> {
        if let Some(status) = self.turn_status(session_id, cwd)? {
            return Ok(status);
        }
        let Some(manifest) = self.load_matching(session_id, cwd)? else {
            return Ok(CheckpointStatus::default());
        };
        let root = project_root(cwd)?;
        let foreign_touched = self.foreign_touched_paths(cwd, session_id);
        Ok(diff_from_manifest(
            &self.session_dir(session_id),
            &root,
            &manifest,
            &foreign_touched,
        ))
    }

    fn apply(
        &self,
        session_id: &str,
        from_cwd: &str,
        to_cwd: &str,
    ) -> Result<CheckpointApplyResult, String> {
        self.apply_with(session_id, from_cwd, to_cwd, |_| ())
    }

    /// `at`: called before each file is looked at for the last time.
    fn apply_with(
        &self,
        session_id: &str,
        from_cwd: &str,
        to_cwd: &str,
        mut at: impl FnMut(&str),
    ) -> Result<CheckpointApplyResult, String> {
        let mut manifest = self
            .load_matching(session_id, from_cwd)?
            .ok_or("This worker has no recoverable change checkpoint")?;
        let from_root = project_root(from_cwd)?;
        let to_root = project_root(to_cwd)?;
        if same_cwd(from_cwd, to_cwd) {
            return Err("An isolated worker cannot be integrated into itself".into());
        }
        if git_head(&from_root)? != git_head(&to_root)? {
            return Err(
                "The worker or lead branch moved while this task was running. The worker worktree was kept for manual review."
                    .into(),
            );
        }
        let dir = self.session_dir(session_id);
        let changed = verified_worker_delta(&dir, &from_root, &manifest)?;
        // With a file that the worker has put back since the last integration.
        let writes: BTreeSet<String> = changed.iter().chain(manifest.applied.keys()).cloned().collect();

        // Preflight every path before writing any of them. A retry may see a
        // mixture of before/after states if the app stopped during a previous
        // application; both are safe and make this operation idempotent.
        let mut already_applied = 0;
        for relative in &writes {
            if path_contains_symlink(&to_root, relative) {
                return Err(format!(
                    "Cannot integrate {relative}: the target path contains a symbolic link. The worker worktree was kept."
                ));
            }
            let before = manifest
                .files
                .get(relative)
                .copied()
                .ok_or_else(|| format!("Missing original snapshot for {relative}"))?;
            let after = manifest
                .after
                .get(relative)
                .copied()
                .ok_or_else(|| format!("Missing worker snapshot for {relative}"))?;
            let target = worktree_snapshot(&to_root, relative);
            let before_state = stored_snapshot(&dir, relative, before, false);
            let after_state = stored_snapshot(&dir, relative, after, true);
            if target == after_state || worked_on(&manifest, relative, &after_state, &before_state, &target) {
                already_applied += 1;
            } else if manifest.applied.contains_key(relative) && !is_applied(&manifest, relative, &target) && target == before_state {
                return Err(format!(
                    "Cannot integrate {relative}: the worker's result was brought in, and the lead checkout has the version from before it again. The worker worktree was kept."
                ));
            } else if manifest.applied.contains_key(relative) && !is_applied(&manifest, relative, &target) {
                return Err(format!(
                    "Cannot integrate {relative}: the worker went on writing after its result was brought in, and the file in the lead checkout is another version by now. The worker worktree was kept."
                ));
            } else if target != before_state && !is_applied(&manifest, relative, &target) {
                return Err(format!(
                    "Cannot integrate {relative}: the lead checkout changed since this worker started. The worker worktree was kept."
                ));
            }
        }

        // The app's own saves wait. One that came before is seen here.
        let _one = crate::fs::hold_text_writes();
        let mut written: Vec<&str> = Vec::new();
        let mut result = Ok(());
        for relative in &writes {
            at(relative);
            let before = manifest.files.get(relative).copied().unwrap();
            let after = manifest.after.get(relative).copied().unwrap();
            let target = worktree_snapshot(&to_root, relative);
            let after_state = stored_snapshot(&dir, relative, after, true);
            let mark = state_mark(&after_state);
            if target == after_state {
                manifest.applied.insert(relative.clone(), mark);
                continue;
            }
            let before_state = stored_snapshot(&dir, relative, before, false);
            if worked_on(&manifest, relative, &after_state, &before_state, &target) {
                continue;
            }
            let known = is_applied(&manifest, relative, &target)
                || (!manifest.applied.contains_key(relative) && target == before_state);
            let wrote = if known {
                write_state(&to_root, relative, after_state.0, after_state.1)
            } else {
                Err("it changed in the lead checkout meanwhile".into())
            };
            if let Err(why) = wrote {
                let done = if written.is_empty() { if why.contains(DAMAGED) { "No other file was written." } else { "Nothing was written." }.into() } else { format!("Already written there: {}.", written.join(", ")) };
                result = Err(format!("Cannot integrate {relative}: {why}. {done} The worker worktree was kept."));
                break;
            }
            manifest.applied.insert(relative.clone(), mark);
            written.push(relative);
        }
        // Without this record a later version of the worker is refused, and nothing is lost.
        if let Err(error) = write_manifest(&dir, &manifest) {
            crate::app_log::warn("checkpoint.applied_unsaved", serde_json::json!({ "error": error }));
        }
        result?;
        Ok(CheckpointApplyResult {
            files: changed,
            already_applied,
        })
    }

    fn cleanup_safe(&self, session_id: &str, cwd: &str) -> Result<bool, String> {
        let Some(manifest) = self.load_matching(session_id, cwd)? else {
            return Ok(false);
        };
        let root = project_root(cwd)?;
        Ok(
            verified_worker_delta(&self.session_dir(session_id), &root, &manifest)
                // An integration is undone by the next one, not here.
                .map(|changed| changed.is_empty() && manifest.applied.is_empty())
                .unwrap_or(false),
        )
    }

    fn forget(&self, session_id: &str) -> Result<(), String> {
        self.forget_turns(session_id)?;
        let dir = self.session_dir(session_id);
        if dir.exists() {
            std::fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn file_diff(
        &self,
        session_id: &str,
        cwd: &str,
        relative: &str,
    ) -> Result<CheckpointFileDiff, String> {
        if let Some(diff) = self.turn_file_diff(session_id, cwd, relative)? {
            return Ok(diff);
        }
        let Some(manifest) = self.load_matching(session_id, cwd)? else {
            return Err("Session changes are no longer available".into());
        };
        let root = project_root(cwd)?;
        let relative = resolve_repo_path(&root, relative)?;
        if !manifest.touched.contains(&relative) || !manifest.prepared.contains(&relative) {
            return Err("This file was not changed by the session".into());
        }
        if manifest.diverged.contains(&relative) {
            return Err(
                "Exact lines are unavailable because the file changed between this session's edits"
                    .into(),
            );
        }

        let dir = self.session_dir(session_id);
        let before = manifest
            .files
            .get(&relative)
            .copied()
            .ok_or_else(|| "Session baseline is unavailable".to_string())?;
        let after = manifest
            .after
            .get(&relative)
            .copied()
            .ok_or_else(|| "Session result is unavailable".to_string())?;
        let original = read_snapshot(&dir, &relative, before);
        let current = read_after_snapshot(&dir, &relative, after);
        let too_large =
            matches!(original, FileState::Skipped) || matches!(current, FileState::Skipped);
        let binary = state_is_binary(&original) || state_is_binary(&current);
        let (original, current) = if binary || too_large {
            (String::new(), String::new())
        } else {
            (state_text(original), state_text(current))
        };
        let status = manifest
            .stats
            .get(&relative)
            .map(|stats| stats.status.clone())
            .unwrap_or_else(|| "modified".into());
        Ok(CheckpointFileDiff {
            path: path_to_js(&root.join(&relative)),
            relative,
            status,
            original,
            current,
            binary,
            too_large,
        })
    }

    /// Remaining git line counts for each session, using one working-tree index.
    #[cfg(test)]
    fn stats_for_sessions(
        &self,
        cwd: &str,
        session_ids: &[String],
    ) -> Result<HashMap<String, GitDiffStats>, String> {
        let mut out = HashMap::new();
        if session_ids.is_empty() {
            return Ok(out);
        }
        let root = project_root(cwd)?;
        let index = git_diff_files_for(&root);
        for session_id in session_ids {
            let Some(manifest) = self.load_matching(session_id, cwd)? else {
                out.insert(session_id.clone(), GitDiffStats::default());
                continue;
            };
            let foreign_touched = self.foreign_touched_paths(cwd, session_id);
            let status = diff_from_manifest_with(
                &index,
                &self.session_dir(session_id),
                &root,
                &manifest,
                &foreign_touched,
            );
            out.insert(session_id.clone(), stats_from_status(&status));
        }
        Ok(out)
    }

    fn undo(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<CheckpointStatus, String> {
        if let Some(status) = self.undo_turn(session_id, cwd, relative)? {
            return Ok(status);
        }
        let Some(mut manifest) = self.load_matching(session_id, cwd)? else {
            return Ok(CheckpointStatus::default());
        };
        let root = project_root(cwd)?;
        crate::git_settings::ask_first(&root)?;
        let dir = self.session_dir(session_id);
        let foreign_touched = self.foreign_touched_paths(cwd, session_id);
        let changed = diff_from_manifest(&dir, &root, &manifest, &foreign_touched);
        if let Some(relative) = relative {
            let relative = resolve_repo_path(&root, relative)?;
            let Some(file) = changed.files.iter().find(|file| file.relative == relative) else {
                return self.status(session_id, cwd);
            };
            if !file.undoable {
                return Err(format!(
                    "Cannot safely undo {relative}: it changed outside this session"
                ));
            }
            let _one = crate::fs::hold_text_writes();
            if !after_matches_worktree(&dir, &root, &manifest, &relative) {
                return Err(format!("{relative} was not undone: it changed meanwhile"));
            }
            restore_one(&dir, &root, &manifest, &relative)?;
            release_path(&mut manifest, &relative);
            write_manifest(&dir, &manifest)?;
            return self.status(session_id, cwd);
        }
        if changed.files.iter().any(|file| !file.undoable) {
            return Err(
                "Cannot safely undo all: one or more files changed outside this session".into(),
            );
        }
        let (mut undone, mut kept) = (Vec::new(), Vec::new());
        {
            let _one = crate::fs::hold_text_writes();
            for CheckpointFile { relative, .. } in &changed.files {
                let result = if after_matches_worktree(&dir, &root, &manifest, relative) {
                    restore_one(&dir, &root, &manifest, relative)
                } else {
                    Err("it changed meanwhile".into())
                };
                match result {
                    Ok(()) => undone.push(relative.clone()),
                    Err(why) => kept.push((relative.clone(), why)),
                }
            }
        }
        if !kept.is_empty() {
            for relative in &undone {
                release_path(&mut manifest, relative);
            }
            write_manifest(&dir, &manifest)?;
            return Err(partly_undone(&undone, &kept));
        }
        let _ = std::fs::remove_dir_all(&dir);
        Ok(CheckpointStatus::default())
    }

    fn keep(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<CheckpointStatus, String> {
        if let Some(status) = self.keep_turn(session_id, cwd, relative)? {
            return Ok(status);
        }
        let Some(mut manifest) = self.load_matching(session_id, cwd)? else {
            return Ok(CheckpointStatus::default());
        };
        let root = project_root(cwd)?;
        let dir = self.session_dir(session_id);
        let Some(relative) = relative else {
            let _ = std::fs::remove_dir_all(&dir);
            return Ok(CheckpointStatus::default());
        };
        let relative = resolve_repo_path(&root, relative)?;
        release_path(&mut manifest, &relative);
        write_manifest(&dir, &manifest)?;
        self.status(session_id, cwd)
    }

    fn load_matching(&self, session_id: &str, cwd: &str) -> Result<Option<Manifest>, String> {
        let dir = self.session_dir(session_id);
        let Some(manifest) = read_manifest(&dir)? else {
            return Ok(None);
        };
        if !same_cwd(&manifest.cwd, cwd) {
            return Ok(None);
        }
        Ok(Some(manifest))
    }

    /// Paths already claimed by another live session in the same project.
    fn foreign_touched_paths(&self, cwd: &str, except_session_id: &str) -> HashSet<String> {
        let mut paths = HashSet::new();
        let entries = match std::fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(_) => return paths,
        };
        for entry in entries.flatten() {
            let session_id = entry.file_name().to_string_lossy().into_owned();
            if session_id == except_session_id {
                continue;
            }
            let dir = entry.path();
            let Ok(Some(manifest)) = read_manifest(&dir) else {
                continue;
            };
            if !same_cwd(&manifest.cwd, cwd) {
                continue;
            }
            paths.extend(manifest.touched.intersection(&manifest.prepared).cloned());
        }
        paths
    }
}

fn partly_undone(undone: &[String], kept: &[(String, String)]) -> String {
    let kept: Vec<String> = kept.iter().map(|(name, why)| format!("{name} ({why})")).collect();
    let undone = if undone.is_empty() { "Nothing was undone.".into() } else { format!("Undone: {}.", undone.join(", ")) };
    format!("Not undone: {}. {undone}", kept.join(", "))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    cwd: String,
    files: BTreeMap<String, SnapshotKind>,
    #[serde(default)]
    touched: BTreeSet<String>,
    #[serde(default)]
    tracked: BTreeSet<String>,
    /// Paths captured before a structured edit started. Only these are safe
    /// candidates for Undo.
    #[serde(default)]
    prepared: BTreeSet<String>,
    /// Worktree contents immediately after the session's latest edit.
    #[serde(default)]
    after: BTreeMap<String, SnapshotKind>,
    /// Stable line counts for the session-owned before/after pair.
    #[serde(default)]
    stats: BTreeMap<String, ChangeStats>,
    /// Paths whose contents changed between two edits by this session.
    #[serde(default)]
    diverged: BTreeSet<String>,
    /// What an integration last wrote to the lead checkout, as `state_mark`. A worker can go on writing after it.
    #[serde(default)]
    applied: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ChangeStats {
    status: String,
    additions: i64,
    deletions: i64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum SnapshotKind {
    Contents,
    Missing,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FileState {
    Contents(Vec<u8>),
    Missing,
    Skipped,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFile {
    pub path: String,
    pub relative: String,
    pub status: String,
    pub additions: i64,
    pub deletions: i64,
    /// False when the file changed between this session's own edit snapshots,
    /// so its net line ownership cannot be reconstructed exactly.
    pub exact: bool,
    pub undoable: bool,
    /// An edit that the agent reported covers this file. Otherwise a command it ran changed it, or the person.
    pub recorded: bool,
    /// Why Undo leaves it alone, when there is more to say than that something changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointStatus {
    pub files: Vec<CheckpointFile>,
    /// What Undo moved to the Trash, because Git has not all of it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub trashed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFileDiff {
    pub path: String,
    pub relative: String,
    pub status: String,
    pub original: String,
    pub current: String,
    pub binary: bool,
    pub too_large: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointApplyResult {
    pub files: Vec<String>,
    pub already_applied: usize,
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("checkpoints");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.manage(CheckpointStore::new(dir));
    Ok(())
}

#[tauri::command]
pub async fn session_checkpoint_begin_turn(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    turn_id: String,
    edited_paths: Option<Vec<String>>,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    validate_id(&turn_id, "turn")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| {
            if let Some(paths) = &edited_paths {
                store.capture_turn_paths(&session_id, &cwd, paths)?;
            }
            store.begin_turn(&session_id, &cwd, &turn_id)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_finish_turn(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    turn_id: String,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    validate_id(&turn_id, "turn")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.finish_turn(&session_id, &cwd, &turn_id))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_ensure(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.ensure(&session_id, &cwd))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_prepare(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    paths: Vec<String>,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    if paths.len() > MAX_SNAPSHOT_FILES {
        return Err("Too many paths".into());
    }
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.prepare(&session_id, &cwd, &paths))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_capture(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    paths: Vec<String>,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    if paths.len() > MAX_SNAPSHOT_FILES {
        return Err("Too many paths".into());
    }
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.capture(&session_id, &cwd, &paths))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_status(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    edited_paths: Option<Vec<String>>,
) -> Result<CheckpointStatus, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| {
            if let Some(paths) = &edited_paths {
                store.recover_orphaned_turn(&session_id, &cwd, paths)?;
            }
            store.status(&session_id, &cwd)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_apply(
    store: State<'_, CheckpointStore>,
    session_id: String,
    from_cwd: String,
    to_cwd: String,
) -> Result<CheckpointApplyResult, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.apply(&session_id, &from_cwd, &to_cwd))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_cleanup_safe(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
) -> Result<bool, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.cleanup_safe(&session_id, &cwd))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_forget(
    store: State<'_, CheckpointStore>,
    session_id: String,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.exclusive(|store| store.forget(&session_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_file_diff(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    relative: String,
) -> Result<CheckpointFileDiff, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    crate::background_work::read(move || {
        store.exclusive(|store| store.file_diff(&session_id, &cwd, &relative))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_undo(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    relative: Option<String>,
) -> Result<CheckpointStatus, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.undo(&session_id, &cwd, relative.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_checkpoint_keep(
    store: State<'_, CheckpointStore>,
    session_id: String,
    cwd: String,
    relative: Option<String>,
) -> Result<CheckpointStatus, String> {
    validate_id(&session_id, "session")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.exclusive(|store| store.keep(&session_id, &cwd, relative.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reconstruct the worker-owned delta and reject anything that was not
/// captured at a structured tool boundary. This is stricter than the review
/// UI because cleanup must never discard an ambiguous edit.
fn verified_worker_delta(
    dir: &Path,
    root: &Path,
    manifest: &Manifest,
) -> Result<Vec<String>, String> {
    if !manifest.diverged.is_empty() {
        return Err(format!(
            "Cannot safely integrate files that changed outside the worker: {}",
            manifest
                .diverged
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    // Git is told not to look into these, so work in one would not be in the result.
    if let Some(link) = crate::worktrees::unchecked_submodules(root).first() {
        return Err(format!("Cannot safely integrate {link}: work in a submodule cannot be brought back. The worker worktree was kept."));
    }

    let current_dirty: BTreeSet<String> = git_diff_files_for(root)
        .files
        .into_iter()
        .map(|file| file.relative)
        .collect();
    if let Some(relative) = current_dirty
        .iter()
        .find(|relative| !manifest.files.contains_key(*relative))
    {
        return Err(format!(
            "Cannot safely integrate {relative}: its change was not captured for this worker. The worker worktree was kept."
        ));
    }

    let mut changed = Vec::new();
    for (relative, before) in &manifest.files {
        if path_contains_symlink(root, relative) {
            return Err(format!(
                "Cannot safely integrate {relative}: the worker path contains a symbolic link. The worker worktree was kept."
            ));
        }
        if *before == SnapshotKind::Skipped {
            return Err(format!(
                "Cannot safely integrate {relative}: this file type or size cannot be checkpointed. The worker worktree was kept."
            ));
        }
        let before_state = stored_snapshot(dir, relative, *before, false);
        if manifest.touched.contains(relative) {
            if !manifest.prepared.contains(relative) {
                return Err(format!(
                    "Cannot safely integrate {relative}: its pre-edit state was not captured. The worker worktree was kept."
                ));
            }
            let after = manifest
                .after
                .get(relative)
                .copied()
                .ok_or_else(|| format!("Missing worker snapshot for {relative}"))?;
            if after == SnapshotKind::Skipped {
                return Err(format!(
                    "Cannot safely integrate {relative}: this file type or size cannot be checkpointed. The worker worktree was kept."
                ));
            }
            let after_state = stored_snapshot(dir, relative, after, true);
            if worktree_snapshot(root, relative) != after_state {
                return Err(format!(
                    "Cannot safely integrate {relative}: it changed after the worker checkpoint. The worker worktree was kept."
                ));
            }
            if before_state != after_state {
                changed.push(relative.clone());
            }
        } else if worktree_snapshot(root, relative) != before_state {
            return Err(format!(
                "Cannot safely integrate {relative}: its change was not attributed to this worker. The worker worktree was kept."
            ));
        }
    }
    changed.sort();
    Ok(changed)
}

fn state_mark((state, mode): &(FileState, Option<u32>)) -> String {
    use sha2::{Digest, Sha256};
    match state {
        FileState::Contents(bytes) => format!("{:x} {mode:?}", Sha256::digest(bytes)),
        other => format!("{other:?}"),
    }
}

/// The lead checkout got what the worker has now, and somebody went on with the file there.
fn worked_on(
    manifest: &Manifest,
    relative: &str,
    after: &(FileState, Option<u32>),
    before: &(FileState, Option<u32>),
    target: &(FileState, Option<u32>),
) -> bool {
    is_applied(manifest, relative, after) && target != before
}

fn is_applied(manifest: &Manifest, relative: &str, target: &(FileState, Option<u32>)) -> bool {
    manifest.applied.get(relative) == Some(&state_mark(target))
}

fn write_state(
    root: &Path,
    relative: &str,
    state: FileState,
    mode: Option<u32>,
) -> Result<(), String> {
    let relative = resolve_repo_path(root, relative)?;
    if path_contains_symlink(root, &relative) {
        return Err(format!("Cannot write through symbolic link {relative}"));
    }
    match state {
        FileState::Contents(bytes) => {
            write_worktree(root, &relative, &bytes)?;
            set_file_mode(&root.join(relative), mode)
        }
        FileState::Missing => remove_worktree(root, &relative),
        FileState::Skipped => Err(format!("Cannot write unsupported file {relative}")),
    }
}

fn stored_snapshot(
    dir: &Path,
    relative: &str,
    kind: SnapshotKind,
    after: bool,
) -> (FileState, Option<u32>) {
    let blob_root = if after {
        dir.join("after")
    } else {
        dir.join("files")
    };
    (
        read_snapshot_at(&blob_root, relative, kind),
        snapshot_mode(&blob_root, relative, kind),
    )
}

fn worktree_snapshot(root: &Path, relative: &str) -> (FileState, Option<u32>) {
    (
        read_worktree(root, relative),
        file_mode(&root.join(relative)),
    )
}

fn path_contains_symlink(root: &Path, relative: &str) -> bool {
    let mut current = root.to_path_buf();
    for part in relative.split('/') {
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return true,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return false,
            Err(_) => return true,
        }
    }
    false
}

#[cfg(test)]
pub(crate) fn head_for_test(root: &Path) -> Result<Vec<u8>, String> {
    git_head(root)
}

#[cfg(test)]
pub(crate) fn capture_for_test(root: &Path) -> Result<String, String> {
    turn::capture_workspace(root, "refs/ante-desktop/test", None)
}

fn git_head(root: &Path) -> Result<Vec<u8>, String> {
    // git-contain: exempt (rev-parse)
    let mut command = Command::new("git");
    crate::hide_window_console(&mut command);
    crate::git_harden::harden(&mut command, false);
    crate::git_harden::name_own_bare(&mut command, root);
    let output = command
        .arg("-C")
        .arg(root)
        .args(["rev-parse", "--verify", "HEAD"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(output.stdout)
}

fn diff_from_manifest(
    dir: &Path,
    root: &Path,
    manifest: &Manifest,
    foreign_touched: &HashSet<String>,
) -> CheckpointStatus {
    diff_from_manifest_with(
        &git_diff_files_for(root),
        dir,
        root,
        manifest,
        foreign_touched,
    )
}

fn diff_from_manifest_with(
    index: &GitDiffIndex,
    dir: &Path,
    root: &Path,
    manifest: &Manifest,
    foreign_touched: &HashSet<String>,
) -> CheckpointStatus {
    let by_relative: BTreeMap<&str, &GitChangedFile> = index
        .files
        .iter()
        .map(|file| (file.relative.as_str(), file))
        .collect();
    let git_dirty: HashSet<&str> = by_relative.keys().copied().collect();
    let mut files = Vec::new();

    for relative in &manifest.touched {
        // Without a tool-start snapshot there is no trustworthy session
        // boundary. Never guess from the shared working tree.
        if !manifest.prepared.contains(relative) {
            continue;
        }
        if session_snapshot_differs(dir, manifest, relative) == Some(false) {
            continue;
        }
        if !file_differs(dir, root, manifest, relative, &git_dirty) {
            continue;
        }
        // Review is always scoped to this session's captured before/after
        // snapshots. A foreign claim can make restoring the file unsafe, but
        // it does not make this session's recorded diff or counts inexact.
        let exact = !manifest.diverged.contains(relative);
        let undoable = exact
            && !foreign_touched.contains(relative)
            && after_matches_worktree(dir, root, manifest, relative);
        let session_change = manifest.stats.get(relative).map(|stats| {
            let additions = if exact { stats.additions } else { 0 };
            let deletions = if exact { stats.deletions } else { 0 };
            (stats.status.clone(), additions, deletions)
        });
        files.push(describe_change(
            root,
            relative,
            by_relative.get(relative.as_str()).copied(),
            exact,
            undoable,
            session_change,
        ));
    }

    files.sort_by(|a, b| a.relative.cmp(&b.relative));
    CheckpointStatus { files, trashed: Vec::new() }
}

fn session_snapshot_differs(dir: &Path, manifest: &Manifest, relative: &str) -> Option<bool> {
    let before = manifest.files.get(relative).copied()?;
    let after = manifest.after.get(relative).copied()?;
    Some(read_snapshot(dir, relative, before) != read_after_snapshot(dir, relative, after))
}

#[cfg(test)]
fn stats_from_status(status: &CheckpointStatus) -> GitDiffStats {
    let mut additions = 0i64;
    let mut deletions = 0i64;
    for file in &status.files {
        additions += file.additions;
        deletions += file.deletions;
    }
    GitDiffStats {
        files: status.files.len() as i64,
        additions,
        deletions,
    }
}

fn file_differs(
    dir: &Path,
    root: &Path,
    manifest: &Manifest,
    relative: &str,
    git_dirty: &HashSet<&str>,
) -> bool {
    // Once a tracked path is clean against HEAD, its session change was
    // committed (or otherwise resolved) and no longer needs review.
    if !git_dirty.contains(relative)
        && (manifest.tracked.contains(relative) || in_head(root, relative))
    {
        return false;
    }
    match manifest.files.get(relative) {
        Some(SnapshotKind::Skipped) => false,
        Some(kind) => read_worktree(root, relative) != read_snapshot(dir, relative, *kind),
        None => {
            git_dirty.contains(relative)
                || (root.join(relative).is_file() && !in_head(root, relative))
        }
    }
}

fn describe_change(
    root: &Path,
    relative: &str,
    git: Option<&GitChangedFile>,
    exact: bool,
    undoable: bool,
    session_change: Option<(String, i64, i64)>,
) -> CheckpointFile {
    if let Some((status, additions, deletions)) = session_change {
        return CheckpointFile {
            path: path_to_js(&root.join(relative)),
            relative: relative.to_string(),
            status,
            additions,
            deletions,
            exact,
            undoable,
            recorded: true,
            why: None,
        };
    }
    if let Some(file) = git {
        return CheckpointFile {
            path: file.path.clone(),
            relative: file.relative.clone(),
            status: file.status.clone(),
            additions: file.additions,
            deletions: file.deletions,
            exact,
            undoable,
            recorded: true,
            why: None,
        };
    }
    let abs = root.join(relative);
    let status = if !abs.exists() { "deleted" } else { "modified" };
    CheckpointFile {
        path: path_to_js(&abs),
        relative: relative.to_string(),
        status: status.into(),
        additions: 0,
        deletions: 0,
        exact,
        undoable,
        recorded: true,
        why: None,
    }
}

fn calculate_session_stats(dir: &Path, manifest: &Manifest, relative: &str) -> Option<ChangeStats> {
    let before = manifest.files.get(relative).copied()?;
    let after = manifest.after.get(relative).copied()?;
    if before == SnapshotKind::Skipped || after == SnapshotKind::Skipped {
        return None;
    }
    let before_path = state_blob_path(&dir.join("files"), relative).ok()?;
    let after_path = state_blob_path(&dir.join("after"), relative).ok()?;
    let (additions, deletions) = diff_numstat(&before_path, &after_path)?;
    let status = match (before, after) {
        (SnapshotKind::Missing, SnapshotKind::Missing) => "modified",
        (SnapshotKind::Missing, _) => "added",
        (_, SnapshotKind::Missing) => "deleted",
        _ => "modified",
    };
    Some(ChangeStats {
        status: status.into(),
        additions,
        deletions,
    })
}

fn diff_numstat(before: &Path, after: &Path) -> Option<(i64, i64)> {
    // git-contain: exempt (diff --no-index of two snapshot files)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    crate::git_harden::harden(&mut cmd, false);
    let output = cmd
        .args(["diff", "--no-index", "--no-ext-diff", "--numstat", "--"])
        .arg(before)
        .arg(after)
        .output()
        .ok()?;
    if !output.status.success() && output.status.code() != Some(1) {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut fields = text.lines().next()?.split('\t');
    let additions = fields.next()?.parse().ok()?;
    let deletions = fields.next()?.parse().ok()?;
    Some((additions, deletions))
}

fn after_matches_worktree(dir: &Path, root: &Path, manifest: &Manifest, relative: &str) -> bool {
    let Some(kind) = manifest.after.get(relative).copied() else {
        return false;
    };
    // Two files that were too large to be read are not known to be the same.
    let now = read_worktree(root, relative);
    now != FileState::Skipped && now == read_after_snapshot(dir, relative, kind)
}

fn release_path(manifest: &mut Manifest, relative: &str) {
    manifest.files.remove(relative);
    manifest.touched.remove(relative);
    manifest.tracked.remove(relative);
    manifest.prepared.remove(relative);
    manifest.after.remove(relative);
    manifest.stats.remove(relative);
    manifest.diverged.remove(relative);
    manifest.applied.remove(relative);
}

fn restore_one(dir: &Path, root: &Path, manifest: &Manifest, relative: &str) -> Result<(), String> {
    let relative = resolve_repo_path(root, relative)?;
    match manifest.files.get(&relative) {
        Some(SnapshotKind::Skipped) => Ok(()),
        Some(kind) => restore_snapshot(dir, root, &relative, *kind),
        None => revert_new_change(root, &relative),
    }
}

fn restore_snapshot(
    dir: &Path,
    root: &Path,
    relative: &str,
    kind: SnapshotKind,
) -> Result<(), String> {
    let named = name_settings(root, relative)?;
    match kind {
        SnapshotKind::Skipped => Ok(()),
        SnapshotKind::Missing => {
            let _ = git_checked(root, &with(named, &["--literal-pathspecs", "reset", "-q", "HEAD", "--", relative]));
            remove_worktree(root, relative)
        }
        SnapshotKind::Contents => {
            let bytes = match read_snapshot(dir, relative, kind) {
                FileState::Contents(bytes) => bytes,
                _ => return Ok(()),
            };
            write_worktree(root, relative, &bytes)?;
            let _ = git_checked(root, &with(named, &["--literal-pathspecs", "reset", "-q", "HEAD", "--", relative]));
            Ok(())
        }
    }
}

fn revert_new_change(root: &Path, relative: &str) -> Result<(), String> {
    let relative = resolve_repo_path(root, relative)?;
    // Refused before `in_head` can say no: that would delete the file.
    let named = name_settings(root, &relative)?;
    if in_head(root, &relative) {
        return git_checked(
            root,
            &with(named, &[
                // A name with brackets is not a pattern: that would restore other files too.
                "--literal-pathspecs",
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
                "--",
                &relative,
            ]),
        );
    }
    // Nothing was recorded of it, so it may be older than the session, for example a file that Git ignores.
    Err(format!("it is not known whether {relative} was there before"))
}

fn in_head(root: &Path, relative: &str) -> bool {
    // A name that is refused belongs to a tracked file.
    name_settings(root, relative)
        .map_or(true, |named| git_checked(root, &with(named, &["cat-file", "-e", &format!("HEAD:./{relative}")])).is_ok())
}

fn snapshot_file(dir: &Path, root: &Path, relative: &str) -> Result<SnapshotKind, String> {
    snapshot_file_at(&dir.join("files"), root, relative)
}

fn snapshot_after_file(dir: &Path, root: &Path, relative: &str) -> Result<SnapshotKind, String> {
    snapshot_file_at(&dir.join("after"), root, relative)
}

fn snapshot_file_at(blob_root: &Path, root: &Path, relative: &str) -> Result<SnapshotKind, String> {
    let mut file = match find_below(root, relative).map_err(|e| e.to_string())? {
        Found::File(file) => file,
        Found::Link(_) | Found::Other => return Ok(SnapshotKind::Skipped),
        Found::Nothing => {
            let blob = state_blob_path(blob_root, relative)?;
            if let Some(parent) = blob.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(blob, []).map_err(|e| e.to_string())?;
            return Ok(SnapshotKind::Missing);
        }
    };
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if meta.len() > MAX_TEXT_FILE_BYTES {
        return Ok(SnapshotKind::Skipped);
    }
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes).map_err(|e| e.to_string())?;
    let blob = state_blob_path(blob_root, relative)?;
    if let Some(parent) = blob.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&blob, bytes).map_err(|e| e.to_string())?;
    set_file_mode(&blob, mode_of(&meta))?;
    Ok(SnapshotKind::Contents)
}

fn file_mode(path: &Path) -> Option<u32> {
    std::fs::symlink_metadata(path).ok().filter(|meta| meta.is_file()).as_ref().and_then(mode_of)
}

#[cfg(unix)]
fn mode_of(meta: &std::fs::Metadata) -> Option<u32> {
    Some(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777)
}

#[cfg(not(unix))]
fn mode_of(_meta: &std::fs::Metadata) -> Option<u32> {
    None
}

#[cfg(unix)]
fn set_file_mode(path: &Path, mode: Option<u32>) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(mode) = mode {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn set_file_mode(_path: &Path, _mode: Option<u32>) -> Result<(), String> {
    Ok(())
}

fn snapshot_mode(blob_root: &Path, relative: &str, kind: SnapshotKind) -> Option<u32> {
    if kind != SnapshotKind::Contents {
        return None;
    }
    state_blob_path(blob_root, relative)
        .ok()
        .and_then(|path| file_mode(&path))
}

fn read_snapshot(dir: &Path, relative: &str, kind: SnapshotKind) -> FileState {
    read_snapshot_at(&dir.join("files"), relative, kind)
}

fn read_after_snapshot(dir: &Path, relative: &str, kind: SnapshotKind) -> FileState {
    read_snapshot_at(&dir.join("after"), relative, kind)
}

fn read_snapshot_at(blob_root: &Path, relative: &str, kind: SnapshotKind) -> FileState {
    match kind {
        SnapshotKind::Missing => FileState::Missing,
        SnapshotKind::Skipped => FileState::Skipped,
        SnapshotKind::Contents => match state_blob_path(blob_root, relative)
            .ok()
            .and_then(|path| std::fs::read(path).ok())
        {
            Some(bytes) => FileState::Contents(bytes),
            None => FileState::Missing,
        },
    }
}

fn read_worktree(root: &Path, relative: &str) -> FileState {
    match find_below(root, relative) {
        Ok(Found::Nothing) => FileState::Missing,
        Ok(Found::File(mut file)) if file.metadata().is_ok_and(|meta| meta.len() <= MAX_TEXT_FILE_BYTES) => {
            let mut bytes = Vec::new();
            match std::io::Read::read_to_end(&mut file, &mut bytes) {
                Ok(_) => FileState::Contents(bytes),
                Err(_) => FileState::Skipped,
            }
        }
        // It is there. A link is never the file that was recorded, whatever it leads to.
        _ => FileState::Skipped,
    }
}

fn state_is_binary(state: &FileState) -> bool {
    matches!(state, FileState::Contents(bytes) if bytes.contains(&0))
}

fn state_text(state: FileState) -> String {
    match state {
        FileState::Contents(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        FileState::Missing | FileState::Skipped => String::new(),
    }
}

/// The place of a file that is written or removed, in the project also when a folder on the way is a link.
fn own_place(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let (root, relative) = settle(root, relative)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{relative} is behind a link that leads out of the project"))?;
    Ok(root.join(relative))
}

fn write_worktree(root: &Path, relative: &str, bytes: &[u8]) -> Result<(), String> {
    let path = &own_place(root, relative)?;
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
        return Err(format!("{} is a directory", path.display()));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    replace_file(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
}

/// Replaces a user's file through a synced temporary file and a rename, so a full
/// disk or a crash leaves either the old bytes or the new ones, never half a file.
/// A file a rename would not leave the same (another name for it, another owner)
/// is written in place, as is one whose folder or name allows no file beside it.
/// A link in its place is replaced, and its target is left alone.
fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    replace_file_with(path, bytes, |_| Ok(()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReplaceStep {
    Create,
    Rename,
    WriteInPlace,
    PutBack,
}

const DAMAGED: &str = "may be damaged";

/// `at`: called before each step that can fail. Only tests let one fail there.
fn replace_file_with(
    path: &Path,
    bytes: &[u8],
    mut at: impl FnMut(ReplaceStep) -> std::io::Result<()>,
) -> std::io::Result<()> {
    use std::io::Write;
    let existing = std::fs::symlink_metadata(path).ok().filter(|meta| meta.is_file());
    if existing.as_ref().is_some_and(|meta| meta.permissions().readonly()) {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(unix)]
    if let Some(meta) = &existing {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions.
        if meta.nlink() > 1 || meta.uid() != unsafe { libc::geteuid() } {
            return write_in_place(path, bytes, at);
        }
    }
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::ErrorKind::InvalidInput.into());
    };
    let temp = dir.join(format!(".{}.{}.tmp", name.to_string_lossy(), uuid::Uuid::new_v4()));
    let mut file = match at(ReplaceStep::Create).and_then(|()| std::fs::File::create_new(&temp)) {
        Ok(file) => file,
        Err(error) if needs_in_place(&error) => return write_in_place(path, bytes, at),
        // Such as a full disk: writing in place would empty the file first.
        Err(error) => return Err(error),
    };
    let original = existing.as_ref().and_then(|_| crate::nofollow::open(path).ok());
    let written = file
        .write_all(bytes)
        .and_then(|()| {
            crate::keep_meta::attributes(original.as_ref(), &file);
            existing.map_or(Ok(()), |meta| file.set_permissions(meta.permissions()))
        })
        .and_then(|()| file.sync_all());
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    if let Err(error) = at(ReplaceStep::Rename).and_then(|()| std::fs::rename(&temp, path)) {
        let _ = std::fs::remove_file(&temp);
        return if needs_in_place(&error) { write_in_place(path, bytes, at) } else { Err(error) };
    }
    crate::keep_meta::access_list(original.as_ref(), &file);
    Ok(())
}

/// No file may be put into the folder, or the name has no room for the suffix.
fn needs_in_place(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{InvalidFilename, PermissionDenied};
    matches!(error.kind(), PermissionDenied | InvalidFilename)
}

/// The old bytes are put back when this fails. A file that cannot be read is not written.
fn write_in_place(
    path: &Path,
    bytes: &[u8],
    mut at: impl FnMut(ReplaceStep) -> std::io::Result<()>,
) -> std::io::Result<()> {
    use std::io::{Read, Seek, Write};
    let open = |new: bool| {
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create_new(new);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
        options.open(path)
    };
    let mut old = Vec::new();
    let (mut file, made) = match open(false) {
        Ok(mut file) => {
            file.read_to_end(&mut old)?;
            (file, false)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (open(true)?, true),
        Err(error) => return Err(error),
    };
    let mut put = |bytes: &[u8], step| {
        file.rewind()?;
        file.write_all(bytes)?;
        at(step)?;
        file.set_len(bytes.len() as u64)?;
        file.sync_all()
    };
    let Err(error) = put(bytes, ReplaceStep::WriteInPlace) else { return Ok(()) };
    if made {
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    match put(&old, ReplaceStep::PutBack) {
        Ok(()) => Err(error),
        Err(back) => Err(std::io::Error::other(format!(
            "the file {DAMAGED}, because writing it failed ({error}) and what it held could not be put back ({back})"
        ))),
    }
}

fn remove_worktree(root: &Path, relative: &str) -> Result<(), String> {
    let abs = own_place(root, relative)?;
    let Ok(meta) = std::fs::symlink_metadata(&abs) else { return Ok(()) };
    if meta.is_file() || meta.is_symlink() {
        return std::fs::remove_file(&abs).map_err(|e| e.to_string());
    }
    if meta.is_dir() {
        // Files nobody recorded can be in it.
        return Err(format!("{relative} is a folder now"));
    }
    Ok(())
}

fn state_blob_path(blob_root: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative.is_empty()
        || relative.starts_with('/')
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "..")
    {
        return Err("Invalid path".into());
    }
    Ok(blob_root.join(relative))
}

fn read_manifest(dir: &Path) -> Result<Option<Manifest>, String> {
    let path = dir.join("manifest.json");
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn write_manifest(dir: &Path, manifest: &Manifest) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let dest = dir.join("manifest.json");
    let tmp = dir.join("manifest.json.tmp");
    let bytes = serde_json::to_vec_pretty(manifest).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, dest).map_err(|e| e.to_string())
}

fn project_root(cwd: &str) -> Result<PathBuf, String> {
    if cwd.trim().is_empty() || cwd == "~" {
        return Err("cwd is required".into());
    }
    let root = expand_home(cwd);
    if !root.is_dir() {
        return Err(format!("{}: Not a directory", root.display()));
    }
    Ok(root)
}

fn same_cwd(saved: &str, cwd: &str) -> bool {
    let Ok(left) = project_root(saved) else {
        return false;
    };
    let Ok(right) = project_root(cwd) else {
        return false;
    };
    left == right
}

fn relative_to_root(root: &Path, path: &str) -> Result<String, String> {
    let expanded = expand_home(path);
    if expanded.is_absolute() {
        let relative = expanded
            .strip_prefix(root)
            .map_err(|_| "Path is outside the project".to_string())?;
        return resolve_repo_path(root, &path_to_js(relative));
    }
    resolve_repo_path(root, path)
}

fn validate_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(format!("Invalid {label} id"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::ErrorKind;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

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
                "ante-checkpoint-{label}-{}-{stamp}-{seq}",
                std::process::id()
            ));
            match std::fs::create_dir(&dir) {
                Ok(()) => return Tmp(dir),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("{}", error),
            }
        }
    }

    fn git(dir: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "ante-desktop")
            .env("GIT_AUTHOR_EMAIL", "ante-desktop@test")
            .env("GIT_COMMITTER_NAME", "ante-desktop")
            .env("GIT_COMMITTER_EMAIL", "ante-desktop@test")
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn init_git_commit(dir: &Path, files: &[(&str, &str)]) -> bool {
        if !git(dir, &["init", "-b", "main"]) && !git(dir, &["init"]) {
            return false;
        }
        let _ = git(dir, &["config", "user.email", "ante-desktop@test"]);
        let _ = git(dir, &["config", "user.name", "ante-desktop"]);
        let _ = git(dir, &["config", "core.autocrlf", "false"]);
        for (name, contents) in files {
            let path = dir.join(name);
            if let Some(parent) = path.parent() {
                if std::fs::create_dir_all(parent).is_err() {
                    return false;
                }
            }
            if std::fs::write(&path, contents).is_err() {
                return false;
            }
        }
        git(dir, &["add", "."]) && git(dir, &["commit", "-m", "init"])
    }

    fn store() -> (Tmp, CheckpointStore) {
        let dir = tmp("store");
        let store = CheckpointStore::new(dir.0.clone());
        (dir, store)
    }

    fn relatives(status: &CheckpointStatus) -> Vec<&str> {
        status
            .files
            .iter()
            .map(|file| file.relative.as_str())
            .collect()
    }

    fn record(store: &CheckpointStore, id: &str, cwd: &str, paths: &[&str]) {
        let owned: Vec<String> = paths.iter().map(|path| (*path).to_string()).collect();
        store.capture(id, cwd, &owned).unwrap();
        // Most legacy tests write before calling this helper. Mark their
        // already-captured baselines as if a tool-start prepare event ran;
        // dedicated tests below exercise the real prepare/capture lifecycle.
        let root = project_root(cwd).unwrap();
        let dir = store.session_dir(id);
        let mut manifest = read_manifest(&dir).unwrap().unwrap();
        for path in paths {
            let relative = relative_to_root(&root, path).unwrap();
            if !manifest.files.contains_key(&relative) && !in_head(&root, &relative) {
                manifest.files.insert(relative.clone(), SnapshotKind::Missing);
            }
            manifest.prepared.insert(relative);
        }
        write_manifest(&dir, &manifest).unwrap();
    }

    #[cfg(unix)]
    #[cfg(target_os = "macos")]
    #[test]
    fn restoring_a_file_keeps_its_tags_other_names_and_access_list() {
        let dir = tmp("metadata");
        let run = |program: &str, args: &[&str], path: &Path| {
            let out = Command::new(program).args(args).arg(path).output().unwrap();
            assert!(out.status.success(), "{program}: {out:?}");
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let tagged = dir.0.join("tagged.txt");
        std::fs::write(&tagged, "old").unwrap();
        run("/usr/bin/xattr", &["-w", "example.tag", "blue"], &tagged);
        run("/bin/chmod", &["+a", "everyone deny delete"], &tagged);
        replace_file(&tagged, b"new").unwrap();
        assert_eq!(std::fs::read(&tagged).unwrap(), b"new");
        assert_eq!(run("/usr/bin/xattr", &["-p", "example.tag"], &tagged).trim(), "blue");
        assert!(run("/bin/ls", &["-le"], &tagged).contains("deny delete"));
        run("/bin/chmod", &["-N"], &tagged);
        run("/bin/chmod", &["+a", "everyone allow read"], &tagged);
        replace_file(&tagged, b"newer").unwrap();
        assert!(run("/bin/ls", &["-le"], &tagged).contains("allow read"));
        // This one was replaced. The one above was written in place, as nobody may delete it.
        assert_eq!(run("/usr/bin/xattr", &["-p", "example.tag"], &tagged).trim(), "blue");

        let (one, two) = (dir.0.join("one"), dir.0.join("two"));
        std::fs::write(&one, "old").unwrap();
        std::fs::hard_link(&one, &two).unwrap();
        replace_file(&one, b"new").unwrap();
        assert_eq!(std::fs::read(&two).unwrap(), b"new");

        let link = dir.0.join("link");
        std::os::unix::fs::symlink(dir.0.join("later"), &link).unwrap();
        replace_file(&link, b"new").unwrap();
        assert!(!link.is_symlink() && std::fs::read(&link).unwrap() == b"new" && !dir.0.join("later").exists());
        assert!(std::fs::read_dir(&dir.0).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")));
    }

    #[test]
    fn restoring_a_file_replaces_it_whole_and_keeps_its_mode() {
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("run.sh");
        std::fs::write(&script, "old").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let link = dir.path().join("link.sh");
        symlink("run.sh", &link).unwrap();
        let before = std::fs::metadata(&script).unwrap().ino();

        write_worktree(dir.path(), "link.sh", b"own").unwrap();
        assert!(!link.is_symlink() && std::fs::read(&link).unwrap() == b"own", "the link is replaced");
        assert_eq!(std::fs::read(&script).unwrap(), b"old", "and what it led to is not written");
        write_worktree(dir.path(), "run.sh", b"new").unwrap();
        assert_eq!(std::fs::read(&script).unwrap(), b"new");
        let after = std::fs::metadata(&script).unwrap();
        assert_eq!(after.permissions().mode() & 0o777, 0o755);
        assert_ne!(after.ino(), before, "written beside the original, then renamed over it");
        write_worktree(dir.path(), "sub/new.txt", b"made").unwrap();
        // Nothing temporary is left behind.
        let mut names: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name()).collect();
        names.sort();
        assert_eq!(names, vec!["link.sh", "run.sh", "sub"]);

        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o444)).unwrap();
        assert!(write_worktree(dir.path(), "run.sh", b"no").is_err());
        assert_eq!(std::fs::read(&script).unwrap(), b"new");
    }

    /// Stands for a full disk and the like: the step fails, and the ones before it are really done.
    #[cfg(unix)]
    #[test]
    fn a_write_that_fails_leaves_the_old_file_or_says_that_it_may_be_damaged() {
        use std::io::Error;
        use ReplaceStep::*;
        let dir = tempfile::tempdir().unwrap();
        let (path, other) = (dir.path().join("a.txt"), dir.path().join("b.txt"));
        let put = |fails: &[(ReplaceStep, i32)]| {
            let mut seen = Vec::new();
            let result = replace_file_with(&path, b"new and longer", |step| {
                seen.push(step);
                fails.iter().find(|(at, _)| *at == step).map_or(Ok(()), |(_, code)| Err(Error::from_raw_os_error(*code)))
            });
            (result, seen, std::fs::read_to_string(&path).unwrap())
        };
        for linked in [false, true] {
            std::fs::write(&path, "old").unwrap();
            for code in [libc::ENOSPC, libc::EDQUOT, libc::EIO] {
                if linked {
                    let (result, seen, now) = put(&[(WriteInPlace, code)]);
                    assert_eq!((result.unwrap_err().raw_os_error(), now.as_str()), (Some(code), "old"));
                    assert_eq!(seen, [WriteInPlace, PutBack]);
                    continue;
                }
                for step in [Create, Rename] {
                    let (result, seen, now) = put(&[(step, code)]);
                    assert_eq!((result.unwrap_err().raw_os_error(), now.as_str()), (Some(code), "old"));
                    assert!(!seen.contains(&WriteInPlace), "{step:?} {code}");
                }
            }
            if !linked {
                std::fs::hard_link(&path, &other).unwrap();
            }
        }
        let (result, _, _) = put(&[(WriteInPlace, libc::ENOSPC), (PutBack, libc::ENOSPC)]);
        assert!(result.unwrap_err().to_string().contains(DAMAGED));
        std::fs::remove_file(&other).unwrap();
        // The reasons that need it.
        for (step, code) in [(Create, libc::EACCES), (Create, libc::ENAMETOOLONG), (Rename, libc::EPERM)] {
            std::fs::write(&path, "a longer old text than the new one").unwrap();
            let (result, seen, now) = put(&[(step, code)]);
            assert!(result.is_ok() && seen.contains(&WriteInPlace) && now == "new and longer", "{step:?} {code}");
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn undo_never_writes_or_deletes_through_a_link() {
        use std::os::unix::fs::symlink;
        let base = tempfile::tempdir().unwrap();
        let (root, out, store) = (base.path().join("project"), base.path().join("out"), base.path().join("store"));
        for folder in [root.join("sub"), out.clone(), store.join("files")] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(out.join("a.txt"), "outside\n").unwrap();
        let outside = || std::fs::read_to_string(out.join("a.txt")).unwrap();
        for name in ["a.txt", "sub/a.txt"] {
            std::fs::write(root.join(name), "before\n").unwrap();
            assert_eq!(snapshot_file(&store, &root, name), Ok(SnapshotKind::Contents));
        }
        // The turn put links in their places, to a file that holds what it wrote.
        std::fs::remove_file(root.join("a.txt")).unwrap();
        symlink(out.join("a.txt"), root.join("a.txt")).unwrap();
        std::fs::remove_dir_all(root.join("sub")).unwrap();
        symlink(&out, root.join("sub")).unwrap();
        for name in ["a.txt", "sub/a.txt"] {
            assert_eq!(read_worktree(&root, name), FileState::Skipped, "{name}");
            assert_eq!(snapshot_after_file(&store, &root, name), Ok(SnapshotKind::Skipped), "{name}");
        }

        for kind in [SnapshotKind::Contents, SnapshotKind::Missing] {
            assert!(restore_snapshot(&store, &root, "sub/a.txt", kind).unwrap_err().contains("leads out"));
            assert_eq!(outside(), "outside\n");
        }
        restore_snapshot(&store, &root, "a.txt", SnapshotKind::Contents).unwrap();
        assert!(!root.join("a.txt").is_symlink());
        assert_eq!((std::fs::read_to_string(root.join("a.txt")).unwrap().as_str(), outside().as_str()), ("before\n", "outside\n"));
        std::fs::remove_file(root.join("a.txt")).unwrap();
        symlink(out.join("a.txt"), root.join("a.txt")).unwrap();
        restore_snapshot(&store, &root, "a.txt", SnapshotKind::Missing).unwrap();
        assert!(!root.join("a.txt").is_symlink() && outside() == "outside\n", "the link goes, its target stays");

        // A folder's link that stays in the project is as good as the folder.
        std::fs::create_dir(root.join("real")).unwrap();
        symlink("real", root.join("near")).unwrap();
        std::fs::write(root.join("real/b.txt"), "after\n").unwrap();
        write_worktree(&root, "near/b.txt", b"before\n").unwrap();
        assert_eq!(read_worktree(&root, "real/b.txt"), FileState::Contents(b"before\n".to_vec()));
    }

    #[test]
    fn undo_reverts_only_session_files_and_keeps_user_dirty() {
        let repo = tmp("keep-user");
        if !init_git_commit(&repo.0, &[("user.txt", "mine\n"), ("clean.txt", "head\n")]) {
            return;
        }
        std::fs::write(repo.0.join("user.txt"), "mine-dirty\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();

        store.ensure("s1", &cwd).unwrap();

        std::fs::write(repo.0.join("user.txt"), "agent-on-user\n").unwrap();
        std::fs::write(repo.0.join("clean.txt"), "agent-on-clean\n").unwrap();
        std::fs::write(repo.0.join("new.txt"), "created\n").unwrap();
        record(&store, "s1", &cwd, &["user.txt", "clean.txt", "new.txt"]);

        let status = store.status("s1", &cwd).unwrap();
        assert_eq!(relatives(&status), vec!["clean.txt", "new.txt", "user.txt"]);

        store.undo("s1", &cwd, None).unwrap();

        assert_eq!(
            std::fs::read_to_string(repo.0.join("user.txt")).unwrap(),
            "mine-dirty\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.0.join("clean.txt")).unwrap(),
            "head\n"
        );
        assert!(!repo.0.join("new.txt").exists());
        assert!(store.status("s1", &cwd).unwrap().files.is_empty());
    }

    #[test]
    fn undo_takes_a_file_by_exactly_its_name() {
        let repo = tmp("literal-names");
        if !init_git_commit(&repo.0, &[(".gitignore", "/report.txt\n"), (" report.txt", "head\n"), ("b.txt", "head\n"), ("[ab].txt", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        for name in [" report.txt", "x => b.txt", "[ab].txt"] {
            std::fs::write(repo.0.join(name), "agent\n").unwrap();
        }
        record(&store, "s1", &cwd, &[" report.txt", "x => b.txt", "[ab].txt"]);
        for other in ["report.txt", "b.txt"] {
            std::fs::write(repo.0.join(other), "mine\n").unwrap();
        }
        assert_eq!(relatives(&store.status("s1", &cwd).unwrap()), vec![" report.txt", "[ab].txt", "x => b.txt"]);

        store.undo("s1", &cwd, Some("x => b.txt")).unwrap();
        store.undo("s1", &cwd, None).unwrap();

        let read = |name: &str| std::fs::read_to_string(repo.0.join(name)).unwrap();
        assert!(!repo.0.join("x => b.txt").exists());
        assert_eq!((read(" report.txt").as_str(), read("[ab].txt").as_str()), ("head\n", "head\n"));
        assert_eq!((read("report.txt").as_str(), read("b.txt").as_str()), ("mine\n", "mine\n"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn undo_restores_an_accented_name_in_both_spellings() {
        for decomposed in [false, true] {
            let repo = tmp("accents");
            assert!(init_git_commit(&repo.0, &[("é.txt", "head\n")]));
            std::fs::write(repo.0.join("cafe\u{301}.txt"), "head\n").unwrap();
            let setting = format!("core.precomposeunicode={}", !decomposed);
            assert!(git(&repo.0, &["-c", &setting, "add", "."]) && git(&repo.0, &["-c", &setting, "commit", "-m", "accents"]));
            assert!(git(&repo.0, &["config", "core.precomposeunicode", "true"]));
            let name = if decomposed { "cafe\u{301}.txt" } else { "caf\u{e9}.txt" };
            let cwd = repo.0.to_string_lossy().into_owned();
            let (_root, store) = store();
            store.ensure("s1", &cwd).unwrap();
            for file in [name, "é.txt"] {
                std::fs::write(repo.0.join(file), "agent\n").unwrap();
            }
            record(&store, "s1", &cwd, &[name, "é.txt"]);
            let status = store.status("s1", &cwd).unwrap();
            assert!(relatives(&status).contains(&name) && relatives(&status).contains(&"é.txt"), "{decomposed} {:?}", relatives(&status));
            store.undo("s1", &cwd, Some(name)).unwrap();
            store.undo("s1", &cwd, Some("é.txt")).unwrap();
            for file in [name, "é.txt"] {
                assert_eq!(std::fs::read_to_string(repo.0.join(file)).unwrap(), "head\n", "{decomposed} {file}");
            }
        }
    }

    #[test]
    fn undo_deletes_nothing_that_was_not_recorded_as_missing() {
        let repo = tmp("legacy-older");
        assert!(init_git_commit(&repo.0, &[("a.txt", "head\n")]));
        std::fs::write(repo.0.join(".env"), "mine\n").unwrap();
        assert!(revert_new_change(&repo.0, ".env").unwrap_err().contains("not known"));
        // A folder where a file was recorded: it can hold files nobody recorded.
        std::fs::create_dir(repo.0.join("made")).unwrap();
        std::fs::write(repo.0.join("made/mine.txt"), "mine\n").unwrap();
        assert!(remove_worktree(&repo.0, "made").is_err());
        assert!(repo.0.join(".env").exists() && repo.0.join("made/mine.txt").exists());
    }

    #[test]
    fn undo_in_a_project_inside_a_repository_restores_a_committed_file() {
        let repo = tmp("subfolder");
        std::fs::create_dir(repo.0.join("app")).unwrap();
        if !init_git_commit(&repo.0, &[("app/a.txt", "head\n")]) {
            return;
        }
        let project = repo.0.join("app");
        std::fs::write(project.join("a.txt"), "agent\n").unwrap();
        revert_new_change(&project, "a.txt").unwrap();
        assert_eq!(std::fs::read_to_string(project.join("a.txt")).unwrap(), "head\n");
    }

    #[test]
    fn undo_does_not_touch_untouched_user_files() {
        let repo = tmp("untouched");
        if !init_git_commit(&repo.0, &[("keep.txt", "head\n"), ("edit.txt", "head\n")]) {
            return;
        }
        std::fs::write(repo.0.join("keep.txt"), "user\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();

        std::fs::write(repo.0.join("edit.txt"), "agent\n").unwrap();
        std::fs::write(repo.0.join("created.txt"), "new\n").unwrap();
        record(&store, "s1", &cwd, &["edit.txt", "created.txt"]);

        let status = store.status("s1", &cwd).unwrap();
        assert_eq!(relatives(&status), vec!["created.txt", "edit.txt"]);

        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("keep.txt")).unwrap(),
            "user\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.0.join("edit.txt")).unwrap(),
            "head\n"
        );
        assert!(!repo.0.join("created.txt").exists());
    }

    #[test]
    fn ensure_is_idempotent_across_turns() {
        let repo = tmp("idempotent");
        if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
            return;
        }
        std::fs::write(repo.0.join("a.txt"), "user\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("a.txt"), "agent-1\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt"]);
        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("b.txt"), "agent-2\n").unwrap();
        record(&store, "s1", &cwd, &["b.txt"]);

        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "user\n"
        );
        assert!(!repo.0.join("b.txt").exists());
    }

    #[test]
    fn keep_clears_review_and_leaves_files() {
        let repo = tmp("keep");
        if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("a.txt"), "agent\n").unwrap();
        std::fs::write(repo.0.join("b.txt"), "new\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt", "b.txt"]);
        assert!(!store.status("s1", &cwd).unwrap().files.is_empty());

        store.keep("s1", &cwd, None).unwrap();
        assert!(store.status("s1", &cwd).unwrap().files.is_empty());
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "agent\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.0.join("b.txt")).unwrap(),
            "new\n"
        );
    }

    #[test]
    fn keep_one_file_then_undo_the_rest() {
        let repo = tmp("keep-one");
        if !init_git_commit(&repo.0, &[("a.txt", "head-a\n"), ("b.txt", "head-b\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("a.txt"), "agent-a\n").unwrap();
        std::fs::write(repo.0.join("b.txt"), "agent-b\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt", "b.txt"]);

        store.keep("s1", &cwd, Some("a.txt")).unwrap();
        let status = store.status("s1", &cwd).unwrap();
        assert_eq!(relatives(&status), vec!["b.txt"]);

        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "agent-a\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.0.join("b.txt")).unwrap(),
            "head-b\n"
        );
    }

    #[test]
    fn ensure_baselines_other_session_dirty_files() {
        let repo = tmp("ensure-baseline");
        if !init_git_commit(&repo.0, &[("plan.md", "old\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();

        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("plan.md"), "session-one\n").unwrap();
        record(&store, "s1", &cwd, &["plan.md"]);

        store.ensure("s2", &cwd).unwrap();
        assert!(store.status("s2", &cwd).unwrap().files.is_empty());
    }

    #[test]
    fn other_session_edits_do_not_appear_in_review() {
        let repo = tmp("two-sessions");
        if !init_git_commit(&repo.0, &[("plan.md", "old\n"), ("readme.md", "old\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();

        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("plan.md"), "session-one\n").unwrap();
        record(&store, "s1", &cwd, &["plan.md"]);
        assert_eq!(
            relatives(&store.status("s1", &cwd).unwrap()),
            vec!["plan.md"]
        );

        store.ensure("s2", &cwd).unwrap();
        std::fs::write(repo.0.join("readme.md"), "session-two\n").unwrap();
        record(&store, "s2", &cwd, &["readme.md"]);

        assert_eq!(
            relatives(&store.status("s1", &cwd).unwrap()),
            vec!["plan.md"]
        );
        assert_eq!(
            relatives(&store.status("s2", &cwd).unwrap()),
            vec!["readme.md"]
        );

        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("plan.md")).unwrap(),
            "old\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.0.join("readme.md")).unwrap(),
            "session-two\n"
        );
    }

    #[test]
    fn read_only_session_has_no_changes_when_another_session_edits() {
        let repo = tmp("read-only-session");
        if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("writer", &cwd).unwrap();
        store.ensure("reader", &cwd).unwrap();

        store.prepare("writer", &cwd, &["app.ts".into()]).unwrap();
        std::fs::write(repo.0.join("app.ts"), "writer\n").unwrap();
        store.capture("writer", &cwd, &["app.ts".into()]).unwrap();

        assert_eq!(
            relatives(&store.status("writer", &cwd).unwrap()),
            vec!["app.ts"]
        );
        assert!(store.status("reader", &cwd).unwrap().files.is_empty());
    }

    #[test]
    fn status_counts_only_the_session_delta_from_its_pre_edit_snapshot() {
        let repo = tmp("session-counts");
        if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
            return;
        }
        std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
        std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\nagent\n").unwrap();
        store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

        let status = store.status("s1", &cwd).unwrap();
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].additions, 1);
        assert_eq!(status.files[0].deletions, 0);
        assert!(status.files[0].exact);
        assert!(status.files[0].undoable);
        assert_eq!(status.files[0].path, path_to_js(&repo.0.join("app.ts")));

        let diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
        assert_eq!(diff.original, "user-one\nuser-two\n");
        assert_eq!(diff.current, "user-one\nuser-two\nagent\n");
        assert_eq!(diff.path, path_to_js(&repo.0.join("app.ts")));

        // Review remains the captured session result, not a later shared
        // working-tree state.
        std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\nagent\nother\n").unwrap();
        let diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
        assert_eq!(diff.current, "user-one\nuser-two\nagent\n");
    }

    #[test]
    fn shared_file_keeps_session_scoped_review_but_disables_unsafe_undo() {
        let repo = tmp("shared-file");
        if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        store.ensure("s2", &cwd).unwrap();

        store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
        std::fs::write(repo.0.join("app.ts"), "session-one\n").unwrap();
        store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

        store.prepare("s2", &cwd, &["app.ts".into()]).unwrap();
        std::fs::write(repo.0.join("app.ts"), "session-one\nsession-two\n").unwrap();
        store.capture("s2", &cwd, &["app.ts".into()]).unwrap();

        let s1 = store.status("s1", &cwd).unwrap();
        let s2 = store.status("s2", &cwd).unwrap();
        assert!(s1.files[0].exact);
        assert!(s2.files[0].exact);
        assert_eq!((s1.files[0].additions, s1.files[0].deletions), (1, 1));
        assert_eq!((s2.files[0].additions, s2.files[0].deletions), (1, 0));
        assert!(!s1.files[0].undoable);
        assert!(!s2.files[0].undoable);
        let s1_diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
        assert_eq!(s1_diff.original, "head\n");
        assert_eq!(s1_diff.current, "session-one\n");
        let s2_diff = store.file_diff("s2", &cwd, "app.ts").unwrap();
        assert_eq!(s2_diff.original, "session-one\n");
        assert_eq!(s2_diff.current, "session-one\nsession-two\n");
        assert!(store.undo("s1", &cwd, None).is_err());
        assert_eq!(
            std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
            "session-one\nsession-two\n"
        );

        // Accepting s1 releases its ownership without touching the file. The
        // second session can then safely undo back to the contents it started
        // from, preserving s1's accepted line.
        store.keep("s1", &cwd, None).unwrap();
        assert!(store.status("s2", &cwd).unwrap().files[0].undoable);
        store.undo("s2", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
            "session-one\n"
        );
    }

    #[test]
    fn undo_refuses_a_file_changed_after_the_session_edit() {
        let repo = tmp("changed-after");
        if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
        std::fs::write(repo.0.join("app.ts"), "agent\n").unwrap();
        store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

        std::fs::write(repo.0.join("app.ts"), "agent\nother\n").unwrap();

        assert!(!store.status("s1", &cwd).unwrap().files[0].undoable);
        assert!(store.undo("s1", &cwd, None).is_err());
        assert_eq!(
            std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
            "agent\nother\n"
        );
    }

    #[test]
    fn capture_missing_path_lets_non_git_undo_delete() {
        let project = tmp("nongit");
        let cwd = project.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        store
            .prepare(
                "s1",
                &cwd,
                &[project.0.join("made.txt").to_string_lossy().into_owned()],
            )
            .unwrap();
        std::fs::write(project.0.join("made.txt"), "hello\n").unwrap();
        store
            .capture(
                "s1",
                &cwd,
                &[project.0.join("made.txt").to_string_lossy().into_owned()],
            )
            .unwrap();
        assert_eq!(
            relatives(&store.status("s1", &cwd).unwrap()),
            vec!["made.txt"]
        );
        store.undo("s1", &cwd, None).unwrap();
        assert!(!project.0.join("made.txt").exists());
    }

    #[test]
    fn ante_changes_in_two_repositories_can_be_kept_independently() {
        let home = tmp("ante-multiple-repos");
        for name in ["a", "b"] {
            let repo = home.0.join(name);
            std::fs::create_dir(&repo).unwrap();
            assert!(init_git_commit(&repo, &[("file.txt", "old\n")]));
        }
        let cwd = home.0.to_string_lossy().into_owned();
        let paths: Vec<String> = ["a/file.txt", "b/file.txt"]
            .into_iter()
            .map(|path| home.0.join(path).to_string_lossy().into_owned())
            .collect();
        let (_root, store) = store();
        store.begin_turn("ante", &cwd, "turn").unwrap();
        store.prepare("ante", &cwd, &paths).unwrap();
        for path in &paths {
            std::fs::write(path, "ante change\n").unwrap();
        }
        store.capture("ante", &cwd, &paths).unwrap();
        store.finish_turn("ante", &cwd, "turn").unwrap();
        assert_eq!(
            relatives(&store.status("ante", &cwd).unwrap()),
            vec!["a/file.txt", "b/file.txt"]
        );
        store.keep("ante", &cwd, Some("a/file.txt")).unwrap();
        assert_eq!(
            relatives(&store.status("ante", &cwd).unwrap()),
            vec!["b/file.txt"]
        );
        assert_eq!(std::fs::read_to_string(&paths[1]).unwrap(), "ante change\n");
    }

    #[test]
    fn late_capture_is_not_attributed_to_the_session() {
        let repo = tmp("late-capture");
        if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();
        std::fs::write(repo.0.join("a.txt"), "agent\n").unwrap();
        store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
        assert!(store.status("s1", &cwd).unwrap().files.is_empty());
        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "agent\n"
        );

        // A later structured edit in that same session replaces the
        // untrusted completion-only claim with a real boundary.
        store.ensure("s1", &cwd).unwrap();
        store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
        store.prepare("s1", &cwd, &["a.txt".into()]).unwrap();
        std::fs::write(repo.0.join("a.txt"), "same-session-valid\n").unwrap();
        store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
        assert!(store.status("s1", &cwd).unwrap().files[0].undoable);
        store.undo("s1", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "agent\n"
        );

        // An old/unprepared claim is not ownership and must not block a later
        // session that recorded a trustworthy before/after pair.
        store.ensure("s2", &cwd).unwrap();
        store.prepare("s2", &cwd, &["a.txt".into()]).unwrap();
        std::fs::write(repo.0.join("a.txt"), "second-session\n").unwrap();
        store.capture("s2", &cwd, &["a.txt".into()]).unwrap();
        assert!(store.status("s2", &cwd).unwrap().files[0].undoable);
        store.undo("s2", &cwd, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
            "agent\n"
        );
    }

    #[test]
    fn committed_session_changes_leave_review() {
        let repo = tmp("committed");
        if !init_git_commit(&repo.0, &[("edit.txt", "head\n"), ("delete.txt", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();

        std::fs::write(repo.0.join("edit.txt"), "agent\n").unwrap();
        std::fs::write(repo.0.join("created.txt"), "new\n").unwrap();
        std::fs::remove_file(repo.0.join("delete.txt")).unwrap();
        record(
            &store,
            "s1",
            &cwd,
            &["edit.txt", "created.txt", "delete.txt"],
        );
        assert_eq!(
            relatives(&store.status("s1", &cwd).unwrap()),
            vec!["created.txt", "delete.txt", "edit.txt"]
        );

        assert!(git(&repo.0, &["add", "-A"]));
        assert!(git(&repo.0, &["commit", "-m", "agent changes"]));
        assert!(store.status("s1", &cwd).unwrap().files.is_empty());
    }

    #[test]
    fn deleting_untracked_baseline_still_needs_review() {
        let repo = tmp("delete-untracked");
        if !init_git_commit(&repo.0, &[("tracked.txt", "head\n")]) {
            return;
        }
        std::fs::write(repo.0.join("loose.txt"), "user\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();

        std::fs::remove_file(repo.0.join("loose.txt")).unwrap();
        record(&store, "s1", &cwd, &["loose.txt"]);
        assert_eq!(
            relatives(&store.status("s1", &cwd).unwrap()),
            vec!["loose.txt"]
        );
    }

    #[test]
    fn session_stats_match_git_not_edit_churn() {
        let repo = tmp("stats-churn");
        if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
            return;
        }
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();

        std::fs::write(repo.0.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt"]);
        std::fs::write(repo.0.join("a.txt"), "head\nworld\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt"]);

        let stats = store.stats_for_sessions(&cwd, &["s1".into()]).unwrap();
        let s1 = stats.get("s1").expect("s1 stats");
        assert_eq!(s1.files, 1);
        assert_eq!(s1.additions, 1);
        assert_eq!(s1.deletions, 0);
    }

    #[test]
    fn session_stats_are_scoped_to_touched_files() {
        let repo = tmp("stats-scoped");
        if !init_git_commit(&repo.0, &[("a.txt", "a\n"), ("b.txt", "b\n")]) {
            return;
        }
        std::fs::write(repo.0.join("b.txt"), "user\n").unwrap();
        let cwd = repo.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("s1", &cwd).unwrap();

        std::fs::write(repo.0.join("a.txt"), "a\nA\n").unwrap();
        record(&store, "s1", &cwd, &["a.txt"]);

        let stats = store.stats_for_sessions(&cwd, &["s1".into()]).unwrap();
        let s1 = stats.get("s1").expect("s1 stats");
        assert_eq!(s1.files, 1);
        assert_eq!(s1.additions, 1);
        assert_eq!(s1.deletions, 0);
        assert_eq!(relatives(&store.status("s1", &cwd).unwrap()), vec!["a.txt"]);
    }

    #[test]
    fn isolated_worker_delta_applies_idempotently_to_matching_baseline() {
        let source = tmp("apply-source");
        let target = tmp("apply-target");
        if !init_git_commit(&source.0, &[("a.txt", "head\n")]) {
            return;
        }
        let source_path = source.0.to_string_lossy().into_owned();
        let target_path = target.0.to_string_lossy().into_owned();
        if !git(&source.0, &["clone", &source_path, &target_path]) {
            return;
        }
        std::fs::write(source.0.join("a.txt"), "user baseline\n").unwrap();
        std::fs::write(target.0.join("a.txt"), "user baseline\n").unwrap();
        let from = source.0.to_string_lossy().into_owned();
        let to = target.0.to_string_lossy().into_owned();
        let (_root, store) = store();

        store.ensure("worker", &from).unwrap();
        assert!(store.cleanup_safe("worker", &from).unwrap());
        store.prepare("worker", &from, &["a.txt".into()]).unwrap();
        std::fs::write(source.0.join("a.txt"), "worker result\n").unwrap();
        store.capture("worker", &from, &["a.txt".into()]).unwrap();
        assert!(!store.cleanup_safe("worker", &from).unwrap());

        let applied = store.apply("worker", &from, &to).unwrap();
        assert_eq!(applied.files, ["a.txt"]);
        assert_eq!(applied.already_applied, 0);
        assert_eq!(
            std::fs::read_to_string(target.0.join("a.txt")).unwrap(),
            "worker result\n"
        );
        let retried = store.apply("worker", &from, &to).unwrap();
        assert_eq!(retried.already_applied, 1);
    }

    /// A project, a copy of it for the lead, and a worker that has written `a.txt`.
    fn worker_and_lead(tag: &str) -> (Tmp, Tmp, String, String) {
        let (source, target) = (tmp(tag), tmp(&format!("{tag}-lead")));
        assert!(init_git_commit(&source.0, &[("a.txt", "head\n")]));
        let paths = [&source, &target].map(|dir| dir.0.to_string_lossy().into_owned());
        assert!(git(&source.0, &["clone", &paths[0], &paths[1]]));
        let [from, to] = paths;
        (source, target, from, to)
    }

    #[test]
    fn a_result_that_the_lead_went_on_with_can_be_accepted_again() {
        let (source, target, from, to) = worker_and_lead("onward");
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        store.prepare("worker", &from, &["a.txt".into()]).unwrap();
        std::fs::write(source.0.join("a.txt"), "worker\n").unwrap();
        store.capture("worker", &from, &["a.txt".into()]).unwrap();
        store.apply("worker", &from, &to).unwrap();
        let lead = target.0.join("a.txt");
        std::fs::write(&lead, "worker\nlead\n").unwrap();
        assert_eq!(store.apply("worker", &from, &to).unwrap().already_applied, 1);
        assert_eq!(std::fs::read_to_string(&lead).unwrap(), "worker\nlead\n");
        // Taken back there, the worker has the only copy.
        std::fs::write(&lead, "head\n").unwrap();
        assert!(store.apply("worker", &from, &to).unwrap_err().contains("from before it again"));
        assert_eq!(std::fs::read_to_string(&lead).unwrap(), "head\n");
    }

    #[test]
    fn what_is_staged_does_not_stop_an_integration() {
        let (source, target, from, to) = worker_and_lead("staged");
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        store.prepare("worker", &from, &["a.txt".into()]).unwrap();
        std::fs::write(source.0.join("a.txt"), "staged\n").unwrap();
        assert!(git(&source.0, &["add", "a.txt"]));
        std::fs::write(source.0.join("a.txt"), "newest\n").unwrap();
        store.capture("worker", &from, &["a.txt".into()]).unwrap();
        store.apply("worker", &from, &to).unwrap();
        assert_eq!(std::fs::read_to_string(target.0.join("a.txt")).unwrap(), "newest\n");
    }

    #[test]
    fn what_a_worker_wrote_after_its_integration_is_brought_in_too() {
        let (source, target, from, to) = worker_and_lead("again");
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        let write = |text: &str| {
            store.prepare("worker", &from, &["a.txt".into()]).unwrap();
            std::fs::write(source.0.join("a.txt"), text).unwrap();
            store.capture("worker", &from, &["a.txt".into()]).unwrap();
        };
        let lead = || std::fs::read_to_string(target.0.join("a.txt")).unwrap();
        for text in ["one\n", "two\n", "head\n", "three\n"] {
            write(text);
            store.apply("worker", &from, &to).unwrap();
            assert_eq!(lead(), text);
        }
        // Back at the start is a change by now as well.
        write("head\n");
        assert!(!store.cleanup_safe("worker", &from).unwrap());
        std::fs::write(target.0.join("a.txt"), "lead\n").unwrap();
        let error = store.apply("worker", &from, &to).unwrap_err();
        assert!(error.contains("went on writing after its result was brought in"), "{error}");
        assert_eq!(lead(), "lead\n");
    }

    #[test]
    fn a_worker_with_a_checked_out_submodule_is_not_integrated() {
        let source = tmp("apply-submodule");
        assert!(init_git_commit(&source.0, &[("a.txt", "head\n")]));
        let lib = source.0.join("lib");
        std::fs::create_dir(&lib).unwrap();
        assert!(git(&source.0, &["update-index", "--add", "--cacheinfo", &format!("160000,{},lib", "1".repeat(40))]));
        assert!(git(&source.0, &["commit", "-m", "link"]));
        let from = source.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        assert!(store.cleanup_safe("worker", &from).unwrap());
        assert!(git(&lib, &["init"]));
        std::fs::write(lib.join("work.txt"), "work\n").unwrap();
        assert!(!store.cleanup_safe("worker", &from).unwrap());
        let lead = tmp("apply-submodule-lead");
        let to = lead.0.to_string_lossy().into_owned();
        assert!(git(&source.0, &["clone", &from, &to]));
        let error = store.apply("worker", &from, &to).unwrap_err();
        assert!(error.contains("integrate lib"), "{error}");
    }

    #[test]
    fn a_file_saved_in_the_lead_while_a_worker_is_integrated_is_kept() {
        let source = tmp("apply-race-source");
        let target = tmp("apply-race-target");
        let names = ["a.txt", "b.txt", "c.txt"];
        assert!(init_git_commit(&source.0, &names.map(|name| (name, "head\n"))));
        let from = source.0.to_string_lossy().into_owned();
        let to = target.0.to_string_lossy().into_owned();
        assert!(git(&source.0, &["clone", &from, &to]));
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        let paths = names.map(String::from);
        store.prepare("worker", &from, &paths).unwrap();
        for name in names {
            std::fs::write(source.0.join(name), "worker\n").unwrap();
        }
        store.capture("worker", &from, &paths).unwrap();
        // Saved after the first look at all of them.
        let error = store
            .apply_with("worker", &from, &to, |name| {
                if name == "b.txt" {
                    std::fs::write(target.0.join("b.txt"), "mine\n").unwrap();
                }
            })
            .unwrap_err();
        assert!(error.contains("integrate b.txt") && error.contains("Already written there: a.txt."), "{error}");
        let read = |name: &str| std::fs::read_to_string(target.0.join(name)).unwrap();
        assert_eq!(names.map(read), ["worker\n", "mine\n", "head\n"]);
        // With theirs back, a retry finishes.
        std::fs::write(target.0.join("b.txt"), "head\n").unwrap();
        assert_eq!(store.apply("worker", &from, &to).unwrap().already_applied, 1);
        assert_eq!(names.map(read), ["worker\n"; 3]);
    }

    #[test]
    fn isolated_worker_integration_keeps_both_sides_on_conflict_or_unknown_edit() {
        let source = tmp("apply-conflict-source");
        let target = tmp("apply-conflict-target");
        if !init_git_commit(&source.0, &[("a.txt", "head\n")]) {
            return;
        }
        let source_path = source.0.to_string_lossy().into_owned();
        let target_path = target.0.to_string_lossy().into_owned();
        if !git(&source.0, &["clone", &source_path, &target_path]) {
            return;
        }
        let from = source.0.to_string_lossy().into_owned();
        let to = target.0.to_string_lossy().into_owned();
        let (_root, store) = store();
        store.ensure("worker", &from).unwrap();
        store.prepare("worker", &from, &["a.txt".into()]).unwrap();
        std::fs::write(source.0.join("a.txt"), "worker\n").unwrap();
        store.capture("worker", &from, &["a.txt".into()]).unwrap();
        std::fs::write(target.0.join("a.txt"), "lead changed\n").unwrap();

        let conflict = store.apply("worker", &from, &to).unwrap_err();
        assert!(conflict.contains("lead checkout changed"));
        assert_eq!(
            std::fs::read_to_string(source.0.join("a.txt")).unwrap(),
            "worker\n"
        );
        assert_eq!(
            std::fs::read_to_string(target.0.join("a.txt")).unwrap(),
            "lead changed\n"
        );

        std::fs::write(source.0.join("unreported.txt"), "unknown\n").unwrap();
        assert!(!store.cleanup_safe("worker", &from).unwrap());
        assert!(store
            .apply("worker", &from, &to)
            .unwrap_err()
            .contains("not captured"));
    }

    #[test]
    fn rejects_invalid_session_id() {
        let err = validate_id("../x", "session").unwrap_err();
        assert!(err.contains("Invalid"));
    }
}
