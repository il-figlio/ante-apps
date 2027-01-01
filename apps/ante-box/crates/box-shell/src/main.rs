//! `ante-box-shell --project DIR --home DIR -- COMMAND`
//!
//! Ante starts every command of the agent through this (ANTE_BASH). It gives up, for good
//! and for everything the command starts, access to all files except the project, the
//! commands' own home, /tmp and the system's. Ante's home is not among them, so a command
//! cannot read the provider key or the saved sessions, change Ante's settings, or attach to
//! Ante itself: Landlock also stops a program from tracing one outside its own limits.
//!
//! If the kernel cannot do that, nothing runs.

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{CString, OsString};
    use std::io::{Error, Result};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    // include/uapi/linux/landlock.h
    const EXECUTE: u64 = 1;
    const WRITE_FILE: u64 = 1 << 1;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    /// Up to and including TRUNCATE: the third version of Landlock, Linux 6.2.
    const ALL: u64 = (1 << 15) - 1;
    const TRUNCATE: u64 = 1 << 14;
    const READ: u64 = EXECUTE | READ_FILE | READ_DIR;
    /// What a rule on a single file may hold.
    const ON_FILE: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE;
    const MIN_VERSION: i64 = 3;
    const SCOPE_VERSION: i64 = 6;

    #[repr(C)]
    #[derive(Default)]
    struct Ruleset {
        access_fs: u64,
        access_net: u64,
        /// Abstract sockets (1) and signals (2) to programs outside the limits.
        scoped: u64,
    }
    #[repr(C, packed)]
    struct PathRule {
        access: u64,
        fd: i32,
    }

    fn check(result: i64) -> Result<i64> {
        if result < 0 {
            Err(Error::last_os_error())
        } else {
            Ok(result)
        }
    }

    /// Allows `access` below `path`. A path that does not exist needs no rule.
    fn allow(ruleset: i32, path: &[u8], access: u64) -> Result<()> {
        let name = CString::new(path)?;
        // SAFETY: `name` is a valid C string, and each descriptor is closed once.
        unsafe {
            let fd = libc::open(name.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
            if fd < 0 {
                let error = Error::last_os_error();
                return match error.raw_os_error() {
                    Some(libc::ENOENT | libc::EACCES) => Ok(()),
                    _ => Err(error),
                };
            }
            let mut stat: libc::stat = std::mem::zeroed();
            let result = check(libc::fstat(fd, &mut stat).into()).and_then(|_| {
                let dir = stat.st_mode & libc::S_IFMT == libc::S_IFDIR;
                let rule = PathRule {
                    access: if dir { access } else { access & ON_FILE },
                    fd,
                };
                check(libc::syscall(
                    libc::SYS_landlock_add_rule,
                    ruleset,
                    1, // LANDLOCK_RULE_PATH_BENEATH
                    &rule as *const PathRule,
                    0,
                ))
            });
            libc::close(fd);
            result.map(|_| ())
        }
    }

    fn limit(project: &OsString, home: &OsString) -> Result<()> {
        // SAFETY: the structures match the kernel's, and outlive the calls.
        unsafe {
            let version = libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<Ruleset>(),
                0,
                1, // LANDLOCK_CREATE_RULESET_VERSION
            );
            if version < MIN_VERSION {
                return Err(Error::other("this kernel has no Landlock, or an old one"));
            }
            let mut rules = Ruleset {
                access_fs: ALL,
                ..Default::default()
            };
            let size = if version >= SCOPE_VERSION {
                rules.scoped = 3;
                size_of::<Ruleset>()
            } else {
                size_of::<u64>()
            };
            let ruleset = check(libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &rules as *const Ruleset,
                size,
                0,
            ))? as i32;
            // Listed one by one, because Landlock only allows: /home, /root, /srv, /mnt and
            // /media are left out, and Ante's home with them.
            for path in [
                "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/var",
                "/run", "/proc", "/sys",
            ] {
                allow(ruleset, path.as_bytes(), READ)?;
            }
            for path in [project.as_bytes(), home.as_bytes(), b"/tmp", b"/dev"] {
                allow(ruleset, path, ALL)?;
            }
            // Ante keeps a command's output in files below its home. They are open already;
            // this lets the command open the same two again, as `echo x >/dev/stderr` does.
            for path in [&b"/proc/self/fd/1"[..], b"/proc/self/fd/2"] {
                let mut stat: libc::stat = std::mem::zeroed();
                let name = CString::new(path)?;
                if libc::stat(name.as_ptr(), &mut stat) == 0
                    && stat.st_mode & libc::S_IFMT == libc::S_IFREG
                {
                    allow(ruleset, path, WRITE_FILE)?;
                }
            }
            check(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0).into())?;
            check(libc::syscall(libc::SYS_landlock_restrict_self, ruleset, 0))?;
            // Nothing Ante had open beyond the three standard streams goes to the command.
            check(libc::syscall(libc::SYS_close_range, 3, u32::MAX, 0))?;
        }
        Ok(())
    }

    pub fn run() -> Result<()> {
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        let [a, project, b, home, c, command] = args.as_slice() else {
            return Err(Error::other(
                "usage: ante-box-shell --project DIR --home DIR -- COMMAND",
            ));
        };
        if a != "--project" || b != "--home" || c != "--" {
            return Err(Error::other("unexpected arguments"));
        }
        limit(project, home)?;
        // A fresh environment. No folder a command can write to is on PATH, so none can put
        // its own `ls` or `git` before the system's for commands that run without asking.
        Err(Command::new("/bin/bash")
            .args(["--noprofile", "--norc", "-c"])
            .arg(command)
            .env_clear()
            .env("HOME", home)
            .env("USER", "agent")
            .env("LOGNAME", "agent")
            .env("SHELL", "/bin/bash")
            .env(
                "PATH",
                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            )
            .env("LANG", "C.UTF-8")
            .env("TMPDIR", "/tmp")
            // A program named in the project's git settings must not start with `git status`.
            .env("GIT_CONFIG_COUNT", "2")
            .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
            .env("GIT_CONFIG_VALUE_0", "false")
            // The Host's account may own the repository, which git otherwise refuses.
            .env("GIT_CONFIG_KEY_1", "safe.directory")
            .env("GIT_CONFIG_VALUE_1", project)
            .exec())
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    let error = linux::run().unwrap_err();
    #[cfg(not(target_os = "linux"))]
    let error = "Linux only";
    eprintln!("ante-box-shell: {error}. The command did not run.");
    std::process::exit(126);
}
