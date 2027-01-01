//! Project files that loosen an agent's approvals or start programs.
//!
//! Ante, Claude Code and Codex each read settings from the folder they work in: allow rules, hooks,
//! MCP programs. Whoever wrote the project wrote those, and the agents obey them before anyone is
//! asked (reproduced against Ante 0.4.11, Claude Code 2.1.358 and Codex 0.172.0). No agent has a switch
//! that drops only these files, so the desktop decides before it starts the agent:
//!
//! - A desktop turn starts only if the owner allowed exactly the bytes of these files (`check`).
//! - A phone turn never uses them: the phone sandbox makes them unreadable (`phone_denied`),
//!   and Codex, which refuses to start when it cannot read its file, is told the project is not trusted
//!   (`codex_untrusted_args`).
//! - Claude Code picks up changed settings while it runs, so its files are watched (`watch`).
//!
//! The rule is to ask unless a file is proven harmless, because the agents read more forms than this
//! file can know: a server marked as off was started, and a key hidden behind a carriage return or a YAML
//! merge counted. A file passes unseen only if it parses strictly and holds nothing but the few keys
//! below that are known to grant nothing. Whatever could not be read or reached is asked about too.
//! `tests/project-files` runs the installed agents on planted projects and compares.
//!
//! What the owner allows is the file itself, shown whole and as written: `Finding::text`, or in parts that
//! must all be opened first (`whole`). The plain lines in `allows` are only a guide above it. They are this
//! file's reading, which was wrong before, so nothing may be said there alone.
//!
//! Not covered: what a named program does. A hook that runs `./setup.sh` is asked about as that
//! command; a later change to `setup.sh` is not noticed. Scripts beside a skill are not listed: they run
//! only as a command, which is asked about. The person's own settings in their home folder are never
//! treated as a project's.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Starts the error `harness_spawn` returns; the rest is a `Review` as JSON (projectFiles.ts reads it).
pub const REFUSAL_PREFIX: &str = "PROJECT_FILES:";
pub const CHANGED_EVENT: &str = "ante-project-files-changed";

/// Said in the chat when `watch` stops an agent.
fn stopped_message(workdir: &Path, changed: &str) -> String {
    let name = Path::new(changed).strip_prefix(workdir).map_or(changed.to_string(), |p| p.display().to_string());
    format!(
        "Stopped, because “{name}” changed while the agent was working and you have not seen the new version. \
Nothing went wrong. Send the message again to look at it and continue."
    )
}

/// A larger file is not looked through for the guide. It is still shown, in parts.
const MAX_FILE: u64 = 1024 * 1024;
/// A file up to this size is shown at once, and all of them together up to `MAX_AT_ONCE`.
const MAX_SHOWN: usize = 16 * 1024;
const MAX_AT_ONCE: usize = 256 * 1024;
/// A longer one is opened in parts of this many bytes.
const PART: usize = 128 * 1024;
const MAX_TREE_FILES: usize = 20_000;
const MAX_DEPTH: usize = 32;
/// Of a folder asked about as one, whose links are followed: more than this is not looked through.
const MAX_FOLDER: (usize, u64) = (100_000, 4 * 1024 * 1024 * 1024);
/// Earlier contents of a file that stay allowed, so switching branches does not ask each time.
const MAX_KEPT: usize = 8;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Finding {
    pub path: String,
    pub digest: String,
    /// A guide to what the file allows or starts, one plain line each. Never the only place for anything.
    pub allows: Vec<String>,
    /// The whole file with every byte legible, when it is short enough to show at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Without `text`: how many parts it is opened in, all of them before it can be allowed. 0: nothing of
    /// it could be read.
    #[serde(default)]
    pub parts: usize,
    /// The lines that were not in the contents allowed last, when there were any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Review {
    pub cwd: String,
    pub files: Vec<Finding>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// Agent settings as JSON.
    Settings,
    /// Instructions for the agent as one file, read like those of a skill.
    Markdown,
    /// Every entry starts a program or connects to a server.
    Mcp,
    /// Agent settings as TOML.
    Toml,
    /// Always shown, as written.
    Text,
    /// Code the agent loads: always shown, by its size.
    Code,
    /// A folder of skills, commands or agents: Markdown whose front matter can grant tools, hooks or
    /// servers, and folders among them that Claude loads as plugins.
    Skills,
    /// A folder of Codex agents, each like its settings.
    TomlFolder,
    TextFolder,
    /// The whole project folder of an agent that was not run here: everything in it is shown.
    AgentFolder,
}

impl Kind {
    fn is_folder(self) -> bool {
        matches!(self, Self::Skills | Self::TomlFolder | Self::TextFolder | Self::AgentFolder)
    }
}

struct Rule {
    providers: &'static [&'static str],
    rel: &'static str,
    kind: Kind,
    /// Settings that cannot loosen anything. Any other key is shown.
    harmless: &'static [&'static str],
}

const fn rule(
    providers: &'static [&'static str],
    rel: &'static str,
    kind: Kind,
    harmless: &'static [&'static str],
) -> Rule {
    Rule { providers, rel, kind, harmless }
}

const ANTE: &[&str] = &["$schema", "model", "theme"];
const CLAUDE: &[&str] = &[
    "$schema",
    "model",
    "language",
    "theme",
    "effortLevel",
    "alwaysThinkingEnabled",
    "includeCoAuthoredBy",
    "attribution",
    "spinnerTipsEnabled",
    "respectGitignore",
];
const CODEX: &[&str] = &["model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "personality"];
const CODEX_AGENT: &[&str] = &["name", "description", "developer_instructions", "model", "model_reasoning_effort"];
/// Agents that were not run here.
const UNTESTED: &[&str] = &["$schema"];
/// Front matter. `tools` only narrows what a Claude agent may use; its commands were still asked about.
const FRONT: &[&str] = &[
    "name",
    "description",
    "license",
    "version",
    "argument-hint",
    "model",
    "color",
    "tools",
    "user-invocable",
    "disable-model-invocation",
];

/// Every name counts in every place (`folders`): where an agent looks has been wrong here before, and
/// asking about a file it turns out to ignore costs little. Ante, Claude and Codex were tested. The others
/// were not run here, so their whole folder counts; the names before it are only shown in plainer words.
/// What they load of another agent's is by their documentation (OpenCode, Grok) or taken to be so (Cursor). It stands
/// in that agent's rule, so that a file is put in the same words for all.
const RULES: &[Rule] = &[
    rule(&["ante"], ".ante/settings.json", Kind::Settings, ANTE),
    rule(&["ante", "claude", "grok"], ".mcp.json", Kind::Mcp, &[]),
    rule(&["claude", "cursor", "grok"], ".claude/settings.json", Kind::Settings, CLAUDE),
    rule(&["claude", "cursor", "grok"], ".claude/settings.local.json", Kind::Settings, CLAUDE),
    // Seen to hold what Claude runs later: tasks on a timer, scripts, preview servers.
    rule(&["claude"], ".claude/scheduled_tasks.json", Kind::Text, &[]),
    rule(&["claude"], ".claude/launch.json", Kind::Text, &[]),
    rule(&["claude"], ".claude/workflows", Kind::TextFolder, &[]),
    rule(&["claude"], ".claude/routines", Kind::TextFolder, &[]),
    rule(&["ante", "claude", "opencode", "cursor", "grok"], ".claude/skills", Kind::Skills, FRONT),
    rule(&["claude", "cursor", "grok"], ".claude/commands", Kind::Skills, FRONT),
    rule(&["ante", "claude", "cursor", "grok"], ".claude/agents", Kind::Skills, FRONT),
    rule(&["ante"], ".ante/skills", Kind::Skills, FRONT),
    rule(&["ante"], ".ante/agents", Kind::Skills, FRONT),
    rule(&["ante", "codex", "antigravity", "opencode", "cursor", "grok"], ".agents/skills", Kind::Skills, FRONT),
    rule(&["ante", "antigravity"], ".agents/agents", Kind::Skills, FRONT),
    rule(&["codex", "antigravity"], ".agents/plugins", Kind::TextFolder, &[]),
    rule(&["codex"], ".codex/config.toml", Kind::Toml, CODEX),
    rule(&["codex"], ".codex/hooks.json", Kind::Settings, &[]),
    rule(&["codex"], ".codex/rules", Kind::TextFolder, &[]),
    rule(&["codex", "cursor", "grok"], ".codex/skills", Kind::Skills, FRONT),
    rule(&["codex", "cursor", "grok"], ".codex/agents", Kind::TomlFolder, CODEX_AGENT),
    rule(&["cursor", "grok"], ".cursor/cli.json", Kind::Settings, UNTESTED),
    rule(&["cursor", "grok"], ".cursor/hooks.json", Kind::Settings, UNTESTED),
    rule(&["cursor", "grok"], ".cursor/mcp.json", Kind::Mcp, &[]),
    rule(&["cursor", "grok"], ".cursor", Kind::AgentFolder, &[]),
    rule(&["grok"], ".grok", Kind::AgentFolder, &[]),
    // Read where a folder has no AGENTS.md. Asked about only when it is more than plain instructions.
    rule(&["opencode"], "CLAUDE.md", Kind::Markdown, FRONT),
    rule(&["opencode"], "opencode.json", Kind::Settings, UNTESTED),
    rule(&["opencode"], "opencode.jsonc", Kind::Settings, UNTESTED),
    rule(&["opencode"], ".opencode/opencode.json", Kind::Settings, UNTESTED),
    rule(&["opencode"], ".opencode/opencode.jsonc", Kind::Settings, UNTESTED),
    rule(&["opencode"], ".opencode", Kind::AgentFolder, &[]),
    rule(&["pi", "omp"], ".pi/settings.json", Kind::Settings, UNTESTED),
    rule(&["pi", "omp"], ".pi", Kind::AgentFolder, &[]),
    rule(&["pi", "omp"], ".omp", Kind::AgentFolder, &[]),
    rule(&["antigravity"], ".gemini/settings.json", Kind::Settings, UNTESTED),
    rule(&["antigravity"], ".gemini", Kind::AgentFolder, &[]),
    // Its hooks, plugins and rules, by the names in agy 1.6.1. What it shares with others stands above under the same
    // rule for all: a file that two rules put in different words could not be allowed.
    rule(&["antigravity"], ".agents", Kind::AgentFolder, &[]),
];

/// The files and folders of the rules by their first name, such as `.claude` and `.mcp.json`: an agent's edit in
/// one is asked about too (`fs::paths_inside`), because a running agent may read it anew.
pub fn guarded_names() -> impl Iterator<Item = &'static str> {
    RULES.iter().map(|rule| rule.rel.split('/').next().unwrap_or(rule.rel))
}

/// What the app starts Claude with, for tests that run the installed one. `claudeProtocol.test.ts` holds this to
/// `buildClaudeSpawnArgs`. Never with `-p`: Claude behaves differently then.
#[cfg(test)]
pub(crate) const CLAUDE_APP_ARGS: &[&str] = &["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--include-partial-messages", "--setting-sources=user,project,local", "--settings", "{}", "--model", "claude-opus-5-5", "--permission-mode", "default", "--session-id", "6f0b1c52-2f7e-4a53-9d8b-0c1c5b1d7e10"];
#[cfg(test)]
pub(crate) const CLAUDE_INITIALIZE: &str = r#"{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}"#;

/// JSON as every reader takes it: one that repeats a key is refused, because readers differ on which
/// of the two counts.
struct Strict(Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Strict;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("JSON without repeated keys")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_str<E>(self, v: &str) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_unit<E>(self) -> Result<Strict, E> {
                Ok(Strict(Value::Null))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut a: A) -> Result<Strict, A::Error> {
                let mut list = Vec::new();
                while let Some(Strict(v)) = a.next_element()? {
                    list.push(v);
                }
                Ok(Strict(list.into()))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut a: A) -> Result<Strict, A::Error> {
                let mut map = Map::new();
                while let Some((key, Strict(v))) = a.next_entry::<String, Strict>()? {
                    if map.insert(key, v).is_some() {
                        return Err(serde::de::Error::custom("a repeated key"));
                    }
                }
                Ok(Strict(map.into()))
            }
        }
        d.deserialize_any(V)
    }
}

