//! What a repository's own settings start: nothing until the person allowed them (`git_settings`).
use super::*;
use crate::git_harden::{Ctx, TEST_CONTEXT};
use crate::git_settings::{allow_for_test, reads_only, TEST_VERSION};

struct Place {
    _dir: tempfile::TempDir,
    base: PathBuf,
    root: PathBuf,
    ran: PathBuf,
}

/// Git as a person has it in a terminal, with no settings of their own.
fn g(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "protocol.file.allow=always"])
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .output()
        .unwrap();
    assert!(out.status.success(), "{args:?} {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

impl Place {
    /// Two commits, and a file whose inode and times are not those in the index, as when an archive is unpacked.
    fn new(attr: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(base.join("appdata")).unwrap();
        TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data: base.join("appdata"), pairing: false }));
        let root = base.join("unpacked");
        std::fs::create_dir(&root).unwrap();
        g(&root, &["init", "-q", "-b", "main"]);
        g(&root, &["config", "user.name", "T"]);
        g(&root, &["config", "user.email", "t@e.invalid"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        std::fs::write(root.join(".gitattributes"), format!("*.txt {attr}\n")).unwrap();
        g(&root, &["add", "."]);
        g(&root, &["commit", "-qm", "one"]);
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        g(&root, &["commit", "-qam", "two"]);
        let place = Self { _dir: dir, ran: base.join("ran"), base, root };
        place.unpack();
        place
    }
    fn unpack(&self) {
        std::fs::remove_file(self.root.join("a.txt")).unwrap();
        std::fs::write(self.root.join("a.txt"), "two\n").unwrap();
    }
    fn config(&self, key: &str, value: &str) {
        g(&self.root, &["config", key, value]);
    }
    /// A program that leaves a mark and passes on what it is given.
    fn tool(&self) -> String {
        use std::os::unix::fs::PermissionsExt;
        let tool = self.base.join("tool.sh");
        std::fs::write(&tool, format!("#!/bin/sh\necho x >> '{}'\nif [ -f \"$1\" ]; then cat \"$1\"; else cat; fi\n", self.ran.display())).unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        tool.to_str().unwrap().to_string()
    }
    fn agent_may_start(&self) -> bool {
        let file = crate::project_files::store_file(&self.base.join("appdata"));
        crate::project_files::check(&file, Some("claude"), &self.root, &self.base).is_ok()
    }
    fn has_run(&self) -> bool {
        std::fs::remove_file(&self.ran).is_ok()
    }
}

fn asks<T: std::fmt::Debug>(result: Result<T, String>) -> bool {
    result.is_err_and(|error| error.starts_with("PROJECT_FILES:"))
}

fn look(root: &Path) {
    let _ = git_info_for(root);
    let _ = (git_diff_stats_for(root), git_diff_index_for(root), git_file_diff_for(root, "a.txt", false), git_file_diff_for(root, "a.txt", true));
    let _ = (git_history_for(root, None), git_commit_files_for(root, "HEAD"), git_commit_file_diff_for(root, "HEAD", "a.txt"));
    let _ = (git_range_context_for(root), git_branches_for(root), git_sync_for(root), git_head_message_for(root), git_staged_context_for(root));
    let _ = (crate::git_whole::unseen_changes(root), crate::worktrees::paths_for_test(root));
    for args in [
        &["diff", "HEAD"][..], &["show", "HEAD"], &["log", "-p"], &["blame", "a.txt"], &["grep", "two"], &["status", "--porcelain"],
        &["diff-files", "-p"], &["diff-index", "-p", "HEAD"], &["diff-tree", "-p", "HEAD"], &["cat-file", "--filters", "HEAD:a.txt"],
        &["update-ref", "refs/x/look", "HEAD"], &["branch", "-f", "look"], &["stash", "list"], &["worktree", "list"],
    ] {
        let _ = git_output(root, args);
    }
    let _ = git_hash_object(root, "a.txt", b"x\n");
}

