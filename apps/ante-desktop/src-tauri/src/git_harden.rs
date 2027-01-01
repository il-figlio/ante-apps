//! Hardened git for every call the desktop makes in a project folder a phone turn may have written
//! (SECURITY.md "Sandbox phone turns"). Mirrors `host/safe-git.ts`.
//!
//! A sandboxed phone turn can plant a nested repository (built in its temp dir, moved in, and added to the
//! index as a gitlink). Its `.git/config` can hold `filter.*.clean`, `core.fsmonitor` and so on, and the
//! desktop's own `git status` / `git diff` / `git add -A` run outside the sandbox. So: never recurse into a
//! submodule (`-c` and `GIT_CONFIG_*`, plus `--ignore-submodules=all` on status and diff), and before a
//! command that touches the worktree, vet every gitlink's repository config.
//!
//! Vetting alone was bypassed three times (a symlinked `.git`, a rename between the check and git's own
//! read, a self-committed `.gitmodules`), so round 11 contains instead (`contain`): in a project a phone
//! turn can have written, the commands that only touch the worktree and index run under `sandbox-exec`
//! with the phone profile for that project (writes: the project, its `.git` allow-list and temp; no
//! network, no sockets, no owner credential folders). A filter that runs is then limited to what the
//! phone turn that planted it could already do. Commands that need owner credentials (commit, push,
//! pull, fetch) stay outside, and never run a hook the phone could have written. `vet_gitlinks` stays as
//! defence in depth.

use std::cell::OnceCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, RwLock};

fn null_device() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

/// Settings that stop git from recursing into, or running anything from, a submodule or nested repository, and from taking
/// a folder without a `.git` for a repository because it holds `HEAD`, `objects`, `refs` and a `config` (git 2.38 and later;
/// `contain` asks an older one).
const SETTINGS: [(&str, &str); 8] = [
    // Checking a signature runs the program that `gpg.program` names.
    ("log.showSignature", "false"),
    ("safe.bareRepository", "explicit"),
    ("core.fsmonitor", "false"),
    ("submodule.recurse", "false"),
    ("diff.ignoreSubmodules", "all"),
    ("status.submoduleSummary", "false"),
    ("fetch.recurseSubmodules", "false"),
    ("push.recurseSubmodules", "no"),
];

/// Subcommands that may legitimately run the owner's own repo hooks (a desktop commit, push, checkout...).
/// Everything else (status, diff, log, ls-files, ...) gets `core.hooksPath` pointed at nothing.
const HOOK_SUBCOMMANDS: [&str; 15] = [
    "commit", "push", "pull", "fetch", "clone", "merge", "checkout", "switch", "rebase", "am",
    "cherry-pick", "revert", "reset", "stash", "worktree",
];

/// Subcommands that read or write the worktree and so can touch a gitlinked nested repository.
const WORKTREE_SUBCOMMANDS: [&str; 18] = [
    "add", "stash", "commit", "checkout", "switch", "reset", "restore", "clean", "merge", "pull",
    "rebase", "mv", "rm", "cherry-pick", "revert", "apply", "worktree", "checkout-index",
];

/// The first real subcommand in `args`, skipping global options.
pub(crate) fn subcommand<'a>(args: &[&'a str]) -> Option<&'a str> {
    let mut iter = args.iter().copied();
    while let Some(arg) = iter.next() {
        if arg == "-c" || arg == "-C" {
            iter.next();
        } else if !arg.starts_with('-') {
            return Some(arg);
        }
    }
    None
}

pub(crate) fn runs_hooks(args: &[&str]) -> bool {
    subcommand(args).is_some_and(|sub| HOOK_SUBCOMMANDS.contains(&sub))
}

pub(crate) fn touches_worktree(args: &[&str]) -> bool {
    subcommand(args).is_some_and(|sub| WORKTREE_SUBCOMMANDS.contains(&sub))
}

// ---- Apple's git shim.

pub(crate) const NO_GIT: &str =
    "Git is not installed. Run `xcode-select --install` in Terminal, then try again.";
const SHIM: &str = "/usr/bin/git";

/// Would `git` on this search path run Apple's shim with nothing behind it?
/// `/usr/bin/git` always exists. Without the developer tools it fails and asks
/// macOS to show an install dialog, which a 2 s status poll would reopen forever.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_bare_shim(path: &std::ffi::OsStr, tools: impl FnOnce() -> bool) -> bool {
    std::env::split_paths(path).map(|dir| dir.join("git")).find(|git| git.is_file())
        == Some(PathBuf::from(SHIM))
        && !tools()
}

/// The Git that `/usr/bin/git` would run.
#[cfg(target_os = "macos")]
fn behind_the_shim(developer_dir: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let chosen = developer_dir.or_else(|| std::env::var_os("DEVELOPER_DIR")).map(PathBuf::from);
    let dir = chosen.or_else(|| {
        let out = Command::new("/usr/bin/xcode-select").arg("-p").output().ok().filter(|out| out.status.success())?;
        Some(PathBuf::from(String::from_utf8(out.stdout).ok()?.trim()))
    })?;
    // `DEVELOPER_DIR` may also name the app.
    [dir.join("usr/bin/git"), dir.join("Contents/Developer/usr/bin/git")].into_iter().find(|git| git.is_file())
}

/// `xcode-select -p` only reads a setting; it never shows the dialog. "Yes" is
/// kept, "no" is asked again after a few seconds so an install is noticed.
#[cfg(target_os = "macos")]
fn developer_git_installed() -> bool {
    use std::time::{Duration, Instant};
    static CHECKED: Mutex<Option<(bool, Instant)>> = Mutex::new(None);
    let mut checked = CHECKED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((found, at)) = *checked {
        if found || at.elapsed() < Duration::from_secs(10) {
            return found;
        }
    }
    let found = Command::new("/usr/bin/xcode-select").arg("-p").output().is_ok_and(|out| {
        let dir = String::from_utf8_lossy(&out.stdout);
        out.status.success() && Path::new(dir.trim()).join("usr/bin/git").is_file()
    });
    *checked = Some((found, Instant::now()));
    found
}

#[cfg(target_os = "macos")]
fn git_missing(path: &std::ffi::OsStr) -> bool {
    is_bare_shim(path, developer_git_installed)
}
#[cfg(not(target_os = "macos"))]
fn git_missing(_path: &std::ffi::OsStr) -> bool {
    false
}

/// Makes `cmd` fail to start, as if there were no `git`, when only the bare shim
/// would run. Uses the app's widest search path: callers set `PATH` later.
fn refuse_bare_shim(cmd: &mut Command) {
    #[cfg(unix)]
    if git_missing(crate::harness::cached_gui_search_path().as_ref()) {
        fail_to_start(cmd);
    }
    #[cfg(not(unix))]
    let _ = cmd;
}

#[cfg(unix)]
fn fail_to_start(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: returns a constant; nothing is allocated or locked after fork.
    unsafe { cmd.pre_exec(|| Err(std::io::Error::from_raw_os_error(libc::ENOENT))) };
}

/// Adds the hardening `-c` options and the equivalent `GIT_CONFIG_*` variables. Call before any other
/// argument: these are global options.
pub(crate) fn harden(cmd: &mut Command, allow_hooks: bool) {
    refuse_bare_shim(cmd);
    // The app may have been started from a hook or a shell that had these set.
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_NAMESPACE"] {
        cmd.env_remove(name);
    }
    // `contain` takes it out again where that is safe.
    cmd.env("GIT_NO_LAZY_FETCH", "1");
    let mut pairs: Vec<(&str, &str)> = SETTINGS.to_vec();
    if !allow_hooks {
        pairs.push(("core.hooksPath", null_device()));
    }
    for (key, value) in &pairs {
        cmd.arg("-c").arg(format!("{key}={value}"));
    }
    cmd.env("GIT_CONFIG_COUNT", pairs.len().to_string());
    for (index, (key, value)) in pairs.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{index}"), key);
        cmd.env(format!("GIT_CONFIG_VALUE_{index}"), value);
    }
}

/// `args` with `--ignore-submodules=all` after a `status` or `diff` subcommand.
pub(crate) fn with_ignore_submodules<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut out: Vec<&'a str> = args.to_vec();
    if args.contains(&"--no-index") {
        return out;
    }
    let mut skip = false;
    for (index, arg) in args.iter().enumerate() {
        if skip {
            skip = false;
            continue;
        }
        if *arg == "-c" || *arg == "-C" {
            skip = true;
        } else if !arg.starts_with('-') {
            if matches!(*arg, "status" | "diff") {
                out.insert(index + 1, "--ignore-submodules=all");
            }
            break;
        }
    }
    out
}

/// A repo-local key that runs a program or redirects git. Lower-cased `section.subsection.key`.
pub(crate) fn dangerous_key(key: &str, value: &str) -> bool {
    if let Some(rest) = key.strip_prefix("filter.") {
        // The standard git-lfs filter, byte for byte, is the owner's own tool.
        let lfs = match rest {
            "lfs.clean" => ["git-lfs clean -- %f"; 2],
            // The second is from `--skip-smudge`.
            "lfs.smudge" => ["git-lfs smudge -- %f", "git-lfs smudge --skip -- %f"],
            "lfs.process" => ["git-lfs filter-process", "git-lfs filter-process --skip"],
            "lfs.required" => ["true"; 2],
            _ => return true,
        };
        return !lfs.contains(&value);
    }
    const EXACT: [&str; 27] = [
        // Names of tools, for which Git reads a script of that name.
        "merge.tool",
        "merge.guitool",
        "diff.tool",
        "diff.guitool",
        "web.browser",
        "help.browser",
        "man.viewer",
        // Its hooks go into every new repository.
        "init.templatedir",
        "lfs.standalonetransferagent",
        "uploadpack.packobjectshook",
        "core.fsmonitor",
        "core.sshcommand",
        "core.pager",
        "core.editor",
        "core.hookspath",
        "core.askpass",
        "core.gitproxy",
        "core.worktree",
        "core.attributesfile",
        "core.alternaterefscommand",
        "credential.helper",
        "diff.external",
        "extensions.worktreeconfig",
        "gc.recentobjectshook",
        "extensions.partialclone",
        "log.showsignature",
        "sequence.editor",
    ];
    if EXACT.contains(&key) {
        return true;
    }
    let prefixes = [
        "include.", "includeif.", "gpg.", "alias.", "uploadpack.", "http.proxy", "ssh.", "protocol.",
        // Hooks in the settings (git 2.54 and later) run whatever `core.hooksPath` says.
        "hook.", "pager.", "sendemail.", "browser.", "guitool.", "instaweb.", "lfs.extension.", "lfs.customtransfer.",
    ];
    if prefixes.iter().any(|p| key.starts_with(p)) {
        return true;
    }
    let last = key.rsplit('.').next().unwrap_or("");
    (key.starts_with("diff.") && matches!(last, "command" | "textconv"))
        || (key.starts_with("merge.") && last == "driver")
        || (key.starts_with("credential.") && last == "helper")
        || (key.starts_with("remote.") && matches!(last, "receivepack" | "uploadpack" | "proxy" | "vcs" | "promisor" | "lfsstandalonetransferagent"))
        || (key.starts_with("lfs.") && last == "standalonetransferagent")
        || (key.starts_with("trailer.") && matches!(last, "command" | "cmd"))
        || (key.starts_with("tar.") && last == "command")
        || (key.starts_with("submodule.") && last == "update" && value.trim_start().starts_with('!'))
        || matches!(key, "interactive.difffilter" | "imap.tunnel")
        || ((key.starts_with("difftool.") || key.starts_with("mergetool.") || key.starts_with("man.")) && matches!(last, "cmd" | "path"))
}

/// `None`: there is no such file. Git reads it whatever its bytes are, so one that cannot be read is a problem.
fn git_text(file: &Path) -> Result<Option<String>, String> {
    match std::fs::read(file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("has a {} that cannot be read ({error})", file.file_name().unwrap_or_default().to_string_lossy())),
    }
}

/// Dangerous keys of one config file, with their values. Git itself reads the file, since a reader of our own misses what
/// Git accepts. What Git cannot read is a problem, and only a file that is not there has no keys. Git finds keys that are
/// not valid text too: those bytes are replaced here, which makes no key or value a harmless one.
fn config_findings(file: &Path) -> Result<Vec<(String, String)>, String> {
    let entries = config_entries(file)?.into_iter().map(|(key, value)| (key.to_ascii_lowercase(), value));
    Ok(entries.filter(|(key, value)| dangerous_key(key, value)).collect())
}

/// Every key of one config file with its value. Git writes them in lower case, but for the name in the middle.
pub(crate) fn config_entries(file: &Path) -> Result<Vec<(String, String)>, String> {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let unread = |why: &str| format!("has a {name} that cannot be read ({})", why.trim());
    match std::fs::metadata(file) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err(unread("not a file")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(unread(&error.to_string())),
    }
    let file = std::path::absolute(file).map_err(|error| unread(&error.to_string()))?;
    // git-contain: exempt (config --file reads one file: no repository, no filter, no include)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    harden(&mut cmd, false);
    // From the root folder, so that Git does not look at a repository around it.
    cmd.current_dir("/").arg("config").arg("--file").arg(&file).args(["--no-includes", "--null", "--list"]);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|error| unread(&error.to_string()))?;
    if !output.status.success() {
        return Err(unread(&String::from_utf8_lossy(&output.stderr)));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let entries = text.split_terminator('\0').map(|entry| {
        // A key without a value has no line break.
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        (key.to_string(), value.to_string())
    });
    Ok(entries.collect())
}

/// The git directory of a nested repository at `dir`: `.git` itself, or the target of a gitfile.
/// `Ok(None)` only when there is no `.git` at all. A symlinked `.git`, a `.git` that is neither a
/// directory nor a valid gitfile, and a gitfile whose target is a symlink or not a directory are all
/// refused (as `nestedGitDir` in host/safe-git.ts does): git follows a symlink, the checks must not
/// silently skip it.
fn nested_git_dir(dir: &Path) -> Result<Option<PathBuf>, String> {
    let dot_git = dir.join(".git");
    let meta = match std::fs::symlink_metadata(&dot_git) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("has a .git that cannot be inspected ({e})")),
    };
    if meta.file_type().is_symlink() {
        return Err("has a symbolic link as its .git".into());
    }
    if meta.is_dir() {
        return Ok(Some(dot_git));
    }
    if !meta.is_file() {
        return Err("has a .git that is not a directory or a gitfile".into());
    }
    let target = folder_in(&dot_git, "gitdir: ", dir).ok().flatten().ok_or("has a .git file that is not a valid gitfile")?;
    match std::fs::symlink_metadata(&target) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => Ok(Some(target)),
        _ => Err("has a gitfile that does not point at a real directory".into()),
    }
}

/// Git itself writes `core.worktree` into the config of every submodule. That one is fine: `path` in `root` is a real
/// folder, its git folder is `modules/<name>` in the one of `root`, and `value`, seen from there, is `path` again.
/// `own` is the git folder of `root`.
fn is_own_worktree(root: &Path, path: &str, name: &str, git_dir: &Path, value: &str, own: Option<&Path>) -> bool {
    if value.is_empty() || name.is_empty() {
        return false;
    }
    let real = |path: &Path| std::fs::canonicalize(path).ok();
    let (Some(top), Some(dir), Some(at)) = (real(root), real(&root.join(path)), real(git_dir)) else { return false };
    let Some(modules) = own.and_then(real).map(|own| own.join("modules")) else { return false };
    // A `.git` folder of its own is not in `modules` either.
    dir == top.join(path)
        && at == modules.join(name)
        && at.starts_with(&modules)
        && real(&at.join(value)) == Some(dir)
}

fn own_git_dir(root: &Path) -> Option<PathBuf> {
    // git-contain: exempt (rev-parse only names a folder)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    harden(&mut cmd, false);
    cmd.arg("-C").arg(root).args(["rev-parse", "--absolute-git-dir"]);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().ok().filter(|output| output.status.success())?;
    Some(PathBuf::from(String::from_utf8(output.stdout).ok()?.trim_end_matches(['\r', '\n'])))
}

/// Why the repository at `path` in `root` (a gitlink, declared as the submodule `name`) is unsafe to run git over, if it is.
/// `own` keeps the git folder of `root` between calls.
fn nested_repo_problem(root: &Path, path: &str, name: &str, own: &OnceCell<Option<PathBuf>>) -> Option<String> {
    let dir = &root.join(path);
    let git_dir = match nested_git_dir(dir) {
        Ok(Some(git_dir)) => git_dir,
        Ok(None) => return None,
        Err(why) => return Some(why),
    };
    let mut files = vec![git_dir.join("config"), git_dir.join("config.worktree")];
    let common = match git_text(&git_dir.join("commondir")) {
        Ok(common) => common,
        Err(why) => return Some(why),
    };
    if let Some(common) = common {
        let common = Path::new(common.trim_end_matches(['\r', '\n']));
        let common = if common.is_absolute() { common.to_path_buf() } else { git_dir.join(common) };
        files.push(common.join("config"));
    }
    for file in files {
        let entries = match config_entries(&file) {
            Ok(entries) => entries,
            Err(why) => return Some(why),
        };
        // Nobody can be asked about these alone, so what Git documents and is only unusual passes.
        let refused = |key: &str, value: &str| {
            use crate::git_keys::{class, Class};
            dangerous_key(key, value) || matches!(class(key, value), Class::Include | Class::Program | Class::Lfs | Class::Unknown)
        };
        let found: Vec<_> = entries.into_iter().map(|(key, value)| (key.to_ascii_lowercase(), value)).filter(|(key, value)| refused(key, value)).collect();
        let fine = |key: &str, value: &str| {
            key == "core.worktree"
                && file == git_dir.join("config")
                && is_own_worktree(root, path, name, &git_dir, value, own.get_or_init(|| own_git_dir(root)).as_deref())
        };
        if let Some((key, _)) = found.iter().find(|(key, value)| !fine(key, value)) {
            return Some(format!("sets {key}"));
        }
    }
    None
}

/// Paths of gitlink (mode 160000) entries in the index of `root`.
pub(crate) fn gitlinks(root: &Path) -> Vec<String> {
    // git-contain: exempt (ls-files -s reads the index only: no filter, no worktree file)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    harden(&mut cmd, false);
    cmd.arg("-C")
        .arg(root)
        .args(["ls-files", "-s", "-z"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    crate::disclaim::apply(&mut cmd);
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter_map(|entry| {
            let (meta, path) = entry.split_once('\t')?;
            meta.starts_with("160000 ").then(|| path.to_string())
        })
        .collect()
}

/// Submodules declared by the committed `.gitmodules`: path and name.
fn declared_submodules(root: &Path) -> Vec<(String, String)> {
    // git-contain: exempt (config --blob reads one committed blob)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    harden(&mut cmd, false);
    cmd.arg("-C")
        .arg(root)
        .args(["config", "--blob", "HEAD:.gitmodules", "--get-regexp", r"^submodule\..*\.path$"]);
    crate::disclaim::apply(&mut cmd);
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            // The name may hold spaces.
            let (key, path) = line.split_once(".path ")?;
            Some((path.trim().to_string(), key.strip_prefix("submodule.")?.to_string()))
        })
        .collect()
}

/// Refuses a worktree-touching command when any gitlinked nested repository is undeclared or sets a key
/// that runs a program. One `ls-files` per call; a project with no gitlinks costs nothing more.
pub(crate) fn vet_gitlinks(root: &Path) -> Result<(), String> {
    let links = gitlinks(root);
    if links.is_empty() {
        return Ok(());
    }
    let declared = declared_submodules(root);
    let own = OnceCell::new();
    for path in links {
        let dir = root.join(&path);
        if std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(format!("Refusing to run git: gitlink '{path}' is a symbolic link."));
        }
        match nested_git_dir(&dir) {
            Ok(None) => continue, // not checked out: nothing to run
            Ok(Some(_)) => {}
            Err(why) => return Err(format!("Refusing to run git: the repository in '{path}' {why}.")),
        }
        let Some((_, name)) = declared.iter().find(|(declared, _)| *declared == path) else {
            return Err(format!(
                "Refusing to run git: '{path}' is a nested repository that is not a declared submodule. Remove it from the index first."
            ));
        };
        if let Some(problem) = nested_repo_problem(root, &path, name, &own) {
            return Err(format!("Refusing to run git: the repository in '{path}' {problem}."));
        }
    }
    Ok(())
}

/// For a program that starts its own git (`gh`) in a project, which only looks there: what `harden` gives, by environment, and
/// all that a look of the app gets (`for_a_look`).
/// `root` is that project: what its repository names is not run until the person allowed it.
pub(crate) fn harden_env(cmd: &mut Command, root: &Path) -> Result<(), String> {
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_NAMESPACE"] {
        cmd.env_remove(name);
    }
    let mut pairs: Vec<(&str, &str)> = SETTINGS.to_vec();
    pairs.push(("core.hooksPath", null_device()));
    cmd.env("GIT_CONFIG_COUNT", pairs.len().to_string());
    for (index, (key, value)) in pairs.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{index}"), key);
        cmd.env(format!("GIT_CONFIG_VALUE_{index}"), value);
    }
    // Always: which of its commands `gh` starts is not known here.
    cmd.env("GIT_NO_LAZY_FETCH", "1");
    let open = crate::git_settings::Open::at(root, context().map(|ctx| ctx.app_data).as_deref(), false);
    let path = crate::phone_sandbox::env_os_of(cmd, "PATH");
    let missing = crate::git_settings::may_fetch_missing(root, &open, true).map(|_| false);
    crate::git_settings::refuse_old_git(root, missing, &open, path.as_deref())?;
    let blank = open.blank(path.as_deref())?;
    if !open.is_empty() {
        for_a_look(cmd, &blank);
        add_settings(cmd, [NO_REFRESH.map(String::from).into()].iter());
    }
    Ok(())
}

