//! The wire contract between Ante Desktop and its voice helper (docs/ante/VOICE_SPEC.md "Helper process").
//!
//! The helper is the only process that holds the microphone. launchd starts it on demand when the app first connects
//! to its Mach service (a per-user LaunchAgent the app installs), and the two talk over one XPC connection.
//! XPC puts the audit token of the real sender on every message; each side judges every message it receives against
//! the other's code requirement ([`crate::trust`]) and drops the connection on the first failure, with no reply.
//!
//! A message is an XPC dictionary with one string, `j`, which holds one JSON document of at most [`MAX_LINE`] bytes.
//! The first message is `hello` with a per-launch nonce the helper echoes in `ready`, so the app sends nothing
//! personal (the dictionary travels with `stop`) until a verified helper has answered. An unknown op, an unknown
//! field or a malformed document ends the connection.
//!
//! App to helper (`op`): `hello` (token, protocol), `status`, `start`, `stop` (with the dictionary, so the helper
//! never reads the app's data folder) and `cancel`.
//!
//! Helper to app (`msg`): `ready`, `status`, `started`, `level` (0..1 meter tick, elapsed milliseconds), `limit`
//! (the 120 s cap was reached), `cancelled`, `result` and `error`. `result` is `{ok: true, text, seconds,
//! cancelled}` or `{ok: false, error}`. Errors carry one of the fixed codes of [`ALL_CODES`], never audio, a
//! transcript, a dictionary term or a path; the app maps any other string to `failed` ([`sanitize_code`]).
//! `ready` echoes the nonce, so the app knows the reply belongs to this launch.
//!
//! Nothing here touches audio, the network or the file system.
use crate::{dictionary::Dictionary, VoiceError};
use serde::{Deserialize, Serialize};

/// The Mach service the helper listens on. The app's per-user LaunchAgent declares it, and the app connects to it.
pub const SERVICE: &str = "xyz.roguelitelabs.ante-desktop.voice.xpc";
/// Bumped when a message changes shape. The helper and the app ship in one bundle, so they always match;
/// a mismatch means a damaged install and the connection is refused.
pub const PROTOCOL: u32 = 1;
/// The longest line either side accepts. A full dictionary (128 terms, 16 aliases each) is well below this.
pub const MAX_LINE: usize = 1 << 20;
/// A token is this many ASCII hex digits at least; the app makes 64.
pub const MIN_TOKEN: usize = 32;
pub const MAX_TOKEN: usize = 128;

/// Every code a helper may send. These are also the codes the webview sees.
pub const ALL_CODES: &[&str] = &[
    "model-missing",
    "model-invalid",
    "model-load",
    "no-microphone",
    "microphone-start",
    "capture-failed",
    "too-short",
    "too-long",
    "unsupported-audio",
    "transcription-failed",
    "dictionary-invalid",
    "history-unavailable",
    "busy",
    "permission-denied",
    "not-recording",
    "bad-request",
    "failed",
    "os-unsupported",
];

/// The fixed code of a [`VoiceError`].
pub fn code(e: &VoiceError) -> &'static str {
    match e {
        VoiceError::ModelMissing => "model-missing",
        VoiceError::ModelInvalid => "model-invalid",
        VoiceError::ModelLoad => "model-load",
        VoiceError::NoMicrophone => "no-microphone",
        VoiceError::MicrophoneStart => "microphone-start",
        VoiceError::CaptureFailed => "capture-failed",
        VoiceError::TooShort => "too-short",
        VoiceError::TooLong => "too-long",
        VoiceError::UnsupportedAudio => "unsupported-audio",
        VoiceError::Transcription => "transcription-failed",
        VoiceError::Dictionary => "dictionary-invalid",
        VoiceError::History => "history-unavailable",
        VoiceError::Busy => "busy",
    }
}

/// Map whatever the other side sent to one of [`ALL_CODES`]; anything else is `failed`.
pub fn sanitize_code(received: &str) -> &'static str {
    ALL_CODES
        .iter()
        .copied()
        .find(|c| *c == received)
        .unwrap_or("failed")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Permission {
    Granted,
    Denied,
    Undetermined,
}

impl Permission {
    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Granted => "granted",
            Permission::Denied => "denied",
            Permission::Undetermined => "undetermined",
        }
    }
}

/// App to helper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Hello { token: String, protocol: u32 },
    Status {},
    Start {},
    Stop { dictionary: Dictionary },
    Cancel {},
}

