//! The app's end of the helper link: one connection, one take at a time (docs/ante/VOICE_SPEC.md "Helper process").
//!
//! The transport hands the client a [`Link`]: a way to send one JSON document, a way to close the connection, and a
//! channel of what arrived, already judged message by message ([`Incoming`]). On macOS [`xpc_link`] builds the real
//! one: it connects to the helper's Mach service and judges the audit token of every message's sender against the
//! helper's code requirement (the helper's identifier, signed by this app's Team). A message from anyone else, or one
//! that does not parse, drops the link, and a dropped link closes the connection, which makes the helper stop the take
//! and close the microphone.
//!
//! The client sends nothing personal until a verified helper has answered `hello` with the same nonce.
//! Nothing here opens an audio device, writes a file or logs anything.
use crate::dictionary::Dictionary;
use crate::ipc::{self, Incoming, Message, Permission, Request, Take, Target, PROTOCOL};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What the webview hears while a take is running.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Level { level: f32, elapsed_ms: u64 },
    Limit,
    Error { code: &'static str },
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;

/// launchd may have to start the helper first.
const HELLO_WAIT: Duration = Duration::from_secs(10);
/// A status reply is a local round trip; a helper that takes longer is treated as unchanged.
const STATUS_WAIT: Duration = Duration::from_millis(1500);
/// A first dictation may sit at the system's microphone prompt.
const START_WAIT: Duration = Duration::from_secs(135);
/// 120 s of speech through tiny.en on a slow Mac.
const RESULT_WAIT: Duration = Duration::from_secs(180);

pub type SendFn = Box<dyn Fn(&str) -> bool + Send + Sync>;

/// A connection to a helper, as a transport provides it.
pub struct Link {
    pub send: SendFn,
    pub close: Box<dyn Fn() + Send + Sync>,
    pub incoming: Receiver<Incoming>,
}

#[derive(Clone, Copy)]
pub struct Cached {
    pub permission: Permission,
    pub input_device: bool,
}

struct Active {
    label: String,
    sink: Sink,
}

struct Shared {
    active: Mutex<Option<Active>>,
    start_reply: Mutex<Option<Sender<Result<(), &'static str>>>>,
    result_reply: Mutex<Option<Sender<Result<Take, &'static str>>>>,
    status_reply: Mutex<Option<Sender<()>>>,
    cached: Mutex<Cached>,
    dead: AtomicBool,
    last_used: Mutex<Instant>,
}

/// One connection to one helper.
pub struct Client {
    send: Arc<SendFn>,
    close: Arc<dyn Fn() + Send + Sync>,
    shared: Arc<Shared>,
}

fn nonce() -> Option<String> {
    use std::io::Read;
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom").ok()?.read_exact(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

impl Client {
    /// Send `hello` with a fresh per-launch nonce, require `ready` to echo it, and start reading.
    pub fn connect(link: Link) -> Result<Client, &'static str> {
        let Link { send, close, incoming } = link;
        let (send, close): (Arc<SendFn>, Arc<dyn Fn() + Send + Sync>) = (Arc::new(send), Arc::from(close));
        let fail = |code: &'static str| {
            close();
            Err(code)
        };
        let Some(token) = nonce() else { return fail("failed") };
        let Some(hello) = ipc::encode(&Request::Hello { token: token.clone(), protocol: PROTOCOL }) else { return fail("failed") };
        if !send(&hello) {
            return fail("failed");
        }
        match incoming.recv_timeout(HELLO_WAIT) {
            Ok(Incoming::Message(Message::Ready { protocol, token: echoed })) if protocol == PROTOCOL && ipc::token_matches(&token, &echoed) => {}
            _ => return fail("failed"),
        }
        let shared = Arc::new(Shared {
            active: Mutex::new(None),
            start_reply: Mutex::new(None),
            result_reply: Mutex::new(None),
            status_reply: Mutex::new(None),
            cached: Mutex::new(Cached { permission: Permission::Undetermined, input_device: true }),
            dead: AtomicBool::new(false),
            last_used: Mutex::new(Instant::now()),
        });
        let (reading, closer) = (shared.clone(), close.clone());
        if std::thread::Builder::new().name("ante-voice-link".into()).spawn(move || read_loop(incoming, &reading, &*closer)).is_err() {
            return fail("failed");
        }
        let client = Client { send, close, shared };
        let _ = client.send(&Request::Status {});
        Ok(client)
    }

    fn send(&self, request: &Request) -> Result<(), &'static str> {
        if !self.alive() {
            return Err("failed");
        }
        let text = ipc::encode(request).ok_or("failed")?;
        if (self.send)(&text) {
            Ok(())
        } else {
            Err("failed")
        }
    }

    fn touch(&self) {
        *self.shared.last_used.lock().unwrap() = Instant::now();
    }

    pub fn alive(&self) -> bool {
        !self.shared.dead.load(Ordering::SeqCst)
    }

    /// How long since the last start, finish, cancel or status request.
    pub fn idle_for(&self) -> Duration {
        self.shared.last_used.lock().unwrap().elapsed()
    }

    /// What the helper last said about the microphone.
    pub fn cached(&self) -> Cached {
        *self.shared.cached.lock().unwrap()
    }

    /// Ask the helper for the microphone state now and wait briefly for the answer. The owner can change the grant in
    /// System Settings while the helper stays alive, so a remembered denial is never final. On a timeout or a dead link
    /// the last answer stands.
    pub fn refresh_status(&self) -> Cached {
        self.touch();
        let (tx, rx) = mpsc::channel();
        *self.shared.status_reply.lock().unwrap() = Some(tx);
        if self.send(&Request::Status {}).is_ok() {
            let _ = rx.recv_timeout(STATUS_WAIT);
        }
        *self.shared.status_reply.lock().unwrap() = None;
        self.cached()
    }

    /// The window that owns the running take.
    pub fn owner(&self) -> Option<String> {
        self.shared.active.lock().unwrap().as_ref().map(|a| a.label.clone())
    }

    /// Open the microphone for `label`. Blocks while the system asks the owner for permission.
    pub fn start(&self, label: &str, sink: Sink) -> Result<(), &'static str> {
        self.touch();
        {
            let mut active = self.shared.active.lock().unwrap();
            if active.is_some() {
                return Err("busy");
            }
            *active = Some(Active { label: label.to_string(), sink });
        }
        let (tx, rx) = mpsc::channel();
        *self.shared.start_reply.lock().unwrap() = Some(tx);
        let outcome = self.send(&Request::Start {}).and_then(|()| rx.recv_timeout(START_WAIT).unwrap_or(Err("failed")));
        *self.shared.start_reply.lock().unwrap() = None;
        if outcome.is_err() {
            *self.shared.active.lock().unwrap() = None;
            if outcome == Err("failed") {
                let _ = self.send(&Request::Cancel {});
            }
        }
        self.touch();
        outcome
    }

    /// End the take and wait for its text. The meter stops at once.
    pub fn finish(&self, dictionary: Dictionary) -> Result<Take, &'static str> {
        self.touch();
        let (tx, rx) = mpsc::channel();
        *self.shared.result_reply.lock().unwrap() = Some(tx);
        if self.shared.active.lock().unwrap().take().is_none() {
            *self.shared.result_reply.lock().unwrap() = None;
            return Err("not-recording");
        }
        let outcome = self.send(&Request::Stop { dictionary }).and_then(|()| rx.recv_timeout(RESULT_WAIT).unwrap_or(Err("failed")));
        *self.shared.result_reply.lock().unwrap() = None;
        self.touch();
        outcome
    }

    /// Stop and discard, from any state.
    pub fn cancel(&self) {
        self.touch();
        *self.shared.active.lock().unwrap() = None;
        let _ = self.send(&Request::Cancel {});
    }
}

