//! Host-owned phone execution (docs/ante/HOST_EXECUTION_CONTRACT.md).
//!
//! Phone work runs in a workspace webview, through the same TypeScript harness adapters and
//! session store as the desktop's own turns. There is no second harness and no second store.
//! What used to stop phone work was the last window being destroyed: no webview, no owner, and
//! `lib.rs` reaped the harness children. This module holds the small rules that keep one owner:
//!
//! * **Owner on close.** While phone access is on, closing the last workspace window hides it
//!   instead of destroying it. The hidden webview stays the single owner of every session it
//!   had, keeps its harness children, claims requests (`mobile_ack`) and publishes its catalog.
//!   Quit (Cmd-Q) still quits; nothing here outlives the process.
//! * **Host identity.** One boot ID per process, in `workspace.list` (`host.bootId`), in the
//!   ack of every ledgered reply and in every watch frame. A phone that sees it change knows the
//!   process restarted (not merely reconnected) and that unanswered work is "Outcome unknown".
//! * **Ordered frames.** Every watch frame carries `host.seq`, counting from 1 per subscription.
//!   Frame 1 is the owner's full state (`snapshot: true`). A phone that sees a gap, or a boot
//!   ID it did not subscribe under, drops the stream and re-subscribes, which delivers a new
//!   authoritative snapshot. No events are replayed; the snapshot is the reconciliation.
use serde_json::{json, Value};
use std::sync::OnceLock;




/// This process's identity. A new value means Ante Desktop restarted.
pub fn boot_id() -> &'static str {
    static BOOT: OnceLock<String> = OnceLock::new();
    BOOT.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

/// Whether closing a workspace window should hide it and keep it as the phone's execution
/// owner rather than destroy it. Only the last workspace window is kept: with another one
/// open, the sessions it shows can be reopened there and the idle close stays a close.
pub fn keep_as_owner(phone_access_on: bool, other_workspace_windows: usize) -> bool {
    phone_access_on && other_workspace_windows == 0
}

/// Who runs phone work right now, for the phone's session info.
/// `owner`: `window` (a visible window), `hidden` (kept after the last close), or `none`.
pub fn host_report(name: &str, visible: usize, hidden: usize) -> Value {
    let owner = if visible > 0 {
        "window"
    } else if hidden > 0 {
        "hidden"
    } else {
        "none"
    };
    json!({"bootId": boot_id(), "name": name, "owner": owner})
}

/// The ordering state of one watch subscription.
#[derive(Debug, Default)]
pub struct Stream {
    sent: u64,
}

impl Stream {
    /// `frame` as it would go out next: stamped with this host and the next sequence number.
    /// Call `sent` once it was actually delivered, so a frame the phone refused ("busy") and
    /// the window sends again keeps its number.
    pub fn stamp(&self, frame: &Value) -> Value {
        let seq = self.sent + 1;
        let mut out = frame.clone();
        if let Some(object) = out.as_object_mut() {
            let mut host = json!({"bootId": boot_id(), "seq": seq});
            if seq == 1 {
                host["snapshot"] = json!(true);
            }
            object.insert("host".into(), host);
        }
        out
    }
    pub fn sent(&mut self) {
        self.sent += 1;
    }
    pub fn count(&self) -> u64 {
        self.sent
    }
}

/// Adds the host identity to a ledgered reply's `ack`.
pub fn stamp_ack(result: &mut Value) {
    if let Some(ack) = result.get_mut("ack").and_then(Value::as_object_mut) {
        ack.entry("bootId").or_insert(json!(boot_id()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_last_window_is_kept_and_only_while_phone_access_is_on() {
        assert!(keep_as_owner(true, 0));
        assert!(!keep_as_owner(true, 1));
        assert!(!keep_as_owner(false, 0));
    }

    #[test]
    fn the_boot_id_is_stable_within_a_process() {
        assert_eq!(boot_id(), boot_id());
        assert_eq!(boot_id().len(), 36);
    }

    #[test]
    fn the_host_report_names_the_owner() {
        assert_eq!(host_report("Mac", 1, 0)["owner"], "window");
        assert_eq!(host_report("Mac", 0, 1)["owner"], "hidden");
        assert_eq!(host_report("Mac", 0, 0)["owner"], "none");
        assert_eq!(host_report("Mac", 0, 1)["bootId"], boot_id());
    }

    #[test]
    fn frames_are_numbered_from_one_and_the_first_is_the_snapshot() {
        let mut stream = Stream::default();
        let first = stream.stamp(&json!({"turns": []}));
        assert_eq!(first["host"]["seq"], 1);
        assert_eq!(first["host"]["snapshot"], true);
        assert_eq!(first["host"]["bootId"], boot_id());
        assert_eq!(first["turns"], json!([]));
        // Refused ("busy"): the window sends it again under the same number.
        assert_eq!(stream.stamp(&json!({}))["host"]["seq"], 1);
        stream.sent();
        let second = stream.stamp(&json!({"changed": []}));
        assert_eq!(second["host"]["seq"], 2);
        assert!(second["host"].get("snapshot").is_none());
        // Not an object: left alone rather than invented.
        assert_eq!(stream.stamp(&json!("x")), json!("x"));
    }

    #[test]
    fn a_ledgered_ack_carries_the_boot_id_and_other_replies_are_untouched() {
        let mut acked = json!({"ack": {"stage": "accepted"}});
        stamp_ack(&mut acked);
        assert_eq!(acked["ack"]["bootId"], boot_id());
        let mut plain = json!({"sessionId": "s"});
        stamp_ack(&mut plain);
        assert!(plain.get("ack").is_none());
    }
}
