import { beforeEach, expect, it, vi } from "vitest";
import { flushPendingSaves } from "../../shared/lib/pendingSaves";
import {
  dropNote,
  editEntry,
  editNote,
  finishEntry,
  finishNoteTitle,
  holdPlace,
  patchEntry,
  typeEntry,
  keepMyNote,
  moveNote,
  noteDraft,
  noteSeen,
  openNote,
  patchNote,
  removeNote,
  saveNote,
  takeTheirNote,
  unsavedNotes,
} from "./noteDrafts";
import type { Note } from "./notes";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** Does what `save_item` in items.rs does. */
let rows: Map<string, Note>;
let before: () => Promise<void> = async () => {};
const TEXTS = ["title", "body", "tags", "checklist"] as const;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function save(note: Partial<Note> & { id: string }, base?: Partial<Note>) {
  const now = rows.get(note.id);
  if (!now) {
    if (base) throw "This note was deleted.";
    const made = { slug: "s", slugPending: false, createdAt: 1, updatedAt: 1, ...note } as Note;
    rows.set(note.id, made);
    return made;
  }
  const conflicts = TEXTS.filter(
    (field) => note[field] !== undefined && (base?.[field] !== undefined || field === "checklist") &&
      !equal(base?.[field], now[field] ?? []) && !equal(note[field], now[field] ?? []),
  );
  if (conflicts.length) return { ...now, conflicts };
  const change = { ...note } as Record<string, unknown>;
  for (const field of TEXTS) if (base?.[field] === undefined) delete change[field];
  // A title without a base is only there for the slug: the newer one stays, and names it no more.
  if (change.finalizeSlug && note.title === now.title) change.slugPending = false;
  delete change.finalizeSlug;
  const saved = { ...now, ...change, updatedAt: now.updatedAt + 1 };
  rows.set(note.id, saved);
  return saved;
}
/** Another window or an agent. */
const elsewhere = (id: string, change: Partial<Note>) => {
  const now = rows.get(id)!;
  rows.set(id, { ...now, ...change, updatedAt: now.updatedAt + 1 });
};

let n = 0;
let id: string;
const note = () => rows.get(id)!;

beforeEach(() => {
  id = `note-${(n += 1)}`;
  rows = new Map([[id, { id, slug: "plan", title: "Plan", body: "one", tags: [], slugPending: false, createdAt: 1, updatedAt: 1 }]]);
  before = async () => {};
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: { note: Note; base?: Partial<Note> }) => {
    if (command !== "notes_upsert") throw new Error(command);
    await before();
    return save(args.note, args.base);
  });
});

const failing = (reason: string) => {
  let fail!: () => void;
  const until = new Promise<void>((_, reject) => (fail = () => reject(new Error(reason))));
  until.catch(() => {});
  before = () => until;
  return fail;
};

it("changing the title does not put an old body back", async () => {
  const close = openNote(note());
  elsewhere(id, { body: "two" });
  editNote(id, { title: "Plan B" });
  await saveNote(id);
  expect(note()).toMatchObject({ title: "Plan B", body: "two" });
  expect(noteDraft(id)?.note.body).toBe("two");
  close();
});

it("when both changed the text, both stay until the person chooses, and the rest is saved", async () => {
  const close = openNote(note());
  elsewhere(id, { body: "theirs" });
  editNote(id, { body: "mine", tags: ["a"] });
  await saveNote(id);
  expect(note()).toMatchObject({ body: "theirs", tags: ["a"] });
  expect(noteDraft(id)).toMatchObject({ conflicts: ["body"], note: { body: "theirs" }, edits: { body: { value: "mine" } } });
  await expect(flushPendingSaves()).rejects.toThrow("“Plan” was changed elsewhere");
  // More typing does not decide it.
  editNote(id, { body: "mine too" });
  await saveNote(id);
  expect(note().body).toBe("theirs");
  await keepMyNote(id);
  expect(note().body).toBe("mine too");
  await flushPendingSaves();

  elsewhere(id, { body: "theirs again" });
  editNote(id, { body: "mine again" });
  await saveNote(id);
  takeTheirNote(id);
  expect(noteDraft(id)).toMatchObject({ conflicts: [], edits: {}, note: { body: "theirs again" } });
  await flushPendingSaves();
  expect(note().body).toBe("theirs again");
  close();
});

