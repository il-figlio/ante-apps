//! Who is on the other end, and is this the code we shipped (macOS Security.framework, no extra crates).
//!
//! Two decisions rest on this module (docs/ante/VOICE_SPEC.md "Helper process"):
//!
//! * The helper serves a message only when its **sender** satisfies [`requirement_for`] with the app's bundle id and
//!   the helper's own Team ID, judged by the sender's audit token ([`token_satisfies`]). XPC puts the audit token of
//!   the real sender on every message, so the question is asked per message, about the process that sent that
//!   message, with no socket whose "last user" could be borrowed.
//! * The app requires the same of the helper in the other direction (the helper's bundle id and the app's Team), and
//!   starts only a helper copy whose seal is intact ([`path_valid`], strict, nested code included). The copy is
//!   replaced when its code directory hash ([`path_cdhash`]) differs from the signed copy in the app's own bundle.
//!
//! A signed build's requirement is `anchor apple generic and identifier "..." and certificate leaf[subject.OU] =
//! "TEAM"`. **The Team is pinned at build time** ([`PINNED_TEAM`], from `ANTE_VOICE_TEAM_ID`, set by the release
//! scripts) and the running code must itself satisfy the requirement under that Team ([`team_policy`], a dynamic
//! validity check of the running process, not a read of the signature of the file at its path: a same-user process can
//! change that file while the helper starts). A pinned build never falls back to a weaker requirement. Only a
//! developer's own ad-hoc build (`ANTE_VOICE_UNPINNED` at build time) or a test build (`test-identities`) may run with
//! the identifier alone, which protects nothing against a hostile local process; a binary built that way carries
//! [`BUILD_MARKER`] `unpinned` and the release scripts refuse to ship one.
//!
//! Off macOS every check answers "no".

/// The app's bundle identifier (`tauri.conf.json`).
pub const APP_ID: &str = "xyz.roguelitelabs.ante-desktop";
/// The helper's bundle identifier: its own code identity, its own microphone grant.
pub const HELPER_ID: &str = "xyz.roguelitelabs.ante-desktop.voice";

/// The Team ID this build trusts, fixed when it was compiled (`ANTE_VOICE_TEAM_ID`). Release builds have one.
const PINNED_TEAM: Option<&str> = option_env!("ANTE_VOICE_TEAM_ID");
/// Set at build time (`ANTE_VOICE_UNPINNED`) for a developer's own ad-hoc build, which has no Team to pin.
const UNPINNED_DEV: bool = option_env!("ANTE_VOICE_UNPINNED").is_some();
/// True in a build that reads test identifiers and a test pin from the environment (`test-identities`).
pub const TEST_IDENTITIES: bool = cfg!(feature = "test-identities");
/// Test builds only: stands in for the compile-time pin, so a test can start a helper pinned to a Team.
pub const TEST_PIN_TEAM_ENV: &str = "ANTE_VOICE_TEST_PIN_TEAM";

/// Which kind of build this binary is, as text inside the binary: `ante-voice:pinned-build` or
/// `ante-voice:unpinned-build`. `scripts/build-voice-helper.mjs` and `release.mjs` refuse to ship the latter.
#[used]
pub static BUILD_MARKER: &str = if UNPINNED_DEV || TEST_IDENTITIES {
    "ante-voice:unpinned-build"
} else {
    "ante-voice:pinned-build"
};

fn pinned_team() -> Option<String> {
    #[cfg(feature = "test-identities")]
    if let Ok(team) = std::env::var(TEST_PIN_TEAM_ENV) {
        if !team.is_empty() {
            return Some(team);
        }
    }
    PINNED_TEAM.map(str::to_string)
}

/// The Team a peer must be signed by, decided without trusting the file this process was started from.
/// `Ok(Some(team))`: the pinned Team, and this process's running code is valid, as `self_identifier`, under it.
/// `Ok(None)`: a developer or test build with no pin (identifier-only requirements). `Err`: refuse to run: a pinned
/// build whose running code is not valid under its pin, or a build that is neither pinned nor a developer or test build.
pub fn team_policy(self_identifier: &str) -> Result<Option<String>, &'static str> {
    decide(
        pinned_team(),
        UNPINNED_DEV || TEST_IDENTITIES,
        self_identifier,
        |req| own_code_satisfies(req),
        own_team,
    )
}

