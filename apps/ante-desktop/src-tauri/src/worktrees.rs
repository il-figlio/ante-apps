use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::fs::{expand_home, git_checked, git_diff_files_for, git_prefix, path_to_js, resolve_repo_path};
use crate::session_store::SessionStore;
use crate::workspace_files::{self, ProjectHook, SwarmCheck, HOOK_TIMEOUT};

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub is_main: bool,
    pub locked: bool,
    pub prunable: bool,
    pub missing: bool,
    pub dirty: Option<bool>,
    /// What Git reports as changed or new, a new folder as one. Shown before a removal, and compared right before it.
    pub changed: Vec<String>,
    pub unpushed: Option<u64>,
    /// Files and folders that Git ignores and nobody rebuilds with a command, such as `.env`. Deleted with the folder,
    /// also when Git calls it clean.
    pub ignored: Vec<String>,
    /// Submodules with files in them. Git is not asked about their changes (see `git_harden`).
    pub submodules: Vec<String>,
    /// Files that Git calls unchanged although a filter hides a part of them from it (see `git_whole`).
    pub unseen: Vec<String>,
    pub session_ids: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktrees {
    pub worktrees: Vec<Worktree>,
    pub default_root: String,
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    if crate::git_harden::touches_worktree(args) {
        crate::git_harden::vet_gitlinks(root)?;
    }
    let mut command = Command::new("git");
    crate::hide_window_console(&mut command);
    // A repo's fsmonitor hook, a nested repo's filter: code from the repo. See `git_harden`.
    crate::git_harden::harden(&mut command, crate::git_harden::runs_hooks(args));
    command
        .arg("-C")
        .arg(root)
        .args(crate::git_harden::with_ignore_submodules(args))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // `status` runs git-lfs on LFS files; see `fs::git_cmd`.
        .env("PATH", crate::harness::cached_gui_search_path());
    let output = crate::git_harden::contain(&command)?
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    String::from_utf8(output.stdout).map_err(|_| "Git returned a non-UTF-8 path".into())
}

fn parse_worktrees(text: &str) -> Vec<Worktree> {
    let mut result = Vec::new();
    let mut current = Worktree::default();
    for field in text.split('\0') {
        if field.is_empty() {
            if !current.path.is_empty() {
                current.is_main = result.is_empty();
                result.push(std::mem::take(&mut current));
            }
        } else if let Some(path) = field.strip_prefix("worktree ") {
            current.path = path_to_js(Path::new(path));
        } else if let Some(head) = field.strip_prefix("HEAD ") {
            current.head = head.into();
        } else if let Some(branch) = field.strip_prefix("branch refs/heads/") {
            current.branch = Some(branch.into());
        } else if field == "locked" || field.starts_with("locked ") {
            current.locked = true;
        } else if field == "prunable" || field.starts_with("prunable ") {
            current.prunable = true;
        }
    }
    result
}

fn list(root: &Path) -> Result<Vec<Worktree>, String> {
    Ok(parse_worktrees(&git(
        root,
        &["worktree", "list", "--porcelain", "-z"],
    )?))
}

#[cfg(test)]
pub(crate) fn paths_for_test(root: &Path) -> Result<Vec<String>, String> {
    Ok(list(root)?.into_iter().map(|tree| tree.path).collect())
}

