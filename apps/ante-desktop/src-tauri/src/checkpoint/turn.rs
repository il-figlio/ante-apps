//! Git-backed recordings of workspace changes during a turn. These snapshots
//! record what changed. Shared reviews require successful edit evidence for
//! each displayed file, without inferring which process owns individual lines.
use super::*;
use std::io::Write;

#[cfg(test)]
mod tests;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedTurn {
    id: String,
    before: Option<String>,
    after: Option<String>,
    head: Option<String>,
    shared: bool,
    error: Option<String>,
    #[serde(default)]
    dismissed: BTreeSet<String>,
    /// Files reported by this session's successful structured edit tools.
    /// Older shared snapshots have no attribution evidence and stay out of the card.
    #[serde(default)]
    edited: BTreeSet<String>,
    /// What Git ignored when the turn began, and the repositories inside the project, folders with a `/` at the end. `before` does not have these files. None:
    /// an older version recorded the turn, or the list could not be read.
    #[serde(default)]
    ignored: Option<BTreeSet<String>>,
    /// When that was, in nanoseconds since 1970. A file that was only moved keeps its older creation time.
    #[serde(default)]
    started: Option<u64>,
}

#[derive(Serialize, Deserialize)]
struct TurnReview {
    cwd: String,
    repo: String,
    active: Option<RecordedTurn>,
    latest: Option<RecordedTurn>,
}

#[derive(Serialize, Deserialize)]
struct SavedTurn {
    cwd: String,
    repo: String,
    turn: RecordedTurn,
}

#[derive(Clone, PartialEq, Eq)]
struct Blob {
    mode: String,
    oid: String,
}

struct Change {
    relative: String,
    before: Option<Blob>,
    after: Option<Blob>,
    status: String,
    additions: i64,
    deletions: i64,
}

/// Older turns' checkpoints are dropped: each keeps file contents alive in the
/// user's repository, and only the latest turn can be reviewed or undone.
const KEPT_TURNS: usize = 50;