type Act = (&'static str, fn(&Path) -> Result<(), String>);
const ACTS: [Act; 12] = [
    ("stage", |root| git_stage_file_for(root, "a.txt")),
    ("stage a part", |root| git_stage_contents_for(root, "a.txt", b"three\n", None)),
    ("unstage", |root| git_unstage_file_for(root, "a.txt")),
    ("commit", |root| git_commit_for(root, "more")),
    ("amend", |root| git_commit_amend_for(root, "more", None)),
    ("push", git_push_for),
    ("pull", |root| git_pull_split(root, &["--ff-only"])),
    ("sync", git_sync_changes_for),
    ("switch", |root| git_checkout_for(root, "other", None).map(|_| ())),
    ("new branch", |root| git_create_branch_for(root, "fresh").map(|_| ())),
    ("stash", |root| git_stash_for(root, None)),
    ("message for chosen files", |root| git_selected_context_for(root, &["a.txt".into()]).map(|_| ())),
];

#[test]
fn nothing_that_a_repository_names_runs_before_it_is_allowed() {
    let more = "[filter \"x\"]\n\tclean = TOOL\n";
    for (key, attr, control) in [
        ("filter.x.clean", "filter=x", &["diff", "HEAD"][..]),
        ("filter.x.smudge", "filter=x", &["cat-file", "--filters", "HEAD:a.txt"]),
        ("filter.x.process", "filter=x", &["status"]),
        ("diff.x.textconv", "diff=x", &["show", "HEAD"]),
        ("diff.x.command", "diff=x", &["diff", "HEAD~"]),
        ("diff.external", "text", &["diff", "HEAD~"]),
        ("core.fsmonitor", "text", &["status"]),
        ("hook.x.command", "text", &["branch", "-f", "control"]),
        ("include.path", "filter=x", &["diff", "HEAD"]),
        ("includeIf.gitdir:/.path", "filter=x", &["diff", "HEAD"]),
        ("hooks", "text", &["branch", "-f", "control"]),
    ] {
        let place = Place::new(attr);
        let root = &place.root;
        g(root, &["branch", "other"]);
        let tool = place.tool();
        std::fs::write(place.base.join("more"), more.replace("TOOL", &tool)).unwrap();
        match key {
            "hooks" => {
                std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
                std::fs::copy(&tool, root.join(".git/hooks/reference-transaction")).unwrap();
            }
            "hook.x.command" => {
                place.config(key, &tool);
                place.config("hook.x.event", "reference-transaction");
            }
            _ if key.starts_with("include") => place.config(key, place.base.join("more").to_str().unwrap()),
            _ => place.config(key, &tool),
        }
        // `process` speaks a protocol, so this one fails; it was started all the same.
        let _ = Command::new("git").args(control).current_dir(root).env("GIT_CONFIG_GLOBAL", "/dev/null").output();
        let newer = key == "hook.x.command" && !place.ran.exists();
        assert!(place.has_run() || newer, "{key}: Git by itself runs it");
        place.unpack();
        look(root);
        assert!(!place.has_run(), "{key}: a look ran it");
        let before = (g(root, &["rev-parse", "HEAD"]), g(root, &["symbolic-ref", "HEAD"]), std::fs::read(root.join(".git/index")).unwrap());
        place.has_run();
        for (name, act) in ACTS {
            assert!(asks(act(root)), "{key}: {name} does not ask");
            assert!(!place.has_run(), "{key}: {name} ran it");
        }
        // The Undo of a turn compares files by it. Only a filter has a say in it.
        let filter = key.starts_with("filter.") || key.starts_with("include");
        assert_eq!(asks(git_hash_object(root, "a.txt", b"x\n")), filter, "{key}");
        let now = (g(root, &["rev-parse", "HEAD"]), g(root, &["symbolic-ref", "HEAD"]), std::fs::read(root.join(".git/index")).unwrap());
        assert_eq!(before, now, "{key}");
        allow_for_test(root);
        if key != "filter.x.process" {
            std::fs::write(root.join("a.txt"), "three\n").unwrap();
            git_stage_file_for(root, "a.txt").unwrap();
            git_commit_for(root, "more").unwrap();
            assert_eq!(g(root, &["log", "-1", "--format=%s"]), "more", "{key}");
        }
    }
}

/// Hooks of a commit and of a checkout, as a folder that was copied whole brings them along.
#[test]
fn a_planted_hook_is_shown_with_its_text_and_asked_about_again_when_it_changes() {
    use std::os::unix::fs::PermissionsExt;
    let place = Place::new("text");
    let root = &place.root;
    g(root, &["branch", "other"]);
    let hooks = root.join(".git/hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let plant = |name: &str, more: &str| {
        std::fs::write(hooks.join(name), format!("#!/bin/sh\necho {name} >> '{}'{more}\n", place.ran.display())).unwrap();
        std::fs::set_permissions(hooks.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    std::fs::write(hooks.join("pre-push.sample"), "ignored").unwrap();
    std::fs::write(hooks.join("pre-push"), "#!/bin/sh\ngit lfs pre-push \"$@\"\n").unwrap();
    assert!(crate::git_settings::findings(root).is_empty(), "samples and those of git-lfs");
    plant("pre-commit", "");
    plant("post-checkout", "");
    let found = crate::git_settings::findings(root);
    let text = found[0].text.clone().unwrap();
    assert!(text.contains("# hooks/post-checkout\n#!/bin/sh") && text.contains("# hooks/pre-commit\n") && !text.contains("lfs"), "{text}");
    std::fs::write(root.join("a.txt"), "three\n").unwrap();
    assert!(asks(git_commit_for(root, "x")) && asks(git_checkout_for(root, "other", None)) && !place.has_run());
    allow_for_test(root);
    git_stage_file_for(root, "a.txt").unwrap();
    git_commit_for(root, "x").unwrap();
    assert!(place.has_run());
    git_checkout_for(root, "other", None).unwrap();
    assert!(place.has_run());
    // The same path with other text.
    plant("pre-commit", "; true");
    assert!(asks(git_commit_for(root, "y")) && !place.has_run());
}

/// With the filter blank the file is the one in the index, so Git would note its size and times there. After the Yes it
/// would then take the file for recorded, and never put it through the filter.
#[test]
fn a_look_without_the_filter_writes_nothing_into_the_index() {
    let place = Place::new("filter=x");
    let root = &place.root;
    place.config("filter.x.clean", "tr a-z A-Z");
    place.config("filter.x.required", "true");
    std::fs::File::options().write(true).open(root.join("a.txt")).unwrap().set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600)).unwrap();
    let index = std::fs::read(root.join(".git/index")).unwrap();
    // `required` with a blank filter would be an error.
    for args in [&["status", "--porcelain"][..], &["diff", "HEAD"]] {
        git_checked(root, args).unwrap();
    }
    assert!(std::fs::read(root.join(".git/index")).unwrap() == index);
    look(root);
    // Also when the caller does not ask for it itself.
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(root).arg("status");
    assert!(crate::git_harden::contain(&cmd).unwrap().output().unwrap().status.success());
    assert!(std::fs::read(root.join(".git/index")).unwrap() == index);
    // Git started by `gh`, too.
    let mut cmd = Command::new("git");
    crate::git_harden::harden_env(&mut cmd, root).unwrap();
    assert!(cmd.arg("status").current_dir(root).output().unwrap().status.success());
    let mut cmd = Command::new("git");
    crate::git_harden::harden_env(&mut cmd, root).unwrap();
    assert!(cmd.args(["diff", "HEAD"]).current_dir(root).output().unwrap().status.success());
    assert!(std::fs::read(root.join(".git/index")).unwrap() == index);
    // A file that only has other times is not taken for a changed one.
    std::fs::write(root.join("b.txt"), "new\n").unwrap();
    let names: Vec<_> = git_diff_index_for(root).files.into_iter().map(|file| file.relative).collect();
    assert_eq!(names, ["b.txt"]);
    let stats = git_diff_stats_for(root);
    assert_eq!((stats.additions, stats.deletions), (1, 0));
    std::fs::remove_file(root.join("b.txt")).unwrap();
    allow_for_test(root);
    git_stage_file_for(root, "a.txt").unwrap();
    assert_eq!(g(root, &["cat-file", "blob", ":a.txt"]), "TWO");
}

/// A look goes by what was read before, so it has to see every change, also one that hides.
#[test]
fn a_look_sees_a_change_that_keeps_size_and_time() {
    let place = Place::new("filter=x");
    let root = &place.root;
    let more = place.base.join("more");
    let tool = place.tool();
    let allowed = format!("[filter \"x\"]\n\tclean = cat #{}\n", "x".repeat(tool.len() - 5));
    let other = format!("[filter \"x\"]\n\tclean = {tool}\n");
    assert_eq!(allowed.len(), other.len());
    std::fs::write(&more, allowed).unwrap();
    place.config("include.path", more.to_str().unwrap());
    allow_for_test(root);
    git_checked(root, &["diff", "HEAD"]).unwrap();
    let time = std::fs::metadata(&more).unwrap().modified().unwrap();
    std::fs::write(&more, other).unwrap();
    std::fs::File::options().write(true).open(&more).unwrap().set_modified(time).unwrap();
    place.unpack();
    assert!(asks(git_checked(root, &["diff", "HEAD"])));
    assert!(!place.has_run());
}

/// A look without the filters must not leave in the index what it saw.
#[test]
fn a_file_is_recorded_as_git_would_after_a_look_without_its_filter() {
    let place = Place::new("filter=x");
    let root = &place.root;
    place.config("filter.x.clean", "tr a-z A-Z");
    place.config("filter.x.smudge", "tr A-Z a-z");
    for text in ["three\n", "TWO\n", "two\n"] {
        std::fs::write(root.join("a.txt"), text).unwrap();
        TEST_CONTEXT.with_borrow_mut(|ctx| ctx.as_mut().unwrap().app_data = place.base.join("nothing allowed"));
        look(root);
        TEST_CONTEXT.with_borrow_mut(|ctx| ctx.as_mut().unwrap().app_data = place.base.join("appdata"));
        allow_for_test(root);
        look(root);
        git_stage_file_for(root, "a.txt").unwrap();
        let expected = g(root, &["hash-object", "--path=a.txt", "a.txt"]);
        assert_eq!(g(root, &["rev-parse", ":a.txt"]), expected, "{text}");
        let _ = git_commit_for(root, "next");
        assert_eq!(g(root, &["rev-parse", "HEAD:a.txt"]), expected, "{text}");
    }
}

#[test]
fn a_worktree_a_submodule_and_a_folder_inside_ask_for_their_repository() {
    let place = Place::new("filter=x");
    let root = &place.root;
    let tree = place.base.join("tree");
    g(root, &["worktree", "add", "-q", tree.to_str().unwrap(), "-b", "tree"]);
    let sub = root.join("pkg/app");
    std::fs::create_dir_all(&sub).unwrap();
    place.config("filter.x.clean", &place.tool());
    std::fs::write(tree.join("a.txt"), "owt\n").unwrap();
    look(&tree);
    look(&sub);
    assert!(!place.has_run());
    assert!(asks(git_stage_file_for(&tree, "a.txt")) && asks(git_commit_for(&sub, "x")));
    // One Yes is for the whole repository.
    allow_for_test(&tree);
    git_stage_file_for(&tree, "a.txt").unwrap();
    git_stage_file_for(root, "a.txt").unwrap();
    assert!(place.has_run());

    let outer = place.base.join("outer");
    std::fs::create_dir(&outer).unwrap();
    g(&outer, &["init", "-q"]);
    let plain = Place::new("filter=x");
    g(&outer, &["submodule", "--quiet", "add", plain.root.to_str().unwrap(), "in"]);
    let inner = outer.join("in");
    // As from another computer.
    g(&outer, &["config", "submodule.in.url", "https://h.invalid/in"]);
    g(&inner, &["config", "remote.origin.url", "https://h.invalid/in"]);
    allow_for_test(&outer);
    assert!(crate::git_settings::findings(&inner).is_empty(), "its core.worktree is Git's own");
    std::fs::write(inner.join("a.txt"), "owt\n").unwrap();
    git_stage_file_for(&inner, "a.txt").unwrap();
    g(&inner, &["config", "filter.x.clean", &plain.tool()]);
    look(&inner);
    assert!(!plain.has_run() && asks(git_stage_file_for(&inner, "a.txt")));
}

/// Git passes over a `.git` that is no repository and takes the next one above.
#[test]
fn a_damaged_repository_does_not_hide_the_one_around_it() {
    let place = Place::new("filter=x");
    let sub = place.root.join("sub");
    std::fs::create_dir_all(sub.join(".git")).unwrap();
    std::fs::write(sub.join("b.txt"), "b\n").unwrap();
    place.config("filter.x.clean", &place.tool());
    look(&sub);
    assert!(!place.has_run());
    assert!(asks(git_stage_file_for(&sub, "b.txt")) && !place.has_run());
}

#[test]
fn files_in_another_folder_are_not_looked_at_unasked() {
    let place = Place::new("text");
    let other = place.base.join("other");
    std::fs::create_dir(&other).unwrap();
    // Two of them: Git takes the last.
    place.config("core.worktree", place.root.to_str().unwrap());
    assert!(crate::git_settings::findings(&place.root).is_empty());
    g(&place.root, &["config", "--add", "core.worktree", other.to_str().unwrap()]);
    assert!(asks(git_checked(&place.root, &["status"])) && asks(git_commit_for(&place.root, "x")));
    allow_for_test(&place.root);
    git_checked(&place.root, &["status"]).unwrap();
}

#[test]
fn what_changes_after_the_yes_is_asked_about_again() {
    let place = Place::new("filter=x");
    let root = &place.root;
    let more = place.base.join("more");
    let absent = place.base.join("absent");
    std::fs::write(&more, "[filter \"x\"]\n\tclean = cat\n").unwrap();
    place.config("include.path", more.to_str().unwrap());
    g(root, &["config", "--add", "include.path", absent.to_str().unwrap()]);
    allow_for_test(root);
    let stage = || git_stage_file_for(root, "a.txt");
    stage().unwrap();
    // The same size, and the time set back.
    let time = std::fs::metadata(&more).unwrap().modified().unwrap();
    std::fs::write(&more, "[filter \"x\"]\n\tclean = tac\n").unwrap();
    std::fs::File::options().write(true).open(&more).unwrap().set_modified(time).unwrap();
    assert!(asks(stage()));
    assert!(git_output(root, &["cat-file", "--filters", "HEAD:a.txt"]).is_none());
    allow_for_test(root);
    stage().unwrap();
    // One that was not there.
    std::fs::write(&absent, "[diff]\n\texternal = x\n").unwrap();
    assert!(asks(stage()));
    std::fs::remove_file(&absent).unwrap();
    stage().unwrap();
    // As it was before: still allowed, so changing branches does not ask each time.
    std::fs::write(&more, "[filter \"x\"]\n\tclean = cat\n").unwrap();
    stage().unwrap();
}

/// What cannot be shown whole cannot be allowed, and Git is not started with it at all.
#[test]
fn settings_that_cannot_be_read_stop_git() {
    let place = Place::new("text");
    let more = place.base.join("more");
    std::fs::create_dir(&more).unwrap();
    place.config("include.path", more.to_str().unwrap());
    let error = git_commit_for(&place.root, "x").unwrap_err();
    assert!(error.starts_with("PROJECT_FILES:") && error.contains("\"parts\":0"), "{error}");
    assert!(git_output(&place.root, &["status"]).is_none());

    // Git itself would go on with a hook that nobody can read.
    use std::os::unix::fs::PermissionsExt;
    let place = Place::new("text");
    let hook = place.root.join(".git/hooks/pre-commit");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o111)).unwrap();
    g(&place.root, &["status"]);
    assert!(asks(git_checked(&place.root, &["status"])));
}

