//! The desktop executable also provides a small, JSON-only control client.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{json, Value};

const USAGE: &str = r#"Ante Desktop local control — supervise this orchestration run from the lead agent.

Usage: {exe} control ACTION [--json JSON | --input FILE|-] [--request-id ID]

Actions, with the JSON object each one takes:
  list      {}
            The run, every task with its status and latest result, and the
            harness/model IDs you may assign. Long results are trimmed to
            their end (resultTruncated, resultChars); get returns one whole.
  delegate  {"title":"Short title","harness":"<id from list>",
             "model":"<id from list>","prompt":"Self-contained instructions",
             "files":["src/feature"],"dependsOn":["<taskId>"]}
            Queue a worker and return its taskId, harness, model and
            decidedBy. "harness" and "model" are optional: with no model the
            run's default worker is used, then your own model, then the first
            model list allows for the harness. Optional "decidedBy"
            ("request", "rules", "roster" or "composer") and "decisionNote"
            say why you chose the model; the app checks the claim.
            "files" is the write scope: project-relative paths, where a
            directory covers its descendants and ["."] reserves the whole
            checkout. "dependsOn" holds taskIds that must be reviewed first.
  get       {"taskId":"..."}
            One task, including its whole latest result.
  wait      {"timeoutSeconds":20}
            Block until a task changes state, or until the timeout (0-25).
            Returns at once when paused, stopped, nothing is running or queued,
            or a result or silent worker (silentForMs) is still unread. Results
            read in full here or with get are not sent to you again.
  respond   {"taskId":"...","requestId":7,"decision":"allow"|"deny"}
            Answer an approval an agent is blocked on. Agents never prompt the
            user; list, get and wait report the prompt as that task's
            "needsInput", and it stays stopped until you decide.
  answer    {"taskId":"...","requestId":9,"answers":{"<questionId>":["<optionId>"]}}
            Answer a question an agent asked, or pass "skip":true instead of
            "answers". The question and its options come from needsInput.
  steer     {"taskId":"...","text":"..."}
            Redirect an agent that is still running, without discarding the
            work it has already done. Use this the moment you see it going
            the wrong way; message only lands once it has stopped.
  message   {"taskId":"...","text":"..."}
            Send a stopped worker another turn within its existing scope; it
            keeps its session, checkout and history.
  retry     {"taskId":"...","text":"...","files":["src/feature"]}
            Retry a stopped worker with corrected project-relative write
            scopes. Use this only when the additional files are required.
  cancel    {"taskId":"..."}
            Cancel a task, whether it is running or still queued.
  review    {"taskId":"..."}
            Accept a completed task's result.
  finish    {}
            End the run, once every task is accepted or cancelled.

Usual loop: list -> delegate ... -> wait or get -> steer an agent that drifts,
unblock one with respond or answer -> inspect the changes yourself -> message
for corrections -> review each task -> finish.

When paused, list, get and wait still return the reason and recovery steps.
Do not keep polling or retry mutations. Explain the pause and ask the user to
click Resume in Ante Desktop. Resume continues interrupted workers in their
retained checkouts. A policy-blocked worker remains stopped until message,
retry or cancel explicitly resolves it.

Output is one JSON line: {"ok":true,"result":...} or {"ok":false,"error":"..."}.
The exit code is 0 only when "ok" is true.

Input must be a JSON object; unknown fields are rejected rather than ignored.
--json takes it inline, --input FILE reads a file, --input - reads stdin.

Every call carries a request ID, and the run applies each ID at most once. A
failed response reports the ID it used whenever the outcome is unknown — a
timeout, say. Retry that exact call with --request-id ID; retrying a delegate
under a fresh ID instead would queue a second worker.

Tasks run inside the Ante Desktop app, not in this process. Exiting this CLI, or a
failure here, never cancels a task that was already accepted.

Ante Desktop sets ANTE_DESKTOP_CONTROL_ENDPOINT and ANTE_DESKTOP_CONTROL_TOKEN for the lead
agent's process only. They are already in your environment; never print them.
"#;

const ACTIONS: [&str; 12] = [
    "list", "delegate", "get", "steer", "message", "retry", "cancel", "wait", "review", "finish",
    "respond", "answer",
];
/// The built-in action list, generated from the TypeScript catalog by
/// `appActionsSnapshot.test.ts`. One source for this file's allow-list and
/// help and for the MCP server's no-grant fallback and hints.
const APP_ACTIONS_JSON: &str = include_str!("../../src/features/agent-app/model/appActions.json");

pub(crate) struct AppActionInfo {
    pub name: String,
    pub summary: String,
    pub mutates: bool,
    pub destructive: bool,
}

pub(crate) fn app_actions() -> &'static [AppActionInfo] {
    static TABLE: std::sync::OnceLock<Vec<AppActionInfo>> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let root: Value = serde_json::from_str(APP_ACTIONS_JSON).expect("appActions.json is valid");
        root.get("actions")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|entry| {
                        Some(AppActionInfo {
                            name: entry.get("name")?.as_str()?.to_string(),
                            summary: entry.get("summary")?.as_str()?.to_string(),
                            mutates: entry.get("mutates")?.as_bool()?,
                            destructive: entry.get("destructive")?.as_bool()?,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    })
}

