//! Git queries and deletions behind the "Remove project" cleanup dialog.
//!
//! Worktrees are listed and removed with the existing `git_worktrees` and
//! `git_worktree_remove` commands. This module adds what they lack: local
//! branches with merged / upstream / ahead-behind state, and a branch delete
//! that is `git branch -d` unless that exact branch is force-deleted. Nothing
//! here talks to a remote.

use std::path::Path;
use std::process::Command;

use serde::Serialize;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupBranch {
    pub name: String,
    /// The commit it points at.
    pub tip: String,
    /// Fully merged into the default branch (so `git branch -d` is safe).
    pub merged: bool,
    pub is_default: bool,
    pub is_current: bool,
    /// Short upstream name such as `origin/feat`, when one is configured.
    pub upstream: Option<String>,
    /// The configured upstream no longer exists on the remote.
    pub upstream_gone: bool,
    /// Commits ahead of / behind the upstream. Zero without an upstream.
    pub ahead: u32,
    pub behind: u32,
    /// Commits on the branch that the default branch does not have.
    pub ahead_of_default: u32,
    /// Path of the worktree that has this branch checked out, if any.
    pub checked_out_at: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchCleanup {
    pub default_branch: Option<String>,
    pub branches: Vec<CleanupBranch>,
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
        .env("PATH", crate::harness::cached_gui_search_path());
    let output = crate::git_harden::contain(&command)?
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn ref_exists(root: &Path, full_ref: &str) -> bool {
    git(root, &["show-ref", "--verify", "--quiet", full_ref]).is_ok()
}

/// The branch new work merges into: the remote's HEAD, else `main`, else
/// `master`. Only a branch that exists locally or on `origin` is returned.
fn default_branch(root: &Path) -> Option<String> {
    if let Ok(head) = git(
        root,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    ) {
        if let Some(name) = head.trim().strip_prefix("origin/") {
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    ["main", "master"]
        .into_iter()
        .find(|name| {
            ref_exists(root, &format!("refs/heads/{name}"))
                || ref_exists(root, &format!("refs/remotes/origin/{name}"))
        })
        .map(str::to_string)
}

/// The ref merged-ness is measured against. The local default branch when it
/// exists, otherwise `origin/<default>`.
fn default_ref(root: &Path, default: &str) -> Option<String> {
    let local = format!("refs/heads/{default}");
    if ref_exists(root, &local) {
        return Some(local);
    }
    let remote = format!("refs/remotes/origin/{default}");
    ref_exists(root, &remote).then_some(remote)
}

/// `(ahead, behind, gone)` from `%(upstream:track,nobracket)`, which reads
/// `ahead 2, behind 1`, `ahead 2`, `behind 1`, `gone`, or nothing.
fn parse_track(track: &str) -> (u32, u32, bool) {
    let track = track.trim();
    if track == "gone" {
        return (0, 0, true);
    }
    let mut ahead = 0;
    let mut behind = 0;
    for part in track.split(',') {
        let mut words = part.split_whitespace();
        match (words.next(), words.next().and_then(|n| n.parse().ok())) {
            (Some("ahead"), Some(n)) => ahead = n,
            (Some("behind"), Some(n)) => behind = n,
            _ => {}
        }
    }
    (ahead, behind, false)
}

/// Branch name to the path of the worktree that has it checked out.
fn checked_out_branches(root: &Path) -> Vec<(String, String)> {
    let Ok(text) = git(root, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut path = String::new();
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("worktree ") {
            path = value.to_string();
        } else if let Some(branch) = line.strip_prefix("branch refs/heads/") {
            out.push((branch.to_string(), path.clone()));
        }
    }
    out
}

pub(crate) fn branch_cleanup(root: &Path) -> Result<BranchCleanup, String> {
    let default = default_branch(root);
    let merged_into: Vec<String> = match default.as_deref().and_then(|d| default_ref(root, d)) {
        Some(reference) => git(
            root,
            &[
                "for-each-ref",
                &format!("--merged={reference}"),
                "--format=%(refname:short)",
                "refs/heads",
            ],
        )?
        .lines()
        .map(|line| line.trim().to_string())
        .collect(),
        None => Vec::new(),
    };
    let current = git(root, &["symbolic-ref", "-q", "HEAD"])
        .ok()
        .and_then(|name| name.trim().strip_prefix("refs/heads/").map(str::to_string))
        .filter(|name| !name.is_empty());
    let checked_out = checked_out_branches(root);
    let default_target = default.as_deref().and_then(|d| default_ref(root, d));

    let listing = git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(objectname)",
            "refs/heads",
        ],
    )?;
    let mut branches = Vec::new();
    for line in listing.lines() {
        let mut fields = line.split('\t');
        let name = fields.next().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let upstream = fields
            .next()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let (ahead, behind, gone) = parse_track(fields.next().unwrap_or(""));
        let tip = fields.next().unwrap_or("").to_string();
        let ahead_of_default = default_target
            .as_deref()
            .and_then(|target| {
                git(
                    root,
                    &["rev-list", "--count", &format!("{target}..refs/heads/{name}")],
                )
                .ok()
            })
            .and_then(|count| count.trim().parse().ok())
            .unwrap_or(0);
        branches.push(CleanupBranch {
            name: name.to_string(),
            tip,
            merged: merged_into.iter().any(|merged| merged == name),
            is_default: default.as_deref() == Some(name),
            is_current: current.as_deref() == Some(name),
            upstream,
            upstream_gone: gone,
            ahead,
            behind,
            ahead_of_default,
            checked_out_at: checked_out
                .iter()
                .find(|(branch, _)| branch == name)
                .map(|(_, path)| path.clone()),
        });
    }
    Ok(BranchCleanup {
        default_branch: default,
        branches,
    })
}

/// Delete one local branch. `force` (`git branch -D`) is only for a branch the
/// user explicitly ticked and confirmed; otherwise `git branch -d`, which git
/// itself refuses unless the branch is merged. The default branch is never
/// deleted, and git refuses a branch that is checked out in any worktree.
/// `tip`: the commit the user saw it at. With another one by now it is not forced.
pub(crate) fn delete_branch(root: &Path, branch: &str, force: bool, tip: Option<&str>) -> Result<(), String> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') {
        return Err("Not a valid branch name".into());
    }
    git(root, &["check-ref-format", "--branch", branch])?;
    let branch_ref = format!("refs/heads/{branch}");
    if !ref_exists(root, &branch_ref) {
        return Err(format!("{branch} is not a local branch"));
    }
    if default_branch(root).as_deref() == Some(branch) {
        return Err(format!("{branch} is the default branch and is kept"));
    }
    if force && tip != Some(git(root, &["rev-parse", "--verify", &branch_ref])?.trim()) {
        return Err(format!("{branch} has other commits than the list showed, so it was kept. Look at the list again."));
    }
    git(root, &["branch", if force { "-D" } else { "-d" }, "--", branch]).map(|_| ())
}

