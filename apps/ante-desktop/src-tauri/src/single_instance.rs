//! One app process per data folder (macOS; Windows uses tauri-plugin-single-instance).
//!
//! Two processes on one `ante.db` overwrite each other's workspace. macOS allows it: `open -n`,
//! which the launch agent and freeze recovery use, starts a copy even while the first is launching.
//!
//! The claim is an `flock` on a file in the data folder, held until the process ends. The kernel
//! drops it however that happens, so a crash leaves nothing stale and no pid is ever compared. The
//! folder is named after the bundle identifier, so builds with different identifiers do not meet.
//! It must outlast the exit handler: "install on quit" still replaces the app there.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::path::Path;
use std::time::{Duration, Instant};

use tauri::{plugin::TauriPlugin, Manager, Wry};

const FILE: &str = "instance.lock";
/// An update relaunch starts the new process just before the old one ends.
const HANDOVER: Duration = Duration::from_secs(3);

/// A plugin because those start before the first window is created and before `setup` opens the
/// database. Register it first.
pub(crate) fn plugin() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("ante-single-instance")
        .setup(|app, _| {
            let dir = app.path().app_data_dir()?;
            // Before anything reads or creates the data folder: the rename to Ante Desktop changed
            // the bundle identifier, and macOS names that folder after it (data_migration).
            let ready = crate::data_migration::migrate(&dir).map(|_| crate::onboarding::note_first_start(&dir));
            if let Err(error) = ready.and_then(|()| std::fs::create_dir_all(&dir)) {
                crate::start_failure::exit(&format!("The data folder could not be prepared: {error}"), Some(&dir));
            }
            match claim_or_focus(&dir.join(FILE), HANDOVER) {
                Ok(Some(lock)) => {
                    // The launch agent decides from this record whether the app is running.
                    let _ = crate::background_schedule::acquire(
                        &dir.join(crate::background_schedule::LOCK_FILE),
                        "app",
                        std::process::id(),
                        crate::session_store::now_millis(),
                        &crate::background_schedule::pid_alive,
                    );
                    let app = app.clone();
                    on_focus_request(lock, move || {
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            let _ = crate::window::show_hidden_or_open_new(&handle);
                        });
                    });
                }
                Ok(None) => {
                    eprintln!("Ante Desktop is already running; showing it instead.");
                    std::process::exit(0);
                }
                // A file system without locks must not keep the owner out of the app.
                Err(error) => eprintln!("Could not check for another Ante Desktop: {error}"),
            }
            Ok(())
        })
        .build()
}

/// `Ok(None)`: another process holds it. std opens files close-on-exec, so no child keeps the claim.
fn claim(path: &Path) -> io::Result<Option<File>> {
    let file = OpenOptions::new().read(true).append(true).create(true).open(path)?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        file.set_len(0)?;
        return Ok(Some(file));
    }
    match io::Error::last_os_error() {
        error if error.kind() == io::ErrorKind::WouldBlock => Ok(None),
        error => Err(error),
    }
}

/// Asks a running owner to show itself, then waits `handover` in case it is on its way out.
fn claim_or_focus(path: &Path, handover: Duration) -> io::Result<Option<File>> {
    if let Some(lock) = claim(path)? {
        return Ok(Some(lock));
    }
    OpenOptions::new().append(true).open(path)?.write_all(b".")?;
    let until = Instant::now() + handover;
    while Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
        if let Some(lock) = claim(path)? {
            return Ok(Some(lock));
        }
    }
    Ok(None)
}

/// Keeps the claim for the life of the process and calls `focus` for each write to the file.
fn on_focus_request(lock: File, focus: impl Fn() + Send + 'static) {
    std::thread::spawn(move || unsafe {
        let queue = libc::kqueue();
        let mut event: libc::kevent = std::mem::zeroed();
        event.ident = lock.as_raw_fd() as usize;
        event.filter = libc::EVFILT_VNODE;
        event.flags = libc::EV_ADD | libc::EV_CLEAR;
        event.fflags = libc::NOTE_WRITE;
        let mut changes = 1;
        // A queue that could not be made fails the first wait, which ends the loop.
        loop {
            let mut fired: libc::kevent = std::mem::zeroed();
            match libc::kevent(queue, &event, changes, &mut fired, 1, std::ptr::null()) {
                n if n > 0 && fired.flags & libc::EV_ERROR == 0 => focus(),
                n if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted => {}
                _ => break,
            }
            changes = 0;
        }
        // Without the watch there is no focus request to answer, but the claim must stay.
        std::mem::forget(lock);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    fn dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ante-instance-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_second_instance_focuses_the_first_and_gets_no_claim() {
        let (dir, other) = (dir(), dir());
        let path = dir.join(FILE);
        let first = claim(&path).unwrap().expect("first claim");
        let (tell, told) = mpsc::channel();
        on_focus_request(first, move || tell.send(()).unwrap());
        std::thread::sleep(Duration::from_millis(100));
        assert!(told.try_recv().is_err(), "claiming is not a focus request");
        for _ in 0..2 {
            assert!(claim_or_focus(&path, Duration::from_millis(100)).unwrap().is_none());
            told.recv_timeout(Duration::from_secs(5)).expect("the owner was not asked to show itself");
        }
        // A build with another identifier has another data folder.
        assert!(claim(&other.join(FILE)).unwrap().is_some());
        let _ = (std::fs::remove_dir_all(dir), std::fs::remove_dir_all(other));
    }

    #[test]
    fn a_relaunch_waits_for_the_old_process_to_end() {
        let dir = dir();
        let path = dir.join(FILE);
        let old = claim(&path).unwrap().unwrap();
        let ending = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(old);
        });
        assert!(claim_or_focus(&path, HANDOVER).unwrap().is_some());
        ending.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A crash: the owner is SIGKILLed while a child it started lives on.
    #[test]
    fn a_crashed_owner_leaves_no_stale_claim() {
        let dir = dir();
        let path = dir.join(FILE);
        let mut owner = Command::new("/usr/bin/python3")
            .args(["-I", "-c", "import fcntl,subprocess,sys,time\nf=open(sys.argv[1],'a')\nfcntl.flock(f,fcntl.LOCK_EX)\nc=subprocess.Popen(['/bin/sleep','30'])\nprint(c.pid,flush=True)\ntime.sleep(30)"])
            .arg(&path)
            .current_dir("/")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        io::BufRead::read_line(&mut io::BufReader::new(owner.stdout.take().unwrap()), &mut line).unwrap();
        let child: i32 = line.trim().parse().unwrap();
        assert!(claim(&path).unwrap().is_none(), "the owner holds it");
        owner.kill().unwrap();
        owner.wait().unwrap();
        let claimed = claim(&path).unwrap().is_some();
        unsafe { libc::kill(child, libc::SIGKILL) };
        assert!(claimed, "a dead owner blocked the next launch");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn children_do_not_inherit_the_claim() {
        let dir = dir();
        let lock = claim(&dir.join(FILE)).unwrap().unwrap();
        assert!(unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_GETFD) } & libc::FD_CLOEXEC != 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
