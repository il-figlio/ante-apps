//! Who produced an error, and whether the desktop said the command did not run.
//!
//! On the wire a desktop refusal is an additive `code` beside `error`
//! (`{"ok":false,"error":"…","code":"refused"}`); an older peer ignores it. Inside a process the
//! code travels as an in-band tag on the error string (`LinkResult<T>` is `Result<T, String>`),
//! made of a control character that neither quinn's error text nor a desktop message contains:
//!
//! - `refusal(code, message)`: the desktop's own answer. The server moves the code to `code`.
//! - `link_error(message)`: a failure of the link itself (quinn, a timeout). Never a desktop answer.
//!
//! The FFI splits both tags off again into `code` and `origin` fields, so the phone sees the plain
//! message and can settle a command only on a code the desktop sent (HOST_EXECUTION_CONTRACT.md).

const MARK: char = '\u{1e}';

/// Codes that mean the desktop answered and the command did not run as a result of this request.
///
/// - `invalid`: the request was malformed or failed validation; nothing ran.
/// - `refused`: the desktop refused the command itself (capability, origin, missing project or
///   item, hard limit, a reused ID); nothing ran.
/// - `not_run`: the desktop knows this command never reached a window that ran it.
/// - `failed`: the window answered with a failure before it submitted anything; the desktop
///   forgot the ID (a retry with it would run as new).
/// - `unavailable`: not run FOR THIS ATTEMPT only (busy, no window, access off, Tailscale
///   required, ledger full). It says nothing about an earlier attempt with the same ID.
pub const REFUSAL_CODES: &[&str] = &["invalid", "refused", "not_run", "failed", "unavailable"];

/// A desktop refusal: `code` must be one of `REFUSAL_CODES`.
pub fn refusal(code: &str, message: impl Into<String>) -> String {
    debug_assert!(REFUSAL_CODES.contains(&code));
    format!("{MARK}desktop:{code}{MARK}{}", message.into())
}

/// A failure of the link (transport, timeout), never a desktop answer.
pub fn link_error(message: impl Into<String>) -> String {
    format!("{MARK}link{MARK}{}", message.into())
}

/// The error's origin (`desktop` or `link`), its refusal code, and its message without a tag.
/// An untagged error has neither.
pub fn split_error(error: &str) -> (Option<&'static str>, Option<&'static str>, &str) {
    let Some(rest) = error.strip_prefix(MARK) else {
        return (None, None, error);
    };
    let Some((tag, message)) = rest.split_once(MARK) else {
        return (None, None, error);
    };
    if tag == "link" {
        return (Some("link"), None, message);
    }
    match tag.strip_prefix("desktop:").and_then(|code| REFUSAL_CODES.iter().find(|c| **c == code)) {
        Some(code) => (Some("desktop"), Some(code), message),
        None => (None, None, error),
    }
}

/// The wire's `error` and `code` for a failed request.
pub fn error_frame(error: &str) -> serde_json::Value {
    match split_error(error) {
        (Some("desktop"), Some(code), message) => serde_json::json!({"ok":false,"error":message,"code":code}),
        (_, _, message) => serde_json::json!({"ok":false,"error":message}),
    }
}

/// The tagged error for a desktop's failed reply: only a known `code` becomes a refusal.
pub fn from_reply(response: &serde_json::Value) -> String {
    let message = response["error"].as_str().unwrap_or("Desktop request failed").to_string();
    // An untrusted string never smuggles a tag in.
    let message = message.trim_start_matches(MARK).to_string();
    match response["code"].as_str().and_then(|code| REFUSAL_CODES.iter().find(|c| **c == code)) {
        Some(code) => refusal(code, message),
        None => message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn refusals_round_trip_and_link_errors_never_carry_a_code() {
        let refused = refusal("refused", "Project is no longer available");
        assert_eq!(split_error(&refused), (Some("desktop"), Some("refused"), "Project is no longer available"));
        assert_eq!(error_frame(&refused), json!({"ok":false,"error":"Project is no longer available","code":"refused"}));
        let link = link_error("connection lost: timed out");
        assert_eq!(split_error(&link), (Some("link"), None, "connection lost: timed out"));
        assert_eq!(error_frame(&link), json!({"ok":false,"error":"connection lost: timed out"}));
        assert_eq!(split_error("timed out"), (None, None, "timed out"));
        assert_eq!(split_error(&format!("{MARK}desktop:bogus{MARK}x")).1, None);
    }

    #[test]
    fn a_reply_settles_only_on_a_known_code() {
        let tagged = from_reply(&json!({"ok":false,"error":"Bad","code":"invalid"}));
        assert_eq!(split_error(&tagged), (Some("desktop"), Some("invalid"), "Bad"));
        // An older desktop sends no code; an unknown code is ignored.
        assert_eq!(split_error(&from_reply(&json!({"ok":false,"error":"Bad"}))), (None, None, "Bad"));
        assert_eq!(split_error(&from_reply(&json!({"ok":false,"error":"Bad","code":"ran"}))).1, None);
        // Text that tries to look tagged is stripped of the mark.
        let forged = from_reply(&json!({"ok":false,"error":format!("{MARK}desktop:refused{MARK}x")}));
        assert_eq!(split_error(&forged).1, None);
    }
}