pub(crate) fn app_action_names() -> Vec<&'static str> {
    app_actions().iter().map(|info| info.name.as_str()).collect()
}

/// Built-ins are a fixed list; plugin commands (`plugin.<id>.<command>`) come
/// from the app's catalog at run time, so the app decides whether they exist.
fn app_action_allowed(action: &str) -> bool {
    app_actions().iter().any(|info| info.name == action) || action.starts_with("plugin.") || action.starts_with("plugins.")
}

const APP_USAGE: &str = r#"Ante Desktop app access — use in a thread enabled by /operator.

Also: {exe} app guide [overview|sessions|notes|preview|workspace|plugins|apps|web|browse]
Also: app.catalog {}  Every action with its JSON Schema (built-ins and plugins).

Usage: {exe} app ACTION [--json JSON | --input FILE|-] [--request-id ID]

An Ante agent works on several projects: add "project":"<path or name>" to the
sessions.*, worktrees.* and folders.* actions to choose which one. It may be
left out when the agent has a single project.

Actions:
  models.list    {}  Available providers, models, settings and permission modes.
  sessions.list  {}  Project sessions with IDs, busy status, hasDraft and archived.
  sessions.read  {"sessionId":"...","before":"<turnId>","limit":3,"maxChars":1200}
                  Read up to 3 recent user/assistant exchanges. Tools and
                  reasoning are omitted. Omit before for the newest page;
                  pass nextBefore from a result for older exchanges. maxChars
                  caps each message (200-6000, default 1200).
  sessions.send  {"sessionId":"...","prompt":"...","notifyOnComplete":true}
                  Submit a follow-up to an idle session in this project.
                  A busy session is rejected. Reuse --request-id on retries.
                  Optional notifyOnComplete:true asks for a completion report
                  in the calling agent's chat. It waits until that agent is idle.
  sessions.draft {"sessionId":"...","prompt":"..."}
                  Save an unsent draft in an idle project session. Existing
                  drafts are preserved; send or remove one in Ante Desktop first.
                  Reuse --request-id on retries.
  sessions.start {"prompt":"...","harness":"ante","model":"ante:...",
                  "effort":"high","reveal":false,
                  "workspaceMode":"current","worktreeCwd":"<path>","draft":false,
                  "placement":"right",
                  "besideSessionId":"<visible session ID>"}
                  Start a session with the prompt. It waits in the sidebar,
                  under the calling session, until the user opens it. Set
                  reveal:true or placement right or down only when the user
                  asks to see it open; a split puts it beside a visible
                  session pane. A split defaults to the
                  calling session; besideSessionId chooses another visible
                  session in this project, including one just created. Set
                  draft:true to save the prompt unsent; no agent turn runs.
                  Otherwise the turn is submitted.
                  Submitted sessions notify the calling agent by default when
                  this turn completes, fails or is cancelled. The agent reviews
                  it and reports back once idle. Set notifyOnComplete:false
                  when the user asks not to receive a report. Drafts do not
                  notify; notifyOnComplete:true cannot be combined with draft:true.
                  Sessions monitored during the same agent turn form one group:
                  their results arrive together after every session stops.
                  The agent reviews the whole group and gives one combined report.
                  Rejected launches or follow-ups return a CLI error without
                  a later completion report. When an Ante agent successfully stops,
                  archives or deletes a monitored session, its pending report
                  for that session is dismissed; acknowledge the action in
                  the current reply. Other sessions' reports are kept.
                  Returns after creation/acceptance, not agent completion;
                  use its ID with folders.move immediately. Optional model,
                  effort, modelSettings, permission mode and workspace choice
                  use composer values. Set worktreeCwd to a path from
                  worktrees.list to choose a specific existing checkout, or
                  workspaceMode:"worktree" and optional worktreeBase to make
                  a new worktree with an automatic branch name. Omit
                  runtimeMode to inherit this
                  session's permission mode; set it to override. Run
                  models.list for allowed IDs. cwd is your project; no attachments.
  sessions.stop {"sessionId":"..."}
                  Stop a session's current turn and pause its queued messages.
                  The conversation and checkout are kept. Idle sessions are
                  unchanged. Reuse --request-id on retries.
  sessions.archive {"sessionId":"..."}
                  Stop the session if running, save its conversation, and
                  archive it. It can be restored from Ante Desktop's archive.
                  Open files, terminals and worktrees are kept.
                  Reuse --request-id on retries.
  sessions.delete {"sessionId":"..."}
                  Stop the session if running and permanently delete its
                  saved conversation. Open files, terminals and worktrees
                  are kept. Reuse --request-id on retries.
                  stop, archive and delete cannot target the calling session,
                  agent chats, habit runs or orchestration workers. Sessions
                  must belong to the chosen project.
  worktrees.list {}  Working copies in this project, with paths and branches.
  worktrees.create {"branch":"feature/name","base":"HEAD","existing":false}
                  Create a worktree on a named new branch from base (a branch
                  or ref). Set existing:true and omit base to use an existing
                  local branch. Pass the returned path as sessions.start's
                  worktreeCwd to start there.
  folders.list   {}  Folders in your current project.
  folders.move   {"sessionId":"...","folderId":"..."}
                  Or use "newFolderName":"Research" to create a folder.
  notes.list     {"limit":30,"offset":0}  Titles and short previews only.
                  notes.* work on kind "note" items; use items.* for to-dos
                  and tickets, folders, reminders and fields.
  notes.read     {"id":"..."}  Full body of one note.
  notes.write    {"title":"Plan","body":"Markdown","tags":["work"]}
                  Create a note linked to this session and project. Omit title
                  to derive it from the body. Use {"id":"...","body":"..."}
                  to edit an existing note; title and tags are also optional.
                  Omitted fields stay unchanged. Reuse --request-id on retries.
  items.schema   {}  Notes v2 setup: kinds (note, todo, ticket), the workspace's
                  statuses and priorities (id, name, order), the fields each
                  kind shows, and valid assignees ("me" or an Ante agent id).
                  Run it before setting status or priority.
  items.list     {"kind":"ticket","folder":"Work/Inbox","status":"In progress",
                  "project":"<path or name>","query":"text","limit":30}
                  All fields optional. Titles, status, priority, due and
                  reminder times, checklist progress; no bodies. folder is an
                  id, name or "A/B" path, or "root" for items outside folders.
  items.get      {"id":"..."}  One item in full, with body and checklist.
  items.create   {"kind":"ticket","title":"Fix the inbox","body":"Markdown",
                  "folder":"Work","tags":["bug"],"status":"Todo",
                  "priority":"High","assignee":"me","project":"<path or name>",
                  "remindAt":"2026-11-12T09:00:00-05:00",
                  "checklist":["Reproduce",{"text":"Fix","done":false}]}
                  kind and title are required. status and priority take a name
                  or id from items.schema; a ticket without status starts in the
                  first open status. remindAt and dueAt are epoch milliseconds
                  or ISO 8601 with a UTC offset (work out "tomorrow at 9" in the
                  user's local time yourself). Also: dueAt, done (to-do or
                  ticket), linkedSessionId. Created in your project unless
                  project names another. Reuse --request-id on retries.
  items.update   {"id":"...","status":"In progress",...}  Any create field.
                  Omitted fields stay unchanged; null clears folder, status,
                  priority, assignee, project, remindAt, dueAt. checklist
                  replaces the whole list. Changing remindAt re-arms the reminder.
  items.move     {"id":"...","folder":"Work"} or {"id":"...","status":"Done"}
                  Exactly one of folder (null or "root" for none) or status.
  items.delete   {"id":"..."}  The user is asked to confirm in the app, unless
                  you created the item in the last few minutes.
  itemFolders.list   {}  Item folders (nested) with id, name, parentId, path.
                  Separate from the session folders of folders.*.
  itemFolders.create {"name":"Work","parent":"<id, name or path>"}
  itemFolders.rename {"id":"...","name":"..."}
  artifacts.list {"limit":30,"offset":0}  Agent or habit only. Saved artifact titles.
  artifacts.read {"id":"..."}  Full content of one artifact.
  artifacts.write {"kind":"document","title":"PR review",
                   "summary":"Merge queue and blockers",
                   "body":"<complete Markdown>"}
                  Save a document and attach its card below your chat reply.
                  Artifacts are separate from Notes. Currently only kind "document"
                  (Markdown) is supported. Reply briefly; do not
                  repeat the document body in chat. Returns metadata only.
                  To revise, pass {"id":"...","body":"<updated Markdown>"};
                  omitted title stays unchanged. Reuse --request-id on retries.
  soul.read      {}  The agent's own conversation only. Current SOUL.md text and hash.
  soul.update    {"text":"<complete Markdown>","expectedHash":"<hash from soul.read>"}
                  Update your standing instructions only when the user asks.
                  Preserve the other instructions. If the file changed since
                  soul.read, read it again and reapply the requested changes.
                  Habit runs and other sessions cannot change an Ante agent's soul.
  memory.read    {"topic":"releases"}  Agent only. Without topic:
                  MEMORY.md, how much of it loads, and the topic names.
  memory.search  {"query":"release tags","since":"7d"}
                  Entries across MEMORY.md, topic notes and the archive that
                  share words with query, best first. since is a date or a
                  span (24h, 7d, 2w) and keeps dated entries from then on.
  memory.add     {"fact":"...","topic":"releases","until":"2026-11-01"}
                  Add one dated entry to MEMORY.md, or to a topic file when
                  topic is set. until is optional, for facts that expire.
                  Oldest entries move to the archive when MEMORY.md is full.
  memory.replace {"find":"text of the old entry","fact":"...","topic":"..."}
                  Strike the one entry containing find through and add fact.
  memory.remove  {"find":"text of the entry","topic":"..."}
                  Delete the one entry containing find, for a wrong entry.
  habits.list    {}  Agent only. Your habits: what each does, when it runs
                  next, and how its last run went.
  habits.add     {"name":"Morning CI check","instructions":"...",
                  "schedule":{"kind":"weekdays","time":"09:00"}}
                  Add only after the user agreed to it in this chat. kind is
                  hourly (with "minute"), daily, weekdays or weekly (with
                  "dayOfWeek", 0 = Sunday); time is local 24-hour HH:MM.
                  Each run is a hidden session that posts to this chat only
                  when it has something worth saying.
  habits.update  {"id":"...","name":"...","instructions":"...",
                  "schedule":{...},"enabled":false}  Change or pause one.
  habits.run     {"id":"..."}  Run one within a minute, to try it out.
  habits.remove  {"id":"..."}
  preview.open   {"url":"http://localhost:5173"}  Show a page in the docked
                  preview pane (opens it if needed). Only http(s) and file:
                  paths inside this session's folder.
  preview.state  {}  Pane url, title, loading, canGoBack, canGoForward.
  preview.screenshot {"path":"shots/home.png"}  PNG of the pane; path is
                  optional and must stay inside the session's folder (default
                  .ante/previews/preview-<time>.png). Returns the file path.
  preview.console {"since":0,"limit":100}  Console output and uncaught errors
                  from the current page: {entries:[{id,t,level,text}],next}.
                  Pass the previous "next" as since to read only new entries.
  chat.card      Agent or habit only. Post a card to the agent's chat:
                  {"type":"pr","repo":"owner/repo","number":123,"note":"..."}
                  {"type":"session","sessionId":"...","note":"..."}
                  {"type":"choices","options":["First choice","Second choice"]}
                  {"type":"habit","name":"...","instructions":"...",
                   "schedule":{"kind":"daily","time":"09:00"}}
                  choices accepts 1–4 options. A habit card is a suggestion;
                  the user must start it before it is scheduled.