impl CheckpointStore {
    pub(super) fn begin_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        let discovered = run_git(&root, &["rev-parse", "--show-toplevel"]);
        if let Err(error) = &discovered {
            if error.contains("not a git repository")
                && read_review(&self.session_dir(session_id))?.is_none()
            {
                // Preserve structured-edit review for folders without Git.
                return self.ensure(session_id, cwd);
            }
        }
        let dir = self.session_dir(session_id);
        let mut review = read_review(&dir)?
            .filter(|saved| saved.cwd == path_to_js(&root))
            .unwrap_or(TurnReview {
                cwd: path_to_js(&root),
                repo: String::new(),
                active: None,
                latest: None,
            });
        if let Some(pending) = review.active.as_mut().filter(|turn| turn.before.is_some() && turn.error.is_none()) {
            // A quit, a crash or a reload cut it short, and the person may have worked here since. It is closed as a
            // record of its own that cannot be undone, and this turn begins with the files as they are now.
            pending.shared = true;
            pending.head = None;
            let id = pending.id.clone();
            write_review(&dir, &review)?;
            self.finish_turn(session_id, cwd, &id)?;
            review = read_review(&dir)?.ok_or("Missing interrupted turn review")?;
        }
        let mut turn = RecordedTurn {
            id: id.into(),
            before: None,
            after: None,
            head: head_at_start(|| read_head(&root)),
            shared: false,
            error: None,
            dismissed: BTreeSet::new(),
            edited: BTreeSet::new(),
            ignored: None,
            started: None,
        };
        // Publish the pending state first. A failed baseline must not leave the
        // previous turn's card underneath the new response.
        review.active = Some(turn.clone());
        write_review(&dir, &review)?;
        let capture = (|| {
            review.repo = String::from_utf8(discovered?)
                .map_err(|e| e.to_string())?
                .trim_end_matches(['\r', '\n'])
                .to_string();
            // Shared checkouts can include another session's writes. Keep the
            // recorded diff exact, but never offer to restore those turns.
            for (other_dir, mut other) in self.active_turns(&root, session_id)? {
                turn.shared = true;
                if let Some(active) = other.active.as_mut() {
                    active.shared = true;
                }
                write_review(&other_dir, &other)?;
            }
            let reference = turn_ref(session_id, id, "before");
            let mut ignored = None;
            let oid = capture_workspace(&root, &reference, Some(&mut ignored))?;
            turn.ignored = ignored;
            // After the capture: what appeared during it and is not in it is not the turn's work.
            turn.started = nanos(std::time::SystemTime::now());
            Ok(oid)
        })();
        match capture {
            Ok(oid) => turn.before = Some(oid),
            Err(error) => turn.error = Some(without_question(error)),
        }
        review.active = Some(turn.clone());
        write_review(&dir, &review)?;
        match turn.error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub(super) fn finish_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let dir = self.session_dir(session_id);
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(());
        };
        let Some(mut turn) = review.active.take().filter(|turn| turn.id == id) else {
            return Ok(());
        };
        if turn.before.is_some() {
            match capture_workspace(Path::new(&review.cwd), &turn_ref(session_id, id, "after"), None) {
                Ok(oid) => turn.after = Some(oid),
                Err(error) => turn.error = Some(without_question(error)),
            }
        }
        let error = turn.error.clone();
        write_json(
            &dir.join("turns").join(format!("{id}.json")),
            &SavedTurn {
                cwd: review.cwd.clone(),
                repo: review.repo.clone(),
                turn: turn.clone(),
            },
        )?;
        review.latest = Some(turn);
        write_review(&dir, &review)?;
        // The finished turn is saved either way; a failed cleanup is retried next turn.
        let _ = forget_old_turns(&dir, session_id, id);
        match error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub(super) fn has_turn_review(&self, session_id: &str, cwd: &str) -> Result<bool, String> {
        Ok(self.matching_turn_review(session_id, cwd)?.is_some())
    }

    pub(super) fn capture_turn_paths(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<bool, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(false);
        };
        let Some(active) = review.active.as_mut() else {
            // Late tool events must not change the last completed turn.
            return Ok(true);
        };
        let workspace = project_root(cwd)?;
        let mut dirty = false;
        for path in paths {
            if let Ok(relative) = resolve_edit_path(&workspace, Path::new(&review.cwd), path) {
                dirty |= active.edited.insert(relative);
            }
        }
        if dirty {
            write_review(&self.session_dir(session_id), &review)?;
        }
        Ok(true)
    }

    /// Repair the interrupted-turn state left by versions that replaced its
    /// baseline on Continue. Only transcript-confirmed edits can be recovered.
    pub(super) fn recover_orphaned_turn(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(());
        };
        if review.active.is_some() {
            return Ok(());
        }
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        if !turn.edited.is_empty() || !changes(root, turn)?.is_empty() {
            return Ok(());
        }
        let workspace = project_root(cwd)?;
        let edited: BTreeSet<_> = paths
            .iter()
            .filter_map(|path| resolve_edit_path(&workspace, root, path).ok())
            .collect();
        if edited.is_empty() {
            return Ok(());
        }
        let prefix = format!("{}{session_id}/", crate::desktop_storage::CHECKPOINT_REFS);
        let refs = run_git(
            root,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname) %(objectname)",
                &prefix,
            ],
        )?;
        let refs: Vec<_> = String::from_utf8_lossy(&refs)
            .lines()
            .filter_map(|line| {
                line.split_once(' ')
                    .map(|(name, oid)| (name.to_string(), oid.to_string()))
            })
            .collect();
        let names: HashSet<_> = refs.iter().map(|(name, _)| name.as_str()).collect();
        let dir = self.session_dir(session_id);
        for (reference, before) in &refs {
            let Some(id) = reference
                .strip_prefix(&prefix)
                .and_then(|name| name.strip_suffix("/before"))
            else {
                continue;
            };
            if id == turn.id
                || names.contains(turn_ref(session_id, id, "after").as_str())
                || dir.join("turns").join(format!("{id}.json")).exists()
            {
                continue;
            }
            validate_id(id, "turn")?;
            let mut recovered = turn.clone();
            recovered.before = Some(before.clone());
            recovered.edited = edited.clone();
            // The orphan lost its original HEAD and overlap metadata. Review
            // remains available, but recovery must never make Undo available.
            recovered.head = None;
            recovered.shared = true;
            if !changes(root, &recovered)?
                .iter()
                .any(|change| edited.contains(&change.relative))
            {
                continue;
            }
            let mut archived = recovered.clone();
            archived.id = id.into();
            for saved in [archived, recovered.clone()] {
                write_json(
                    &dir.join("turns").join(format!("{}.json", saved.id)),
                    &SavedTurn {
                        cwd: review.cwd.clone(),
                        repo: review.repo.clone(),
                        turn: saved,
                    },
                )?;
            }
            review.latest = Some(recovered);
            return write_review(&dir, &review);
        }
        Ok(())
    }

    fn matching_turn_review(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<TurnReview>, String> {
        let Some(review) = read_review(&self.session_dir(session_id))? else {
            return Ok(None);
        };
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        Ok((review.cwd == path_to_js(&root)).then_some(review))
    }

    fn active_turns(
        &self,
        root: &Path,
        except: &str,
    ) -> Result<Vec<(PathBuf, TurnReview)>, String> {
        let root = review_comparison_path(root);
        let mut active = Vec::new();
        if !self.root.exists() {
            return Ok(active);
        }
        for entry in std::fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_name() == except {
                continue;
            }
            if let Some(review) = read_review(&entry.path())? {
                let other = review_comparison_path(Path::new(&review.cwd));
                if review.active.is_some() && (root.starts_with(&other) || other.starts_with(&root))
                {
                    active.push((entry.path(), review));
                }
            }
        }
        Ok(active)
    }

    pub(super) fn turn_status(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = PathBuf::from(&review.cwd);
        let read = read_head(&root);
        if let Err(error) = &read {
            log_git_failure("status_head", error);
        }
        let head_known = read.is_ok();
        let head = read.ok().flatten();
        let recorded = changes(&root, turn)?;
        let resolved = resolved_turn_paths(&root, turn, &recorded, head.as_deref())?;
        if !resolved.is_empty() {
            // Dismiss accepted work durably so later edits cannot resurrect
            // this turn's card. Its saved snapshots remain available to review.
            review.latest.as_mut().unwrap().dismissed.extend(resolved);
            write_review(&self.session_dir(session_id), &review)?;
        }
        let turn = completed_turn(&review)?;
        let can_restore =
            !turn.shared && head_known && head == turn.head && self.active_turns(&root, session_id)?.is_empty();
        let files = recorded
            .into_iter()
            .filter(|change| !turn.dismissed.contains(&change.relative))
            .filter(|change| !turn.shared || turn.edited.contains(&change.relative))
            .map(|change| {
                let why = maybe_older(&root, turn, &change);
                let undoable = why.is_none() && can_restore && restorable(&root, &change);
                CheckpointFile {
                    recorded: turn.edited.contains(&change.relative),
                    path: path_to_js(&root.join(&change.relative)),
                    relative: change.relative,
                    status: change.status,
                    additions: change.additions,
                    deletions: change.deletions,
                    exact: true,
                    undoable,
                    why: why.map(str::to_string),
                }
            })
            .collect();
        Ok(Some(CheckpointStatus { files, trashed: Vec::new() }))
    }

    pub(super) fn turn_file_diff(
        &self,
        session_id: &str,
        cwd: &str,
        relative: &str,
    ) -> Result<Option<CheckpointFileDiff>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let relative = resolve_turn_path(relative)?;
        let change = changes(root, turn)?
            .into_iter()
            .find(|change| change.relative == relative)
            .ok_or("This file did not change during the recorded turn")?;
        let original = read_blob(root, change.before.as_ref())?;
        let current = read_blob(root, change.after.as_ref())?;
        let too_large =
            matches!(original, FileState::Skipped) || matches!(current, FileState::Skipped);
        let binary = state_is_binary(&original) || state_is_binary(&current);
        let (original, current) = if too_large || binary {
            (String::new(), String::new())
        } else {
            (state_text(original), state_text(current))
        };
        Ok(Some(CheckpointFileDiff {
            path: path_to_js(&root.join(&relative)),
            relative,
            status: change.status,
            original,
            current,
            binary,
            too_large,
        }))
    }

    pub(super) fn keep_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let recorded = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let dismissed = match relative {
            Some(relative) => vec![resolve_turn_path(relative)?],
            None => changes(root, recorded)?
                .into_iter()
                .map(|change| change.relative)
                .collect(),
        };
        review.latest.as_mut().unwrap().dismissed.extend(dismissed);
        write_review(&self.session_dir(session_id), &review)?;
        self.turn_status(session_id, cwd)
    }

    pub(super) fn undo_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        self.undo_turn_with(session_id, cwd, relative, |_| ())
    }

    /// `at`: called before each file is looked at for the last time.
    fn undo_turn_with(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
        mut at: impl FnMut(&str),
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        crate::git_settings::ask_first(Path::new(&review.cwd))?;
        let status = self.turn_status(session_id, cwd)?.unwrap();
        let root = Path::new(&review.cwd);
        let relative = relative.map(resolve_turn_path).transpose()?;
        let selected: Vec<_> = status
            .files
            .iter()
            .filter(|file| {
                relative
                    .as_ref()
                    .is_none_or(|relative| *relative == file.relative)
            })
            .collect();
        // With all of them, those that may be older stay and the rest goes back.
        let (left, selected): (Vec<_>, Vec<_>) = selected.into_iter().partition(|file| file.why.is_some());
        if let Some(file) = left.first().filter(|_| selected.is_empty()) {
            return Err(format!("Cannot safely undo {}: {}", file.relative, file.why.as_deref().unwrap_or_default()));
        }
        if selected.iter().any(|file| !file.undoable) {
            return Err("Cannot safely undo this turn: the workspace was shared, the branch moved, or a recorded file changed afterward".into());
        }
        let turn = completed_turn(&review)?;
        let selected: HashSet<_> = selected.iter().map(|file| file.relative.as_str()).collect();
        let changes: Vec<_> = changes(root, turn)?
            .into_iter()
            .filter(|change| selected.contains(change.relative.as_str()))
            .collect();
        // Validate all paths again before restoring any, preserving later edits
        // and refusing symlink traversal. The user's Git index is never reset.
        if changes.iter().any(|change| !restorable(root, change)) {
            return Err("Cannot safely undo: a recorded file changed after the checkpoint".into());
        }
        let (mut undone, mut kept, mut trashed) = (Vec::new(), Vec::new(), Vec::new());
        {
            // The app's own saves wait. One that came before is seen here.
            let _one = crate::fs::hold_text_writes();
            for change in &changes {
                at(&change.relative);
                let result = if !restorable(root, change) {
                    Err("it changed meanwhile".to_string())
                } else if let Err(why) = keep_what_git_lacks(root, change, &mut trashed) {
                    Err(why)
                } else if change.before.is_some() {
                    run_git(
                        root,
                        &[
                            "restore",
                            "--source",
                            turn.before.as_deref().unwrap(),
                            "--worktree",
                            "--",
                            &change.relative,
                        ],
                    )
                    .map(|_| ())
                    .map_err(|why| match trashed.last() == Some(&change.relative) {
                        true => format!("it is in the Trash now, and its earlier version could not be written: {why}"),
                        false => why,
                    })
                } else if trashed.last() == Some(&change.relative) {
                    Ok(())
                } else {
                    std::fs::remove_file(root.join(&change.relative)).map_err(|e| e.to_string())
                };
                match result {
                    Ok(()) => undone.push(change.relative.clone()),
                    Err(why) => kept.push((change.relative.clone(), why)),
                }
            }
        }
        if !kept.is_empty() || !left.is_empty() {
            // What is undone leaves the review, so that the rest can be tried again.
            let mut review = self.matching_turn_review(session_id, cwd)?.ok_or("The turn is no longer recorded")?;
            if let Some(turn) = review.latest.as_mut() {
                turn.dismissed.extend(undone.iter().cloned());
            }
            write_review(&self.session_dir(session_id), &review)?;
            if !kept.is_empty() {
                let trash = if trashed.is_empty() { String::new() } else { format!(" In the Trash: {}.", trashed.join(", ")) };
                return Err(format!("{}{trash}", partly_undone(&undone, &kept)));
            }
            return Ok(self.turn_status(session_id, cwd)?.map(|status| CheckpointStatus { trashed, ..status }));
        }
        let status = self.keep_turn(session_id, cwd, relative.as_deref())?;
        Ok(status.map(|status| CheckpointStatus { trashed, ..status }))
    }

    pub(super) fn forget_turns(&self, session_id: &str) -> Result<(), String> {
        let dir = self.session_dir(session_id);
        let mut repos = BTreeSet::new();
        if let Some(review) = read_review(&dir)? {
            repos.insert(review.repo);
        }
        let history = dir.join("turns");
        if history.exists() {
            for entry in std::fs::read_dir(history).map_err(|e| e.to_string())? {
                let saved: SavedTurn = serde_json::from_slice(
                    &std::fs::read(entry.map_err(|e| e.to_string())?.path())
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                repos.insert(saved.repo);
            }
        }
        let prefix = format!("{}{session_id}/", crate::desktop_storage::CHECKPOINT_REFS);
        for repo in repos {
            if !Path::new(&repo).is_dir() {
                continue;
            }
            let refs = run_git(
                Path::new(&repo),
                &["for-each-ref", "--format=%(refname)", &prefix],
            )?;
            for reference in String::from_utf8_lossy(&refs)
                .lines()
                .filter(|reference| reference.starts_with(&prefix))
            {
                run_git(Path::new(&repo), &["update-ref", "-d", reference])?;
            }
        }
        Ok(())
    }
}

