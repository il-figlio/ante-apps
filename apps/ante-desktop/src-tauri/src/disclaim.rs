//! Disclaim TCC responsibility for children that run user or agent code (round 13, V1/V2).
//!
//! Since 0.17.0 the app holds no `audio-input` entitlement: dictation runs in the voice helper, which launchd starts
//! (not the app) and which has its own microphone identity, so nothing here is about the microphone any more.
//! Responsibility is a property of the process for every TCC service, not only the microphone. Without the disclaim
//! attribute macOS attributes a child's access to the "responsible" process, which is the app, so a harness child, a
//! terminal, a plugin or a contained git hook would ride on whatever the owner granted the app (files, Desktop,
//! Documents). Every such spawn goes through [`apply`], which makes the child its own responsible process, so TCC
//! asks (and refuses) for it rather than riding on the app's grants.
//!
//! How: `std::process::Command` has no hook for `posix_spawn` attributes, and responsibility can only
//! be set at spawn time. So `apply` adds a `pre_exec` step that, in the forked child just before the
//! exec, calls `posix_spawnp` with `POSIX_SPAWN_SETEXEC` plus
//! `responsibility_spawnattrs_setdisclaim(attr, 1)`. `SETEXEC` makes `posix_spawn` replace the
//! calling process, exactly like `exec`, so the pid, cwd, stdio, process group, session and the
//! environment `std` already set up are unchanged, and the pid the app records is the program's.
//! A failure (including a missing symbol or an exec error) is returned from `pre_exec`, so the spawn
//! fails closed rather than running with the app's grant.
//!
//! Call `apply` last: it snapshots the program, arguments and environment (the working directory,
//! stdio, process group and session are applied by `std` before the step runs). `std` installs the
//! command's environment only after `pre_exec` steps, so the snapshot is the parent's environment
//! plus the command's overrides; a command that used `env_clear` must call [`apply_cleared`]
//! instead. A bare program name is resolved on the snapshot's `PATH`. Children of a disclaimed process inherit its responsibility, so a `sandbox-exec` wrapper
//! that execs the harness in place, and every shell the harness starts, stay disclaimed.
//! Off macOS this is a no-op.