The output is one JSON line: {"ok":true,"result":...} or {"ok":false,"error":"..."}.
Use --input - to pass JSON on stdin. Never print Ante Desktop credentials.
Keep the same --request-id when retrying a call after an uncertain result.
"#;

/// Quote for the shell the lead agent actually runs commands in, and only when
/// the path needs it. The path is absolute, so a leading slash means a POSIX
/// shell — where a backslash escapes rather than separates, and so is never
/// safe bare.
fn quoted(value: &str) -> String {
    if !value.starts_with('/') {
        return if value.contains([' ', '\t', '"']) {
            format!("\"{}\"", value.replace('"', ""))
        } else {
            value.into()
        };
    }
    if value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "._/-:".contains(c))
    {
        value.into()
    } else {
        format!("'{}'", value.replace('\'', r"'\''"))
    }
}

pub fn help() -> String {
    let exe = std::env::current_exe()
        .map(|path| quoted(&path.to_string_lossy()))
        .unwrap_or_else(|_| "ante-desktop".into());
    USAGE.replace("{exe}", &exe)
}

/// Help rendered from the app's own catalog when this process holds a grant;
/// the static text otherwise (offline, or no grant).
pub fn app_help_live() -> String {
    let have_grant =
        std::env::var_os("ANTE_DESKTOP_APP_ENDPOINT").is_some() && std::env::var_os("ANTE_DESKTOP_APP_TOKEN").is_some();
    if have_grant {
        if let Ok(value) = send("app.catalog", &json!({}), "help-catalog", true) {
            if let Some(entries) = value
                .pointer("/result/actions")
                .and_then(Value::as_array)
                .filter(|_| value.get("ok").and_then(Value::as_bool) == Some(true))
            {
                return render_catalog_help(entries);
            }
        }
    }
    app_help()
}