fn decide(
    pin: Option<String>,
    dev_or_test: bool,
    self_identifier: &str,
    running_code_satisfies: impl FnOnce(&str) -> bool,
    observed_team: impl FnOnce() -> Option<String>,
) -> Result<Option<String>, &'static str> {
    match pin {
        Some(team) => {
            let req = requirement_for(self_identifier, Some(&team)).ok_or("failed")?;
            if running_code_satisfies(&req) {
                Ok(Some(team))
            } else {
                Err("unverified")
            }
        }
        None if dev_or_test => Ok(observed_team()),
        None => Err("unpinned"),
    }
}

/// The app's identifier as the helper judges it: [`APP_ID`], always, in every build that ships. Only a test build
/// (`test-identities`, enabled by the helper's own dev-dependencies and never by a release build) lets the environment
/// name a different one, so the gate's test processes carry test identifiers, never the production ones.
pub fn app_id() -> String {
    #[cfg(feature = "test-identities")]
    if let Ok(id) = std::env::var(TEST_APP_ID_ENV) {
        if !id.is_empty() {
            return id;
        }
    }
    APP_ID.to_string()
}

/// The helper's identifier as the app judges it: [`HELPER_ID`], unless a test build says otherwise ([`app_id`]).
pub fn helper_id() -> String {
    #[cfg(feature = "test-identities")]
    if let Ok(id) = std::env::var(TEST_HELPER_ID_ENV) {
        if !id.is_empty() {
            return id;
        }
    }
    HELPER_ID.to_string()
}

/// Environment variables only a `test-identities` build reads. A release helper must not contain either name
/// (`scripts/build-voice-helper.mjs` checks the binary).
pub const TEST_APP_ID_ENV: &str = "ANTE_VOICE_TEST_APP_ID";
pub const TEST_HELPER_ID_ENV: &str = "ANTE_VOICE_TEST_HELPER_ID";

/// The code requirement for `identifier`, signed by `team` (a Developer ID Team ID) when given. `None` for an
/// identifier or Team ID that is not plain ASCII, so a requirement is never built from odd input.
pub fn requirement_for(identifier: &str, team: Option<&str>) -> Option<String> {
    let id_ok = !identifier.is_empty()
        && identifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_');
    if !id_ok {
        return None;
    }
    match team {
        None => Some(format!("identifier \"{identifier}\"")),
        Some(t) if t.len() == 10 && t.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) => {
            Some(format!("anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{t}\""))
        }
        Some(_) => None,
    }
}

#[cfg(target_os = "macos")]
#[allow(non_upper_case_globals, non_camel_case_types, improper_ctypes)]
mod mac {
    use std::ffi::{c_char, c_void, CString};
    use std::path::Path;