/// Drops the oldest saved turns past `KEPT_TURNS`, never `current`.
fn forget_old_turns(dir: &Path, session_id: &str, current: &str) -> Result<(), String> {
    let mut saved = Vec::new();
    for entry in std::fs::read_dir(dir.join("turns")).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        if path.extension().is_some_and(|kind| kind == "json") && id != current {
            let written = std::fs::metadata(&path)
                .and_then(|file| file.modified())
                .map_err(|e| e.to_string())?;
            saved.push((written, id.to_owned(), path));
        }
    }
    saved.sort();
    let excess = (saved.len() + 1).saturating_sub(KEPT_TURNS);
    for (_, id, path) in saved.into_iter().take(excess) {
        validate_id(&id, "turn")?;
        let turn: SavedTurn =
            serde_json::from_slice(&std::fs::read(&path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        if Path::new(&turn.repo).is_dir() {
            for side in ["before", "after"] {
                let reference = turn_ref(session_id, &id, side);
                run_git(Path::new(&turn.repo), &["update-ref", "-d", &reference])?;
            }
        }
        // Last, so a failure above leaves the record that finds the refs again.
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn review_comparison_path(path: &Path) -> PathBuf {
    // path_to_js replaces Windows separators, including in canonical verbatim
    // paths. Restore native separators before comparing path components.
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().replace('/', "\\"))
    } else {
        path.to_path_buf()
    }
}

fn completed_turn(review: &TurnReview) -> Result<&RecordedTurn, String> {
    let turn = review
        .active
        .as_ref()
        .or(review.latest.as_ref())
        .ok_or("No recorded turn is available")?;
    if let Some(error) = &turn.error {
        return Err(format!("Could not record workspace changes: {error}"));
    }
    if review.active.is_some() {
        return Err("The turn ended without a final workspace checkpoint".into());
    }
    if turn.before.is_none() || turn.after.is_none() {
        return Err("The turn's workspace checkpoints are incomplete".into());
    }
    Ok(turn)
}

fn turn_ref(session: &str, turn: &str, side: &str) -> String {
    format!("{}{session}/{turn}/{side}", crate::desktop_storage::CHECKPOINT_REFS)
}

// Git's NUL-delimited output already contains literal paths. Never trim them
// or interpret rename notation: those characters can be part of a filename.
fn resolve_turn_path(relative: &str) -> Result<String, String> {
    if relative.is_empty()
        || relative.contains('\0')
        || Path::new(relative).is_absolute()
        || Path::new(relative)
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
        || relative
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".." | ".git"))
    {
        return Err("Invalid checkpoint path".into());
    }
    Ok(relative.into())
}

