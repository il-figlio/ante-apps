//! Version and capability compatibility between a phone and this desktop, decided before
//! any work is accepted, and the structured (message-free) error records diagnostics keep.
//!
//! * The phone may describe itself on `workspace.list` (`params.client`): native app version,
//!   build number, the JS bundle it runs, its protocol version, and the features it supports.
//!   Every field is optional and bounded; a phone that sends none is an old phone, and is
//!   only refused the features it cannot support (the approvals of its own turns), never
//!   plain work.
//! * A wrong protocol version names the side that must update.
//! * `errors` keeps codes, never messages: a message can carry a name or a path.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;

/// Features this desktop offers a phone that asks. `workspace.list` returns them as
/// `compat.features`; a phone that needs one the desktop lacks says so by naming it in
/// `client.requires`, and its work is refused with "Update Ante Desktop".
/// `hostOwner`, `bootId`, `watchSeq` and `continueFromSaved`: docs/ante/HOST_EXECUTION_CONTRACT.md.
/// `fullToolRequest`: docs/ante/OPERATOR_LINK_CONTRACT.md, "Tool approvals".
/// `shownMode`: the same file, under `conversation.send`.
/// `askedQuestion`: the same file, under `session.answerQuestion`.
pub const DESKTOP_FEATURES: &[&str] = &[
    "ack",
    "stage",
    "clientInfo",
    "toolApprovals",
    "hostOwner",
    "bootId",
    "watchSeq",
    "continueFromSaved",
    "fullToolRequest",
    "shownMode",
    "askedQuestion",
];

pub const UPDATE_PHONE: &str = "Update Ante on the phone";
pub const UPDATE_DESKTOP: &str = "Update Ante Desktop on the Mac";
pub const UPDATE_BOTH: &str = "Update Ante Desktop on both devices";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClientInfo {
    /// Native app version (marketing version).
    pub app_version: Option<String>,
    /// Native build number.
    pub build: Option<String>,
    /// Identity of the embedded JS bundle (a hash or a release id; the phone has no OTA updates).
    pub js: Option<String>,
    pub protocol: Option<u32>,
    pub features: Vec<String>,
    pub requires: Vec<String>,
    pub reported_at: u64,
}

fn token(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty() && text.len() <= max && text.chars().all(|c| c.is_ascii_graphic()))
        .then(|| text.to_string())
}
fn names(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| token(v, 40))
        .take(32)
        .collect()
}

/// The phone's self-description from `params.client`, or `None` when there is none (an old
/// phone) or it is not an object. Unknown keys are ignored; bad values are dropped.
pub fn parse_client(params: &Value, now: u64) -> Option<ClientInfo> {
    let client = params.get("client").filter(|c| c.is_object())?;
    Some(ClientInfo {
        app_version: token(&client["app"], 32),
        build: token(&client["build"], 32),
        js: token(&client["js"], 64),
        protocol: client["protocol"].as_u64().and_then(|p| u32::try_from(p).ok()),
        features: names(&client["features"]),
        requires: names(&client["requires"]),
        reported_at: now,
    })
}

/// Checks the envelope's protocol version. The message names the side that is behind.
pub fn check_version(request_version: &Value, ours: u32) -> Result<(), String> {
    match request_version.as_u64() {
        Some(v) if v == u64::from(ours) => Ok(()),
        Some(v) if v < u64::from(ours) => Err(UPDATE_PHONE.into()),
        Some(_) => Err(UPDATE_DESKTOP.into()),
        None => Err(UPDATE_BOTH.into()),
    }
}

/// Before work is accepted: refuses a phone that has said it needs a feature this desktop
/// does not have. `info` is what the phone last reported (none for an old phone: nothing to
/// refuse). Only methods that change something are checked.
pub fn check_work(mutates: bool, info: Option<&ClientInfo>) -> Result<(), String> {
    if !mutates {
        return Ok(());
    }
    let Some(info) = info else { return Ok(()) };
    if let Some(missing) = info.requires.iter().find(|r| !DESKTOP_FEATURES.contains(&r.as_str())) {
        return Err(format!("{UPDATE_DESKTOP}: this phone needs \"{missing}\", which this version does not have"));
    }
    if let Some(protocol) = info.protocol {
        if protocol > crate::mobile_access::protocol_version() {
            return Err(UPDATE_DESKTOP.into());
        }
    }
    Ok(())
}

