//! `ante-desktop mcp`: a stdio MCP server that serves the app-action catalog as
//! tools. It is a thin adapter over the same loopback request the `app` CLI
//! sends (`ANTE_DESKTOP_APP_ENDPOINT` / `ANTE_DESKTOP_APP_TOKEN`, inherited from the
//! Ante child environment). Newline-delimited JSON-RPC 2.0, as MCP stdio uses.
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

pub const TOOL_PREFIX: &str = "ante_desktop__";
const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const POLL_INTERVAL: Duration = Duration::from_secs(5);
const LIST_CHANGED: &str = "notifications/tools/list_changed";

/// The catalog last handed to the client via tools/list (`None` until the
/// client has listed). Shared by the reader and the poller thread.
#[derive(Default)]
pub struct ListState {
    listed: Mutex<Option<Vec<Value>>>,
}

impl ListState {
    fn record(&self, catalog: Vec<Value>) {
        *self.listed.lock().unwrap() = Some(catalog);
    }

    /// Fetches the live catalog and, when the client has listed and the
    /// catalog now differs, records it and returns the list_changed
    /// notification. A failed fetch never notifies (no flapping).
    pub fn check(&self, backend: &dyn Backend) -> Option<Value> {
        let live = backend.catalog().ok()?;
        let mut listed = self.listed.lock().unwrap();
        match listed.as_ref() {
            Some(previous) if *previous != live => {
                *listed = Some(live);
                Some(json!({"jsonrpc": "2.0", "method": LIST_CHANGED}))
            }
            _ => None,
        }
    }
}

/// What the server needs from the app: the catalog and a way to run an action.
pub trait Backend: Sync {
    /// The live catalog, or `Err` when there is no grant or the app is away.
    fn catalog(&self) -> Result<Vec<Value>, String>;
    /// Runs an action; `Ok` is the app's full `{ok,...}` reply, `Err` a
    /// transport or access failure message.
    fn call(&self, action: &str, input: &Value) -> Result<Value, String>;
}

pub struct LoopbackBackend;

impl Backend for LoopbackBackend {
    fn catalog(&self) -> Result<Vec<Value>, String> {
        let reply = self.call("app.catalog", &json!({}))?;
        reply
            .pointer("/result/actions")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| "catalog unavailable".to_string())
    }

    fn call(&self, action: &str, input: &Value) -> Result<Value, String> {
        let id = uuid::Uuid::new_v4().to_string();
        crate::control_cli::send(action, input, &id, true).map_err(|failure| failure.error)
    }
}

pub fn tool_name(action: &str) -> String {
    format!("{TOOL_PREFIX}{}", action.replace('.', "_"))
}

/// The built-in list used when no catalog can be fetched (no grant, offline).
pub fn static_catalog() -> Vec<Value> {
    crate::control_cli::app_actions()
        .iter()
        .map(|info| {
            json!({
                "name": info.name,
                "summary": format!("{} Run `ante-desktop app --help` or `app guide` for its fields.", info.summary),
                "inputSchema": {"type": "object", "additionalProperties": true},
                "mutates": info.mutates,
                "destructive": info.destructive,
            })
        })
        .collect()
}

fn tool_from_entry(entry: &Value) -> Option<Value> {
    let name = entry.get("name")?.as_str()?;
    let summary = entry.get("summary").and_then(Value::as_str).unwrap_or("");
    let mutates = entry.get("mutates").and_then(Value::as_bool).unwrap_or(true);
    let destructive = entry.get("destructive").and_then(Value::as_bool).unwrap_or(false);
    let schema = entry
        .get("inputSchema")
        .filter(|schema| schema.is_object())
        .cloned()
        .unwrap_or_else(|| json!({"type": "object"}));
    Some(json!({
        "name": tool_name(name),
        "title": name,
        "description": summary,
        "inputSchema": schema,
        "annotations": {
            "readOnlyHint": !mutates,
            "destructiveHint": destructive,
            "openWorldHint": false,
        },
    }))
}

fn catalog_or_static(backend: &dyn Backend) -> Vec<Value> {
    backend.catalog().unwrap_or_else(|_| static_catalog())
}

