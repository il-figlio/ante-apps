//! Project items as Markdown files (Milestone E, E-5).
//!
//! An item whose `project_path` is set lives at
//! `<project>/.ante/notes/<folder path>/<slug>.md`: YAML frontmatter plus the
//! body as Markdown. The file is the source of truth and the SQLite row is an
//! index of it. Global (project-less) items are never written to disk.
//!
//! Sync rules (see `sync_project`):
//! * every save/move/delete of a project item writes/moves/removes its file
//!   atomically (temp file + rename in the same directory);
//! * on project open, window focus and from a debounced poller, files are
//!   imported: a file whose mtime is newer than the row's `updated_at` wins, a
//!   new file becomes an item, a deleted file deletes the row, directories are
//!   item folders;
//! * our own writes record a `file_sig` (mtime + length) so they are never
//!   re-imported, which is what prevents feedback loops;
//! * unknown frontmatter keys are kept verbatim in `file_extra_json` and written
//!   back, so a round trip never loses them;
//! * `reminded_at` is app state and never written to the file.
//!
//! No YAML or file-watcher crate is in the dependency tree, so this module has
//! a small YAML-subset reader/writer and a polling watcher.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use unicode_normalization::UnicodeNormalization;

use crate::items::{
    clean_input, get_item, save_folder_inner, upsert_item_inner, ChecklistEntry, Item, ItemFolder,
    ItemFolderSave, ItemUpsert,
};
use crate::session_store::{now_millis, SessionStore};

pub const CHANGED_EVENT: &str = "item-files-changed";
const NOTES_SUBDIR: [&str; 2] = [".ante", "notes"];
const CONFLICTS_DIR: &str = ".conflicts";
const MIGRATION_KEY: &str = "export_v1";
const FILE_MAX_BYTES: u64 = 4 * 1024 * 1024;
const SLUG_MAX_CHARS: usize = 60;
const SCAN_ENTRY_CAP: usize = 20_000;
const SCAN_DEPTH_CAP: usize = 16;

// ---------------------------------------------------------------------------
// File model, frontmatter writer and reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Default)]
pub struct FileItem {
    pub id: Option<String>,
    pub title: Option<String>,
    pub kind: String,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub assignee: Option<String>,
    pub tags: Vec<String>,
    pub due: Option<i64>,
    pub remind: Option<i64>,
    pub done: bool,
    pub checklist: Vec<ChecklistEntry>,
    pub session: Option<String>,
    pub order: Option<f64>,
    pub created: Option<i64>,
    pub updated: Option<i64>,
    pub body: String,
    /// Unknown frontmatter entries as `(key, raw text)`, written back verbatim.
    pub extra: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Parsed {
    pub item: FileItem,
    pub has_frontmatter: bool,
    /// Known keys whose value could not be read (their value is ignored).
    pub warnings: Vec<String>,
}

const KNOWN_KEYS: [&str; 15] = [
    "id",
    "title",
    "kind",
    "status",
    "priority",
    "assignee",
    "tags",
    "due",
    "remind",
    "done",
    "checklist",
    "session",
    "order",
    "created",
    "updated",
];

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    let sod = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z",
        sod / 3600,
        sod % 3600 / 60,
        sod % 60
    )
}

/// Epoch milliseconds, or `YYYY-MM-DD[THH:MM[:SS[.fff]]][Z|+HH:MM]` (UTC when
/// there is no offset).
pub fn ms_from_iso(text: &str) -> Option<i64> {
    let s = text.trim();
    if s.is_empty() {
        return None;
    }
    if s.bytes().all(|b| b.is_ascii_digit()) {
        return s.parse().ok();
    }
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |range: std::ops::Range<usize>| -> Option<i64> { s.get(range)?.parse().ok() };
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let mut ms = days_from_civil(y, mo, d) * 86_400_000;
    let mut rest = &s[10..];
    if rest.is_empty() {
        return Some(ms);
    }
    if !(rest.starts_with('T') || rest.starts_with(' ')) {
        return None;
    }
    rest = &rest[1..];
    let (clock, zone) = match rest.find(|c| c == 'Z' || c == '+' || c == '-') {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, ""),
    };
    let mut parts = clock.split(':');
    let hour: i64 = parts.next()?.parse().ok()?;
    let minute: i64 = parts.next().unwrap_or("0").parse().ok()?;
    let sec_text = parts.next().unwrap_or("0");
    let (sec_whole, frac) = sec_text.split_once('.').unwrap_or((sec_text, ""));
    let second: i64 = sec_whole.parse().ok()?;
    let mut milli: i64 = 0;
    if !frac.is_empty() {
        let digits: String = frac.chars().take(3).collect();
        milli = format!("{digits:0<3}").parse().ok()?;
    }
    ms += ((hour * 60 + minute) * 60 + second) * 1000 + milli;
    if zone.len() > 1 {
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        let digits: String = zone[1..].chars().filter(|c| *c != ':').collect();
        let hh: i64 = digits.get(0..2)?.parse().ok()?;
        let mm: i64 = digits.get(2..4).unwrap_or("00").parse().ok()?;
        ms -= sign * (hh * 60 + mm) * 60_000;
    }
    Some(ms)
}

fn yaml_plain_safe(text: &str) -> bool {
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_alphabetic() || text.ends_with(' ') {
        return false;
    }
    if !text
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '_' | '/' | '-' | '@'))
    {
        return false;
    }
    !matches!(
        text.to_ascii_lowercase().as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "y" | "n"
    )
}

/// Plain when safe, otherwise a double-quoted (JSON-compatible) YAML string.
fn yaml_str(text: &str) -> String {
    if yaml_plain_safe(text) {
        return text.to_string();
    }
    let quoted = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    quoted
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
        .replace('\u{0085}', "\\u0085")
}

fn yaml_number(value: f64) -> String {
    serde_json::Number::from_f64(value)
        .map(|n| n.to_string())
        .unwrap_or_else(|| "0".into())
}

pub fn render(item: &FileItem) -> String {
    let mut out = String::from("---\n");
    let mut line = |key: &str, value: String| {
        out.push_str(key);
        out.push_str(": ");
        out.push_str(&value);
        out.push('\n');
    };
    if let Some(id) = &item.id {
        line("id", yaml_str(id));
    }
    if let Some(title) = &item.title {
        line("title", yaml_str(title));
    }
    line("kind", yaml_str(&item.kind));
    if let Some(v) = &item.status {
        line("status", yaml_str(v));
    }
    if let Some(v) = &item.priority {
        line("priority", yaml_str(v));
    }
    if let Some(v) = &item.assignee {
        line("assignee", yaml_str(v));
    }
    let tags: Vec<String> = item.tags.iter().map(|t| yaml_str(t)).collect();
    line("tags", format!("[{}]", tags.join(", ")));
    if let Some(v) = item.due {
        line("due", iso_from_ms(v));
    }
    if let Some(v) = item.remind {
        line("remind", iso_from_ms(v));
    }
    line("done", item.done.to_string());
    if !item.checklist.is_empty() {
        line("checklist", String::new());
        // `line` leaves a trailing space after the colon; harmless but tidy it.
        out.truncate(out.trim_end_matches([' ', '\n']).len());
        out.push('\n');
        for entry in &item.checklist {
            out.push_str(&format!(
                "  - {{id: {}, text: {}, done: {}}}\n",
                yaml_str(&entry.id),
                yaml_str(&entry.text),
                entry.done
            ));
        }
    }
    let mut line = |key: &str, value: String| {
        out.push_str(key);
        out.push_str(": ");
        out.push_str(&value);
        out.push('\n');
    };
    if let Some(v) = &item.session {
        line("session", yaml_str(v));
    }
    if let Some(v) = item.order {
        line("order", yaml_number(v));
    }
    if let Some(v) = item.created {
        line("created", iso_from_ms(v));
    }
    if let Some(v) = item.updated {
        line("updated", iso_from_ms(v));
    }
    for (_, raw) in &item.extra {
        out.push_str(raw.trim_end_matches('\n'));
        out.push('\n');
    }
    out.push_str("---\n");
    if !item.body.is_empty() {
        out.push('\n');
        out.push_str(&item.body);
    }
    out
}

fn is_quote_end(chars: &[char], at: usize, quote: char) -> bool {
    if chars[at] != quote {
        return false;
    }
    if quote == '"' {
        let mut back = 0;
        let mut i = at;
        while i > 0 && chars[i - 1] == '\\' {
            back += 1;
            i -= 1;
        }
        return back % 2 == 0;
    }
    true
}

/// Splits on commas that are outside quotes and brackets.
fn split_top(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some(q) => {
                current.push(c);
                if q == '\'' && c == '\'' && chars.get(i + 1) == Some(&'\'') {
                    current.push('\'');
                    i += 1;
                } else if is_quote_end(&chars, i, q) {
                    quote = None;
                }
            }
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    current.push(c);
                }
                '[' | '{' => {
                    depth += 1;
                    current.push(c);
                }
                ']' | '}' => {
                    depth -= 1;
                    current.push(c);
                }
                ',' if depth == 0 => parts.push(std::mem::take(&mut current)),
                _ => current.push(c),
            },
        }
        i += 1;
    }
    if !current.trim().is_empty() {
        parts.push(current);
    }
    parts
}

/// `key: value` or `key:`; the key may be quoted.
fn key_split(text: &str) -> Option<(String, String)> {
    let text = text.trim_start();
    let first = text.chars().next()?;
    if matches!(first, '[' | '{' | '#' | '&' | '*' | '!' | '|' | '>') {
        return None;
    }
    if first == '"' || first == '\'' {
        let chars: Vec<char> = text.chars().collect();
        let mut end = None;
        for at in 1..chars.len() {
            if is_quote_end(&chars, at, first) {
                end = Some(at);
                break;
            }
        }
        let end = end?;
        let after: String = chars[end + 1..].iter().collect();
        let rest = after.strip_prefix(':')?;
        if !(rest.is_empty() || rest.starts_with(' ')) {
            return None;
        }
        let key: String = chars[1..end].iter().collect();
        return Some((key, rest.trim().to_string()));
    }
    let at = if text.ends_with(':') {
        text.len() - 1
    } else {
        text.find(": ")?
    };
    let key = text[..at].trim();
    if key.is_empty() {
        return None;
    }
    Some((key.to_string(), text[at + 1..].trim().to_string()))
}

fn parse_scalar(text: &str) -> Result<Value, String> {
    let s = text.trim();
    if s.is_empty() || s == "~" || s == "null" || s == "Null" || s == "NULL" {
        return Ok(Value::Null);
    }
    let chars: Vec<char> = s.chars().collect();
    if chars[0] == '"' || chars[0] == '\'' {
        let quote = chars[0];
        let mut at = 1;
        let mut end = None;
        while at < chars.len() {
            if quote == '\'' && chars[at] == '\'' && chars.get(at + 1) == Some(&'\'') {
                at += 2;
                continue;
            }
            if is_quote_end(&chars, at, quote) {
                end = Some(at);
                break;
            }
            at += 1;
        }
        let end = end.ok_or("unterminated string")?;
        let tail: String = chars[end + 1..].iter().collect();
        let tail = tail.trim();
        if !(tail.is_empty() || tail.starts_with('#')) {
            return Err("text after a quoted string".into());
        }
        let literal: String = chars[..=end].iter().collect();
        return if quote == '"' {
            serde_json::from_str::<String>(&literal)
                .map(Value::String)
                .map_err(|e| e.to_string())
        } else {
            Ok(Value::String(
                chars[1..end].iter().collect::<String>().replace("''", "'"),
            ))
        };
    }
    let plain = match s.find(" #") {
        Some(at) => s[..at].trim_end(),
        None => s,
    };
    match plain {
        "true" | "True" | "TRUE" => return Ok(Value::Bool(true)),
        "false" | "False" | "FALSE" => return Ok(Value::Bool(false)),
        _ => {}
    }
    if let Ok(int) = plain.parse::<i64>() {
        return Ok(Value::from(int));
    }
    if plain.contains(['.', 'e', 'E']) {
        if let Ok(float) = plain.parse::<f64>() {
            if let Some(n) = serde_json::Number::from_f64(float) {
                return Ok(Value::Number(n));
            }
        }
    }
    Ok(Value::String(plain.to_string()))
}

fn parse_flow(text: &str) -> Result<Value, String> {
    let s = text.trim();
    if let Some(inner) = s.strip_prefix('[') {
        let inner = inner
            .trim_end()
            .strip_suffix(']')
            .ok_or("unterminated list")?;
        return split_top(inner)
            .iter()
            .map(|part| parse_flow(part))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array);
    }
    if let Some(inner) = s.strip_prefix('{') {
        let inner = inner
            .trim_end()
            .strip_suffix('}')
            .ok_or("unterminated map")?;
        let mut map = serde_json::Map::new();
        for part in split_top(inner) {
            let (key, value) = key_split(&part).ok_or("bad map entry")?;
            map.insert(key, parse_flow(&value)?);
        }
        return Ok(Value::Object(map));
    }
    parse_scalar(s)
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn parse_block(lines: &[&str]) -> Result<Value, String> {
    let lines: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .collect();
    let Some(first) = lines.first() else {
        return Ok(Value::Null);
    };
    let base = indent_of(first);
    let trimmed = first.trim_start();
    if trimmed == "-" || trimmed.starts_with("- ") {
        let mut items: Vec<Vec<&str>> = Vec::new();
        for line in &lines {
            let t = line.trim_start();
            if indent_of(line) == base && (t == "-" || t.starts_with("- ")) {
                items.push(vec![*line]);
            } else if let Some(current) = items.last_mut() {
                current.push(*line);
            } else {
                return Err("unexpected indentation".into());
            }
        }
        let mut out = Vec::new();
        for item in items {
            let head = item[0].trim_start()[1..].trim_start();
            let tail = &item[1..];
            if head.is_empty() {
                out.push(parse_block(tail)?);
            } else if let Some((key, rest)) = key_split(head) {
                let mut map = serde_json::Map::new();
                map.insert(key, parse_flow(&rest)?);
                for line in tail {
                    let (k, v) = key_split(line).ok_or("bad map entry")?;
                    map.insert(k, parse_flow(&v)?);
                }
                out.push(Value::Object(map));
            } else if tail.is_empty() {
                if head.starts_with("[x] ") || head.starts_with("[ ] ") {
                    out.push(Value::String(head.to_string()));
                } else {
                    out.push(parse_flow(head)?);
                }
            } else {
                return Err("multi-line list item".into());
            }
        }
        return Ok(Value::Array(out));
    }
    let mut map = serde_json::Map::new();
    for line in &lines {
        let (key, value) = key_split(line).ok_or("bad map entry")?;
        map.insert(key, parse_flow(&value)?);
    }
    Ok(Value::Object(map))
}

fn parse_entry_value(rest: &str, cont: &[&str]) -> Result<Value, String> {
    let rest = rest.trim();
    let cont: Vec<&str> = cont
        .iter()
        .copied()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .collect();
    if rest.is_empty() {
        return parse_block(&cont);
    }
    if rest.starts_with('|') || rest.starts_with('>') {
        return Err("block scalars are not supported".into());
    }
    if cont.is_empty() {
        return parse_flow(rest);
    }
    if rest.starts_with('[') || rest.starts_with('{') {
        let joined: Vec<&str> = std::iter::once(rest)
            .chain(cont.iter().map(|l| l.trim()))
            .collect();
        return parse_flow(&joined.join(" "));
    }
    if rest.starts_with('"') || rest.starts_with('\'') {
        return Err("multi-line quoted string".into());
    }
    let joined: Vec<&str> = std::iter::once(rest)
        .chain(cont.iter().map(|l| l.trim()))
        .collect();
    Ok(Value::String(joined.join(" ")))
}

fn value_string(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()).filter(|s| !s.trim().is_empty()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn value_ms(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => ms_from_iso(s),
        _ => None,
    }
}

fn value_tags(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items.iter().filter_map(value_string).collect(),
        Value::String(s) => s
            .split(',')
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn value_checklist(value: &Value) -> Result<Vec<ChecklistEntry>, String> {
    let Value::Array(items) = value else {
        return if value.is_null() {
            Ok(Vec::new())
        } else {
            Err("checklist must be a list".into())
        };
    };
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        match item {
            Value::Object(map) => {
                let text = map.get("text").and_then(value_string).unwrap_or_default();
                out.push(ChecklistEntry {
                    id: map
                        .get("id")
                        .and_then(value_string)
                        .unwrap_or_else(|| format!("c{}", index + 1)),
                    text,
                    done: matches!(map.get("done"), Some(Value::Bool(true))),
                });
            }
            other => {
                let Some(text) = value_string(other) else {
                    continue;
                };
                let (done, text) = if let Some(t) = text.strip_prefix("[x] ") {
                    (true, t.to_string())
                } else if let Some(t) = text.strip_prefix("[ ] ") {
                    (false, t.to_string())
                } else {
                    (false, text)
                };
                out.push(ChecklistEntry {
                    id: format!("c{}", index + 1),
                    text,
                    done,
                });
            }
        }
    }
    Ok(out)
}

/// True when every non-blank, non-comment line of the candidate head is a
/// top-level `key: value` entry or a continuation (indented or list item) of
/// one. Anything else means the `---` was a thematic break, not frontmatter.
fn head_is_frontmatter(head: &str) -> bool {
    let mut have_entry = false;
    for line in head.lines() {
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with([' ', '\t']) || line.starts_with("- ") || line == "-" {
            if !have_entry {
                return false;
            }
            continue;
        }
        match key_split(line) {
            Some((_, _)) => {
                let trimmed = line.trim_start();
                let quoted = trimmed.starts_with(['"', '\'']);
                if !quoted {
                    let key_end = if trimmed.ends_with(':') {
                        trimmed.len() - 1
                    } else {
                        trimmed.find(": ").unwrap_or(0)
                    };
                    if trimmed[..key_end].contains(char::is_whitespace) {
                        return false;
                    }
                }
                have_entry = true;
            }
            None => return false,
        }
    }
    true
}

pub fn parse(source: &str) -> Parsed {
    let text = source.replace("\r\n", "\n");
    let mut parsed = Parsed {
        item: FileItem {
            kind: "note".into(),
            ..FileItem::default()
        },
        ..Parsed::default()
    };
    let rest = match text.strip_prefix("---\n") {
        Some(rest) => rest,
        None if text == "---" => "",
        None => {
            parsed.item.body = text;
            return parsed;
        }
    };
    // Closing delimiter: a line that is exactly `---` or `...`.
    let mut head_end = None;
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        let bare = line.trim_end_matches('\n');
        if bare == "---" || bare == "..." {
            head_end = Some((offset, offset + line.len()));
            break;
        }
        offset += line.len();
    }
    let Some((head_len, body_start)) = head_end else {
        // Unterminated frontmatter: treat the whole file as the body.
        parsed.item.body = text;
        return parsed;
    };
    let head = &rest[..head_len];
    if !head_is_frontmatter(head) {
        // A thematic break followed by prose: not frontmatter. Keep every
        // byte as the body so nothing is dropped.
        parsed.item.body = text;
        return parsed;
    }
    parsed.has_frontmatter = true;
    let body = &rest[body_start..];
    parsed.item.body = body.strip_prefix('\n').unwrap_or(body).to_string();

    // Group lines into top-level entries.
    let mut entries: Vec<(String, String, Vec<&str>, Vec<&str>)> = Vec::new();
    // (key, value-on-first-line, continuation lines, all raw lines)
    for line in head.lines() {
        let top_level = !line.starts_with([' ', '\t']) && !line.starts_with('#');
        let is_item = line.starts_with("- ") || line == "-";
        if top_level && !is_item && !line.trim().is_empty() {
            if let Some((key, rest)) = key_split(line) {
                entries.push((key, rest, Vec::new(), vec![line]));
                continue;
            }
        }
        if let Some(last) = entries.last_mut() {
            last.2.push(line);
            last.3.push(line);
        }
    }
    let item = &mut parsed.item;
    for (key, rest, cont, raw) in entries {
        if !KNOWN_KEYS.contains(&key.as_str()) {
            let mut raw_text = raw.join("\n");
            while raw_text.ends_with('\n') {
                raw_text.pop();
            }
            item.extra.push((key, raw_text));
            continue;
        }
        let value = match parse_entry_value(&rest, &cont) {
            Ok(value) => value,
            Err(error) => {
                parsed.warnings.push(format!("{key}: {error}"));
                continue;
            }
        };
        match key.as_str() {
            "id" => item.id = value_string(&value),
            "title" => item.title = value_string(&value),
            "kind" => {
                item.kind = value_string(&value)
                    .map(|k| k.to_ascii_lowercase())
                    .unwrap_or_else(|| "note".into())
            }
            "status" => item.status = value_string(&value),
            "priority" => item.priority = value_string(&value),
            "assignee" => item.assignee = value_string(&value),
            "session" => item.session = value_string(&value),
            "tags" => item.tags = value_tags(&value),
            "due" => item.due = value_ms(&value),
            "remind" => item.remind = value_ms(&value),
            "created" => item.created = value_ms(&value),
            "updated" => item.updated = value_ms(&value),
            "done" => item.done = matches!(value, Value::Bool(true)),
            "order" => item.order = value.as_f64(),
            "checklist" => match value_checklist(&value) {
                Ok(list) => item.checklist = list,
                Err(error) => parsed.warnings.push(format!("checklist: {error}")),
            },
            _ => {}
        }
    }
    parsed
}

