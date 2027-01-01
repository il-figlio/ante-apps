//! Port forwards for dev-server previews (REMOTE_MACHINES_SPEC.md 1.4, lane R3).
//!
//! One `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>` child per forward, bound to loopback only (the URL uses `m-<hash>.localhost`, see `forward_host`):
//! never `0.0.0.0`, `-R`, `-D` or GatewayPorts. The local port tries the remote's own number first
//! so links, OAuth redirect URIs and HMR sockets work unchanged; a second machine with the same
//! port, or a local server, gets a recorded alternative. Forwards close with the machine, the
//! project (the renderer asks), and the app. The desktop never forwards for a phone request.
use crate::remote_ssh::{SshTarget, Tunnel};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::sync::{Mutex, PoisonError};

struct Forward {
    local: u16,
    tunnel: Tunnel,
}

#[derive(Default)]
pub struct Forwards {
    // machine id -> remote port -> forward
    map: Mutex<HashMap<String, HashMap<u16, Forward>>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardView {
    pub machine_id: String,
    pub remote_port: u16,
    pub local_port: u16,
    /// Always loopback: the address the preview and the browser load.
    pub url: String,
}

/// A host name of its own per machine: `m-<hash>.localhost`. Browsers resolve `*.localhost` to loopback
/// (RFC 6761) and key cookies by host, so an agent-controlled remote dev server cannot read or set the
/// cookies of the owner's own `localhost` dev apps (and machines do not share cookies with each other).
/// The ssh listener still binds 127.0.0.1 only. (127.0.0.2+ is not configured on macOS by default.)
pub fn forward_host(machine: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in machine.bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("m-{:08x}.localhost", hash >> 32)
}

fn view(machine: &str, remote: u16, local: u16) -> ForwardView {
    ForwardView {
        machine_id: machine.into(),
        remote_port: remote,
        local_port: local,
        url: format!("http://{}:{local}", forward_host(machine)),
    }
}

/// Ports below 1024 are never forwarded for previews; they are services, not dev servers.
pub fn forwardable_remote_port(port: u16) -> bool {
    port >= 1024
}

/// The same number when it is free and not claimed by another forward; otherwise a free port.
pub fn choose_local_port(
    remote: u16,
    taken: &HashSet<u16>,
    bindable: impl Fn(u16) -> bool,
    any_free: impl FnOnce() -> Option<u16>,
) -> Option<u16> {
    if !taken.contains(&remote) && bindable(remote) {
        return Some(remote);
    }
    any_free().filter(|p| !taken.contains(p))
}

fn can_bind(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}
fn any_free_port() -> Option<u16> {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
}

impl Forwards {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, HashMap<u16, Forward>>> {
        self.map.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn open(
        &self,
        machine: &str,
        target: &SshTarget,
        remote_port: u16,
    ) -> Result<ForwardView, String> {
        if !forwardable_remote_port(remote_port) {
            return Err("Only ports 1024 and above can be forwarded".into());
        }
        let mut map = self.lock();
        if let Some(existing) = map.get_mut(machine).and_then(|m| m.get_mut(&remote_port)) {
            if existing.tunnel.is_alive() {
                return Ok(view(machine, remote_port, existing.local));
            }
        }
        if let Some(m) = map.get_mut(machine) {
            m.remove(&remote_port);
        }
        // Local ports are unique across machines.
        let taken: HashSet<u16> = map.values().flat_map(|m| m.values().map(|f| f.local)).collect();
        let local = choose_local_port(remote_port, &taken, can_bind, any_free_port)
            .ok_or("No local port is free")?;
        let forward_target = SshTarget { remote_port, ..target.clone() };
        let tunnel = Tunnel::start_forward(&forward_target, Some(local), None)?;
        map.entry(machine.to_string())
            .or_default()
            .insert(remote_port, Forward { local, tunnel });
        Ok(view(machine, remote_port, local))
    }

    pub fn close(&self, machine: &str, remote_port: u16) -> bool {
        self.lock()
            .get_mut(machine)
            .is_some_and(|m| m.remove(&remote_port).is_some())
    }

    pub fn close_machine(&self, machine: &str) {
        self.lock().remove(machine);
    }

    pub fn clear(&self) {
        self.lock().clear();
    }

    /// Forwards whose ssh child has died are dropped from the list.
    pub fn list(&self, machine: &str) -> Vec<ForwardView> {
        let mut map = self.lock();
        let Some(m) = map.get_mut(machine) else {
            return Vec::new();
        };
        m.retain(|_, f| f.tunnel.is_alive());
        let mut out: Vec<_> = m.iter().map(|(r, f)| view(machine, *r, f.local)).collect();
        out.sort_by_key(|v| v.remote_port);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_port_when_free_else_another_and_never_a_taken_one() {
        let none = HashSet::new();
        assert_eq!(choose_local_port(5173, &none, |_| true, || Some(40000)), Some(5173));
        assert_eq!(choose_local_port(5173, &none, |_| false, || Some(40000)), Some(40000));
        let taken: HashSet<u16> = [5173].into();
        // A second machine using the same port maps to a different local port.
        assert_eq!(choose_local_port(5173, &taken, |_| true, || Some(40001)), Some(40001));
        assert_eq!(choose_local_port(5173, &taken, |_| true, || Some(5173)), None);
        assert_eq!(choose_local_port(5173, &none, |_| false, || None), None);
    }

    #[test]
    fn privileged_ports_are_not_forwardable() {
        assert!(!forwardable_remote_port(22) && !forwardable_remote_port(1023));
        assert!(forwardable_remote_port(1024) && forwardable_remote_port(5173));
    }

    #[test]
    fn views_point_at_loopback() {
        let v = view("m", 5173, 5173);
        assert_eq!(v.url, format!("http://{}:5173", forward_host("m")));
        assert!(!v.url.contains("0.0.0.0"));
    }

    #[test]
    fn a_forward_never_shares_cookies_with_localhost_or_another_machine() {
        let a = forward_host("machine-a");
        let b = forward_host("machine-b");
        assert!(a.ends_with(".localhost") && a != "localhost");
        assert_ne!(a, b);
        assert_eq!(a, forward_host("machine-a"), "stable across calls");
        assert!(a.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.'));
        assert!(!view("m", 5173, 5173).url.contains("//localhost"));
    }

    #[test]
    fn closing_a_machine_forgets_its_forwards() {
        let f = Forwards::default();
        assert!(!f.close("m", 5173));
        assert!(f.list("m").is_empty());
        f.close_machine("m");
        f.clear();
    }
}
