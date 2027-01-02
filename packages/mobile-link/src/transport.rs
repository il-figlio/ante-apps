use crate::{tls, Address, Gate, Identity, LinkResult, REQUEST_LIMIT, RESPONSE_LIMIT};
use serde_json::Value;
use std::{
    collections::HashMap,
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, RwLock,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, Notify, Semaphore},
    task::JoinSet,
    time::timeout,
};

/// Which networks may reach the listener.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ListenScope {
    /// Tailscale only: `100.64.0.0/10` and `fd7a:115c:a1e0::/48`.
    Tailscale,
    /// Tailscale plus the local network (the private ranges in `source_allowed`).
    #[default]
    TailscaleAndLan,
}

/// A network prefix: an address and the number of leading bits that count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Network {
    pub addr: IpAddr,
    pub prefix: u8,
}
impl Network {
    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.addr, ip) {
            (IpAddr::V4(n), IpAddr::V4(i)) => {
                prefix_matches(u32::from(n) as u128, u32::from(i) as u128, self.prefix.min(32), 32)
            }
            (IpAddr::V6(n), IpAddr::V6(i)) => {
                prefix_matches(u128::from(n), u128::from(i), self.prefix.min(128), 128)
            }
            _ => false,
        }
    }
    /// The /24 (IPv4) or /64 (IPv6) around a private, link-local or CGNAT
    /// address literal. A public address admits only itself (/32 or /128):
    /// naming a public host never opens its whole network.
    pub fn around(ip: IpAddr) -> Self {
        let ip = canonical(ip);
        let wide = match ip {
            IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || net4(100, 64, 10).contains(ip),
            IpAddr::V6(v6) => {
                (v6.segments()[0] & 0xfe00) == 0xfc00 || v6.is_unicast_link_local()
            }
        };
        let prefix = match (ip.is_ipv4(), wide) {
            (true, true) => 24,
            (true, false) => 32,
            (false, true) => 64,
            (false, false) => 128,
        };
        Self { addr: ip, prefix }
    }
}
fn prefix_matches(a: u128, b: u128, prefix: u8, width: u8) -> bool {
    if prefix == 0 {
        return true;
    }
    let shift = (width - prefix) as u32;
    (a >> shift) == (b >> shift)
}
fn net4(a: u8, b: u8, prefix: u8) -> Network {
    Network { addr: IpAddr::V4(Ipv4Addr::new(a, b, 0, 0)), prefix }
}
fn net6(first: u16, prefix: u8) -> Network {
    Network { addr: IpAddr::V6(Ipv6Addr::new(first, 0, 0, 0, 0, 0, 0, 0)), prefix }
}

/// Unwraps `::ffff:a.b.c.d` so an IPv4 peer on the dual-stack socket is
/// judged as IPv4. Other IPv6 forms (IPv4-compatible, 6to4, NAT64) are left
/// alone and so fall outside every allowed range.
pub fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        _ => ip,
    }
}

/// The source-address policy. `extra` holds the network of the configured
/// remote address; it only applies in `TailscaleAndLan` mode.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SourceRules {
    pub scope: ListenScope,
    /// Loopback is for tests and local development (for example the iOS
    /// simulator on the same Mac). A phone is never loopback.
    pub allow_loopback: bool,
    pub extra: Vec<Network>,
}

/// Pure decision: may a connection from `ip` even start a handshake?
/// Allowed: `100.64.0.0/10` (CGNAT, Tailscale) and `fd7a:115c:a1e0::/48`
/// (Tailscale IPv6); in `TailscaleAndLan` mode also `10/8`, `172.16/12`,
/// `192.168/16`, `169.254/16`, `fc00::/7` (ULA), `fe80::/10` (link-local) and
/// `rules.extra`; loopback only if `allow_loopback`. Everything else,
/// including unspecified and multicast, is refused.
pub fn source_allowed(rules: &SourceRules, ip: IpAddr) -> bool {
    let ip = canonical(ip);
    if ip.is_loopback() {
        return rules.allow_loopback;
    }
    let tailscale = [
        net4(100, 64, 10),
        Network { addr: IpAddr::V6(Ipv6Addr::new(0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0)), prefix: 48 },
    ];
    if tailscale.iter().any(|n| n.contains(ip)) {
        return true;
    }
    if rules.scope == ListenScope::Tailscale {
        return false;
    }
    let lan = [
        net4(10, 0, 8),
        net4(172, 16, 12),
        net4(192, 168, 16),
        net4(169, 254, 16),
        net6(0xfc00, 7),
        net6(0xfe80, 10),
    ];
    lan.iter().chain(rules.extra.iter()).any(|n| n.contains(ip))
}

/// A shared, updatable `SourceRules`; the desktop changes it when the
/// listen mode or remote address changes, without rebinding the socket.
#[derive(Clone, Debug, Default)]
pub struct SourcePolicy(Arc<RwLock<SourceRules>>);
impl SourcePolicy {
    pub fn new(rules: SourceRules) -> Self {
        Self(Arc::new(RwLock::new(rules)))
    }
    pub fn set(&self, rules: SourceRules, gate: &Gate) {
        if let Ok(mut current) = self.0.write() {
            *current = rules;
        }
        // Close disallowed watches and idle connections without forgetting the device.
        for connection in gate.1.lock().unwrap().values().flatten() {
            if !self.admits(connection.remote_address().ip()) {
                connection.close(1_u32.into(), b"Listen mode changed");
            }
        }
    }
    pub fn admits(&self, ip: IpAddr) -> bool {
        self.0.read().map(|r| source_allowed(&r, ip)).unwrap_or(false)
    }
}

pub fn server_endpoint(
    identity: &Identity,
    gate: Gate,
    address: SocketAddr,
) -> LinkResult<quinn::Endpoint> {
    let socket = socket2::Socket::new(
        socket2::Domain::for_address(address),
        socket2::Type::DGRAM,
        Some(socket2::Protocol::UDP),
    )
    .map_err(|e| e.to_string())?;
    // Windows makes IPv6 sockets IPv6-only by default. The desktop listens
    // on [::], so enable IPv4-mapped packets before binding on every platform.
    if address.is_ipv6() {
        socket.set_only_v6(false).map_err(|e| e.to_string())?;
    }
    socket.bind(&address.into()).map_err(|e| e.to_string())?;
    socket.set_nonblocking(true).map_err(|e| e.to_string())?;
    quinn::Endpoint::new(
        quinn::EndpointConfig::default(),
        Some(tls::server(identity, gate)?),
        socket.into(),
        Arc::new(quinn::TokioRuntime),
    )
    .map_err(|e| e.to_string())
}
pub async fn read_frame(stream: &mut quinn::RecvStream, limit: usize) -> LinkResult<Value> {
    let length = stream.read_u32().await.map_err(|e| e.to_string())? as usize;
    if length == 0 || length > limit {
        return Err("Message exceeds the connection limit".into());
    }
    let mut bytes = vec![0; length];
    stream
        .read_exact(&mut bytes)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|_| "Invalid connection message".into())
}
pub async fn write_frame(
    stream: &mut quinn::SendStream,
    value: &Value,
    limit: usize,
) -> LinkResult<()> {
    write_message(stream, value, limit).await?;
    stream.finish().map_err(|e| e.to_string())
}
/// One frame on a stream that stays open for more.
async fn write_message(
    stream: &mut quinn::SendStream,
    value: &Value,
    limit: usize,
) -> LinkResult<()> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err("Message exceeds the connection limit".into());
    }
    stream
        .write_u32(bytes.len() as u32)
        .await
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).await.map_err(|e| e.to_string())
}

