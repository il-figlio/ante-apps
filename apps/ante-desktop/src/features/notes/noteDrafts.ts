import { registerPendingSave } from "../../shared/lib/pendingSaves";
import { followRange, type TextRange } from "../../shared/lib/textRange";
import {
  changeNote,
  createNote,
  NoteConflict,
  NoteGone,
  normalizeNoteTags,
  noteTitle,
  type ChecklistEntry,
  type ItemPatch,
  type Note,
  type NoteBase,
  type NoteChange,
} from "./notes";

/**
 * What a person changed in a note and what is not saved yet. It lives here and not in the editor, so there is one copy
 * of it: an editor that closes, opens again or is open twice shows this one. It goes when exactly that text was saved,
 * or when the person drops it.
 */
export type NoteField = "title" | "body" | "tags";
type Edit<T> = Readonly<{ value: T; /** What the change began from. */ from: T }>;
type Edits = Readonly<{ title?: Edit<string>; body?: Edit<string>; tags?: Edit<string[]> }>;

/** A checklist text that is being changed. */
export type EntryEdit = Readonly<{
  text: string;
  /** The entry it was typed over. */
  began: ChecklistEntry;
  /** The person left the field, so it can be saved. */
  done: boolean;
  /** The ID it gets when it cannot take the place of that entry, the same in every try. */
  beside: string;
}>;

export type NoteDraft = Readonly<{
  /** The newest version that is known here. */
  note: Note;
  edits: Edits;
  /** What is in the field for a new checklist entry. */
  typed: string;
  /** What is in the field for a new tag. */
  tag: string;
  /** Checklist entries that were added and are not saved. */
  added: readonly ChecklistEntry[];
  /** Changed checklist texts, by the ID of their entry. */
  entries: Readonly<Record<string, EntryEdit>>;
  /** Pictures that are being read, to be put in the text. */
  importing: number;
  /** Why a picture could not be added. */
  importFailure?: unknown;
  project?: string;
  /** Changed here and by someone else. They are not saved until the person chooses. */
  conflicts: readonly NoteField[];
  /** Deleted by someone else while it was edited here. */
  gone: boolean;
  /** Why the last save failed. */
  failure?: unknown;
}>;

type Entry = {
  draft: NoteDraft;
  open: number;
  /** The title field has the focus: what is typed stays as it is, with its blanks. */
  typingTitle: boolean;
  /** The title that was finished, for the slug of a new note. */
  finished?: string;
  timer?: ReturnType<typeof setTimeout>;
  /** What is being saved now. */
  sending?: NoteDraft;
  /** Where pictures go in the text once they are read. */
  places: Set<Place>;
};

type Place = { range: TextRange; done: Promise<void> };

const FIELDS: readonly NoteField[] = ["title", "body", "tags"];
const SAVE_DELAY_MS = 400;
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const savedListeners = new Set<(note: Note) => void>();
const queues = new Map<string, Promise<unknown>>();

export function subscribeNoteDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function onNoteSaved(listener: (note: Note) => void): () => void {
  savedListeners.add(listener);
  return () => void savedListeners.delete(listener);
}

const tell = () => {
  for (const listener of [...listeners]) listener();
};

const bodyOf = ({ edits, note }: NoteDraft) => edits.body?.value ?? note.body;

function put(entry: Entry, change: Partial<NoteDraft>): void {
  const before = bodyOf(entry.draft);
  entry.draft = { ...entry.draft, ...change };
  const after = bodyOf(entry.draft);
  if (before !== after) for (const place of entry.places) place.range = followRange(place.range, before, after);
  tell();
}

export const noteDraft = (id: string): NoteDraft | undefined => entries.get(id)?.draft;

const same = (left: string | readonly string[], right: string | readonly string[]) =>
  typeof left === "string" || typeof right === "string"
    ? left === right
    : left.length === right.length && left.every((tag, at) => tag === right[at]);