/// `ext::` and its like: the address is a command.
#[test]
fn an_address_that_starts_a_program_is_asked_about() {
    for (key, value) in [("remote.origin.url", "ext::sh -c x"), ("remote.origin.pushurl", "odd::x"), ("url.ext::sh -c x.insteadOf", "https://")] {
        let place = Place::new("text");
        place.config(key, value);
        assert!(asks(git_push_for(&place.root)) && asks(git_sync_changes_for(&place.root)), "{key}");
    }
}

#[test]
fn ordinary_setups_keep_working_and_the_persons_own_settings_are_never_asked_about() {
    // `git lfs install --local`, and what a clone with a sparse checkout and the file watcher sets.
    let place = Place::new("filter=lfs");
    for (key, value) in [
        ("filter.lfs.clean", "git-lfs clean -- %f"), ("filter.lfs.smudge", "git-lfs smudge -- %f"),
        ("filter.lfs.process", "git-lfs filter-process"), ("filter.lfs.required", "true"),
        ("core.fsmonitor", "true"), ("extensions.worktreeConfig", "true"), ("core.repositoryformatversion", "1"),
        ("remote.origin.url", "git@example.invalid:a/b.git"), ("branch.main.remote", "origin"), ("commit.gpgsign", "false"),
    ] {
        place.config(key, value);
    }
    assert!(crate::git_settings::findings(&place.root).is_empty());

    // husky: a commit asks once, a look does not and sees everything.
    let place = Place::new("text");
    place.config("core.hooksPath", ".husky/_");
    std::fs::write(place.root.join("a.txt"), "three\n").unwrap();
    assert_eq!(git_diff_stats_for(&place.root).additions, 1);
    let found = crate::git_settings::findings(&place.root);
    assert!(found[0].allows[0].contains("runs the programs in the folder “.husky/_”"), "{found:?}");
    allow_for_test(&place.root);
    git_stage_file_for(&place.root, "a.txt").unwrap();
    git_commit_for(&place.root, "x").unwrap();

    // A filter in the person's own settings runs for a look and for an action, also where the project chooses it.
    let place = Place::new("filter=mine");
    let own = place.base.join("own");
    std::fs::write(&own, format!("[filter \"mine\"]\n\tclean = {}\n", place.tool())).unwrap();
    let run = |args: &[&str]| {
        let mut cmd = git_cmd_for_args(args);
        cmd.arg("-C").arg(&place.root).args(args).env("GIT_CONFIG_GLOBAL", &own);
        crate::git_harden::contain(&cmd).unwrap().output().unwrap().status.success()
    };
    assert!(run(&["diff", "HEAD"]) && place.has_run());
    // Also while something of the project is blank.
    place.config("filter.other.clean", "x");
    place.unpack();
    assert!(run(&["diff", "HEAD"]) && place.has_run());
    allow_for_test(&place.root);
    place.unpack();
    assert!(run(&["add", "a.txt"]) && place.has_run());
}

/// X3: hooks do not keep a partial clone from getting what it left out, and a Yes lets it fetch as well.
#[test]
fn a_partial_clone_with_hooks_still_fetches_what_is_missing() {
    let place = Place::new("text");
    g(&place.root, &["config", "uploadpack.allowFilter", "true"]);
    let clone = place.base.join("clone");
    g(&place.base, &["clone", "-q", "--no-local", "--filter=blob:none", "--no-checkout", place.root.to_str().unwrap(), "clone"]);
    let blob = |rev: &str| git_stdout(&place.root, &["rev-parse", rev]).unwrap();
    let (one, two) = (blob("HEAD~:a.txt"), blob("HEAD:a.txt"));
    let set = |key: &str, value: &str| g(&clone, &["config", key, value]);
    let has = |id: &str| git_output(&clone, &["cat-file", "blob", id]).is_some();
    // Stands for an address on another computer: whether something is asked of it is what counts.
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let url = format!("https://{}/r.git", server.local_addr().unwrap());
    let count = calls.clone();
    // Hangs up on whoever calls. Ends with the test program.
    std::thread::spawn(move || {
        for call in server.incoming() {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            drop(call);
        }
    });
    let called = || calls.swap(0, std::sync::atomic::Ordering::SeqCst) > 0;
    let asked = |id: &str| {
        assert!(!has(id));
        called()
    };
    assert!(!has(&one), "a folder of this Mac: Git would start its counterpart there");
    set("remote.origin.url", &url);
    assert!(asked(&one));
    set("filter.x.clean", "cat");
    assert!(!asked(&one), "something else is left to allow");
    set("core.hooksPath", ".husky/_");
    g(&clone, &["config", "--unset", "filter.x.clean"]);
    assert!(asked(&one), "hooks are off for a look");
    set("filter.x.clean", "cat");
    allow_for_test(&clone);
    assert!(asked(&two));
    // The saved login of the person would go to whoever these name, so not even after a Yes.
    for (key, value) in [
        ("http.curloptResolve", "+h.invalid:443:127.0.0.1"), ("http.sslVerify", "false"), ("http.https://127.0.0.1/.proxy", "http://127.0.0.1:1"),
        ("credential.helper", ""), ("credential.https://h.username", "x"), ("url.https://127.0.0.1/.insteadOf", "x"), ("remote.origin.proxy", ""),
        ("core.sshCommand", "ssh"), ("core.askPass", "x"),
    ] {
        set(key, value);
        for allowed in [false, true] {
            if allowed {
                allow_for_test(&clone);
            }
            assert!(!asked(&two), "{key}, allowed: {allowed}");
            look(&clone);
            assert!(!called(), "{key}, allowed: {allowed}: a look");
        }
        g(&clone, &["config", "--unset", key]);
    }
    set("remote.origin.url", "ext::sh -c x");
    allow_for_test(&clone);
    assert!(!has(&two), "an odd address never");
    // A remote with only a filter counts as one to ask as well, and this one is a folder of this Mac.
    set("remote.origin.url", &url);
    set("remote.other.url", place.root.to_str().unwrap());
    set("remote.other.partialCloneFilter", "blob:none");
    allow_for_test(&clone);
    assert!(!asked(&two));
}

