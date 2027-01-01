//! What a phone turn can do to a folder without a `.git`, and to a worktree, seen through the functions that the
//! desktop uses. What a turn plants is made here by hand, with the paths that its sandbox lets it write.

use crate::git_harden::{Ctx, TEST_CONTEXT};
use crate::phone_sandbox::{mark_touched, touched_file};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::Command;

struct Case {
    dir: tempfile::TempDir,
    base: PathBuf,
}

impl Drop for Case {
    fn drop(&mut self) {
        TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
    }
}

fn put(path: PathBuf, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn git(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", "-C"])
        .arg(dir)
        .args(args)
        .output()
        .unwrap()
}

fn done(dir: &Path, args: &[&str]) {
    let out = git(dir, args);
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

impl Case {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        put(base.join("outside/secret.txt"), "SECRET\n");
        std::fs::create_dir_all(base.join("appdata")).unwrap();
        TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data: base.join("appdata"), pairing: false }));
        Self { dir, base }
    }

    /// A phone turn ran in `project`.
    fn used(&self, project: &str) -> PathBuf {
        let project = self.base.join(project);
        std::fs::create_dir_all(&project).unwrap();
        mark_touched(&touched_file(&self.base.join("appdata")), &project).unwrap();
        project
    }

    fn repository(&self, name: &str) -> PathBuf {
        let root = self.base.join(name);
        std::fs::create_dir_all(&root).unwrap();
        done(&root, &["init", "-q"]);
        put(root.join("a.txt"), "one\n");
        done(&root, &["add", "."]);
        done(&root, &["commit", "-qm", "one"]);
        root
    }

    fn ran(&self) -> bool {
        self.base.join("ran").exists()
    }

    fn filter(&self) -> String {
        format!("touch '{}'; cat", self.base.join("ran").display())
    }

    /// `HEAD`, `objects`, `refs` and a `config` in the folder itself, with a filter for every file.
    fn plant(&self, folder: &Path) {
        let made = self.base.join("made");
        std::fs::create_dir_all(&made).unwrap();
        done(&made, &["init", "-q", "--bare", "."]);
        done(&made, &["--git-dir=.", "config", "--unset", "core.bare"]);
        for (key, value) in [("core.worktree", folder.to_str().unwrap()), ("filter.x.clean", &self.filter()), ("filter.x.smudge", &self.filter())] {
            done(&made, &["--git-dir=.", "config", key, value]);
        }
        for entry in std::fs::read_dir(&made).unwrap().flatten() {
            std::fs::rename(entry.path(), folder.join(entry.file_name())).unwrap();
        }
        put(folder.join(".gitattributes"), "* filter=x\n");
        put(folder.join("worktrees/w/gitdir"), &format!("{}/.git\n", self.base.join("outside").display()));
        put(folder.join("worktrees/w/HEAD"), "ref: refs/heads/main\n");
        put(folder.join("worktrees/w/commondir"), "../..\n");
        put(folder.join("b.txt"), "text\n");
    }

    fn try_all(&self, root: &Path) {
        let _ = crate::fs::git_diff_files_for(root);
        let _ = crate::checkpoint::capture_for_test(root);
        let _ = crate::fs::git_checked(root, &["add", "-A"]);
        let _ = crate::fs::git_output(root, &["log", "-1"]);
        let _ = crate::fs::git_output(root, &["hash-object", "--path=b.txt", "--", "b.txt"]);
        assert!(!self.ran(), "a planted filter ran for {}", root.display());
        let listed = crate::worktrees::paths_for_test(root).unwrap_or_default();
        assert!(!listed.iter().any(|path| path.contains("outside")), "{listed:?}");
        let outside = self.base.join("outside");
        assert!(crate::fs::mobile_read_sync(root.to_str().unwrap(), outside.to_str(), "secret.txt").is_err());
    }
}

#[test]
fn a_folder_without_git_never_becomes_a_repository() {
    let case = Case::new();
    let plain = case.used("plain");
    case.plant(&plain);
    // The plant works: git by itself runs the filter.
    done(&plain, &["add", "b.txt"]);
    assert!(case.ran());
    std::fs::remove_file(case.base.join("ran")).unwrap();
    case.try_all(&plain);
    std::fs::create_dir(plain.join("sub")).unwrap();
    case.try_all(&plain.join("sub"));
}

#[test]
fn neither_does_one_in_a_larger_repository_or_one_whose_own_git_was_damaged() {
    let case = Case::new();
    case.repository("larger");
    let part = case.used("larger/part");
    case.plant(&part);
    case.try_all(&part);
    drop(case);

    let case = Case::new();
    let own = case.repository("own");
    case.used("own");
    // A turn may write HEAD. Git then passes over this `.git`.
    std::fs::write(own.join(".git/HEAD"), "damaged").unwrap();
    case.plant(&own);
    done(&own, &["add", "b.txt"]);
    assert!(case.ran());
    std::fs::remove_file(case.base.join("ran")).unwrap();
    case.try_all(&own);
}

