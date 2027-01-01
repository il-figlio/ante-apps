//! XPC between the app and the voice helper, bound straight to libxpc (macOS only, no extra crates).
//!
//! One connection per app launch. The helper listens on a Mach service that launchd owns (a per-user LaunchAgent
//! with `MachServices` and no `RunAtLoad` or `KeepAlive`, so launchd starts the helper when the app first connects).
//! Each message is a dictionary with one string, `j` (see [`crate::ipc`]). Two layers judge the sender:
//!
//! * the framework, through `xpc_connection_set_peer_code_signing_requirement` (macOS 12 and later), which drops a
//!   message from a peer that does not satisfy the requirement, and
//! * the caller, who gets the audit token of the real sender of every message ([`Event::Message::token`]) and judges
//!   it with [`crate::trust::token_satisfies`]. A message whose token cannot be read has `token: None` and must be
//!   treated as refused.
//!
//! `supported()` is false where the requirement call does not exist; neither side runs there.
#![cfg(target_os = "macos")]

use block2::{Block, RcBlock};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::{Arc, OnceLock};

pub type Obj = *mut c_void;

extern "C" {
    static _xpc_type_dictionary: u8;
    static _xpc_type_connection: u8;
    fn xpc_connection_create_mach_service(
        name: *const c_char,
        target: *mut c_void,
        flags: u64,
    ) -> Obj;
    fn xpc_connection_set_event_handler(connection: Obj, handler: *const Block<dyn Fn(Obj)>);
    fn xpc_connection_resume(connection: Obj);
    fn xpc_connection_cancel(connection: Obj);
    fn xpc_connection_send_message(connection: Obj, message: Obj);
    fn xpc_dictionary_create(keys: *const *const c_char, values: *const Obj, count: usize) -> Obj;
    fn xpc_dictionary_set_string(dictionary: Obj, key: *const c_char, value: *const c_char);
    fn xpc_dictionary_get_string(dictionary: Obj, key: *const c_char) -> *const c_char;
    fn xpc_get_type(object: Obj) -> *const u8;
    fn xpc_retain(object: Obj) -> Obj;
    fn xpc_release(object: Obj);
}

const LISTENER: u64 = 1;
const KEY: &CStr = c"j";

fn symbol(name: &CStr) -> Option<usize> {
    let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    (!p.is_null()).then_some(p as usize)
}

type SetRequirement = unsafe extern "C" fn(Obj, *const c_char) -> c_int;

fn set_requirement_fn() -> Option<SetRequirement> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    (*F.get_or_init(|| symbol(c"xpc_connection_set_peer_code_signing_requirement")))
        .map(|p| unsafe { std::mem::transmute::<usize, SetRequirement>(p) })
}

/// True where the peer-requirement call exists (macOS 12 and later).
pub fn supported() -> bool {
    set_requirement_fn().is_some()
}

/// The audit token of the process that sent `message`, as the kernel stamped it. `None` when it cannot be read
/// (the symbol is missing or the token is all zero): the caller must then refuse the message.
fn message_token(message: Obj) -> Option<[u32; 8]> {
    type Get = unsafe extern "C" fn(Obj, *mut [u32; 8]);
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let get = (*F.get_or_init(|| symbol(c"xpc_dictionary_get_audit_token")))?;
    let get = unsafe { std::mem::transmute::<usize, Get>(get) };
    let mut token = [0u32; 8];
    unsafe { get(message, &mut token) };
    (token != [0; 8]).then_some(token)
}

/// What happened on a connection.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// A dictionary arrived. `text` is its `j` string (`None` when it has none, or it is too long), `token` the
    /// audit token of its sender.
    Message {
        text: Option<String>,
        token: Option<[u32; 8]>,
    },
    /// The connection ended (invalid, interrupted or cancelled).
    Closed,
}

/// One XPC connection (client side, or one accepted by a listener). Cloning shares the connection.
pub struct Peer(Obj);

unsafe impl Send for Peer {}
unsafe impl Sync for Peer {}

impl Clone for Peer {
    fn clone(&self) -> Self {
        Peer(unsafe { xpc_retain(self.0) })
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        unsafe { xpc_release(self.0) };
    }
}