use std::process::Command;

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_int, c_void, CString, OsStr};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    extern "C" {
        // Private but stable libsystem API (declared in <bsm/audit.h>-adjacent private headers).
        fn responsibility_spawnattrs_setdisclaim(attr: *mut libc::posix_spawnattr_t, disclaim: c_int) -> c_int;
        pub(super) fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
    }

    struct Prepared {
        program: CString,
        argv: Vec<CString>,
        argv_ptrs: Vec<*mut c_char>,
        env: Vec<CString>,
        env_ptrs: Vec<*mut c_char>,
        attr: libc::posix_spawnattr_t,
        error: Option<c_int>,
    }

    // The raw pointers point into `argv`, owned by the same value; it is only used in the forked child.
    unsafe impl Send for Prepared {}
    unsafe impl Sync for Prepared {}

    impl Drop for Prepared {
        fn drop(&mut self) {
            unsafe {
                libc::posix_spawnattr_destroy(&mut self.attr);
            }
        }
    }

    fn cstring(s: &OsStr) -> Option<CString> {
        CString::new(s.as_bytes()).ok()
    }

    fn snapshot_env(cmd: &Command, cleared: bool) -> Option<Vec<CString>> {
        let mut vars: Vec<(std::ffi::OsString, std::ffi::OsString)> =
            if cleared { Vec::new() } else { std::env::vars_os().collect() };
        for (key, value) in cmd.get_envs() {
            vars.retain(|(k, _)| k != key);
            if let Some(value) = value {
                vars.push((key.to_os_string(), value.to_os_string()));
            }
        }
        vars.into_iter()
            .map(|(k, v)| {
                let mut bytes = k.as_bytes().to_vec();
                bytes.push(b'=');
                bytes.extend_from_slice(v.as_bytes());
                CString::new(bytes).ok()
            })
            .collect()
    }

    /// `program` as an absolute-or-relative path: a bare name is looked up on `path` like `execvp`.
    fn resolve(program: &OsStr, path: Option<&OsStr>) -> std::path::PathBuf {
        let program = std::path::Path::new(program);
        if program.components().count() != 1 || program.is_absolute() {
            return program.to_path_buf();
        }
        let default = OsStr::new("/usr/bin:/bin");
        for dir in std::env::split_paths(path.unwrap_or(default)) {
            let dir = if dir.as_os_str().is_empty() { std::path::PathBuf::from(".") } else { dir };
            let candidate = dir.join(program);
            if std::fs::metadata(&candidate).is_ok_and(|m| m.is_file() && std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0) {
                return candidate;
            }
        }
        // Not found: let the exec report ENOENT as `std` would.
        program.to_path_buf()
    }

    pub fn apply(cmd: &mut Command, cleared: bool) {
        let Some(env) = snapshot_env(cmd, cleared) else { return };
        let path_value = env
            .iter()
            .find_map(|e| e.to_bytes().strip_prefix(b"PATH=").map(|v| std::ffi::OsString::from(OsStr::from_bytes(v))));
        let resolved = resolve(cmd.get_program(), path_value.as_deref());
        let program = cstring(resolved.as_os_str());
        let mut argv: Vec<CString> = Vec::new();
        argv.extend(program.clone());
        for arg in cmd.get_args() {
            argv.extend(cstring(arg));
        }
        let mut attr: libc::posix_spawnattr_t = unsafe { std::mem::zeroed() };
        let mut error = None;
        unsafe {
            let rc = libc::posix_spawnattr_init(&mut attr);
            if rc != 0 {
                error = Some(rc);
            } else {
                let rc = libc::posix_spawnattr_setflags(&mut attr, libc::POSIX_SPAWN_SETEXEC as _);
                if rc != 0 {
                    error = Some(rc);
                } else {
                    let rc = responsibility_spawnattrs_setdisclaim(&mut attr, 1);
                    if rc != 0 {
                        error = Some(rc);
                    }
                }
            }
        }
        let program = match program {
            Some(program) if argv.len() == 1 + cmd.get_args().count() => program,
            // An interior NUL: let `spawn` report it the way std does.
            _ => return,
        };
        let mut argv_ptrs: Vec<*mut c_char> = argv.iter().map(|a| a.as_ptr() as *mut c_char).collect();
        argv_ptrs.push(std::ptr::null_mut());
        let mut env_ptrs: Vec<*mut c_char> = env.iter().map(|a| a.as_ptr() as *mut c_char).collect();
        env_ptrs.push(std::ptr::null_mut());
        let prepared = Prepared { program, argv, argv_ptrs, env, env_ptrs, attr, error };
        let _ = (&prepared.argv, &prepared.env);
        unsafe {
            cmd.pre_exec(move || {
                if let Some(code) = prepared.error {
                    return Err(io::Error::from_raw_os_error(code));
                }
                // On success this does not return (SETEXEC replaces the process).
                let rc = libc::posix_spawnp(
                    std::ptr::null_mut::<libc::pid_t>(),
                    prepared.program.as_ptr(),
                    std::ptr::null::<c_void>() as *const _,
                    &prepared.attr,
                    prepared.argv_ptrs.as_ptr(),
                    prepared.env_ptrs.as_ptr(),
                );
                Err(io::Error::from_raw_os_error(rc))
            });
        }
    }

    /// The process macOS holds responsible for `pid` (TCC attribution), or `None` when it cannot say.
    pub fn responsible_pid(pid: u32) -> Option<u32> {
        let r = unsafe { responsibility_get_pid_responsible_for_pid(pid as libc::pid_t) };
        (r > 0).then_some(r as u32)
    }
}

/// Make the child its own TCC-responsible process. Call after all arguments are set.
pub(crate) fn apply(cmd: &mut Command) -> &mut Command {
    #[cfg(target_os = "macos")]
    mac::apply(cmd, false);
    cmd
}