/// The numbers are in SECURITY.md. An older Git does not do as it is told, so it is not started where that counts.
#[test]
fn an_older_git_is_not_trusted_with_what_it_does_not_know() {
    let place = Place::new("filter=x");
    let status = || git_checked(&place.root, &["status"]);
    TEST_VERSION.set(Some([2, 30, 9]));
    status().unwrap();
    place.config("filter.x.clean", &place.tool());
    assert!(asks(status()));
    TEST_VERSION.set(Some([2, 31, 0]));
    status().unwrap();
    for (version, stops) in [([2, 39, 3], false), ([2, 39, 4], true), ([2, 44, 0], false), ([2, 44, 1], true), ([2, 40, 1], false), ([2, 45, 0], true), ([3, 0, 0], true)] {
        let place = Place::new("text");
        place.config("extensions.partialClone", "origin");
        place.config("remote.origin.url", "ext::x");
        TEST_VERSION.set(Some(version));
        assert_eq!(git_checked(&place.root, &["status"]).is_ok(), stops, "{version:?}");
        // One that fetches from an ordinary address may.
        place.config("remote.origin.url", "https://example.invalid/r");
        git_checked(&place.root, &["status"]).unwrap();
    }
    // One of the person's own: the old Git cannot be told to leave others alone, so it is not started in any.
    g(&place.base, &["init", "-q", "--bare", "own"]);
    for (version, starts) in [([2, 37, 9], false), ([2, 38, 0], true)] {
        TEST_VERSION.set(Some(version));
        assert_eq!(git_checked(&place.base.join("own"), &["rev-parse", "--is-bare-repository"]).is_ok(), starts, "{version:?}");
    }
    // A folder that only looks like a repository.
    let bare = place.base.join("looks");
    g(&place.base, &["init", "-q", "--bare", "looks"]);
    std::fs::write(bare.join("config"), format!("[core]\n\tbare = true\n\tfsmonitor = {}\n", place.tool())).unwrap();
    for version in [[2, 37, 1], [2, 38, 0]] {
        TEST_VERSION.set(Some(version));
        assert!(git_checked(&bare, &["rev-parse", "HEAD"]).is_err(), "{version:?}");
    }
    TEST_VERSION.set(None);
    assert!(!place.has_run());
}

#[test]
fn commands_are_taken_for_reading_only_in_the_forms_that_read() {
    for args in [
        &["status"][..], &["-c", "a=b", "--literal-pathspecs", "diff", "HEAD"], &["config", "--get", "a.b"], &["config", "--bool", "a.b"], &["config", "-z", "--list"],
        &["remote"], &["remote", "-v"], &["remote", "get-url", "origin"], &["worktree", "list", "--porcelain"], &["stash", "list"],
        &["cat-file", "-p", "HEAD"], &["hash-object", "--no-filters", "--", "a"], &["check-attr", "filter", "--", "a"], &["branch", "-D", "x"],
    ] {
        assert!(reads_only(args, false), "{args:?}");
    }
    for args in [
        &["add", "a"][..], &["commit"], &["checkout", "x"], &["fetch"], &["pull"], &["push"], &["stash"], &["stash", "push"], &["worktree", "add", "x"],
        &["worktree", "remove", "x"], &["config", "a.b", "c"], &["config", "--unset", "a.b"], &["remote", "add", "x", "y"], &["remote", "update"],
        &["cat-file", "--filters", "HEAD:a"], &["cat-file", "--textconv", "HEAD:a"], &["hash-object", "--path=a", "--", "a"], &["hash-object", "-w", "--stdin"],
        &["update-index", "--refresh"], &["checkout-index", "a"], &["read-tree", "HEAD"], &["reset"], &["merge", "x"], &["rebase"], &["submodule", "update"],
        &["archive", "HEAD"], &["ls-remote"], &["gc"], &["apply", "x"], &["-c", "status", "add", "a"], &["difftool"], &["unknown"],
    ] {
        assert!(!reads_only(args, false), "{args:?}");
    }
    assert!(reads_only(&["add", "-A"], true) && !reads_only(&["commit"], true) && !reads_only(&["checkout", "x"], true));
}