/// The `result` message. Build it with [`Outcome::text`] or [`Outcome::failed`] and read it with [`Outcome::into_result`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Outcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A finished take, as the app hands it to the composer.
#[derive(Debug, Clone, PartialEq)]
pub struct Take {
    pub text: String,
    pub seconds: f32,
    pub cancelled: bool,
}

impl Outcome {
    pub fn text(text: String, seconds: f32) -> Self {
        Self {
            ok: true,
            text: Some(text),
            seconds: Some(seconds),
            cancelled: Some(false),
            error: None,
        }
    }

    /// A take that was cancelled while processing: nothing may be inserted.
    pub fn discarded(seconds: f32) -> Self {
        Self {
            ok: true,
            text: Some(String::new()),
            seconds: Some(seconds),
            cancelled: Some(true),
            error: None,
        }
    }

    pub fn failed(code: &str) -> Self {
        Self {
            ok: false,
            text: None,
            seconds: None,
            cancelled: None,
            error: Some(sanitize_code(code).to_string()),
        }
    }

    /// `Ok` only for a well-formed success (ok with text, seconds and cancelled, no error). Every other shape,
    /// including `ok: true` with an error or `ok: false` without one, is `failed`.
    pub fn into_result(self) -> Result<Take, &'static str> {
        match self {
            Outcome {
                ok: true,
                text: Some(text),
                seconds: Some(seconds),
                cancelled: Some(cancelled),
                error: None,
            } if seconds.is_finite() && seconds >= 0.0 && (!cancelled || text.is_empty()) => {
                Ok(Take {
                    text,
                    seconds,
                    cancelled,
                })
            }
            Outcome {
                ok: false,
                text: None,
                seconds: None,
                cancelled: None,
                error: Some(code),
            } => Err(sanitize_code(&code)),
            _ => Err("failed"),
        }
    }
}

/// Helper to app.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "msg", rename_all = "camelCase", deny_unknown_fields)]
pub enum Message {
    Ready {
        protocol: u32,
        token: String,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        permission: Permission,
        input_device: bool,
    },
    /// The microphone is open.
    Started {},
    #[serde(rename_all = "camelCase")]
    Level {
        level: f32,
        elapsed_ms: u64,
    },
    Limit {},
    Cancelled {},
    Result(Outcome),
    /// A refused request, or a fault with no request behind it (`to: capture`). A failed take is a `result`
    /// with `ok: false`, not this.
    Error {
        to: Target,
        code: String,
    },
}

/// What an `error` message is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Target {
    Start,
    Stop,
    Status,
    /// The microphone failed while recording, with no request pending.
    Capture,
}

impl Message {
    pub fn error(to: Target, code: &str) -> Self {
        Message::Error {
            to,
            code: sanitize_code(code).to_string(),
        }
    }
}

/// `true` when `given` is `expected`, compared without stopping at the first different byte.
pub fn token_matches(expected: &str, given: &str) -> bool {
    let (a, b) = (expected.as_bytes(), given.as_bytes());
    let mut diff = (a.len() ^ b.len()) as u8;
    for i in 0..a.len().max(b.len()) {
        diff |= a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0xff);
    }
    diff == 0
}

/// A token the helper will accept as its own: ASCII hex, [`MIN_TOKEN`]..=[`MAX_TOKEN`] long.
pub fn valid_token(token: &str) -> bool {
    (MIN_TOKEN..=MAX_TOKEN).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// What the helper's server loop reads from one connection. The transport decides, for each message, whether its
/// sender is the app and whether it parses; the loop only acts on [`Inbound::Request`].
#[derive(Debug, Clone, PartialEq)]
pub enum Inbound {
    Request(Request),
    /// The sender of this message is not the app (or its identity could not be read). No reply is ever sent.
    Refused,
    /// A message that is not a valid request.
    Malformed,
    /// The connection ended.
    Closed,
}

/// What the app's client reads from its connection.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Message(Message),
    /// A message whose sender is not the helper, or that is not a valid helper message. The link is dropped.
    Refused,
    Closed,
}

/// The JSON of one message, or `None` when it is too long to send.
pub fn encode<T: Serialize>(message: &T) -> Option<String> {
    serde_json::to_string(message)
        .ok()
        .filter(|text| text.len() <= MAX_LINE)
}

