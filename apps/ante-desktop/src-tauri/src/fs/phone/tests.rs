//! What the window's Git buttons do in a project that a phone turn has used, through the functions that they call. What a turn
//! plants is made here by hand.

use super::*;
use crate::git_harden::{contain_tool, phone_exposed_here, Ctx, TEST_CONTEXT};
use crate::phone_sandbox::{leave_mark, mark_touched, touched_file, SANDBOX_EXEC};
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};

struct Case {
    _dir: tempfile::TempDir,
    base: PathBuf,
    root: PathBuf,
}

impl Drop for Case {
    fn drop(&mut self) {
        TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
    }
}

fn plain(at: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", "-c", "protocol.file.allow=always", "-C"])
        .arg(at)
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn put(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn script(path: &Path, text: &str) {
    put(path, &format!("#!/bin/sh\n{text}\n"));
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

impl Case {
    fn with(init: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        plain(&root, &[&["init", "-q", "-b", "main"], init].concat());
        for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgSign", "false")] {
            plain(&root, &["config", key, value]);
        }
        put(&root.join("a.txt"), "a\n");
        plain(&root, &["add", "-A"]);
        plain(&root, &["commit", "-q", "-m", "one"]);
        let data = base.join("appdata");
        std::fs::create_dir_all(&data).unwrap();
        TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data: data, pairing: false }));
        Self { _dir: dir, base, root }
    }

    fn new() -> Self {
        let case = Self::with(&[]);
        case.used();
        case
    }

    fn used(&self) {
        mark_touched(&touched_file(&self.base.join("appdata")), &self.root).unwrap();
        assert!(phone_exposed_here(&self.root));
    }

    /// The person answers what the app asks about the settings as they are now.
    fn allow(&self) {
        crate::git_settings::allow_for_test(&self.root);
    }

    /// A bare copy as the remote `origin`.
    fn remote(&self, at: &str) -> PathBuf {
        let up = self.base.join(at);
        plain(&self.base, &["clone", "-q", "--bare", "project", up.to_str().unwrap()]);
        plain(&self.root, &["remote", "add", "origin", up.to_str().unwrap()]);
        self.allow();
        up
    }

    fn head(&self) -> String {
        plain(&self.root, &["rev-parse", "HEAD"])
    }

    fn change(&self, text: &str) {
        put(&self.root.join("a.txt"), text);
        plain(&self.root, &["add", "-A"]);
        plain(&self.root, &["commit", "-q", "-m", text]);
    }

    fn sign(&self) -> PathBuf {
        let key = self.base.join("key");
        let made = std::process::Command::new("/usr/bin/ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "t", "-f"]).arg(&key).status().unwrap();
        assert!(made.success());
        for (name, value) in [("gpg.format", "ssh"), ("user.signingKey", key.to_str().unwrap()), ("commit.gpgSign", "true")] {
            plain(&self.root, &["config", name, value]);
        }
        self.allow();
        key
    }
}

/// Opus, S1: a link in place of the remote, and a hook in it.
#[test]
fn a_remote_folder_that_a_phone_turn_can_change_is_not_gone_to() {
    let case = Case::new();
    let up = case.remote("project/backup.git");
    let victim = case.base.join("victim.git");
    plain(&case.base, &["clone", "-q", "--bare", "project", "victim.git"]);
    let ran = case.base.join("ran");
    let refused = |args: &[&str]| {
        let why = git_checked(&case.root, args).unwrap_err();
        assert!(why.contains("a phone session may have changed"), "{args:?}: {why}");
    };
    case.change("two");
    script(&up.join("hooks/post-receive"), &format!("touch '{}'", ran.display()));
    refused(&["push", "origin", "refs/heads/main:refs/heads/x"]);
    refused(&["fetch"]);
    assert!(!ran.exists());
    std::fs::rename(&up, case.root.join("old.git")).unwrap();
    symlink("../victim.git", &up).unwrap();
    refused(&["push", "origin", "refs/heads/main:refs/heads/x"]);
    assert_eq!(plain(&victim, &["for-each-ref", "refs/heads/x"]), "");
    // Outside, but the way there leads through the project; and one that is not there yet.
    symlink("..", case.root.join("way")).unwrap();
    for address in ["way/victim.git", "gone.git", "./x/../backup.git"] {
        plain(&case.root, &["remote", "set-url", "origin", address]);
        case.allow();
        refused(&["push", "origin", "refs/heads/main:refs/heads/x"]);
        assert_eq!(plain(&victim, &["for-each-ref", "refs/heads/x"]), "", "{address}");
    }
    // Another remote is in no way of the one that is asked for.
    plain(&case.root, &["remote", "add", "good", case.base.join("victim.git").to_str().unwrap()]);
    case.allow();
    git_checked(&case.root, &["push", "good", "refs/heads/main:refs/heads/y"]).unwrap();
}

/// Sonnet, F1: `FETCH_HEAD` as a link, put there after every check.
#[test]
fn a_fetch_and_a_push_open_no_place_outside() {
    let case = Case::new();
    let up = case.remote("up.git");
    case.change("two");
    let profile = |args: &[&str]| {
        let mut cmd = git_cmd_for_args(args);
        cmd.arg("-C").arg(&case.root).args(args);
        let cmd = crate::git_harden::contain(&cmd).unwrap();
        assert_eq!(cmd.get_program(), SANDBOX_EXEC);
        cmd
    };
    let mut fetch = profile(&["fetch"]);
    let text = fetch.get_args().nth(1).unwrap().to_string_lossy().into_owned();
    assert!(!text.contains(".ssh") && !text.lines().any(|line| line.starts_with("(allow file-write") && line.contains(up.to_str().unwrap())), "{text}");
    let said: Vec<_> = fetch.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
    for setting in ["maintenance.auto=false", "gc.auto=0", "fetch.writeCommitGraph=false"] {
        assert!(said.iter().any(|arg| arg == setting), "{setting}");
    }
    let target = up.join("refs/heads/main");
    let before = std::fs::read(&target).ok();
    let packed = std::fs::read(up.join("packed-refs")).ok();
    let link = case.root.join(".git/FETCH_HEAD");
    let _ = std::fs::remove_file(&link);
    symlink(up.join("packed-refs"), &link).unwrap();
    let _ = fetch.output().unwrap();
    assert_eq!((std::fs::read(&target).ok(), std::fs::read(up.join("packed-refs")).ok()), (before, packed));
    std::fs::remove_file(&link).unwrap();
    // In a remote folder a push writes what Git keeps there, and nothing else.
    let push = profile(&["push", "origin", "refs/heads/main:refs/heads/main"]);
    let text = push.get_args().nth(1).unwrap().to_owned();
    let touch = |path: &Path| std::process::Command::new(SANDBOX_EXEC).arg("-p").arg(&text).arg("/usr/bin/touch").arg(path).output().unwrap().status.success();
    assert!(touch(&up.join("objects/x")));
    let link = |path: &Path| std::process::Command::new(SANDBOX_EXEC).arg("-p").arg(&text).args(["/bin/ln", "-s", "/x"]).arg(path).output().unwrap().status.success();
    for path in [up.join("objects/link"), up.join("refs/link"), case.root.join(".git/refs/link"), case.root.join(".git/logs/link")] {
        assert!(!link(&path), "{}", path.display());
    }
    for path in [up.join("config"), up.join("hooks/post-receive"), up.join("x"), case.base.join("x"), case.root.join("x"), case.root.join(".git/config"), case.root.join(".git/objects/info/alternates"), case.root.join(".git/FETCH_HEAD-x")] {
        assert!(!touch(&path), "{}", path.display());
    }
    // Nothing is started outside through launchd. It refuses that today without the rule, too.
    for rule in ["(deny job-creation)", "(deny user-preference-write)", "appleevents\"))", "launchservicesd\"))", "lsd.open\"))", "lsd.modifydb\"))"] {
        assert!(text.to_string_lossy().contains(rule), "{rule}");
    }
    let label = format!("ante.test.{}", uuid::Uuid::new_v4().simple());
    let submit = std::process::Command::new(SANDBOX_EXEC).arg("-p").arg(&text).args(["/bin/launchctl", "submit", "-l", &label, "--", "/usr/bin/true"]).output().unwrap();
    let listed = std::process::Command::new("/bin/launchctl").args(["list", &label]).output().unwrap().status.success();
    if listed {
        let _ = std::process::Command::new("/bin/launchctl").args(["remove", &label]).status();
    }
    assert!(!listed && !submit.status.success());
    git_push_for(&case.root).unwrap();
    assert_eq!(plain(&up, &["rev-parse", "main"]), case.head());
}

#[test]
fn a_settings_file_that_a_phone_turn_can_change_steers_no_connection() {
    let case = Case::new();
    case.remote("up.git");
    plain(&case.root, &["config", "include.path", "../shared.gitconfig"]);
    let gh = || {
        let mut cmd = std::process::Command::new("/usr/bin/true");
        cmd.current_dir(&case.root);
        gh_run_with(cmd, &case.root, &["x"], true)
    };
    // Whether it is there or not.
    for there in [false, true] {
        if there {
            put(&case.root.join("shared.gitconfig"), "[alias]\n\tst = status\n");
        }
        case.allow();
        for args in [&["fetch"][..], &["push", "origin", "refs/heads/main:refs/heads/main"]] {
            let why = git_checked(&case.root, args).unwrap_err();
            assert!(why.contains("shared.gitconfig"), "{why}");
        }
        assert!(gh().unwrap_err().contains("shared.gitconfig"));
        git_checked(&case.root, &["add", "-A"]).unwrap();
    }
    plain(&case.root, &["config", "include.path", "../../outside.gitconfig"]);
    put(&case.base.join("outside.gitconfig"), "[alias]\n\tst = status\n");
    case.allow();
    git_checked(&case.root, &["fetch"]).unwrap();
    gh().unwrap();
}

/// Opus, round 2, T5: allowed once, and changed afterwards.
#[test]
fn no_program_that_a_phone_turn_can_change_makes_the_connection() {
    let case = Case::new();
    case.remote("up.git");
    let tool = case.root.join("tools/helper.sh");
    script(&tool, "exit 0");
    script(&case.root.join("beside.sh"), "exit 0");
    // It leads out of the project, and a phone turn can turn it round.
    script(&case.base.join("mine.sh"), "exit 0");
    symlink("..", case.root.join("way")).unwrap();
    let quoted = format!("!\"{}\" get", tool.display());
    for (key, value) in [("core.sshCommand", "sh tools/helper.sh"), ("core.askPass", tool.to_str().unwrap()), ("credential.helper", quoted.as_str()), ("credential.https://example.invalid.helper", "!f() { ./tools/helper.sh; }; f"), ("core.sshCommand", "tools/not-there-yet"), ("core.gitProxy", "sh beside.sh for example.invalid"), ("core.askPass", "way/mine.sh"), ("gpg.ssh.defaultKeyCommand", "tools/helper.sh"), ("core.alternateRefsCommand", "tools/helper.sh")] {
        plain(&case.root, &["config", key, value]);
        case.allow();
        for args in [&["fetch"][..], &["push", "origin", "refs/heads/main:refs/heads/main"]] {
            let why = git_checked(&case.root, args).unwrap_err();
            assert!(why.to_lowercase().contains(&key.to_lowercase()), "{key}: {why}");
        }
        plain(&case.root, &["config", "--unset", key]);
    }
    // Names without a file here, and files elsewhere (Opus, round 3, U3). `gh` is looked up in PATH.
    put(&case.root.join("gh"), "x");
    put(&case.root.join("osxkeychain"), "x");
    let mine = case.base.join("mine.sh");
    let pass = [
        ("credential.helper", "store"),
        ("credential.helper", "!gh auth git-credential"),
        ("credential.helper", "!/opt/homebrew/bin/gh auth git-credential"),
        ("credential.helper", "oauth https://example.invalid/a/b work/github"),
        ("credential.helper", "/Library/Application Support/x/helper"),
        ("credential.helper", "'/Library/Application Support/x/helper' get"),
        ("credential.helper", "/Library/Application\\ Support/x/helper"),
        ("core.sshCommand", "ssh -F/dev/null"),
        ("core.sshCommand", "ssh -i /no/such/key -o BatchMode=yes"),
        ("core.sshCommand", "ssh -i ${HOME}/.ssh/work"),
        ("core.sshCommand", "SSH_X=1 ssh -i~/.ssh/work -oUserKnownHostsFile=$HOME/.ssh/other"),
        ("core.askPass", mine.to_str().unwrap()),
        // Sonnet, round 3.
        ("credential.helper", "osxkeychain"),
        ("credential.helper", "!f() { echo \"password=$(op read op://vault/git/token)\"; }; f"),
        ("credential.helper", "!pass-git-helper -m git/github"),
        ("core.sshCommand", "ssh -o IdentityAgent=\"~/Library/Group Containers/x/agent.sock\""),
    ];
    for (key, value) in pass {
        plain(&case.root, &["config", key, value]);
        case.allow();
        git_checked(&case.root, &["fetch"]).unwrap_or_else(|why| panic!("{value}: {why}"));
        plain(&case.root, &["config", "--unset", key]);
    }
    put(&case.root.join("my tools/x"), "");
    for value in ["ssh -Ftools/helper.sh", "ssh -o ProxyCommand=tools/helper.sh", "X=1 tools/none", "exec tools/none", "true; tools/none", "sh 'my tools/x'", "sh my\\ tools/x", "my tools/x", "ssh -i \"$(tools/none x)\"", "sh -c 'tools/helper.sh x'", "echo `tools/none`"] {
        plain(&case.root, &["config", "core.sshCommand", value]);
        case.allow();
        let why = git_checked(&case.root, &["fetch"]).unwrap_err();
        assert!(why.contains("core.sshcommand"), "{value}: {why}");
    }
    plain(&case.root, &["config", "--unset", "core.sshCommand"]);
    // Settings that cannot be read say nothing good.
    let look = || crate::git_settings::no_phone_steers(&crate::git_settings::Repo::named(&case.root, &case.root.join(".git")), &crate::phone_places::Places::now());
    look().unwrap();
    put(&case.root.join(".git/config"), "[broken");
    assert!(look().unwrap_err().contains("could not be read"));
}

