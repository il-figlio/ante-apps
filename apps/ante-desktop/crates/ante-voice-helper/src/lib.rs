//! Ante Voice: the one process that holds the microphone (docs/ante/VOICE_SPEC.md "Helper process").
//!
//! Ante Desktop carries no audio entitlement. This helper is a separate signed app with its own bundle
//! identifier, its own `NSMicrophoneUsageDescription` and the only `com.apple.security.device.audio-input`, so macOS
//! asks, grants and revokes the microphone for "Ante Voice", never for the app or anything the app starts.
//!
//! launchd starts it, not the app: the app installs a per-user LaunchAgent for it (on-demand, no `RunAtLoad`, no
//! `KeepAlive`) whose only job is to own the Mach service [`macos::SERVICE`]. The helper listens there over XPC and
//! acts on a message only when the audit token of that message's sender satisfies "the app's identifier, signed by my
//! own Team" (the transport judges every message and hands [`serve`] a verdict; the framework also drops messages
//! from other peers before they arrive). A refused message ends its connection with no reply. When a connection ends
//! the take ends and the microphone closes, and the helper exits shortly after its last connection. Started any other
//! way (run by hand, `open -n`) it has no Mach service to listen on and exits. [`serve`] speaks the protocol of
//! `ante_voice::ipc`: one take at a time, audio held in memory and dropped, nothing written to disk, nothing logged,
//! nothing spawned, no network.
#![cfg(unix)]

use ante_voice::dictionary::Dictionary;
use ante_voice::ipc::{self, Inbound, Message, Outcome, Permission, Request, Target, PROTOCOL};
use ante_voice::session::{Session, Ticket};
use ante_voice::VoiceError;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Exit status of a helper that cannot listen (not started by launchd for its service, or macOS older than 12). It
/// prints nothing.
pub const EXIT_UNAVAILABLE: u8 = 3;
const TICK: Duration = Duration::from_millis(80);
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg_attr(not(feature = "real"), allow(dead_code))]
const PERMISSION_TIMEOUT: Duration = Duration::from_secs(120);

/// The helper's own app bundle layout: `Contents/MacOS/<exe>` next to `Contents/Resources/<model>`.
pub fn model_path_from_exe(exe: &Path) -> Option<PathBuf> {
    let contents = exe.parent()?.parent()?;
    (contents.file_name()? == "Contents").then(|| {
        contents
            .join("Resources")
            .join(ante_voice::model::MODEL_FILE)
    })
}

/// An open microphone. Created and used on the capture thread only, so it need not be `Send`.
pub trait Capturing {
    fn tick(&mut self) -> Tick;
    /// Close the microphone and return 16 kHz ante samples.
    fn finish(self: Box<Self>) -> Result<Vec<f32>, VoiceError>;
    /// Close the microphone and drop everything recorded.
    fn cancel(self: Box<Self>);
}

pub struct Tick {
    pub failed: bool,
    pub level: f32,
    pub elapsed_ms: u64,
    /// The 120 s cap was reached.
    pub full: bool,
}

/// The hardware and the speech engine, behind a seam so the protocol is testable without either.
pub trait Platform: Send + Sync + 'static {
    /// Check the speech model before asking for the microphone, so a broken install never prompts.
    fn prepare(&self) -> Result<(), VoiceError>;
    fn permission(&self) -> Permission;
    /// Show the system prompt (first use only) and wait for the answer.
    fn request_permission(&self) -> bool;
    fn input_available(&self) -> bool;
    fn open_capture(&self) -> Result<Box<dyn Capturing>, VoiceError>;
    fn transcribe(&self, samples: &[f32], dictionary: &Dictionary) -> Result<String, VoiceError>;
}

/// Why a connection ended in an error.
#[derive(Debug, PartialEq, Eq)]
pub enum Fault {
    /// The first message was not a valid `hello`.
    Hello,
    /// A malformed line or a message the helper does not accept.
    Protocol,
    /// A message arrived whose sender is not the signed app. No reply was sent.
    Refused,
}

/// Where replies go: the transport's send, shared with every thread that answers.
pub type Reply = Arc<dyn Fn(&Message) + Send + Sync>;

struct Out(Reply);

impl Out {
    fn send(&self, message: &Message) {
        (self.0)(message);
    }
    fn error(&self, to: Target, code: &str) {
        self.send(&Message::error(to, code));
    }
}

