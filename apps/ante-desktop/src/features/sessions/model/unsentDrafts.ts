import { keptDraftsUnder, writtenForms } from "../../../shared/lib/keptDraft";
import { composerContents } from "./draftCache";

/** Chats that were closed without ever having been saved. Nobody can open what was typed there. */
const gone = new Set<string>();

export function chatIsGone(sessionId: string): void {
  gone.add(sessionId);
}

/** What was typed or attached in each chat at the last look, with a number that changes when that does. */
const seen = new Map<string, { content: string; version: number }>();
let versions = 0;

/** Side questions (`/btw`) that were typed and not sent, by chat. */
const SIDE_QUESTIONS = "btw-texts:";

/** Changed texts of waiting messages, whose pane was closed over them: by chat and message. */
const QUEUE_EDITS = "queue-edit:";

/** What was typed or attached and not sent, by chat. */
function unsentByChat(): Map<string, string> {
  const contents = composerContents();
  for (const [key, texts] of keptDraftsUnder<Record<string, string>>(SIDE_QUESTIONS)) {
    const written = Object.entries(texts).filter(([, text]) => text.trim());
    const id = key.slice(SIDE_QUESTIONS.length);
    if (written.length) contents.set(id, `${contents.get(id) ?? ""}\n${JSON.stringify(written)}`);
  }
  for (const [key, text] of keptDraftsUnder<string>(QUEUE_EDITS)) {
    const id = key.slice(QUEUE_EDITS.length, key.lastIndexOf(":"));
    if (text.trim()) contents.set(id, `${contents.get(id) ?? ""}\n${key} ${text}`);
  }
  return contents;
}

/** Those of the chats that hold something not sent. */
export function chatsWithUnsent(ids: Iterable<string>): Set<string> {
  const contents = unsentByChat();
  return new Set([...ids].filter((id) => contents.has(id)));
}

/**
 * Everything typed or attached in a chat of this window and never sent, one key for each chat, and every form with text
 * that was not saved, one for each. Also in chats whose pane
 * is closed. A key stays the same for as long as the content does, so a question about it need not be asked twice.
 * Spaces alone are nothing.
 */
export function unsentDrafts(open: ReadonlySet<string>, deleted: (sessionId: string) => boolean): Set<string> {
  const contents = unsentByChat();
  const keys = new Set<string>();
  for (const [id, content] of contents) {
    if (!open.has(id) && (gone.has(id) || deleted(id))) continue;
    let known = seen.get(id);
    if (known?.content !== content) seen.set(id, (known = { content, version: ++versions }));
    keys.add(`${id} ${known.version}`);
  }
  for (const [form, content] of writtenForms()) {
    const id = `form:${form}`;
    let known = seen.get(id);
    if (known?.content !== content) seen.set(id, (known = { content, version: ++versions }));
    keys.add(`${id} ${known.version}`);
  }
  return keys;
}