it("a text that changes again while the question is open is asked about again", async () => {
  const close = openNote(note());
  elsewhere(id, { body: "theirs" });
  editNote(id, { body: "mine" });
  await saveNote(id);
  elsewhere(id, { body: "theirs 2" });
  await keepMyNote(id);
  expect(note().body).toBe("theirs 2");
  expect(noteDraft(id)).toMatchObject({ conflicts: ["body"], note: { body: "theirs 2" } });
  takeTheirNote(id);
  close();
});

it("shows a newer version where nothing is changed, and never an older one", () => {
  const close = openNote(note());
  noteSeen({ ...note(), body: "newer", updatedAt: 5 });
  noteSeen({ ...note(), body: "late list", updatedAt: 2 });
  expect(noteDraft(id)?.note.body).toBe("newer");
  close();
});

it("an editor that opens before the save of the one before it failed has the text, and closing it keeps it", async () => {
  const close = openNote(note());
  const fail = failing("disk full");
  editNote(id, { body: "only here" });
  close();
  const closeAgain = openNote(note());
  expect(noteDraft(id)?.edits.body?.value).toBe("only here");
  fail();
  closeAgain();
  await expect(flushPendingSaves()).rejects.toThrow("disk full");
  expect(unsavedNotes().map((each) => each.id)).toEqual([id]);
  before = async () => {};
  await flushPendingSaves();
  expect(note().body).toBe("only here");
  expect(unsavedNotes()).toEqual([]);
});

it("text typed back to the old one during a save is saved after it", async () => {
  const close = openNote(note());
  let finish!: () => void;
  before = () => new Promise((resolve) => (finish = resolve));
  editNote(id, { body: "two" });
  const saving = saveNote(id);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  editNote(id, { body: "one" });
  before = async () => {};
  finish();
  await saving;
  expect(noteDraft(id)?.edits.body).toEqual({ value: "one", from: "two" });
  await saveNote(id);
  expect(note().body).toBe("one");
  close();
});

it("after a failed save an agent's text is not replaced when the note is opened again", async () => {
  const close = openNote(note());
  const fail = failing("disk full");
  editNote(id, { body: "mine" });
  close();
  fail();
  await expect(flushPendingSaves()).rejects.toThrow("disk full");
  before = async () => {};
  elsewhere(id, { body: "the agent's" });
  const closeAgain = openNote(note());
  await saveNote(id);
  expect(note().body).toBe("the agent's");
  expect(noteDraft(id)).toMatchObject({ conflicts: ["body"], edits: { body: { value: "mine" } } });
  takeTheirNote(id);
  closeAgain();
});

it("a note deleted elsewhere is not made again unasked, and its text can go to a new note or be dropped", async () => {
  const close = openNote(note());
  const old = note();
  rows.delete(id);
  editNote(id, { body: "mine" });
  await saveNote(id);
  expect(rows.size).toBe(0);
  expect(noteDraft(id)?.gone).toBe(true);
  await expect(flushPendingSaves()).rejects.toThrow("“Plan” was deleted elsewhere");
  close();
  expect(unsavedNotes()).toHaveLength(1);
  const made = await keepMyNote(id);
  expect(made!.id).not.toBe(id);
  expect(rows.get(made!.id)).toMatchObject({ title: "Plan", body: "mine" });
  await flushPendingSaves();

  rows.set(id, old);
  const closeAgain = openNote(old);
  editNote(id, { body: "again" });
  rows.delete(id);
  await saveNote(id);
  takeTheirNote(id);
  await flushPendingSaves();
  closeAgain();
});

it("a checklist edit is made again on the list that is there now", async () => {
  const entry = (text: string) => ({ id: text, text, done: false });
  const shown = note();
  elsewhere(id, { checklist: [entry("theirs")] });
  await patchNote(shown, (latest) => ({ checklist: [...(latest.checklist ?? []), entry("mine")] }));
  expect(note().checklist!.map((each) => each.text)).toEqual(["theirs", "mine"]);
  expect(note().body).toBe("one");
});

it("a deletion waits for the save, and nothing is saved after it", async () => {
  const close = openNote(note());
  editNote(id, { body: "two" });
  const removed = removeNote(note(), async () => true, async () => rows.delete(id));
  editNote(id, { body: "three" });
  await removed;
  await flushPendingSaves();
  expect(rows.has(id)).toBe(false);
  expect(noteDraft(id)).toBeUndefined();
  close();
  dropNote(id);
});

/** Deletes as `delete_shown_note` does: only the version it is told. Gives back whether it did. */
const deletes = async (updatedAt: number) => note().updatedAt === updatedAt && rows.delete(id);

