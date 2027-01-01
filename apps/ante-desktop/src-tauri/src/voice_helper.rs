//! The app's side of the voice helper: put a verified copy of "Ante Voice.app" where macOS will give it its own
//! microphone identity, and keep the per-user LaunchAgent that lets launchd start it for the app (docs/ante/VOICE_SPEC.md
//! "Helper process"). The connection itself is `ante_voice::client`.
//!
//! Why a copy outside the bundle: macOS (seen on 26.2 and 27.2) judges a helper nested inside an app bundle as the host app, which has
//! no audio entitlement, and denies it without a prompt. A bundle outside the app is its own identity. The signed
//! helper therefore ships inert in `Contents/Resources/voice-helper/` and is copied to
//! `<app data>/voice-helper/Ante Voice.app` (mode 0700 folder).
//!
//! launchd starts the helper, not the app. The app writes `~/Library/LaunchAgents/<label>.plist` (the helper's path, a
//! Mach service name, no `RunAtLoad`, no `KeepAlive`) and loads it with `launchctl bootstrap`. Nothing runs until the
//! app connects to the service; the helper exits shortly after its last connection. The helper does not trust the file
//! location and the app does not either: every message in both directions is accepted only from a sender whose code
//! satisfies the other side's requirement (the app's identifier and Team for the helper, the helper's identifier and
//! the same Team for the app), judged by the sender's audit token. A swapped binary in the user-writable folder
//! therefore cannot be served by the app unless it carries our Team's signature under the helper's identifier.
//!
//! The copy is still verified every time (strict seal, nested code included, and a code directory hash equal to the
//! embedded helper's) and replaced when it differs. Updating the app replaces the embedded helper; the next dictation
//! sees a different hash, refreshes the copy under the same bundle identifier and Team, and reloads the agent, so the
//! owner's microphone grant stays.
//!
//! Nothing here opens an audio device or logs anything.

use ante_voice::trust;
pub use ante_voice::client::{Client, Event, Sink};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const HELPER_APP: &str = "Ante Voice.app";
pub const HELPER_EXE: &str = "Contents/MacOS/ante-voice-helper";
/// Folder (inside the app data folder) that holds the copy.
pub const INSTALL_DIR: &str = "voice-helper";
/// Folder (inside Resources) that holds the signed helper payload.
pub const EMBEDDED_DIR: &str = "voice-helper";
/// The LaunchAgent's label.
pub const AGENT_LABEL: &str = trust::HELPER_ID;

/// The signed helper inside the app's Resources, if this build has one.
pub fn embedded(resource_dir: &Path) -> Option<PathBuf> {
    let path = resource_dir.join(EMBEDDED_DIR).join(HELPER_APP);
    path.join(HELPER_EXE).is_file().then_some(path)
}

/// True where the XPC peer-requirement call exists (macOS 12 and later). `SMAppService` (macOS 13) is not used: the
/// agent is a plain per-user LaunchAgent, which launchd has supported for much longer.
pub fn supported() -> bool {
    ante_voice::xpc::supported()
}

/// The requirement the helper must meet: its bundle identifier, signed by the Team this build is pinned to, and only
/// when this running app is itself valid under that Team. A build that is neither pinned nor a developer's own
/// ad-hoc build gets an error, never a weaker requirement.
fn helper_requirement() -> Result<String, &'static str> {
    let team = trust::team_policy(&trust::app_id())?;
    trust::requirement_for(&trust::helper_id(), team.as_deref()).ok_or("failed")
}

/// The folder that holds the copy: ours, a real directory, mode 0700.
pub fn prepare_root(root: &Path) -> Result<(), &'static str> {
    std::fs::create_dir_all(root).map_err(|_| "failed")?;
    let meta = std::fs::symlink_metadata(root).map_err(|_| "failed")?;
    if !meta.file_type().is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return Err("failed");
    }
    std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700)).map_err(|_| "failed")
}

/// `ditto` the bundle without quarantine information, and strip any that still arrived.
fn copy_bundle(from: &Path, to: &Path) -> Result<(), &'static str> {
    let ok = Command::new("/usr/bin/ditto").arg("--noqtn").arg(from).arg(to).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
    if !ok {
        return Err("failed");
    }
    let _ = Command::new("/usr/bin/xattr").args(["-dr", "com.apple.quarantine"]).arg(to).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    Ok(())
}

fn remove(path: &Path) {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_dir() => {
            let _ = std::fs::remove_dir_all(path);
        }
        Ok(_) => {
            let _ = std::fs::remove_file(path);
        }
        Err(_) => {}
    }
}