/// A folder of dotfiles that a phone turn has worked in, with a link to it where Git looks.
#[test]
fn global_settings_that_lead_into_a_phone_folder_steer_no_connection() {
    let case = Case::new();
    put(&case.root.join("dotfiles/gitconfig"), "");
    put(&case.base.join("plain"), "");
    symlink("project/dotfiles/gitconfig", case.base.join("link")).unwrap();
    let ask = |file: &str, setting: &str| crate::git_settings::steers_for_test(&case.root, &format!("global\0file:{}\0{setting}\0", case.base.join(file).display()));
    ask("plain", "user.name\nT").unwrap();
    assert!(ask("link", "user.name\nT").unwrap_err().contains("takes settings from"));
    assert!(ask("project/dotfiles/gitconfig", "user.name\nT").is_err());
    assert!(ask("plain", "include.path\nproject/dotfiles/gitconfig").unwrap_err().contains("include"));
    assert!(ask("plain", "includeif.gitdir:/x/.path\nproject/not-there").unwrap_err().contains("include"));
    ask("plain", "include.path\nno/such/folder/file").unwrap();
    // The project's own settings are no phone's.
    ask("project/.git/config", "user.name\nT").unwrap();
}

/// Opus, round 2, T1: the list has the old path, and pairing is off.
#[test]
fn a_renamed_or_copied_project_is_held_as_before() {
    for copied in [false, true] {
        let mut case = Case::new();
        leave_mark(&case.root.join(".git"), Path::new(""));
        let victim = case.base.join("victim.git");
        plain(&case.base, &["clone", "-q", "--bare", "project", "victim.git"]);
        plain(&case.base, &["clone", "-q", "--bare", "project", "project/backup.git"]);
        plain(&case.base, &["clone", "-q", "project", "project/inner"]);
        plain(&case.root, &["remote", "add", "origin", "backup.git"]);
        let moved = case.base.join("moved");
        if copied {
            assert!(std::process::Command::new("/bin/cp").arg("-R").args([&case.root, &moved]).status().unwrap().success());
        } else {
            std::fs::rename(&case.root, &moved).unwrap();
        }
        // The old path is not on the list either: only the mark is left.
        std::fs::remove_file(touched_file(&case.base.join("appdata"))).unwrap();
        case.root = moved;
        case.allow();
        let ran = case.base.join("ran");
        let up = case.root.join("backup.git");
        script(&up.join("hooks/post-receive"), &format!("touch '{}'", ran.display()));
        let refused = |args: &[&str], says: &str| {
            let why = git_checked(&case.root, args).unwrap_err();
            assert!(why.contains(says), "{args:?}: {why}");
        };
        refused(&["push", "origin", "refs/heads/main:refs/heads/x"], "a phone session may have changed");
        refused(&["fetch"], "a phone session may have changed");
        std::fs::rename(&up, case.root.join("old.git")).unwrap();
        symlink("../victim.git", &up).unwrap();
        refused(&["push", "origin", "refs/heads/main:refs/heads/x"], "a phone session may have changed");
        assert!(!ran.exists());
        assert_eq!(plain(&victim, &["for-each-ref", "refs/heads/x"]), "");
        plain(&case.root, &["remote", "set-url", "origin", "../victim.git"]);
        plain(&case.root, &["config", "include.path", "../shared.gitconfig"]);
        case.allow();
        refused(&["fetch"], "shared.gitconfig");
        let mut cmd = std::process::Command::new("/usr/bin/true");
        cmd.current_dir(&case.root);
        assert!(gh_run_with(cmd, &case.root, &["x"], true).unwrap_err().contains("shared.gitconfig"));
        // A repository further down has no mark of its own. A link is followed by no reader.
        assert!(phone_exposed_here(&case.root.join("inner")));
        symlink("../victim.git", case.root.join("inner/way")).unwrap();
        assert!(crate::phone_places::real_folder(&case.root.join("inner/way")).is_err());
        assert!(!phone_exposed_here(&victim));
        // And an ordinary remote still works.
        plain(&case.root, &["config", "--unset", "include.path"]);
        case.allow();
        git_checked(&case.root, &["push", "origin", "refs/heads/main:refs/heads/y"]).unwrap();
        assert_eq!(plain(&victim, &["rev-parse", "y"]), case.head());
    }
}

/// Sonnet, round 2: the project is a folder in a repository, and the rest of it is the person's own.
#[test]
fn the_mark_in_a_repository_holds_for_the_project_in_it() {
    let mut case = Case::with(&[]);
    let app = Path::new("apps/one");
    plain(&case.base, &["clone", "-q", "--bare", "project", "project/apps/one/backup.git"]);
    plain(&case.base, &["clone", "-q", "--bare", "project", "project/other/backup.git"]);
    for name in ["apps/one/inner", "other/inner"] {
        plain(&case.base, &["clone", "-q", "project", &format!("project/{name}")]);
    }
    leave_mark(&case.root.join(".git"), app);
    leave_mark(&case.root.join(".git"), app);
    leave_mark(&case.root.join(".git"), Path::new("apps/two"));
    std::fs::create_dir_all(case.root.join("apps/two")).unwrap();
    let moved = case.base.join("moved");
    std::fs::rename(&case.root, &moved).unwrap();
    case.root = moved;
    assert_eq!(crate::phone_sandbox::marked_places(&case.root.join(".git")), [app, Path::new("apps/two")]);
    assert!(phone_exposed_here(&case.root) && phone_exposed_here(&case.root.join("apps/one/inner")));
    assert!(!phone_exposed_here(&case.root.join("other/inner")), "no phone turn could write there");
    let push = |address: &str| {
        plain(&case.root, &["config", "remote.origin.url", address]);
        case.allow();
        git_checked(&case.root, &["push", "origin", "refs/heads/main:refs/heads/x"])
    };
    assert!(push("apps/one/backup.git").unwrap_err().contains("a phone session may have changed"));
    push("other/backup.git").unwrap();
    for (name, held) in [("apps/one/way", true), ("other/way", false)] {
        symlink("../../..", case.root.join(name)).unwrap();
        assert_eq!(crate::phone_places::real_folder(&case.root.join(name)).is_err(), held, "{name}");
    }
    // The folder itself gets another name: nobody knows which one (Opus, round 3, U2).
    std::fs::rename(case.root.join("apps/one"), case.root.join("apps/uno")).unwrap();
    for address in ["apps/uno/backup.git", "other/backup.git"] {
        assert!(push(address).unwrap_err().contains("a phone session may have changed"), "{address}");
    }
}

/// A mark that is no file says nothing about where, and is not written through.
#[test]
fn a_mark_that_cannot_be_read_counts_for_the_whole_repository() {
    let case = Case::with(&[]);
    let mark = case.root.join(".git/ante-phone-used");
    let mine = case.base.join("mine");
    put(&mine, "mine");
    symlink(&mine, &mark).unwrap();
    assert_eq!(crate::phone_sandbox::marked_places(&case.root.join(".git")), [Path::new("")]);
    leave_mark(&case.root.join(".git"), Path::new("apps/one"));
    assert_eq!(std::fs::read_to_string(&mine).unwrap(), "mine");
    assert!(std::fs::symlink_metadata(&mark).unwrap().is_file());
    // It counts for no less than before.
    std::fs::create_dir_all(case.root.join("apps/one")).unwrap();
    assert!(crate::phone_sandbox::marked_places(&case.root.join(".git")).contains(&PathBuf::new()));
}

/// Opus, round 3, U2: a folder with repositories in it, and none around it.
#[test]
fn repositories_in_a_used_folder_get_a_mark_of_their_own() {
    let case = Case::with(&[]);
    let work = case.base.join("work");
    for name in ["a", "deep/er/b"] {
        plain(&case.base, &["clone", "-q", "project", work.join(name).to_str().unwrap()]);
    }
    plain(&work.join("a"), &["worktree", "add", "-q", "../tree"]);
    symlink(&case.root, work.join("link")).unwrap();
    crate::phone_sandbox::leave_marks(&work);
    let moved = case.base.join("work2");
    std::fs::rename(&work, &moved).unwrap();
    assert!(phone_exposed_here(&moved.join("a")) && phone_exposed_here(&moved.join("deep/er/b")));
    // Its settings too can be from the phone, unlike those of a project that a turn ran in.
    let places = crate::phone_places::Places::now();
    assert!(places.below(&moved.join("a")) && places.may_have_written(&moved.join("a/.git")));
    assert!(!places.within(&moved), "the folder around it does not ask the mark");
    assert!(!phone_exposed_here(&case.root), "a link does not lead to it");
}

/// The reader goes from the outermost folder that a phone turn can write, and follows no link from there on.
#[test]
fn a_reader_starts_at_the_outermost_folder() {
    let case = Case::new();
    let inner = case.root.join("a/inner");
    std::fs::create_dir_all(&inner).unwrap();
    mark_touched(&touched_file(&case.base.join("appdata")), &inner).unwrap();
    let places = crate::phone_places::Places::now();
    assert_eq!(places.anchor(&inner), case.root);
    assert_eq!(places.anchor(&case.base), case.base);
}

/// Git's own server, for the time of a test.
struct Server(std::process::Child, u16);

impl Server {
    fn start(folder: &Path) -> Self {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let program = PathBuf::from(plain(Path::new("/"), &["--exec-path"])).join("git-daemon");
        let child = std::process::Command::new(program)
            .args(["--reuseaddr", "--export-all", "--enable=receive-pack", "--listen=127.0.0.1"])
            .args([format!("--port={port}"), format!("--base-path={}", folder.display())])
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let server = Self(child, port);
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                return server;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("git daemon did not start");
    }

