//! Direct, mutually authenticated QUIC used by desktop and the Expo native module.
mod ffi;
pub mod pake;
pub mod refusal;
mod tls;
mod transcript;
mod transport;
mod words;

use base64::{engine::general_purpose::STANDARD, Engine};
use p256::ecdsa::{
    signature::{Signer, Verifier},
    Signature, SigningKey, VerifyingKey,
};
use p256::pkcs8::DecodePrivateKey;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, RwLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub use transport::{
    canonical, exchange, read_frame, serve, serve_with_policy, serve_with_source, server_endpoint, source_allowed, watch,
    write_frame, ListenScope, Network, SourcePolicy, SourceRules, Watch, WatchSink,
};
pub use pake::pair_with_passphrase;
pub type LinkResult<T> = Result<T, String>;
pub const VERSION: u32 = 1;
pub const PORT: u16 = 38416;
pub const ALPN: &[u8] = b"ante-mobile/1";
/// Room for a message's attachments: the phone caps them at 24 MiB of base64.
pub const REQUEST_LIMIT: usize = 32 * 1024 * 1024;
pub const RESPONSE_LIMIT: usize = 8 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub certificate: String,
    pub private_key: String,
}
impl Identity {
    pub fn generate() -> LinkResult<Self> {
        let key = rcgen::KeyPair::generate().map_err(|e| e.to_string())?;
        let cert = rcgen::CertificateParams::new(vec!["ante.local".into()])
            .map_err(|e| e.to_string())?
            .self_signed(&key)
            .map_err(|e| e.to_string())?;
        Ok(Self {
            certificate: STANDARD.encode(cert.der()),
            private_key: STANDARD.encode(key.serialize_der()),
        })
    }
    pub fn certificate_der(&self) -> LinkResult<Vec<u8>> {
        decode(&self.certificate)
    }
    pub fn key_der(&self) -> LinkResult<Vec<u8>> {
        decode(&self.private_key)
    }
    pub fn fingerprint(&self) -> LinkResult<String> {
        Ok(fingerprint(&self.certificate_der()?))
    }
    pub fn proof(&self, invitation: &str) -> LinkResult<String> {
        let key =
            SigningKey::from_pkcs8_der(&self.key_der()?).map_err(|_| "Invalid device identity")?;
        let signature: Signature = key.sign(&proof_message(invitation));
        Ok(STANDARD.encode(signature.to_bytes()))
    }
}
fn proof_message(invitation: &str) -> Vec<u8> {
    format!("ante-mobile-enroll/v1:{invitation}").into_bytes()
}
pub fn verify_proof(certificate: &str, invitation: &str, proof: &str) -> LinkResult<String> {
    let der = decode(certificate)?;
    let (rest, cert) =
        x509_parser::parse_x509_certificate(&der).map_err(|_| "Invalid device certificate")?;
    if !rest.is_empty() {
        return Err("Invalid device certificate".into());
    }
    let key = VerifyingKey::from_sec1_bytes(&cert.public_key().subject_public_key.data)
        .map_err(|_| "Invalid device key")?;
    let signature = Signature::from_slice(&decode(proof)?).map_err(|_| "Invalid device proof")?;
    key.verify(&proof_message(invitation), &signature)
        .map_err(|_| "Device could not prove its identity")?;
    Ok(fingerprint(&der))
}
pub fn decode(value: &str) -> LinkResult<Vec<u8>> {
    if value.len() > 16_384 {
        return Err("Identity is too large".into());
    }
    STANDARD
        .decode(value)
        .map_err(|_| "Invalid identity encoding".into())
}
pub fn fingerprint(certificate: &[u8]) -> String {
    Sha256::digest(certificate)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// The four words a phone shows for the desktop's certificate (the phone's `fingerprintPhrase`):
/// one for each of the first four bytes of its fingerprint.
pub fn phrase(certificate: &[u8]) -> String {
    words_for(&Sha256::digest(certificate))
}
/// `phrase`, for a host that kept only the certificate's hex fingerprint.
pub fn fingerprint_phrase(fingerprint: &str) -> LinkResult<String> {
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid fingerprint".into());
    }
    let digest: Vec<u8> = (0..4)
        .filter_map(|i| u8::from_str_radix(&fingerprint[i * 2..i * 2 + 2], 16).ok())
        .collect();
    Ok(words_for(&digest))
}
fn words_for(digest: &[u8]) -> String {
    let words: Vec<_> = digest.iter().take(4).map(|b| words::WORDS[usize::from(*b)]).collect();
    words.join(" ")
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Address {
    pub host: String,
    pub port: u16,
}
impl Address {
    pub fn parse(value: &str) -> LinkResult<Self> {
        let url = url_parts(value)?;
        Ok(url)
    }
}
fn url_parts(value: &str) -> LinkResult<Address> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 253
        || value
            .chars()
            .any(|c| c.is_whitespace() || "/?#@".contains(c))
    {
        return Err("Enter a hostname or IP address with an optional port".into());
    }
    let (host, port) = if let Some(value) = value.strip_prefix('[') {
        let (host, tail) = value.split_once(']').ok_or("Invalid IPv6 address")?;
        host.parse::<std::net::Ipv6Addr>()
            .map_err(|_| "Invalid IPv6 address")?;
        (
            host,
            if tail.is_empty() {
                PORT
            } else {
                tail.strip_prefix(':')
                    .ok_or("Invalid port")?
                    .parse()
                    .map_err(|_| "Invalid port")?
            },
        )
    } else if value.matches(':').count() == 1 {
        let (host, port) = value.split_once(':').unwrap();
        (host, port.parse().map_err(|_| "Invalid port")?)
    } else {
        (value, PORT)
    };
    if host.is_empty()
        || port == 0
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-:_".contains(c))
    {
        return Err("Invalid address".into());
    }
    Ok(Address {
        host: host.into(),
        port,
    })
}

