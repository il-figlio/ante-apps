//! Linux-only. Run from an owner-only state directory. See README for users.json.
#[cfg(not(target_os = "linux"))]
fn main() {
    panic!("The Ante Box pilot runs on Linux");
}

#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    pilot::run()
}

#[cfg(target_os = "linux")]
mod pilot {
    mod users;
    use ante_desktop_mobile_link as link;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use link::{Address, Gate, Identity, LinkResult, ListenScope, SourcePolicy, SourceRules};
    use serde_json::{json, Value};
    use std::{
        fs::{self, File, OpenOptions},
        io::{ErrorKind, Write},
        net::IpAddr,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
    };

    // All paths are relative to the locked, owner-only working directory. Never put
    // an invitation in stdout, argv, or service logs. Persist before acknowledging.
    fn save(path: &str, bytes: &[u8]) -> std::io::Result<()> {
        let tmp = format!("{path}.new");
        match fs::remove_file(&tmp) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => (),
        }
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(tmp, path)?;
        File::open(".")?.sync_all()
    }

    #[derive(Clone)]
    struct Host {
        path: PathBuf,
        uid: u32,
        binding: String,
    }

    struct State {
        gate: Gate,
        pin: String,
        address: Address,
        invite: Option<(String, u64)>,
        device: Option<String>,
        socket: Option<Host>,
        users: Option<users::Users>,
    }

    fn invitation(pin: &str, address: &Address, path: &str) -> LinkResult<(String, u64)> {
        let join = Identity::generate()?;
        let key = join.fingerprint()?;
        let expires = link::now() + 900;
        let payload = json!({"version":1,"name":"Ante Box","addresses":[address],"fingerprint":pin,"identity":join,"expires":expires});
        let code =
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).map_err(|_| "Invalid invitation")?);
        save(path, format!("ante-mobile://pair?i={code}").as_bytes())
            .map_err(|_| "Cannot save invitation")?;
        Ok((key, expires))
    }

    const ROOT: &str = "/srv/ante-box/playground";
    const PROJECT: &str = "ante-box-playground";

    // This dedicated, operator-owned checkout is read-only to the service. Publish
    // only its sample documents, never arbitrary paths supplied by a phone.
    fn samples(root: &Path) -> Vec<&'static str> {
        ["README.md", "checklist.md"]
            .into_iter()
            .filter(|name| {
                fs::symlink_metadata(root.join(name)).is_ok_and(|m| m.is_file() && m.len() <= 65536)
            })
            .collect()
    }

    fn project_read(root: &Path, method: &str, params: &Value) -> LinkResult<Value> {
        if params["projectId"] != PROJECT
            || !params["worktreePath"].is_null()
            || !root.join(".git").is_dir()
        {
            return Err("Unknown project or worktree".into());
        }
        match method {
            "sessions.list" => Ok(json!({"sessions":[], "hasMore":false})),
            "project.worktrees" => Ok(json!({"worktrees":[]})),
            "project.files" if params["path"] == "" => Ok(
                json!({"entries":samples(root).into_iter().map(|name| json!({"name":name,"isDir":false,"ignored":false})).collect::<Vec<_>>()}),
            ),
            "project.file" => {
                let name = params["path"].as_str().ok_or("Missing file name")?;
                if !samples(root).contains(&name) {
                    return Err("File not available".into());
                }
                let text = fs::read_to_string(root.join(name)).map_err(|_| "File not available")?;
                Ok(json!({"path":name,"text":text,"truncated":false}))
            }
            _ => Err("Unsupported by the read-only workspace pilot".into()),
        }
    }

    impl State {
        fn route(&self, peer: &str) -> LinkResult<Option<Host>> {
            if let Some(users) = &self.users {
                return users.route(peer).map(Some);
            }
            if self.device.as_deref() != Some(peer) {
                return Err("Device is not paired".into());
            }
            Ok(self.socket.clone())
        }

        fn call(&mut self, peer: &str, req: Value) -> LinkResult<Value> {
            if req["version"] != 1
                || req["id"]
                    .as_str()
                    .is_none_or(|s| s.is_empty() || s.len() > 256)
            {
                return Err("Invalid mobile request".into());
            }
            if let Some(method) = req["method"].as_str().filter(|m| link::pake::is_pairing_method(m)) {
                let users = self.users.as_mut().ok_or("Passphrase pairing needs users.json")?;
                let p = &req["params"];
                let slot = p["slot"]
                    .as_u64()
                    .filter(|s| (1..=99).contains(s))
                    .ok_or("Invalid pairing slot")? as u8;
                let result = if method == link::pake::PAIR_START {
                    let msg = p["msg"].as_str().ok_or("Missing pairing message")?;
                    users.pair_start(peer, slot, msg).map(|msg| json!({"msg":msg}))
                } else {
                    let mac = p["mac"].as_str().ok_or("Missing confirmation")?;
                    users.pair_finish(peer, slot, mac, &self.pin).map(|mac| {
                        self.gate.allow(peer.to_owned(), None);
                        json!({"deviceId":peer,"name":"Ante Box","fingerprint":self.pin,"addresses":[self.address],"mac":mac})
                    })
                };
                let until = users.pairing_until();
                self.gate.open_pairing(until);
                return result;
            }
            if req["method"] == "device.enroll" {
                if self.users.is_none()
                    && (!self
                        .invite
                        .as_ref()
                        .is_some_and(|(k, exp)| k == peer && *exp > link::now())
                        || self.device.is_some())
                {
                    return Err("Invitation expired or already used".into());
                }
                let p = &req["params"];
                let device = link::verify_proof(
                    p["certificate"].as_str().ok_or("Missing certificate")?,
                    peer,
                    p["proof"].as_str().ok_or("Missing device proof")?,
                )?;
                if device == peer {
                    return Err("Use a separate phone identity".into());
                }
                if let Some(users) = &mut self.users {
                    users.enroll(peer, &device)?;
                    // A previous self-leave kept its connection alive for the
                    // reply. Never carry that stream over to a new enrollment.
                    self.gate.remove(&device);
                } else {
                    save("device", device.as_bytes()).map_err(|_| "Cannot save phone")?;
                    self.invite = None;
                    self.device = Some(device.clone());
                    let _ = fs::remove_file("invite.url");
                }
                self.gate.forget(peer);
                self.gate.allow(device.clone(), None);
                return Ok(
                    json!({"deviceId":device,"name":"Ante Box","fingerprint":self.pin,"addresses":[self.address]}),
                );
            }
            if let Some(users) = &mut self.users {
                if req["method"] != "device.leave" {
                    return Err("Unsupported request".into());
                }
                users.leave(peer)?;
                self.gate.forget(peer);
                return Ok(Value::Null);
            }
            self.route(peer)?;
            match req["method"].as_str() {
                Some("workspace.list") => {
                    let projects = Path::new(ROOT).join(".git").is_dir().then(|| json!({"id":PROJECT,"name":"Ante Box Playground","path":ROOT,"machine":"Ante Box","branch":"main","color":"#da843a","additions":0,"deletions":0}));
                    Ok(
                        json!({"projects":projects.into_iter().collect::<Vec<_>>(),"antes":[],"sessions":[],"addresses":[self.address]}),
                    )
                }
                Some(
                    method @ ("sessions.list" | "project.files" | "project.file"
                    | "project.worktrees"),
                ) => project_read(Path::new(ROOT), method, &req["params"]),
                Some("device.leave") => {
                    fs::remove_file("device").map_err(|_| "Cannot revoke phone")?;
                    self.gate.forget(peer);
                    self.device = None;
                    File::open(".")
                        .and_then(|dir| dir.sync_all())
                        .map_err(|_| "Cannot confirm revocation")?;
                    Ok(Value::Null)
                }
                _ => Err("Unsupported by the pairing pilot".into()),
            }
        }
    }

    async fn host_call(
        path: &Path,
        uid: u32,
        binding: Option<&str>,
        peer: &str,
        req: &Value,
    ) -> LinkResult<Value> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let call = async {
            let mut stream = tokio::net::UnixStream::connect(path)
                .await
                .map_err(|_| "Host unavailable")?;
            // Authenticate the connection carrying the request, including each watch poll.
            if stream.peer_cred().map(|cred| cred.uid()).ok() != Some(uid) {
                return Err("Host account changed".into());
            }
            let bytes = serde_json::to_vec(&json!({"binding":binding,"peer":peer,"request":req}))
                .map_err(|_| "Invalid request")?;
            stream
                .write_all(&bytes)
                .await
                .map_err(|_| "Host write failed")?;
            stream.shutdown().await.map_err(|_| "Host write failed")?;
            let mut out = Vec::new();
            stream
                .take(link::RESPONSE_LIMIT as u64 + 1)
                .read_to_end(&mut out)
                .await
                .map_err(|_| "Host read failed")?;
            if out.len() > link::RESPONSE_LIMIT {
                return Err("Host response too large".into());
            }
            let v: Value = serde_json::from_slice(&out).map_err(|_| "Invalid Host response")?;
            if let Some(e) = v["error"].as_str() {
                return Err(match v["code"].as_str() {
                    Some("refused") => link::refusal::refusal("refused", e),
                    _ => e.to_owned(),
                });
            }
            v.get("result")
                .cloned()
                .ok_or_else(|| "Missing Host result".into())
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), call)
            .await
            .map_err(|_| "Host outcome unknown")?
    }

    #[tokio::main]
    pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let meta = fs::metadata(".")?;
        if meta.mode() & 0o077 != 0 || meta.uid() != fs::metadata("/proc/self")?.uid() {
            return Err(
                "Run from a dedicated directory owned by this service user with mode 0700".into(),
            );
        }
        let mut args = std::env::args().skip(1);
        let arg = args.next().ok_or("Expected a tailnet IP or revoke")?;
        if let Some(user) = args.next() {
            return users::command(&arg, &user, args.collect()).await;
        }
        let dir = File::open(".")?;
        dir.try_lock()?;
        let shared = Path::new("users.json").try_exists()?;
        if shared
            && (Path::new("device").try_exists()?
                || Path::new("workspace").try_exists()?
                || Path::new("host-uid").try_exists()?
                || Path::new("invite.url").try_exists()?
                || std::env::var_os("ANTE_BOX_HOST_SOCKET").is_some())
        {
            return Err("Use a separate state directory for multiple users".into());
        }
        if !shared && Path::new("accounts.json").try_exists()? {
            return Err("Missing users.json".into());
        }
        if arg == "revoke" {
            if shared {
                return Err("Specify a user and device".into());
            }
            for file in ["device", "invite.url"] {
                match fs::remove_file(file) {
                    Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                    _ => (),
                }
            }
            dir.sync_all()?;
            return Ok(());
        }
        let ip: IpAddr = arg.parse()?;
        let policy = SourceRules {
            scope: ListenScope::Tailscale,
            allow_loopback: ip.is_loopback(),
            extra: vec![],
        };
        if !link::source_allowed(&policy, ip) {
            return Err("Expected a local tailnet IP or loopback".into());
        }
        let identity: Identity = match fs::read("host.json") {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e)
                if e.kind() == ErrorKind::NotFound
                    && !Path::new("device").try_exists()?
                    && !Path::new("accounts.json").try_exists()? =>
            {
                let id = Identity::generate()?;
                save("host.json", &serde_json::to_vec(&id)?)?;
                id
            }
            Err(e) => return Err(e.into()),
        };
        let device = match fs::read_to_string("device") {
            Ok(s) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) => Some(s),
            Ok(_) => return Err("Invalid device record".into()),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let gate = Gate::default();
        let pin = identity.fingerprint()?;
        // Bind before issuing any invitation. A replaced database or changed project
        // needs a fresh pairing, even if the Unix socket path stays the same.
        let socket = match std::env::var_os("ANTE_BOX_HOST_SOCKET") {
            Some(path) => {
                let path = std::path::PathBuf::from(path);
                if !path.is_absolute() {
                    return Err("Expected absolute Host socket".into());
                }
                let uid = fs::metadata(&path)?.uid();
                // Pin the Host account like users.rs does, so a Host restarted under
                // another account with the same binding is refused. A pairing made
                // before this file existed adopts the current account once.
                let pinned = match fs::read_to_string("host-uid") {
                    Ok(saved) if saved.parse() == Ok(uid) => true,
                    Err(e) if e.kind() == ErrorKind::NotFound => false,
                    _ => return Err("Host account changed".into()),
                };
                let result = host_call(&path, uid, None, "", &Value::Null).await?;
                let binding = result
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("Missing Host binding")?
                    .to_owned();
                match fs::read_to_string("workspace") {
                    Ok(saved) if saved == binding => (),
                    Err(e) if e.kind() == ErrorKind::NotFound && device.is_none() => {
                        save("workspace", binding.as_bytes())?
                    }
                    _ => return Err("Box workspace changed; use a fresh pairing directory".into()),
                }
                if !pinned {
                    save("host-uid", uid.to_string().as_bytes())?;
                }
                Some(Host { path, uid, binding })
            }
            None if Path::new("workspace").try_exists()? => {
                return Err("Missing Box Host socket".into())
            }
            None => None,
        };
        let endpoint = link::server_endpoint(&identity, gate.clone(), (ip, link::PORT).into())?;
        let address = Address {
            host: ip.to_string(),
            port: link::PORT,
        };
        let users = if shared {
            Some(users::Users::load(&gate).await?)
        } else {
            None
        };
        let invite = if shared {
            None
        } else if let Some(key) = device.as_ref() {
            gate.allow(key.clone(), None);
            None
        } else {
            let (key, expires) = invitation(&pin, &address, "invite.url")?;
            gate.allow(key.clone(), Some(expires));
            Some((key, expires))
        };
        let state = Arc::new(Mutex::new(State {
            gate: gate.clone(),
            pin,
            address,
            invite,
            device,
            socket,
            users,
        }));
        if shared {
            users::listen(state.clone())?;
        }
        let watch_state = state.clone();
        link::serve_with_policy(
            endpoint,
            gate,
            SourcePolicy::new(policy),
            move |peer, req| {
                let state = state.clone();
                async move {
                    let (host, address) = {
                        let mut s = state.lock().map_err(|_| "Pairing unavailable")?;
                        if matches!(
                            req["method"].as_str(),
                            Some("device.enroll" | "device.leave" | "device.pair.start" | "device.pair.finish")
                        ) {
                            return s.call(&peer, req);
                        }
                        let Some(host) = s.route(&peer)? else {
                            return s.call(&peer, req);
                        };
                        (host, s.address.clone())
                    };
                    let mut result =
                        host_call(&host.path, host.uid, Some(&host.binding), &peer, &req).await?;
                    if req["method"] == "workspace.list" {
                        result["addresses"] = json!([address]);
                    }
                    Ok(result)
                }
            },
            move |peer, req, sink| {
                let state = watch_state.clone();
                async move {
                    if req["method"] != "conversation.watch" {
                        return Err("Watch refused".into());
                    }
                    let host = state
                        .lock()
                        .map_err(|_| "Pairing unavailable")?
                        .route(&peer)?
                        .ok_or("Watch unavailable")?;
                    let first =
                        host_call(&host.path, host.uid, Some(&host.binding), &peer, &req).await?;
                    tokio::spawn(async move {
                        let mut frame = first;
                        let mut previous = Value::Null;
                        let mut seq = 0u64;
                        let boot = frame["bootId"].clone();
                        loop {
                            if frame["bootId"] != boot
                                || !state.lock().is_ok_and(|s| s.gate.admits(&peer))
                            {
                                break;
                            }
                            if frame["revision"] != previous {
                                previous = frame["revision"].clone();
                                seq += 1;
                                frame["host"] = json!({"bootId":boot,"seq":seq,"snapshot":seq==1});
                                if sink.send(frame).await.is_err() {
                                    break;
                                }
                            }
                            tokio::select! {
                                _ = sink.closed() => break,
                                _ = tokio::time::sleep(std::time::Duration::from_millis(400)) => {}
                            }
                            match host_call(&host.path, host.uid, Some(&host.binding), &peer, &req)
                                .await
                            {
                                Ok(next) => frame = next,
                                Err(_) => break,
                            }
                        }
                    });
                    Ok(())
                }
            },
        )
        .await;
        Ok(())
    }
}