enum Cap {
    Start(Ticket),
    Stop {
        ticket: Ticket,
        dictionary: Dictionary,
    },
    Cancel,
    Shutdown,
}

/// A take's audio: the open microphone, or what it recorded once the 120 s cap closed it.
enum Rec {
    Open(Box<dyn Capturing>),
    Full(Result<Vec<f32>, VoiceError>),
}

impl Rec {
    fn finish(self) -> Result<Vec<f32>, VoiceError> {
        match self {
            Rec::Open(cap) => cap.finish(),
            Rec::Full(samples) => samples,
        }
    }
    fn cancel(self) {
        if let Rec::Open(cap) = self {
            cap.cancel();
        }
    }
}

struct Current {
    ticket: Ticket,
    cap: Rec,
    started: Instant,
    limit_sent: bool,
}

/// The ticket of the take whose `result` the app is waiting for. Whoever clears it sends that result.
type Pending = Arc<Mutex<Option<Ticket>>>;

fn take_pending(pending: &Pending, ticket: Ticket) -> bool {
    let mut slot = pending.lock().unwrap();
    if *slot == Some(ticket) {
        *slot = None;
        true
    } else {
        false
    }
}

fn capture_loop<P: Platform>(
    platform: Arc<P>,
    session: Arc<Session>,
    out: Arc<Out>,
    pending: Pending,
    rx: mpsc::Receiver<Cap>,
) {
    let mut current: Option<Current> = None;
    loop {
        match rx.recv_timeout(TICK) {
            Ok(Cap::Start(ticket)) => start(&*platform, &session, &out, ticket, &mut current),
            Ok(Cap::Stop { ticket, dictionary }) => match current.take() {
                Some(c) if c.ticket == ticket => {
                    let seconds = c.started.elapsed().as_secs_f32();
                    match c.cap.finish() {
                        Ok(samples) => {
                            let (p, s, o, d) = (
                                platform.clone(),
                                session.clone(),
                                out.clone(),
                                pending.clone(),
                            );
                            let spawned = std::thread::Builder::new()
                                .name("ante-voice-infer".into())
                                .spawn(move || {
                                    let result = p.transcribe(&samples, &dictionary);
                                    drop(samples);
                                    match result {
                                        // A cancel during processing invalidated the ticket: the result is dropped.
                                        Ok(text) => {
                                            if s.complete(ticket) && take_pending(&d, ticket) {
                                                o.send(&Message::Result(Outcome::text(
                                                    text, seconds,
                                                )));
                                            }
                                        }
                                        Err(e) => {
                                            s.fail(ticket);
                                            if take_pending(&d, ticket) {
                                                o.send(&Message::Result(Outcome::failed(
                                                    ipc::code(&e),
                                                )));
                                            }
                                        }
                                    }
                                });
                            if spawned.is_err() {
                                session.fail(ticket);
                                if take_pending(&pending, ticket) {
                                    out.send(&Message::Result(Outcome::failed("failed")));
                                }
                            }
                        }
                        Err(e) => {
                            session.fail(ticket);
                            if take_pending(&pending, ticket) {
                                out.send(&Message::Result(Outcome::failed(ipc::code(&e))));
                            }
                        }
                    }
                }
                other => {
                    current = other;
                    session.fail(ticket);
                    if take_pending(&pending, ticket) {
                        out.send(&Message::Result(Outcome::failed("not-recording")));
                    }
                }
            },
            Ok(Cap::Cancel) => {
                if let Some(c) = current.take() {
                    c.cap.cancel();
                }
            }
            Ok(Cap::Shutdown) | Err(RecvTimeoutError::Disconnected) => {
                if let Some(c) = current.take() {
                    c.cap.cancel();
                }
                return;
            }
            Err(RecvTimeoutError::Timeout) => {
                let Some(c) = current.as_mut() else { continue };
                let Rec::Open(cap) = &mut c.cap else { continue };
                let tick = cap.tick();
                if tick.failed {
                    session.cancel();
                    if let Some(c) = current.take() {
                        c.cap.cancel();
                    }
                    out.error(Target::Capture, "capture-failed");
                    continue;
                }
                out.send(&Message::Level {
                    level: tick.level,
                    elapsed_ms: tick.elapsed_ms,
                });
                if tick.full && !c.limit_sent {
                    // The cap closes the microphone here, not in the webview: the samples wait for the `stop`.
                    c.limit_sent = true;
                    if let Rec::Open(cap) = std::mem::replace(&mut c.cap, Rec::Full(Ok(Vec::new()))) {
                        c.cap = Rec::Full(cap.finish());
                    }
                    out.send(&Message::Limit {});
                }
            }
        }
    }
}

