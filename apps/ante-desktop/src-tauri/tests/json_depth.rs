//! Hostile JSON must be an error, never a crash (RUSTSEC-2026-0650 / 0649 / 0659).
//!
//! The phone link parses each request frame into a `serde_json::Value` before it looks at the method. With the
//! `raw_value` feature on (Tauri turns it on), serde_json before 1.0.157 restarted its recursion limit inside every
//! nested `$serde_json::private::RawValue` string, so a request of about 85 KB overflowed a worker thread's stack. A
//! stack overflow aborts the whole process, so the parse runs in a child: this test then fails instead of dying.

use std::process::Command;

const CHILD: &str = "ANTE_JSON_DEPTH_CHILD";

fn payload(layers: usize) -> String {
    let mut nested = "1".to_string();
    for _ in 0..layers {
        let text = format!("{}{nested}{}", "[".repeat(120), "]".repeat(120)).replace('\\', "\\u005c").replace('"', "\\u0022");
        nested = format!(r#"{{"$serde_json::private::RawValue":"{text}"}}"#);
    }
    nested
}

#[test]
fn nested_raw_values_do_not_overflow_the_stack() {
    if std::env::var_os(CHILD).is_some() {
        for layers in [80, 300] {
            let bytes = payload(layers).into_bytes();
            // The default stack of a Tokio worker thread.
            std::thread::Builder::new()
                .stack_size(2 * 1024 * 1024)
                .spawn(move || {
                    let _ = serde_json::from_slice::<serde_json::Value>(&bytes);
                })
                .expect("thread")
                .join()
                .expect("the parser returns");
        }
        return;
    }
    let out = Command::new(std::env::current_exe().expect("test binary"))
        .args(["--exact", "nested_raw_values_do_not_overflow_the_stack"])
        .env(CHILD, "1")
        .output()
        .expect("run the child");
    assert!(out.status.success(), "parsing nested raw values ended the process: {}\n{}", out.status, String::from_utf8_lossy(&out.stderr));
}
