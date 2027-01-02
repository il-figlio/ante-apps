//! Passphrase pairing: a short one-time code such as `7-cobalt-fjord-ember-delta`.
//!
//! The number picks a waiting slot on the Box; the words are the shared secret.
//! Phone and Box run SPAKE2 (Ed25519 group, identities `ante-mobile` and
//! `ante-box`) over the normal QUIC link, then confirm the key with HMAC-SHA256
//! over a transcript that binds the slot and both certificate fingerprints, as
//! each side saw them. The code never crosses the wire, and each device keeps its
//! own private key. A wrong guess, a second start, a slow finish or expiry burns
//! the slot, so an attacker gets one guess per code.
//!
//! The Box shows its name and the code; the phone takes them typed in, or scanned
//! with its own scanner from a QR code holding `ante-mobile://box?h=HOST&c=CODE`.
//! Ante Mobile refuses that link when it is pasted or opened from outside the app.
//!
//! Wire protocol (requests use the usual `{version:1,id,method,params}` frame):
//! - `device.pair.start {slot, msg}` → `{msg}`: base64 SPAKE2 messages.
//! - `device.pair.finish {slot, mac}` → `{deviceId, name, fingerprint, addresses, mac}`.
//!
//! `mac` is base64 HMAC-SHA256(k_side, transcript), where
//! k_side = HMAC-SHA256(spake2_key, "ante-box-pair/v1 <side> key") with side
//! `client` (phone → Box) or `server` (Box → phone), and transcript is
//! `"ante-box-pair/v1\n<slot>\n<box fingerprint>\n<phone fingerprint>"` with
//! lower-case hex fingerprints.
use crate::{fingerprint, transport, words::WORDS, Address, Identity, LinkResult};
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use sha2::Sha256;
use spake2::{Ed25519Group, Identity as Party, Password, Spake2};

pub const LABEL: &str = "ante-box-pair/v1";
pub const PAIR_START: &str = "device.pair.start";
pub const PAIR_FINISH: &str = "device.pair.finish";
/// How long a code stays usable.
pub const SLOT_SECONDS: u64 = 600;
/// How long the Box waits between `start` and `finish` before burning the slot.
pub const ATTEMPT_SECONDS: u64 = 30;
pub const DEFAULT_WORDS: usize = 4;

pub fn is_pairing_method(method: &str) -> bool {
    method == PAIR_START || method == PAIR_FINISH
}

/// A fresh code for `slot` with `words` random words (3 to 6).
pub fn new_code(slot: u8, words: usize) -> LinkResult<String> {
    if !(3..=6).contains(&words) {
        return Err("Use 3 to 6 words".into());
    }
    if !(1..=99).contains(&slot) {
        return Err("Invalid pairing slot".into());
    }
    let mut bytes = [0u8; 6];
    OsRng.fill_bytes(&mut bytes[..words]);
    let words: Vec<_> = bytes[..words].iter().map(|b| WORDS[*b as usize]).collect();
    Ok(format!("{slot}-{}", words.join("-")))
}

/// A random slot from 1 to 99 that `taken` does not claim.
pub fn random_slot(taken: impl Fn(u8) -> bool) -> Option<u8> {
    (0..400)
        .map(|_| (OsRng.next_u32() % 99) as u8 + 1)
        .find(|slot| !taken(*slot))
}

/// The slot and the normalized code. Case, spaces and hyphens do not matter.
pub fn parse_code(code: &str) -> LinkResult<(u8, String)> {
    let bad = || "Enter the code shown on your Box, like 7-cobalt-fjord-ember-delta".to_string();
    let code = code.trim().to_lowercase();
    let parts: Vec<&str> = code
        .split(|c: char| c == '-' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .collect();
    let (slot, words) = parts.split_first().ok_or_else(bad)?;
    let slot: u8 = slot
        .parse()
        .ok()
        .filter(|s| (1..=99).contains(s))
        .ok_or_else(bad)?;
    if !(3..=6).contains(&words.len()) || words.iter().any(|w| !WORDS.contains(w)) {
        return Err(bad());
    }
    Ok((slot, format!("{slot}-{}", words.join("-"))))
}

fn parties() -> (Party, Party) {
    (Party::new(b"ante-mobile"), Party::new(b"ante-box"))
}

/// The Box's half: answers the phone's message and derives the shared key.
pub fn box_start(code: &str, msg: &str) -> LinkResult<(String, Vec<u8>)> {
    let inbound = STANDARD.decode(msg).map_err(|_| "Invalid pairing message")?;
    let (a, b) = parties();
    let (state, out) = Spake2::<Ed25519Group>::start_b(&Password::new(code.as_bytes()), &a, &b);
    let key = state.finish(&inbound).map_err(|_| "Invalid pairing message")?;
    Ok((STANDARD.encode(out), key))
}

/// The phone's half before the Box answers.
pub struct PhoneStart(Spake2<Ed25519Group>);
pub fn phone_start(code: &str) -> (PhoneStart, String) {
    let (a, b) = parties();
    let (state, out) = Spake2::<Ed25519Group>::start_a(&Password::new(code.as_bytes()), &a, &b);
    (PhoneStart(state), STANDARD.encode(out))
}
impl PhoneStart {
    pub fn finish(self, msg: &str) -> LinkResult<Vec<u8>> {
        let inbound = STANDARD.decode(msg).map_err(|_| "Invalid pairing message")?;
        self.0.finish(&inbound).map_err(|_| "Invalid pairing message".into())
    }
}

fn keyed(key: &[u8], side: &str, slot: u8, server: &str, client: &str) -> Hmac<Sha256> {
    let mut derive = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key");
    derive.update(format!("{LABEL} {side} key").as_bytes());
    let sub = derive.finalize().into_bytes();
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&sub).expect("HMAC accepts any key");
    let (server, client) = (server.to_lowercase(), client.to_lowercase());
    mac.update(format!("{LABEL}\n{slot}\n{server}\n{client}").as_bytes());
    mac
}
/// The confirmation `side` (`client` or `server`) sends.
pub fn confirm(key: &[u8], side: &str, slot: u8, server: &str, client: &str) -> String {
    STANDARD.encode(keyed(key, side, slot, server, client).finalize().into_bytes())
}
/// Checks the other side's confirmation in constant time.
pub fn verify(key: &[u8], side: &str, slot: u8, server: &str, client: &str, mac: &str) -> bool {
    STANDARD
        .decode(mac)
        .is_ok_and(|mac| keyed(key, side, slot, server, client).verify_slice(&mac).is_ok())
}