fn start<P: Platform>(
    platform: &P,
    session: &Session,
    out: &Out,
    ticket: Ticket,
    current: &mut Option<Current>,
) {
    let fail = |code: &str| {
        session.fail(ticket);
        out.error(Target::Start, code);
    };
    if let Err(e) = platform.prepare() {
        return fail(ipc::code(&e));
    }
    let denied = match platform.permission() {
        Permission::Granted => false,
        Permission::Denied => true,
        Permission::Undetermined => !platform.request_permission(),
    };
    if denied {
        return fail("permission-denied");
    }
    match platform.open_capture() {
        Err(e) => fail(ipc::code(&e)),
        Ok(cap) if session.is_current(ticket) => {
            *current = Some(Current {
                ticket,
                cap: Rec::Open(cap),
                started: Instant::now(),
                limit_sent: false,
            });
            out.send(&Message::Started {});
        }
        // Cancelled while the permission prompt or the device was opening.
        Ok(cap) => {
            cap.cancel();
            out.error(Target::Start, "not-recording");
        }
    }
}

/// Serve one connection until the app closes it. Ends the take and closes the microphone before it returns.
///
/// `inbound` carries what the transport saw, already judged message by message: a request from the app, a message
/// whose sender is not the app ([`Inbound::Refused`], which ends the connection and is never answered), a message
/// that does not parse, or the end of the connection. `send` delivers a reply to the app.
pub fn serve<P: Platform>(
    inbound: mpsc::Receiver<Inbound>,
    send: Reply,
    platform: Arc<P>,
) -> Result<(), Fault> {
    let out = Arc::new(Out(send));
    let token = match inbound.recv_timeout(HELLO_TIMEOUT) {
        Ok(Inbound::Request(Request::Hello { token, protocol }))
            if protocol == PROTOCOL && ipc::valid_token(&token) =>
        {
            token
        }
        Ok(Inbound::Refused) => return Err(Fault::Refused),
        _ => return Err(Fault::Hello),
    };
    out.send(&Message::Ready {
        protocol: PROTOCOL,
        token,
    });

    let session = Arc::new(Session::new());
    let pending: Pending = Arc::new(Mutex::new(None));
    let (tx, rx) = mpsc::channel::<Cap>();
    let capture = {
        let (platform, session, out, pending) = (
            platform.clone(),
            session.clone(),
            out.clone(),
            pending.clone(),
        );
        std::thread::Builder::new()
            .name("ante-voice-capture".into())
            .spawn(move || capture_loop(platform, session, out, pending, rx))
            .map_err(|_| Fault::Protocol)?
    };
    let mut ticket: Option<Ticket> = None;
    let outcome = loop {
        let request = match inbound.recv() {
            Ok(Inbound::Request(request)) => request,
            Ok(Inbound::Closed) | Err(_) => break Ok(()),
            Ok(Inbound::Refused) => break Err(Fault::Refused),
            Ok(Inbound::Malformed) => break Err(Fault::Protocol),
        };
        match request {
            Request::Hello { .. } => break Err(Fault::Protocol),
            Request::Status {} => out.send(&Message::Status {
                permission: platform.permission(),
                input_device: platform.input_available(),
            }),
            Request::Start {} => match session.start() {
                Ok(t) => {
                    ticket = Some(t);
                    let _ = tx.send(Cap::Start(t));
                }
                Err(e) => out.error(Target::Start, ipc::code(&e)),
            },
            Request::Stop { dictionary } => {
                match ticket.take().filter(|t| session.begin_processing(*t)) {
                    Some(t) => {
                        *pending.lock().unwrap() = Some(t);
                        let _ = tx.send(Cap::Stop {
                            ticket: t,
                            dictionary,
                        });
                    }
                    None => out.send(&Message::Result(Outcome::failed("not-recording"))),
                }
            }
            Request::Cancel {} => {
                ticket = None;
                let was_active = session.cancel();
                let waiting = pending.lock().unwrap().take();
                // A stop is in flight: answer it now; its transcription, when it ends, is dropped.
                if was_active && waiting.is_some() {
                    out.send(&Message::Result(Outcome::discarded(0.0)));
                }
                let _ = tx.send(Cap::Cancel);
                out.send(&Message::Cancelled {});
            }
        }
    };
    session.cancel();
    let _ = tx.send(Cap::Shutdown);
    let _ = capture.join();
    outcome
}