/** Each text of the person that is not saved, by what it is. */
const texts = ({ edits, project, typed, tag, added, entries }: NoteDraft): string[] => [
  ...FIELDS.flatMap((field) => (edits[field] ? [`${field} ${JSON.stringify(edits[field].value)}`] : [])),
  ...(project !== undefined ? [`project ${project}`] : []),
  ...(tag.trim() ? [`tag ${tag.trim()}`] : []),
  ...(typed.trim() ? [`entry ${typed.trim()}`] : []),
  ...added.map((entry) => `entry ${entry.text}`),
  ...Object.entries(entries).map(([id, edit]) => `entry ${id} ${edit.text}`),
];

const changed = (draft: NoteDraft) => texts(draft).length > 0;

function forget(id: string, entry: Entry): void {
  if (entry.open > 0 || entry.places.size > 0 || entry.draft.importFailure !== undefined || changed(entry.draft) || entries.get(id) !== entry) return;
  clearTimeout(entry.timer);
  entries.delete(id);
}

/** Notes with changes that are not saved, also when they are no longer in the list. */
const nameOf = (draft: NoteDraft) => `the note “${draft.edits.title?.value.trim() || draft.note.title}”`;

export const unsavedNotes = (): Note[] =>
  [...entries.values()].filter((entry) => changed(entry.draft)).map((entry) => entry.draft.note);

/** A version from the list or a save. A list that was asked for before a save may arrive after it. */
export function noteSeen(note: Note): void {
  const entry = entries.get(note.id);
  if (!entry || note === entry.draft.note || note.updatedAt < entry.draft.note.updatedAt) return;
  const { edits, conflicts } = entry.draft;
  put(entry, { note, gone: false, conflicts: conflicts.filter((field) => edits[field] && !same(edits[field].from, note[field])) });
  // An entry that is gone has no field any more where its new text could be finished.
  if (Object.values(entry.draft.entries).some((edit) => !edit.done && !hasEntry(note, edit.began.id))) saveSoon(note.id, entry);
}

/** An editor shows this note. The answer is called when it closes, and saves what is written. */
export function openNote(note: Note): () => void {
  const entry = entries.get(note.id) ?? {
    draft: { note, edits: {}, typed: "", tag: "", added: [], entries: {}, importing: 0, conflicts: [], gone: false },
    open: 0,
    typingTitle: false,
    places: new Set(),
  };
  entries.set(note.id, entry);
  entry.open += 1;
  noteSeen(note);
  // Not saved the last time it was open: try again.
  if (changed(entry.draft)) void saveNote(note.id);
  tell();
  return () => {
    entry.open -= 1;
    if (entry.open === 0) {
      entry.typingTitle = false;
      const { note, edits } = entry.draft;
      const body = edits.body?.value ?? note.body;
      if (note.slugPending) entry.finished = (edits.title?.value ?? note.title).trim() || noteTitle(body);
      finishFields(entry);
    }
    void saveNote(note.id).then(() => forget(note.id, entry));
  };
}

function saveSoon(id: string, entry: Entry): void {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void saveNote(id), SAVE_DELAY_MS);
}

export function editNote(id: string, change: Partial<Pick<Note, NoteField>>): void {
  const entry = entries.get(id);
  if (!entry) return;
  const { note, edits } = entry.draft;
  const next: Record<string, unknown> = { ...edits };
  for (const field of FIELDS) {
    if (change[field] !== undefined) next[field] = { value: change[field], from: edits[field]?.from ?? note[field] };
  }
  if (change.title !== undefined) entry.finished = undefined;
  put(entry, { edits: next as Edits });
  saveSoon(id, entry);
}

export function moveNote(id: string, project: string): Promise<void> {
  const entry = entries.get(id);
  if (entry) put(entry, { project });
  return saveNote(id);
}

export function typeNoteTitle(id: string): void {
  const entry = entries.get(id);
  if (entry) entry.typingTitle = true;
}