/// Pairs `identity` with the Box at `address` using the code shown on the Box.
/// Returns `{fingerprint, name, deviceId, addresses}`; pin `fingerprint` afterwards.
pub async fn pair_with_passphrase(
    identity: &Identity,
    address: &Address,
    code: &str,
) -> LinkResult<Value> {
    let (slot, code) = parse_code(code)?;
    let me = identity.fingerprint()?;
    let (endpoint, connection) =
        transport::connect_unpinned(identity, std::slice::from_ref(address)).await?;
    let result = async {
        let certs = connection
            .peer_identity()
            .and_then(|v| v.downcast::<Vec<rustls::pki_types::CertificateDer<'static>>>().ok())
            .ok_or("Box sent no certificate")?;
        let server = fingerprint(certs.first().ok_or("Box sent no certificate")?.as_ref());
        let (state, msg) = phone_start(&code);
        let reply = transport::request(
            &connection,
            json!({"version":1,"id":"pair-start","method":PAIR_START,"params":{"slot":slot,"msg":msg}}),
        )
        .await?;
        let key = state.finish(reply["msg"].as_str().ok_or("Invalid pairing reply")?)?;
        let mac = confirm(&key, "client", slot, &server, &me);
        let reply = transport::request(
            &connection,
            json!({"version":1,"id":"pair-finish","method":PAIR_FINISH,"params":{"slot":slot,"mac":mac}}),
        )
        .await?;
        if reply["fingerprint"].as_str() != Some(server.as_str())
            || !verify(&key, "server", slot, &server, &me, reply["mac"].as_str().unwrap_or(""))
        {
            return Err("This Box could not prove it knows the code".into());
        }
        Ok(json!({
            "fingerprint": server,
            "name": reply["name"],
            "deviceId": reply["deviceId"],
            "addresses": reply["addresses"],
        }))
    }
    .await;
    connection.close(0_u32.into(), b"Paired");
    endpoint.wait_idle().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_normalize_and_reject_unknown_words() {
        assert_eq!(
            parse_code(" 07 Cobalt fjord-EMBER  delta ").unwrap(),
            (7, "7-cobalt-fjord-ember-delta".into())
        );
        for bad in [
            "",
            "cobalt-fjord-ember-delta",
            "0-cobalt-fjord-ember",
            "100-cobalt-fjord-ember",
            "7-cobalt-fjord",
            "7-cobalt-fjord-ember-delta-acorn-amber-zinc",
            "7-cobalt-fjord-notaword",
        ] {
            assert!(parse_code(bad).is_err(), "{bad}");
        }
        let code = new_code(42, DEFAULT_WORDS).unwrap();
        assert!(code.starts_with("42-"));
        assert_eq!(parse_code(&code).unwrap(), (42, code.clone()));
        assert_eq!(code.split('-').count(), 5);
    }

    #[test]
    fn only_the_same_code_and_view_confirm() {
        let (phone, msg) = phone_start("7-cobalt-fjord-ember-delta");
        let (reply, box_key) = box_start("7-cobalt-fjord-ember-delta", &msg).unwrap();
        let key = phone.finish(&reply).unwrap();
        assert_eq!(key, box_key);
        let (s, c) = ("aa".repeat(32), "bb".repeat(32));
        let mac = confirm(&key, "client", 7, &s, &c);
        assert!(verify(&box_key, "client", 7, &s, &c, &mac));
        // The other direction, another slot or a relayed certificate does not verify.
        assert!(!verify(&box_key, "server", 7, &s, &c, &mac));
        assert!(!verify(&box_key, "client", 8, &s, &c, &mac));
        assert!(!verify(&box_key, "client", 7, &"cc".repeat(32), &c, &mac));

        let (phone, msg) = phone_start("7-cobalt-fjord-ember-zinc");
        let (reply, box_key) = box_start("7-cobalt-fjord-ember-delta", &msg).unwrap();
        let key = phone.finish(&reply).unwrap();
        let mac = confirm(&key, "client", 7, &s, &c);
        assert!(!verify(&box_key, "client", 7, &s, &c, &mac));
    }
}