fn resolve_edit_path(workspace: &Path, root: &Path, path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let relative = if path.is_absolute() {
        let relative = path
            .strip_prefix(workspace)
            .or_else(|_| path.strip_prefix(root))
            .map_err(|_| "Path is outside the project")?;
        path_to_js(relative)
    } else {
        path_to_js(&path)
    };
    resolve_turn_path(&relative)
}

fn git_command(root: &Path, args: &[&str]) -> Command {
    // git-contain: exempt (built here, contained in checked_output)
    let mut command = Command::new("git");
    crate::hide_window_console(&mut command);
    crate::git_harden::harden(&mut command, crate::git_harden::runs_hooks(args));
    command
        .args(["--no-pager", "-C"])
        .arg(root)
        .args(crate::git_harden::with_ignore_submodules(args))
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("PATH", crate::harness::gui_search_path());
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        command.env_remove(name);
    }
    command
}

fn checked_output(command: &mut Command) -> Result<Vec<u8>, String> {
    succeeded(contained_output(command)?)
}

/// The one place these run: contained in a project a phone turn can have written (git_harden).
fn contained_output(command: &mut Command) -> Result<std::process::Output, String> {
    crate::git_harden::contain(command)?.output().map_err(|e| e.to_string())
}

fn succeeded(output: std::process::Output) -> Result<Vec<u8>, String> {
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!("Git failed ({})", output.status)
        } else {
            format!("Git failed ({}): {detail}", output.status)
        });
    }
    Ok(output.stdout)
}

