//! The dedicated Claude token for sandboxed phone turns.
//!
//! A sandboxed harness cannot read the macOS keychain, so Claude Code's default
//! login is unusable in it. The owner pastes a token made with
//! `claude setup-token`; it lives only in the login keychain, in its own
//! generic-password item, and is read here at spawn time and put in the
//! environment of that one sandboxed Claude child (`CLAUDE_CODE_OAUTH_TOKEN`).
//! It is never written to app data, logs or web storage, and no command returns
//! it: the web side only learns "set" or "not set".
//!
//! The commands run on the blocking pool: a locked keychain waits on a system prompt.
use crate::background_work::blocking;
use tauri::WebviewWindow;

/// The item's own name. It was called something else before the app was renamed to Ante Desktop;
/// [`crate::keychain_rename`] accesses the old name only on explicit import.
pub(crate) const SERVICE: &str = crate::keychain_rename::PHONE_CLAUDE_SERVICE;
pub(crate) const ACCOUNT: &str = "oauth";

/// What a phone turn on Claude says when no token is saved.
pub(crate) const MISSING_MESSAGE: &str =
    "Phone turns on Claude need a token: Settings \u{203a} Connections \u{203a} Claude for phone turns.";

const MAX_LEN: usize = 4096;

/// A token is one printable, whitespace-free word.
pub(crate) fn validate(raw: &str) -> Result<String, String> {
    let token = raw.trim();
    if token.is_empty() {
        return Err("Paste the token first.".into());
    }
    if token.len() > MAX_LEN || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like a token.".into());
    }
    Ok(token.to_string())
}

fn entry(service: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(service, ACCOUNT).map_err(|_| "The keychain is not available.".to_string())
}

fn read_in(service: &str) -> Result<Option<String>, String> {
    match entry(service)?.get_password() {
        Ok(token) => Ok((!token.is_empty()).then_some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Keychain access is unavailable. Check Claude for phone turns in Settings › Connections.".into()),
    }
}
pub(crate) fn save_in(service: &str, raw: &str) -> Result<(), String> {
    let token = validate(raw)?;
    entry(service)?
        .set_password(&token)
        .map_err(|_| "The token could not be saved to the keychain.".to_string())
}
pub(crate) fn remove_in(service: &str) -> Result<(), String> {
    // An empty item erases the token and prevents a later read from restoring
    // the old app's copy. A new save replaces this marker.
    entry(service)?.set_password("")
        .map_err(|_| "The token could not be removed from the keychain.".into())
}

/// The saved token, for the spawn of a sandboxed Claude child only.
pub(crate) fn read() -> Result<Option<String>, String> {
    offered()?;
    read_in(SERVICE)
}

/// Whether a token is saved. The value never leaves Rust.
#[tauri::command]
pub async fn claude_phone_token_status() -> Result<bool, String> {
    if offered().is_err() {
        return Ok(false);
    }
    blocking(|| Ok(read()?.is_some())).await
}

#[tauri::command]
pub async fn claude_phone_token_import(window: WebviewWindow) -> Result<(), String> {
    require_workspace(window.label())?;
    offered()?;
    blocking(|| {
        crate::keychain_rename::import_phone_token()
            .map_err(|_| "Keychain access was denied or unavailable. No token was imported.")?;
        if read()?.is_none() {
            return Err("No previous token is available. Paste a new token instead.".into());
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn claude_phone_token_save(window: WebviewWindow, token: String) -> Result<(), String> {
    require_workspace(window.label())?;
    offered()?;
    blocking(move || save_in(SERVICE, &token)).await
}

#[tauri::command]
pub async fn claude_phone_token_remove(window: WebviewWindow) -> Result<(), String> {
    require_workspace(window.label())?;
    blocking(|| remove_in(SERVICE)).await
}

/// A build without account sign-in takes and uses no token. Removing one that is there still works.
fn offered() -> Result<(), String> {
    if crate::account_sign_in::BUILT {
        Ok(())
    } else {
        Err(crate::account_sign_in::NO_PHONE_TOKEN.into())
    }
}

fn require_workspace(label: &str) -> Result<(), String> {
    if crate::window::is_workspace_window(label) {
        Ok(())
    } else {
        Err("Only workspace windows can change this".into())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[cfg(feature = "no-account-sign-in")]
    #[test]
    fn a_build_without_account_sign_in_never_reads_the_token() {
        assert_eq!(read().unwrap_err(), crate::account_sign_in::NO_PHONE_TOKEN);
        assert_eq!(tauri::async_runtime::block_on(claude_phone_token_status()), Ok(false));
    }

    fn throwaway() -> String {
        format!("ante-desktop-phone-claude-test-{}", uuid::Uuid::new_v4().simple())
    }

    #[test]
    fn validation_accepts_one_word_and_trims() {
        assert_eq!(validate("  sk-ant-oat01-FAKE  ").unwrap(), "sk-ant-oat01-FAKE");
        for bad in ["", "   ", "two words", "a\nb", &"x".repeat(5000)] {
            assert!(validate(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn save_status_replace_and_remove_round_trip_through_a_throwaway_keychain_item() {
        let service = throwaway();
        if save_in(&service, "fake-token-1").is_err() {
            eprintln!("keychain not writable here; skipping");
            return;
        }
        assert_eq!(read_in(&service).unwrap().as_deref(), Some("fake-token-1"));
        save_in(&service, "fake-token-2").unwrap();
        assert_eq!(read_in(&service).unwrap().as_deref(), Some("fake-token-2"));
        remove_in(&service).unwrap();
        assert_eq!(read_in(&service).unwrap(), None);
        // Removing what is not there is fine.
        remove_in(&service).unwrap();
        assert_eq!(entry(&service).unwrap().get_password().unwrap(), "");
        entry(&service).unwrap().delete_credential().unwrap();
    }

    /// These tests must never read or write the owner's own token: a test binary asking for it
    /// raises a keychain prompt the owner cannot stop, because cargo renames the binary on every
    /// rebuild and an approval is bound to one binary. Carrying it across the rename is
    /// keychain_rename's job and is tested there, against throwaway items.
    #[test]
    fn the_real_item_is_never_touched_by_these_tests() {
        assert_ne!(throwaway(), SERVICE);
    }
}