/** The title is done being typed. An empty one is taken from the text. */
export function finishNoteTitle(id: string): Promise<void> {
  const entry = entries.get(id);
  if (!entry) return Promise.resolve();
  entry.typingTitle = false;
  const { note, edits } = entry.draft;
  const shown = edits.title?.value ?? note.title;
  const title = shown.trim() || noteTitle(edits.body?.value ?? note.body);
  if (title !== shown) editNote(id, { title });
  if (note.slugPending) entry.finished = title;
  return saveNote(id);
}

const hasEntry = (note: Note, id: string) => !!note.checklist?.some((entry) => entry.id === id);

/** The field for a new checklist entry. */
export function typeEntry(id: string, typed: string): void {
  const entry = entries.get(id);
  if (entry) put(entry, { typed });
}

/** Types over a checklist text. */
export function editEntry(id: string, shown: ChecklistEntry, text: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  const { began, beside } = entry.draft.entries[shown.id] ?? { began: shown, beside: crypto.randomUUID() };
  put(entry, { entries: { ...entry.draft.entries, [shown.id]: { text, began, beside, done: false } } });
}

function finishTexts(entry: Entry, only: readonly string[]): void {
  const next = { ...entry.draft.entries };
  for (const id of only) {
    const edit = next[id];
    if (!edit) continue;
    // Changed back while the change is being saved: the first text has to be saved after it.
    if (edit.text.trim() === edit.began.text && !entry.sending?.entries[id]) delete next[id];
    else if (!edit.done) next[id] = { ...edit, text: edit.text.trim(), done: true };
  }
  put(entry, { entries: next });
}

function finishTyped(entry: Entry): void {
  const text = entry.draft.typed.trim();
  if (text) put(entry, { typed: "", added: [...entry.draft.added, { id: crypto.randomUUID(), text, done: false }] });
}

function finishTagField(entry: Entry): void {
  const { tag, edits, note } = entry.draft;
  if (!tag.trim()) return;
  const now = edits.tags?.value ?? note.tags;
  const next = normalizeNoteTags([...now, tag]);
  put(entry, { tag: "", ...(same(next, now) ? {} : { edits: { ...edits, tags: { value: next, from: edits.tags?.from ?? note.tags } } }) });
}

/** The note closes or the app quits: what is in a field counts as finished. */
function finishFields(entry: Entry): void {
  finishTagField(entry);
  finishTexts(entry, Object.keys(entry.draft.entries));
  finishTyped(entry);
}

/** The person left the field of a checklist text, or with no ID the one for a new entry. */
export function finishEntry(id: string, entryId?: string): Promise<void> {
  const entry = entries.get(id);
  if (!entry) return Promise.resolve();
  if (entryId === undefined) finishTyped(entry);
  else finishTexts(entry, [entryId]);
  return changed(entry.draft) ? saveNote(id) : Promise.resolve();
}

/** The field for a new tag. */
export function typeTag(id: string, tag: string): void {
  const entry = entries.get(id);
  if (entry) put(entry, { tag });
}

export function finishTag(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  finishTagField(entry);
  if (changed(entry.draft)) saveSoon(id, entry);
}

/** Drops an entry that is not saved, or a text typed over one: with `typed` only that text, not one typed since. */
export function dropEntry(id: string, entryId: string, typed?: { text?: string }): void {
  const entry = entries.get(id);
  if (!entry) return;
  if (typed && entry.draft.entries[entryId]?.text.trim() !== typed.text) return;
  const { [entryId]: _, ...left } = entry.draft.entries;
  put(entry, { added: entry.draft.added.filter((each) => each.id !== entryId), entries: left });
}

/** The list with one text changed. When someone else changed or removed the entry since, theirs stays and this is added. */
export function withEntryText(
  list: ChecklistEntry[],
  { began, text, beside }: Pick<EntryEdit, "began" | "text" | "beside">,
): ChecklistEntry[] {
  if (list.some((entry) => entry.id === beside)) return list.map((entry) => (entry.id === beside ? { ...entry, text } : entry));
  const at = list.findIndex((entry) => entry.id === began.id);
  if (at >= 0 && (list[at].text === began.text || list[at].text === text))
    return text ? list.map((entry, index) => (index === at ? { ...entry, text } : entry)) : list.filter((entry) => entry.id !== began.id);
  if (!text) return list;
  const after = at < 0 ? list.length : at + 1;
  return [...list.slice(0, after), { id: beside, text, done: false }, ...list.slice(after)];
}

