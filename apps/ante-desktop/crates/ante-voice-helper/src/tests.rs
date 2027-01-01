//! The protocol against a fake microphone and engine, over in-process channels (the XPC transport has its own tests).
use super::*;
use ante_voice::dictionary::Term;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};

#[derive(Default)]
struct Fake {
    permission: Mutex<Option<Permission>>,
    grant_on_request: AtomicBool,
    opened: AtomicUsize,
    closed: AtomicUsize,
    requests: AtomicUsize,
    fail_mic: AtomicBool,
    mic_full: AtomicBool,
    no_device: AtomicBool,
    /// When set, `transcribe` waits for a message on it (a take that is still processing).
    gate: Mutex<Option<Receiver<()>>>,
    reached: Mutex<Option<Sender<()>>>,
    transcript: Mutex<String>,
    transcribe_error: Mutex<Option<VoiceError>>,
    seen_terms: Mutex<Vec<String>>,
}

struct FakeMic {
    fake: Arc<Fake>,
    done: bool,
}

impl Drop for FakeMic {
    fn drop(&mut self) {
        self.fake.closed.fetch_add(1, SeqCst);
    }
}

impl Capturing for FakeMic {
    fn tick(&mut self) -> Tick {
        Tick {
            failed: self.fake.fail_mic.load(SeqCst),
            level: 0.5,
            elapsed_ms: 80,
            full: self.fake.mic_full.load(SeqCst),
        }
    }
    fn finish(mut self: Box<Self>) -> Result<Vec<f32>, VoiceError> {
        self.done = true;
        Ok(vec![0.1; 16_000])
    }
    fn cancel(self: Box<Self>) {}
}

impl Platform for Arc<Fake> {
    fn prepare(&self) -> Result<(), VoiceError> {
        Ok(())
    }
    fn permission(&self) -> Permission {
        self.permission
            .lock()
            .unwrap()
            .unwrap_or(Permission::Granted)
    }
    fn request_permission(&self) -> bool {
        self.requests.fetch_add(1, SeqCst);
        let grant = self.grant_on_request.load(SeqCst);
        *self.permission.lock().unwrap() = Some(if grant {
            Permission::Granted
        } else {
            Permission::Denied
        });
        grant
    }
    fn input_available(&self) -> bool {
        !self.no_device.load(SeqCst)
    }
    fn open_capture(&self) -> Result<Box<dyn Capturing>, VoiceError> {
        if self.no_device.load(SeqCst) {
            return Err(VoiceError::NoMicrophone);
        }
        self.opened.fetch_add(1, SeqCst);
        Ok(Box::new(FakeMic {
            fake: self.clone(),
            done: false,
        }))
    }
    fn transcribe(&self, samples: &[f32], dictionary: &Dictionary) -> Result<String, VoiceError> {
        assert_eq!(samples.len(), 16_000);
        *self.seen_terms.lock().unwrap() = dictionary
            .terms
            .iter()
            .map(|t| t.canonical.clone())
            .collect();
        if let Some(tx) = self.reached.lock().unwrap().take() {
            let _ = tx.send(());
        }
        if let Some(gate) = self.gate.lock().unwrap().take() {
            let _ = gate.recv_timeout(Duration::from_secs(10));
        }
        match self.transcribe_error.lock().unwrap().clone() {
            Some(e) => Err(e),
            None => Ok(self.transcript.lock().unwrap().clone()),
        }
    }
}

struct Client {
    tx: Sender<Inbound>,
    rx: Receiver<Message>,
}

impl Client {
    fn send(&mut self, request: &Request) {
        self.tx.send(Inbound::Request(request.clone())).unwrap();
    }
    /// What the transport makes of a document: a request when it parses, otherwise malformed.
    fn raw(&mut self, text: &str) {
        self.tx
            .send(ipc::decode::<Request>(text).map_or(Inbound::Malformed, Inbound::Request))
            .unwrap();
    }
    fn inject(&mut self, inbound: Inbound) {
        self.tx.send(inbound).unwrap();
    }
    fn recv(&mut self) -> Message {
        self.rx
            .recv_timeout(Duration::from_secs(10))
            .expect("a message")
    }
    /// The next message that is not a meter tick.
    fn next(&mut self) -> Message {
        loop {
            match self.recv() {
                Message::Level { .. } => continue,
                m => return m,
            }
        }
    }
    /// True when nothing but meter ticks arrive within `wait`.
    fn quiet_for(&mut self, wait: Duration) -> bool {
        let deadline = Instant::now() + wait;
        while Instant::now() < deadline {
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(Message::Level { .. }) | Err(RecvTimeoutError::Timeout) => {}
                Ok(_) => return false,
                // The connection is over and nothing else was sent.
                Err(RecvTimeoutError::Disconnected) => return true,
            }
        }
        true
    }
    /// True when no reply of any kind has arrived or will (the connection is over and nothing was sent).
    fn no_reply(&mut self) -> bool {
        matches!(self.rx.recv_timeout(Duration::from_millis(300)), Err(_))
    }
    fn hello(&mut self) -> String {
        let token = "0123456789abcdef".repeat(4);
        self.send(&Request::Hello {
            token: token.clone(),
            protocol: PROTOCOL,
        });
        assert_eq!(
            self.recv(),
            Message::Ready {
                protocol: PROTOCOL,
                token: token.clone()
            }
        );
        token
    }
}

