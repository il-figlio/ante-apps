//! Which window last saved or deleted each chat. A window keeps copies of chats it has closed or not saved yet,
//! and may try to write one long after: it is refused when another window saved or deleted the chat since.
//!
//! Kept in memory: windows lose their old copies when the app quits. Only read and changed with the store locked,
//! and changed only after the write has succeeded. Writes of single fields, such as a title, do not count, and
//! neither do repairs of a transcript: they change no message, and are only made to the copy they were read from.

use std::collections::HashMap;

#[derive(Default)]
struct Chat {
    /// Whole saves and deletions in this run of the app. Stays when the chat is deleted.
    writes: i64,
    /// The window that made the last one.
    by: String,
    /// The folders it was moved out of, each with the folder it was moved to.
    moved: HashMap<String, String>,
}

#[derive(Default)]
pub struct Writers(HashMap<String, Chat>);

impl Writers {
    pub fn writes(&self, id: &str) -> i64 {
        self.0.get(id).map_or(0, |chat| chat.writes)
    }

    /// `known`: what `writes` was when the window last read, saved or deleted the chat. None: it never did. A window's
    /// own writes come in order and never refuse each other, also when it did not hear that one succeeded.
    pub fn check_save(&self, id: &str, window: &str, known: Option<i64>) -> Result<(), String> {
        match self.0.get(id) {
            Some(chat) if chat.writes > 0 && chat.by != window && known != Some(chat.writes) => Err(CHANGED_ELSEWHERE.into()),
            _ => Ok(()),
        }
    }

    /// The deletion of a discarded draft: only while nobody, not even the same window, has written the chat since.
    /// `own_before`: this window wrote nothing after the discard. A write of its own that is not in `known` is then
    /// one whose answer got lost, of the draft itself.
    pub fn check_unchanged(&self, id: &str, window: &str, known: i64, own_before: bool) -> Result<(), String> {
        match self.0.get(id) {
            Some(chat) if chat.writes != known && !(own_before && chat.by == window) => Err(CHANGED_ELSEWHERE.into()),
            None if known != 0 => Err(CHANGED_ELSEWHERE.into()),
            _ => Ok(()),
        }
    }

    pub fn wrote(&mut self, id: &str, window: &str) -> i64 {
        let chat = self.0.entry(id.to_owned()).or_default();
        chat.writes += 1;
        window.clone_into(&mut chat.by);
        chat.writes
    }

    /// Whoever writes it anew says where it belongs: a project renamed back would otherwise be followed the wrong way.
    pub fn deleted(&mut self, id: &str, window: &str) -> i64 {
        self.0.entry(id.to_owned()).or_default().moved.clear();
        self.wrote(id, window)
    }

    pub fn moved(&mut self, id: &str, from: &str, to: &str) {
        let moved = &mut self.0.entry(id.to_owned()).or_default().moved;
        // Moved back: the new folder is the right one again. No chain can then lead in a circle.
        moved.remove(to);
        moved.insert(from.to_owned(), to.to_owned());
    }

    /// The folder a copy belongs to that may still name one the chat was moved out of.
    pub fn folder(&self, id: &str, cwd: String) -> String {
        let Some(chat) = self.0.get(id) else { return cwd };
        let mut cwd = cwd;
        while let Some(to) = chat.moved.get(&cwd) {
            cwd.clone_from(to);
        }
        cwd
    }
}

/// `sessionStore.ts` knows a refusal by the words "in another window".
const CHANGED_ELSEWHERE: &str = "this chat was changed or deleted in another window";