#[tauri::command(async)]
pub fn project_cleanup_branches(cwd: String) -> Result<BranchCleanup, String> {
    branch_cleanup(&crate::fs::expand_home(&cwd))
}

#[tauri::command(async)]
pub fn project_cleanup_delete_branch(
    cwd: String,
    branch: String,
    force: Option<bool>,
    tip: Option<String>,
) -> Result<(), String> {
    delete_branch(
        &crate::fs::expand_home(&cwd),
        &branch,
        force.unwrap_or(false),
        tip.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run(root: &Path, args: &[&str]) {
        let mut full = vec![
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
        ];
        full.extend_from_slice(args);
        git(root, &full).unwrap();
    }

    fn commit(root: &Path, file: &str) {
        std::fs::write(root.join(file), file).unwrap();
        run(root, &["add", "."]);
        run(root, &["commit", "-m", file]);
    }

    fn repo() -> (Repo, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ante-cleanup-{}", uuid::Uuid::new_v4()));
        let root = dir.join("repo");
        std::fs::create_dir_all(&root).unwrap();
        run(&root, &["init", "-b", "main"]);
        commit(&root, "base");
        (Repo(dir), root)
    }

    fn find<'a>(cleanup: &'a BranchCleanup, name: &str) -> &'a CleanupBranch {
        cleanup.branches.iter().find(|b| b.name == name).unwrap()
    }

    #[test]
    fn parse_track_reads_every_shape() {
        assert_eq!(parse_track(""), (0, 0, false));
        assert_eq!(parse_track("ahead 2"), (2, 0, false));
        assert_eq!(parse_track("behind 3"), (0, 3, false));
        assert_eq!(parse_track("ahead 2, behind 1"), (2, 1, false));
        assert_eq!(parse_track("gone"), (0, 0, true));
    }

    #[test]
    fn lists_merged_and_unmerged_branches() {
        let (_guard, root) = repo();
        run(&root, &["branch", "merged"]);
        run(&root, &["checkout", "-b", "wip"]);
        commit(&root, "wip-file");
        run(&root, &["checkout", "main"]);

        let cleanup = branch_cleanup(&root).unwrap();
        assert_eq!(cleanup.default_branch.as_deref(), Some("main"));
        let main = find(&cleanup, "main");
        assert!(main.is_default && main.is_current && main.merged);
        let merged = find(&cleanup, "merged");
        assert!(merged.merged && !merged.is_default);
        assert_eq!(merged.ahead_of_default, 0);
        assert_eq!(merged.upstream, None);
        let wip = find(&cleanup, "wip");
        assert!(!wip.merged);
        assert_eq!(wip.ahead_of_default, 1);
    }

    #[test]
    fn reports_upstream_ahead_behind_and_gone() {
        let (_guard, root) = repo();
        let remote = root.parent().unwrap().join("remote.git");
        std::fs::create_dir_all(&remote).unwrap();
        run(&remote, &["init", "--bare", "-b", "main"]);
        run(
            &root,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        crate::git_settings::allow_for_test(&root);
        run(&root, &["push", "-u", "origin", "main"]);
        run(&root, &["checkout", "-b", "feat"]);
        commit(&root, "f1");
        run(&root, &["push", "-u", "origin", "feat"]);
        commit(&root, "f2");
        run(&root, &["checkout", "main"]);
        run(&root, &["checkout", "-b", "stale"]);
        run(&root, &["push", "-u", "origin", "stale"]);
        run(&root, &["push", "origin", "--delete", "stale"]);
        run(&root, &["fetch", "--prune", "origin"]);
        run(&root, &["checkout", "main"]);

        let cleanup = branch_cleanup(&root).unwrap();
        let feat = find(&cleanup, "feat");
        assert_eq!(feat.upstream.as_deref(), Some("origin/feat"));
        assert_eq!((feat.ahead, feat.behind), (1, 0));
        assert!(!feat.merged);
        let stale = find(&cleanup, "stale");
        assert!(stale.upstream_gone);
        assert!(stale.merged);
        assert_eq!(find(&cleanup, "main").upstream.as_deref(), Some("origin/main"));
    }

    #[test]
    fn marks_branches_checked_out_in_a_worktree() {
        let (guard, root) = repo();
        let tree = guard.0.join("tree");
        run(
            &root,
            &["worktree", "add", "-b", "in-tree", tree.to_str().unwrap()],
        );
        let cleanup = branch_cleanup(&root).unwrap();
        let in_tree = find(&cleanup, "in-tree");
        assert!(in_tree.checked_out_at.is_some());
        assert!(find(&cleanup, "main").checked_out_at.is_some());
        assert!(delete_branch(&root, "in-tree", false, None).is_err());
    }

    #[test]
    fn delete_uses_safe_delete_unless_forced() {
        let (_guard, root) = repo();
        run(&root, &["branch", "merged"]);
        run(&root, &["checkout", "-b", "wip"]);
        commit(&root, "wip-file");
        run(&root, &["checkout", "main"]);

        delete_branch(&root, "merged", false, None).unwrap();
        assert!(!ref_exists(&root, "refs/heads/merged"));

        assert!(delete_branch(&root, "wip", false, None).is_err());
        assert!(ref_exists(&root, "refs/heads/wip"));

        let tip = find(&branch_cleanup(&root).unwrap(), "wip").tip.clone();
        // A commit that came after the list is not agreed to.
        run(&root, &["checkout", "wip"]);
        commit(&root, "later");
        run(&root, &["checkout", "main"]);
        assert!(delete_branch(&root, "wip", true, Some(&tip)).unwrap_err().contains("other commits"));
        let tip = find(&branch_cleanup(&root).unwrap(), "wip").tip.clone();
        delete_branch(&root, "wip", true, Some(&tip)).unwrap();
        assert!(!ref_exists(&root, "refs/heads/wip"));
    }

    #[test]
    fn delete_refuses_default_current_and_odd_names() {
        let (_guard, root) = repo();
        run(&root, &["branch", "other"]);
        assert!(delete_branch(&root, "main", false, None).is_err());
        assert!(delete_branch(&root, "main", true, None).is_err());
        assert!(ref_exists(&root, "refs/heads/main"));
        run(&root, &["checkout", "other"]);
        assert!(delete_branch(&root, "other", true, None).is_err());
        assert!(delete_branch(&root, "--help", false, None).is_err());
        assert!(delete_branch(&root, "", false, None).is_err());
        assert!(delete_branch(&root, "missing", false, None).is_err());
    }
}