fn text_result(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn call_tool(backend: &dyn Backend, params: &Value) -> Value {
    let Some(tool) = params.get("name").and_then(Value::as_str) else {
        return text_result("Missing tool name".into(), true);
    };
    let arguments = match params.get("arguments") {
        None | Some(Value::Null) => json!({}),
        Some(value) if value.is_object() => value.clone(),
        Some(_) => return text_result("arguments must be an object".into(), true),
    };
    let (catalog, access_error) = match backend.catalog() {
        Ok(catalog) => (catalog, None),
        Err(error) => (static_catalog(), Some(error)),
    };
    let Some(action) = catalog
        .iter()
        .filter_map(|entry| entry.get("name").and_then(Value::as_str))
        .find(|name| tool_name(name) == tool)
    else {
        // No grant or the app is away: the real problem is access, not the name.
        return match access_error {
            Some(error) => text_result(error, true),
            None => text_result(format!("Unknown tool: {tool}"), true),
        };
    };
    match backend.call(action, &arguments) {
        Err(message) => text_result(message, true),
        Ok(reply) => {
            if reply.get("ok").and_then(Value::as_bool) == Some(true) {
                let result = reply.get("result").cloned().unwrap_or(Value::Null);
                text_result(result.to_string(), false)
            } else {
                text_result(reply.to_string(), true)
            }
        }
    }
}

/// Handles one JSON-RPC message. `None` means no reply (a notification).
pub fn handle_message(backend: &dyn Backend, state: &ListState, line: &str) -> Option<Value> {
    let message: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => return Some(rpc_error(Value::Null, -32700, "Parse error")),
    };
    let Some(object) = message.as_object() else {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    };
    let method = object.get("method").and_then(Value::as_str);
    let id = object.get("id").cloned();
    // Responses to us, and notifications, get no reply.
    let (Some(method), Some(id)) = (method, id) else {
        return None;
    };
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let version = requested
                .filter(|version| PROTOCOLS.contains(version))
                .unwrap_or(PROTOCOLS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": true}},
                "serverInfo": {"name": "ante-desktop", "version": env!("CARGO_PKG_VERSION")},
                "instructions": "Tools operate Ante Desktop. Read before you write; destructive tools only when the user asked. Run `ante-desktop app guide` for chapters.",
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            let catalog = catalog_or_static(backend);
            let tools: Vec<Value> = catalog.iter().filter_map(tool_from_entry).collect();
            state.record(catalog);
            json!({"tools": tools})
        }
        "tools/call" => call_tool(backend, &params),
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn serve(backend: &dyn Backend, input: impl BufRead, output: impl Write + Send) -> std::io::Result<()> {
    serve_with(backend, input, output, POLL_INTERVAL)
}

fn emit<W: Write>(output: &Mutex<W>, message: &Value) -> std::io::Result<()> {
    let mut out = output.lock().unwrap();
    writeln!(out, "{message}")?;
    out.flush()
}

/// Reads requests on the calling thread; a poller thread checks the catalog
/// every `poll` and emits `notifications/tools/list_changed`. All writes go
/// through one mutex so lines never interleave.
pub fn serve_with(
    backend: &dyn Backend,
    input: impl BufRead,
    output: impl Write + Send,
    poll: Duration,
) -> std::io::Result<()> {
    let state = ListState::default();
    let output = Mutex::new(output);
    let stop = (Mutex::new(false), Condvar::new());
    let stopped = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| loop {
            let (lock, cvar) = &stop;
            let guard = lock.lock().unwrap();
            let (guard, _) = cvar.wait_timeout_while(guard, poll, |done| !*done).unwrap();
            if *guard || stopped.load(Ordering::SeqCst) {
                break;
            }
            drop(guard);
            if let Some(note) = state.check(backend) {
                if emit(&output, &note).is_err() {
                    break;
                }
            }
        });
        let result = (|| -> std::io::Result<()> {
            for line in input.lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let is_call = line.contains("\"tools/call\"");
                if let Some(reply) = handle_message(backend, &state, &line) {
                    emit(&output, &reply)?;
                }
                if is_call {
                    if let Some(note) = state.check(backend) {
                        emit(&output, &note)?;
                    }
                }
            }
            Ok(())
        })();
        stopped.store(true, Ordering::SeqCst);
        *stop.0.lock().unwrap() = true;
        stop.1.notify_all();
        result
    })
}