/// A phone decision on a tool approval must echo the digest the phone was shown. A phone that
/// sends none predates the feature: it is told to update, for this feature only.
pub const UPDATE_PHONE_TO_DECIDE: &str =
    "Update Ante on the phone to decide this approval; it can be decided on the Mac meanwhile";

pub fn desktop_report() -> Value {
    json!({"protocol": crate::mobile_access::protocol_version(), "features": DESKTOP_FEATURES})
}

// ---------------------------------------------------------------------------
// What a phone is told while an approval is waiting that only the desktop can decide.

pub const NEEDS_TAILSCALE: &str = "Needs approval on the desktop: this phone is not connected over Tailscale, which approving from the phone requires.";
pub const NEEDS_OPERATOR_LINK: &str = "Needs approval on the desktop: approving from the phone is off. Turn on \u{201c}Let your phone talk to your Ante Orchestrator\u{201d} (Operator link) in Settings \u{203a} Mobile on your Mac.";
pub const NEEDS_SCOPE: &str = "Needs approval on the desktop: this conversation runs with supervised access, which only the desktop approves.";

pub const NEEDS_DELEGATED: &str = "Needs approval on the desktop: this conversation delegates to other agents, whose approvals only the desktop decides.";

pub const NEEDS_STARTER: &str = "Needs approval on the desktop: this phone did not start the work that is running now.";

/// Whether this connection can decide approvals at all, and if not, the one missing condition.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalLink {
    Ok,
    /// A LAN connection: approvals are Tailscale-only.
    NeedsTailscale,
    /// Over Tailscale, but the owner has not turned on the operator link (it gates tool approvals).
    NeedsOperatorLink,
}

/// Marks each catalog session with where an approval its turn raises will be decided, so the
/// phone can say so while one of its approvals is pending. `link` is whether this connection can decide
/// approvals at all, and what is missing when it cannot. A session whose `phoneCap` is not `auto` (an Ante chat, or a folder outside
/// the listed projects) is the desktop's: the phone is not given more authority than its cap. While a turn runs, only the
/// `device` that started it decides (`Store::decide_as`); one started on the desktop is the desktop's.
pub fn annotate_approval_routes(catalog: &mut Value, link: ApprovalLink, device: &str) {
    let Some(sessions) = catalog["sessions"].as_array_mut() else { return };
    for session in sessions {
        let (route, reason) = if link == ApprovalLink::NeedsTailscale {
            ("desktop", Some(NEEDS_TAILSCALE))
        } else if link == ApprovalLink::NeedsOperatorLink {
            ("desktop", Some(NEEDS_OPERATOR_LINK))
        } else if session["phoneCap"].as_str() != Some("auto") {
            ("desktop", Some(NEEDS_SCOPE))
        } else if session["delegates"] == true {
            // Its own approvals could be the phone's, but its workers' are the desktop's
            // (`respond allow` for a delegated agent is desktop-only): say so before work starts.
            ("desktop", Some(NEEDS_DELEGATED))
        } else if session["busy"] == true && (session["turnOrigin"] != "phone" || session["turnDevice"].as_str() != Some(device)) {
            // The window that published the stage does not know which phone asks.
            if session["stage"]["approval"].is_object() {
                session["stage"]["approval"] = json!({"route": "desktop", "reason": NEEDS_STARTER});
            }
            ("desktop", Some(NEEDS_STARTER))
        } else {
            ("phone", None)
        };
        session["approvals"] = match reason {
            Some(reason) => json!({"route": route, "reason": reason}),
            None => json!({"route": route}),
        };
    }
}