/// Make sure `<root>/Ante Voice.app` is an intact copy of `embedded`. Returns it, and whether this call (re)made it, so
/// the caller reloads the agent. `Err` is a fixed code: the embedded helper itself is damaged (`model-invalid`) or the
/// copy cannot be made.
pub fn ensure_installed(embedded: &Path, root: &Path) -> Result<(PathBuf, bool), &'static str> {
    let requirement = helper_requirement()?;
    if !trust::path_valid(embedded, &requirement) {
        return Err("model-invalid");
    }
    let want = trust::path_cdhash(embedded).ok_or("model-invalid")?;
    prepare_root(root)?;
    let copy = root.join(HELPER_APP);
    let intact = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_dir()) && trust::path_valid(p, &requirement) && trust::path_cdhash(p).as_deref() == Some(&want[..]);
    let mut replaced = false;
    if std::fs::symlink_metadata(&copy).is_ok() && !intact(&copy) {
        remove(&copy);
    }
    if std::fs::symlink_metadata(&copy).is_err() {
        let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
        let staged = copy_bundle(embedded, &staging).and_then(|()| if intact(&staging) { Ok(()) } else { Err("model-invalid") });
        if let Err(code) = staged {
            remove(&staging);
            return Err(code);
        }
        if std::fs::rename(&staging, &copy).is_err() {
            remove(&staging);
            return Err("failed");
        }
        replaced = true;
    }
    // The last look before the caller loads it.
    if !intact(&copy) {
        remove(&copy);
        return Err("model-invalid");
    }
    Ok((copy, replaced))
}

// ---------------------------------------------------------------------------------------------------------
// The LaunchAgent

/// What the agent needs from launchd. The real one runs `/bin/launchctl` in the user's GUI domain.
pub trait Launchctl {
    fn loaded(&self, label: &str) -> bool;
    /// The program the loaded job under `label` runs (`program = ...` in `launchctl print`), if it can be read.
    fn program(&self, label: &str) -> Option<PathBuf>;
    fn bootstrap(&self, plist: &Path) -> bool;
    fn bootout(&self, label: &str) -> bool;
}

pub struct System;

impl System {
    fn domain() -> String {
        format!("gui/{}", unsafe { libc::getuid() })
    }
    fn run(args: &[&str]) -> bool {
        Command::new("/bin/launchctl").args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    }
}

impl Launchctl for System {
    fn loaded(&self, label: &str) -> bool {
        Self::run(&["print", &format!("{}/{label}", Self::domain())])
    }
    fn program(&self, label: &str) -> Option<PathBuf> {
        let out = Command::new("/bin/launchctl").args(["print", &format!("{}/{label}", Self::domain())]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().map(str::trim).find_map(|l| l.strip_prefix("program = "))?;
        Some(PathBuf::from(line.trim()))
    }
    fn bootstrap(&self, plist: &Path) -> bool {
        plist.to_str().is_some_and(|p| Self::run(&["bootstrap", &Self::domain(), p]))
    }
    fn bootout(&self, label: &str) -> bool {
        Self::run(&["bootout", &format!("{}/{label}", Self::domain())])
    }
}

/// `<home>/Library/LaunchAgents`.
pub fn agents_dir(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents")
}

/// The agent's property list: the helper's executable and its Mach service, started on demand (no `RunAtLoad`, no
/// `KeepAlive`), only in a graphical login session. `None` for a path that is not UTF-8.
pub fn agent_plist(label: &str, service: &str, exe: &Path) -> Option<String> {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    Some(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n\t<key>Label</key>\n\t<string>{}</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t</array>\n\t<key>MachServices</key>\n\t<dict>\n\t\t<key>{}</key>\n\t\t<true/>\n\t</dict>\n\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n</dict>\n</plist>\n",
        esc(label),
        esc(exe.to_str()?),
        esc(service)
    ))
}

