//! Who is on the other end of a loopback socket (N2).
//!
//! The app-action channel is a loopback TCP endpoint authenticated by a bearer
//! token that sits in the environment of the session's harness process. A
//! same-user process that reads another process's environment (`ps -E`, or
//! `sysctl(KERN_PROCARGS2)`) could replay that token. A token is now also tied
//! to the *calling process*: the request must come from the session's harness
//! process or a descendant of it (never on process-group membership alone).
//!
//! macOS has no `SO_PEERCRED` for TCP, so the peer is found by asking libproc
//! which process owns the socket whose local port is our peer's port and whose
//! foreign port is ours. Same-user processes only, which is all a token's
//! legitimate user can be.

use std::net::TcpStream;

/// The decision, separated from the OS lookups so it can be tested.
///
/// `root` is the session's harness pid (`None`: no live harness, so nobody may
/// hold this session's token), `caller` the pid owning the other end of the
/// socket (`None`: it could not be identified, which fails closed).
pub(crate) fn peer_decision(
    root: Option<u32>,
    caller: Option<u32>,
    in_tree: impl Fn(u32, u32) -> bool,
) -> Result<(), String> {
    let Some(root) = root else {
        return Err("Connection revoked or unauthorized".into());
    };
    let Some(caller) = caller else {
        return Err("Could not identify the calling process; token refused".into());
    };
    if in_tree(root, caller) {
        Ok(())
    } else {
        Err("This token belongs to another process".into())
    }
}

/// The pid owning the other end of `stream` (a loopback TCP connection to us).
#[cfg(target_os = "macos")]
pub(crate) fn peer_pid(stream: &TcpStream) -> Option<u32> {
    let theirs = stream.peer_addr().ok()?.port();
    let ours = stream.local_addr().ok()?.port();
    owner_of_socket(theirs, ours)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn peer_pid(_stream: &TcpStream) -> Option<u32> {
    None
}

/// Whether `pid` is `root` or a descendant of it, found by walking parent
/// links. Process-group membership alone is not enough (N6-F1): a same-user
/// process can `setpgid` itself into another group, so only ancestry counts.
/// A process that was reparented to launchd (a daemonized grandchild) is
/// refused, which fails closed.
pub(crate) fn descends_from(root: u32, pid: u32, parent_of: impl Fn(u32) -> Option<u32>) -> bool {
    let mut current = pid;
    for _ in 0..64 {
        if current == root {
            return true;
        }
        let Some(ppid) = parent_of(current) else {
            return false;
        };
        if ppid <= 1 || ppid == current {
            return false;
        }
        current = ppid;
    }
    false
}

#[cfg(target_os = "macos")]
pub(crate) fn in_process_tree(root: u32, pid: u32) -> bool {
    descends_from(root, pid, |p| bsd_info(p).map(|(ppid, _pgid)| ppid))
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn in_process_tree(_root: u32, _pid: u32) -> bool {
    true
}

/// Parent and process-group id of `pid`.
#[cfg(target_os = "macos")]
fn bsd_info(pid: u32) -> Option<(u32, u32)> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let got = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        )
    };
    (got == size).then_some((info.pbi_ppid, info.pbi_pgid))
}