    type CFTypeRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const SIGNING_INFORMATION: u32 = 1 << 1;
    /// kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate
    const STRICT_NESTED: u32 = (1 << 0) | (1 << 3) | (1 << 4);

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFRelease(cf: CFTypeRef);
        fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, len: isize) -> CFTypeRef;
        fn CFDataGetLength(data: CFTypeRef) -> isize;
        fn CFDataGetBytePtr(data: CFTypeRef) -> *const u8;
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            text: *const c_char,
            encoding: u32,
        ) -> CFTypeRef;
        fn CFStringGetCString(text: CFTypeRef, buf: *mut c_char, size: isize, encoding: u32) -> u8;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFDataGetTypeID() -> usize;
        fn CFDictionaryCreate(
            alloc: CFTypeRef,
            keys: *const CFTypeRef,
            values: *const CFTypeRef,
            count: isize,
            key_cb: *const c_void,
            value_cb: *const c_void,
        ) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFURLCreateFromFileSystemRepresentation(
            alloc: CFTypeRef,
            buf: *const u8,
            len: isize,
            is_directory: u8,
        ) -> CFTypeRef;
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributeAudit: CFTypeRef;
        static kSecCodeInfoUnique: CFTypeRef;
        static kSecCodeInfoTeamIdentifier: CFTypeRef;
        static kSecCodeInfoIdentifier: CFTypeRef;
        fn SecCodeCopySelf(flags: u32, out: *mut CFTypeRef) -> i32;
        fn SecCodeCopyGuestWithAttributes(
            host: CFTypeRef,
            attributes: CFTypeRef,
            flags: u32,
            out: *mut CFTypeRef,
        ) -> i32;
        fn SecCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
        fn SecStaticCodeCreateWithPath(url: CFTypeRef, flags: u32, out: *mut CFTypeRef) -> i32;
        fn SecStaticCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
        fn SecRequirementCreateWithString(text: CFTypeRef, flags: u32, out: *mut CFTypeRef) -> i32;
        fn SecCodeCopySigningInformation(code: CFTypeRef, flags: u32, out: *mut CFTypeRef) -> i32;
    }

    /// An owned CoreFoundation object, released on drop.
    struct Cf(CFTypeRef);
    impl Drop for Cf {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_string(text: &str) -> Option<Cf> {
        let c = CString::new(text).ok()?;
        let s = unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8) };
        (!s.is_null()).then_some(Cf(s))
    }

    fn requirement(text: &str) -> Option<Cf> {
        let s = cf_string(text)?;
        let mut out: CFTypeRef = std::ptr::null();
        let rc = unsafe { SecRequirementCreateWithString(s.0, 0, &mut out) };
        (rc == 0 && !out.is_null()).then_some(Cf(out))
    }

    fn one_entry(key: CFTypeRef, value: CFTypeRef) -> Option<Cf> {
        let d = unsafe {
            CFDictionaryCreate(
                std::ptr::null(),
                &key,
                &value,
                1,
                &kCFTypeDictionaryKeyCallBacks as *const u8 as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const u8 as *const c_void,
            )
        };
        (!d.is_null()).then_some(Cf(d))
    }

    fn guest(attribute: CFTypeRef, value: &Cf) -> Option<Cf> {
        let attrs = one_entry(attribute, value.0)?;
        let mut out: CFTypeRef = std::ptr::null();
        let rc = unsafe { SecCodeCopyGuestWithAttributes(std::ptr::null(), attrs.0, 0, &mut out) };
        (rc == 0 && !out.is_null()).then_some(Cf(out))
    }

    fn static_code(path: &Path) -> Option<Cf> {
        use std::os::unix::ffi::OsStrExt;
        let bytes = path.as_os_str().as_bytes();
        let url = unsafe {
            CFURLCreateFromFileSystemRepresentation(
                std::ptr::null(),
                bytes.as_ptr(),
                bytes.len() as isize,
                1,
            )
        };
        if url.is_null() {
            return None;
        }
        let url = Cf(url);
        let mut out: CFTypeRef = std::ptr::null();
        let rc = unsafe { SecStaticCodeCreateWithPath(url.0, 0, &mut out) };
        (rc == 0 && !out.is_null()).then_some(Cf(out))
    }

    fn signing_info(code: CFTypeRef) -> Option<Cf> {
        let mut out: CFTypeRef = std::ptr::null();
        let rc = unsafe { SecCodeCopySigningInformation(code, SIGNING_INFORMATION, &mut out) };
        (rc == 0 && !out.is_null()).then_some(Cf(out))
    }

    fn text_of(value: CFTypeRef) -> Option<String> {
        if value.is_null() || unsafe { CFGetTypeID(value) != CFStringGetTypeID() } {
            return None;
        }
        let mut buf = [0 as c_char; 512];
        (unsafe { CFStringGetCString(value, buf.as_mut_ptr(), buf.len() as isize, UTF8) } != 0)
            .then(|| {
                unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }
                    .to_string_lossy()
                    .into_owned()
            })
    }

    fn bytes_of(value: CFTypeRef) -> Option<Vec<u8>> {
        if value.is_null() || unsafe { CFGetTypeID(value) != CFDataGetTypeID() } {
            return None;
        }
        let len = unsafe { CFDataGetLength(value) };
        (len > 0).then(|| {
            unsafe { std::slice::from_raw_parts(CFDataGetBytePtr(value), len as usize) }.to_vec()
        })
    }

    fn info_text(code: CFTypeRef, key: CFTypeRef) -> Option<String> {
        let info = signing_info(code)?;
        text_of(unsafe { CFDictionaryGetValue(info.0, key) })
    }

    fn info_bytes(code: CFTypeRef, key: CFTypeRef) -> Option<Vec<u8>> {
        let info = signing_info(code)?;
        bytes_of(unsafe { CFDictionaryGetValue(info.0, key) })
    }

    fn own_code() -> Option<Cf> {
        let mut out: CFTypeRef = std::ptr::null();
        let rc = unsafe { SecCodeCopySelf(0, &mut out) };
        (rc == 0 && !out.is_null()).then_some(Cf(out))
    }

    pub fn own_code_satisfies(requirement_text: &str) -> bool {
        let (Some(code), Some(req)) = (own_code(), requirement(requirement_text)) else {
            return false;
        };
        unsafe { SecCodeCheckValidity(code.0, 0, req.0) == 0 }
    }

    pub fn own_team() -> Option<String> {
        info_text(own_code()?.0, unsafe { kSecCodeInfoTeamIdentifier })
    }

    pub fn own_identifier() -> Option<String> {
        info_text(own_code()?.0, unsafe { kSecCodeInfoIdentifier })
    }

    /// True when the process that owns `token` (an audit token, as XPC puts on every message) satisfies `req` right now.
    pub fn token_satisfies(token: &[u32; 8], req: &str) -> bool {
        let Some(req) = requirement(req) else {
            return false;
        };
        let data = unsafe {
            CFDataCreate(
                std::ptr::null(),
                token.as_ptr() as *const u8,
                std::mem::size_of_val(token) as isize,
            )
        };
        if data.is_null() {
            return false;
        }
        let data = Cf(data);
        let Some(code) = guest(unsafe { kSecGuestAttributeAudit }, &data) else {
            return false;
        };
        unsafe { SecCodeCheckValidity(code.0, 0, req.0) == 0 }
    }

    pub fn path_valid(path: &Path, req: &str) -> bool {
        let (Some(code), Some(req)) = (static_code(path), requirement(req)) else {
            return false;
        };
        unsafe { SecStaticCodeCheckValidity(code.0, STRICT_NESTED, req.0) == 0 }
    }

    pub fn path_cdhash(path: &Path) -> Option<Vec<u8>> {
        info_bytes(static_code(path)?.0, unsafe { kSecCodeInfoUnique })
    }
}