fn same_path(a: &Path, b: &Path) -> bool {
    let a = a.canonicalize().unwrap_or_else(|_| a.to_path_buf());
    let b = b.canonicalize().unwrap_or_else(|_| b.to_path_buf());
    if cfg!(windows) {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

pub(crate) fn contains_working_dir(root: &Path, cwd: &Path) -> bool {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
    if cfg!(windows) {
        let root = path_to_js(&root).to_lowercase();
        let cwd = path_to_js(&cwd).to_lowercase();
        cwd == root || cwd.starts_with(&format!("{}/", root.trim_end_matches('/')))
    } else {
        cwd.starts_with(root)
    }
}

fn session_ids(conn: &rusqlite::Connection, path: &Path) -> Result<Vec<String>, String> {
    let mut query = conn
        .prepare("SELECT id, COALESCE(NULLIF(worktree_cwd, ''), cwd) FROM sessions WHERE worktree_removed = 0")
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for row in rows {
        let (id, cwd) = row.map_err(|e| e.to_string())?;
        let cwd = expand_home(&cwd);
        if contains_working_dir(path, &cwd) {
            ids.push(id);
        }
    }
    Ok(ids)
}

fn default_root(main: &Path) -> PathBuf {
    let name = main.file_name().unwrap_or_default().to_string_lossy();
    main.with_file_name(format!("{name}-worktrees"))
}

/// Folders that a build or an install makes again. As `REBUILT` in host/run-groups.ts.
const REBUILT: [&str; 9] =
    ["node_modules", "target", "build", "dist", ".next", ".nuxt", ".turbo", "__pycache__", "DerivedData"];

/// The files that changed or are new, and which ignored entries are not plainly rebuilt.
fn read_status(status: &str) -> (Vec<String>, Vec<String>) {
    let (ignored, changes): (Vec<&str>, Vec<&str>) = status.lines().partition(|line| line.starts_with("!! "));
    let ignored = ignored
        .into_iter()
        .map(|line| line[3..].trim_matches('"'))
        .filter(|name| !rebuilt(name))
        .map(str::to_string)
        .collect();
    // Two letters and a space go before the name.
    (changes.into_iter().filter_map(|line| line.get(3..)).map(|name| name.trim_matches('"').to_string()).collect(), ignored)
}

fn rebuilt(name: &str) -> bool {
    let last = |name: &str| name.rsplit('/').next().unwrap_or_default().to_string();
    match name.strip_suffix('/') {
        Some(folder) => REBUILT.contains(&last(folder).as_str()),
        None => last(name) == ".DS_Store",
    }
}

pub(crate) fn unchecked_submodules(path: &Path) -> Vec<String> {
    crate::git_harden::gitlinks(path).into_iter().filter(|link| path.join(link).join(".git").exists()).collect()
}

/// Of the names in `REBUILT`, those that only tools use. People keep things in the others: `build`, `dist` and `target`.
const TOOLS_ONLY: [&str; 6] = ["node_modules", ".next", ".nuxt", ".turbo", "__pycache__", "DerivedData"];

/// Whether a build or an install made it, for a removal that nobody is asked about.
fn surely_rebuilt(path: &Path, name: &str) -> bool {
    let last = name.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    rebuilt(name) && (!REBUILT.contains(&last) || TOOLS_ONLY.contains(&last) || only_cargo(&path.join(name)))
}

/// Whether a `target` has nothing at its top but what Cargo puts there.
fn only_cargo(target: &Path) -> bool {
    const FILES: [&str; 6] =
        ["CACHEDIR.TAG", ".rustc_info.json", ".rustdoc_fingerprint.json", ".cargo-lock", ".future-incompat-report.json", ".DS_Store"];
    const FOLDERS: [&str; 6] = ["debug", "release", "doc", "package", "tmp", "cargo-timings"];
    let Ok(entries) = std::fs::read_dir(target) else { return false };
    target.join("CACHEDIR.TAG").is_file()
        && entries.into_iter().all(|entry| {
            let Ok(entry) = entry else { return false };
            let Ok(kind) = entry.file_type() else { return false };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                // Another one is for a profile or a target triple.
                FOLDERS.contains(&&*name) || [".fingerprint", "debug", "release"].iter().any(|made| entry.path().join(made).is_dir())
            } else {
                kind.is_file() && FILES.contains(&&*name)
            }
        })
}

/// Files whose staged version is neither in the commit nor in the folder. Without the folder nobody finds it again.
fn staged_only(path: &Path) -> Result<Vec<String>, String> {
    let names = |args: &[&str]| {
        let found = git(path, &[&["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff"], args].concat())?;
        Ok::<Vec<String>, String>(found.split('\0').filter(|name| !name.is_empty()).map(str::to_string).collect())
    };
    let differs_from_folder = names(&[])?;
    Ok(names(&["--cached", "HEAD"])?.into_iter().filter(|name| differs_from_folder.contains(name)).collect())
}

/// How much is compared before the rest counts as different.
struct Budget {
    entries: u32,
    bytes: u64,
}

/// Whether deleting `mine` loses nothing, because `other` has it too. What cannot be compared is not the same.
fn also_there(mine: &Path, other: &Path, within: &Path, budget: &mut Budget) -> bool {
    use std::io::Read;
    let Some(left) = budget.entries.checked_sub(1) else { return false };
    budget.entries = left;
    let Ok(meta) = std::fs::symlink_metadata(mine) else { return false };
    if meta.file_type().is_symlink() {
        // Only the link goes, when what it names is outside.
        return match (std::fs::canonicalize(mine), std::fs::canonicalize(within)) {
            (Ok(target), Ok(within)) if !target.starts_with(&within) => true,
            _ => matches!((std::fs::read_link(mine), std::fs::read_link(other)), (Ok(a), Ok(b)) if a == b),
        };
    }
    let Ok(there) = std::fs::symlink_metadata(other) else { return false };
    if meta.is_dir() {
        let Ok(entries) = std::fs::read_dir(mine) else { return false };
        return there.is_dir()
            && entries.into_iter().all(|entry| {
                entry.is_ok_and(|entry| also_there(&entry.path(), &other.join(entry.file_name()), within, budget))
            });
    }
    if !meta.is_file() || !there.is_file() || meta.len() != there.len() {
        return false;
    }
    let Some(left) = budget.bytes.checked_sub(meta.len()) else { return false };
    budget.bytes = left;
    let (Ok(mut a), Ok(mut b)) = (std::fs::File::open(mine), std::fs::File::open(other)) else { return false };
    let (mut here, mut there) = (vec![0; 64 * 1024], vec![0; 64 * 1024]);
    loop {
        let Ok(count) = a.read(&mut here) else { return false };
        if count == 0 {
            return b.read(&mut there[..1]).is_ok_and(|more| more == 0);
        }
        if b.read_exact(&mut there[..count]).is_err() || here[..count] != there[..count] {
            return false;
        }
    }
}

/// What only this worktree has although Git does not say so: ignored files, except those that a build makes again and
/// those that `project` has too, and submodules. For a removal that nobody is asked about. The second list has the
/// folders that a build most likely made, and a person may have put something in.
fn only_here(path: &Path, project: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let status = git(path, &["status", "--porcelain", "-z", "--untracked-files=normal", "--ignored"])?;
    let top = git(project, &["rev-parse", "--show-toplevel"])?;
    let top = Path::new(top.trim_end_matches(['\r', '\n']));
    let mut budget = Budget { entries: 20_000, bytes: 512 * 1024 * 1024 };
    let (built, mut found): (Vec<String>, Vec<String>) = status
        .split('\0')
        .filter_map(|line| line.strip_prefix("!! "))
        .filter(|name| !surely_rebuilt(path, name))
        .filter(|name| {
            let name = name.trim_end_matches('/');
            !also_there(&path.join(name), &top.join(name), path, &mut budget)
        })
        .map(str::to_string)
        .partition(|name| rebuilt(name));
    found.extend(unchecked_submodules(path));
    Ok((built, found))
}

fn unseen_only_here(path: &Path, project: &Path) -> Result<Vec<String>, String> {
    let mut unseen = crate::git_whole::unseen_changes(path)?;
    if !unseen.is_empty() {
        let top = git(project, &["rev-parse", "--show-toplevel"])?;
        let top = Path::new(top.trim_end_matches(['\r', '\n']));
        let mut budget = Budget { entries: 20_000, bytes: 512 * 1024 * 1024 };
        unseen.retain(|name| !also_there(&path.join(name), &top.join(name), path, &mut budget));
    }
    Ok(unseen)
}

/// Returns the folders for `trash_built`.
fn refuse_loss(path: &Path, project: &Path) -> Result<Vec<String>, String> {
    let kept = format!("The worktree {} was kept", path.display());
    let staged = staged_only(path).map_err(|error| format!("{kept}, because it could not be checked for staged changes: {error}"))?;
    if !staged.is_empty() {
        let more = if staged.len() > 5 { format!(" and {} more", staged.len() - 5) } else { String::new() };
        return Err(format!(
            "{kept}. A version of these files is staged there that is neither committed nor in the file itself: {}{more}. Copy what you need, stage or unstage the files there, and try again.",
            staged.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
        ));
    }
    let unseen = unseen_only_here(path, project).map_err(|error| format!("{kept}, because it could not be checked for changes that Git does not see: {error}"))?;
    if !unseen.is_empty() {
        let more = if unseen.len() > 5 { format!(" and {} more", unseen.len() - 5) } else { String::new() };
        return Err(format!(
            "{kept}. Git does not report what changed in these files, and the project does not have it. A filter leaves it out, such as the results in a notebook, or Git was told to take them for unchanged: {}{more}. Copy what you need, then delete the worktree.",
            unseen.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
        ));
    }
    let (built, found) = only_here(path, project).map_err(|error| format!("{kept}, because it could not be checked for files that Git ignores: {error}"))?;
    if found.is_empty() {
        return Ok(built);
    }
    let more = if found.len() > 5 { format!(" and {} more", found.len() - 5) } else { String::new() };
    Err(format!(
        "{kept}. Git ignores these files in it, and the project does not have them, or has other versions: {}{more}. Copy what you need, then delete the worktree.",
        found.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
    ))
}

/// Moves build folders to the Trash, named after the worktree, right before the worktree goes. A comparison with the
/// project would keep the worktree after nearly every build.
fn trash_built(path: &Path, built: &[String]) -> Result<(), String> {
    let tree = path.file_name().unwrap_or_default().to_string_lossy();
    for name in built {
        let from = path.join(name.trim_end_matches('/'));
        let named = path.join(format!("{tree} {}", name.trim_end_matches('/').replace('/', "-")));
        let moved = crate::fs::rename_to_free(&from, &named)
            .map_err(|error| error.to_string())
            .and_then(|()| crate::trash::put(&named).inspect_err(|_| drop(crate::fs::rename_to_free(&named, &from))));
        moved.map_err(|error| {
            format!("The worktree {} was kept, because its folder {name} could not be moved to the Trash: {error}", path.display())
        })?;
    }
    Ok(())
}

/// What removing it would lose.
fn inspect(tree: &mut Worktree) {
    let path = Path::new(&tree.path);
    tree.missing = !path.is_dir();
    if !tree.missing {
        if let Ok(status) = git(path, &["status", "--porcelain", "--untracked-files=normal", "--ignored"]) {
            (tree.changed, tree.ignored) = read_status(&status);
            tree.dirty = Some(!tree.changed.is_empty());
        }
        if !tree.is_main {
            tree.submodules = unchecked_submodules(path);
            match crate::git_whole::unseen_changes(path) {
                Ok(unseen) => tree.unseen = unseen,
                Err(_) => tree.dirty = None,
            }
        }
        tree.unpushed = git(path, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
            .ok()
            .and_then(|count| count.trim().parse().ok());
    }
}

/// The worktree that a phone names, by its real path and only when it is one of the project's.
#[tauri::command(async)]
pub fn mobile_worktree(project: String, worktree: String) -> Result<String, String> {
    crate::git_harden::worktree_of(&expand_home(&project), &expand_home(&worktree)).map(|path| path_to_js(&path))
}

#[tauri::command(async)]
pub fn git_worktrees(cwd: String, store: State<'_, SessionStore>) -> Result<Worktrees, String> {
    let mut worktrees = list(&expand_home(&cwd))?;
    let main = worktrees.first().ok_or("No working copies found")?;
    let default_root = path_to_js(&default_root(Path::new(&main.path)));
    {
        let conn = store.lock_conn()?;
        for tree in &mut worktrees {
            tree.session_ids = session_ids(&conn, Path::new(&tree.path))?;
        }
    }
    worktrees.iter_mut().for_each(inspect);
    Ok(Worktrees {
        worktrees,
        default_root,
    })
}

pub(crate) fn create(root: &Path, branch: &str, base: &str, existing: bool) -> Result<Worktree, String> {
    crate::git_settings::ask_first(root)?;
    let branch = branch.trim();
    if branch.starts_with('-') || branch.starts_with('@') || branch.is_empty() {
        return Err("Enter a valid branch name".into());
    }
    git(root, &["check-ref-format", "--branch", branch])?;
    let trees = list(root)?;
    if trees
        .iter()
        .any(|tree| tree.branch.as_deref() == Some(branch))
    {
        return Err("This branch already has a working copy. Select it from the picker.".into());
    }
    let main = trees.first().ok_or("No working copies found")?;
    let parent = default_root(Path::new(&main.path));
    let slug: String = branch
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let path = parent.join(slug);
    if path.exists() {
        return Err(format!(
            "{} already exists. Choose another branch name.",
            path.display()
        ));
    }
    // Resolve user-supplied refs before passing them to worktree add. Never
    // interpret a ref as an option, and only accept existing local branches.
    let source = if existing {
        format!("refs/heads/{branch}")
    } else {
        base.trim().to_owned()
    };
    let commit = git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{source}^{{commit}}"),
        ],
    )?;
    std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let path_str = path_to_js(&path);
    // Where a phone turn may have changed the repository, the files come in a step of their own: the first one may write the
    // list of worktrees, so it starts no filter.
    let apart = crate::git_harden::phone_exposed_here(root);
    crate::git_harden::lfs_ready(root, commit.trim())?;
    let new_branch = format!("refs/heads/{branch}");
    let was_there = git(root, &["rev-parse", "--verify", "--quiet", &new_branch]).is_ok();
    // Only the branch that was made here, and only while it is where it was made.
    let forget_branch = || {
        if apart && !existing && !was_there {
            let _ = git(root, &["update-ref", "-d", &new_branch, commit.trim()]);
        }
    };
    let mut args = vec!["worktree", "add"];
    args.extend(apart.then_some("--no-checkout"));
    if existing {
        args.extend(["--", &path_str, branch]);
    } else {
        args.extend(["--no-track", "-b", branch, "--", &path_str, commit.trim()]);
    }
    git_checked(root, &args).inspect_err(|_| forget_branch())?;
    if apart {
        if let Err(why) = git_checked(&path, &["reset", "--hard"]) {
            // As Git does itself when it cannot write the files. A new branch goes, too.
            let _ = git_checked(root, &["worktree", "remove", "--force", "--", &path_str]);
            forget_branch();
            return Err(why);
        }
    }
    record_made(root, &path);
    list(root)?
        .into_iter()
        .find(|tree| same_path(Path::new(&tree.path), &path))
        .ok_or_else(|| {
            "Worktree created, but could not be found. Refresh the working copies.".into()
        })
}

/// A worktree lies beside its project, so the record of the project does not cover it, and a phone may choose it before anything
/// was done there on the desktop. Ante has just made it, for a project that was opened here: that is what counts, and not what
/// its `.git` says. Recorded is the real path, which is the one that a phone is given (`worktree_of`).
fn record_made(root: &Path, path: &Path) {
    use crate::phone_sandbox::{pins_file, record_real_folder, verify_project};
    let Some(ctx) = crate::git_harden::context() else { return };
    let pins = pins_file(&ctx.app_data);
    if verify_project(&pins, root).is_err() {
        return;
    }
    // Not through a link that a phone turn has put in the way since.
    let real = crate::phone_places::Places::of(&ctx).real(path).and_then(|real| real.ok_or_else(|| "it is not there".into()));
    if let Err(why) = real.and_then(|real| record_real_folder(&pins, &real)) {
        crate::app_log::warn("worktree.not_recorded", serde_json::json!({ "why": why }));
    }
}