/// Which phone started a turn is for this Mac alone.
pub fn without_turn_devices(mut catalog: Value) -> Value {
    for field in ["sessions", crate::desktop_compatibility::AGENTS] {
        for item in catalog[field].as_array_mut().into_iter().flatten() {
            if let Some(item) = item.as_object_mut() {
                item.remove("turnDevice");
            }
        }
    }
    catalog
}

// ---------------------------------------------------------------------------
// Structured errors

/// A stable code for a failure, from its message. Messages are never kept.
pub fn error_code(message: &str) -> &'static str {
    let m = message.to_ascii_lowercase();
    let has = |needle: &str| m.contains(needle);
    if has("update ante") {
        "version_mismatch"
    } else if has("revoked") || has("not paired") {
        "device_revoked"
    } else if has("requires tailscale") {
        "tailscale_required"
    } else if has("not shared with this phone") {
        "operator_link_off"
    } else if has("no ante window") || has("window is unavailable") || has("window closed") {
        "no_window"
    } else if has("too many unresolved phone commands") {
        "ledger_saturated"
    } else if has("outcome unknown") {
        "outcome_unknown"
    } else if has("did not run") {
        "not_run"
    } else if has("did not answer in time") || has("timed out") {
        "timeout"
    } else if has("is busy") || has("still handling") {
        "busy"
    } else if has("changed or expired") || has("no longer pending") {
        "approval_stale"
    } else if has("another device") {
        "approval_wrong_device"
    } else if has("only be decided on the desktop") || has("on the desktop") {
        "desktop_only"
    } else if has("command id") {
        "command_id"
    } else if has("disabled") {
        "access_disabled"
    } else {
        "other"
    }
}

/// An opaque, stable id for something that must not be named in a support bundle: the first
/// 12 hex digits of a salted SHA-256. The same input gives the same id within one bundle's
/// purpose (so records correlate), and nothing recovers the input.
pub fn opaque_id(kind: &str, value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"ante-diagnostics-v1\0");
    hasher.update(kind.as_bytes());
    hasher.update([0]);
    hasher.update(value.as_bytes());
    let digest = hasher.finalize();
    format!("{kind}-{}", digest.iter().take(6).map(|b| format!("{b:02x}")).collect::<String>())
}

#[derive(Clone, Debug)]
pub struct ErrorRecord {
    pub at: u64,
    pub code: &'static str,
    pub method: String,
    /// Where it stopped: admission (before work was accepted), dispatch or reply.
    pub stage: &'static str,
    pub device: Option<String>,
    pub command: Option<String>,
}

pub const ERRORS_KEEP: usize = 100;

pub fn push_error(errors: &mut VecDeque<ErrorRecord>, record: ErrorRecord) {
    errors.push_back(record);
    while errors.len() > ERRORS_KEEP {
        errors.pop_front();
    }
}

/// The stage an error stopped at, from its code: nothing was accepted for these.
pub fn error_stage(code: &str) -> &'static str {
    match code {
        "version_mismatch" | "device_revoked" | "tailscale_required" | "operator_link_off" | "no_window"
        | "busy" | "command_id" | "access_disabled" | "not_run" | "desktop_only" | "approval_stale"
        | "approval_wrong_device" | "ledger_saturated" => "admission",
        "timeout" | "outcome_unknown" => "reply",
        _ => "dispatch",
    }
}

