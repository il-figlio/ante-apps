//! Shared integrity primitives: HMAC-SHA256, the keychain-held 32-byte keys
//! that key it, and "done once" markers kept in the keychain.
//!
//! Used by the operator approvals store (mobile_access/operator.rs), the
//! Ante file manifests (ante.rs) and the origin-migration cutoff
//! (origin_cutoff.rs). A marker lives in the keychain, not in a file, so
//! deleting a file in the app's data folder (which a phone turn at `auto` can
//! do) can never make a one-time migration run again.

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// A stored key: 64 hex characters decoding to exactly 32 bytes, else none.
pub fn decode_key(value: &str) -> Option<Vec<u8>> {
    if value.len() != 64 || !value.is_ascii() {
        return None;
    }
    let key: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&value[i * 2..i * 2 + 2], 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    (key.len() == 32).then_some(key)
}

/// Whether a one-time step has run.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Marker {
    Unset,
    Set,
    /// The keychain cannot be read: treated as done by callers (fail closed).
    #[cfg_attr(test, allow(dead_code))]
    Unknown,
}

/// A new random 32-byte key.
pub fn fresh_key() -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut seed = Vec::new();
    for _ in 0..4 {
        seed.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    }
    Sha256::digest(&seed).to_vec()
}

#[cfg(not(test))]
const KEYCHAIN_SERVICE: &str = crate::keychain_rename::MOBILE_LINK_SERVICE;

/// A 32-byte key kept in the macOS keychain (the keyring the mobile identity
/// uses). If the keychain cannot be read or written, a key for this run only
/// is used: nothing stored by an earlier run verifies, so everything on disk
/// is refused (fail closed). A stored key must decode to exactly 32 bytes or
/// the entry is replaced.
#[cfg(not(test))]
pub fn keychain_key(account: &str) -> Vec<u8> {
    let fresh = fresh_key;
    // Without the pre-rename key, nothing written by an earlier build verifies, so the data the
    // rename just carried across would all be refused. On macOS the launch carry-over
    // (keychain_rename::run_at_launch) may still be pending after a temporary failure.
    // Use only an ephemeral key then, so the next launch can retry the copy.
    if crate::keychain_rename::pending(KEYCHAIN_SERVICE, account)
        || crate::keychain_rename::carry_over(KEYCHAIN_SERVICE, account).is_err()
    {
        return fresh();
    }
    let Ok(entry) = keyring::Entry::new(KEYCHAIN_SERVICE, account) else {
        return fresh();
    };
    match entry.get_password() {
        Ok(value) => match decode_key(&value) {
            Some(key) => key,
            None => {
                let key = fresh();
                if entry.set_password(&hex(&key)).is_ok() { key } else { fresh() }
            }
        },
        Err(keyring::Error::NoEntry) => {
            let key = fresh();
            if entry.set_password(&hex(&key)).is_ok() { key } else { fresh() }
        }
        _ => fresh(),
    }
}
#[cfg(test)]
pub fn keychain_key(_account: &str) -> Vec<u8> {
    b"ante-operator-test-key".to_vec()
}

#[cfg(not(test))]
pub fn marker(account: &str) -> Marker {
    if crate::keychain_rename::pending(KEYCHAIN_SERVICE, account)
        || crate::keychain_rename::carry_over(KEYCHAIN_SERVICE, account).is_err()
    {
        return Marker::Unknown;
    }
    let Ok(entry) = keyring::Entry::new(KEYCHAIN_SERVICE, account) else {
        return Marker::Unknown;
    };
    match entry.get_password() {
        Ok(_) => Marker::Set,
        Err(keyring::Error::NoEntry) => Marker::Unset,
        Err(_) => Marker::Unknown,
    }
}
#[cfg(not(test))]
pub fn set_marker(account: &str) -> bool {
    keyring::Entry::new(KEYCHAIN_SERVICE, account)
        .and_then(|entry| entry.set_password("1"))
        .is_ok()
}

#[cfg(test)]
static TEST_MARKERS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
pub fn marker(account: &str) -> Marker {
    if TEST_MARKERS.lock().unwrap().iter().any(|m| m == account) {
        Marker::Set
    } else {
        Marker::Unset
    }
}
#[cfg(test)]
pub fn set_marker(account: &str) -> bool {
    TEST_MARKERS.lock().unwrap().push(account.to_owned());
    true
}