/** The newest list with everything that can be saved now. */
function withEntries({ note, added, entries }: Pick<NoteDraft, "note" | "added" | "entries">): ChecklistEntry[] {
  let list = note.checklist ?? [];
  for (const edit of Object.values(entries)) if (edit.done || !hasEntry(note, edit.began.id)) list = withEntryText(list, { ...edit, text: edit.text.trim() });
  return [...list, ...added.filter((each) => !list.some((entry) => entry.id === each.id))];
}

/** One request about a note at a time, in order. */
function queued<T>(id: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(id) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => undefined).then(() => {
    if (queues.get(id) === settled) queues.delete(id);
  });
  queues.set(id, settled);
  return run;
}

/** Saves what is written now. Never fails; the draft says how it went. */
export function saveNote(id: string): Promise<void> {
  clearTimeout(entries.get(id)?.timer);
  return queued(id, () => write(id));
}

/** The person tries again: the old error goes at once. */
export function retryNote(id: string): Promise<void> {
  const entry = entries.get(id);
  if (entry) put(entry, { failure: undefined });
  return saveNote(id);
}

function accept(saved: Note): void {
  noteSeen(saved);
  for (const listener of [...savedListeners]) listener(saved);
}

async function write(id: string): Promise<void> {
  const entry = entries.get(id);
  if (!entry) return;
  let tries = TRIES;
  for (;;) {
    const { draft, typingTitle, finished } = entry;
    if (draft.gone) return;
    const { note, project } = draft;
    const edits: { -readonly [F in NoteField]?: Edits[F] } = { ...draft.edits };
    const change: NoteChange = {};
    const base: NoteBase = {};
    const list = withEntries(draft);
    if (!sameList(list, note.checklist ?? [])) {
      change.checklist = list;
      base.checklist = note.checklist ?? [];
    }
    for (const field of FIELDS) {
      const edit = edits[field];
      if (!edit) continue;
      let value = edit.value;
      if (field === "title") value = edit.value.toString().trim() || (typingTitle ? note.title : noteTitle(edits.body?.value ?? note.body));
      const settled = same(value, note[field]) || same(edit.value, edit.from);
      if (settled && !(field === "title" && typingTitle)) delete edits[field];
      if (settled || draft.conflicts.includes(field)) continue;
      Object.assign(change, { [field]: value });
      Object.assign(base, { [field]: edit.from });
    }
    const title = (change.title ?? note.title) as string;
    const finalizeSlug = finished !== undefined && finished === title;
    if (finalizeSlug) Object.assign(change, { title, finalizeSlug });
    if (project !== undefined && project !== (note.projectPath ?? note.sourceCwd)) change.sourceCwd = project;
    if (Object.keys(change).length === 0) {
      put(entry, { ...entriesLeft(entry.draft, draft, note), edits, project: undefined, failure: undefined, conflicts: draft.conflicts.filter((field) => edits[field]) });
      return;
    }
    try {
      entry.sending = draft;
      const saved = await changeNote(id, change, base).finally(() => (entry.sending = undefined));
      if (finalizeSlug && entry.finished === finished) entry.finished = undefined;
      const now = entry.draft;
      const left: Record<string, unknown> = { ...now.edits };
      for (const field of FIELDS) {
        const edit = now.edits[field];
        if (!edit || !(field in base)) continue;
        // Only the text that was in this save is done. What was typed meanwhile goes on from it.
        if (edit.value === draft.edits[field]?.value && !(field === "title" && entry.typingTitle)) delete left[field];
        else left[field] = { value: edit.value, from: saved[field] };
      }
      savedHere(change, base, saved);
      put(entry, {
        ...entriesLeft(now, draft, saved),
        edits: left as Edits,
        project: now.project === project ? undefined : now.project,
        failure: undefined,
      });
      accept(saved);
      return;
    } catch (failure) {
      if (failure instanceof NoteConflict) {
        const fields = FIELDS.filter((field) => failure.fields.includes(field));
        // The checklist is made again from the one that is there now.
        if (fields.length > 0 || (failure.fields.includes("checklist") && (tries -= 1) > 0)) {
          put(entry, { note: failure.note, conflicts: [...new Set([...entry.draft.conflicts, ...fields])], failure: undefined });
          // The rest of the change is saved without them.
          continue;
        }
      }
      if (failure instanceof NoteGone) put(entry, { gone: true, failure: undefined });
      else put(entry, { failure });
      return;
    }
  }
}