/// The real microphone and Whisper engine.
#[cfg(feature = "real")]
pub mod real {
    use super::*;
    use ante_voice::capture::{self, Capture};
    use ante_voice::engine::Engine;
    use ante_voice::model;

    pub struct RealPlatform {
        model: Option<PathBuf>,
        engine: Mutex<Option<Result<Engine, VoiceError>>>,
        verified: std::sync::atomic::AtomicBool,
    }

    impl RealPlatform {
        pub fn new() -> Self {
            let model = std::env::current_exe()
                .ok()
                .and_then(|exe| model_path_from_exe(&exe));
            Self {
                model,
                engine: Mutex::new(None),
                verified: std::sync::atomic::AtomicBool::new(false),
            }
        }
    }

    impl Default for RealPlatform {
        fn default() -> Self {
            Self::new()
        }
    }

    struct Mic(Capture);

    impl Capturing for Mic {
        fn tick(&mut self) -> Tick {
            Tick {
                failed: self.0.failed(),
                level: self.0.take_level(),
                elapsed_ms: (self.0.seconds() * 1000.0) as u64,
                full: self.0.full(),
            }
        }
        fn finish(self: Box<Self>) -> Result<Vec<f32>, VoiceError> {
            self.0.finish()
        }
        fn cancel(self: Box<Self>) {
            self.0.cancel();
        }
    }

    impl Platform for RealPlatform {
        fn prepare(&self) -> Result<(), VoiceError> {
            use std::sync::atomic::Ordering;
            let path = self.model.as_deref().ok_or(VoiceError::ModelMissing)?;
            if !self.verified.load(Ordering::SeqCst) {
                model::verify_model(path)?;
                self.verified.store(true, Ordering::SeqCst);
            }
            Ok(())
        }

        fn permission(&self) -> Permission {
            mac::permission()
        }

        fn request_permission(&self) -> bool {
            mac::request()
        }

        fn input_available(&self) -> bool {
            capture::input_available()
        }

        fn open_capture(&self) -> Result<Box<dyn Capturing>, VoiceError> {
            Ok(Box::new(Mic(Capture::start()?)))
        }

        fn transcribe(
            &self,
            samples: &[f32],
            dictionary: &Dictionary,
        ) -> Result<String, VoiceError> {
            let path = self.model.as_deref().ok_or(VoiceError::ModelMissing)?;
            let mut slot = self.engine.lock().unwrap();
            // One model context, loaded (and checksum-verified) on first use.
            let engine = slot.get_or_insert_with(|| Engine::load(path));
            match engine {
                Ok(engine) => engine.transcribe(samples, dictionary),
                Err(e) => Err(e.clone()),
            }
        }
    }

    #[cfg(target_os = "macos")]
    mod mac {
        use super::Permission;
        use block2::RcBlock;
        use objc2::runtime::Bool;
        use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
        use std::sync::mpsc;

        /// From AVCaptureDevice authorization: a denied microphone yields silence, not an error, so this is read before every take.
        pub fn permission() -> Permission {
            // SAFETY: AVMediaTypeAudio is a constant string exported by AVFoundation.
            let Some(kind) = (unsafe { AVMediaTypeAudio }) else {
                return Permission::Undetermined;
            };
            let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(kind) };
            if status == AVAuthorizationStatus::Authorized {
                Permission::Granted
            } else if status == AVAuthorizationStatus::NotDetermined {
                Permission::Undetermined
            } else {
                Permission::Denied
            }
        }

        pub fn request() -> bool {
            let Some(kind) = (unsafe { AVMediaTypeAudio }) else {
                return false;
            };
            let (tx, rx) = mpsc::channel();
            let block = RcBlock::new(move |granted: Bool| {
                let _ = tx.send(granted.as_bool());
            });
            unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(kind, &block) };
            rx.recv_timeout(super::super::PERMISSION_TIMEOUT)
                .unwrap_or(false)
        }
    }

    #[cfg(not(target_os = "macos"))]
    mod mac {
        use super::Permission;
        pub fn permission() -> Permission {
            Permission::Granted
        }
        pub fn request() -> bool {
            true
        }
    }
}

#[cfg(test)]
mod tests;