fn connect(fake: &Arc<Fake>) -> (Client, std::thread::JoinHandle<Result<(), Fault>>) {
    let (tx, inbound) = channel::<Inbound>();
    let (reply_tx, rx) = channel::<Message>();
    let reply: Reply = Arc::new({
        let reply_tx = Mutex::new(reply_tx);
        move |m| {
            let _ = reply_tx.lock().unwrap().send(m.clone());
        }
    });
    let platform = fake.clone();
    let server = std::thread::spawn(move || serve(inbound, reply, Arc::new(platform)));
    (Client { tx, rx }, server)
}

fn fake(text: &str) -> Arc<Fake> {
    let f = Arc::new(Fake::default());
    *f.transcript.lock().unwrap() = text.to_string();
    f
}

fn stop(dictionary: Dictionary) -> Request {
    Request::Stop { dictionary }
}

fn wait_until(what: &str, f: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_take_goes_start_level_stop_result_and_the_text_is_what_the_engine_said() {
    let f = fake("hello americans");
    let (mut c, server) = connect(&f);
    let token = c.hello();
    assert_eq!(token.len(), 64);
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    assert!(
        matches!(c.recv(), Message::Level { level, elapsed_ms: 80 } if level == 0.5),
        "a meter tick follows"
    );
    let dictionary = Dictionary {
        terms: vec![Term {
            canonical: "Ante".into(),
            aliases: vec![],
            pronunciation: None,
            enabled: true,
        }],
    };
    c.send(&stop(dictionary));
    let Message::Result(outcome) = c.next() else {
        panic!("a result")
    };
    let take = outcome.into_result().unwrap();
    assert_eq!(
        (take.text.as_str(), take.cancelled),
        ("hello americans", false)
    );
    assert_eq!(
        *f.seen_terms.lock().unwrap(),
        vec!["Ante".to_string()],
        "the dictionary travels with the stop"
    );
    assert_eq!(
        (f.opened.load(SeqCst), f.closed.load(SeqCst)),
        (1, 1),
        "the microphone is closed once the take is over"
    );
    // A second take works, and ends the same way.
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.send(&stop(Dictionary::default()));
    assert!(matches!(
        c.next(),
        Message::Result(Outcome { ok: true, .. })
    ));
    drop(c);
    assert_eq!(server.join().unwrap(), Ok(()));
    assert_eq!((f.opened.load(SeqCst), f.closed.load(SeqCst)), (2, 2));
}

#[test]
fn a_connection_that_does_not_open_with_a_good_hello_is_dropped_before_anything_starts() {
    for first in [
        r#"{"op":"start"}"#.to_string(),
        r#"{"op":"hello","token":"short","protocol":1}"#.to_string(),
        format!(
            r#"{{"op":"hello","token":"{}","protocol":2}}"#,
            "ab".repeat(16)
        ),
        format!(
            r#"{{"op":"hello","token":"{}","protocol":1}}"#,
            "zz".repeat(16)
        ),
        "garbage".to_string(),
    ] {
        let f = fake("x");
        let (mut c, server) = connect(&f);
        c.raw(&first);
        // Even a start that follows is never acted on.
        c.raw(r#"{"op":"start"}"#);
        assert!(server.join().unwrap().is_err(), "{first}");
        assert_eq!(
            f.opened.load(SeqCst),
            0,
            "{first}: the microphone stays closed"
        );
        assert_eq!(f.requests.load(SeqCst), 0);
        assert!(c.no_reply(), "{first}: nothing is answered");
    }
}

#[test]
fn a_second_hello_a_garbled_line_or_an_unknown_op_ends_the_connection_and_closes_the_microphone() {
    for bad in [
        r#"{"op":"hello","token":"0123456789abcdef0123456789abcdef","protocol":1}"#,
        "not json",
        r#"{"op":"record"}"#,
        r#"{"op":"start","path":"/tmp/x"}"#,
    ] {
        let f = fake("x");
        let (mut c, server) = connect(&f);
        c.hello();
        c.send(&Request::Start {});
        assert_eq!(c.next(), Message::Started {});
        c.raw(bad);
        assert_eq!(server.join().unwrap(), Err(Fault::Protocol), "{bad}");
        assert_eq!(
            f.closed.load(SeqCst),
            1,
            "{bad}: the open microphone is closed"
        );
    }
}

#[test]
fn only_one_take_at_a_time() {
    let f = fake("x");
    let (mut c, _server) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::error(Target::Start, "busy"));
    assert_eq!(
        f.opened.load(SeqCst),
        1,
        "the refused start never touched the device"
    );
}

#[test]
fn permission_is_asked_once_and_a_refusal_never_opens_the_device() {
    let f = fake("x");
    *f.permission.lock().unwrap() = Some(Permission::Undetermined);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Status {});
    assert_eq!(
        c.next(),
        Message::Status {
            permission: Permission::Undetermined,
            input_device: true
        }
    );
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::error(Target::Start, "permission-denied"));
    assert_eq!((f.requests.load(SeqCst), f.opened.load(SeqCst)), (1, 0));
    // Now denied in System Settings: no second prompt, still no device, and the session is free for another try.
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::error(Target::Start, "permission-denied"));
    assert_eq!((f.requests.load(SeqCst), f.opened.load(SeqCst)), (1, 0));
    *f.permission.lock().unwrap() = Some(Permission::Granted);
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
}