#[cfg(unix)]
#[test]
fn silent_child_failure_reports_status_or_signal() {
    for (script, expected) in [("exit 7", "exit status: 7"), ("kill -TERM $$", "signal: 15")] {
        let error = checked_output(Command::new("/bin/sh").args(["-c", script])).unwrap_err();
        assert!(error.contains(expected), "{script}: {error}");
    }
}

fn run_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    checked_output(&mut git_command(root, args))
}

/// The commit HEAD is at. None in a repository without commits, for which git with `--quiet` says nothing and ends with 1.
fn read_head(root: &Path) -> Result<Option<String>, String> {
    let output = contained_output(&mut git_command(root, &["rev-parse", "--verify", "--quiet", "HEAD"]))?;
    if output.status.code() == Some(1) && output.stderr.is_empty() {
        return Ok(None);
    }
    succeeded(output).map(|bytes| Some(String::from_utf8_lossy(&bytes).trim().to_string()))
}

const HEAD_RETRY_PAUSE: std::time::Duration = std::time::Duration::from_millis(150);

/// A turn that starts without its commit can never be undone, so a failure is tried once more.
fn head_at_start(mut read: impl FnMut() -> Result<Option<String>, String>) -> Option<String> {
    read()
        .or_else(|error| {
            log_git_failure("begin_head", &error);
            std::thread::sleep(HEAD_RETRY_PAUSE);
            read().inspect_err(|error| log_git_failure("begin_head_again", error))
        })
        .ok()
        .flatten()
}