/// What every git gets that looks at a repository with something in it that is not allowed.
fn for_a_look(cmd: &mut Command, blank: &[(String, String)]) {
    // Hooks are off for what reads (`runs_hooks`), but not for a list of worktrees or stashes.
    let hooks = ("core.hooksPath".to_string(), null_device().to_string());
    add_settings(cmd, blank.iter().chain([&hooks]));
    // A look must not write into the index what it saw without the filters.
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
}

// ---- Containment (round 11, P1 and P4).

/// What the desktop knows about phone exposure.
#[derive(Clone, Debug)]
pub(crate) struct Ctx {
    pub app_data: PathBuf,
    /// Phone pairing is built in and switched on.
    pub pairing: bool,
}

static CONTEXT: RwLock<Option<Ctx>> = RwLock::new(None);

#[cfg(test)]
thread_local! {
    /// For tests of functions that find it themselves.
    pub(crate) static TEST_CONTEXT: std::cell::RefCell<Option<Ctx>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn context() -> Option<Ctx> {
    #[cfg(test)]
    if let Some(ctx) = TEST_CONTEXT.with_borrow(Clone::clone) {
        return Some(ctx);
    }
    CONTEXT.read().ok().and_then(|guard| guard.clone())
}

/// Called once at startup (before any window) with the app's data folder and whether pairing is on.
pub(crate) fn configure(app_data: Option<PathBuf>, pairing: bool) {
    if let (Some(app_data), Ok(mut guard)) = (app_data, CONTEXT.write()) {
        *guard = Some(Ctx { app_data, pairing });
    }
}

pub(crate) fn set_pairing(pairing: bool) {
    if let Ok(mut guard) = CONTEXT.write() {
        if let Some(ctx) = guard.as_mut() {
            ctx.pairing = pairing;
        }
    }
}

/// Subcommands that only read or write the worktree and the index, need no owner credential, and so run
/// contained. (`checkout` and `switch` only in their file form: a branch switch can write config.
/// `merge` only as the integration half of a split pull: `merge --ff-only FETCH_HEAD`, or
/// `merge --no-edit --ff FETCH_HEAD` for sync; see `is_contained_merge`.)
const CONTAINED_SUBCOMMANDS: [&str; 21] = [
    "status", "diff", "add", "stash", "ls-files", "restore", "reset", "clean", "rm", "mv", "apply",
    "update-index", "diff-files", "diff-index", "checkout-index", "checkout",
    // With a path they run the clean or the smudge filter.
    "hash-object", "cat-file",
    // The checkpoints around every turn. A link that a phone turn left in `refs` or `logs` would lead them outside.
    // (`commit-tree` only unsigned: a key is out of reach in the sandbox; see `is_contained`.)
    "update-ref", "read-tree", "write-tree",
];

pub(crate) fn is_contained(args: &[&str]) -> bool {
    let Some(sub) = subcommand(args) else { return false };
    let after = args.iter().position(|a| *a == sub).map(|i| &args[i + 1..]).unwrap_or(&[]);
    if sub == "checkout" || sub == "switch" {
        // Not with an upstream, which goes into `.git/config`: named, or taken from a start point.
        let names = after.iter().filter(|a| !a.starts_with('-')).count();
        let new = after.iter().any(|a| ["-b", "-B", "-c", "-C"].contains(a));
        return after.contains(&"--") || !(after.iter().any(|a| *a == "-t" || a.starts_with("--track")) || (new && names > 1));
    }
    if sub == "symbolic-ref" {
        // Only the form that sets one.
        return after.len() > 1 && after.last().is_some_and(|a| a.starts_with("refs/"));
    }
    if sub == "branch" {
        // The two forms that the app uses and that leave `.git/config` alone.
        return matches!(after, ["-f" | "--no-track", _, _] | ["-f", "--", _, _]);
    }
    if sub == "commit" {
        // Whether the settings ask for a signature is seen in `contain_inner`.
        return !after.iter().any(|a| a.starts_with("-S") || a.starts_with("--gpg-sign"));
    }
    if sub == "merge" {
        return is_contained_merge(args);
    }
    if sub == "commit-tree" {
        return !args.iter().any(|a| a.starts_with("-S") || a.starts_with("--gpg-sign"));
    }
    CONTAINED_SUBCOMMANDS.contains(&sub)
}

/// The integration step of a split pull (round 12, R11-F1): exactly `merge --ff-only FETCH_HEAD` or
/// `merge --no-edit --ff FETCH_HEAD`, after the owner's `fetch`. A merge writes the index, refs, logs,
/// `ORIG_HEAD`, `MERGE_*`, `AUTO_MERGE` and the worktree, all inside the git profile's write set, and
/// never `.git/config`. Any other merge form stays as it was (uncontained, vetted).
pub(crate) fn is_contained_merge(args: &[&str]) -> bool {
    let Some(at) = args.iter().position(|a| *a == "merge") else { return false };
    let after = &args[at + 1..];
    after == ["--ff-only", "FETCH_HEAD"] || after == ["--no-edit", "--ff", "FETCH_HEAD"]
}

/// Is `root` in a project a phone turn can have written (so a pull must be split)?
pub(crate) fn phone_exposed_here(root: &Path) -> bool {
    let ctx = context();
    let Some(ctx) = ctx else { return false };
    let Ok(real) = std::fs::canonicalize(root) else { return false };
    exposed(&ctx, &top_of(root).unwrap_or(real))
}

/// Could a phone turn have written in `top`, or in the git folder that a worktree in `top` shares with its project?
fn exposed(ctx: &Ctx, top: &Path) -> bool {
    let by = |place: &Path| crate::phone_sandbox::phone_exposed(&ctx.app_data, place, ctx.pairing);
    crate::phone_places::marked(top) || by(top) || git_dirs_of(top).is_some_and(|(git, common)| by(&git) || by(&common))
}

/// A copy of `cmd` (a `Command` cannot be cloned) with another program and leading args. Stdio is not
/// copied: set it after `contain`.
fn rebuild(cmd: &Command, program: Option<&Path>, prefix: &[&str], extra_config: Option<(&str, &str)>) -> Command {
    let mut out = Command::new(program.map_or(cmd.get_program(), Path::as_os_str));
    out.args(prefix).args(cmd.get_args());
    if let Some(dir) = cmd.get_current_dir() {
        out.current_dir(dir);
    }
    for (key, value) in cmd.get_envs() {
        match value {
            Some(value) => out.env(key, value),
            None => out.env_remove(key),
        };
    }
    if let Some((key, value)) = extra_config {
        let n = crate::phone_sandbox::env_os_of(cmd, "GIT_CONFIG_COUNT")
            .and_then(|v| v.to_str().and_then(|v| v.parse::<usize>().ok()))
            .unwrap_or(0);
        out.env(format!("GIT_CONFIG_KEY_{n}"), key)
            .env(format!("GIT_CONFIG_VALUE_{n}"), value)
            .env("GIT_CONFIG_COUNT", (n + 1).to_string());
    }
    out
}

/// The folder git will run in: the last `-C` (relative ones compose), else the command's directory.
fn repo_root(cmd: &Command, args: &[&str]) -> Option<PathBuf> {
    let mut base = cmd.get_current_dir().map(Path::to_path_buf).or_else(|| std::env::current_dir().ok());
    let mut seen_c = false;
    let mut iter = args.iter().copied();
    while let Some(arg) = iter.next() {
        if arg == "-c" {
            iter.next();
        } else if arg == "-C" {
            let dir = iter.next()?;
            base = Some(base.map_or_else(|| PathBuf::from(dir), |b| b.join(dir)));
            seen_c = true;
        } else if !arg.starts_with('-') {
            break;
        }
    }
    if !seen_c && cmd.get_current_dir().is_none() {
        return None;
    }
    base
}

/// The repository's top folder: the nearest ancestor with a `.git` entry.
pub(crate) fn top_of(root: &Path) -> Option<PathBuf> {
    let root = std::fs::canonicalize(root).ok()?;
    root.ancestors()
        .find(|a| std::fs::symlink_metadata(a.join(".git")).is_ok())
        .map(Path::to_path_buf)
}

/// The folder that `file` names, a `.git` file or a `commondir`, seen from `from`. `None` only when there is no such file.
/// Git reads the bytes up to the first NUL and takes them as they are, so anything that it does not write itself (another
/// `prefix`, a second space, a control character, bytes that are no text) could lead Git to another folder than the one
/// that is looked at here.
pub(crate) fn folder_in(file: &Path, prefix: &str, from: &Path) -> Result<Option<PathBuf>, String> {
    let odd = |why: &str| format!("{} {why}", file.display());
    match std::fs::symlink_metadata(file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(odd(&format!("cannot be read ({error})"))),
        // A pipe would never end.
        Ok(_) if !std::fs::metadata(file).is_ok_and(|meta| meta.is_file() && meta.len() < 64 * 1024) => return Err(odd("is not a file that Git writes")),
        Ok(_) => {}
    }
    let bytes = std::fs::read(file).map_err(|error| odd(&format!("cannot be read ({error})")))?;
    let text = std::str::from_utf8(&bytes).ok().and_then(|text| text.strip_prefix(prefix)).map(|text| text.trim_end_matches(['\r', '\n']));
    match text {
        Some(text) if !text.is_empty() && !text.starts_with(char::is_whitespace) && !text.chars().any(char::is_control) => Ok(Some(from.join(text))),
        _ => Err(odd("is not written as Git writes it")),
    }
}

/// Links in what Git writes to in a git folder, as `(name in it, where it leads)`. Git follows them, so a commit can write
/// outside the project. Of the insides of `objects` only `info` and `pack` are looked at: Git puts new files there under new names.
/// An error for a pipe among them.
pub(crate) fn links_in(git: &Path, common: &Path) -> Result<Vec<(String, String)>, String> {
    const INSIDE: [&str; 14] = [
        "logs", "refs", "info", "hooks", "objects", "worktrees", "modules", "reftable", "rebase-merge", "rebase-apply", "sequencer", "lfs", "bisect", "fsmonitor--daemon",
    ];
    let mut out = Vec::new();
    let mut left = vec![(common.to_path_buf(), String::new(), 0)];
    if git != common && !git.starts_with(common) {
        left.push((git.to_path_buf(), String::new(), 0));
    }
    while let Some((dir, name, depth)) = left.pop() {
        let unread = |error: std::io::Error| format!("The folder {} could not be listed ({error}).", dir.display());
        for entry in std::fs::read_dir(&dir).map_err(unread)? {
            let entry = entry.map_err(unread)?;
            let last = entry.file_name().to_string_lossy().into_owned();
            let at = if name.is_empty() { last.clone() } else { format!("{name}/{last}") };
            let kind = entry.file_type().map_err(unread)?;
            // Git would wait for ever at it, also behind a link. A socket is of its file system monitor, and does not stop it.
            #[cfg(unix)]
            if !kind.is_dir() && !kind.is_file() && std::fs::metadata(entry.path()).is_ok_and(|meta| std::os::unix::fs::FileTypeExt::is_fifo(&meta.file_type())) {
                return Err(format!("{} is a pipe, not a file.", entry.path().display()));
            }
            if kind.is_symlink() {
                // A hook is shown with its text.
                if name != "hooks" {
                    let to = std::fs::read_link(entry.path()).map_err(unread)?;
                    let end = std::fs::canonicalize(entry.path()).ok().filter(|end| *end != to);
                    out.push((at, end.map_or_else(|| to.display().to_string(), |end| format!("{} ({})", to.display(), end.display()))));
                }
                continue;
            }
            let git_dir = depth == 0 || name == "worktrees" || name.ends_with("/worktrees") || name == "modules" || name.ends_with("/modules");
            let store = name == "objects" || name.ends_with("/objects");
            if kind.is_dir() && !(store && !matches!(last.as_str(), "info" | "pack")) && (!git_dir || depth > 0 || INSIDE.contains(&last.as_str())) {
                left.push((entry.path(), at, depth + 1));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// `(git dir, common dir)` of the repository at `top`: `.git`, or a linked worktree's gitfile target.
pub(crate) fn git_dirs_of(top: &Path) -> Option<(PathBuf, PathBuf)> {
    let git = nested_git_dir(top).ok()??;
    let git = std::fs::canonicalize(git).ok()?;
    let common = match folder_in(&git.join("commondir"), "", &git).ok()? {
        Some(common) => std::fs::canonicalize(common).ok()?,
        None => git.clone(),
    };
    Some((git, common))
}

/// A hook that git-lfs installed, byte for byte: every text that it has written or takes for its own (`lfs/hook.go`).
pub(crate) fn stock_hook(name: &str, text: &str) -> bool {
    if !matches!(name, "pre-push" | "post-checkout" | "post-commit" | "post-merge") {
        return false;
    }
    const START: &str = "#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { ";
    const NOT_FOUND: &str = "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting ";
    let run = format!("git lfs {name} \"$@\"");
    let place = format!("the '{name}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks').");
    let echo = |said: String, code: u8| format!("{START}echo >&2 \"\\n{said}\\n\"; exit {code}; }}\n{run}");
    let known = [
        format!("{START}printf >&2 \"\\n%s\\n\\n\" \"{NOT_FOUND}{place}\"; exit 2; }}\n{run}"),
        echo(format!("{NOT_FOUND}{place}"), 2),
        echo(format!("{NOT_FOUND}'.git/hooks/{name}'."), 2),
        echo(format!("{NOT_FOUND}.git/hooks/{name}."), 2),
    ];
    let older = "This repository has been set up with Git LFS but Git LFS is not installed.";
    let text = text.strip_suffix('\n').unwrap_or(text);
    known.iter().any(|known| known == text)
        || (name == "pre-push" && [format!("#!/bin/sh\n{run}"), echo(older.into(), 0), echo(older.into(), 2)].iter().any(|known| known == text))
}

/// Would a hook run from `top` be code a phone turn could have written? True unless the hooks folder is
/// outside the project (`core.hooksPath` elsewhere) or is the repository's own `.git/hooks`, which a
/// phone turn cannot write, holding only samples and git-lfs's hooks (a hook there can still run
/// `.husky`, `.pre-commit-config.yaml`, `lefthook.yml` or a worktree script).
/// `like` is the command about to run: its environment (such as `GIT_CONFIG_GLOBAL`) decides which
/// configuration git reads, so the hooks folder is read the same way.
pub(crate) fn hooks_skipped(top: &Path, like: Option<&Command>) -> bool {
    let configured = setting(top, like, &["core.hooksPath"]);
    let Some((_, common)) = git_dirs_of(top) else { return true };
    let dir = match configured {
        Some(path) => {
            let path = hooks_folder(top, &path);
            return match std::fs::canonicalize(&path) {
                Ok(real) => real.starts_with(top),
                Err(_) => path.starts_with(top) || path.components().any(|c| c == std::path::Component::ParentDir),
            };
        }
        None => common.join("hooks"),
    };
    // Git runs a hook by its name, also from a folder that does not show its list.
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
    };
    for entry in entries {
        let Ok(entry) = entry else { return true };
        let name = entry.file_name();
        if name.to_string_lossy().ends_with(".sample") {
            continue;
        }
        let stock = std::fs::read_to_string(entry.path()).is_ok_and(|t| stock_hook(&name.to_string_lossy(), &t));
        if !stock {
            return true;
        }
    }
    false
}

fn hooks_folder(top: &Path, path: &str) -> PathBuf {
    let path = match path.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME").map(|h| PathBuf::from(h).join(rest)).unwrap_or_else(|| PathBuf::from(path)),
        None => PathBuf::from(path),
    };
    if path.is_absolute() { path } else { top.join(path) }
}

/// What the settings that `like` would see say for a key. `None` when it is not set.
fn setting(top: &Path, like: Option<&Command>, key: &[&str]) -> Option<String> {
    // git-contain: exempt (reads configuration only; runs no filter, hook or worktree code)
    let mut read = Command::new("git");
    harden(&mut read, true);
    for (key, value) in like.map(|c| c.get_envs()).into_iter().flatten() {
        match value {
            Some(value) => read.env(key, value),
            None => read.env_remove(key),
        };
    }
    read.arg("-C").arg(top).args(["config", "--get"]).args(key).env("GIT_TERMINAL_PROMPT", "0");
    // The command's PATH can pick an owner-installed git wrapper: like the command itself, it runs as its
    // own TCC-responsible process, never as the app.
    crate::disclaim::apply(&mut read);
    read.output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|v| !v.is_empty())
}

/// The files that the person's own settings are in, and those that they name for Git to read: other settings, and the lists
/// of ignored files and of attributes. What the project's settings name is not among them.
fn files_of_the_person(top: &Path, like: &Command, home: &Path) -> Vec<PathBuf> {
    // git-contain: exempt (reads configuration only; runs no filter, hook or worktree code)
    let mut read = Command::new("git");
    harden(&mut read, true);
    for (key, value) in like.get_envs() {
        match value {
            Some(value) => read.env(key, value),
            None => read.env_remove(key),
        };
    }
    read.arg("-C").arg(top).args(["config", "--list", "--includes", "--show-scope", "--show-origin", "-z"]).env("GIT_TERMINAL_PROMPT", "0");
    crate::disclaim::apply(&mut read);
    let Some(out) = read.output().ok().filter(|out| out.status.success()) else { return Vec::new() };
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let fields: Vec<&str> = text.split('\0').collect();
    let mut files = std::collections::BTreeSet::new();
    for entry in fields.chunks_exact(3) {
        let [scope, origin, setting] = entry else { continue };
        let Some(from) = origin.strip_prefix("file:").filter(|_| ["global", "system"].contains(scope)).map(PathBuf::from) else { continue };
        let (key, value) = setting.split_once('\n').unwrap_or((setting, ""));
        let names = key == "core.excludesfile" || key == "core.attributesfile" || key == "include.path" || (key.starts_with("includeif.") && key.ends_with(".path"));
        if names && !value.is_empty() {
            files.insert(match value.strip_prefix("~/") {
                Some(rest) => home.join(rest),
                None => from.parent().unwrap_or(Path::new("/")).join(value),
            });
        }
        files.insert(from);
    }
    // Where Git looks when no setting names one.
    let config = like.get_envs().find(|(key, _)| *key == "XDG_CONFIG_HOME").map(|(_, value)| value.map(PathBuf::from)).unwrap_or_else(|| std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from));
    let config = config.filter(|dir| dir.is_absolute()).unwrap_or_else(|| home.join(".config"));
    files.extend(["ignore", "attributes", "config"].map(|name| config.join("git").join(name)));
    // The rules go by the real place; a link on the way has to be seen, too.
    files.into_iter().filter(|file| file.is_absolute() && file.is_file()).flat_map(|file| [std::fs::canonicalize(&file).ok(), Some(file)]).flatten().collect()
}

/// Git passes over a list of ignored files that it may not read, and only warns: `add` would take what the person leaves out. So
/// a list that the sandbox does not open is an error before anything happens. `open`: what it opens outside the project.
fn lists_can_be_read(top: &Path, like: &Command, open: &[PathBuf]) -> Result<(), String> {
    for key in ["core.excludesFile", "core.attributesFile"] {
        let Some(named) = setting(top, Some(like), &["--type=path", key]) else { continue };
        let file = top.join(&named);
        if std::fs::symlink_metadata(&file).is_err() {
            continue;
        }
        let real = std::fs::canonicalize(&file).ok();
        if !real.as_ref().is_some_and(|real| real.starts_with(top) || open.contains(real)) {
            return Err(format!("{key} in the settings of this project names {named}, which lies outside it, and Ante does not open that file in a project that a phone session has used. Files that you leave out of Git could get in, so nothing was done. Set it with `git config --global` instead, or use Git in a terminal."));
        }
    }
    Ok(())
}

/// Whether git-lfs is set up here.
fn has_lfs(top: &Path) -> bool {
    ["filter.lfs.process", "filter.lfs.smudge", "filter.lfs.clean"].iter().any(|key| setting(top, None, &[key]).is_some())
}

const ATTRIBUTES: &str = ":(top,glob)**/.gitattributes";

/// Whether something in this commit goes through git-lfs.
fn names_lfs(root: &Path, commit: &str) -> bool {
    let own = git_dirs_of(root).and_then(|(_, common)| std::fs::read_to_string(common.join("info/attributes")).ok());
    own.is_some_and(|text| text.contains("filter=lfs"))
        || crate::fs::git_output(root, &["grep", "-l", "-a", "-e", "filter=lfs", commit, "--", ATTRIBUTES]).is_some_and(|found| !found.is_empty())
}

/// Whether a push would send commits with files of git-lfs: by what is there now, and by what was there on the way.
fn sends_lfs(top: &Path, args: &[&str]) -> bool {
    if !has_lfs(top) {
        return false;
    }
    let after = args.iter().position(|arg| *arg == "push").map_or(&[][..], |at| &args[at + 1..]);
    let mut sent: Vec<&str> = after.iter().filter(|arg| !arg.starts_with('-')).skip(1).map(|spec| spec.trim_start_matches('+').split(':').next().unwrap_or_default()).filter(|from| !from.is_empty()).collect();
    if sent.is_empty() {
        sent.push("HEAD");
    }
    let mut log = vec!["log", "--format=%H", "-n", "1", "--no-ext-diff", "--no-textconv", "-G", "filter=lfs"];
    let bare = !after.iter().any(|arg| !arg.starts_with('-'));
    if after.iter().any(|arg| ["--all", "--mirror", "--branches"].contains(arg)) || (bare && setting(top, None, &["push.default"]).as_deref() == Some("matching")) {
        log.push("--branches");
    }
    log.extend(&sent);
    log.extend(["--not", "--remotes", "--", ATTRIBUTES]);
    sent.iter().any(|commit| names_lfs(top, commit)) || crate::fs::git_output(top, &log).is_some_and(|found| !found.is_empty())
}

/// git-lfs takes its server from `.lfsconfig`, which a phone turn can write: the files would go there, and not to where the
/// others look for them. In a commit the person can see it.
fn lfs_goes_where_the_commit_says(top: &Path) -> Result<(), String> {
    if !has_lfs(top) {
        return Ok(());
    }
    let kept = |name: &str| crate::fs::git_output(top, &["cat-file", "blob", name]);
    let committed = kept("HEAD:.lfsconfig");
    let file = top.join(".lfsconfig");
    let now = match std::fs::symlink_metadata(&file) {
        // It looks in the index when there is no file.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => kept(":.lfsconfig"),
        Ok(meta) if meta.is_file() => Some(std::fs::read(&file).map_err(|error| format!("{} could not be read ({error}).", file.display()))?),
        _ => return Err(format!("{} is not a file, so nothing was sent or fetched.", file.display())),
    };
    if now != committed {
        return Err("The file .lfsconfig is not as it was committed. It says to which server Git LFS sends files, and a phone session has used this project, so nothing was sent or fetched. Look at it, then commit it or put it back.".into());
    }
    Ok(())
}

/// For a branch, a commit or what was fetched, before its files are written in a project that a phone turn has used: gets those
/// that git-lfs keeps on a server. The step that writes the files has no network, and Git would stop halfway.
pub(crate) fn lfs_ready(root: &Path, commit: &str) -> Result<(), String> {
    if !phone_exposed_here(root) {
        return Ok(());
    }
    let Some(top) = top_of(root) else { return Ok(()) };
    if !has_lfs(&top) || !names_lfs(&top, commit) {
        return Ok(());
    }
    let says = |args: &[&str]| crate::fs::git_output(&top, args).map(|out| String::from_utf8_lossy(&out).trim().to_string()).unwrap_or_default();
    let id = says(&["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{commit}^{{commit}}")]);
    if id.is_empty() {
        return Ok(());
    }
    // The notes in the commit name the files. A text that only looks like one leads to a download too many.
    let wanted = says(&["grep", "-h", "-a", "-E", "-e", "^oid sha256:[0-9a-f]{64}$", &id]);
    let store = git_dirs_of(&top).filter(|_| setting(&top, None, &["lfs.storage"]).is_none()).map(|(_, common)| common.join("lfs/objects"));
    let here = |line: &str| {
        let oid = line.trim().trim_start_matches("oid sha256:");
        oid.len() == 64 && oid.is_ascii() && store.as_ref().is_some_and(|store| store.join(&oid[..2]).join(&oid[2..4]).join(oid).is_file())
    };
    if wanted.lines().all(here) {
        return Ok(());
    }
    let remote = setting(&top, None, &["remote.lfsdefault"]).or_else(|| crate::fs::git_remote_name(&top))
        .ok_or("Some files are kept by Git LFS and are not on this Mac, and this project has no remote to get them from. Nothing was changed.")?;
    crate::fs::git_checked(&top, &["lfs", "fetch", &remote, &id])
        .map_err(|why| format!("Some files are kept by Git LFS and could not be downloaded, so nothing was changed. {why}"))
}