it.each([
  ["a save of this window", async () => (editNote(id, { body: "two", title: "Plan B" }), saveNote(id)), true],
  ["two saves of this window", async () => (editNote(id, { body: "two" }), await saveNote(id), editNote(id, { body: "three" }), saveNote(id)), true],
  ["a field that was set here", async () => void (await patchNote(note(), { status: "todo" })), true],
  ["a move to a project", async () => moveNote(id, "/work/app"), true],
  ["a checklist entry that was added here", async () => (typeEntry(id, "rice"), finishEntry(id)), true],
  ["a change from elsewhere", async () => (elsewhere(id, { body: "theirs" }), noteSeen(note())), false],
  ["a change from elsewhere that nothing told of", async () => elsewhere(id, { body: "theirs" }), false],
  ["a status from elsewhere", async () => (elsewhere(id, { status: "done" }), noteSeen(note())), false],
  ["a save that took a change from elsewhere along", async () => (elsewhere(id, { body: "theirs" }), editNote(id, { title: "Plan B" }), saveNote(id)), false],
  ["a save after a change from elsewhere was shown", async () => (elsewhere(id, { body: "theirs" }), noteSeen(note()), editNote(id, { title: "Plan B" }), saveNote(id)), false],
  ["a change from elsewhere after a save of this window", async () => (editNote(id, { title: "Plan B" }), await saveNote(id), elsewhere(id, { body: "theirs" }), noteSeen(note())), false],
  ["a finished title of this window", async () => finishNoteTitle(id), true],
  ["a title from elsewhere before the title was finished here", async () => (elsewhere(id, { title: "Theirs" }), finishNoteTitle(id)), false],
  ["a title from elsewhere that was shown before it was finished here", async () => (elsewhere(id, { title: "Theirs" }), noteSeen(note()), finishNoteTitle(id)), false],
  ["a status from elsewhere, and another one set here", async () => (elsewhere(id, { status: "done" }), void (await patchNote(note(), { status: "todo" }))), true],
  ["an entry here beside one from elsewhere", async () => (elsewhere(id, { checklist: [item("oat")] }), noteSeen(note()), typeEntry(id, "rice"), finishEntry(id)), false],
])("while the question about deleting is open: %s", async (_what, meanwhile, deleted) => {
  rows.set(id, { ...note(), slugPending: true });
  const close = openNote(note());
  let left: boolean | undefined;
  await removeNote(note(), async () => (await meanwhile(), true), async (updatedAt) => !(left = !(await deletes(updatedAt))));
  expect(left).toBe(!deleted);
  expect(rows.has(id)).toBe(!deleted);
  close();
  await flushPendingSaves();
  dropNote(id);
});

it("no answer, or No, deletes nothing, and what is typed is saved", async () => {
  const close = openNote(note());
  const remove = vi.fn(async () => true);
  editNote(id, { body: "two" });
  await removeNote(note(), async () => false, remove);
  await flushPendingSaves();
  expect(remove).not.toHaveBeenCalled();
  expect(note().body).toBe("two");
  close();
});

it("Use theirs drops only the text that the question was about", async () => {
  const close = openNote(note());
  editNote(id, { body: "mine", title: "Mine" });
  elsewhere(id, { body: "theirs" });
  await saveNote(id);
  const about = noteDraft(id)!;
  expect(about.conflicts).toEqual(["body"]);
  // The title is in dispute too by the time of the answer.
  editNote(id, { title: "Mine again" });
  elsewhere(id, { title: "Theirs" });
  await saveNote(id);
  takeTheirNote(id, about);
  expect(noteDraft(id)?.edits).toMatchObject({ title: { value: "Mine again" }, body: { value: "mine" } });
  // Deleted elsewhere by then: this text is the only one left.
  const both = noteDraft(id)!;
  rows.delete(id);
  editNote(id, { tags: ["a"] });
  await saveNote(id);
  takeTheirNote(id, both);
  expect(noteDraft(id)).toMatchObject({ gone: true, edits: { body: { value: "mine" } } });
  takeTheirNote(id, noteDraft(id));
  expect(noteDraft(id)).toBeUndefined();
  close();
});

const item = (text: string, id = text) => ({ id, text, done: false });
const list = () => (note().checklist ?? []).map((each) => each.text);