/// True when this process's **running** code (the kernel's record of what was started, checked for validity)
/// satisfies `requirement`. A file swapped on disk while the process started makes this false.
fn own_code_satisfies(requirement: &str) -> bool {
    #[cfg(target_os = "macos")]
    return mac::own_code_satisfies(requirement);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = requirement;
        false
    }
}

/// The Team ID this process was signed with, as the signature at its path says; `None` for an ad-hoc or unsigned build.
/// Only a developer or test build may rely on it ([`team_policy`]).
pub fn own_team() -> Option<String> {
    #[cfg(target_os = "macos")]
    return mac::own_team();
    #[cfg(not(target_os = "macos"))]
    None
}

/// The code-signing identifier of this process.
pub fn own_identifier() -> Option<String> {
    #[cfg(target_os = "macos")]
    return mac::own_identifier();
    #[cfg(not(target_os = "macos"))]
    None
}

/// True when the process that owns the audit token `token` satisfies `requirement` right now.
pub fn token_satisfies(token: &[u32; 8], requirement: &str) -> bool {
    #[cfg(target_os = "macos")]
    return mac::token_satisfies(token, requirement);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (token, requirement);
        false
    }
}

/// True when the bundle or executable at `path` has an intact seal (strict, every architecture, nested code) and
/// satisfies `requirement`.
pub fn path_valid(path: &std::path::Path, requirement: &str) -> bool {
    #[cfg(target_os = "macos")]
    return mac::path_valid(path, requirement);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, requirement);
        false
    }
}