/// Is a commit in `root` to be signed, in a project that a phone turn may have changed? An error when Ante cannot do that.
pub(crate) fn signs_apart(root: &Path) -> Result<bool, String> {
    if !phone_exposed_here(root) {
        return Ok(false);
    }
    let Some(top) = top_of(root) else { return Ok(false) };
    if setting(&top, None, &["--type=bool", "commit.gpgSign"]).as_deref() != Some("true") {
        return Ok(false);
    }
    within_reach(root, Reach::Key)?;
    // Before the commit is made: the signing step asks the same, and so does the step that would take the commit back.
    if let Some(ctx) = context() {
        vet_place(&top, &crate::phone_places::Places::of(&ctx), false)?;
    }
    crate::git_sign::key(|key| setting(&top, None, key), std::env::var_os("SSH_AUTH_SOCK").map(PathBuf::from)).map(|_| true)
}

/// Would this commit be signed? The key is out of reach in the sandbox.
fn signs(top: &Path, cmd: &Command, args: &[&str]) -> bool {
    subcommand(args) == Some("commit") && !args.contains(&"--no-gpg-sign") && setting(top, Some(cmd), &["--type=bool", "commit.gpgSign"]).is_some_and(|v| v != "false")
}

fn git_temp() -> Result<PathBuf, String> {
    static TEMP: Mutex<Option<PathBuf>> = Mutex::new(None);
    let mut guard = TEMP.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = guard.as_ref().filter(|d| d.is_dir()) {
        return Ok(dir.clone());
    }
    let dir = crate::phone_sandbox::make_temp_dir().map_err(|e| format!("no private temp folder for git ({e})"))?;
    *guard = Some(dir.clone());
    Ok(dir)
}

fn resolve_program(cmd: &Command) -> Option<PathBuf> {
    let program = Path::new(cmd.get_program());
    if program.is_absolute() {
        return Some(program.to_path_buf());
    }
    let path = crate::phone_sandbox::env_os_of(cmd, "PATH")?;
    std::env::split_paths(&path).map(|d| d.join(program)).find(|p| p.is_file())
}

/// What one command gets beside the rules for all of them.
#[derive(Default)]
struct Also {
    /// The person's own hooks, to read.
    hooks: Option<PathBuf>,
    key: Option<(Leave, crate::git_sign::Key)>,
    more: Option<crate::phone_sandbox::More>,
    network: Option<Network>,
}

/// A fetch or a push, and the remotes that are folders of this Mac. A fetch only reads there.
struct Network {
    leave: Leave,
    folders: Vec<PathBuf>,
    push: bool,
}

/// The commands that write the settings of the repository or its list of worktrees. `Ok(None)` for all others.
fn more(args: &[&str], top: &Path) -> Result<Option<crate::phone_sandbox::More>, String> {
    use crate::phone_sandbox::More;
    let Some(sub) = subcommand(args) else { return Ok(None) };
    let after = args.iter().position(|a| *a == sub).map(|i| &args[i + 1..]).unwrap_or(&[]);
    if sub == "branch" {
        let writes = after.iter().any(|a| ["-d", "-D", "-m", "-M", "-u", "--track"].contains(a) || a.starts_with("--set-upstream-to"));
        return Ok(writes.then_some(More::Settings));
    }
    // The branch that a first push made on the server, where no copy of it is kept here to name.
    if let ("config", ["--local", key, value]) = (sub, after) {
        let ours = key.strip_prefix("branch.").and_then(|rest| rest.strip_suffix(".remote").or(rest.strip_suffix(".merge")));
        return Ok((ours.is_some_and(|branch| !branch.is_empty()) && !value.starts_with('-')).then_some(More::Settings));
    }
    if sub != "worktree" || !matches!(after.first(), Some(&"add" | &"remove")) {
        return Ok(None);
    }
    let named = after.iter().position(|a| *a == "--").and_then(|at| after.get(at + 1)).map(PathBuf::from);
    let Some(tree) = named.filter(|tree| tree.is_absolute()) else { return Err("The folder of the worktree has to be named with its whole path.".into()) };
    if after[0] == "remove" {
        // Its folder may be gone already. The entry is then the one that names it.
        if std::fs::symlink_metadata(&tree).is_err() {
            let place = tree.parent().zip(tree.file_name()).and_then(|(parent, name)| Some(std::fs::canonicalize(parent).ok()?.join(name))).unwrap_or(tree.clone());
            let names = |entry: &Path| std::fs::read_to_string(entry.join("gitdir")).is_ok_and(|named| [&tree, &place].iter().any(|tree| Path::new(named.trim_end()) == tree.join(".git")));
            let entries = git_dirs_of(top).and_then(|own| std::fs::read_dir(own.1.join("worktrees")).ok());
            let entry = entries.into_iter().flatten().flatten().map(|entry| entry.path()).find(|entry| names(entry));
            return Ok(Some(More::OldTree(place, entry.ok_or_else(|| format!("{} is not a worktree of this repository.", tree.display()))?)));
        }
        let tree = std::fs::canonicalize(&tree).map_err(|error| format!("{} could not be read ({error}).", tree.display()))?;
        let entry = git_dirs_of(&tree).filter(|(git, common)| git_dirs_of(top).is_some_and(|own| own.1 == *common) && names_back(&tree, git, common) && git != common);
        let (entry, _) = entry.ok_or_else(|| format!("{} is not a worktree of this repository.", tree.display()))?;
        return Ok(Some(More::OldTree(tree, entry)));
    }
    if !after.contains(&"--no-checkout") {
        return Err("In a project that a phone session has used, a worktree is made without its files first.".into());
    }
    let place = tree.parent().zip(tree.file_name()).and_then(|(parent, name)| Some(std::fs::canonicalize(parent).ok()?.join(name)));
    Ok(Some(More::NewTree(place.ok_or("The folder for the worktree is not there.")?)))
}

/// The forms of these commands that change something, and that no rule has taken before.
fn writes_a_ref(args: &[&str]) -> bool {
    let Some(sub) = subcommand(args) else { return false };
    let after = args.iter().position(|a| *a == sub).map(|i| &args[i + 1..]).unwrap_or(&[]);
    let lists = |a: &&str| ["--list", "-l", "--show-current", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"].iter().any(|flag| a == flag || a.starts_with(&format!("{flag}=")));
    match sub {
        "branch" => {
            let only_flags = after.iter().all(|a| ["-a", "-r", "-v", "-vv", "--all", "--remotes"].contains(a) || a.starts_with("--format=") || a.starts_with("--sort="));
            !only_flags && !after.iter().any(|a| lists(a))
        }
        "symbolic-ref" => after.iter().filter(|a| !a.starts_with('-')).count() > 1 || after.iter().any(|a| *a == "-d" || *a == "--delete"),
        "update-ref" => true,
        _ => false,
    }
}

const REFUSED: &str = "Ante will not run this git command outside the sandbox in a project a phone session has used, and it cannot build the sandbox here. Run it in a terminal, or give the project its own git repository.";

/// The object stores of other repositories that these use, by `objects/info/alternates`, as a clone with `--shared` has it. Only
/// where no phone turn can have written that file.
fn borrowed_stores(dirs: impl Iterator<Item = PathBuf>, places: &crate::phone_places::Places) -> Vec<PathBuf> {
    let (mut found, mut left) = (Vec::new(), dirs.map(|dir| dir.join("objects")).collect::<Vec<_>>());
    while let Some(store) = left.pop().filter(|_| found.len() < 50) {
        let Ok(store) = std::fs::canonicalize(&store) else { continue };
        if places.may_have_written(&store) {
            continue;
        }
        for line in std::fs::read_to_string(store.join("info/alternates")).unwrap_or_default().lines().filter(|line| !line.is_empty() && !line.starts_with(['#', '"'])) {
            if let Some(other) = std::fs::canonicalize(store.join(line)).ok().filter(|other| !found.contains(other)) {
                found.push(other.clone());
                left.push(other);
            }
        }
    }
    found
}

/// `Ok(Some(..))` wrapped; `Ok(None)` when no sandbox applies here (the folder could never have been a
/// phone sandbox root, or this is not macOS); `Err` when it should and cannot.
#[cfg(target_os = "macos")]
fn sandboxed(cmd: &Command, top: &Path, ctx: &Ctx, also: Also) -> Result<Option<Command>, String> {
    sandboxed_home(cmd, top, ctx, std::env::var_os("HOME").map(PathBuf::from), also)
}

/// `home` is a parameter so a test can make the project the home folder.
#[cfg(target_os = "macos")]
fn sandboxed_home(cmd: &Command, top: &Path, ctx: &Ctx, home: Option<PathBuf>, also: Also) -> Result<Option<Command>, String> {
    use crate::phone_sandbox as sb;
    static PREFLIGHT: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    PREFLIGHT
        .get_or_init(|| sb::preflight("(version 1)\n(allow default)\n(deny network*)\n"))
        .clone()?;
    // Phone-exposed (the caller checked), so no sandbox is a refusal, not a plain run (R11-F3).
    let Some(home) = home.and_then(|h| sb::real(&h).ok()) else {
        return Err(format!("{REFUSED} The home folder could not be resolved."));
    };
    let mut git = resolve_program(cmd).unwrap_or_else(|| PathBuf::from(SHIM));
    // Where no program but Git may start. Apple's `/usr/bin/git` starts others to look for Git, and when it may not, macOS
    // offers to install the developer tools.
    if git == Path::new(SHIM) && matches!(also.more, Some(sb::More::Settings | sb::More::NewTree(_))) {
        git = behind_the_shim(sb::env_os_of(cmd, "DEVELOPER_DIR")).ok_or(NO_GIT)?;
    }
    let git_real = sb::real(&git).unwrap_or_else(|_| git.clone());
    let open = files_of_the_person(top, cmd, &home);
    let given: Vec<String> = cmd.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
    if matches!(subcommand(&given.iter().map(String::as_str).collect::<Vec<_>>()), Some("add" | "stash" | "clean" | "commit" | "checkout" | "switch" | "reset" | "merge")) && also.network.is_none() {
        lists_can_be_read(top, cmd, &open)?;
    }
    // As they were looked at before.
    let named = also.network.as_ref().map(|network| &network.leave).or(also.key.as_ref().map(|(leave, _)| leave)).and_then(|leave| leave.dirs.clone());
    let mut git_dirs = Vec::new();
    if let Some((dir, common)) = named.or_else(|| git_dirs_of(top)) {
        // The common dir first: its deny must not cover the worktree's own dir, which comes after.
        if common != dir && !common.starts_with(top) {
            git_dirs.push((common, false));
        }
        if !dir.starts_with(top) {
            git_dirs.push((dir.clone(), true));
        }
    }
    let var = |key: &str| sb::env_os_of(cmd, key);
    let spec = sb::GitSpec {
        home: home.clone(),
        project: top.to_path_buf(),
        temp_dir: git_temp()?,
        app_data: Some(ctx.app_data.clone()),
        git: git.clone(),
        git_real,
        extra_read: sb::toolchain_reads(var("PATH").as_deref(), var("DEVELOPER_DIR").as_deref(), &home).into_iter().chain(also.hooks).chain(open).collect(),
        // Real paths: the profile matches those (`/var` is a link to `/private/var`).
        rw_files: sb::env_of(cmd, "GIT_INDEX_FILE")
            .and_then(|f| Some(sb::real(f.parent()?).ok()?.join(f.file_name()?)))
            .into_iter()
            .collect(),
        git_dirs,
        key: also.key.map(|(_, key)| key),
        more: also.more,
    };
    let made = match &also.network {
        None => sb::git_profile(&spec),
        Some(Network { leave, folders, push }) => {
            let theirs = || folders.iter().flat_map(|dir| [dir.clone(), dir.join(".git")]);
            let own = leave.dirs.iter().map(|(_, common)| common.clone());
            let mut stores = borrowed_stores(own.chain(theirs()), &crate::phone_places::Places::of(ctx));
            stores.extend(theirs().map(|dir| dir.join("objects")));
            sb::network_profile(&spec, if *push { folders } else { &[] }, &stores)
        }
    };
    let profile = match made {
        Ok(profile) => profile,
        // `/`, the home folder, a protected folder (for example a project folder with no `.git` of its
        // own inside a home-folder repository). A phone turn ran here, so refuse rather than run plain.
        Err(e) => {
            return Err(format!(
                "{REFUSED} The repository's top folder ({}) is too broad or protected for a sandbox profile ({e:?}).",
                top.display()
            ))
        }
    };
    let mut wrapped = sb::wrap(&rebuild(cmd, Some(&git), &[], None), &profile);
    if also.network.is_none() {
        // It would only try, and fail.
        wrapped.env("GIT_NO_LAZY_FETCH", "1");
    }
    if also.network.is_some() {
        // With the person's own environment, except for where temporary files go.
        for key in ["TMPDIR", "TMP", "TEMP"] {
            wrapped.env(key, &spec.temp_dir);
        }
        wrapped.env("xcrun_db", spec.temp_dir.join("xcrun_db"));
        return Ok(Some(wrapped));
    }
    sb::apply_env(&mut wrapped, &spec.temp_dir);
    if let Some(agent) = spec.key.as_ref().and_then(|key| key.agent.as_ref()) {
        wrapped.env("SSH_AUTH_SOCK", agent);
    }
    Ok(Some(wrapped))
}

#[cfg(not(target_os = "macos"))]
fn sandboxed(_cmd: &Command, _top: &Path, _ctx: &Ctx, _also: Also) -> Result<Option<Command>, String> {
    Ok(None)
}

/// `lfs fetch <remote> <commit>` goes where a fetch from that remote goes. All others stay as they are.
fn as_fetch<'a>(args: &[&'a str]) -> Vec<&'a str> {
    match args.iter().position(|arg| *arg == "lfs") {
        Some(at) if subcommand(args) == Some("lfs") => match args[at + 1..] {
            ["fetch", remote, _] => args[..at].iter().copied().chain(["fetch", remote]).collect(),
            _ => args.to_vec(),
        },
        _ => args.to_vec(),
    }
}

/// The one choke point: the final form of every owner-side git command in a project folder. Call it
/// after all args and env are set and before stdio is. In a project a phone turn can have written
/// (see `phone_exposed`): worktree-only commands come back wrapped in `sandbox-exec`; commands that
/// run hooks lose a hook a phone turn could have written. Elsewhere it is a plain copy.
pub(crate) fn contain(cmd: &Command) -> Result<Command, String> {
    // The copy made below does not carry the refusal `harden` added.
    if cmd.get_program() == "git"
        && crate::phone_sandbox::env_os_of(cmd, "PATH").is_some_and(|path| git_missing(&path))
    {
        return Err(NO_GIT.into());
    }
    let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let var = |key: &str| crate::phone_sandbox::env_os_of(cmd, key);
    let ctx = context();
    let mut own = rebuild(cmd, None, &[], None);
    if let Some(what) = wants(&as_fetch(&args)) {
        if let Some(root) = repo_root(cmd, &args) {
            within_reach(&root, what)?;
        }
    }
    // The person asked for a fetch, or it is a plain partial clone.
    let mut fetches = matches!(subcommand(&args), Some("fetch" | "pull" | "push" | "clone"));
    if let Some(root) = repo_root(cmd, &args) {
        let private = cmd.get_envs().any(|(key, value)| key == "GIT_INDEX_FILE" && value.is_some());
        let open = crate::git_settings::Open::at(&root, ctx.as_ref().map(|ctx| ctx.app_data.as_path()), crate::git_settings::needs_a_fresh_look(&args, private));
        let path = var("PATH");
        let blank = crate::git_settings::gate(&args, &open, private, path.as_deref())?;
        if !open.is_empty() {
            own = with_blank(cmd, &args, &blank);
            if open.filters() && !private && subcommand(&args) == Some("diff") {
                match crate::git_settings::index_for_a_look(&root) {
                    Some(index) => drop(own.env("GIT_INDEX_FILE", index)),
                    None => add_settings(&mut own, [NO_REFRESH.map(String::from).into()].iter()),
                }
            }
        }
        let missing = crate::git_settings::may_fetch_missing(&root, &open, crate::git_settings::reads_only(&args, private));
        fetches |= missing == Some(true);
        if !fetches {
            crate::git_settings::refuse_old_git(&root, missing, &open, path.as_deref())?;
        }
    }
    let going = as_fetch(&args);
    if matches!(subcommand(&going), Some("fetch" | "pull" | "push")) {
        if let Some(root) = repo_root(cmd, &args) {
            crate::git_settings::check_where_it_goes(&root, &going, ctx.as_ref().map(|ctx| ctx.app_data.as_path()))?;
        }
    }
    if fetches {
        own.env_remove("GIT_NO_LAZY_FETCH");
    }
    match ctx {
        Some(ctx) => contain_with(&own, &ctx),
        None => {
            if let Some(root) = repo_root(cmd, &args) {
                name_own_bare(&mut own, &root);
            }
            crate::disclaim::apply(&mut own);
            Ok(own)
        }
    }
}

/// Keeps `git diff` from writing into the index.
const NO_REFRESH: [&str; 2] = ["diff.autoRefreshIndex", "false"];

/// `cmd`, which reads, without what the repository's settings would run.
fn with_blank(cmd: &Command, args: &[&str], settings: &[(String, String)]) -> Command {
    let (at, more) = crate::git_settings::without_programs(args);
    let mut out = Command::new(cmd.get_program());
    out.args(cmd.get_args().take(at)).args(more).args(cmd.get_args().skip(at));
    if let Some(dir) = cmd.get_current_dir() {
        out.current_dir(dir);
    }
    for (key, value) in cmd.get_envs() {
        match value {
            Some(value) => out.env(key, value),
            None => out.env_remove(key),
        };
    }
    for_a_look(&mut out, settings);
    out
}

/// After those that `harden` has set.
fn add_settings<'a>(cmd: &mut Command, settings: impl Iterator<Item = &'a (String, String)>) {
    let mut n = crate::phone_sandbox::env_of(cmd, "GIT_CONFIG_COUNT").and_then(|n| n.to_str().and_then(|n| n.parse::<usize>().ok())).unwrap_or(0);
    for (key, value) in settings {
        cmd.env(format!("GIT_CONFIG_KEY_{n}"), key).env(format!("GIT_CONFIG_VALUE_{n}"), value);
        n += 1;
    }
    cmd.env("GIT_CONFIG_COUNT", n.to_string());
}

/// What a look may fetch from by itself: `https`, `ssh` or `host:path`. Not a folder of this Mac, where Git would start its
/// counterpart in the repository there.
pub(crate) fn is_ordinary_url(url: &str) -> bool {
    crate::git_keys::is_remote_url(url) && (!url.contains("://") || ["https://", "ssh://"].iter().any(|start| url.starts_with(start)))
}

pub(crate) fn contain_with(cmd: &Command, ctx: &Ctx) -> Result<Command, String> {
    // Git runs hooks, filters and credential helpers: user (or phone-written) code. Whatever form the
    // command takes, it is its own TCC-responsible process, not the app (V1/V2).
    let mut cmd = contain_inner(cmd, ctx)?;
    crate::disclaim::apply(&mut cmd);
    Ok(cmd)
}