#[test]
fn a_grant_at_the_prompt_goes_straight_on_to_recording() {
    let f = fake("x");
    *f.permission.lock().unwrap() = Some(Permission::Undetermined);
    f.grant_on_request.store(true, SeqCst);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    assert_eq!((f.requests.load(SeqCst), f.opened.load(SeqCst)), (1, 1));
}

#[test]
fn no_microphone_is_reported_with_its_fixed_code() {
    let f = fake("x");
    f.no_device.store(true, SeqCst);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Status {});
    assert_eq!(
        c.next(),
        Message::Status {
            permission: Permission::Granted,
            input_device: false
        }
    );
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::error(Target::Start, "no-microphone"));
}

#[test]
fn cancel_while_recording_closes_the_microphone_and_a_late_stop_gets_not_recording() {
    let f = fake("x");
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.send(&Request::Cancel {});
    assert_eq!(c.next(), Message::Cancelled {});
    wait_until("the microphone to close", || f.closed.load(SeqCst) == 1);
    c.send(&stop(Dictionary::default()));
    let Message::Result(outcome) = c.next() else {
        panic!("a result")
    };
    assert_eq!(outcome.into_result(), Err("not-recording"));
    // Nothing is ever delivered for the cancelled take, and a cancel with nothing to cancel is harmless.
    c.send(&Request::Cancel {});
    assert_eq!(c.next(), Message::Cancelled {});
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
}

#[test]
fn cancel_during_processing_answers_the_stop_with_a_discard_and_drops_the_transcript() {
    let f = fake("this must never arrive");
    let (gate_tx, gate_rx) = channel();
    let (reached_tx, reached_rx) = channel();
    *f.gate.lock().unwrap() = Some(gate_rx);
    *f.reached.lock().unwrap() = Some(reached_tx);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.send(&stop(Dictionary::default()));
    reached_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the engine is busy");
    c.send(&Request::Cancel {});
    let Message::Result(outcome) = c.next() else {
        panic!("the waiting stop is answered first")
    };
    let take = outcome.into_result().unwrap();
    assert_eq!((take.text.as_str(), take.cancelled), ("", true));
    assert_eq!(c.next(), Message::Cancelled {});
    // The engine finishes after the cancel: nothing more is sent.
    gate_tx.send(()).unwrap();
    assert!(
        c.quiet_for(Duration::from_millis(600)),
        "a cancelled take's transcript is never delivered"
    );
    // A new take is unaffected by the stale one.
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    *f.transcript.lock().unwrap() = "second".into();
    c.send(&stop(Dictionary::default()));
    let Message::Result(outcome) = c.next() else {
        panic!("a result")
    };
    assert_eq!(outcome.into_result().unwrap().text, "second");
}

#[test]
fn an_engine_failure_is_one_fixed_code_and_frees_the_session() {
    let f = fake("x");
    *f.transcribe_error.lock().unwrap() = Some(VoiceError::Transcription);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.send(&stop(Dictionary::default()));
    let Message::Result(outcome) = c.next() else {
        panic!("a result")
    };
    assert_eq!(outcome, Outcome::failed("transcription-failed"));
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {}, "not stuck busy");
}