fn schema_sketch(schema: &Value) -> String {
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return "{}".into();
    };
    let fields: Vec<String> = properties
        .iter()
        .map(|(name, property)| {
            let kind = match property.get("type") {
                Some(Value::String(kind)) => kind.clone(),
                _ => "any".into(),
            };
            let mark = if required.contains(&name.as_str()) { "" } else { "?" };
            format!("\"{name}{mark}\":{kind}")
        })
        .collect();
    format!("{{{}}}", fields.join(","))
}

/// One line for the call shape and the summary beneath, for every catalog entry.
pub fn render_catalog_help(entries: &[Value]) -> String {
    let exe = std::env::current_exe()
        .map(|path| quoted(&path.to_string_lossy()))
        .unwrap_or_else(|_| "ante-desktop".into());
    let mut out = format!(
        "Ante Desktop app access (live catalog).\n\nUsage: {exe} app ACTION [--json JSON | --input FILE|-] [--request-id ID]\n       {exe} app guide [overview|sessions|notes|preview|workspace|plugins|apps|web]\n\n\"?\" marks an optional field. \"project\" is for Ante agents with several projects.\n\nActions:\n"
    );
    for entry in entries {
        let Some(name) = entry.get("name").and_then(Value::as_str) else { continue };
        let summary = entry.get("summary").and_then(Value::as_str).unwrap_or("");
        let mut flags = String::new();
        if entry.get("destructive").and_then(Value::as_bool) == Some(true) {
            flags.push_str(" [destructive]");
        } else if entry.get("mutates").and_then(Value::as_bool) == Some(true) {
            flags.push_str(" [mutates]");
        }
        let schema = entry.get("inputSchema").cloned().unwrap_or(Value::Null);
        out.push_str(&format!("  {name} {}{flags}\n      {summary}\n", schema_sketch(&schema)));
    }
    out.push_str("\nThe output is one JSON line: {\"ok\":true,\"result\":...} or {\"ok\":false,\"error\":\"...\"}.\nUse --input - to pass JSON on stdin. Never print Ante Desktop credentials.\nKeep the same --request-id when retrying a call after an uncertain result.\n");
    out
}