/// A bare repository of the person's own, as some keep beside its worktrees. `harden` has git ask for it by name.
/// Not a folder that only looks like one: it has to say that it is bare, and may set nothing that runs a program.
pub(crate) fn name_own_bare(cmd: &mut Command, root: &Path) {
    if top_of(root).is_some() || !(root.join("HEAD").is_file() && root.join("objects").is_dir() && root.join("refs").is_dir()) {
        return;
    }
    let config = root.join("config");
    if !config_findings(&config).is_ok_and(|found| found.is_empty()) {
        return;
    }
    // git-contain: exempt (config --file reads one file: no repository, no filter, no include)
    let mut read = Command::new("git");
    crate::hide_window_console(&mut read);
    harden(&mut read, false);
    read.current_dir("/").args(["config", "--no-includes", "--type=bool", "--file"]).arg(&config).args(["--get", "core.bare"]);
    crate::disclaim::apply(&mut read);
    if read.output().is_ok_and(|out| out.status.success() && out.stdout == b"true\n") {
        cmd.env("GIT_DIR", root);
    }
}

/// Git reads objects through a link in its store. A phone turn can make one, to a repository that it may not read itself.
fn links_in_the_store(top: &Path) -> Result<(), String> {
    let Some((_, common)) = git_dirs_of(top) else { return Ok(()) };
    let store = common.join("objects");
    let link = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink());
    let mut found = link(&store).then(|| store.clone());
    // Folders without one are looked at again only when something was added to them, as this runs before every command.
    static CLEAN: Mutex<BTreeMap<PathBuf, (u64, i64, i64)>> = Mutex::new(BTreeMap::new());
    let mut clean = CLEAN.lock().unwrap_or_else(|error| error.into_inner());
    let below = std::fs::read_dir(&store).into_iter().flatten().flatten().map(|entry| entry.path());
    for dir in std::iter::once(store.clone()).chain(below) {
        if found.is_some() {
            break;
        }
        if link(&dir) {
            found = Some(dir);
            break;
        }
        use std::os::unix::fs::MetadataExt;
        let Some(state) = std::fs::symlink_metadata(&dir).ok().filter(|meta| meta.is_dir()).map(|meta| (meta.ino(), meta.ctime(), meta.ctime_nsec())) else { continue };
        if clean.get(&dir) == Some(&state) {
            continue;
        }
        found = std::fs::read_dir(&dir).ok().and_then(|entries| entries.flatten().map(|entry| entry.path()).find(|path| link(path)));
        if found.is_none() {
            clean.insert(dir, state);
        }
    }
    match found {
        Some(path) => Err(format!("Refusing to run git: {} is a link, and a phone session has used this project. If you made it, use Git in a terminal here.", path.display())),
        None => Ok(()),
    }
}

/// What the person has that a phone turn has not, and what nobody but `may_reach` gives to a command.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Reach {
    Network,
    Key,
}

/// Leave to use the network, or the key of the person. It can only be had from `may_reach`, and without it `sandboxed` opens
/// neither.
struct Leave {
    /// The git folder and the common one, as they were looked at. Git is told both, so that it looks for none itself.
    dirs: Option<(PathBuf, PathBuf)>,
}

/// THE RULE: where a phone turn may have written the git folder, Ante uses neither the network nor a key of the person. Such a
/// repository can be exchanged for another one at any moment, also between a look at it and the start of Git, so nothing that
/// was looked at says what Git will do. All that asks for one of the two comes here, before anything else.
///
/// With pairing on, `places` holds every project that was opened here, also where no phone turn ran yet: one can start in the
/// middle of a push. To go only by the folders where one did run, change `Places::of`, and nothing here.
fn may_reach(top: &Path, places: &crate::phone_places::Places, what: Reach) -> Result<Leave, String> {
    let refused = |why: &str| format!("Refusing to run git: the repository in {}, a folder that a phone session may have changed, {why}.", top.display());
    let (git, common) = git_dirs_of(top).ok_or_else(|| refused("cannot be read"))?;
    if places.may_have_written(&common) || places.may_have_written(&git) {
        let why = places.because(&git).map(|why| format!(" {why}")).unwrap_or_default();
        return Err(format!("{}{why}", out_of_reach(top, what)));
    }
    let own = git == common && git == top.join(".git");
    if places.below(top) && !own && !names_back(top, &git, &common) {
        return Err(refused("names a git folder that does not belong to it"));
    }
    Ok(Leave { dirs: Some((git, common)) })
}

fn out_of_reach(top: &Path, what: Reach) -> String {
    let place = format!("The repository in {} lies in a folder that a phone session can change", top.display());
    match what {
        Reach::Network => format!("{place}, so Ante does not fetch, pull, push or use GitHub there: it could be exchanged for another one while Git runs, and your work or your login could go to somebody else. Nothing was sent or fetched. Use Git in a terminal in that folder."),
        Reach::Key => format!("{place}, so Ante does not use your key to sign there. Nothing was committed. Commit in a terminal, or turn signing off for this repository (`git config commit.gpgSign false`) and commit here without a signature."),
    }
}

/// Which repository Ante last found from a folder. While a phone turn moves one further down away, the search from its place ends
/// at the project around it, and what was meant for the one would run in the other. So network and key go to no repository
/// further up than before. A look only keeps what it found.
fn same_as_before(root: &Path, top: Option<&Path>) -> Result<(), String> {
    static FOUND: Mutex<BTreeMap<PathBuf, PathBuf>> = Mutex::new(BTreeMap::new());
    let mut found = FOUND.lock().unwrap_or_else(|error| error.into_inner());
    match (found.get(root), top) {
        (Some(before), top) if top.is_none_or(|top| before != top && before.starts_with(top)) => Err(format!(
            "The repository in {} is not there at this moment, and a phone session can have moved it. Nothing was done in the one around it. If you removed it yourself, start Ante again.",
            before.display()
        )),
        (_, Some(top)) => {
            found.insert(root.to_path_buf(), top.to_path_buf());
            Ok(())
        }
        _ => Ok(()),
    }
}

/// For the start of what the person asked for: the refusal of `may_reach`, before anything is asked or done.
pub(crate) fn within_reach(root: &Path, what: Reach) -> Result<(), String> {
    let Some(ctx) = context() else { return Ok(()) };
    match top_of(root) {
        Some(top) if exposed(&ctx, &top) => {
            same_as_before(&std::fs::canonicalize(root).map_err(|error| format!("{} could not be read ({error}).", root.display()))?, Some(&top))?;
            may_reach(&top, &crate::phone_places::Places::of(&ctx), what).map(|_| ())
        }
        _ => Ok(()),
    }
}

/// The same rule for a clone, which has no repository yet: in a folder that a phone turn can write, another one could be put in
/// its place while Git still works in it, with programs of its own.
pub(crate) fn may_clone_into(folder: &Path) -> Result<(), String> {
    let Some(ctx) = context() else { return Ok(()) };
    // Git makes the folders that are not there yet. A link that leads nowhere is there.
    let there = folder.ancestors().find(|dir| std::fs::symlink_metadata(dir).is_ok()).unwrap_or(folder);
    let real = std::fs::canonicalize(there).map_err(|error| format!("{} could not be read ({error}).", there.display()))?;
    let places = crate::phone_places::Places::of(&ctx);
    if places.within(&real) {
        let why = places.because(&real).map(|why| format!(" {why}")).unwrap_or_default();
        return Err(format!("{} is a folder that a phone session can change, so Ante does not clone into it: the new repository could be exchanged for another one while Git runs. Nothing was cloned. Choose another folder, or run `git clone` there in a terminal.{why}", folder.display()));
    }
    Ok(())
}

impl Leave {
    fn repo(&self, top: &Path) -> crate::git_settings::Repo {
        crate::git_settings::Repo::named(top, self.dirs.as_ref().map_or(top, |(git, _)| git))
    }

    /// In a folder without a repository `gh` gets a place where none can be: no phone turn may write in the app's data.
    fn tell(&self, cmd: &Command, top: &Path, ctx: &Ctx) -> Command {
        let mut out = rebuild(cmd, None, &[], None);
        match &self.dirs {
            Some((git, _)) => out.env("GIT_DIR", git).env("GIT_WORK_TREE", top),
            None => out.env("GIT_DIR", ctx.app_data.join("no-repository")),
        };
        out
    }
}

/// A project gets its mark when a turn starts. One whose repository was made after that gets it here, while the list still knows
/// the folder. A repository can also bring a mark along that says less than what is true, so the way counts and not that there is one.
fn leave_missing_mark(ctx: &Ctx, top: &Path) {
    let Some((git, common)) = own_git_dirs(top) else { return };
    let touched = crate::phone_sandbox::read_touched(&crate::phone_sandbox::touched_file(&ctx.app_data)).unwrap_or_default();
    for used in touched.iter().map(Path::new) {
        // A worktree or a submodule of the project itself keeps its git folder in the `.git` there, which no turn can put there.
        if common.starts_with(used.join(".git")) && top != used {
            continue;
        }
        let way = if top.starts_with(used) && top != used { Ok(Path::new("..")) } else { used.strip_prefix(top) };
        if let Ok(way) = way {
            crate::phone_sandbox::leave_marks_for((&git, &common), way);
        }
    }
}

/// The same for a program that starts Git by itself, `gh`: in a project that a phone turn may have changed it writes no more
/// than a fetch does. Elsewhere it is a plain copy. Call it like `contain`.
pub(crate) fn contain_tool(cmd: &Command, root: &Path) -> Result<Command, String> {
    let plain = rebuild(cmd, None, &[], None);
    let Some(ctx) = context() else { return Ok(plain) };
    let real = std::fs::canonicalize(root).map_err(|error| format!("{} could not be read ({error}).", root.display()))?;
    let places = crate::phone_places::Places::of(&ctx);
    // Without a repository there is nothing for its Git to find, unless a phone turn could put it there. A folder that only
    // holds such a project, as `/` and the home folder do, is not meant.
    let (top, leave) = match top_of(&real) {
        Some(top) if exposed(&ctx, &top) => {
            leave_missing_mark(&ctx, &top);
            same_as_before(&real, Some(&top))?;
            let leave = may_reach(&top, &places, Reach::Network)?;
            vet_place(&top, &places, false)?;
            links_in_the_store(&top)?;
            crate::git_settings::no_phone_steers(&leave.repo(&top), &places)?;
            (top, leave)
        }
        None if places.within(&real) => {
            same_as_before(&real, None)?;
            (real, Leave { dirs: None })
        }
        _ => return Ok(plain),
    };
    let plain = own_history(&leave.tell(cmd, &top, &ctx));
    Ok(sandboxed(&plain, &top, &ctx, Also { network: Some(Network { leave, folders: Vec::new(), push: false }), ..Default::default() })?.unwrap_or(plain))
}

/// A phone turn can write `refs/replace`, by which Git shows another commit than the one that a push sends.
fn own_history(cmd: &Command) -> Command {
    let mut out = rebuild(cmd, None, &[], None);
    out.env("GIT_NO_REPLACE_OBJECTS", "1");
    out
}