/// Why files are said not to be undoable although nothing is known to have changed.
/// A recording is made on the side of a turn, so nobody is asked for it. The turn says why it has no Undo.
fn without_question(error: String) -> String {
    let said = crate::git_settings::in_words(error.clone());
    if said == error { error } else { format!("{said} Without them the files cannot be recorded, so this turn has no Undo.") }
}

fn log_git_failure(step: &str, error: &str) {
    // The question holds the settings themselves.
    let error = &crate::git_settings::in_words(error.to_string());
    if cfg!(test) {
        eprintln!("checkpoint.git_failed {step}: {error}");
    }
    crate::app_log::log_limited(
        "checkpoint.git_failed",
        20,
        std::time::Duration::from_secs(600),
        crate::app_log::Level::Warn,
        "checkpoint.git_failed",
        serde_json::json!({ "step": step, "error": error }),
    );
}

fn nanos(time: std::time::SystemTime) -> Option<u64> {
    time.duration_since(std::time::UNIX_EPOCH).ok().and_then(|since| u64::try_from(since.as_nanos()).ok())
}

/// Why a file that `before` does not have may still be older than the turn. Undo would delete it.
fn maybe_older(root: &Path, turn: &RecordedTurn, change: &Change) -> Option<&'static str> {
    if change.before.is_some() {
        return None;
    }
    let (Some(ignored), Some(started)) = (&turn.ignored, turn.started) else {
        return Some("it is not known which files Git ignored when the turn began, so this one may have been there before. Undo would delete it.");
    };
    // A Mac takes `Build` and `build` for the same folder.
    let name = change.relative.to_lowercase();
    let covers = |entry: &String| {
        let entry = entry.to_lowercase();
        entry == "./" || name == entry || (entry.ends_with('/') && name.starts_with(&entry))
    };
    if let Ok(meta) = std::fs::symlink_metadata(root.join(&change.relative)) {
        // A disk that keeps whole seconds rounds down, so that a new file may count as older, never the reverse.
        if meta.created().ok().and_then(nanos).is_none_or(|made| made <= started) {
            return Some("it is older than the turn, so it may be a file of yours that was moved or renamed. Undo would delete it.");
        }
    }
    ignored
        .iter()
        .any(covers)
        .then_some("Git did not record it, or the folder it is in, when the turn began, so it may have been there before. Undo would delete it.")
}

/// Folders only where Git ignores the folder itself. It also names those that merely have nothing but ignored files in
/// them, followed by these files.
fn ignored_entries(listed: &[u8]) -> BTreeSet<String> {
    let entries: BTreeSet<String> =
        listed.split(|byte| *byte == 0).filter(|name| !name.is_empty()).map(|name| String::from_utf8_lossy(name).into_owned()).collect();
    let inside = |folder: &str| match folder {
        "./" => entries.len() > 1,
        _ => entries.range(folder.to_string()..).nth(1).is_some_and(|next| next.starts_with(folder)),
    };
    entries.iter().filter(|entry| !entry.ends_with('/') || !inside(entry)).cloned().collect()
}

struct PrivateIndex(PathBuf);
impl Drop for PrivateIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

