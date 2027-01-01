//! Inbox › Cleanup: open-PR health, merged local branches, and the data the
//! UI needs to spot leftover worktrees. Nothing here pushes or force-deletes:
//! branches go through `git branch -d` only and PRs are only ever closed.

use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::fs::{expand_home, gh_run};

const PR_FIELDS: &str = "number,title,url,headRefName,baseRefName,isDraft,isCrossRepository,mergeable,mergeStateStatus,updatedAt,author,statusCheckRollup,headRefOid";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPr {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub head_ref_name: String,
    /// SHA of the PR's head commit.
    pub head_ref_oid: String,
    pub base_ref_name: String,
    pub is_draft: bool,
    pub is_cross_repository: bool,
    /// `MERGEABLE`, `CONFLICTING` or `UNKNOWN`.
    pub mergeable: String,
    /// `CLEAN`, `DIRTY`, `BEHIND`, `BLOCKED`, `UNSTABLE`, `HAS_HOOKS`, ...
    pub merge_state_status: String,
    pub updated_at: String,
    pub author: String,
    /// `passing`, `failing`, `pending` or `none`.
    pub checks: String,
    pub failing_checks: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPr {
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    is_cross_repository: bool,
    #[serde(default)]
    mergeable: String,
    #[serde(default)]
    merge_state_status: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    author: Option<RawAuthor>,
    #[serde(default)]
    status_check_rollup: Option<Vec<RawCheck>>,
}

#[derive(Deserialize)]
struct RawAuthor {
    #[serde(default)]
    login: String,
}

#[derive(Deserialize)]
struct RawCheck {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    state: Option<String>,
}

enum CheckState {
    Pass,
    Fail,
    Pending,
}

fn check_state(check: &RawCheck) -> CheckState {
    // Commit statuses report `state`; check runs report `status`/`conclusion`.
    if let Some(state) = check.state.as_deref().filter(|s| !s.is_empty()) {
        return match state.to_ascii_uppercase().as_str() {
            "SUCCESS" => CheckState::Pass,
            "FAILURE" | "ERROR" => CheckState::Fail,
            _ => CheckState::Pending,
        };
    }
    let status = check.status.as_deref().unwrap_or("").to_ascii_uppercase();
    if !status.is_empty() && status != "COMPLETED" {
        return CheckState::Pending;
    }
    match check
        .conclusion
        .as_deref()
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED" => CheckState::Fail,
        "" => CheckState::Pending,
        // SUCCESS, NEUTRAL, SKIPPED and CANCELLED do not block anything.
        _ => CheckState::Pass,
    }
}

pub fn parse_open_prs(json: &str) -> Result<Vec<CleanupPr>, String> {
    let raw: Vec<RawPr> = serde_json::from_str(json).map_err(|error| error.to_string())?;
    Ok(raw
        .into_iter()
        .map(|pr| {
            let rollup = pr.status_check_rollup.unwrap_or_default();
            let mut failing_checks = Vec::new();
            let mut pending = false;
            for check in &rollup {
                match check_state(check) {
                    CheckState::Fail => {
                        let name = check
                            .name
                            .as_deref()
                            .filter(|n| !n.is_empty())
                            .or(check.context.as_deref())
                            .unwrap_or("check");
                        failing_checks.push(name.to_string());
                    }
                    CheckState::Pending => pending = true,
                    CheckState::Pass => {}
                }
            }
            let checks = if !failing_checks.is_empty() {
                "failing"
            } else if pending {
                "pending"
            } else if rollup.is_empty() {
                "none"
            } else {
                "passing"
            };
            CleanupPr {
                number: pr.number,
                title: pr.title,
                url: pr.url,
                head_ref_name: pr.head_ref_name,
                head_ref_oid: pr.head_ref_oid,
                base_ref_name: pr.base_ref_name,
                is_draft: pr.is_draft,
                is_cross_repository: pr.is_cross_repository,
                mergeable: pr.mergeable,
                merge_state_status: pr.merge_state_status,
                updated_at: pr.updated_at,
                author: pr.author.map(|a| a.login).unwrap_or_default(),
                checks: checks.to_string(),
                failing_checks,
            }
        })
        .collect())
}