impl Peer {
    /// Send one string. False when it cannot be put in a message.
    pub fn send(&self, text: &str) -> bool {
        let Ok(value) = CString::new(text) else {
            return false;
        };
        unsafe {
            let message = xpc_dictionary_create(std::ptr::null(), std::ptr::null(), 0);
            if message.is_null() {
                return false;
            }
            xpc_dictionary_set_string(message, KEY.as_ptr(), value.as_ptr());
            xpc_connection_send_message(self.0, message);
            xpc_release(message);
        }
        true
    }

    /// End the connection. An invalid event follows on the handler, on both sides.
    pub fn cancel(&self) {
        unsafe { xpc_connection_cancel(self.0) };
    }
}

fn handler(on_event: Arc<dyn Fn(Event) + Send + Sync>) -> RcBlock<dyn Fn(Obj)> {
    RcBlock::new(move |object: Obj| {
        if unsafe { xpc_get_type(object) } == std::ptr::addr_of!(_xpc_type_dictionary) {
            let text = unsafe {
                let p = xpc_dictionary_get_string(object, KEY.as_ptr());
                (!p.is_null())
                    .then(|| CStr::from_ptr(p).to_str().ok().map(str::to_string))
                    .flatten()
            };
            on_event(Event::Message {
                text: text.filter(|t| t.len() <= crate::ipc::MAX_LINE),
                token: message_token(object),
            });
        } else {
            on_event(Event::Closed);
        }
    })
}

fn service_name(service: &str) -> Result<CString, &'static str> {
    CString::new(service).map_err(|_| "failed")
}

/// Connect to a Mach service as a client. The framework drops anything the peer sends unless it satisfies
/// `requirement`; `on_event` still gets every message's token to check again.
pub fn connect(
    service: &str,
    requirement: &str,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> Result<Peer, &'static str> {
    let set = set_requirement_fn().ok_or("os-unsupported")?;
    let (name, requirement) = (
        service_name(service)?,
        CString::new(requirement).map_err(|_| "failed")?,
    );
    unsafe {
        let connection = xpc_connection_create_mach_service(name.as_ptr(), std::ptr::null_mut(), 0);
        if connection.is_null() {
            return Err("failed");
        }
        let block = handler(Arc::new(on_event));
        xpc_connection_set_event_handler(connection, &*block);
        if set(connection, requirement.as_ptr()) != 0 {
            xpc_connection_cancel(connection);
            xpc_release(connection);
            return Err("failed");
        }
        xpc_connection_resume(connection);
        Ok(Peer(connection))
    }
}

/// Listen on a Mach service launchd has registered for this process. `accept` gets each new connection and returns
/// its event handler. The framework drops messages from peers that do not satisfy `requirement`. The listener lives
/// for the rest of the process; `on_invalid` runs if the listener itself ends (no launchd job declares the service).
pub fn listen<F, I>(
    service: &str,
    requirement: &str,
    accept: F,
    on_invalid: I,
) -> Result<(), &'static str>
where
    F: Fn(Peer) -> Arc<dyn Fn(Event) + Send + Sync> + Send + Sync + 'static,
    I: Fn() + Send + Sync + 'static,
{
    let set = set_requirement_fn().ok_or("os-unsupported")?;
    let (name, requirement) = (
        service_name(service)?,
        CString::new(requirement).map_err(|_| "failed")?,
    );
    unsafe {
        let listener =
            xpc_connection_create_mach_service(name.as_ptr(), std::ptr::null_mut(), LISTENER);
        if listener.is_null() {
            return Err("failed");
        }
        // Before the first connection can arrive.
        if set(listener, requirement.as_ptr()) != 0 {
            return Err("failed");
        }
        let block: RcBlock<dyn Fn(Obj)> = RcBlock::new(move |object: Obj| {
            if xpc_get_type(object) != std::ptr::addr_of!(_xpc_type_connection) {
                on_invalid();
                return;
            }
            let peer = Peer(xpc_retain(object));
            let block = handler(accept(peer.clone()));
            xpc_connection_set_event_handler(object, &*block);
            xpc_connection_resume(object);
        });
        xpc_connection_set_event_handler(listener, &*block);
        xpc_connection_resume(listener);
    }
    Ok(())
}
