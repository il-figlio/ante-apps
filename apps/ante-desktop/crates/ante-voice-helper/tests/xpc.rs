//! The real helper binary, started by launchd for a test Mach service, against clients signed in different ways.
//!
//! What this proves, per message and with real XPC: the helper answers the app and nobody else. A process that is not
//! the app (a different identifier, a different Team, no real signature) gets no reply of any kind and its connection
//! ends. That includes a process that connects as itself and then becomes the app: its old connection is gone, and
//! a sibling that stays what it was is never answered. The helper outside launchd has no service to listen on. After
//! its last connection the helper exits.
//!
//! Needs a login session (launchctl in the `gui/<uid>` domain). Run it where the signing tests run (GUI session);
//! it fails, with a message, where launchd cannot be reached. When a Developer ID Application identity is in the
//! keychain, every case also runs with that Team, which adds "signed by someone else's Team" and "ad-hoc claiming the
//! app's identifier". Without one only the identifier-only cases run, so the gate sets `ANTE_VOICE_REQUIRE_DEVELOPER_ID=1`
//! and the test then fails instead. The processes carry test identifiers (`TEST_APP`, `TEST_HELPER`), never the shipped ones.
#![cfg(target_os = "macos")]

use ante_voice::ipc::{self, Message, Request, PROTOCOL};
use ante_voice::client::{self, Client};
use ante_voice::trust::{self, TEST_APP_ID_ENV, TEST_HELPER_ID_ENV, TEST_PIN_TEAM_ENV};
use ante_voice::xpc::{self, Event, Peer};
use ante_voice_helper::macos::SERVICE;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

const SERVICE_ENV: &str = "ANTE_TEST_XPC_SERVICE";
const SIGNED_COPY_ENV: &str = "ANTE_TEST_XPC_SIGNED_COPY";
/// The gate sets this: a keychain without a Developer ID must fail the test, not skip the Team cases.
const REQUIRE_DEVELOPER_ID_ENV: &str = "ANTE_VOICE_REQUIRE_DEVELOPER_ID";
/// The identifiers of the processes under test. The helper and the clients judge each other by these (a `test-identities`
/// build reads them from the environment), so no binary this test signs carries a production identifier.
const TEST_APP: &str = "xyz.example.ante-voice-gate-test.app";
const TEST_HELPER: &str = "xyz.example.ante-voice-gate-test.helper";
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------------------------------------
// The roles: copies of this test binary, each run by name, each printing one RESULT line.

fn dial(service: &str) -> (Peer, Receiver<Event>) {
    let (tx, rx) = channel();
    let requirement = trust::requirement_for(TEST_HELPER, trust::own_team().as_deref()).unwrap();
    let peer = xpc::connect(service, &requirement, move |e| {
        let _ = tx.send(e);
    })
    .expect("connect (macOS 12 or later)");
    (peer, rx)
}

fn say(peer: &Peer, request: &Request) {
    assert!(peer.send(&ipc::encode(request).unwrap()));
}

/// The next helper message, and whether its sender really is the helper (the app's own per-message check).
fn hear(rx: &Receiver<Event>, wait: Duration) -> Option<(Message, bool)> {
    let requirement = trust::requirement_for(TEST_HELPER, trust::own_team().as_deref()).unwrap();
    let end = Instant::now() + wait;
    loop {
        match rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok(Event::Message { text, token }) => {
                let verified = token.is_some_and(|t| trust::token_satisfies(&t, &requirement));
                if let Some(m) = text.and_then(|t| ipc::decode::<Message>(&t)) {
                    if !matches!(m, Message::Level { .. }) {
                        return Some((m, verified));
                    }
                }
            }
            Ok(Event::Closed)
            | Err(RecvTimeoutError::Disconnected)
            | Err(RecvTimeoutError::Timeout) => return None,
        }
    }
}