/// Entry point for `ante-desktop mcp`.
pub fn run(_args: Vec<String>) -> i32 {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    match serve(&LoopbackBackend, stdin.lock(), stdout) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;


    struct Fake {
        catalog: Mutex<Option<Vec<Value>>>,
        reply: Result<Value, String>,
        calls: Mutex<Vec<(String, Value)>>,
    }
    impl Backend for Fake {
        fn catalog(&self) -> Result<Vec<Value>, String> {
            self.catalog.lock().unwrap().clone().ok_or_else(|| "none".into())
        }
        fn call(&self, action: &str, input: &Value) -> Result<Value, String> {
            self.calls.lock().unwrap().push((action.into(), input.clone()));
            self.reply.clone()
        }
    }
    fn fake(catalog: Option<Vec<Value>>, reply: Result<Value, String>) -> Fake {
        Fake { catalog: Mutex::new(catalog), reply, calls: Mutex::new(vec![]) }
    }
    fn ask(backend: &Fake, message: Value) -> Value {
        handle_message(backend, &ListState::default(), &message.to_string()).unwrap()
    }

    #[test]
    fn maps_names_and_annotations_from_the_catalog() {
        assert_eq!(tool_name("itemFolders.list"), "ante_desktop__itemFolders_list");
        let backend = fake(
            Some(vec![
                json!({"name":"sessions.list","summary":"List","inputSchema":{"type":"object"},"mutates":false,"destructive":false}),
                json!({"name":"sessions.delete","summary":"Del","inputSchema":{"type":"object"},"mutates":true,"destructive":true}),
            ]),
            Ok(json!({})),
        );
        let reply = ask(&backend, json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}));
        let tools = reply["result"]["tools"].as_array().unwrap();
        assert_eq!(tools[0]["name"], "ante_desktop__sessions_list");
        assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
        assert_eq!(tools[0]["annotations"]["destructiveHint"], false);
        assert_eq!(tools[1]["annotations"]["readOnlyHint"], false);
        assert_eq!(tools[1]["annotations"]["destructiveHint"], true);
    }

    #[test]
    fn without_a_grant_lists_the_static_tools_and_calls_report_the_access_error() {
        let message = "No Ante Desktop app connection. Start this agent turn in Ante Desktop.";
        let backend = fake(None, Err(message.into()));
        let reply = ask(&backend, json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}));
        let tools = reply["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|t| t["name"] == "ante_desktop__sessions_list"));
        assert!(tools.iter().any(|t| t["name"] == "ante_desktop__app_catalog"));
        let delete = tools.iter().find(|t| t["name"] == "ante_desktop__sessions_delete").unwrap();
        assert_eq!(delete["annotations"]["destructiveHint"], true);
        let list = tools.iter().find(|t| t["name"] == "ante_desktop__sessions_list").unwrap();
        assert_eq!(list["annotations"]["readOnlyHint"], true);
        let reply = ask(
            &backend,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ante_desktop__sessions_list","arguments":{}}}),
        );
        assert_eq!(reply["result"]["isError"], true);
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains("Start this agent turn in Ante Desktop"));
    }

    #[test]
    fn tools_call_forwards_the_action_and_wraps_results_and_errors() {
        let ok = fake(
            Some(vec![json!({"name":"notes.write","summary":"w","inputSchema":{},"mutates":true,"destructive":false})]),
            Ok(json!({"ok":true,"result":{"id":"n1"}})),
        );
        let reply = ask(
            &ok,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ante_desktop__notes_write","arguments":{"body":"hi"}}}),
        );
        assert_eq!(reply["result"]["isError"], false);
        assert_eq!(reply["result"]["content"][0]["text"], r#"{"id":"n1"}"#);
        assert_eq!(ok.calls.lock().unwrap()[0], ("notes.write".to_string(), json!({"body":"hi"})));

        let denied = fake(None, Ok(json!({"ok":false,"error":"Note was not found"})));
        let reply = ask(
            &denied,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"ante_desktop__notes_read","arguments":{"id":"x"}}}),
        );
        assert_eq!(reply["result"]["isError"], true);
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains("Note was not found"));

        let reply = ask(&denied, json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"nope"}}));
        assert_eq!(reply["result"]["isError"], true);
        assert_eq!(denied.calls.lock().unwrap().len(), 1, "unknown tool must not reach the app");
    }

    #[test]
    fn static_catalog_uses_generated_flags() {
        let catalog = static_catalog();
        let flag = |name: &str, key: &str| {
            catalog
                .iter()
                .find(|e| e["name"] == name)
                .map(|e| e[key].as_bool().unwrap())
                .unwrap()
        };
        assert!(!flag("markets.list", "mutates"));
        assert!(flag("automations.run", "mutates"));
        assert!(!flag("automations.run", "destructive"));
        assert!(flag("sessions.delete", "destructive"));
    }

    #[test]
    fn handshake_ping_notifications_and_errors() {
        let backend = fake(None, Ok(json!({})));
        let init = ask(&backend, json!({"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2024-11-05"}}));
        assert_eq!(init["id"], "a");
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["serverInfo"]["name"], "ante-desktop");
        let future = ask(&backend, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2099-01-01"}}));
        assert_eq!(future["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(ask(&backend, json!({"jsonrpc":"2.0","id":2,"method":"ping"}))["result"], json!({}));
        assert!(handle_message(&backend, &ListState::default(), r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
        assert!(handle_message(&backend, &ListState::default(), r#"{"jsonrpc":"2.0","id":9,"result":{}}"#).is_none());
        assert_eq!(ask(&backend, json!({"jsonrpc":"2.0","id":3,"method":"x/y"}))["error"]["code"], -32601);
        let bad = handle_message(&backend, &ListState::default(), "{nope").unwrap();
        assert_eq!(bad["error"]["code"], -32700);
        assert_eq!(bad["id"], Value::Null);
    }

    #[test]
    fn serve_frames_one_line_per_reply_and_skips_notifications() {
        let backend = fake(None, Ok(json!({})));
        let input = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n";
        let mut out = Vec::new();
        serve(&backend, &input[..], &mut out).unwrap();
        let lines: Vec<&str> = std::str::from_utf8(&out).unwrap().lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains(r#""id":1"#) && lines[1].contains(r#""id":2"#));
    }

    fn entry(name: &str) -> Value {
        json!({"name":name,"summary":"s","inputSchema":{"type":"object"},"mutates":false,"destructive":false})
    }

    #[test]
    fn advertises_list_changed() {
        let backend = fake(None, Ok(json!({})));
        let init = ask(&backend, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
        assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], true);
    }

    #[test]
    fn list_changed_only_when_the_catalog_differs_after_listing() {
        let backend = fake(Some(vec![entry("a.one")]), Ok(json!({})));
        let state = ListState::default();
        assert!(state.check(&backend).is_none(), "never listed: no notification");
        handle_message(&backend, &state, r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).unwrap();
        assert!(state.check(&backend).is_none(), "equal catalog: no notification");
        *backend.catalog.lock().unwrap() = Some(vec![entry("a.one"), entry("a.two")]);
        let note = state.check(&backend).expect("changed catalog notifies");
        assert_eq!(note["method"], "notifications/tools/list_changed");
        assert!(note.get("id").is_none());
        assert!(state.check(&backend).is_none(), "notifies once per change");
    }

    #[test]
    fn a_grant_appearing_after_a_static_listing_notifies() {
        let backend = fake(None, Ok(json!({})));
        let state = ListState::default();
        handle_message(&backend, &state, r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).unwrap();
        assert!(state.check(&backend).is_none(), "still no grant");
        *backend.catalog.lock().unwrap() = Some(vec![entry("a.one")]);
        assert!(state.check(&backend).is_some());
    }

    #[test]
    fn unknown_tool_without_a_grant_reports_the_access_error() {
        let backend = fake(None, Ok(json!({})));
        let reply = ask(&backend, json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ante_desktop__custom_thing","arguments":{}}}));
        assert_eq!(reply["result"]["isError"], true);
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("Unknown tool"), "{text}");
        assert_eq!(text, "none");
        let granted = fake(Some(vec![entry("a.one")]), Ok(json!({})));
        let reply = ask(&granted, json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"zzz","arguments":{}}}));
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains("Unknown tool"));
    }

    #[test]
    fn serve_emits_list_changed_after_a_tool_call_changes_the_catalog() {
        struct Shifting(Mutex<u32>);
        impl Backend for Shifting {
            fn catalog(&self) -> Result<Vec<Value>, String> {
                let n = *self.0.lock().unwrap();
                Ok((0..n).map(|i| entry(&format!("a.t{i}"))).collect())
            }
            fn call(&self, _: &str, _: &Value) -> Result<Value, String> {
                *self.0.lock().unwrap() += 1;
                Ok(json!({"ok":true,"result":{}}))
            }
        }
        let backend = Shifting(Mutex::new(1));
        let input = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"ante_desktop__a_t0\"}}\n";
        let mut out = Vec::new();
        serve_with(&backend, &input[..], &mut out, Duration::from_secs(3600)).unwrap();
        let lines: Vec<&str> = std::str::from_utf8(&out).unwrap().lines().collect();
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines[2].contains("notifications/tools/list_changed"));
    }
}