pub fn app_help() -> String {
    let exe = std::env::current_exe()
        .map(|path| quoted(&path.to_string_lossy()))
        .unwrap_or_else(|_| "ante-desktop".into());
    let mut text = APP_USAGE.replace("{exe}", &exe);
    // Actions added to the catalog appear here without a hand-written entry.
    let extra: Vec<&AppActionInfo> = app_actions()
        .iter()
        .filter(|info| !APP_USAGE.contains(&format!("\n  {} ", info.name)))
        .collect();
    if !extra.is_empty() {
        text.push_str("\nMore actions (from the app catalog; app.catalog has each input schema):\n");
        for info in extra {
            let flags = if info.destructive {
                " [destructive]"
            } else if info.mutates {
                " [changes]"
            } else {
                ""
            };
            text.push_str(&format!("  {}{flags}\n      {}\n", info.name, info.summary));
        }
    }
    text
}

enum Parsed {
    Help,
    Guide(Option<String>),
    Call(String, Value, String),
}

pub fn run(args: Vec<String>) -> i32 {
    run_mode(args, false)
}

/// `ante-desktop plugin-mcp <plugin-id> <server-name> <trust-hash>`: the
/// launcher Ante runs for a plugin's registered MCP server.
pub fn run_plugin_mcp(args: Vec<String>) -> i32 {
    crate::plugins::run_mcp_launcher(args)
}

pub fn run_app(args: Vec<String>) -> i32 {
    run_mode(args, true)
}

fn run_mode(args: Vec<String>, app_mode: bool) -> i32 {
    let parsed = match parse_args_for(&args, app_mode) {
        Ok(parsed) => parsed,
        Err(error) => {
            println!("{}", json!({"ok": false, "error": error}));
            return 1;
        }
    };
    let (action, input, request_id) = match parsed {
        Parsed::Help => {
            println!("{}", if app_mode { app_help_live() } else { help() });
            return 0;
        }
        Parsed::Guide(topic) => {
            return match crate::app_guide::guide(topic.as_deref()) {
                Ok(text) => {
                    print!("{text}");
                    0
                }
                Err(error) => {
                    println!("{}", json!({"ok": false, "error": error}));
                    1
                }
            };
        }
        Parsed::Call(action, input, request_id) => (action, input, request_id),
    };
    match send(&action, &input, &request_id, app_mode) {
        Ok(mut value) => {
            if value.get("ok").and_then(Value::as_bool) == Some(true) {
                println!("{value}");
                return 0;
            }
            value = with_retry_hint(value, &request_id);
            println!("{value}");
            1
        }
        Err(Failure { error, sent }) => {
            // The call may have reached the run even though its answer was
            // lost. Hand back the request ID so a retry cannot duplicate it.
            let mut response = json!({"ok": false, "error": error});
            if sent {
                response["requestId"] = json!(request_id);
                response["retryWith"] = json!(format!("--request-id {request_id}"));
            }
            println!("{response}");
            1
        }
    }
}

fn with_retry_hint(mut value: Value, request_id: &str) -> Value {
    // A denied app call never reached the executor. Repeating the same ID
    // cannot grant access, and suggesting it sends agents in loops.
    if value.get("retryable").and_then(Value::as_bool) == Some(false) {
        return value;
    }
    if let Some(object) = value.as_object_mut() {
        object
            .entry("requestId")
            .or_insert_with(|| json!(request_id));
        object
            .entry("retryWith")
            .or_insert_with(|| json!(format!("--request-id {request_id}")));
    }
    value
}

pub(crate) struct Failure {
    pub(crate) error: String,
    /// The request was already on the wire, so the run may have applied it.
    pub(crate) sent: bool,
}
fn unsent(error: impl Into<String>) -> Failure {
    Failure {
        error: error.into(),
        sent: false,
    }
}
fn sent(error: impl Into<String>) -> Failure {
    Failure {
        error: error.into(),
        sent: true,
    }
}

/// How long this client waits for an answer: a little longer than the app's
/// own per-request deadline (`control::request_deadline`), so the app's "busy"
/// reply normally arrives first; a hung app never holds an agent's tool call
/// open for longer than this.
pub(crate) fn client_timeout(action: &str) -> Duration {
    crate::control::request_deadline(action) + Duration::from_secs(4)
}