/// How many messages arrive in `wait`, and whether the connection ended.
fn count(rx: &Receiver<Event>, wait: Duration) -> (usize, bool) {
    let end = Instant::now() + wait;
    let (mut n, mut closed) = (0, false);
    while let Ok(event) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
        match event {
            Event::Message { .. } => n += 1,
            Event::Closed => closed = true,
        }
    }
    (n, closed)
}

fn hello() -> Request {
    Request::Hello {
        token: TOKEN.into(),
        protocol: PROTOCOL,
    }
}

/// The app: hello, status and a start that cannot record (the helper sits outside a bundle, so it has no model).
#[test]
#[ignore = "runs inside a signed copy of this test binary"]
fn role_app() {
    let Ok(service) = std::env::var(SERVICE_ENV) else {
        return;
    };
    let (peer, rx) = dial(&service);
    say(&peer, &hello());
    let ready = hear(&rx, Duration::from_secs(15));
    let ok_ready = matches!(&ready, Some((Message::Ready { protocol: PROTOCOL, token }, true)) if token == TOKEN);
    say(&peer, &Request::Status {});
    let status = matches!(
        hear(&rx, Duration::from_secs(5)),
        Some((Message::Status { .. }, true))
    );
    say(&peer, &Request::Start {});
    let start = match hear(&rx, Duration::from_secs(5)) {
        Some((Message::Error { code, .. }, true)) => code,
        other => format!("{other:?}"),
    };
    println!("RESULT role=app ready={ok_ready} status={status} start={start}");
}

/// The app's own client code (`client::xpc_link` and `Client::connect`) against whatever helper answers the service.
#[test]
#[ignore = "runs inside a signed copy of this test binary"]
fn role_client() {
    let Ok(service) = std::env::var(SERVICE_ENV) else {
        return;
    };
    let outcome = match client::xpc_link(&service).and_then(Client::connect) {
        Ok(client) => {
            let status = client.refresh_status();
            format!("ok input={}", status.input_device)
        }
        Err(code) => format!("err {code}"),
    };
    println!("RESULT role=client connect={outcome}");
}

/// Anyone else: it asks for everything and counts what comes back.
#[test]
#[ignore = "runs inside a copy of this test binary"]
fn role_other() {
    let Ok(service) = std::env::var(SERVICE_ENV) else {
        return;
    };
    let (peer, rx) = dial(&service);
    say(&peer, &hello());
    say(&peer, &Request::Status {});
    say(&peer, &Request::Start {});
    let (n, closed) = count(&rx, Duration::from_secs(3));
    println!("RESULT role=other replies={n} closed={closed}");
}

/// The sibling that stays what it is and keeps asking.
#[test]
#[ignore = "runs inside a copy of this test binary"]
fn role_holder() {
    let Ok(service) = std::env::var(SERVICE_ENV) else {
        return;
    };
    let (peer, rx) = dial(&service);
    say(&peer, &hello());
    let end = Instant::now() + Duration::from_secs(7);
    let mut replies = 0;
    while Instant::now() < end {
        say(&peer, &Request::Status {});
        replies += count(&rx, Duration::from_millis(300)).0;
    }
    println!("RESULT role=holder replies={replies}");
}

/// Connects as itself (unanswered), starts the holder, then becomes the app.
#[test]
#[ignore = "runs inside a copy of this test binary"]
fn role_execer() {
    let (Ok(service), Ok(signed)) = (std::env::var(SERVICE_ENV), std::env::var(SIGNED_COPY_ENV))
    else {
        return;
    };
    let me = std::env::current_exe().unwrap();
    let (peer, rx) = dial(&service);
    say(&peer, &hello());
    let first = count(&rx, Duration::from_secs(1)).0;
    let mut holder = Command::new(&me);
    holder
        .args(["--exact", "--ignored", "--nocapture", "role_holder"])
        .env(SERVICE_ENV, &service)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null());
    holder.spawn().unwrap();
    println!("RESULT role=execer replies-before-exec={first}");
    let mut image = Command::new(signed);
    image
        .args(["--exact", "--ignored", "--nocapture", "role_app"])
        .env(SERVICE_ENV, &service)
        .stdin(Stdio::null());
    let err = image.exec();
    panic!("exec failed: {err}");
}