const sameList = (left: readonly ChecklistEntry[], right: readonly ChecklistEntry[]) =>
  left.length === right.length && left.every((entry, at) => entry.id === right[at].id && entry.text === right[at].text && entry.done === right[at].done);

/** What was written in the checklist while `sent` was saved. A text that was typed on goes on from the saved one. */
function entriesLeft(now: NoteDraft, sent: NoteDraft, saved: Note): Pick<NoteDraft, "added" | "entries"> {
  const left: Record<string, EntryEdit> = {};
  for (const [id, edit] of Object.entries(now.entries)) {
    const before = sent.entries[id];
    const saw = before && (before.done || !hasEntry(sent.note, before.began.id));
    if (!saw) left[id] = edit;
    else if (edit !== before) {
      const at = hasEntry(saved, edit.beside) ? edit.beside : id;
      left[at] = { ...edit, began: { ...edit.began, id: at, text: before.text.trim() }, beside: crypto.randomUUID() };
    }
  }
  return { added: now.added.filter((entry) => !sent.added.includes(entry)), entries: left };
}

/**
 * Drops the person's text where someone else changed it too, or the note that was deleted. Only what `about` says, which
 * the person was asked about: when more of it is in dispute by now, or the note is gone by now, nothing is dropped.
 */
export function takeTheirNote(id: string, about?: Pick<NoteDraft, "conflicts" | "gone">): void {
  const entry = entries.get(id);
  if (!entry) return;
  const { conflicts, gone } = entry.draft;
  if (about && (gone !== about.gone || conflicts.some((field) => !about.conflicts.includes(field)))) return;
  if (entry.draft.gone) return dropNote(id);
  const edits = { ...entry.draft.edits };
  for (const field of entry.draft.conflicts) delete edits[field];
  put(entry, { edits, conflicts: [] });
}

/** Saves the person's text over the other one. A note that was deleted is made again, and its new version is given back. */
export async function keepMyNote(id: string): Promise<Note | undefined> {
  const entry = entries.get(id);
  if (!entry) return undefined;
  const { note, edits, conflicts, gone, project } = entry.draft;
  if (!gone) {
    const over: Record<string, unknown> = { ...edits };
    for (const field of conflicts) if (edits[field]) over[field] = { value: edits[field].value, from: note[field] };
    put(entry, { edits: over as Edits, conflicts: [] });
    await saveNote(id);
    return undefined;
  }
  try {
    finishFields(entry);
    const written = entry.draft;
    const { kind, folderId, status, priority, assignee, dueAt, remindAt, done } = note;
    const body = edits.body?.value ?? note.body;
    const at = project ?? note.projectPath;
    const made = await createNote({
      title: (edits.title?.value ?? note.title).trim() || noteTitle(body),
      body,
      tags: written.edits.tags?.value ?? note.tags,
      ...(project ?? note.sourceCwd ? { sourceCwd: project ?? note.sourceCwd } : {}),
      ...(at && note.projectPath ? { projectPath: at } : {}),
      ...{ kind, folderId, checklist: withEntries(written), status, priority, assignee, dueAt, remindAt, done },
    });
    // Typed while it was being made: that is not in it.
    if (same(texts(entry.draft), texts(written))) dropNote(id);
    return made;
  } catch (failure) {
    put(entry, { failure });
    return undefined;
  }
}