/// [`apply`] for a command that used `env_clear`: the child gets only the command's own variables.
pub(crate) fn apply_cleared(cmd: &mut Command) -> &mut Command {
    #[cfg(target_os = "macos")]
    mac::apply(cmd, true);
    cmd
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub(crate) fn responsible_pid(pid: u32) -> Option<u32> {
    mac::responsible_pid(pid)
}

/// Test support shared with the spawn-point tests (harness, contained git).
#[cfg(all(test, target_os = "macos"))]
pub(crate) mod testing {
    use std::process::{Command, Stdio};

    /// Run `cmd` (which must print "<own pid> <responsible pid>") and return the two numbers.
    pub(crate) fn responsible_of_child(cmd: &mut Command) -> (u32, u32) {
        // `sh` prints its own pid; the harness-style child is the process itself.
        let out = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).output().unwrap();
        assert!(out.status.success(), "{:?}", out);
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let mut it = text.split_whitespace().map(|n| n.parse::<u32>().unwrap());
        (it.next().unwrap(), it.next().unwrap())
    }

    /// A child that reports its own pid and the pid macOS holds responsible for it, read from inside.
    pub(crate) fn reporter() -> Command {
        let mut cmd = Command::new("/usr/bin/python3");
        // A disclaimed child no longer rides on the app's file-access grants, so run from a neutral folder.
        cmd.current_dir("/").args([
            "-I",
            "-c",
            "import ctypes,os\nl=ctypes.CDLL('/usr/lib/libSystem.B.dylib')\nl.responsibility_get_pid_responsible_for_pid.argtypes=[ctypes.c_int]\nprint(os.getpid(), l.responsibility_get_pid_responsible_for_pid(os.getpid()))",
        ]);
        cmd
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::testing::{reporter, responsible_of_child};
    use super::*;
    use std::process::Stdio;

    #[test]
    fn a_plain_child_is_charged_to_its_launcher() {
        // Control: without `apply`, the child's responsible process is not the child.
        let (pid, responsible) = responsible_of_child(&mut reporter());
        assert_ne!(responsible, pid, "control: an ordinary child is already its own responsible process");
    }

    #[test]
    fn a_disclaimed_child_is_its_own_responsible_process() {
        let mut cmd = reporter();
        apply(&mut cmd);
        let (pid, responsible) = responsible_of_child(&mut cmd);
        assert_eq!(responsible, pid, "the child must not inherit the app's responsibility");
        assert_ne!(responsible, std::process::id());
    }

    #[test]
    fn disclaim_keeps_cwd_env_args_and_pid() {
        let dir = std::env::temp_dir();
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo $$ $PWD_TEST $1 $(pwd -P)", "sh", "arg one"])
            .current_dir(&dir)
            .env("PWD_TEST", "kept")
            .stdout(Stdio::piped());
        apply(&mut cmd);
        let child = cmd.spawn().unwrap();
        let pid = child.id();
        let out = child.wait_with_output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        assert!(text.starts_with(&format!("{pid} kept arg one ")), "{text}");
        assert!(text.trim_end().ends_with(dir.canonicalize().unwrap().to_str().unwrap()), "{text}");
        // Cleared environment: only the command's own variables reach the child.
        let mut cleared = Command::new("/usr/bin/env");
        cleared.env_clear().env("ONLY", "1").stdout(Stdio::piped());
        apply_cleared(&mut cleared);
        let out = cleared.output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "ONLY=1");
        // A bare program name is found on the command's PATH.
        let mut bare = Command::new("true");
        apply(&mut bare);
        assert!(bare.status().unwrap().success());
    }

    #[test]
    fn a_missing_program_fails_the_spawn() {
        let mut cmd = Command::new("/nonexistent/ante-disclaim-test");
        apply(&mut cmd);
        let err = cmd.spawn().unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    /// Every place the app starts a child that runs user or agent code applies the disclaim step. A new
    /// spawn site that is not in this list is a review question; one that loses its call fails here.
    #[test]
    fn every_agent_and_user_code_spawn_site_disclaims() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for (file, needle, why) in [
            ("harness.rs", "crate::disclaim::apply_cleared(cmd);\n        } else {\n            crate::disclaim::apply(cmd);\n        }\n        spawn_retrying_text_file_busy", "phone, desktop harness, probes, exec_output"),
            ("harness.rs", "crate::disclaim::apply(&mut cmd);\n    let Ok(child) = cmd.spawn()", "login-shell env probe"),
            ("pty.rs", "crate::disclaim::apply(&mut cmd);\n    let mut child = cmd", "terminals"),
            ("git_harden.rs", "contain_inner(cmd, ctx)?;\n    crate::disclaim::apply(&mut cmd);\n    Ok(cmd)", "contain_with"),
            ("git_harden.rs", "crate::disclaim::apply(&mut own);\n            Ok(own)", "contain without a context"),
            ("git_harden.rs", "crate::disclaim::apply(&mut read);\n    read.output()", "config read of `setting`"),
            ("plugins.rs", "crate::disclaim::apply_cleared(&mut cmd);", "plugin commands"),
            ("plugin_services.rs", "crate::disclaim::apply_cleared(&mut cmd);", "plugin services"),
            ("remote_ssh.rs", "crate::disclaim::apply(&mut command);\n    let mut child", "ssh sessions"),
            ("remote_ssh.rs", "crate::disclaim::apply(&mut command);\n        let mut child", "ssh forwards"),
            ("sandboxes.rs", "crate::disclaim::apply(&mut command);\n    let child = command", "sandbox ssh"),
            ("sandboxes.rs", "crate::disclaim::apply(&mut command);\n        let output = command", "sandbox upload"),
            ("external_editor.rs", "crate::disclaim::apply(&mut command);", "editor launch"),
            ("workspace_files.rs", "crate::disclaim::apply(&mut command);", "worktree setup script"),
            ("markets_bridge.rs", "crate::disclaim::apply(&mut command);", "MCP/tool server"),
            ("ui_browse.rs", "crate::disclaim::apply(&mut command);\n    let out = command.output()", "ui-harness version probe"),
            ("ui_browse.rs", "crate::disclaim::apply_cleared(&mut command);\n        let mut child = command", "ui-harness MCP worker"),
            ("onboarding.rs", "crate::disclaim::apply(&mut cmd);", "harness version probe"),
            ("fs.rs", "crate::disclaim::apply(&mut cmd);\n    let authenticated = cmd\n        .output()", "gh auth status"),
            ("inbox_media.rs", "crate::disclaim::apply(&mut cmd);\n    let output = cmd.output().ok()?;", "gh auth token"),
            ("fs.rs", "crate::disclaim::apply(&mut cmd);\n    let output = cmd.output().map_err(|error| {", "gh"),
        ] {
            let text = std::fs::read_to_string(src.join(file)).unwrap();
            let production = text.split("#[cfg(test)]\nmod ").next().unwrap();
            assert!(production.contains(needle), "{file}: {why} no longer disclaims");
        }
    }

    /// The list above only notices a disclaim being deleted from a site someone already listed. It
    /// cannot notice a *new* spawn, which is the case that matters. This asserts a property of the
    /// code instead: a git spawn marked `git-contain: exempt` skips `git_harden::contain`, and so
    /// skips the disclaim that `contain_with` applies. In these two files the command carries the
    /// owner's own search PATH, where `git` can be a wrapper they installed, so every exempt spawn
    /// here must disclaim itself. A new one fails this test until it does.
    #[test]
    fn every_exempt_git_spawn_on_the_owners_path_disclaims_itself() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for file in ["fs.rs", "git_harden.rs"] {
            let text = std::fs::read_to_string(src.join(file)).unwrap();
            let production = text.split("#[cfg(test)]\nmod ").next().unwrap();
            for (offset, _) in production.match_indices("git-contain: exempt") {
                let line = production[..offset].lines().count();
                // The spawn and its disclaim sit together; 30 lines covers the longest builder here.
                let window: String = production[offset..].lines().take(30).collect::<Vec<_>>().join("\n");
                assert!(
                    window.contains("crate::disclaim::apply"),
                    "{file}:{line}: an exempt git spawn must disclaim itself, because it never reaches contain's disclaim",
                );
            }
        }
    }

    #[test]
    fn grandchildren_stay_disclaimed() {
        let mut cmd = Command::new("/bin/sh");
        cmd.current_dir("/").args(["-c", "/usr/bin/python3 -I -c \"import ctypes,os\nl=ctypes.CDLL('/usr/lib/libSystem.B.dylib')\nl.responsibility_get_pid_responsible_for_pid.argtypes=[ctypes.c_int]\nprint(os.getppid(), l.responsibility_get_pid_responsible_for_pid(os.getpid()))\"; true"]);
        apply(&mut cmd);
        let (shell_pid, responsible) = responsible_of_child(&mut cmd);
        assert_ne!(responsible, std::process::id());
        assert_eq!(responsible, shell_pid, "a shell's own children inherit the shell's responsibility, not the app's");
    }
}