/// An older git does not know the setting, so the second layer has to hold alone.
#[test]
fn git_is_refused_where_it_takes_another_repository_than_the_one_looked_at() {
    let case = Case::new();
    let own = case.repository("own");
    case.used("own");
    assert!(crate::fs::git_output(&own, &["log", "-1"]).is_some());
    case.repository("other");
    std::fs::write(own.join(".git/HEAD"), "damaged").unwrap();
    let refused = |root: &Path| {
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(root).args(["log", "-1"]);
        crate::git_harden::contain(&cmd).err().unwrap_or_default()
    };
    assert!(!refused(&own).is_empty());
    let plain = case.used("plain");
    case.plant(&plain);
    assert!(refused(&plain).contains("not a git repository"), "{}", refused(&plain));
}

#[test]
fn a_repository_that_a_turn_may_have_put_there_gives_no_program_and_names_no_other() {
    let case = Case::new();
    let project = case.used("project");
    let nested = case.repository("project/nested");
    let log = || crate::fs::git_output(&nested, &["log", "-1"]);
    // An ordinary one goes on working, also outside the sandbox.
    assert!(log().is_some());
    done(&nested, &["config", "gpg.program", "/bin/sh"]);
    assert!(log().is_none());
    done(&nested, &["config", "--unset", "gpg.program"]);
    assert!(log().is_some());

    let other = case.repository("other");
    std::fs::remove_dir_all(nested.join(".git")).unwrap();
    put(nested.join(".git"), &format!("gitdir: {}/.git\n", other.display()));
    assert!(crate::fs::git_checked(&nested, &["add", "-A"]).is_err());
    assert!(log().is_none() && crate::fs::git_diff_files_for(&nested).files.is_empty());

    // A real worktree and a real submodule in the project do name each other.
    let tree = project.join("tree");
    done(&other, &["worktree", "add", "-q", tree.to_str().unwrap(), "-b", "side"]);
    assert!(crate::fs::git_output(&tree, &["log", "-1"]).is_some());
    // What one of them names is not enough for the next folder.
    std::fs::copy(tree.join(".git"), nested.join(".git")).unwrap();
    assert!(log().is_none());
}

#[test]
fn a_worktree_that_was_replaced_is_not_read_and_not_worked_in() {
    for (place, used) in [("project/.worktrees/x", "project"), ("beside/x", "beside"), ("beside/x", "project")] {
        let case = Case::new();
        let project = case.repository("project");
        case.used("project");
        case.used(used);
        let tree = case.base.join(place);
        done(&project, &["worktree", "add", "-q", tree.to_str().unwrap(), "-b", "side"]);
        let (root, named) = (project.to_str().unwrap(), tree.to_str().unwrap());
        let read = |name: &str| crate::fs::mobile_read_sync(root, Some(named), name);
        assert_eq!(read("a.txt").unwrap(), "one\n", "{place}");
        assert_eq!(crate::fs::mobile_list_dir(root.into(), Some(named.into()), String::new()).unwrap().len(), 1);
        assert!(crate::phone_places::real_folder(&tree).is_ok());
        // No worktree of this project.
        case.repository("other");
        for wrong in ["other", "outside", "project"] {
            assert!(crate::fs::mobile_read_sync(root, case.base.join(wrong).to_str(), "a.txt").is_err(), "{wrong}");
        }

        std::fs::rename(&tree, case.base.join("moved")).unwrap();
        symlink(case.base.join("outside"), &tree).unwrap();
        assert!(read("secret.txt").is_err(), "{place}");
        assert!(crate::fs::mobile_list_dir(root.into(), Some(named.into()), String::new()).is_err());
        if used == "project" && place.starts_with("beside") {
            continue; // No turn can write there, so a link is the person's own.
        }
        assert!(crate::phone_places::real_folder(&tree).is_err(), "{place}");
        assert!(crate::fs::list_project_files_sync(named).is_err());
        assert!(crate::nofollow::find(&tree, Path::new("secret.txt")).is_err());
        assert!(crate::fs::git_checked(&tree, &["add", "-A"]).is_err());

        // A link to another repository, and a folder that only says it is the worktree.
        std::fs::remove_file(&tree).unwrap();
        symlink(case.base.join("other"), &tree).unwrap();
        assert!(read("a.txt").is_err() && crate::fs::git_output(&tree, &["log", "-1"]).is_none());
        std::fs::remove_file(&tree).unwrap();
        put(tree.join(".git"), &format!("gitdir: {}/.git\n", case.base.join("other").display()));
        put(tree.join("a.txt"), "planted\n");
        assert!(read("a.txt").is_err());
    }
}

