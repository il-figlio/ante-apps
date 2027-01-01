// @vitest-environment happy-dom
import { withEntryText } from "../noteDrafts";
import { flushPendingSaves } from "../../../shared/lib/pendingSaves";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateNotes, NOTES_CHANGED_EVENT, type Note } from "../notes";
import type { ItemFolder } from "../items";
import { NotesView } from "./NotesView";

const invoke = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isMaximized: async () => false, onResized: async () => () => {} }),
}));

let root: Root;
let container: HTMLDivElement;
let notes: Note[];
let folders: ItemFolder[];

const make = (id: string, extra: Partial<Note>): Note => ({
  id,
  slug: id,
  title: id,
  body: "",
  tags: [],
  slugPending: false,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

beforeEach(() => {
  invalidateNotes();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  folders = [{ id: "f1", name: "Work", order: 1 }, { id: "f2", name: "Inbox", order: 2, parentId: "f1" }];
  notes = [
    make("plain", { title: "Plain note", updatedAt: 5 }),
    make("todo1", { title: "Buy milk", kind: "todo", checklist: [{ id: "c", text: "oat", done: true }, { id: "d", text: "soy", done: false }], updatedAt: 4 }),
    make("t1", { title: "Fix inbox", kind: "ticket", status: "todo", priority: "high", folderId: "f2", updatedAt: 3 }),
    make("t2", { title: "Write docs", kind: "ticket", status: "in-progress", updatedAt: 2 }),
  ];
  ask.mockReset();
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command === "notes_list") return notes.map((n) => ({ ...n }));
    if (command === "item_folders_list") return folders.map((f) => ({ ...f }));
    if (command === "notes_upsert") {
      const patch = { ...args.note };
      const index = notes.findIndex((n) => n.id === patch.id);
      const merged: any = { ...(notes[index] ?? make(patch.id, {})), ...patch };
      for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
      merged.updatedAt = Date.now();
      if (index >= 0) notes[index] = merged;
      else notes.push(merged);
      return { ...merged };
    }
    if (command === "item_folders_delete") {
      const gone = folders.find((f) => f.id === args.id)!;
      folders = folders.filter((f) => f.id !== args.id).map((f) => (f.parentId === args.id ? { ...f, parentId: gone.parentId } : f));
      notes = notes.map((n) => (n.folderId === args.id ? { ...n, folderId: gone.parentId } : n));
      return;
    }
    if (command === "item_folders_save") {
      const f = args.folder;
      folders = [...folders.filter((x) => x.id !== f.id), { order: 9, ...folders.find((x) => x.id === f.id), ...f }];
      return f;
    }
    throw new Error(`Unexpected command: ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () =>
    root.render(createElement(NotesView, { cwd: "/work/app", recents: [], onClose: vi.fn() })),
  );
}

const button = (label: string | RegExp) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? ""),
  )!;
const titles = () =>
  [...container.querySelectorAll("nav[aria-label='Folders'] ~ div li, ul.flex-col.gap-0\\.5 li")].length;

it("filters the list by kind", async () => {
  await render();
  expect(container.textContent).toContain("Plain note");
  expect(container.textContent).toContain("Buy milk");
  await act(async () => button("Tickets").click());
  const list = container.textContent!;
  expect(list).toContain("Fix inbox");
  expect(list).toContain("Write docs");
  expect(list).not.toContain("Plain note");
  await act(async () => button("To-dos").click());
  expect(container.textContent).toContain("0/0".replace("0/0", "1/2"));
  expect(titles()).toBeGreaterThan(0);
});

it("selects a folder and includes its sub-folders", async () => {
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('button[title="Work"]')!.click());
  expect(container.textContent).toContain("Fix inbox");
  expect(container.querySelector("ul.flex-col.gap-0\\.5")!.textContent).not.toContain("Plain note");
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("nav button")].find((b) => b.textContent?.startsWith("No folder"))!.click());
  expect(container.querySelector("ul.flex-col.gap-0\\.5")!.textContent).toContain("Plain note");
  expect(container.querySelector("ul.flex-col.gap-0\\.5")!.textContent).not.toContain("Fix inbox");
});

it("shows tickets as columns by status and moves a card with Alt+Arrow", async () => {
  await render();
  await act(async () => button("Board").click());
  const board = container.querySelector('[aria-label="Board"]')!;
  const columns = [...board.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  expect(columns).toEqual(["Backlog", "Todo", "In progress", "Done", "Canceled"]);
  const todo = board.querySelector('section[aria-label="Todo"]')!;
  expect(todo.textContent).toContain("Fix inbox");
  const card = todo.querySelector<HTMLButtonElement>("[data-card-id='t1']")!;
  await act(async () => {
    card.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
  });
  const saved = invoke.mock.calls.filter(([c]) => c === "notes_upsert").map(([, a]) => a.note);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: "t1", status: "in-progress", done: false });
  const after = container.querySelector('[aria-label="Board"] section[aria-label="In progress"]')!;
  expect(after.textContent).toContain("Fix inbox");
  // Moving into a closed status marks the ticket done.
  const moved = container.querySelector<HTMLButtonElement>("[data-card-id='t2']")!;
  await act(async () => {
    moved.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
  });
  expect(notes.find((n) => n.id === "t2")).toMatchObject({ status: "done", done: true });
});

it("creates a ticket in the selected folder with the default status", async () => {
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('button[title="Work"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="New to-do or ticket"]')!.click());
  await act(async () => button("New ticket").click());
  const created = invoke.mock.calls.filter(([c]) => c === "notes_upsert").map(([, a]) => a.note)[0];
  expect(created).toMatchObject({
    kind: "ticket",
    status: "backlog",
    folderId: "f1",
    projectPath: "/work/app",
    sourceCwd: "/work/app",
    title: "",
  });
});

it("edits item fields from the chips and keeps the note text", async () => {
  await render();
  await act(async () => button("Tickets").click());
  await act(async () => button(/Fix inbox/).click());
  const priority = container.querySelector<HTMLSelectElement>("select option[value='urgent']")!.parentElement as HTMLSelectElement;
  await act(async () => {
    priority.value = "urgent";
    priority.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(notes.find((n) => n.id === "t1")).toMatchObject({ priority: "urgent", title: "Fix inbox", kind: "ticket" });
  const status = container.querySelector<HTMLSelectElement>("select option[value='done']")!.parentElement as HTMLSelectElement;
  await act(async () => {
    status.value = "done";
    status.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(notes.find((n) => n.id === "t1")).toMatchObject({ status: "done", done: true });
});

it("adds a checklist entry and a reminder", async () => {
  await render();
  await act(async () => button(/Buy milk/).click());
  const add = container.querySelector<HTMLInputElement>('[aria-label="Add checklist item"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(add, "almond");
    add.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    add.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(notes.find((n) => n.id === "todo1")!.checklist!.map((c) => c.text)).toEqual(["oat", "soy", "almond"]);
  const remind = [...container.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')][1]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(remind, "2030-01-02T09:00");
    remind.dispatchEvent(new Event("input", { bubbles: true }));
    remind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(notes.find((n) => n.id === "todo1")!.remindAt).toBe(new Date("2030-01-02T09:00").getTime());
});

it("offers snooze for a reminder that already fired", async () => {
  notes[1] = { ...notes[1]!, remindAt: Date.now() - 1000, remindedAt: Date.now() - 500 };
  await render();
  const strip = container.querySelector('[aria-label="Reminders due"]')!;
  expect(strip.textContent).toContain("Buy milk");
  await act(async () => [...strip.querySelectorAll("button")].find((b) => b.textContent === "10 min")!.click());
  const saved = notes.find((n) => n.id === "todo1")!;
  expect(saved.remindAt! - Date.now()).toBeGreaterThan(9 * 60_000);
  expect(saved.remindAt! - Date.now()).toBeLessThanOrEqual(10 * 60_000);
});

it("asks before deleting a folder and moves its items to the parent", async () => {
  ask.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await render();
  const remove = () => container.querySelector<HTMLButtonElement>('[aria-label="Delete Inbox"]')!;
  await act(async () => remove().click());
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]![0]).toContain("move up to its parent folder");
  expect(invoke).not.toHaveBeenCalledWith("item_folders_delete", expect.anything());
  await act(async () => remove().click());
  expect(invoke).toHaveBeenCalledWith("item_folders_delete", { id: "f2" });
  expect(notes.find((n) => n.id === "t1")!.folderId).toBe("f1");
  expect(container.querySelector('[aria-label="Delete Inbox"]')).toBeNull();
});

it("shows items the CLI adds without a reload", async () => {
  await render();
  expect(container.textContent).not.toContain("From the agent");
  notes.push(make("cli", { title: "From the agent", kind: "ticket", status: "todo", updatedAt: 99 }));
  folders.push({ id: "f3", name: "Agent folder", order: 3 });
  await act(async () => {
    window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
  });
  expect(container.textContent).toContain("From the agent");
  expect(container.textContent).toContain("Agent folder");
});

it("a checkbox ticked while a new entry is being saved does not take the entry back, and a failed one keeps its text", async () => {
  await render();
  await act(async () => button(/Buy milk/).click());
  const works = invoke.getMockImplementation()!;
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command === "notes_upsert") await gate;
    return works(command, args);
  });
  const add = container.querySelector<HTMLInputElement>('[aria-label="Add checklist item"]')!;
  const enter = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(add, text);
      add.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void add.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  };
  await enter("almond");
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="soy"]')!.click());
  await act(async () => go());
  expect(notes.find((n) => n.id === "todo1")!.checklist).toMatchObject([{ text: "oat" }, { text: "soy", done: true }, { text: "almond" }]);
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command === "notes_upsert") throw new Error("disk full");
    return works(command, args);
  });
  await enter("hazel");
  // It waits in the list, so that the field is free for the next one, and is saved with the next save that works.
  expect(add.value).toBe("");
  expect(container.textContent).toContain("hazel");
  expect(container.textContent).toContain("disk full");
  invoke.mockImplementation(works);
  await enter("pecan");
  expect(notes.find((n) => n.id === "todo1")!.checklist!.map((c) => c.text)).toEqual(["oat", "soy", "almond", "hazel", "pecan"]);
});

it("a list that was asked for before a save does not put the old text back", async () => {
  await render();
  const before = notes.map((n) => ({ ...n }));
  const works = invoke.getMockImplementation()!;
  let answer!: () => void;
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command === "notes_list") return new Promise((resolve) => (answer = () => resolve(before)));
    return works(command, args);
  });
  await act(async () => void window.dispatchEvent(new Event(NOTES_CHANGED_EVENT)));
  await act(async () => button(/Buy milk/).click());
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="soy"]')!.click());
  await act(async () => answer());
  expect(container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="soy"]')!.checked).toBe(true);
});

it("a checklist text typed over one that changed elsewhere is added beside it", () => {
  const entry = (id: string, text: string) => ({ id, text, done: false });
  const began = entry("a", "oat");
  const texts = (entries: ReturnType<typeof entry>[], text: string) => withEntryText(entries, { began, text, beside: "x" }).map((each) => each.text);
  expect(texts([began, entry("b", "soy")], "rice")).toEqual(["rice", "soy"]);
  expect(texts([began], "")).toEqual([]);
  expect(texts([entry("a", "theirs"), entry("b", "soy")], "rice")).toEqual(["theirs", "rice", "soy"]);
  expect(texts([entry("a", "theirs")], "")).toEqual(["theirs"]);
  expect(texts([entry("b", "soy")], "rice")).toEqual(["soy", "rice"]);
});

it("Delete goes for the version that is shown, and asks again when there is another one", async () => {
  const works = invoke.getMockImplementation()!;
  const shown = notes.find((note) => note.title === "Plain note")!;
  const seen: unknown[] = [];
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command !== "notes_delete") return works(command, args);
    seen.push(args);
    const now = notes.find((note) => note.id === args.id)!;
    if (now.updatedAt !== args.updatedAt) throw "This note changed since you saw it.";
    notes = notes.filter((note) => note !== now);
  });
  await render();
  await act(async () => [...container.querySelectorAll<HTMLElement>("ul.flex-col.gap-0\\.5 button")].find((row) => row.textContent?.includes("Plain note"))!.click());
  const newer = { ...shown, title: "By an agent", updatedAt: shown.updatedAt + 5 };
  notes = notes.map((note) => (note.id === shown.id ? newer : note));
  ask.mockReset();
  // The editor's Delete asks first, and a no deletes nothing.
  ask.mockResolvedValueOnce(false);
  await act(async () => button("Delete").click());
  expect(ask).toHaveBeenCalledTimes(1);
  expect(seen).toEqual([]);
  ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await act(async () => button("Delete").click());
  expect(seen).toEqual([{ id: shown.id, updatedAt: shown.updatedAt }]);
  expect(ask).toHaveBeenCalledWith(expect.stringMatching(/changed meanwhile.*By an agent/), expect.anything());
  expect(notes).toContain(newer);
  // The new version is on the screen by now, so this is about that one.
  ask.mockResolvedValueOnce(true);
  await act(async () => button("Delete").click());
  expect(seen.at(-1)).toEqual({ id: shown.id, updatedAt: newer.updatedAt });
  expect(ask).toHaveBeenCalledTimes(4);
  expect(notes).not.toContain(newer);
});

it("a note that changes while the question about it is open is asked about again, but not for what this editor saved", async () => {
  const works = invoke.getMockImplementation()!;
  const shown = notes.find((note) => note.title === "Plain note")!;
  invoke.mockImplementation(async (command: string, args?: any) => {
    if (command !== "notes_delete") return works(command, args);
    const now = notes.find((note) => note.id === args.id)!;
    if (now.updatedAt !== args.updatedAt) throw "This note changed since you saw it.";
    notes = notes.filter((note) => note !== now);
  });
  const there = () => notes.find((note) => note.id === shown.id);
  const elsewhere = async (change: Partial<Note>) => {
    notes = notes.map((note) => (note.id === shown.id ? { ...note, ...change, updatedAt: note.updatedAt + 1 } : note));
    await act(async () => void window.dispatchEvent(new Event(NOTES_CHANGED_EVENT)));
  };
  let answer!: (yes: boolean) => void;
  const open = () => ask.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
  const title = () => container.querySelector<HTMLInputElement>('[aria-label="Note title"]')!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title(), value);
      title().dispatchEvent(new Event("input", { bubbles: true }));
    });
  await render();
  await act(async () => [...container.querySelectorAll<HTMLElement>("ul.flex-col.gap-0\\.5 button")].find((row) => row.textContent?.includes("Plain note"))!.click());
  ask.mockReset();

  // Another window saves, and the list here shows it, before the Yes.
  open();
  await act(async () => button("Delete").click());
  await elsewhere({ title: "By another window" });
  expect(title().value).toBe("By another window");
  ask.mockResolvedValueOnce(false);
  await act(async () => answer(true));
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenLastCalledWith(expect.stringMatching(/changed meanwhile.*By another window/), expect.anything());
  expect(there()).toBeDefined();

  // Both: the save from here is not what was asked about any more either.
  open();
  await type("Mine");
  await act(async () => button("Delete").click());
  await elsewhere({ body: "theirs" });
  await act(async () => flushPendingSaves());
  expect(there()).toMatchObject({ title: "Mine", body: "theirs" });
  ask.mockResolvedValueOnce(false);
  await act(async () => answer(true));
  expect(ask).toHaveBeenCalledTimes(4);
  expect(there()).toBeDefined();

  // Only what this editor saves.
  open();
  await type("Mine again");
  await act(async () => button("Delete").click());
  await act(async () => flushPendingSaves());
  expect(there()).toMatchObject({ title: "Mine again" });
  await act(async () => answer(true));
  expect(ask).toHaveBeenCalledTimes(5);
  expect(there()).toBeUndefined();
});