#[cfg(target_os = "macos")]
fn owner_of_socket(local_port: u16, foreign_port: u16) -> Option<u32> {
    // struct socket_fdinfo: proc_fileinfo (24 bytes) + socket_info. In the
    // socket_info the TCP/IN protocol block starts at byte 264 of the whole
    // struct, with insi_fport then insi_lport (network byte order in an int).
    const SOCKET_FDINFO_SIZE: usize = 792;
    const PROC_PIDFDSOCKETINFO: libc::c_int = 3;
    const PROX_FDTYPE_SOCKET: u32 = 2;
    const FPORT_AT: usize = 264;
    const LPORT_AT: usize = 268;

    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return None;
    }
    let mut pids = vec![0 as libc::pid_t; count as usize + 64];
    let bytes = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr() as *mut libc::c_void,
            (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
        )
    };
    if bytes <= 0 {
        return None;
    }
    pids.truncate(bytes as usize / std::mem::size_of::<libc::pid_t>());
    let port_of = |raw: i32| u16::from_be((raw & 0xffff) as u16);
    for pid in pids.into_iter().filter(|p| *p > 0) {
        let entry = std::mem::size_of::<libc::proc_fdinfo>();
        let need = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if need <= 0 {
            continue;
        }
        // The table can grow between the size query and the read (other threads
        // opening sockets), and a short buffer returns a truncated list: keep
        // doubling until the answer fits with room to spare.
        let mut entries = need as usize / entry * 2 + 64;
        let fds = loop {
            let mut fds: Vec<libc::proc_fdinfo> = Vec::with_capacity(entries);
            let cap = (entries * entry) as libc::c_int;
            let got = unsafe {
                libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, fds.as_mut_ptr() as *mut libc::c_void, cap)
            };
            if got <= 0 {
                break None;
            }
            if got as usize + entry > entries * entry {
                entries *= 2;
                continue;
            }
            unsafe { fds.set_len(got as usize / entry) };
            break Some(fds);
        };
        let Some(fds) = fds else { continue };
        for fd in fds.iter().filter(|f| f.proc_fdtype == PROX_FDTYPE_SOCKET) {
            let mut buf = [0u8; SOCKET_FDINFO_SIZE];
            let n = unsafe {
                libc::proc_pidfdinfo(
                    pid,
                    fd.proc_fd,
                    PROC_PIDFDSOCKETINFO,
                    buf.as_mut_ptr() as *mut libc::c_void,
                    SOCKET_FDINFO_SIZE as libc::c_int,
                )
            };
            if (n as usize) < LPORT_AT + 4 {
                continue;
            }
            let read = |at: usize| i32::from_ne_bytes([buf[at], buf[at + 1], buf[at + 2], buf[at + 3]]);
            if port_of(read(LPORT_AT)) == local_port && port_of(read(FPORT_AT)) == foreign_port {
                return Some(pid as u32);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_live_harness_or_unknown_caller_is_refused_and_a_caller_outside_the_tree_is_refused() {
        let always = |_: u32, _: u32| true;
        let never = |_: u32, _: u32| false;
        assert!(peer_decision(Some(10), Some(11), always).is_ok());
        assert!(peer_decision(None, Some(11), always).is_err());
        assert!(peer_decision(Some(10), None, always).is_err());
        assert!(peer_decision(Some(10), Some(11), never).unwrap_err().contains("another process"));
    }

    #[test]
    fn ancestry_is_required_and_a_matching_process_group_is_not_enough() {
        use std::collections::HashMap;
        // 10 (harness) -> 11 -> 12; 50 is an outsider that has joined 10's process group
        // (it would have pgid == 10) but whose parent chain never reaches 10.
        let parents: HashMap<u32, u32> = [(11, 10), (12, 11), (50, 40), (40, 1)].into();
        let parent_of = |p: u32| parents.get(&p).copied();
        assert!(descends_from(10, 10, parent_of));
        assert!(descends_from(10, 12, parent_of));
        assert!(!descends_from(10, 50, parent_of), "same pgid, no ancestry: refused");
        assert!(!descends_from(10, 99, parent_of), "unknown process: refused");
        // A cycle cannot loop forever.
        let cyc: HashMap<u32, u32> = [(5, 6), (6, 5)].into();
        assert!(!descends_from(10, 5, |p| cyc.get(&p).copied()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_peer_of_a_loopback_connection_is_found_by_pid() {
        use std::net::TcpListener;
        // Two connections from this process; the listener's accepted end must
        // identify the client end, which is this process.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let _client = TcpStream::connect(addr).unwrap();
        let (server, _) = listener.accept().unwrap();
        // Other tests fork at the same moment and a forked child briefly holds a copy
        // of the socket, so the owner found is this process or a child of it.
        let peer = peer_pid(&server).expect("peer found");
        assert!(peer == std::process::id() || in_process_tree(std::process::id(), peer));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_peer_in_a_child_process_is_in_the_childs_tree_and_ours_but_we_are_not_in_its() {
        use std::net::TcpListener;
        use std::process::{Command, Stdio};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // A child that connects with bash's /dev/tcp and then waits.
        let mut child = Command::new("/bin/bash")
            .arg("-c")
            .arg(format!("exec 3<>/dev/tcp/127.0.0.1/{port}; sleep 5"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let (server, _) = listener.accept().unwrap();
        let peer = peer_pid(&server).expect("peer found");
        // bash forks `sleep`, which inherits the socket: either end may own it.
        assert!(in_process_tree(child.id(), peer), "the peer is the child or its descendant");
        assert!(in_process_tree(std::process::id(), peer));
        assert!(in_process_tree(child.id(), child.id()));
        // An unrelated process (launchd) is not in the child's tree.
        assert!(!in_process_tree(child.id(), 1));
        assert!(!in_process_tree(child.id(), std::process::id()));
        let _ = child.kill();
        let _ = child.wait();
    }
}