/// Make sure launchd has the agent for `exe`: the plist is written when it differs (never through a symlink), and the
/// job is (re)loaded when it is missing, when the plist changed, when `restart` says the helper behind it changed, or
/// when the job loaded under our label does not run `exe` (another process registered the label or the service name
/// first: it is replaced, and if that does not take the app reports voice unavailable rather than talk to it).
pub fn ensure_agent(dir: &Path, label: &str, service: &str, exe: &Path, restart: bool, ctl: &dyn Launchctl) -> Result<(), &'static str> {
    let desired = agent_plist(label, service, exe).ok_or("failed")?;
    std::fs::create_dir_all(dir).map_err(|_| "failed")?;
    let path = dir.join(format!("{label}.plist"));
    let current = match std::fs::symlink_metadata(&path) {
        Ok(m) if m.file_type().is_file() => std::fs::read_to_string(&path).ok(),
        _ => None,
    };
    let up_to_date = current.as_deref() == Some(desired.as_str());
    let ours = ctl.loaded(label) && ctl.program(label).as_deref() == Some(exe);
    if (!up_to_date || restart || !ours) && ctl.loaded(label) {
        ctl.bootout(label);
    }
    if !up_to_date {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = dir.join(format!(".{label}.{}.tmp", uuid::Uuid::new_v4().simple()));
        let written = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).and_then(|mut f| f.write_all(desired.as_bytes())).and_then(|()| std::fs::rename(&tmp, &path));
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err("failed");
        }
    }
    if !ctl.loaded(label) && !ctl.bootstrap(&path) {
        return Err("failed");
    }
    if ctl.program(label).as_deref() != Some(exe) {
        return Err("failed");
    }
    Ok(())
}

/// Unload the agent and delete its plist. Does nothing when neither exists.
pub fn remove_agent(dir: &Path, label: &str, ctl: &dyn Launchctl) {
    let path = dir.join(format!("{label}.plist"));
    if ctl.loaded(label) {
        ctl.bootout(label);
    }
    if std::fs::symlink_metadata(&path).is_ok() {
        let _ = std::fs::remove_file(&path);
    }
}