/// TLS admits only paired identities and unexpired invitation identities.
///
/// The gate also knows the live connections of each key, so revoking a key closes the
/// connections it already has open at once (and not only when its next stream arrives).
#[derive(Clone, Default, Debug)]
pub struct Gate(
    pub Arc<RwLock<HashMap<String, Option<u64>>>>,
    Arc<Mutex<HashMap<String, Vec<quinn::Connection>>>>,
    Arc<AtomicU64>,
);
/// Live connections one device may hold, of the `transport::CONNECTIONS` all devices share.
const DEVICE_CONNECTIONS: usize = 12;

impl Gate {
    /// While a passphrase slot is open (until `until`, Unix seconds), TLS also admits
    /// unknown devices, which may then call only the pairing methods. 0 closes it.
    pub fn open_pairing(&self, until: u64) {
        self.2.store(until, Ordering::SeqCst);
    }
    pub fn pairing_open(&self) -> bool {
        self.2.load(Ordering::SeqCst) > now()
    }
    pub fn allow(&self, key: String, expires: Option<u64>) {
        self.0.write().unwrap().insert(key, expires);
    }
    /// Revokes `key` and closes every connection it has open ("Device revoked"). Returns how
    /// many were closed.
    pub fn remove(&self, key: &str) -> usize {
        self.remove_except(key, None)
    }
    /// On self-disconnect only the requesting connection may finish its reply.
    /// The transport closes it without accepting another request.
    pub fn remove_except(&self, key: &str, replying: Option<usize>) -> usize {
        self.0.write().unwrap().remove(key);
        let open = self.1.lock().unwrap().remove(key).unwrap_or_default();
        let mut closed = 0;
        for connection in open {
            if Some(connection.stable_id()) != replying && connection.close_reason().is_none() {
                connection.close(1_u32.into(), b"Device revoked");
                closed += 1;
            }
        }
        closed
    }
    /// Stops admitting `key` without closing a connection it already has open: for the
    /// invitation key that is replaced by the real device key while its enrolment reply is
    /// still being written.
    pub fn forget(&self, key: &str) {
        self.0.write().unwrap().remove(key);
    }
    pub fn admits(&self, key: &str) -> bool {
        self.0
            .read()
            .unwrap()
            .get(key)
            .is_some_and(|expires| expires.is_none_or(|expires| expires > now()))
    }
    /// Remembers a live connection of `key` so `remove` can close it. A connection of a key the
    /// gate no longer admits is closed on the spot (revoked between the handshake and here).
    pub fn track(&self, key: &str, connection: &quinn::Connection) {
        // Serialize admission and registration with the live-list drain in remove.
        let mut live = self.1.lock().unwrap();
        if !self.admits(key) {
            connection.close(1_u32.into(), b"Device revoked");
            return;
        }
        let list = live.entry(key.to_string()).or_default();
        list.retain(|c| c.close_reason().is_none());
        // One device must not use up the connections every device shares. Its
        // oldest goes: after a network change that is the one it left behind.
        while list.len() >= DEVICE_CONNECTIONS {
            list.remove(0).close(3_u32.into(), b"Too many connections");
        }
        list.push(connection.clone());
    }
    // Even a closed Quinn connection retains its endpoint's UDP socket.
    fn untrack(&self, key: &str, connection: &quinn::Connection) {
        let mut live = self.1.lock().unwrap();
        if let Some(list) = live.get_mut(key) {
            list.retain(|c| c.stable_id() != connection.stable_id());
            if list.is_empty() {
                live.remove(key);
            }
        }
    }
    /// How many live connections are tracked for `key`.
    pub fn open_connections(&self, key: &str) -> usize {
        self.1
            .lock()
            .unwrap()
            .get(key)
            .map_or(0, |list| list.iter().filter(|c| c.close_reason().is_none()).count())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// The phone's own word list, read from its source, and the phrase both sides must show.
    #[test]
    fn the_phrase_is_the_phones() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../apps/ante-mobile/src/features/connection/phraseWords.ts");
        let source = std::fs::read_to_string(path).unwrap();
        let (_, list) = source.split_once("= [").unwrap();
        let theirs: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(theirs, words::WORDS);
        assert_eq!(words_for(&[0, 1, 2, 3, 4]), "acorn amber anchor apple");
        assert_eq!(words_for(&[255, 0, 16, 255]), "zinc acorn bison zinc");
        // The certificate's own fingerprint, the one the invitation carries and the phone reads.
        let identity = Identity::generate().unwrap();
        let hex = identity.fingerprint().unwrap();
        let expected: Vec<&str> = (0..4)
            .map(|i| theirs[usize::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()])
            .collect();
        assert_eq!(phrase(&identity.certificate_der().unwrap()), expected.join(" "));
        assert_eq!(fingerprint_phrase(&hex).unwrap(), expected.join(" "));
    }
    #[test]
    fn security_words_match_the_phones_fixed_vectors() {
        // The same literals as tests/fingerprintPhrase.test.ts in Ante Mobile.
        let pad = |hex: &str| format!("{hex:0<64}");
        assert_eq!(fingerprint_phrase(&pad("00000000")).unwrap(), "acorn acorn acorn acorn");
        assert_eq!(fingerprint_phrase(&"f".repeat(64)).unwrap(), "zinc zinc zinc zinc");
        assert_eq!(fingerprint_phrase(&pad("00010203")).unwrap(), "acorn amber anchor apple");
        assert_eq!(fingerprint_phrase(&pad("0A1B2C3D")).unwrap(), fingerprint_phrase(&pad("0a1b2c3d")).unwrap());
        assert!(fingerprint_phrase("abcd").is_err() && fingerprint_phrase(&"g".repeat(64)).is_err());
    }
    #[test]
    fn legacy_identity_keys_and_proofs_remain_compatible() {
        #[derive(Deserialize)]
        struct Legacy {
            #[serde(flatten)]
            identity: Identity,
            proof: String,
            fingerprint: String,
        }
        // A synthetic public fixture produced by p256 0.13.2. Existing paired
        // devices must retain their identity and verify each other's proofs.
        // The fixture holds a private key, so the public source leaves it out.
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/legacy-identity.json");
        let Ok(fixture) = std::fs::read_to_string(path) else {
            eprintln!("Skipped: {path} is not part of this checkout");
            return;
        };
        let legacy: Legacy = serde_json::from_str(&fixture).unwrap();
        let invitation = "legacy-enrollment-invitation";
        assert_eq!(legacy.identity.fingerprint().unwrap(), legacy.fingerprint);
        assert_eq!(
            verify_proof(&legacy.identity.certificate, invitation, &legacy.proof).unwrap(),
            legacy.fingerprint
        );
        let proof = legacy.identity.proof(invitation).unwrap();
        assert_eq!(proof, legacy.proof, "ECDSA proof encoding must not change");
        assert!(verify_proof(&legacy.identity.certificate, "another-invitation", &proof).is_err());
    }

