//! Notes v2: one item model (`note | todo | ticket`) stored in the existing
//! `notes` table, plus nested item folders. Item columns are added in place by
//! `ensure_items_schema`, called from `notes::ensure_notes_table`, so every
//! existing note becomes `kind = "note"` with defaults and nothing is lost.
//! The `notes_*` commands keep working on the same rows.

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};

use crate::notes::{upsert_content, Note, NoteUpsert};
use crate::session_store::{now_millis, validate_id, SessionStore};

const BODY_MAX: usize = 1_000_000;
const CHECKLIST_MAX: usize = 500;
const CHECKLIST_TEXT_MAX: usize = 1_000;
const FIELD_MAX: usize = 128;
const PATH_MAX: usize = 4096;
const FOLDER_NAME_MAX: usize = 100;
const KINDS: [&str; 3] = ["note", "todo", "ticket"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistEntry {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(flatten)]
    pub note: Note,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    pub checklist: Vec<ChecklistEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    /// `"me"` or an Ante agent id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remind_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reminded_at: Option<i64>,
    pub done: bool,
    pub order: f64,
}

/// A save of an item. Note fields work exactly as `NoteUpsert`. Item fields
/// are a patch: absent keeps the current value, `null` clears it, a value sets
/// it, so older callers that only know about notes never disturb them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemUpsert {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub source_cwd: Option<String>,
    #[serde(default)]
    pub finalize_slug: bool,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default, deserialize_with = "patch")]
    pub folder_id: Option<Option<String>>,
    #[serde(default)]
    pub checklist: Option<Vec<ChecklistEntry>>,
    #[serde(default, deserialize_with = "patch")]
    pub status: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub priority: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub assignee: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub project_path: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub linked_session_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub due_at: Option<Option<i64>>,
    #[serde(default, deserialize_with = "patch")]
    pub remind_at: Option<Option<i64>>,
    #[serde(default)]
    pub done: Option<bool>,
    #[serde(default)]
    pub order: Option<f64>,
}

fn patch<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn merged<T: Clone>(change: &Option<Option<T>>, current: Option<T>) -> Option<T> {
    match change {
        Some(value) => value.clone(),
        None => current,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemFolder {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    pub order: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemFolderSave {
    pub id: String,
    /// Of a folder that exists, whatever is left out here stays as it is.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "patch")]
    pub parent_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch")]
    pub project_path: Option<Option<String>>,
    /// A change of a folder that was there: one that was deleted meanwhile does not come back.
    #[serde(default)]
    pub existing: bool,
    #[serde(default)]
    pub order: Option<f64>,
}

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

/// Idempotent. Existing rows get `item_kind = 'note'` and empty item fields.
pub fn ensure_items_schema(conn: &Connection) -> rusqlite::Result<()> {
    add_column(conn, "item_kind", "TEXT NOT NULL DEFAULT 'note'")?;
    add_column(conn, "folder_id", "TEXT")?;
    add_column(conn, "checklist_json", "TEXT NOT NULL DEFAULT '[]'")?;
    add_column(conn, "status", "TEXT")?;
    add_column(conn, "priority", "TEXT")?;
    add_column(conn, "assignee", "TEXT")?;
    add_column(conn, "project_path", "TEXT")?;
    add_column(conn, "linked_session_id", "TEXT")?;
    add_column(conn, "due_at", "INTEGER")?;
    add_column(conn, "remind_at", "INTEGER")?;
    add_column(conn, "reminded_at", "INTEGER")?;
    add_column(conn, "done", "INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "sort_order", "REAL NOT NULL DEFAULT 0")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS item_folders (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           parent_id TEXT,
           project_path TEXT,
           sort_order REAL NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS notes_folder_idx ON notes (folder_id);
         CREATE INDEX IF NOT EXISTS notes_remind_idx ON notes (remind_at)
           WHERE remind_at IS NOT NULL;",
    )?;
    crate::item_files::ensure_schema(conn)?;
    Ok(())
}

const ITEM_COLUMNS: &str = "id, slug, title, body, source_session_id, source_cwd, tags_json,
    created_at, updated_at, slug_pending, item_kind, folder_id, checklist_json, status,
    priority, assignee, project_path, linked_session_id, due_at, remind_at, reminded_at,
    done, sort_order";

fn read_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<Item> {
    let tags_json: String = row.get(6)?;
    let checklist_json: String = row.get(12)?;
    Ok(Item {
        note: Note {
            id: row.get(0)?,
            slug: row.get(1)?,
            title: row.get(2)?,
            body: row.get(3)?,
            tags: serde_json::from_str(&tags_json).unwrap_or_default(),
            source_session_id: row.get(4)?,
            source_cwd: row.get(5)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            slug_pending: row.get(9)?,
        },
        kind: row.get(10)?,
        folder_id: row.get(11)?,
        checklist: serde_json::from_str(&checklist_json).unwrap_or_default(),
        status: row.get(13)?,
        priority: row.get(14)?,
        assignee: row.get(15)?,
        project_path: row.get(16)?,
        linked_session_id: row.get(17)?,
        due_at: row.get(18)?,
        remind_at: row.get(19)?,
        reminded_at: row.get(20)?,
        done: row.get::<_, i64>(21)? != 0,
        order: row.get(22)?,
    })
}

pub(crate) fn list_items(conn: &Connection) -> rusqlite::Result<Vec<Item>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {ITEM_COLUMNS} FROM notes WHERE content_kind = 'note'
         ORDER BY updated_at DESC, id ASC"
    ))?;
    let rows = stmt.query_map([], read_item)?;
    rows.collect()
}