fn valid_repo_slug(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let ok = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    ok(owner) && ok(name)
}

#[tauri::command]
pub async fn cleanup_open_prs(cwd: String, repo: String) -> Result<Vec<CleanupPr>, String> {
    if !valid_repo_slug(&repo) {
        return Err("Invalid repository".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let json = gh_run(
            &expand_home(&cwd),
            &[
                "pr", "list", "--repo", &repo, "--state", "open", "--limit", "100", "--json",
                PR_FIELDS,
            ],
            true,
        )?;
        if json.trim().is_empty() {
            return Ok(Vec::new());
        }
        parse_open_prs(&json)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Closes a PR. Never deletes the branch and never touches the remote's refs.
#[tauri::command]
pub async fn cleanup_close_pr(cwd: String, repo: String, number: u64) -> Result<(), String> {
    if !valid_repo_slug(&repo) {
        return Err("Invalid repository".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        gh_run(
            &expand_home(&cwd),
            &["pr", "close", &number.to_string(), "--repo", &repo],
            true,
        )
        .map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

// ---- local branches -------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupBranch {
    pub name: String,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupLocal {
    pub default_branch: String,
    /// Fully merged into the default branch, excluding the default branch
    /// itself and branches still sitting on its tip (nothing merged there).
    pub merged_branches: Vec<CleanupBranch>,
    /// Local branches whose upstream no longer exists on the remote.
    pub gone_branches: Vec<CleanupBranch>,
}

const REF_FORMAT: &str = "%(refname:short)%09%(objectname)%09%(upstream:track)";

/// Parses `git for-each-ref --format=REF_FORMAT`: name, sha, upstream track.
pub fn parse_branch_refs(output: &str) -> Vec<(String, String, String)> {
    output
        .lines()
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let name = cols.next()?.trim();
            let sha = cols.next()?.trim();
            if name.is_empty() || sha.is_empty() {
                return None;
            }
            Some((
                name.to_string(),
                sha.to_string(),
                cols.next().unwrap_or("").trim().to_string(),
            ))
        })
        .collect()
}

pub fn merged_candidates(
    merged: &[(String, String, String)],
    default_branch: &str,
    base_sha: &str,
) -> Vec<CleanupBranch> {
    merged
        .iter()
        .filter(|(name, sha, _)| name != default_branch && sha != base_sha)
        .map(|(name, sha, _)| CleanupBranch {
            name: name.clone(),
            sha: sha.clone(),
        })
        .collect()
}

pub fn gone_candidates(
    all: &[(String, String, String)],
    default_branch: &str,
) -> Vec<CleanupBranch> {
    all.iter()
        .filter(|(name, _, track)| name != default_branch && track.contains("gone"))
        .map(|(name, sha, _)| CleanupBranch {
            name: name.clone(),
            sha: sha.clone(),
        })
        .collect()
}

/// Safe-delete argv. Deliberately `-d`, never `-D`.
pub fn delete_branch_args(name: &str) -> Vec<String> {
    vec!["branch".into(), "-d".into(), "--".into(), name.into()]
}

/// A branch may only be deleted when the scan lists it as a candidate.
pub fn check_deletable(candidates: &[CleanupBranch], name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('-') {
        return Err("Invalid branch name".into());
    }
    if candidates.iter().any(|branch| branch.name == name) {
        Ok(())
    } else {
        Err(format!("{name} is not fully merged into the default branch"))
    }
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
        .env("GIT_OPTIONAL_LOCKS", "0");
    let output = crate::git_harden::contain(&command)?
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(stderr.trim().to_string())
    }
}

fn default_branch(root: &Path) -> Result<String, String> {
    if let Ok(head) = git(root, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        if let Some(name) = head.strip_prefix("origin/").filter(|n| !n.is_empty()) {
            return Ok(name.to_string());
        }
    }
    for name in ["main", "master"] {
        if git(
            root,
            &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}")],
        )
        .is_ok()
        {
            return Ok(name.to_string());
        }
    }
    Err("Could not determine the default branch".into())
}

fn scan_local(root: &Path) -> Result<CleanupLocal, String> {
    let default = default_branch(root)?;
    let format = format!("--format={REF_FORMAT}");
    let all = parse_branch_refs(&git(
        root,
        &["for-each-ref", &format, "refs/heads"],
    )?);
    // Merged into the local default branch or its remote counterpart.
    let base_ref = format!("refs/heads/{default}");
    let base_sha = git(root, &["rev-parse", "--verify", &base_ref]).unwrap_or_default();
    let mut merged = parse_branch_refs(&git(
        root,
        &["for-each-ref", &format, "--merged", &base_ref, "refs/heads"],
    )?);
    let remote_ref = format!("refs/remotes/origin/{default}");
    if git(root, &["rev-parse", "--verify", "--quiet", &remote_ref]).is_ok() {
        for entry in parse_branch_refs(&git(
            root,
            &["for-each-ref", &format, "--merged", &remote_ref, "refs/heads"],
        )?) {
            if !merged.iter().any(|(name, _, _)| name == &entry.0) {
                merged.push(entry);
            }
        }
    }
    Ok(CleanupLocal {
        merged_branches: merged_candidates(&merged, &default, &base_sha),
        gone_branches: gone_candidates(&all, &default),
        default_branch: default,
    })
}

#[tauri::command]
pub async fn cleanup_local(cwd: String) -> Result<CleanupLocal, String> {
    tauri::async_runtime::spawn_blocking(move || scan_local(&expand_home(&cwd)))
        .await
        .map_err(|error| error.to_string())?
}

/// `git branch -d` only. The scan is re-run so a stale UI cannot delete a
/// branch that has since gained commits.
#[tauri::command]
pub async fn cleanup_delete_branch(cwd: String, branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let scan = scan_local(&root)?;
        check_deletable(&scan.merged_branches, &branch)?;
        let args = delete_branch_args(&branch);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        git(&root, &args).map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// What to do with the local copy of a PR branch before a worktree uses it.
#[derive(Debug, PartialEq, Eq)]
pub enum BranchPlan {
    /// No local branch: create it from `origin/<branch>`.
    Create,
    /// The local branch already is the PR head.
    Reuse,
    /// The local branch is an ancestor of the PR head: move it forward.
    FastForward,
    Refuse(String),
}

/// Decision for an existing (or absent) local branch against the PR head.
/// `local_is_ancestor` is whether the local tip is an ancestor of `target`.
pub fn plan_branch(
    branch: &str,
    local: Option<&str>,
    target: &str,
    local_is_ancestor: bool,
) -> BranchPlan {
    match local {
        None => BranchPlan::Create,
        Some(sha) if sha == target => BranchPlan::Reuse,
        Some(_) if local_is_ancestor => BranchPlan::FastForward,
        Some(_) => BranchPlan::Refuse(format!(
            "Local branch {branch} has commits that are not on the pull request (or has diverged from it). Resolve it by hand, or delete the local branch, then try again."
        )),
    }
}

fn valid_sha(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Makes sure `branch` exists locally at the pull request's head so a
/// worktree can be created on it. A missing branch is fetched from `origin`.
/// An existing one is fetched and compared with `expected_sha` (the PR's
/// `headRefOid`): equal is reused, a strict ancestor is fast-forwarded, and
/// anything else is refused. Returns true if the branch was created or moved.
#[tauri::command]
pub async fn cleanup_prepare_branch(
    cwd: String,
    branch: String,
    expected_sha: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let branch = branch.trim().to_string();
        if branch.is_empty() || branch.starts_with('-') || branch.starts_with('@') {
            return Err("Invalid branch name".into());
        }
        git(&root, &["check-ref-format", "--branch", &branch])?;
        let expected = expected_sha
            .map(|sha| sha.trim().to_ascii_lowercase())
            .filter(|sha| !sha.is_empty());
        if let Some(sha) = &expected {
            if !valid_sha(sha) {
                return Err("Invalid pull request head commit".into());
            }
        }
        let spec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
        git(&root, &["fetch", "origin", "--", &spec])?;
        let remote = format!("origin/{branch}");
        let target = match expected {
            Some(sha) => {
                git(&root, &["cat-file", "-e", &format!("{sha}^{{commit}}")])
                    .map_err(|_| "The pull request head commit could not be fetched".to_string())?;
                sha
            }
            None => git(&root, &["rev-parse", "--verify", &remote])?,
        };
        let local_ref = format!("refs/heads/{branch}");
        let local = git(&root, &["rev-parse", "--verify", "--quiet", &local_ref]).ok();
        let local = local.filter(|sha| !sha.is_empty());
        let is_ancestor = match &local {
            Some(sha) => git(&root, &["merge-base", "--is-ancestor", sha, &target]).is_ok(),
            None => false,
        };
        match plan_branch(&branch, local.as_deref(), &target, is_ancestor) {
            BranchPlan::Create => {
                git(&root, &["branch", "--track", "--", &branch, &remote])?;
                Ok(true)
            }
            BranchPlan::Reuse => Ok(false),
            BranchPlan::FastForward => {
                git(&root, &["branch", "-f", "--", &branch, &target])?;
                Ok(true)
            }
            BranchPlan::Refuse(message) => Err(message),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRS: &str = r#"[
      {"number":12,"title":"Conflicting","url":"https://github.com/o/r/pull/12","headRefName":"feat/a","baseRefName":"main","isDraft":false,"isCrossRepository":false,"mergeable":"CONFLICTING","mergeStateStatus":"DIRTY","updatedAt":"2026-10-01T10:00:00Z","author":{"login":"ann"},"statusCheckRollup":[]},
      {"number":13,"title":"Failing","url":"u","headRefName":"feat/b","baseRefName":"main","isDraft":true,"isCrossRepository":true,"mergeable":"MERGEABLE","mergeStateStatus":"BLOCKED","updatedAt":"2026-11-01T10:00:00Z","author":null,"statusCheckRollup":[
        {"__typename":"CheckRun","name":"build","status":"COMPLETED","conclusion":"FAILURE"},
        {"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS"},
        {"__typename":"StatusContext","context":"ci/legacy","state":"ERROR"}]},
      {"number":14,"title":"Pending","headRefName":"x","baseRefName":"main","mergeable":"UNKNOWN","mergeStateStatus":"BEHIND","updatedAt":"2026-11-02T10:00:00Z","statusCheckRollup":[
        {"name":"build","status":"IN_PROGRESS","conclusion":""},
        {"name":"lint","status":"COMPLETED","conclusion":"SUCCESS"}]},
      {"number":15,"title":"Green","headRefName":"y","baseRefName":"main","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","updatedAt":"2026-11-02T10:00:00Z","statusCheckRollup":[
        {"name":"build","status":"COMPLETED","conclusion":"SKIPPED"},
        {"name":"t","status":"COMPLETED","conclusion":"CANCELLED"}]}
    ]"#;

    #[test]
    fn parses_prs_and_rolls_up_checks() {
        let prs = parse_open_prs(PRS).unwrap();
        assert_eq!(prs.len(), 4);
        assert_eq!(prs[0].mergeable, "CONFLICTING");
        assert_eq!(prs[0].merge_state_status, "DIRTY");
        assert_eq!(prs[0].checks, "none");
        assert_eq!(prs[0].author, "ann");
        assert_eq!(prs[1].checks, "failing");
        assert_eq!(prs[1].failing_checks, vec!["build", "ci/legacy"]);
        assert!(prs[1].is_draft && prs[1].is_cross_repository);
        assert_eq!(prs[1].author, "");
        assert_eq!(prs[2].checks, "pending");
        assert_eq!(prs[2].merge_state_status, "BEHIND");
        assert_eq!(prs[3].checks, "passing");
    }

    #[test]
    fn rejects_malformed_pr_json() {
        assert!(parse_open_prs("{").is_err());
        assert!(parse_open_prs("[]").unwrap().is_empty());
    }

    #[test]
    fn validates_repo_slugs() {
        assert!(valid_repo_slug("acme/ante.apps_1"));
        assert!(!valid_repo_slug("noslash"));
        assert!(!valid_repo_slug("a/b/c"));
        assert!(!valid_repo_slug("--flag/x"));
        assert!(!valid_repo_slug("a/b c"));
    }

    #[test]
    fn parses_branch_refs() {
        let out = "main\taaa\t\nfeat/x\tbbb\t[gone]\nold\tccc\t[behind 2]\n\nbroken";
        let refs = parse_branch_refs(out);
        assert_eq!(refs.len(), 3);
        assert_eq!(refs[1], ("feat/x".into(), "bbb".into(), "[gone]".into()));
    }

    #[test]
    fn merged_candidates_skip_default_and_untouched_tip() {
        let merged = vec![
            ("main".to_string(), "aaa".to_string(), String::new()),
            ("fresh".to_string(), "aaa".to_string(), String::new()),
            ("done".to_string(), "ccc".to_string(), String::new()),
        ];
        let names: Vec<_> = merged_candidates(&merged, "main", "aaa")
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(names, vec!["done"]);
    }

    #[test]
    fn gone_candidates_need_gone_upstream() {
        let all = parse_branch_refs("main\ta\t[gone]\nx\tb\t[gone]\ny\tc\t[ahead 1]\nz\td\t");
        let names: Vec<_> = gone_candidates(&all, "main")
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(names, vec!["x"]);
    }

    #[test]
    fn delete_never_uses_force() {
        let args = delete_branch_args("feat/x");
        assert_eq!(args, vec!["branch", "-d", "--", "feat/x"]);
        assert!(!args.iter().any(|a| a == "-D" || a == "--force" || a == "-f"));
    }

    #[test]
    fn deletable_only_when_listed_as_merged() {
        let candidates = vec![CleanupBranch {
            name: "done".into(),
            sha: "c".into(),
        }];
        assert!(check_deletable(&candidates, "done").is_ok());
        assert!(check_deletable(&candidates, "main").is_err());
        assert!(check_deletable(&candidates, "-D").is_err());
        assert!(check_deletable(&candidates, "").is_err());
    }

    #[test]
    fn plans_branch_reuse() {
        assert_eq!(plan_branch("b", None, "aaa", false), BranchPlan::Create);
        assert_eq!(plan_branch("b", Some("aaa"), "aaa", true), BranchPlan::Reuse);
        assert_eq!(
            plan_branch("b", Some("old"), "aaa", true),
            BranchPlan::FastForward
        );
        assert!(matches!(
            plan_branch("b", Some("other"), "aaa", false),
            BranchPlan::Refuse(_)
        ));
    }

    #[test]
    fn validates_head_shas() {
        assert!(valid_sha(&"a".repeat(40)));
        assert!(!valid_sha("abc"));
        assert!(!valid_sha(&"g".repeat(40)));
    }

    #[test]
    fn parses_head_ref_oid() {
        let prs = parse_open_prs(
            r#"[{"number":1,"headRefName":"x","headRefOid":"abc123","statusCheckRollup":[]}]"#,
        )
        .unwrap();
        assert_eq!(prs[0].head_ref_oid, "abc123");
    }
}