#[tauri::command(async)]
pub async fn git_worktree_create(
    app: tauri::AppHandle,
    cwd: String,
    branch: String,
    base: String,
    existing: bool,
) -> Result<Worktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let tree = create(&root, &branch, &base, existing)?;
        run_setup_hook(app, &root, &tree);
        Ok(tree)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// `.ante/worktree-setup` runs in the background after a worktree appears;
/// its outcome is an event, and never undoes the worktree.
fn run_setup_hook(app: tauri::AppHandle, root: &Path, tree: &Worktree) {
    let main = list(root)
        .ok()
        .and_then(|trees| trees.into_iter().next())
        .map(|main| PathBuf::from(main.path))
        .unwrap_or_else(|| root.to_path_buf());
    workspace_files::spawn_worktree_setup(app, main, PathBuf::from(&tree.path));
}

fn main_checkout(project: &str, invalid_main: &str) -> Result<(PathBuf, Vec<Worktree>), String> {
    let root = expand_home(project);
    let trees = list(&root)?;
    let main = trees
        .first()
        .map(|main| PathBuf::from(&main.path))
        .ok_or("Not a git repository")?;
    if !same_path(&main, &root) {
        return Err(invalid_main.into());
    }
    Ok((main, trees))
}

fn project_worktree(trees: &[Worktree], worktree: &str) -> Result<PathBuf, String> {
    let requested = expand_home(worktree);
    trees
        .iter()
        .map(|tree| Path::new(&tree.path))
        .find(|path| same_path(path, &requested))
        .map(Path::to_path_buf)
        .ok_or_else(|| "Not a worktree of this project".into())
}

/// "Review and run" on the worktree-setup notice: approve `project`'s script
/// at the `hash` the user reviewed, then run it for `worktree` (which must be
/// a worktree of that project).
#[tauri::command(async)]
pub async fn worktree_setup_approve(
    app: tauri::AppHandle,
    project: String,
    worktree: String,
    hash: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (main, trees) = main_checkout(
            &project,
            "Approve the setup script from the project's main checkout",
        )?;
        let tree = project_worktree(&trees, &worktree)?;
        let approved =
            workspace_files::approve_setup(&app, &main, &hash, ProjectHook::WorktreeSetup);
        // Approved: this runs it. Refused (e.g. the script changed): this
        // re-sends the notice with the current script for a fresh review.
        workspace_files::spawn_worktree_setup(app, main, tree);
        approved
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command(async)]
pub async fn swarm_check_run(
    app: tauri::AppHandle,
    project: String,
    worktree: String,
) -> Result<SwarmCheck, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (main, trees) =
            main_checkout(&project, "Use the project's main checkout for swarm checks")?;
        let tree = project_worktree(&trees, &worktree)?;
        let state_file =
            workspace_files::plugin_state_file(&app).ok_or("App data directory unavailable")?;
        workspace_files::run_swarm_check(&state_file, &main, &tree, HOOK_TIMEOUT)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command(async)]