/** The person deleted the note, or their text of it. */
export function dropNote(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  entries.delete(id);
  tell();
}

const TRIES = 5;

/**
 * Keeps a place in the text while pictures for it are read. The place moves with what is typed meanwhile, and it stays
 * when the note is closed and opened again. Quitting waits until it is released.
 */
export function holdPlace(id: string, at: TextRange): {
  /** Puts them in, and says where the cursor belongs then. `insert` gets the text and the place as they are now. */
  insert: (insert: (body: string, start: number, end: number) => { value: string; cursor: number }) => number;
  release: (failure?: unknown) => void;
} {
  const entry = entries.get(id);
  if (!entry) throw new Error("This note is not open.");
  let over!: () => void;
  const place: Place = { range: at, done: new Promise((resolve) => (over = resolve)) };
  entry.places.add(place);
  put(entry, { importing: entry.places.size, importFailure: undefined });
  return {
    insert: (insert) => {
      if (entries.get(id) !== entry) throw new Error("This note was deleted.");
      const { value, cursor } = insert(bodyOf(entry.draft), place.range.start, place.range.end);
      entry.places.delete(place);
      editNote(id, { body: value });
      return cursor;
    },
    release: (failure) => {
      entry.places.delete(place);
      over();
      put(entry, { importing: entry.places.size, ...(failure === undefined ? {} : { importFailure: failure }) });
      if (entry.open === 0) void saveNote(id).then(() => forget(id, entry));
    },
  };
}

export function clearImportFailure(id: string): void {
  const entry = entries.get(id);
  if (entry) put(entry, { importFailure: undefined });
}

/** What is not to be done to an entry that is not the one that was on the screen. */
export class EntryChanged extends Error {}

/**
 * Changes one checklist entry, or with null removes it. Only the entry as it was shown: when its text was changed
 * elsewhere, the new one is shown and nothing is done, because the person has not seen it.
 * `seen` has the texts it had on the screen, saved and typed.
 */
export async function patchEntry(note: Note, entryId: string, seen: readonly string[], change: { done: boolean } | null): Promise<void> {
  const pick = (latest: Note): ItemPatch => {
    const list = latest.checklist ?? [];
    const now = list.find((entry) => entry.id === entryId);
    if (!now) return {};
    if (!seen.includes(now.text))
      throw new EntryChanged(
        `This entry was changed elsewhere to “${now.text}”, so it was ${change ? (change.done ? "not ticked" : "not unticked") : "not removed"}. Try again if you still want to.`,
      );
    return { checklist: change ? list.map((entry) => (entry === now ? { ...entry, ...change } : entry)) : list.filter((entry) => entry !== now) };
  };
  const typed = { text: noteDraft(note.id)?.entries[entryId]?.text.trim() };
  // Before the next save, which would put the text back that was typed over it. What was typed after this began stays.
  await patchNote(note, pick, change ? undefined : () => dropEntry(note.id, entryId, typed));
}

/** Saves item fields after what is already being saved. A function is applied to the list as it is by then. */
export function patchNote(shown: Note, patch: ItemPatch | ((latest: Note) => ItemPatch), saved?: () => void): Promise<Note> {
  return queued(shown.id, async () => {
    let latest = noteDraft(shown.id)?.note ?? shown;
    if (latest.updatedAt < shown.updatedAt) latest = shown;
    for (let left = TRIES; ; left -= 1) {
      const change = typeof patch === "function" ? patch(latest) : patch;
      if (Object.keys(change).length === 0) {
        saved?.();
        return latest;
      }
      try {
        const base: NoteBase = change.checklist ? { checklist: latest.checklist ?? [] } : {};
        const now = await changeNote(shown.id, change, base);
        savedHere(change, base, now);
        saved?.();
        accept(now);
        return now;
      } catch (error) {
        if (!(error instanceof NoteConflict)) throw error;
        // The person sees what is there now, also when nothing more is done.
        accept(error.note);
        if (typeof patch !== "function" || left <= 1) throw error;
        latest = error.note;
      }
    }
  });
}