pub fn error_json(record: &ErrorRecord) -> Value {
    json!({
        "at": crate::app_log::iso(record.at as i64),
        "code": record.code,
        "method": record.method,
        "stage": record.stage,
        "device": record.device,
        "command": record.command,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_mismatch_names_the_side_that_is_behind() {
        assert!(check_version(&json!(1), 1).is_ok());
        assert_eq!(check_version(&json!(1), 2).unwrap_err(), UPDATE_PHONE);
        assert_eq!(check_version(&json!(3), 2).unwrap_err(), UPDATE_DESKTOP);
        assert_eq!(check_version(&Value::Null, 1).unwrap_err(), UPDATE_BOTH);
        assert_eq!(check_version(&json!("1"), 1).unwrap_err(), UPDATE_BOTH);
    }

    #[test]
    fn a_phone_that_reports_nothing_is_never_refused_plain_work() {
        assert!(parse_client(&json!({}), 1).is_none());
        assert!(parse_client(&json!({"client": "x"}), 1).is_none());
        assert!(check_work(true, None).is_ok());
    }

    #[test]
    fn the_client_report_is_bounded_and_ignores_what_it_does_not_know() {
        let info = parse_client(
            &json!({"client": {
                "app": "1.2.0", "build": "57", "js": "abcdef0123", "protocol": 1,
                "features": ["stage", "toolApprovals", "has space", 7],
                "requires": [],
                "future": {"x": 1},
            }}),
            9,
        )
        .unwrap();
        assert_eq!(info.app_version.as_deref(), Some("1.2.0"));
        assert_eq!(info.build.as_deref(), Some("57"));
        assert_eq!(info.js.as_deref(), Some("abcdef0123"));
        assert_eq!(info.features, ["stage", "toolApprovals"]);
        assert_eq!(info.reported_at, 9);
        let long = "x".repeat(200);
        let info = parse_client(&json!({"client": {"app": long, "js": "a\nb"}}), 1).unwrap();
        assert!(info.app_version.is_none() && info.js.is_none());
    }

    #[test]
    fn a_phone_that_needs_a_feature_the_desktop_lacks_is_refused_before_work_is_accepted() {
        let info = parse_client(&json!({"client": {"requires": ["quantumLink"]}}), 1).unwrap();
        let error = check_work(true, Some(&info)).unwrap_err();
        assert!(error.starts_with(UPDATE_DESKTOP), "{error}");
        assert!(error.contains("quantumLink"));
        // Reads are never refused for it, and a feature the desktop has is fine.
        assert!(check_work(false, Some(&info)).is_ok());
        let ok = parse_client(&json!({"client": {"requires": ["stage"], "protocol": 1}}), 1).unwrap();
        assert!(check_work(true, Some(&ok)).is_ok());
        let newer = parse_client(&json!({"client": {"protocol": 99}}), 1).unwrap();
        assert_eq!(check_work(true, Some(&newer)).unwrap_err(), UPDATE_DESKTOP);
    }

    #[test]
    fn a_phone_is_told_that_tool_requests_come_whole() {
        let report = desktop_report();
        let features = report["features"].as_array().unwrap();
        assert!(features.contains(&json!("fullToolRequest")));
        // An old phone, which does not know the name, is still served.
        let old = parse_client(&json!({"client": {"features": ["toolApprovals"], "requires": ["stage"]}}), 1).unwrap();
        assert!(check_work(true, Some(&old)).is_ok());
    }

    #[test]
    fn a_phone_is_told_that_the_mode_it_showed_is_kept_to() {
        let report = desktop_report();
        assert!(report["features"].as_array().unwrap().contains(&json!("shownMode")));
        // It is offered, not asked for: a phone that never heard of it is still served.
        let old = parse_client(&json!({"client": {"features": ["toolApprovals"], "requires": ["stage"]}}), 1).unwrap();
        assert!(check_work(true, Some(&old)).is_ok());
        assert!(check_work(true, None).is_ok());
    }

    #[test]
    fn a_phone_is_told_that_an_answer_can_say_which_question_it_is_for() {
        assert!(desktop_report()["features"].as_array().unwrap().contains(&json!("askedQuestion")));
    }

    #[test]
    fn a_lead_that_delegates_says_its_approvals_need_the_desktop() {
        let mut catalog = json!({"sessions": [{"id": "lead", "phoneCap": "auto", "delegates": true}]});
        annotate_approval_routes(&mut catalog, ApprovalLink::Ok, "me");
        assert_eq!(catalog["sessions"][0]["approvals"], json!({"route": "desktop", "reason": NEEDS_DELEGATED}));
    }
    #[test]
    fn only_the_phone_that_started_the_running_turn_is_told_that_it_decides() {
        let waiting = json!({"name": "waiting_approval", "approval": {"route": "phone"}});
        let mut catalog = json!({(crate::desktop_compatibility::AGENTS): [{"id": "m", "turnDevice": "other"}], "sessions": [
            {"id": "mine", "phoneCap": "auto", "busy": true, "turnOrigin": "phone", "turnDevice": "me", "stage": waiting},
            {"id": "mac", "phoneCap": "auto", "busy": true, "turnOrigin": "desktop", "turnDevice": "me", "stage": waiting},
            {"id": "other-phone", "phoneCap": "auto", "busy": true, "turnOrigin": "phone", "turnDevice": "other", "stage": waiting},
            {"id": "unknown", "phoneCap": "auto", "busy": true, "turnOrigin": "phone"},
            // Nothing runs: the next turn is this phone's own.
            {"id": "idle", "phoneCap": "auto", "busy": false, "turnOrigin": "desktop"},
        ]});
        annotate_approval_routes(&mut catalog, ApprovalLink::Ok, "me");
        let desktop = json!({"route": "desktop", "reason": NEEDS_STARTER});
        let session = |at: usize| catalog["sessions"][at].clone();
        for at in [0, 4] {
            assert_eq!(session(at)["approvals"], json!({"route": "phone"}), "{at}");
        }
        assert_eq!(session(0)["stage"], waiting);
        for at in [1, 2, 3] {
            assert_eq!(session(at)["approvals"], desktop, "{at}");
        }
        assert_eq!((session(1)["stage"]["approval"].clone(), session(2)["stage"]["approval"].clone()), (desktop.clone(), desktop));
        assert!(session(3)["stage"].is_null());
        assert!(!without_turn_devices(catalog).to_string().contains("turnDevice"));
    }
    #[test]
    fn a_session_says_who_decides_its_approvals_before_the_phone_submits() {
        let mut catalog = json!({"sessions": [
            {"id": "a", "phoneCap": "auto"},
            {"id": "b", "phoneCap": "supervised"},
            {"id": "c"},
        ]});
        annotate_approval_routes(&mut catalog, ApprovalLink::Ok, "me");
        assert_eq!(catalog["sessions"][0]["approvals"], json!({"route": "phone"}));
        assert_eq!(catalog["sessions"][1]["approvals"]["route"], "desktop");
        assert_eq!(catalog["sessions"][1]["approvals"]["reason"], NEEDS_SCOPE);
        assert_eq!(catalog["sessions"][2]["approvals"]["route"], "desktop", "a missing cap fails closed");
        annotate_approval_routes(&mut catalog, ApprovalLink::NeedsOperatorLink, "me");
        assert_eq!(catalog["sessions"][0]["approvals"]["reason"], NEEDS_OPERATOR_LINK);
        annotate_approval_routes(&mut catalog, ApprovalLink::NeedsTailscale, "me");
        assert_eq!(catalog["sessions"][0]["approvals"]["reason"], NEEDS_TAILSCALE);
    }

    #[test]
    fn error_codes_carry_no_message_text_and_ids_are_opaque() {
        for (message, code) in [
            ("Update Ante on the phone", "version_mismatch"),
            ("Device revoked or not paired", "device_revoked"),
            ("requires Tailscale", "tailscale_required"),
            ("Outcome unknown: the desktop restarted", "outcome_unknown"),
            ("This request changed or expired since you saw it.", "approval_stale"),
            ("/Users/someone/secret-project is gone", "other"),
        ] {
            assert_eq!(error_code(message), code, "{message}");
        }
        let id = opaque_id("device", "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90");
        assert!(id.starts_with("device-") && id.len() == "device-".len() + 12);
        assert_eq!(id, opaque_id("device", "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90"));
        assert_ne!(id, opaque_id("command", "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90"));
        assert!(!id.contains("0b6f3f0e"));
    }

    #[test]
    fn the_error_ring_is_bounded() {
        let mut errors = VecDeque::new();
        for at in 0..(ERRORS_KEEP as u64 + 20) {
            push_error(&mut errors, ErrorRecord { at, code: "other", method: "m".into(), stage: "dispatch", device: None, command: None });
        }
        assert_eq!(errors.len(), ERRORS_KEEP);
        assert_eq!(errors.front().unwrap().at, 20);
    }
}