impl Drop for Client {
    /// Closing the connection is what makes the helper stop capturing and close the microphone.
    fn drop(&mut self) {
        (self.close)();
    }
}

fn read_loop(incoming: Receiver<Incoming>, shared: &Shared, close: &(dyn Fn() + Send + Sync)) {
    let emit = |event: Event| {
        let sink = shared.active.lock().unwrap().as_ref().map(|a| a.sink.clone());
        if let Some(sink) = sink {
            sink(event);
        }
    };
    loop {
        let message = match incoming.recv() {
            Ok(Incoming::Message(m)) => m,
            // A message from something that is not the helper, one that is not the protocol, or the end of the link.
            Ok(Incoming::Refused) | Ok(Incoming::Closed) | Err(_) => break,
        };
        match message {
            Message::Ready { .. } => break,
            Message::Status { permission, input_device } => {
                *shared.cached.lock().unwrap() = Cached { permission, input_device };
                if let Some(tx) = shared.status_reply.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
            Message::Started {} => {
                shared.cached.lock().unwrap().permission = Permission::Granted;
                if let Some(tx) = shared.start_reply.lock().unwrap().take() {
                    let _ = tx.send(Ok(()));
                }
            }
            Message::Level { level, elapsed_ms } => emit(Event::Level { level: if level.is_finite() { level.clamp(0.0, 1.0) } else { 0.0 }, elapsed_ms }),
            Message::Limit {} => emit(Event::Limit),
            Message::Cancelled {} => {}
            Message::Result(outcome) => {
                if let Some(tx) = shared.result_reply.lock().unwrap().take() {
                    let _ = tx.send(outcome.into_result());
                }
            }
            Message::Error { to: Target::Start, code } => {
                let code = ipc::sanitize_code(&code);
                if code == "permission-denied" {
                    shared.cached.lock().unwrap().permission = Permission::Denied;
                }
                if let Some(tx) = shared.start_reply.lock().unwrap().take() {
                    let _ = tx.send(Err(code));
                }
            }
            Message::Error { to: Target::Capture, code } => {
                emit(Event::Error { code: ipc::sanitize_code(&code) });
                *shared.active.lock().unwrap() = None;
            }
            Message::Error { .. } => {}
        }
    }
    shared.dead.store(true, Ordering::SeqCst);
    // Closing the connection makes the helper end the take and close the microphone, whatever ended the link.
    close();
    // Whoever was waiting hears "failed" (their sender is dropped); a running take is told once.
    let was_recording = shared.active.lock().unwrap().is_some();
    if was_recording {
        emit(Event::Error { code: "failed" });
    }
    *shared.active.lock().unwrap() = None;
    shared.start_reply.lock().unwrap().take();
    shared.result_reply.lock().unwrap().take();
    shared.status_reply.lock().unwrap().take();
}

/// Judge one thing the connection delivered: a message is the helper's only if the audit token of its sender
/// satisfies `requirement` now and it is a valid helper message.
#[cfg(target_os = "macos")]
pub fn judge(event: crate::xpc::Event, requirement: &str) -> Incoming {
    match event {
        crate::xpc::Event::Closed => Incoming::Closed,
        crate::xpc::Event::Message { text, token } => {
            if !token.is_some_and(|t| crate::trust::token_satisfies(&t, requirement)) {
                return Incoming::Refused;
            }
            match text.and_then(|t| ipc::decode::<Message>(&t)) {
                Some(message) => Incoming::Message(message),
                None => Incoming::Refused,
            }
        }
    }
}

/// Connect to the helper's Mach service. launchd starts the helper on the first message. The framework drops what a
/// peer sends unless it satisfies the helper's requirement, and [`judge`] checks every message again.
#[cfg(target_os = "macos")]
pub fn xpc_link(service: &str) -> Result<Link, &'static str> {
    // The Team the helper must carry is this build's pinned one, and only if this running code is valid under it.
    let team = crate::trust::team_policy(&crate::trust::app_id())?;
    let requirement = crate::trust::requirement_for(&crate::trust::helper_id(), team.as_deref()).ok_or("failed")?;
    let (tx, incoming) = mpsc::channel();
    let judged = requirement.clone();
    let peer = crate::xpc::connect(service, &requirement, move |event| {
        let _ = tx.send(judge(event, &judged));
    })?;
    let sender = peer.clone();
    Ok(Link { send: Box::new(move |text| sender.send(text)), close: Box::new(move || peer.cancel()), incoming })
}