pub(crate) fn send(action: &str, input: &Value, request_id: &str, app_mode: bool) -> Result<Value, Failure> {
    let endpoint_key = if app_mode {
        "ANTE_DESKTOP_APP_ENDPOINT"
    } else {
        "ANTE_DESKTOP_CONTROL_ENDPOINT"
    };
    let token_key = if app_mode {
        "ANTE_DESKTOP_APP_TOKEN"
    } else {
        "ANTE_DESKTOP_CONTROL_TOKEN"
    };
    let endpoint = std::env::var(endpoint_key).map_err(|_| {
        unsent(if app_mode {
            "No Ante Desktop app connection. Start this agent turn in Ante Desktop."
        } else {
            "No Ante Desktop connection. Confirm the Orchestrator proposal in Ante Desktop first."
        })
    })?;
    let token = std::env::var(token_key)
        .map_err(|_| unsent("No Ante Desktop session credential. Start the agent from Ante Desktop."))?;
    let address: SocketAddr = endpoint
        .parse()
        .map_err(|_| unsent("Invalid Ante Desktop endpoint"))?;
    if !address.ip().is_loopback() {
        return Err(unsent("Ante Desktop control only connects to localhost"));
    }
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|error| {
            unsent(format!(
                "Cannot connect to Ante Desktop at {address}: {error}. The app may have restarted, or this agent's sandbox may be blocking localhost."
            ))
        })?;
    stream
        .set_read_timeout(Some(client_timeout(action)))
        .map_err(|e| unsent(e.to_string()))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| unsent(e.to_string()))?;
    writeln!(
        stream,
        "{}",
        json!({"token":token,"action":action,"input":input,"requestId":request_id,"namespace":if app_mode { "app" } else { "control" }})
    )
    .map_err(|e| sent(e.to_string()))?;
    let mut line = String::new();
    let max_response: u64 = if app_mode { 4_000_000 } else { 2_000_000 };
    BufReader::new(stream)
        .take(max_response + 1)
        .read_line(&mut line)
        .map_err(|e| sent(format!("{} ({e})", crate::control::BUSY_MESSAGE)))?;
    if line.is_empty() {
        // The app closed the connection without answering (its queue was full,
        // or it is shutting down).
        return Err(sent(crate::control::BUSY_MESSAGE));
    }
    if line.len() > max_response as usize {
        return Err(sent("Ante Desktop response is too large"));
    }
    serde_json::from_str(&line).map_err(|_| sent("Ante Desktop returned an invalid response"))
}