pub(crate) fn get_item(conn: &Connection, id: &str) -> rusqlite::Result<Option<Item>> {
    conn.query_row(
        &format!("SELECT {ITEM_COLUMNS} FROM notes WHERE id = ?1 AND content_kind = 'note'"),
        params![id],
        read_item,
    )
    .optional()
}

/// Unreminded items whose `remindAt` has passed, oldest first. Done to-dos
/// and tickets in a done state are the caller's concern; only `done` is
/// filtered here.
pub(crate) fn due_items(conn: &Connection, now: i64) -> rusqlite::Result<Vec<Item>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {ITEM_COLUMNS} FROM notes
         WHERE content_kind = 'note' AND remind_at IS NOT NULL
           AND remind_at <= ?1 AND reminded_at IS NULL AND done = 0
         ORDER BY remind_at ASC, id ASC"
    ))?;
    let rows = stmt.query_map(params![now], read_item)?;
    rows.collect()
}

fn clean(value: &Option<String>, max: usize, name: &str) -> Result<Option<String>, String> {
    match value.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(v) if v.chars().count() > max => Err(format!("{name} is too long")),
        Some(v) => Ok(Some(v.to_string())),
    }
}

fn clean_checklist(entries: &[ChecklistEntry]) -> Result<Vec<ChecklistEntry>, String> {
    if entries.len() > CHECKLIST_MAX {
        return Err(format!(
            "A checklist can hold at most {CHECKLIST_MAX} entries"
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        // Cut, then trimmed again: read back from its file it is trimmed, and must be the same.
        let text: String = entry.text.trim().chars().take(CHECKLIST_TEXT_MAX).collect();
        let text = text.trim_end().to_string();
        if text.is_empty() {
            continue;
        }
        let mut id = entry.id.trim().to_string();
        if id.is_empty() || id.len() > FIELD_MAX || !seen.insert(id.clone()) {
            id = format!("c{}", out.len() + 1);
            while !seen.insert(id.clone()) {
                id.push('x');
            }
        }
        out.push(ChecklistEntry {
            id,
            text,
            done: entry.done,
        });
    }
    Ok(out)
}

/// The texts as a save keeps them: trimmed and cut. Also tells what of a note's file is not kept, see `holds_more` in
/// item_files.rs. A blank title stays blank here, since its slug then waits for a real one.
pub(crate) fn clean_input(input: &ItemUpsert) -> Result<ItemUpsert, String> {
    let field = |value: &Option<Option<String>>, name: &str| {
        value.as_ref().map(|value| clean(value, FIELD_MAX, name)).transpose()
    };
    let title = if input.title.trim().is_empty() { String::new() } else { crate::notes::normalize_title(&input.title) };
    Ok(ItemUpsert {
        title,
        tags: crate::notes::normalize_tags(&input.tags),
        status: field(&input.status, "status")?,
        priority: field(&input.priority, "priority")?,
        assignee: field(&input.assignee, "assignee")?,
        linked_session_id: field(&input.linked_session_id, "linkedSessionId")?,
        checklist: input.checklist.as_deref().map(clean_checklist).transpose()?,
        // Plain notes have no done state.
        done: input.done.map(|done| done && input.kind.as_deref() != Some("note")),
        ..input.clone()
    })
}

fn folder_exists(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM item_folders WHERE id = ?1",
            params![id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Saves an item and, for project items, writes its Markdown file (E-5).
pub(crate) fn upsert_item(conn: &Connection, input: &ItemUpsert) -> Result<Item, String> {
    let saved = upsert_item_inner(conn, input)?;
    crate::item_files::after_item_saved(conn, &saved, input.finalize_slug);
    Ok(saved)
}

/// What the changed texts of an item were when the change began. A text that is not named here was not changed.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemBase {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub checklist: Option<Vec<ChecklistEntry>>,
}

/// The item as it is now. With `conflicts`, nothing was saved: someone else changed these texts since.
#[derive(Debug, Clone, Serialize)]
pub struct SavedItem {
    #[serde(flatten)]
    pub item: Item,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<&'static str>,
}

/// Compared in `notes.ts`.
pub(crate) const ITEM_DELETED: &str = "This note was deleted.";

/// A save by a window or an agent. It never replaces a text that is not the one the change began from, and an
/// existing item keeps every text that `base` does not name. Without `base` only a new item gets its texts.
pub(crate) fn save_item(
    conn: &Connection,
    input: &ItemUpsert,
    base: Option<&ItemBase>,
) -> Result<SavedItem, String> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let Some(now) = get_item(&tx, &input.id).map_err(|e| e.to_string())? else {
        if base.is_some() {
            return Err(ITEM_DELETED.into());
        }
        let item = upsert_item_inner(&tx, input)?;
        tx.commit().map_err(|e| e.to_string())?;
        crate::item_files::after_item_saved(conn, &item, input.finalize_slug);
        return Ok(SavedItem { item, conflicts: vec![] });
    };
    let none = ItemBase::default();
    let base = base.unwrap_or(&none);
    let mut input = input.clone();
    let mut conflicts = Vec::new();
    let lines = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    match &base.title {
        Some(from) if *from != now.note.title && input.title.trim() != now.note.title => conflicts.push("title"),
        Some(_) => {}
        None => {
            // The slug comes from the title this window finished, not from another one.
            input.finalize_slug &= input.title.trim() == now.note.title;
            input.title = now.note.title.clone();
        }
    }
    match &base.body {
        Some(from) if lines(from) != now.note.body && lines(&input.body) != now.note.body => conflicts.push("body"),
        Some(_) => {}
        None => input.body = now.note.body.clone(),
    }
    match &base.tags {
        Some(from) if *from != now.note.tags && input.tags != now.note.tags => conflicts.push("tags"),
        Some(_) => {}
        None => input.tags = now.note.tags.clone(),
    }
    if let Some(list) = &input.checklist {
        if base.checklist.as_ref() != Some(&now.checklist) && *list != now.checklist {
            conflicts.push("checklist");
        }
    }
    if !conflicts.is_empty() {
        return Ok(SavedItem { item: now, conflicts });
    }
    let item = upsert_item_inner(&tx, &input)?;
    tx.commit().map_err(|e| e.to_string())?;
    crate::item_files::after_item_saved(conn, &item, input.finalize_slug);
    Ok(SavedItem { item, conflicts })
}

/// The row save without the file hook (used by the file importer).
pub(crate) fn upsert_item_inner(conn: &Connection, input: &ItemUpsert) -> Result<Item, String> {
    let input = &clean_input(input)?;
    if input.body.len() > BODY_MAX {
        return Err("Content is too large".into());
    }
    let before = get_item(conn, &input.id).map_err(|e| e.to_string())?;
    let kind = input
        .kind
        .clone()
        .or_else(|| before.as_ref().map(|b| b.kind.clone()))
        .unwrap_or_else(|| "note".to_string());
    if !KINDS.contains(&kind.as_str()) {
        return Err("kind must be note, todo or ticket".into());
    }
    let folder_id = clean(
        &merged(
            &input.folder_id,
            before.as_ref().and_then(|b| b.folder_id.clone()),
        ),
        FIELD_MAX,
        "folderId",
    )?;
    if let Some(folder) = folder_id.as_deref() {
        if !folder_exists(conn, folder).map_err(|e| e.to_string())? {
            return Err("Folder was not found".into());
        }
    }
    let status = merged(&input.status, before.as_ref().and_then(|b| b.status.clone()));
    let priority = merged(&input.priority, before.as_ref().and_then(|b| b.priority.clone()));
    let assignee = merged(&input.assignee, before.as_ref().and_then(|b| b.assignee.clone()));
    // Moving a note's project through the older `sourceCwd` field moves the
    // item's project with it, so the two never disagree.
    let project_change = match (&input.project_path, &input.source_cwd, &before) {
        (None, Some(cwd), Some(b)) if b.project_path.is_some() && !cwd.trim().is_empty() => {
            Some(Some(cwd.trim().to_string()))
        }
        (change, _, _) => change.clone(),
    };
    let project_path = clean(
        &merged(
            &project_change,
            before.as_ref().and_then(|b| b.project_path.clone()),
        ),
        PATH_MAX,
        "projectPath",
    )?
    .map(|p| crate::item_files::canonical_project(&p))
    .filter(|p| !p.is_empty());
    let linked_session_id = merged(&input.linked_session_id, before.as_ref().and_then(|b| b.linked_session_id.clone()));
    let due_at = merged(&input.due_at, before.as_ref().and_then(|b| b.due_at));
    let remind_at = merged(&input.remind_at, before.as_ref().and_then(|b| b.remind_at));
    let checklist = match (&input.checklist, &before) {
        (Some(list), _) => list.clone(),
        (None, Some(b)) => b.checklist.clone(),
        (None, None) => Vec::new(),
    };
    let checklist_json = serde_json::to_string(&checklist).map_err(|e| e.to_string())?;
    // Plain notes have no done state.
    let done = input
        .done
        .unwrap_or_else(|| before.as_ref().is_some_and(|b| b.done))
        && kind != "note";

    upsert_content(
        conn,
        &NoteUpsert {
            id: input.id.clone(),
            title: input.title.clone(),
            body: input.body.clone(),
            tags: input.tags.clone(),
            source_session_id: input.source_session_id.clone(),
            source_cwd: input.source_cwd.clone(),
            finalize_slug: input.finalize_slug,
        },
        "note",
        None,
    )
    .map_err(|e| e.to_string())?;

    // Clearing the project clears where the item was saved from too, or the
    // project would come straight back through `source_cwd`. A save that also
    // names a `sourceCwd` is moving the item, not clearing it.
    if matches!(input.project_path, Some(None)) && input.source_cwd.is_none() {
        conn.execute(
            "UPDATE notes SET source_cwd = NULL WHERE id = ?1",
            params![input.id],
        )
        .map_err(|e| e.to_string())?;
    }

    let order = match (input.order, &before) {
        (Some(order), _) => order,
        (None, Some(existing)) => existing.order,
        (None, None) => {
            let max: Option<f64> = conn
                .query_row(
                    "SELECT MAX(sort_order) FROM notes WHERE content_kind = 'note'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            max.unwrap_or(0.0) + 1.0
        }
    };
    // Moving the reminder re-arms it; saving anything else keeps it fired.
    let reminded_at = match &before {
        Some(existing) if existing.remind_at == remind_at => existing.reminded_at,
        _ => None,
    };
    let changed = match &before {
        None => true,
        Some(b) => {
            b.kind != kind
                || b.folder_id != folder_id
                || b.checklist != checklist
                || b.status != status
                || b.priority != priority
                || b.assignee != assignee
                || b.project_path != project_path
                || b.linked_session_id != linked_session_id
                || b.due_at != due_at
                || b.remind_at != remind_at
                || b.done != done
        }
    };
    let now = now_millis();
    conn.execute(
        "UPDATE notes SET item_kind = ?1, folder_id = ?2, checklist_json = ?3, status = ?4,
           priority = ?5, assignee = ?6, project_path = ?7, linked_session_id = ?8,
           due_at = ?9, remind_at = ?10, reminded_at = ?11, done = ?12, sort_order = ?13,
           updated_at = CASE WHEN ?15 THEN MAX(updated_at + 1, ?16) ELSE updated_at END
         WHERE id = ?14",
        params![
            kind,
            folder_id,
            checklist_json,
            status,
            priority,
            assignee,
            project_path,
            linked_session_id,
            due_at,
            remind_at,
            reminded_at,
            done,
            order,
            input.id,
            changed,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    get_item(conn, &input.id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Item was not found".into())
}

#[cfg(test)]
fn delete_item(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM notes WHERE id = ?1 AND content_kind = 'note'",
        params![id],
    )?;
    Ok(())
}

/// Stamps a reminder as fired only if it is still the reminder that was read
/// (`remind_at` unchanged and not yet fired), so a snooze made while the
/// notification was showing keeps its new reminder armed. Returns whether a
/// row was stamped.
pub(crate) fn mark_reminded(
    conn: &Connection,
    id: &str,
    at: i64,
    remind_at: i64,
) -> rusqlite::Result<bool> {
    let changed = conn.execute(
        "UPDATE notes SET reminded_at = ?2 WHERE id = ?1 AND content_kind = 'note' \
         AND remind_at = ?3 AND reminded_at IS NULL",
        params![id, at, remind_at],
    )?;
    Ok(changed > 0)
}

fn read_folder(row: &rusqlite::Row<'_>) -> rusqlite::Result<ItemFolder> {
    Ok(ItemFolder {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        project_path: row.get(3)?,
        order: row.get(4)?,
    })
}

pub(crate) fn list_folders(conn: &Connection) -> rusqlite::Result<Vec<ItemFolder>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, parent_id, project_path, sort_order FROM item_folders
         ORDER BY sort_order ASC, name COLLATE NOCASE ASC, id ASC",
    )?;
    let rows = stmt.query_map([], read_folder)?;
    rows.collect()
}

fn get_folder(conn: &Connection, id: &str) -> rusqlite::Result<Option<ItemFolder>> {
    conn.query_row(
        "SELECT id, name, parent_id, project_path, sort_order FROM item_folders WHERE id = ?1",
        params![id],
        read_folder,
    )
    .optional()
}

/// Saves a folder and lays out the project's directories to match (E-5).
pub(crate) fn save_folder(conn: &Connection, input: &ItemFolderSave) -> Result<ItemFolder, String> {
    let saved = save_folder_inner(conn, input)?;
    if let Some(project) = saved.project_path.as_deref() {
        if let Err(error) = crate::item_files::reconcile_project(conn, project) {
            eprintln!("item files: folder layout: {error}");
        }
    }
    Ok(saved)
}

pub(crate) fn save_folder_inner(
    conn: &Connection,
    input: &ItemFolderSave,
) -> Result<ItemFolder, String> {
    let existing = get_folder(conn, &input.id).map_err(|e| e.to_string())?;
    if input.existing && existing.is_none() {
        return Err("This folder was deleted.".into());
    }
    let name = input.name.as_deref().or(existing.as_ref().map(|f| f.name.as_str())).unwrap_or_default();
    let name: String = name.trim().chars().take(FOLDER_NAME_MAX).collect();
    if name.is_empty() {
        return Err("Folder name is required".into());
    }
    let parent_id = match &input.parent_id {
        Some(parent) => clean(parent, FIELD_MAX, "parentId")?,
        None => existing.as_ref().and_then(|f| f.parent_id.clone()),
    };
    let project_path = match &input.project_path {
        Some(project) => clean(project, PATH_MAX, "projectPath")?
            .map(|p| crate::item_files::canonical_project(&p))
            .filter(|p| !p.is_empty()),
        None => existing.as_ref().and_then(|f| f.project_path.clone()),
    };
    if let Some(parent) = parent_id.as_deref() {
        if parent == input.id {
            return Err("A folder cannot be its own parent".into());
        }
        // Walk up from the new parent; meeting this folder means a cycle.
        let mut cursor = Some(parent.to_string());
        let mut hops = 0;
        while let Some(current) = cursor {
            if current == input.id {
                return Err("A folder cannot move inside itself".into());
            }
            let Some(folder) = get_folder(conn, &current).map_err(|e| e.to_string())? else {
                if hops == 0 {
                    return Err("Parent folder was not found".into());
                }
                break;
            };
            cursor = folder.parent_id;
            hops += 1;
            if hops > 256 {
                return Err("Folders are nested too deeply".into());
            }
        }
    }
    let now = now_millis();
    let order = match (input.order, &existing) {
        (Some(order), _) => order,
        (None, Some(folder)) => folder.order,
        (None, None) => {
            let max: Option<f64> = conn
                .query_row("SELECT MAX(sort_order) FROM item_folders", [], |row| {
                    row.get(0)
                })
                .map_err(|e| e.to_string())?;
            max.unwrap_or(0.0) + 1.0
        }
    };
    if existing.is_some() {
        conn.execute(
            "UPDATE item_folders SET name = ?2, parent_id = ?3, project_path = ?4,
               sort_order = ?5, updated_at = ?6 WHERE id = ?1",
            params![input.id, name, parent_id, project_path, order, now],
        )
    } else {
        conn.execute(
            "INSERT INTO item_folders
               (id, name, parent_id, project_path, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![input.id, name, parent_id, project_path, order, now],
        )
    }
    .map_err(|e| e.to_string())?;
    get_folder(conn, &input.id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Folder was not found".into())
}

/// Deleting a folder moves its sub-folders and items to its parent (or the
/// root); no item is ever deleted with it.
pub(crate) fn delete_folder(conn: &Connection, id: &str) -> Result<(), String> {
    let project = get_folder(conn, id)
        .map_err(|e| e.to_string())?
        .and_then(|f| f.project_path);
    delete_folder_inner(conn, id)?;
    if let Some(project) = project {
        if let Err(error) = crate::item_files::reconcile_project(conn, &project) {
            eprintln!("item files: folder layout: {error}");
        }
    }
    Ok(())
}

fn delete_folder_inner(conn: &Connection, id: &str) -> Result<(), String> {
    let Some(folder) = get_folder(conn, id).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE item_folders SET parent_id = ?2 WHERE parent_id = ?1",
        params![id, folder.parent_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE notes SET folder_id = ?2 WHERE folder_id = ?1",
        params![id, folder.parent_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM item_folders WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn items_due(store: State<'_, SessionStore>, now: i64) -> Result<Vec<Item>, String> {
    let conn = store.lock_conn()?;
    due_items(&conn, now).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn items_mark_reminded(
    store: State<'_, SessionStore>,
    id: String,
    at: i64,
    remind_at: i64,
) -> Result<(), String> {
    validate_id(&id, "item")?;
    let conn = store.lock_conn()?;
    mark_reminded(&conn, &id, at, remind_at)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn item_folders_list(store: State<'_, SessionStore>) -> Result<Vec<ItemFolder>, String> {
    let conn = store.lock_conn()?;
    list_folders(&conn).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn item_folders_save(
    window: WebviewWindow,
    store: State<'_, SessionStore>,
    folder: ItemFolderSave,
) -> Result<ItemFolder, String> {
    validate_id(&folder.id, "folder")?;
    let saved = save_folder(&*store.lock_conn()?, &folder)?;
    crate::notes::tell_windows(&window);
    Ok(saved)
}

#[tauri::command(async)]
pub fn item_folders_delete(window: WebviewWindow, store: State<'_, SessionStore>, id: String) -> Result<(), String> {
    validate_id(&id, "folder")?;
    delete_folder(&*store.lock_conn()?, &id)?;
    crate::notes::tell_windows(&window);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, title: &str, kind: &str) -> ItemUpsert {
        ItemUpsert {
            id: id.into(),
            title: title.into(),
            body: String::new(),
            tags: Vec::new(),
            source_session_id: None,
            source_cwd: None,
            finalize_slug: true,
            kind: Some(kind.into()),
            folder_id: None,
            checklist: None,
            status: None,
            priority: None,
            assignee: None,
            project_path: None,
            linked_session_id: None,
            due_at: None,
            remind_at: None,
            done: None,
            order: None,
        }
    }

    fn folder(id: &str, name: &str, parent: Option<&str>) -> ItemFolderSave {
        ItemFolderSave {
            id: id.into(),
            name: Some(name.into()),
            parent_id: Some(parent.map(str::to_string)),
            project_path: None,
            existing: false,
            order: None,
        }
    }

    /// The notes table as the last release created it, with rows in it.
    fn legacy_database() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY,
               slug TEXT NOT NULL UNIQUE,
               title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '',
               tags_json TEXT NOT NULL DEFAULT '[]',
               source_session_id TEXT,
               source_cwd TEXT,
               slug_pending INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL,
               content_kind TEXT NOT NULL DEFAULT 'note',
               artifact_kind TEXT
             );
             INSERT INTO notes (id, slug, title, body, tags_json, source_session_id,
                                source_cwd, slug_pending, created_at, updated_at)
               VALUES ('n1', 'plan', 'Plan', 'Body one', '[\"work\"]', 's1', '/repo', 0, 10, 20);
             INSERT INTO notes (id, slug, title, body, created_at, updated_at, slug_pending)
               VALUES ('n2', 'untitled', 'Untitled', '', 30, 40, 1);
             INSERT INTO notes (id, slug, title, body, created_at, updated_at, content_kind,
                                artifact_kind)
               VALUES ('a1', 'report', 'Report', 'Doc', 50, 60, 'artifact', 'document');",
        )
        .unwrap();
        conn
    }

    #[test]
    fn migration_from_the_current_schema_keeps_every_row_as_a_note() {
        let conn = legacy_database();
        crate::notes::ensure_notes_table(&conn).unwrap();
        // Running it again (every launch) changes nothing.
        crate::notes::ensure_notes_table(&conn).unwrap();

        let items = list_items(&conn).unwrap();
        assert_eq!(items.len(), 2, "artifacts stay out of the item list");
        let plan = get_item(&conn, "n1").unwrap().unwrap();
        assert_eq!(plan.kind, "note");
        assert_eq!(plan.note.title, "Plan");
        assert_eq!(plan.note.body, "Body one");
        assert_eq!(plan.note.tags, vec!["work".to_string()]);
        assert_eq!(plan.note.source_session_id.as_deref(), Some("s1"));
        assert_eq!(plan.note.source_cwd.as_deref(), Some("/repo"));
        assert_eq!((plan.note.created_at, plan.note.updated_at), (10, 20));
        assert!(plan.folder_id.is_none() && plan.status.is_none());
        assert!(plan.checklist.is_empty() && !plan.done && plan.remind_at.is_none());
        let pending = get_item(&conn, "n2").unwrap().unwrap();
        assert!(pending.note.slug_pending);
        // Artifact rows were not reclassified.
        assert!(get_item(&conn, "a1").unwrap().is_none());
        let kind: String = conn
            .query_row("SELECT content_kind FROM notes WHERE id = 'a1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(kind, "artifact");
        // The notes commands still see the old rows.
        assert_eq!(crate::notes::notes_visible_count(&conn), 2);
    }

    #[test]
    fn migration_from_the_oldest_schema_works_too() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '', source_session_id TEXT, source_cwd TEXT,
               created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
             );
             INSERT INTO notes VALUES ('old', 'personal', 'Personal', 'Kept', NULL, NULL, 1, 2);",
        )
        .unwrap();
        crate::notes::ensure_notes_table(&conn).unwrap();
        let old = get_item(&conn, "old").unwrap().unwrap();
        assert_eq!(old.kind, "note");
        assert_eq!(old.note.body, "Kept");
        assert_eq!(old.order, 0.0);
    }

    #[test]
    fn migration_creates_folders_and_notes_edits_keep_item_fields() {
        let conn = legacy_database();
        crate::notes::ensure_notes_table(&conn).unwrap();
        assert!(list_folders(&conn).unwrap().is_empty());
        let mut ticket = item("n1", "Plan", "ticket");
        ticket.status = Some(Some("in-progress".into()));
        ticket.priority = Some(Some("high".into()));
        upsert_item(&conn, &ticket).unwrap();
        // An edit through the older notes path leaves the item fields alone.
        crate::notes::upsert_content(
            &conn,
            &NoteUpsert {
                id: "n1".into(),
                title: "Plan v2".into(),
                body: "Edited".into(),
                tags: vec![],
                source_session_id: None,
                source_cwd: None,
                finalize_slug: false,
            },
            "note",
            None,
        )
        .unwrap();
        let after = get_item(&conn, "n1").unwrap().unwrap();
        assert_eq!(after.note.title, "Plan v2");
        assert_eq!(after.kind, "ticket");
        assert_eq!(after.status.as_deref(), Some("in-progress"));
    }

    fn change(id: &str, value: serde_json::Value, base: serde_json::Value) -> (ItemUpsert, Option<ItemBase>) {
        let mut note = value;
        note["id"] = id.into();
        (serde_json::from_value(note).unwrap(), serde_json::from_value(base).unwrap())
    }

    #[test]
    fn a_save_never_replaces_a_text_it_did_not_begin_from() {
        use serde_json::json;
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut first = item("n", "Plan", "todo");
        first.body = "one".into();
        assert!(save_item(&conn, &first, None).unwrap().conflicts.is_empty());

        // Window A saves a new body. Window B, which still shows the old one, changes only the title.
        let (a, base) = change("n", json!({"body": "two"}), json!({"body": "one"}));
        assert_eq!(save_item(&conn, &a, base.as_ref()).unwrap().item.note.title, "Plan");
        let (b, base) = change("n", json!({"title": "Plan B", "body": "one"}), json!({"title": "Plan"}));
        let both = save_item(&conn, &b, base.as_ref()).unwrap();
        assert!(both.conflicts.is_empty());
        assert_eq!((both.item.note.title.as_str(), both.item.note.body.as_str()), ("Plan B", "two"));

        // Both changed the body: nothing is saved, not even what else was in the save.
        let (late, base) = change(
            "n",
            json!({"title": "Plan C", "body": "three", "done": true}),
            json!({"title": "Plan B", "body": "one"}),
        );
        let refused = save_item(&conn, &late, base.as_ref()).unwrap();
        assert_eq!(refused.conflicts, ["body"]);
        let now = get_item(&conn, "n").unwrap().unwrap();
        assert_eq!((now.note.title.as_str(), now.note.body.as_str(), now.done), ("Plan B", "two", false));
        // The same text from both sides is no conflict, nor is another way to end lines.
        let (same, base) = change("n", json!({"body": "two"}), json!({"body": "one"}));
        assert!(save_item(&conn, &same, base.as_ref()).unwrap().conflicts.is_empty());

        // A save that does not say what it changed changes no text, and one of item fields leaves them alone.
        let (blind, _) = change("n", json!({"title": "X", "body": "", "tags": ["x"], "done": true}), json!({}));
        let kept = save_item(&conn, &blind, None).unwrap().item;
        assert_eq!((kept.note.title.as_str(), kept.note.body.as_str(), kept.done), ("Plan B", "two", true));
        assert!(kept.note.tags.is_empty());
    }

    #[test]
    fn a_save_checks_tags_and_checklist_and_does_not_bring_a_deleted_note_back() {
        use serde_json::json;
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        save_item(&conn, &item("n", "List", "todo"), None).unwrap();
        let entry = |text: &str| json!([{"id": "a", "text": text, "done": false}]);
        let (a, base) = change("n", json!({"checklist": entry("milk"), "tags": ["a"]}), json!({"checklist": [], "tags": []}));
        assert!(save_item(&conn, &a, base.as_ref()).unwrap().conflicts.is_empty());
        let (b, base) = change("n", json!({"checklist": entry("tea"), "tags": ["b"]}), json!({"checklist": [], "tags": []}));
        assert_eq!(save_item(&conn, &b, base.as_ref()).unwrap().conflicts, ["tags", "checklist"]);
        let (blind, _) = change("n", json!({"checklist": []}), json!({}));
        assert_eq!(save_item(&conn, &blind, None).unwrap().conflicts, ["checklist"]);
        assert_eq!(get_item(&conn, "n").unwrap().unwrap().checklist[0].text, "milk");

        delete_item(&conn, "n").unwrap();
        let (late, base) = change("n", json!({"title": "Back"}), json!({"title": "List"}));
        assert_eq!(save_item(&conn, &late, base.as_ref()).unwrap_err(), ITEM_DELETED);
        assert!(get_item(&conn, "n").unwrap().is_none());
    }

    #[test]
    fn only_the_title_a_window_finished_becomes_the_slug() {
        use serde_json::json;
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        save_item(&conn, &item("n", "", "note"), None).unwrap();
        let (a, base) = change("n", json!({"title": "Trip"}), json!({"title": "Untitled"}));
        save_item(&conn, &a, base.as_ref()).unwrap();
        let (b, _) = change("n", json!({"title": "Untitled", "finalizeSlug": true}), json!({}));
        assert!(save_item(&conn, &b, None).unwrap().item.note.slug_pending);
        let (done, _) = change("n", json!({"title": "Trip", "finalizeSlug": true}), json!({}));
        assert_eq!(save_item(&conn, &done, None).unwrap().item.note.slug, "trip");
    }

    #[test]
    fn upsert_round_trips_every_field_and_validates() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        save_folder(&conn, &folder("f1", "Work", None)).unwrap();
        let mut input = item("t1", "Fix inbox", "ticket");
        input.body = "Details".into();
        input.tags = vec!["Bug".into()];
        input.folder_id = Some(Some("f1".into()));
        input.status = Some(Some("todo".into()));
        input.priority = Some(Some("urgent".into()));
        input.assignee = Some(Some("me".into()));
        input.project_path = Some(Some("/repo".into()));
        input.linked_session_id = Some(Some("s9".into()));
        input.due_at = Some(Some(5_000));
        input.remind_at = Some(Some(4_000));
        input.checklist = Some(vec![
            ChecklistEntry {
                id: "a".into(),
                text: " first ".into(),
                done: true,
            },
            ChecklistEntry {
                id: "a".into(),
                text: "second".into(),
                done: false,
            },
            ChecklistEntry {
                id: "z".into(),
                text: "   ".into(),
                done: false,
            },
        ]);
        let saved = upsert_item(&conn, &input).unwrap();
        assert_eq!(saved.kind, "ticket");
        assert_eq!(saved.folder_id.as_deref(), Some("f1"));
        assert_eq!(saved.checklist.len(), 2, "blank entries are dropped");
        assert_eq!(saved.checklist[0].text, "first");
        assert_ne!(saved.checklist[0].id, saved.checklist[1].id);
        assert_eq!(saved.note.tags, vec!["bug".to_string()]);
        assert_eq!(saved.assignee.as_deref(), Some("me"));
        assert_eq!(saved.linked_session_id.as_deref(), Some("s9"));
        assert_eq!((saved.due_at, saved.remind_at), (Some(5_000), Some(4_000)));
        assert_eq!(saved.order, 1.0);

        assert!(upsert_item(&conn, &item("bad", "x", "epic")).is_err());
        let mut orphan = item("o", "x", "note");
        orphan.folder_id = Some(Some("missing".into()));
        assert!(upsert_item(&conn, &orphan).is_err());
        let second = upsert_item(&conn, &item("t2", "Second", "todo")).unwrap();
        assert_eq!(second.order, 2.0, "new items append");
        // Resaving without an order keeps the position.
        assert_eq!(upsert_item(&conn, &input).unwrap().order, 1.0);
    }

    #[test]
    fn moving_the_source_project_moves_the_item_project() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut input = item("p1", "P", "ticket");
        input.source_cwd = Some("/a".into());
        input.project_path = Some(Some("/a".into()));
        upsert_item(&conn, &input).unwrap();
        let mut moved = item("p1", "P", "ticket");
        moved.kind = None;
        moved.source_cwd = Some("/b".into());
        let saved = upsert_item(&conn, &moved).unwrap();
        assert_eq!(saved.project_path.as_deref(), Some("/b"));
        assert_eq!(saved.note.source_cwd.as_deref(), Some("/b"));
        // A plain note without an item project is left alone.
        let mut plain = item("p2", "Q", "note");
        plain.source_cwd = Some("/a".into());
        upsert_item(&conn, &plain).unwrap();
        plain.source_cwd = Some("/b".into());
        assert!(upsert_item(&conn, &plain).unwrap().project_path.is_none());
    }

    #[test]
    fn clearing_the_project_also_clears_the_source_cwd() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut input = item("c1", "C", "ticket");
        input.source_cwd = Some("/a".into());
        input.project_path = Some(Some("/a".into()));
        upsert_item(&conn, &input).unwrap();
        let mut clear = item("c1", "C", "ticket");
        clear.kind = None;
        clear.project_path = Some(None);
        let saved = upsert_item(&conn, &clear).unwrap();
        assert!(saved.project_path.is_none());
        assert!(saved.note.source_cwd.is_none());
        // Leaving the project out keeps it.
        let mut keep = item("c2", "K", "ticket");
        keep.source_cwd = Some("/a".into());
        keep.project_path = Some(Some("/a".into()));
        upsert_item(&conn, &keep).unwrap();
        let mut again = item("c2", "K", "ticket");
        again.kind = None;
        let saved = upsert_item(&conn, &again).unwrap();
        assert_eq!(saved.note.source_cwd.as_deref(), Some("/a"));
    }

    #[test]
    fn reminders_are_due_once_and_rearm_when_moved() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut a = item("a", "A", "todo");
        a.remind_at = Some(Some(100));
        let mut b = item("b", "B", "todo");
        b.remind_at = Some(Some(900));
        let mut c = item("c", "C", "todo");
        c.remind_at = Some(Some(50));
        c.done = Some(true);
        for entry in [&a, &b, &c] {
            upsert_item(&conn, entry).unwrap();
        }
        let due: Vec<String> = due_items(&conn, 500)
            .unwrap()
            .into_iter()
            .map(|i| i.note.id)
            .collect();
        assert_eq!(due, vec!["a"], "future and done items are not due");
        // A stale remind_at (snoozed meanwhile) does not stamp.
        assert!(!mark_reminded(&conn, "a", 500, 999).unwrap());
        assert_eq!(due_items(&conn, 500).unwrap().len(), 1);
        assert!(mark_reminded(&conn, "a", 500, 100).unwrap());
        assert!(!mark_reminded(&conn, "a", 600, 100).unwrap(), "already fired");
        assert!(due_items(&conn, 500).unwrap().is_empty());
        // Saving something else does not re-fire it.
        a.title = "A2".into();
        let kept = upsert_item(&conn, &a).unwrap();
        assert_eq!(kept.reminded_at, Some(500));
        // Snoozing moves remindAt and re-arms it.
        a.remind_at = Some(Some(700));
        let snoozed = upsert_item(&conn, &a).unwrap();
        assert!(snoozed.reminded_at.is_none());
        assert_eq!(due_items(&conn, 1000).unwrap().len(), 2);
    }

    #[test]
    fn folders_nest_move_and_reject_cycles() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        save_folder(&conn, &folder("a", "A", None)).unwrap();
        save_folder(&conn, &folder("b", "B", Some("a"))).unwrap();
        save_folder(&conn, &folder("c", "C", Some("b"))).unwrap();
        assert!(save_folder(&conn, &folder("a", "A", Some("c"))).is_err());
        assert!(save_folder(&conn, &folder("a", "A", Some("a"))).is_err());
        assert!(save_folder(&conn, &folder("d", "D", Some("nope"))).is_err());
        assert!(save_folder(&conn, &folder("e", "  ", None)).is_err());
        // Rename and move c to the root.
        let change = |json: serde_json::Value| save_folder(&conn, &serde_json::from_value(json).unwrap());
        // Only what is named changes.
        conn.execute("UPDATE item_folders SET project_path = '/p' WHERE id = 'c'", []).unwrap();
        let renamed = change(serde_json::json!({ "id": "c", "name": "C1", "existing": true })).unwrap();
        assert_eq!((renamed.name.as_str(), renamed.parent_id.as_deref(), renamed.project_path.as_deref()), ("C1", Some("b"), Some("/p")));
        let moved = change(serde_json::json!({ "id": "c", "parentId": "a", "existing": true })).unwrap();
        assert_eq!((moved.name.as_str(), moved.parent_id.as_deref(), moved.project_path.as_deref()), ("C1", Some("a"), Some("/p")));
        let freed = change(serde_json::json!({ "id": "c", "projectPath": null, "parentId": "b", "existing": true })).unwrap();
        assert_eq!((freed.parent_id.as_deref(), freed.project_path), (Some("b"), None));
        // One that was deleted meanwhile does not come back.
        assert!(change(serde_json::json!({ "id": "gone", "name": "X", "existing": true })).unwrap_err().contains("deleted"));
        let moved = save_folder(&conn, &folder("c", "C2", None)).unwrap();
        assert_eq!(moved.name, "C2");
        assert!(moved.parent_id.is_none());
    }

    #[test]
    fn deleting_a_folder_moves_its_contents_to_the_parent() {
        let store = crate::session_store::SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        save_folder(&conn, &folder("a", "A", None)).unwrap();
        save_folder(&conn, &folder("b", "B", Some("a"))).unwrap();
        save_folder(&conn, &folder("c", "C", Some("b"))).unwrap();
        let mut in_b = item("i1", "In B", "note");
        in_b.folder_id = Some(Some("b".into()));
        upsert_item(&conn, &in_b).unwrap();
        let mut in_a = item("i2", "In A", "note");
        in_a.folder_id = Some(Some("a".into()));
        upsert_item(&conn, &in_a).unwrap();

        delete_folder(&conn, "b").unwrap();
        let folders = list_folders(&conn).unwrap();
        assert_eq!(folders.len(), 2);
        let c = folders.iter().find(|f| f.id == "c").unwrap();
        assert_eq!(c.parent_id.as_deref(), Some("a"));
        assert_eq!(
            get_item(&conn, "i1").unwrap().unwrap().folder_id.as_deref(),
            Some("a")
        );
        // Deleting a root folder sends items to the root; nothing is deleted.
        delete_folder(&conn, "a").unwrap();
        assert!(get_item(&conn, "i1").unwrap().unwrap().folder_id.is_none());
        assert!(get_item(&conn, "i2").unwrap().unwrap().folder_id.is_none());
        assert!(list_folders(&conn).unwrap()[0].parent_id.is_none());
        assert_eq!(list_items(&conn).unwrap().len(), 2);
        delete_item(&conn, "i1").unwrap();
        assert_eq!(list_items(&conn).unwrap().len(), 1);
    }
}