/// `ignored`: is set to what Git ignores now, seen from the same index as the files that are recorded.
pub(super) fn capture_workspace(root: &Path, reference: &str, ignored: Option<&mut Option<BTreeSet<String>>>) -> Result<String, String> {
    if run_git(root, &["config", "--bool", "core.sparseCheckout"])
        .ok()
        .is_some_and(|bytes| bytes.starts_with(b"true"))
    {
        return Err("Workspace checkpoints are unavailable for sparse checkouts".into());
    }
    crate::git_harden::vet_gitlinks(root)?;
    let index = PrivateIndex(
        std::env::temp_dir().join(format!("ante-checkpoint-{}", uuid::Uuid::new_v4())),
    );
    let run = |args: &[&str]| {
        checked_output(
            git_command(root, args)
                .env("GIT_INDEX_FILE", &index.0)
                .env("GIT_AUTHOR_NAME", "Ante Desktop")
                .env("GIT_AUTHOR_EMAIL", "checkpoint@ante-desktop.local")
                .env("GIT_COMMITTER_NAME", "Ante Desktop")
                .env("GIT_COMMITTER_EMAIL", "checkpoint@ante-desktop.local"),
        )
    };
    if run_git(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        run(&["read-tree", "HEAD"])?;
    } else {
        run(&["read-tree", "--empty"])?;
    }
    let durable = [
        "-c",
        "core.fsync=objects,reference",
        "-c",
        "core.fsyncMethod=fsync",
    ];
    run(&[durable.as_slice(), &["add", "-A", "--", "."]].concat())?;
    if let Some(ignored) = ignored {
        *ignored = run(&["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", "."])
            .and_then(|listed| {
                let mut entries = ignored_entries(&listed);
                // Of a repository inside this one only its commit is recorded.
                for entry in run(&["ls-files", "--stage", "-z", "--", "."])?.split(|byte| *byte == 0) {
                    if let Some(tab) = entry.iter().position(|byte| *byte == b'\t').filter(|_| entry.starts_with(b"160000 ")) {
                        entries.insert(format!("{}/", String::from_utf8_lossy(&entry[tab + 1..])));
                    }
                }
                Ok(entries)
            })
            .inspect_err(|error| log_git_failure("ignored", error))
            .ok();
    }
    let tree = String::from_utf8(run(&[durable.as_slice(), &["write-tree"]].concat())?)
        .map_err(|e| e.to_string())?;
    let commit = String::from_utf8(run(&[
        durable.as_slice(),
        &[
            "commit-tree",
            tree.trim(),
            "-m",
            "Ante Desktop workspace checkpoint",
        ],
    ]
    .concat())?)
    .map_err(|e| e.to_string())?;
    run(&[
        durable.as_slice(),
        &["update-ref", reference, commit.trim()],
    ]
    .concat())?;
    Ok(commit.trim().to_string())
}

fn changes(root: &Path, turn: &RecordedTurn) -> Result<Vec<Change>, String> {
    let before = turn.before.as_deref().ok_or("Missing turn baseline")?;
    let after = turn.after.as_deref().ok_or("Missing turn result")?;
    let args = [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-abbrev",
        "-z",
    ];
    let raw = run_git(
        root,
        &[args.as_slice(), &["--raw", before, after, "--", "."]].concat(),
    )?;
    let numstat = run_git(
        root,
        &[args.as_slice(), &["--numstat", before, after, "--", "."]].concat(),
    )?;
    let mut stats = BTreeMap::new();
    for row in numstat
        .split(|byte| *byte == 0)
        .filter(|row| !row.is_empty())
    {
        let mut fields = row.splitn(3, |byte| *byte == b'\t');
        let additions = fields.next().ok_or("Invalid checkpoint line counts")?;
        let deletions = fields.next().ok_or("Invalid checkpoint line counts")?;
        let path = fields.next().ok_or("Invalid checkpoint path")?;
        let count = |bytes: &[u8]| -> Result<i64, String> {
            if bytes == b"-" {
                return Ok(0);
            }
            String::from_utf8_lossy(bytes)
                .parse()
                .map_err(|_| "Invalid checkpoint line counts".into())
        };
        stats.insert(path.to_vec(), (count(additions)?, count(deletions)?));
    }
    let mut records = raw.split(|byte| *byte == 0).filter(|row| !row.is_empty());
    let mut out = Vec::new();
    while let Some(header) = records.next() {
        let path = records.next().ok_or("Invalid checkpoint path")?;
        let fields: Vec<_> = std::str::from_utf8(header)
            .map_err(|e| e.to_string())?
            .split_whitespace()
            .collect();
        if fields.len() != 5 || !fields[0].starts_with(':') {
            return Err("Invalid checkpoint file status".into());
        }
        let blob = |mode: &str, oid: &str| {
            (mode != "000000").then(|| Blob {
                mode: mode.into(),
                oid: oid.into(),
            })
        };
        let (additions, deletions) = stats.remove(path).ok_or("Missing checkpoint line counts")?;
        out.push(Change {
            relative: String::from_utf8(path.to_vec()).map_err(|e| e.to_string())?,
            before: blob(&fields[0][1..], fields[2]),
            after: blob(fields[1], fields[3]),
            status: match fields[4] {
                "A" => "added",
                "D" => "deleted",
                _ => "modified",
            }
            .into(),
            additions,
            deletions,
        });
    }
    out.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(out)
}