#[test]
fn a_microphone_that_fails_mid_take_ends_the_take_and_says_so() {
    let f = fake("x");
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    f.fail_mic.store(true, SeqCst);
    assert_eq!(c.next(), Message::error(Target::Capture, "capture-failed"));
    wait_until("the microphone to close", || f.closed.load(SeqCst) == 1);
    f.fail_mic.store(false, SeqCst);
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
}

#[test]
fn the_length_limit_is_announced_once() {
    let f = fake("x");
    f.mic_full.store(true, SeqCst);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    assert_eq!(c.next(), Message::Limit {});
    assert!(
        c.quiet_for(Duration::from_millis(400)),
        "no second limit message"
    );
}

#[test]
fn the_length_limit_closes_the_microphone_itself_and_the_stop_still_gets_the_text() {
    let f = fake("said at the limit");
    f.mic_full.store(true, SeqCst);
    let (mut c, _s) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    assert_eq!(c.next(), Message::Limit {});
    // Nobody has sent `stop`, and the window may never: the helper has closed the input device already.
    wait_until("the microphone to close at the cap", || {
        f.closed.load(SeqCst) == 1
    });
    c.send(&stop(Dictionary::default()));
    let Message::Result(outcome) = c.next() else {
        panic!("a result")
    };
    let take = outcome.into_result().unwrap();
    assert_eq!((take.text.as_str(), take.cancelled), ("said at the limit", false));
    assert_eq!(f.closed.load(SeqCst), 1, "closed once, not again");
}

#[test]
fn the_app_going_away_closes_the_microphone_and_ends_the_helper() {
    let f = fake("x");
    let (mut c, server) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    c.inject(Inbound::Closed);
    assert_eq!(server.join().unwrap(), Ok(()));
    assert_eq!(f.closed.load(SeqCst), 1);
}

#[test]
fn the_model_lives_beside_the_executable_in_the_helper_bundle() {
    let exe = Path::new("/x/Ante Voice.app/Contents/MacOS/ante-voice-helper");
    assert_eq!(
        model_path_from_exe(exe),
        Some(PathBuf::from(
            "/x/Ante Voice.app/Contents/Resources/ggml-tiny.en.bin"
        ))
    );
    assert_eq!(
        model_path_from_exe(Path::new("/target/release/ante-voice-helper")),
        None,
        "outside a bundle there is no model"
    );
    assert_eq!(model_path_from_exe(Path::new("/")), None);
}

#[test]
fn a_message_from_anyone_but_the_app_ends_the_connection_unanswered_and_closes_the_microphone() {
    let f = fake("x");
    let (mut c, server) = connect(&f);
    c.hello();
    c.send(&Request::Start {});
    assert_eq!(c.next(), Message::Started {});
    // The transport judged a message's sender and it is not the app: even one that would parse gets no reply, and the take ends.
    c.inject(Inbound::Refused);
    c.send(&Request::Status {});
    assert_eq!(server.join().unwrap(), Err(Fault::Refused));
    assert_eq!(f.closed.load(SeqCst), 1, "the open microphone is closed");
    assert!(
        c.quiet_for(Duration::from_millis(300)),
        "no answer to the refused message or to anything after it"
    );
    // A first message that is refused is never answered either.
    let f2 = fake("x");
    let (mut c, server) = connect(&f2);
    c.inject(Inbound::Refused);
    assert_eq!(server.join().unwrap(), Err(Fault::Refused));
    assert!(c.no_reply());
    assert_eq!(f2.opened.load(SeqCst), 0);
}

#[test]
fn the_service_name_is_the_real_one_or_a_test_suffix_of_it() {
    use macos::{service_from_args, SERVICE};
    let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(service_from_args(&[]).as_deref(), Some(SERVICE));
    assert_eq!(
        service_from_args(&args(&["--service", SERVICE])).as_deref(),
        Some(SERVICE)
    );
    let test = format!("{SERVICE}.test-ab12.x-1");
    assert_eq!(
        service_from_args(&args(&["--service", &test])).as_deref(),
        Some(test.as_str())
    );
    // A release build accepts no test name, only its own service.
    assert_eq!(
        macos::service_named(&args(&["--service", &test]), false),
        None
    );
    assert_eq!(
        macos::service_named(&args(&["--service", SERVICE]), false).as_deref(),
        Some(SERVICE)
    );
    for bad in [
        args(&["--service", "com.apple.something"]),
        args(&["--service", &format!("{SERVICE}x")]),
        args(&["--service", &format!("{SERVICE}.test-")]),
        args(&["--service", &format!("{SERVICE}.test-a/b")]),
        args(&["--service", &format!("{SERVICE}.other")]),
        args(&["--service"]),
        args(&["--path", "/tmp/x"]),
        args(&["--service", SERVICE, "extra"]),
    ] {
        assert_eq!(service_from_args(&bad), None, "{bad:?}");
    }
}