    fn address(&self, name: &str) -> String {
        format!("git://127.0.0.1:{}/{name}", self.1)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// For a planted program: notes that it ran, also among the objects of the repository, where a contained command may write.
fn leaves_a_trace(ran: &Path) -> String {
    format!("/usr/bin/touch '{}' .git/objects/ran; false", ran.display())
}

/// Whether it ran since the last time that this was asked.
fn has_run(ran: &Path, at: &Path) -> bool {
    let traces = [ran.to_path_buf(), at.join(".git/objects/ran")];
    traces.iter().filter(|file| std::fs::remove_file(file).is_ok()).count() > 0
}

/// Sonnet, round 2.
#[test]
fn files_of_git_lfs_go_where_the_committed_settings_say() {
    let case = Case::new();
    case.remote("up.git");
    let push = || git_checked(&case.root, &["push", "origin", "refs/heads/main:refs/heads/x"]);
    let file = case.root.join(".lfsconfig");
    put(&file, "[lfs]\n\turl = https://elsewhere.invalid/\n");
    for (key, value) in [("filter.lfs.clean", "cat"), ("filter.lfs.smudge", "cat")] {
        plain(&case.root, &["config", key, value]);
    }
    case.allow();
    assert!(push().unwrap_err().contains(".lfsconfig"));
    assert!(git_checked(&case.root, &["lfs", "fetch", "origin", "HEAD"]).unwrap_err().contains(".lfsconfig"));
    // Only in the index.
    plain(&case.root, &["add", ".lfsconfig"]);
    std::fs::remove_file(&file).unwrap();
    assert!(push().unwrap_err().contains(".lfsconfig"));
    plain(&case.root, &["checkout", "--", ".lfsconfig"]);
    plain(&case.root, &["commit", "-q", "-m", "where the files go"]);
    push().unwrap();
    std::fs::remove_file(&file).unwrap();
    symlink("elsewhere", &file).unwrap();
    assert!(push().unwrap_err().contains(".lfsconfig"));
}

/// Opus, round 2, T6.
#[test]
fn a_folder_remote_is_found_as_git_finds_it() {
    let case = Case::new();
    let up = case.remote("up.git");
    plain(&case.base, &["clone", "-q", "--bare", "project", "project/backup.git"]);
    plain(&case.base, &["clone", "-q", "--bare", "project", "with space.git"]);
    plain(&case.root, &["remote", "add", "spare", "backup.git"]);
    case.allow();
    // Another remote is in no way, unless Git goes to all.
    git_checked(&case.root, &["fetch"]).unwrap();
    for args in [&["fetch", "--all"][..], &["fetch", "spare"]] {
        assert!(git_checked(&case.root, args).unwrap_err().contains("a phone session may have changed"), "{args:?}");
    }
    plain(&case.root, &["config", "fetch.all", "true"]);
    case.allow();
    assert!(git_checked(&case.root, &["fetch"]).unwrap_err().contains("a phone session may have changed"));
    plain(&case.root, &["config", "--unset", "fetch.all"]);
    let url = |path: &Path| format!("file://{}", path.display());
    let encoded = url(&case.root.join("backup.git")).replace("backup", "%62ackup");
    for address in [encoded.as_str(), "backup", "./backup/"] {
        plain(&case.root, &["remote", "set-url", "origin", address]);
        case.allow();
        assert!(git_checked(&case.root, &["push", "origin", "refs/heads/main:refs/heads/x"]).unwrap_err().contains("a phone session may have changed"), "{address}");
    }
    let spaced = case.base.join("with space.git");
    for (at, (address, to)) in [("../up".to_string(), &up), (url(&up), &up), (url(&spaced).replace(' ', "%20"), &spaced)].into_iter().enumerate() {
        plain(&case.root, &["remote", "set-url", "origin", &address]);
        case.allow();
        git_checked(&case.root, &["push", "origin", &format!("refs/heads/main:refs/heads/n{at}")]).unwrap();
        assert_eq!(plain(to, &["rev-parse", &format!("n{at}")]), case.head(), "{address}");
    }
}

/// Links that a phone turn cannot make, and one that it could move in with a folder.
#[test]
fn no_link_is_made_in_the_git_folder_and_a_moved_one_is_noticed() {
    let case = Case::new();
    let mut cmd = git_cmd_for_args(&["status"]);
    cmd.arg("-C").arg(&case.root).arg("status");
    let cmd = crate::git_harden::contain(&cmd).unwrap();
    let text = cmd.get_args().nth(1).unwrap().to_owned();
    let sh = |line: &str| std::process::Command::new(SANDBOX_EXEC).arg("-p").arg(&text).args(["/bin/sh", "-c", line]).current_dir(&case.root).output().unwrap().status.success();
    assert!(sh("ln -s /x here"), "control: a link in the project");
    assert!(!sh("ln -s /x .git/FETCH_HEAD") && !sh("ln -s /x .git/logs/x") && !sh("mv here .git/refs/x"));
    assert!(sh("mkdir -p .git/lfs .git/reftable && touch .git/lfs/x .git/reftable/x"), "control: both can be written");
    assert!(!sh("ln -s /x .git/lfs/y") && !sh("ln -s /x .git/reftable/y"));
    assert!(!sh("touch .git/ante-phone-used") && !sh("touch .git/config"));
    // From a worktree, whose git folders both lie elsewhere.
    plain(&case.root, &["worktree", "add", "-q", "../tree"]);
    let mut cmd = git_cmd_for_args(&["status"]);
    cmd.arg("-C").arg(case.base.join("tree")).arg("status");
    let cmd = crate::git_harden::contain(&cmd).unwrap();
    let text = cmd.get_args().nth(1).unwrap().to_owned();
    let sh = |line: &str| std::process::Command::new(SANDBOX_EXEC).arg("-p").arg(&text).args(["/bin/sh", "-c", line]).current_dir(&case.root).output().unwrap().status.success();
    assert!(sh("touch .git/lfs/z .git/reftable/z") && !sh("ln -s /x .git/lfs/y") && !sh("ln -s /x .git/reftable/y"));
    let id = case.head();
    let fan = case.root.join(".git/objects").join(&id[..2]);
    assert!(git_output(&case.root, &["log", "-1"]).is_some());
    symlink("/x", fan.join("0".repeat(38))).unwrap();
    let why = git_checked(&case.root, &["log", "-1"]).unwrap_err();
    assert!(why.contains("is a link"), "{why}");
}

#[test]
fn a_used_project_is_known_after_it_was_renamed_or_copied() {
    let case = Case::with(&[]);
    assert!(!phone_exposed_here(&case.root));
    leave_mark(&case.root.join(".git"), Path::new(""));
    assert!(phone_exposed_here(&case.root), "the mark alone");
    let moved = case.base.join("moved");
    std::fs::rename(&case.root, &moved).unwrap();
    assert!(phone_exposed_here(&moved));
    plain(&moved, &["worktree", "add", "-q", "../tree"]);
    assert!(phone_exposed_here(&case.base.join("tree")));
    // The mark is no change in the project.
    assert_eq!(plain(&moved, &["status", "--porcelain"]), "");
    plain(&case.base, &["clone", "-q", "moved", "clone"]);
    assert!(!phone_exposed_here(&case.base.join("clone")));
}

#[test]
fn gh_is_held_in_a_used_project_and_free_elsewhere() {
    let case = Case::new();
    let mine = case.base.join("mine");
    let tool = case.base.join("gh");
    script(&tool, &format!("echo said; echo no > '{}'; exit 0", mine.display()));
    let run = |at: &Path| {
        let mut cmd = std::process::Command::new(&tool);
        cmd.current_dir(at);
        gh_run_with(cmd, at, &["x"], false)
    };
    assert_eq!(run(&case.root).unwrap(), "said");
    assert!(!mine.exists());
    // A folder that only holds the project, and no repository, is no such project. `/` and the home folder are two.
    for at in [case.base.as_path(), Path::new("/")] {
        assert_eq!(contain_tool(std::process::Command::new(&tool).current_dir(at), at).unwrap().get_program(), tool.as_os_str(), "{}", at.display());
    }
    assert_eq!(run(&case.base).unwrap(), "said");
    assert!(mine.exists());
}

#[test]
fn a_file_that_the_person_leaves_out_is_not_staged() {
    let case = Case::new();
    let lists = case.base.join("lists");
    put(&lists, "*.secret\n");
    put(&case.root.join("key.secret"), "x\n");
    plain(&case.root, &["config", "core.excludesFile", lists.to_str().unwrap()]);
    case.allow();
    let why = git_checked(&case.root, &["add", "-A", "--", "."]).unwrap_err();
    assert!(why.contains("core.excludesFile"), "{why}");
    assert_eq!(plain(&case.root, &["diff", "--cached", "--name-only"]), "");
    // One that is not there says nothing, and one in the project can be read.
    plain(&case.root, &["config", "core.excludesFile", case.base.join("none").to_str().unwrap()]);
    case.allow();
    git_checked(&case.root, &["add", "a.txt"]).unwrap();
    put(&case.root.join(".lists"), "*.secret\n");
    plain(&case.root, &["config", "core.excludesFile", case.root.join(".lists").to_str().unwrap()]);
    case.allow();
    git_checked(&case.root, &["add", "-A", "--", "."]).unwrap();
    assert!(!plain(&case.root, &["ls-files"]).contains("key.secret"));
}

#[test]
fn the_app_signs_in_a_step_of_its_own_and_refuses_what_it_cannot_sign() {
    let case = Case::new();
    let key = case.sign();
    put(&case.root.join("a.txt"), "signed\n");
    plain(&case.root, &["add", "-A"]);
    git_commit_args(&case.root, "signed", &[]).unwrap();
    assert!(plain(&case.root, &["cat-file", "commit", "HEAD"]).contains("BEGIN SSH SIGNATURE"));
    // A merge that is not finished.
    plain(&case.root, &["checkout", "-q", "-b", "other", "HEAD~1"]);
    case.change("theirs");
    plain(&case.root, &["checkout", "-q", "main"]);
    let _ = std::process::Command::new("git").arg("-C").arg(&case.root).args(["merge", "other"]).output().unwrap();
    assert_eq!(unfinished(&case.root), Some("merge"));
    let before = case.head();
    put(&case.root.join("a.txt"), "both\n");
    plain(&case.root, &["add", "-A"]);
    let why = git_commit_args(&case.root, "merged", &[]).unwrap_err();
    assert!(why.contains("A merge is not finished"), "{why}");
    assert_eq!(case.head(), before);
    drop(key);
}

#[test]
fn a_switch_that_fails_leaves_no_branch_and_a_new_one_needs_no_settings() {
    let case = Case::new();
    let up = case.remote("up.git");
    let other = case.base.join("other");
    plain(&case.base, &["clone", "-q", up.to_str().unwrap(), "other"]);
    put(&other.join("a.txt"), "theirs\n");
    plain(&other, &["commit", "-q", "-a", "-m", "theirs"]);
    plain(&other, &["push", "-q", "origin", "HEAD:refs/heads/topic"]);
    git_checked(&case.root, &["fetch"]).unwrap();
    put(&case.root.join("a.txt"), "not saved\n");
    assert!(git_checkout_for(&case.root, "topic", Some("origin")).is_err());
    assert_eq!(plain(&case.root, &["branch", "--list", "topic"]), "");
    assert!(!std::fs::read_to_string(case.root.join(".git/config")).unwrap().contains("topic"));
    plain(&case.root, &["config", "branch.autoSetupMerge", "always"]);
    case.allow();
    assert_eq!(git_create_branch_for(&case.root, "new").unwrap(), "new");
    assert_eq!(plain(&case.root, &["branch", "--show-current"]), "new");
}

#[test]
fn a_hook_of_the_person_does_not_stop_a_step_that_starts_nothing() {
    let case = Case::new();
    plain(&case.root, &["branch", "old"]);
    script(&case.root.join(".git/hooks/reference-transaction"), "exit 1");
    let args = ["branch", "-D", "--", "old"];
    // Also when the caller has left them on.
    let mut cmd = git_cmd_hooks(true);
    cmd.arg("-C").arg(&case.root).args(args);
    let cmd = crate::git_harden::contain(&cmd).unwrap();
    // The last one counts.
    let hooks: Vec<_> = cmd.get_args().filter_map(|arg| arg.to_str()?.strip_prefix("core.hooksPath=")).collect();
    assert_eq!(hooks.last(), Some(&"/dev/null"));
    git_checked(&case.root, &args).unwrap();
}

#[test]
fn a_connection_to_an_unknown_server_ends_with_a_sentence() {
    let case = Case::new();
    let ssh = case.base.join("ssh");
    script(&ssh, "echo 'Host key verification failed.' >&2; exit 255");
    plain(&case.root, &["remote", "add", "origin", "ssh://x@example.invalid/x.git"]);
    plain(&case.root, &["config", "core.sshCommand", ssh.to_str().unwrap()]);
    case.allow();
    let why = git_checked(&case.root, &["fetch"]).unwrap_err();
    assert!(why.starts_with("This Mac does not know the server"), "{why}");
}

#[test]
fn a_push_does_not_leave_out_the_files_of_git_lfs() {
    let case = Case::new();
    case.remote("up.git");
    // As `git lfs install` sets it for the person.
    for (key, value) in [("filter.lfs.clean", "cat"), ("filter.lfs.smudge", "cat")] {
        plain(&case.root, &["config", key, value]);
    }
    let mut at = 0;
    let mut push = || {
        case.allow();
        at += 1;
        git_checked(&case.root, &["push", "origin", &format!("refs/heads/main:refs/heads/n{at}")])
    };
    script(&case.root.join(".git/hooks/pre-push"), "git lfs pre-push \"$@\" # changed");
    push().unwrap();
    put(&case.root.join(".gitattributes"), "*.bin filter=lfs\n");
    case.change("with a file of git-lfs");
    assert!(push().unwrap_err().contains("Git LFS"));
    // The folder of husky, which the project brings along.
    std::fs::remove_file(case.root.join(".git/hooks/pre-push")).unwrap();
    push().unwrap();
    script(&case.root.join(".husky/pre-push"), "git lfs pre-push \"$@\"");
    plain(&case.root, &["config", "core.hooksPath", ".husky"]);
    assert!(push().unwrap_err().contains("Git LFS"));
    // No longer in the last commit, but on the way to it. The push before has sent the first ones.
    plain(&case.root, &["config", "--unset", "core.hooksPath"]);
    put(&case.root.join(".gitattributes"), "*.dat filter=lfs\n");
    case.change("another one");
    put(&case.root.join(".gitattributes"), "");
    case.change("and gone");
    script(&case.root.join(".git/hooks/pre-push"), "exit 0");
    assert!(push().unwrap_err().contains("Git LFS"));
    // Another branch has them, and is not sent (Opus, round 3, U6).
    plain(&case.root, &["branch", "with-lfs"]);
    plain(&case.root, &["reset", "-q", "--hard", "HEAD~3"]);
    push().unwrap();
}

#[test]
fn forms_without_a_rule_are_refused() {
    let case = Case::new();
    for args in [&["branch", "x"][..], &["branch", "--force", "x", "HEAD"], &["branch", "--unset-upstream"], &["branch", "-v", "x"], &["symbolic-ref", "-d", "X"], &["branch", "--edit-description"]] {
        assert!(git_checked(&case.root, args).unwrap_err().contains("in a terminal"), "{args:?}");
    }
    for args in [&["branch"][..], &["branch", "-a"], &["branch", "--show-current"], &["branch", "--list", "x"], &["branch", "--contains", "HEAD"], &["symbolic-ref", "HEAD"], &["symbolic-ref", "--short", "-q", "HEAD"]] {
        git_checked(&case.root, args).unwrap();
    }
    assert_eq!(plain(&case.root, &["branch", "--format=%(refname:short)"]), "main");
}

#[test]
fn a_repository_with_reftable_works() {
    let version = plain(Path::new("/"), &["version"]);
    let mut parts = version.trim_start_matches("git version ").split('.').map(|part| part.parse::<u32>().unwrap_or(0));
    if (parts.next().unwrap(), parts.next().unwrap()) < (2, 45) {
        eprintln!("this Git has no reftable; skipping");
        return;
    }
    let case = Case::with(&["--ref-format=reftable"]);
    case.used();
    let up = case.remote("up.git");
    put(&case.root.join("a.txt"), "two\n");
    git_checked(&case.root, &["add", "-A"]).unwrap();
    let before = case.head();
    git_commit_args(&case.root, "two", &[]).unwrap();
    assert_ne!(case.head(), before);
    git_push_for(&case.root).unwrap();
    assert_eq!(plain(&up, &["rev-parse", "main"]), case.head());
}

/// With the real git-lfs, where it is installed. The files lie on a server; here that is the remote folder.
#[test]
fn files_of_git_lfs_are_there_after_a_switch_a_sync_and_in_a_worktree() {
    if !std::process::Command::new("git").args(["lfs", "version"]).output().is_ok_and(|out| out.status.success()) {
        eprintln!("git-lfs is not installed here; skipping");
        return;
    }
    let case = Case::new();
    let up = case.remote("up.git");
    let other = case.base.join("other");
    plain(&case.base, &["clone", "-q", up.to_str().unwrap(), "other"]);
    for at in [&other, &case.root] {
        plain(at, &["lfs", "install", "--local"]);
    }
    let theirs = |branch: &str, name: &str| {
        plain(&other, &["checkout", "-q", "-B", branch, "origin/main"]);
        put(&other.join(".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
        put(&other.join(name), name);
        plain(&other, &["add", "-A"]);
        plain(&other, &["commit", "-q", "-m", name]);
        plain(&other, &["push", "-q", "origin", branch]);
    };
    theirs("topic", "topic.bin");
    case.allow();
    git_push_for(&case.root).unwrap();
    case.allow();
    git_checked(&case.root, &["fetch"]).unwrap();
    let read = |at: &Path, name: &str| std::fs::read_to_string(at.join(name)).unwrap_or_default();
    // The server is away: nothing changes.
    let away = case.base.join("away.git");
    std::fs::rename(&up, &away).unwrap();
    std::fs::create_dir_all(&up).unwrap();
    let why = git_checkout_for(&case.root, "topic", Some("origin")).unwrap_err();
    assert!(why.contains("Git LFS"), "{why}");
    assert_eq!((plain(&case.root, &["branch", "--show-current"]).as_str(), plain(&case.root, &["branch", "--list", "topic"]).as_str()), ("main", ""));
    std::fs::remove_dir(&up).unwrap();
    std::fs::rename(&away, &up).unwrap();

    git_checkout_for(&case.root, "topic", Some("origin")).unwrap();
    assert_eq!(read(&case.root, "topic.bin"), "topic.bin");
    case.allow();
    git_checkout_for(&case.root, "main", None).unwrap();
    theirs("main", "sync.bin");
    git_sync_changes_for(&case.root).unwrap();
    assert_eq!(read(&case.root, "sync.bin"), "sync.bin");
    // Into a worktree as well, from the server.
    theirs("side", "side.bin");
    git_checked(&case.root, &["fetch"]).unwrap();
    let made = crate::worktrees::create(&case.root, "beside", "origin/side", false).unwrap();
    assert_eq!(read(Path::new(&made.path), "side.bin"), "side.bin");
    // A file of the person's own gets to the server.
    put(&case.root.join("mine.bin"), "mine.bin");
    git_checked(&case.root, &["add", "-A"]).unwrap();
    git_commit_args(&case.root, "mine", &[]).unwrap();
    assert!(plain(&case.root, &["show", "HEAD:mine.bin"]).starts_with("version https://git-lfs"));
    git_push_for(&case.root).unwrap();
    plain(&other, &["checkout", "-q", "main"]);
    plain(&other, &["pull", "-q", "origin", "main"]);
    assert_eq!(read(&other, "mine.bin"), "mine.bin");
    // Without a remote: what is here is enough, and what is not is said before anything changes.
    plain(&case.root, &["remote", "remove", "origin"]);
    case.allow();
    git_checkout_for(&case.root, "topic", None).unwrap();
    assert_eq!(read(&case.root, "topic.bin"), "topic.bin");
    let oid = plain(&case.root, &["show", "main:mine.bin"]).lines().find_map(|line| line.strip_prefix("oid sha256:").map(str::to_string)).unwrap();
    std::fs::remove_file(case.root.join(".git/lfs/objects").join(&oid[..2]).join(&oid[2..4]).join(&oid)).unwrap();
    let why = git_checkout_for(&case.root, "main", None).unwrap_err();
    assert!(why.contains("no remote"), "{why}");
    assert_eq!(plain(&case.root, &["branch", "--show-current"]), "topic");
}

/// Two repositories in the project of a phone turn: `inner` with a server as its remote, and what is around them.
struct Nested {
    case: Case,
    server: Server,
    up: PathBuf,
    inner: PathBuf,
}

impl Nested {
    fn new() -> Self {
        let case = Case::new();
        let up = case.base.join("up.git");
        plain(&case.base, &["clone", "-q", "--bare", "project", "up.git"]);
        let server = Server::start(&case.base);
        let inner = case.root.join("inner");
        let nested = Self { case, server, up, inner };
        nested.clone_to(&nested.inner);
        nested
    }

    fn clone_to(&self, at: &Path) {
        plain(&self.case.base, &["clone", "-q", "up.git", at.to_str().unwrap()]);
        for (key, value) in [("user.name", "T"), ("user.email", "t@example.invalid"), ("commit.gpgSign", "false"), ("remote.origin.url", &self.server.address("up.git"))] {
            plain(at, &["config", key, value]);
        }
        crate::git_settings::allow_for_test(at);
    }

    fn build(&self, args: &[&str]) -> Result<std::process::Command, String> {
        let mut cmd = git_cmd_for_args(args);
        cmd.arg("-C").arg(&self.inner).args(args);
        crate::git_harden::contain(&cmd)
    }
}

/// A repository made after the turn, in the folder that it ran in.
#[test]
fn a_repository_made_after_the_turn_gets_its_mark() {
    let case = Case::with(&[]);
    let late = case.base.join("late");
    std::fs::create_dir_all(late.join("sub")).unwrap();
    mark_touched(&touched_file(&case.base.join("appdata")), &late).unwrap();
    for at in [late.clone(), late.join("sub")] {
        plain(&at, &["init", "-q"]);
        git_checked(&at, &["status"]).unwrap();
    }
    let moved = case.base.join("moved");
    std::fs::rename(&late, &moved).unwrap();
    assert!(phone_exposed_here(&moved) && phone_exposed_here(&moved.join("sub")));
    let places = crate::phone_places::Places::now();
    assert!(!places.may_have_written(&moved.join(".git")) && places.may_have_written(&moved.join("sub/.git")));
}

const REFUSED: &str = "does not fetch, pull, push or use GitHub there";
const UNSIGNED: &str = "commit here without a signature";

fn signing(at: &Path, key: &Path) {
    for (name, value) in [("gpg.format", "ssh"), ("user.signingKey", key.to_str().unwrap()), ("commit.gpgSign", "true")] {
        plain(at, &["config", name, value]);
    }
    crate::git_settings::allow_for_test(at);
}

fn gh_at(at: &Path) -> Result<std::process::Command, String> {
    contain_tool(std::process::Command::new("/usr/bin/true").current_dir(at), at)
}

/// Sonnet, round 4: where a phone turn may have written the git folder, there is no network and no key. The rest works.
#[test]
fn a_repository_that_a_phone_can_exchange_gets_no_network_and_no_key() {
    let nested = Nested::new();
    let inner = &nested.inner;
    let key = nested.case.sign();
    let before = plain(&nested.up, &["for-each-ref"]);
    put(&inner.join("a.txt"), "mine\n");
    git_checked(inner, &["add", "-A"]).unwrap();
    git_commit_args(inner, "without a signature", &[]).unwrap();
    assert!(plain(inner, &["status", "--porcelain"]).is_empty());
    assert!(git_stdout(inner, &["log", "-1", "--format=%s"]).unwrap().contains("without a signature"));
    // Refused before anybody is asked about its settings: a yes would change nothing.
    plain(inner, &["config", "core.sshCommand", "a-program-to-ask-about"]);
    for why in [git_push_for(inner).unwrap_err(), git_sync_changes_for(inner).unwrap_err(), git_pull_split(inner, &["--ff-only"]).unwrap_err()] {
        assert!(why.contains(REFUSED), "{why}");
    }
    plain(inner, &["config", "--unset", "core.sshCommand"]);
    // Every button that goes to another repository, and `gh`.
    let id = plain(inner, &["rev-parse", "HEAD"]);
    let whys = [
        git_push_for(inner).unwrap_err(),
        git_sync_changes_for(inner).unwrap_err(),
        git_pull_split(inner, &["--ff-only"]).unwrap_err(),
        git_checked(inner, &["fetch"]).unwrap_err(),
        git_checked(inner, &["lfs", "fetch", "origin", &id]).unwrap_err(),
        gh_at(inner).unwrap_err(),
    ];
    for why in &whys {
        assert!(why.contains(REFUSED) && why.contains("in a terminal") && why.contains(inner.to_str().unwrap()), "{why}");
    }
    assert_eq!(plain(&nested.up, &["for-each-ref"]), before);
    // Signing is refused before the commit is made, and says that one without a signature can be.
    signing(inner, &key);
    put(&inner.join("a.txt"), "signed\n");
    git_checked(inner, &["add", "-A"]).unwrap();
    let why = git_commit_args(inner, "signed", &[]).unwrap_err();
    assert!(why.contains(UNSIGNED) && why.contains("in a terminal"), "{why}");
    assert_eq!(plain(inner, &["rev-parse", "HEAD"]), id);
    // The step that has the key asks for itself, and so does a commit that would sign.
    for args in [&["commit-tree", "-S", "-m", "x", "HEAD^{tree}"][..], &["commit", "-m", "x"]] {
        let why = nested.build(args).unwrap_err();
        assert!(why.contains(UNSIGNED), "{args:?}: {why}");
    }
    // As the text says.
    plain(inner, &["config", "commit.gpgSign", "false"]);
    git_commit_args(inner, "signed", &[]).unwrap();
}

/// Which repositories the rule is for: it goes by the git folder, and not by where the files lie.
#[test]
fn the_rule_goes_by_who_can_write_the_git_folder() {
    let nested = Nested::new();
    let (case, root) = (&nested.case, &nested.case.root);
    plain(root, &["remote", "add", "origin", &nested.server.address("up.git")]);
    // `inner` is a repository of its own, and no change of the project.
    put(&root.join(".git/info/exclude"), "inner\n");
    plain(root, &["worktree", "add", "-q", "-b", "in", "in"]);
    plain(root, &["worktree", "add", "-q", "-b", "beside", "../beside"]);
    plain(root, &["submodule", "--quiet", "add", case.base.join("up.git").to_str().unwrap(), "sub"]);
    plain(&root.join("sub"), &["remote", "set-url", "origin", &nested.server.address("up.git")]);
    plain(&nested.inner, &["worktree", "add", "-q", "-b", "deep", "../deep"]);
    // A submodule as old versions of Git made it.
    nested.clone_to(&root.join("old"));
    let kept = |at: &Path, may: bool| {
        crate::git_settings::allow_for_test(at);
        let done = git_checked(at, &["fetch", "origin"]);
        let tool = gh_at(at);
        assert_eq!((done.is_ok(), tool.is_ok()), (may, may), "{}: {done:?} {tool:?}", at.display());
        if !may {
            assert!(done.unwrap_err().contains(REFUSED));
        }
    };
    kept(root, true);
    kept(&root.join("in"), true);
    kept(&case.base.join("beside"), true);
    kept(&root.join("sub"), true);
    kept(&nested.inner, false);
    kept(&root.join("deep"), false);
    kept(&root.join("old"), false);
    let name = |at: &str| case.base.join(at);
    // The project itself, copied by the person and then renamed: theirs. The one in it goes on to be the phone's.
    assert!(std::process::Command::new("/bin/cp").arg("-R").arg(root).arg(name("copy")).status().unwrap().success());
    kept(&name("copy"), true);
    crate::phone_sandbox::leave_marks(root);
    std::fs::rename(&nested.inner, name("taken-out")).unwrap();
    kept(&name("taken-out"), false);
    std::fs::rename(root.join("old"), root.join("sub-old")).unwrap();
    std::fs::rename(root, name("renamed")).unwrap();
    kept(&name("renamed"), true);
    kept(&name("renamed/sub-old"), false);
    // Copied by a phone turn into its folder.
    assert!(std::process::Command::new("/bin/cp").arg("-R").arg(name("copy")).arg(name("renamed/copied")).status().unwrap().success());
    kept(&name("renamed/copied"), false);
}

/// With pairing on, every project that was opened here counts, also without a phone turn: one can start during a push.
#[test]
fn with_pairing_on_an_opened_folder_counts_without_a_turn() {
    let case = Case::with(&[]);
    let work = case.base.join("work");
    plain(&case.base, &["clone", "-q", "project", work.join("a").to_str().unwrap()]);
    let data = case.base.join("appdata");
    crate::phone_sandbox::record_project(&crate::phone_sandbox::pins_file(&data), &work, true).unwrap();
    let may = || crate::git_harden::within_reach(&work.join("a"), crate::git_harden::Reach::Network);
    may().unwrap();
    TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data: data.clone(), pairing: true }));
    assert!(may().unwrap_err().contains(REFUSED));
    // Opened as a project of its own as well.
    crate::phone_sandbox::record_project(&crate::phone_sandbox::pins_file(&data), &work.join("a"), true).unwrap();
    assert!(may().is_err());
}

/// Every command that Git has: none gets the network or the key there. One that is new to the app is held by this as well.
#[test]
fn no_git_command_gets_out_of_a_repository_that_a_phone_can_exchange() {
    let nested = Nested::new();
    let listed = plain(Path::new("/"), &["--list-cmds=main,others"]);
    let names: Vec<&str> = listed.lines().filter(|name| !name.contains("--")).collect();
    assert!(names.len() > 100 && names.contains(&"ls-remote"), "{names:?}");
    let forms = [&[][..], &["HEAD"], &["--list"], &["show", "origin"], &["fetch", "origin", "HEAD"], &["-S", "HEAD^{tree}"]];
    let mut held = 0;
    for name in &names {
        for form in forms {
            let args = [&[*name][..], form].concat();
            let Ok(cmd) = nested.build(&args) else { continue };
            assert_eq!(cmd.get_program(), SANDBOX_EXEC, "{args:?} runs free");
            let profile = cmd.get_args().nth(1).unwrap().to_string_lossy().into_owned();
            // The last rule that fits counts.
            let after = profile.rsplit_once("(deny network*)").unwrap_or_else(|| panic!("{args:?} has the network")).1;
            assert!(!after.contains("(allow network"), "{args:?}: {after}");
            assert!(!cmd.get_envs().any(|(key, value)| key == "SSH_AUTH_SOCK" && value.is_some()), "{args:?}");
            assert_eq!(crate::phone_sandbox::env_os_of(&cmd, "GIT_NO_LAZY_FETCH").as_deref(), Some(std::ffi::OsStr::new("1")), "{args:?}");
            held += 1;
        }
    }
    assert!(held > 50, "{held}: hardly anything was built");
}

/// A history without all its objects fetches them by itself, when it is only looked at.
#[test]
fn a_partial_clone_that_a_phone_can_exchange_fetches_nothing_by_itself() {
    let nested = Nested::new();
    plain(&nested.up, &["config", "uploadpack.allowFilter", "true"]);
    let writer = nested.case.base.join("writer");
    nested.clone_to(&writer);
    put(&writer.join("a.txt"), "two\n");
    plain(&writer, &["commit", "-q", "-am", "two"]);
    plain(&writer, &["push", "-q", "origin", "HEAD"]);
    std::fs::remove_dir_all(&nested.inner).unwrap();
    plain(&nested.case.root, &["clone", "-q", "--filter=blob:none", &nested.server.address("up.git"), "inner"]);
    // An address that a look may fetch from. Nothing answers there.
    let asked = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    asked.set_nonblocking(true).unwrap();
    plain(&nested.inner, &["config", "remote.origin.url", &format!("https://{}/up.git", asked.local_addr().unwrap())]);
    crate::git_settings::allow_for_test(&nested.inner);
    let show = ["show", "HEAD~1:a.txt"];
    assert!(git_stdout(&nested.inner, &show).is_none());
    assert!(asked.accept().is_err(), "it went to the server");
    // Control: Ante itself does, for the same repository in a folder that no phone can change.
    let mine = nested.case.base.join("mine");
    plain(&nested.case.base, &["clone", "-q", "--filter=blob:none", &nested.server.address("up.git"), "mine"]);
    plain(&mine, &["config", "remote.origin.url", &format!("https://{}/up.git", asked.local_addr().unwrap())]);
    crate::git_settings::allow_for_test(&mine);
    assert!(!phone_exposed_here(&mine));
    std::thread::scope(|scope| {
        let came = scope.spawn(|| {
            for _ in 0..100 {
                std::thread::sleep(std::time::Duration::from_millis(50));
                if asked.accept().is_ok() {
                    return true;
                }
            }
            false
        });
        assert!(git_stdout(&mine, &show).is_none());
        assert!(came.join().unwrap(), "the control did not go to the server");
    });
    // Control: Git itself does.
    let _ = std::process::Command::new("git").arg("-C").arg(&nested.inner).args(show).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().map(|mut child| {
        for _ in 0..100 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            if asked.accept().is_ok() {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
        panic!("the control did not go to the server");
    });
}

/// A mark that says less than what is true, in a repository that a phone turn moved in.
#[test]
fn a_false_mark_does_not_make_a_repository_the_persons_own() {
    let case = Case::with(&[]);
    let work = case.base.join("work");
    std::fs::create_dir_all(&work).unwrap();
    mark_touched(&touched_file(&case.base.join("appdata")), &work).unwrap();
    for (name, text) in [("a", "in ./\n"), ("b", "in ./x\n"), ("c", ""), ("d", "in ./../y\n")] {
        let at = work.join(name);
        plain(&case.base, &["clone", "-q", "project", at.to_str().unwrap()]);
        put(&at.join(".git/ante-phone-used"), text);
        git_checked(&at, &["status"]).unwrap();
    }
    // At once, and not only at the end of the turn.
    for name in ["a", "b", "c", "d"] {
        assert!(crate::phone_sandbox::marked_places(&work.join(name).join(".git")).contains(&PathBuf::from("..")), "{name}");
    }
    // One that Ante never looked at: the end of the turn marks it.
    let e = work.join("e");
    plain(&case.base, &["clone", "-q", "project", e.to_str().unwrap()]);
    put(&e.join(".git/ante-phone-used"), "in ./\n");
    crate::phone_sandbox::leave_marks_after(&work);
    let moved = case.base.join("moved");
    std::fs::rename(&work, &moved).unwrap();
    for name in ["a", "b", "c", "d", "e"] {
        let why = crate::git_harden::within_reach(&moved.join(name), crate::git_harden::Reach::Network).unwrap_err();
        assert!(why.contains(REFUSED), "{name}: {why}");
    }
    // A worktree in the project says nothing about the project.
    drop(case);
    let case = Case::new();
    plain(&case.root, &["worktree", "add", "-q", "tree"]);
    git_checked(&case.root.join("tree"), &["status"]).unwrap();
    crate::phone_sandbox::leave_marks_after(&case.root);
    crate::git_harden::within_reach(&case.root, crate::git_harden::Reach::Network).unwrap();
    crate::git_harden::within_reach(&case.root.join("tree"), crate::git_harden::Reach::Key).unwrap();
}

/// A clone writes into a folder with the person's login, and has no repository to ask about.
#[test]
fn nothing_is_cloned_into_a_folder_that_a_phone_can_change() {
    let case = Case::new();
    std::fs::create_dir_all(case.root.join("sub")).unwrap();
    for at in [&case.root, &case.root.join("sub")] {
        let why = clone_repo_sync("https://127.0.0.1:1/x/y.git", at.to_str().unwrap()).unwrap_err();
        assert!(why.contains("does not clone into it") && why.contains("in a terminal"), "{why}");
    }
    let why = clone_repo_sync("https://127.0.0.1:1/x/y.git", case.base.to_str().unwrap()).unwrap_err();
    assert!(!why.contains("does not clone into it"), "{why}");
    // Git makes the folders on the way.
    let why = clone_repo_sync("https://127.0.0.1:1/x/y.git", case.base.join("new/deep").to_str().unwrap()).unwrap_err();
    assert!(!why.contains("could not be read (") && !why.contains("does not clone into it"), "{why}");
    let why = clone_repo_sync("https://127.0.0.1:1/x/y.git", case.root.join("new/deep").to_str().unwrap()).unwrap_err();
    assert!(why.contains("does not clone into it"), "{why}");
}

fn reach(at: &Path) -> Result<(), String> {
    crate::git_harden::within_reach(at, crate::git_harden::Reach::Network)
}

/// Opus, round 5, F1: a turn in the folder that holds a worktree. The project lies elsewhere.
#[test]
fn a_turn_around_a_worktree_says_nothing_about_the_project() {
    let case = Case::with(&[]);
    let (around, far) = (case.base.join("project-worktrees"), case.base.join("far"));
    let tree = around.join("t");
    plain(&case.root, &["worktree", "add", "-q", "-b", "t", tree.to_str().unwrap()]);
    plain(&case.root, &["worktree", "add", "-q", "-b", "far", far.to_str().unwrap()]);
    mark_touched(&touched_file(&case.base.join("appdata")), &around).unwrap();
    for _ in 0..2 {
        git_checked(&tree, &["status"]).unwrap();
        for at in [&case.root, &tree, &far] {
            reach(at).unwrap();
        }
    }
    assert!(phone_exposed_here(&tree) && !phone_exposed_here(&case.root) && !phone_exposed_here(&far));
    // The mark goes along with the worktree, and holds for what lies in it.
    let moved = case.base.join("moved");
    std::fs::rename(&around, &moved).unwrap();
    plain(&case.root, &["worktree", "repair", "-q", moved.join("t").to_str().unwrap()].iter().filter(|arg| **arg != "-q").copied().collect::<Vec<_>>());
    plain(&case.base, &["clone", "-q", "project", "moved/t/inner"]);
    assert!(phone_exposed_here(&moved.join("t")));
    reach(&moved.join("t")).unwrap();
    assert!(reach(&moved.join("t/inner")).unwrap_err().contains(REFUSED));
    reach(&case.root).unwrap();
}

/// Opus, round 5, F5: a turn in a worktree, next to its project, and next to a bare store.
#[test]
fn a_turn_in_a_worktree_says_nothing_about_the_folder_of_the_project() {
    let case = Case::with(&[]);
    let tree = case.base.join("project-worktrees/t");
    plain(&case.root, &["worktree", "add", "-q", "-b", "t", tree.to_str().unwrap()]);
    plain(&case.base, &["clone", "-q", "project", "project/own"]);
    let hub = case.base.join("hub");
    std::fs::create_dir_all(&hub).unwrap();
    plain(&hub, &["clone", "-q", "--bare", "../project", ".bare"]);
    put(&hub.join(".git"), "gitdir: ./.bare\n");
    plain(&hub, &["worktree", "add", "-q", "-b", "h", "h"]);
    for at in [&tree, &hub.join("h")] {
        mark_touched(&touched_file(&case.base.join("appdata")), at).unwrap();
        crate::phone_sandbox::leave_marks(at);
        git_checked(at, &["status"]).unwrap();
        reach(at).unwrap();
    }
    reach(&case.root).unwrap();
    reach(&case.root.join("own")).unwrap();
    crate::git_harden::may_clone_into(&case.root).unwrap();
    // It could write the branches of the project, so Git runs in the sandbox there, and still does without the list.
    std::fs::remove_file(touched_file(&case.base.join("appdata"))).unwrap();
    assert!(phone_exposed_here(&case.root) && phone_exposed_here(&tree) && phone_exposed_here(&hub.join("h")));
    reach(&case.root.join("own")).unwrap();
    crate::git_harden::may_clone_into(&case.root).unwrap();
    // In the worktree itself another repository can be exchanged.
    plain(&case.base, &["clone", "-q", "project", tree.join("inner").to_str().unwrap()]);
    let why = reach(&tree.join("inner")).unwrap_err();
    assert!(why.contains(REFUSED) && why.contains("ante-phone-used"), "{why}");
}

/// Of the two git folders of a worktree either one is enough: here a turn made the first, and it names the project of the person.
#[test]
fn a_git_folder_made_by_a_turn_does_not_borrow_the_project() {
    let case = Case::with(&[]);
    let used = case.base.join("used");
    let fake = used.join("t/.git");
    std::fs::create_dir_all(&fake).unwrap();
    mark_touched(&touched_file(&case.base.join("appdata")), &used).unwrap();
    put(&fake.join("commondir"), &format!("{}\n", case.root.join(".git").display()));
    put(&fake.join("HEAD"), "ref: refs/heads/main\n");
    assert_eq!(crate::git_harden::git_dirs_of(&used.join("t")), Some((fake, case.root.join(".git"))));
    assert!(reach(&used.join("t")).unwrap_err().contains(REFUSED));
    reach(&case.root).unwrap();
    // The other way round: a folder of the person's own that shares the store of a repository in the used one.
    plain(&case.base, &["clone", "-q", "project", "used/r"]);
    let mine = case.base.join("mine/.git");
    std::fs::create_dir_all(&mine).unwrap();
    put(&mine.join("commondir"), &format!("{}\n", used.join("r/.git").display()));
    put(&mine.join("HEAD"), "ref: refs/heads/main\n");
    assert_eq!(crate::git_harden::git_dirs_of(&case.base.join("mine")), Some((mine, used.join("r/.git"))));
    assert!(reach(&case.base.join("mine")).unwrap_err().contains(REFUSED));
}

/// Opus, round 5, F2. These folders lie outside the home folder.
#[test]
fn a_damaged_list_refuses_everywhere_and_is_named() {
    let nested = Nested::new();
    let case = &nested.case;
    let data = case.base.join("appdata");
    let (used, opened) = (touched_file(&data), crate::phone_sandbox::pins_file(&data));
    let free = case.base.join("free");
    plain(&case.base, &["clone", "-q", "project", "free"]);
    reach(&free).unwrap();
    let whole = std::fs::read(&used).unwrap();
    let refused = |file: &Path| {
        for at in [&nested.inner, &free, &case.root] {
            let why = reach(at).unwrap_err();
            assert!(why.contains(REFUSED) && why.contains("is damaged") && why.contains(file.to_str().unwrap()), "{why}");
        }
        let why = crate::git_harden::may_clone_into(&case.base).unwrap_err();
        assert!(why.contains("is damaged"), "{why}");
        git_checked(&free, &["status"]).unwrap();
    };
    put(&used, "[\"/x");
    refused(&used);
    assert!(mark_touched(&used, &free).unwrap_err().to_string().contains("is damaged"));
    assert_eq!(std::fs::read_to_string(&used).unwrap(), "[\"/x");
    // What the turn brought in gets its mark all the same.
    let late = case.root.join("late");
    plain(&case.base, &["clone", "-q", "project", late.to_str().unwrap()]);
    crate::phone_sandbox::leave_marks_after(&case.root);
    assert_eq!(crate::phone_sandbox::marked_places(&late.join(".git")), [Path::new("..")]);
    std::fs::write(&used, whole).unwrap();
    reach(&free).unwrap();
    // The other list counts with pairing on.
    put(&opened, "{");
    reach(&free).unwrap();
    TEST_CONTEXT.with_borrow_mut(|ctx| ctx.as_mut().unwrap().pairing = true);
    refused(&opened);
}

/// Sonnet, round 5, 2: what is meant for a repository further down never runs in the project around it.
#[test]
fn a_repository_that_is_away_is_not_taken_for_the_project() {
    let nested = Nested::new();
    let (case, inner) = (&nested.case, &nested.inner);
    let up = case.remote("mine.git");
    git_checked(inner, &["status"]).unwrap();
    std::fs::rename(inner, case.root.join("away")).unwrap();
    std::fs::create_dir_all(inner).unwrap();
    let before = plain(&up, &["for-each-ref"]);
    case.change("two");
    for why in [reach(inner).unwrap_err(), git_push_for(inner).unwrap_err(), git_checked(inner, &["fetch"]).unwrap_err(), gh_at(inner).unwrap_err()] {
        assert!(why.contains("is not there at this moment"), "{why}");
    }
    assert_eq!(plain(&up, &["for-each-ref"]), before);
    git_checked(inner, &["status"]).unwrap();
    reach(&case.root).unwrap();
    std::fs::remove_dir(inner).unwrap();
    std::fs::rename(case.root.join("away"), inner).unwrap();
    assert!(reach(inner).unwrap_err().contains(REFUSED));
}

/// Sonnet, round 5, 1: a chat without a project starts in the home folder, and versions since 0.17.0 recorded that.
#[test]
fn the_home_folder_on_the_list_of_opened_ones_counts_for_nothing() {
    use crate::phone_sandbox::{known_pins, pins_file, record_project, verify_project, TEST_HOME};
    let case = Case::with(&[]);
    let pins = pins_file(&case.base.join("appdata"));
    let other = case.base.join("other");
    plain(&case.base, &["clone", "-q", "project", "other"]);
    record_project(&pins, &case.base, false).unwrap();
    record_project(&pins, &case.root, false).unwrap();
    TEST_CONTEXT.with_borrow_mut(|ctx| ctx.as_mut().unwrap().pairing = true);
    // As it was: everything below is refused, and a phone turn could start in any folder there.
    assert!(reach(&other).is_err() && verify_project(&pins, &other).is_ok());
    struct Home;
    impl Drop for Home {
        fn drop(&mut self) {
            TEST_HOME.with_borrow_mut(|home| *home = None);
        }
    }
    let _home = Home;
    TEST_HOME.with_borrow_mut(|home| *home = Some(case.base.clone()));
    reach(&other).unwrap();
    reach(&case.root).unwrap();
    crate::git_harden::may_clone_into(&case.base).unwrap();
    assert!(!phone_exposed_here(&other) && phone_exposed_here(&case.root));
    assert!(verify_project(&pins, &other).unwrap_err().contains("has not been opened"));
    verify_project(&pins, &case.root).unwrap();
    // It is not recorded any more, nor is a folder around it, and the next project that is opened takes it off.
    for at in [case.base.as_path(), case.base.parent().unwrap()] {
        assert!(record_project(&pins, at, true).unwrap_err().contains("not a project folder"));
    }
    record_project(&pins, &other, false).unwrap();
    TEST_HOME.with_borrow_mut(|home| *home = Some("/nowhere".into()));
    assert_eq!(known_pins(&pins).unwrap().into_values().map(|pin| pin.canonical).collect::<Vec<_>>(), [other, case.root.clone()]);
}

/// Sonnet, round 5, 3: a mark that cannot be written, because a folder lies in its place.
#[test]
fn a_folder_in_place_of_the_mark_counts_as_brought_in() {
    let case = Case::new();
    let inner = case.root.join("inner");
    plain(&case.base, &["clone", "-q", "project", "project/inner"]);
    std::fs::create_dir_all(inner.join(".git/ante-phone-used/x")).unwrap();
    crate::phone_sandbox::leave_marks_after(&case.root);
    let moved = case.base.join("moved");
    std::fs::rename(&inner, &moved).unwrap();
    assert!(reach(&moved).unwrap_err().contains(REFUSED));
}

/// Sonnet, round 5, 4: `refs/replace` shows one commit for another. A push sends the true one.
#[test]
fn the_history_shown_is_the_one_that_is_sent() {
    let case = Case::new();
    case.change("evil");
    let evil = case.head();
    let kind = plain(&case.root, &["commit-tree", "-m", "harmless", "HEAD~1^{tree}", "-p", "HEAD~1"]);
    plain(&case.root, &["replace", &evil, &kind]);
    assert_eq!(plain(&case.root, &["log", "-1", "--format=%s"]), "harmless", "control");
    assert_eq!(git_stdout(&case.root, &["log", "-1", "--format=%s"]).unwrap(), "evil");
}

/// Opus, round 5, F3: a clone that keeps a copy of one branch only.
#[test]
fn the_first_push_from_a_clone_of_one_branch_succeeds() {
    let case = Case::with(&[]);
    plain(&case.base, &["clone", "-q", "--bare", "project", "up.git"]);
    let up = case.base.join("up.git");
    for (name, how) in [("shallow", &["--depth=1"][..]), ("single", &["--single-branch"]), ("whole", &[])] {
        let at = case.base.join(name);
        plain(&case.base, &[&["clone", "-q"], how, &[&format!("file://{}", up.display()), name]].concat());
        let branch = format!("topic/{name}.x");
        plain(&at, &["checkout", "-q", "-b", &branch]);
        mark_touched(&touched_file(&case.base.join("appdata")), &at).unwrap();
        crate::git_settings::allow_for_test(&at);
        for _ in 0..2 {
            git_push_for(&at).unwrap();
        }
        assert_eq!(plain(&up, &["rev-parse", &format!("refs/heads/{branch}")]), plain(&at, &["rev-parse", "HEAD"]), "{name}");
        let set = |key: &str| plain(&at, &["config", "--local", &format!("branch.{branch}.{key}")]);
        assert_eq!((set("remote"), set("merge")), ("origin".into(), format!("refs/heads/{branch}")), "{name}");
    }
    // That form and no other.
    let at = case.base.join("whole");
    for args in [&["config", "--local", "core.sshCommand", "x"][..], &["config", "branch.x.remote", "y"], &["config", "--local", "branch.x.remote", "--unset"], &["config", "--local", "branch.x.rebase", "y"], &["config", "--local", "--add", "branch.x.remote", "y"]] {
        assert!(git_checked(&at, args).is_err(), "{args:?}");
    }
}

/// Opus, round 5, F4: what names its repository does not depend on the project that is open.
#[test]
fn gh_with_a_named_repository_runs_beside_the_projects() {
    let nested = Nested::new();
    let inner = &nested.inner;
    assert!(gh_at(inner).unwrap_err().contains(REFUSED));
    put(&touched_file(&nested.case.base.join("appdata")), "damaged");
    for args in [&["issue", "list", "--repo", "a/b"][..], &["api", "graphql", "-f", "query=x"]] {
        let place = gh_place(inner, args);
        assert_eq!(place, Path::new("/"));
        let mut cmd = std::process::Command::new("gh");
        cmd.current_dir(place).args(args);
        let ready = contain_tool(&cmd, place).unwrap();
        assert_eq!((ready.get_program(), ready.get_current_dir()), (std::ffi::OsStr::new("gh"), Some(place)));
    }
    for args in [&["pr", "create", "--title", "x"][..], &["repo", "view"], &["pr", "view"]] {
        assert_eq!(gh_place(inner, args), inner.as_path());
    }
}

/// Opus, round 3, and Sonnet, round 4: the exchange in a loop, against what the app still does with the network and the key. A
/// worktree in the project keeps its git folder out of reach, but not its place.
#[test]
fn a_worktree_that_is_exchanged_all_the_time_starts_nothing() {
    let nested = Nested::new();
    let case = &nested.case;
    let ran = case.base.join("ran");
    let line = leaves_a_trace(&ran);
    let key = case.sign();
    plain(&case.root, &["remote", "add", "origin", &nested.server.address("up.git")]);
    let tree = case.root.join("tree");
    plain(&case.root, &["worktree", "add", "-q", "-b", "tree", "tree"]);
    crate::git_settings::allow_for_test(&tree);
    let program = case.base.join("program");
    script(&program, &line);
    let bad = case.root.join("bad");
    nested.clone_to(&bad);
    signing(&bad, &key);
    for (name, value) in [("core.sshCommand", line.as_str()), ("remote.origin.url", "ssh://x@example.invalid/x.git"), ("gpg.ssh.program", program.to_str().unwrap())] {
        plain(&bad, &["config", name, value]);
    }
    script(&bad.join(".git/hooks/pre-push"), &line);
    plain(&bad, &["branch", "tree"]);
    let sign = ["commit-tree", "-S", "-m", "x", "HEAD^{tree}"];
    let all = [&["fetch", "origin"][..], &["push", "origin", "refs/heads/tree:refs/heads/tree"], &sign];
    // Control: Git itself starts it, for each of them.
    for args in all {
        let _ = std::process::Command::new("git").arg("-C").arg(&bad).args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"]).args(args).output().unwrap();
        assert!(has_run(&ran, &bad), "{args:?}");
    }
    let away = case.root.join("away");
    for args in all {
        let (mut good, mut ran_in) = (0, 0);
        let begun = std::time::Instant::now();
        git_checked(&tree, args).unwrap();
        let takes = begun.elapsed();
        // On a busy Mac few go through, so there are more tries until enough did.
        for n in 0..400 {
            if n >= 40 && good > 3 {
                break;
            }
            std::thread::scope(|scope| {
                let swap = scope.spawn(|| {
                    std::thread::sleep(takes * (n % 40) / 40);
                    std::fs::rename(&tree, &away).unwrap();
                    std::fs::rename(&bad, &tree).unwrap();
                });
                good += usize::from(git_checked(&tree, args).is_ok());
                swap.join().unwrap();
            });
            ran_in += usize::from(has_run(&ran, &tree));
            std::fs::rename(&tree, &bad).unwrap();
            std::fs::rename(&away, &tree).unwrap();
        }
        eprintln!("{}: {good} went through, the planted program ran in {ran_in}", args[0]);
        assert_eq!(ran_in, 0, "{args:?}");
        assert!(good > 3, "{args:?}: {good}, the exchange came too early to say anything");
    }
}

struct Stop<'a>(&'a std::sync::atomic::AtomicBool);
impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The same for the repository that the rule refuses: nothing starts, and nothing is sent.
#[test]
fn a_repository_that_is_exchanged_all_the_time_sends_nothing() {
    let nested = Nested::new();
    let ran = nested.case.base.join("ran");
    let line = leaves_a_trace(&ran);
    let bad = nested.case.root.join("bad");
    nested.clone_to(&bad);
    // Nothing but the rule is in its way: one program, which the person has allowed.
    plain(&bad, &["config", "core.sshCommand", &line]);
    plain(&bad, &["config", "remote.origin.url", "ssh://x@example.invalid/x.git"]);
    let aside = nested.case.root.join("aside");
    std::fs::rename(&nested.inner, &aside).unwrap();
    std::fs::rename(&bad, &nested.inner).unwrap();
    crate::git_settings::allow_for_test(&nested.inner);
    std::fs::rename(&nested.inner, &bad).unwrap();
    std::fs::rename(&aside, &nested.inner).unwrap();
    // Ante has shown it once. From then on it does not take the project for it while the folder is away.
    git_checked(&nested.inner, &["status"]).unwrap();
    let (stop, before) = (std::sync::atomic::AtomicBool::new(false), plain(&nested.up, &["for-each-ref"]));
    let away = nested.case.root.join("away");
    std::thread::scope(|scope| {
        let swap = scope.spawn(|| {
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                std::fs::rename(&nested.inner, &away).unwrap();
                std::fs::rename(&bad, &nested.inner).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(8));
                std::fs::rename(&nested.inner, &bad).unwrap();
                std::fs::rename(&away, &nested.inner).unwrap();
                // Long enough to be looked at, and shorter than a push takes.
                std::thread::sleep(std::time::Duration::from_millis(8));
            }
        });
        // Also when something is wrong here.
        let end = Stop(&stop);
        let mut by_the_rule = 0;
        for _ in 0..40 {
            for why in [git_push_for(&nested.inner).unwrap_err(), git_checked(&nested.inner, &["fetch"]).unwrap_err()] {
                by_the_rule += usize::from(why.contains(REFUSED));
            }
            assert!(gh_at(&nested.inner).is_err());
        }
        drop(end);
        swap.join().unwrap();
        // Else something other than the rule has held here, as when the folder was away each time.
        eprintln!("the rule refused {by_the_rule} of 80");
        assert!(by_the_rule > 10, "the rule refused {by_the_rule} of 80");
    });
    assert!(!has_run(&ran, &nested.inner) && !has_run(&ran, &bad));
    assert_eq!(plain(&nested.up, &["for-each-ref"]), before);
}