// ---------------------------------------------------------------------------
// Paths, slugs, atomic writes
// ---------------------------------------------------------------------------

/// The one spelling of a project path used everywhere (rows, folders, file
/// paths): trimmed, symlinks and `..` resolved when the path exists, trailing
/// slashes removed. `/repo`, `/repo/` and `/repo/sub/..` are one project.
pub fn canonical_project(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(real) = fs::canonicalize(trimmed) {
        let text = real.to_string_lossy().to_string();
        if !text.is_empty() {
            return text;
        }
    }
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_string()
    } else {
        stripped.to_string()
    }
}

const SCOPE_MARK: &str = "--p";

fn fnv32(text: &str) -> u32 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in text.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    ((hash >> 32) ^ hash) as u32
}

/// Row id for a file whose own id is already used by another project: the
/// same frontmatter id can exist once per project (a second checkout of a
/// repo), so the file never has to be rewritten to change its id.
fn scope_id(base: &str, project: &str) -> String {
    let base: String = strip_scope(base).chars().take(100).collect();
    format!("{base}{SCOPE_MARK}{:08x}", fnv32(project))
}

/// Inverse of `scope_id`: the id as written in the file.
fn strip_scope(id: &str) -> &str {
    if let Some(at) = id.len().checked_sub(SCOPE_MARK.len() + 8) {
        if id.is_char_boundary(at)
            && id[at..].starts_with(SCOPE_MARK)
            && id[at + SCOPE_MARK.len()..]
                .bytes()
                .all(|b| b.is_ascii_hexdigit())
            && at > 0
        {
            return &id[..at];
        }
    }
    id
}

/// Case- and normalization-insensitive form for matching directory names.
fn fold_name(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

pub fn notes_root(project: &str) -> PathBuf {
    let mut path = PathBuf::from(project);
    for part in NOTES_SUBDIR {
        path.push(part);
    }
    path
}

/// Refuses a path whose `.ante/notes` tree is reached through a symlink. The tree
/// comes with the repository, so a committed link (`.ante/notes -> ../../Documents`)
/// would have the sync import, rewrite and delete files outside the project.
/// `path` is the notes root or anything below it; missing parts are fine.
fn refuse_linked(path: &Path) -> Result<(), String> {
    let parts: Vec<_> = path.components().collect();
    let Some(start) = parts
        .windows(2)
        .rposition(|w| w[0].as_os_str() == NOTES_SUBDIR[0] && w[1].as_os_str() == NOTES_SUBDIR[1])
    else {
        return Err(format!("{} is not in a notes folder", path.display()));
    };
    let mut current: PathBuf = parts[..start].iter().collect();
    for part in &parts[start..] {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "{} is a symbolic link; notes are only kept inside the project",
                    current.display()
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(format!("{}: {error}", current.display())),
        }
    }
    Ok(())
}

/// Lowercase, hyphen-separated words of the NFC-normalized title. Unicode
/// letters are kept; an empty result becomes `untitled`.
pub fn file_slug(title: &str) -> String {
    let normalized: String = title.nfc().collect();
    let mut out = String::new();
    let mut dash = false;
    for ch in normalized.chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
    }
    let trimmed: String = out
        .trim_end_matches('-')
        .chars()
        .take(SLUG_MAX_CHARS)
        .collect();
    let trimmed = trimmed.trim_end_matches('-').to_string();
    if trimmed.is_empty() {
        "untitled".into()
    } else {
        trimmed
    }
}

fn is_placeholder_slug(slug: &str) -> bool {
    let base = strip_collision_suffix(slug);
    base == "untitled"
}

/// `my-note-2` -> `my-note` (only a trailing `-<digits>`).
fn strip_collision_suffix(stem: &str) -> &str {
    match stem.rsplit_once('-') {
        Some((head, tail))
            if !head.is_empty() && !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) =>
        {
            head
        }
        _ => stem,
    }
}

/// A folder name as a directory name: path separators and reserved characters
/// become `-`; leading dots are dropped so it is never a hidden directory.
pub fn dir_name(name: &str) -> String {
    let cleaned: String = name
        .nfc()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '-'
            } else {
                c
            }
        })
        .collect();
    let edge = |c: char| c == '.' || c.is_whitespace();
    let cut: String = cleaned.trim_start_matches(edge).chars().take(100).collect();
    match cut.trim_end_matches(edge) {
        "" => "folder".into(),
        name => name.into(),
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Writes `contents` to a temp file in the same directory, then renames it
/// over `path`. The temp name starts with a dot, so scans ignore it.
pub fn atomic_write(path: &Path, contents: &str) -> Result<(), String> {
    write_file(path, contents, || true).map(|_| ())
}

/// As `atomic_write`, while `still` says that nothing changed meanwhile. Returns the signature of what was written: it is
/// taken before the rename, so it is never that of a file which another program puts there.
fn write_file(path: &Path, contents: &str, still: impl FnOnce() -> bool) -> Result<String, String> {
    let dir = path.parent().ok_or("File has no parent directory")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("item");
    let temp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| -> std::io::Result<String> {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(contents.as_bytes())?;
        let original = crate::nofollow::open(path).ok();
        crate::keep_meta::attributes(original.as_ref(), &file);
        if let Some(meta) = original.as_ref().and_then(|old| old.metadata().ok()) {
            file.set_permissions(meta.permissions())?;
        }
        file.sync_all()?;
        let sig = sig_from(&fs::metadata(&temp)?);
        meanwhile("write", path);
        if !still() {
            return Err(std::io::Error::other(format!("{} changed at this moment and was left as it is", path.display())));
        }
        fs::rename(&temp, path)?;
        crate::keep_meta::access_list(original.as_ref(), &file);
        meanwhile("written", path);
        Ok(sig)
    })();
    result.map_err(|error| {
        let _ = fs::remove_file(&temp);
        error.to_string()
    })
}

#[cfg(test)]
type Meanwhile = Option<(&'static str, Box<dyn FnOnce(&Path)>)>;
#[cfg(test)]
thread_local! {
    static MEANWHILE: std::cell::RefCell<Meanwhile> = const { std::cell::RefCell::new(None) };
}

/// A moment at which another program can change a file. Only tests do something here, once.
fn meanwhile(_moment: &str, _path: &Path) {
    #[cfg(test)]
    if MEANWHILE.with_borrow(|set| set.as_ref().is_some_and(|(moment, _)| *moment == _moment)) {
        let (_, change) = MEANWHILE.take().unwrap();
        change(_path);
    }
}

fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Two changes within one millisecond that leave the length look the same.
fn sig_from(meta: &fs::Metadata) -> String {
    format!("{}:{}", file_mtime_ms(meta), meta.len())
}

fn sig_of(path: &Path) -> Option<String> {
    fs::metadata(path).ok().as_ref().map(sig_from)
}

fn is_notes_path(path: &Path) -> bool {
    let parts: Vec<_> = path
        .components()
        .map(|c| c.as_os_str().to_owned())
        .collect();
    parts
        .windows(2)
        .any(|w| w[0] == NOTES_SUBDIR[0] && w[1] == NOTES_SUBDIR[1])
        && !path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Writes `text` under a free name in `.conflicts/`. An error means that there is no copy, and that what it was made of
/// must stay.
fn keep_copy(root: &Path, path: &Path, kind: &str, text: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = root.join(CONFLICTS_DIR);
    let failed = |error: std::io::Error| {
        format!("{} was left as it is, because no copy of it could be made in {}: {error}", path.display(), dir.display())
    };
    // The folder comes with the repository and can be a link to one of the person's. Looked at again once it is there;
    // `create_new` below follows no link either.
    let linked = |error: String| format!("{} was left as it is, because no copy of it could be made: {error}", path.display());
    refuse_linked(&dir).map_err(linked)?;
    fs::create_dir_all(&dir).map_err(failed)?;
    refuse_linked(&dir).map_err(linked)?;
    // Once is enough, or a write that fails after its copy would add one each time it is tried again.
    let same = |entry: &fs::DirEntry| {
        entry.metadata().is_ok_and(|meta| meta.is_file() && meta.len() == text.len() as u64)
            && fs::read(entry.path()).is_ok_and(|copy| copy == text)
    };
    if fs::read_dir(&dir).map_err(failed)?.flatten().any(|entry| same(&entry)) {
        return Ok(());
    }
    // Short enough for a file name with what is added.
    let stem: String = path.file_stem().and_then(|s| s.to_str()).unwrap_or("item").chars().take(60).collect();
    let now = now_millis();
    for n in 1.. {
        let again = if n == 1 { String::new() } else { format!("-{n}") };
        let target = dir.join(format!("{stem}-{now}{again}{kind}.md"));
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            file => file.map_err(failed)?,
        };
        if let Err(error) = file.write_all(text).and_then(|()| file.sync_all()) {
            let _ = fs::remove_file(&target);
            return Err(failed(error));
        }
        break;
    }
    Ok(())
}

/// The texts of a file as a save takes them.
fn file_input(file: &FileItem) -> ItemUpsert {
    ItemUpsert {
        id: file.id.clone().unwrap_or_default(),
        title: file.title.clone().unwrap_or_default(),
        body: file.body.clone(),
        tags: file.tags.clone(),
        source_session_id: None,
        source_cwd: None,
        finalize_slug: true,
        kind: Some(file.kind.clone()),
        folder_id: None,
        checklist: Some(file.checklist.clone()),
        status: Some(file.status.clone()),
        priority: Some(file.priority.clone()),
        assignee: Some(file.assignee.clone()),
        project_path: None,
        linked_session_id: Some(file.session.clone()),
        due_at: Some(file.due),
        remind_at: Some(file.remind),
        done: Some(file.done),
        order: file.order,
    }
}

/// Whether the file of `item` has anything that the item does not keep: a comment, a second key of one name, a value that
/// is not understood or is cut, another ID. It is read and cleaned as an import does it, and written again. Never for a
/// file that the app wrote. Line ends do not count.
fn holds_more(path: &Path, item: &Item) -> bool {
    let Ok(text) = fs::read_to_string(path) else { return true };
    let text = text.replace("\r\n", "\n");
    let file = parse(&text).item;
    let Ok(kept) = clean_input(&file_input(&file)) else { return true };
    let kept = FileItem {
        id: file.id.map(|_| strip_scope(&item.note.id).to_string()),
        title: file.title.map(|_| kept.title),
        created: file.created.map(|_| item.note.created_at),
        tags: kept.tags,
        status: kept.status.flatten(),
        priority: kept.priority.flatten(),
        assignee: kept.assignee.flatten(),
        session: kept.linked_session_id.flatten(),
        checklist: kept.checklist.unwrap_or_default(),
        done: kept.done.unwrap_or_default(),
        ..file
    };
    render(&kept).trim_end_matches('\n') != text.trim_end_matches('\n')
}

/// Whether something is lost when the file goes. Its own keys are in no copy then, while a rewrite keeps them.
fn holds_more_than_note(path: &Path, item: &Item) -> bool {
    holds_more(path, item) || fs::read_to_string(path).map_or(true, |text| !parse(&text).item.extra.is_empty())
}

/// Copies a file we are about to overwrite or remove into `.conflicts/`.
fn backup_file(root: &Path, path: &Path) -> Result<(), String> {
    match fs::read(path) {
        Ok(contents) => keep_copy(root, path, "", &contents),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{} was left as it is, because it could not be read: {error}", path.display())),
    }
}

/// Keeps the row's version of an item in `.conflicts/` before a file that
/// differs overwrites it.
fn backup_row(root: &Path, path: &Path, row: &FileItem) -> Result<(), String> {
    keep_copy(root, path, "-row", render(row).as_bytes())
}

// ---------------------------------------------------------------------------
// Database glue
// ---------------------------------------------------------------------------

fn add_column(conn: &Connection, name: &str, ddl: &str) -> rusqlite::Result<()> {
    let present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = ?1",
        params![name],
        |row| row.get(0),
    )?;
    if present == 0 {
        conn.execute(&format!("ALTER TABLE notes ADD COLUMN {name} {ddl}"), [])?;
    }
    Ok(())
}

/// Idempotent; called from `items::ensure_items_schema`.
pub fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    // Absolute path of the item's file; NULL for global items or not yet written.
    add_column(conn, "file_path", "TEXT")?;
    // "<mtime_ms>:<len>" of the file as we last wrote or imported it; NULL marks
    // a row whose file still has to be (re)written.
    add_column(conn, "file_sig", "TEXT")?;
    // JSON array of [key, raw text] for frontmatter keys we do not know.
    add_column(conn, "file_extra_json", "TEXT")?;
    // Legacy tick counter, unused since wall-clock expiry.
    add_column(conn, "tomb_ticks", "INTEGER NOT NULL DEFAULT 0")?;
    // Wall-clock ms when the row became a tombstone (see `TOMBSTONE_KIND`).
    add_column(conn, "tombstoned_at", "INTEGER")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS item_files_meta (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         );",
    )
}

// ---------------------------------------------------------------------------
// Git awareness and tombstones (Milestone F-4)
// ---------------------------------------------------------------------------
//
// A branch switch, stash or checkout removes committed note files from disk.
// Deleting the rows then would lose app state (`reminded_at`) and fire the
// reminder a second time when the file comes back.
//
// Deletion rule (decision F-4): inside a git work tree, ANY row whose file
// vanished becomes a tombstone (`content_kind = 'note-tombstone'`, which every
// item/note/reminder query already excludes, all filtering on
// `content_kind = 'note'`). We deliberately do not try to detect checkouts,
// stashes, rebases or lock files: those signals are racy and miss cases (stash
// does not move HEAD, a checkout can happen while the app is closed). A
// tombstone is hard-deleted only once it has been missing for
// `TOMBSTONE_TTL_MS` of wall-clock time (14 days) with no matching file; a
// returning file (matched by path or id) revives it with all of its state.
// Deleting a note in the app removes its row directly. Outside git (no
// repository) a vanished file deletes the row immediately, as before.

const TOMBSTONE_KIND: &str = "note-tombstone";
const TOMBSTONE_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
/// Minimum gap between the poller's forced aging syncs per project.
const AGING_SYNC_GAP: Duration = Duration::from_secs(30);
const FAILED_SYNC_GAP: Duration = Duration::from_secs(60);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The `.git` directory of the checkout containing `project` and the common
/// directory (the same for a plain checkout; the main repo's `.git` for a linked
/// worktree, where `.git` is a file holding `gitdir: <path>`).
pub(crate) fn find_git_dirs(project: &Path) -> Option<(PathBuf, PathBuf)> {
    for dir in project.ancestors() {
        let dot = dir.join(".git");
        let Ok(meta) = fs::symlink_metadata(&dot) else {
            continue;
        };
        if meta.is_dir() {
            return Some((dot.clone(), dot));
        }
        let text = fs::read_to_string(&dot).ok()?;
        let target = text.lines().find_map(|l| l.trim().strip_prefix("gitdir:"))?.trim();
        let gitdir = if Path::new(target).is_absolute() {
            PathBuf::from(target)
        } else {
            dir.join(target)
        };
        let common = fs::read_to_string(gitdir.join("commondir"))
            .ok()
            .map(|c| {
                let c = c.trim();
                if Path::new(c).is_absolute() {
                    PathBuf::from(c)
                } else {
                    gitdir.join(c)
                }
            })
            .unwrap_or_else(|| gitdir.clone());
        return Some((gitdir, common));
    }
    None
}

/// Whether `project` sits inside a git work tree.
fn in_git(project: &str) -> bool {
    find_git_dirs(Path::new(project)).is_some()
}

fn has_tombstones(conn: &Connection, project: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM notes WHERE project_path = ?1 AND content_kind = ?2",
        params![project, TOMBSTONE_KIND],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .unwrap_or(false)
}

/// Brings back tombstones whose file (or id) is present again.
fn revive_tombstones(
    conn: &Connection,
    project: &str,
    scanned_paths: &HashSet<String>,
    file_ids: &HashSet<String>,
) -> usize {
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, file_path FROM notes WHERE project_path = ?1 AND content_kind = ?2",
    ) else {
        return 0;
    };
    let tombs: Vec<(String, Option<String>)> = stmt
        .query_map(params![project, TOMBSTONE_KIND], |r| Ok((r.get(0)?, r.get(1)?)))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default();
    drop(stmt);
    let mut revived = 0;
    for (id, path) in tombs {
        let back = path.as_deref().is_some_and(|p| scanned_paths.contains(p))
            || file_ids.contains(&id)
            || file_ids.iter().any(|f| scope_id(f, project) == id);
        if back
            && conn
                .execute(
                    "UPDATE notes SET content_kind = 'note', tombstoned_at = NULL
                     WHERE id = ?1 AND content_kind = ?2",
                    params![id, TOMBSTONE_KIND],
                )
                .is_ok()
        {
            revived += 1;
        }
    }
    revived
}

/// Deletes tombstones missing for longer than `TOMBSTONE_TTL_MS` as of `now`.
/// Returns how many were deleted.
fn age_tombstones(conn: &Connection, project: &str, now: i64) -> usize {
    conn.execute(
        "DELETE FROM notes WHERE project_path = ?1 AND content_kind = ?2
         AND COALESCE(tombstoned_at, 0) <= ?3",
        params![project, TOMBSTONE_KIND, now - TOMBSTONE_TTL_MS],
    )
    .unwrap_or(0)
}

/// Appends `pattern` to the repo's `info/exclude` (shared by all worktrees, so
/// it lives in the common dir). Idempotent; never touches `.gitignore`; does
/// nothing outside a git checkout.
pub(crate) fn ensure_git_exclude(project: &Path, pattern: &str) -> Result<bool, String> {
    // A folder that came as an archive can name any other as its `.git`, and `exclude` can be a link to any file.
    let Some(common) = crate::git_harden::own_common_dir(project) else {
        return Ok(false);
    };
    let file = common.join("info").join("exclude");
    let ordinary = |path: &Path, is: fn(&fs::Metadata) -> bool| match fs::symlink_metadata(path) {
        Ok(meta) => is(&meta),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    };
    if !ordinary(&common.join("info"), fs::Metadata::is_dir) || !ordinary(&file, fs::Metadata::is_file) {
        return Ok(false);
    }
    // Bytes, not text: the user's own rules may hold any encoding, and only a
    // missing file counts as empty.
    let existing = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.to_string()),
    };
    if existing
        .split(|b| *b == b'\n')
        .any(|line| line.trim_ascii() == pattern.as_bytes())
    {
        return Ok(false);
    }
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut text = existing;
    if !text.is_empty() && !text.ends_with(b"\n") {
        text.push(b'\n');
    }
    text.extend_from_slice(pattern.as_bytes());
    text.push(b'\n');
    // Whole or not at all: these are the person's own rules.
    let temp = file.with_file_name(format!(".exclude.ante-{}", uuid::Uuid::new_v4().simple()));
    let written = fs::write(&temp, text)
        .and_then(|()| fs::metadata(&file).map_or(Ok(()), |meta| fs::set_permissions(&temp, meta.permissions())))
        .and_then(|()| fs::rename(&temp, &file));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written.map_err(|e| e.to_string())?;
    Ok(true)
}

#[derive(Debug, Clone, Default)]
struct RowFile {
    path: Option<String>,
    sig: Option<String>,
    extra: Vec<(String, String)>,
}

fn row_file(conn: &Connection, id: &str) -> rusqlite::Result<RowFile> {
    let found = conn
        .query_row(
            "SELECT file_path, file_sig, file_extra_json FROM notes WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(match found {
        Some((path, sig, extra)) => RowFile {
            path,
            sig,
            extra: extra
                .and_then(|json| serde_json::from_str(&json).ok())
                .unwrap_or_default(),
        },
        None => RowFile::default(),
    })
}