    #[test]
    fn enrollment_proof_binds_both_device_and_invitation() {
        let device = Identity::generate().unwrap();
        let other = Identity::generate().unwrap();
        let proof = device.proof("invite-a").unwrap();
        assert_eq!(
            verify_proof(&device.certificate, "invite-a", &proof).unwrap(),
            device.fingerprint().unwrap()
        );
        assert!(verify_proof(&other.certificate, "invite-a", &proof).is_err());
        assert!(verify_proof(&device.certificate, "invite-b", &proof).is_err());
    }
    #[test]
    fn expired_and_revoked_keys_are_refused() {
        let gate = Gate::default();
        gate.allow("expired".into(), Some(now() - 1));
        gate.allow("paired".into(), None);
        assert!(!gate.admits("expired"));
        assert!(gate.admits("paired"));
        gate.remove("paired");
        assert!(!gate.admits("paired"));
    }
    #[test]
    fn addresses_do_not_accept_credentials_or_routes() {
        assert_eq!(Address::parse("host.example:4000").unwrap().port, 4000);
        assert_eq!(Address::parse("[::1]:4000").unwrap().host, "::1");
        for value in [
            "",
            "host:0",
            "https://host",
            "user@host",
            "host/path",
            "host?token=abc",
        ] {
            assert!(Address::parse(value).is_err(), "{value}");
        }
    }
}
