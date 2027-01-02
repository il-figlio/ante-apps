use super::{host_call, invitation, save, Host, State};
use ante_desktop_mobile_link::{fingerprint_phrase, now, pake, Gate, LinkResult};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::ErrorKind,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
};

#[derive(Clone, Deserialize, Serialize)]
struct Account {
    uid: u32,
    binding: String,
    root: PathBuf,
    devices: BTreeSet<String>,
}

pub(super) struct Users {
    sockets: BTreeMap<String, PathBuf>,
    accounts: BTreeMap<String, Account>,
    // Invites are intentionally invalid after a restart.
    invitations: BTreeMap<String, (String, u64)>,
    // Passphrase slots live only in memory, so a restart cancels them too.
    slots: BTreeMap<u8, Slot>,
}

struct Slot {
    user: String,
    code: String,
    expires: u64,
    // The one attempt: the phone's key, the shared key and when it started.
    attempt: Option<(String, Vec<u8>, u64)>,
}

impl Users {
    pub(super) async fn load(gate: &Gate) -> Result<Self, Box<dyn std::error::Error>> {
        let sockets: BTreeMap<String, PathBuf> = serde_json::from_slice(&fs::read("users.json")?)?;
        let mut accounts: BTreeMap<String, Account> = match fs::read("accounts.json") {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        if sockets.is_empty() || accounts.keys().any(|user| !sockets.contains_key(user)) {
            return Err("Missing user Host".into());
        }
        let mut environments = BTreeSet::new();
        let mut roots: Vec<PathBuf> = Vec::new();
        let listener = fs::metadata("/proc/self")?.uid();
        let mut uids = BTreeSet::new();
        for (user, socket) in &sockets {
            if user.is_empty()
                || user.len() > 64
                || !user
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                || !socket.is_absolute()
            {
                return Err("Invalid user or Host socket".into());
            }
            // Separate accounts keep each user's Host, agent and limits apart. A Host
            // under the listener's account could read every pairing record.
            let uid = fs::symlink_metadata(socket)?.uid();
            if uid == 0 || uid == listener || !uids.insert(uid) {
                return Err("Each user needs a separate Host account".into());
            }
            if accounts.get(user).is_some_and(|a| a.uid != uid) {
                return Err("Host account changed".into());
            }
            let info = host_call(socket, uid, None, "", &json!({"method":"box.binding"})).await?;
            let binding = info["binding"].as_str().ok_or("Missing Host binding")?;
            let (env, project) = binding.split_once(':').ok_or("Invalid Host binding")?;
            let root = PathBuf::from(info["root"].as_str().ok_or("Missing project root")?);
            if env.is_empty()
                || project.is_empty()
                || !environments.insert(env.to_owned())
                || !root.is_absolute()
                || roots
                    .iter()
                    .any(|r| r.starts_with(&root) || root.starts_with(r))
            {
                return Err("Each user needs a separate Host and non-overlapping workspace".into());
            }
            let account = accounts.entry(user.clone()).or_insert_with(|| Account {
                uid,
                binding: binding.to_owned(),
                root: root.clone(),
                devices: BTreeSet::new(),
            });
            if account.binding != binding || account.root != root {
                return Err("User workspace changed".into());
            }
            roots.push(root);
            for key in &account.devices {
                if key.len() != 64
                    || !key.bytes().all(|b| b.is_ascii_hexdigit())
                    || gate.admits(key)
                {
                    return Err("Invalid or duplicate device".into());
                }
                gate.allow(key.clone(), None);
            }
            match fs::remove_file(format!("invite-{user}.url")) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                _ => (),
            }
        }
        save("accounts.json", &serde_json::to_vec(&accounts)?)?;
        Ok(Self {
            sockets,
            accounts,
            invitations: BTreeMap::new(),
            slots: BTreeMap::new(),
        })
    }

    fn owner(&self, peer: &str) -> Option<&str> {
        self.accounts
            .iter()
            .find(|(_, account)| account.devices.contains(peer))
            .map(|(user, _)| user.as_str())
    }