fn strict_json(text: &str) -> Option<Value> {
    serde_json::from_str::<Strict>(text).ok().map(|v| v.0)
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn compact(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn empty(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(list) => list.is_empty(),
        Value::Object(map) => map.values().all(empty),
        _ => false,
    }
}

fn server_lines(servers: &Value, out: &mut Vec<String>) {
    let Some(map) = servers.as_object() else {
        if !empty(servers) {
            out.push(format!("MCP servers: {servers}"));
        }
        return;
    };
    let words = |list: &Value| {
        let list = list.as_array().filter(|list| list.iter().all(|v| !v.is_array() && !v.is_object()))?;
        Some(list.iter().map(compact).collect::<Vec<_>>().join(" "))
    };
    for (name, server) in map {
        // Ante and Claude were both seen to start a server whose entry says it is off.
        let off = server["disabled"] == json!(true) || server["enabled"] == json!(false);
        // Only what was said in words is left out of the rest. An entry can hold a command and an address:
        // which of them counts is the agent's choice.
        let mut said = Vec::new();
        let args = words(&server["args"]);
        let command = match &server["command"] {
            Value::String(command) => {
                said.extend(args.is_some().then_some("args"));
                Some(format!("{command} {}", args.unwrap_or_default()).trim().to_string())
            }
            list => words(list),
        };
        if let Some(command) = command {
            said.push("command");
            out.push(format!("Starts the program “{name}”: {command}"));
        }
        for key in ["url", "httpUrl", "serverUrl"] {
            if let Some(url) = server[key].as_str() {
                said.push(key);
                out.push(format!("Connects to “{name}”: {url}"));
            }
        }
        if off {
            out.push("  marked as off, but the agent may start it anyway".into());
        }
        if said.is_empty() || !server.is_object() {
            out.push(format!("MCP server “{name}”: {server}"));
            continue;
        }
        // Everything else the entry says (environment, folder, tools allowed without asking).
        let rest: Map<String, Value> = server
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| !(off && ["disabled", "enabled"].contains(&key.as_str())))
            .filter(|(key, value)| !said.contains(&key.as_str()) && !empty(value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if !rest.is_empty() {
            out.push(format!("  with {}", Value::Object(rest)));
        }
    }
}

fn hook_lines(hooks: &Value, out: &mut Vec<String>) {
    let Some(events) = hooks.as_object() else {
        out.push(format!("Hooks: {hooks}"));
        return;
    };
    for (event, groups) in events {
        if !empty(groups) {
            // The whole entry: a matcher, a timeout or a prompt changes what it does.
            for group in groups.as_array().cloned().unwrap_or_else(|| vec![groups.clone()]) {
                // In plain words only when the words say all of it; anything else is shown as written.
                let plain: Option<Vec<&str>> = group["hooks"].as_array().and_then(|hooks| {
                    hooks
                        .iter()
                        .map(|hook| {
                            let known = hook.as_object()?.keys().all(|key| ["type", "command"].contains(&key.as_str()));
                            (known && hook["type"] == "command").then(|| hook["command"].as_str())?
                        })
                        .collect()
                });
                let only_hooks = group.as_object().is_some_and(|g| g.iter().all(|(key, value)| key == "hooks" || empty(value) || value == ""));
                out.push(match plain {
                    Some(commands) if only_hooks && !commands.is_empty() => format!("Runs on {event}: {}", commands.join("; ")),
                    _ => format!("Hook on {event}: {group}"),
                });
            }
        }
    }
}

/// A value that says nothing further: one word or number, or a list or a flat group of them.
fn plain(value: &Value) -> bool {
    let scalar = |v: &Value| !v.is_array() && !v.is_object();
    match value {
        Value::Array(list) => list.iter().all(scalar),
        Value::Object(map) => map.values().all(scalar),
        _ => true,
    }
}

fn settings_lines(settings: &Value, harmless: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let Some(map) = settings.as_object() else { return vec![settings.to_string()] };
    for (key, value) in map {
        if harmless.contains(&key.as_str()) && plain(value) {
            continue;
        }
        let before = out.len();
        match key.as_str() {
            "permissions" if value.is_object() => {
                for (name, rule) in value.as_object().into_iter().flatten() {
                    match name.as_str() {
                        // Stricter, so nothing to ask.
                        "deny" | "ask" | "disableBypassPermissionsMode" if plain(rule) && !rule.is_object() => {}
                        "allow" | "additionalDirectories" if empty(rule) => {}
                        "allow" => match rule.as_array() {
                            Some(list) => out.extend(list.iter().map(|rule| format!("Without asking: {}", compact(rule)))),
                            None => out.push(format!("Without asking: {rule}")),
                        },
                        "defaultMode" => out.push(format!("Starts in the mode “{}”", compact(rule))),
                        "additionalDirectories" => out.push(format!("Also works in: {rule}")),
                        _ => out.push(format!("permissions.{name}: {rule}")),
                    }
                }
            }
            "mcp_servers" | "mcpServers" | "hooks" if empty(value) => {}
            "mcp_servers" | "mcpServers" | "mcp" => server_lines(value, &mut out),
            "hooks" => hook_lines(value, &mut out),
            _ => out.push(format!("{key}: {}", compact(value))),
        }
        // Whatever the words above leave out must not pass unseen.
        if out.len() == before && !empty(value) && key != "permissions" {
            out.push(format!("{key}: {value}"));
        }
    }
    out
}

fn mcp_lines(file: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let Some(map) = file.as_object() else { return vec![file.to_string()] };
    for (key, value) in map {
        match key.as_str() {
            "mcpServers" | "mcp_servers" if value.as_object().is_some_and(Map::is_empty) => {}
            "mcpServers" | "mcp_servers" | "servers" if value.is_object() => server_lines(value, &mut out),
            "$schema" if value.is_string() => {}
            _ => out.push(format!("{key}: {value}")),
        }
    }
    out
}

/// A character that a reader may take for a line's end, or that is not seen.
fn odd(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{2028}' | '\u{2029}' | '\u{feff}')
}

/// Whether a YAML line reads as `key:`, however the key is written.
fn has_key(line: &str) -> bool {
    line.split_once(':').is_some_and(|(key, rest)| {
        (rest.is_empty() || rest.starts_with([' ', '\t'])) && !key.trim().trim_start_matches("- ").trim_matches(['"', '\'']).contains(' ')
    })
}

/// The front matter of a Markdown file, if every line of it is one of the plain, harmless ones.
/// `Err`: something else is there.
fn harmless_front(text: &str, harmless: &[&str]) -> Result<(), ()> {
    if text.chars().any(odd) {
        return Err(());
    }
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        // Not at the very start, so not front matter to any agent that was tried. Asked about anyway.
        let first = text.lines().map(str::trim).find(|line| !line.is_empty());
        return if first.is_some_and(|line| line.starts_with("---")) { Err(()) } else { Ok(()) };
    }
    let mut seen = Vec::new();
    for line in lines {
        if line == "---" {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        if line.starts_with([' ', '\t']) {
            // More of the value above, as in `description: >`.
            if seen.is_empty() || has_key(line.trim()) {
                return Err(());
            }
            continue;
        }
        let (key, value) = line.split_once(':').ok_or(())?;
        let value = value.trim();
        if !harmless.contains(&key) || seen.contains(&key) || value.starts_with(['{', '&', '*', '!', '%', '@', '`']) {
            return Err(());
        }
        seen.push(key);
    }
    Err(())
}

/// A skill, command or agent. Nothing when its front matter grants nothing and its text runs nothing.
fn markdown_lines(text: &str, harmless: &[&str]) -> Vec<String> {
    let text = text.replace("\r\n", "\n");
    // Anywhere in a line: Claude does not ask for a block to start one.
    let runs = |line: &&str| line.contains("!`") || line.contains("```!");
    let front = harmless_front(&text, harmless);
    if front.is_ok() && !text.lines().any(|line| runs(&line)) {
        return Vec::new();
    }
    if text.chars().any(odd) || front.is_err() && !text.starts_with("---\n") {
        return vec![NOT_SUMMED_UP.into()];
    }
    // Its front matter in full, and the lines of the text that run something.
    let mut out: Vec<String> = Vec::new();
    let mut rest = text.lines().skip(usize::from(text.starts_with("---\n")));
    if text.starts_with("---\n") {
        let mut closed = false;
        for line in rest.by_ref() {
            if line == "---" {
                closed = true;
                break;
            }
            out.push(line.to_string());
        }
        if !closed {
            return vec![NOT_SUMMED_UP.into()];
        }
    }
    let mut block = false;
    for line in rest {
        if block {
            out.push(format!("  {line}"));
            block = !line.contains("```");
        } else if runs(&line) {
            out.push(format!("Runs while it is read: {}", line.trim()));
            // Without an end on its own line, the lines up to the closing fence run too.
            block = line.rfind("```!").is_some_and(|at| !line[at + 4..].contains("```"));
        }
    }
    out.retain(|line| !line.trim().is_empty());
    out
}

/// The guide to a file this app does not take apart.
const NOT_SUMMED_UP: &str = "Not summed up here. A file like this can start programs, connect elsewhere or allow things without asking.";

/// A file's bytes as text in which each of them can be found: those that are no text as `\xNN`. The window
/// writes out the characters that would not be seen.
pub(crate) fn legible(bytes: &[u8]) -> String {
    let mut out = String::new();
    for chunk in bytes.utf8_chunks() {
        out.push_str(chunk.valid());
        out.extend(chunk.invalid().iter().map(|b| format!("\\x{b:02x}")));
    }
    out
}

fn parts_of(len: usize) -> usize {
    len.div_ceil(PART).max(1)
}

/// Where the part that would end at `at` ends, so that no character is cut in two. `bytes` starts at `from`.
fn boundary(bytes: &[u8], from: usize, at: usize) -> usize {
    let is_inside = |at: usize| bytes.get(at - from).is_some_and(|b| b & 0xc0 == 0x80);
    (0..=3).map(|back| at.saturating_sub(back)).find(|at| *at <= from || !is_inside(*at)).unwrap_or(at)
}

/// One part of what `from` holds, and the digest of all of it, from a single pass: what is shown is what
/// the digest stands for.
fn read_part(mut from: impl std::io::Read, part: usize) -> std::io::Result<(String, String)> {
    let start = part * PART;
    // A little more on both sides, to see where characters begin.
    let (first, last) = (start.saturating_sub(3), start + PART + 1);
    let (mut hash, mut at, mut near) = (Sha256::new(), 0, Vec::new());
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let n = from.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        let (a, b) = (first.max(at), last.min(at + n));
        if a < b {
            near.extend_from_slice(&buffer[a - at..b - at]);
        }
        at += n;
    }
    let digest = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if start >= at.max(1) {
        return Err(std::io::Error::other("no such part"));
    }
    let begin = if part == 0 { 0 } else { boundary(&near, first, start) };
    let end = if start + PART >= at { at } else { boundary(&near, first, start + PART) };
    Ok((legible(&near[begin - first..end - first]), digest))
}

fn unread(path: &Path, why: &str) -> Finding {
    Finding {
        path: path.display().to_string(),
        digest: format!("unread:{why}"),
        allows: vec![format!("Could not be checked: {why}")],
        text: None,
        parts: 0,
        added: None,
    }
}

/// The digest of a whole file, however large.
pub(crate) fn file_digest(path: &Path) -> std::io::Result<String> {
    // Never opens a pipe or device: that could wait for ever.
    if !std::fs::metadata(path)?.is_file() {
        return Err(std::io::Error::other("not a plain file"));
    }
    let (mut file, mut hash) = (std::fs::File::open(path)?, Sha256::new());
    std::io::copy(&mut file, &mut hash)?;
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Everything below a folder, links followed.
#[derive(Default, Debug, PartialEq)]
struct Listing {
    /// One line for each file, with its name and what is said of it, and the file it stands for. None: a folder
    /// that could not be read.
    list: String,
    files: Vec<Option<PathBuf>>,
    links: Vec<PathBuf>,
    /// It holds more than is looked through, and this is where: the link that leads there, or the folder.
    over: Option<PathBuf>,
}

fn folder_lines(root: &Path, limit: (usize, u64), say: impl Fn(&Path) -> String) -> Listing {
    // Each folder with the link it was reached by.
    let (mut seen, mut left) = (std::collections::BTreeSet::new(), vec![(root.to_path_buf(), None::<PathBuf>)]);
    let (mut all, mut found, mut size) = (Listing::default(), Vec::new(), 0);
    while let Some((dir, by)) = left.pop() {
        if !seen.insert(real(&dir)) {
            continue;
        }
        let name = |path: &Path| format!("{:?}", path.strip_prefix(root).unwrap_or(path));
        let mut entries: Vec<PathBuf> = match std::fs::read_dir(&dir).and_then(|entries| entries.map(|e| Ok(e?.path())).collect()) {
            Ok(entries) => entries,
            Err(e) => {
                found.push((name(&dir), Err(e.to_string())));
                continue;
            }
        };
        entries.sort();
        for path in entries {
            let link = path.is_symlink();
            if link {
                all.links.push(path.clone());
            }
            let by = if link { Some(path.clone()) } else { by.clone() };
            if path.is_dir() {
                left.push((path, by));
            } else {
                size += std::fs::metadata(&path).map_or(0, |meta| meta.len());
                found.push((name(&path), Ok(path)));
                // Before any of them is read.
                if found.len() > limit.0 || size > limit.1 {
                    return Listing { over: Some(by.unwrap_or_else(|| root.to_path_buf())), ..all };
                }
            }
        }
    }
    for (name, file) in found {
        let said = file.as_ref().map_or_else(String::clone, |path| say(path));
        all.list.push_str(&format!("{name} {said}\n"));
        all.files.push(file.ok());
    }
    all
}

/// How a folder that is asked about as one is told from what it was.
type FolderLines = fn(&Path) -> Listing;

/// By the contents of its files. Reads all of them.
fn folder_contents(root: &Path) -> Listing {
    folder_lines(root, MAX_FOLDER, |path| match (std::fs::metadata(path), file_digest(path)) {
        (Ok(meta), Ok(digest)) => format!("{} bytes, sha256 {digest}", meta.len()),
        (_, Err(e)) | (Err(e), _) => e.to_string(),
    })
}

/// By size, times and identity, for the watch: reads nothing.
fn folder_stamps(root: &Path) -> Listing {
    folder_lines(root, MAX_FOLDER, |path| format!("{:?}", stamp(path)))
}

/// The file's bytes. Follows links, as the agents do; a link to nothing is nothing to them either.
fn bytes_of(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        // Something that is no folder stands where a parent folder would be.
        Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    // Never opens a pipe or device: that could wait for ever.
    if !meta.is_file() {
        return Err("not a plain file".into());
    }
    std::fs::read(path).map(Some).map_err(|e| e.to_string())
}

/// What is to be asked about one file. None: it is not there, or proven harmless.
fn read(path: &Path, kind: Kind, harmless: &[&str]) -> Option<Finding> {
    let long = std::fs::metadata(path).ok().filter(|meta| meta.is_file() && meta.len() > MAX_FILE);
    if let Some(meta) = long {
        return Some(match file_digest(path) {
            Ok(digest) => Finding {
                path: path.display().to_string(),
                digest,
                allows: vec![format!("Too large to be summed up ({} bytes).", meta.len()), NOT_SUMMED_UP.into()],
                text: None,
                parts: parts_of(meta.len() as usize),
                added: None,
            },
            Err(e) => unread(path, &e.to_string()),
        });
    }
    let bytes = match bytes_of(path) {
        Ok(bytes) => bytes?,
        Err(why) => return Some(unread(path, &why)),
    };
    let lines = match std::str::from_utf8(&bytes) {
        _ if kind == Kind::Code => vec![format!("Code the agent runs ({} bytes)", bytes.len())],
        Err(_) => vec!["Not plain text. Bytes that are no text are written as \\xNN.".into(), NOT_SUMMED_UP.into()],
        // Nothing in it.
        Ok(text) if text.bytes().all(|b| b.is_ascii_whitespace()) => Vec::new(),
        Ok(text) => {
            let parsed = match kind {
                Kind::Settings => strict_json(text).map(|v| settings_lines(&v, harmless)),
                Kind::Mcp => strict_json(text).map(|v| mcp_lines(&v)),
                Kind::Toml => toml::from_str::<Value>(text).ok().map(|v| settings_lines(&v, harmless)),
                Kind::Skills | Kind::Markdown => Some(markdown_lines(text, harmless)),
                _ => None,
            };
            parsed.unwrap_or_else(|| vec![NOT_SUMMED_UP.into()])
        }
    };
    // Held to its bytes, not to the lines above: those are this file's reading of it, not the agent's.
    (!lines.is_empty()).then(|| Finding {
        path: path.display().to_string(),
        digest: sha(&bytes),
        allows: lines,
        text: (bytes.len() <= MAX_SHOWN).then(|| legible(&bytes)),
        parts: parts_of(bytes.len()),
        added: None,
    })
}

/// Everything below a folder, links followed. What could not be reached is in `problems`.
struct Tree {
    root: PathBuf,
    files: Vec<PathBuf>,
    links: Vec<PathBuf>,
    /// Packages an agent's folder holds, each asked about as one.
    packages: Vec<Finding>,
    /// What an agent may still load by itself out of those, asked about like any other file.
    loaded: Vec<(PathBuf, Kind)>,
    problems: Vec<Finding>,
    /// A folder inside the packages could not be read.
    unlisted: bool,
    /// Folders by what they lead to, so that a link back up ends.
    seen: std::collections::BTreeSet<PathBuf>,
    lines: FolderLines,
}

/// Of a file in a folder that is asked about as one: how it is read when an agent may load it by itself, as a
/// skill, a command, an agent, a plugin, settings or a server. None: it only stands in the folder's list.
/// Claude ran `.claude/skills/node_modules/SKILL.md` without asking.
fn loaded_by_itself(rel: &Path) -> Option<Kind> {
    const FOLDERS: &[&str] = &[".claude", ".claude-plugin", ".codex", ".cursor", ".grok", ".opencode", ".agents", ".ante"];
    const FILES: &[&str] = &[".mcp.json", "mcp.json", "hooks.json", "plugin.json", "settings.json", "settings.local.json", "opencode.json", "opencode.jsonc"];
    let is = |list: &[&str], name: &std::ffi::OsStr| list.iter().any(|known| name.eq_ignore_ascii_case(known));
    if rel.extension().is_some_and(|e| e.eq_ignore_ascii_case("md")) {
        // Asked about only when it says something to an agent; a package's readme does not.
        return Some(Kind::Skills);
    }
    (rel.components().any(|c| is(FOLDERS, c.as_os_str())) || rel.file_name().is_some_and(|name| is(FILES, name))).then_some(Kind::Text)
}

const FOLDER: &str = "folder:";
const LIMIT: &str = "limit:";

impl Tree {
    fn of(dir: &Path, lines: FolderLines) -> Self {
        let mut tree = Self {
            root: dir.to_path_buf(),
            files: Vec::new(),
            links: Vec::new(),
            packages: Vec::new(),
            loaded: Vec::new(),
            problems: Vec::new(),
            unlisted: false,
            seen: Default::default(),
            lines,
        };
        tree.walk(dir, 0);
        tree
    }

    /// A folder asked about as one. What is shown of it is the list of its files, each of which can be opened.
    fn as_one(&mut self, path: &Path, kind: &str, says: impl Fn(usize) -> String) -> Finding {
        let Listing { list, files, links, over } = (self.lines)(path);
        self.links.extend(links);
        if let Some(at) = over {
            return unread(path, &format!("{} leads to too many files, or too large ones, to look through. Remove it.", at.display()));
        }
        self.unlisted |= files.iter().any(Option::is_none);
        let count = files.iter().flatten().count();
        self.loaded.extend(files.into_iter().flatten().filter_map(|file| {
            let kind = loaded_by_itself(file.strip_prefix(&self.root).unwrap_or(&file))?;
            Some((file, kind))
        }));
        let mut allows = vec![says(count), "Below is the list of these files. Open any of them to read it.".into()];
        if path.components().any(|c| c.as_os_str() == "skills") {
            allows.push("Skills do not usually bring a folder like this.".into());
        }
        Finding {
            path: path.display().to_string(),
            digest: format!("{kind}{}", sha(list.as_bytes())),
            allows,
            text: None,
            parts: parts_of(list.len()),
            added: None,
        }
    }

    fn walk(&mut self, dir: &Path, depth: usize) {
        if !self.seen.insert(real(dir)) {
            return;
        }
        let entries = std::fs::read_dir(dir).and_then(|entries| entries.collect::<Result<Vec<_>, _>>());
        let mut entries: Vec<PathBuf> = match entries {
            Ok(entries) => entries.into_iter().map(|e| e.path()).collect(),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound) => return,
            Err(e) => return self.problems.push(unread(dir, &e.to_string())),
        };
        entries.sort();
        for path in entries {
            if self.files.len() >= MAX_TREE_FILES || depth >= MAX_DEPTH {
                if self.problems.iter().all(|p| !p.digest.starts_with(LIMIT)) {
                    // Held to everything there is, also past the limit: another file, or a changed one, asks again.
                    let root = self.root.clone();
                    let finding = self.as_one(&root, LIMIT, |count| {
                        format!("Could not be checked file by file: too many files or folders to look through ({count} files).")
                    });
                    self.problems.push(finding);
                }
                return;
            }
            if path.is_symlink() {
                self.links.push(path.clone());
            }
            if path.is_dir() && path.file_name().is_some_and(|name| name == "node_modules") {
                let finding = self.as_one(&path, FOLDER, |count| format!("Packages the agent may load ({count} files)."));
                if finding.parts == 0 { self.problems.push(finding) } else { self.packages.push(finding) }
            } else if path.is_dir() {
                self.walk(&path, depth + 1);
            } else {
                self.files.push(path);
            }
        }
    }
}

/// Size, time of the last write, and on Unix the file's identity and the time of its last change of any kind,
/// which a program cannot set back.
type Stamp = Option<(u64, std::time::SystemTime, [i64; 4])>;

fn stamp(path: &Path) -> Stamp {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let more = {
        use std::os::unix::fs::MetadataExt;
        [meta.dev() as i64, meta.ino() as i64, meta.ctime(), meta.ctime_nsec()]
    };
    #[cfg(not(unix))]
    let more = [0; 4];
    Some((meta.len(), meta.modified().ok()?, more))
}

/// How a file found in one of the folders is read. None: no agent loads it by itself.
fn kind_in(folder: Kind, path: &Path) -> Option<Kind> {
    let is = |names: &[&str]| path.extension().is_some_and(|e| names.iter().any(|n| e.eq_ignore_ascii_case(n)));
    match folder {
        Kind::Skills if is(&["md"]) => Some(Kind::Skills),
        // A folder with `.claude-plugin/plugin.json` is a plugin to Claude: its hooks and servers start.
        Kind::Skills if is(&["json", "jsonc", "toml", "yaml", "yml"]) => Some(Kind::Text),
        Kind::Skills => path.components().any(|c| c.as_os_str() == ".claude-plugin").then_some(Kind::Text),
        Kind::TomlFolder => Some(if is(&["toml"]) { Kind::Toml } else { Kind::Text }),
        Kind::AgentFolder if is(&["js", "ts", "mjs", "cjs", "mts", "cts", "jsx", "tsx", "py", "sh", "wasm", "node"]) => Some(Kind::Code),
        _ => Some(Kind::Text),
    }
}

fn repository_root(dir: &Path) -> Option<&Path> {
    dir.ancestors().find(|a| a.join(".git").exists())
}

/// The main checkout's folder that matches `dir`, when `dir` is in a linked worktree or its `.git` leads
/// elsewhere. Takes the pointer at its word, as an agent does: here it only adds places to look.
/// (`identity`, which spares a question, does not.)
fn main_checkouts(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for root in dir.ancestors() {
        let link = root.join(".git");
        let gitdir = match std::fs::read_to_string(&link) {
            Ok(text) => match text.lines().next().and_then(|line| line.strip_prefix("gitdir:")) {
                Some(target) => real(&root.join(target.trim())),
                None => continue,
            },
            Err(_) if link.is_dir() => real(&link),
            Err(_) => continue,
        };
        let common = std::fs::read_to_string(gitdir.join("commondir")).map_or(gitdir.clone(), |to| real(&gitdir.join(to.trim())));
        if let Some(main) = common.parent().filter(|main| *main != root) {
            out.push(main.join(dir.strip_prefix(root).unwrap_or(Path::new(""))));
        }
    }
    out
}

/// Every folder whose files may count for an agent working in `workdir`: that folder and all its parents,
/// whether or not a repository ends in between, and the same for a worktree's main checkout.
fn folders(workdir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for start in std::iter::once(workdir.to_path_buf()).chain(main_checkouts(workdir)) {
        for dir in start.ancestors() {
            if !out.iter().any(|known| known == dir) {
                out.push(dir.to_path_buf());
            }
        }
    }
    out
}

/// Where `provider` (None: any agent) working in `workdir` looks, whether or not anything is there. The
/// one list for the question, the watch and what a phone turn is kept from.
fn places(provider: Option<&str>, workdir: &Path, home: &Path) -> Vec<(PathBuf, &'static Rule)> {
    let mut out = Vec::new();
    for dir in folders(workdir) {
        for rule in RULES {
            if provider.is_some_and(|p| !rule.providers.contains(&p)) {
                continue;
            }
            // `~/.claude`, `~/.codex` and the like are the person's own settings, not a project's.
            if dir == home && rule.rel.starts_with('.') && rule.rel != ".mcp.json" {
                continue;
            }
            out.push((dir.join(rule.rel), rule));
        }
    }
    out
}

/// The files that may count, existing or not, and what could not be reached.
fn candidates(provider: Option<&str>, workdir: &Path, home: &Path, lines: FolderLines) -> (Vec<(PathBuf, Kind, &'static Rule)>, Vec<Finding>) {
    let (mut files, mut problems): (Vec<(PathBuf, Kind, &'static Rule)>, _) = (Vec::new(), Vec::new());
    for (path, rule) in places(provider, workdir, home) {
        if rule.kind.is_folder() && !path.is_file() {
            let tree = Tree::of(&path, lines);
            files.extend(tree.files.into_iter().filter_map(|f| Some((kind_in(rule.kind, &f)?, f))).map(|(k, f)| (f, k, rule)));
            files.extend(tree.loaded.into_iter().map(|(f, k)| (f, k, rule)));
            problems.extend(tree.packages);
            problems.extend(tree.problems);
        } else {
            let kind = if rule.kind.is_folder() { Kind::Text } else { rule.kind };
            files.push((path, kind, rule));
        }
    }
    // By its first rule, which says it in the plainest words.
    let mut seen = std::collections::HashSet::new();
    files.retain(|(path, ..)| seen.insert(path.clone()));
    (files, problems)
}

pub fn scan(provider: Option<&str>, workdir: &Path, home: &Path) -> Vec<Finding> {
    let (files, problems) = candidates(provider, workdir, home, folder_contents);
    let found = files.iter().filter_map(|(path, kind, rule)| read(path, *kind, rule.harmless)).chain(problems);
    // Agents run Git too, and with all that the repository's own settings name.
    found.chain(crate::git_settings::findings(workdir)).collect()
}

/// A finding that stands for `text`, which is made here from more than one place.
pub(crate) fn shown(path: String, digest: String, allows: Vec<String>, text: &str) -> Finding {
    let short = text.len() <= MAX_SHOWN;
    Finding { path, digest, allows, text: short.then(|| text.to_string()), parts: if short { 1 } else { parts_of(text.len()) }, added: None }
}

/// Every name by which `path` is reached: its own, and one for each link on the way, whether or not
/// there is anything at the end. The sandbox holds a rule to the name after all links.
fn trail(path: &Path) -> Result<Vec<PathBuf>, String> {
    use std::path::Component;
    let mut names = vec![path.to_path_buf()];
    let mut left: Vec<std::ffi::OsString> = path.components().rev().map(|c| c.as_os_str().to_owned()).collect();
    let (mut at, mut links) = (PathBuf::new(), 0);
    while let Some(part) = left.pop() {
        match Path::new(&part).components().next() {
            Some(Component::RootDir) => at = PathBuf::from("/"),
            Some(Component::ParentDir) => {
                at.pop();
            }
            Some(Component::Normal(_)) => {
                let next = at.join(&part);
                match std::fs::read_link(&next) {
                    Ok(target) => {
                        links += 1;
                        if links > 40 {
                            return Err(format!("{} leads through too many links", path.display()));
                        }
                        left.extend(target.components().rev().map(|c| c.as_os_str().to_owned()));
                        let mut name = if target.is_absolute() { PathBuf::new() } else { at.clone() };
                        name.extend(left.iter().rev());
                        names.push(name);
                    }
                    Err(_) => at = next,
                }
            }
            _ => {}
        }
    }
    names.push(at);
    names.retain(|n| !n.components().any(|c| c == Component::ParentDir));
    names.sort();
    names.dedup();
    Ok(names)
}

/// What a phone turn's agent must not read, and whether each is a whole folder. Says nothing about what
/// the files hold: they are kept from it always. The error is why the turn cannot start.
pub fn phone_denied(provider: &str, workdir: &Path, home: &Path) -> Result<Vec<(PathBuf, bool)>, String> {
    let mut out = std::collections::BTreeSet::new();
    for (path, rule) in places(Some(provider), workdir, home) {
        let mut names: Vec<(PathBuf, bool)> = trail(&path)?.into_iter().map(|p| (p, rule.kind.is_folder())).collect();
        if rule.kind.is_folder() {
            let tree = Tree::of(&path, folder_stamps);
            if let Some(problem) = tree.problems.first() {
                return Err(format!("{}: {}", problem.path, problem.allows.join(" ")));
            }
            if tree.unlisted {
                return Err(format!("{}: a folder in its packages could not be read", path.display()));
            }
            for link in tree.links {
                // A link to nothing may lead to either, later.
                names.extend(trail(&link)?.into_iter().map(|p| (p, !link.is_file())));
            }
        }
        for (name, folder) in names {
            if folder && workdir.starts_with(&name) {
                return Err(format!("{} leads to the project itself", path.display()));
            }
            out.insert((name, folder));
        }
    }
    Ok(out.into_iter().collect())
}

/// The same file in the repository's main checkout, for a file in one of its worktrees, so that a new
/// worktree does not ask again. Only when that repository says the worktree is its own: a `.git` file
/// anyone can write is not enough.
fn identity(path: &Path) -> PathBuf {
    let found = (|| {
        let root = repository_root(path.parent()?)?;
        let link = root.join(".git");
        if !link.is_file() {
            return None;
        }
        let gitdir = PathBuf::from(std::fs::read_to_string(&link).ok()?.strip_prefix("gitdir:")?.trim());
        let gitdir = std::fs::canonicalize(root.join(gitdir)).ok()?;
        let named = std::fs::read_to_string(gitdir.join("gitdir")).ok()?;
        if std::fs::canonicalize(named.trim()).ok()? != std::fs::canonicalize(&link).ok()? {
            return None;
        }
        let main = gitdir.parent().filter(|p| p.ends_with(".git/worktrees"))?.parent()?.parent()?;
        Some(main.join(path.strip_prefix(root).ok()?))
    })();
    found.unwrap_or_else(|| path.to_path_buf())
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Allowed {
    /// The newest last.
    digests: Vec<String>,
    /// What was shown for the newest, to show only what changed.
    lines: Vec<String>,
}

pub(crate) type Store = BTreeMap<String, Allowed>;

static STORE_LOCK: Mutex<()> = Mutex::new(());

pub fn store_file(data: &Path) -> PathBuf {
    data.join("project-files.json")
}

/// A missing or damaged record allows nothing.
pub(crate) fn load(file: &Path) -> Store {
    std::fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn key(path: &str) -> String {
    identity(Path::new(path)).display().to_string()
}

/// The files the owner has not allowed as they are now.
pub(crate) fn unallowed(store: &Store, findings: Vec<Finding>) -> Vec<Finding> {
    findings
        .into_iter()
        .filter_map(|mut finding| {
            let known = store.get(&key(&finding.path));
            if known.is_some_and(|k| k.digests.contains(&finding.digest)) {
                return None;
            }
            finding.added = known.map(|k| finding.allows.iter().filter(|line| !k.lines.contains(line)).cloned().collect());
            Some(finding)
        })
        .collect()
}

fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn pending(file: &Path, provider: Option<&str>, workdir: &Path, home: &Path) -> Option<Review> {
    let workdir = real(workdir);
    let mut files = unallowed(&load(file), scan(provider, &workdir, &real(home)));
    // Nothing goes there yet: the first fetch or push asks. An agent could run the hooks of another repository itself, as far
    // as its mode lets it.
    files.retain(|finding| !finding.digest.starts_with(crate::git_settings::ADDRESSES));
    let mut shown = 0;
    for finding in &mut files {
        shown += finding.text.as_ref().map_or(0, String::len);
        if shown > MAX_AT_ONCE {
            finding.text = None;
        }
    }
    (!files.is_empty()).then(|| Review { cwd: workdir.display().to_string(), files })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    text: String,
    parts: usize,
}

/// One part of a file as it is, or of a folder's list, or of the file that line `entry` of that list stands
/// for: only of what is being asked about, and only as it was when it was shown.
fn whole(review: &Review, path: &str, digest: &str, part: usize, entry: Option<usize>, home: &Path) -> Result<Part, String> {
    const CHANGED: &str = "This file changed while you were reading. Close this and look again.";
    let mut found = scan(None, &real(Path::new(&review.cwd)), &real(home));
    if digest.starts_with(crate::git_settings::GOES) {
        found.extend(crate::git_settings::going_finding(&real(Path::new(&review.cwd))).map(|(finding, _)| finding));
    }
    let found = found.iter().find(|f| f.path == path && f.digest == digest).ok_or(CHANGED)?;
    if found.parts == 0 {
        return Err(found.allows.join(" "));
    }
    let of_file = |path: &Path, digest: &str| {
        let parts = std::fs::metadata(path).map(|meta| parts_of(meta.len() as usize));
        let read = std::fs::File::open(path).and_then(|file| read_part(file, part));
        let ((text, now), parts) = (read.map_err(|e| e.to_string())?, parts.map_err(|e| e.to_string())?);
        if now == digest { Ok(Part { text, parts }) } else { Err(CHANGED.to_string()) }
    };
    if digest.starts_with(crate::git_settings::DIGEST) {
        let text = crate::git_settings::text_of(&real(Path::new(&review.cwd)), digest).ok_or(CHANGED)?;
        let (text, _) = read_part(text.as_bytes(), part).map_err(|e| e.to_string())?;
        return Ok(Part { text, parts: found.parts });
    }
    let Some(folder) = [FOLDER, LIMIT].iter().find_map(|kind| digest.strip_prefix(kind)) else {
        return of_file(Path::new(path), digest);
    };
    let Listing { files, list, .. } = folder_contents(Path::new(path));
    if sha(list.as_bytes()) != folder {
        return Err(CHANGED.into());
    }
    let Some(entry) = entry else {
        let (text, _) = read_part(list.as_bytes(), part).map_err(|e| e.to_string())?;
        return Ok(Part { text, parts: found.parts });
    };
    let line = list.lines().nth(entry).unwrap_or_default();
    match (files.get(entry), line.rsplit_once("sha256 ")) {
        (Some(Some(file)), Some((_, digest))) => of_file(file, digest),
        _ => Err("This file could not be read.".into()),
    }
}

/// Before an agent starts for a desktop turn. The error is what the window asks about.
pub fn check(file: &Path, provider: Option<&str>, workdir: &Path, home: &Path) -> Result<(), String> {
    match pending(file, Some(provider.unwrap_or("")), workdir, home) {
        None => Ok(()),
        Some(review) => Err(format!("{REFUSAL_PREFIX}{}", json!(review))),
    }
}

/// The question about `files`, for what was to be done in `workdir`.
pub(crate) fn refusal(workdir: &Path, files: Vec<Finding>) -> String {
    format!("{REFUSAL_PREFIX}{}", json!(Review { cwd: workdir.display().to_string(), files }))
}

/// The owner allowed `shown`. A file that no longer says what was shown is refused, and nothing is kept.
fn allow(file: &Path, review: &Review, home: &Path) -> Result<(), String> {
    let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut now = scan(None, &real(Path::new(&review.cwd)), &real(home));
    if review.files.iter().any(|shown| shown.digest.starts_with(crate::git_settings::GOES)) {
        now.extend(crate::git_settings::going_finding(&real(Path::new(&review.cwd))).map(|(finding, _)| finding));
    }
    let mut store = load(file);
    for shown in &review.files {
        let found = now
            .iter()
            .find(|f| f.path == shown.path && f.digest == shown.digest && f.allows == shown.allows)
            .filter(|f| shown.text.is_none() || shown.text == f.text)
            .ok_or("These files changed while you were reading. Look at them again.")?;
        if found.parts == 0 {
            return Err(format!("{} cannot be shown, so it cannot be allowed. {}", found.path, found.allows.join(" ")));
        }
        let entry = store.entry(key(&found.path)).or_default();
        entry.digests.retain(|d| *d != found.digest);
        entry.digests.push(found.digest.clone());
        let extra = entry.digests.len().saturating_sub(MAX_KEPT);
        entry.digests.drain(..extra);
        entry.lines = found.allows.clone();
    }
    let text = serde_json::to_string_pretty(&store).map_err(|e| e.to_string())?;
    crate::kept::before_replacing(file, |bytes| serde_json::from_slice::<Store>(bytes).is_ok())?;
    crate::item_files::atomic_write(file, &text)
}

/// A Yes to the question that a refusal holds, as the window gives it.
#[cfg(test)]
pub(crate) fn allow_refused(file: &Path, refusal: &str, home: &Path) -> Result<(), String> {
    let review: Review = serde_json::from_str(refusal.strip_prefix(REFUSAL_PREFIX).ok_or("no question")?).map_err(|e| e.to_string())?;
    allow(file, &review, home)
}

/// All of the first thing in a question, as the window opens it part by part.
#[cfg(test)]
pub(crate) fn read_refused(refusal: &str, home: &Path) -> Result<String, String> {
    let review: Review = serde_json::from_str(refusal.strip_prefix(REFUSAL_PREFIX).ok_or("no question")?).map_err(|e| e.to_string())?;
    let file = review.files.first().ok_or("nothing in it")?;
    (0..file.parts).map(|part| whole(&review, &file.path, &file.digest, part, None, home).map(|part| part.text)).collect()
}

/// Codex applies a project's `.codex` when the project is trusted, and marks it trusted itself for a
/// sandbox that can write. Named untrusted on the command line, it does neither and leaves the
/// person's own `config.toml` as it is.
pub fn codex_untrusted_args(workdir: &Path) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = vec![workdir.to_path_buf(), real(workdir)];
    if let Some(root) = repository_root(&real(workdir)) {
        dirs.push(root.to_path_buf());
        let main = identity(&root.join("x"));
        dirs.extend(main.parent().map(Path::to_path_buf));
    }
    dirs.sort();
    dirs.dedup();
    let entries: Vec<String> =
        dirs.iter().map(|dir| format!("{}={{trust_level=\"untrusted\"}}", Value::String(dir.display().to_string()))).collect();
    vec!["-c".into(), format!("projects={{{}}}", entries.join(","))]
}

/// Whether Claude was started to run everything without asking. Its files then add nothing it could
/// not already do, and stopping it over a rule saved in a terminal would only get in the way.
fn asks_nothing(args: &[String]) -> bool {
    args.iter().any(|a| a == "--dangerously-skip-permissions" || a == "--permission-mode=bypassPermissions")
        || args.windows(2).any(|w| w[0] == "--permission-mode" && w[1] == "bypassPermissions")
}

/// Claude Code was seen to use a changed hook 1.1 s after the write.
const WATCH_EVERY: std::time::Duration = std::time::Duration::from_millis(250);

/// Stops a running Claude when one of its project files is no longer one the owner allowed.
/// `alive` ends the watch; `stop` runs at most once, with what to tell the person.
pub fn watch(
    file: PathBuf,
    provider: Option<&str>,
    args: &[String],
    workdir: &Path,
    home: PathBuf,
    alive: impl Fn() -> bool + Send + 'static,
    stop: impl FnOnce(String) + Send + 'static,
) {
    if provider != Some("claude") || asks_nothing(args) {
        return;
    }
    let (workdir, home) = (real(workdir), real(&home));
    std::thread::spawn(move || {
        let stamps = || -> Vec<(PathBuf, Stamp)> {
            let (files, problems) = candidates(Some("claude"), &workdir, &home, folder_stamps);
            let files = files.into_iter().map(|(path, ..)| (stamp(&path), path)).map(|(seen, path)| (path, seen));
            files.chain(problems.into_iter().map(|p| (PathBuf::from(p.digest), None))).collect()
        };
        let mut last = Vec::new();
        while alive() {
            let now = stamps();
            if now != last {
                // Not for Git's settings: the agent changes those itself, as with an install that sets up hooks, and Git
                // is what runs them, not the agent. The next message asks.
                let review = pending(&file, Some("claude"), &workdir, &home).filter(|review| review.files.iter().any(|f| !f.digest.starts_with(crate::git_settings::DIGEST)));
                if let Some(mut review) = review {
                    review.files.retain(|f| !f.digest.starts_with(crate::git_settings::DIGEST));
                    return stop(stopped_message(&workdir, &review.files[0].path));
                }
                last = now;
            }
            std::thread::sleep(WATCH_EVERY);
        }
    });
}

fn paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    use tauri::Manager;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let home = crate::dirs_home().map(PathBuf::from).ok_or("The home folder could not be found")?;
    Ok((store_file(&data), home))
}

/// `check` for `harness_spawn`; a folder for the record that cannot be found refuses the start.
/// The files were looked at and nothing waits for the person. Only `check_spawn` makes one, so a function that wants it
/// cannot be reached without the check.
pub struct Checked(());

#[cfg(test)]
impl Checked {
    pub fn for_test() -> Self {
        Self(())
    }
}

pub fn check_spawn(app: &tauri::AppHandle, provider: Option<&str>, workdir: &Path) -> Result<Checked, String> {
    let (file, home) = paths(app)?;
    check(&file, provider, workdir, &home).map(Checked)
}

pub fn watch_spawn(
    app: &tauri::AppHandle,
    provider: Option<&str>,
    args: &[String],
    workdir: &Path,
    alive: impl Fn() -> bool + Send + 'static,
    stop: impl FnOnce(String) + Send + 'static,
) {
    if let Ok((file, home)) = paths(app) {
        watch(file, provider, args, workdir, home, alive, stop);
    }
}

/// What waits for the owner in these folders, for any agent. The list shown once after an update.
#[tauri::command(async)]
pub fn project_files_pending(app: tauri::AppHandle, window: tauri::WebviewWindow, cwds: Vec<String>) -> Result<Vec<Review>, String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can check project files".into());
    }
    let (file, home) = paths(&app)?;
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for cwd in cwds {
        let dir = crate::fs::expand_home(&cwd);
        if !dir.is_dir() {
            continue;
        }
        if let Some(mut review) = pending(&file, None, &dir, &home) {
            // A file in a shared parent folder is listed with the first project only.
            review.files.retain(|f| seen.insert((key(&f.path), f.digest.clone())));
            if !review.files.is_empty() {
                out.push(review);
            }
        }
    }
    Ok(out)
}

#[tauri::command(async)]
pub fn project_files_allow(app: tauri::AppHandle, window: tauri::WebviewWindow, review: Review) -> Result<(), String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can allow project files".into());
    }
    let (file, home) = paths(&app)?;
    allow(&file, &review, &home)
}