fn set_row_file(
    conn: &Connection,
    id: &str,
    path: Option<&str>,
    sig: Option<&str>,
    extra: &[(String, String)],
) -> rusqlite::Result<()> {
    let extra_json = if extra.is_empty() {
        None
    } else {
        serde_json::to_string(extra).ok()
    };
    conn.execute(
        "UPDATE notes SET file_path = ?2, file_sig = ?3, file_extra_json = ?4 WHERE id = ?1",
        params![id, path, sig, extra_json],
    )?;
    Ok(())
}

/// Takes over a file that was changed outside the app although the note reads the same: its own keys and comments are not
/// in the row. `updated_at` moves too, so that a question about the version before does not count for this one. The
/// signature is the file's own, so the next sync finds nothing to do.
fn adopt_file(conn: &Connection, id: &str, path: &str, sig: Option<&str>, extra: &[(String, String)], report: &mut SyncReport) {
    let extra = (!extra.is_empty()).then(|| serde_json::to_string(extra).ok()).flatten();
    match conn.execute(
        "UPDATE notes SET file_path = ?2, file_sig = ?3, file_extra_json = ?4, updated_at = updated_at + 1 WHERE id = ?1",
        params![id, path, sig, extra],
    ) {
        Ok(_) => report.updated += 1,
        Err(error) => report.errors.push(format!("{path}: {error}")),
    }
}

fn list_folder_rows(conn: &Connection, project: &str) -> rusqlite::Result<Vec<ItemFolder>> {
    Ok(crate::items::list_folders(conn)?
        .into_iter()
        .filter(|f| f.project_path.as_deref() == Some(project))
        .collect())
}

/// Directory components of a folder: names from the root down, as
/// directory names. A missing folder reads as the root.
fn folder_parts(folders: &[ItemFolder], folder_id: Option<&str>) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cursor = folder_id.map(str::to_string);
    let mut hops = 0;
    while let Some(id) = cursor {
        let Some(folder) = folders.iter().find(|f| f.id == id) else {
            break;
        };
        parts.push(dir_name(&folder.name));
        cursor = folder.parent_id.clone();
        hops += 1;
        if hops > 64 {
            break;
        }
    }
    parts.reverse();
    parts
}

pub fn to_file_item(item: &Item, extra: Vec<(String, String)>) -> FileItem {
    FileItem {
        id: Some(strip_scope(&item.note.id).to_string()),
        title: Some(item.note.title.clone()),
        kind: item.kind.clone(),
        status: item.status.clone(),
        priority: item.priority.clone(),
        assignee: item.assignee.clone(),
        tags: item.note.tags.clone(),
        due: item.due_at,
        remind: item.remind_at,
        done: item.done,
        checklist: item.checklist.clone(),
        session: item.linked_session_id.clone(),
        order: Some(item.order),
        created: Some(item.note.created_at),
        updated: Some(item.note.updated_at),
        body: item.note.body.clone(),
        extra,
    }
}