/// Where a watch handler sends its updates. The stream ends when it is dropped.
pub type WatchSink = mpsc::Sender<Value>;
/// How often an idle watch proves the desktop is still there.
pub const WATCH_HEARTBEAT: Duration = Duration::from_secs(10);
/// Answers each request on its own stream. A request marked `"watch": true`
/// goes to `watcher` instead, and its stream stays open: every value the
/// watcher sends becomes a frame, with heartbeats between, until the watcher
/// drops its sink or the phone goes away.
///
/// Uses the default policy: private, Tailscale and loopback sources only.
pub async fn serve<F, Fut, W, WFut>(endpoint: quinn::Endpoint, gate: Gate, handler: F, watcher: W)
where
    F: Fn(String, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = LinkResult<Value>> + Send + 'static,
    W: Fn(String, Value, WatchSink) -> WFut + Send + Sync + 'static,
    WFut: Future<Output = LinkResult<()>> + Send + 'static,
{
    let policy = SourcePolicy::new(SourceRules { allow_loopback: true, ..SourceRules::default() });
    serve_with_policy(endpoint, gate, policy, handler, watcher).await
}
/// `serve`, with the source-address policy. The policy is applied to each
/// `Incoming` before `accept`-side work: a refused source is dropped with
/// `ignore()` (no reply, no TLS or QUIC handshake state, no slot used).
pub async fn serve_with_policy<F, Fut, W, WFut>(
    endpoint: quinn::Endpoint,
    gate: Gate,
    policy: SourcePolicy,
    handler: F,
    watcher: W,
) where
    F: Fn(String, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = LinkResult<Value>> + Send + 'static,
    W: Fn(String, Value, WatchSink) -> WFut + Send + Sync + 'static,
    WFut: Future<Output = LinkResult<()>> + Send + 'static,
{
    serve_with_source(
        endpoint,
        gate,
        policy,
        move |key, _, _, request| handler(key, request),
        move |key, _, request, sink| watcher(key, request, sink),
    )
    .await
}
/// `serve_with_policy`, where the handler and the watcher also learn the
/// peer's IP address (as the connection sees it when the request arrives), so
/// they can tell Tailscale from LAN per request. The handler also gets the
/// connection ID so self-disconnect can finish its own reply.
pub async fn serve_with_source<F, Fut, W, WFut>(
    endpoint: quinn::Endpoint,
    gate: Gate,
    policy: SourcePolicy,
    handler: F,
    watcher: W,
) where
    F: Fn(String, IpAddr, usize, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = LinkResult<Value>> + Send + 'static,
    W: Fn(String, IpAddr, Value, WatchSink) -> WFut + Send + Sync + 'static,
    WFut: Future<Output = LinkResult<()>> + Send + 'static,
{
    let handler = Arc::new(handler);
    let watcher = Arc::new(watcher);
    let slots = Arc::new(Semaphore::new(CONNECTIONS));
    let handshakes = Handshakes::default();
    // Devices that are not paired yet share a few connections, so an open code
    // never lets strangers crowd out paired phones.
    let guests = Arc::new(Semaphore::new(UNPAIRED_CONNECTIONS));
    while let Some(incoming) = endpoint.accept().await {
        if !policy.admits(incoming.remote_address().ip()) {
            incoming.ignore();
            continue;
        }
        // A handshake holds none of the slots phones use, and one address holds
        // only a few handshakes, so stalled ones cannot lock paired phones out.
        let waiting = handshakes.lock().unwrap().values().sum::<usize>();
        if waiting >= HANDSHAKES / 2 && !incoming.remote_address_validated() && incoming.may_retry() {
            // Makes the sender prove its address before it costs anything.
            let _ = incoming.retry();
            continue;
        }
        let Some(handshake) = Handshake::start(&handshakes, incoming.remote_address().ip()) else {
            incoming.refuse();
            continue;
        };
        let slots = slots.clone();
        let handler = handler.clone();
        let watcher = watcher.clone();
        let gate = gate.clone();
        let policy = policy.clone();
        let guests = guests.clone();
        tokio::spawn(async move {
            let Ok(Ok(connection)) = timeout(Duration::from_secs(10), incoming).await else {
                return;
            };
            drop(handshake);
            let Ok(_permit) = slots.try_acquire_owned() else {
                connection.close(3_u32.into(), b"Too many connections");
                return;
            };
            let Some(certs) = connection.peer_identity().and_then(|v| {
                v.downcast::<Vec<rustls::pki_types::CertificateDer<'static>>>()
                    .ok()
            }) else {
                return;
            };
            let Some(cert) = certs.first() else {
                return;
            };
            let key = crate::fingerprint(cert.as_ref());
            // TLS let an unknown device in only because a passphrase slot is open.
            // Until it pairs it may call the pairing methods and nothing else.
            let pairing = !gate.admits(&key) && gate.pairing_open();
            // Revocation closes this connection at once, not when the next stream arrives.
            // A pairing connection is tracked once it has paired.
            let mut tracked = !pairing;
            if tracked {
                gate.track(&key, &connection);
            }
            // The handshake may have started before a policy change and missed its sweep.
            if !policy.admits(connection.remote_address().ip()) {
                connection.close(1_u32.into(), b"Listen mode changed");
                gate.untrack(&key, &connection);
                return;
            }
            let mut guest = if pairing {
                let Ok(guest) = guests.try_acquire_owned() else {
                    connection.close(2_u32.into(), b"Pairing busy");
                    return;
                };
                Some(guest)
            } else {
                None
            };
            let arrived = Instant::now();
            let mut unpaired_requests = 0;
            loop {
                // An unpaired device gets a short visit: a few small requests, then out.
                let unpaired = pairing && !gate.admits(&key);
                let accepted = if unpaired {
                    unpaired_requests += 1;
                    let left = UNPAIRED_VISIT.saturating_sub(arrived.elapsed());
                    match timeout(left, connection.accept_bi()).await {
                        Ok(accepted) if unpaired_requests <= UNPAIRED_REQUESTS => accepted,
                        _ => {
                            connection.close(2_u32.into(), b"Pairing timed out");
                            break;
                        }
                    }
                } else {
                    connection.accept_bi().await
                };
                let Ok((mut send, mut recv)) = accepted else {
                    break;
                };
                // Read per request; with migration off it cannot change anyway.
                let source = connection.remote_address().ip();
                let admitted = gate.admits(&key);
                if admitted && !tracked {
                    gate.track(&key, &connection);
                    tracked = true;
                }
                if !admitted && !(pairing && gate.pairing_open()) {
                    connection.close(1_u32.into(), b"Device revoked");
                    break;
                }
                // Long enough for a message's attachments over a slow network. A
                // pairing message is tiny, so an unpaired device gets neither.
                let (wait, limit) = if admitted {
                    (REQUEST_UPLOAD, REQUEST_LIMIT)
                } else {
                    (UNPAIRED_UPLOAD, UNPAIRED_LIMIT)
                };
                let request = timeout(wait, read_frame(&mut recv, limit))
                    .await
                    .unwrap_or_else(|_| Err("Desktop request timed out".into()))
                    .and_then(|request| {
                        let pairing_call = pairing
                            && gate.pairing_open()
                            && request["watch"] != true
                            && request["method"]
                                .as_str()
                                .is_some_and(crate::pake::is_pairing_method);
                        if policy.admits(source) && (gate.admits(&key) || pairing_call) {
                            Ok(request)
                        } else if pairing {
                            Err("Pair this device first".into())
                        } else {
                            Err("Device revoked".into())
                        }
                    });
                if let Some(request) = request
                    .as_ref()
                    .ok()
                    .filter(|request| request["watch"] == true)
                {
                    // A watch runs beside the connection's requests, not in front of them.
                    let (sink, updates) = mpsc::channel(64);
                    let watching = watcher(key.clone(), source, request.clone(), sink);
                    tokio::spawn(stream_watch(
                        send,
                        recv,
                        updates,
                        watching,
                        gate.clone(),
                        key.clone(),
                    ));
                    continue;
                }
                // Sequential per connection bounds work and preserves command ordering.
                let finishing = !tracked && request.as_ref().is_ok_and(|r| r["method"] == crate::pake::PAIR_FINISH);
                let leaving = request.as_ref().is_ok_and(|r| r["method"] == "device.leave");
                let response = match request {
                    Ok(request) => timeout(Duration::from_secs(30), handler(key.clone(), source, connection.stable_id(), request))
                        .await
                        .unwrap_or_else(|_| Err("Desktop request timed out".into())),
                    Err(error) => Err(error),
                };
                // Don't wait for another stream: the phone may idle after pairing.
                if finishing && response.is_ok() {
                    gate.track(&key, &connection);
                    tracked = true;
                    // Paired now, so it no longer counts against the strangers' share.
                    drop(guest.take());
                }
                let left = leaving && response.is_ok();
                let response = match response {
                    Ok(result) => serde_json::json!({"ok":true,"result":result}),
                    Err(error) => crate::refusal::error_frame(&error),
                };
                let written = timeout(
                    Duration::from_secs(10),
                    write_frame(&mut send, &response, RESPONSE_LIMIT),
                )
                .await;
                if left {
                    // finish() queues the frame. Closing before the peer acknowledges
                    // it can discard the last reply and make a successful leave look lost.
                    if matches!(written, Ok(Ok(()))) {
                        let _ = timeout(Duration::from_secs(3), send.stopped()).await;
                    }
                    connection.close(0_u32.into(), b"Device left");
                    break;
                }
            }
            gate.untrack(&key, &connection);
        });
    }
}
/// Connections served at once, and handshakes in progress at once: in all, and
/// from one address.
const CONNECTIONS: usize = 32;
const HANDSHAKES: usize = 64;
const HANDSHAKES_PER_ADDRESS: usize = 8;
type Handshakes = Arc<Mutex<HashMap<IpAddr, usize>>>;
/// One handshake in progress. Dropping it gives its place back.
struct Handshake(Handshakes, IpAddr);
impl Handshake {
    fn start(all: &Handshakes, ip: IpAddr) -> Option<Self> {
        let mut open = all.lock().unwrap();
        if open.values().sum::<usize>() >= HANDSHAKES
            || open.get(&ip).is_some_and(|n| *n >= HANDSHAKES_PER_ADDRESS)
        {
            return None;
        }
        *open.entry(ip).or_default() += 1;
        Some(Self(all.clone(), ip))
    }
}
impl Drop for Handshake {
    fn drop(&mut self) {
        let mut open = self.0.lock().unwrap();
        if let Some(n) = open.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                open.remove(&self.1);
            }
        }
    }
}
async fn stream_watch(
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    mut updates: mpsc::Receiver<Value>,
    watching: impl Future<Output = LinkResult<()>>,
    gate: Gate,
    key: String,
) {
    let frame = |result: LinkResult<Value>| match result {
        Ok(value) => serde_json::json!({"ok":true,"result":value}),
        Err(error) => crate::refusal::error_frame(&error),
    };
    // The watcher answers first, as a request would: refused, or watching.
    if let Err(error) = timeout(Duration::from_secs(30), watching)
        .await
        .unwrap_or_else(|_| Err("Desktop request timed out".into()))
    {
        let _ = timeout(
            Duration::from_secs(10),
            write_frame(&mut send, &frame(Err(error)), RESPONSE_LIMIT),
        )
        .await;
        return;
    }
    if write_message(
        &mut send,
        &serde_json::json!({"ok":true,"watching":true}),
        RESPONSE_LIMIT,
    )
    .await
    .is_err()
    {
        return;
    }
    // The phone closes its side to stop watching.
    let mut closed =
        Box::pin(
            async move { while recv.read_chunk(1024, true).await.is_ok_and(|c| c.is_some()) {} },
        );
    let mut heartbeat = tokio::time::interval(WATCH_HEARTBEAT);
    heartbeat.tick().await;
    loop {
        let value = tokio::select! {
            update = updates.recv() => match update {
                Some(value) => frame(Ok(value)),
                None => break,
            },
            _ = heartbeat.tick() => serde_json::json!({"ok":true,"heartbeat":true}),
            _ = &mut closed => return,
        };
        if !gate.admits(&key) {
            let _ = write_frame(
                &mut send,
                &frame(Err("Device revoked".into())),
                RESPONSE_LIMIT,
            )
            .await;
            return;
        }
        let written = timeout(
            Duration::from_secs(10),
            write_message(&mut send, &value, RESPONSE_LIMIT),
        )
        .await;
        if !matches!(written, Ok(Ok(()))) {
            return;
        }
    }
    let _ = send.finish();
}

async fn connect(
    identity: &Identity,
    pin: &str,
    addresses: &[Address],
) -> LinkResult<(quinn::Endpoint, quinn::Connection)> {
    if addresses.is_empty() || addresses.len() > 16 {
        return Err("Desktop has no usable addresses".into());
    }
    connect_with(tls::client(identity, pin)?, addresses).await
}
/// Passphrase pairing: no pin yet, the code proves the Box.
pub(crate) async fn connect_unpinned(
    identity: &Identity,
    addresses: &[Address],
) -> LinkResult<(quinn::Endpoint, quinn::Connection)> {
    if addresses.is_empty() || addresses.len() > 16 {
        return Err("Box has no usable address".into());
    }
    connect_with(tls::client_unpinned(identity)?, addresses).await
}
async fn connect_with(
    config: quinn::ClientConfig,
    addresses: &[Address],
) -> LinkResult<(quinn::Endpoint, quinn::Connection)> {
    let mut attempts = JoinSet::new();
    for address in addresses.iter().cloned() {
        let config = config.clone();
        attempts.spawn(async move {
            let resolved = tokio::net::lookup_host((address.host.as_str(), address.port))
                .await
                .map_err(|e| e.to_string())?;
            for remote in resolved.take(4) {
                let bind = if remote.is_ipv4() {
                    "0.0.0.0:0"
                } else {
                    "[::]:0"
                };
                let mut endpoint =
                    quinn::Endpoint::client(bind.parse().unwrap()).map_err(|e| e.to_string())?;
                endpoint.set_default_client_config(config.clone());
                let connecting = endpoint
                    .connect(remote, "ante.local")
                    .map_err(|e| e.to_string())?;
                if let Ok(Ok(connection)) = timeout(Duration::from_secs(4), connecting).await {
                    return Ok::<_, String>((endpoint, connection));
                }
            }
            Err("Address did not answer".into())
        });
    }
    let winner = timeout(Duration::from_secs(8), async {
        while let Some(result) = attempts.join_next().await {
            if let Ok(Ok(winner)) = result {
                return Some(winner);
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    attempts.abort_all();
    winner.ok_or_else(|| "Cannot reach your desktop. Check that Ante Desktop is running and its remote address is reachable.".into())
}

/// A connection to the desktop held open between requests, so the next one
/// skips the QUIC and TLS handshake.
struct Pooled {
    endpoint: quinn::Endpoint,
    connection: quinn::Connection,
    since: Instant,
}
/// Idle connections by desktop, identity and addresses, newest last. The
/// desktop answers one request at a time per connection, so a request takes
/// one for itself and gives it back after.
fn pool() -> &'static Mutex<HashMap<String, Vec<Pooled>>> {
    static POOL: OnceLock<Mutex<HashMap<String, Vec<Pooled>>>> = OnceLock::new();
    POOL.get_or_init(Default::default)
}
/// Idle connections kept per desktop: enough for a burst of reads in parallel.
const POOL_SIZE: usize = 4;
/// An idle connection older than this is let go rather than trusted, say
/// after the phone slept or changed networks.
const POOL_IDLE: Duration = Duration::from_secs(20);

fn pool_key(identity: &Identity, pin: &str, addresses: &[Address]) -> String {
    let addresses: Vec<String> = addresses
        .iter()
        .map(|address| format!("{}:{}", address.host, address.port))
        .collect();
    format!(
        "{}|{}|{}",
        pin.to_lowercase(),
        crate::fingerprint(identity.certificate.as_bytes()),
        addresses.join(",")
    )
}
fn take(key: &str) -> Option<(quinn::Endpoint, quinn::Connection)> {
    let mut pool = pool().lock().unwrap();
    let idle = pool.get_mut(key)?;
    while let Some(pooled) = idle.pop() {
        if pooled.connection.close_reason().is_none() && pooled.since.elapsed() < POOL_IDLE {
            return Some((pooled.endpoint, pooled.connection));
        }
        pooled.connection.close(0_u32.into(), b"Idle");
    }
    None
}
fn give(key: &str, endpoint: quinn::Endpoint, connection: quinn::Connection) {
    if connection.close_reason().is_some() {
        return;
    }
    let mut pool = pool().lock().unwrap();
    let idle = pool.entry(key.to_string()).or_default();
    idle.push(Pooled {
        endpoint,
        connection,
        since: Instant::now(),
    });
    if idle.len() > POOL_SIZE {
        idle.remove(0).connection.close(0_u32.into(), b"Idle");
    }
}

/// Why a request on a connection failed: the link itself, which a fresh
/// connection may not hit, or the desktop taking too long, which it would.
enum Failure {
    Link(String),
    Timeout,
}
impl From<Failure> for String {
    fn from(failure: Failure) -> Self {
        match failure {
            // Tagged as the link's own: never mistaken for a desktop answer (N1).
            Failure::Link(error) => crate::refusal::link_error(error),
            Failure::Timeout => crate::refusal::link_error("Desktop request timed out"),
        }
    }
}

/// Runs `run` on a pooled connection, or on a new one when none is idle or
/// the pooled one turns out to be gone; its request is sent again under the
/// same ID, which the desktop deduplicates. A connection that served its
/// request goes back to the pool.
async fn on_connection<T, F, Fut>(
    identity: &Identity,
    pin: &str,
    addresses: &[Address],
    run: F,
) -> LinkResult<T>
where
    F: Fn(quinn::Endpoint, quinn::Connection) -> Fut,
    Fut: Future<Output = Result<(T, bool), Failure>>,
{
    let key = pool_key(identity, pin, addresses);
    if let Some((endpoint, connection)) = take(&key) {
        match run(endpoint.clone(), connection.clone()).await {
            Ok((value, reusable)) => {
                if reusable {
                    give(&key, endpoint, connection);
                }
                return Ok(value);
            }
            Err(Failure::Link(_)) => connection.close(0_u32.into(), b"Stale"),
            Err(failure) => {
                connection.close(0_u32.into(), b"Timed out");
                return Err(failure.into());
            }
        }
    }
    let (endpoint, connection) = connect(identity, pin, addresses).await.map_err(crate::refusal::link_error)?;
    match run(endpoint.clone(), connection.clone()).await {
        Ok((value, reusable)) => {
            if reusable {
                give(&key, endpoint, connection);
            }
            Ok(value)
        }
        Err(failure) => {
            connection.close(0_u32.into(), b"Failed");
            Err(failure.into())
        }
    }
}

/// One request on an open connection, outside the pool.
pub(crate) async fn request(connection: &quinn::Connection, request: Value) -> LinkResult<Value> {
    let response = timeout(Duration::from_secs(35), async {
        let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
        write_frame(&mut send, &request, REQUEST_LIMIT).await?;
        read_frame(&mut recv, RESPONSE_LIMIT).await
    })
    .await
    .map_err(|_| crate::refusal::link_error("Timed out"))?
    .map_err(crate::refusal::link_error)?;
    answer(response)
}

fn answer(response: Value) -> LinkResult<Value> {
    if response["ok"] == true {
        Ok(response["result"].clone())
    } else {
        Err(crate::refusal::from_reply(&response))
    }
}

/// The server's wait for a request to arrive in full.
const REQUEST_UPLOAD: Duration = Duration::from_secs(120);
/// Limits for a device TLS admitted only because a passphrase code is open.
const UNPAIRED_CONNECTIONS: usize = 4;
const UNPAIRED_REQUESTS: usize = 4;
const UNPAIRED_LIMIT: usize = 4096;
const UNPAIRED_UPLOAD: Duration = Duration::from_secs(10);
const UNPAIRED_VISIT: Duration = Duration::from_secs(45);

/// The desktop's 30 seconds to answer, and the time to upload the request:
/// most are tiny, but one carrying attachments can be megabytes.
fn exchange_timeout(request: &Value) -> Duration {
    let size = serde_json::to_vec(request).map_or(0, |bytes| bytes.len()) as u64;
    Duration::from_secs(35) + Duration::from_secs(size / (256 * 1024)).min(REQUEST_UPLOAD)
}

pub async fn exchange(
    identity: &Identity,
    pin: &str,
    addresses: &[Address],
    request: Value,
) -> LinkResult<Value> {
    let response = on_connection(identity, pin, addresses, |_, connection| {
        let request = &request;
        async move {
            let response = timeout(exchange_timeout(request), async {
                let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
                write_frame(&mut send, request, REQUEST_LIMIT).await?;
                read_frame(&mut recv, RESPONSE_LIMIT).await
            })
            .await
            .map_err(|_| Failure::Timeout)?
            .map_err(Failure::Link)?;
            let reusable = request["method"] != "device.leave" || response["ok"] != true;
            Ok((response, reusable))
        }
    })
    .await?;
    answer(response)
}

/// A watch the phone holds open: updates arrive as the desktop sends them.
pub struct Watch {
    key: String,
    endpoint: quinn::Endpoint,
    connection: quinn::Connection,
    updates: tokio::sync::Mutex<mpsc::UnboundedReceiver<LinkResult<Value>>>,
    ready: Arc<Notify>,
    task: tokio::task::JoinHandle<()>,
    /// Set once the stream failed or the desktop ended it.
    ended: Arc<AtomicBool>,
}
impl Watch {
    /// Wait without consuming/projecting data, so the layout worker remains
    /// responsive to commands and drains a whole burst on its own thread.
    pub async fn ready(&self) {
        let notified = self.ready.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let updates = self.updates.lock().await;
        if !updates.is_empty() || updates.is_closed() {
            return;
        }
        drop(updates);
        notified.await;
    }
    /// The updates that arrived, waiting up to `wait` for the first. Empty when
    /// none came in time; an error once the watch has ended.
    pub async fn next(&self, wait: Duration) -> LinkResult<Vec<Value>> {
        let mut updates = self.updates.lock().await;
        let first = match timeout(wait, updates.recv()).await {
            Err(_) => return Ok(Vec::new()),
            Ok(None) => return Err("Desktop stopped watching".into()),
            Ok(Some(update)) => update?,
        };
        let mut values = vec![first];
        // A burst arrives as one batch, so the phone renders once for it.
        while let Ok(update) = updates.try_recv() {
            match update {
                Ok(value) => values.push(value),
                Err(error) if values.is_empty() => return Err(error),
                Err(_) => break,
            }
        }
        Ok(values)
    }
    /// Stops watching. Ending the stream tells the desktop; the connection
    /// itself goes back to the pool for the next request, unless the watch
    /// ended on a failure.
    pub async fn close(&self) {
        // Dropping the task's streams finishes ours and stops the desktop's.
        self.task.abort();
        self.ready.notify_waiters();
        if self.ended.load(Ordering::Relaxed) || self.connection.close_reason().is_some() {
            self.connection.close(0_u32.into(), b"Stopped watching");
            let _ = timeout(Duration::from_secs(2), self.endpoint.wait_idle()).await;
        } else {
            give(&self.key, self.endpoint.clone(), self.connection.clone());
        }
    }
}

/// Opens a watch: one request whose stream the desktop keeps writing to.
pub async fn watch(
    identity: &Identity,
    pin: &str,
    addresses: &[Address],
    mut request: Value,
) -> LinkResult<Watch> {
    request["watch"] = Value::Bool(true);
    let key = pool_key(identity, pin, addresses);
    // A refused watch leaves its connection as good as it was.
    let opened = on_connection(identity, pin, addresses, |endpoint, connection| {
        let request = &request;
        async move {
            let opened = timeout(Duration::from_secs(35), async {
                let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
                write_message(&mut send, request, REQUEST_LIMIT).await?;
                let answer = read_frame(&mut recv, RESPONSE_LIMIT).await?;
                Ok::<_, String>((send, recv, answer))
            })
            .await
            .map_err(|_| Failure::Timeout)?
            .map_err(Failure::Link)?;
            let (send, recv, answer) = opened;
            if answer["ok"] != true {
                return Ok((Err(crate::refusal::from_reply(&answer)), true));
            }
            // Held out of the pool while it watches.
            Ok((Ok((endpoint, connection, send, recv)), false))
        }
    })
    .await?;
    let (endpoint, connection, send, mut recv) = opened?;
    let (sender, updates) = mpsc::unbounded_channel();
    let ready = Arc::new(Notify::new());
    let incoming = ready.clone();
    let ended = Arc::new(AtomicBool::new(false));
    let ending = ended.clone();
    let task = tokio::spawn(async move {
        // Finishing our side tells the desktop to stop, so hold it open.
        let _send = send;
        loop {
            let frame = timeout(WATCH_HEARTBEAT * 3, read_frame(&mut recv, RESPONSE_LIMIT))
                .await
                .unwrap_or_else(|_| Err("Desktop stopped answering".into()));
            let update = match frame {
                Ok(frame) if frame["heartbeat"] == true => continue,
                Ok(frame) if frame["ok"] == true => Ok(frame["result"].clone()),
                Ok(frame) => Err(frame["error"]
                    .as_str()
                    .unwrap_or("Desktop request failed")
                    .to_string()),
                Err(error) => Err(error),
            };
            if update.is_err() {
                ending.store(true, Ordering::Relaxed);
                let _ = sender.send(update);
                incoming.notify_waiters();
                break;
            }
            if sender.send(update).is_err() {
                break;
            }
            incoming.notify_waiters();
        }
    });
    Ok(Watch {
        key,
        endpoint,
        connection,
        updates: tokio::sync::Mutex::new(updates),
        ready,
        task,
        ended,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    async fn no_watch(_: String, _: Value, _: WatchSink) -> LinkResult<()> {
        Err("Unsupported mobile operation".into())
    }

    #[test]
    fn one_address_cannot_hold_every_handshake() {
        let all = Handshakes::default();
        let (stranger, phone) = ("100.64.0.1".parse().unwrap(), "100.64.0.2".parse().unwrap());
        let held: Vec<_> = std::iter::from_fn(|| Handshake::start(&all, stranger)).collect();
        assert_eq!(held.len(), HANDSHAKES_PER_ADDRESS);
        assert!(Handshake::start(&all, phone).is_some());
        drop(held);
        assert!(all.lock().unwrap().is_empty());
        assert!(Handshake::start(&all, stranger).is_some());
    }

    /// Sends first packets and never answers, as a stalled or hostile peer would.
    #[tokio::test]
    async fn stalled_handshakes_leave_the_connection_slots_to_paired_phones() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        // Both loopback families, so the strangers and the phone differ in address.
        let server = server_endpoint(&desktop, gate.clone(), "[::]:0".parse().unwrap()).unwrap();
        let port = server.local_addr().unwrap().port();
        let task = tokio::spawn(serve(server.clone(), gate, |_, _| async { Ok(Value::Null) }, no_watch));
        let relay = tokio::net::UdpSocket::bind("[::1]:0").await.unwrap();
        let mut stalled = Vec::new();
        // A first flight is two packets, so this is well over CONNECTIONS peers.
        for _ in 0..CONNECTIONS * 3 {
            let stranger = Identity::generate().unwrap();
            let to = [Address { host: "::1".into(), port: relay.local_addr().unwrap().port() }];
            let pin = desktop.fingerprint().unwrap();
            let task = tokio::spawn(async move { connect(&stranger, &pin, &to).await.is_ok() });
            let mut packet = [0; 2048];
            let (n, _) = relay.recv_from(&mut packet).await.unwrap();
            task.abort();
            // A fresh socket each time; its replies go nowhere.
            let socket = tokio::net::UdpSocket::bind("[::1]:0").await.unwrap();
            socket.send_to(&packet[..n], ("::1", port)).await.unwrap();
            stalled.push(socket);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let address = [Address { host: "127.0.0.1".into(), port }];
        let answer = exchange(&phone, &desktop.fingerprint().unwrap(), &address, json!({"method":"workspace.list"})).await;
        assert_eq!(answer.unwrap(), Value::Null);
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn deeply_nested_frames_are_refused_without_ending_the_process() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let server = server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let address = [Address { host: "127.0.0.1".into(), port: server.local_addr().unwrap().port() }];
        let task = tokio::spawn(serve(server.clone(), gate, |_, _| async { Ok(Value::Null) }, no_watch));
        let pin = desktop.fingerprint().unwrap();
        for (open, close) in [("[", "]"), ("{\"a\":", "}")] {
            let (_client, connection) = connect(&phone, &pin, &address).await.unwrap();
            let (mut send, mut recv) = connection.open_bi().await.unwrap();
            let bytes = format!("{}1{}", open.repeat(200_000), close.repeat(200_000));
            send.write_u32(bytes.len() as u32).await.unwrap();
            send.write_all(bytes.as_bytes()).await.unwrap();
            send.finish().unwrap();
            assert_eq!(read_frame(&mut recv, RESPONSE_LIMIT).await.unwrap()["ok"], false);
        }
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn waiting_for_a_watch_sleeps_until_data_and_does_not_consume_it() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        let (sinks, mut opened) = mpsc::channel(1);
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move { Ok(request) },
            move |_, _, sink| {
                let sinks = sinks.clone();
                async move {
                    sinks.send(sink).await.unwrap();
                    Ok(())
                }
            },
        ));
        let watching = watch(
            &phone,
            &desktop.fingerprint().unwrap(),
            &[Address {
                host: "127.0.0.1".into(),
                port,
            }],
            json!({"method":"conversation.watch"}),
        )
        .await
        .unwrap();
        let sink = opened.recv().await.unwrap();
        let ready = watching.ready();
        tokio::pin!(ready);
        assert!(timeout(Duration::from_millis(10), &mut ready)
            .await
            .is_err());
        sink.send(json!({"text":"arrived"})).await.unwrap();
        timeout(Duration::from_secs(5), &mut ready).await.unwrap();
        timeout(Duration::from_secs(5), watching.ready())
            .await
            .unwrap();
        assert_eq!(
            watching.next(Duration::ZERO).await.unwrap(),
            vec![json!({"text":"arrived"})]
        );
        let ready = watching.ready();
        tokio::pin!(ready);
        assert!(timeout(Duration::from_millis(10), &mut ready)
            .await
            .is_err());
        watching.close().await;
        timeout(Duration::from_secs(5), &mut ready).await.unwrap();
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_watch_streams_updates_until_the_desktop_ends_it() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move { Ok(request) },
            |_, request: Value, sink: WatchSink| async move {
                if request["method"] != "conversation.watch" {
                    return Err("Unsupported mobile operation".into());
                }
                tokio::spawn(async move {
                    for n in 0..3 {
                        sink.send(json!({ "n": n })).await.unwrap();
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                });
                Ok(())
            },
        ));
        let address = [Address {
            host: "127.0.0.1".into(),
            port,
        }];
        let pin = desktop.fingerprint().unwrap();
        let refused = watch(&phone, &pin, &address, json!({"method":"other"})).await;
        assert_eq!(refused.err().unwrap(), "Unsupported mobile operation");

        let watching = watch(
            &phone,
            &pin,
            &address,
            json!({"method":"conversation.watch"}),
        )
        .await
        .unwrap();
        let mut seen = Vec::new();
        while seen.len() < 3 {
            seen.extend(watching.next(Duration::from_secs(5)).await.unwrap());
        }
        assert_eq!(seen, vec![json!({"n":0}), json!({"n":1}), json!({"n":2})]);
        // The watcher dropped its sink: the stream ends and says so.
        assert!(watching.next(Duration::from_secs(5)).await.is_err());
        watching.close().await;
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn one_device_cannot_use_up_every_connection() {
        let desktop = Identity::generate().unwrap();
        let greedy = Identity::generate().unwrap();
        let other = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(greedy.fingerprint().unwrap(), None);
        gate.allow(other.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let address = [Address {
            host: "127.0.0.1".into(),
            port: endpoint.local_addr().unwrap().port(),
        }];
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate.clone(),
            |_, request| async move { Ok(request) },
            |_, _, sink: WatchSink| async move {
                tokio::spawn(async move { sink.closed().await });
                Ok(())
            },
        ));
        let pin = desktop.fingerprint().unwrap();
        let mut held = Vec::new();
        for _ in 0..CONNECTIONS + 4 {
            held.push(watch(&greedy, &pin, &address, json!({})).await.unwrap());
        }
        assert!(gate.open_connections(&greedy.fingerprint().unwrap()) < CONNECTIONS / 2);
        let reached = watch(&other, &pin, &address, json!({})).await;
        assert!(reached.is_ok(), "another paired phone still connects");
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn closing_a_watch_on_the_phone_releases_the_desktop_sink() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let (released, mut was_released) = mpsc::channel::<()>(1);
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move { Ok(request) },
            move |_, _, sink: WatchSink| {
                let released = released.clone();
                async move {
                    tokio::spawn(async move {
                        sink.closed().await;
                        released.send(()).await.unwrap();
                    });
                    Ok(())
                }
            },
        ));
        let watching = watch(
            &phone,
            &desktop.fingerprint().unwrap(),
            &[Address {
                host: "127.0.0.1".into(),
                port: endpoint.local_addr().unwrap().port(),
            }],
            json!({}),
        )
        .await
        .unwrap();
        watching.close().await;
        timeout(Duration::from_secs(5), was_released.recv())
            .await
            .expect("desktop sink released");
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn direct_quic_round_trip_with_pinned_mutual_tls_over_ipv4_and_ipv6() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint = server_endpoint(&desktop, gate.clone(), "[::]:0".parse().unwrap()).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move { Ok(request) },
            no_watch,
        ));
        for host in ["127.0.0.1", "::1"] {
            let result = exchange(
                &phone,
                &desktop.fingerprint().unwrap(),
                &[Address {
                    host: host.into(),
                    port,
                }],
                json!({"method":"workspace.list"}),
            )
            .await
            .unwrap_or_else(|error| panic!("QUIC connection to {host} failed: {error}"));
            assert_eq!(result, json!({"method":"workspace.list"}));
        }
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_desktop_refusal_crosses_the_wire_as_a_code_and_a_link_failure_never_does() {
        use crate::refusal::{refusal, split_error};
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move {
                match request["n"].as_u64() {
                    Some(0) => Err(refusal("refused", "Project is no longer available")),
                    _ => Err("Outcome unknown: x".to_string()),
                }
            },
            no_watch,
        ));
        let pin = desktop.fingerprint().unwrap();
        let address = [Address { host: "127.0.0.1".into(), port }];
        let refused = exchange(&phone, &pin, &address, json!({"n":0})).await.unwrap_err();
        assert_eq!(split_error(&refused), (Some("desktop"), Some("refused"), "Project is no longer available"));
        let unknown = exchange(&phone, &pin, &address, json!({"n":1})).await.unwrap_err();
        assert_eq!(split_error(&unknown), (None, None, "Outcome unknown: x"));
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
        // Nothing listens now: the failure is the link's own.
        let lost = exchange(&phone, &pin, &address, json!({"n":0})).await.unwrap_err();
        let (origin, code, _) = split_error(&lost);
        assert_eq!((origin, code), (Some("link"), None), "{lost:?}");
    }

    #[tokio::test]
    async fn requests_and_a_closed_watch_share_one_pooled_connection() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            |_, request| async move { Ok(request) },
            |_, _, sink: WatchSink| async move {
                tokio::spawn(async move { sink.closed().await });
                Ok(())
            },
        ));
        let address = [Address {
            host: "127.0.0.1".into(),
            port: endpoint.local_addr().unwrap().port(),
        }];
        let pin = desktop.fingerprint().unwrap();
        for n in 0..3 {
            let result = exchange(&phone, &pin, &address, json!({ "n": n }))
                .await
                .unwrap();
            assert_eq!(result, json!({ "n": n }));
        }
        let watching = watch(&phone, &pin, &address, json!({})).await.unwrap();
        watching.close().await;
        assert_eq!(
            exchange(&phone, &pin, &address, json!("after"))
                .await
                .unwrap(),
            json!("after")
        );
        assert_eq!(endpoint.open_connections(), 1);
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn unpaired_and_wrongly_pinned_clients_never_reach_the_handler() {
        let desktop = Identity::generate().unwrap();
        let paired = Identity::generate().unwrap();
        let unpaired = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(paired.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let task = tokio::spawn(serve(
            endpoint.clone(),
            gate,
            move |_, _| {
                count.fetch_add(1, Ordering::SeqCst);
                async { Ok(Value::Null) }
            },
            no_watch,
        ));
        let address = [Address {
            host: "127.0.0.1".into(),
            port: endpoint.local_addr().unwrap().port(),
        }];
        assert!(exchange(
            &unpaired,
            &desktop.fingerprint().unwrap(),
            &address,
            json!({})
        )
        .await
        .is_err());
        assert!(exchange(
            &paired,
            &unpaired.fingerprint().unwrap(),
            &address,
            json!({})
        )
        .await
        .is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn an_open_code_gives_unpaired_devices_only_small_pairing_calls() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        gate.open_pairing(crate::now() + 60);
        let server = server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let task = tokio::spawn(serve(
            server.clone(),
            gate.clone(),
            move |_, request| {
                seen.lock().unwrap().push(request["params"]["msg"].as_str().map_or(0, str::len));
                async { Ok(Value::Null) }
            },
            no_watch,
        ));
        let address = [Address { host: "127.0.0.1".into(), port: server.local_addr().unwrap().port() }];
        let start = |msg: String| json!({"version":1,"id":"p","method":crate::pake::PAIR_START,"params":{"slot":1,"msg":msg}});
        let mut guests = Vec::new();
        for _ in 0..UNPAIRED_CONNECTIONS {
            guests.push(connect_unpinned(&Identity::generate().unwrap(), &address).await.unwrap());
        }
        let (_, guest) = &guests[0];
        // A pairing call passes; a large one and any other method do not reach the handler.
        assert!(request(guest, start("m".repeat(64))).await.is_ok());
        assert!(request(guest, start("m".repeat(UNPAIRED_LIMIT))).await.is_err());
        assert!(request(guest, json!({"version":1,"id":"l","method":"workspace.list","params":{}})).await.is_err());
        assert_eq!(*calls.lock().unwrap(), [64]);
        // One more stranger is turned away, while the paired phone still gets through,
        // large request included.
        let (_, extra) = connect_unpinned(&Identity::generate().unwrap(), &address).await.unwrap();
        assert!(request(&extra, start("m".repeat(64))).await.is_err());
        let big = json!({"version":1,"id":"b","method":"conversation.send","params":{"msg":"m".repeat(UNPAIRED_LIMIT * 4)}});
        assert!(exchange(&phone, &desktop.fingerprint().unwrap(), &address, big).await.is_ok());
        assert_eq!(*calls.lock().unwrap(), [64, UNPAIRED_LIMIT * 4]);
        // A stranger cannot keep asking on one connection either.
        let (_, guest) = &guests[1];
        for n in 0..UNPAIRED_REQUESTS + 1 {
            assert_eq!(request(guest, start("m".into())).await.is_ok(), n < UNPAIRED_REQUESTS, "request {n}");
        }
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn revocation_closes_the_idle_pairing_connection_after_finish() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.open_pairing(crate::now() + 60);
        let server = server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let enrol = gate.clone();
        let task = tokio::spawn(serve(server.clone(), gate.clone(), move |key, _| {
            enrol.allow(key, None);
            async { Ok(Value::Null) }
        }, no_watch));
        let address = Address { host: "127.0.0.1".into(), port: server.local_addr().unwrap().port() };
        let (_client, connection) = connect(&phone, &desktop.fingerprint().unwrap(), &[address]).await.unwrap();
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        let request = serde_json::json!({"method": crate::pake::PAIR_FINISH});
        write_frame(&mut send, &request, REQUEST_LIMIT).await.unwrap();
        assert_eq!(read_frame(&mut recv, RESPONSE_LIMIT).await.unwrap()["ok"], true);
        let key = phone.fingerprint().unwrap();
        assert_eq!(gate.remove(&key), 1);
        assert_eq!(gate.remove(&key), 0);
        assert!(matches!(timeout(Duration::from_secs(2), connection.closed()).await,
            Ok(quinn::ConnectionError::ApplicationClosed(_))));
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn leaving_acknowledges_only_the_requesting_connection_and_allows_repair() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        let key = phone.fingerprint().unwrap();
        gate.allow(key.clone(), None);
        let server = server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let address = [Address { host: "127.0.0.1".into(), port: server.local_addr().unwrap().port() }];
        let pin = desktop.fingerprint().unwrap();
        let revoke = gate.clone();
        let task = tokio::spawn(serve_with_source(
            server.clone(), gate.clone(),
            SourcePolicy::new(SourceRules { allow_loopback: true, ..SourceRules::default() }),
            move |peer, _, id, request| {
                if request["method"] == "device.leave" {
                    revoke.remove_except(&peer, Some(id));
                }
                async move { Ok(Value::Null) }
            },
            |_, _, _, _| async { Ok(()) },
        ));
        let (_client, other) = connect(&phone, &pin, &address).await.unwrap();
        let leave = json!({"method":"device.leave"});
        assert_eq!(exchange(&phone, &pin, &address, leave).await.unwrap(), Value::Null);
        assert!(!gate.admits(&key));
        timeout(Duration::from_secs(2), other.closed()).await.unwrap();
        gate.allow(key, None);
        exchange(&phone, &pin, &address, json!({"method":"workspace.list"})).await.unwrap();
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn revoking_a_device_closes_its_open_connection_at_once() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let other = Identity::generate().unwrap();
        let gate = Gate::default();
        let key = phone.fingerprint().unwrap();
        gate.allow(key.clone(), None);
        gate.allow(other.fingerprint().unwrap(), None);
        let server = server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let task = tokio::spawn(serve(server.clone(), gate.clone(), |_, _| async { Ok(Value::Null) }, no_watch));
        let dial = |identity: &Identity| {
            let mut client = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
            client.set_default_client_config(tls::client(identity, &desktop.fingerprint().unwrap()).unwrap());
            let connecting = client.connect(server.local_addr().unwrap(), "ante.local").unwrap();
            (client, connecting)
        };
        let (client, connecting) = dial(&phone);
        let connection = connecting.await.unwrap();
        let (client2, connecting2) = dial(&other);
        let bystander = connecting2.await.unwrap();
        // No stream is open on either: only an active close can end them.
        let deadline = Instant::now() + Duration::from_secs(2);
        while (gate.open_connections(&key) == 0) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(gate.open_connections(&key), 1);
        assert_eq!(gate.remove(&key), 1);
        let closed = timeout(Duration::from_secs(2), connection.closed()).await;
        match closed {
            Ok(quinn::ConnectionError::ApplicationClosed(close)) => assert_eq!(close.reason.as_ref(), b"Device revoked"),
            other => panic!("expected the revoked connection to be closed by the desktop, got {other:?}"),
        }
        assert!(bystander.close_reason().is_none(), "another device's connection stays open");
        assert_eq!(gate.open_connections(&key), 0);
        client.close(0_u32.into(), b"Test complete");
        client2.close(0_u32.into(), b"Test complete");
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn revocation_applies_to_an_existing_connection_and_large_frames_are_rejected() {
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        let key = phone.fingerprint().unwrap();
        gate.allow(key.clone(), None);
        let server =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let task = tokio::spawn(serve(
            server.clone(),
            gate.clone(),
            move |_, _| {
                count.fetch_add(1, Ordering::SeqCst);
                async { Ok(json!("accepted")) }
            },
            no_watch,
        ));
        let mut client = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        client.set_default_client_config(
            tls::client(&phone, &desktop.fingerprint().unwrap()).unwrap(),
        );
        let connection = client
            .connect(server.local_addr().unwrap(), "ante.local")
            .unwrap()
            .await
            .unwrap();
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        write_frame(&mut send, &json!({}), REQUEST_LIMIT)
            .await
            .unwrap();
        assert_eq!(
            read_frame(&mut recv, RESPONSE_LIMIT).await.unwrap()["ok"],
            true
        );
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        send.write_u32((REQUEST_LIMIT + 1) as u32).await.unwrap();
        send.finish().unwrap();
        assert_eq!(
            read_frame(&mut recv, RESPONSE_LIMIT).await.unwrap()["ok"],
            false
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        gate.remove(&key);
        let denied = timeout(Duration::from_secs(2), async {
            let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
            send.write_all(&[0, 0, 0, 2, b'{', b'}'])
                .await
                .map_err(|e| e.to_string())?;
            send.finish().map_err(|e| e.to_string())?;
            recv.read_to_end(1024).await.map_err(|e| e.to_string())
        })
        .await;
        assert!(!matches!(denied, Ok(Ok(_))));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        client.close(0_u32.into(), b"Test complete");
        server.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }

    fn ip(v: &str) -> IpAddr {
        v.parse().unwrap()
    }
    fn lan() -> SourceRules {
        SourceRules::default()
    }
    fn tailnet() -> SourceRules {
        SourceRules { scope: ListenScope::Tailscale, ..SourceRules::default() }
    }

    #[test]
    fn lan_mode_admits_private_cgnat_ula_and_link_local_sources_only() {
        for ok in [
            "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.20",
            "100.64.0.1", "100.127.255.255", "169.254.1.1", "fc00::1", "fd12:3456::1",
            "fdff::1", "fe80::1", "febf::1", "fd7a:115c:a1e0::1",
        ] {
            assert!(source_allowed(&lan(), ip(ok)), "{ok}");
        }
        for bad in [
            "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.0", "192.167.255.255",
            "192.169.0.0", "11.0.0.1", "9.255.255.255", "100.63.255.255", "100.128.0.0",
            "169.253.0.1", "169.255.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
            "2001:db8::1", "2606:4700::1111", "fb00::1", "fe00::1", "fec0::1", "ff02::1", "::",
            "fd7b::1",
        ] {
            let allowed = source_allowed(&lan(), ip(bad));
            // fd7b::/16 is ordinary ULA, so it is admitted in LAN mode.
            assert_eq!(allowed, bad == "fd7b::1", "{bad}");
        }
    }

    #[test]
    fn tailscale_mode_admits_only_the_tailnet() {
        for ok in ["100.64.0.1", "100.100.100.100", "100.127.0.1", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::9"] {
            assert!(source_allowed(&tailnet(), ip(ok)), "{ok}");
        }
        for bad in [
            "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.1.1", "fc00::1", "fe80::1",
            "fd7a:115c:a1e1::1", "fd7b::1", "8.8.8.8",
        ] {
            assert!(!source_allowed(&tailnet(), ip(bad)), "{bad}");
        }
    }

    #[test]
    fn loopback_is_admitted_only_when_allowed() {
        for v in ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"] {
            assert!(!source_allowed(&lan(), ip(v)), "{v}");
            assert!(!source_allowed(&tailnet(), ip(v)), "{v}");
            let open = SourceRules { allow_loopback: true, ..lan() };
            assert!(source_allowed(&open, ip(v)), "{v}");
            let open = SourceRules { allow_loopback: true, ..tailnet() };
            assert!(source_allowed(&open, ip(v)), "{v}");
        }
    }

    #[test]
    fn ipv4_mapped_sources_are_judged_as_ipv4() {
        assert!(source_allowed(&lan(), ip("::ffff:192.168.1.5")));
        assert!(source_allowed(&lan(), ip("::ffff:10.1.2.3")));
        assert!(source_allowed(&lan(), ip("::ffff:100.64.0.9")));
        assert!(!source_allowed(&lan(), ip("::ffff:8.8.8.8")));
        assert!(!source_allowed(&lan(), ip("::ffff:172.32.0.1")));
        assert!(source_allowed(&tailnet(), ip("::ffff:100.64.0.9")));
        assert!(!source_allowed(&tailnet(), ip("::ffff:192.168.1.5")));
        // IPv4-compatible and NAT64 forms are not unwrapped.
        assert!(!source_allowed(&lan(), ip("::192.168.1.5")));
        assert!(!source_allowed(&lan(), ip("64:ff9b::c0a8:105")));
    }

    #[test]
    fn the_remote_address_network_is_admitted_in_lan_mode_only() {
        // A public remote address admits only itself, never its /24 or /64.
        let rules = SourceRules { extra: vec![Network::around(ip("203.0.113.77"))], ..lan() };
        assert!(source_allowed(&rules, ip("203.0.113.77")));
        assert!(source_allowed(&rules, ip("::ffff:203.0.113.77")));
        assert!(!source_allowed(&rules, ip("203.0.113.1")));
        assert!(!source_allowed(&rules, ip("203.0.113.78")));
        let v6 = SourceRules { extra: vec![Network::around(ip("2001:db8:1:2::9"))], ..lan() };
        assert!(source_allowed(&v6, ip("2001:db8:1:2::9")));
        assert!(!source_allowed(&v6, ip("2001:db8:1:2:ffff::1")));
        // Private, CGNAT and ULA addresses keep the /24 or /64.
        assert_eq!(Network::around(ip("192.168.7.9")).prefix, 24);
        assert_eq!(Network::around(ip("100.100.1.1")).prefix, 24);
        assert_eq!(Network::around(ip("fd00::5")).prefix, 64);
        assert_eq!(Network::around(ip("8.8.8.8")).prefix, 32);
        assert_eq!(Network::around(ip("2001:db8::1")).prefix, 128);
        let tailscale_only = SourceRules { extra: rules.extra.clone(), ..tailnet() };
        assert!(!source_allowed(&tailscale_only, ip("203.0.113.1")));
    }

    #[test]
    fn a_source_policy_can_change_while_running() {
        let policy = SourcePolicy::new(lan());
        assert!(policy.admits(ip("192.168.0.2")));
        policy.set(tailnet(), &Gate::default());
        assert!(!policy.admits(ip("192.168.0.2")));
        assert!(policy.admits(ip("100.64.1.1")));
    }

    #[tokio::test]
    async fn a_refused_source_never_reaches_the_handshake_or_the_handler() {
        // A socket test from a public address is impossible without opening a
        // port, so loopback stands in for "a source the policy refuses": the
        // policy here denies loopback, exactly as it denies a public address.
        let desktop = Identity::generate().unwrap();
        let phone = Identity::generate().unwrap();
        let gate = Gate::default();
        gate.allow(phone.fingerprint().unwrap(), None);
        let endpoint =
            server_endpoint(&desktop, gate.clone(), "127.0.0.1:0".parse().unwrap()).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        let policy = SourcePolicy::new(lan());
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let task = tokio::spawn(serve_with_policy(
            endpoint.clone(),
            gate.clone(),
            policy.clone(),
            move |_, request| {
                counted.fetch_add(1, Ordering::SeqCst);
                async move { Ok(request) }
            },
            |_, _, sink| async move {
                tokio::spawn(async move { sink.closed().await });
                Ok(())
            },
        ));
        let address = [Address { host: "127.0.0.1".into(), port }];
        let pin = desktop.fingerprint().unwrap();
        let refused = timeout(
            Duration::from_secs(3),
            exchange(&phone, &pin, &address, json!("hello")),
        )
        .await;
        assert!(!matches!(refused, Ok(Ok(_))), "a refused source got an answer");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        // The same endpoint answers once the policy admits the source.
        policy.set(SourceRules { allow_loopback: true, ..lan() }, &gate);
        let answer = exchange(&phone, &pin, &address, json!("hello")).await.unwrap();
        assert_eq!(answer, json!("hello"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let watching = watch(&phone, &pin, &address, json!({})).await.unwrap();
        policy.set(tailnet(), &gate);
        timeout(Duration::from_secs(2), watching.connection.closed()).await.expect("live watch closed");
        assert!(watching.connection.open_bi().await.is_err());
        assert!(gate.admits(&phone.fingerprint().unwrap()), "pairing survives the mode change");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        watching.close().await;
        endpoint.close(0_u32.into(), b"Test complete");
        task.await.unwrap();
    }
}