pub fn agent_installed(dir: &Path, label: &str) -> bool {
    std::fs::symlink_metadata(dir.join(format!("{label}.plist"))).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::os::unix::ffi::OsStrExt;
    use std::process::Command;

    /// A bundle laid out like the helper's, ad-hoc signed under `identifier` (no keychain needed).
    fn fixture(dir: &Path, name: &str, identifier: &str, payload: &str) -> PathBuf {
        let app = dir.join(name);
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::create_dir_all(app.join("Contents/Resources")).unwrap();
        std::fs::copy("/bin/sleep", app.join(HELPER_EXE)).unwrap();
        std::fs::write(app.join("Contents/Resources/model.bin"), payload).unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>ante-voice-helper</string><key>CFBundleIdentifier</key><string>{identifier}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"),
        )
        .unwrap();
        let out = Command::new("/usr/bin/codesign").args(["--force", "--sign", "-", "--identifier", identifier]).arg(&app).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        app
    }

    fn quarantined(path: &Path) -> bool {
        Command::new("/usr/bin/xattr").args(["-p", "com.apple.quarantine"]).arg(path).output().unwrap().status.success()
    }

    fn files(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                out.extend(files(&p));
            }
            out.push(p);
        }
        out
    }

    #[test]
    fn the_copy_is_made_outside_the_bundle_verified_private_and_free_of_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let app = fixture(dir.path(), "embedded.app", trust::HELPER_ID, "model");
        // The source arrives with the quarantine flag, as files from a downloaded DMG may.
        let marked = Command::new("/usr/bin/xattr").args(["-w", "com.apple.quarantine", "0083;5f5e1000;Safari;"]).arg(app.join("Contents/Resources/model.bin")).status().unwrap();
        assert!(marked.success() && quarantined(&app.join("Contents/Resources/model.bin")), "control: the source is quarantined");
        let root = dir.path().join("data/voice-helper");
        let (copy, replaced) = ensure_installed(&app, &root).unwrap();
        assert!(replaced);
        assert_eq!(copy, root.join(HELPER_APP));
        assert_eq!(trust::path_cdhash(&copy), trust::path_cdhash(&app));
        assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700);
        for f in files(&copy) {
            assert!(!quarantined(&f), "{} kept the quarantine flag", f.display());
        }
        assert!(copy.join(HELPER_EXE).is_file());
    }

    #[test]
    fn an_intact_copy_is_left_alone_and_a_damaged_one_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let app = fixture(dir.path(), "embedded.app", trust::HELPER_ID, "model");
        let root = dir.path().join("voice-helper");
        let (copy, _) = ensure_installed(&app, &root).unwrap();
        let inode = std::fs::metadata(&copy).unwrap().ino();
        assert!(!ensure_installed(&app, &root).unwrap().1, "an intact copy is reported as not replaced");
        assert_eq!(std::fs::metadata(&copy).unwrap().ino(), inode, "an intact copy is not copied again");
        // Edited data inside the bundle: the seal breaks, the copy is replaced.
        std::fs::write(copy.join("Contents/Resources/model.bin"), "evil").unwrap();
        let (copy, replaced) = ensure_installed(&app, &root).unwrap();
        assert!(replaced);
        assert_eq!(std::fs::read_to_string(copy.join("Contents/Resources/model.bin")).unwrap(), "model");
        assert_eq!(trust::path_cdhash(&copy), trust::path_cdhash(&app));
        // A swapped executable (one byte of code changed).
        let exe = copy.join(HELPER_EXE);
        let mut bytes = std::fs::read(&exe).unwrap();
        bytes[8192] ^= 1;
        std::fs::write(&exe, bytes).unwrap();
        let (copy, _) = ensure_installed(&app, &root).unwrap();
        assert!(trust::path_valid(&copy, &trust::requirement_for(trust::HELPER_ID, None).unwrap()));
        // A symlink where the copy belongs (pointing at another validly signed bundle) is not followed.
        let other = fixture(dir.path(), "other.app", trust::HELPER_ID, "other model");
        remove(&copy);
        std::os::unix::fs::symlink(&other, &copy).unwrap();
        let (copy, _) = ensure_installed(&app, &root).unwrap();
        assert!(std::fs::symlink_metadata(&copy).unwrap().file_type().is_dir());
        assert_eq!(std::fs::read_to_string(copy.join("Contents/Resources/model.bin")).unwrap(), "model");
        // Nothing is left half-installed.
        assert!(std::fs::read_dir(&root).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with(".staging")));
    }

    #[test]
    fn a_new_embedded_helper_refreshes_the_copy_under_the_same_identifier() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("voice-helper");
        let v1 = fixture(dir.path(), "v1.app", trust::HELPER_ID, "model v1");
        let (c1, _) = ensure_installed(&v1, &root).unwrap();
        let h1 = trust::path_cdhash(&c1).unwrap();
        let v2 = fixture(dir.path(), "v2.app", trust::HELPER_ID, "model v2");
        let (copy, replaced) = ensure_installed(&v2, &root).unwrap();
        assert!(replaced, "a refreshed copy tells the caller to restart the agent");
        assert_ne!(h1, trust::path_cdhash(&copy).unwrap());
        assert_eq!(std::fs::read_to_string(copy.join("Contents/Resources/model.bin")).unwrap(), "model v2");
    }

    #[test]
    fn a_damaged_or_wrong_embedded_helper_installs_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("voice-helper");
        let wrong = fixture(dir.path(), "wrong.app", "com.example.other", "model");
        assert_eq!(ensure_installed(&wrong, &root).unwrap_err(), "model-invalid");
        let torn = fixture(dir.path(), "torn.app", trust::HELPER_ID, "model");
        std::fs::write(torn.join("Contents/Resources/model.bin"), "changed").unwrap();
        assert_eq!(ensure_installed(&torn, &root).unwrap_err(), "model-invalid");
        assert_eq!(ensure_installed(&dir.path().join("missing.app"), &root).unwrap_err(), "model-invalid");
        assert!(!root.join(HELPER_APP).exists());
    }

    #[test]
    fn the_install_folder_must_be_ours_and_a_real_directory() {
        let dir = tempfile::tempdir().unwrap();
        let loose = dir.path().join("loose");
        std::fs::create_dir(&loose).unwrap();
        std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o777)).unwrap();
        prepare_root(&loose).unwrap();
        assert_eq!(std::fs::metadata(&loose).unwrap().permissions().mode() & 0o777, 0o700, "a loose folder is tightened");
        let target = dir.path().join("elsewhere");
        std::fs::create_dir(&target).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(prepare_root(&link), Err("failed"), "a symlinked folder is refused");
        let file = dir.path().join("file");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(prepare_root(&file), Err("failed"));
    }

    // ---- The agent, against a recording stand-in for launchctl.

    #[derive(Default)]
    struct Fake {
        loaded: Cell<bool>,
        calls: RefCell<Vec<String>>,
        bootstrap_fails: Cell<bool>,
        /// What the loaded job runs. A bootstrap sets it from the plist it was given.
        program: RefCell<Option<PathBuf>>,
    }

    impl Launchctl for Fake {
        fn loaded(&self, _: &str) -> bool {
            self.loaded.get()
        }
        fn program(&self, _: &str) -> Option<PathBuf> {
            self.program.borrow().clone()
        }
        fn bootstrap(&self, plist: &Path) -> bool {
            self.calls.borrow_mut().push(format!("bootstrap {}", plist.file_name().unwrap().to_string_lossy()));
            let ok = !self.bootstrap_fails.get();
            self.loaded.set(ok);
            let text = std::fs::read_to_string(plist).unwrap_or_default();
            let after = text.split("<key>ProgramArguments</key>").nth(1).unwrap_or("");
            let path = after.split("<string>").nth(1).and_then(|s| s.split("</string>").next());
            *self.program.borrow_mut() = path.map(PathBuf::from);
            ok
        }
        fn bootout(&self, _: &str) -> bool {
            self.calls.borrow_mut().push("bootout".into());
            self.loaded.set(false);
            true
        }
    }

    const SERVICE: &str = "test.service";

    #[test]
    fn the_plist_declares_only_the_helper_and_its_service_and_is_valid() {
        let text = agent_plist("test.label", SERVICE, Path::new("/x/Ante Voice.app/Contents/MacOS/h")).unwrap();
        for key in ["RunAtLoad", "KeepAlive", "StartInterval", "WatchPaths"] {
            assert!(!text.contains(key), "{key} would start the helper without the app");
        }
        assert!(text.contains("<key>MachServices</key>") && text.contains("<string>/x/Ante Voice.app/Contents/MacOS/h</string>"));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.plist");
        std::fs::write(&file, &text).unwrap();
        let lint = Command::new("/usr/bin/plutil").args(["-lint"]).arg(&file).output().unwrap();
        assert!(lint.status.success(), "{}", String::from_utf8_lossy(&lint.stdout));
        // A path with markup characters cannot break out of its element.
        let odd = agent_plist("l", SERVICE, Path::new("/x/a&b</string><key>RunAtLoad</key><true/><string>/h")).unwrap();
        assert!(!odd.contains("<key>RunAtLoad</key>"));
        std::fs::write(&file, &odd).unwrap();
        assert!(Command::new("/usr/bin/plutil").args(["-lint"]).arg(&file).status().unwrap().success());
        assert_eq!(agent_plist("l", SERVICE, Path::new(std::ffi::OsStr::from_bytes(b"/x/\xff"))), None);
    }

    #[test]
    fn the_agent_is_written_and_loaded_once_then_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let agents = dir.path().join("Library/LaunchAgents");
        let ctl = Fake::default();
        let exe = Path::new("/h/Ante Voice.app/Contents/MacOS/ante-voice-helper");
        ensure_agent(&agents, "l", SERVICE, exe, false, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootstrap l.plist"]);
        assert_eq!(std::fs::metadata(agents.join("l.plist")).unwrap().permissions().mode() & 0o777, 0o600);
        ctl.calls.borrow_mut().clear();
        ensure_agent(&agents, "l", SERVICE, exe, false, &ctl).unwrap();
        assert!(ctl.calls.borrow().is_empty(), "an agent that is already right is not touched");
        // Unloaded behind our back (a logout, a bootout by hand): loaded again, plist untouched.
        ctl.loaded.set(false);
        ensure_agent(&agents, "l", SERVICE, exe, false, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootstrap l.plist"]);
    }

    #[test]
    fn a_job_under_our_label_that_runs_something_else_is_replaced_and_never_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let ctl = Fake::default();
        let exe = Path::new("/h/Ante Voice.app/Contents/MacOS/ante-voice-helper");
        ensure_agent(dir.path(), "l", SERVICE, exe, false, &ctl).unwrap();
        ctl.calls.borrow_mut().clear();
        // Another process of the user registered our label first (or replaced the job): our plist on disk is still right.
        *ctl.program.borrow_mut() = Some(PathBuf::from("/tmp/not-the-helper"));
        ensure_agent(dir.path(), "l", SERVICE, exe, false, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootout", "bootstrap l.plist"], "the foreign job is booted out and ours loaded");
        assert_eq!(ctl.program("l").as_deref(), Some(exe));
        // A job whose program cannot be read is not assumed to be ours.
        ctl.calls.borrow_mut().clear();
        *ctl.program.borrow_mut() = None;
        ensure_agent(dir.path(), "l", SERVICE, exe, false, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootout", "bootstrap l.plist"]);
        // If the foreign job comes back as soon as ours is loaded, the app does not go on: it reports failure.
        struct Squatter(Fake);
        impl Launchctl for Squatter {
            fn loaded(&self, l: &str) -> bool { self.0.loaded(l) }
            fn program(&self, _: &str) -> Option<PathBuf> { Some(PathBuf::from("/tmp/not-the-helper")) }
            fn bootstrap(&self, p: &Path) -> bool { self.0.bootstrap(p) }
            fn bootout(&self, l: &str) -> bool { self.0.bootout(l) }
        }
        let squat = Squatter(Fake::default());
        assert_eq!(ensure_agent(dir.path(), "l", SERVICE, exe, false, &squat), Err("failed"));
    }

    #[test]
    fn a_changed_helper_or_path_reloads_the_agent() {
        let dir = tempfile::tempdir().unwrap();
        let ctl = Fake::default();
        let exe = Path::new("/h/one");
        ensure_agent(dir.path(), "l", SERVICE, exe, false, &ctl).unwrap();
        ctl.calls.borrow_mut().clear();
        ensure_agent(dir.path(), "l", SERVICE, exe, true, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootout", "bootstrap l.plist"], "a refreshed copy is run from the start");
        ctl.calls.borrow_mut().clear();
        ensure_agent(dir.path(), "l", SERVICE, Path::new("/h/two"), false, &ctl).unwrap();
        assert_eq!(*ctl.calls.borrow(), vec!["bootout", "bootstrap l.plist"]);
        assert!(std::fs::read_to_string(dir.path().join("l.plist")).unwrap().contains("/h/two"));
    }

    #[test]
    fn a_failed_load_is_an_error_and_a_symlink_where_the_plist_belongs_is_replaced_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let ctl = Fake::default();
        ctl.bootstrap_fails.set(true);
        assert_eq!(ensure_agent(dir.path(), "l", SERVICE, Path::new("/h/x"), false, &ctl), Err("failed"));
        let target = dir.path().join("elsewhere");
        std::fs::write(&target, "untouched").unwrap();
        let plist = dir.path().join("m.plist");
        std::os::unix::fs::symlink(&target, &plist).unwrap();
        let ok = Fake::default();
        ensure_agent(dir.path(), "m", SERVICE, Path::new("/h/x"), false, &ok).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "untouched", "the file the symlink pointed at was not written");
        assert!(std::fs::symlink_metadata(&plist).unwrap().file_type().is_file());
        assert!(std::fs::read_dir(dir.path()).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")));
    }

    #[test]
    fn turning_voice_off_unloads_the_agent_and_removes_its_plist() {
        let dir = tempfile::tempdir().unwrap();
        let ctl = Fake::default();
        ensure_agent(dir.path(), "l", SERVICE, Path::new("/h/x"), false, &ctl).unwrap();
        assert!(agent_installed(dir.path(), "l"));
        ctl.calls.borrow_mut().clear();
        remove_agent(dir.path(), "l", &ctl);
        assert_eq!(*ctl.calls.borrow(), vec!["bootout"]);
        assert!(!agent_installed(dir.path(), "l") && !ctl.loaded.get());
        ctl.calls.borrow_mut().clear();
        remove_agent(dir.path(), "l", &ctl);
        assert!(ctl.calls.borrow().is_empty(), "nothing to remove, nothing run");
    }

    #[test]
    fn the_real_label_and_service_are_the_helpers() {
        assert_eq!(AGENT_LABEL, trust::HELPER_ID);
        assert!(ante_voice::ipc::SERVICE.starts_with(trust::HELPER_ID));
        assert!(agent_plist(AGENT_LABEL, ante_voice::ipc::SERVICE, Path::new("/x")).unwrap().contains(ante_voice::ipc::SERVICE));
    }


    // ---- The real client against the helper's own server loop (a fake microphone and engine over channels).

    use ante_voice::client::Link;
    use ante_voice::ipc::{self, Incoming, Inbound, Permission, Request};
    use ante_voice::VoiceError;
    use ante_voice_helper::{serve, Capturing, Fault, Platform, Reply, Tick};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    use std::sync::mpsc::{channel, Sender};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Default)]
    struct Fakemic {
        permission: Mutex<Option<Permission>>,
        opened: AtomicUsize,
        closed: AtomicUsize,
        fail_transcribe: AtomicBool,
    }
    struct Mic(Arc<Fakemic>);
    impl Drop for Mic {
        fn drop(&mut self) {
            self.0.closed.fetch_add(1, SeqCst);
        }
    }
    impl Capturing for Mic {
        fn tick(&mut self) -> Tick {
            Tick { failed: false, level: 0.7, elapsed_ms: 80, full: false }
        }
        fn finish(self: Box<Self>) -> Result<Vec<f32>, VoiceError> {
            Ok(vec![0.1; 16_000])
        }
        fn cancel(self: Box<Self>) {}
    }
    struct Plat(Arc<Fakemic>);
    impl Platform for Plat {
        fn prepare(&self) -> Result<(), VoiceError> {
            Ok(())
        }
        fn permission(&self) -> Permission {
            self.0.permission.lock().unwrap().unwrap_or(Permission::Granted)
        }
        fn request_permission(&self) -> bool {
            false
        }
        fn input_available(&self) -> bool {
            true
        }
        fn open_capture(&self) -> Result<Box<dyn Capturing>, VoiceError> {
            self.0.opened.fetch_add(1, SeqCst);
            Ok(Box::new(Mic(self.0.clone())))
        }
        fn transcribe(&self, _: &[f32], dictionary: &ante_voice::dictionary::Dictionary) -> Result<String, VoiceError> {
            if self.0.fail_transcribe.load(SeqCst) {
                return Err(VoiceError::Transcription);
            }
            Ok(format!("heard with {} terms", dictionary.terms.len()))
        }
    }

    /// The app's link wired straight to the helper's server loop. `inject` puts something on the app's incoming side
    /// as the transport would after judging a message's sender.
    struct Wire {
        client: Result<Client, &'static str>,
        inject: Sender<Incoming>,
        server: std::thread::JoinHandle<Result<(), Fault>>,
    }

    fn wire(fake: &Arc<Fakemic>) -> Wire {
        let (in_tx, inbound) = channel::<Inbound>();
        let (app_tx, incoming) = channel::<Incoming>();
        let reply: Reply = {
            let to_app = Mutex::new(app_tx.clone());
            Arc::new(move |m| {
                let _ = to_app.lock().unwrap().send(Incoming::Message(m.clone()));
            })
        };
        let platform = Plat(fake.clone());
        let server = std::thread::spawn(move || serve(inbound, reply, Arc::new(platform)));
        let (send_tx, close_tx) = (Mutex::new(in_tx.clone()), Mutex::new(in_tx));
        let link = Link {
            send: Box::new(move |text| send_tx.lock().unwrap().send(ipc::decode::<Request>(text).map_or(Inbound::Malformed, Inbound::Request)).is_ok()),
            close: Box::new(move || {
                let _ = close_tx.lock().unwrap().send(Inbound::Closed);
            }),
            incoming,
        };
        Wire { client: Client::connect(link), inject: app_tx, server }
    }

    fn linked(fake: &Arc<Fakemic>) -> Client {
        wire(fake).client.unwrap()
    }

    fn sink() -> (Sink, Arc<Mutex<Vec<Event>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        (Arc::new(move |e| s.lock().unwrap().push(e)), seen)
    }

    fn wait(what: &str, f: impl Fn() -> bool) {
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while !f() {
            assert!(std::time::Instant::now() < end, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn the_client_gets_levels_then_the_text_and_the_owner_is_the_window_that_started() {
        let fake = Arc::new(Fakemic::default());
        let c = linked(&fake);
        wait("the status reply", || c.cached().permission == Permission::Granted);
        let (s, seen) = sink();
        c.start("main", s).unwrap();
        assert_eq!(c.owner().as_deref(), Some("main"));
        assert_eq!(c.start("other", sink().0), Err("busy"), "one take at a time");
        assert_eq!(c.owner().as_deref(), Some("main"), "a refused start does not take the take over");
        wait("a meter tick", || seen.lock().unwrap().iter().any(|e| matches!(e, Event::Level { level, .. } if *level == 0.7)));
        let take = c.finish(ante_voice::dictionary::Dictionary::default()).unwrap();
        assert_eq!((take.text.as_str(), take.cancelled), ("heard with 0 terms", false));
        assert_eq!(c.owner(), None);
        assert_eq!((fake.opened.load(SeqCst), fake.closed.load(SeqCst)), (1, 1));
        assert_eq!(c.finish(ante_voice::dictionary::Dictionary::default()).unwrap_err(), "not-recording");
    }

    #[test]
    fn a_denial_is_not_final_on_the_same_connection() {
        let fake = Arc::new(Fakemic::default());
        *fake.permission.lock().unwrap() = Some(Permission::Denied);
        let c = linked(&fake);
        assert_eq!(c.start("main", sink().0), Err("permission-denied"));
        assert_eq!(c.cached().permission, Permission::Denied);
        assert_eq!(c.owner(), None, "a failed start leaves no owner");
        assert_eq!(fake.opened.load(SeqCst), 0);
        // The owner turns Ante Voice on in System Settings; the helper keeps running.
        *fake.permission.lock().unwrap() = Some(Permission::Granted);
        assert_eq!(c.cached().permission, Permission::Denied, "control: the remembered answer is stale until the helper is asked");
        assert_eq!(c.refresh_status().permission, Permission::Granted);
        c.start("main", sink().0).unwrap();
        assert_eq!(fake.opened.load(SeqCst), 1);
        assert_eq!(c.finish(ante_voice::dictionary::Dictionary::default()).unwrap().text, "heard with 0 terms");
        *fake.permission.lock().unwrap() = Some(Permission::Denied);
        assert_eq!(c.refresh_status().permission, Permission::Denied);
        assert_eq!(c.start("main", sink().0), Err("permission-denied"));
    }

    #[test]
    fn an_engine_failure_is_a_sanitized_code_and_cancel_discards() {
        let fake = Arc::new(Fakemic::default());
        fake.fail_transcribe.store(true, SeqCst);
        let c = linked(&fake);
        c.start("main", sink().0).unwrap();
        assert_eq!(c.finish(ante_voice::dictionary::Dictionary::default()).unwrap_err(), "transcription-failed");
        fake.fail_transcribe.store(false, SeqCst);
        c.start("main", sink().0).unwrap();
        c.cancel();
        assert_eq!(c.owner(), None);
        wait("the microphone to close", || fake.closed.load(SeqCst) == 2);
        c.start("main", sink().0).unwrap();
    }

    #[test]
    fn dropping_the_client_closes_the_connection_which_ends_the_take_and_closes_the_microphone() {
        let fake = Arc::new(Fakemic::default());
        let w = wire(&fake);
        let c = w.client.unwrap();
        c.start("main", sink().0).unwrap();
        assert_eq!(fake.opened.load(SeqCst), 1);
        drop(c);
        assert_eq!(w.server.join().unwrap(), Ok(()), "the helper saw the connection end");
        assert_eq!((fake.opened.load(SeqCst), fake.closed.load(SeqCst)), (1, 1), "no take is left recording");
    }

    #[test]
    fn a_helper_that_goes_away_ends_the_take_and_the_link() {
        let fake = Arc::new(Fakemic::default());
        let w = wire(&fake);
        let c = w.client.unwrap();
        let (s, seen) = sink();
        c.start("main", s).unwrap();
        w.inject.send(Incoming::Closed).unwrap();
        wait("the link to notice", || !c.alive());
        // The link is marked dead first; the take is told and ended right after.
        wait("the take to end", || c.owner().is_none());
        assert!(seen.lock().unwrap().contains(&Event::Error { code: "failed" }));
        assert_eq!(c.finish(ante_voice::dictionary::Dictionary::default()).unwrap_err(), "not-recording");
        // The dead link told the helper to end the take, and asking it anything now does not hang.
        assert_eq!(w.server.join().unwrap(), Ok(()));
        assert_eq!(fake.closed.load(SeqCst), 1);
        let t = std::time::Instant::now();
        let _ = c.refresh_status();
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_message_from_something_that_is_not_the_helper_drops_the_link_and_ends_the_take() {
        let fake = Arc::new(Fakemic::default());
        let w = wire(&fake);
        let c = w.client.unwrap();
        let (s, seen) = sink();
        c.start("main", s).unwrap();
        wait("a meter tick", || seen.lock().unwrap().iter().any(|e| matches!(e, Event::Level { .. })));
        // The transport judged a message's sender and it is not the helper: nothing it says is acted on.
        w.inject.send(Incoming::Refused).unwrap();
        wait("the link to be dropped", || !c.alive());
        // The link is marked dead first; the take is told and ended right after.
        wait("the take to end", || c.owner().is_none());
        assert!(seen.lock().unwrap().contains(&Event::Error { code: "failed" }));
        assert_eq!(w.server.join().unwrap(), Ok(()), "the connection was closed, so the helper ended the take");
        assert_eq!(fake.closed.load(SeqCst), 1);
    }

    #[test]
    fn a_first_answer_from_something_that_is_not_the_helper_never_becomes_a_link() {
        let (to_app, incoming) = channel::<Incoming>();
        let closed = Arc::new(AtomicBool::new(false));
        let flag = closed.clone();
        let link = Link {
            send: Box::new(move |_| to_app.send(Incoming::Refused).is_ok()),
            close: Box::new(move || flag.store(true, SeqCst)),
            incoming,
        };
        assert_eq!(Client::connect(link).err(), Some("failed"));
        assert!(closed.load(SeqCst), "the connection is closed");
    }

    #[test]
    fn a_peer_that_does_not_echo_the_nonce_is_not_the_helper() {
        let (to_app, incoming) = channel::<Incoming>();
        let link = Link {
            send: Box::new(move |_| to_app.send(Incoming::Message(ipc::Message::Ready { protocol: ipc::PROTOCOL, token: "00".repeat(32) })).is_ok()),
            close: Box::new(|| {}),
            incoming,
        };
        assert_eq!(Client::connect(link).err(), Some("failed"));
    }
}
