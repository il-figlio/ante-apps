import { NoteConflict, NoteGone, type Note, type NoteBase, type NoteChange } from "../../notes/notes";

/**
 * What each session was last shown of a note. An agent writes whole texts, so it may only replace the one it has seen:
 * a person can have changed the note since, in an open window or before the agent looked.
 */
type Seen = Partial<Pick<Note, "title" | "body" | "tags" | "checklist">>;
const seen = new Map<string, Seen>();
const MAX_SEEN = 2_000;
const FIELDS = ["title", "body", "tags", "checklist"] as const;
const keyOf = (sourceId: string, id: string) => `${sourceId}:${id}`;

export function noteShown(sourceId: string, note: Note, fields: readonly (typeof FIELDS)[number][] = FIELDS): void {
  const key = keyOf(sourceId, note.id);
  const next: Record<string, unknown> = { ...seen.get(key) };
  for (const field of fields) next[field] = field === "checklist" ? (note.checklist ?? []) : note[field];
  seen.delete(key);
  seen.set(key, next as Seen);
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
}

const LOOK_AGAIN = "Read it again, put your change into the text it has now, and write that.";

/** What the change of this session began from. Throws when it would replace a text the session was never shown. */
export function noteBaseOf(sourceId: string, current: Note, change: NoteChange): NoteBase {
  const known = seen.get(keyOf(sourceId, current.id));
  const base: Record<string, unknown> = {};
  for (const field of FIELDS) {
    if (change[field] === undefined) continue;
    const now = field === "checklist" ? (current.checklist ?? []) : current[field];
    if (known?.[field] !== undefined) base[field] = known[field];
    else if (now.length === 0) base[field] = now;
    else throw new Error(`This session has not read the note's ${field} yet, and writing would replace it. ${LOOK_AGAIN}`);
  }
  return base;
}

/** The same in words an agent can act on. */
export function noteWriteError(error: unknown): unknown {
  if (error instanceof NoteConflict)
    return new Error(`The note's ${error.fields.join(" and ")} changed since this session read it, so nothing was written. ${LOOK_AGAIN}`);
  if (error instanceof NoteGone) return new Error("The note was deleted.");
  return error;
}