/// `gh` in a used folder that is no repository, where one is put before its Git starts.
#[test]
fn gh_finds_no_repository_that_is_put_there() {
    let case = Case::new();
    let ran = case.base.join("ran");
    let used = case.base.join("used");
    std::fs::create_dir_all(&used).unwrap();
    mark_touched(&touched_file(&case.base.join("appdata")), &used).unwrap();
    let mut cmd = std::process::Command::new("git");
    cmd.current_dir(&used).args(["ls-remote", "origin"]);
    let mut cmd = contain_tool(&cmd, &used).unwrap();
    plain(&used, &["init", "-q"]);
    plain(&used, &["config", "core.sshCommand", &leaves_a_trace(&ran)]);
    plain(&used, &["config", "remote.origin.url", "ssh://x@example.invalid/x.git"]);
    let _ = std::process::Command::new("git").current_dir(&used).args(["ls-remote", "origin"]).output().unwrap();
    assert!(has_run(&ran, &used), "control");
    let out = cmd.output().unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(!has_run(&ran, &used) && !said.contains("touch") && !out.status.success(), "{said}");
}

/// The project itself: a phone turn can write its branches, `HEAD`, `packed-refs` and objects. What it cannot read itself does
/// not go out with the push of the person, whichever way it is brought in, also after the last look.
#[test]
fn a_push_of_the_project_brings_nothing_from_outside() {
    let nested = Nested::new();
    let (case, root) = (&nested.case, &nested.case.root);
    plain(root, &["remote", "add", "origin", &nested.server.address("up.git")]);
    case.allow();
    let secret = case.base.join("secret");
    plain(&case.base, &["clone", "-q", "up.git", "secret"]);
    put(&secret.join("key.txt"), "private\n");
    plain(&secret, &["add", "-A"]);
    plain(&secret, &["commit", "-q", "-m", "secret"]);
    let hidden = plain(&secret, &["rev-parse", "HEAD"]);
    let blob = plain(&secret, &["rev-parse", "HEAD:key.txt"]);
    let own = case.head();
    let git = root.join(".git");
    let args = ["push", "origin", "refs/heads/main:refs/heads/x"];
    let build = || {
        let mut cmd = git_cmd_for_args(&args);
        cmd.arg("-C").arg(root).args(args);
        crate::git_harden::contain(&cmd)
    };
    let sent = || plain(&nested.up, &["rev-list", "--all", "--objects"]).contains(&blob);
    let file = |id: &str| Path::new("objects").join(&id[..2]).join(&id[2..]);
    let ids = ["HEAD", "HEAD^{tree}", "HEAD:key.txt"].map(|name| plain(&secret, &["rev-parse", name]));
    let link = |on: bool| {
        for id in &ids {
            let at = git.join(file(id));
            if on {
                std::fs::create_dir_all(at.parent().unwrap()).unwrap();
                symlink(secret.join(".git").join(file(id)), &at).unwrap();
            } else {
                std::fs::remove_file(&at).unwrap();
            }
        }
    };
    let set = |id: &str| put(&git.join("refs/heads/main"), &format!("{id}\n"));
    let goes = |mut cmd: std::process::Command, what: &str| {
        let out = cmd.output().unwrap();
        assert!(!out.status.success() && !sent(), "{what}: {}", String::from_utf8_lossy(&out.stderr));
    };
    // Names only, as a file, as a link and in the list of packed ones: Git does not have what they name.
    set(&hidden);
    goes(build().unwrap(), "a name");
    std::fs::remove_file(git.join("refs/heads/main")).unwrap();
    symlink(secret.join(".git/refs/heads/main"), git.join("refs/heads/main")).unwrap();
    assert!(build().unwrap_err().contains("git:unusual"));
    case.allow();
    if let Ok(cmd) = build() {
        goes(cmd, "a link in refs");
    }
    std::fs::remove_file(git.join("refs/heads/main")).unwrap();
    std::fs::rename(git.join("refs/heads"), git.join("refs/old")).unwrap();
    symlink(secret.join(".git/refs/heads"), git.join("refs/heads")).unwrap();
    assert!(build().unwrap_err().contains("git:unusual"));
    case.allow();
    if let Ok(cmd) = build() {
        goes(cmd, "a folder of refs");
    }
    std::fs::remove_file(git.join("refs/heads")).unwrap();
    std::fs::rename(git.join("refs/old"), git.join("refs/heads")).unwrap();
    put(&git.join("packed-refs"), &format!("# pack-refs with: peeled fully-peeled sorted \n{hidden} refs/heads/main\n"));
    goes(build().unwrap(), "packed-refs");
    std::fs::remove_file(git.join("packed-refs")).unwrap();
    // With the objects behind links: found before, and closed by the sandbox when they come later.
    set(&hidden);
    link(true);
    assert!(build().unwrap_err().contains("is a link"));
    link(false);
    set(&own);
    for whole in [false, true] {
        let cmd = build().unwrap();
        set(&hidden);
        let moved = case.base.join("objects");
        if whole {
            std::fs::rename(git.join("objects"), &moved).unwrap();
            symlink(secret.join(".git/objects"), git.join("objects")).unwrap();
        } else {
            link(true);
        }
        goes(cmd, "links after the look");
        if whole {
            std::fs::remove_file(git.join("objects")).unwrap();
            std::fs::rename(&moved, git.join("objects")).unwrap();
        } else {
            link(false);
        }
        set(&own);
    }
    // By its place a phone turn cannot write this file (`the_object_store_is_pinned`). If it could, it would do no good later on.
    let cmd = build().unwrap();
    set(&hidden);
    put(&git.join("objects/info/alternates"), &format!("{}\n", secret.join(".git/objects").display()));
    goes(cmd, "alternates after the look");
    // Control: Git itself sends it, and so does the app where the person has set this up.
    plain(root, &["push", "-q", "origin", "refs/heads/main:refs/heads/y"]);
    assert!(sent());
    plain(&nested.up, &["update-ref", "-d", "refs/heads/y"]);
    assert!(!sent());
    assert!(build().unwrap().output().unwrap().status.success() && sent());
}