/** The versions that open questions about a deletion are about. */
const asked = new Set<{ note: Note }>();

/** Not the text of a note: when it was saved, its slug, and that its reminder came. */
const NOT_TEXT = new Set(["updatedAt", "slug", "slugPending", "remindedAt"]);

/** The store takes these only with what they were before (`save_item` in items.rs). Without it the one that is there stays. */
const WITH_BASE = new Set<string>(["title", "body", "tags", "checklist"] satisfies (keyof NoteBase)[]);

/** A field to compare. Nothing, an empty list and "not done" are the same: the store leaves them out. */
const plain = (value: unknown): string =>
  value == null || value === false || (Array.isArray(value) && value.length === 0)
    ? ""
    : JSON.stringify(Array.isArray(value) ? value.map((each) => (typeof each === "string" ? each : [each.id, each.text, each.done])) : value);

/**
 * This window saved a note. An open question goes on to that version when it is the one it was about with only this
 * change. When it also has what someone else changed, the question is not about it.
 */
function savedHere(change: NoteChange, base: NoteBase, saved: Note): void {
  const field = (from: object, name: string) => plain((from as Record<string, unknown>)[name]);
  for (const question of asked) {
    const { note } = question;
    if (note.id !== saved.id) continue;
    const ours = [...new Set([...Object.keys(note), ...Object.keys(saved)])].every((name) => {
      if (NOT_TEXT.has(name)) return true;
      if (name in base) return field(base, name) === field(note, name);
      // A title can be in the change only for the slug.
      if (name in change && !WITH_BASE.has(name)) return field(saved, name) === field(change, name);
      // A move sets both.
      return (name === "projectPath" && "sourceCwd" in change) || field(saved, name) === field(note, name);
    });
    if (ours) question.note = saved;
  }
}

/**
 * Asks, and then deletes after what is being saved, so that a save cannot follow the deletion. The answer is about the
 * version that was on the screen when the question opened, and what this window itself saved after it: `remove` gets
 * the time of that version, not of one that came from elsewhere while the question was open.
 */
export async function removeNote(shown: Note, ask: () => Promise<boolean>, remove: (updatedAt: number) => Promise<boolean>): Promise<void> {
  const { id } = shown;
  const question = { note: shown };
  asked.add(question);
  try {
    if (!(await ask())) return;
    clearTimeout(entries.get(id)?.timer);
    await queued(id, async () => {
      if (await remove(question.note.updatedAt)) return dropNote(id);
      // Still there, so what is typed in it is saved again.
      const entry = entries.get(id);
      if (entry) saveSoon(id, entry);
    });
  } finally {
    asked.delete(question);
  }
}

// Quitting, closing the window and reloading wait for these, and ask when one cannot be saved.
registerPendingSave({
  flush: async () => {
    // A picture is put in the text first.
    await Promise.all([...entries.values()].flatMap((entry) => [...entry.places].map((place) => place.done)));
    for (const entry of entries.values()) finishFields(entry);
    await Promise.all([...entries.keys()].map(saveNote));
    await Promise.all(queues.values());
    for (const { draft } of entries.values()) {
      if (draft.failure !== undefined) throw draft.failure;
      const name = nameOf(draft);
      if (draft.gone && changed(draft)) throw new Error(`${name} was deleted elsewhere while you were editing it`);
      if (draft.conflicts.length > 0) throw new Error(`${name} was changed elsewhere while you were editing it`);
    }
  },
  unsaved: () =>
    [...entries.values()].flatMap(({ draft, places }) => [
      ...texts(draft).map((text) => ({ what: nameOf(draft), text: `${draft.note.id} ${text}` })),
      ...[...places].map(() => ({ what: nameOf(draft), text: `${draft.note.id} picture` })),
    ]),
});