fn read_capped(mut source: impl Read) -> Result<String, String> {
    let mut raw = String::new();
    source
        .by_ref()
        .take(262_145)
        .read_to_string(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() > 262_144 {
        return Err("Input exceeds 256 KiB".into());
    }
    Ok(raw)
}

#[cfg(test)]
fn parse_args(args: &[String]) -> Result<Parsed, String> {
    parse_args_for(args, false)
}

fn parse_args_for(args: &[String], app_mode: bool) -> Result<Parsed, String> {
    let is_help = |value: &str| matches!(value, "help" | "--help" | "-h");
    let Some(action) = args.first() else {
        return Ok(Parsed::Help);
    };
    if is_help(action) {
        return Ok(Parsed::Help);
    }
    let action = action.clone();
    if app_mode && action == "guide" {
        return Ok(Parsed::Guide(args.get(1).cloned()));
    }
    let allowed = if app_mode {
        app_action_allowed(&action)
    } else {
        ACTIONS.contains(&action.as_str())
    };
    if !allowed {
        let names = if app_mode {
            app_action_names().join(", ")
        } else {
            ACTIONS.join(", ")
        };
        return Err(format!(
            "Unknown action: {action}. Use one of: {names}. Run {} --help.",
            if app_mode { "app" } else { "control" }
        ));
    }
    let mut input = None;
    let mut request_id = uuid::Uuid::new_v4().to_string();
    let mut index = 1;
    while index < args.len() {
        let flag = &args[index];
        // `control delegate --help` should explain the command, not fail.
        if is_help(flag) {
            return Ok(Parsed::Help);
        }
        if !flag.starts_with("--") {
            return Err(format!(
                "Unexpected argument: {flag}. Pass the JSON object as --json '<JSON>'."
            ));
        }
        let value = args.get(index + 1).ok_or_else(|| {
            format!("Missing value for {flag}. Run control --help for the argument list.")
        })?;
        match flag.as_str() {
            "--request-id" => request_id = value.clone(),
            "--json" | "--input" => {
                if input.is_some() {
                    return Err("Supply only one input".into());
                }
                let raw = if flag == "--json" {
                    if value.len() > 262_144 {
                        return Err("Input exceeds 256 KiB".into());
                    }
                    value.clone()
                } else if value == "-" {
                    read_capped(std::io::stdin())?
                } else {
                    read_capped(std::fs::File::open(value).map_err(|e| e.to_string())?)?
                };
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|e| format!("Invalid JSON: {e}. Pass one JSON object, e.g. --json '{{\"taskId\":\"...\"}}'."))?;
                if !parsed.is_object() {
                    return Err("Input must be a JSON object".into());
                }
                input = Some(parsed);
            }
            _ => {
                return Err(format!(
                    "Unknown option: {flag}. Supported: --json, --input, --request-id."
                ))
            }
        }
        index += 2;
    }
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("Invalid request ID".into());
    }
    if app_mode
        && !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("App request IDs may contain only letters, digits, - and _".into());
    }
    Ok(Parsed::Call(
        action,
        input.unwrap_or_else(|| json!({})),
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }
    fn call(values: &[&str]) -> Result<(String, Value, String), String> {
        match parse_args(&args(values))? {
            Parsed::Call(action, input, id) => Ok((action, input, id)),
            Parsed::Help | Parsed::Guide(_) => Err("help".into()),
        }
    }
    #[test]
    fn validates_inputs_without_invoking_a_shell() {
        let (_, input, id) = call(&[
            "delegate",
            "--json",
            r#"{"prompt":"$(touch nope) `hello`\nnext"}"#,
            "--request-id",
            "retry-1",
        ])
        .unwrap();
        assert_eq!(id, "retry-1");
        assert_eq!(input["prompt"], "$(touch nope) `hello`\nnext");
        assert!(call(&["delegate", "--json", "[]"]).is_err());
        assert!(call(&["delegate", "--json", "{}", "--json", "{}"]).is_err());
        assert!(call(&["unknown"]).is_err());
    }
    #[test]
    fn explains_help_and_malformed_invocations() {
        assert!(matches!(parse_args(&args(&[])), Ok(Parsed::Help)));
        assert!(matches!(parse_args(&args(&["--help"])), Ok(Parsed::Help)));
        // Agents commonly probe a subcommand for its own usage text.
        assert!(matches!(
            parse_args(&args(&["delegate", "--help"])),
            Ok(Parsed::Help)
        ));
        assert!(call(&["get", r#"{"taskId":"x"}"#])
            .unwrap_err()
            .contains("--json"));
        assert!(call(&["get", "--json"]).unwrap_err().contains("--help"));
        assert!(call(&["get", "--taskId", "x"])
            .unwrap_err()
            .contains("Unknown option"));
        assert!(call(&["get", "--json", "{taskId}"])
            .unwrap_err()
            .contains("Invalid JSON"));
    }
    #[test]
    fn help_names_every_action_and_the_real_executable() {
        let text = help();
        for action in ACTIONS {
            assert!(text.contains(action), "help omits {action}");
        }
        assert!(!text.contains("{exe}"));
        assert!(text.contains("--request-id"));
    }
    #[test]
    fn quotes_the_control_path_only_when_the_shell_needs_it() {
        assert_eq!(
            quoted("/Applications/AnteDesktop.app/Contents/MacOS/ante-desktop"),
            "/Applications/AnteDesktop.app/Contents/MacOS/ante-desktop"
        );
        assert_eq!(quoted("/Users/a b/Ante Desktop"), "'/Users/a b/Ante Desktop'");
        assert_eq!(quoted("C:\\Tools\\ante-desktop.exe"), "C:\\Tools\\ante-desktop.exe");
        assert_eq!(
            quoted("C:\\Program Files\\Ante Desktop\\ante-desktop.exe"),
            "\"C:\\Program Files\\Ante Desktop\\ante-desktop.exe\""
        );
        // A backslash escapes in a POSIX shell, so bare would rewrite the path.
        assert_eq!(quoted("/Users/a\\b/Ante Desktop"), "'/Users/a\\b/Ante Desktop'");
        assert_eq!(quoted("/Users/it's/Ante Desktop"), r"'/Users/it'\''s/Ante Desktop'");
    }
    #[test]
    fn app_mode_exposes_only_app_actions_and_safe_request_ids() {
        assert!(matches!(
            parse_args_for(&args(&["notes.list"]), true),
            Ok(Parsed::Call(_, _, _))
        ));
        for action in [
            "sessions.read",
            "sessions.send",
            "sessions.draft",
            "sessions.stop",
            "sessions.archive",
            "sessions.delete",
        ] {
            assert!(matches!(
                parse_args_for(&args(&[action, "--json", r#"{"sessionId":"other"}"#]), true),
                Ok(Parsed::Call(_, _, _))
            ));
            assert!(app_help().contains(action));
            assert!(parse_args_for(&args(&[action]), false).is_err());
        }
        assert!(app_help().contains("draft:true"));
        assert!(app_help().contains("inherit this"));
        assert!(parse_args_for(&args(&["delegate"]), true).is_err());
        assert!(
            parse_args_for(&args(&["sessions.start", "--request-id", "bad/id"]), true).is_err()
        );
        assert!(app_help().contains("notes.read"));
        assert!(app_help().contains("notes.write"));
        for action in [
            "items.list",
            "items.get",
            "items.create",
            "items.update",
            "items.move",
            "items.delete",
            "items.schema",
            "itemFolders.list",
            "itemFolders.create",
            "itemFolders.rename",
        ] {
            assert!(matches!(
                parse_args_for(&args(&[action]), true),
                Ok(Parsed::Call(_, _, _))
            ));
            assert!(app_help().contains(action));
            assert!(parse_args_for(&args(&[action]), false).is_err());
        }
        for action in [
            "worktrees.list",
            "worktrees.create",
            "artifacts.list",
            "artifacts.read",
            "artifacts.write",
        ] {
            assert!(matches!(
                parse_args_for(&args(&[action]), true),
                Ok(Parsed::Call(_, _, _))
            ));
            assert!(app_help().contains(action));
        }
        assert!(app_help().contains(r#""kind":"document""#));
        assert!(app_help().contains("Artifacts are separate from Notes"));
    }

    #[test]
    fn app_guide_and_plugin_actions_parse() {
        assert!(matches!(
            parse_args_for(&args(&["guide", "workspace"]), true),
            Ok(Parsed::Guide(Some(topic))) if topic == "workspace"
        ));
        assert!(matches!(parse_args_for(&args(&["guide"]), true), Ok(Parsed::Guide(None))));
        assert!(parse_args_for(&args(&["guide"]), false).is_err());
        assert!(matches!(
            parse_args_for(&args(&["plugin.hello.greet", "--json", r#"{"name":"x"}"#]), true),
            Ok(Parsed::Call(action, _, _)) if action == "plugin.hello.greet"
        ));
        assert!(parse_args_for(&args(&["plugin.hello.greet"]), false).is_err());
        assert!(parse_args_for(&args(&["app.catalog"]), true).is_ok());
    }

    #[test]
    fn help_renders_from_catalog_entries() {
        let entries = vec![
            json!({"name":"sessions.delete","summary":"Delete it.","mutates":true,"destructive":true,
                   "inputSchema":{"type":"object","properties":{"sessionId":{"type":"string"},"project":{"type":"string"}},"required":["sessionId"]}}),
            json!({"name":"plugin.hello.greet","summary":"Greet.","mutates":false,"destructive":false,"inputSchema":{"type":"object"}}),
        ];
        let text = render_catalog_help(&entries);
        assert!(text.contains(r#"sessions.delete {"sessionId":string,"project?":string} [destructive]"#));
        assert!(text.contains("plugin.hello.greet {}"));
        assert!(text.contains("guide"));
    }

    #[test]
    fn the_client_gives_up_just_after_the_app_would_and_says_the_app_is_busy() {
        assert_eq!(client_timeout("wait"), Duration::from_secs(39));
        assert_eq!(client_timeout("sessions.list"), Duration::from_secs(34));
        // The tool result for an unanswered request tells the agent what to do.
        assert!(crate::control::BUSY_MESSAGE.contains("busy/unresponsive"));
    }

    #[test]
    fn inactive_app_turn_does_not_suggest_retries() {
        let denied = with_retry_hint(json!({"ok":false,"retryable":false}), "id-1");
        assert!(denied.get("retryWith").is_none());
        assert!(denied.get("requestId").is_none());
        let uncertain = with_retry_hint(json!({"ok":false,"error":"timeout"}), "id-1");
        assert_eq!(uncertain["retryWith"], "--request-id id-1");
    }

    #[test]
    fn generated_list_carries_the_app_tools_in_help_and_parsing() {
        for action in ["markets.list", "markets.alerts.pause", "automations.run", "views.open", "menubar.get"] {
            assert!(app_action_names().contains(&action), "{action}");
            assert!(app_help().contains(action), "{action} missing from help");
            assert!(app_action_allowed(action));
        }
        assert!(app_action_names().len() > 47);
    }

    #[test]
    fn app_mode_exposes_preview_actions_without_eval() {
        for action in ["preview.open", "preview.state", "preview.screenshot", "preview.console"] {
            assert!(app_help().contains(action), "{action} missing from help");
            assert!(app_action_names().contains(&action));
        }
        assert!(!app_action_names().iter().any(|a| a.contains("eval")));
        assert!(matches!(
            parse_args_for(&args(&["preview.open", "--json", r#"{"url":"http://localhost:5173"}"#]), true),
            Ok(Parsed::Call(action, _, _)) if action == "preview.open"
        ));
        assert!(parse_args_for(&args(&["preview.eval"]), true).is_err());
    }

    #[test]
    fn app_mode_accepts_chat_cards_and_documents_every_type() {
        for input in [
            r#"{"type":"pr","repo":"owner/repo","number":123}"#,
            r#"{"type":"session","sessionId":"other"}"#,
            r#"{"type":"choices","options":["Review","Ship"]}"#,
            r#"{"type":"habit","name":"Check CI","instructions":"Check CI","schedule":{"kind":"daily","time":"09:00"}}"#,
        ] {
            assert!(matches!(
                parse_args_for(&args(&["chat.card", "--json", input]), true),
                Ok(Parsed::Call(action, parsed_input, _))
                    if action == "chat.card"
                        && parsed_input == serde_json::from_str::<Value>(input).unwrap()
            ));
        }
        assert!(parse_args_for(&args(&["chat.card"]), false).is_err());
        let help = app_help();
        assert!(help.contains("chat.card"));
        for kind in ["pr", "session", "choices", "habit"] {
            assert!(help.contains(&format!(r#""type":"{kind}""#)));
        }
    }

    #[test]
    fn app_mode_exposes_soul_actions_and_documents_requested_updates() {
        for (action, input) in [
            ("soul.read", r#"{}"#),
            (
                "soul.update",
                r##"{"text":"# Soul\n","expectedHash":"old-hash"}"##,
            ),
        ] {
            assert!(matches!(
                parse_args_for(&args(&[action, "--json", input]), true),
                Ok(Parsed::Call(parsed_action, parsed_input, _))
                    if parsed_action == action
                        && parsed_input == serde_json::from_str::<Value>(input).unwrap()
            ));
            assert!(parse_args_for(&args(&[action]), false).is_err());
            assert!(app_help().contains(action));
        }
        assert!(app_help().contains("only when the user asks"));
        assert!(app_help().contains("expectedHash"));
        assert!(app_help().contains("Habit runs and other sessions cannot change"));
    }
}