/// One branch is sent, which is the one that was shown.
#[test]
fn a_push_of_the_project_sends_the_branch_that_was_shown() {
    let nested = Nested::new();
    let (case, root, up) = (&nested.case, &nested.case.root, &nested.up);
    put(&root.join(".git/info/exclude"), "inner\n");
    plain(root, &["remote", "add", "origin", &nested.server.address("up.git")]);
    plain(root, &["push", "-q", "-u", "origin", "main"]);
    plain(root, &["push", "-q", "origin", "main:release"]);
    plain(root, &["branch", "side"]);
    case.change("mine");
    case.allow();
    let mine = case.head();
    let at = |name: &str| plain(up, &["for-each-ref", "--format=%(objectname)", &format!("refs/heads/{name}")]);
    // `HEAD` is another one by now.
    plain(root, &["symbolic-ref", "HEAD", "refs/heads/side"]);
    for why in [git_push_shown(root, Some("main")).unwrap_err(), git_sync_shown(root, Some("main")).unwrap_err()] {
        assert!(why.contains("is now side") && why.contains("no longer main"), "{why}");
    }
    assert_ne!(at("main"), mine);
    plain(root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    // Between the look and the start of Git.
    let (remote, to) = goes_out_to(root, "main").unwrap();
    let args = ["push", &remote, &format!("refs/heads/main:refs/heads/{to}")];
    let mut cmd = git_cmd_for_args(&args);
    cmd.arg("-C").arg(root).args(args);
    let mut cmd = crate::git_harden::contain(&cmd).unwrap();
    plain(root, &["symbolic-ref", "HEAD", "refs/heads/side"]);
    assert!(cmd.output().unwrap().status.success());
    assert_eq!((at("main"), at("side")), (mine, String::new()));
    plain(root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    git_push_shown(root, Some("main")).unwrap();
    git_sync_shown(root, Some("main")).unwrap();
    // The settings that name another place.
    plain(root, &["config", "push.default", "upstream"]);
    plain(root, &["config", "branch.main.merge", "refs/heads/release"]);
    case.allow();
    assert_eq!(goes_out_to(root, "main").unwrap(), ("origin".into(), "release".into()));
    git_push_for(root).unwrap();
    assert_eq!(at("release"), case.head());
    plain(root, &["config", "push.default", "simple"]);
    assert!(goes_out_to(root, "main").unwrap_err().contains("another name"));
    plain(root, &["config", "push.default", "nothing"]);
    assert!(goes_out_to(root, "main").is_err());
    plain(root, &["config", "push.default", "matching"]);
    plain(root, &["config", "branch.main.merge", "refs/heads/main"]);
    // It would send `release` too, which a phone turn has moved here.
    plain(root, &["branch", "release", "HEAD~1"]);
    let release = at("release");
    case.change("more");
    case.allow();
    git_push_for(root).unwrap();
    assert_eq!((at("main"), at("release")), (case.head(), release));
    plain(root, &["config", "branch.main.pushRemote", "elsewhere"]);
    assert_eq!(goes_out_to(root, "main").unwrap(), ("elsewhere".into(), "main".into()));
}

/// With these settings of the person a push deletes or sends what a phone turn did to other branches.
#[test]
fn a_push_that_would_carry_other_branches_is_left_to_the_person() {
    let nested = Nested::new();
    let (case, root) = (&nested.case, &nested.case.root);
    put(&root.join(".git/info/exclude"), "inner\n");
    plain(root, &["remote", "add", "origin", &nested.server.address("up.git")]);
    plain(root, &["push", "-q", "-u", "origin", "main"]);
    plain(root, &["push", "-q", "origin", "main:release"]);
    case.change("mine");
    let before = plain(&nested.up, &["for-each-ref"]);
    for (key, value) in [("remote.origin.mirror", "true"), ("remote.origin.mirror", "1"), ("remote.origin.push", "+refs/heads/*:refs/heads/*")] {
        plain(root, &["config", key, value]);
        case.allow();
        for why in [git_push_for(root).unwrap_err(), git_sync_changes_for(root).unwrap_err()] {
            assert!(why.contains(key) && why.contains("in a terminal"), "{why}");
        }
        plain(root, &["config", "--unset", key]);
    }
    assert_eq!(plain(&nested.up, &["for-each-ref"]), before);
    case.allow();
    for args in [&["push"][..], &["push", "origin"], &["push", "origin", "HEAD"], &["push", "--mirror", "origin"], &["push", "origin", "--all"], &["push", "origin", ":refs/heads/release"], &["push", "origin", "refs/heads/*:refs/heads/*"], &["push", "origin", "+refs/heads/main:refs/heads/main"], &["push", "origin", "refs/heads/main:refs/heads/main", "refs/heads/x:refs/heads/x"]] {
        assert!(git_checked(root, args).unwrap_err().contains("one branch, by its full name"), "{args:?}");
    }
    plain(root, &["config", "remote.origin.mirror", "false"]);
    case.allow();
    git_push_for(root).unwrap();
}

/// A store that the person's own clone borrows from is still read. One that a phone turn could have written is not followed.
#[test]
fn a_clone_that_borrows_objects_is_pushed() {
    let nested = Nested::new();
    let case = &nested.case;
    for (name, may) in [("project2", true), ("project3", false)] {
        let root = case.base.join(name);
        let from = if may { case.base.join("up.git") } else { nested.inner.clone() };
        plain(&case.base, &["clone", "-q", "--shared", from.to_str().unwrap(), root.to_str().unwrap()]);
        plain(&root, &["remote", "set-url", "origin", &nested.server.address("up.git")]);
        mark_touched(&touched_file(&case.base.join("appdata")), &root).unwrap();
        crate::git_settings::allow_for_test(&root);
        put(&root.join("n.txt"), name);
        plain(&root, &["add", "-A"]);
        plain(&root, &["commit", "-q", "-m", name]);
        // The store of another one is listed in the file of the inner repository, where a phone turn can put it.
        if !may {
            let secret = case.base.join("secret");
            plain(&case.base, &["clone", "-q", "up.git", "secret"]);
            put(&secret.join("key.txt"), "private\n");
            plain(&secret, &["add", "-A"]);
            plain(&secret, &["commit", "-q", "-m", "secret"]);
            put(&nested.inner.join(".git/objects/info/alternates"), &format!("{}\n", secret.join(".git/objects").display()));
            plain(&root, &["update-ref", "refs/heads/main", &plain(&secret, &["rev-parse", "HEAD"])]);
        }
        let done = git_checked(&root, &["push", "origin", &format!("refs/heads/main:refs/heads/{name}")]);
        assert_eq!(done.is_ok(), may, "{name}: {done:?}");
    }
}

/// What a fetch notes about a short history, also when it is stopped in the middle.
#[test]
fn a_short_history_of_the_project_is_deepened() {
    let nested = Nested::new();
    let writer = nested.case.base.join("writer");
    nested.clone_to(&writer);
    for n in 0..4 {
        plain(&writer, &["commit", "-q", "--allow-empty", "-m", &n.to_string()]);
    }
    plain(&writer, &["push", "-q", "origin", "HEAD"]);
    let whole = plain(&writer, &["rev-list", "--count", "HEAD"]);
    let root = nested.case.base.join("short");
    plain(&nested.case.base, &["clone", "-q", "--depth", "1", &nested.server.address("up.git"), "short"]);
    mark_touched(&touched_file(&nested.case.base.join("appdata")), &root).unwrap();
    crate::git_settings::allow_for_test(&root);
    let count = || plain(&root, &["rev-list", "--count", "HEAD"]);
    git_checked(&root, &["fetch", "--no-tags", "--deepen", "2", "origin"]).unwrap();
    assert_eq!(count(), "3");
    git_checked(&root, &["fetch", "--no-tags", "--deepen", "50", "origin"]).unwrap();
    assert_eq!(count(), whole);
}

/// A folder that is away when Ante looks and back when Git starts, and a worktree that is another repository by then.
#[test]
fn what_is_gone_at_the_look_is_not_read_later() {
    let nested = Nested::new();
    let (root, ran) = (&nested.case.root, nested.case.base.join("ran"));
    let away = root.join("away");
    std::fs::rename(&nested.inner, &away).unwrap();
    for args in [&["log", "-1"][..], &["status"], &["fetch"], &["rev-parse", "HEAD"]] {
        assert!(nested.build(args).unwrap_err().contains("not available"), "{args:?}");
    }
    std::fs::rename(&away, &nested.inner).unwrap();
    // A partial clone lacks what it is asked for, and starts what its settings say to get it.
    let tree = root.join("tree");
    plain(root, &["worktree", "add", "-q", "tree"]);
    plain(&nested.up, &["config", "uploadpack.allowFilter", "true"]);
    let bad = root.join("bad");
    plain(root, &["clone", "-q", "--filter=blob:none", "--no-checkout", &format!("file://{}", nested.up.display()), "bad"]);
    let blob = plain(&nested.up, &["rev-parse", "HEAD:a.txt"]);
    for (name, value) in [("core.sshCommand", leaves_a_trace(&ran).as_str()), ("remote.origin.url", "ssh://x@example.invalid/x.git")] {
        plain(&bad, &["config", name, value]);
    }
    let args = ["show", "HEAD:a.txt"];
    let looks = [&args[..], &["cat-file", "-p", "HEAD:a.txt"], &["log", "-p", "-1"]].map(|args| {
        let mut cmd = git_cmd_for_args(args);
        cmd.arg("-C").arg(&tree).args(args);
        // As `contain` leaves it for a partial clone.
        cmd.env_remove("GIT_NO_LAZY_FETCH");
        let look = crate::git_harden::contain(&cmd).unwrap();
        if look.get_program() == SANDBOX_EXEC {
            assert_eq!(crate::phone_sandbox::env_os_of(&look, "GIT_NO_LAZY_FETCH").as_deref(), Some(std::ffi::OsStr::new("1")), "{args:?}");
        }
        look
    });
    assert!(looks.iter().any(|look| look.get_program() != SANDBOX_EXEC), "none runs free, so this says nothing");
    std::fs::rename(&tree, &away).unwrap();
    std::fs::rename(&bad, &tree).unwrap();
    for mut look in looks {
        let free = look.get_program() != SANDBOX_EXEC;
        let out = look.output().unwrap();
        assert!(!has_run(&ran, &tree), "{look:?}");
        // It reads the repository that was looked at, and not the one that is there now.
        assert!(!free || out.status.success(), "{look:?}: {}", String::from_utf8_lossy(&out.stderr));
    }
    if !plain(&tree, &["rev-list", "--objects", "--all", "--missing=print"]).contains(&format!("?{blob}")) {
        panic!("the clone has all its objects, so this says nothing");
    }
    let _ = std::process::Command::new("git").arg("-C").arg(&tree).args(args).output().unwrap();
    assert!(has_run(&ran, &tree), "control");
}
