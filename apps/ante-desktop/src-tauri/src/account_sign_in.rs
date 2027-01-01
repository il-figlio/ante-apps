//! Whether this build offers signing in to Claude or ChatGPT with an account.
//!
//! Default builds do. A build with the `no-account-sign-in` feature (`release.mjs
//! --no-account-sign-in`) starts no such sign-in for Ante, reads no other tool's saved login to
//! look up usage, and takes no pasted Claude token. API keys, Antix, local models and starting the
//! person's own `claude` or `codex` work the same in both. The web side hides the matching buttons
//! (`accountSignIn.ts`); the refusals here hold whatever it asks for.
use std::path::Path;

pub(crate) const BUILT: bool = !cfg!(feature = "no-account-sign-in");

/// Read back from the finished app by scripts/release.mjs, so a build cannot pass for the other kind.
#[cfg(not(feature = "no-account-sign-in"))]
#[used]
static MARKER: [u8; 34] = *b"[ante-build:account-sign-in=built]";
#[cfg(feature = "no-account-sign-in")]
#[used]
static MARKER: [u8; 36] = *b"[ante-build:account-sign-in=removed]";

const NO_SIGN_IN: &str =
    "This version of Ante Desktop does not sign in to that account. Add an API key in Settings › Accounts instead.";
pub(crate) const NO_USAGE: &str = "Usage is not shown in this version.";
pub(crate) const NO_PHONE_TOKEN: &str = "Phone turns on Claude are not available in this version.";

/// The one sign-in Ante keeps in every build.
const KEPT_PROFILE: &str = "antix";

/// Refuses `ante auth login NAME` for every account but Antix when `built` is false. It lists what
/// may pass, not what may not: `openai`, `openai-subscription`, `anthropic/work` and a profile of
/// someone's own all reach the same sign-ins.
fn check(built: bool, command: &str, provider: Option<&str>, args: &[String]) -> Result<(), String> {
    let stem = Path::new(command).file_stem().and_then(|s| s.to_str()).unwrap_or_default();
    if built || !(provider == Some("ante") || stem.eq_ignore_ascii_case("ante")) {
        return Ok(());
    }
    let (Some(auth), Some(login)) =
        (args.iter().position(|a| a == "auth"), args.iter().rposition(|a| a == "login"))
    else {
        return Ok(());
    };
    let kept = auth + 1 == login
        && matches!(&args[login + 1..], [name] if name.split('/').next() == Some(KEPT_PROFILE));
    if kept { Ok(()) } else { Err(NO_SIGN_IN.into()) }
}

pub(crate) fn check_spawn(command: &str, provider: Option<&str>, args: &[String]) -> Result<(), String> {
    check(BUILT, command, provider, args)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(built: bool, command: &str, provider: Option<&str>, line: &str) -> bool {
        let args: Vec<String> = line.split_whitespace().map(String::from).collect();
        check(built, command, provider, &args).is_ok()
    }

    #[test]
    fn without_account_sign_in_ante_signs_in_to_antix_only() {
        let ante = |line| asked(false, "/x/ante", Some("ante"), line);
        for line in ["auth login antix", "auth login antix/work", "auth list", "auth add openai", "auth logout oauth:openai", "auth rm secret:x", "serve --stdio"] {
            assert!(ante(line), "{line}");
        }
        for line in [
            "auth login openai",
            "auth login anthropic/work",
            "auth login openai-subscription",
            "auth login anthropic-subscription",
            "auth login my-own-profile",
            "auth login",
            "auth login antixx",
            "auth login antix anthropic",
            "auth login --profile antix anthropic",
            "auth --profile x login anthropic",
            "--profile x auth login anthropic",
        ] {
            assert!(!ante(line), "{line}");
            assert!(!asked(false, "/x/ante", None, line), "{line} without a provider");
            assert!(!asked(false, "/x/other-name", Some("ante"), line), "{line} under another name");
        }
    }

    #[test]
    fn the_persons_own_claude_and_codex_still_sign_in() {
        assert!(asked(false, "/x/claude", Some("claude"), "auth login"));
        assert!(asked(false, "/x/codex", Some("codex"), "login"));
    }

    #[test]
    fn with_account_sign_in_nothing_is_refused() {
        assert!(asked(true, "/x/ante", Some("ante"), "auth login anthropic"));
    }

    #[test]
    fn this_build_does_what_its_marker_says() {
        let args = ["auth", "login", "anthropic"].map(String::from);
        assert_eq!(check_spawn("/x/ante", Some("ante"), &args).is_ok(), BUILT);
        assert_eq!(MARKER.ends_with(b"=built]"), BUILT);
    }
}