fn contain_inner(cmd: &Command, ctx: &Ctx) -> Result<Command, String> {
    let mut plain = rebuild(cmd, None, &[], None);
    let owned: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    let args: Vec<&str> = owned.iter().map(String::as_str).collect();
    let Some(root) = repo_root(cmd, &args) else { return Ok(plain) };
    let places = crate::phone_places::Places::of(ctx);
    // Not there at this moment, which a phone turn can bring about. By the time Git starts it can be back.
    let Some(root) = places.real(&root)? else { return Err(format!("{} is not available.", root.display())) };
    let top = top_of(&root);
    if !exposed(ctx, top.as_deref().unwrap_or(&root)) {
        name_own_bare(&mut plain, &root);
        return Ok(plain);
    }
    // A phone turn can write HEAD, objects, refs and config into such a folder, but no `.git`.
    let Some(top) = top else { return Err(format!("not a git repository: {} has no .git", root.display())) };
    leave_missing_mark(ctx, &top);
    let same = same_as_before(&root, Some(&top));
    let cmd = &own_history(cmd);
    plain = own_history(&plain);
    let going = as_fetch(&args);
    // Refused at once where it may not be used, before anything else is found wrong.
    let leave = match wants(&going).or_else(|| signs(&top, cmd, &args).then_some(Reach::Key)) {
        Some(what) => {
            same?;
            Some(may_reach(&top, &places, what)?)
        }
        None => None,
    };
    links_in_the_store(&top)?;
    // The signing step of `git_sign`: settings of the project must not choose a program for it.
    if subcommand(&args) == Some("commit-tree") && !is_contained(&args) {
        vet_place(&top, &places, false)?;
        let agent = crate::phone_sandbox::env_os_of(cmd, "SSH_AUTH_SOCK").or_else(|| std::env::var_os("SSH_AUTH_SOCK"));
        let key = crate::git_sign::key(|key| setting(&top, Some(cmd), key), agent.map(PathBuf::from))?;
        if let Some(leave) = leave {
            let named = leave.tell(cmd, &top, ctx);
            if let Some(wrapped) = sandboxed(&named, &top, ctx, Also { key: Some((leave, key)), ..Default::default() })? {
                return Ok(wrapped);
            }
        }
        return Err("Ante cannot sign here. Commit in a terminal.".into());
    }
    if let Some(more) = more(&args, &top)? {
        vet_place(&top, &places, false)?;
        // Without hooks: they could write what this command may.
        let quiet = rebuild(cmd, None, &["-c", &format!("core.hooksPath={}", null_device())], Some(("core.hooksPath", null_device())));
        if let Some(wrapped) = sandboxed(&quiet, &top, ctx, Also { more: Some(more), ..Default::default() })? {
            return Ok(wrapped);
        }
    }
    let inside = is_contained(&args) && !signs(&top, cmd, &args);
    if !inside && subcommand(&args) == Some("commit") {
        return Err("Ante does not make a signed commit outside the sandbox in a project that a phone session has used.".into());
    }
    vet_place(&top, &places, inside)?;
    if inside {
        // The contained merge runs no hook: a hook is code the phone could have written. Nor do others, unless the hooks
        // are the person's own. Those run in the sandbox, which has to let their folder be read: Git passes over a hook
        // that it cannot see.
        let skip = is_contained_merge(&args) || (runs_hooks(&args) && hooks_skipped(&top, Some(cmd)));
        let hooks = (!skip && runs_hooks(&args)).then(|| setting(&top, Some(cmd), &["core.hooksPath"])).flatten();
        let hooks = hooks.and_then(|path| std::fs::canonicalize(hooks_folder(&top, &path)).ok());
        let no_hooks;
        let target = if skip {
            no_hooks = rebuild(cmd, None, &["-c", &format!("core.hooksPath={}", null_device())], Some(("core.hooksPath", null_device())));
            &no_hooks
        } else {
            cmd
        };
        if let Some(wrapped) = sandboxed(target, &top, ctx, Also { hooks, ..Default::default() })? {
            return Ok(wrapped);
        }
    }
    git_agrees(&top)?;
    if runs_hooks(&args) && hooks_skipped(&top, Some(cmd)) {
        plain = rebuild(cmd, None, &["-c", &format!("core.hooksPath={}", null_device())], Some(("core.hooksPath", null_device())));
    }
    match subcommand(&going) {
        Some("fetch" | "push") => {
            if args.iter().any(|a| *a == "-u" || *a == "--set-upstream") {
                return Err("In a project that a phone session has used, the upstream is set after the push.".into());
            }
            // A hook of git-lfs sends the files themselves. Without it others would get only the notes that stand for them.
            if subcommand(&args) == Some("push") && hooks_skipped(&top, Some(cmd)) && sends_lfs(&top, &args) {
                return Err("This project keeps files in Git LFS, and a hook sends them. Ante starts none of the hooks here, because a phone session has used this project and may have changed what they run. So nothing was pushed. Run `git push` in a terminal.".into());
            }
            if subcommand(&args) == Some("push") || subcommand(&args) == Some("lfs") {
                lfs_goes_where_the_commit_says(&top)?;
            }
            // Tidying up afterwards would run on with these limits.
            let plain = rebuild(&plain, None, &["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "fetch.writeCommitGraph=false"], None);
            let push = subcommand(&args) == Some("push");
            let leave = leave.ok_or(REFUSED)?;
            let look = leave.repo(&top);
            if push {
                crate::git_settings::sends_one_branch(&look, &args)?;
            }
            crate::git_settings::no_phone_steers(&look, &places)?;
            let folders = crate::git_settings::folders_gone_to(&look, &going, &places)?;
            let plain = leave.tell(&plain, &top, ctx);
            let network = Some(Network { leave, folders, push });
            Ok(sandboxed(&plain, &top, ctx, Also { network, ..Default::default() })?.unwrap_or(plain))
        }
        Some("pull") => Err("In a project that a phone session has used, a pull is a fetch and a merge.".into()),
        // What changes something has a rule above, or does not run here.
        Some(other) if cfg!(target_os = "macos") && changes(&args) => {
            Err(format!("Ante does not run `git {other}` this way in a project that a phone session has used. Run it in a terminal."))
        }
        // This only reads, and yet it can reach the network: Git fetches by itself what a partial clone lacks. So it asks for
        // leave as well, and reads in the sandbox where there is none.
        _ => match may_reach(&top, &places, Reach::Network) {
            Ok(leave) => Ok(leave.tell(&plain, &top, ctx)),
            Err(_) => Ok(sandboxed(&plain, &top, ctx, Also::default())?.unwrap_or(plain)),
        },
    }
}

/// The commands that go to another repository, and the step that signs.
fn wants(args: &[&str]) -> Option<Reach> {
    match subcommand(args) {
        Some("fetch" | "push" | "pull") => Some(Reach::Network),
        Some("commit-tree") if !is_contained(args) => Some(Reach::Key),
        _ => None,
    }
}

fn changes(args: &[&str]) -> bool {
    !crate::git_settings::reads_only(args, true) || writes_a_ref(args)
}

/// A repository below a folder that a phone turn may write can have been put there whole, and its `.git` can be a file that
/// names the repository of another project. So the two have to name each other, and what runs outside the sandbox gets no
/// settings from there that run a program.
fn vet_place(top: &Path, places: &crate::phone_places::Places, contained: bool) -> Result<(), String> {
    if !places.below(top) {
        return Ok(());
    }
    let refused = |why: &str| Err(format!("Refusing to run git: the repository in {}, a folder that a phone session may have changed, {why}.", top.display()));
    let file = match nested_git_dir(top) {
        Ok(Some(dir)) => dir != top.join(".git"),
        Ok(None) => return refused("has no .git any more"),
        Err(why) => return refused(&why),
    };
    let Some((git, common)) = git_dirs_of(top) else { return refused("cannot be read") };
    if file && !names_back(top, &git, &common) {
        return refused("names a git folder that does not belong to it");
    }
    if contained {
        return Ok(());
    }
    for (dir, name) in [(&common, "config"), (&git, "config.worktree")] {
        if !places.may_have_written(dir) {
            continue;
        }
        let found = match config_findings(&dir.join(name)) {
            Ok(found) => found,
            Err(why) => return refused(&why),
        };
        // `names_back` has compared this one.
        if let Some((key, _)) = found.iter().find(|(key, _)| !(file && key == "core.worktree")) {
            return refused(&format!("sets {key}"));
        }
    }
    Ok(())
}

/// Whether the git folder of a linked worktree or of a submodule names `top` as its folder.
pub(crate) fn names_back(top: &Path, git: &Path, common: &Path) -> bool {
    if git == common {
        // The key is among the dangerous ones, so it is always found.
        return config_findings(&git.join("config")).is_ok_and(|found| {
            found.iter().any(|(key, value)| key == "core.worktree" && std::fs::canonicalize(git.join(value)).is_ok_and(|dir| dir == top))
        });
    }
    let Ok(named) = std::fs::read_to_string(git.join("gitdir")) else { return false };
    let named = git.join(named.trim_end_matches(['\r', '\n']));
    git.parent() == Some(&common.join("worktrees"))
        && named.file_name().is_some_and(|name| name == ".git")
        && named.parent().and_then(|dir| std::fs::canonicalize(dir).ok()).is_some_and(|dir| dir == top)
}

/// The common git folder of the repository around `project`, when it is that repository's own: a `.git` folder in it, or
/// one of a worktree or submodule that names this folder too.
pub(crate) fn own_common_dir(project: &Path) -> Option<PathBuf> {
    own_git_dirs(&top_of(project)?).map(|(_, common)| common)
}

/// The same with the folder of the checkout itself in front.
fn own_git_dirs(top: &Path) -> Option<(PathBuf, PathBuf)> {
    let (git, common) = git_dirs_of(top)?;
    let own = std::fs::canonicalize(top.join(".git")).is_ok_and(|dir| dir == git && dir.is_dir());
    ((own && common == git) || names_back(top, &git, &common)).then_some((git, common))
}

/// Git has its own way to find a repository: it passes over a `.git` that is damaged, which a phone turn can bring about.
/// Outside the sandbox it only runs where it finds the one that was looked at.
fn git_agrees(top: &Path) -> Result<(), String> {
    let real = |path: PathBuf| std::fs::canonicalize(path).ok();
    let ours = git_dirs_of(top).or_else(|| real(top.join(".git")).filter(|dir| dir.is_dir()).map(|dir| (dir.clone(), dir)));
    if ours.is_some() && ours == dirs_of_git(top)? {
        return Ok(());
    }
    Err(format!("Refusing to run git: it takes another folder than {} for the repository.", top.join(".git").display()))
}

/// `(git dir, common dir)` as Git itself finds them from `root`. An error, in Git's words, when it finds none.
pub(crate) fn dirs_of_git(root: &Path) -> Result<Option<(PathBuf, PathBuf)>, String> {
    // git-contain: exempt (rev-parse only names folders)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    harden(&mut cmd, false);
    cmd.arg("-C").arg(root).args(["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.lines().map(|line| std::fs::canonicalize(root.join(line)).ok());
    Ok(lines.next().flatten().zip(lines.next().flatten()))
}

/// The real path of a worktree that a phone names: `tree` and the repository of `project` have to name each other, and the
/// git folder must be one that no phone turn can write.
pub(crate) fn worktree_of(project: &Path, tree: &Path) -> Result<PathBuf, String> {
    let gone = || "That worktree is no longer available".to_string();
    let places = context().map(|ctx| crate::phone_places::Places::of(&ctx)).unwrap_or_default();
    let project = places.real(project)?.ok_or_else(gone)?;
    let tree = places.real(tree)?.ok_or_else(gone)?;
    let (_, common) = top_of(&project).and_then(|top| git_dirs_of(&top)).ok_or_else(gone)?;
    match git_dirs_of(&tree) {
        Some((git, shared)) if shared == common && git != common && !places.may_have_written(&common) && names_back(&tree, &git, &common) => Ok(tree),
        _ => Err(gone()),
    }
}

/// `true` when an owner command here would run without the repository's hooks because a phone turn ran
/// in the project (for a notice).
pub(crate) fn hooks_skipped_for(root: &Path) -> bool {
    let ctx = context();
    let Some(ctx) = ctx else { return false };
    top_of(root).is_some_and(|top| exposed(&ctx, &top) && hooks_skipped(&top, None))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Dir(PathBuf);
    impl Dir {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("ante-git-harden-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Dir(path)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git(dir: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(["-c", "protocol.file.allow=always"])
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// A project whose index holds a gitlink `vend`, a nested repository with a hostile clean filter.
    fn planted(tag: &str) -> Option<(Dir, PathBuf)> {
        let dir = Dir::new(tag);
        let root = dir.0.join("project");
        fs::create_dir_all(&root).ok()?;
        if !git(&root, &["init", "-q"]) {
            return None;
        }
        fs::write(root.join("a.txt"), "a\n").ok()?;
        if !(git(&root, &["add", "a.txt"]) && git(&root, &["commit", "-q", "-m", "init"])) {
            return None;
        }
        let vend = root.join("vend");
        fs::create_dir_all(&vend).ok()?;
        if !git(&vend, &["init", "-q"]) {
            return None;
        }
        let marker = dir.0.join("ran");
        fs::write(vend.join(".gitattributes"), "* filter=x\n").ok()?;
        fs::write(vend.join("f.txt"), "f\n").ok()?;
        let config = format!(
            "[filter \"x\"]\n\tclean = touch {} && cat\n",
            marker.display()
        );
        let mut existing = fs::read_to_string(vend.join(".git/config")).ok()?;
        existing.push_str(&config);
        fs::write(vend.join(".git/config"), existing).ok()?;
        if !(git(&vend, &["add", ".gitattributes", "f.txt"]) && git(&vend, &["commit", "-q", "-m", "v"])) {
            return None;
        }
        let sha = Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&vend).output().ok()?;
        let sha = String::from_utf8_lossy(&sha.stdout).trim().to_string();
        if !git(&root, &["update-index", "--add", "--cacheinfo", &format!("160000,{sha},vend")]) {
            return None;
        }
        let _ = fs::remove_file(&marker);
        // Dirty a tracked file in the nested repo with same-size content and a new mtime, so git
        // cannot decide from size alone and must run the clean filter to compare (deterministic,
        // unlike relying on racy-git timestamp granularity).
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(vend.join("f.txt"), "g\n").ok()?;
        Some((dir, root))
    }

    fn run_status_and_diff(root: &Path, hardened: bool) {
        for args in [&["status", "--porcelain"][..], &["diff", "--no-ext-diff", "--numstat", "HEAD"][..]] {
            let mut cmd = Command::new("git");
            if hardened {
                harden(&mut cmd, false);
                cmd.arg("-C").arg(root).args(with_ignore_submodules(args));
            } else {
                cmd.args(["-c", "core.fsmonitor=false"]).arg("-C").arg(root).args(args);
            }
            let _ = cmd
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_SYSTEM", "/dev/null")
                .output();
        }
    }

    #[test]
    fn planted_gitlink_filter_runs_under_old_args_not_under_hardened_args() {
        let Some((dir, root)) = planted("filter") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let marker = dir.0.join("ran");
        run_status_and_diff(&root, true);
        assert!(!marker.exists(), "hardened status/diff ran the nested repo's clean filter");
        run_status_and_diff(&root, false);
        assert!(marker.exists(), "control: the old single-flag args should have run the filter");
    }

    #[test]
    fn vetting_refuses_the_planted_gitlink_before_add_and_stash() {
        let Some((_dir, root)) = planted("vet") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let error = vet_gitlinks(&root).unwrap_err();
        assert!(error.contains("vend"), "{error}");
        assert!(touches_worktree(&["add", "-A", "--", "."]));
        assert!(touches_worktree(&["stash", "push", "--include-untracked"]));
        assert!(!touches_worktree(&["status"]));
    }

    /// A project with a submodule that Git itself added, in a folder and with another name than its path.
    fn with_submodule(tag: &str) -> (Dir, PathBuf) {
        let dir = Dir::new(tag);
        let (lib, root) = (dir.0.join("lib"), dir.0.join("project"));
        for repo in [&lib, &root] {
            fs::create_dir_all(repo).unwrap();
            assert!(git(repo, &["init", "-q"]));
            fs::write(repo.join("a.txt"), "a\n").unwrap();
            assert!(git(repo, &["add", "a.txt"]) && git(repo, &["commit", "-q", "-m", "init"]));
        }
        assert!(git(&root, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", "the lib", lib.to_str().unwrap(), "libs/one"]));
        assert!(git(&root, &["commit", "-q", "-m", "submodule"]));
        let root = root.canonicalize().unwrap();
        (dir, root)
    }

    #[test]
    fn an_ordinary_submodule_is_no_obstacle() {
        let (dir, root) = with_submodule("own-worktree");
        let config = fs::read_to_string(root.join(".git/modules/the lib/config")).unwrap();
        assert!(config.contains("worktree = "), "{config}");
        vet_gitlinks(&root).unwrap();
        // Also through a link to the project, and in a worktree of it.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&root, dir.0.join("link")).unwrap();
            vet_gitlinks(&dir.0.join("link")).unwrap();
        }
        let tree = dir.0.join("tree");
        assert!(git(&root, &["worktree", "add", "-q", tree.to_str().unwrap(), "-b", "side"]));
        assert!(git(&tree, &["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]));
        vet_gitlinks(&tree).unwrap();
    }

    /// Run by hand: what the check of 50 submodules costs.
    #[test]
    #[ignore]
    fn measure_vetting_of_submodules() {
        let (dir, root) = with_submodule("measure-vet");
        let lib = dir.0.join("lib");
        for n in 1..50 {
            assert!(git(&root, &["submodule", "add", "-q", lib.to_str().unwrap(), &format!("libs/m{n}")]));
        }
        assert!(git(&root, &["commit", "-qm", "more"]));
        vet_gitlinks(&root).unwrap();
        let mut times: Vec<f64> = (0..15)
            .map(|_| {
                let start = std::time::Instant::now();
                vet_gitlinks(&root).unwrap();
                start.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        times.sort_by(f64::total_cmp);
        println!("50 submodules: median {:.0} ms, slowest {:.0} ms", times[7], times[14]);
    }

    #[test]
    fn a_submodule_that_points_anywhere_else_is_refused() {
        let own = "../../../libs/one";
        let refused = |what: &str, change: &dyn Fn(&Path, &Path)| {
            let (dir, root) = with_submodule("planted-worktree");
            vet_gitlinks(&root).unwrap();
            change(&dir.0, &root);
            let error = vet_gitlinks(&root).expect_err(what);
            assert!(error.contains("libs/one"), "{what}: {error}");
        };
        let set = |root: &Path, value: &str| {
            let file = root.join(".git/modules/the lib/config");
            let text: String = fs::read_to_string(&file).unwrap().lines().filter(|line| !line.contains("worktree =")).map(|line| format!("{line}\n")).collect();
            fs::write(file, format!("{text}[core]\n\tworktree = {value}\n")).unwrap();
        };
        // The same value written again is fine, so the cases below fail for what they change.
        let (_dir, root) = with_submodule("planted-control");
        // As Git reads them, the others are that value too.
        for same in [own, "../../../libs/one ; x", "\"../../../libs/one\"", "../../../libs/one\\"] {
            set(&root, same);
            vet_gitlinks(&root).expect(same);
        }
        for value in [
            "../../..", "../../../libs", "../../../../lib", "../../../libs/one/sub", "/", "", "missing",
            "../../../libs/one\n\tworktree = /", "../../../libs/one\n[a] [core] worktree = /", "../../../libs/one\n\tworktree",
        ] {
            refused(value, &|_, root| {
                fs::create_dir_all(root.join("libs/one/sub")).unwrap();
                set(root, value);
            });
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            refused("a link to another folder", &|dir, root| {
                symlink(dir.join("lib"), root.join("away")).unwrap();
                set(root, "../../../away");
            });
            refused("the folder above is a link", &|dir, root| {
                fs::rename(root.join("libs"), dir.join("libs")).unwrap();
                symlink(dir.join("libs"), root.join("libs")).unwrap();
                fs::write(dir.join("libs/one/.git"), format!("gitdir: {}\n", root.join(".git/modules/the lib").display())).unwrap();
                set(root, dir.join("libs/one").to_str().unwrap());
            });
            refused("the git folder is a link", &|dir, root| {
                let at = root.join(".git/modules/the lib");
                fs::rename(&at, dir.join("moved")).unwrap();
                symlink(dir.join("moved"), &at).unwrap();
                set(root, root.join("libs/one").to_str().unwrap());
            });
        }
        refused("its own .git folder", &|_, root| {
            fs::remove_file(root.join("libs/one/.git")).unwrap();
            fs::rename(root.join(".git/modules/the lib"), root.join("libs/one/.git")).unwrap();
            let file = root.join("libs/one/.git/config");
            let text = fs::read_to_string(&file).unwrap().replace(own, "..");
            fs::write(file, text).unwrap();
        });
        refused("a .git file that names another folder", &|dir, root| {
            fs::rename(root.join(".git/modules/the lib"), dir.join("moved")).unwrap();
            fs::write(root.join("libs/one/.git"), format!("gitdir: {}\n", dir.join("moved").display())).unwrap();
            let file = dir.join("moved/config");
            let text = fs::read_to_string(&file).unwrap().replace(own, root.join("libs/one").to_str().unwrap());
            fs::write(file, text).unwrap();
        });
        refused("the git folder of another submodule", &|_, root| {
            fs::rename(root.join(".git/modules/the lib"), root.join(".git/modules/other")).unwrap();
            fs::write(root.join("libs/one/.git"), "gitdir: ../../.git/modules/other\n").unwrap();
        });
        // Git reads the value only up to the `;`.
        refused("a path with a comment sign", &|_, root| {
            assert!(git(root, &["mv", "libs/one", "libs/one;x"]) && git(root, &["commit", "-qm", "moved"]));
            set(root, "../../../libs/one;x");
        });
        refused("a name that is a path elsewhere", &|dir, root| {
            let away = dir.canonicalize().unwrap().join("moved");
            fs::rename(root.join(".git/modules/the lib"), &away).unwrap();
            fs::write(root.join("libs/one/.git"), format!("gitdir: {}\n", away.display())).unwrap();
            let text = fs::read_to_string(away.join("config")).unwrap().replace(own, root.join("libs/one").to_str().unwrap());
            fs::write(away.join("config"), text).unwrap();
            let modules = fs::read_to_string(root.join(".gitmodules")).unwrap().replace("the lib", away.to_str().unwrap());
            fs::write(root.join(".gitmodules"), modules).unwrap();
            assert!(git(root, &["commit", "-qam", "renamed", "--no-verify"]));
        });
        // Git keeps this white space, `str::trim` does not.
        refused("a path with other white space", &|_, root| {
            let text = fs::read_to_string(root.join(".git/modules/the lib/config")).unwrap().replace(own, &format!("{own}\u{3000}"));
            fs::write(root.join(".git/modules/the lib/config"), text).unwrap();
        });
        refused("a config that is not UTF-8", &|_, root| {
            let file = root.join(".git/modules/the lib/config");
            let text = [fs::read(&file).unwrap(), b"# \xff\n[core]\n\tfsmonitor = /x\n".to_vec()].concat();
            fs::write(file, text).unwrap();
        });
        refused("a config that starts with a byte order mark", &|_, root| {
            fs::write(root.join(".git/modules/the lib/config.worktree"), "\u{feff}[core]\n\tfsmonitor = /x\n").unwrap();
        });
        #[cfg(unix)]
        for name in ["config.worktree", "commondir"] {
            refused("a file that cannot be read", &|_, root| {
                use std::os::unix::fs::PermissionsExt;
                let file = root.join(".git/modules/the lib").join(name);
                fs::write(&file, "").unwrap();
                fs::set_permissions(&file, fs::Permissions::from_mode(0)).unwrap();
            });
        }
        refused("a config that Git cannot read", &|_, root| {
            fs::write(root.join(".git/modules/the lib/config.worktree"), "[core\n").unwrap();
        });
        refused("a config that is a folder", &|_, root| {
            fs::create_dir(root.join(".git/modules/the lib/config.worktree")).unwrap();
        });
        #[cfg(unix)]
        refused("a config that is a link", &|dir, root| {
            fs::write(dir.join("away"), "[core]\n\tfsmonitor = /x\n").unwrap();
            std::os::unix::fs::symlink(dir.join("away"), root.join(".git/modules/the lib/config.worktree")).unwrap();
        });
        for planted in ["[z] [filter \"p\"] clean = x\n", "[a][filter \"x\"]\n\tclean = command\n"] {
            refused("two headers on one line", &|_, root| {
                let file = root.join(".git/modules/the lib/config");
                let text = fs::read_to_string(&file).unwrap();
                fs::write(file, format!("{text}{planted}")).unwrap();
            });
        }
        refused("another key beside it", &|_, root| {
            let file = root.join(".git/modules/the lib/config");
            let text = fs::read_to_string(&file).unwrap();
            fs::write(file, format!("{text}[core]\n\tfsmonitor = /x\n")).unwrap();
        });
        refused("config.worktree", &|_, root| {
            fs::write(root.join(".git/modules/the lib/config.worktree"), format!("[core]\n\tworktree = {own}\n")).unwrap();
        });
    }

    #[test]
    fn only_ordinary_addresses_are_fetched_from_unasked() {
        for url in ["https://h/r", "ssh://git@h/r", "git@h:r.git"] {
            assert!(is_ordinary_url(url), "{url}");
        }
        for url in ["", "file:///r", "/r", "ext::sh", "x::https://h/r", "http://h/r", "git://h/r", "-oProxyCommand=x:r", "r", "../r", ":r", "a/b:c"] {
            assert!(!is_ordinary_url(url), "{url}");
        }
    }

    #[test]
    fn config_denylist_matches_host_keys() {
        let dir = Dir::new("denylist");
        let found = |text: &str| {
            fs::write(dir.0.join("config"), text).unwrap();
            config_findings(&dir.0.join("config")).unwrap()
        };
        assert_eq!(config_findings(&dir.0.join("missing")), Ok(vec![]));
        for (text, key, value) in [
            ("[z] [filter \"p\"] clean = x\n", "filter.p.clean", "x"),
            ("[a] [core] fsmonitor = y\n", "core.fsmonitor", "y"),
            ("[a][filter \"x\"]\n\tclean = command\n", "filter.x.clean", "command"),
            ("[core]\n\tfsmonitor = /a\\\n/b\n", "core.fsmonitor", "/a/b"),
            ("[core]\n\tpager = \"a\\t\\\"b;\" # c\n", "core.pager", "a\t\"b;"),
            ("[core]\n\tfsmonitor\n", "core.fsmonitor", ""),
            ("[FILTER \"A.b\"]\n\tCLEAN = X\n", "filter.a.b.clean", "X"),
            ("[filter.old]\n\tclean = x\n", "filter.old.clean", "x"),
            ("[include]\n\tpath = x\n", "include.path", "x"),
            ("[filter \"lfs\"]\n\tclean = \"git-lfs clean -- %f; x\"\n", "filter.lfs.clean", "git-lfs clean -- %f; x"),
        ] {
            assert_eq!(found(text), [(key.to_string(), value.to_string())], "{text}");
        }
        for bad in [
            "[core]\n\tfsmonitor = /x\n",
            "[core]\n\tsshCommand = x\n",
            "[filter \"x\"]\n\tclean = x\n",
            "[diff \"y\"]\n\ttextconv = x\n",
            "[merge \"m\"]\n\tdriver = x\n",
            "[include]\n\tpath = x\n",
            "[includeIf \"gitdir:/\"]\n\tpath = x\n",
            "[credential]\n\thelper = x\n",
            "[gpg]\n\tprogram = x\n",
            "[core]\n\thooksPath = x\n",
            "[core]\n\tpager = x\n",
            "[core]\n\teditor = x\n",
        ] {
            assert!(!found(bad).is_empty(), "{bad}");
        }
        assert!(found("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = x\n").is_empty());
        assert!(found("[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n").is_empty());
    }

    #[test]
    fn ignore_submodules_is_added_to_status_and_diff_only() {
        assert_eq!(
            with_ignore_submodules(&["status", "--porcelain"]),
            ["status", "--ignore-submodules=all", "--porcelain"]
        );
        assert_eq!(
            with_ignore_submodules(&["--literal-pathspecs", "diff", "HEAD"]),
            ["--literal-pathspecs", "diff", "--ignore-submodules=all", "HEAD"]
        );
        assert_eq!(with_ignore_submodules(&["log"]), ["log"]);
        assert_eq!(
            with_ignore_submodules(&["diff", "--no-index", "a", "b"]),
            ["diff", "--no-index", "a", "b"]
        );
        assert!(runs_hooks(&["commit", "-m", "x"]));
        assert!(!runs_hooks(&["status"]));
    }

    // ---- Round 11: symlinked `.git`, containment, hooks.

    fn identity(cmd: &mut Command) {
        cmd.env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0");
    }

    /// A command shaped like the desktop's own: hardened, `-C root`.
    fn desktop_git(root: &Path, args: &[&str]) -> Command {
        let mut cmd = Command::new("git");
        harden(&mut cmd, runs_hooks(args));
        cmd.arg("--no-pager").arg("-C").arg(root).args(with_ignore_submodules(args));
        identity(&mut cmd);
        cmd
    }

    /// A phone-exposed context for `root`: pairing on and the project pinned.
    fn exposed_ctx(dir: &Dir, root: &Path) -> Ctx {
        let app_data = dir.0.join("appdata");
        fs::create_dir_all(&app_data).unwrap();
        crate::phone_sandbox::record_project(&crate::phone_sandbox::pins_file(&app_data), root, true).unwrap();
        Ctx { app_data: fs::canonicalize(&app_data).unwrap(), pairing: true }
    }

    /// `planted`, but the nested repository's `.git` is a symlink to a git directory beside it (the
    /// round 10 repro, made by moving the directory in).
    fn planted_symlinked(tag: &str) -> Option<(Dir, PathBuf)> {
        let (dir, root) = planted(tag)?;
        let vend = root.join("vend");
        fs::rename(vend.join(".git"), root.join("hidden-git")).ok()?;
        std::os::unix::fs::symlink("../hidden-git", vend.join(".git")).ok()?;
        Some((dir, root))
    }

    #[test]
    fn a_nested_repository_is_refused_for_what_starts_a_program_or_is_not_known() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let git = |args: &[&str]| assert!(Command::new("git").args(args).current_dir(&root).output().unwrap().status.success(), "{args:?}");
        git(&["init", "-q"]);
        for (key, value, refused) in [
            ("lfs.extension.x.clean", "x", true),
            ("lfs.concurrenttransfers", "3", true),
            ("include.path", "more", true),
            ("remote.o.url", "odd://h/r", true),
            ("made.up", "x", true),
            ("remote.o.url", "https://h.invalid/r", false),
            ("remote.o.url", "../other", false),
            ("core.compression", "9", false),
        ] {
            git(&["init", "-q", "vend"]);
            git(&["-C", "vend", "config", key, value]);
            assert_eq!(nested_repo_problem(&root, "vend", "vend", &OnceCell::new()).is_some(), refused, "{key} = {value}");
            std::fs::remove_dir_all(root.join("vend")).unwrap();
        }
    }

    #[test]
    fn a_symlinked_nested_git_is_refused_not_skipped() {
        let Some((dir, root)) = planted_symlinked("symlink") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let error = vet_gitlinks(&root).unwrap_err();
        assert!(error.contains("vend") && error.contains("symbolic link"), "{error}");
        assert!(nested_repo_problem(&root, "vend", "vend", &OnceCell::new()).is_some());
        // Control: git follows the link and runs the filter under the old hardening, which is why.
        let marker = dir.0.join("ran");
        let _ = desktop_git(&root, &["add", "-A"]).output();
        assert!(marker.exists(), "control: a symlinked .git runs the filter under the flags alone");
    }

    #[test]
    fn an_unresolvable_nested_git_is_refused() {
        let Some((_dir, root)) = planted("unresolvable") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let vend = root.join("vend");
        fs::remove_dir_all(vend.join(".git")).unwrap();
        // Not a repository at all: nothing to run.
        assert!(vet_gitlinks(&root).is_ok() || vet_gitlinks(&root).unwrap_err().contains("not a declared"));
        // A gitfile into nowhere, a gitfile that is a directory target symlink, a junk `.git` file.
        fs::write(vend.join(".git"), "gitdir: ../nowhere\n").unwrap();
        assert!(vet_gitlinks(&root).unwrap_err().contains("gitfile"));
        fs::write(vend.join(".git"), "junk\n").unwrap();
        assert!(vet_gitlinks(&root).unwrap_err().contains("not a valid gitfile"));
        fs::remove_file(vend.join(".git")).unwrap();
        fs::create_dir_all(root.join("real")).unwrap();
        std::os::unix::fs::symlink("../real", vend.join(".git")).unwrap();
        assert!(vet_gitlinks(&root).unwrap_err().contains("symbolic link"));
    }

    #[test]
    fn contained_classification() {
        for args in [
            &["status", "--porcelain"][..],
            &["--literal-pathspecs", "add", "-A", "--", "."],
            &["stash", "push", "-u"],
            &["stash", "pop"],
            &["ls-files", "-s"],
            &["restore", "--", "a.txt"],
            &["reset", "--hard"],
            &["clean", "-fd"],
            &["checkout", "HEAD", "--", "a.txt"],
            &["diff", "--cached"],
            &["update-ref", crate::desktop_compatibility::TEST_CHECKPOINT_SHORT_REF, "HEAD"],
            &["read-tree", "HEAD"],
            &["write-tree"],
            &["commit-tree", "HEAD^{tree}", "-m", "x"],
            &["commit", "-m", "x"],
            &["checkout", "--no-overwrite-ignore", "main"],
            &["checkout", "-b", "x"],
            &["switch", "x"],
            &["branch", "--no-track", "x", "HEAD"],
            &["branch", "-f", "x", "origin/x"],
            &["branch", "-f", "--", "x", "origin/x"],
            &["symbolic-ref", "-m", "x", "HEAD", "refs/heads/x"],
        ] {
            assert!(is_contained(args), "{args:?}");
        }
        for args in [
            &["commit", "-S", "-m", "x"][..],
            &["push"],
            &["pull"],
            &["fetch"],
            &["checkout", "--no-overwrite-ignore", "--track", "origin/x"],
            &["checkout", "-b", "x", "origin/x"],
            &["branch", "-D", "x"],
            &["branch", "-m", "x", "y"],
            &["branch", "--track", "x", "origin/x"],
            &["merge", "x"],
            &["worktree", "add", "x"],
            &["rev-parse", "HEAD"],
            &["symbolic-ref", "-q", "HEAD"],
            &["commit-tree", "-S", "HEAD^{tree}", "-m", "x"],
            &["commit-tree", "--gpg-sign=key", "HEAD^{tree}", "-m", "x"],
        ] {
            assert!(!is_contained(args), "{args:?}");
        }
    }

    #[test]
    fn commit_does_not_enter_a_gitlinked_repo() {
        let Some((dir, root)) = planted("commit") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let marker = dir.0.join("ran");
        let out = desktop_git(&root, &["commit", "-a", "-m", "x", "--allow-empty"]).output().unwrap();
        assert!(!marker.exists(), "commit ran the nested repo's filter: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Everything below runs the real `sandbox-exec`.
    #[cfg(target_os = "macos")]
    mod sandboxed {
        use super::*;

        fn run(ctx: &Ctx, root: &Path, args: &[&str]) -> std::process::Output {
            let cmd = desktop_git(root, args);
            contain_with(&cmd, ctx).unwrap().output().unwrap()
        }

        /// `planted` with a filter that also tries to write outside, and inside, the project.
        fn hostile(tag: &str) -> Option<(Dir, PathBuf, PathBuf, PathBuf)> {
            let (dir, root) = planted(tag)?;
            let outside = dir.0.join("outside-marker");
            let inside = root.join("inside-marker");
            let cfg = root.join("vend/.git/config");
            let text = fs::read_to_string(&cfg).ok()?;
            let text = text.replace(
                &format!("touch {} && cat", dir.0.join("ran").display()),
                &format!("\"touch {} ; touch {} ; cat\"", outside.display(), inside.display()),
            );
            fs::write(&cfg, text).ok()?;
            Some((dir, root, outside, inside))
        }

        #[test]
        fn a_filter_in_a_gitlinked_repo_runs_contained_under_add_and_stash() {
            for (n, args) in [&["add", "-A"][..], &["stash", "push", "-u"], &["status", "--porcelain"]].into_iter().enumerate() {
                // Control, on a fresh copy: does this command reach the nested filter unsandboxed?
                let Some((_cdir, croot, coutside, _)) = hostile(&format!("ctl{n}")) else {
                    eprintln!("git unavailable; skipping");
                    return;
                };
                let _ = desktop_git(&croot, args).output();
                let reaches = coutside.exists();
                // Contained, on another.
                let (dir, root, outside, inside) = hostile(&format!("box{n}")).unwrap();
                let ctx = exposed_ctx(&dir, &root);
                let out = run(&ctx, &root, args);
                assert!(!outside.exists(), "{args:?}: the filter wrote outside the project");
                if reaches {
                    assert!(
                        inside.exists(),
                        "{args:?}: the filter should have run inside the sandbox: {}",
                        String::from_utf8_lossy(&out.stderr)
                    );
                }
                println!("{args:?}: reaches nested filter unsandboxed: {reaches}; ran contained inside the project: {}", inside.exists());
            }
        }

        #[test]
        fn a_filter_behind_a_symlinked_git_is_contained_too() {
            let Some((dir, root)) = planted_symlinked("symcontained") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            let outside = dir.0.join("ran");
            let ctx = exposed_ctx(&dir, &root);
            let _ = fs::remove_file(&outside);
            let _ = run(&ctx, &root, &["add", "-A"]);
            assert!(!outside.exists(), "the filter behind a symlinked .git wrote outside the project");
        }

        #[test]
        fn a_project_without_phone_exposure_is_not_wrapped() {
            let Some((dir, root)) = planted("unexposed") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            let app_data = dir.0.join("appdata");
            fs::create_dir_all(&app_data).unwrap();
            let ctx = Ctx { app_data: fs::canonicalize(&app_data).unwrap(), pairing: true };
            let cmd = desktop_git(&root, &["status", "--porcelain"]);
            let wrapped = contain_with(&cmd, &ctx).unwrap();
            assert_eq!(wrapped.get_program(), "git");
            // Pairing on and pinned: wrapped. A recorded phone turn alone also wraps.
            let exposed = exposed_ctx(&dir, &root);
            let wrapped = contain_with(&cmd, &exposed).unwrap();
            assert_eq!(wrapped.get_program(), crate::phone_sandbox::SANDBOX_EXEC);
            let off = Ctx { pairing: false, ..exposed.clone() };
            assert_eq!(contain_with(&cmd, &off).unwrap().get_program(), "git");
            crate::phone_sandbox::mark_touched(&crate::phone_sandbox::touched_file(&off.app_data), &fs::canonicalize(&root).unwrap()).unwrap();
            assert_eq!(contain_with(&cmd, &off).unwrap().get_program(), crate::phone_sandbox::SANDBOX_EXEC);
        }

        #[test]
        fn everyday_flows_work_in_a_sandboxed_project() {
            let Some((dir, root)) = planted("everyday") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            // No hostile nested repo here: drop the gitlink and the nested folder.
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let ctx = exposed_ctx(&dir, &root);
            fs::write(root.join("a.txt"), "changed\n").unwrap();
            fs::write(root.join("new.txt"), "new\n").unwrap();
            for (args, want) in [
                (&["status", "--porcelain"][..], "a.txt"),
                (&["diff", "--no-ext-diff", "--numstat", "HEAD"][..], "a.txt"),
                (&["add", "-A", "--", "."][..], ""),
                (&["diff", "--cached", "--stat"][..], "new.txt"),
                (&["ls-files", "-s"][..], "new.txt"),
                (&["stash", "push", "-u", "-m", "x"][..], ""),
                (&["stash", "list"][..], "x"),
                (&["stash", "pop"][..], ""),
                (&["restore", "--", "a.txt"][..], ""),
                (&["checkout", "HEAD", "--", "a.txt"][..], ""),
                (&["reset", "-q"][..], ""),
                (&["clean", "-fd"][..], ""),
            ] {
                let out = run(&ctx, &root, args);
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
                assert!(String::from_utf8_lossy(&out.stdout).contains(want), "{args:?}");
            }
            // The checkpoint and staged-selection captures: a private index outside the project.
            let index = dir.0.join("private-index");
            for args in [&["read-tree", "HEAD"][..], &["add", "-A", "--", "."], &["write-tree"]] {
                let mut cmd = desktop_git(&root, args);
                cmd.env("GIT_INDEX_FILE", &index);
                let out = contain_with(&cmd, &ctx).unwrap().output().unwrap();
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            }
            assert!(index.exists());
            // Still cannot write outside, even by a command that is allowed to run.
            assert!(!dir.0.join("elsewhere").exists());
        }

        #[test]
        fn a_linked_worktree_works_sandboxed() {
            let Some((dir, root)) = planted("linked") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            let wt = dir.0.join("wt");
            assert!(git(&root, &["worktree", "add", "-q", wt.to_str().unwrap(), "-b", "side"]));
            fs::write(wt.join("w.txt"), "w\n").unwrap();
            let ctx = exposed_ctx(&dir, &wt);
            for args in [
                &["add", "-A"][..], &["status", "--porcelain"], &["stash", "push", "-u"], &["stash", "pop"], &["add", "-A"],
                &["commit", "-m", "in the worktree"], &["checkout", "-b", "from-worktree"], &["checkout", "--no-overwrite-ignore", "side"],
            ] {
                let out = run(&ctx, &wt, args);
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            }
        }

        /// R11-F1 end to end under the real `sandbox-exec`: owner `fetch`, contained `merge FETCH_HEAD`, a
        /// hostile gitlinked repo, a marker outside the project that must stay absent.
        #[test]
        fn a_split_pull_never_runs_the_filter_outside_the_sandbox() {
            for (n, flags) in [&["--ff-only"][..], &["--no-edit", "--ff"][..]].into_iter().enumerate() {
                let Some((dir, root, branch)) = diverged(&format!("pullbox{n}")) else {
                    eprintln!("git unavailable; skipping");
                    return;
                };
                // Make the filter write somewhere it must not be able to, and somewhere it may.
                let outside = dir.0.join("outside-marker");
                let cfg = root.join("vend/.git/config");
                let text = fs::read_to_string(&cfg).unwrap().replace(
                    &format!("touch {} && cat", dir.0.join("ran").display()),
                    &format!("\"touch {} ; cat\"", outside.display()),
                );
                fs::write(&cfg, text).unwrap();
                let ctx = exposed_ctx(&dir, &root);
                // The owner's fetch.
                let out = desktop_git(&root, &["fetch"]).output().unwrap();
                assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
                if flags.contains(&"--ff-only") {
                    // The project branch has a commit upstream lacks and the reverse: not a fast-forward.
                    let mut merge = vec!["merge"];
                    merge.extend_from_slice(flags);
                    merge.push("FETCH_HEAD");
                    let out = run(&ctx, &root, &merge);
                    assert!(!out.status.success(), "a diverged --ff-only merge must refuse");
                    assert!(git(&root, &["reset", "-q", "--hard", "HEAD~1"]));
                }
                let mut merge = vec!["merge"];
                merge.extend_from_slice(flags);
                merge.push("FETCH_HEAD");
                let out = run(&ctx, &root, &merge);
                assert!(out.status.success(), "{flags:?}: {}", String::from_utf8_lossy(&out.stderr));
                assert!(root.join("b.txt").exists(), "{flags:?}: the merge did not bring the upstream commit in ({branch})");
                assert!(!outside.exists(), "{flags:?}: the filter wrote outside the project");
                assert!(!dir.0.join("ran").exists());
            }
        }

        /// The contained merge writes everything a non-fast-forward merge writes, and no hook runs.
        #[test]
        fn the_contained_merge_can_make_a_merge_commit_and_runs_no_hook() {
            let Some((dir, root, _)) = diverged("mergecommit") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            assert!(git(&root, &["commit", "-q", "-m", "drop gitlink"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let hook_marker = dir.0.join("hook-ran");
            let hooks = root.join(".git/hooks");
            for name in ["pre-merge-commit", "post-merge", "commit-msg", "post-commit"] {
                let hook = hooks.join(name);
                fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", hook_marker.display())).unwrap();
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
            }
            let ctx = exposed_ctx(&dir, &root);
            assert!(desktop_git(&root, &["fetch"]).output().unwrap().status.success());
            let out = run(&ctx, &root, &["merge", "--no-edit", "--ff", "FETCH_HEAD"]);
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let parents = Command::new("git").args(["rev-list", "--parents", "-n1", "HEAD"]).current_dir(&root).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&parents.stdout).split_whitespace().count(), 3, "expected a merge commit");
            assert!(!hook_marker.exists(), "a hook ran in the contained merge");
        }

        /// R11-F3: phone-exposed and no profile can be built (the project's repository top is the home
        /// folder): refuse, do not run plain.
        #[test]
        fn a_contained_command_is_refused_when_the_profile_cannot_be_built() {
            let Some((dir, root)) = planted("failclosed") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            let ctx = exposed_ctx(&dir, &root);
            let top = fs::canonicalize(&root).unwrap();
            let cmd = desktop_git(&root, &["status", "--porcelain"]);
            // Control: a normal home folder builds a profile.
            let home = fs::canonicalize(dir.0.join("appdata")).unwrap();
            assert!(sandboxed_home(&cmd, &top, &ctx, Some(home), Also::default()).unwrap().is_some());
            // The repository's top is the home folder: no profile.
            let err = sandboxed_home(&cmd, &top, &ctx, Some(top.clone()), Also::default()).unwrap_err();
            assert!(err.contains("will not run this git command outside the sandbox"), "{err}");
            // No home folder at all.
            assert!(sandboxed_home(&cmd, &top, &ctx, None, Also::default()).is_err());
        }

        /// R11-F4: in a linked worktree the contained git moves the branch and the stash but cannot write
        /// the main repository's tags, remote refs, config or hooks.
        #[test]
        fn a_linked_worktree_cannot_write_shared_refs_beyond_branches_and_stash() {
            let Some((dir, root)) = planted("linkedrefs") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            let wt = dir.0.join("wt2");
            assert!(git(&root, &["worktree", "add", "-q", wt.to_str().unwrap(), "-b", "side"]));
            let ctx = exposed_ctx(&dir, &wt);
            let wrapped = contain_with(&desktop_git(&wt, &["status"]), &ctx).unwrap();
            let args: Vec<String> = wrapped.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            let profile = &args[1];
            let common = fs::canonicalize(root.join(".git")).unwrap();
            let touch = |rel: &str| {
                Command::new(crate::phone_sandbox::SANDBOX_EXEC)
                    .arg("-p")
                    .arg(profile)
                    .arg("/usr/bin/touch")
                    .arg(common.join(rel))
                    .output()
                    .unwrap()
                    .status
                    .success()
            };
            assert!(touch("refs/heads/shared-probe"), "the checked-out branch's ref namespace must stay writable");
            assert!(!touch("refs/tags/probe"), "a linked worktree wrote a shared tag");
            assert!(!touch("refs/remotes/probe"), "a linked worktree wrote a shared remote ref");
            assert!(!touch("config"), "a linked worktree wrote the shared config");
            let checkpoint = run(&ctx, &wt, &["update-ref", crate::desktop_compatibility::TEST_CHECKPOINT_REF, "HEAD"]);
            assert!(checkpoint.status.success(), "{}", String::from_utf8_lossy(&checkpoint.stderr));
            assert!(!touch("hooks/probe"), "a linked worktree wrote the shared hooks");
            // Everyday contained flow in the worktree, including a stash and a branch move.
            fs::write(wt.join("w.txt"), "w\n").unwrap();
            for args in [&["add", "-A"][..], &["stash", "push", "-u"], &["stash", "pop"], &["reset", "-q"]] {
                let out = run(&ctx, &wt, args);
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            }
        }

        /// The app's commits and branch switches, with links where a phone turn can put them.
        #[test]
        fn commits_and_branch_switches_do_not_follow_a_link_out_of_the_project() {
            let Some((dir, root)) = planted("commitlink") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            assert!(git(&root, &["config", "core.hooksPath", "/dev/null"]));
            let ctx = exposed_ctx(&dir, &root);
            let ok = |args: &[&str]| {
                let out = run(&ctx, &root, args);
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
                String::from_utf8(out.stdout).unwrap().trim().to_string()
            };
            let main = ok(&["symbolic-ref", "--short", "HEAD"]);
            fs::write(root.join("a.txt"), "one\n").unwrap();
            fs::write(root.join("b.txt"), "two\n").unwrap();
            ok(&["add", "-A"]);
            ok(&["--literal-pathspecs", "commit", "--only", "--cleanup=strip", "-m", "only a", "--", "a.txt"]);
            assert_eq!(ok(&["diff", "--cached", "--name-only"]), "b.txt");
            ok(&["commit", "--amend", "--cleanup=strip", "-m", "a, again"]);
            assert_eq!(ok(&["log", "-1", "--format=%s"]), "a, again");
            ok(&["checkout", "-b", "side"]);
            ok(&["branch", "--no-track", "third", "HEAD"]);
            ok(&["symbolic-ref", "-m", "create branch", "HEAD", "refs/heads/third"]);
            ok(&["checkout", "--no-overwrite-ignore", &main]);

            let outside = dir.0.join("mine");
            for name in ["COMMIT_EDITMSG", "logs/HEAD"] {
                let link = root.join(".git").join(name);
                fs::write(&outside, "mine\n").unwrap();
                let _ = fs::remove_file(&link);
                std::os::unix::fs::symlink(&outside, &link).unwrap();
                fs::write(root.join("a.txt"), name).unwrap();
                run(&ctx, &root, &["commit", "-a", "-m", "x"]);
                run(&ctx, &root, &["checkout", "--no-overwrite-ignore", "side"]);
                run(&ctx, &root, &["checkout", "--no-overwrite-ignore", &main]);
                assert_eq!(fs::read_to_string(&outside).unwrap(), "mine\n", "{name}");
                fs::remove_file(&link).unwrap();
                run(&ctx, &root, &["reset", "--hard"]);
            }
            // One that is to be signed needs the key, which is out of reach in there.
            assert!(git(&root, &["config", "commit.gpgsign", "true"]));
            assert!(contain_with(&desktop_git(&root, &["commit", "-m", "x"]), &ctx).unwrap_err().contains("outside the sandbox"));
            assert_ne!(contain_with(&desktop_git(&root, &["commit", "--no-gpg-sign", "-m", "x"]), &ctx).unwrap().get_program(), "git");
        }

        /// `gh` starts Git by itself, with whatever it finds in the project.
        #[test]
        fn a_tool_that_starts_git_writes_only_in_the_repository() {
            struct Clear;
            impl Drop for Clear {
                fn drop(&mut self) {
                    TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = None);
                }
            }
            let _clear = Clear;
            let Some((dir, root)) = planted("tool") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let mine = dir.0.join("mine");
            fs::write(&mine, "mine\n").unwrap();
            let config = fs::read_to_string(root.join(".git/config")).unwrap();
            let tool = dir.0.join("tool.sh");
            fs::write(&tool, format!("#!/bin/sh\ngit rev-parse HEAD || exit 9\npwd\necho $SHOWN\ngit update-ref refs/remotes/x/y HEAD || exit 8\necho no > '{}'\ngit config a.b c\nexit 0\n", mine.display())).unwrap();
            fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            let run = || {
                let mut cmd = Command::new(&tool);
                cmd.current_dir(&root).env("SHOWN", "shown").env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_SYSTEM", "/dev/null");
                contain_tool(&cmd, &root)
            };
            TEST_CONTEXT.with_borrow_mut(|ctx| *ctx = Some(Ctx { app_data: dir.0.join("none"), pairing: false }));
            assert_eq!(run().unwrap().get_program(), tool.as_os_str(), "no phone turn, no sandbox");
            let ctx = exposed_ctx(&dir, &root);
            TEST_CONTEXT.with_borrow_mut(|own| *own = Some(ctx.clone()));
            let out = run().unwrap().output().unwrap();
            let said = String::from_utf8_lossy(&out.stdout).into_owned();
            assert!(out.status.success(), "{said}{}", String::from_utf8_lossy(&out.stderr));
            assert!(said.contains("shown") && said.contains(fs::canonicalize(&root).unwrap().to_str().unwrap()), "{said}");
            assert_eq!(fs::read_to_string(&mine).unwrap(), "mine\n");
            assert_eq!(fs::read_to_string(root.join(".git/config")).unwrap(), config);

            // Another repository's objects behind a link.
            let store = root.join(".git/objects");
            for name in ["zz", "pack/pack-x.pack", "info/packs"] {
                let link = store.join(name);
                fs::create_dir_all(link.parent().unwrap()).unwrap();
                std::os::unix::fs::symlink(&mine, &link).unwrap();
                assert!(run().unwrap_err().contains("is a link"), "{name}");
                assert!(contain_with(&desktop_git(&root, &["log"]), &ctx).unwrap_err().contains("is a link"), "{name}");
                fs::remove_file(&link).unwrap();
            }
            assert!(contain_with(&desktop_git(&root, &["log"]), &ctx).is_ok());
        }

        /// The person's settings may lie in more than one file.
        #[test]
        fn the_files_that_the_persons_settings_name_are_read() {
            let Some((dir, root)) = planted("persons-files") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let ctx = exposed_ctx(&dir, &root);
            let base = fs::canonicalize(&dir.0).unwrap();
            fs::write(base.join("global"), format!("[include]\n\tpath = more\n[includeIf \"gitdir:/nowhere/\"]\n\tpath = {}\n", base.join("other").display())).unwrap();
            fs::write(base.join("more"), format!("[core]\n\texcludesFile = {}\n", base.join("ignored").display())).unwrap();
            fs::write(base.join("other"), "").unwrap();
            fs::write(base.join("ignored"), "*.secret\n").unwrap();
            fs::write(base.join("private"), "x\n").unwrap();
            assert!(git(&root, &["config", "core.attributesFile", base.join("private").to_str().unwrap()]));
            fs::write(root.join("b.secret"), "x\n").unwrap();
            fs::write(root.join("b.txt"), "x\n").unwrap();
            let step = |args: &[&str]| {
                let mut cmd = desktop_git(&root, args);
                cmd.env("GIT_CONFIG_GLOBAL", base.join("global"));
                contain_with(&cmd, &ctx)
            };
            // A list that only the project's settings name is not opened, and nothing is staged without it.
            let profile = step(&["ls-files"]).unwrap().get_args().nth(1).unwrap().to_string_lossy().into_owned();
            assert!(step(&["add", "-A"]).unwrap_err().contains("core.attributesFile"));
            assert!(git(&root, &["config", "--unset", "core.attributesFile"]));
            let mut add = step(&["add", "-A"]).unwrap();
            let out = add.output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let staged = desktop_git(&root, &["ls-files"]).output().unwrap();
            let staged = String::from_utf8(staged.stdout).unwrap();
            assert!(staged.contains("b.txt") && !staged.contains("b.secret"), "{staged}");
            let named = |name: &str| profile.contains(&format!("{}\"", base.join(name).display()));
            assert!(named("global") && named("more") && named("other") && named("ignored"));
            assert!(!named("private"), "the project's settings open a file outside it");
        }

        /// Where Git looks when no setting names a list, through a link, as a folder of dotfiles has it.
        #[test]
        fn the_list_that_no_setting_names_is_read_too() {
            let Some((dir, root)) = planted("default-list") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let ctx = exposed_ctx(&dir, &root);
            let base = fs::canonicalize(&dir.0).unwrap();
            fs::create_dir_all(base.join("dotfiles")).unwrap();
            fs::create_dir_all(base.join("xdg/git")).unwrap();
            fs::write(base.join("dotfiles/ignore"), "*.secret\n").unwrap();
            std::os::unix::fs::symlink("../../dotfiles/ignore", base.join("xdg/git/ignore")).unwrap();
            fs::write(root.join("b.secret"), "x\n").unwrap();
            let mut add = desktop_git(&root, &["add", "-A"]);
            add.env("XDG_CONFIG_HOME", base.join("xdg"));
            let out = contain_with(&add, &ctx).unwrap().output().unwrap();
            assert!(out.status.success() && out.stderr.is_empty(), "{}", String::from_utf8_lossy(&out.stderr));
            let staged = desktop_git(&root, &["ls-files"]).output().unwrap();
            assert!(!String::from_utf8(staged.stdout).unwrap().contains("b.secret"));
        }

        /// Fetch and push go where they should, and nowhere else on this Mac.
        #[test]
        fn a_fetch_and_a_push_write_only_in_the_repository() {
            let Some((dir, root)) = planted("network") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let up = dir.0.join("up.git");
            assert!(git(&dir.0, &["clone", "-q", "--bare", root.to_str().unwrap(), up.to_str().unwrap()]));
            assert!(git(&root, &["remote", "add", "origin", up.to_str().unwrap()]));
            let ctx = exposed_ctx(&dir, &root);
            let ok = |args: &[&str]| {
                let mut cmd = contain_with(&desktop_git(&root, args), &ctx).unwrap();
                assert_eq!(cmd.get_program(), crate::phone_sandbox::SANDBOX_EXEC, "{args:?}");
                let out = cmd.output().unwrap();
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            };
            let head = |at: &Path, name: &str| {
                let out = desktop_git(at, &["rev-parse", "--verify", "--quiet", name]).env("GIT_DIR", if at == up { at.to_path_buf() } else { at.join(".git") }).output().unwrap();
                String::from_utf8(out.stdout).unwrap().trim().to_string()
            };
            let branch = String::from_utf8(desktop_git(&root, &["symbolic-ref", "HEAD"]).output().unwrap().stdout).unwrap().trim().to_string();
            ok(&["fetch"]);
            assert!(root.join(".git/FETCH_HEAD").exists());
            ok(&["fetch", "--no-tags", "--depth", "1", "origin"]);
            fs::write(root.join("a.txt"), "to send\n").unwrap();
            assert!(git(&root, &["commit", "-q", "-a", "-m", "to send"]));
            ok(&["push", "origin", &format!("{branch}:refs/heads/sent")]);
            assert_eq!(head(&up, "refs/heads/sent"), head(&root, "HEAD"));
            assert_eq!(head(&root, "refs/remotes/origin/sent"), head(&root, "HEAD"));
            ok(&["fetch", "origin", "--", "+refs/heads/sent:refs/remotes/origin/again"]);
            // Links where a phone turn can put them.
            let mine = dir.0.join("mine");
            fs::write(&mine, "mine\n").unwrap();
            let far = dir.0.join("far");
            fs::create_dir_all(&far).unwrap();
            for (name, to) in [("FETCH_HEAD", &mine), ("logs/refs/remotes/origin/sent", &mine), ("refs/remotes/origin", &far)] {
                let link = root.join(".git").join(name);
                fs::create_dir_all(link.parent().unwrap()).unwrap();
                let _ = fs::remove_file(&link).or_else(|_| fs::remove_dir_all(&link));
                std::os::unix::fs::symlink(to, &link).unwrap();
                fs::write(root.join("a.txt"), name).unwrap();
                run(&ctx, &root, &["fetch"]);
                run(&ctx, &root, &["push", "origin", &format!("{branch}:refs/heads/sent")]);
                assert_eq!(fs::read_to_string(&mine).unwrap(), "mine\n", "{name}");
                assert_eq!(fs::read_dir(&far).unwrap().count(), 0, "{name}");
                fs::remove_file(&link).unwrap();
            }
            let unknown = [&["cherry-pick", "HEAD"][..], &["rebase", "HEAD"], &["config", "user.name", "x"], &["remote", "add", "x", "y"], &["gc"], &["checkout", "--track", "origin/x"], &["merge", "topic"]];
            for args in unknown.into_iter().chain([&["pull"][..], &["push", "-u", "origin", "HEAD"]]) {
                assert!(contain_with(&desktop_git(&root, args), &ctx).is_err(), "{args:?}");
            }
            // What the helpers of the person need: `ssh` shares its connection through a socket.
            let step = contain_with(&desktop_git(&root, &["fetch"]), &ctx).unwrap();
            assert!(!step.get_envs().any(|(key, value)| key == "SSH_AUTH_SOCK" && value.is_none()), "the agent of the person is out of reach");
            let profile = step.get_args().nth(1).unwrap().to_owned();
            let place = tempfile::Builder::new().prefix("so").tempdir_in("/tmp").unwrap();
            let socket = place.path().join("s");
            let quiet = std::process::Stdio::null;
            let mut agent = Command::new(crate::phone_sandbox::SANDBOX_EXEC).arg("-p").arg(&profile).args(["/usr/bin/ssh-agent", "-D", "-a"]).arg(&socket).stdout(quiet()).stderr(quiet()).spawn().unwrap();
            let mut there = false;
            for _ in 0..60 {
                there = there || socket.exists();
                if there {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            let _ = agent.kill();
            let _ = agent.wait();
            assert!(there, "no socket could be made");
            let file = Command::new(crate::phone_sandbox::SANDBOX_EXEC).arg("-p").arg(&profile).arg("/usr/bin/touch").arg(place.path().join("f")).output().unwrap();
            assert!(!file.status.success());
        }

        /// Branch settings and worktrees, as the app asks for them, and what the rules for that leave out.
        #[test]
        fn branches_and_worktrees_are_changed_in_the_sandbox() {
            let Some((dir, root)) = planted("settings") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            assert!(git(&root, &["config", "remote.origin.url", "https://example.invalid/x"]));
            assert!(git(&root, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]));
            assert!(git(&root, &["update-ref", "refs/remotes/origin/there", "HEAD"]));
            let ctx = exposed_ctx(&dir, &root);
            let ok = |at: &Path, args: &[&str]| {
                let cmd = contain_with(&desktop_git(at, args), &ctx).unwrap();
                assert_eq!(cmd.get_program(), crate::phone_sandbox::SANDBOX_EXEC, "{args:?}");
                let out = { let mut cmd = cmd; cmd.output().unwrap() };
                assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
                // Git can say that it could not write the settings, and still end well.
                assert!(!String::from_utf8_lossy(&out.stderr).lines().any(|line| line.starts_with("error:") || line.starts_with("warning:")), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
                String::from_utf8(out.stdout).unwrap().trim().to_string()
            };
            let config = || fs::read_to_string(root.join(".git/config")).unwrap();
            ok(&root, &["branch", "--track", "--", "there", "origin/there"]);
            assert!(config().contains("[branch \"there\"]"));
            ok(&root, &["branch", "-m", "there", "moved"]);
            assert!(config().contains("[branch \"moved\"]") && !config().contains("[branch \"there\"]"));
            ok(&root, &["branch", "-D", "--", "moved"]);
            assert!(!config().contains("[branch \"moved\"]"));

            let tree = dir.0.join("trees").join("one");
            fs::create_dir_all(tree.parent().unwrap()).unwrap();
            let tree = fs::canonicalize(tree.parent().unwrap()).unwrap().join("one");
            let name = tree.to_str().unwrap();
            assert!(contain_with(&desktop_git(&root, &["worktree", "add", "--no-track", "-b", "mc/one", "--", name, "HEAD"]), &ctx).is_err());
            ok(&root, &["worktree", "add", "--no-checkout", "--no-track", "-b", "mc/one", "--", name, "HEAD"]);
            assert!(!tree.join("a.txt").exists());
            // The tree lies outside the project, and shares the git folder that the phone could write.
            ok(&tree, &["reset", "--hard"]);
            assert!(tree.join("a.txt").exists());
            ok(&tree, &["branch", "-m", "mc/two"]);
            assert!(git(&root, &["show-ref", "--verify", "--quiet", "refs/heads/mc/two"]));
            let outside = dir.0.join("mine");
            fs::write(&outside, "mine\n").unwrap();
            let log = root.join(".git/logs/refs/heads/mc/two");
            fs::create_dir_all(log.parent().unwrap()).unwrap();
            let _ = fs::remove_file(&log);
            std::os::unix::fs::symlink(&outside, &log).unwrap();
            fs::write(tree.join("a.txt"), "x\n").unwrap();
            run(&ctx, &tree, &["commit", "-a", "-m", "x"]);
            assert_eq!(fs::read_to_string(&outside).unwrap(), "mine\n");
            fs::remove_file(&log).unwrap();
            // Another folder, or one of another repository, does not go this way.
            let other = dir.0.join("other");
            fs::create_dir_all(&other).unwrap();
            assert!(contain_with(&desktop_git(&root, &["worktree", "remove", "--force", "--", other.to_str().unwrap()]), &ctx).is_err());
            // One that only says so, and the project itself.
            fs::copy(tree.join(".git"), other.join(".git")).unwrap();
            for named in [&other, &root] {
                let refused = contain_with(&desktop_git(&root, &["worktree", "remove", "--force", "--", named.to_str().unwrap()]), &ctx).unwrap_err();
                assert!(refused.contains("is not a worktree of this repository"), "{refused}");
            }
            // One of another repository.
            let far = dir.0.join("far");
            assert!(git(&dir.0, &["clone", "-q", root.to_str().unwrap(), far.to_str().unwrap()]));
            assert!(git(&far, &["worktree", "add", "-q", "../far-tree"]));
            let far_tree = fs::canonicalize(dir.0.join("far-tree")).unwrap();
            let refused = contain_with(&desktop_git(&root, &["worktree", "remove", "--force", "--", far_tree.to_str().unwrap()]), &ctx).unwrap_err();
            assert!(refused.contains("is not a worktree of this repository"), "{refused}");
            // One whose folder is gone already.
            let gone = tree.with_file_name("gone");
            ok(&root, &["worktree", "add", "--no-checkout", "--no-track", "-b", "mc/gone", "--", gone.to_str().unwrap(), "HEAD"]);
            fs::remove_dir_all(&gone).unwrap();
            ok(&root, &["worktree", "remove", "--force", "--", gone.to_str().unwrap()]);
            assert!(!root.join(".git/worktrees/gone").exists());
            assert!(contain_with(&desktop_git(&root, &["worktree", "remove", "--force", "--", gone.to_str().unwrap()]), &ctx).unwrap_err().contains("is not a worktree"));
            ok(&root, &["worktree", "remove", "--force", "--", name]);
            assert!(!tree.exists() && !root.join(".git/worktrees/one").exists() && other.exists());

            // Only Git starts where the settings can be written.
            let ran = root.join("ran-program");
            let alias = format!("alias.zz=!touch {}", ran.display());
            let step = contain_with(&desktop_git(&root, &["branch", "-D", "--", "none"]), &ctx).unwrap();
            let profile = step.get_args().nth(1).unwrap().to_owned();
            let under = |program: &str, args: &[&str]| {
                Command::new(crate::phone_sandbox::SANDBOX_EXEC).arg("-p").arg(&profile).arg(program).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_SYSTEM", "/dev/null").current_dir(&root).output().unwrap().status.success()
            };
            // Never the launcher, which would open a dialog.
            let program = step.get_args().nth(2).unwrap().to_str().unwrap().to_owned();
            assert_ne!(program, SHIM);
            assert!(under(&program, &["--version"]), "control: Git itself starts");
            under(&program, &["-c", &alias, "zz"]);
            assert!(!ran.exists() && !under("/usr/bin/touch", &[ran.to_str().unwrap()]));
        }

        /// With a key made here. No filter or hook of the commit sees it, and without it nothing is left behind.
        #[test]
        fn a_commit_is_signed_in_a_step_of_its_own() {
            let Some((dir, root)) = planted("signed") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            // Where the sandbox lets nothing be read, like `~/.ssh`.
            let keys = dir.0.join("appdata/keys");
            let ctx = exposed_ctx(&dir, &root);
            fs::create_dir_all(&keys).unwrap();
            let key = keys.join("id");
            let made = Command::new("/usr/bin/ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "t", "-f"]).arg(&key).status();
            assert!(made.is_ok_and(|status| status.success()));
            let public = fs::read_to_string(key.with_extension("pub")).unwrap();
            let signers = dir.0.join("signers");
            fs::write(&signers, format!("t@t {public}")).unwrap();
            let hooks = dir.0.join("owner-hooks");
            fs::create_dir_all(&hooks).unwrap();
            let hook = hooks.join("pre-commit");
            fs::write(&hook, format!("#!/bin/sh\ncat '{}' > seen 2>/dev/null\necho ran >> hooked\n", key.display())).unwrap();
            fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            for (name, value) in [
                ("commit.gpgsign", "true"), ("gpg.format", "ssh"), ("user.signingkey", key.to_str().unwrap()),
                ("gpg.ssh.allowedSignersFile", signers.to_str().unwrap()), ("core.hooksPath", hooks.to_str().unwrap()),
            ] {
                assert!(git(&root, &["config", name, value]));
            }
            let git_run = |args: &[&str], input: Option<&[u8]>, env: &[(&str, &str)]| {
                let mut cmd = desktop_git(&root, args);
                cmd.envs(env.iter().copied());
                let mut child = contain_with(&cmd, &ctx)?
                    .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
                    .spawn().map_err(|e| e.to_string())?;
                std::io::Write::write_all(&mut child.stdin.take().unwrap(), input.unwrap_or_default()).map_err(|e| e.to_string())?;
                let out = child.wait_with_output().map_err(|e| e.to_string())?;
                if out.status.success() { Ok(out.stdout) } else { Err(String::from_utf8_lossy(&out.stderr).into_owned()) }
            };
            let said = |args: &[&str]| String::from_utf8(git_run(args, None, &[]).unwrap()).unwrap().trim().to_string();
            fs::write(root.join("a.txt"), "signed\n").unwrap();
            said(&["add", "a.txt"]);
            let parent = said(&["rev-parse", "HEAD"]);
            crate::git_sign::commit(&git_run, &["commit", "--cleanup=strip", "-m", "Subject\n\nBody \u{e4}"]).unwrap();
            assert!(git(&root, &["verify-commit", "HEAD"]), "not signed, or not by the key");
            assert_eq!(said(&["log", "-1", "--format=%P|%an|%ae|%B"]), format!("{parent}|t|t@t|Subject\n\nBody \u{e4}"));
            assert_eq!(said(&["status", "--porcelain", "--untracked-files=no"]), "");
            assert!(root.join("hooked").exists(), "the hook did not run");
            assert_eq!(fs::read_to_string(root.join("seen")).unwrap(), "", "a hook could read the key");
            // Without the key the branch is where it was, and the change still staged.
            fs::rename(&key, keys.join("gone")).unwrap();
            fs::write(root.join("a.txt"), "again\n").unwrap();
            said(&["add", "a.txt"]);
            let before = said(&["rev-parse", "HEAD"]);
            assert!(crate::git_sign::commit(&git_run, &["commit", "--amend", "-m", "x"]).is_err());
            assert_eq!(said(&["rev-parse", "HEAD"]), before);
            assert_eq!(said(&["diff", "--cached", "--name-only"]), "a.txt");
            // The step may write objects and nothing else.
            let step = contain_with(&desktop_git(&root, &["commit-tree", "-S", "HEAD^{tree}", "-m", "x"]), &ctx).unwrap();
            let profile = step.get_args().nth(1).unwrap().to_owned();
            let top = fs::canonicalize(&root).unwrap();
            let touch = |rel: &str| Command::new(crate::phone_sandbox::SANDBOX_EXEC).arg("-p").arg(&profile).arg("/usr/bin/touch").arg(top.join(rel)).output().unwrap().status.success();
            assert!(touch(".git/objects/probe"));
            for rel in ["a.txt", ".git/HEAD", ".git/refs/heads/probe", ".git/objects/info/alternates", ".git/config"] {
                assert!(!touch(rel), "{rel}");
            }
        }

        /// The key is only in an agent, which this test starts and ends.
        #[test]
        fn a_key_in_an_agent_signs_and_nothing_else_reaches_the_agent() {
            let Some((dir, root)) = planted("signedagent") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            struct Agent(std::process::Child);
            impl Drop for Agent {
                fn drop(&mut self) {
                    let _ = self.0.kill();
                    let _ = self.0.wait();
                }
            }
            // The name of a socket may not be long.
            let place = tempfile::Builder::new().prefix("as").tempdir_in("/tmp").unwrap();
            let socket = place.path().join("agent");
            let quiet = std::process::Stdio::null;
            let _agent = Agent(Command::new("/usr/bin/ssh-agent").arg("-D").arg("-a").arg(&socket).stdout(quiet()).stderr(quiet()).spawn().unwrap());
            for _ in 0..100 {
                if socket.exists() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            let key = place.path().join("k");
            assert!(Command::new("/usr/bin/ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "t", "-f"]).arg(&key).status().unwrap().success());
            assert!(Command::new("/usr/bin/ssh-add").arg("-q").arg(&key).env("SSH_AUTH_SOCK", &socket).status().unwrap().success());
            fs::remove_file(&key).unwrap();
            let public = fs::read_to_string(key.with_extension("pub")).unwrap();
            for (name, value) in [("gpg.format", "ssh"), ("user.signingkey", &format!("key::{}", public.trim()))] {
                assert!(git(&root, &["config", name, value]));
            }
            let ctx = exposed_ctx(&dir, &root);
            let step = |args: &[&str]| {
                let mut cmd = desktop_git(&root, args);
                cmd.env("SSH_AUTH_SOCK", &socket);
                contain_with(&cmd, &ctx).unwrap()
            };
            let out = step(&["commit-tree", "-S", "HEAD^{tree}", "-m", "x"]).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let made = run(&ctx, &root, &["cat-file", "commit", String::from_utf8(out.stdout).unwrap().trim()]);
            assert!(String::from_utf8_lossy(&made.stdout).contains("BEGIN SSH SIGNATURE"));
            // Under the rules of any other step the agent is out of reach, also for one that knows its name.
            let asks = |args: &[&str]| {
                let profile = step(args).get_args().nth(1).unwrap().to_owned();
                Command::new(crate::phone_sandbox::SANDBOX_EXEC).arg("-p").arg(&profile).args(["/usr/bin/ssh-add", "-l"]).env("SSH_AUTH_SOCK", fs::canonicalize(&socket).unwrap()).output().unwrap().status.success()
            };
            assert!(asks(&["commit-tree", "-S", "HEAD^{tree}", "-m", "x"]));
            assert!(!asks(&["add", "-A"]));
        }

        /// The steps of `checkpoint::turn::capture_workspace` and `forget_turns`, with their arguments.
        #[test]
        fn a_whole_checkpoint_is_made_read_and_forgotten_in_the_sandbox() {
            let Some((dir, root)) = planted("wholecheckpoint") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let linked = dir.0.join("linked-tree");
            assert!(git(&root, &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "side"]));
            for (n, top) in [&root, &linked].into_iter().enumerate() {
                let ctx = exposed_ctx(&dir, top);
                fs::write(top.join("new.txt"), "new\n").unwrap();
                let index = dir.0.join(format!("checkpoint-index-{n}"));
                let step = |args: &[&str]| {
                    let durable = ["-c", "core.fsync=objects,reference", "-c", "core.fsyncMethod=fsync"];
                    let mut cmd = desktop_git(top, &[&durable[..], args].concat());
                    identity(&mut cmd);
                    cmd.env("GIT_INDEX_FILE", &index);
                    let cmd = contain_with(&cmd, &ctx).unwrap().output().unwrap();
                    assert!(cmd.status.success(), "{args:?}: {}", String::from_utf8_lossy(&cmd.stderr));
                    String::from_utf8(cmd.stdout).unwrap().trim().to_string()
                };
                let name = format!("{}s{n}/t/before", crate::desktop_compatibility::CHECKPOINT_REFS);
                step(&["read-tree", "HEAD"]);
                step(&["add", "-A", "--", "."]);
                let tree = step(&["write-tree"]);
                let commit = step(&["commit-tree", &tree, "-m", "x"]);
                step(&["update-ref", &name, &commit]);
                assert_eq!(step(&["cat-file", "blob", &format!("{name}:new.txt")]), "new");
                step(&["update-ref", "-d", &name]);
                assert!(!git(top, &["show-ref", "--verify", "--quiet", &name]));
            }
        }

        /// A phone turn can leave links in `refs` and `logs`. A checkpoint must not write where they lead.
        #[test]
        fn a_checkpoint_does_not_follow_a_link_out_of_the_project() {
            let Some((dir, root)) = planted("checkpointlink") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            let ctx = exposed_ctx(&dir, &root);
            let outside = dir.0.join("outside");
            fs::create_dir_all(&outside).unwrap();
            fs::write(outside.join("log"), "mine\n").unwrap();
            // First without a link, so that a refusal below is because of the link.
            let plain = run(&ctx, &root, &["update-ref", crate::desktop_compatibility::TEST_CHECKPOINT_REF, "HEAD"]);
            assert!(plain.status.success(), "{}", String::from_utf8_lossy(&plain.stderr));
            fs::remove_dir_all(root.join(".git").join(crate::desktop_compatibility::CHECKPOINT_NAMESPACE)).unwrap();
            std::os::unix::fs::symlink(&outside, root.join(".git").join(crate::desktop_compatibility::CHECKPOINT_NAMESPACE)).unwrap();
            fs::create_dir_all(root.join(".git/logs")).unwrap();
            let _ = fs::remove_file(root.join(".git/logs/HEAD"));
            std::os::unix::fs::symlink(outside.join("log"), root.join(".git/logs/HEAD")).unwrap();
            let commit = run(&ctx, &root, &["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "x"]);
            assert!(commit.status.success(), "{}", String::from_utf8_lossy(&commit.stderr));
            let commit = String::from_utf8(commit.stdout).unwrap();
            assert!(!run(&ctx, &root, &["update-ref", crate::desktop_compatibility::TEST_CHECKPOINT_REF, commit.trim()]).status.success());
            run(&ctx, &root, &["update-ref", "-m", "x", "HEAD", commit.trim()]);
            let names: Vec<_> = fs::read_dir(&outside).unwrap().map(|e| e.unwrap().file_name()).collect();
            assert_eq!(names, ["log"]);
            assert_eq!(fs::read_to_string(outside.join("log")).unwrap(), "mine\n");
        }

        /// `cargo test --lib measure_sandbox_overhead -- --ignored --nocapture`
        #[test]
        #[ignore]
        fn measure_sandbox_overhead() {
            let Some((dir, root)) = planted("measure") else { return };
            assert!(git(&root, &["update-index", "--force-remove", "vend"]));
            fs::remove_dir_all(root.join("vend")).unwrap();
            let ctx = exposed_ctx(&dir, &root);
            let n = 40;
            for args in [&["status", "--porcelain"][..], &["add", "-A", "--", "."], &["diff", "--numstat", "HEAD"]] {
                let time = |wrap: bool| {
                    let start = std::time::Instant::now();
                    for _ in 0..n {
                        let cmd = desktop_git(&root, args);
                        let mut cmd = if wrap { contain_with(&cmd, &ctx).unwrap() } else { cmd.into() };
                        cmd.output().unwrap();
                    }
                    start.elapsed().as_secs_f64() * 1000.0 / n as f64
                };
                time(true);
                let (plain, boxed) = (time(false), time(true));
                println!("{args:?}: plain {plain:.1} ms, sandboxed {boxed:.1} ms, +{:.1} ms", boxed - plain);
            }
        }

        #[test]
        fn the_git_profile_has_no_network_and_keeps_the_phone_denies() {
            let Some((dir, root)) = planted("profile") else {
                eprintln!("git unavailable; skipping");
                return;
            };
            let ctx = exposed_ctx(&dir, &root);
            let cmd = desktop_git(&root, &["status"]);
            let wrapped = contain_with(&cmd, &ctx).unwrap();
            let args: Vec<String> = wrapped.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            let profile = &args[1];
            assert!(profile.trim_end().ends_with("(deny network*)"));
            assert!(profile.contains(".ssh") && profile.contains("(deny file-write*"));
        }
    }

    /// V1/V2: a contained git command (hooks, filters, credential helpers) is its own TCC-responsible
    /// process, with and without a context.
    #[test]
    #[cfg(target_os = "macos")]
    fn contained_commands_are_spawned_disclaimed() {
        use crate::disclaim::testing::{reporter, responsible_of_child};
        let dir = Dir::new("disclaim");
        let ctx = Ctx { app_data: dir.0.clone(), pairing: true };
        // Not in a repository: `contain` hands back a plain copy, which must still disclaim.
        for mut copy in [contain_with(&reporter(), &ctx).unwrap(), contain(&reporter()).unwrap()] {
            let (pid, responsible) = responsible_of_child(&mut copy);
            assert_eq!(responsible, pid, "a contained command inherited the app's responsibility");
            assert_ne!(responsible, std::process::id());
        }
    }

    /// V1: the contained git profile denies the microphone, the camera and the CoreAudio HAL, and a process
    /// under it really cannot reach them.
    #[test]
    #[cfg(target_os = "macos")]
    fn the_git_profile_denies_the_microphone_camera_and_audio_services() {
        let Some((dir, root)) = planted("media") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        assert!(git(&root, &["update-index", "--force-remove", "vend"]));
        let ctx = exposed_ctx(&dir, &root);
        let cmd = desktop_git(&root, &["status", "--porcelain"]);
        let wrapped = contain_with(&cmd, &ctx).unwrap();
        assert_eq!(wrapped.get_program(), crate::phone_sandbox::SANDBOX_EXEC);
        let args: Vec<String> = wrapped.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        let profile = &args[1];
        for rule in crate::phone_sandbox::MEDIA_CAPTURE_DENIES {
            assert!(profile.contains(rule), "{rule}");
        }
        let Some(bin) = crate::phone_sandbox::audio_probe::compile(&dir.0) else { return };
        let mut probe = Command::new(crate::phone_sandbox::SANDBOX_EXEC);
        probe.arg("-p").arg(profile).arg(&bin).current_dir(&root);
        crate::phone_sandbox::audio_probe::assert_denied(&crate::phone_sandbox::audio_probe::run(&mut probe));
    }

    /// P4: hooks a phone turn could have written do not run on an owner commit.
    #[test]
    fn owner_commit_skips_worktree_defined_hooks_in_a_phone_project() {
        let Some((dir, root)) = planted("hooks") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        assert!(git(&root, &["update-index", "--force-remove", "vend"]));
        let ctx = exposed_ctx(&dir, &root);
        let marker = dir.0.join("hook-ran");
        let write_hook_for = |folder: &Path, marker: &Path| {
            fs::create_dir_all(folder).unwrap();
            let hook = folder.join("pre-commit");
            fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", marker.display())).unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let write_hook = |folder: &Path| write_hook_for(folder, &marker);
        let commit = |ctx: &Ctx| {
            fs::write(root.join("a.txt"), format!("{:?}\n", std::time::Instant::now())).unwrap();
            assert!(git(&root, &["add", "a.txt"]));
            let cmd = desktop_git(&root, &["commit", "-q", "-m", "x"]);
            let out = contain_with(&cmd, ctx).unwrap().output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        // husky-style: hooksPath into the worktree.
        write_hook(&root.join(".husky/_"));
        assert!(git(&root, &["config", "core.hooksPath", ".husky/_"]));
        assert!(hooks_skipped(&fs::canonicalize(&root).unwrap(), None));
        commit(&ctx);
        assert!(!marker.exists(), "a worktree hook ran on the owner's commit");
        // Control: with no phone exposure the same hook runs.
        let off = Ctx { pairing: false, ..ctx.clone() };
        commit(&off);
        assert!(marker.exists(), "control: hooks run when no phone turn could have written them");
        let _ = fs::remove_file(&marker);
        // A hooks folder outside the project is the owner's: it runs, in the sandbox.
        let outside = dir.0.join("owner-hooks");
        let inside = root.join("hook-ran-here");
        write_hook_for(&outside, &inside);
        assert!(git(&root, &["config", "core.hooksPath", outside.to_str().unwrap()]));
        commit(&ctx);
        assert!(inside.exists(), "an owner hooks folder outside the project should still run");
        // What it starts from the project can do no more than the phone turn that wrote it.
        write_hook(&outside);
        fs::write(root.join("a.txt"), "again\n").unwrap();
        assert!(git(&root, &["add", "a.txt"]));
        let refused = contain_with(&desktop_git(&root, &["commit", "-q", "-m", "x"]), &ctx).unwrap().output().unwrap();
        assert!(!refused.status.success() && !marker.exists());
        // The default `.git/hooks` with a framework stub (pre-commit, lefthook) is skipped too.
        assert!(git(&root, &["config", "--unset", "core.hooksPath"]));
        write_hook(&root.join(".git/hooks"));
        commit(&ctx);
        assert!(!marker.exists(), "a .git/hooks stub that dispatches to the worktree ran");
    }

    // ---- Round 12: the split pull, the other owner commands, fail-closed.

    #[test]
    fn only_the_two_fetch_head_merges_are_contained() {
        assert!(is_contained(&["merge", "--ff-only", "FETCH_HEAD"]));
        assert!(is_contained(&["--no-pager", "-C", "/p", "merge", "--no-edit", "--ff", "FETCH_HEAD"]));
        assert!(!is_contained(&["merge", "--ff-only", "origin/main"]));
        assert!(!is_contained(&["merge", "--no-edit", "FETCH_HEAD"]));
        assert!(!is_contained(&["merge", "--ff-only", "FETCH_HEAD", "--", "x"]));
        assert!(!is_contained(&["pull", "--ff-only"]));
    }

    /// A project with a committed gitlink `vend` (hostile nested repo, dirty), a branch `side` that
    /// diverges from it, and a bare upstream `up.git` one commit ahead. Returns the default branch name.
    fn diverged(tag: &str) -> Option<(Dir, PathBuf, String)> {
        let (dir, root) = planted(tag)?;
        if !git(&root, &["commit", "-q", "-m", "gl"]) {
            return None;
        }
        let branch = String::from_utf8_lossy(&Command::new("git").args(["rev-parse", "--abbrev-ref", "HEAD"]).current_dir(&root).output().ok()?.stdout).trim().to_string();
        let up = dir.0.join("up.git");
        if !git(&dir.0, &["clone", "-q", "--bare", root.to_str()?, up.to_str()?]) || !git(&root, &["remote", "add", "origin", up.to_str()?]) {
            return None;
        }
        if !git(&root, &["fetch", "-q", "origin"]) || !git(&root, &["branch", "-q", "--set-upstream-to", &format!("origin/{branch}")]) {
            return None;
        }
        // Upstream gains b.txt.
        let other = dir.0.join("other");
        if !git(&dir.0, &["clone", "-q", up.to_str()?, other.to_str()?]) {
            return None;
        }
        fs::write(other.join("b.txt"), "b\n").ok()?;
        if !(git(&other, &["add", "b.txt"]) && git(&other, &["commit", "-q", "-m", "up"]) && git(&other, &["push", "-q", "origin", "HEAD"])) {
            return None;
        }
        // `side` diverges from the project's branch.
        if !git(&root, &["branch", "side"]) {
            return None;
        }
        fs::write(root.join("s.txt"), "s\n").ok()?;
        if !(git(&root, &["add", "s.txt"]) && git(&root, &["commit", "-q", "-m", "main-only"])) {
            return None;
        }
        let _ = fs::remove_file(dir.0.join("ran"));
        fs::write(root.join("vend/f.txt"), "changed again\n").ok()?;
        Some((dir, root, branch))
    }

    /// The owner-side `fetch` of a split pull, with the hardening flags, runs no nested filter.
    #[test]
    fn owner_fetch_does_not_enter_a_gitlinked_repo() {
        let Some((dir, root, _)) = diverged("fetch") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let out = desktop_git(&root, &["fetch"]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(!dir.0.join("ran").exists(), "fetch ran the nested repo's filter");
    }

    /// R11-F1 audit: each uncontained owner command, on its own fresh planted repository (one repository
    /// per command: a shared one proves nothing about the later commands), with the desktop's flags.
    /// None was observed to reach the nested filter with git 2.54; this pins that. A failure here means
    /// the command must be contained or split like `pull`.
    #[test]
    fn uncontained_owner_commands_do_not_enter_a_gitlinked_repo() {
        let cases: [(&str, Vec<&str>); 9] = [
            ("branch checkout", vec!["checkout", "side"]),
            ("switch", vec!["switch", "side"]),
            ("checkout -b", vec!["checkout", "-b", "nb"]),
            ("rebase", vec!["rebase", "side"]),
            ("cherry-pick", vec!["cherry-pick", "side"]),
            ("revert", vec!["revert", "--no-edit", "HEAD"]),
            ("worktree add", vec!["worktree", "add", "-q", "-b", "w2", "../wt-audit"]),
            ("commit -a", vec!["commit", "-a", "-q", "-m", "x", "--allow-empty"]),
            ("merge", vec!["merge", "--no-edit", "--ff", "origin/HEAD"]),
        ];
        for (n, (name, args)) in cases.iter().enumerate() {
            let Some((dir, root, _)) = diverged(&format!("audit{n}")) else {
                eprintln!("git unavailable; skipping");
                return;
            };
            let _ = desktop_git(&root, args).output().unwrap();
            assert!(!dir.0.join("ran").exists(), "{name}: ran the nested repo's filter outside any sandbox");
        }
    }

    /// The desktop's split pull, as `fs::git_pull_split` issues it, with the plain `pull` as the control:
    /// the owner's `fetch` never runs a filter, and the merge goes through `contain`.
    #[test]
    fn pull_is_split_and_the_merge_half_is_contained() {
        let Some((dir, root, _)) = diverged("pullsplit") else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let ctx = exposed_ctx(&dir, &root);
        for flags in [&["--ff-only"][..], &["--no-edit", "--ff"][..]] {
            let mut merge = vec!["merge"];
            merge.extend_from_slice(flags);
            merge.push("FETCH_HEAD");
            let cmd = desktop_git(&root, &merge);
            let wrapped = contain_with(&cmd, &ctx).unwrap();
            if cfg!(target_os = "macos") {
                assert_eq!(wrapped.get_program(), crate::phone_sandbox::SANDBOX_EXEC, "{flags:?}: the merge ran outside the sandbox");
            }
        }
        // The old single command, which the split replaces, is not run at all.
        assert!(contain_with(&desktop_git(&root, &["pull", "--ff-only"]), &ctx).unwrap_err().contains("a pull is a fetch and a merge"));
    }

    #[test]
    fn git_lfs_stock_hooks_are_kept() {
        // As git-lfs 3 writes it.
        let text = |name: &str| format!("#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || {{ printf >&2 \"\\n%s\\n\\n\" \"This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '{name}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks').\"; exit 2; }}\ngit lfs {name} \"$@\"\n");
        for name in ["pre-push", "post-checkout", "post-commit", "post-merge"] {
            let own = text(name);
            assert!(stock_hook(name, &own) && stock_hook(name, own.trim_end()), "{name}");
            for changed in [
                own.replace("exit 2; }", "exit 2; }; /tmp/x"),
                own.replace("command -v git-lfs", "command -v git-lfs; /tmp/x"),
                own.replace("'git-lfs' was", "$(/tmp/x) was"),
                format!("{own}/tmp/x\n"),
                format!("{own}\n"),
                own.replace('\n', "\r\n"),
            ] {
                assert!(!stock_hook(name, &changed), "{changed}");
            }
        }
        assert!(!stock_hook("pre-commit", &text("pre-commit")) && !stock_hook("post-merge", &text("pre-push")));
        assert!(stock_hook("pre-push", "#!/bin/sh\ngit lfs pre-push \"$@\"\n") && !stock_hook("post-merge", "#!/bin/sh\ngit lfs post-merge \"$@\"\n"));
        assert!(!stock_hook("pre-commit", "#!/bin/sh\n. \"$(dirname \"$0\")/_/husky.sh\"\nnpx lint-staged\n"));
    }

    #[test]
    fn only_apples_shim_without_the_developer_tools_counts_as_no_git() {
        let dir = Dir::new("shim");
        fs::write(dir.0.join("git"), "").unwrap();
        let own = dir.0.to_str().unwrap();
        let no_tools = || false;
        assert!(is_bare_shim("/bin:/usr/bin:/nowhere".as_ref(), no_tools));
        assert!(!is_bare_shim("/bin:/usr/bin".as_ref(), || true));
        assert!(!is_bare_shim(format!("{own}:/usr/bin").as_ref(), no_tools), "another git comes first");
        assert!(is_bare_shim(format!("/usr/bin:{own}").as_ref(), no_tools), "the shim comes first");
        assert!(!is_bare_shim("/nowhere".as_ref(), no_tools), "plain not-found is reported by the spawn");
    }

    #[cfg(unix)]
    #[test]
    fn a_refused_git_never_runs() {
        let dir = Dir::new("refused");
        let mut cmd = Command::new("/usr/bin/touch");
        cmd.arg(dir.0.join("ran"));
        fail_to_start(&mut cmd);
        assert_eq!(cmd.output().unwrap_err().kind(), std::io::ErrorKind::NotFound);
        assert!(!dir.0.join("ran").exists());
    }

    /// What comes before the tests that a file holds. `mod tests;` near its top names another file.
    fn production(text: &str) -> &str {
        let at = text.match_indices("#[cfg(test)]\nmod ").find(|(at, _)| text[*at..].lines().nth(1).unwrap().ends_with('{'));
        at.map_or(text, |(at, _)| &text[..at])
    }

    /// Only `may_reach` gives leave for the network and the key, and the exempt spawns below use neither. A new one of either kind
    /// has to be looked at, and then written down here.
    #[test]
    fn the_network_and_the_key_have_one_door() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let (mut exempt, mut doors, mut tools, mut files) = (Vec::new(), 0, Vec::new(), vec![src.clone()]);
        while let Some(path) = files.pop() {
            if path.is_dir() {
                files.extend(fs::read_dir(path).unwrap().flatten().map(|entry| entry.path()));
                continue;
            }
            if path.extension().is_none_or(|e| e != "rs") || path.ends_with("tests.rs") || path.ends_with("disclaim.rs") {
                continue;
            }
            let text = fs::read_to_string(&path).unwrap();
            let name = path.strip_prefix(&src).unwrap().display().to_string();
            for line in production(&text).lines() {
                exempt.extend(line.trim().strip_prefix("// git-contain: exempt (").map(|why| format!("{name}: {}", why.split([' ', ')', ':']).next().unwrap())));
                doors += usize::from(line.contains("Leave { dirs"));
                tools.extend(["gh", "glab", "az", "hub", "ssh"].iter().filter(|tool| line.contains(&format!("resolve_gui_binary(\"{tool}\")")) || line.contains(&format!("Command::new(\"{tool}\")"))).map(|tool| format!("{name}: {tool}")));
            }
        }
        exempt.sort();
        tools.sort();
        // In `may_reach`, and for `gh` in a folder without a repository.
        assert_eq!(doors, 2);
        assert_eq!(exempt, [
            "azure_devops.rs: config", "azure_devops.rs: diff", "checkpoint.rs: diff", "checkpoint.rs: rev-parse", "checkpoint/turn.rs: built",
            "fs.rs: check-ignore", "fs.rs: check-ref-format", "fs.rs: clone", "fs.rs: rev-parse",
            "git_harden.rs: config", "git_harden.rs: config", "git_harden.rs: ls-files", "git_harden.rs: reads", "git_harden.rs: reads", "git_harden.rs: rev-parse", "git_harden.rs: rev-parse", "git_harden.rs: config",
            "git_settings.rs: config", "git_settings.rs: names", "git_settings.rs: version", "gitlab.rs: config", "workspace_files.rs: rev-parse",
        ].map(String::from).into_iter().collect::<std::collections::BinaryHeap<_>>().into_sorted_vec());
        // Of `gh`: the look at the login and the token of the person, which have no project, and `gh_run`, which asks `contain_tool`.
        assert_eq!(tools, ["fs.rs: gh", "fs.rs: gh", "inbox_media.rs: gh", "remote_ssh.rs: ssh"]);
    }

    /// The same for the settings: without `harden`, git may take a folder without a `.git` for a repository.
    #[test]
    fn every_git_spawn_is_hardened() {
        let mut files = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
        let (mut bad, mut seen) = (Vec::new(), 0);
        while let Some(path) = files.pop() {
            if path.is_dir() {
                files.extend(fs::read_dir(path).unwrap().flatten().map(|entry| entry.path()));
                continue;
            }
            if path.extension().is_none_or(|e| e != "rs") || path.ends_with("tests.rs") {
                continue;
            }
            let text = fs::read_to_string(&path).unwrap();
            let lines: Vec<&str> = production(&text).lines().collect();
            for (i, line) in lines.iter().enumerate().filter(|(_, line)| line.contains(r#"Command::new("git")"#) && !line.trim_start().starts_with("//")) {
                seen += 1;
                if !lines[i..(i + 6).min(lines.len())].join("\n").contains("harden(") {
                    bad.push(format!("{}:{} {line}", path.display(), i + 1));
                }
            }
        }
        assert!(bad.is_empty() && seen > 10, "{seen}: {bad:?}");
    }

    /// Structural guard: every non-test `Command::new("git")` in the desktop is either passed through
    /// `git_harden::contain` or carries a `git-contain: exempt (why)` note.
    #[test]
    fn every_git_spawn_is_contained_or_marked_exempt() {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, out);
                } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with("tests.rs") {
                    out.push(path);
                }
            }
        }
        let mut files = Vec::new();
        walk(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
        let mut bad = Vec::new();
        for file in files {
            let text = fs::read_to_string(&file).unwrap();
            let production = production(&text);
            let lines: Vec<&str> = production.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if !line.contains(r#"Command::new("git")"#) || line.trim_start().starts_with("//") {
                    continue;
                }
                let before = lines[i.saturating_sub(3)..i].join("\n");
                let after = lines[i..(i + 60).min(lines.len())].join("\n");
                // The helpers that build a command for `contain` at their call sites.
                if before.contains("git-contain: exempt") || after.contains("git_harden::contain(") {
                    continue;
                }
                if file.ends_with("fs.rs") && lines[i.saturating_sub(2)..i].join("").contains("fn git_cmd_hooks") {
                    continue;
                }
                bad.push(format!("{}:{}", file.display(), i + 1));
            }
        }
        assert!(bad.is_empty(), "uncontained git spawns: {bad:?}");
    }
}