    pub(super) fn route(&self, peer: &str) -> LinkResult<Host> {
        let user = self.owner(peer).ok_or("Device is not paired")?;
        Ok(Host {
            path: self.sockets[user].clone(),
            uid: self.accounts[user].uid,
            binding: self.accounts[user].binding.clone(),
        })
    }

    fn update(&mut self, user: &str, peer: &str, add: bool) -> LinkResult<()> {
        let mut next = self.accounts.clone();
        let devices = &mut next.get_mut(user).ok_or("Unknown user")?.devices;
        if add {
            devices.insert(peer.to_owned());
        } else if !devices.remove(peer) {
            return Err("No such device for this user".into());
        }
        let bytes = serde_json::to_vec(&next).map_err(|_| "Invalid accounts")?;
        save("accounts.json", &bytes).map_err(|_| "Cannot save devices")?;
        self.accounts = next;
        Ok(())
    }

    pub(super) fn enroll(&mut self, peer: &str, device: &str) -> LinkResult<()> {
        let user = self
            .invitations
            .iter()
            .find(|(_, (key, expires))| key == peer && *expires > now())
            .map(|(user, _)| user.clone())
            .ok_or("Invitation expired or already used")?;
        if self.owner(device).is_some() || self.invitations.values().any(|(key, _)| key == device) {
            return Err("Use a new device identity".into());
        }
        self.update(&user, device, true)?;
        self.invitations.remove(&user);
        let _ = fs::remove_file(format!("invite-{user}.url"));
        Ok(())
    }

    /// Until when TLS must admit unknown devices for pairing (0: no open slot).
    pub(super) fn pairing_until(&mut self) -> u64 {
        let t = now();
        self.slots.retain(|_, s| s.expires > t);
        self.slots.values().map(|s| s.expires).max().unwrap_or(0)
    }

    fn open_slot(&mut self, user: &str, words: usize) -> LinkResult<(u8, String)> {
        self.pairing_until();
        self.slots.retain(|_, s| s.user != user);
        let slot = pake::random_slot(|n| self.slots.contains_key(&n)).ok_or("Too many open codes")?;
        let code = pake::new_code(slot, words)?;
        let expires = now() + pake::SLOT_SECONDS;
        self.slots.insert(slot, Slot { user: user.into(), code: code.clone(), expires, attempt: None });
        Ok((slot, code))
    }

    /// The Box's SPAKE2 reply. A second start or a bad message burns the slot.
    pub(super) fn pair_start(&mut self, peer: &str, slot: u8, msg: &str) -> LinkResult<String> {
        self.pairing_until();
        let entry = self.slots.get_mut(&slot).ok_or("Code expired or already used")?;
        if entry.attempt.is_some() || self.accounts.values().any(|a| a.devices.contains(peer)) {
            self.slots.remove(&slot);
            return Err("Code expired or already used".into());
        }
        match pake::box_start(&entry.code, msg) {
            Ok((reply, key)) => {
                entry.attempt = Some((peer.to_owned(), key, now()));
                Ok(reply)
            }
            Err(e) => {
                self.slots.remove(&slot);
                Err(e)
            }
        }
    }

    /// Checks the phone's confirmation and enrolls it. The slot is gone either way.
    pub(super) fn pair_finish(
        &mut self,
        peer: &str,
        slot: u8,
        mac: &str,
        pin: &str,
    ) -> LinkResult<String> {
        let entry = self.slots.remove(&slot).ok_or("Code expired or already used")?;
        let Some((started_by, key, started)) = entry.attempt else {
            return Err("Code expired or already used".into());
        };
        if started_by != peer
            || entry.expires <= now()
            || now() > started + pake::ATTEMPT_SECONDS
            || !pake::verify(&key, "client", slot, pin, peer, mac)
        {
            return Err("Wrong code. Ask the Box for a new one.".into());
        }
        if self.owner(peer).is_some() {
            return Err("Use a new device identity".into());
        }
        self.update(&entry.user, peer, true)?;
        Ok(pake::confirm(&key, "server", slot, pin, peer))
    }