/// Y4, for Git: every hidden start is a folder of someone else's program. `gh` starts Git as well.
#[test]
fn the_git_that_gh_starts_runs_none_of_it_either() {
    let place = Place::new("filter=x");
    place.config("filter.x.clean", &place.tool());
    let mut cmd = Command::new("git");
    crate::git_harden::harden_env(&mut cmd, &place.root).unwrap();
    assert!(cmd.args(["diff", "HEAD"]).current_dir(&place.root).output().unwrap().status.success());
    assert!(!place.has_run());
    // A partial clone, whose missing files Git would fetch with the program that the repository names.
    place.config("remote.o.url", "ssh://h.invalid/r");
    place.config("remote.o.promisor", "true");
    // One that waits for no input: Git would wait for it in turn.
    let ssh = place.base.join("ssh.sh");
    std::fs::write(&ssh, format!("#!/bin/sh\necho x >> '{}'\nexit 1\n", place.ran.display())).unwrap();
    std::fs::set_permissions(&ssh, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    place.config("core.sshCommand", ssh.to_str().unwrap());
    let id = g(&place.root, &["rev-parse", "HEAD:a.txt"]);
    std::fs::remove_file(place.root.join(".git/objects").join(&id[..2]).join(&id[2..])).unwrap();
    let _ = Command::new("git").args(["cat-file", "-p", &id]).current_dir(&place.root).output();
    assert!(place.has_run(), "Git by itself runs it");
    let mut cmd = Command::new("git");
    crate::git_harden::harden_env(&mut cmd, &place.root).unwrap();
    for args in [&["diff", "HEAD"][..], &["status", "--porcelain"], &["cat-file", "-p", &id]] {
        let mut one = Command::new("git");
        one.envs(cmd.get_envs().filter_map(|(key, value)| Some((key, value?)))).args(args).current_dir(&place.root).output().unwrap();
        assert!(!place.has_run(), "{args:?}");
    }
    let input = GitPrCreateInput { title: "t".into(), body: String::new(), base: "main".into(), head: "x".into() };
    assert!(asks(git_pr_create_for(&place.root, &input)));
    // After a Yes too it fetches nothing by itself, with a program of the repository or without.
    allow_for_test(&place.root);
    let mut cmd = Command::new("git");
    crate::git_harden::harden_env(&mut cmd, &place.root).unwrap();
    cmd.args(["cat-file", "-p", &id]).current_dir(&place.root).output().unwrap();
    assert!(!place.has_run());
    place.config("core.worktree", place.base.to_str().unwrap());
    assert!(asks(crate::git_harden::harden_env(&mut cmd, &place.root)));
    // `gh` itself is not started here, only looked up: without one there is nothing to refuse.
    if crate::harness::resolve_gui_binary("gh").is_some() {
        assert!(asks(gh_run_raw(&place.root, &["--version"], false)));
    }
}

/// Git goes to one folder, a careless reader of `.git` or `commondir` to another one or to none.
#[test]
fn a_git_folder_that_git_would_find_elsewhere_stops_git() {
    let clean = |place: &Place, name: &str| g(&place.base, &["clone", "-q", "--no-local", place.root.to_str().unwrap(), name]);
    for (case, text) in [("two spaces", &b"gitdir:  real"[..]), ("a tab", b"gitdir: \treal"), ("nul", b"gitdir: evil\0x"), ("nul and no text", b"gitdir: evil\0\xff\n"), ("no space", b"gitdir:real"), ("a line more", b"gitdir: evil\nx\n"), ("empty", b"")] {
        let place = Place::new("filter=x");
        let root = &place.root;
        clean(&place, "other");
        std::fs::rename(root.join(".git"), root.join("evil")).unwrap();
        std::fs::rename(place.base.join("other/.git"), root.join("real")).unwrap();
        for name in [" real", "\treal"] {
            std::os::unix::fs::symlink("evil", root.join(name)).unwrap();
        }
        g(&place.base, &["config", "--file", root.join("evil/config").to_str().unwrap(), "filter.x.clean", &place.tool()]);
        std::fs::write(root.join(".git"), text).unwrap();
        place.has_run();
        look(root);
        assert!(!place.has_run(), "{case}: a look ran it");
        assert!(git_diff_stats_for(root).files == 0 && !place.has_run(), "{case}");
        assert!(asks(git_stage_file_for(root, "a.txt")) && asks(git_checked(root, &["status"])) && !place.has_run(), "{case}");
        let found = crate::git_settings::findings(root);
        assert!(found.len() == 1 && found[0].parts == 0, "{case}: nobody can allow it {found:?}");
    }
    for (case, text) in [("nul and no text", &b"../evil\0\xff\n"[..]), ("nul", b"../evil\0x"), ("space", b" ../evil"), ("empty", b"")] {
        let place = Place::new("filter=x");
        let root = &place.root;
        clean(&place, "other");
        std::fs::rename(place.base.join("other/.git"), root.join("evil")).unwrap();
        g(&place.base, &["config", "--file", root.join("evil/config").to_str().unwrap(), "filter.x.clean", &place.tool()]);
        // As it was, and kept.
        look(root);
        std::fs::write(root.join(".git/commondir"), text).unwrap();
        place.has_run();
        look(root);
        assert!(!place.has_run(), "{case}: a look ran it");
        assert!(git_diff_stats_for(root).files == 0 && !place.has_run(), "{case}");
        assert!(asks(git_stage_file_for(root, "a.txt")) && !place.has_run(), "{case}");
        assert!(crate::git_harden::own_common_dir(root).is_none(), "{case}");
    }
}

/// The second line: whatever is read here, Git itself has the last word on which folder it takes.
#[test]
fn git_is_asked_which_folder_it_takes() {
    let place = Place::new("text");
    let (root, base) = (&place.root, &place.base);
    let agree = |dir: &Path| crate::git_settings::agrees_for_test(dir);
    // Ordinary layouts: a folder inside, a worktree, a submodule, a worktree of a submodule, through a link, a bare one, none.
    std::fs::create_dir_all(root.join("pkg/app")).unwrap();
    g(root, &["worktree", "add", "-q", base.join("tree").to_str().unwrap(), "-b", "tree"]);
    let outer = base.join("outer");
    std::fs::create_dir(&outer).unwrap();
    g(&outer, &["init", "-q"]);
    g(&outer, &["submodule", "--quiet", "add", root.to_str().unwrap(), "in"]);
    g(&outer, &["config", "submodule.in.url", "https://h.invalid/in"]);
    g(&outer.join("in"), &["config", "remote.origin.url", "https://h.invalid/in"]);
    g(&outer.join("in"), &["worktree", "add", "-q", base.join("subtree").to_str().unwrap(), "-b", "subtree"]);
    std::os::unix::fs::symlink(base, base.join("link")).unwrap();
    g(base, &["init", "-q", "--bare", "bare"]);
    g(base, &["init", "-q", "--separate-git-dir", base.join("apart.git").to_str().unwrap(), "apart"]);
    std::fs::create_dir(base.join("none")).unwrap();
    for dir in ["unpacked", "unpacked/pkg/app", "tree", "outer", "outer/in", "subtree", "link/unpacked/pkg", "link/subtree", "bare", "apart", "none"] {
        let dir = base.join(dir);
        assert_eq!(agree(&dir), Ok(()), "{}", dir.display());
        // Only the last of these is no layout that Git keeps up on both sides: a commit there goes to a folder that knows
        // nothing of it, so that is shown.
        let said = crate::git_settings::findings(&dir);
        assert_eq!(said.len(), usize::from(dir.ends_with("apart")), "{}", dir.display());
        assert!(said.iter().all(|found| found.digest.starts_with("git:unusual:") && found.allows[0].contains("apart.git")), "{said:?}");
    }
    for dir in ["unpacked", "tree", "outer/in", "subtree", "link/tree"] {
        std::fs::write(base.join(dir).join("a.txt"), "owt\n").unwrap();
        git_stage_file_for(&base.join(dir), "a.txt").unwrap();
    }
    // A worktree whose repository is gone. Git stops by itself, and an agent may still work there.
    std::fs::write(base.join("none/.git"), "gitdir: /nowhere/.git/worktrees/x\n").unwrap();
    assert!(crate::git_settings::findings(&base.join("none")).is_empty() && git_checked(&base.join("none"), &["status"]).is_err());
}

/// An include that leads nowhere counts as empty, until it leads somewhere.
#[test]
fn an_include_that_git_reads_and_the_app_would_not_is_a_problem() {
    for value in ["~root/x", "~", "%(prefix)/x"] {
        let place = Place::new("text");
        place.config("include.path", value);
        let found = crate::git_settings::findings(&place.root);
        assert!(found.len() == 1 && found[0].parts == 0, "{value}");
        assert!(asks(git_commit_for(&place.root, "x")), "{value}");
    }
    let place = Place::new("filter=x");
    let (link, target) = (place.base.join("link"), place.base.join("target"));
    std::os::unix::fs::symlink(&target, &link).unwrap();
    place.config("include.path", link.to_str().unwrap());
    allow_for_test(&place.root);
    git_checked(&place.root, &["diff", "HEAD"]).unwrap();
    std::fs::write(&target, format!("[filter \"x\"]\n\tclean = {}\n", place.tool())).unwrap();
    place.unpack();
    assert!(asks(git_checked(&place.root, &["diff", "HEAD"])));
    assert!(!place.has_run() && asks(git_commit_for(&place.root, "x")));
}

fn found(root: &Path) -> Vec<crate::project_files::Finding> {
    crate::git_settings::findings(root)
}

/// A file that was stamped, such as `HEAD`, was once taken for one that had been read.
#[test]
fn an_include_of_any_file_is_followed_and_stops_even_a_look() {
    for name in ["HEAD", "commondir", "../a", "config"] {
        let place = Place::new("filter=x");
        let tool = place.tool();
        let body = format!("[filter \"x\"]\n\tclean = {tool}\n");
        match name {
            // Git takes a `HEAD` that is a link to a reference, whatever else is in it.
            "HEAD" => {
                let branch = place.root.join(".git/refs/heads/main");
                assert!(branch.is_file());
                std::fs::write(place.root.join(".git/x"), &body).unwrap();
            }
            "commondir" => {}
            "config" => {}
            _ => std::fs::write(place.root.join("a"), &body).unwrap(),
        }
        place.config("include.path", name);
        let said = found(&place.root);
        assert_eq!(said.len(), 1, "{name}");
        // It holds no settings, so it could not be read. It was once passed over without a word.
        assert_eq!(said[0].parts == 0, matches!(name, "HEAD" | "config"), "{name}"); // The last includes itself without end.
        look(&place.root);
        assert!(!place.has_run(), "{name}");
        for (act_name, act) in ACTS {
            assert!(asks(act(&place.root)), "{name}: {act_name}");
        }
        assert!(!place.has_run(), "{name}");
    }
}

#[test]
fn a_hooks_folder_that_cannot_be_listed_cannot_be_allowed() {
    use std::os::unix::fs::PermissionsExt;
    let place = Place::new("text");
    let hooks = place.root.join(".git/hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    std::fs::copy(place.tool(), hooks.join("reference-transaction")).unwrap();
    std::fs::set_permissions(&hooks, std::fs::Permissions::from_mode(0o111)).unwrap();
    let said = found(&place.root);
    let looked = {
        look(&place.root);
        place.has_run()
    };
    let asked: Vec<_> = ACTS.iter().map(|(name, act)| (*name, asks(act(&place.root)))).collect();
    std::fs::set_permissions(&hooks, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(said.len() == 1 && said[0].parts == 0 && said[0].digest.ends_with('?'), "{said:?}");
    assert!(!looked && !place.has_run());
    assert!(asked.iter().all(|(_, asked)| *asked), "{asked:?}");
}

/// Git writes the message of a commit, and the record of it, through a link.
#[test]
fn a_link_in_the_repositorys_folder_is_shown_with_where_it_leads() {
    for name in ["COMMIT_EDITMSG", "logs/HEAD", "logs", "refs/heads/more", "info", "objects/ab", "index"] {
        let place = Place::new("text");
        let target = place.base.join("outside");
        std::fs::write(&target, "mine\n").unwrap();
        let link = place.root.join(".git").join(name);
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        let _ = std::fs::remove_file(&link).or_else(|_| std::fs::remove_dir_all(&link));
        std::os::unix::fs::symlink(&target, &link).unwrap();
        for (act_name, act) in ACTS {
            assert!(asks(act(&place.root)), "{name}: {act_name}");
        }
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "mine\n", "{name}");
        let said = found(&place.root);
        let text = said[0].text.clone().unwrap();
        assert!(text.contains(&format!("{name} -> {}", target.display())), "{text}");
        assert!(said[0].digest.starts_with("git:unusual:") && !said[0].allows.iter().any(|line| line.contains("program")), "{said:?}");
        // Another target is another question.
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(place.base.join("elsewhere"), &link).unwrap();
        assert_ne!(found(&place.root)[0].digest, said[0].digest, "{name}");
    }
}

/// The person's own filter does what the repository's settings of the same tool say.
#[test]
fn a_program_of_the_persons_does_not_take_orders_from_the_repository() {
    for (key, filter) in [("lfs.extension.x.clean", "lfs"), ("other.tool.run", "mine")] {
        let place = Place::new(&format!("filter={filter}"));
        let tool = place.tool();
        let own = place.base.join("own.sh");
        std::fs::write(&own, format!("#!/bin/sh\ne=$(git config {key}); [ -n \"$e\" ] && \"$e\" </dev/null >/dev/null; cat\n")).unwrap();
        std::fs::set_permissions(&own, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        // Stands for the person's own settings, which a test must not touch: the names of their filters come from Git's answer.
        place.config(key, &tool);
        let said = found(&place.root);
        assert_eq!(said.len(), 1, "{key}");
        let program = said[0].allows.iter().any(|line| line.starts_with("Starts a program: "));
        assert_eq!(program, filter == "lfs", "{said:?}");
        assert!(crate::git_settings::switched_off_for_test(&place.root).contains(&filter.to_string()) || filter != "lfs", "{key}");
        for (name, act) in ACTS {
            assert!(asks(act(&place.root)), "{key}: {name}");
        }
        assert!(!place.has_run(), "{key}");
    }
}

/// A push to a folder of this Mac runs the hooks of the repository there.
#[test]
fn a_push_to_a_folder_on_this_mac_asks_first() {
    for key in ["remote.o.url", "remote.o.pushurl", "branch.main.remote"] {
        let place = Place::new("text");
        g(&place.root, &["init", "-q", "--bare", "x.git"]);
        std::fs::create_dir_all(place.root.join("x.git/hooks")).unwrap();
        std::fs::copy(place.tool(), place.root.join("x.git/hooks/pre-receive")).unwrap();
        if key == "remote.o.pushurl" {
            place.config("remote.o.url", "https://h.invalid/r");
        }
        place.config(key, "./x.git");
        if !key.starts_with("branch") {
            place.config("branch.main.remote", "o");
        }
        place.config("branch.main.merge", "refs/heads/main");
        assert!(asks(git_push_for(&place.root)) && asks(git_sync_changes_for(&place.root)), "{key}");
        assert!(asks(git_pull_split(&place.root, &["--ff-only"])) && asks(git_checked(&place.root, &["ls-remote", "o"])), "{key}");
        look(&place.root);
        // What stays here does not ask, nor does an agent.
        g(&place.root, &["branch", "other"]);
        std::fs::write(place.root.join("a.txt"), "three\n").unwrap();
        git_stage_file_for(&place.root, "a.txt").unwrap();
        git_commit_for(&place.root, "here").unwrap();
        git_checkout_for(&place.root, "other", None).unwrap();
        git_checkout_for(&place.root, "main", None).unwrap();
        assert!(place.agent_may_start(), "{key}");
        assert!(!place.has_run(), "{key}");
        let said = found(&place.root);
        assert!(said.len() == 1 && said[0].digest.starts_with("git:address:") && said[0].allows[0].contains("./x.git"), "{said:?}");
        allow_for_test(&place.root);
        if key == "remote.o.url" {
            git_push_for(&place.root).unwrap();
            assert!(place.has_run());
        }
    }
}

/// The person allowed all but the addresses, so what does not go to one works, and starts nothing from there.
#[test]
fn what_stays_here_starts_nothing_from_a_folder_that_was_not_allowed() {
    let place = Place::new("text");
    let (theirs, root) = (place.base.join("theirs"), &place.root);
    g(&place.base, &["clone", "-q", "--bare", root.to_str().unwrap(), theirs.to_str().unwrap()]);
    for hook in ["pre-receive", "update", "post-receive", "post-checkout", "pre-push", "reference-transaction", "post-index-change"] {
        std::fs::create_dir_all(theirs.join("hooks")).unwrap();
        std::fs::copy(place.tool(), theirs.join("hooks").join(hook)).unwrap();
    }
    g(root, &["submodule", "--quiet", "add", theirs.to_str().unwrap(), "sub"]);
    g(root, &["commit", "-qm", "sub"]);
    g(root, &["branch", "other"]);
    place.config("remote.o.url", theirs.to_str().unwrap());
    place.config("branch.main.remote", "o");
    place.config("branch.main.merge", "refs/heads/main");
    place.config("submodule.recurse", "true");
    place.config("push.recurseSubmodules", "on-demand");
    place.has_run();
    let refusal = git_commit_for(root, "x").unwrap_err();
    assert!(refusal.starts_with("PROJECT_FILES:") && refusal.contains("submodule.recurse") && !refusal.contains("git:address:"), "{refusal}");
    crate::project_files::allow_refused(&crate::project_files::store_file(&place.base.join("appdata")), &refusal, &place.base).unwrap();
    std::fs::write(root.join("a.txt"), "three\n").unwrap();
    git_stage_file_for(root, "a.txt").unwrap();
    git_commit_for(root, "here").unwrap();
    std::fs::write(root.join("a.txt"), "four\n").unwrap();
    git_stash_for(root, None).unwrap();
    git_checkout_for(root, "other", None).unwrap();
    git_checkout_for(root, "main", None).unwrap();
    git_checked(root, &["stash", "pop"]).unwrap();
    assert!(!place.has_run());
    for (name, act) in ACTS {
        if matches!(name, "push" | "pull" | "sync") {
            assert!(asks(act(root)), "{name}");
        }
    }
    // A command that nobody listed counts as going to an address.
    assert!(asks(git_checked(root, &["submodule", "update", "--init"])) && asks(git_checked(root, &["send-pack", "o"])));
    assert!(!place.has_run());
}

/// Git would get a missing file by itself, in the middle of a checkout.
#[test]
fn a_checkout_in_a_partial_clone_goes_to_no_folder_that_was_not_allowed() {
    let place = Place::new("text");
    let (theirs, clone) = (&place.root, place.base.join("clone"));
    g(theirs, &["config", "uploadpack.allowFilter", "true"]);
    g(theirs, &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    g(theirs, &["branch", "old", "HEAD~1"]);
    let url = format!("file://{}", theirs.display());
    g(&place.base, &["clone", "-q", "--filter=blob:none", &url, clone.to_str().unwrap()]);
    g(&clone, &["config", "remote.origin.url", theirs.to_str().unwrap()]);
    g(&clone, &["branch", "old", "origin/old"]);
    let old = g(theirs, &["rev-parse", "old:a.txt"]);
    let is_here = || Command::new("git").args(["cat-file", "-e", &old]).env("GIT_NO_LAZY_FETCH", "1").current_dir(&clone).output().unwrap().status.success();
    assert!(!is_here());
    let error = git_checkout_for(&clone, "old", None).unwrap_err();
    assert!(!is_here(), "{error}");
    std::fs::write(clone.join("a.txt"), "three\n").unwrap();
    git_stage_file_for(&clone, "a.txt").unwrap();
    git_commit_for(&clone, "here").unwrap();
    std::fs::write(clone.join("a.txt"), "four\n").unwrap();
    git_stash_for(&clone, None).unwrap();
    assert!(!is_here());
    allow_for_test(&clone);
    git_checkout_for(&clone, "old", None).unwrap();
    assert!(is_here());
}

/// Whatever begins a program by its address is no plain folder, and is asked about at a commit too.
#[test]
fn an_address_that_is_a_program_is_asked_about_everywhere() {
    for value in ["ext::sh -c x", "odd://h/r", "-x"] {
        let place = Place::new("text");
        place.config("remote.o.url", value);
        for (name, act) in ACTS {
            assert!(asks(act(&place.root)), "{value}: {name}");
        }
        assert!(!place.agent_may_start(), "{value}");
    }
}

/// Git refuses the first by itself, and reads nothing for the second. Both are asked about all the same.
#[test]
fn a_rewritten_address_and_an_optional_include_are_asked_about() {
    for (key, value) in [("url.ext::sh -c .insteadOf", "a/b"), ("url.ext.insteadOf", "a/b"), ("include.path", ":(optional)more")] {
        let place = Place::new("text");
        place.config("remote.origin.url", "https://h.invalid/r");
        place.config(key, value);
        assert_eq!(found(&place.root).len(), 1, "{key}");
        assert!(asks(git_push_for(&place.root)), "{key}");
    }
}

/// What the app notes by itself, such as the state before a turn, does not go through a link either.
#[test]
fn a_look_writes_nothing_through_a_link() {
    for name in ["refs", "logs", "objects/info", "refs/x"] {
        let place = Place::new("text");
        let (link, outside) = (place.root.join(".git").join(name), place.base.join("outside"));
        std::fs::create_dir_all(&link).unwrap();
        std::fs::rename(&link, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let list = || {
            let out = Command::new("find").arg(&outside).args(["-type", "f", "-exec", "cksum", "{}", "+"]).output().unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        // Looked at before the link was there.
        std::fs::remove_file(&link).unwrap();
        std::fs::rename(&outside, &link).unwrap();
        assert!(git_output(&place.root, &["status", "--porcelain"]).is_some());
        std::fs::rename(&link, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let before = list();
        let _ = git_output(&place.root, &["update-ref", "--create-reflog", "refs/x/first", "HEAD"]);
        assert_eq!(list(), before, "{name}, with what was read before");
        look(&place.root);
        assert_eq!(list(), before, "{name}");
        allow_for_test(&place.root);
        assert!(git_output(&place.root, &["update-ref", "refs/x/look", "HEAD"]).is_some(), "{name}");
    }
}

/// The second line of defence, should the app ever overlook a place that Git reads.
#[test]
fn a_setting_that_only_git_found_cannot_be_allowed() {
    let place = Place::new("text");
    assert_eq!(crate::git_settings::problem_after_missing(&place.root, "none"), None);
    place.config("core.editor", "x");
    let problem = crate::git_settings::problem_after_missing(&place.root, "core.editor").unwrap();
    assert!(problem.contains("core.editor"), "{problem}");
}

/// `git push` finds the address there although `config` names none.
#[test]
fn an_address_in_an_old_file_is_asked_about() {
    for (file, text) in [("remotes/o", "URL: ./x.git\nPush: refs/heads/main\n"), ("branches/o", "./x.git#main\n")] {
        let place = Place::new("text");
        g(&place.root, &["init", "-q", "--bare", "x.git"]);
        std::fs::create_dir_all(place.root.join("x.git/hooks")).unwrap();
        std::fs::copy(place.tool(), place.root.join("x.git/hooks/pre-receive")).unwrap();
        let path = place.root.join(".git").join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        place.config("remote.o.fetch", "+refs/heads/*:refs/remotes/o/*");
        let _ = Command::new("git").args(["push", "-q", "o", "main"]).current_dir(&place.root).output();
        assert!(place.has_run(), "{file}: Git by itself runs it");
        assert!(asks(git_push_for(&place.root)) && asks(git_checked(&place.root, &["push", "o", "main"])), "{file}");
        look(&place.root);
        assert!(!place.has_run(), "{file}");
        assert!(found(&place.root)[0].text.as_ref().unwrap().contains(&format!("# {file}\n{text}")), "{file}");
    }
}

/// Git takes the name of a remote for its address when it has none.
#[test]
fn a_remote_without_an_address_is_asked_about() {
    let refspec = "+refs/heads/*:refs/remotes/o/*";
    for (name, set) in [
        ("x.git", &[("remote.x.git.fetch", refspec)][..]),
        ("./x.git", &[("remote../x.git.fetch", refspec)]),
        ("x.git", &[("remote.x.git.tagopt", "--no-tags")]),
        ("x.git", &[("remote.x.git.promisor", "false")]),
        ("x.git", &[("remote.x.git.gh-resolved", "base")]),
        // The empty one takes the address before it away.
        ("x.git", &[("remote.x.git.url", "https://example.invalid/x"), ("remote.x.git.url", "")]),
        ("x.git", &[("remote.x.git.pushurl", "./x.git")]),
    ] {
        let place = Place::new("text");
        g(&place.root, &["init", "-q", "--bare", "x.git"]);
        std::fs::create_dir_all(place.root.join("x.git/hooks")).unwrap();
        std::fs::copy(place.tool(), place.root.join("x.git/hooks/pre-receive")).unwrap();
        for (key, value) in set {
            g(&place.root, &["config", "--add", key, value]);
        }
        let _ = Command::new("git").args(["push", "-q", name, "main"]).current_dir(&place.root).output();
        assert!(place.has_run(), "{set:?}: Git by itself runs it");
        assert!(asks(git_push_for(&place.root)) && asks(git_sync_changes_for(&place.root)) && asks(git_checked(&place.root, &["push", name, "main"])), "{set:?}");
        assert!(asks(git_checked(&place.root, &["fetch"])) && asks(git_checked(&place.root, &["fetch", "--no-tags", "--deepen", "50", name])), "{set:?}");
        look(&place.root);
        assert!(!place.has_run(), "{set:?}");
        crate::git_settings::allow_for_test(&place.root);
        git_checked(&place.root, &["fetch", name]).unwrap();
    }
}

/// Also when the settings were read as harmless: Git is asked where it would go.
#[test]
fn git_says_where_it_would_go() {
    use crate::git_settings::check_where_it_goes as check;
    let place = Place::new("text");
    let data = place.base.join("appdata");
    let to = |args: &[&str]| check(&place.root, args, Some(&data));
    assert!(to(&["push"]).unwrap_err().contains("no remote"), "Git would take `origin` for a folder");
    for args in [&["push"][..], &["fetch"], &["pull"]] {
        assert!(git_checked(&place.root, args).unwrap_err().contains("no remote"), "every call goes through the check: {args:?}");
    }
    place.config("remote.origin.url", "https://example.invalid/x.git");
    to(&["push"]).unwrap();
    to(&["-c", "a.b=c", "fetch", "--deepen", "50", "origin"]).unwrap();
    to(&["push", "-u", "origin", "HEAD"]).unwrap();
    to(&["fetch", "https://example.invalid/y"]).unwrap();
    assert!(to(&["fetch", "origin2"]).unwrap_err().contains("origin2"));
    // Judged by what Git answers, so these need no reading of the settings.
    for (key, value) in [("remote.x.git.fetch", "+refs/heads/*:refs/remotes/o/*"), ("url./tmp/no/.pushInsteadOf", "https://example.invalid/"), ("branch.main.remote", "near")] {
        place.config(key, value);
        let settings = crate::git_settings::without_what_was_read(|| to(&["push"]));
        assert!(asks(settings), "{key}");
        g(&place.root, &["config", "--unset", key]);
        to(&["push"]).unwrap();
    }
    // A Yes to it holds until Git would go elsewhere.
    place.config("url./tmp/no/.insteadOf", "https://example.invalid/");
    let refusal = to(&["fetch"]).unwrap_err();
    assert!(refusal.contains("/tmp/no/x.git"), "{refusal}");
    crate::project_files::allow_refused(&crate::project_files::store_file(&data), &refusal, &place.base).unwrap();
    to(&["fetch"]).unwrap();
    place.config("remote.origin.url", "https://example.invalid/z.git");
    assert!(asks(to(&["fetch"])));
}

/// An address in a place that Git passes over now does not make the remote's name any less of a folder.
#[test]
fn an_address_that_git_does_not_use_is_no_address() {
    let address = "[remote \"origin\"]\n\turl = https://example.invalid/x.git\n";
    for (kind, upstream) in [("worktree", false), ("worktree", true), ("condition", false), ("condition", true)] {
        let place = Place::new("text");
        g(&place.root, &["init", "-q", "--bare", "origin"]);
        if upstream {
            g(&place.root, &["push", "-q", "./origin", "main"]);
            g(&place.root, &["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
        }
        std::fs::create_dir_all(place.root.join("origin/hooks")).unwrap();
        std::fs::copy(place.tool(), place.root.join("origin/hooks/pre-receive")).unwrap();
        for (key, value) in [("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"), ("branch.main.remote", "origin"), ("branch.main.merge", "refs/heads/main")] {
            place.config(key, value);
        }
        if kind == "worktree" {
            std::fs::write(place.root.join(".git/config.worktree"), address).unwrap();
        } else {
            std::fs::write(place.root.join(".git/more"), address).unwrap();
            place.config("includeIf.gitdir:/nowhere/at/all/.path", "more");
        }
        g(&place.root, &["commit", "-q", "--allow-empty", "-m", "three"]);
        let _ = Command::new("git").args(["push", "-q"]).current_dir(&place.root).output();
        assert!(place.has_run(), "{kind} {upstream}: Git by itself runs it");
        g(&place.root, &["commit", "-q", "--allow-empty", "-m", "four"]);
        // The first line: it is read as a remote without an address, whatever Git says to the second.
        let read = crate::git_settings::findings(&place.root);
        assert!(read.iter().any(|one| one.text.as_ref().is_some_and(|text| text.contains("without an address"))), "{kind} {upstream}: {read:?}");
        assert!(asks(git_push_for(&place.root)) && asks(git_sync_changes_for(&place.root)) && asks(git_pull_split(&place.root, &[])), "{kind} {upstream}");
        for args in [&["push"][..], &["push", "-u", "origin", "HEAD"], &["fetch"], &["fetch", "origin"], &["pull"]] {
            assert!(asks(git_checked(&place.root, args)), "{kind} {upstream} {args:?}");
            // The second line alone, when the settings were read as nothing.
            assert!(asks(crate::git_settings::without_what_was_read(|| crate::git_settings::check_where_it_goes(&place.root, args, None))), "{kind} {upstream} {args:?}");
        }
        look(&place.root);
        assert!(!place.has_run(), "{kind} {upstream}");
        // The other way round it is an ordinary one: with the switch on, Git reads that file.
        if kind == "worktree" {
            place.config("extensions.worktreeConfig", "true");
            crate::git_settings::check_where_it_goes(&place.root, &["push"], None).unwrap();
        }
    }
}

/// What Git answers for a remote is known only by what was asked about for that remote.
#[test]
fn where_git_goes_is_compared_with_the_addresses_of_that_remote_only() {
    use crate::git_settings::check_where_it_goes as check;
    let url = "https://example.invalid/x.git";
    for set in [
        // Rewritten to its own name, which a branch has as a value.
        &[("remote.origin.url", url), ("branch.main.remote", "origin"), ("url.origin.insteadOf", url)][..],
        &[("remote.origin.url", url), ("remote.pushDefault", "origin"), ("url.origin.pushInsteadOf", url)],
        // Rewritten to the address of another one.
        &[("remote.origin.url", url), ("remote.other.url", "/tmp/other.git"), ("url./tmp/other.git.insteadOf", url)],
        &[("remote.origin.url", url), ("remote.other.pushurl", "/tmp/other.git"), ("remote.other.url", url), ("url./tmp/other.git.pushInsteadOf", url)],
    ] {
        let place = Place::new("text");
        for (key, value) in set {
            place.config(key, value);
        }
        let refusal = check(&place.root, &["push", "origin", "main"], None).unwrap_err();
        assert!(asks::<()>(Err(refusal.clone())) && refusal.contains("“origin”"), "{set:?} {refusal}");
    }
}

/// With nothing named, Git takes `origin`, or for some versions the only remote there is.
#[test]
fn nothing_is_fetched_from_a_folder_called_origin() {
    use crate::git_settings::check_where_it_goes as check;
    let place = Place::new("text");
    g(&place.root, &["init", "-q", "--bare", "origin"]);
    let to = |args: &[&str]| check(&place.root, args, None);
    place.config("remote.a.url", "https://example.invalid/a.git");
    let one = to(&["fetch"]);
    let says = Command::new("git").args(["ls-remote", "--get-url"]).current_dir(&place.root).output().unwrap();
    assert_eq!(one.is_ok(), String::from_utf8_lossy(&says.stdout).trim() == "https://example.invalid/a.git", "{one:?}");
    place.config("remote.b.url", "https://example.invalid/b.git");
    for args in [&["fetch"][..], &["pull"], &["push"]] {
        assert!(to(args).unwrap_err().contains("none called “origin”"), "{args:?}");
        assert!(git_checked(&place.root, args).unwrap_err().contains("none called “origin”"), "{args:?}");
    }
    to(&["fetch", "--all"]).unwrap();
    to(&["fetch", "a"]).unwrap();
    place.config("branch.main.remote", "b");
    to(&["fetch"]).unwrap();
}

/// Beside a tag with the branch's name Git's short form is `heads/main`, under which no setting is found.
#[test]
fn a_tag_with_the_name_of_the_branch_hides_nothing_of_it() {
    let place = Place::new("text");
    place.config("remote.a.url", "https://example.invalid/a.git");
    place.config("remote.b.url", "https://example.invalid/b.git");
    place.config("branch.main.remote", "b");
    g(&place.root, &["tag", "main"]);
    let short = Command::new("git").args(["symbolic-ref", "--short", "HEAD"]).current_dir(&place.root).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&short.stdout).trim(), "heads/main");
    assert_eq!(git_head_branch(&place.root).as_deref(), Some("main"));
    for args in [&["fetch"][..], &["pull"], &["push"]] {
        crate::git_settings::check_where_it_goes(&place.root, args, None).unwrap();
    }
    place.config("branch.main.remote", "./elsewhere");
    assert!(asks(crate::git_settings::check_where_it_goes(&place.root, &["push"], None)));
}

/// A look fetches what is missing only from the address that Git uses.
#[test]
fn nothing_missing_is_fetched_from_an_address_that_git_does_not_use() {
    let place = Place::new("text");
    let may = || crate::git_settings::may_fetch_missing(&place.root, &crate::git_settings::Open::at(&place.root, None, true), true);
    place.config("remote.o.promisor", "true");
    std::fs::write(place.root.join(".git/config.worktree"), "[remote \"o\"]\n\turl = https://example.invalid/x.git\n").unwrap();
    assert_eq!(may(), Some(false));
    place.config("remote.o.url", "https://example.invalid/x.git");
    assert_eq!(may(), Some(true));
}

/// A long answer can be read to its end, and allowed.
#[test]
fn a_long_list_of_places_can_be_opened() {
    let place = Place::new("text");
    let data = place.base.join("appdata");
    let many: String = (0..300).map(|n| format!("[remote \"r{n}\"]\n\turl = https://example.invalid/{}/{n}\n", "x".repeat(40))).collect();
    let config = place.root.join(".git/config");
    std::fs::write(&config, format!("{}{many}[url \"/tmp/no/\"]\n\tinsteadOf = https://example.invalid/\n", std::fs::read_to_string(&config).unwrap())).unwrap();
    let to = || crate::git_settings::check_where_it_goes(&place.root, &["fetch", "r1"], Some(&data));
    let refusal = to().unwrap_err();
    let text = crate::project_files::read_refused(&refusal, &place.base).unwrap();
    assert!(text.len() > 16 * 1024 && text.contains("r299 -> /tmp/no/"), "{}", text.len());
    crate::project_files::allow_refused(&crate::project_files::store_file(&data), &refusal, &place.base).unwrap();
    to().unwrap();
}

/// A setting for all repositories can name a remote that this one does not have. That is a question only when Git would go there.
#[test]
fn a_name_from_the_settings_is_asked_about_only_when_git_goes_to_it() {
    use crate::git_settings::check_where_it_goes as check;
    // The settings, and whether a push, a fetch and a pull go to `near`.
    for (set, push, fetch) in [
        (&[("remote.pushDefault", "near")][..], true, false),
        (&[("branch.main.pushRemote", "near")], true, false),
        (&[("branch.main.remote", "near")], true, true),
        (&[("branch.main.remote", "near"), ("remote.pushDefault", "origin")], false, true),
        (&[("branch.main.pushRemote", "origin"), ("remote.pushDefault", "near")], false, false),
    ] {
        let place = Place::new("text");
        let to = |args: &[&str]| crate::git_settings::without_what_was_read(|| check(&place.root, args, None));
        place.config("remote.origin.url", "https://example.invalid/x.git");
        for (key, value) in set {
            place.config(key, value);
        }
        for (args, goes) in [(&["push"][..], push), (&["fetch"], fetch), (&["pull"], fetch), (&["push", "origin", "main"], false), (&["fetch", "origin"], false), (&["fetch", "near"], true)] {
            let result = to(args);
            if goes {
                assert!(asks(result), "{set:?} {args:?}");
            } else {
                result.unwrap();
            }
        }
    }
    // Without a remote of its own Git takes `origin` for a folder, whatever the setting for a push says.
    let place = Place::new("text");
    place.config("remote.pushDefault", "near");
    assert!(check(&place.root, &["fetch"], None).unwrap_err().contains("no remote"));
}

/// A look from inside a damaged repository goes by the settings of the one around it, which Git uses.
#[test]
fn a_look_from_a_damaged_folder_fetches_nothing_unasked() {
    let place = Place::new("text");
    place.config("remote.o.url", "/tmp/not-there.git");
    place.config("remote.o.promisor", "true");
    let inner = place.root.join("inner");
    std::fs::create_dir_all(inner.join(".git")).unwrap();
    for from in [&place.root, &inner] {
        let open = crate::git_settings::Open::at(from, None, true);
        assert_eq!(crate::git_settings::may_fetch_missing(from, &open, true), Some(false), "{}", from.display());
    }
}

/// A pipe would never end.
#[test]
fn a_pipe_in_the_place_of_a_file_does_not_stop_the_app() {
    for name in [
        "config", "HEAD", "config.worktree", "remotes/o", "hooks/pre-commit", "commondir", "more", "index", "packed-refs", "shallow", "info/exclude",
        "info/attributes", "info/sparse-checkout", "info/grafts", "objects/info/alternates", "objects/pack/x.idx", "refs/heads/x", "logs/HEAD", "MERGE_HEAD",
    ] {
        let place = Place::new("text");
        if name == "more" {
            place.config("include.path", "more");
        }
        let path = place.root.join(".git").join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);
        assert!(Command::new("mkfifo").arg(&path).status().unwrap().success());
        let (send, done) = std::sync::mpsc::channel();
        let (root, app_data) = (place.root.clone(), place.base.join("appdata"));
        std::thread::spawn(move || {
            TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data, pairing: false }));
            let said = found(&root);
            let _ = (git_output(&root, &["status", "--porcelain"]), git_output(&root, &["log", "-1"]));
            let _ = send.send(said.iter().any(|one| one.parts == 0));
        });
        assert_eq!(done.recv_timeout(std::time::Duration::from_secs(10)), Ok(true), "{name}");
    }
}

/// What it costs to read one's own repositories anew: `ANTE_REPO=/path cargo test --release … -- --ignored measure_reading`.
#[test]
#[ignore]
fn measure_reading_of_settings() {
    let root = PathBuf::from(std::env::var("ANTE_REPO").unwrap());
    let mut times: Vec<_> = (0..40)
        .map(|_| {
            let start = std::time::Instant::now();
            let _ = crate::git_settings::ask_first(&root);
            start.elapsed()
        })
        .collect();
    times.sort();
    println!("{:?} median, {:?} most, {} findings", times[20], times[39], found(&root).len());
}

/// Which of one's own repositories would be asked about, and for what: names of settings only, no values.
/// `ANTE_REPOS=/file/with/paths cargo test … -- --ignored survey_of --nocapture`.
#[test]
#[ignore]
fn survey_of_repositories() {
    let paths = std::fs::read_to_string(std::env::var("ANTE_REPOS").unwrap()).unwrap();
    let mut why = std::collections::BTreeMap::<String, usize>::new();
    let (mut asked, mut odd, mut start) = (0, 0, 0);
    for path in paths.lines() {
        let said = found(Path::new(path));
        asked += usize::from(!said.is_empty());
        start += usize::from(said.iter().any(|one| !one.digest.starts_with("git:address:")));
        odd += said.iter().filter(|one| one.parts == 0).count();
        let mut names = std::collections::BTreeSet::new();
        for text in said.iter().filter_map(|one| one.text.as_ref()) {
            for line in text.lines() {
                if line.starts_with("# hooks/") || line.starts_with("# links") {
                    names.insert(line.to_string());
                } else if let Some((key, _)) = line.split_once(" = ").filter(|(key, _)| !key.contains([' ', '/', '$', '"', '(']) && key.contains('.')) {
                    let parts: Vec<_> = key.split('.').collect();
                    names.insert(format!("{}.*.{}", parts[0], parts[parts.len() - 1]));
                }
            }
        }
        names.into_iter().for_each(|name| *why.entry(name).or_default() += 1);
    }
    println!("{} repositories, {asked} asked about, {start} of them before an agent starts or a commit, {odd} that cannot be allowed\n{why:#?}", paths.lines().count());
}