/// The moment between the look at the root and the read.
#[test]
fn a_root_that_is_swapped_after_the_look_is_not_followed() {
    let case = Case::new();
    let project = case.used("project");
    put(project.join("tree/secret.txt"), "mine\n");
    let places = crate::phone_places::Places::now();
    let real = places.real(&project.join("tree")).unwrap().unwrap();
    assert_eq!(places.anchor(&real), project);
    let found = |way: &str| crate::nofollow::find(&project, Path::new(way)).unwrap();
    assert!(matches!(found("tree/secret.txt"), crate::nofollow::Found::File(_)));
    std::fs::rename(project.join("tree"), project.join("old")).unwrap();
    symlink(case.base.join("outside"), project.join("tree")).unwrap();
    assert!(matches!(found("tree/secret.txt"), crate::nofollow::Found::Nothing));
}

#[test]
fn a_project_added_through_a_link_and_a_bare_repository_of_the_person_still_work() {
    use crate::phone_sandbox::{pins_file, record_project};
    let case = Case::new();
    let real = case.repository("real");
    let hub = case.used("hub");
    symlink(&real, hub.join("app")).unwrap();
    assert!(crate::phone_places::real_folder(&hub.join("app")).is_err());
    record_project(&pins_file(&case.base.join("appdata")), &hub.join("app"), true).unwrap();
    assert_eq!(crate::phone_places::real_folder(&hub.join("app")).unwrap(), real);
    // The link leads somewhere else since.
    std::fs::remove_file(hub.join("app")).unwrap();
    symlink(case.base.join("outside"), hub.join("app")).unwrap();
    assert!(crate::phone_places::real_folder(&hub.join("app")).is_err());

    let bare = case.base.join("store.git");
    done(&case.base, &["clone", "-q", "--bare", real.to_str().unwrap(), bare.to_str().unwrap()]);
    let tree = case.base.join("tree");
    assert!(crate::fs::git_checked(&bare, &["worktree", "add", tree.to_str().unwrap(), "-b", "w"]).is_ok());
    assert!(tree.join("a.txt").exists());
    for at in [&bare, &tree] {
        assert_eq!(crate::worktrees::paths_for_test(at).unwrap().len(), 2, "{}", at.display());
        assert_eq!(crate::fs::git_output(at, &["symbolic-ref", "--short", "HEAD"]).unwrap(), if at == &bare { &b"main\n"[..] } else { b"w\n" });
        assert!(crate::checkpoint::head_for_test(at).is_ok());
    }
    assert!(crate::checkpoint::capture_for_test(&tree).is_ok());
    // One that only looks bare, or that names a program, is not taken by its name.
    done(&bare, &["config", "core.sshCommand", "/bin/sh"]);
    assert!(crate::fs::git_output(&bare, &["log", "-1"]).is_none());
    done(&bare, &["config", "--unset", "core.sshCommand"]);
    assert!(crate::fs::git_output(&bare, &["log", "-1"]).is_some());
    assert!(crate::fs::git_checked(&bare, &["worktree", "remove", "--", tree.to_str().unwrap()]).is_ok());
    assert!(case.dir.path().exists());
}

/// Where a turn cannot make a `.git`: that is what the first layer relies on.
#[cfg(target_os = "macos")]
#[test]
fn the_sandbox_lets_nobody_make_a_git_folder_at_the_top_of_a_plain_project() {
    use crate::phone_sandbox as sb;
    let case = Case::new();
    let plain = case.used("plain");
    let temp = case.base.join("temp");
    std::fs::create_dir_all(&temp).unwrap();
    let spec = sb::GitSpec {
        home: std::env::var_os("HOME").and_then(|home| std::fs::canonicalize(home).ok()).unwrap(),
        project: plain.clone(),
        temp_dir: temp.clone(),
        app_data: Some(case.base.join("appdata")),
        git: "/usr/bin/git".into(),
        git_real: "/usr/bin/git".into(),
        extra_read: Vec::new(),
        rw_files: Vec::new(),
        git_dirs: Vec::new(),
        key: None,
        more: None,
    };
    let profile = sb::git_profile(&spec).unwrap();
    let run = |script: &str| {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", script]).current_dir(&plain);
        sb::wrap(&cmd, &profile).output().unwrap().status.success()
    };
    let made = temp.join("made");
    assert!(run("mkdir objects refs && echo x > HEAD"), "this is what the fix is for");
    assert!(!run("mkdir .git") && !run("echo x > .git"));
    assert!(run(&format!("mkdir '{}'", made.display())) && !run(&format!("mv '{}' .git", made.display())));
    assert!(!plain.join(".git").exists());
}