    pub(super) fn leave(&mut self, peer: &str) -> LinkResult<()> {
        let user = self.owner(peer).ok_or("Device is not paired")?.to_owned();
        self.update(&user, peer, false)
    }
}

// This socket lives inside the service owner's 0700 directory. No operator
// command is reachable via the phone protocol, even from an enrolled phone.
fn admin(state: &mut State, args: &[&str]) -> LinkResult<String> {
    let users = state.users.as_mut().ok_or("No users configured")?;
    let user = *args.get(1).ok_or("Missing user")?;
    let account = users.accounts.get(user).ok_or("Unknown user")?;
    match args {
        ["devices", _] => {
            return Ok(account
                .devices
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join("\n"))
        }
        ["words", _] => return fingerprint_phrase(&state.pin),
        ["invite", _] => {
            let (key, expires) =
                invitation(&state.pin, &state.address, &format!("invite-{user}.url"))?;
            if let Some((old, _)) = users
                .invitations
                .insert(user.to_owned(), (key.clone(), expires))
            {
                state.gate.remove(&old);
            }
            state.gate.allow(key, Some(expires));
        }
        ["pair", _] | ["pair", _, "--words", _] => {
            let words = match args.get(3) {
                Some(n) => n.parse().map_err(|_| "Use 3 to 6 words")?,
                None => pake::DEFAULT_WORDS,
            };
            let (_, code) = users.open_slot(user, words)?;
            state.gate.open_pairing(users.pairing_until());
            let host = &state.address.host;
            // Goes back over the owner-only admin socket to the operator's terminal only.
            // No link: Ante Mobile takes a Box code typed or scanned inside the app, and
            // refuses box links pasted or opened from outside it.
            // The words prove which Box answered: the phone shows the same four after pairing.
            return Ok(format!("{host}  {code}\nSecurity words: {}", fingerprint_phrase(&state.pin)?));
        }
        ["revoke", _, device] => {
            users.update(user, device, false)?;
            state.gate.remove(device);
        }
        _ => return Err("Expected devices USER, words USER, invite USER, pair USER [--words N] or revoke USER DEVICE".into()),
    }
    Ok(String::new())
}

pub(super) fn listen(state: Arc<Mutex<State>>) -> std::io::Result<()> {
    if fs::symlink_metadata("admin.sock").is_ok_and(|m| m.file_type().is_socket()) {
        fs::remove_file("admin.sock")?;
    }
    let uid = fs::metadata(".")?.uid();
    let listener = UnixListener::bind("admin.sock")?;
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            if !stream.peer_cred().is_ok_and(|p| p.uid() == uid) {
                continue;
            }
            let state = state.clone();
            tokio::spawn(async move {
                let mut line = String::new();
                if (&mut stream)
                    .take(257)
                    .read_to_string(&mut line)
                    .await
                    .is_err()
                    || line.len() > 256
                {
                    return;
                }
                let args: Vec<_> = line.split_whitespace().collect();
                let result = state
                    .lock()
                    .map_err(|_| "Pairing unavailable".to_string())
                    .and_then(|mut s| admin(&mut s, &args));
                if let Ok(bytes) = serde_json::to_vec(&result) {
                    let _ = stream.write_all(&bytes).await;
                }
            });
        }
    });
    Ok(())
}

pub(super) async fn command(
    op: &str,
    user: &str,
    extra: Vec<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut stream = UnixStream::connect("admin.sock").await?;
    stream
        .write_all(format!("{op} {user} {}", extra.join(" ")).as_bytes())
        .await?;
    stream.shutdown().await?;
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).await?;
    let output = serde_json::from_slice::<LinkResult<String>>(&bytes)??;
    if !output.is_empty() {
        println!("{output}");
    }
    Ok(())
}