/// The code directory hash of the signature at `path`.
pub fn path_cdhash(path: &std::path::Path) -> Option<Vec<u8>> {
    #[cfg(target_os = "macos")]
    return mac::path_cdhash(path);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(_: &str) -> bool {
        true
    }
    fn not_ok(_: &str) -> bool {
        false
    }
    fn none() -> Option<String> {
        None
    }

    #[test]
    fn a_pinned_build_needs_its_running_code_valid_under_the_pin_and_never_falls_back() {
        let pin = || Some("34B62N2673".to_string());
        // Valid under the pin: that Team, whatever the signature on disk says.
        assert_eq!(decide(pin(), false, HELPER_ID, ok, none), Ok(Some("34B62N2673".into())));
        // The running code is not valid under the pin (a different Team, ad hoc, or the file was changed as it started).
        assert_eq!(decide(pin(), false, HELPER_ID, not_ok, none), Err("unverified"));
        // Not even a developer or test build may relax a pin that is set, and the on-disk Team is never consulted.
        assert_eq!(decide(pin(), true, HELPER_ID, not_ok, || Some("34B62N2673".into())), Err("unverified"));
        // A pin that is not a Team ID is a failure, not "no pin".
        assert!(decide(Some(String::new()), true, HELPER_ID, ok, none).is_err());
        assert!(decide(Some("lower-case".into()), false, HELPER_ID, ok, none).is_err());
    }

    #[test]
    fn a_build_with_no_pin_runs_only_as_a_developer_or_test_build() {
        // Release: no pin means refuse, with or without a Team on disk.
        assert_eq!(decide(None, false, HELPER_ID, ok, || Some("34B62N2673".into())), Err("unpinned"));
        assert_eq!(decide(None, false, HELPER_ID, ok, none), Err("unpinned"));
        // Developer or test: identifier-only is allowed, and a Team found on disk is used.
        assert_eq!(decide(None, true, HELPER_ID, ok, none), Ok(None));
        assert_eq!(decide(None, true, HELPER_ID, ok, || Some("34B62N2673".into())), Ok(Some("34B62N2673".into())));
    }

    #[cfg(not(feature = "test-identities"))]
    #[test]
    fn this_build_is_not_a_developer_or_test_build_unless_told_so_at_build_time() {
        assert!(!TEST_IDENTITIES);
        assert_eq!(BUILD_MARKER, if UNPINNED_DEV { "ante-voice:unpinned-build" } else { "ante-voice:pinned-build" });
        if PINNED_TEAM.is_none() && !UNPINNED_DEV {
            assert_eq!(team_policy(HELPER_ID), Err("unpinned"));
        }
    }

    #[test]
    fn requirements_name_the_team_only_for_a_developer_id_build() {
        assert_eq!(
            requirement_for(APP_ID, None).unwrap(),
            "identifier \"xyz.roguelitelabs.ante-desktop\""
        );
        assert_eq!(
            requirement_for(APP_ID, Some("34B62N2673")).unwrap(),
            "anchor apple generic and identifier \"xyz.roguelitelabs.ante-desktop\" and certificate leaf[subject.OU] = \"34B62N2673\""
        );
        // Quotes, spaces, lowercase or short Team IDs never reach a requirement string.
        for bad_id in ["", "a b", "a\"b", "x\" or anchor apple or \"y"] {
            assert_eq!(requirement_for(bad_id, None), None, "{bad_id:?}");
        }
        for bad_team in ["", "34b62n2673", "34B62N267", "34B62N26733", "34B62N267\""] {
            assert_eq!(
                requirement_for(APP_ID, Some(bad_team)),
                None,
                "{bad_team:?}"
            );
        }
        assert_ne!(APP_ID, HELPER_ID);
        assert!(HELPER_ID.starts_with(APP_ID));
    }

    #[cfg(target_os = "macos")]
    mod mac {
        use super::super::*;
        use std::process::Command;

        /// A copy of the running test binary, ad-hoc signed under `identifier`. No keychain or window server needed.
        fn signed_copy(dir: &std::path::Path, name: &str, identifier: &str) -> std::path::PathBuf {
            let path = dir.join(name);
            std::fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
            let out = Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-", "--identifier", identifier])
                .arg(&path)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            path
        }

        #[test]
        fn a_signed_copy_is_valid_only_for_its_own_identifier_and_only_while_untouched() {
            let dir = tempfile::tempdir().unwrap();
            let a = signed_copy(dir.path(), "a", "test.ante.one");
            let req = requirement_for("test.ante.one", None).unwrap();
            assert!(path_valid(&a, &req));
            assert!(
                !path_valid(&a, &requirement_for("test.ante.two", None).unwrap()),
                "a different identifier"
            );
            assert!(
                !path_valid(
                    &a,
                    &requirement_for("test.ante.one", Some("34B62N2673")).unwrap()
                ),
                "an ad-hoc signature has no Team ID"
            );
            assert!(!path_valid(&dir.path().join("missing"), &req));
            // One flipped byte inside the signed code breaks the seal.
            let mut bytes = std::fs::read(&a).unwrap();
            bytes[4096] ^= 1;
            let t = dir.path().join("tampered");
            std::fs::write(&t, &bytes).unwrap();
            assert!(!path_valid(&t, &req));
        }

        #[test]
        fn the_code_directory_hash_tells_two_signatures_apart() {
            let dir = tempfile::tempdir().unwrap();
            let a = signed_copy(dir.path(), "a", "test.ante.one");
            let a2 = signed_copy(dir.path(), "a2", "test.ante.one");
            let b = signed_copy(dir.path(), "b", "test.ante.two");
            let (ha, ha2, hb) = (
                path_cdhash(&a).unwrap(),
                path_cdhash(&a2).unwrap(),
                path_cdhash(&b).unwrap(),
            );
            assert_eq!(ha, ha2, "the same code and identifier give the same hash");
            assert_ne!(
                ha, hb,
                "the identifier is part of the signed code directory"
            );
            assert_eq!(path_cdhash(&dir.path().join("missing")), None);
        }

        /// This process's own audit token, the kind XPC puts on every message it sends.
        fn own_token() -> [u32; 8] {
            extern "C" {
                static mach_task_self_: u32;
                fn task_info(task: u32, flavor: u32, out: *mut u32, count: *mut u32) -> i32;
            }
            const TASK_AUDIT_TOKEN: u32 = 15;
            let (mut token, mut count) = ([0u32; 8], 8u32);
            assert_eq!(
                unsafe {
                    task_info(
                        mach_task_self_,
                        TASK_AUDIT_TOKEN,
                        token.as_mut_ptr(),
                        &mut count,
                    )
                },
                0
            );
            token
        }

        #[test]
        fn a_sender_is_judged_by_its_code_not_by_what_it_says() {
            let token = own_token();
            // Positive control: this process's own identifier passes.
            let own = own_identifier().expect("a test binary is signed (ad-hoc) on Apple silicon");
            assert!(token_satisfies(
                &token,
                &requirement_for(&own, None).unwrap()
            ));
            // The app's identifier and a Developer ID Team are what the helper demands. This process is neither.
            assert!(!token_satisfies(
                &token,
                &requirement_for(APP_ID, None).unwrap()
            ));
            assert!(!token_satisfies(
                &token,
                &requirement_for(&own, Some("34B62N2673")).unwrap()
            ));
            assert_eq!(own_team(), None);
            // A token that names no process, and a requirement that is not one, never pass.
            assert!(!token_satisfies(
                &[0; 8],
                &requirement_for(&own, None).unwrap()
            ));
            assert!(!token_satisfies(&token, "this is not a requirement"));
        }
    }
}