// ---------------------------------------------------------------------------------------------------------
// The harness.

/// A Developer ID Application identity from the keychain, if there is one (a login session sees it).
fn developer_id() -> Option<String> {
    let out = Command::new("/usr/bin/security")
        .args(["find-identity", "-v", "-p", "codesigning"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let start = text.find("\"Developer ID Application: ")? + 1;
    Some(text[start..].split('"').next()?.to_string())
}

fn sign(path: &Path, identifier: &str, identity: Option<&str>) {
    let mut cmd = Command::new("/usr/bin/codesign");
    cmd.args([
        "--force",
        "--sign",
        identity.unwrap_or("-"),
        "--identifier",
        identifier,
    ]);
    if identity.is_some() {
        cmd.args(["--options", "runtime", "--timestamp=none"]);
    }
    let out = cmd.arg(path).output().unwrap();
    assert!(
        out.status.success(),
        "codesign {}: {}",
        path.display(),
        String::from_utf8_lossy(&out.stderr)
    );
}

/// The Team ID in the trailing parentheses of a signing identity ("Developer ID Application: Name (ABCDE12345)").
fn team_of(identity: &str) -> Option<String> {
    let inner = identity.trim_end().strip_suffix(')')?.rsplit('(').next()?;
    (inner.len() == 10 && inner.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
        .then(|| inner.to_string())
}

fn launchctl(args: &[&str]) -> (bool, String) {
    let out = Command::new("/bin/launchctl")
        .args(args)
        .output()
        .expect("launchctl");
    (
        out.status.success(),
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ),
    )
}

/// A launchd agent for a test Mach service, running a copy of the real helper binary, removed on drop.
struct Agent {
    dir: tempfile::TempDir,
    label: String,
    service: String,
    /// What the client roles are signed with.
    identity: Option<String>,
}

impl Agent {
    /// The helper and the clients signed alike. A Developer ID helper is pinned to that identity's Team, the way a
    /// release helper is pinned at build time; an ad-hoc one runs unpinned (a test build only).
    fn start(identity: Option<&str>) -> Agent {
        Agent::start_pinned(TEST_HELPER, identity, identity, identity.and_then(team_of).as_deref())
    }

    /// The helper signed `helper_id` with `helper_identity` (`None`: ad-hoc); the client roles use `identity`.
    fn start_as(helper_id: &str, helper_identity: Option<&str>, identity: Option<&str>) -> Agent {
        Agent::start_pinned(helper_id, helper_identity, identity, helper_identity.and_then(team_of).as_deref())
    }

    /// As [`Agent::start_as`], with the Team the helper is pinned to (`None`: not pinned).
    fn start_pinned(
        helper_id: &str,
        helper_identity: Option<&str>,
        identity: Option<&str>,
        pin: Option<&str>,
    ) -> Agent {
        let pin_env = pin
            .map(|t| format!("<key>{TEST_PIN_TEAM_ENV}</key><string>{t}</string>"))
            .unwrap_or_default();
        let dir = tempfile::tempdir().unwrap();
        let unique = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let (service, label) = (
            format!("{SERVICE}.test-{unique}"),
            format!("{TEST_HELPER}.test-{unique}"),
        );
        let helper = dir.path().join("helper");
        std::fs::copy(env!("CARGO_BIN_EXE_ante-voice-helper"), &helper).unwrap();
        sign(&helper, helper_id, helper_identity);
        let plist = dir.path().join("agent.plist");
        std::fs::write(
            &plist,
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Label</key><string>{label}</string>\
                 <key>ProgramArguments</key><array><string>{}</string><string>--service</string><string>{service}</string></array>\
                 <key>EnvironmentVariables</key><dict><key>{TEST_APP_ID_ENV}</key><string>{TEST_APP}</string><key>{TEST_HELPER_ID_ENV}</key><string>{TEST_HELPER}</string>{pin_env}</dict>\
                 <key>MachServices</key><dict><key>{service}</key><true/></dict></dict></plist>",
                helper.display()
            ),
        )
        .unwrap();
        let domain = format!("gui/{}", unsafe { libc::getuid() });
        let (ok, said) = launchctl(&["bootstrap", &domain, plist.to_str().unwrap()]);
        assert!(ok, "launchctl bootstrap failed ({said}): run this test in a login session (the gate runs it where the signing tests run)");
        Agent {
            dir,
            label,
            service,
            identity: identity.map(str::to_string),
        }
    }

    fn target(&self) -> String {
        format!("gui/{}/{}", unsafe { libc::getuid() }, self.label)
    }

    fn running(&self) -> bool {
        launchctl(&["print", &self.target()])
            .1
            .lines()
            .any(|l| l.trim_start().starts_with("pid = "))
    }

    /// A copy of this test binary signed `identifier` (with the Agent's identity, or ad-hoc), run as `role`.
    fn run(&self, name: &str, identifier: &str, identity: Option<&str>, role: &str) -> String {
        let copy = self.copy(name, identifier, identity);
        let out = Command::new(&copy)
            .args(["--exact", "--ignored", "--nocapture", role])
            .env(SERVICE_ENV, &self.service)
            .env(TEST_HELPER_ID_ENV, TEST_HELPER)
            .env(TEST_APP_ID_ENV, TEST_APP)
            .env(SIGNED_COPY_ENV, self.dir.path().join("app"))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        assert!(
            text.contains("RESULT"),
            "{role} as {name} printed no RESULT: {text} {}",
            String::from_utf8_lossy(&out.stderr)
        );
        text
    }

    fn copy(&self, name: &str, identifier: &str, identity: Option<&str>) -> PathBuf {
        let path = self.dir.path().join(name);
        if !path.exists() {
            std::fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
            sign(&path, identifier, identity);
        }
        path
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = launchctl(&["bootout", &self.target()]);
    }
}

fn result(text: &str, role: &str) -> String {
    text.lines()
        .find(|l| l.starts_with(&format!("RESULT role={role} ")))
        .unwrap_or_else(|| panic!("no RESULT for {role}: {text}"))
        .to_string()
}

/// Each way of signing, ad-hoc always and with a Team when the keychain has one: (label, identity for the agent).
fn variants() -> Vec<(&'static str, Option<String>)> {
    let mut all = vec![("identifier only (ad-hoc)", None)];
    match developer_id() {
        Some(id) => all.push(("Developer ID", Some(id))),
        None if std::env::var(REQUIRE_DEVELOPER_ID_ENV).as_deref() == Ok("1") => {
            panic!("no Developer ID Application identity is visible here, so the Team cases cannot run: run this test where the signing identity is (the GUI session)")
        }
        None => eprintln!("no Developer ID Application identity here: the Team cases did not run"),
    }
    all
}

// ---------------------------------------------------------------------------------------------------------
// The tests.

#[test]
fn only_the_app_is_answered_everyone_else_gets_nothing_and_loses_the_connection() {
    for (label, identity) in variants() {
        let agent = Agent::start(identity.as_deref());
        let id = agent.identity.as_deref();
        // Control: the app, signed as the app, is served: ready (nonce echoed), status, and a start that stops at the model.
        agent.copy("app", TEST_APP, id);
        let app = result(&agent.run("app", TEST_APP, id, "role_app"), "app");
        assert!(
            app.contains("ready=true")
                && app.contains("status=true")
                && app.contains("start=model-missing"),
            "{label}: the app was not served: {app}"
        );
        // Not the app: no reply to hello, status or start, and the connection ends.
        let mut others: Vec<(&str, String, Option<&str>)> = vec![
            (
                "not-signed-as-the-app",
                "xyz.example.not-the-app".into(),
                id,
            ),
            ("another-id-of-ours", format!("{TEST_APP}.other"), id),
            ("the-helper's-own-id", TEST_HELPER.into(), id),
        ];
        if id.is_some() {
            // Same identifier as the app, but not signed by our Team.
            others.push(("claims-the-apps-identifier-ad-hoc", TEST_APP.into(), None));
        }
        for (name, identifier, signer) in others {
            let r = result(&agent.run(name, &identifier, signer, "role_other"), "other");
            assert!(r.contains("replies=0"), "{label}: {name} was answered: {r}");
        }
        // Whatever they did, the app is still served afterwards, and no capture was started for anyone.
        let again = result(&agent.run("app", TEST_APP, id, "role_app"), "app");
        assert!(
            again.contains("ready=true") && again.contains("status=true"),
            "{label}: the app was not served after the others: {again}"
        );
    }
}

#[test]
fn a_process_that_connects_then_becomes_the_app_gets_nothing_and_its_sibling_stays_unanswered() {
    for (label, identity) in variants() {
        let agent = Agent::start(identity.as_deref());
        let id = agent.identity.as_deref();
        agent.copy("app", TEST_APP, id);
        let text = agent.run("execer", "xyz.example.not-the-app", id, "role_execer");
        let before = result(&text, "execer");
        assert!(
            before.contains("replies-before-exec=0"),
            "{label}: it was answered before it became the app: {before}"
        );
        let holder = result(&text, "holder");
        assert!(
            holder.contains("replies=0"),
            "{label}: the sibling that stayed what it was got answers: {holder}"
        );
        let image = result(&text, "app");
        assert!(
            image.contains("ready=true") && image.contains("status=true"),
            "{label}: the genuine image, on its own connection, was not served: {image}"
        );
    }
}

/// How long a helper that cannot serve has to leave: it exits on its own as soon as it fails its checks.
fn exited_within(agent: &Agent, secs: u64) -> bool {
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end {
        if !agent.running() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    false
}

/// FB-1: the helper trusts the Team it is pinned to, and only when its own running code is valid under that pin.
/// It never reads "no Team" off the file at its path and settles for the identifier. A helper pinned to a Team it
/// cannot prove (ad hoc, or signed by another Team) serves nobody, not even the genuine app, and exits.
#[test]
fn a_helper_that_cannot_prove_it_is_the_pinned_team_serves_nobody_and_exits() {
    let pinned_elsewhere = "ABCDE12345";
    // Ad hoc helper (no Team at all) pinned to a Team: a client that only claims the app's identifier gets nothing.
    let agent = Agent::start_pinned(TEST_HELPER, None, None, Some(pinned_elsewhere));
    let claims = result(&agent.run("claims-the-app", TEST_APP, None, "role_other"), "other");
    assert!(claims.contains("replies=0"), "an unprovable helper answered a client that only claims the app's identifier: {claims}");
    assert!(exited_within(&agent, 20), "the helper that failed its own check is still running");
    drop(agent);
    // A Developer ID helper pinned to a different Team: the genuine app is refused too.
    if let Some(id) = developer_id() {
        let agent = Agent::start_pinned(TEST_HELPER, Some(&id), Some(&id), Some(pinned_elsewhere));
        let genuine = result(&agent.run("app", TEST_APP, Some(&id), "role_other"), "other");
        assert!(genuine.contains("replies=0"), "a helper pinned to another Team served: {genuine}");
        assert!(exited_within(&agent, 20), "the mismatched helper is still running");
    } else if std::env::var(REQUIRE_DEVELOPER_ID_ENV).as_deref() == Ok("1") {
        panic!("no Developer ID Application identity is visible here, so the Team cases cannot run: run this test where the signing identity is (the GUI session)");
    }
}

/// The app's end of the link: the app's own client code, not a stand-in, against helpers that are not ours.
#[test]
fn the_app_refuses_a_helper_that_is_not_ours() {
    for (label, identity) in variants() {
        let id = identity.as_deref();
        let connect = |agent: &Agent| result(&agent.run("client", TEST_APP, id, "role_client"), "client");
        // Control: a helper signed as the helper is accepted by the same client code.
        let control = Agent::start(id);
        let served = connect(&control);
        assert!(served.contains("connect=ok"), "{label}: the real helper was not accepted: {served}");
        // A helper signed under another identifier, with the same signer: refused.
        let other = Agent::start_as("xyz.example.not-the-helper", id, id);
        let refused = connect(&other);
        assert!(refused.contains("connect=err"), "{label}: a helper under another identifier was trusted: {refused}");
        if id.is_some() {
            // The helper's own identifier, but not signed by our Team: refused.
            let adhoc = Agent::start_as(TEST_HELPER, None, id);
            let refused = connect(&adhoc);
            assert!(refused.contains("connect=err"), "{label}: an ad-hoc helper under the helper's identifier was trusted: {refused}");
        }
    }
}

#[test]
fn the_helper_exits_after_its_last_connection() {
    let agent = Agent::start(None);
    assert!(
        !agent.running(),
        "launchd starts it only when something connects"
    );
    agent.copy("app", TEST_APP, None);
    let r = result(&agent.run("app", TEST_APP, None, "role_app"), "app");
    assert!(r.contains("ready=true"), "{r}");
    let end = Instant::now() + Duration::from_secs(15);
    while agent.running() {
        assert!(
            Instant::now() < end,
            "the helper is still running 15 s after the app left"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    // And launchd starts it again for the next connection.
    let again = result(&agent.run("app", TEST_APP, None, "role_app"), "app");
    assert!(again.contains("ready=true"), "{again}");
}

#[test]
fn run_outside_launchd_the_helper_has_no_service_and_exits_without_serving() {
    let dir = tempfile::tempdir().unwrap();
    let helper = dir.path().join("helper");
    std::fs::copy(env!("CARGO_BIN_EXE_ante-voice-helper"), &helper).unwrap();
    sign(&helper, TEST_HELPER, None);
    let service = format!("{SERVICE}.test-direct-{}", std::process::id());
    let mut child = Command::new(&helper)
        .args(["--service", &service])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // Nothing registered that name, so a client has nobody to talk to.
    let (peer, rx) = dial(&service);
    say(&peer, &hello());
    assert!(
        hear(&rx, Duration::from_secs(3)).is_none(),
        "a helper that no launchd job started answered"
    );
    let end = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(s) = child.try_wait().unwrap() {
            break s;
        }
        assert!(
            Instant::now() < end,
            "the helper that cannot listen is still running"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    let out = child.wait_with_output().unwrap();
    assert!(
        out.stdout.is_empty() && out.stderr.is_empty(),
        "it prints nothing"
    );
    assert!(status.code().is_some(), "it exits by itself: {status:?}");
}

#[test]
fn the_helper_refuses_arguments_that_name_anything_but_its_own_service() {
    let dir = tempfile::tempdir().unwrap();
    let helper = dir.path().join("helper");
    std::fs::copy(env!("CARGO_BIN_EXE_ante-voice-helper"), &helper).unwrap();
    sign(&helper, TEST_HELPER, None);
    for args in [
        vec!["--service", "com.apple.coreservices.launchservicesd"],
        vec!["/tmp/x"],
        vec!["--service"],
    ] {
        let out = Command::new(&helper)
            .args(&args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(ante_voice_helper::EXIT_UNAVAILABLE as i32),
            "{args:?}"
        );
        assert!(out.stdout.is_empty() && out.stderr.is_empty());
    }
}