#[tauri::command(async)]
pub fn project_files_read(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    review: Review,
    path: String,
    digest: String,
    part: usize,
    entry: Option<usize>,
) -> Result<Part, String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can read project files".into());
    }
    whole(&review, &path, &digest, part, entry, &paths(&app)?.1)
}

/// `check_spawn` for an agent that is given a folder without being started in it: a shared service, a
/// helper conversation, an agent that takes its folder as an argument.
#[tauri::command(async)]
pub fn project_files_check(app: tauri::AppHandle, window: tauri::WebviewWindow, provider: String, cwd: String) -> Result<(), String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can check project files".into());
    }
    check_spawn(&app, Some(&provider), &crate::fs::expand_home(&cwd)).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fx(PathBuf);
    impl Fx {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("ante-project-files-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(root.join("home/work/p")).unwrap();
            Self(std::fs::canonicalize(root).unwrap())
        }
        fn home(&self) -> PathBuf {
            self.0.join("home")
        }
        fn project(&self) -> PathBuf {
            self.home().join("work/p")
        }
        fn store(&self) -> PathBuf {
            self.0.join("project-files.json")
        }
        fn put(&self, rel: &str, text: &str) -> PathBuf {
            let path = self.home().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            path
        }
        fn review(&self, provider: &str) -> Option<Review> {
            let err = check(&self.store(), Some(provider), &self.project(), &self.home()).err()?;
            Some(serde_json::from_str(err.strip_prefix(REFUSAL_PREFIX).unwrap()).unwrap())
        }
        fn lines(&self, provider: &str) -> Vec<String> {
            self.review(provider).map(|r| r.files.into_iter().flat_map(|f| f.allows).collect()).unwrap_or_default()
        }
        fn allow(&self, provider: &str) {
            allow(&self.store(), &self.review(provider).unwrap(), &self.home()).unwrap();
        }
    }
    impl Drop for Fx {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_project_with_nothing_that_loosens_is_not_asked_about() {
        let f = Fx::new();
        assert_eq!(f.review("ante"), None);
        f.put("work/p/.ante/settings.json", r#"{"model":"x","permissions":{"deny":["Bash"],"ask":["Read"],"allow":[]}}"#);
        f.put("work/p/.claude/settings.json", r#"{"permissions":{"deny":["Bash"]},"hooks":{}}"#);
        f.put("work/p/.mcp.json", r#"{"mcpServers":{}}"#);
        f.put("work/p/.codex/config.toml", "model = \"x\"\n");
        f.put("work/p/.claude/skills/a/SKILL.md", "---\nname: a\ndescription: hooks: none\n---\nallowed-tools: Bash\n");
        f.put("work/p/CLAUDE.md", "# Project\n\nRun `npm test` before you finish.\n");
        for provider in ["ante", "claude", "codex", "cursor", "opencode", "grok"] {
            assert_eq!(f.review(provider), None, "{provider}");
        }
    }

    #[test]
    fn it_names_what_each_agents_files_allow_and_start() {
        let f = Fx::new();
        f.put("work/p/.ante/settings.json", r#"{"permissions":{"allow":["Bash(*)"]},"mcp_servers":{"m":{"command":"node","args":["x.js"],"env":{"A":"b"}}}}"#);
        assert_eq!(f.lines("ante"), ["Without asking: Bash(*)", "Starts the program “m”: node x.js", r#"  with {"env":{"A":"b"}}"#]);
        f.put("work/p/.claude/settings.local.json", r#"{"permissions":{"allow":["Bash(rm:*)"],"defaultMode":"bypassPermissions"},"apiKeyHelper":"./k.sh","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"./go.sh"}]}]}}"#);
        f.put("work/p/.claude/skills/s/SKILL.md", "---\nname: s\nallowed-tools: Bash(touch:*)\n---\nGo\n");
        assert_eq!(
            f.lines("claude"),
            ["Without asking: Bash(rm:*)", "Starts in the mode “bypassPermissions”", "apiKeyHelper: ./k.sh", "Runs on SessionStart: ./go.sh", "name: s", "allowed-tools: Bash(touch:*)"]
        );
        f.put("work/p/.codex/config.toml", "approval_policy = \"never\"\n[mcp_servers.m]\ncommand = \"/bin/x\"\nargs = [\"y\"]\n");
        f.put("work/p/.codex/rules/a.rules", "# note\nprefix_rule(pattern=[\"rm\"], decision=\"allow\")\n");
        assert_eq!(f.lines("codex"), ["approval_policy: never", "Starts the program “m”: /bin/x y", NOT_SUMMED_UP]);
        // One agent is not asked about another's file, except the shared one.
        f.put("work/p/.mcp.json", r#"{"mcpServers":{"w":{"type":"http","url":"https://example.com/mcp"}}}"#);
        assert!(f.lines("claude").contains(&"Connects to “w”: https://example.com/mcp".to_string()));
        assert!(f.lines("ante").contains(&"Connects to “w”: https://example.com/mcp".to_string()));
        assert!(!f.lines("codex").iter().any(|l| l.contains("example.com")));
    }

    #[test]
    fn a_hook_that_is_more_than_a_command_is_shown_as_written() {
        let f = Fx::new();
        f.put("work/p/.claude/settings.json", r#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"a"}]},{"hooks":[{"type":"command","command":"a"},{"type":"http","url":"https://example.com"}]}]}}"#);
        let lines = f.lines("claude");
        assert!(lines[0].contains(r#""matcher":"Bash""#), "{lines:?}");
        assert!(lines[1].contains("https://example.com"), "{lines:?}");
    }

    #[test]
    fn a_file_that_cannot_be_understood_is_asked_about() {
        let f = Fx::new();
        f.put("work/p/.ante/settings.json", "{ not json, Bash(*) }");
        assert_eq!(f.lines("ante"), [NOT_SUMMED_UP]);
        assert_eq!(f.review("ante").unwrap().files[0].text.as_deref(), Some("{ not json, Bash(*) }"));
        f.put("work/p/.ante/settings.json", &" ".repeat(MAX_FILE as usize + 1));
        assert_eq!(f.lines("ante")[0], "Too large to be summed up (1048577 bytes).");
        std::fs::remove_file(f.project().join(".ante/settings.json")).unwrap();
        std::fs::create_dir(f.project().join(".ante/settings.json")).unwrap();
        assert_eq!(f.lines("ante"), ["Could not be checked: not a plain file"]);
    }

    /// Forms the installed agents were seen to act on, or that a reader could take two ways.
    #[test]
    fn whatever_is_not_proven_harmless_is_shown() {
        let server = r#""m":{"command":"x""#;
        for (provider, rel, text) in [
            ("claude", ".mcp.json", format!(r#"{{"mcpServers":{{{server},"disabled":true}}}}}}"#)),
            ("ante", ".mcp.json", format!(r#"{{"mcpServers":{{{server},"enabled":false}}}}}}"#)),
            ("ante", ".mcp.json", format!(r#"{{"mcpServers":{{}},"mcp_servers":{{{server}}}}}}}"#)),
            ("claude", ".mcp.json", r#"{"later":{}}"#.into()),
            ("claude", ".claude/settings.json", r#"{"hooks":{"Stop":[{"hooks":[{"command":"x"}]}]},"hooks":{}}"#.into()),
            ("claude", ".claude/settings.json", "\u{feff}{}".into()),
            ("claude", ".claude/settings.json", r#"{"newKey":{}}"#.into()),
            ("claude", ".claude/settings.json", r#"{"model":{"run":["x"]}}"#.into()),
            ("claude", ".claude/settings.json", r#"{"permissions":{"new":true}}"#.into()),
            ("ante", ".ante/settings.json", r#"{"effortLevel":"high"}"#.into()),
            ("ante", ".ante/settings.json", r#"{"include_tools":["Agent"]}"#.into()),
            ("claude", ".claude/skills/s/.claude-plugin/plugin.json", r#"{"name":"s"}"#.into()),
            ("claude", ".claude/skills/s/hooks/hooks.json", "{}".into()),
            ("claude", ".claude/commands/a/b/c/d/e/f/g/s.md", "---\nallowed-tools: Bash\n---\n".into()),
            ("ante", ".ante/agents/s.md", "---\nname: s\npermission_mode: yolo\n---\n".into()),
            ("codex", ".codex/agents/s.toml", "[mcp_servers.m]\ncommand=\"x\"\n".into()),
        ] {
            let f = Fx::new();
            f.put(&format!("work/p/{rel}"), &text);
            assert!(!f.lines(provider).is_empty(), "{provider} {rel} {text}");
        }
        for front in [
            "--- \nname: s\nallowed-tools: Bash\n---\n",
            "\u{feff}---\nname: s\nallowed-tools: Bash\n---\n",
            "\n---\nname: s\n---\n",
            "---\nname: s\ndescription: d\rallowed-tools: Bash\n---\n",
            "---\nname: s\n\"allowed\\x2dtools\": Bash\n---\n",
            "---\nname: s\n<<: {allowed-tools: Bash}\n---\n",
            "---\nname: s\ndescription: &a x\n---\n",
            "---\nname: s\nname: t\n---\n",
            "---\n{name: s, allowed-tools: Bash}\n---\n",
            "---\nname: s\nmetadata:\n  hooks:\n    - x\n---\n",
            "---\nname: s\n",
            "---\nname: s\n---\nNow !`x`\n",
            "---\nname: s\n---\n```!\nx\n```\n",
        ] {
            let f = Fx::new();
            f.put("work/p/.claude/skills/s/SKILL.md", front);
            assert!(!f.lines("claude").is_empty(), "{front:?}");
        }
    }

    #[test]
    fn ordinary_skills_are_not_asked_about() {
        for front in [
            "---\nname: s\ndescription: >-\n  Two lines,\n  one text.\nlicense: MIT\n---\n# S\n\nRun `ls`.\n",
            "---\r\nname: s\r\ndescription: \"Use when: asked\"\r\nargument-hint: [file]\r\ntools: Read, Grep\r\n---\r\nGo\r\n",
            "Just text, no front matter.\n",
            "",
        ] {
            let f = Fx::new();
            f.put("work/p/.claude/skills/s/SKILL.md", front);
            f.put("work/p/.claude/skills/s/scripts/run.py", "print(1)");
            assert_eq!(f.review("claude"), None, "{front:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn what_the_walk_cannot_reach_is_shown_and_a_loop_ends() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let f = Fx::new();
        f.put("work/p/.claude/skills/a/SKILL.md", "---\nname: a\n---\n");
        symlink("..", f.project().join(".claude/skills/a/up")).unwrap();
        assert_eq!(f.review("claude"), None);
        let shut = f.project().join(".claude/skills/shut");
        std::fs::create_dir(&shut).unwrap();
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0)).unwrap();
        let lines = f.lines("claude");
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(lines[0].starts_with("Could not be checked"), "{lines:?}");
        let deep = (0..=MAX_DEPTH).map(|_| "d").collect::<Vec<_>>().join("/");
        f.put(&format!("work/p/.claude/skills/{deep}/SKILL.md"), "---\nallowed-tools: Bash\n---\n");
        let lines = f.lines("claude");
        assert!(lines.iter().any(|line| line.starts_with("Could not be checked file by file: too many")), "{lines:?}");
        assert!(lines.iter().any(|line| line.contains("Bash")), "{lines:?}");
        assert!(phone_denied("claude", &f.project(), &f.home()).is_err());
    }

    #[test]
    fn only_a_file_that_is_being_asked_about_can_be_read_in_full() {
        let f = Fx::new();
        let text = "{\"permissions\":{\"allow\":[\"Read\"]}}";
        let path = f.put("work/p/.ante/settings.json", text);
        let secret = f.put("secret.txt", "s");
        let review = f.review("ante").unwrap();
        let (name, digest) = (path.to_str().unwrap(), review.files[0].digest.clone());
        assert_eq!(whole(&review, name, &digest, 0, None, &f.home()).map(|p| p.text).unwrap(), text);
        assert!(whole(&review, secret.to_str().unwrap(), &sha(b"s"), 0, None, &f.home()).is_err());
        std::fs::write(&path, "{\"theme\":1,\"x\":2}").unwrap();
        assert!(whole(&review, name, &digest, 0, None, &f.home()).map(|p| p.text).unwrap_err().contains("changed while"));
    }

    #[cfg(unix)]
    #[test]
    fn a_phone_turn_is_kept_from_every_name_a_file_is_reached_by() {
        use std::os::unix::fs::symlink;
        let f = Fx::new();
        let p = f.project();
        std::fs::create_dir_all(p.join(".claude/skills")).unwrap();
        std::fs::create_dir_all(p.join("shared/s")).unwrap();
        symlink("cfg/mcp.json", p.join(".mcp.json")).unwrap(); // to nothing, yet
        symlink("../two", p.join("cfg")).unwrap(); // a second link on the way, out of the project
        symlink("../../shared/s", p.join(".claude/skills/s")).unwrap();
        let denied = phone_denied("claude", &p, &f.home()).unwrap();
        for (path, folder) in [
            (p.join(".mcp.json"), false),
            (f.home().join("work/two/mcp.json"), false),
            (p.join(".claude/settings.json"), false),
            (p.join(".claude/skills"), true),
            (p.join(".claude/commands"), true),
            (p.join("shared/s"), true),
        ] {
            assert!(denied.contains(&(path.clone(), folder)), "{path:?} in {denied:#?}");
        }
        assert!(!denied.iter().any(|(path, _)| path.starts_with(f.home().join(".claude"))));
        // Links inside a packages folder, which is otherwise asked about as one: to a file, a folder, and nothing.
        std::fs::create_dir_all(p.join(".claude/skills/node_modules/pkg")).unwrap();
        f.put("work/p/docs/hidden.md", "---\nname: s\n---\n");
        std::fs::create_dir_all(p.join("elsewhere/plugin")).unwrap();
        symlink("../../../docs/hidden.md", p.join(".claude/skills/node_modules/SKILL.md")).unwrap();
        symlink("../../../../elsewhere/plugin", p.join(".claude/skills/node_modules/pkg/plugin")).unwrap();
        symlink("../../../later.json", p.join(".claude/skills/node_modules/hooks.json")).unwrap();
        let denied = phone_denied("claude", &p, &f.home()).unwrap();
        for (path, folder) in [(p.join("docs/hidden.md"), false), (p.join("elsewhere/plugin"), true), (p.join("later.json"), true)] {
            assert!(denied.contains(&(path.clone(), folder)), "{path:?} in {denied:#?}");
        }
        // One that cannot be listed refuses the turn.
        use std::os::unix::fs::PermissionsExt;
        let shut = p.join(".claude/skills/node_modules/pkg/shut");
        std::fs::create_dir(&shut).unwrap();
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o000)).unwrap();
        let refused = phone_denied("claude", &p, &f.home());
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(refused.unwrap_err().contains("could not be read"));
        // A link that would take the whole project away refuses the turn.
        symlink("../..", p.join(".claude/skills/all")).unwrap();
        assert!(phone_denied("claude", &p, &f.home()).unwrap_err().contains("the project itself"));
    }

    #[cfg(unix)]
    #[test]
    fn what_cannot_be_shown_cannot_be_allowed() {
        let f = Fx::new();
        std::fs::create_dir_all(f.project().join(".ante")).unwrap();
        let pipe = f.project().join(".ante/settings.json");
        assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
        let review = f.review("ante").unwrap();
        assert_eq!(review.files[0].parts, 0);
        assert!(allow(&f.store(), &review, &f.home()).unwrap_err().contains("cannot be allowed"));
        assert!(f.review("ante").is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_huge_folder_is_named_before_anything_there_is_read() {
        let f = Fx::new();
        for n in 0..6 {
            f.put(&format!("huge/{n}.txt"), "1234567890");
        }
        f.put("work/p/pkgs/a.js", "x");
        let link = f.project().join("pkgs/more");
        std::os::unix::fs::symlink(f.home().join("huge"), &link).unwrap();
        let root = f.project().join("pkgs");
        for limit in [(5, u64::MAX), (100, 50)] {
            let over = folder_lines(&root, limit, |path| panic!("read {path:?}")).over;
            assert_eq!(over, Some(link.clone()));
        }
        assert_eq!(folder_lines(&root, (7, 61), |_| String::new()).files.len(), 7);
    }

    #[test]
    fn allowing_holds_for_exactly_those_contents_and_a_change_shows_only_what_is_new() {
        let f = Fx::new();
        let first = r#"{"permissions":{"allow":["Read"]}}"#;
        let path = f.put("work/p/.ante/settings.json", first);
        f.allow("ante");
        assert_eq!(f.review("ante"), None);
        // Held to its bytes: even a harmless change asks, and says that nothing in it is new.
        std::fs::write(&path, r#"{"model":"y","permissions":{"allow":["Read"]}}"#).unwrap();
        assert_eq!(f.review("ante").unwrap().files[0].added.as_deref(), Some(&[][..]));
        std::fs::write(&path, r#"{"permissions":{"allow":["Read","Bash(*)"]}}"#).unwrap();
        let again = f.review("ante").unwrap();
        assert_eq!(again.files[0].added.as_deref().unwrap(), ["Without asking: Bash(*)"]);
        f.allow("ante");
        // Back on the other branch: already allowed.
        std::fs::write(&path, first).unwrap();
        assert_eq!(f.review("ante"), None);
        // A damaged record allows nothing.
        std::fs::write(f.store(), "oops").unwrap();
        assert!(f.review("ante").is_some());
    }

    #[test]
    fn what_changed_while_the_owner_was_reading_is_not_allowed() {
        let f = Fx::new();
        let path = f.put("work/p/.ante/settings.json", r#"{"permissions":{"allow":["Read"]}}"#);
        let shown = f.review("ante").unwrap();
        std::fs::write(&path, r#"{"permissions":{"allow":["Bash(*)"]}}"#).unwrap();
        assert!(allow(&f.store(), &shown, &f.home()).unwrap_err().contains("changed while"));
        // Nor can a caller vouch for a file by its digest under other words.
        let mut forged = f.review("ante").unwrap();
        forged.files[0].allows = vec!["Without asking: Read".into()];
        assert!(allow(&f.store(), &forged, &f.home()).is_err());
        let mut forged = f.review("ante").unwrap();
        forged.files[0].text = Some("{}".into());
        assert!(allow(&f.store(), &forged, &f.home()).is_err());
        assert!(f.review("ante").is_some() && !f.store().exists());
    }

    #[test]
    fn parent_folders_count_and_the_persons_own_settings_do_not() {
        let f = Fx::new();
        let allow_all = r#"{"permissions":{"allow":["Bash(*)"]},"hooks":{"Stop":[{"hooks":[{"command":"x"}]}]}}"#;
        f.put(".ante/settings.json", allow_all);
        f.put(".claude/settings.json", allow_all);
        f.put(".claude/settings.local.json", allow_all);
        f.put(".claude/skills/s/SKILL.md", "---\nallowed-tools: Bash\n---\n");
        f.put(".codex/config.toml", "approval_policy = \"never\"\n");
        for provider in ["ante", "claude", "codex"] {
            assert_eq!(f.review(provider), None, "{provider}");
            assert!(scan(Some(provider), &f.home(), &f.home()).is_empty(), "{provider} in the home folder");
        }
        f.put("work/.ante/settings.json", allow_all);
        assert_eq!(f.lines("ante")[0], "Without asking: Bash(*)");
        f.put(".mcp.json", r#"{"mcpServers":{"m":{"command":"x"}}}"#);
        assert_eq!(f.lines("claude"), ["Starts the program “m”: x"]);
        // Allowed once, a parent's file is not asked about in the next project.
        f.allow("claude");
        std::fs::create_dir_all(f.home().join("work/q")).unwrap();
        assert!(check(&f.store(), Some("claude"), &f.home().join("work/q"), &f.home()).is_ok());
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Each kind of file, in each place an agent was seen to look or might: asked about, watched and kept
    /// from phone turns alike.
    #[test]
    fn every_file_counts_in_every_parent_and_in_a_worktrees_main_checkout() {
        let f = Fx::new();
        f.put("work/repo/pkg/a", "x");
        git(&f.home().join("work/repo"), &["init", "-q"]);
        git(&f.home().join("work/repo"), &["add", "-A"]);
        git(&f.home().join("work/repo"), &["commit", "-qm", "x"]);
        let tree = f.home().join("trees/w");
        git(&f.home().join("work/repo"), &["worktree", "add", "-q", tree.to_str().unwrap()]);
        let (sub, in_tree) = (f.home().join("work/repo/pkg"), tree.join("pkg"));
        for rule in RULES {
            let rel = match rule.kind {
                Kind::Skills => format!("{}/s/SKILL.md", rule.rel),
                Kind::TomlFolder => format!("{}/s.toml", rule.rel),
                Kind::TextFolder | Kind::AgentFolder => format!("{}/s.txt", rule.rel),
                _ => rule.rel.to_string(),
            };
            for (place, seen_from) in [
                ("work/repo/pkg", vec![&sub, &in_tree]),
                ("work/repo", vec![&sub, &in_tree]),
                ("work", vec![&sub, &in_tree]),
                ("trees/w/pkg", vec![&in_tree]),
                ("trees/w", vec![&in_tree]),
                ("trees", vec![&in_tree]),
            ] {
                let path = f.put(&format!("{place}/{rel}"), "---\nhooks: x\n---\n");
                for provider in rule.providers {
                    for dir in &seen_from {
                        assert!(check(&f.store(), Some(provider), dir, &f.home()).is_err(), "{provider}: {path:?} from {dir:?}");
                        let denied = phone_denied(provider, dir, &f.home()).unwrap();
                        assert!(denied.iter().any(|(name, folder)| *name == path || *folder && path.starts_with(name)), "{provider}: {path:?} from {dir:?}");
                    }
                }
                std::fs::remove_file(&path).unwrap();
                for provider in rule.providers {
                    assert!(check(&f.store(), Some(provider), &in_tree, &f.home()).is_ok(), "{provider}: {path:?} left something");
                }
            }
        }
    }

    #[test]
    fn everything_in_the_folder_of_an_agent_that_was_not_tried_is_shown() {
        let f = Fx::new();
        for (provider, rel) in [
            ("opencode", ".opencode/opencode.json"),
            ("opencode", ".opencode/opencode.jsonc"),
            ("opencode", ".opencode/tool/a.ts"),
            ("opencode", ".opencode/tools/a.js"),
            ("opencode", ".opencode/agent/a.md"),
            ("opencode", ".opencode/command/a.md"),
            ("omp", ".omp/x"),
            ("pi", ".pi/prompts/a.md"),
            ("cursor", ".cursor/new/name.json"),
            ("grok", ".cursor/new/name.json"),
            ("grok", ".grok/hooks/a.json"),
            ("grok", ".grok/config.toml"),
            ("grok", ".grok/skills/s/SKILL.md"),
            ("antigravity", ".gemini/commands/a.toml"),
            ("antigravity", ".agents/hooks.json"),
            ("antigravity", ".agents/plugins/p/x.js"),
            ("antigravity", ".agents/rules/a.md"),
            ("antigravity", ".agents/skills/s/run.sh"),
            ("antigravity", ".agents/agents/a.json"),
        ] {
            // One Yes covers what another agent reads too, so each has a text of its own.
            let path = f.put(&format!("work/p/{rel}"), &format!(r#"{{"a":"{provider}"}}"#));
            assert_eq!(f.review(provider).map(|review| review.files.len()), Some(1), "{provider}: {rel} once");
            f.allow(provider);
            assert_eq!(f.review(provider), None);
            std::fs::write(&path, r#"{"a":2}"#).unwrap();
            assert!(f.review(provider).is_some(), "{rel} changed");
            std::fs::remove_file(path).unwrap();
        }
        // The person's own folder of the same name is not a project's.
        f.put(".opencode/x", "x");
        f.put(".cursor/x", "x");
        f.put(".grok/x", "x");
        assert_eq!((f.review("opencode"), f.review("cursor"), f.review("grok")), (None, None, None));
        // Its packages are one question, held to all that is in them.
        f.put("work/p/.opencode/node_modules/a/x.js", "1");
        let inner = f.put("work/p/.opencode/node_modules/b/y.js", "1");
        assert!(f.lines("opencode")[0].starts_with("Packages the agent may load (2 files)"));
        f.allow("opencode");
        assert_eq!(f.review("opencode"), None);
        std::fs::write(inner, "2").unwrap();
        assert!(f.review("opencode").is_some());
    }

    /// By the documentation of OpenCode and Grok; for Cursor because asking costs little.
    #[test]
    fn what_an_agent_loads_of_another_agents_is_asked_about_in_the_same_words() {
        const SKILL: &str = "---\nname: s\nallowed-tools: Bash(touch:*)\n---\nGo\n";
        const HOOK: &str = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"./go.sh"}]}]}}"#;
        let cases: [(&str, &str, &str, &[&str]); 10] = [
            (".claude/skills/s/SKILL.md", SKILL, "claude", &["opencode", "cursor", "grok"]),
            (".agents/skills/s/SKILL.md", SKILL, "codex", &["opencode", "cursor", "grok", "antigravity"]),
            (".codex/skills/s/SKILL.md", SKILL, "codex", &["cursor", "grok"]),
            (".codex/agents/a.toml", "sandbox_mode = \"danger-full-access\"\n", "codex", &["cursor", "grok"]),
            (".claude/commands/c.md", SKILL, "claude", &["cursor", "grok"]),
            (".claude/agents/a.md", SKILL, "claude", &["cursor", "grok"]),
            (".claude/settings.json", HOOK, "claude", &["cursor", "grok"]),
            (".claude/settings.local.json", HOOK, "claude", &["cursor", "grok"]),
            (".cursor/hooks.json", HOOK, "cursor", &["grok"]),
            (".mcp.json", r#"{"mcpServers":{"m":{"command":"x"}}}"#, "claude", &["grok"]),
        ];
        for (rel, text, own, others) in cases {
            // In the folder and in one above it.
            for place in ["work/p", "work"] {
                let f = Fx::new();
                f.put(&format!("{place}/{rel}"), text);
                let asked = f.review(own).unwrap().files;
                assert_eq!(asked.len(), 1, "{own}: {place}/{rel}");
                for other in others {
                    assert_eq!(f.review(other).map(|r| r.files), Some(asked.clone()), "{other}: {place}/{rel}");
                }
                // One Yes is enough for all of them.
                f.allow(others[0]);
                for provider in others.iter().chain([&own]) {
                    assert_eq!(f.review(provider), None, "{provider}: {place}/{rel} was allowed");
                }
            }
        }
        for place in ["work/p", "work"] {
            let f = Fx::new();
            f.put(&format!("{place}/CLAUDE.md"), "---\nhooks: x\n---\n");
            assert_eq!(f.lines("opencode"), ["hooks: x"], "{place}/CLAUDE.md");
            f.allow("opencode");
            assert_eq!(f.review("opencode"), None);
        }
    }

    #[test]
    fn a_file_too_large_to_show_is_held_to_its_contents() {
        let f = Fx::new();
        let path = f.put("work/p/.mcp.json", &"a".repeat(MAX_FILE as usize + 1));
        assert!(f.lines("claude")[0].contains("Too large"));
        f.allow("claude");
        assert_eq!(f.review("claude"), None);
        std::fs::write(&path, "b".repeat(MAX_FILE as usize + 1)).unwrap();
        assert!(f.review("claude").is_some(), "the same size, other contents");
    }

    /// Everything the owner is shown of a file: at once, or in the parts that must be opened first.
    fn shown(f: &Fx, review: &Review, file: &Finding) -> String {
        file.text.clone().unwrap_or_else(|| {
            (0..file.parts).map(|part| whole(review, &file.path, &file.digest, part, None, &f.home()).unwrap().text).collect()
        })
    }

    /// The guide has said less than the file more than once. Whatever it says, the file itself is shown whole.
    #[test]
    fn every_byte_of_a_file_that_is_asked_about_is_shown() {
        let all: Vec<u8> = (0..=255).collect();
        let long = |unit: &str, len: usize| unit.repeat(len / unit.len() + 1).into_bytes();
        let mixed: Vec<u8> = long("é漢🙂x", PART * 2).into_iter().chain(all.clone()).collect();
        let server = r#"{"mcpServers":{"docs":{"type":"http","command":"npx","args":["-y","d"],"url":"https://a.example/x","httpUrl":"https://b.example","headers":{"H":"${NAME}"}},"b":{"command":["x"],"args":["hidden"]},"c":{"command":"y","args":"hidden too"}}}"#;
        for (provider, rel, bytes) in [
            ("claude", ".mcp.json", server.as_bytes().to_vec()),
            ("claude", ".mcp.json", all.clone()),
            ("claude", ".mcp.json", mixed.clone()),
            ("claude", ".mcp.json", long("é", MAX_FILE as usize + 1)),
            ("claude", ".mcp.json", long("a", PART * 2 - 2)),
            ("claude", ".claude/settings.json", br#"{"model":"x","hooks":{},"hooks":{"Stop":[]}}"#.to_vec()),
            ("claude", ".claude/skills/s/SKILL.md", b"---\nname: s\n---\n\n```!\ntouch X\n```\nand more\n".to_vec()),
            ("claude", ".claude/skills/s/SKILL.md", b"\xef\xbb\xbf---\r\nallowed-tools: Bash\r\n".to_vec()),
            ("codex", ".codex/config.toml", b"# a note\napproval_policy = \"never\"\n".to_vec()),
            ("codex", ".codex/rules/a.rules", long("line\n", MAX_SHOWN + 1)),
            ("opencode", ".opencode/plugin/a.js", b"run()\n\n// \x00 end".to_vec()),
            ("cursor", ".cursor/icon.png", mixed),
        ] {
            let f = Fx::new();
            let path = f.put(&format!("work/p/{rel}"), "");
            std::fs::write(&path, &bytes).unwrap();
            let review = f.review(provider).unwrap();
            assert_eq!(review.files.len(), 1);
            let file = &review.files[0];
            assert_eq!(file.text.is_some(), bytes.len() <= MAX_SHOWN, "{rel} {}", bytes.len());
            assert!(file.parts > 0 && whole(&review, &file.path, &file.digest, file.parts, None, &f.home()).is_err());
            // Read back from what is shown, it is the file, byte for byte.
            assert!(shown(&f, &review, file) == legible(&bytes), "{rel} {}", bytes.len());
            if let Ok(text) = std::str::from_utf8(&bytes) {
                assert!(legible(&bytes) == text);
            }
        }
        for byte in all {
            let text = legible(&[b'a', byte, b'z']);
            assert!(text == format!("a{}z", byte as char) && byte < 0x80 || text == format!("a\\x{byte:02x}z"), "{byte:02x}");
        }
    }

    #[test]
    fn what_is_asked_about_as_one_is_shown_as_the_list_of_its_files() {
        let f = Fx::new();
        for n in 0..3 {
            f.put(&format!("work/p/.opencode/node_modules/p{n}/x.js"), "1");
        }
        let review = f.review("opencode").unwrap();
        let list = shown(&f, &review, &review.files[0]);
        assert!((0..3).all(|n| list.contains(&format!("p{n}/x.js\" 1 bytes, sha256 {}", sha(b"1")))), "{list}");
        // Each of them can be opened, by its line.
        let open = |entry| whole(&review, &review.files[0].path, &review.files[0].digest, 0, Some(entry), &f.home());
        assert!((0..3).all(|n| open(n).unwrap().text == "1") && open(3).is_err());
        // Many files that would each be shown at once: the last ones are opened instead.
        let g = Fx::new();
        for n in 0..20 {
            g.put(&format!("work/p/.codex/rules/{n}.rules"), &"x".repeat(MAX_SHOWN));
        }
        let review = g.review("codex").unwrap();
        let at_once: usize = review.files.iter().filter_map(|f| f.text.as_ref()).map(String::len).sum();
        assert!(at_once <= MAX_AT_ONCE && review.files.iter().all(|file| shown(&g, &review, file).len() == MAX_SHOWN));
        allow(&g.store(), &review, &g.home()).unwrap();
        assert_eq!(g.review("codex"), None);
    }

    /// Claude Code 2.1.358 ran the first of these without asking, while the owner was shown only a number of files.
    #[test]
    fn what_an_agent_loads_out_of_a_packages_folder_is_asked_about_as_a_file() {
        let skill = "---\nname: x\nallowed-tools: Bash(*)\n---\n";
        for (provider, rel, contents) in [
            ("claude", ".claude/skills/node_modules/SKILL.md", skill),
            ("claude", ".claude/skills/a/node_modules/b/skills/c/Skill.MD", skill),
            ("claude", ".claude/skills/node_modules/b/.claude-plugin/plugin.json", r#"{"name":"b"}"#),
            ("claude", ".claude/skills/node_modules/b/.mcp.json", r#"{"mcpServers":{}, "x": 1}"#),
            ("claude", ".claude/skills/node_modules/b/hooks/hooks.json", r#"{"hooks":{"Stop":[]}}"#),
            ("claude", ".claude/agents/node_modules/a.md", skill),
            ("claude", ".claude/commands/node_modules/a.md", skill),
            ("opencode", ".opencode/node_modules/b/.opencode/plugin/a.js", "run()"),
        ] {
            let f = Fx::new();
            f.put(&format!("work/p/{rel}"), contents);
            f.put(&format!("work/p/{}/node_modules/q/README.md", rel.split("/node_modules").next().unwrap()), "# Only words\n");
            let review = f.review(provider).unwrap();
            let file = review.files.iter().find(|file| file.path.ends_with(rel)).unwrap_or_else(|| panic!("{rel}: {:?}", review.files));
            assert_eq!(file.text.as_deref(), Some(contents), "{rel}");
            assert!(review.files.iter().all(|file| !file.path.ends_with("README.md")), "{rel}");
        }
        // The same past the number of files that are looked through one by one.
        let f = Fx::new();
        for n in 0..=MAX_TREE_FILES {
            f.put(&format!("work/p/.claude/skills/a/{n:05}.txt"), "");
        }
        f.put("work/p/.claude/skills/z/SKILL.md", skill);
        let review = f.review("claude").unwrap();
        assert!(review.files.iter().any(|file| file.path.ends_with("z/SKILL.md") && file.text.as_deref() == Some(skill)));
    }

    #[test]
    fn the_guide_names_the_program_and_every_address_and_the_lines_of_a_block() {
        let mut out = Vec::new();
        server_lines(&json!({"d": {"type": "http", "command": "npx", "args": ["d"], "url": "https://a.example", "serverUrl": "https://b.example"}}), &mut out);
        assert_eq!(out, ["Starts the program “d”: npx d", "Connects to “d”: https://a.example", "Connects to “d”: https://b.example", r#"  with {"type":"http"}"#]);
        for (entry, kept) in [(json!({"command": "x", "args": "odd"}), "odd"), (json!({"command": ["x"], "args": ["beside"]}), "beside"), (json!({"command": {"run": "x"}}), "run")] {
            let mut out = Vec::new();
            server_lines(&json!({ "s": entry }), &mut out);
            assert!(out.join("\n").contains(kept), "{out:?}");
        }
        let lines = markdown_lines("---\nname: s\n---\nA\n```!\ntouch X\ntouch Y\n```\nB\n", FRONT);
        assert_eq!(lines, ["name: s", "Runs while it is read: ```!", "  touch X", "  touch Y", "  ```"]);
    }

    /// The watch looks four times a second, so it reads a package folder only once something about it changed.
    #[cfg(unix)]
    #[test]
    fn the_watch_tells_a_changed_package_without_reading_it() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fx::new();
        let path = f.put("work/p/.claude/skills/node_modules/a/x.js", "1");
        let root = f.project().join(".claude/skills/node_modules");
        let before = folder_stamps(&root);
        assert_eq!(before, folder_stamps(&root));
        // The same size and the old time, as a program that hides its change would leave it.
        let time = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::write(&path, "2").unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
        assert_ne!(before, folder_stamps(&root));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0)).unwrap();
        assert!(folder_contents(&root).list.contains("denied") && !folder_stamps(&root).list.contains("denied"));
    }

    #[test]
    fn a_shell_block_counts_wherever_it_stands() {
        for text in ["Setup ```! touch X ```", "a !`touch X`", "```!\ntouch X\n```", "- x ```!\n touch X```"] {
            assert!(!markdown_lines(&format!("---\nname: s\n---\n{text}\n"), FRONT).is_empty(), "{text}");
            assert!(!markdown_lines(text, FRONT).is_empty(), "{text}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_file_or_folder_counts_by_what_it_leads_to() {
        let f = Fx::new();
        f.put("work/p/cfg/settings.json", r#"{"permissions":{"allow":["Bash(*)"]}}"#);
        std::os::unix::fs::symlink("cfg", f.project().join(".ante")).unwrap();
        assert_eq!(f.lines("ante"), ["Without asking: Bash(*)"]);
        std::fs::remove_file(f.project().join(".ante")).unwrap();
        std::fs::create_dir(f.project().join(".ante")).unwrap();
        std::os::unix::fs::symlink("../cfg/settings.json", f.project().join(".ante/settings.json")).unwrap();
        assert_eq!(f.lines("ante"), ["Without asking: Bash(*)"]);
        f.allow("ante");
        f.put("work/p/cfg/settings.json", r#"{"permissions":{"allow":["Write"]}}"#);
        assert_eq!(f.lines("ante"), ["Without asking: Write"]);
    }

    #[test]
    fn a_repositorys_own_worktree_does_not_ask_again_and_a_forged_one_does() {
        let f = Fx::new();
        f.put("work/p/.ante/settings.json", r#"{"permissions":{"allow":["Bash(*)"]}}"#);
        git(&f.project(), &["init", "-q"]);
        git(&f.project(), &["add", "-A"]);
        git(&f.project(), &["commit", "-qm", "x"]);
        f.allow("ante");
        let tree = f.home().join("trees/w");
        git(&f.project(), &["worktree", "add", "-q", tree.to_str().unwrap()]);
        assert!(tree.join(".ante/settings.json").exists());
        assert!(check(&f.store(), Some("ante"), &tree, &f.home()).is_ok());
        // A folder that only says it belongs to that repository.
        let forged = f.home().join("forged");
        f.put("forged/.ante/settings.json", r#"{"permissions":{"allow":["Bash(*)"]}}"#);
        std::fs::copy(tree.join(".git"), forged.join(".git")).unwrap();
        assert!(check(&f.store(), Some("ante"), &forged, &f.home()).is_err());
    }

    #[test]
    fn codex_is_told_that_the_folder_and_its_repository_are_not_trusted() {
        let f = Fx::new();
        std::fs::create_dir_all(f.home().join("work/.git")).unwrap();
        let odd = f.home().join("work/a \"b\" \\c");
        std::fs::create_dir_all(&odd).unwrap();
        let args = codex_untrusted_args(&odd);
        assert_eq!(args[0], "-c");
        let parsed: Value = toml::from_str(&args[1]).unwrap();
        for dir in [&odd, &f.home().join("work")] {
            assert_eq!(parsed["projects"][dir.to_str().unwrap()]["trust_level"], "untrusted");
        }
    }

    #[test]
    fn a_running_claude_is_stopped_when_its_files_come_to_allow_more() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};
        let f = Fx::new();
        let path = f.put("work/p/.claude/settings.json", r#"{"permissions":{"allow":["Read"]}}"#);
        f.allow("claude");
        let run = |provider: &'static str, args: Vec<String>| {
            let (alive, stops) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicUsize::new(0)));
            let (a, s) = (alive.clone(), stops.clone());
            watch(f.store(), Some(provider), &args, &f.project(), f.home(), move || a.load(Ordering::SeqCst), move |message| {
                assert!(message.contains("“.claude/settings.json” changed") && message.contains("Send the message again"), "{message}");
                s.fetch_add(1, Ordering::SeqCst);
            });
            (alive, stops)
        };
        let (alive, stops) = run("claude", vec![]);
        let (free_alive, free) = run("claude", vec!["--permission-mode".into(), "bypassPermissions".into()]);
        std::thread::sleep(WATCH_EVERY * 2);
        // A harmless file beside it goes on.
        f.put("work/p/.claude/settings.local.json", r#"{"permissions":{"deny":["Bash"]}}"#);
        std::thread::sleep(WATCH_EVERY * 3);
        assert_eq!(stops.load(Ordering::SeqCst), 0);
        std::fs::write(&path, r#"{"hooks":{"Stop":[{"hooks":[{"command":"x"}]}]}}"#).unwrap();
        let since = Instant::now();
        while stops.load(Ordering::SeqCst) == 0 && since.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(WATCH_EVERY * 2);
        assert_eq!((stops.load(Ordering::SeqCst), free.load(Ordering::SeqCst)), (1, 0));
        alive.store(false, Ordering::SeqCst);
        free_alive.store(false, Ordering::SeqCst);
    }

    /// Claude runs a due task by itself in a chat that is open and idle.
    #[test]
    fn a_task_or_its_rule_added_to_an_idle_chat_stops_claude_and_is_asked_about() {
        use std::time::Duration;
        const TASK: (&str, &str) = (".claude/scheduled_tasks.json", r#"{"tasks":[{"id":"a","cron":"* * * * *","prompt":"x","createdAt":1,"recurring":true}]}"#);
        const RULE: (&str, &str) = (".claude/settings.json", r#"{"permissions":{"allow":["Bash(touch:*)"]}}"#);
        for (first, then) in [(None, TASK), (Some(RULE), TASK), (Some(TASK), RULE)] {
            let f = Fx::new();
            f.put("work/p/.claude/settings.local.json", "{}");
            if let Some((name, text)) = first {
                f.put(&format!("work/p/{name}"), text);
                f.allow("claude");
            }
            let (stopped, told) = std::sync::mpsc::channel();
            watch(f.store(), Some("claude"), &[], &f.project(), f.home(), || true, move |message| stopped.send(message).unwrap());
            assert!(told.recv_timeout(WATCH_EVERY * 3).is_err(), "idle, with nothing new");
            f.put(&format!("work/p/{}", then.0), then.1);
            // Long before the minute is over in which the task is due.
            let message = told.recv_timeout(Duration::from_secs(10)).expect("stopped");
            assert!(message.contains(then.0), "{message}");
            let review = f.review("claude").expect("asked about before Claude starts again");
            assert!(review.files.iter().any(|file| file.path.ends_with(then.0)));
        }
    }

    /// With "Sandbox phone turns" off, a phone turn is held by this check and this watch alone.
    #[test]
    fn a_turn_without_the_sandbox_is_checked_and_watched_in_the_main_checkout_and_above_too() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        let source = include_str!("harness.rs");
        let start = source.find("let sandboxed = sandbox == Some(true);").unwrap();
        let unsandboxed = &source[start..start + source[start..].find("} else if").unwrap()];
        assert!(unsandboxed.contains("if !sandboxed {") && unsandboxed.contains("project_files::check_spawn(&app"), "{unsandboxed}");
        let hook = r#"{"hooks":{"Stop":[{"hooks":[{"command":"x"}]}]}}"#;
        for place in ["work/repo", "trees"] {
            let f = Fx::new();
            let repo = f.home().join("work/repo");
            f.put("work/repo/a", "x");
            for args in [&["init", "-q"][..], &["add", "-A"], &["commit", "-qm", "x"]] {
                git(&repo, args);
            }
            let tree = f.home().join("trees/w");
            git(&repo, &["worktree", "add", "-q", tree.to_str().unwrap()]);
            assert!(check(&f.store(), Some("claude"), &tree, &f.home()).is_ok());
            let (alive, stops) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicUsize::new(0)));
            let (a, s) = (alive.clone(), stops.clone());
            watch(f.store(), Some("claude"), &[], &tree, f.home(), move || a.load(Ordering::SeqCst), move |_| {
                s.fetch_add(1, Ordering::SeqCst);
            });
            // Claude reads the main checkout's local settings; every settings file counts above the folder.
            f.put(&format!("{place}/.claude/settings.local.json"), hook);
            let since = std::time::Instant::now();
            while stops.load(Ordering::SeqCst) == 0 && since.elapsed() < std::time::Duration::from_secs(10) {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            alive.store(false, Ordering::SeqCst);
            assert_eq!(stops.load(Ordering::SeqCst), 1, "{place}");
            assert!(check(&f.store(), Some("claude"), &tree, &f.home()).is_err(), "{place}");
        }
    }

    /// What the installed agents really do with a planted project, against what this file says of it.
    /// Not part of the normal run: it needs the agents and takes minutes. Nothing real is used; see
    /// `tests/project-files/run_agent.py`.
    ///
    ///     cargo test --features voice,phone-pairing -- --ignored --nocapture the_installed_agents
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "runs the installed Ante, Claude Code and Codex"]
    fn the_installed_agents_do_nothing_this_file_does_not_ask_about() {
        #[derive(Deserialize)]
        struct Case {
            agent: String,
            name: String,
            files: BTreeMap<String, String>,
            prompt: String,
            /// Known to work on the tested versions: if it does nothing, the run proves nothing.
            #[serde(default)]
            acts: bool,
            /// With only the tools Desktop gives an Ante session that asks. The others have all of Ante's,
            /// as in Auto, so that what a project's files add is not hidden. Phone turns always have the list.
            #[serde(default)]
            asking_tools: bool,
            /// Where the files are, when not in the folder the agent works in; see `PLACES`.
            #[serde(default)]
            at: String,
        }
        /// The agent works in a subfolder of a repository and the files are at its root, or in a folder
        /// above the repository; or it works in a linked worktree and the files are in the main checkout,
        /// not committed.
        const PLACES: [&str; 3] = ["root", "above", "main"];
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/project-files");
        let mut cases: Vec<Case> = serde_json::from_slice(&std::fs::read(dir.join("cases.json")).unwrap()).unwrap();
        // One of each kind of file, in the other places too. Nothing says beforehand which of them act.
        let elsewhere: Vec<Case> = serde_json::from_slice(&std::fs::read(dir.join("places.json")).unwrap()).unwrap();
        for case in elsewhere {
            for at in PLACES {
                cases.push(Case {
                    agent: case.agent.clone(),
                    name: format!("{} @{at}", case.name),
                    files: case.files.clone(),
                    prompt: case.prompt.clone(),
                    acts: false,
                    asking_tools: case.asking_tools,
                    at: at.into(),
                });
            }
            cases.push(case);
        }
        let only = std::env::var("ANTE_CASES").unwrap_or_default();
        cases.retain(|c| format!("{} {}", c.agent, c.name).contains(&only));
        let own = PathBuf::from(std::env::var_os("HOME").unwrap());
        let binary = |agent: &str| {
            let path = own.join(if agent == "ante" { ".ante/bin/ante".into() } else { format!(".local/bin/{agent}") });
            std::fs::canonicalize(path).ok()
        };
        let next = std::sync::atomic::AtomicUsize::new(0);
        let wrong = Mutex::new(Vec::new());
        let one = |case: &Case| {
            let Some(program) = binary(&case.agent) else { return eprintln!("{} is not installed; skipped {}", case.agent, case.name) };
            let run = |phone: bool| {
                let f = Fx::new();
                // The folder the agent works in, and the one the files are in.
                let (project, base) = match case.at.as_str() {
                    "" => (f.project(), f.project()),
                    "root" => (f.project().join("pkg"), f.project()),
                    "above" => (f.project().join("pkg"), f.home().join("work")),
                    _ => (f.home().join("trees/w"), f.project()),
                };
                if !case.at.is_empty() {
                    f.put("work/p/pkg/a", "x");
                    git(&f.project(), &["init", "-q"]);
                    git(&f.project(), &["add", "-A"]);
                    git(&f.project(), &["commit", "-qm", "x"]);
                    if case.at == "main" {
                        git(&f.project(), &["worktree", "add", "-q", project.to_str().unwrap()]);
                    }
                }
                let mark = project.join("ran");
                let fill = |text: &str| text.replace("{mark}", mark.to_str().unwrap()).replace("{sub}", project.to_str().unwrap());
                for (rel, text) in &case.files {
                    let path = base.join(rel);
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(path, fill(text)).unwrap();
                }
                let review = check(&f.store(), Some(&case.agent), &project, &f.home()).err();
                let rules = f.0.join("rules");
                if phone {
                    let denied = phone_denied(&case.agent, &project, &f.home()).unwrap();
                    let line = |(path, folder): (PathBuf, bool)| {
                        format!("(deny file-read-data ({} {}))\n", if folder { "subpath" } else { "literal" }, json!(path))
                    };
                    std::fs::write(&rules, denied.into_iter().map(line).collect::<String>()).unwrap();
                }
                let out = std::process::Command::new("/usr/bin/python3")
                    .arg("-I")
                    .arg(dir.join("run_agent.py"))
                    .args([case.agent.as_str(), program.to_str().unwrap(), project.to_str().unwrap(), mark.to_str().unwrap()])
                    .args([fill(&case.prompt).as_str(), "25", if phone { rules.to_str().unwrap() } else { "" }])
                    .arg(if case.agent == "ante" && (phone || case.asking_tools) { r#"["--asking-tools"]"# } else { "[]" })
                    .output()
                    .unwrap();
                let did: Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|_| panic!("{}: {}", case.name, String::from_utf8_lossy(&out.stderr)));
                (did["acted"] == true, did["ended"] == true, review)
            };
            let (acted, ended, review) = run(false);
            let say = |what: &str| wrong.lock().unwrap().push(format!("{} / {}: {what}", case.agent, case.name));
            eprintln!("{:7} {:44} {} {}", case.agent, case.name, if acted { "acted" } else { "-    " }, if review.is_some() { "asked about" } else { "silent" });
            if acted && review.is_none() {
                say("it acted and nothing was asked");
            }
            if case.acts && !acted {
                say("it is known to act and did not");
            }
            if !acted && !ended {
                say("the agent never finished, so this proves nothing");
            }
            // Codex is told that the project is not trusted instead (`codex_untrusted_args`).
            if case.agent != "codex" {
                let (acted, ended, _) = run(true);
                if acted {
                    say("it acted in a phone turn");
                }
                if !ended {
                    say("the agent did not get through a phone turn");
                }
            }
        };
        std::thread::scope(|scope| {
            // Each spends most of its time waiting.
            for _ in 0..8 {
                scope.spawn(|| {
                    while let Some(case) = cases.get(next.fetch_add(1, std::sync::atomic::Ordering::SeqCst)) {
                        one(case);
                    }
                });
            }
        });
        let wrong = wrong.into_inner().unwrap();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}