/// Parse one document. Over-long text, unknown ops or fields and bad JSON all give `None`.
pub fn decode<T: for<'de> Deserialize<'de>>(text: &str) -> Option<T> {
    if text.len() > MAX_LINE {
        return None;
    }
    serde_json::from_str(text).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dictionary::Term;
    use serde_json::json;

    fn wire<T: Serialize>(m: &T) -> serde_json::Value {
        serde_json::to_value(m).unwrap()
    }

    #[test]
    fn requests_have_the_documented_wire_shape() {
        assert_eq!(
            wire(&Request::Hello {
                token: "ab".repeat(16),
                protocol: PROTOCOL
            }),
            json!({"op": "hello", "token": "ab".repeat(16), "protocol": 1})
        );
        assert_eq!(wire(&Request::Status {}), json!({"op": "status"}));
        assert_eq!(wire(&Request::Start {}), json!({"op": "start"}));
        assert_eq!(wire(&Request::Cancel {}), json!({"op": "cancel"}));
        let dictionary = Dictionary {
            terms: vec![Term {
                canonical: "Ante".into(),
                aliases: vec!["auntie".into()],
                pronunciation: None,
                enabled: true,
            }],
        };
        assert_eq!(
            wire(&Request::Stop { dictionary }),
            json!({"op": "stop", "dictionary": {"terms": [{"canonical": "Ante", "aliases": ["auntie"], "pronunciation": null, "enabled": true}]}})
        );
    }

    #[test]
    fn messages_have_the_documented_wire_shape() {
        assert_eq!(
            wire(&Message::Ready {
                protocol: 1,
                token: "ab".repeat(16)
            }),
            json!({"msg": "ready", "protocol": 1, "token": "ab".repeat(16)})
        );
        assert_eq!(
            wire(&Message::Status {
                permission: Permission::Undetermined,
                input_device: true
            }),
            json!({"msg": "status", "permission": "undetermined", "inputDevice": true})
        );
        assert_eq!(wire(&Message::Started {}), json!({"msg": "started"}));
        assert_eq!(
            wire(&Message::Level {
                level: 0.5,
                elapsed_ms: 80
            }),
            json!({"msg": "level", "level": 0.5, "elapsedMs": 80})
        );
        assert_eq!(wire(&Message::Limit {}), json!({"msg": "limit"}));
        assert_eq!(wire(&Message::Cancelled {}), json!({"msg": "cancelled"}));
        assert_eq!(
            wire(&Message::Result(Outcome::text("hello".into(), 1.5))),
            json!({"msg": "result", "ok": true, "text": "hello", "seconds": 1.5, "cancelled": false})
        );
        assert_eq!(
            wire(&Message::Result(Outcome::failed("transcription-failed"))),
            json!({"msg": "result", "ok": false, "error": "transcription-failed"})
        );
        assert_eq!(
            wire(&Message::error(Target::Start, "permission-denied")),
            json!({"msg": "error", "to": "start", "code": "permission-denied"})
        );
    }

    #[test]
    fn every_message_survives_a_round_trip_through_json() {
        let all = vec![
            Message::Ready {
                protocol: PROTOCOL,
                token: "0f".repeat(16),
            },
            Message::Status {
                permission: Permission::Granted,
                input_device: false,
            },
            Message::Started {},
            Message::Level {
                level: 0.25,
                elapsed_ms: 1200,
            },
            Message::Limit {},
            Message::Cancelled {},
            Message::Result(Outcome::text("a b".into(), 2.0)),
            Message::Result(Outcome::discarded(0.4)),
            Message::Result(Outcome::failed("capture-failed")),
            Message::error(Target::Stop, "not-recording"),
            Message::error(Target::Capture, "capture-failed"),
        ];
        for m in &all {
            let text = encode(m).unwrap();
            assert!(!text.contains('\n'), "one document per message");
            assert_eq!(decode::<Message>(&text).as_ref(), Some(m));
        }
        let request = Request::Stop {
            dictionary: Dictionary::default(),
        };
        assert_eq!(decode::<Request>(&encode(&request).unwrap()), Some(request));
    }

    #[test]
    fn unknown_ops_unknown_fields_and_bad_json_are_refused() {
        for text in [
            r#"{"op":"record"}"#,
            r#"{"op":"cancel","now":true}"#,
            r#"{"op":"status","path":"/x"}"#,
            r#"{"op":"start","path":"/tmp/a.wav"}"#,
            r#"{"op":"hello","token":"x","protocol":1,"extra":1}"#,
            r#"{"op":"stop"}"#,
            r#"{"op":"stop","dictionary":{"terms":[{"canonical":"a","path":"/x"}]}}"#,
            "not json",
            "",
        ] {
            assert!(
                decode::<Request>(text).is_none(),
                "{text:?} must be refused"
            );
        }
    }

    #[test]
    fn a_document_over_the_limit_is_refused_not_truncated() {
        let pad = " ".repeat(MAX_LINE - 15);
        let at_limit = format!(r#"{{"op":"status"{pad}}}"#);
        assert!(at_limit.len() <= MAX_LINE);
        assert_eq!(decode::<Request>(&at_limit), Some(Request::Status {}));
        let over = format!(r#"{{"op":"status"{}}}"#, " ".repeat(MAX_LINE));
        assert!(decode::<Request>(&over).is_none());
        let huge = Message::Result(Outcome::text("x".repeat(MAX_LINE), 1.0));
        assert!(
            encode(&huge).is_none(),
            "a message that cannot be sent is not sent"
        );
    }

    #[test]
    fn tokens_compare_exactly_and_must_have_the_right_shape() {
        let t = "0123456789abcdef".repeat(4);
        assert!(token_matches(&t, &t));
        assert!(!token_matches(&t, &t[..63]));
        assert!(!token_matches(&t, &format!("{t}0")));
        let mut last = t.clone();
        last.replace_range(63.., "0");
        assert!(!token_matches(&t, &last), "a difference in the last byte");
        assert!(!token_matches(&t, ""));
        assert!(valid_token(&t));
        assert!(!valid_token(&t[..31]));
        assert!(!valid_token(&"a".repeat(MAX_TOKEN + 1)));
        assert!(!valid_token(&"g".repeat(64)));
        assert!(!valid_token(&format!("{}\n", &t[..63])));
    }

    #[test]
    fn errors_are_one_of_the_fixed_codes_and_never_echo_the_sender() {
        assert_eq!(
            sanitize_code("transcription-failed"),
            "transcription-failed"
        );
        assert_eq!(sanitize_code("/Users/me/secret.wav"), "failed");
        assert_eq!(sanitize_code("hello world, this is a transcript"), "failed");
        assert_eq!(
            Outcome::failed("/etc/passwd").error.as_deref(),
            Some("failed")
        );
        // Every VoiceError has a code in the list.
        for e in [
            VoiceError::ModelMissing,
            VoiceError::ModelInvalid,
            VoiceError::ModelLoad,
            VoiceError::NoMicrophone,
            VoiceError::MicrophoneStart,
            VoiceError::CaptureFailed,
            VoiceError::TooShort,
            VoiceError::TooLong,
            VoiceError::UnsupportedAudio,
            VoiceError::Transcription,
            VoiceError::Dictionary,
            VoiceError::History,
            VoiceError::Busy,
        ] {
            assert!(ALL_CODES.contains(&code(&e)), "{e:?}");
        }
    }

    #[test]
    fn a_result_is_a_take_only_when_it_is_well_formed() {
        let take = Outcome::text("hi".into(), 1.0).into_result().unwrap();
        assert_eq!(
            take,
            Take {
                text: "hi".into(),
                seconds: 1.0,
                cancelled: false
            }
        );
        assert!(Outcome::discarded(0.2).into_result().unwrap().cancelled);
        assert_eq!(Outcome::failed("too-short").into_result(), Err("too-short"));
        // Malformed or contradictory shapes never become a take; they never carry text to the composer.
        for bad in [
            Outcome {
                ok: true,
                text: None,
                seconds: Some(1.0),
                cancelled: Some(false),
                error: None,
            },
            Outcome {
                ok: true,
                text: Some("x".into()),
                seconds: Some(1.0),
                cancelled: Some(false),
                error: Some("failed".into()),
            },
            Outcome {
                ok: true,
                text: Some("x".into()),
                seconds: Some(f32::NAN),
                cancelled: Some(false),
                error: None,
            },
            Outcome {
                ok: true,
                text: Some("x".into()),
                seconds: Some(-1.0),
                cancelled: Some(false),
                error: None,
            },
            Outcome {
                ok: true,
                text: Some("x".into()),
                seconds: Some(1.0),
                cancelled: Some(true),
                error: None,
            },
            Outcome {
                ok: false,
                text: Some("leak".into()),
                seconds: None,
                cancelled: None,
                error: Some("failed".into()),
            },
            Outcome {
                ok: false,
                text: None,
                seconds: None,
                cancelled: None,
                error: None,
            },
        ] {
            assert_eq!(bad.clone().into_result(), Err("failed"), "{bad:?}");
        }
        assert_eq!(
            Outcome {
                ok: false,
                text: None,
                seconds: None,
                cancelled: None,
                error: Some("a transcript".into())
            }
            .into_result(),
            Err("failed")
        );
    }
}