fn unique_path(
    conn: &Connection,
    dir: &Path,
    stem: &str,
    own_id: &str,
    keep: Option<&Path>,
) -> PathBuf {
    for index in 0..10_000u32 {
        let name = if index == 0 {
            format!("{stem}.md")
        } else {
            format!("{stem}-{}.md", index + 1)
        };
        let candidate = dir.join(name);
        if keep == Some(candidate.as_path()) {
            return candidate;
        }
        let owned_elsewhere: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM notes WHERE file_path = ?1 AND id <> ?2",
                params![candidate.to_string_lossy(), own_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !owned_elsewhere && !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{}.md", now_millis()))
}

/// Writes (or moves and rewrites) the file of a project item. Returns the
/// path, or `None` when the project directory does not exist (nothing is
/// created outside an existing project).
pub fn export_item(
    conn: &Connection,
    item: &Item,
    allow_rename: bool,
) -> Result<Option<PathBuf>, String> {
    let Some(project) = item.project_path.as_deref() else {
        return Ok(None);
    };
    let project_dir = Path::new(project);
    if !project_dir.is_absolute() || !project_dir.is_dir() {
        // Nothing was written: mark the row dirty so the next sync that can
        // reach the project exports it first.
        let _ = conn.execute(
            "UPDATE notes SET file_sig = NULL WHERE id = ?1",
            params![item.note.id],
        );
        return Ok(None);
    }
    let root = notes_root(project);
    let row = row_file(conn, &item.note.id).map_err(|e| e.to_string())?;
    let folders = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
    let mut dir = root.clone();
    for part in folder_parts(&folders, item.folder_id.as_deref()) {
        dir.push(part);
    }
    let old_path = row.path.as_deref().map(PathBuf::from);
    let want = file_slug(&item.note.title);
    let old_stem = old_path
        .as_ref()
        .and_then(|p| p.file_stem())
        .and_then(|s| s.to_str())
        .map(str::to_string);
    // The slug stays put once written. It changes only when the title is
    // final (blur/close, or an agent save) or the old slug was a placeholder.
    let stem = match &old_stem {
        Some(old)
            if !(allow_rename && strip_collision_suffix(old) != want)
                && !(is_placeholder_slug(old) && !is_placeholder_slug(&want)) =>
        {
            old.clone()
        }
        _ => want,
    };
    refuse_linked(&dir)?;
    let target = unique_path(conn, &dir, &stem, &item.note.id, old_path.as_deref());

    let contents = render(&to_file_item(item, row.extra.clone()));
    // Protect an external edit we have not imported yet, and what a file has that a note does not. Without a signature
    // an earlier write failed, so it is not known whose text it is.
    let seen = old_path.as_deref().and_then(sig_of);
    if let Some(old) = &old_path {
        if old.is_file()
            && (holds_more(old, item) || (seen != row.sig && fs::read(old).ok().as_deref() != Some(contents.as_bytes())))
        {
            // Beside it, also when the item goes to another project, which may be one that is published.
            backup_file(&notes_root_of(old).unwrap_or(root), old)?;
        }
    }
    // What was looked at above is still what is there, and a new name is still free.
    let own = old_path.as_ref() == Some(&target);
    let sig = write_file(&target, &contents, || {
        old_path.as_deref().and_then(sig_of) == seen && (own || fs::symlink_metadata(&target).is_err())
    })?;
    if let Some(old) = &old_path {
        if !own && old.is_file() && is_notes_path(old) && refuse_linked(old).is_ok() && sig_of(old) == seen {
            let _ = fs::remove_file(old);
        }
    }
    set_row_file(
        conn,
        &item.note.id,
        Some(&target.to_string_lossy()),
        Some(&sig),
        &row.extra,
    )
    .map_err(|e| e.to_string())?;
    Ok(Some(target))
}

fn log_failure(what: &str, error: &str) {
    eprintln!("item files: {what}: {error}");
}

/// Writes the file of an item outside a sync. After an error the row has no signature, and the poll tries again.
fn export_or_mark(conn: &Connection, item: &Item, allow_rename: bool) {
    if let Err(error) = export_item(conn, item, allow_rename) {
        log_failure("could not write item", &error);
        let _ = conn.execute("UPDATE notes SET file_sig = NULL WHERE id = ?1", params![item.note.id]);
    }
}

/// Called after every save of an item (`items::upsert_item`). A failed write
/// never fails the save: the row is marked dirty (`file_sig` NULL) and the next
/// sync retries.
pub fn after_item_saved(conn: &Connection, saved: &Item, finalize: bool) {
    match saved.project_path.as_deref() {
        Some(_) => {
            export_or_mark(conn, saved, finalize);
        }
        None => {
            // The item left its project: its file goes with it.
            let row = row_file(conn, &saved.note.id).unwrap_or_default();
            if let Some(path) = row.path.as_deref().map(PathBuf::from) {
                // An edit that was not read in yet stays, as a copy or else as the file.
                let seen = sig_of(&path);
                let kept = match notes_root_of(&path) {
                    Some(root) if path.is_file() && (seen != row.sig || holds_more_than_note(&path, saved)) => backup_file(&root, &path),
                    _ => Ok(()),
                };
                meanwhile("remove", &path);
                match kept {
                    Ok(()) if sig_of(&path) != seen => log_failure("did not remove file", "it changed at this moment"),
                    Ok(()) => remove_file_checked(&path),
                    Err(error) => log_failure("did not remove file", &error),
                }
                let _ = set_row_file(conn, &saved.note.id, None, None, &[]);
            }
        }
    }
}

/// The file an item currently owns, to be removed after its row is deleted.
pub fn file_of(conn: &Connection, id: &str) -> Option<PathBuf> {
    row_file(conn, id)
        .ok()
        .and_then(|row| row.path)
        .map(PathBuf::from)
}

/// Whether the item's file holds what its row does. One that was changed outside the app is read in first, so the row
/// can be another one after this.
pub fn file_is_read_in(conn: &Connection, id: &str) -> Result<(), String> {
    let unread = || -> Result<Option<PathBuf>, String> {
        let row = row_file(conn, id).map_err(|e| e.to_string())?;
        Ok(row.path.map(PathBuf::from).filter(|path| path.is_file() && sig_of(path) != row.sig))
    };
    if unread()?.is_none() {
        return Ok(());
    }
    let project = get_item(conn, id).map_err(|e| e.to_string())?.and_then(|item| item.project_path);
    let report = project.map(|project| sync_project(conn, &project)).transpose()?.unwrap_or_default();
    match unread()? {
        None => Ok(()),
        Some(path) => Err(format!(
            "{} was changed outside the app and could not be read in, so the note was not deleted. {}",
            path.display(),
            report.errors.join(" ")
        )),
    }
}

/// The file of an item that is being deleted, with its signature.
pub(crate) fn file_and_sig(conn: &Connection, id: &str) -> Option<(PathBuf, Option<String>)> {
    let row = row_file(conn, id).ok()?;
    Some((PathBuf::from(row.path?), row.sig))
}

/// Removes the file of an item that is being deleted. One with anything that the note did not show goes to the Trash, also
/// when it changed at this moment. After an error the file is still there, and the note has to stay too.
pub(crate) fn discard_file(path: &Path, sig: Option<&str>, item: &Item) -> Result<(), String> {
    if !is_notes_path(path) || !path.is_file() {
        return Ok(());
    }
    if let Err(error) = refuse_linked(path) {
        // Not a file of the project. A sync does not read it either.
        log_failure("did not remove file", &error);
        return Ok(());
    }
    let more = holds_more_than_note(path, item);
    meanwhile("remove", path);
    let (done, what) = if more || sig_of(path).as_deref() != sig {
        (crate::trash::put(path), "moved to the Trash")
    } else {
        (fs::remove_file(path).map_err(|error| error.to_string()), "removed")
    };
    done.map_err(|error| format!("The note was not deleted, because its file {} could not be {what}: {error}", path.display()))
}

/// Removes an item's file. Only paths inside a `.ante/notes` tree are touched.
pub fn remove_file_checked(path: &Path) {
    if is_notes_path(path) && path.is_file() {
        if let Err(error) = refuse_linked(path) {
            log_failure("did not remove file", &error);
        } else if let Err(error) = fs::remove_file(path) {
            log_failure("could not remove file", &error.to_string());
        } else if let Some(root) = notes_root_of(path) {
            if let Some(dir) = path.parent() {
                // Dirs of existing folders are recreated on the next save, so
                // an emptied directory is only pruned by the folder hooks.
                let _ = (root, dir);
            }
        }
    }
}

fn notes_root_of(path: &Path) -> Option<PathBuf> {
    let mut acc = PathBuf::new();
    let comps: Vec<_> = path.components().collect();
    for (index, comp) in comps.iter().enumerate() {
        acc.push(comp.as_os_str());
        if comp.as_os_str() == NOTES_SUBDIR[1]
            && index > 0
            && comps[index - 1].as_os_str() == NOTES_SUBDIR[0]
        {
            return Some(acc);
        }
    }
    None
}

/// On a case-insensitive file system `foo` and `Foo` are one directory, so a
/// case-only folder rename must be an explicit rename (through a temp name),
/// not a "new" directory that makes every file collide into `-2` names. The
/// rows of the files inside follow the rename.
fn fix_dir_case(conn: &Connection, dir: &Path) {
    let (Some(parent), Some(want)) = (
        dir.parent(),
        dir.file_name().and_then(|n| n.to_str()).map(str::to_string),
    ) else {
        return;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    if names.iter().any(|n| *n == want) {
        return;
    }
    let Some(actual) = names.iter().find(|n| fold_name(n) == fold_name(&want)) else {
        return;
    };
    let from = parent.join(actual);
    let temp = parent.join(format!(
        ".{want}.case-{}-{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    if fs::rename(&from, &temp).is_err() {
        return;
    }
    if fs::rename(&temp, dir).is_err() {
        let _ = fs::rename(&temp, &from);
        return;
    }
    let old_prefix = format!("{}/", from.to_string_lossy());
    let new_prefix = format!("{}/", dir.to_string_lossy());
    let _ = conn.execute(
        "UPDATE notes SET file_path = ?2 || substr(file_path, length(?1) + 1)
         WHERE file_path IS NOT NULL AND substr(file_path, 1, length(?1)) = ?1",
        params![old_prefix, new_prefix],
    );
}

/// Makes the directory layout of a project match its item folders: creates
/// the directory of every folder, moves the files of items whose folder path
/// changed, and prunes now-unused empty directories. Called after folder
/// save/delete.
pub fn reconcile_project(conn: &Connection, project: &str) -> Result<(), String> {
    let project_dir = Path::new(project);
    if !project_dir.is_absolute() || !project_dir.is_dir() {
        return Ok(());
    }
    let root = notes_root(project);
    refuse_linked(&root)?;
    let folders = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
    let mut expected: HashSet<PathBuf> = HashSet::new();
    // Parents first, so a case-only rename of a parent is done before its
    // children are looked up.
    let mut wanted: Vec<(usize, PathBuf)> = Vec::new();
    for folder in &folders {
        let parts = folder_parts(&folders, Some(&folder.id));
        let mut dir = root.clone();
        for part in &parts {
            dir.push(part);
        }
        wanted.push((parts.len(), dir));
    }
    wanted.sort();
    for (_, dir) in wanted {
        if let Err(error) = refuse_linked(&dir) {
            log_failure("did not create folder", &error);
            continue;
        }
        fix_dir_case(conn, &dir);
        let _ = fs::create_dir_all(&dir);
        expected.insert(dir);
    }
    let mut old_dirs: BTreeSet<PathBuf> = BTreeSet::new();
    for item in crate::items::list_items(conn).map_err(|e| e.to_string())? {
        if item.project_path.as_deref() != Some(project) {
            continue;
        }
        let row = row_file(conn, &item.note.id).map_err(|e| e.to_string())?;
        let Some(old) = row.path.map(PathBuf::from) else {
            continue;
        };
        let mut dir = root.clone();
        for part in folder_parts(&folders, item.folder_id.as_deref()) {
            dir.push(part);
        }
        if old.parent() == Some(dir.as_path()) && old.is_file() {
            continue;
        }
        if let Some(parent) = old.parent() {
            old_dirs.insert(parent.to_path_buf());
        }
        export_or_mark(conn, &item, false);
    }
    for dir in old_dirs.iter().rev() {
        prune_empty_dirs(&root, dir, &expected);
    }
    Ok(())
}

/// Removes `dir` and its ancestors up to (not including) `root` while they are
/// empty and no folder maps to them. `remove_dir` only succeeds on empty dirs.
fn prune_empty_dirs(root: &Path, dir: &Path, keep: &HashSet<PathBuf>) {
    let mut current = dir.to_path_buf();
    while current != root && current.starts_with(root) && !keep.contains(&current) {
        if fs::remove_dir(&current).is_err() {
            break;
        }
        if !current.pop() {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// Import / sync
// ---------------------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Clone)]
pub struct SyncReport {
    pub created: usize,
    pub updated: usize,
    pub removed: usize,
    pub exported: usize,
    pub errors: Vec<String>,
}

impl SyncReport {
    pub fn changed(&self) -> bool {
        self.created + self.updated + self.removed + self.exported > 0
    }
}

struct Scanned {
    path: PathBuf,
    dir: Vec<String>,
}

#[derive(Default)]
struct Scan {
    dirs: Vec<Vec<String>>,
    files: Vec<Scanned>,
}

fn scan_notes(root: &Path) -> Result<Scan, String> {
    let mut scan = Scan::default();
    let mut budget = SCAN_ENTRY_CAP;
    fn walk(
        dir: &Path,
        parts: &mut Vec<String>,
        scan: &mut Scan,
        budget: &mut usize,
    ) -> Result<(), String> {
        let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;
        let mut sorted: Vec<_> = entries.flatten().collect();
        sorted.sort_by_key(|e| e.file_name());
        for entry in sorted {
            if *budget == 0 {
                return Err("too many entries under .ante/notes".into());
            }
            *budget -= 1;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if parts.len() >= SCAN_DEPTH_CAP {
                    continue;
                }
                parts.push(name);
                scan.dirs.push(parts.clone());
                walk(&entry.path(), parts, scan, budget)?;
                parts.pop();
            } else if kind.is_file() && name.to_ascii_lowercase().ends_with(".md") {
                scan.files.push(Scanned { path: entry.path(), dir: parts.clone() });
            }
        }
        Ok(())
    }
    walk(root, &mut Vec::new(), &mut scan, &mut budget)?;
    Ok(scan)
}

/// Cheap change detector for the poller: hashes names, sizes and mtimes.
fn fingerprint(root: &Path) -> Option<u64> {
    if !root.is_dir() || refuse_linked(root).is_err() {
        return None;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut budget = SCAN_ENTRY_CAP;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut sorted: Vec<_> = entries.flatten().collect();
        sorted.sort_by_key(|e| e.file_name());
        for entry in sorted {
            if budget == 0 {
                return Some(hasher.finish());
            }
            budget -= 1;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            name.hash(&mut hasher);
            meta.is_dir().hash(&mut hasher);
            if meta.is_dir() {
                if depth < SCAN_DEPTH_CAP {
                    stack.push((entry.path(), depth + 1));
                }
            } else {
                meta.len().hash(&mut hasher);
                file_mtime_ms(&meta).hash(&mut hasher);
            }
        }
    }
    Some(hasher.finish())
}

fn new_item_id() -> String {
    format!("file-{}", uuid::Uuid::new_v4().simple())
}

fn id_is_valid(id: &str) -> bool {
    crate::session_store::validate_id(id, "item").is_ok() && id.len() <= 128
}

/// The folder for a directory path, creating missing folders on the way.
fn folder_for_dir(
    conn: &Connection,
    project: &str,
    parts: &[String],
    created: &mut usize,
) -> Result<Option<String>, String> {
    let mut parent: Option<String> = None;
    for part in parts {
        let folders = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
        // Match the raw name, then the sanitized name, then either one folded
        // for case and Unicode normalization (APFS is case-insensitive and
        // may hand back a differently normalized name).
        let folded = fold_name(part);
        let siblings = || folders.iter().filter(|f| f.parent_id == parent);
        let found = siblings()
            .find(|f| f.name == *part)
            .or_else(|| siblings().find(|f| dir_name(&f.name) == *part))
            .or_else(|| {
                siblings().find(|f| {
                    fold_name(&dir_name(&f.name)) == folded || fold_name(&f.name) == folded
                })
            });
        let id = match found {
            Some(folder) => folder.id.clone(),
            None => {
                let id = format!("fld-{}", uuid::Uuid::new_v4().simple());
                save_folder_inner(
                    conn,
                    &ItemFolderSave {
                        id: id.clone(),
                        name: Some(part.clone()),
                        parent_id: Some(parent.clone()),
                        project_path: Some(Some(project.to_string())),
                        existing: false,
                        order: None,
                    },
                )?;
                *created += 1;
                id
            }
        };
        parent = Some(id);
    }
    Ok(parent)
}

fn title_from_path(path: &Path, body: &str) -> String {
    for line in body.lines() {
        if let Some(heading) = line.strip_prefix("# ") {
            if !heading.trim().is_empty() {
                return heading.trim().to_string();
            }
        }
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.replace(['-', '_'], " "))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Untitled".into())
}

fn same_content(row: &FileItem, file: &FileItem) -> bool {
    row.title == file.title
        && row.kind == file.kind
        && row.status == file.status
        && row.priority == file.priority
        && row.assignee == file.assignee
        && row.tags == file.tags
        && row.due == file.due
        && row.remind == file.remind
        && row.done == file.done
        && row.checklist == file.checklist
        && row.session == file.session
        && row.body == file.body
        && (file.order.is_none() || row.order == file.order)
}

struct ProjectRow {
    id: String,
    file_path: Option<String>,
    sig: Option<String>,
    updated_at: i64,
}

/// Applies a parsed file to an item (new or existing) through the normal save
/// validation, without writing the file back.
fn apply_file(
    conn: &Connection,
    project: &str,
    id: &str,
    parsed: &FileItem,
    path: &Path,
    folder_id: Option<String>,
    is_new: bool,
) -> Result<Item, String> {
    let title = parsed
        .title
        .clone()
        .unwrap_or_else(|| title_from_path(path, &parsed.body));
    let input = ItemUpsert {
        id: id.to_string(),
        title,
        source_cwd: is_new.then(|| project.to_string()),
        folder_id: Some(folder_id),
        project_path: Some(Some(project.to_string())),
        ..file_input(parsed)
    };
    upsert_item_inner(conn, &input)
}

/// What was read from one scanned file, without holding the database lock.
enum FileRead {
    /// The signature and the time are from before the read. So a file that changed during it has another one by the time
    /// `apply_prefetch` looks.
    Loaded { parsed: Box<Parsed>, sig: String, mtime: i64 },
    TooLarge,
    Failed(String),
    Gone,
}

/// The file-system half of a sync: the scan and every file's parsed contents.
/// Produced without the database lock; `apply_prefetch` re-checks each file's
/// signature before using it.
pub struct Prefetch {
    root_exists: bool,
    scan: Scan,
    reads: Vec<FileRead>,
}

/// Scans and reads a project's notes tree. `None` when the project directory
/// is not available.
pub fn prefetch_project(project: &str) -> Result<Option<Prefetch>, String> {
    let project_dir = Path::new(project);
    if !project_dir.is_absolute() || !project_dir.is_dir() {
        return Ok(None);
    }
    let root = notes_root(project);
    refuse_linked(&root)?;
    let root_exists = root.is_dir();
    let scan = if root_exists {
        scan_notes(&root)?
    } else {
        Scan::default()
    };
    let reads = scan
        .files
        .iter()
        .map(|file| {
            // What the scan saw may be a link by now.
            let found = file.path.strip_prefix(project_dir).map(|way| crate::nofollow::find(project_dir, way));
            let Ok(Ok(crate::nofollow::Found::File(mut open))) = found else {
                return FileRead::Gone;
            };
            let Ok(meta) = open.metadata() else {
                return FileRead::Gone;
            };
            if meta.len() > FILE_MAX_BYTES {
                return FileRead::TooLarge;
            }
            let sig = sig_from(&meta);
            let mut text = String::new();
            let read = std::io::Read::read_to_string(&mut open, &mut text);
            meanwhile("read", &file.path);
            match read {
                Ok(_) => FileRead::Loaded { parsed: Box::new(parse(&text)), sig, mtime: file_mtime_ms(&meta) },
                Err(error) => FileRead::Failed(error.to_string()),
            }
        })
        .collect();
    Ok(Some(Prefetch {
        root_exists,
        scan,
        reads,
    }))
}

/// Imports the project's `.ante/notes` tree into the rows, exports rows that
/// have no current file, and removes rows whose file was deleted. Idempotent.
pub fn sync_project(conn: &Connection, project: &str) -> Result<SyncReport, String> {
    let project = canonical_project(project);
    match prefetch_project(&project)? {
        Some(pre) => apply_prefetch(conn, &project, pre),
        None => Ok(SyncReport::default()),
    }
}

/// The database half of a sync (see `prefetch_project`).
pub fn apply_prefetch(
    conn: &Connection,
    project: &str,
    pre: Prefetch,
) -> Result<SyncReport, String> {
    let mut report = SyncReport::default();
    let root = notes_root(project);
    let Prefetch {
        root_exists,
        scan,
        reads,
    } = pre;

    let mut folder_created = 0usize;
    let mut dir_folder: HashMap<Vec<String>, Option<String>> = HashMap::new();
    for dir in &scan.dirs {
        let id = folder_for_dir(conn, project, dir, &mut folder_created)?;
        dir_folder.insert(dir.clone(), id);
    }
    report.created += folder_created;

    let git = in_git(project);
    {
        let paths: HashSet<String> = scan
            .files
            .iter()
            .map(|f| f.path.to_string_lossy().to_string())
            .collect();
        let ids: HashSet<String> = reads
            .iter()
            .filter_map(|r| match r {
                FileRead::Loaded { parsed, .. } => parsed.item.id.clone(),
                _ => None,
            })
            .collect();
        report.updated += revive_tombstones(conn, project, &paths, &ids);
    }

    let mut rows: Vec<ProjectRow> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, file_path, file_sig, updated_at FROM notes
                 WHERE project_path = ?1 AND content_kind = 'note' ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![project], |row| {
                Ok(ProjectRow {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    sig: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?
    };
    let scanned_paths: HashSet<String> = scan
        .files
        .iter()
        .map(|f| f.path.to_string_lossy().to_string())
        .collect();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut claimed_rows: HashSet<String> = HashSet::new();

    for (file, read) in scan.files.iter().zip(reads.iter()) {
        let path_text = file.path.to_string_lossy().to_string();
        let claim_path_rows = |claimed: &mut HashSet<String>| {
            claimed.extend(
                rows.iter()
                    .filter(|r| r.file_path.as_deref() == Some(path_text.as_str()))
                    .map(|r| r.id.clone()),
            );
        };
        let (parsed, sig, mtime) = match read {
            FileRead::Gone => continue,
            FileRead::TooLarge => {
                report
                    .errors
                    .push(format!("{path_text}: file is too large"));
                claim_path_rows(&mut claimed_rows);
                continue;
            }
            FileRead::Failed(error) => {
                report.errors.push(format!("{path_text}: {error}"));
                claim_path_rows(&mut claimed_rows);
                continue;
            }
            FileRead::Loaded { parsed, sig, mtime } => {
                // Read without the lock: if the file changed since, leave it
                // (and its row) for the next sync rather than use stale text.
                if sig_of(&file.path).as_ref() != Some(sig) {
                    claim_path_rows(&mut claimed_rows);
                    continue;
                }
                (parsed.as_ref(), Some(sig.clone()), *mtime)
            }
        };

        // Which row does this file belong to?
        let by_path = rows
            .iter()
            .position(|r| r.file_path.as_deref() == Some(path_text.as_str()));
        let by_id = parsed.item.id.as_deref().and_then(|id| {
            let scoped = scope_id(id, project);
            rows.iter().position(|r| {
                (r.id == id || r.id == scoped)
                    && !claimed_rows.contains(&r.id)
                    && r.file_path
                        .as_deref()
                        .map(|p| !scanned_paths.contains(p) || p == path_text)
                        .unwrap_or(true)
            })
        });
        let found = by_path.or(by_id);

        match found {
            Some(index) if !claimed_rows.contains(&rows[index].id) => {
                let id = rows[index].id.clone();
                let row_sig = rows[index].sig.clone();
                let row_updated = rows[index].updated_at;
                claimed_rows.insert(id.clone());
                seen_ids.insert(id.clone());
                let Some(current) = get_item(conn, &id).map_err(|e| e.to_string())? else {
                    continue;
                };
                let extra_now = parsed.item.extra.clone();
                if row_sig.is_some() && row_sig == sig && by_path == Some(index) {
                    continue; // our own write, or unchanged since the last import
                }
                let row_extra = row_file(conn, &id).map_err(|e| e.to_string())?.extra;
                let row_as_file = to_file_item(&current, row_extra.clone());
                let expected_dir = {
                    let folders = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
                    folder_parts(&folders, current.folder_id.as_deref())
                };
                let dir_changed = expected_dir != file.dir;
                let file_wins = row_sig.is_some() && mtime > row_updated;
                if !file_wins && by_path == Some(index) && row_sig.is_none() {
                    // The row is dirty (a write failed): the row wins.
                    if let Ok(Some(item)) = get_item(conn, &id) {
                        // export_item keeps a copy of the file it overwrites.
                        match export_item(conn, &item, false) {
                            Ok(_) => report.exported += 1,
                            Err(error) => report.errors.push(error),
                        }
                    }
                    continue;
                }
                if !file_wins && dir_changed {
                    // Row is newer than the file and the directory differs.
                    // Never apply the stale content.
                    if by_path == Some(index) {
                        // The row's own folder wins: move the file there.
                        // export_item keeps a copy of it.
                        match export_item(conn, &current, false) {
                            Ok(_) => report.exported += 1,
                            Err(error) => report.errors.push(error),
                        }
                    } else {
                        // The file was moved: follow it, keep the row's content.
                        let folder_id =
                            folder_for_dir(conn, project, &file.dir, &mut folder_created)?;
                        let moved = apply_file(
                            conn,
                            project,
                            &id,
                            &row_as_file,
                            &file.path,
                            folder_id,
                            false,
                        );
                        match moved {
                            Ok(_) => {
                                // Without a signature export_item makes a copy before it writes, and a failure is
                                // tried again.
                                if let Err(error) = set_row_file(conn, &id, Some(&path_text), None, &extra_now) {
                                    report.errors.push(format!("{path_text}: {error}"));
                                    continue;
                                }
                                if let Ok(Some(item)) = get_item(conn, &id) {
                                    match export_item(conn, &item, false) {
                                        Ok(_) => report.updated += 1,
                                        Err(error) => report.errors.push(error),
                                    }
                                }
                            }
                            Err(error) => report.errors.push(format!("{path_text}: {error}")),
                        }
                    }
                    continue;
                }
                if !file_wins && !dir_changed {
                    // Row is newer than the file although the file differs:
                    // keep the row, keep a copy of the file, rewrite it.
                    if !same_content(&row_as_file, &parsed.item) {
                        // export_item keeps a copy of the file it overwrites.
                        match export_item(conn, &current, false) {
                            Ok(_) => report.exported += 1,
                            Err(error) => report.errors.push(error),
                        }
                    } else {
                        adopt_file(conn, &id, &path_text, sig.as_deref(), &extra_now, &mut report);
                    }
                    continue;
                }
                let folder_id = if dir_changed {
                    folder_for_dir(conn, project, &file.dir, &mut folder_created)?
                } else {
                    current.folder_id.clone()
                };
                if same_content(&row_as_file, &parsed.item) && !dir_changed {
                    adopt_file(conn, &id, &path_text, sig.as_deref(), &extra_now, &mut report);
                    continue;
                }
                if !same_content(&row_as_file, &parsed.item) {
                    // The file wins: keep the row's version it replaces.
                    if let Err(error) = backup_row(&root, &file.path, &row_as_file) {
                        report.errors.push(error);
                        continue;
                    }
                }
                match apply_file(
                    conn,
                    project,
                    &id,
                    &parsed.item,
                    &file.path,
                    folder_id,
                    false,
                ) {
                    Ok(_) => {
                        let _ = conn.execute(
                            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                            params![id, mtime],
                        );
                        // One that is rewritten below has no signature until that worked, so a failure is tried again.
                        let sig = sig.as_deref().filter(|_| parsed.item.id.is_some());
                        if let Err(error) = set_row_file(conn, &id, Some(&path_text), sig, &extra_now) {
                            report.errors.push(format!("{path_text}: {error}"));
                            continue;
                        }
                        report.updated += 1;
                        if parsed.item.id.is_none() {
                            // The file carries no id: give it ours (after a
                            // copy of what is there). A file that names some
                            // other id is left alone: committed files are
                            // never rewritten just to change their id.
                            if let Ok(Some(item)) = get_item(conn, &id) {
                                if let Err(error) = export_item(conn, &item, false) {
                                    report.errors.push(error);
                                }
                            }
                        }
                    }
                    Err(error) => report.errors.push(format!("{path_text}: {error}")),
                }
            }
            _ => {
                // A new file (or a copy of an item whose own file still exists).
                let file_id = parsed.item.id.clone().filter(|id| id_is_valid(id));
                let id_taken = |id: &str| -> bool {
                    conn.query_row(
                        "SELECT COUNT(*) FROM notes WHERE id = ?1",
                        params![id],
                        |r| r.get::<_, i64>(0),
                    )
                    .map(|n| n > 0)
                    .unwrap_or(true)
                };
                // Only a file with no usable id is rewritten (and only after
                // a copy). An id used by another project (a second checkout)
                // gets a per-project row id instead; the file is untouched.
                let mut write_back = file_id.is_none() || !parsed.has_frontmatter;
                let id = match file_id {
                    None => new_item_id(),
                    Some(fid) if !id_taken(&fid) => fid,
                    Some(fid) => {
                        let scoped = scope_id(&fid, project);
                        if id_taken(&scoped) {
                            // A second copy within this project.
                            write_back = true;
                            new_item_id()
                        } else {
                            scoped
                        }
                    }
                };
                let folder_id = folder_for_dir(conn, project, &file.dir, &mut folder_created)?;
                match apply_file(
                    conn,
                    project,
                    &id,
                    &parsed.item,
                    &file.path,
                    folder_id,
                    true,
                ) {
                    Ok(_) => {
                        let created_at = parsed.item.created.unwrap_or(mtime);
                        let _ = conn.execute(
                            "UPDATE notes SET updated_at = ?2, created_at = ?3 WHERE id = ?1",
                            params![id, mtime, created_at.min(mtime.max(created_at))],
                        );
                        seen_ids.insert(id.clone());
                        claimed_rows.insert(id.clone());
                        report.created += 1;
                        let extra = parsed.item.extra.clone();
                        // As above.
                        let sig = sig.as_deref().filter(|_| !write_back);
                        if let Err(error) = set_row_file(conn, &id, Some(&path_text), sig, &extra) {
                            report.errors.push(format!("{path_text}: {error}"));
                            continue;
                        }
                        if write_back {
                            if let Ok(Some(item)) = get_item(conn, &id) {
                                if let Err(error) = export_item(conn, &item, false) {
                                    report.errors.push(error);
                                }
                            }
                        }
                    }
                    Err(error) => report.errors.push(format!("{path_text}: {error}")),
                }
            }
        }
    }

    // Deleted files delete rows, but only when the notes tree itself exists
    // (a missing tree reads as "unavailable", never as "everything deleted").
    if root_exists {
        report.removed += age_tombstones(conn, project, now_ms());
        for row in &rows {
            let Some(path) = row.file_path.as_deref() else {
                continue;
            };
            if row.sig.is_none()
                || claimed_rows.contains(&row.id)
                || scanned_paths.contains(path)
                || !Path::new(path).starts_with(&root)
                || Path::new(path).exists()
            {
                continue;
            }
            if git {
                // Inside git a vanished file may be a checkout/stash: keep the
                // row's state until the tombstone TTL passes.
                let _ = conn.execute(
                    "UPDATE notes SET content_kind = ?2, tombstoned_at = ?3
                     WHERE id = ?1 AND content_kind = 'note'",
                    params![row.id, TOMBSTONE_KIND, now_ms()],
                );
                continue;
            }
            let _ = conn.execute(
                "DELETE FROM notes WHERE id = ?1 AND content_kind = 'note'",
                params![row.id],
            );
            report.removed += 1;
        }
        rows.retain(|r| !claimed_rows.contains(&r.id));
    }

    // Rows with no current file (never exported, or a failed write) are written.
    let pending: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM notes WHERE project_path = ?1 AND content_kind = 'note'
                 AND (file_path IS NULL OR file_sig IS NULL) ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![project], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?
    };
    for id in pending {
        if let Some(item) = get_item(conn, &id).map_err(|e| e.to_string())? {
            match export_item(conn, &item, false) {
                Ok(Some(_)) => report.exported += 1,
                Ok(None) => {}
                Err(error) => report.errors.push(error),
            }
        }
    }

    // Folders whose directory is gone and that hold nothing are dropped.
    if root_exists {
        let mut folders = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
        // Deepest first so an emptied parent follows its children.
        let snapshot = folders.clone();
        folders.sort_by_key(|f| std::cmp::Reverse(folder_parts(&snapshot, Some(&f.id)).len()));
        for folder in &folders {
            let mut dir = root.clone();
            let all = list_folder_rows(conn, project).map_err(|e| e.to_string())?;
            for part in folder_parts(&all, Some(&folder.id)) {
                dir.push(part);
            }
            if dir.is_dir() {
                continue;
            }
            let used: i64 = conn
                .query_row(
                    "SELECT (SELECT COUNT(*) FROM notes WHERE folder_id = ?1)
                          + (SELECT COUNT(*) FROM item_folders WHERE parent_id = ?1)",
                    params![folder.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if used == 0 {
                let _ = conn.execute("DELETE FROM item_folders WHERE id = ?1", params![folder.id]);
                report.removed += 1;
            }
        }
    }
    Ok(report)
}

/// Distinct project paths that have items or item folders.
pub fn known_projects(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT project_path FROM notes WHERE project_path IS NOT NULL AND content_kind = 'note'
         UNION SELECT project_path FROM item_folders WHERE project_path IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let raw: Vec<String> = rows.collect::<Result<_, _>>()?;
    drop(stmt);
    // Rows saved before paths were canonicalized: rewrite them to the
    // canonical spelling so `/repo`, `/repo/` and a symlink are one project.
    let mut out: BTreeSet<String> = BTreeSet::new();
    for path in raw {
        let canon = canonical_project(&path);
        if canon.is_empty() {
            continue;
        }
        if canon != path {
            conn.execute(
                "UPDATE notes SET project_path = ?2 WHERE project_path = ?1",
                params![path, canon],
            )?;
            conn.execute(
                "UPDATE item_folders SET project_path = ?2 WHERE project_path = ?1",
                params![path, canon],
            )?;
        }
        out.insert(canon);
    }
    Ok(out.into_iter().collect())
}

/// Runs once: exports every project-scoped item that has no file yet (via
/// `sync_project`, so files that already exist are imported rather than
/// duplicated), then records that it ran. Rows stay.
pub fn migrate_once(conn: &Connection) -> Result<bool, String> {
    let done: Option<String> = conn
        .query_row(
            "SELECT value FROM item_files_meta WHERE key = ?1",
            params![MIGRATION_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if done.is_some() {
        return Ok(false);
    }
    for project in known_projects(conn).map_err(|e| e.to_string())? {
        if let Err(error) = sync_project(conn, &project) {
            log_failure("migration of a project failed", &error);
        }
    }
    conn.execute(
        "INSERT OR REPLACE INTO item_files_meta (key, value) VALUES (?1, ?2)",
        params![MIGRATION_KEY, now_millis().to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// Commands and the poller
// ---------------------------------------------------------------------------

fn watched() -> &'static Mutex<BTreeSet<String>> {
    static WATCHED: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    WATCHED.get_or_init(|| Mutex::new(BTreeSet::new()))
}

/// Whether something changed, and whether everything worked.
fn sync_and_emit(app: &AppHandle, projects: &[String]) -> Result<(bool, bool), String> {
    let store = app.state::<SessionStore>();
    let mut changed = false;
    let mut worked = true;
    // Scan and read the files first, without the database lock; the lock is
    // held only to apply the result.
    let mut fetched: Vec<(String, Prefetch)> = Vec::new();
    for project in projects {
        let project = canonical_project(project);
        match prefetch_project(&project) {
            Ok(Some(pre)) => fetched.push((project, pre)),
            Ok(None) => {}
            Err(error) => {
                worked = false;
                log_failure("sync failed", &error);
            }
        }
    }
    {
        let conn = store.lock_conn()?;
        for (project, pre) in fetched {
            match apply_prefetch(&conn, &project, pre) {
                Ok(report) => {
                    for error in &report.errors {
                        log_failure("sync", error);
                    }
                    changed |= report.changed();
                    worked &= report.errors.is_empty();
                }
                Err(error) => {
                    worked = false;
                    log_failure("sync failed", &error);
                }
            }
        }
    }
    if changed {
        let _ = app.emit(CHANGED_EVENT, ());
    }
    Ok((changed, worked))
}

/// Syncs one project (project open) or, with no path, every known project
/// (window focus). Returns whether anything changed; the UI also gets the
/// `item-files-changed` event in that case.
#[tauri::command(async)]
pub fn item_files_sync(
    app: AppHandle,
    store: State<'_, SessionStore>,
    project: Option<String>,
) -> Result<bool, String> {
    let projects = match project {
        Some(project) if !project.trim().is_empty() => {
            let project = canonical_project(&project);
            if let Ok(mut set) = watched().lock() {
                set.insert(project.clone());
            }
            vec![project]
        }
        _ => {
            let conn = store.lock_conn()?;
            let mut all: BTreeSet<String> = known_projects(&conn)
                .map_err(|e| e.to_string())?
                .into_iter()
                .collect();
            if let Ok(set) = watched().lock() {
                all.extend(set.iter().cloned());
            }
            all.into_iter().collect()
        }
    };
    sync_and_emit(&app, &projects).map(|(changed, _)| changed)
}

/// The file path of an item, for "Reveal in Finder" / "Open file".
#[tauri::command(async)]
pub fn item_file_path(
    store: State<'_, SessionStore>,
    id: String,
) -> Result<Option<String>, String> {
    crate::session_store::validate_id(&id, "item")?;
    let conn = store.lock_conn()?;
    Ok(file_of(&conn, &id)
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string()))
}

/// Projects with a note whose last write failed, or was not possible.
fn unsaved_projects(conn: &Connection) -> rusqlite::Result<HashSet<String>> {
    conn.prepare("SELECT DISTINCT project_path FROM notes WHERE project_path IS NOT NULL AND file_sig IS NULL AND content_kind = 'note'")?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// Whether the poll syncs although no file changed: something is `open`, and the last sync was long enough `ago`. There
/// may be room or rights by then.
fn try_again(open: bool, ago: Option<Duration>) -> bool {
    open && ago.is_none_or(|ago| ago >= FAILED_SYNC_GAP)
}

/// Whether a tree that looks like `now` is synced at this tick: on first sight, and after a change that held still for one
/// tick. `entry` is what it looked like before the last sync, and at the last tick. Not after the sync, or a change during it
/// would count as seen. So a sync that wrote files is followed by one more, which finds nothing.
fn settled(entry: &mut (Option<u64>, Option<u64>), now: u64) -> bool {
    let due = entry.0.is_none() || (entry.0 != Some(now) && entry.1 == Some(now));
    if due {
        entry.0 = Some(now);
    }
    entry.1 = Some(now);
    due
}

/// Starts the one-time migration and the debounced watcher (a poller: no file
/// watcher crate is available). Each tick fingerprints every known project's
/// `.ante/notes`; a changed fingerprint that holds still for one more tick
/// triggers a sync, so a burst of edits is one import.
pub fn init(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        {
            let store = app.state::<SessionStore>();
            let migrated = store.lock_conn().and_then(|conn| migrate_once(&conn));
            match migrated {
                Ok(true) => {
                    let _ = app.emit(CHANGED_EVENT, ());
                }
                Ok(false) => {}
                Err(error) => log_failure("migration failed", &error),
            }
        }
        // project -> (fingerprint before the last sync, fingerprint on the previous tick), see `settled`
        let mut state: HashMap<String, (Option<u64>, Option<u64>)> = HashMap::new();
        let mut aging_at: HashMap<String, std::time::Instant> = HashMap::new();
        // project -> (when it was last synced here, whether that worked)
        let mut last: HashMap<String, (std::time::Instant, bool)> = HashMap::new();
        let sync = |project: &String, last: &mut HashMap<String, (std::time::Instant, bool)>| {
            let worked = sync_and_emit(&app, std::slice::from_ref(project)).is_ok_and(|(_, worked)| worked);
            last.insert(project.clone(), (std::time::Instant::now(), worked));
        };
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let (mut projects, unsaved): (BTreeSet<String>, HashSet<String>) = {
                let store = app.state::<SessionStore>();
                let conn = store.lock_conn().ok();
                let known = conn.as_ref().and_then(|conn| known_projects(conn).ok()).unwrap_or_default();
                let unsaved = conn.as_ref().and_then(|conn| unsaved_projects(conn).ok()).unwrap_or_default();
                (known.into_iter().collect(), unsaved)
            };
            if let Ok(set) = watched().lock() {
                projects.extend(set.iter().cloned());
            }
            for project in projects {
                // Tombstones expire by wall clock; force a sync only every
                // AGING_SYNC_GAP so a stuck tombstone never means a 2 s full scan.
                let aging = !aging_at.get(&project).is_some_and(|t| t.elapsed() < AGING_SYNC_GAP) && {
                    let store = app.state::<SessionStore>();
                    store
                        .lock_conn()
                        .map(|conn| has_tombstones(&conn, &project))
                        .unwrap_or(false)
                };
                if aging {
                    aging_at.insert(project.clone(), std::time::Instant::now());
                    sync(&project, &mut last);
                    continue;
                }
                let before = last.get(&project);
                let open = unsaved.contains(&project) || before.is_some_and(|(_, worked)| !worked);
                if try_again(open, before.map(|(at, _)| at.elapsed())) {
                    sync(&project, &mut last);
                    continue;
                }
                let root = notes_root(&project);
                let Some(now) = fingerprint(&root) else {
                    continue;
                };
                if settled(state.entry(project.clone()).or_insert((None, None)), now) {
                    sync(&project, &mut last);
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::items::{save_folder, ItemFolderSave};

    fn temp_project(label: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ante-item-files-{label}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // Project paths are stored canonical (macOS /var -> /private/var).
        fs::canonicalize(&dir).unwrap()
    }

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::notes::ensure_notes_table(&conn).unwrap();
        conn
    }

    fn input(id: &str, title: &str, project: &Path) -> ItemUpsert {
        ItemUpsert {
            id: id.into(),
            title: title.into(),
            body: String::new(),
            tags: Vec::new(),
            source_session_id: None,
            source_cwd: None,
            finalize_slug: true,
            kind: Some("ticket".into()),
            folder_id: None,
            checklist: None,
            status: None,
            priority: None,
            assignee: None,
            project_path: Some(Some(project.to_string_lossy().to_string())),
            linked_session_id: None,
            due_at: None,
            remind_at: None,
            done: None,
            order: None,
        }
    }

    fn folder(id: &str, name: &str, parent: Option<&str>, project: &Path) -> ItemFolderSave {
        ItemFolderSave {
            id: id.into(),
            name: Some(name.into()),
            parent_id: Some(parent.map(str::to_string)),
            project_path: Some(Some(project.to_string_lossy().to_string())),
            existing: false,
            order: None,
        }
    }

    fn sample() -> FileItem {
        FileItem {
            id: Some("t1".into()),
            title: Some("Café: plan \"v2\" – 日本語 🚀".into()),
            kind: "ticket".into(),
            status: Some("In progress".into()),
            priority: Some("high".into()),
            assignee: Some("me".into()),
            tags: vec!["a".into(), "b c".into(), "x, y".into(), "tricky: #1".into()],
            due: Some(1_800_000_000_123),
            remind: Some(1_800_000_100_000),
            done: false,
            checklist: vec![
                ChecklistEntry {
                    id: "c1".into(),
                    text: "Do it, now: [really]".into(),
                    done: true,
                },
                ChecklistEntry {
                    id: "c2".into(),
                    text: "ünïcode ✓".into(),
                    done: false,
                },
            ],
            session: Some("sess-1".into()),
            order: Some(2.5),
            created: Some(1_700_000_000_000),
            updated: Some(1_700_000_005_000),
            body: "# Heading\n\nBody with --- and\n---\nlines\n\n- item\n".into(),
            extra: vec![
                ("linear".into(), "linear: ENG-12".into()),
                (
                    "labels".into(),
                    "labels:\n  - one\n  - \"two words\"".into(),
                ),
            ],
        }
    }

    #[test]
    fn round_trips_with_unknown_keys_checklist_and_unicode() {
        let item = sample();
        let text = render(&item);
        let parsed = parse(&text);
        assert!(parsed.has_frontmatter);
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
        assert_eq!(parsed.item, item);
        // And again: the second render is byte-identical.
        assert_eq!(render(&parsed.item), text);
    }

    #[test]
    fn round_trips_edge_bodies() {
        for body in [
            "",
            "x",
            "\nleading blank",
            "trailing\n\n",
            "---\nnot frontmatter\n",
        ] {
            let mut item = sample();
            item.body = body.into();
            assert_eq!(parse(&render(&item)).item.body, body, "body {body:?}");
        }
    }

    #[test]
    fn reads_hand_written_frontmatter() {
        let text = "---\nid: abc\ntitle: Hand written\nkind: Todo\ntags:\n  - a\n  - b\nchecklist:\n  - [x] first\n  - id: z\n    text: second\n    done: false\ndue: 2026-11-12\nremind: 2026-11-12T09:30:00-05:00\ndone: true\nweird: [1, 2]\n---\nHello\n";
        let parsed = parse(text);
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
        let item = parsed.item;
        assert_eq!(item.kind, "todo");
        assert_eq!(item.tags, vec!["a", "b"]);
        assert_eq!(item.checklist.len(), 2);
        assert!(item.checklist[0].done && item.checklist[0].text == "first");
        assert_eq!(item.checklist[1].id, "z");
        assert_eq!(item.due, Some(1_794_441_600_000));
        assert_eq!(
            item.remind,
            Some(1_794_441_600_000 + 14 * 3_600_000 + 30 * 60_000)
        );
        assert!(item.done);
        assert_eq!(
            item.extra,
            vec![("weird".to_string(), "weird: [1, 2]".to_string())]
        );
        assert_eq!(item.body, "Hello\n");
    }

    #[test]
    fn file_without_frontmatter_is_all_body() {
        let parsed = parse("# Just notes\n\ntext");
        assert!(!parsed.has_frontmatter);
        assert_eq!(parsed.item.body, "# Just notes\n\ntext");
        assert_eq!(
            title_from_path(Path::new("x/y.md"), &parsed.item.body),
            "Just notes"
        );
    }

    #[test]
    fn iso_round_trip() {
        for ms in [0, 1_700_000_000_123, 1_800_000_000_000, 951_782_400_000] {
            assert_eq!(ms_from_iso(&iso_from_ms(ms)), Some(ms));
        }
    }

    #[test]
    fn slugs() {
        assert_eq!(file_slug("Fix the Inbox!"), "fix-the-inbox");
        assert_eq!(file_slug("日本語 メモ"), "日本語-メモ");
        assert_eq!(file_slug("  ...  "), "untitled");
        assert_eq!(file_slug(&"a".repeat(200)).chars().count(), SLUG_MAX_CHARS);
        assert_eq!(dir_name("a/b: c"), "a-b- c");
        assert_eq!(dir_name(".hidden"), "hidden");
    }

    #[test]
    fn save_writes_a_file_and_collisions_get_suffixes() {
        let project = temp_project("collide");
        let conn = conn();
        let a = crate::items::upsert_item(&conn, &input("a", "Same title", &project)).unwrap();
        let b = crate::items::upsert_item(&conn, &input("b", "Same title", &project)).unwrap();
        let root = notes_root(&project.to_string_lossy());
        let pa = file_of(&conn, &a.note.id).unwrap();
        let pb = file_of(&conn, &b.note.id).unwrap();
        assert_eq!(pa, root.join("same-title.md"));
        assert_eq!(pb, root.join("same-title-2.md"));
        let text = fs::read_to_string(pa).unwrap();
        assert!(text.starts_with("---\nid: a\n"));
        // Re-saving keeps both names.
        crate::items::upsert_item(&conn, &input("b", "Same title", &project)).unwrap();
        assert_eq!(file_of(&conn, "b").unwrap(), root.join("same-title-2.md"));
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn global_items_never_touch_disk() {
        let conn = conn();
        let mut global = input("g", "Global", Path::new("/nonexistent"));
        global.project_path = None;
        let saved = crate::items::upsert_item(&conn, &global).unwrap();
        assert!(file_of(&conn, &saved.note.id).is_none());
        // A project that does not exist is left alone too (nothing is created).
        let ghost = Path::new("/definitely/not/a/project");
        crate::items::upsert_item(&conn, &input("h", "Ghost", ghost)).unwrap();
        assert!(!ghost.exists());
    }

    #[test]
    fn title_change_renames_only_when_final_and_folder_move_moves_the_file() {
        let project = temp_project("rename");
        let conn = conn();
        let root = notes_root(&project.to_string_lossy());
        let mut draft = input("a", "Draft", &project);
        draft.finalize_slug = false;
        crate::items::upsert_item(&conn, &draft).unwrap();
        assert_eq!(file_of(&conn, "a").unwrap(), root.join("draft.md"));
        draft.title = "Better title".into();
        crate::items::upsert_item(&conn, &draft).unwrap();
        assert_eq!(file_of(&conn, "a").unwrap(), root.join("draft.md"));
        draft.finalize_slug = true;
        crate::items::upsert_item(&conn, &draft).unwrap();
        assert_eq!(file_of(&conn, "a").unwrap(), root.join("better-title.md"));
        assert!(!root.join("draft.md").exists());

        crate::items::save_folder(&conn, &folder("f1", "Work", None, &project)).unwrap();
        crate::items::save_folder(&conn, &folder("f2", "Q4", Some("f1"), &project)).unwrap();
        assert!(root.join("Work").join("Q4").is_dir());
        let mut moved = input("a", "Better title", &project);
        moved.folder_id = Some(Some("f2".into()));
        crate::items::upsert_item(&conn, &moved).unwrap();
        let target = root.join("Work").join("Q4").join("better-title.md");
        assert_eq!(file_of(&conn, "a").unwrap(), target);
        assert!(target.is_file());
        assert!(!root.join("better-title.md").exists());

        // Renaming the folder moves the file and removes the old directory.
        crate::items::save_folder(&conn, &folder("f1", "Projects", None, &project)).unwrap();
        let new_target = root.join("Projects").join("Q4").join("better-title.md");
        assert!(new_target.is_file());
        assert!(!root.join("Work").exists());

        // Deleting the item removes its file.
        let path = file_of(&conn, "a").unwrap();
        conn.execute("DELETE FROM notes WHERE id = 'a'", [])
            .unwrap();
        remove_file_checked(&path);
        assert!(!path.exists());
        let _ = fs::remove_dir_all(&project);
    }

    fn touch_later(path: &Path) {
        // Make the mtime clearly newer than the row's updated_at.
        let later = std::time::SystemTime::now() + Duration::from_secs(60);
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(later).unwrap();
    }

    #[test]
    fn import_newer_file_wins_and_unknown_keys_survive_app_saves() {
        let project = temp_project("import");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        crate::items::upsert_item(&conn, &input("a", "Original", &project)).unwrap();
        let path = file_of(&conn, "a").unwrap();
        // Unchanged: sync is a no-op (our own write is not re-imported).
        assert!(!sync_project(&conn, &p).unwrap().changed());

        let edited = fs::read_to_string(&path)
            .unwrap()
            .replace("title: Original", "title: Edited outside")
            .replacen("\nupdated:", "\ncustom: keep me\nupdated:", 1)
            + "";
        fs::write(&path, format!("{edited}")).unwrap();
        touch_later(&path);
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!(report.updated, 1, "{report:?}");
        let item = get_item(&conn, "a").unwrap().unwrap();
        assert_eq!(item.note.title, "Edited outside");
        // Idempotent.
        assert!(!sync_project(&conn, &p).unwrap().changed());
        // An app save writes the unknown key back.
        let mut again = input("a", "Edited outside", &project);
        again.body = "new body".into();
        crate::items::upsert_item(&conn, &again).unwrap();
        let text = fs::read_to_string(file_of(&conn, "a").unwrap()).unwrap();
        assert!(text.contains("custom: keep me"), "{text}");
        assert!(text.ends_with("new body"));
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn older_file_does_not_beat_newer_row_and_is_backed_up() {
        let project = temp_project("older");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        crate::items::upsert_item(&conn, &input("a", "Mine", &project)).unwrap();
        let path = file_of(&conn, "a").unwrap();
        fs::write(&path, "---\nid: a\ntitle: Stale\nkind: ticket\n---\n").unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(3600);
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!(report.exported, 1);
        assert_eq!(get_item(&conn, "a").unwrap().unwrap().note.title, "Mine");
        assert!(fs::read_to_string(&path).unwrap().contains("title: Mine"));
        let conflicts = notes_root(&p).join(CONFLICTS_DIR);
        assert_eq!(fs::read_dir(conflicts).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn new_files_become_items_with_folders_and_ids_are_written_back() {
        let project = temp_project("newfile");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        fs::create_dir_all(root.join("Ideas").join("Deep")).unwrap();
        fs::create_dir_all(root.join("Empty")).unwrap();
        fs::write(
            root.join("Ideas").join("Deep").join("thing.md"),
            "---\nkind: todo\ntitle: A thing\ndone: true\n---\nbody\n",
        )
        .unwrap();
        fs::write(root.join("plain.md"), "# Plain file\n\nno frontmatter\n").unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        let items = crate::items::list_items(&conn).unwrap();
        assert_eq!(items.len(), 2);
        let thing = items.iter().find(|i| i.note.title == "A thing").unwrap();
        assert_eq!(thing.kind, "todo");
        assert!(thing.done);
        assert!(thing.note.id.starts_with("file-"));
        assert_eq!(thing.project_path.as_deref(), Some(p.as_str()));
        let folders = crate::items::list_folders(&conn).unwrap();
        let names: BTreeSet<_> = folders.iter().map(|f| f.name.clone()).collect();
        assert_eq!(
            names,
            ["Deep", "Empty", "Ideas"]
                .iter()
                .map(|s| s.to_string())
                .collect()
        );
        let deep = folders.iter().find(|f| f.name == "Deep").unwrap();
        assert_eq!(thing.folder_id.as_deref(), Some(deep.id.as_str()));
        // The generated id was written back into the file.
        let written = fs::read_to_string(root.join("Ideas").join("Deep").join("thing.md")).unwrap();
        assert!(
            written.contains(&format!("id: {}", thing.note.id)),
            "{written}"
        );
        let plain = fs::read_to_string(root.join("plain.md")).unwrap();
        assert!(plain.starts_with("---\nid: file-"));
        assert!(plain.contains("# Plain file"));
        assert!(!sync_project(&conn, &p).unwrap().changed());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn deleted_file_removes_row_but_missing_tree_does_not() {
        let project = temp_project("delete");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        crate::items::upsert_item(&conn, &input("a", "Keep", &project)).unwrap();
        crate::items::upsert_item(&conn, &input("b", "Remove", &project)).unwrap();
        fs::remove_file(file_of(&conn, "b").unwrap()).unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!(report.removed, 1);
        assert!(get_item(&conn, "b").unwrap().is_none());
        assert!(get_item(&conn, "a").unwrap().is_some());

        // The whole tree vanishing (unmounted drive, branch switch) deletes nothing.
        fs::remove_dir_all(notes_root(&p)).unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!(report.removed, 0);
        assert!(get_item(&conn, "a").unwrap().is_some());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn external_move_keeps_identity_and_copy_gets_a_new_id() {
        let project = temp_project("move");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        crate::items::upsert_item(&conn, &input("a", "Movable", &project)).unwrap();
        let old = file_of(&conn, "a").unwrap();
        fs::create_dir_all(root.join("Sub")).unwrap();
        let new = root.join("Sub").join("renamed.md");
        fs::rename(&old, &new).unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert!(report.errors.is_empty());
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 1);
        let item = get_item(&conn, "a").unwrap().unwrap();
        assert_eq!(file_of(&conn, "a").unwrap(), new);
        assert!(item.folder_id.is_some());
        // A copy with the same id becomes a separate item.
        fs::copy(&new, root.join("copy.md")).unwrap();
        sync_project(&conn, &p).unwrap();
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 2);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn migration_exports_existing_items_once_and_is_idempotent() {
        let project = temp_project("migrate");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        // Rows created before this feature: no file columns set.
        for (id, title) in [("a", "First"), ("b", "Second")] {
            let mut legacy = input(id, title, &project);
            legacy.source_cwd = Some(p.clone());
            crate::items::upsert_item_inner(&conn, &legacy).unwrap();
        }
        let mut global = input("g", "Global", &project);
        global.project_path = None;
        crate::items::upsert_item_inner(&conn, &global).unwrap();
        let root = notes_root(&p);
        assert!(!root.exists());
        assert!(migrate_once(&conn).unwrap());
        assert!(root.join("first.md").is_file());
        assert!(root.join("second.md").is_file());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 3);
        // Second run: nothing happens, even if a file is deleted meanwhile.
        fs::remove_file(root.join("first.md")).unwrap();
        assert!(!migrate_once(&conn).unwrap());
        assert!(!root.join("first.md").exists());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn folder_hooks_create_dirs_and_delete_moves_items_up() {
        let project = temp_project("folders");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        save_folder(&conn, &folder("f1", "A", None, &project)).unwrap();
        save_folder(&conn, &folder("f2", "B", Some("f1"), &project)).unwrap();
        let mut item = input("x", "In B", &project);
        item.folder_id = Some(Some("f2".into()));
        crate::items::upsert_item(&conn, &item).unwrap();
        assert!(root.join("A").join("B").join("in-b.md").is_file());
        crate::items::delete_folder(&conn, "f2").unwrap();
        assert!(root.join("A").join("in-b.md").is_file());
        assert!(!root.join("A").join("B").exists());
        let _ = fs::remove_dir_all(&project);
    }

    // ---- Review fixes -------------------------------------------------

    fn set_mtime(path: &Path, when: std::time::SystemTime) {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }

    fn conflict_texts(root: &Path) -> Vec<String> {
        fs::read_dir(root.join(CONFLICTS_DIR))
            .map(|d| {
                d.flatten()
                    .map(|e| fs::read_to_string(e.path()).unwrap_or_default())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn thematic_break_is_not_frontmatter() {
        let text = "---\nSome intro prose, not yaml\n\nmore words\n---\nrest of the note\n";
        let parsed = parse(text);
        assert!(!parsed.has_frontmatter);
        assert_eq!(parsed.item.body, text);
        // Real frontmatter, comments and blank lines still parse.
        let real = parse("---\n# note\nid: a\n\ntags:\n  - x\n---\nbody\n");
        assert!(real.has_frontmatter);
        assert_eq!(real.item.id.as_deref(), Some("a"));
        // A prose line with a colon but a spaced "key" is not a key either.
        assert!(!parse("---\nNote to self: buy milk\n---\nx\n").has_frontmatter);
    }

    #[test]
    fn thematic_break_file_keeps_its_text_and_is_backed_up_before_write_back() {
        let project = temp_project("hr");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        fs::create_dir_all(&root).unwrap();
        let original = "---\nImportant paragraph one\n\nImportant paragraph two\n---\nTail\n";
        fs::write(root.join("hand.md"), original).unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        let item = crate::items::list_items(&conn).unwrap().pop().unwrap();
        assert_eq!(item.note.body, original);
        let written = fs::read_to_string(root.join("hand.md")).unwrap();
        assert!(written.contains("Important paragraph one"));
        assert!(written.contains("Important paragraph two"));
        assert!(written.contains("Tail"));
        assert!(
            conflict_texts(&root).iter().any(|t| t == original),
            "original text must be copied to .conflicts before the rewrite"
        );
    }

    #[test]
    fn project_path_spellings_are_one_project() {
        let project = temp_project("canon");
        let p = project.to_string_lossy().to_string();
        fs::create_dir_all(project.join("sub")).unwrap();
        let conn = conn();
        let spellings = [
            format!("{p}/"),
            format!("{p}/sub/.."),
            format!("  {p}  "),
        ];
        for (n, spelling) in spellings.iter().enumerate() {
            let mut item = input(&format!("i{n}"), &format!("Note {n}"), &project);
            item.project_path = Some(Some(spelling.clone()));
            let saved = crate::items::upsert_item(&conn, &item).unwrap();
            assert_eq!(saved.project_path.as_deref(), Some(p.as_str()));
        }
        #[cfg(unix)]
        {
            let link = project.with_extension("link");
            let _ = fs::remove_file(&link);
            std::os::unix::fs::symlink(&project, &link).unwrap();
            let mut item = input("viaLink", "Via link", &project);
            item.project_path = Some(Some(link.to_string_lossy().to_string()));
            let saved = crate::items::upsert_item(&conn, &item).unwrap();
            assert_eq!(saved.project_path.as_deref(), Some(p.as_str()));
        }
        assert_eq!(known_projects(&conn).unwrap(), vec![p.clone()]);
        // Syncing under any spelling is the same project: no duplicates, and
        // no id rewrites.
        let before = fs::read_to_string(file_of(&conn, "i0").unwrap()).unwrap();
        let count = crate::items::list_items(&conn).unwrap().len();
        sync_project(&conn, &format!("{p}/")).unwrap();
        sync_project(&conn, &p).unwrap();
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), count);
        assert_eq!(fs::read_to_string(file_of(&conn, "i0").unwrap()).unwrap(), before);
        // Legacy rows saved with another spelling are normalized.
        conn.execute(
            "UPDATE notes SET project_path = ?1 WHERE id = 'i1'",
            params![format!("{p}/")],
        )
        .unwrap();
        assert_eq!(known_projects(&conn).unwrap(), vec![p.clone()]);
        assert_eq!(
            get_item(&conn, "i1").unwrap().unwrap().project_path.as_deref(),
            Some(p.as_str())
        );
    }

    #[test]
    fn second_checkout_imports_committed_notes_without_rewriting_them() {
        let a = temp_project("checkout-a");
        let b = temp_project("checkout-b");
        let (pa, pb) = (a.to_string_lossy().to_string(), b.to_string_lossy().to_string());
        let conn = conn();
        crate::items::upsert_item(&conn, &input("shared1", "Committed", &a)).unwrap();
        let file_a = file_of(&conn, "shared1").unwrap();
        let committed = fs::read_to_string(&file_a).unwrap();
        // The same note, as committed, in a second checkout.
        let root_b = notes_root(&pb);
        fs::create_dir_all(&root_b).unwrap();
        let file_b = root_b.join("committed.md");
        fs::write(&file_b, &committed).unwrap();
        let report = sync_project(&conn, &pb).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        assert_eq!(fs::read_to_string(&file_b).unwrap(), committed);
        assert!(conflict_texts(&root_b).is_empty());
        let items = crate::items::list_items(&conn).unwrap();
        assert_eq!(items.len(), 2);
        let in_b = items
            .iter()
            .find(|i| i.project_path.as_deref() == Some(pb.as_str()))
            .unwrap();
        assert_eq!(in_b.note.id, scope_id("shared1", &pb));
        assert_eq!(strip_scope(&in_b.note.id), "shared1");
        // Both projects stay stable and neither file changes.
        for _ in 0..2 {
            sync_project(&conn, &pb).unwrap();
            sync_project(&conn, &pa).unwrap();
        }
        assert_eq!(fs::read_to_string(&file_b).unwrap(), committed);
        assert_eq!(fs::read_to_string(&file_a).unwrap(), committed);
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 2);
        // The app saving the scoped item writes the original id, not the
        // scoped row id.
        let mut edit = input(&in_b.note.id, "Committed v2", &b);
        edit.kind = None;
        crate::items::upsert_item(&conn, &edit).unwrap();
        let after = fs::read_to_string(file_of(&conn, &in_b.note.id).unwrap()).unwrap();
        assert!(after.contains("id: shared1\n"), "{after}");
    }

    #[test]
    fn missing_project_dir_marks_row_dirty_and_file_win_backs_up_the_row() {
        let conn = conn();
        let gone = std::env::temp_dir().join(format!("ante-gone-{}", std::process::id()));
        let gone_text = gone.to_string_lossy().to_string();
        let mut legacy = input("a", "Orphan", &gone);
        legacy.source_cwd = Some(gone_text);
        let saved = crate::items::upsert_item_inner(&conn, &legacy).unwrap();
        conn.execute(
            "UPDATE notes SET file_sig = 'old:1', file_path = '/x/.ante/notes/o.md' WHERE id = 'a'",
            [],
        )
        .unwrap();
        assert_eq!(export_item(&conn, &saved, false).unwrap(), None);
        let sig: Option<String> = conn
            .query_row("SELECT file_sig FROM notes WHERE id = 'a'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sig, None);

        // A file that wins over a differing row keeps the row's version.
        let project = temp_project("rowbackup");
        let p = project.to_string_lossy().to_string();
        crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        fs::write(&path, "---\nid: b\ntitle: Theirs\nkind: ticket\n---\n").unwrap();
        set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(120));
        sync_project(&conn, &p).unwrap();
        assert_eq!(get_item(&conn, "b").unwrap().unwrap().note.title, "Theirs");
        let backups = conflict_texts(&notes_root(&p));
        assert!(
            backups.iter().any(|t| t.contains("title: Mine")),
            "{backups:?}"
        );
    }

    #[test]
    fn folder_names_match_without_duplicates() {
        let project = temp_project("foldermatch");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        save_folder(&conn, &folder("f1", "What?", None, &project)).unwrap();
        for _ in 0..3 {
            sync_project(&conn, &p).unwrap();
        }
        let folders = crate::items::list_folders(&conn).unwrap();
        assert_eq!(folders.len(), 1, "{folders:?}");
        // Case / normalization folded matching.
        save_folder(&conn, &folder("f2", "Docs", None, &project)).unwrap();
        let mut created = 0;
        let found = folder_for_dir(&conn, &p, &["docs".to_string()], &mut created).unwrap();
        assert_eq!(found.as_deref(), Some("f2"));
        let nfd = "Cafe\u{301}";
        save_folder(&conn, &folder("f3", "Café", None, &project)).unwrap();
        let found = folder_for_dir(&conn, &p, &[nfd.to_string()], &mut created).unwrap();
        assert_eq!(found.as_deref(), Some("f3"));
        assert_eq!(created, 0);
    }

    #[test]
    fn case_only_folder_rename_renames_the_directory_in_place() {
        let project = temp_project("caserename");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        save_folder(&conn, &folder("f1", "docs", None, &project)).unwrap();
        let mut item = input("a", "Spec", &project);
        item.folder_id = Some(Some("f1".into()));
        crate::items::upsert_item(&conn, &item).unwrap();
        assert!(root.join("docs").join("spec.md").is_file());
        save_folder(&conn, &folder("f1", "Docs", None, &project)).unwrap();
        let names: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| !n.starts_with('.'))
            .collect();
        assert_eq!(names, vec!["Docs".to_string()], "{names:?}");
        let path = file_of(&conn, "a").unwrap();
        assert_eq!(path, root.join("Docs").join("spec.md"));
        assert!(path.is_file());
        let files: Vec<_> = fs::read_dir(root.join("Docs")).unwrap().flatten().collect();
        assert_eq!(files.len(), 1);
        // And a sync afterwards neither duplicates the folder nor the item.
        sync_project(&conn, &p).unwrap();
        assert_eq!(crate::items::list_folders(&conn).unwrap().len(), 1);
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 1);
    }

    #[test]
    fn newer_row_survives_an_external_move_with_stale_content() {
        let project = temp_project("movestale");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        crate::items::upsert_item(&conn, &input("a", "Mine", &project)).unwrap();
        let old = file_of(&conn, "a").unwrap();
        fs::create_dir_all(root.join("Sub")).unwrap();
        let moved = root.join("Sub").join("mine.md");
        fs::write(&moved, "---\nid: a\ntitle: Stale\nkind: ticket\n---\n").unwrap();
        fs::remove_file(&old).unwrap();
        set_mtime(&moved, std::time::SystemTime::now() - Duration::from_secs(3600));
        let report = sync_project(&conn, &p).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        let item = get_item(&conn, "a").unwrap().unwrap();
        assert_eq!(item.note.title, "Mine", "stale content must not be applied");
        assert!(item.folder_id.is_some(), "the move is followed");
        let path = file_of(&conn, "a").unwrap();
        assert_eq!(path, moved);
        assert!(fs::read_to_string(&path).unwrap().contains("title: Mine"));
        assert_eq!(fs::read_dir(root.join("Sub")).unwrap().count(), 1);
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 1);
    }

    #[test]
    fn files_read_without_the_lock_are_rechecked_before_applying() {
        let project = temp_project("prefetch");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let root = notes_root(&p);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("late.md");
        fs::write(&file, "---\nid: late1\ntitle: First\nkind: note\n---\nv1\n").unwrap();
        let pre = prefetch_project(&p).unwrap().unwrap();
        // The file changes between the lock-free read and the apply step.
        fs::write(&file, "---\nid: late1\ntitle: Second version\nkind: note\n---\nv2 longer\n")
            .unwrap();
        let report = apply_prefetch(&conn, &p, pre).unwrap();
        assert_eq!(report.created, 0, "stale read must not be imported");
        assert!(crate::items::list_items(&conn).unwrap().is_empty());
        // The next sync picks up the current contents.
        sync_project(&conn, &p).unwrap();
        let items = crate::items::list_items(&conn).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].note.title, "Second version");
    }

    // -- F-4: tombstones under git ------------------------------------------

    fn fake_git(project: &Path, branch: &str) -> PathBuf {
        let git = project.join(".git");
        fs::create_dir_all(git.join("refs/heads")).unwrap();
        set_branch(&git, branch);
        git
    }

    fn set_branch(git: &Path, branch: &str) {
        fs::write(git.join("HEAD"), format!("ref: refs/heads/{branch}\n")).unwrap();
        fs::create_dir_all(git.join("refs/heads")).unwrap();
        fs::write(git.join("refs/heads").join(branch), format!("{branch:0<40}\n")).unwrap();
    }

    fn row_kind(conn: &Connection, id: &str) -> Option<String> {
        conn.query_row("SELECT content_kind FROM notes WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .unwrap()
    }

    fn setup_reminded(conn: &Connection, project: &Path, id: &str) -> PathBuf {
        let mut item = input(id, "Remind me", project);
        item.remind_at = Some(Some(100));
        crate::items::upsert_item(conn, &item).unwrap();
        conn.execute("UPDATE notes SET reminded_at = 200 WHERE id = ?1", params![id])
            .unwrap();
        file_of(conn, id).unwrap()
    }

    #[test]
    fn branch_switch_tombstones_then_restores_with_reminder_state() {
        let project = temp_project("checkout");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let git = fake_git(&project, "main");
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap(); // baseline tick
        let text = fs::read_to_string(&path).unwrap();

        // `git checkout other`: HEAD moves and the file disappears.
        fs::remove_file(&path).unwrap();
        set_branch(&git, "other");
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!(report.removed, 0, "{report:?}");
        assert_eq!(row_kind(&conn, "a").as_deref(), Some(TOMBSTONE_KIND));
        assert!(get_item(&conn, "a").unwrap().is_none());
        assert!(crate::items::list_items(&conn).unwrap().is_empty());
        assert!(crate::items::due_items(&conn, 10_000).unwrap().is_empty());

        // Back on main the file returns: row restored, reminder state intact.
        fs::write(&path, text).unwrap();
        set_branch(&git, "main");
        sync_project(&conn, &p).unwrap();
        let back = get_item(&conn, "a").unwrap().expect("revived");
        assert_eq!(back.reminded_at, Some(200));
        assert!(crate::items::due_items(&conn, 10_000).unwrap().is_empty());
        assert_eq!(crate::items::list_items(&conn).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn tombstone_survives_long_waits_and_revives_without_refire() {
        let project = temp_project("tomb-long");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let git = fake_git(&project, "main");
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        fs::remove_file(&path).unwrap();
        set_branch(&git, "other");
        // Many syncs with a stable HEAD (far past the old tick window).
        for _ in 0..10 {
            assert_eq!(sync_project(&conn, &p).unwrap().removed, 0);
        }
        assert_eq!(row_kind(&conn, "a").as_deref(), Some(TOMBSTONE_KIND));
        fs::write(&path, text).unwrap();
        set_branch(&git, "main");
        sync_project(&conn, &p).unwrap();
        let back = get_item(&conn, "a").unwrap().expect("revived");
        assert_eq!(back.reminded_at, Some(200));
        assert!(crate::items::due_items(&conn, 10_000).unwrap().is_empty());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn vanished_file_tombstones_without_any_head_change() {
        // Checkout done while the app was closed, or `git stash -u`: HEAD is
        // identical on first sight, yet the file is gone.
        let project = temp_project("tomb-closed");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        fake_git(&project, "main");
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(sync_project(&conn, &p).unwrap().removed, 0);
        assert_eq!(row_kind(&conn, "a").as_deref(), Some(TOMBSTONE_KIND));
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn stash_untracked_then_pop_keeps_reminder_state() {
        let project = temp_project("tomb-stash");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let git = fake_git(&project, "main");
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        fs::remove_file(&path).unwrap(); // stash -u: HEAD unchanged
        fs::write(git.join("refs/stash"), "x\n").unwrap();
        sync_project(&conn, &p).unwrap();
        assert_eq!(row_kind(&conn, "a").as_deref(), Some(TOMBSTONE_KIND));
        fs::write(&path, text).unwrap(); // pop
        sync_project(&conn, &p).unwrap();
        assert_eq!(get_item(&conn, "a").unwrap().unwrap().reminded_at, Some(200));
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn tombstone_expires_by_wall_clock_only() {
        let project = temp_project("tomb-ttl");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        fake_git(&project, "main");
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        fs::remove_file(&path).unwrap();
        sync_project(&conn, &p).unwrap();
        let at: i64 = conn
            .query_row("SELECT tombstoned_at FROM notes WHERE id = 'a'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(age_tombstones(&conn, &p, at + TOMBSTONE_TTL_MS - 1), 0);
        assert_eq!(row_kind(&conn, "a").as_deref(), Some(TOMBSTONE_KIND));
        assert_eq!(age_tombstones(&conn, &p, at + TOMBSTONE_TTL_MS), 1);
        assert!(row_kind(&conn, "a").is_none());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn stale_index_lock_does_not_matter() {
        // A crashed git leaves index.lock behind; tombstoning no longer
        // depends on it and expiry is wall-clock, so nothing gets stuck.
        let project = temp_project("tomb-lock");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let git = fake_git(&project, "main");
        fs::write(git.join("index.lock"), "").unwrap();
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        fs::remove_file(&path).unwrap();
        sync_project(&conn, &p).unwrap();
        let at: i64 = conn
            .query_row("SELECT tombstoned_at FROM notes WHERE id = 'a'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(age_tombstones(&conn, &p, at + TOMBSTONE_TTL_MS), 1);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn linked_worktree_gitdir_file_is_followed() {
        let base = temp_project("worktree");
        let main = base.join("main");
        let wt = base.join("wt");
        let gitdir = main.join(".git/worktrees/wt");
        fs::create_dir_all(&gitdir).unwrap();
        fs::create_dir_all(&wt).unwrap();
        fs::write(wt.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
        fs::write(gitdir.join("commondir"), "../..\n").unwrap();
        fs::write(gitdir.join("HEAD"), "ref: refs/heads/feat\n").unwrap();
        let (found, common) = find_git_dirs(&wt).unwrap();
        assert_eq!(found, gitdir);
        assert_eq!(common, gitdir.join("../.."));
        assert!(in_git(&wt.to_string_lossy()));
        // A project in a subfolder of the worktree resolves too.
        fs::create_dir_all(wt.join("pkg")).unwrap();
        assert_eq!(find_git_dirs(&wt.join("pkg")).unwrap().0, gitdir);

        // End to end: a vanished file in a linked worktree tombstones.
        let conn = conn();
        let p = fs::canonicalize(&wt).unwrap();
        let ps = p.to_string_lossy().to_string();
        let path = setup_reminded(&conn, &p, "w");
        sync_project(&conn, &ps).unwrap();
        fs::remove_file(&path).unwrap();
        sync_project(&conn, &ps).unwrap();
        assert_eq!(row_kind(&conn, "w").as_deref(), Some(TOMBSTONE_KIND));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn plain_delete_outside_git_still_deletes_immediately() {
        let project = temp_project("nogit");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let path = setup_reminded(&conn, &project, "a");
        sync_project(&conn, &p).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(sync_project(&conn, &p).unwrap().removed, 1);
        assert!(row_kind(&conn, "a").is_none());
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn info_exclude_is_appended_once_and_gitignore_untouched() {
        let project = temp_project("exclude");
        let git = fake_git(&project, "main");
        fs::write(project.join(".gitignore"), "node_modules\n").unwrap();
        fs::create_dir_all(git.join("info")).unwrap();
        fs::write(git.join("info/exclude"), "# comment").unwrap();
        assert!(ensure_git_exclude(&project, "**/.ante/previews/").unwrap());
        assert!(!ensure_git_exclude(&project, "**/.ante/previews/").unwrap());
        let text = fs::read_to_string(git.join("info/exclude")).unwrap();
        assert_eq!(text, "# comment\n**/.ante/previews/\n");
        assert_eq!(fs::read_to_string(project.join(".gitignore")).unwrap(), "node_modules\n");
        // Not a repo: nothing happens.
        let bare = temp_project("exclude-none");
        assert!(!ensure_git_exclude(&bare, ".ante/previews/").unwrap());
        assert!(!bare.join(".git").exists());
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&bare);
    }

    #[test]
    fn info_exclude_for_worktree_goes_to_common_dir() {
        let base = temp_project("exclude-wt");
        let gitdir = base.join("main/.git/worktrees/wt");
        let wt = base.join("wt");
        fs::create_dir_all(&gitdir).unwrap();
        fs::create_dir_all(&wt).unwrap();
        fs::write(wt.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
        fs::write(gitdir.join("commondir"), "../..\n").unwrap();
        // It does not say yet that the worktree is its own.
        assert!(!ensure_git_exclude(&wt, "**/.ante/previews/").unwrap());
        assert!(!base.join("main/.git/info").exists());
        fs::write(gitdir.join("gitdir"), format!("{}\n", wt.join(".git").display())).unwrap();
        assert!(ensure_git_exclude(&wt, "**/.ante/previews/").unwrap());
        let text = fs::read_to_string(base.join("main/.git/info/exclude")).unwrap();
        assert_eq!(text, "**/.ante/previews/\n");
        let _ = fs::remove_dir_all(&base);
    }

    /// As an archive can bring it along: `.git`, `commondir`, `info` or `exclude` that leads out of the project.
    #[cfg(unix)]
    #[test]
    fn info_exclude_is_never_a_file_of_another_folder() {
        use std::os::unix::fs::symlink;
        for case in ["gitfile", "commondir", "info", "exclude", "git"] {
            let base = temp_project(&format!("exclude-out-{case}"));
            let project = base.join("project");
            let victim = base.join("other/info/exclude");
            fs::create_dir_all(victim.parent().unwrap()).unwrap();
            fs::create_dir_all(&project).unwrap();
            fs::write(&victim, "mine\n").unwrap();
            let other = base.join("other");
            let git = project.join(".git");
            if !matches!(case, "gitfile" | "git") {
                fs::create_dir_all(git.join("info")).unwrap();
            }
            match case {
                "gitfile" => fs::write(&git, format!("gitdir: {}\n", other.display())).unwrap(),
                "git" => symlink(&other, &git).unwrap(),
                "commondir" => fs::write(git.join("commondir"), format!("{}\n", other.display())).unwrap(),
                "info" => {
                    fs::remove_dir(git.join("info")).unwrap();
                    symlink(other.join("info"), git.join("info")).unwrap();
                }
                _ => symlink(&victim, git.join("info/exclude")).unwrap(),
            }
            assert!(!ensure_git_exclude(&project, "**/.ante/previews/").unwrap(), "{case}");
            assert_eq!(fs::read_to_string(&victim).unwrap(), "mine\n", "{case}");
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn info_exclude_in_another_encoding_keeps_its_rules() {
        let project = temp_project("exclude-latin1");
        let git = fake_git(&project, "main");
        let file = git.join("info").join("exclude");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"caf\xe9/\n*.key").unwrap();
        assert!(ensure_git_exclude(&project, ".ante/previews/").unwrap());
        assert_eq!(fs::read(&file).unwrap(), b"caf\xe9/\n*.key\n.ante/previews/\n");
        assert!(!ensure_git_exclude(&project, ".ante/previews/").unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_notes_folder_never_reaches_files_outside_the_project() {
        use std::os::unix::fs::symlink;
        for link_ante_itself in [false, true] {
            let base = temp_project("linked-notes");
            let project = base.join("repo");
            let outside = base.join("outside");
            fs::create_dir_all(&project).unwrap();
            let private = if link_ante_itself { outside.join("notes") } else { outside.clone() };
            fs::create_dir_all(&private).unwrap();
            fs::write(private.join("private.md"), "my own file\n").unwrap();
            if link_ante_itself {
                symlink("../outside", project.join(".ante")).unwrap();
            } else {
                fs::create_dir_all(project.join(".ante")).unwrap();
                symlink("../../outside", project.join(".ante").join("notes")).unwrap();
            }
            let conn = conn();
            let p = project.to_string_lossy().to_string();

            // Saving keeps the note in the store and writes nothing through the link.
            crate::items::upsert_item(&conn, &input("a", "Mine", &project)).unwrap();
            assert!(sync_project(&conn, &p).is_err());
            assert!(fingerprint(&notes_root(&p)).is_none());
            save_folder(&conn, &folder("f", "Folder", None, &project)).unwrap();
            // A row an earlier version imported through the link must not delete the original.
            remove_file_checked(&notes_root(&p).join("private.md"));

            let names: Vec<_> = fs::read_dir(&private).unwrap().flatten().map(|e| e.file_name()).collect();
            assert_eq!(names, vec!["private.md"]);
            assert_eq!(fs::read_to_string(private.join("private.md")).unwrap(), "my own file\n");
            let rows: i64 = conn.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0)).unwrap();
            assert_eq!(rows, 1, "nothing imported, the saved note is kept");
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn exclude_pattern_hides_previews_of_subdirectory_projects() {
        let base = temp_project("exclude-sub");
        let run = |args: &[&str]| {
            std::process::Command::new("git").args(args).current_dir(&base).output().unwrap()
        };
        run(&["init", "-q"]);
        let sub = base.join("pkg/app");
        fs::create_dir_all(sub.join(".ante/previews")).unwrap();
        fs::write(sub.join(".ante/previews/a.png"), "x").unwrap();
        assert!(ensure_git_exclude(&sub, "**/.ante/previews/").unwrap());
        assert!(!ensure_git_exclude(&sub, "**/.ante/previews/").unwrap());
        let out = run(&["status", "--porcelain", "-uall"]);
        assert!(!String::from_utf8_lossy(&out.stdout).contains("previews"), "{out:?}");
        let _ = fs::remove_dir_all(&base);
    }

    /// A file where the folder for the copies should be, so that none can be made.
    /// Adds a line where the app would write a key of the person's own: right before the closing `---`.
    fn at_the_end(path: &Path, line: &str) -> String {
        let text = fs::read_to_string(path).unwrap();
        let at = 4 + text[4..].find("---\n").unwrap();
        let text = format!("{}{line}\n{}", &text[..at], &text[at..]);
        fs::write(path, &text).unwrap();
        text
    }

    /// Another program writes `text` to the file at that moment. It is newer than the note.
    fn someone_writes(moment: &'static str, text: &'static str) {
        let change = move |path: &Path| {
            fs::write(path, text).unwrap();
            set_mtime(path, std::time::SystemTime::now() + Duration::from_secs(60));
        };
        MEANWHILE.set(Some((moment, Box::new(change))));
    }

    fn block_copies(root: &Path) {
        let _ = fs::remove_dir_all(root.join(CONFLICTS_DIR));
        fs::write(root.join(CONFLICTS_DIR), "").unwrap();
    }

    #[test]
    fn nothing_is_replaced_when_no_copy_can_be_made() {
        let later = || std::time::SystemTime::now() + Duration::from_secs(120);
        let theirs = "---\nid: b\ntitle: Theirs\nkind: ticket\n---\nTheir text\n";
        // What is done to the item before the sync, and what must still be there after it.
        type Change = fn(&Connection, &Path);
        let cases: [(&str, Change, bool); 3] = [
            ("the file is newer", |_, path| {
                fs::write(path, "---\nid: b\ntitle: Theirs\nkind: ticket\n---\nTheir text\n").unwrap();
                set_mtime(path, std::time::SystemTime::now() + Duration::from_secs(120));
            }, false),
            ("the row is newer", |_, path| {
                fs::write(path, "---\nid: b\ntitle: Theirs\nkind: ticket\n---\nTheir text\n").unwrap();
                set_mtime(path, std::time::SystemTime::now() - Duration::from_secs(3600));
            }, true),
            ("an earlier write failed", |conn, path| {
                fs::write(path, "---\nid: b\ntitle: Theirs\nkind: ticket\n---\nTheir text\n").unwrap();
                conn.execute("UPDATE notes SET file_sig = NULL", []).unwrap();
            }, true),
        ];
        for (name, change, row_wins) in cases {
            let project = temp_project("uncopied");
            let p = project.to_string_lossy().to_string();
            let conn = conn();
            let root = notes_root(&p);
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            change(&conn, &path);
            block_copies(&root);
            let title = || get_item(&conn, "b").unwrap().unwrap().note.title;
            let report = sync_project(&conn, &p).unwrap();
            assert!(report.errors.iter().any(|e| e.contains("no copy of it")), "{name}: {:?}", report.errors);
            assert_eq!((title().as_str(), fs::read_to_string(&path).unwrap().as_str()), ("Mine", theirs), "{name}");
            // A save in the app does not replace it either.
            if row_wins {
                crate::items::upsert_item(&conn, &input("b", "Mine again", &project)).unwrap();
                assert_eq!(fs::read_to_string(&path).unwrap(), theirs, "{name}");
            }
            // With room for the copy it goes on, and the one that lost is there.
            fs::remove_file(root.join(CONFLICTS_DIR)).unwrap();
            if !row_wins {
                set_mtime(&path, later());
            }
            assert!(sync_project(&conn, &p).unwrap().errors.is_empty(), "{name}");
            assert_eq!(title(), if row_wins { "Mine again" } else { "Theirs" }, "{name}");
            let lost = if row_wins { "Their text" } else { "title: Mine" };
            assert_eq!(conflict_texts(&root).iter().filter(|text| text.contains(lost)).count(), 1, "{name}");
        }
        // A file without an id is read in, and is not rewritten.
        let project = temp_project("uncopied-new");
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("hand.md"), "By hand\n").unwrap();
        block_copies(&root);
        for _ in 0..2 {
            assert!(!sync_project(&conn, &p).unwrap().errors.is_empty());
            assert_eq!(fs::read_to_string(root.join("hand.md")).unwrap(), "By hand\n");
        }
    }

    #[test]
    fn a_file_without_an_id_is_copied_before_it_is_written_also_after_a_failure() {
        let text = "---\n# mine\ntitle: By hand\nkind: ticket\n---\nText\n";
        // A new file, and the file of an item that somebody took the id out of.
        for known in [false, true] {
            let project = temp_project("no-id");
            let p = project.to_string_lossy().to_string();
            let (conn, root) = (conn(), notes_root(&p));
            let path = if known {
                crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
                file_of(&conn, "b").unwrap()
            } else {
                fs::create_dir_all(&root).unwrap();
                root.join("hand.md")
            };
            fs::write(&path, text).unwrap();
            set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(120));
            // Only the copy of the row may be made: that one ends in `-row.md`.
            let rights = |mode| {
                use std::os::unix::fs::PermissionsExt;
                fs::create_dir_all(root.join(CONFLICTS_DIR)).unwrap();
                fs::set_permissions(root.join(CONFLICTS_DIR), fs::Permissions::from_mode(mode)).unwrap();
            };
            if !known {
                rights(0o500);
                for _ in 0..2 {
                    assert!(!sync_project(&conn, &p).unwrap().errors.is_empty());
                }
                let id: String = conn.query_row("SELECT id FROM notes", [], |row| row.get(0)).unwrap();
                assert!(crate::items::upsert_item(&conn, &input(&id, "By hand", &project)).is_ok());
                assert_eq!(fs::read_to_string(&path).unwrap(), text);
                rights(0o700);
            }
            assert!(sync_project(&conn, &p).unwrap().errors.is_empty());
            assert!(fs::read_to_string(&path).unwrap().contains("\nid: ") || fs::read_to_string(&path).unwrap().starts_with("---\nid: "));
            assert_eq!(conflict_texts(&root).iter().filter(|copy| *copy == text).count(), 1, "{known}");
            assert_eq!(conn.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
            assert!(!sync_project(&conn, &p).unwrap().changed());
        }
    }

    #[test]
    fn a_moved_file_is_copied_before_the_newer_row_is_written_to_it() {
        let project = temp_project("moved-copy");
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        let text = fs::read_to_string(&path).unwrap().replacen("---\n", "---\n# mine\n", 1);
        let moved = root.join("sub").join(path.file_name().unwrap());
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::remove_file(&path).unwrap();
        fs::write(&moved, &text).unwrap();
        set_mtime(&moved, std::time::SystemTime::now() - Duration::from_secs(3600));
        block_copies(&root);
        for _ in 0..2 {
            assert!(!sync_project(&conn, &p).unwrap().errors.is_empty());
            assert_eq!(fs::read_to_string(&moved).unwrap(), text);
        }
        fs::remove_file(root.join(CONFLICTS_DIR)).unwrap();
        assert!(sync_project(&conn, &p).unwrap().errors.is_empty());
        assert!(!fs::read_to_string(&moved).unwrap().contains("# mine"));
        assert_eq!(conflict_texts(&root), [text]);
        assert_eq!(file_of(&conn, "b").unwrap(), moved);
    }

    #[test]
    fn a_file_whose_own_keys_or_comments_changed_is_another_version() {
        use crate::notes::{delete_shown_note, NOTE_CHANGED};
        let project = temp_project("own-keys");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        let time = || get_item(&conn, "b").unwrap().unwrap().note.updated_at;
        // Newer than the row, and older.
        for (n, (line, seconds)) in [("mine: 1", 120), ("# mine", 240), ("mine: 2", -3600)].into_iter().enumerate() {
            let shown = time();
            let text = at_the_end(&path, line);
            let now = std::time::SystemTime::now();
            let by = Duration::from_secs(i64::unsigned_abs(seconds));
            set_mtime(&path, if seconds < 0 { now - by } else { now + by });
            // Read in by the poll, while the question is open. The windows are told.
            assert_eq!(sync_project(&conn, &p).unwrap().updated, 1, "{n}");
            assert_eq!(delete_shown_note(&conn, "b", shown).unwrap_err(), NOTE_CHANGED, "{n}");
            // That is once, and the file is not touched.
            let after = time();
            assert!(!sync_project(&conn, &p).unwrap().changed());
            assert_eq!((time(), fs::read_to_string(&path).unwrap()), (after, text), "{n}");
        }
        let trash = project.join("trash");
        fs::create_dir(&trash).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(["mine: 1", "# mine", "mine: 2"].iter().all(|line| text.contains(line)), "{text}");
        delete_shown_note(&conn, "b", time()).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read_to_string(trash.join(path.file_name().unwrap())).unwrap(), text);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_folder_for_copies_is_not_written_to() {
        let (project, outside) = (temp_project("linked-copies"), temp_project("outside"));
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("hand.md"), "By hand\n").unwrap();
        std::os::unix::fs::symlink(&outside, root.join(CONFLICTS_DIR)).unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert!(report.errors.iter().any(|error| error.contains("symbolic link")), "{:?}", report.errors);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        assert_eq!(fs::read_to_string(root.join("hand.md")).unwrap(), "By hand\n");
    }

    #[test]
    fn cleaning_twice_is_cleaning_once_and_an_own_file_never_holds_more() {
        let project = temp_project("clean-twice");
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        // At each limit, and with something at the cut that is trimmed there.
        let mut texts: Vec<String> = [" # #a", "#", " . a. .", "...", "- a -", "a\u{a0}", "\u{feff}a", "a\tb", "a\nb", "a\r\nb", "[x] a", "\"a\"", "'a'", "a: b # c", "İİ", "ΑΣ", "e\u{301}"]
            .map(String::from)
            .into();
        for limit in [48, 100, 128, 200, 1_000] {
            for at in [" ", "\t", "\u{a0}", "-", ".", "#", "\n", "é", "İ", "\"", "'"] {
                for before in [limit - 2, limit - 1, limit] {
                    texts.push(format!("{}{at}{}", "a".repeat(before), "b".repeat(9)));
                    texts.push(format!("{}{at}", "a".repeat(before)));
                    texts.push("a".repeat(before - 3) + &at.repeat(9) + "b");
                }
            }
        }
        for (n, text) in texts.iter().enumerate() {
            let name = dir_name(text);
            assert_eq!(dir_name(&name), name, "{text:?}");
            assert_eq!(name.trim().trim_matches('.'), name, "{text:?}");
            let id = format!("n{n}");
            let short: String = text.chars().take(128).collect();
            let asked = ItemUpsert {
                title: text.clone(),
                tags: vec![text.clone(), format!("x{text}")],
                checklist: Some(vec![ChecklistEntry { id: String::new(), text: text.clone(), done: false }]),
                status: Some(Some(short.clone())),
                assignee: Some(Some(short)),
                ..input(&id, "", &project)
            };
            let once = crate::items::clean_input(&asked).unwrap();
            let twice = crate::items::clean_input(&once).unwrap();
            let kept = |of: &ItemUpsert| format!("{:?}", (&of.title, &of.tags, &of.checklist, &of.status, &of.assignee));
            assert_eq!(kept(&twice), kept(&once), "{text:?}");
            crate::items::upsert_item(&conn, &asked).unwrap();
            let item = get_item(&conn, &id).unwrap().unwrap();
            let path = file_of(&conn, &id).unwrap();
            assert!(!holds_more_than_note(&path, &item), "{text:?}\n{}", fs::read_to_string(&path).unwrap());
        }
        // Nor does a sync find anything to do, or a save anything to keep.
        assert!(!sync_project(&conn, &p).unwrap().changed());
        crate::items::upsert_item(&conn, &input("n0", "Another", &project)).unwrap();
        assert!(!root.join(CONFLICTS_DIR).exists());
    }

    #[test]
    fn what_the_format_does_not_keep_is_copied_before_the_app_writes() {
        let long = "x".repeat(1500);
        let tags = (0..21).map(|n| format!("t{n}")).collect::<Vec<_>>().join(", ");
        let heads: Vec<(&str, String)> = vec![
            ("a long entry", format!("checklist:\n  - text: {long}\n    done: false")),
            ("a key in the checklist", "checklist:\n  - text: a\n    done: false\n    mine: 1".into()),
            ("a comment in the checklist", "checklist:\n  # mine\n  - text: a\n    done: false".into()),
            ("a nested entry", "checklist:\n  - text: a\n    done: false\n    items:\n      - text: b".into()),
            ("many tags", format!("tags: [{tags}]")),
            ("a date", "due: soon".into()),
            ("two keys", "status: one\nstatus: two".into()),
            ("an order", "order: first".into()),
            ("a map", "session: {a: 1}".into()),
            ("a comment", "# mine\nstatus: one".into()),
            ("a comment behind a value", "status: one # mine".into()),
        ];
        let mut texts: Vec<(&str, String)> =
            heads.into_iter().map(|(name, head)| (name, format!("---\nid: b\ntitle: Hand\nkind: ticket\n{head}\n---\n\nText\n"))).collect();
        texts.push(("no id", "Only text\n".into()));
        for (name, text) in texts {
            let project = temp_project("not-kept");
            let p = project.to_string_lossy().to_string();
            let (conn, root) = (conn(), notes_root(&p));
            fs::create_dir_all(&root).unwrap();
            let path = root.join("hand.md");
            fs::write(&path, &text).unwrap();
            let idless = name == "no id";
            for _ in 0..3 {
                assert!(sync_project(&conn, &p).unwrap().errors.is_empty(), "{name}");
                assert_eq!(conflict_texts(&root).len(), usize::from(idless), "{name}");
            }
            let id: String = conn.query_row("SELECT id FROM notes", [], |row| row.get(0)).unwrap();
            // Without room for a copy the file stays.
            if !idless {
                block_copies(&root);
                let _ = crate::items::upsert_item(&conn, &input(&id, "Next", &project));
                assert_eq!(fs::read_to_string(&path).unwrap(), text, "{name}");
                fs::remove_file(root.join(CONFLICTS_DIR)).unwrap();
            }
            for title in ["Next", "Next one", "Next two"] {
                crate::items::upsert_item(&conn, &input(&id, title, &project)).unwrap();
                assert!(sync_project(&conn, &p).unwrap().errors.is_empty(), "{name}");
            }
            assert_eq!(conflict_texts(&root), [text], "{name}");
        }
    }

    #[test]
    fn what_an_import_cuts_from_a_file_of_the_app_is_copied_before_a_save() {
        let long = "y".repeat(1500);
        let more_tags = (0..21).map(|n| format!("t{n}")).collect::<Vec<_>>().join(", ");
        for (name, from, to) in [
            ("entry", "text: Buy", format!("text: Buy{long}")),
            ("title", "title: Mine", format!("title: Mine{}", &long[..300])),
            ("tag", "tags: [one]", format!("tags: [one{}]", &long[..60])),
            ("tags", "tags: [one]", format!("tags: [{more_tags}]")),
            ("case", "tags: [one]", "tags: [One]".into()),
            ("created", "created: 2", "created: 1".into()),
        ] {
            let project = temp_project("cut");
            let p = project.to_string_lossy().to_string();
            let (conn, root) = (conn(), notes_root(&p));
            let mut item = input("b", "Mine", &project);
            item.tags = vec!["one".into()];
            item.checklist = Some(vec![ChecklistEntry { id: "c1".into(), text: "Buy".into(), done: false }]);
            crate::items::upsert_item(&conn, &item).unwrap();
            let path = file_of(&conn, "b").unwrap();
            let text = fs::read_to_string(&path).unwrap();
            assert!(text.contains(from), "{name}: {text}");
            let text = text.replacen(from, &to, 1);
            fs::write(&path, &text).unwrap();
            set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(60));
            sync_project(&conn, &p).unwrap();
            let read = get_item(&conn, "b").unwrap().unwrap();
            let mut save = input("b", &read.note.title, &project);
            save.tags = read.note.tags;
            save.body = "Next".into();
            crate::items::upsert_item(&conn, &save).unwrap();
            assert!(conflict_texts(&root).contains(&text), "{name}");
        }
    }

    #[test]
    fn delete_puts_a_file_that_holds_more_in_the_trash() {
        use crate::notes::delete_shown_note;
        for by_hand in [true, false] {
            let project = temp_project("delete-more");
            let p = project.to_string_lossy().to_string();
            let (conn, trash) = (conn(), project.join("trash"));
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            let mut text = fs::read_to_string(&path).unwrap();
            if by_hand {
                text = text.replacen("---\n", "---\n# mine\n", 1);
                fs::write(&path, &text).unwrap();
                sync_project(&conn, &p).unwrap();
            }
            let shown = get_item(&conn, "b").unwrap().unwrap().note.updated_at;
            if by_hand {
                // Without a Trash both stay.
                let error = delete_shown_note(&conn, "b", shown).unwrap_err();
                assert!(error.contains("moved to the Trash"), "{error}");
                assert_eq!(fs::read_to_string(&path).unwrap(), text);
                assert_eq!(get_item(&conn, "b").unwrap().unwrap().note.updated_at, shown);
            }
            fs::create_dir(&trash).unwrap();
            delete_shown_note(&conn, "b", shown).unwrap();
            assert!(!path.exists() && get_item(&conn, "b").unwrap().is_none());
            let there: Vec<_> = fs::read_dir(&trash).unwrap().map(|e| fs::read_to_string(e.unwrap().path()).unwrap()).collect();
            assert_eq!(there, if by_hand { vec![text] } else { vec![] });
            assert_eq!(conflict_texts(&notes_root(&p)), [""; 0]);
            sync_project(&conn, &p).unwrap();
            assert!(get_item(&conn, "b").unwrap().is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_keeps_a_note_whose_file_cannot_be_removed() {
        use std::os::unix::fs::PermissionsExt;
        let project = temp_project("delete-stays");
        let conn = conn();
        let shown = crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap().note.updated_at;
        let path = file_of(&conn, "b").unwrap();
        let rights = |mode| fs::set_permissions(path.parent().unwrap(), fs::Permissions::from_mode(mode)).unwrap();
        rights(0o555);
        let error = crate::notes::delete_shown_note(&conn, "b", shown).unwrap_err();
        rights(0o755);
        assert!(error.contains("could not be removed"), "{error}");
        assert!(path.is_file() && get_item(&conn, "b").unwrap().is_some());
        crate::notes::delete_shown_note(&conn, "b", shown).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_write_that_failed_outside_a_sync_is_tried_again() {
        for by_folder in [false, true] {
            let project = temp_project("tried-again");
            let p = project.to_string_lossy().to_string();
            let (conn, root) = (conn(), notes_root(&p));
            save_folder(&conn, &folder("f", "Old", None, &project)).unwrap();
            let mut item = input("b", "Mine", &project);
            item.folder_id = Some(Some("f".into()));
            crate::items::upsert_item(&conn, &item).unwrap();
            let text = fs::read_to_string(file_of(&conn, "b").unwrap()).unwrap().replacen("---\n", "---\n# mine\n", 1);
            fs::write(file_of(&conn, "b").unwrap(), &text).unwrap();
            sync_project(&conn, &p).unwrap();
            assert!(unsaved_projects(&conn).unwrap().is_empty());
            block_copies(&root);
            if by_folder {
                save_folder(&conn, &folder("f", "New", None, &project)).unwrap();
            } else {
                item.body = "Next".into();
                crate::items::upsert_item(&conn, &item).unwrap();
            }
            assert_eq!(unsaved_projects(&conn).unwrap(), HashSet::from([p.clone()]), "{by_folder}");
            assert!(!sync_project(&conn, &p).unwrap().errors.is_empty());
            fs::remove_file(root.join(CONFLICTS_DIR)).unwrap();
            assert!(sync_project(&conn, &p).unwrap().errors.is_empty());
            assert!(unsaved_projects(&conn).unwrap().is_empty());
            let path = file_of(&conn, "b").unwrap();
            assert!(path.starts_with(root.join(if by_folder { "New" } else { "Old" })), "{path:?}");
            assert_eq!(conflict_texts(&root), [text]);
        }
        let ago = |seconds| Some(Duration::from_secs(seconds));
        for (open, ago, again) in [(true, None, true), (true, ago(59), false), (true, ago(60), true), (false, None, false), (false, ago(600), false)] {
            assert_eq!(try_again(open, ago), again, "{open} {ago:?}");
        }
    }

    #[test]
    fn one_text_is_copied_once() {
        let project = temp_project("one-copy");
        let root = notes_root(&project.to_string_lossy());
        fs::create_dir_all(&root).unwrap();
        for text in ["a", "a", "b", "a"] {
            keep_copy(&root, &root.join("x.md"), "", text.as_bytes()).unwrap();
        }
        let mut texts = conflict_texts(&root);
        texts.sort();
        assert_eq!(texts, ["a", "b"]);
    }

    #[test]
    fn a_file_that_the_app_refuses_gives_one_copy_of_the_note() {
        let entries = (0..501).map(|n| format!("  - text: e{n}\n")).collect::<String>();
        for (name, head, body) in [
            ("kind", "kind: other\n".to_string(), String::new()),
            ("entries", format!("kind: ticket\nchecklist:\n{entries}"), String::new()),
            ("text", "kind: ticket\n".to_string(), "x".repeat(1_000_001)),
        ] {
            let project = temp_project("refused");
            let p = project.to_string_lossy().to_string();
            let conn = conn();
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            let before = fs::read_to_string(&path).unwrap();
            let text = format!("---\nid: b\ntitle: Mine\n{head}---\n\n{body}");
            fs::write(&path, &text).unwrap();
            set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(60));
            for _ in 0..4 {
                assert_eq!(sync_project(&conn, &p).unwrap().errors.len(), 1, "{name}");
            }
            assert_eq!(conflict_texts(&notes_root(&p)), [before], "{name}");
            assert!(fs::read_to_string(&path).unwrap() == text, "{name}");
        }
    }

    #[test]
    fn a_file_that_cannot_be_taken_over_is_an_error() {
        let project = temp_project("adopt-fails");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        let text = fs::read_to_string(&path).unwrap().replacen("---\n", "---\nmine: 1\n", 1);
        fs::write(&path, &text).unwrap();
        conn.execute_batch("CREATE TRIGGER full BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT, 'full'); END").unwrap();
        let report = sync_project(&conn, &p).unwrap();
        assert_eq!((report.updated, report.errors.len()), (0, 1), "{:?}", report.errors);
        conn.execute_batch("DROP TRIGGER full").unwrap();
        assert_eq!(sync_project(&conn, &p).unwrap().updated, 1);
    }

    #[test]
    fn a_note_that_leaves_its_project_leaves_what_the_format_does_not_keep() {
        for by_hand in [true, false] {
            let project = temp_project("leaves-more");
            let p = project.to_string_lossy().to_string();
            let (conn, root) = (conn(), notes_root(&p));
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            let mut text = fs::read_to_string(&path).unwrap();
            if by_hand {
                text = text.replacen("---\n", "---\n# mine\n", 1);
                fs::write(&path, &text).unwrap();
                sync_project(&conn, &p).unwrap();
            }
            let mut away = input("b", "Mine", &project);
            away.project_path = Some(None);
            crate::items::upsert_item(&conn, &away).unwrap();
            assert!(!path.exists());
            assert_eq!(conflict_texts(&root), if by_hand { vec![text] } else { vec![] });
        }
    }

    #[test]
    fn a_note_that_goes_to_another_project_leaves_the_copy_in_the_first() {
        let (from, to) = (temp_project("goes-from"), temp_project("goes-to"));
        let conn = conn();
        crate::items::upsert_item(&conn, &input("b", "Mine", &from)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        let text = fs::read_to_string(&path).unwrap().replacen("---\n", "---\n# mine\n", 1);
        fs::write(&path, &text).unwrap();
        sync_project(&conn, &from.to_string_lossy()).unwrap();
        crate::items::upsert_item(&conn, &input("b", "Mine", &to)).unwrap();
        assert!(!path.exists() && file_of(&conn, "b").unwrap().starts_with(&to));
        assert_eq!(conflict_texts(&notes_root(&from.to_string_lossy())), [text]);
        assert_eq!(conflict_texts(&notes_root(&to.to_string_lossy())), [""; 0]);
    }

    #[test]
    fn keys_of_the_persons_own_do_not_go_with_the_file() {
        for deleted in [true, false] {
            let project = temp_project("own-keys-go");
            let p = project.to_string_lossy().to_string();
            let (conn, trash) = (conn(), project.join("trash"));
            fs::create_dir(&trash).unwrap();
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            let text = at_the_end(&path, "mine: 1");
            sync_project(&conn, &p).unwrap();
            let item = get_item(&conn, "b").unwrap().unwrap();
            // A rewrite keeps the key, so it needs no copy.
            assert!(!holds_more(&path, &item));
            if deleted {
                crate::notes::delete_shown_note(&conn, "b", item.note.updated_at).unwrap();
                assert_eq!(fs::read_to_string(trash.join(path.file_name().unwrap())).unwrap(), text);
            } else {
                let mut away = input("b", "Mine", &project);
                away.project_path = Some(None);
                crate::items::upsert_item(&conn, &away).unwrap();
                assert_eq!(conflict_texts(&notes_root(&p)), [text]);
            }
            assert!(!path.exists());
        }
    }

    #[test]
    fn a_file_that_changes_at_that_moment_is_not_lost() {
        const THEIRS: &str = "---\nid: b\ntitle: Theirs\nkind: ticket\n---\n\nWritten by another program\n";
        let start = |label: &str| {
            let project = temp_project(label);
            let conn = conn();
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            (project.to_string_lossy().to_string(), conn, path, project)
        };
        let title = |conn: &Connection| get_item(conn, "b").unwrap().unwrap().note.title;

        // While it is read: the text from before is not taken for the new file, and the next sync reads that.
        let (p, conn_, path, _) = start("moment-read");
        at_the_end(&path, "mine: 1");
        someone_writes("read", THEIRS);
        let report = sync_project(&conn_, &p).unwrap();
        assert!(!report.changed() && report.errors.is_empty(), "{report:?}");
        sync_project(&conn_, &p).unwrap();
        assert_eq!(title(&conn_), "Theirs");

        // Between the check and the write of a save: the save waits, and the next sync makes a copy first.
        let (p, conn_, path, project) = start("moment-write");
        let mut save = input("b", "Mine", &project);
        save.body = "Next".into();
        someone_writes("write", THEIRS);
        crate::items::upsert_item(&conn_, &save).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), THEIRS);
        assert!(!unsaved_projects(&conn_).unwrap().is_empty());
        sync_project(&conn_, &p).unwrap();
        assert!(fs::read_to_string(&path).unwrap().contains("Next"));
        assert_eq!(conflict_texts(&notes_root(&p)), [THEIRS]);

        // Right after the write: the signature is not theirs.
        let (p, conn_, path, project) = start("moment-written");
        let mut save = input("b", "Mine", &project);
        save.body = "Next".into();
        someone_writes("written", THEIRS);
        crate::items::upsert_item(&conn_, &save).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), THEIRS);
        sync_project(&conn_, &p).unwrap();
        assert_eq!(title(&conn_), "Theirs");

        // A new name that someone takes first.
        let (p, conn_, path, project) = start("moment-name");
        someone_writes("write", "Someone's own text\n");
        crate::items::upsert_item(&conn_, &input("b", "Other", &project)).unwrap();
        assert_eq!(fs::read_to_string(notes_root(&p).join("other.md")).unwrap(), "Someone's own text\n");
        assert!(path.is_file());

        // Before it is removed, by Delete and by a note that leaves the project.
        let (_, conn_, path, project) = start("moment-delete");
        fs::create_dir(project.join("trash")).unwrap();
        let shown = get_item(&conn_, "b").unwrap().unwrap().note.updated_at;
        someone_writes("remove", THEIRS);
        crate::notes::delete_shown_note(&conn_, "b", shown).unwrap();
        assert_eq!(fs::read_to_string(project.join("trash").join(path.file_name().unwrap())).unwrap(), THEIRS);
        let (_, conn_, path, project) = start("moment-leaves");
        let mut away = input("b", "Mine", &project);
        away.project_path = Some(None);
        someone_writes("remove", THEIRS);
        crate::items::upsert_item(&conn_, &away).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), THEIRS);
    }

    #[test]
    fn the_poll_comes_back_to_a_change_during_a_sync() {
        let project = temp_project("settled");
        let root = notes_root(&project.to_string_lossy());
        fs::create_dir_all(&root).unwrap();
        let tick = |entry: &mut _| settled(entry, fingerprint(&root).unwrap());
        let mut entry = (None, None);
        assert!(tick(&mut entry));
        // The sync runs now, and a file arrives that it does not see.
        fs::write(root.join("a.md"), "a").unwrap();
        assert_eq!([(); 4].map(|()| tick(&mut entry)), [false, true, false, false]);
        // A burst of edits is one sync.
        let mut burst = Vec::new();
        for text in ["ab", "abc", "abcd"] {
            fs::write(root.join("a.md"), text).unwrap();
            burst.push(tick(&mut entry));
        }
        assert_eq!((burst, tick(&mut entry), tick(&mut entry)), (vec![false; 3], true, false));
    }

    #[cfg(unix)]
    #[test]
    fn an_id_that_could_not_be_written_is_tried_again() {
        use std::os::unix::fs::PermissionsExt;
        let project = temp_project("id-again");
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
        let path = file_of(&conn, "b").unwrap();
        let text = "---\ntitle: Theirs\nkind: ticket\n---\n\nNo id\n";
        fs::write(&path, text).unwrap();
        set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(60));
        // The note is read in and copied, the write after it fails.
        fs::create_dir(root.join(CONFLICTS_DIR)).unwrap();
        let rights = |mode| fs::set_permissions(&root, fs::Permissions::from_mode(mode)).unwrap();
        rights(0o555);
        let report = sync_project(&conn, &p).unwrap();
        rights(0o755);
        assert!(!report.errors.is_empty());
        assert_eq!(get_item(&conn, "b").unwrap().unwrap().note.title, "Theirs");
        assert!(!unsaved_projects(&conn).unwrap().is_empty());
        assert!(sync_project(&conn, &p).unwrap().errors.is_empty());
        assert!(fs::read_to_string(file_of(&conn, "b").unwrap()).unwrap().contains("id: b"));
        assert!(unsaved_projects(&conn).unwrap().is_empty());
        assert!(conflict_texts(&root).contains(&text.to_string()));
    }

    #[test]
    fn a_file_that_the_app_wrote_is_not_copied() {
        let project = temp_project("own-files");
        let p = project.to_string_lossy().to_string();
        let (conn, root) = (conn(), notes_root(&p));
        let long = "word ".repeat(150);
        for (n, kind) in ["note", "ticket", "todo", "note"].into_iter().enumerate() {
            let mut item = input(&format!("i{n}"), "A: \"title\" # with, [marks] - 'and' é", &project);
            item.kind = Some(kind.into());
            item.tags = vec!["a b".into(), "#c".into(), "5".into(), "true".into()];
            item.body = ["", "\n\nText\n---\nmore\n\n", "# Title\r\nText", "no newline"][n].into();
            if n < 3 {
                item.status = Some(Some("in-progress".into()));
                item.priority = Some(Some("high".into()));
                item.assignee = Some(Some("me: or \"you\"".into()));
                item.due_at = Some(Some(1_790_000_000_123));
                item.remind_at = Some(Some(1_790_000_000_000));
                item.done = Some(true);
                item.order = Some(1.25);
                item.checklist = Some(vec![
                    ChecklistEntry { id: format!("c{}", true), text: long.trim().into(), done: true },
                    ChecklistEntry { id: format!("c{}", false), text: "- a: b # c".into(), done: false },
                ]);
            }
            crate::items::upsert_item(&conn, &item).unwrap();
            let path = file_of(&conn, &format!("i{n}")).unwrap();
            let more = |path: &Path| holds_more(path, &get_item(&conn, &format!("i{n}")).unwrap().unwrap());
            assert!(!more(&path), "{}", fs::read_to_string(&path).unwrap());
            // Other line ends are not another text.
            let text = fs::read_to_string(&path).unwrap();
            for other in [text.replace("\r\n", "\n").replace('\n', "\r\n"), text.trim_end().to_string(), format!("{text}\n")] {
                fs::write(&path, other).unwrap();
                assert!(!more(&path), "{n}");
            }
            fs::write(&path, text).unwrap();
            sync_project(&conn, &p).unwrap();
            item.body = "Next".into();
            crate::items::upsert_item(&conn, &item).unwrap();
        }
        assert_eq!(conflict_texts(&root), [""; 0]);
    }

    #[test]
    fn copies_of_one_name_in_one_moment_do_not_replace_each_other() {
        let project = notes_root(&temp_project("copies").to_string_lossy());
        let path = project.join(format!("{}.md", "n".repeat(240)));
        std::thread::scope(|scope| {
            for n in 0..200 {
                let (project, path) = (&project, &path);
                scope.spawn(move || keep_copy(project, path, "", n.to_string().as_bytes()).unwrap());
            }
        });
        let mut texts = conflict_texts(&project);
        texts.sort_by_key(|text| text.parse::<u32>().unwrap());
        assert_eq!(texts, (0..200).map(|n| n.to_string()).collect::<Vec<_>>());
    }

    #[test]
    fn a_note_that_leaves_its_project_leaves_an_edit_that_was_not_read_in() {
        for blocked in [false, true] {
            let project = temp_project("leaves");
            let conn = conn();
            let root = notes_root(&project.to_string_lossy());
            crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap();
            let path = file_of(&conn, "b").unwrap();
            fs::write(&path, "Edited outside\n").unwrap();
            if blocked {
                block_copies(&root);
            }
            let mut away = input("b", "Mine", &project);
            away.project_path = Some(None);
            crate::items::upsert_item(&conn, &away).unwrap();
            assert_eq!(path.exists(), blocked);
            assert_eq!(conflict_texts(&root), if blocked { vec![] } else { vec!["Edited outside\n".to_string()] });
        }
    }

    #[test]
    fn delete_takes_only_the_version_that_was_shown() {
        use crate::notes::{delete_shown_note, NOTE_CHANGED};
        let project = temp_project("delete");
        let p = project.to_string_lossy().to_string();
        let conn = conn();
        let shown = crate::items::upsert_item(&conn, &input("b", "Mine", &project)).unwrap().note.updated_at;
        let path = file_of(&conn, "b").unwrap();
        // Another window or an agent saves, also when the clock did not move on.
        conn.execute("UPDATE notes SET updated_at = updated_at + 90000", []).unwrap();
        let shown_later = shown + 90000;
        assert_eq!(delete_shown_note(&conn, "b", shown).unwrap_err(), NOTE_CHANGED);
        let mut edit = input("b", "Mine", &project);
        edit.status = Some(Some("done".into()));
        assert!(crate::items::upsert_item(&conn, &edit).unwrap().note.updated_at > shown_later);
        assert_eq!(delete_shown_note(&conn, "b", shown_later).unwrap_err(), NOTE_CHANGED);
        // An edit of the file that was not read in yet is shown first.
        let shown = get_item(&conn, "b").unwrap().unwrap().note.updated_at;
        fs::write(&path, "---\nid: b\ntitle: Theirs\nkind: ticket\n---\nTheir text\n").unwrap();
        set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(600));
        assert_eq!(delete_shown_note(&conn, "b", shown).unwrap_err(), NOTE_CHANGED);
        let now = get_item(&conn, "b").unwrap().unwrap().note;
        assert_eq!(now.title, "Theirs");
        // One that cannot be read in stays.
        fs::write(&path, "Edited again\n").unwrap();
        set_mtime(&path, std::time::SystemTime::now() + Duration::from_secs(900));
        block_copies(&notes_root(&p));
        let error = delete_shown_note(&conn, "b", now.updated_at).unwrap_err();
        assert!(error.contains("could not be read in"), "{error}");
        fs::remove_file(notes_root(&p).join(CONFLICTS_DIR)).unwrap();
        sync_project(&conn, &p).unwrap();
        let now = get_item(&conn, "b").unwrap().unwrap().note.updated_at;
        delete_shown_note(&conn, "b", now).unwrap();
        assert!(!path.exists());
        assert!(get_item(&conn, "b").unwrap().is_none());
        delete_shown_note(&conn, "b", now).unwrap();
    }
}