pub async fn swarm_check_approve(
    app: tauri::AppHandle,
    project: String,
    hash: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (main, _) =
            main_checkout(&project, "Use the project's main checkout for swarm checks")?;
        workspace_files::approve_setup(&app, &main, &hash, ProjectHook::SwarmCheck)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn copy_checkout_state(source: &Path, target: &Path) -> Result<(), String> {
    // The list names files from `source`, which may be a folder in its repository. `target` is the top of the worktree.
    let (top, prefix) = (target, git_prefix(source)?);
    let target = &top.join(&prefix);
    for file in git_diff_files_for(source).files {
        let relative = resolve_repo_path(source, &file.relative)?;
        let from = source.join(&relative);
        let to = target.join(&relative);
        if path_contains_symlink(source, &relative) || path_contains_symlink(top, &format!("{prefix}{relative}")) {
            return Err(format!(
                "Cannot seed orchestration worktree: {relative} contains a symbolic link"
            ));
        }
        match std::fs::symlink_metadata(&from) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                return Err(format!(
                    "Cannot seed orchestration worktree: {relative} is not a regular file"
                ));
            }
            Ok(meta) => {
                if let Some(parent) = to.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                std::fs::copy(&from, &to).map_err(|e| e.to_string())?;
                std::fs::set_permissions(&to, meta.permissions()).map_err(|e| e.to_string())?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if to.is_file() || to.is_symlink() {
                    std::fs::remove_file(&to).map_err(|e| e.to_string())?;
                } else if to.exists() {
                    return Err(format!(
                        "Cannot seed orchestration worktree: {relative} is a directory"
                    ));
                }
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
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

#[cfg(unix)]
fn file_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::symlink_metadata(path)
        .ok()
        .map(|meta| meta.permissions().mode() & 0o777)
}

#[cfg(not(unix))]
fn file_mode(_path: &Path) -> Option<u32> {
    None
}

fn checkout_state_matches(source: &Path, target: &Path) -> bool {
    let Ok(prefix) = git_prefix(source) else { return false };
    // The commit can have a link where the lead has a folder.
    if !prefix.is_empty() && path_contains_symlink(target, prefix.trim_end_matches('/')) {
        return false;
    }
    let target = &target.join(prefix);
    let source_files = git_diff_files_for(source).files;
    let target_files = git_diff_files_for(target).files;
    let source_paths: Vec<&str> = source_files
        .iter()
        .map(|file| file.relative.as_str())
        .collect();
    let target_paths: Vec<&str> = target_files
        .iter()
        .map(|file| file.relative.as_str())
        .collect();
    if source_paths != target_paths {
        return false;
    }
    source_paths.into_iter().all(|relative| {
        if path_contains_symlink(source, relative) || path_contains_symlink(target, relative) {
            return false;
        }
        let from = source.join(relative);
        let to = target.join(relative);
        match (
            std::fs::symlink_metadata(&from),
            std::fs::symlink_metadata(&to),
        ) {
            (Err(left), Err(right))
                if left.kind() == std::io::ErrorKind::NotFound
                    && right.kind() == std::io::ErrorKind::NotFound =>
            {
                true
            }
            (Ok(left), Ok(right)) if left.is_file() && right.is_file() => {
                file_mode(&from) == file_mode(&to)
                    && matches!(
                        (std::fs::read(from), std::fs::read(to)),
                        (Ok(left), Ok(right)) if left == right
                    )
            }
            _ => false,
        }
    })
}

fn create_seeded(root: &Path, branch: &str) -> Result<Worktree, String> {
    crate::git_settings::ask_first(root)?;
    if let Some(tree) = list(root)?
        .into_iter()
        .find(|tree| tree.branch.as_deref() == Some(branch))
    {
        let source_head = git(root, &["rev-parse", "HEAD"])?;
        if tree.head != source_head.trim() || !checkout_state_matches(root, Path::new(&tree.path)) {
            return Err(format!(
                "The recovered orchestration worktree for {branch} is incomplete or has unexpected changes. It was kept for manual review."
            ));
        }
        return Ok(tree);
    }
    let branch_ref = format!("refs/heads/{branch}");
    let branch_exists = git(root, &["rev-parse", "--verify", &branch_ref]).is_ok();
    if branch_exists {
        let head = git(root, &["rev-parse", "HEAD"])?;
        let branch_head = git(root, &["rev-parse", &branch_ref])?;
        if head.trim() != branch_head.trim() {
            return Err(format!(
                "The recovery branch {branch} no longer starts at this checkout. Remove or rename it before retrying."
            ));
        }
    }
    let tree = create(root, branch, "HEAD", branch_exists)?;
    if let Err(error) = copy_checkout_state(root, Path::new(&tree.path)) {
        let _ = remove(root, Path::new(&tree.path), true);
        if !branch_exists {
            let _ = git(root, &["branch", "-D", branch]);
        }
        return Err(error);
    }
    Ok(tree)
}

/// Create an isolated worker checkout with the lead checkout's current file
/// contents as its baseline. Reusing the deterministic branch makes a crash
/// between Git creation and run-state persistence recoverable.
#[tauri::command(async)]
pub async fn git_orchestration_worktree_create(
    app: tauri::AppHandle,
    cwd: String,
    branch: String,
) -> Result<Worktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let tree = create_seeded(&root, branch.trim())?;
        run_setup_hook(app, &root, &tree);
        Ok(tree)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn rename_branch(root: &Path, path: &Path, branch: &str) -> Result<Worktree, String> {
    let branch = branch.trim();
    if branch.starts_with('-') || branch.starts_with('@') || branch.is_empty() {
        return Err("Enter a valid branch name".into());
    }
    git(root, &["check-ref-format", "--branch", branch])?;
    let tree = list(root)?
        .into_iter()
        .find(|tree| same_path(Path::new(&tree.path), path))
        .ok_or("This path is not a registered worktree of this repository")?;
    if tree.is_main {
        return Err("The main working copy cannot be renamed here".into());
    }
    let current = tree.branch.as_deref().ok_or("The worktree is detached")?;
    if !current.starts_with("ante/") && !current.starts_with("mc/") && !current.starts_with(crate::desktop_compatibility::BRANCH_PREFIX) {
        return Err("Only automatically created worktree branches can be renamed".into());
    }
    if current == branch {
        return Ok(tree);
    }
    git(Path::new(&tree.path), &["branch", "-m", branch])?;
    list(root)?
        .into_iter()
        .find(|entry| same_path(Path::new(&entry.path), path))
        .ok_or_else(|| "Branch renamed, but its worktree could not be found".into())
}

#[tauri::command(async)]
pub async fn git_worktree_rename_branch(
    cwd: String,
    path: String,
    branch: String,
) -> Result<Worktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        rename_branch(&expand_home(&cwd), &expand_home(&path), &branch)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn removal_target(root: &Path, path: &Path) -> Result<Worktree, String> {
    let tree = list(root)?
        .into_iter()
        .find(|tree| same_path(Path::new(&tree.path), path))
        .ok_or("This path is not a registered worktree of this repository")?;
    if tree.is_main {
        return Err("The main working copy cannot be deleted".into());
    }
    if tree.locked {
        return Err("This worktree is locked. Unlock it in Git before deleting it.".into());
    }
    if tree.branch.is_none() {
        // There is no branch retaining detached commits after removal.
        return Err("Create a branch for this detached worktree before deleting it.".into());
    }
    Ok(tree)
}

#[tauri::command(async)]
pub fn git_worktree_check_remove(
    cwd: String,
    path: String,
    force: bool,
    terminals: State<'_, crate::pty::PtyHost>,
) -> Result<(), String> {
    let path = expand_home(&path);
    check_removal(
        &expand_home(&cwd),
        &path,
        force,
        terminals.has_working_dir(&path),
    )
}

fn check_removal(root: &Path, path: &Path, force: bool, has_terminals: bool) -> Result<(), String> {
    crate::git_settings::ask_first(root)?;
    let tree = removal_target(root, path)?;
    if has_terminals {
        return Err("Close the terminals using this worktree first.".into());
    }
    // Sessions and their agents still exist during preflight. The actual
    // removal below checks them again after the session deletion lifecycle.
    if !force
        && !git(
            Path::new(&tree.path),
            &["status", "--porcelain", "--untracked-files=normal"],
        )?
        .is_empty()
    {
        return Err("This worktree has uncommitted or untracked changes.".into());
    }
    Ok(())
}

fn remove(root: &Path, path: &Path, force: bool) -> Result<(), String> {
    let tree = removal_target(root, path)?;
    if !force {
        // Git's own refusal goes by the settings: with `status.showUntrackedFiles=no` it deletes files it was never told about.
        check_removal(root, path, false, false)?;
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", tree.path.as_str()]);
    git_checked(root, &args)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoval {
    session_ids: Vec<String>,
    project_cwd: String,
}

#[derive(Serialize, Deserialize)]
struct SessionBeforeRemoval {
    id: String,
    cwd: String,
    worktree_cwd: Option<String>,
    branch: Option<String>,
    provider_session_id: Option<String>,
    context_used: Option<i64>,
    context_window: Option<i64>,
    in_flight_cwd: Option<String>,
    in_flight_sort_index: Option<i64>,
    detached_cwd: String,
}

/// Make sessions safe to reopen *before* touching Git. A small metadata journal
/// lets a failed/interrupted deletion restore their original working context.
fn prepare_removal(
    conn: &rusqlite::Connection,
    path: &Path,
    project_cwd: &str,
    ids: &[String],
) -> Result<Vec<SessionBeforeRemoval>, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut saved = Vec::new();
    for id in ids {
        let mut session = tx
            .query_row(
                "SELECT s.cwd, s.worktree_cwd, s.branch, s.provider_session_id,
                    s.context_used, s.context_window, f.cwd, f.sort_index
             FROM sessions s LEFT JOIN in_flight_sessions f ON f.session_id = s.id
             WHERE s.id = ?1",
                [id],
                |row| {
                    Ok(SessionBeforeRemoval {
                        id: id.clone(),
                        cwd: row.get(0)?,
                        worktree_cwd: row.get(1)?,
                        branch: row.get(2)?,
                        provider_session_id: row.get(3)?,
                        context_used: row.get(4)?,
                        context_window: row.get(5)?,
                        in_flight_cwd: row.get(6)?,
                        in_flight_sort_index: row.get(7)?,
                        detached_cwd: String::new(),
                    })
                },
            )
            .map_err(|e| e.to_string())?;
        session.detached_cwd = if contains_working_dir(path, &expand_home(&session.cwd)) {
            project_cwd.to_owned()
        } else {
            session.cwd.clone()
        };
        tx.execute(
            "UPDATE sessions SET worktree_removed = 1,
               worktree_cwd = COALESCE(NULLIF(worktree_cwd, ''), cwd),
               cwd = ?2, branch = NULL, provider_session_id = NULL,
               context_used = NULL, context_window = NULL WHERE id = ?1",
            rusqlite::params![id, session.detached_cwd],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM in_flight_sessions WHERE session_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        saved.push(session);
    }
    tx.execute(
        "INSERT INTO worktree_removals (path, sessions_json) VALUES (?1, ?2)",
        rusqlite::params![
            path_to_js(path),
            serde_json::to_string(&saved).map_err(|e| e.to_string())?
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(saved)
}

fn finish_removal(
    conn: &rusqlite::Connection,
    path: &str,
    restore: &[SessionBeforeRemoval],
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    for session in restore {
        // A cleanup failure can leave a journal until the next launch. Do not
        // overwrite sessions which the user has since reattached or deleted.
        let changed = tx
            .execute(
                "UPDATE sessions SET cwd = ?2, worktree_cwd = ?3, branch = ?4,
               provider_session_id = ?5, context_used = ?6, context_window = ?7,
               worktree_removed = 0
             WHERE id = ?1 AND worktree_removed = 1 AND cwd = ?8 AND worktree_cwd = ?9",
                rusqlite::params![
                    session.id,
                    session.cwd,
                    session.worktree_cwd,
                    session.branch,
                    session.provider_session_id,
                    session.context_used,
                    session.context_window,
                    session.detached_cwd,
                    session
                        .worktree_cwd
                        .as_deref()
                        .filter(|cwd| !cwd.is_empty())
                        .unwrap_or(&session.cwd)
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed > 0 {
            if let (Some(cwd), Some(index)) = (&session.in_flight_cwd, session.in_flight_sort_index)
            {
                tx.execute(
                    "INSERT OR REPLACE INTO in_flight_sessions (session_id, cwd, sort_index) VALUES (?1, ?2, ?3)",
                    rusqlite::params![session.id, cwd, index],
                ).map_err(|e| e.to_string())?;
            }
        }
    }
    tx.execute("DELETE FROM worktree_removals WHERE path = ?1", [path])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn reconcile_removals(conn: &rusqlite::Connection) -> Result<(), String> {
    let pending = conn
        .prepare("SELECT path, sessions_json FROM worktree_removals")
        .map_err(|e| e.to_string())?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for (path, json) in pending {
        // A surviving Git link means removal did not finish. If the link/folder
        // is gone, the already-persisted detached sessions are the final state.
        // This runs while the session store opens, so one record that cannot be
        // settled is kept for the next launch instead of stopping this one.
        let settled = Path::new(&path)
            .join(".git")
            .try_exists()
            .map_err(|e| e.to_string())
            .and_then(|exists| {
                if !exists {
                    return Ok(Vec::new());
                }
                serde_json::from_str::<Vec<SessionBeforeRemoval>>(&json).map_err(|e| e.to_string())
            })
            .and_then(|restore| finish_removal(conn, &path, &restore));
        if let Err(error) = settled {
            eprintln!("worktree removal of {path} is unresolved: {error}");
        }
    }
    Ok(())
}

fn remove_with_sessions(
    conn: &rusqlite::Connection,
    root: &Path,
    path: &Path,
    force: bool,
    keep_sessions: bool,
) -> Result<WorktreeRemoval, String> {
    crate::git_settings::ask_first(root)?;
    let tree = removal_target(root, path)?;
    let worktrees = list(root)?;
    let main = worktrees
        .iter()
        .find(|tree| tree.is_main)
        .ok_or("No main working copy found")?;
    let ids = session_ids(conn, path)?;
    if !keep_sessions && !ids.is_empty() {
        return Err("Sessions still use this worktree. Move or delete those sessions first (including archived sessions).".into());
    }
    let saved = prepare_removal(conn, Path::new(&tree.path), &main.path, &ids)?;
    // Use the main copy even if Settings was opened directly on the target.
    if let Err(error) = remove(Path::new(&main.path), path, force) {
        finish_removal(conn, &tree.path, &saved).map_err(|restore| {
            format!("{error}. Sessions remain detached until recovery on restart: {restore}")
        })?;
        return Err(error);
    }
    // Git has succeeded and the sessions are already durably detached. A
    // cleanup failure must not tell the UI to resume them in the deleted path.
    if let Err(error) = finish_removal(conn, &tree.path, &[]) {
        eprintln!("Worktree removed; recovery journal cleanup will retry on restart: {error}");
    }
    Ok(WorktreeRemoval {
        session_ids: ids,
        project_cwd: main.path.clone(),
    })
}

#[tauri::command(async)]
pub fn git_worktree_remove(
    cwd: String,
    path: String,
    force: bool,
    keep_sessions: Option<bool>,
    // Nobody was asked about ignored files: with some that only it has, the worktree stays.
    keep_ignored: Option<bool>,
    store: State<'_, SessionStore>,
    terminals: State<'_, crate::pty::PtyHost>,
    agents: State<'_, crate::harness::HarnessHost>,
) -> Result<WorktreeRemoval, String> {
    let path = expand_home(&path);
    let _reservation = crate::worktree_lifecycle::reserve_removal(&path)?;
    if terminals.has_working_dir(&path) || agents.has_working_dir(&path) {
        return Err("Close the terminals and agent processes using this worktree first.".into());
    }
    if keep_ignored == Some(true) {
        let built = refuse_loss(&path, &expand_home(&cwd))?;
        // What Git refuses is refused before anything is moved.
        check_removal(&expand_home(&cwd), &path, force, false)?;
        trash_built(&path, &built)?;
    }
    let conn = store.lock_conn()?;
    remove_with_sessions(
        &conn,
        &expand_home(&cwd),
        &path,
        force,
        keep_sessions.unwrap_or(false),
    )
}

#[tauri::command(async)]
pub fn git_orchestration_worktree_remove(
    cwd: String,
    path: String,
    store: State<'_, SessionStore>,
    terminals: State<'_, crate::pty::PtyHost>,
    agents: State<'_, crate::harness::HarnessHost>,
) -> Result<WorktreeRemoval, String> {
    let root = expand_home(&cwd);
    let path = expand_home(&path);
    let _reservation = crate::worktree_lifecycle::reserve_removal(&path)?;
    if terminals.has_working_dir(&path) || agents.has_working_dir(&path) {
        return Err("Close the terminals and agent processes using this worktree first.".into());
    }
    remove_worker(&store, &root, &path)
}

fn remove_worker(store: &SessionStore, root: &Path, path: &Path) -> Result<WorktreeRemoval, String> {
    crate::git_settings::ask_first(root)?;
    let branch = removal_target(root, path)?.branch;
    // Before the store is locked: this can take a moment.
    trash_built(path, &refuse_loss(path, root)?)?;
    let removed = remove_with_sessions(&*store.lock_conn()?, root, path, true, true)?;
    if let Some(branch) = branch {
        if branch.starts_with("ante/orch-") || branch.starts_with("mc/orch-") {
            if let Err(error) = remove_temporary_branch(Path::new(&removed.project_cwd), &branch) {
                eprintln!("Orchestration worktree removed; temporary branch cleanup will need a retry: {error}");
            }
        }
    }
    Ok(removed)
}

/// Only when its commits are on another branch or tag, or in the checkout of the lead. Otherwise it stays: it may be
/// the only name of what the worker or the person committed.
fn remove_temporary_branch(root: &Path, branch: &str) -> Result<(), String> {
    let own = format!("--exclude={branch}");
    let only_there = git(root, &["rev-list", "--count", &format!("refs/heads/{branch}"), "--not", "HEAD", &own, "--branches", "--remotes", "--tags"])?;
    if only_there.trim() != "0" {
        crate::app_log::warn("orchestration.branch_kept", serde_json::json!({ "commits": only_there.trim() }));
        return Ok(());
    }
    git(root, &["branch", "-D", branch]).map(|_| ())
}

#[tauri::command(async)]
pub async fn git_orchestration_branch_remove(cwd: String, branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let branch = branch.trim();
        if !branch.starts_with("ante/orch-") && !branch.starts_with("mc/orch-") {
            return Err("Only orchestration temporary branches can be removed here".into());
        }
        git(&root, &["check-ref-format", "--branch", branch])?;
        let branch_ref = format!("refs/heads/{branch}");
        if git(&root, &["rev-parse", "--verify", &branch_ref]).is_err() {
            return Ok(());
        }
        if list(&root)?
            .iter()
            .any(|tree| tree.branch.as_deref() == Some(branch))
        {
            return Err("The orchestration branch still has a worktree".into());
        }
        remove_temporary_branch(&root, branch)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn repo() -> Repo {
        let dir =
            std::env::temp_dir().join(format!("ante-worktree-test-{}", uuid::Uuid::new_v4()));
        let root = dir.join("repo");
        std::fs::create_dir_all(&root).unwrap();
        git_checked(&root, &["init", "-b", "main"]).unwrap();
        git_checked(
            &root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--allow-empty",
                "-m",
                "initial",
            ],
        )
        .unwrap();
        Repo(dir)
    }

    /// The first turn in a new worktree can come from the phone.
    #[test]
    fn a_worktree_that_ante_makes_for_an_opened_project_is_open_to_the_phone() {
        use crate::phone_sandbox::{pins_file, record_project, verify_project};
        struct Clear;
        impl Drop for Clear {
            fn drop(&mut self) {
                crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
            }
        }
        let _clear = Clear;
        let repo = repo();
        let root = repo.0.canonicalize().unwrap().join("repo");
        let data = root.with_file_name("appdata");
        std::fs::create_dir_all(&data).unwrap();
        crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(crate::git_harden::Ctx { app_data: data.clone(), pairing: false }));
        let pins = pins_file(&data);
        // The project was not opened here: nor is its worktree.
        let early = PathBuf::from(create(&root, "early", "main", false).unwrap().path);
        assert!(verify_project(&pins, &early).is_err());
        record_project(&pins, &root, true).unwrap();
        let made = PathBuf::from(create(&root, "topic", "main", false).unwrap().path);
        let seeded = PathBuf::from(create_seeded(&root, "seeded").unwrap().path);
        for tree in [&made, &seeded] {
            assert_eq!(verify_project(&pins, tree).unwrap(), tree.canonicalize().unwrap());
        }
        // One that something else made beside them, a real worktree of the project too, and a folder with such a name.
        let other = root.with_file_name("repo-worktrees").join("other");
        git_checked(&root, &["worktree", "add", "-q", "-b", "other", "--", other.to_str().unwrap()]).unwrap();
        let plain = other.with_file_name("plain");
        std::fs::create_dir_all(&plain).unwrap();
        for at in [&early, &other, &plain, &other.parent().unwrap().to_path_buf()] {
            assert!(verify_project(&pins, at).unwrap_err().contains("has not been opened"), "{at:?}");
        }
        // Not through a link in a folder that a phone turn has used: neither the link nor where it leads.
        let used = root.with_file_name("used");
        std::fs::create_dir_all(&used).unwrap();
        crate::phone_sandbox::mark_touched(&crate::phone_sandbox::touched_file(&data), &used).unwrap();
        std::os::unix::fs::symlink(&plain, used.join("t")).unwrap();
        let before = std::fs::read(&pins).unwrap();
        record_made(&root, &used.join("t"));
        assert_eq!(std::fs::read(&pins).unwrap(), before);
        assert!(crate::phone_sandbox::record_real_folder(&pins, &used.join("t")).unwrap_err().contains("no longer"));
        // The person keeps the worktrees elsewhere, by a link of their own. The phone gets the real path.
        let (beside, disk) = (root.with_file_name("repo-worktrees"), root.with_file_name("disk"));
        std::fs::rename(&beside, root.with_file_name("old")).unwrap();
        std::fs::create_dir_all(&disk).unwrap();
        std::os::unix::fs::symlink(&disk, &beside).unwrap();
        let far = PathBuf::from(create(&root, "far", "main", false).unwrap().path);
        let given = crate::git_harden::worktree_of(&root, &far).unwrap();
        assert_eq!(given, disk.join("far"));
        assert_eq!(verify_project(&pins, &given).unwrap(), given);
    }

    /// In a project that a phone turn has used: two steps, and both are taken back when the second fails.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_worktree_of_a_phone_project_is_made_and_removed() {
        struct Clear;
        impl Drop for Clear {
            fn drop(&mut self) {
                crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
            }
        }
        let _clear = Clear;
        let repo = repo();
        let base = repo.0.canonicalize().unwrap();
        let root = base.join("repo");
        let plain = |args: &[&str]| {
            let out = std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", "-C"]).arg(&root).args(args).output().unwrap();
            assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap()
        };
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        plain(&["add", "-A"]);
        plain(&["commit", "-q", "-m", "files"]);
        let data = base.join("appdata");
        std::fs::create_dir_all(&data).unwrap();
        crate::git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(crate::git_harden::Ctx { app_data: data.clone(), pairing: false }));
        crate::phone_sandbox::mark_touched(&crate::phone_sandbox::touched_file(&data), &root).unwrap();
        assert!(crate::git_harden::phone_exposed_here(&root));

        let tree = create(&root, "topic", "main", false).unwrap();
        let path = PathBuf::from(&tree.path);
        assert_eq!(std::fs::read_to_string(path.join("a.txt")).unwrap(), "a\n");
        assert!(crate::git_harden::phone_exposed_here(&path));
        assert!(git(&path, &["status", "--porcelain"]).unwrap().trim().is_empty());
        remove(&root, &path, false).unwrap();
        assert!(!path.exists() && list(&root).unwrap().len() == 1);
        // For the branch that is still there.
        let tree = create(&root, "topic", "", true).unwrap();
        remove(&root, Path::new(&tree.path), true).unwrap();

        // The files cannot be written.
        std::fs::write(root.join(".gitattributes"), "a.txt filter=bad\n").unwrap();
        plain(&["add", ".gitattributes"]);
        plain(&["commit", "-q", "-m", "filter"]);
        for (key, value) in [("filter.bad.smudge", "false"), ("filter.bad.clean", "cat"), ("filter.bad.required", "true")] {
            plain(&["config", key, value]);
        }
        crate::git_settings::allow_for_test(&root);
        assert!(create(&root, "second", "main", false).is_err());
        assert_eq!(list(&root).unwrap().len(), 1);
        assert!(!plain(&["branch", "--list"]).contains("second"));
        assert!(std::fs::read_dir(default_root(&root)).unwrap().next().is_none());
        // Nor can the first step make its folder: no branch stays behind.
        std::fs::remove_dir(default_root(&root)).unwrap();
        std::fs::create_dir_all(base.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(base.join("elsewhere"), default_root(&root)).unwrap();
        let made = create(&root, "third", "main", false);
        assert_eq!(made.is_err(), !plain(&["branch", "--list"]).contains("third"), "{made:?}");
    }

    #[test]
    fn an_unreadable_removal_record_does_not_stop_the_store_from_opening() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("sessions.db");
        let tree = dir.path().join("tree");
        std::fs::create_dir_all(&tree).unwrap();
        std::fs::write(tree.join(".git"), "gitdir: elsewhere").unwrap();
        drop(crate::session_store::SessionStore::open(db.clone()).unwrap());
        let conn = rusqlite::Connection::open(&db).unwrap();
        let columns = conn
            .prepare("SELECT * FROM worktree_removals")
            .unwrap()
            .column_names()
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();
        assert!(columns.contains(&"sessions_json".to_string()), "{columns:?}");
        conn.execute(
            "INSERT INTO worktree_removals (path, sessions_json) VALUES (?1, 'not json')",
            [tree.to_string_lossy()],
        )
        .unwrap();
        drop(conn);
        assert!(crate::session_store::SessionStore::open(db.clone()).is_ok());
        let kept: i64 = rusqlite::Connection::open(&db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM worktree_removals", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, 1);
    }

    #[test]
    fn parses_literal_paths_and_worktree_flags() {
        let trees = parse_worktrees("worktree /repo\0HEAD abc\0branch refs/heads/main\0\0worktree /a\nquoted\"path\0HEAD def\0detached\0locked reason\0prunable missing\0\0");
        assert!(trees[0].is_main);
        assert_eq!(trees[1].path, "/a\nquoted\"path");
        assert!(trees[1].locked && trees[1].prunable);
        assert!(!trees[1].is_main);
    }

    #[test]
    fn project_hook_paths_require_the_main_checkout_and_a_registered_worktree() {
        let project = repo();
        let other = repo();
        let main = project.0.join("repo");
        let linked = create(&main, "feature/check", "main", false).unwrap();
        let (checkout, trees) = main_checkout(&path_to_js(&main), "not main").unwrap();
        assert!(same_path(&checkout, &main));
        assert_eq!(
            project_worktree(&trees, &linked.path).unwrap(),
            PathBuf::from(&linked.path)
        );
        assert_eq!(
            main_checkout(&linked.path, "not main").unwrap_err(),
            "not main"
        );
        assert!(project_worktree(&trees, &path_to_js(&other.0.join("repo"))).is_err());
    }

    #[test]
    fn isolates_changes_and_preserves_branch_on_removal() {
        let repo = repo();
        let root = repo.0.join("repo");
        std::fs::write(root.join("main-only"), "main change").unwrap();
        git_checked(&root, &["add", "main-only"]).unwrap();
        let tree = create(&root, "feature/test", "main", false).unwrap();
        let path = Path::new(&tree.path);
        assert!(!path.join("main-only").exists());
        assert!(git(path, &["diff", "--cached", "--name-only"])
            .unwrap()
            .is_empty());
        std::fs::write(path.join("feature-only"), "feature change").unwrap();
        git_checked(path, &["add", "feature-only"]).unwrap();
        git_checked(
            path,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-m",
                "feature commit",
            ],
        )
        .unwrap();
        let commit = git(path, &["rev-parse", "HEAD"]).unwrap();
        assert_ne!(commit, git(&root, &["rev-parse", "HEAD"]).unwrap());
        assert_eq!(
            git(&root, &["diff", "--cached", "--name-only"])
                .unwrap()
                .trim(),
            "main-only"
        );
        assert!(!root.join("feature-only").exists());
        std::fs::write(path.join("uncommitted"), "keep unless forced").unwrap();
        assert!(remove(&root, path, false).is_err());
        assert!(path.join("uncommitted").exists());
        assert!(remove(&root, &root, true).is_err());
        remove(&root, path, true).unwrap();
        assert!(root.join("main-only").exists());
        assert_eq!(
            git(&root, &["rev-parse", "--verify", "refs/heads/feature/test"]).unwrap(),
            commit
        );
    }

    /// `--assume-unchanged` and `--skip-worktree`, as people use them for a config of their own.
    #[test]
    fn an_edit_that_git_was_told_not_to_look_at_is_named() {
        let repo = repo();
        let root = repo.0.join("repo");
        for name in ["assumed", "skipped", "same", "left-out"] {
            std::fs::write(root.join(name), name).unwrap();
        }
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "files"]).unwrap();
        let tree = create(&root, "marked", "main", false).unwrap();
        let path = Path::new(&tree.path);
        git_checked(path, &["update-index", "--assume-unchanged", "assumed"]).unwrap();
        git_checked(path, &["update-index", "--skip-worktree", "skipped", "same", "left-out"]).unwrap();
        std::fs::remove_file(path.join("left-out")).unwrap();
        let unseen = || { let mut shown = tree.clone(); inspect(&mut shown); assert_eq!(shown.dirty, Some(false)); shown.unseen };
        assert!(unseen().is_empty(), "a sparse checkout looks like this");
        for name in ["assumed", "skipped"] {
            std::fs::write(path.join(name), "only here").unwrap();
        }
        assert_eq!(unseen(), ["assumed", "skipped"]);
        assert!(refuse_loss(path, &root).unwrap_err().contains("assumed, skipped"));
    }

    /// Git goes by this setting when it decides whether a worktree is clean, and deletes the file.
    #[test]
    fn a_new_file_keeps_the_worktree_also_when_git_was_told_not_to_name_it() {
        let repo = repo();
        let root = repo.0.join("repo");
        let place = repo.0.join("quiet-tree");
        git(&root, &["worktree", "add", "-q", "-b", "quiet", place.to_str().unwrap()]).unwrap();
        git(&root, &["config", "status.showUntrackedFiles", "no"]).unwrap();
        crate::git_settings::allow_for_test(&root);
        std::fs::write(place.join("new.txt"), "only here").unwrap();
        let kept = remove(&root, &place, false);
        assert!(kept.unwrap_err().contains("uncommitted or untracked") && place.join("new.txt").exists());
        std::fs::remove_file(place.join("new.txt")).unwrap();
        remove(&root, &place, false).unwrap();
        assert!(!place.exists());
    }

    #[test]
    fn orchestration_worktree_starts_from_the_lead_checkout_contents() {
        let repo = repo();
        let root = repo.0.join("repo");
        std::fs::write(root.join("tracked.txt"), "head\n").unwrap();
        std::fs::write(root.join("deleted.txt"), "delete me\n").unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(
            &root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-m",
                "files",
            ],
        )
        .unwrap();
        std::fs::write(root.join("tracked.txt"), "lead dirty\n").unwrap();
        std::fs::write(root.join("untracked.txt"), "lead new\n").unwrap();
        std::fs::remove_file(root.join("deleted.txt")).unwrap();

        let tree = create_seeded(&root, "ante/orch-testworker").unwrap();
        let worker = Path::new(&tree.path);
        assert_eq!(
            std::fs::read_to_string(worker.join("tracked.txt")).unwrap(),
            "lead dirty\n"
        );
        assert_eq!(
            std::fs::read_to_string(worker.join("untracked.txt")).unwrap(),
            "lead new\n"
        );
        assert!(!worker.join("deleted.txt").exists());
        assert_eq!(
            create_seeded(&root, "ante/orch-testworker").unwrap().path,
            tree.path
        );

        std::fs::write(root.join("tracked.txt"), "later lead edit\n").unwrap();
        assert!(create_seeded(&root, "ante/orch-testworker").is_err());
        assert_eq!(
            std::fs::read_to_string(worker.join("tracked.txt")).unwrap(),
            "lead dirty\n"
        );
        remove(&root, worker, true).unwrap();
    }

    #[test]
    fn a_worker_of_a_project_inside_a_repository_gets_the_files_of_that_folder() {
        let repo = repo();
        let root = repo.0.join("repo");
        std::fs::create_dir(root.join("app")).unwrap();
        std::fs::write(root.join("app/a.txt"), "head\n").unwrap();
        std::fs::write(root.join("a.txt"), "top\n").unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "files"]).unwrap();
        std::fs::write(root.join("app/a.txt"), "lead\n").unwrap();
        std::fs::write(root.join("app/new.txt"), "lead new\n").unwrap();
        let tree = create_seeded(&root.join("app"), "ante/orch-inside").unwrap();
        let read = |name: &str| std::fs::read_to_string(Path::new(&tree.path).join(name)).unwrap_or_default();
        assert_eq!((read("app/a.txt"), read("app/new.txt"), read("a.txt")), ("lead\n".into(), "lead new\n".into(), "top\n".into()));
        assert!(!Path::new(&tree.path).join("new.txt").exists());
        // Asked again: it is the same state, seen from the same folder.
        assert_eq!(create_seeded(&root.join("app"), "ante/orch-inside").unwrap().path, tree.path);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_the_project_folder_is_not_followed_out_of_the_worktree() {
        let repo = repo();
        let root = repo.0.join("repo");
        let outside = repo.0.join("outside");
        std::fs::create_dir(&outside).unwrap();
        for name in ["a.txt", "gone.txt"] {
            std::fs::write(outside.join(name), "mine\n").unwrap();
        }
        std::os::unix::fs::symlink(&outside, root.join("app")).unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "link"]).unwrap();
        std::fs::remove_file(root.join("app")).unwrap();
        std::fs::create_dir(root.join("app")).unwrap();
        std::fs::write(root.join("app/a.txt"), "lead\n").unwrap();
        let error = create_seeded(&root.join("app"), "ante/orch-link").unwrap_err();
        assert!(error.contains("symbolic link"), "{error}");
        // A repository behind the link with the same change is not the lead's state either.
        git_checked(&outside, &["init"]).unwrap();
        git_checked(&outside, &["add", "gone.txt"]).unwrap();
        git_checked(&outside, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "outside"]).unwrap();
        let tree = create(&root, "ante/linked", "HEAD", false).unwrap();
        std::fs::write(root.join("app/a.txt"), "mine\n").unwrap();
        assert!(!checkout_state_matches(&root.join("app"), Path::new(&tree.path)));
        for name in ["a.txt", "gone.txt"] {
            assert_eq!(std::fs::read_to_string(outside.join(name)).unwrap(), "mine\n");
        }
    }

    #[test]
    fn a_workers_branch_stays_when_only_it_has_a_commit() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let there = |name: &str| git(&root, &["rev-parse", "--verify", &format!("refs/heads/{name}")]).is_ok();
        for (name, extra, kept) in [("ante/orch-plain", None, false), ("ante/orch-own", Some(false), true), ("ante/orch-shared", Some(true), false)] {
            for with_tree in [true, false] {
                let tree = create_seeded(&root, name).unwrap();
                let path = Path::new(&tree.path);
                if let Some(shared) = extra {
                    git_checked(path, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", name]).unwrap();
                    if shared {
                        git_checked(&root, &["branch", "-f", "elsewhere", name]).unwrap();
                    }
                }
                if with_tree {
                    remove_worker(&store, &root, path).map(|_| ()).unwrap();
                } else {
                    remove(&root, path, true).unwrap();
                    tauri::async_runtime::block_on(git_orchestration_branch_remove(path_to_js(&root), name.into())).unwrap();
                }
                assert!(!path.exists());
                assert_eq!(there(name), kept, "{name} {with_tree}");
                if kept {
                    git_checked(&root, &["branch", "-D", name]).unwrap();
                }
            }
        }
    }

    #[test]
    fn a_worker_with_ignored_files_that_only_it_has_is_kept() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        std::fs::write(root.join(".gitignore"), "*.env\ndata/\nnode_modules/\nlinked\n").unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let put = |root: &Path, name: &str, text: &str| {
            std::fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
            std::fs::write(root.join(name), text).unwrap();
        };
        put(&root, "a.env", "KEY=1\n");
        put(&root, "data/one/x", "same\n");
        put(&root, "data/lead-only", "lead\n");
        std::fs::write(repo.0.join("outside"), "out\n").unwrap();
        // What the worker has besides the copies, and the name that is shown.
        let cases: [(&str, &str, Option<&str>); 6] = [
            ("copies", "", None),
            ("new", "new.env", Some("new.env")),
            ("other", "a.env", Some("a.env")),
            ("deep", "data/one/y", Some("data/")),
            ("deep-other", "data/one/x", Some("data/")),
            ("rebuilt", "node_modules/x", None),
        ];
        for (name, extra, shown) in cases {
            let tree = create_seeded(&root, &format!("ante/orch-{name}")).unwrap();
            let path = Path::new(&tree.path);
            put(path, "a.env", "KEY=1\n");
            put(path, "data/one/x", "same\n");
            #[cfg(unix)]
            std::os::unix::fs::symlink(repo.0.join("outside"), path.join("linked")).unwrap();
            if !extra.is_empty() {
                put(path, extra, "KEY=2\n");
            }
            match (remove_worker(&store, &root, path), shown) {
                (Ok(_), None) => assert!(!path.exists(), "{name}"),
                (Err(why), Some(shown)) => {
                    assert!(why.contains(shown) && why.contains(&tree.path) && why.contains("Git ignores"), "{name}: {why}");
                    assert_eq!(std::fs::read_to_string(path.join(extra)).unwrap(), "KEY=2\n", "{name}");
                    assert!(git(&root, &["rev-parse", "--verify", &format!("ante/orch-{name}")]).is_ok(), "{name}");
                }
                (result, _) => panic!("{name}: {:?}", result.err()),
            }
        }
        // Too much to compare, and a list that cannot be read, count as something there.
        let two = |entries, bytes| {
            also_there(&root.join("data"), &root.join("data"), &repo.0.join("elsewhere"), &mut Budget { entries, bytes })
        };
        assert_eq!([two(9, 99), two(2, 99), two(9, 5)], [true, false, false]);
        assert!(refuse_loss(&repo.0.join("nowhere"), &root).unwrap_err().contains("could not be checked"));
    }

    #[cfg(unix)]
    #[test]
    fn a_worker_with_results_that_a_filter_hides_from_git_is_kept() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        std::fs::write(root.join(".gitattributes"), "*.ipynb filter=nb.strip\n").unwrap();
        std::fs::write(root.join("a.ipynb"), "code\n").unwrap();
        for (key, value) in [("clean", "sed /^result/d"), ("smudge", "cat")] {
            git_checked(&root, &["config", &format!("filter.nb.strip.{key}"), value]).unwrap();
            crate::git_settings::allow_for_test(&root);
        }
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "notebook"]).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        for (name, worker, lead, kept) in [
            ("same", "code\n", "code\n", false),
            ("run", "code\nresult: 1\n", "code\n", true),
            ("both", "code\nresult: 1\n", "code\nresult: 1\n", false),
        ] {
            let tree = create_seeded(&root, &format!("ante/orch-{name}")).unwrap();
            let path = Path::new(&tree.path);
            std::fs::write(path.join("a.ipynb"), worker).unwrap();
            std::fs::write(root.join("a.ipynb"), lead).unwrap();
            // Until its index is refreshed, git calls a file of another size modified.
            git_checked(path, &["add", "a.ipynb"]).unwrap();
            let mut shown = tree.clone();
            inspect(&mut shown);
            assert_eq!((shown.dirty, shown.unseen.len()), (Some(false), usize::from(worker != "code\n")), "{name}");
            match remove_worker(&store, &root, path) {
                Ok(_) => assert!(!kept && !path.exists(), "{name}"),
                Err(why) => {
                    assert!(kept && why.contains("a.ipynb") && why.contains("filter"), "{name}: {why}");
                    assert_eq!(std::fs::read_to_string(path.join("a.ipynb")).unwrap(), worker);
                }
            }
        }
    }

    #[test]
    fn a_staged_version_that_is_nowhere_else_keeps_the_worktree() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        std::fs::write(root.join("s.txt"), "head\n").unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "s"]).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let path = PathBuf::from(create_seeded(&root, "ante/orch-staged").unwrap().path);
        let write = |text: &str| std::fs::write(path.join("s.txt"), text).unwrap();
        write("staged\n");
        git_checked(&path, &["add", "s.txt"]).unwrap();
        // Edited further, and back as it is in the commit.
        for text in ["newest\n", "head\n"] {
            write(text);
            let error = remove_worker(&store, &root, &path).err().unwrap();
            assert!(error.contains("was kept") && error.contains("s.txt"), "{error}");
            assert_eq!(git(&path, &["show", ":s.txt"]).unwrap(), "staged\n");
        }
        // Staged as it is in the file, nothing is lost.
        git_checked(&path, &["add", "s.txt"]).unwrap();
        remove_worker(&store, &root, &path).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn build_folders_of_a_worker_go_to_the_trash() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        std::fs::write(root.join(".gitignore"), "build/\ndist/\ntarget/\n.next/\n").unwrap();
        for name in ["app", "b", "c"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("main"), "").unwrap();
        }
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let worker = |name: &str| {
            let tree = create_seeded(&root, &format!("ante/orch-{name}")).unwrap();
            let path = PathBuf::from(tree.path);
            for (name, text) in [("build/mine.txt", "mine"), ("app/dist/mine.txt", "mine"), (".next/x", ""), ("dist/same", "same")] {
                std::fs::create_dir_all(path.join(name).parent().unwrap()).unwrap();
                std::fs::write(path.join(name), text).unwrap();
            }
            // Only the first one has nothing but Cargo's own.
            for (name, files) in [
                ("target", &["CACHEDIR.TAG", ".rustc_info.json", "debug/x", "dist/.fingerprint/x", "wasm32-wasip1/release/x"][..]),
                ("app/target", &["x"]),
                ("b/target", &["CACHEDIR.TAG", "debug/x", "mine.txt"]),
                ("c/target", &["CACHEDIR.TAG", "mine/x"]),
            ] {
                for file in files {
                    let file = path.join(name).join(file);
                    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                    std::fs::write(file, "").unwrap();
                }
            }
            path
        };
        std::fs::create_dir(root.join("dist")).unwrap();
        std::fs::write(root.join("dist/same"), "same").unwrap();
        // Without a Trash it stays as it was.
        let path = worker("one");
        let error = remove_worker(&store, &root, &path).err().unwrap();
        assert!(error.contains("was kept") && error.contains("Trash"), "{error}");
        assert_eq!(std::fs::read_to_string(path.join("app/dist/mine.txt")).unwrap(), "mine");
        assert_eq!(std::fs::read_to_string(path.join("build/mine.txt")).unwrap(), "mine");
        let trash = path.parent().unwrap().join("trash");
        std::fs::create_dir(&trash).unwrap();
        remove_worker(&store, &root, &path).unwrap();
        assert!(!path.exists());
        let mut names: Vec<_> = std::fs::read_dir(&trash).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        let tree = path.file_name().unwrap().to_str().unwrap();
        assert_eq!(names, ["app-dist", "app-target", "b-target", "build", "c-target"].map(|name| format!("{tree} {name}")));
        assert_eq!(std::fs::read_to_string(trash.join(format!("{tree} build/mine.txt"))).unwrap(), "mine");
    }

    #[test]
    fn a_worktree_says_which_ignored_files_go_with_it() {
        let (changed, ignored) = read_status(" M a.txt\n?? \"new folder/\"\n!! .env\n!! node_modules/\n!! app/target/\n!! data/local.sqlite\n");
        assert_eq!((changed, ignored), (vec!["a.txt".to_string(), "new folder/".to_string()], vec![".env".to_string(), "data/local.sqlite".to_string()]));
        let repo = repo();
        let root = repo.0.join("repo");
        std::fs::write(root.join(".gitignore"), ".env\nnode_modules/\n").unwrap();
        git_checked(&root, &["add", "."]).unwrap();
        git_checked(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]).unwrap();
        let mut tree = create_seeded(&root, "ante/ignored").unwrap();
        std::fs::write(Path::new(&tree.path).join(".env"), "KEY=1\n").unwrap();
        std::fs::create_dir(Path::new(&tree.path).join("node_modules")).unwrap();
        std::fs::write(Path::new(&tree.path).join("node_modules/x"), "").unwrap();
        inspect(&mut tree);
        assert_eq!((tree.dirty, tree.changed.len(), &tree.ignored), (Some(false), 0, &vec![".env".to_string()]));
        std::fs::write(Path::new(&tree.path).join("new.txt"), "").unwrap();
        inspect(&mut tree);
        assert_eq!((tree.dirty, tree.changed), (Some(true), vec!["new.txt".to_string()]));
    }

    #[test]
    fn reuses_branches_and_rejects_locked_or_unregistered_paths() {
        let repo = repo();
        let root = repo.0.join("repo");
        git_checked(&root, &["branch", "existing"]).unwrap();
        let tree = create(&root, "existing", "HEAD", true).unwrap();
        assert!(create(&root, "existing", "HEAD", true).is_err());
        assert!(create(&root, "main", "HEAD", true).is_err());
        assert!(create(&root, "bad name", "HEAD", false).is_err());
        assert!(create(&root, "valid", "--help", false).is_err());
        git_checked(&root, &["worktree", "lock", &tree.path]).unwrap();
        assert!(remove(&root, Path::new(&tree.path), true).is_err());
        assert!(remove(&root, &repo.0, true).is_err());
    }

    #[test]
    fn renames_only_temporary_worktree_branches() {
        let repo = repo();
        let root = repo.0.join("repo");
        let tree = create(&root, "ante/12345678", "main", false).unwrap();
        let renamed = rename_branch(&root, Path::new(&tree.path), "ante/faster-worktrees").unwrap();
        assert_eq!(renamed.branch.as_deref(), Some("ante/faster-worktrees"));
        assert!(git(
            &root,
            &["rev-parse", "--verify", "refs/heads/ante/faster-worktrees"]
        )
        .is_ok());
        assert!(rename_branch(&root, &root, "ante/nope").is_err());

        let regular = create(&root, "feature/manual", "main", false).unwrap();
        assert!(rename_branch(&root, Path::new(&regular.path), "ante/should-not-change").is_err());
    }

    #[test]
    fn removal_preflight_is_read_only_and_rejects_blockers() {
        let repo = repo();
        let root = repo.0.join("repo");
        let tree = create(&root, "feature", "main", false).unwrap();
        let path = Path::new(&tree.path);
        std::fs::write(path.join("keep-me"), "local changes").unwrap();
        assert!(check_removal(&root, path, true, true)
            .unwrap_err()
            .contains("terminals"));
        assert!(check_removal(&root, path, false, false).is_err());
        check_removal(&root, path, true, false).unwrap();
        assert!(path.join("keep-me").exists());
        assert_eq!(list(&root).unwrap().len(), 2);
        assert!(check_removal(&root, &root, true, false).is_err());
        assert!(check_removal(&root, &repo.0, true, false).is_err());
        git_checked(&root, &["worktree", "lock", &tree.path]).unwrap();
        assert!(check_removal(&root, path, true, false)
            .unwrap_err()
            .contains("locked"));
        assert!(path.join("keep-me").exists());
    }

    #[test]
    fn references_include_archived_sessions_and_directly_opened_worktrees() {
        let repo = repo();
        let root = repo.0.join("repo");
        let tree = create(&root, "feature", "main", false).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        for (id, cwd, worktree, archived) in [
            ("shared", path_to_js(&root), Some(tree.path.clone()), 0),
            ("archived", path_to_js(&root), Some(tree.path.clone()), 1),
            ("direct", tree.path.clone(), None, 0),
            ("main", path_to_js(&root), None, 0),
        ] {
            conn.execute(
                "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, blocks_json, created_at, updated_at, worktree_cwd, archived) VALUES (?1, ?2, 'codex', 'test', 'supervised', 'Test', '[]', 0, 0, ?3, ?4)",
                rusqlite::params![id, cwd, worktree, archived],
            ).unwrap();
        }
        let mut ids = session_ids(&conn, Path::new(&tree.path)).unwrap();
        ids.sort();
        assert_eq!(ids, vec!["archived", "direct", "shared"]);
        assert!(!contains_working_dir(
            &root,
            &PathBuf::from(format!("{}-other", root.display()))
        ));
    }

    #[test]
    fn removal_preserves_shared_archived_and_direct_sessions() {
        let repo = repo();
        let root = repo.0.join("repo").canonicalize().unwrap();
        let tree = create(&root, "feature", "main", false).unwrap();
        let path = Path::new(&tree.path);
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let blocks = r#"[{"id":"u","role":"user","text":"Keep my conversation"}]"#;
        for (id, cwd, worktree, archived) in [
            ("shared", path_to_js(&root), Some(tree.path.clone()), 0),
            ("archived", path_to_js(&root), Some(tree.path.clone()), 1),
            ("direct", tree.path.clone(), None, 0),
            ("main", path_to_js(&root), None, 0),
        ] {
            conn.execute(
                "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, blocks_json, created_at, updated_at, worktree_cwd, archived, branch, provider_session_id) VALUES (?1, ?2, 'codex', 'test', 'supervised', 'Keep title', ?3, 10, 20, ?4, ?5, 'feature', 'provider')",
                rusqlite::params![id, cwd, blocks, worktree, archived],
            ).unwrap();
        }
        assert!(remove_with_sessions(&conn, &root, path, true, false).is_err());
        // An actual Git removal failure must roll back the database changes.
        std::fs::write(path.join("dirty"), "uncommitted").unwrap();
        assert!(remove_with_sessions(&conn, &root, path, false, true).is_err());
        assert_eq!(session_ids(&conn, path).unwrap().len(), 3);
        let mut removed = remove_with_sessions(&conn, path, path, true, true).unwrap();
        removed.session_ids.sort();
        assert_eq!(removed.session_ids, vec!["archived", "direct", "shared"]);
        // Git omits the verbatim prefix added by canonicalize() on Windows.
        assert!(same_path(Path::new(&removed.project_cwd), &root));
        assert!(!path.exists());
        assert!(session_ids(&conn, path).unwrap().is_empty());
        for id in &removed.session_ids {
            let row: (String, String, String, i64, i64, i64, Option<String>, Option<String>, String) = conn.query_row(
                "SELECT cwd, title, blocks_json, created_at, updated_at, worktree_removed, branch, provider_session_id, worktree_cwd FROM sessions WHERE id = ?1", [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?)),
            ).unwrap();
            let expected_cwd = if id == "direct" {
                removed.project_cwd.clone()
            } else {
                path_to_js(&root)
            };
            assert_eq!(
                row,
                (
                    expected_cwd,
                    "Keep title".into(),
                    blocks.into(),
                    10,
                    20,
                    1,
                    None,
                    None,
                    tree.path.clone()
                )
            );
        }
        let archived: bool = conn
            .query_row(
                "SELECT archived FROM sessions WHERE id = 'archived'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(archived);
        let main_removed: bool = conn
            .query_row(
                "SELECT worktree_removed FROM sessions WHERE id = 'main'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!main_removed);
        assert!(git(&root, &["rev-parse", "--verify", "refs/heads/feature"]).is_ok());
    }

    #[test]
    fn startup_recovers_interruptions_before_and_after_git_removal() {
        type StoredContext = (
            String,
            Option<String>,
            bool,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<i64>,
        );
        for git_removed in [false, true] {
            let repo = repo();
            let root = repo.0.join("repo");
            let tree = create(&root, "feature", "main", false).unwrap();
            let main = list(&root).unwrap().remove(0).path;
            let db = repo.0.join("sessions.db");
            {
                let store = SessionStore::open(db.clone()).unwrap();
                let conn = store.lock_conn().unwrap();
                conn.execute(
                    "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, created_at, updated_at, branch, provider_session_id, context_used, context_window)
                     VALUES ('s1', ?1, 'codex', 'test', 'supervised', 'Keep title', 10, 20, 'feature', 'provider', 12, 100)",
                    [&tree.path],
                ).unwrap();
                conn.execute(
                    "INSERT INTO in_flight_sessions VALUES ('s1', ?1, 3)",
                    [&tree.path],
                )
                .unwrap();
                prepare_removal(&conn, Path::new(&tree.path), &main, &["s1".into()]).unwrap();
                if git_removed {
                    remove(&root, Path::new(&tree.path), true).unwrap();
                }
                // Drop the connection without finalizing, as on process exit.
            }
            let store = SessionStore::open(db).unwrap();
            let conn = store.lock_conn().unwrap();
            let state: StoredContext = conn.query_row(
                "SELECT cwd, worktree_cwd, worktree_removed, branch, provider_session_id, context_used, context_window FROM sessions WHERE id = 's1'", [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
            ).unwrap();
            if git_removed {
                assert_eq!(state, (main, Some(tree.path), true, None, None, None, None));
            } else {
                assert_eq!(
                    state,
                    (
                        tree.path.clone(),
                        None,
                        false,
                        Some("feature".into()),
                        Some("provider".into()),
                        Some(12),
                        Some(100)
                    )
                );
                let in_flight: (String, i64) = conn
                    .query_row(
                        "SELECT cwd, sort_index FROM in_flight_sessions WHERE session_id = 's1'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(in_flight, (tree.path, 3));
            }
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM worktree_removals", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0);
        }
    }

    #[test]
    fn database_failures_keep_worktree_and_session_state_consistent() {
        let repo = repo();
        let root = repo.0.join("repo");
        let tree = create(&root, "feature", "main", false).unwrap();
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, created_at, updated_at)
             VALUES ('s1', ?1, 'codex', 'test', 'supervised', 'Keep title', 10, 20)",
            [&tree.path],
        ).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_prepare BEFORE INSERT ON worktree_removals
             BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END;",
        )
        .unwrap();
        assert!(remove_with_sessions(&conn, &root, Path::new(&tree.path), true, true).is_err());
        assert!(Path::new(&tree.path).exists());
        assert_eq!(session_ids(&conn, Path::new(&tree.path)).unwrap(), ["s1"]);
        conn.execute_batch("DROP TRIGGER fail_prepare").unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_cleanup BEFORE DELETE ON worktree_removals
             BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END;",
        )
        .unwrap();
        let removed =
            remove_with_sessions(&conn, &root, Path::new(&tree.path), true, true).unwrap();
        assert_eq!(removed.session_ids, ["s1"]);
        assert!(!Path::new(&tree.path).exists());
        let detached: bool = conn
            .query_row(
                "SELECT worktree_removed FROM sessions WHERE id = 's1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(detached);
        let pending: i64 = conn
            .query_row("SELECT COUNT(*) FROM worktree_removals", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(pending, 1);
        conn.execute_batch("DROP TRIGGER fail_cleanup").unwrap();
        reconcile_removals(&conn).unwrap();
        let detached: bool = conn
            .query_row(
                "SELECT worktree_removed FROM sessions WHERE id = 's1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(detached);
    }
}