fn resolved_turn_paths(
    root: &Path,
    turn: &RecordedTurn,
    recorded: &[Change],
    head: Option<&str>,
) -> Result<Vec<String>, String> {
    let Some(head) = head.filter(|head| Some(*head) != turn.head.as_deref()) else {
        return Ok(Vec::new());
    };
    if recorded
        .iter()
        .all(|change| turn.dismissed.contains(&change.relative))
    {
        return Ok(Vec::new());
    }
    let diff = [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
    ];
    let after = turn.after.as_deref().ok_or("Missing turn result")?;
    let differs_from_result =
        git_paths(root, &[diff.as_slice(), &[after, head, "--", "."]].concat())?;
    let mut pending = git_paths(root, &[diff.as_slice(), &[head, "--", "."]].concat())?;
    pending.extend(git_paths(
        root,
        &[
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ],
    )?);
    // A file is resolved when its recorded result is in HEAD, even if someone
    // edited it again, or when it is clean after a commit that included more edits.
    Ok(recorded
        .iter()
        .filter(|change| {
            !turn.dismissed.contains(&change.relative)
                && (!differs_from_result.contains(&change.relative)
                    || !pending.contains(&change.relative))
        })
        .map(|change| change.relative.clone())
        .collect())
}

fn git_paths(root: &Path, args: &[&str]) -> Result<HashSet<String>, String> {
    run_git(root, args)?
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8(path.to_vec()).map_err(|e| e.to_string()))
        .collect()
}

fn restorable(root: &Path, change: &Change) -> bool {
    if path_contains_symlink(root, &change.relative)
        || [change.before.as_ref(), change.after.as_ref()]
            .into_iter()
            .flatten()
            .any(|blob| !matches!(blob.mode.as_str(), "100644" | "100755"))
    {
        return false;
    }
    let path = root.join(&change.relative);
    match (&change.after, std::fs::symlink_metadata(&path)) {
        (None, Err(error)) => error.kind() == std::io::ErrorKind::NotFound,
        (Some(after), Ok(meta)) if meta.is_file() => {
            let mode = if file_mode(&path).is_some_and(|mode| mode & 0o111 != 0) {
                "100755"
            } else {
                "100644"
            };
            mode == after.mode
                && run_git(
                    root,
                    &[
                        "hash-object",
                        &format!("--path={}", change.relative),
                        "--",
                        &change.relative,
                    ],
                )
                .inspect_err(|error| log_git_failure("file_hash", error))
                .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).trim() == after.oid)
        }
        _ => false,
    }
}

/// Git calls a file unchanged when only something changed that a filter drops, such as the results in a notebook. The
/// person may have made that after the turn, so such a file goes to the Trash before it is replaced or removed.
fn keep_what_git_lacks(root: &Path, change: &Change, trashed: &mut Vec<String>) -> Result<(), String> {
    let Some(after) = &change.after else { return Ok(()) };
    if crate::git_whole::has_all(root, &change.relative, &after.oid) {
        return Ok(());
    }
    crate::trash::put(&root.join(&change.relative))
        .map_err(|why| format!("Git has not all of it, and it could not be moved to the Trash: {why}"))?;
    trashed.push(change.relative.clone());
    Ok(())
}

fn read_blob(root: &Path, blob: Option<&Blob>) -> Result<FileState, String> {
    let Some(blob) = blob else {
        return Ok(FileState::Missing);
    };
    if blob.mode == "160000" {
        return Ok(FileState::Contents(
            format!("Subproject commit {}\n", blob.oid).into_bytes(),
        ));
    }
    let size = run_git(root, &["cat-file", "-s", &blob.oid])?;
    let size: u64 = String::from_utf8_lossy(&size)
        .trim()
        .parse()
        .map_err(|_| "Invalid checkpoint blob size")?;
    if size > MAX_TEXT_FILE_BYTES {
        return Ok(FileState::Skipped);
    }
    Ok(FileState::Contents(run_git(
        root,
        &["cat-file", "blob", &blob.oid],
    )?))
}

fn read_review(dir: &Path) -> Result<Option<TurnReview>, String> {
    match std::fs::read(dir.join("turn-review.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn write_review(dir: &Path, review: &TurnReview) -> Result<(), String> {
    write_json(&dir.join("turn-review.json"), review)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid checkpoint metadata path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec(value).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(tmp, path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    std::fs::File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}