it("an entry whose save fails is kept when the note closes, and is saved by the next save", async () => {
  const close = openNote(note());
  before = () => Promise.reject(new Error("disk full"));
  typeEntry(id, "almond");
  await finishEntry(id);
  expect(noteDraft(id)).toMatchObject({ typed: "", added: [{ text: "almond" }] });
  close();
  await expect(flushPendingSaves()).rejects.toThrow("disk full");
  expect(noteDraft(id)?.added).toHaveLength(1);
  before = async () => {};
  const closeAgain = openNote(note());
  await flushPendingSaves();
  expect(list()).toEqual(["almond"]);
  expect(noteDraft(id)?.added).toEqual([]);
  closeAgain();
});

it("what is still in the checklist fields is saved when the app quits", async () => {
  rows.set(id, { ...note(), checklist: [item("oat")] });
  const close = openNote(note());
  editEntry(id, item("oat"), "oats");
  typeEntry(id, "rice");
  await flushPendingSaves();
  expect(list()).toEqual(["oats", "rice"]);
  close();
});

it("an entry that was changed elsewhere is not removed or ticked, and is shown as it is", async () => {
  rows.set(id, { ...note(), checklist: [item("oat")] });
  const shown = note();
  const close = openNote(shown);
  elsewhere(id, { checklist: [item("buy oat for Sunday", "oat"), item("rice")] });
  await expect(patchEntry(shown, "oat", ["oat"], null)).rejects.toThrow("buy oat for Sunday");
  await expect(patchEntry(shown, "oat", ["oat"], { done: true })).rejects.toThrow("not ticked");
  expect(note().checklist).toMatchObject([{ text: "buy oat for Sunday", done: false }, { text: "rice" }]);
  expect(noteDraft(id)?.note.checklist?.[0].text).toBe("buy oat for Sunday");
  await patchEntry(note(), "oat", ["buy oat for Sunday"], null);
  expect(list()).toEqual(["rice"]);
  close();
});

it("a picture goes where it was dropped, however the text changes meanwhile, and nothing is replaced", async () => {
  const close = openNote(note());
  editNote(id, { body: "one two three" });
  const place = holdPlace(id, { start: 4, end: 7 });
  editNote(id, { body: "zero one two three" });
  const changed = holdPlace(id, { start: 5, end: 8 });
  editNote(id, { body: "zero ONE two three" });
  close();
  place.insert((body, start, end) => ({ value: `${body.slice(0, start)}![]${body.slice(end)}`, cursor: start }));
  place.release();
  expect(noteDraft(id)?.edits.body?.value).toBe("zero ONE ![] three");
  // The piece it was to replace is another one by now, so that stays.
  changed.insert((body, start, end) => ({ value: `${body.slice(0, start)}[x]${body.slice(end)}`, cursor: start }));
  changed.release();
  await flushPendingSaves();
  expect(note().body).toBe("zero ONE[x] ![] three");
});

it("an entry that is added while the one before is being saved is saved after it", async () => {
  const close = openNote(note());
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  before = () => gate;
  typeEntry(id, "first");
  void finishEntry(id);
  await Promise.resolve();
  typeEntry(id, "second");
  const last = finishEntry(id);
  go();
  await last;
  expect(list()).toEqual(["first", "second"]);
  close();
});

it("what is typed over an entry while it is being removed stays, and only what stood there at the click goes", async () => {
  rows.set(id, { ...note(), checklist: [item("oat"), item("rice")] });
  const close = openNote(note());
  editEntry(id, item("oat"), "oats");
  editEntry(id, item("rice"), "brown rice");
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  before = () => gate;
  const removed = [patchEntry(note(), "oat", ["oat", "oats"], null), patchEntry(note(), "rice", ["rice", "brown rice"], null)];
  await Promise.resolve();
  editEntry(id, item("oat"), "oats for Sunday");
  go();
  await Promise.all(removed);
  await finishEntry(id, "oat");
  await flushPendingSaves();
  expect(list()).toEqual(["oats for Sunday"]);
  close();
});

it("a text that is changed back while the change is being saved is changed back", async () => {
  rows.set(id, { ...note(), title: "A", body: "A", tags: ["a"], checklist: [item("A", "x")] });
  const close = openNote(note());
  const write = (text: string) => {
    editNote(id, { title: text, body: text, tags: [text.toLowerCase()] });
    editEntry(id, item("A", "x"), text);
    return finishEntry(id, "x");
  };
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  before = () => gate;
  void write("B");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const back = write("A");
  go();
  await back;
  await flushPendingSaves();
  expect(note()).toMatchObject({ title: "A", body: "A", tags: ["a"], checklist: [{ id: "x", text: "A" }] });
  expect(unsavedNotes()).toEqual([]);
  close();
});