/// The XPC side: listen on the Mach service launchd registered for this process and judge every message.
#[cfg(target_os = "macos")]
pub mod macos {
    use super::*;
    use ante_voice::{trust, xpc};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    /// The Mach service the app's LaunchAgent plist declares and the app connects to.
    pub use ante_voice::ipc::SERVICE;
    /// How long the helper stays after its last connection ends (and after it starts with none).
    const IDLE_EXIT: Duration = Duration::from_secs(3);
    const FIRST_CONNECTION: Duration = Duration::from_secs(10);

    /// The service to listen on: the real one, or (a test build only, so a test agent can sit beside the real one) the
    /// real name followed by `.test-<letters, digits, dots, dashes>`, given as `--service NAME`. Nothing else is
    /// accepted, and a release build accepts no test name at all. A name that no launchd plist declares cannot be
    /// listened on, and a differently named instance still serves only the app.
    pub fn service_from_args(args: &[String]) -> Option<String> {
        service_named(args, trust::TEST_IDENTITIES)
    }

    pub fn service_named(args: &[String], test_names: bool) -> Option<String> {
        match args {
            [] => Some(SERVICE.to_string()),
            [flag, name] if flag == "--service" => {
                let suffix = name.strip_prefix(SERVICE)?;
                let ok = suffix.is_empty()
                    || (test_names
                        && suffix.strip_prefix(".test-").is_some_and(|t| {
                            !t.is_empty()
                                && t.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
                        }));
                ok.then(|| name.clone())
            }
            _ => None,
        }
    }

    /// Judge one thing the connection delivered. A message is the app's only if its sender's audit token satisfies the
    /// requirement now; anything else is refused whatever it says.
    pub fn judge(event: xpc::Event, requirement: &str) -> Inbound {
        match event {
            xpc::Event::Closed => Inbound::Closed,
            xpc::Event::Message { text, token } => {
                if !token.is_some_and(|t| trust::token_satisfies(&t, requirement)) {
                    return Inbound::Refused;
                }
                match text.and_then(|t| ipc::decode::<Request>(&t)) {
                    Some(request) => Inbound::Request(request),
                    None => Inbound::Malformed,
                }
            }
        }
    }

    fn exit_when_idle(live: &Arc<AtomicUsize>, after: Duration) {
        let live = live.clone();
        std::thread::spawn(move || {
            std::thread::sleep(after);
            if live.load(SeqCst) == 0 {
                std::process::exit(0);
            }
        });
    }

    extern "C" {
        fn dispatch_main() -> !;
    }

    /// Listen on `service` and never return: the process ends by itself when idle. Exits with [`EXIT_UNAVAILABLE`]
    /// when it cannot listen.
    pub fn run<P: Platform>(service: &str, platform: Arc<P>) -> ! {
        // The Team callers must be signed by is the pinned one, and only if this running code is valid under it.
        // Nothing here reads the signature of the file at this process's path.
        let Some(requirement) = trust::team_policy(&trust::helper_id())
            .ok()
            .and_then(|team| trust::requirement_for(&trust::app_id(), team.as_deref()))
        else {
            std::process::exit(EXIT_UNAVAILABLE as i32)
        };
        let live = Arc::new(AtomicUsize::new(0));
        let accepted = live.clone();
        let listening = xpc::listen(
            service,
            &requirement.clone(),
            move |peer| {
                accepted.fetch_add(1, SeqCst);
                let (tx, rx) = mpsc::channel::<Inbound>();
                let replies = peer.clone();
                let reply: Reply = Arc::new(move |m| {
                    if let Some(text) = ipc::encode(m) {
                        replies.send(&text);
                    }
                });
                let (platform, live, requirement) =
                    (platform.clone(), accepted.clone(), requirement.clone());
                let own = peer.clone();
                let spawned = std::thread::Builder::new()
                    .name("ante-voice-serve".into())
                    .spawn(move || {
                        let _ = serve(rx, reply, platform);
                        // A refused or finished connection is closed from here; the take and the microphone are already closed.
                        own.cancel();
                        live.fetch_sub(1, SeqCst);
                        exit_when_idle(&live, IDLE_EXIT);
                    });
                if spawned.is_err() {
                    peer.cancel();
                }
                Arc::new(move |event| {
                    let _ = tx.send(judge(event, &requirement));
                })
            },
            || std::process::exit(EXIT_UNAVAILABLE as i32),
        );
        if listening.is_err() {
            std::process::exit(EXIT_UNAVAILABLE as i32);
        }
        exit_when_idle(&live, FIRST_CONNECTION);
        unsafe { dispatch_main() }
    }
}
