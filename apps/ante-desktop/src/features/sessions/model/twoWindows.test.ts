import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn() }));

import { newSession, type Session } from "./session";

/** What the backend keeps (`session_store.rs`, `window_owner.rs`), for windows that each have their own modules. */
let disk: Record<string, Session>;
let open: Record<string, Set<string>>;
let claims: Record<string, Set<string>>;
let broken: boolean;
let writes: string[];
/** `chat_writers.rs`. */
let writers: Record<string, { writes: number; by: string; moved: Record<string, string> }>;
/** The write succeeds, but its window never hears of it. */
let deaf: boolean;
/** Whose session it is said to be (`session_owners.rs`). */
let launches: Record<string, string>;
/** The store cannot be read. */
let unreadable: boolean;
/** Fails the writes for which it says so. */
let failing: (command: string, args: Record<string, never>) => boolean;

const holder = (id: string, except: string) =>
  [...Object.entries(open), ...Object.entries(claims)].find(([label, ids]) => label !== except && ids.has(id))?.[0];

function backend(label: string, command: string, args: Record<string, never>): unknown {
  const id = (args.sessionId ?? (args.session as Session | undefined)?.id) as string;
  switch (command) {
    case "workspace_set_open_sessions":
      open[label] = new Set((args.sessionIds as string[]).filter((one) => !holder(one, label)));
      return null;
    case "workspace_claim_session":
      if (holder(id, label)) return false;
      (claims[label] ??= new Set()).add(id);
      for (const other of Object.keys(windows)) if (other !== label) windows[other].claimed.noteClaimedElsewhere(id);
      return true;
    case "workspace_end_claim":
      claims[label]?.delete(id);
      return null;
    case "session_get":
      if (unreadable) throw new Error("not readable");
      return disk[id] ? { ...structuredClone(disk[id]), writes: writers[id]?.writes ?? 0 } : null;
    case "session_rebase_project":
      for (const chat of Object.values(disk))
        if (chat.cwd === args.fromCwd) {
          chat.cwd = args.toCwd;
          writer(chat.id).moved[args.fromCwd] = args.toCwd;
        }
      return null;
    case "session_set_archived": {
      if (args.folder !== undefined && disk[id] && disk[id].cwd !== args.folder) return disk[id].cwd;
      (disk[id] as Session & { archived?: boolean }).archived = args.archived;
      return null;
    }
    case "session_upsert":
    case "session_set_title":
    case "session_delete": {
      writes.push(`${label} ${command}`);
      if (broken || failing(command, args)) throw new Error("disk full");
      const only = (args.only ?? {}) as { folder?: string; known?: number; ownBefore?: boolean; seen?: number };
      if (only.folder !== undefined && disk[id] && disk[id].cwd !== only.folder)
        return { writes: writer(id).writes, cwd: disk[id].cwd };
      if (holder(id, label)) throw new Error("this chat is open in another window");
      const known = args.known as number | undefined;
      const chat = writer(id);
      const changed = new Error("this chat was changed or deleted in another window");
      if (command === "session_set_title") return void (disk[id] = { ...disk[id], title: args.title });
      if (command === "session_delete") {
        if (only.known !== undefined && only.known !== chat.writes && !(only.ownBefore && chat.by === label)) throw changed;
        if (only.seen !== undefined && disk[id] && chat.writes > 0 && chat.by !== label && only.seen !== chat.writes)
          return { writes: chat.writes, cwd: null, changed: disk[id].title };
        delete disk[id];
        chat.moved = {};
      } else {
        if (chat.writes > 0 && chat.by !== label && known !== chat.writes) throw changed;
        const session = structuredClone(args.session as Session);
        disk[id] = { ...session, cwd: chat.moved[session.cwd] ?? session.cwd };
      }
      chat.writes++;
      chat.by = label;
      if (deaf) throw new Error("no answer");
      return command === "session_delete" ? { writes: chat.writes, cwd: null } : { ...disk[id], createdAt: 1, updatedAt: 1, writes: chat.writes };
    }
    case "session_note_launch":
      writes.push(`${label} ${command}`);
      if (failing(command, args)) throw new Error("not recorded");
      launches[args.sessionId] = args.anteId;
      return null;
    case "ante_session_get":
      return null;
    case "ante_session_page":
      if (failing(command, args)) throw new Error("not readable");
      return pages[`${args.before}`] ?? { blocks: [], before: null, hasNewer: false };
    default:
      return null;
  }
}

const writer = (id: string) => (writers[id] ??= { writes: 0, by: "", moved: {} });

/** Of an Ante's conversation, by where each ends. */
let pages: Record<string, { blocks: Session["blocks"]; before: number | null; hasNewer: boolean }> = {};

type Window = {
  store: typeof import("../data/sessionStore");
  held: typeof import("./unsavedChats");
  claimed: typeof import("./windowSessions");
  health: typeof import("./saveHealth");
  live: Set<string>;
};
let windows: Record<string, Window>;

async function openWindow(label: string): Promise<Window> {
  vi.resetModules();
  mocks.invoke = vi.fn(async (command: string, args: Record<string, never>) => backend(label, command, args ?? {}));
  // A window of an earlier test may still try a failed save again. It gets no answer, and changes nothing here.
  const [answer, mine] = [mocks.invoke, test];
  const invoke = (command: string, args: unknown) => (mine === test ? answer(command, args) : new Promise(() => undefined));
  vi.doMock("@tauri-apps/api/core", () => ({ invoke }));
  const window: Window = {
    store: await import("../data/sessionStore"),
    held: await import("./unsavedChats"),
    claimed: await import("./windowSessions"),
    health: await import("./saveHealth"),
    live: new Set(),
  };
  windows[label] = window;
  await window.claimed.reportOpenSessions(() => [...window.live]);
  return window;
}

const chat = (id: string, text: string, over: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/w"),
  id,
  blocks: [{ id: "u", role: "user", text }],
  ...over,
});
const copies = () => Object.values(disk).filter((one) => /^app-.*copy-/.test(one.id));
const settled = () => new Promise((done) => setTimeout(done, 0));

let test = 0;
beforeEach(() => {
  test++;
  disk = {};
  pages = {};
  open = {};
  claims = {};
  windows = {};
  writes = [];
  broken = false;
  writers = {};
  deaf = false;
  unreadable = false;
  launches = {};
  failing = () => false;
});

it("renaming a closed chat writes its title only, and a failed rename leaves nothing that could replace a newer chat", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  disk.c = chat("c", "old", { title: "Old" });
  const rename = (title: string) => a.claimed.withSessionClaim("c", () => a.store.renameClosedChat("c", title));
  broken = true;
  await expect(rename("New")).rejects.toThrow("disk full");
  broken = false;
  // The other window opens it, saves more, and closes it.
  await b.claimed.withSessionClaim("c", async () => void b.live.add("c"));
  await b.store.saveChat(chat("c", "newer"));
  b.live.clear();
  await b.claimed.reportOpenSessions(() => []);
  a.health.retryFailedSaves();
  await a.store.settleSaves();
  expect(disk.c.blocks[0].text).toBe("newer");
  writes = [];
  await rename("New");
  expect([disk.c.title, disk.c.blocks[0].text]).toEqual(["New", "newer"]);
  expect(writes).toEqual(["a session_set_title"]);
});

it("a chat with something unsaved belongs to this window until it is saved, also when it was never open here", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  disk.c = chat("c", "old");
  broken = true;
  await a.store.saveChat(chat("c", "only here")).catch(() => undefined);
  await settled();
  expect(await b.claimed.withSessionClaim("c", async () => "opened")).toBeNull();
  broken = false;
  await a.store.settleSaves();
  await a.claimed.reportOpenSessions(() => []);
  expect(await b.claimed.withSessionClaim("c", async () => (await b.store.readSession("c"))!.blocks[0].text)).toBe("only here");
});

it("what is unsaved of a chat that another window took all the same is not saved over theirs", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  disk.c = chat("c", "old");
  broken = true;
  await a.store.saveChat(chat("c", "older")).catch(() => undefined);
  await settled();
  // As if the first window had not yet said that it holds it.
  open.a = new Set();
  expect(await b.claimed.withSessionClaim("c", async () => "opened")).toBe("opened");
  broken = false;
  await b.store.saveChat(chat("c", "newer"));
  a.health.retryFailedSaves();
  await a.store.settleSaves();
  expect(disk.c.blocks[0].text).toBe("newer");
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["older"]);
});

it("a discarded draft does not come back when its first save fails, and its removal is tried again", async () => {
  const a = await openWindow("a");
  disk.d = chat("d", "draft");
  broken = true;
  const save = a.store.saveChat(chat("d", "draft, longer")).catch(() => undefined);
  const discard = a.store.discardDraftSessionRecord("d");
  await Promise.all([save, discard]);
  // Said, not swallowed.
  expect(a.health.saveFailure()).toBe("disk full");
  expect(a.held.unsavedChats()).toEqual([]);
  broken = false;
  await a.store.settleSaves();
  expect(disk.d).toBeUndefined();
  expect(a.health.saveFailure()).toBeNull();
  expect(writes.slice(-1)).toEqual(["a session_delete"]);
});

it("a removal that failed does not take away what was written in the chat since", async () => {
  const a = await openWindow("a");
  disk.d = chat("d", "draft");
  broken = true;
  await a.store.discardDraftSessionRecord("d");
  broken = false;
  await a.store.saveChat(chat("d", "a new message"));
  a.health.retryFailedSaves();
  await a.store.settleSaves();
  expect(disk.d.blocks[0].text).toBe("a new message");
});

it("deleting several chats ends what is held of each, and says how many are left", async () => {
  const a = await openWindow("a");
  broken = true;
  await a.store.saveChat(chat("never-saved", "x")).catch(() => undefined);
  await expect(a.store.deleteChats(["never-saved", "s"])).rejects.toThrow("2 of 2 conversations could not be deleted: disk full");
  broken = false;
  await a.store.deleteChats(["never-saved", "s"]);
  a.health.retryFailedSaves();
  await a.store.settleSaves();
  expect(disk).toEqual({});
  expect(a.held.unsavedChats()).toEqual([]);
});

it("a failed discard does not delete what another window wrote in the chat since, nor a chat it has open", async () => {
  for (const wrote of [true, false]) {
    const [a, b] = [await openWindow("a"), await openWindow("b")];
    disk.d = chat("d", "draft");
    broken = true;
    await a.store.discardDraftSessionRecord("d");
    broken = false;
    await b.claimed.withSessionClaim("d", async () => {
      expect((await b.store.readSession("d"))?.blocks[0].text).toBe("draft");
      b.live.add("d");
    });
    if (wrote) {
      await b.store.saveChat(chat("d", "b's message"));
      b.live.clear();
    }
    await b.claimed.reportOpenSessions(() => [...b.live]);
    a.health.retryFailedSaves();
    await a.store.settleSaves();
    expect(disk.d.blocks[0].text).toBe(wrote ? "b's message" : "draft");
    // It is over, not tried for ever.
    expect(a.health.saveFailure()).toBeNull();
    open = {};
    claims = {};
    writers = {};
  }
});

it("a save that writes nothing does not end a discard that is still to be tried again", async () => {
  const a = await openWindow("a");
  disk.d = chat("d", "draft");
  broken = true;
  await a.store.discardDraftSessionRecord("d");
  broken = false;
  expect(await a.store.upsertSession(chat("d", "", { blocks: [] }))).toBeNull();
  a.health.retryFailedSaves();
  await a.store.settleSaves();
  expect(disk.d).toBeUndefined();
});

it("an earlier write of the same content does not count for a later one that fails", async () => {
  const a = await openWindow("a");
  const first = chat("c", "text", { title: "A" });
  let upserts = 0;
  failing = (command) => command === "session_upsert" && ++upserts === 3;
  await Promise.allSettled([a.store.saveChat(first), a.store.saveChat({ ...first, title: "B" }), a.store.saveChat({ ...first })]);
  expect(disk.c.title).toBe("B");
  expect(a.held.unsavedChat("c")?.title).toBe("A");
  await a.store.settleSaves();
  expect(disk.c.title).toBe("A");
});

it("a chat open in another window is not deleted, and one that was deleted is not brought back by an old copy", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  disk.c = chat("c", "old");
  await b.claimed.withSessionClaim("c", async () => {
    await b.store.readSession("c");
    b.live.add("c");
  });
  await b.claimed.reportOpenSessions(() => [...b.live]);
  await expect(a.store.deleteChats(["c"])).rejects.toThrow("1 of 1 conversations could not be deleted: this chat is open in another window");
  expect(disk.c).toBeDefined();
  b.live.clear();
  await b.claimed.reportOpenSessions(() => []);
  await a.store.deleteChats(["c"]);
  const late = b.store.saveChat(chat("c", "typed in b", { title: "Plans" }));
  await late;
  expect(disk.c).toBeUndefined();
  // It is a chat of its own now, which is said, and nobody who leaves is held up.
  expect(copies()).toMatchObject([{ title: "Plans (copy from another window)", blocks: [{ text: "typed in b" }] }]);
  expect(b.health.savedCopy()).toEqual({ copyId: copies()[0].id, title: "Plans" });
  await b.store.settleSaves();
  expect(b.held.unsavedChats()).toEqual([]);
});

it("a chat of a moved project stays in the new folder when another window saves its copy", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  disk.c = chat("c", "old");
  await b.store.readSession("c");
  await a.store.rebaseProjectSessions("/w", "/moved");
  await b.store.saveChat(chat("c", "more"));
  expect([disk.c.cwd, disk.c.blocks[0].text]).toEqual(["/moved", "more"]);
});

it("a chat closed in one window, changed in another and opened again in the first is saved from there", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  await a.store.saveChat(chat("c", "one"));
  await a.claimed.reportOpenSessions(() => []);
  await b.store.readSession("c");
  await b.store.saveChat(chat("c", "two"));
  await b.claimed.reportOpenSessions(() => []);
  await a.store.upsertSession(chat("c", "one, still"));
  expect(disk.c.blocks[0].text).toBe("two");
  const again = await openWindow("a");
  expect((await again.store.readSession("c"))?.blocks[0].text).toBe("two");
  await again.store.saveChat(chat("c", "three"));
  expect(disk.c.blocks[0].text).toBe("three");
});

it("reopened without a reload, it is saved too", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  await a.store.saveChat(chat("c", "one"));
  await a.claimed.reportOpenSessions(() => []);
  await b.store.readSession("c");
  await b.store.saveChat(chat("c", "two"));
  await b.claimed.reportOpenSessions(() => []);
  expect((await a.store.readSession("c"))?.blocks[0].text).toBe("two");
  await a.store.saveChat(chat("c", "three"));
  expect(disk.c.blocks[0].text).toBe("three");
});

it("no ordinary save is refused: a new chat, a reply with more behind it, a lost answer, a title from elsewhere", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  await a.store.saveChat(chat("new", "first"));
  // Checkpoints of a reply, and a queued message behind them, none waiting for the one before.
  await Promise.all(["f", "fi", "fin"].map((text) => a.store.saveChat(chat("new", text, { busy: true }))));
  deaf = true;
  await a.store.saveChat(chat("new", "unheard")).catch(() => undefined);
  deaf = false;
  await a.store.saveChat(chat("new", "heard"));
  await a.claimed.reportOpenSessions(() => []);
  await b.store.renameClosedChat("new", "Named in b");
  await a.store.saveChat(chat("new", "last"));
  expect(disk.new.blocks[0].text).toBe("last");
  // A window that never read a chat may save it only while no other window has.
  disk.old = chat("old", "from an earlier run");
  await b.store.saveChat(chat("old", "b"));
  await b.claimed.reportOpenSessions(() => []);
  await a.store.saveChat(chat("old", "a"));
  expect(disk.old.blocks[0].text).toBe("b");
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["a"]);
});

/** B changes the chat while A still has something of it that is not on disk. */
async function changedInB(text = "two"): Promise<[Window, Window]> {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  await a.store.saveChat(chat("c", "one"));
  await a.claimed.reportOpenSessions(() => []);
  await b.store.readSession("c");
  await b.store.saveChat(chat("c", text));
  await b.claimed.reportOpenSessions(() => []);
  return [a, b];
}

it("what a refused chat gets later goes to the same copy, until it is opened here anew", async () => {
  const [a] = await changedInB();
  const queuedMessages = [{ id: "q", text: "later", attachments: [], origin: "phone" as const }];
  await a.store.saveChat(chat("c", "mine", { providerSessionId: "p-1", busy: true, queuedMessages, queueStatus: "active" }));
  await a.store.saveChat(chat("c", "mine, longer", { providerSessionId: "p-1", queuedMessages, queueStatus: "active" }));
  expect(copies()).toHaveLength(1);
  expect(copies()[0]).toMatchObject({ blocks: [{ text: "mine, longer" }], queueStatus: "paused", queuedMessages: [{ text: "later", origin: "phone" }] });
  // Two windows must not drive one conversation of the provider.
  expect(copies()[0].providerSessionId).toBeUndefined();
  expect(a.store.isSaveRefused("c")).toBe(true);
  await a.store.releaseRefused("c");
  expect((await a.store.readSession("c"))?.blocks[0].text).toBe("two");
  await a.store.saveChat(chat("c", "three"));
  expect(disk.c.blocks[0].text).toBe("three");
  expect(copies()).toHaveLength(1);
});

it("a copy that cannot be saved is kept and tried again when the chat is opened anew, also a deleted one", async () => {
  for (const gone of [false, true]) {
    const [a, b] = await changedInB();
    if (gone) await b.store.deleteChats(["c"]);
    failing = (command, args) => command === "session_upsert" && (args.session as Session).id !== "c";
    await a.store.saveChat(chat("c", "only here")).catch(() => undefined);
    await a.store.releaseRefused("c");
    expect((await a.store.readSession("c"))?.blocks[0].text).toBe(gone ? undefined : "two");
    await settled();
    expect(a.held.unsavedChats().map((held) => held.blocks[0].text)).toEqual(["only here"]);
    await expect(a.store.settleSaves()).rejects.toThrow("disk full");
    failing = () => false;
    await a.store.settleSaves();
    expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["only here"]);
    [disk, open, claims, writers] = [{}, {}, {}, {}];
  }
});

it("no copy is made of what the saved chat has as well, and one is when it cannot be read", async () => {
  const [a] = await changedInB("one, and more");
  await a.store.saveChat(chat("c", "one", { title: "Another title" }));
  expect(copies()).toEqual([]);
  expect(a.held.unsavedChats()).toEqual([]);
  expect(a.health.savedCopy()).toBeNull();
  await a.store.releaseRefused("c");
  const [again] = await changedInB("one, and more");
  unreadable = true;
  await again.store.saveChat(chat("c", "one"));
  unreadable = false;
  expect(copies()).toHaveLength(1);
});

it("a copy is made for every choice in a waiting message, also an edit that was left open", async () => {
  const file = { id: "f1", name: "a.txt", kind: "file" as const, mimeType: "text/plain", size: 1, path: "/tmp/a.txt" };
  const waiting = { id: "q", text: "Delete the old logs", attachments: [file], origin: "desktop" as const, intent: "default" as const };
  const left = async (mine: object) => {
    [disk, open, claims, writers] = [{}, {}, {}, {}];
    const [a, b] = [await openWindow("a"), await openWindow("b")];
    const before = chat("c", "one", { queuedMessages: [waiting], queueStatus: "paused" });
    await a.store.saveChat(before);
    await a.claimed.reportOpenSessions(() => []);
    await b.store.readSession("c");
    await b.store.saveChat({ ...before, title: "Changed there" });
    await b.claimed.reportOpenSessions(() => []);
    // Quit saves the chat once more, and that is refused.
    await a.store.saveChat({ ...before, queuedMessages: [{ ...waiting, ...mine }] });
    await a.store.settleSaves();
    const cold = await openWindow("cold");
    return Promise.all(copies().map(async ({ id }) => (await cold.store.readSession(id))?.queuedMessages?.[0]));
  };
  expect(await left({})).toEqual([]);
  expect(await left({ openEdit: "Delete the old logs" })).toEqual([]);
  expect(await left({ openEdit: "Only list the old logs" })).toMatchObject([{ text: "Only list the old logs" }]);
  expect(await left({ intent: "plan" })).toMatchObject([{ intent: "plan" }]);
  expect(await left({ attachments: [{ ...file, id: "f2", name: "b.txt" }] })).toMatchObject([{ attachments: [{ name: "b.txt" }] }]);
});

it("a copy that is opened itself is not written over by the chat it came from", async () => {
  const [a] = await changedInB();
  await a.store.saveChat(chat("c", "mine"));
  const first = copies()[0].id;
  await a.store.readSession(first);
  await a.store.saveChat({ ...chat(first, "gone on in the copy") });
  await a.store.saveChat(chat("c", "mine, longer"));
  expect(disk[first].blocks[0].text).toBe("gone on in the copy");
  expect(copies().map((copy) => copy.blocks[0].text).sort()).toEqual(["gone on in the copy", "mine, longer"]);
});

it("a project that is deleted or archived does not take a chat that another window moved out of it", async () => {
  for (const how of ["deleteChats", "archiveChats"] as const) {
    const [a, b] = [await openWindow("a"), await openWindow("b")];
    disk.c = chat("c", "old");
    disk.here = chat("here", "stays in /w");
    await b.store.readSession("c");
    await a.store.rebaseProjectSessions("/w", "/moved");
    disk.here.cwd = "/w";
    broken = true;
    await b.store.saveChat(chat("c", "more")).catch(() => undefined);
    broken = false;
    await b.store[how](["c", "here"], "/w");
    await b.store.settleSaves();
    expect([disk.c.cwd, disk.c.blocks[0].text, "archived" in disk.c]).toEqual(["/moved", "more", false]);
    if (how === "deleteChats") expect(disk.here).toBeUndefined();
    else expect(disk.here).toMatchObject({ archived: true });
    [disk, open, claims, writers] = [{}, {}, {}, {}];
  }
});

it("a draft is discarded although the answer to its save was lost, but not after another window wrote", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  deaf = true;
  await a.store.saveChat(chat("d", "draft")).catch(() => undefined);
  deaf = false;
  await a.store.discardDraftSessionRecord("d");
  expect(disk.d).toBeUndefined();
  deaf = true;
  await a.store.saveChat(chat("e", "draft")).catch(() => undefined);
  deaf = false;
  open.a = new Set();
  await b.store.readSession("e");
  await b.store.saveChat(chat("e", "b's message"));
  await b.claimed.reportOpenSessions(() => []);
  await a.store.discardDraftSessionRecord("e");
  expect(disk.e.blocks[0].text).toBe("b's message");
});

it("a copy of an Ante's conversation is recorded as an Ante's before it is saved, and not saved when it cannot be", async () => {
  const [a] = await changedInB();
  const { isAnteCopy } = await import("./refusedChats");
  const mine = chat("c", "mine", { anteTranscript: { before: 7, hasNewer: false } as Session["anteTranscript"] });
  a.held.holdUnsaved(mine);
  a.store.refuseSaves("c");
  failing = (command) => command === "session_note_launch";
  await a.store.upsertSession(mine).catch(() => undefined);
  expect(copies()).toEqual([]);
  failing = () => false;
  writes = [];
  await a.store.upsertSession(mine);
  expect(copies()).toHaveLength(1);
  const [copy] = copies();
  expect(isAnteCopy(copy.id)).toBe(true);
  expect(launches).toEqual({ [copy.id]: "unknown" });
  expect(writes).toEqual(["a session_note_launch", "a session_upsert"]);
  expect(copy.anteTranscript).toBeUndefined();
  // Its first line says that the rest is not in it.
  expect(copy.blocks[0]).toMatchObject({ role: "system", text: expect.stringContaining("Only the last part of this conversation") });
});

it("a copy keeps where each message came from and who wrote it", async () => {
  const [a] = await changedInB();
  const blocks = [{ id: "u", role: "user" as const, text: "from a phone", origin: "phone" as const, verbatim: true }];
  await a.store.saveChat(chat("c", "", { blocks }));
  expect(copies()[0].blocks).toMatchObject(blocks);
  expect(copies()[0].blocks).toHaveLength(1);
});

it("a rename says what came of it", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  const { renameChat } = await import("./renameChat");
  const { isAfterSubmit } = await import("../../mobile/model/afterSubmit");
  const app = { open: (): Session | undefined => undefined, show: vi.fn(), persist: b.store.saveChat };
  disk.c = chat("c", "x", { title: "Old" });
  await renameChat("c", "New", app);
  expect(disk.c.title).toContain("New");
  await expect(renameChat("gone", "New", app)).rejects.toThrow("no longer available");
  a.live.add("c");
  await a.claimed.reportOpenSessions(() => [...a.live]);
  await expect(renameChat("c", "Newer", app)).rejects.toThrow("open in another window");
  expect(disk.c.title).toContain("New");
  a.live.clear();
  await a.claimed.reportOpenSessions(() => []);
  broken = true;
  const failed = await renameChat("c", "Newer", app).catch((error: unknown) => error);
  expect([String(failed), isAfterSubmit(failed)]).toEqual([expect.stringContaining("disk full"), false]);
  // On the screen already: nobody can say yet that nothing came of it.
  const unsaved = await renameChat("c", "Newer", { ...app, open: () => disk.c, persist: (s) => b.store.saveChat(s).catch(() => undefined) }).catch((error: unknown) => error);
  expect(isAfterSubmit(unsaved)).toBe(true);
});

it("a save that is still waiting when the chat is opened anew goes to the copy, not over the saved chat", async () => {
  const [a] = await changedInB();
  await a.store.saveChat(chat("c", "mine"));
  const late = a.store.upsertSession(chat("c", "mine, longer"));
  await a.store.releaseRefused("c");
  await late;
  expect((await a.store.readSession("c"))?.blocks[0].text).toBe("two");
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["mine, longer"]);
});

it("a chat that holds only a queued message is saved, and comes back paused with its picture", async () => {
  const a = await openWindow("a");
  const picture = { id: "p", name: "p.png", kind: "image" as const, mimeType: "image/png", size: 3, path: "/tmp/p.png" };
  const queued = [{ id: "q", text: "Refused late", attachments: [picture], error: "The folder is gone." }];
  await a.store.saveChat(chat("c", "", { blocks: [], queuedMessages: queued, queueStatus: "paused" }));
  const later = await openWindow("later");
  expect(await later.store.readSession("c")).toMatchObject({
    queueStatus: "paused",
    queuedMessages: [{ text: "Refused late", attachments: [{ name: "p.png", path: "/tmp/p.png" }] }],
  });
});

it("a save that a deletion skipped is made after all when the deletion fails", async () => {
  const a = await openWindow("a");
  await a.store.saveChat(chat("c", "one"));
  failing = (command) => command === "session_delete";
  const deletion = a.store.deleteSession("c");
  const saved = await a.store.saveChat(chat("c", "one, and more"));
  expect(saved).toBeNull();
  expect(a.held.unsavedChat("c")?.blocks[0].text).toBe("one, and more");
  await expect(deletion).rejects.toThrow("disk full");
  await settled();
  expect(disk.c.blocks[0].text).toBe("one, and more");
  await a.store.settleSaves();
  expect(disk.c.blocks[0].text).toBe("one, and more");
  expect(a.held.unsavedChats()).toEqual([]);
  // One that succeeds takes it along.
  failing = () => false;
  const again = a.store.deleteSession("c");
  await a.store.saveChat(chat("c", "too late"));
  await again;
  await a.store.settleSaves();
  expect([disk.c, a.held.unsavedChats()]).toEqual([undefined, []]);
});

it("a chat that another window went on with is not deleted unasked, and several name the ones that were left", async () => {
  const [a, b] = [await openWindow("a"), await openWindow("b")];
  await a.store.saveChat(chat("c", "one", { title: "Plans" }));
  await a.store.saveChat(chat("d", "one"));
  await b.store.readSession("c");
  await b.store.saveChat(chat("c", "one, and b's", { title: "Plans" }));
  await b.claimed.reportOpenSessions(() => []);
  await expect(a.store.deleteChats(["c", "d"])).rejects.toThrow("1 of 2 conversations could not be deleted: “Plans” changed in another window");
  expect([disk.c.blocks[0].text, disk.d]).toEqual(["one, and b's", undefined]);
  // Being told of it does not let an old copy be saved over it.
  await a.store.saveChat(chat("c", "one, and a's"));
  expect(disk.c.blocks[0].text).toBe("one, and b's");
  await a.claimed.reportOpenSessions(() => []);
  // Changed once more, it is asked about once more.
  await b.store.saveChat(chat("c", "one, and b's, twice", { title: "Plans" }));
  await b.claimed.reportOpenSessions(() => []);
  await expect(a.store.deleteSession("c")).rejects.toBeInstanceOf(a.store.ChangedSinceError);
  await a.store.deleteSession("c");
  expect(disk.c).toBeUndefined();
});

it("reading a copy ahead does not count as opening it", async () => {
  const [a] = await changedInB();
  await a.store.saveChat(chat("c", "mine"));
  await a.store.readSession(copies()[0].id);
  await a.store.saveChat(chat("c", "mine, longer"));
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["mine, longer"]);
});

it("an opened or deleted copy is followed by another one only when there is more to keep", async () => {
  for (const how of ["leaveCopy", "deleteSession"] as const) {
    const [a] = await changedInB();
    await a.store.saveChat(chat("c", "mine"));
    await a.store[how](copies()[0].id);
    const left = copies().length;
    // As at a quit, which saves every open chat.
    await a.store.saveChat(chat("c", "mine"));
    expect(copies()).toHaveLength(left);
    await a.store.saveChat(chat("c", "mine, longer"));
    expect(copies()).toHaveLength(left + 1);
    [disk, open, claims, writers] = [{}, {}, {}, {}];
  }
});

it("the copy of a worker's chat is a chat of its own", async () => {
  const [a, b] = await changedInB();
  await a.store.saveChat(chat("c", "", { orchestrationLeadId: "lead", blocks: [{ id: "u", role: "user", text: "work", orchestrationLeadId: "lead" }] }));
  const [copy] = copies();
  expect(JSON.stringify(copy)).not.toContain('"lead"');
  expect((await b.store.readSession(copy.id))?.orchestrationLeadId).toBeUndefined();
});

it("the copy of an Ante's conversation is not saved without its owner, also after the chat was opened anew", async () => {
  const [a] = await changedInB();
  const mine = chat("c", "mine", { anteTranscript: { before: 7, hasNewer: false } as Session["anteTranscript"] });
  a.held.holdUnsaved(mine);
  a.store.refuseSaves("c");
  failing = (command) => command === "session_note_launch";
  await a.store.upsertSession(mine).catch(() => undefined);
  await a.store.releaseRefused("c");
  await settled();
  expect(copies()).toEqual([]);
  failing = () => false;
  await a.store.settleSaves();
  expect(launches).toEqual({ [copies()[0].id]: "unknown" });
});

it("a rename that is said to have failed does not come later", async () => {
  const a = await openWindow("a");
  disk.c = chat("c", "old", { title: "Old" });
  broken = true;
  await a.store.saveChat(chat("c", "more", { title: "Old" })).catch(() => undefined);
  await expect(a.store.renameClosedChat("c", "New")).rejects.toThrow("disk full");
  broken = false;
  await a.store.settleSaves();
  expect([disk.c.title, disk.c.blocks[0].text]).toEqual(["Old", "more"]);
});

it("what another window added to a copy stays when this one reads the copy for something else", async () => {
  const [a, b] = await changedInB();
  await a.store.saveChat(chat("c", "mine"));
  const { id } = copies()[0];
  await b.store.readSession(id);
  await b.store.saveChat(chat(id, "mine", { blocks: [{ id: "u", role: "user", text: "mine" }, { id: "b", role: "user", text: "B's" }] }));
  await b.claimed.reportOpenSessions(() => []);
  // As a phone does.
  await a.store.readSession(id);
  await a.store.saveChat(chat("c", "mine, longer")).catch(() => undefined);
  await a.store.settleSaves();
  expect(disk[id].blocks.map((block) => block.text)).toEqual(["mine", "B's"]);
  expect(copies().filter((copy) => copy.id !== id).map((copy) => copy.blocks[0].text)).toEqual(["mine, longer"]);
});

it("a copy read ahead, or closed and kept, is not saved over what was added since, though the phone read that", async () => {
  for (const how of ["read ahead", "closed"]) {
    const [a, b] = await changedInB();
    await a.store.saveChat(chat("c", "mine"));
    const { id } = copies()[0];
    const kept = new Set<string>();
    await b.claimed.reportOpenSessions(() => [...b.live], (one) => kept.has(one));
    const early = (await b.store.readSession(id))!;
    if (how === "read ahead") {
      // The other window writes, and a phone reads it, before the copy is put away.
      await a.store.saveChat(chat("c", "mine, longer"));
      await b.store.readSession(id);
      b.store.keptAsRead(early);
    }
    kept.add(id);
    if (how === "closed") {
      await a.store.saveChat(chat("c", "mine, longer"));
      await b.store.readSession(id);
    }
    expect(disk[id].blocks[0].text).toBe("mine, longer");
    await b.store.saveChat({ ...early, blocks: [...early.blocks, { id: "b", role: "user", text: "B's" }] });
    expect(disk[id].blocks.map((block) => block.text), how).toEqual(["mine, longer"]);
    expect(copies().filter((copy) => copy.id !== id).map((copy) => copy.blocks.map((block) => block.text))).toContainEqual(["mine", "B's"]);
    disk = {};
    writers = {};
    open = {};
    claims = {};
  }
});

it("a copy of an Ante's conversation takes the messages that were not loaded, and says so when it cannot", async () => {
  const block = (id: string) => ({ id, role: "user" as const, text: id });
  const ante = (): Session => ({ ...newSession("claude", "/w"), id: "ante-x", title: "Ante", blocks: [block("5")], anteTranscript: { before: 5, firstBlockId: "5" } as Session["anteTranscript"] });
  const a = await openWindow("a");
  pages = { 5: { blocks: [block("3"), block("4")], before: 3, hasNewer: true }, 3: { blocks: [block("1"), block("2")], before: null, hasNewer: true } };
  a.store.refuseSaves("ante-x");
  await a.store.saveChat(ante());
  expect(copies().map((copy) => copy.blocks.map((one) => one.text))).toEqual([["1", "2", "3", "4", "5"]]);
  disk = {};
  // Deleted in the other window, or not readable.
  for (const gone of [true, false]) {
    const b = await openWindow(gone ? "b" : "d");
    failing = (command) => !gone && command === "ante_session_page";
    pages = gone ? {} : pages;
    b.store.refuseSaves("ante-x");
    await b.store.saveChat(ante());
    expect(copies()[0].blocks.map((one) => one.text)).toEqual([expect.stringContaining("Only the last part"), "5"]);
    disk = {};
  }
});

it("reading an open chat for something else does not let an old copy of it be saved over the chat", async () => {
  const [a] = await changedInB();
  await a.claimed.reportOpenSessions(() => ["c"]);
  await a.store.readSession("c");
  await a.store.saveChat(chat("c", "mine"));
  expect(disk.c.blocks[0].text).toBe("two");
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["mine"]);
});

it("of several saves that are refused together, the copy ends with the newest", async () => {
  const [a] = await changedInB();
  const texts = ["one more", "one more, two", "one more, two, three"];
  const saves = texts.slice(0, 2).map((text) => a.store.saveChat(chat("c", text)));
  // Asked for once the first is refused and the second is not yet.
  while (!a.store.isSaveRefused("c")) await Promise.resolve();
  saves.push(a.store.saveChat(chat("c", texts[2])));
  await Promise.all(saves);
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual([texts[2]]);
  expect(a.held.unsavedChat("c")).toBeUndefined();
});

it("an older save still goes into the copy when the newer one failed, and the newer one stays held", async () => {
  const [a] = await changedInB();
  const older = chat("c", "older");
  const newer = chat("c", "older, newer");
  a.held.holdUnsaved(older);
  failing = (command, args) => command === "session_upsert" && (args.session as Session).id !== "c" && (args.session as Session).blocks[0].text === "older, newer";
  a.store.refuseSaves("c");
  await a.store.saveChat(newer).catch(() => undefined);
  await a.store.upsertSession(older);
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["older"]);
  expect(a.held.unsavedChat("c")).toBe(newer);
  failing = () => false;
  await a.store.settleSaves();
  expect(copies().map((copy) => copy.blocks[0].text)).toEqual(["older, newer"]);
});

it("a draft discarded in a refused chat goes from its copy, and the chat itself stays", async () => {
  const [a] = await changedInB();
  await a.store.saveChat(chat("c", "draft"));
  const { id } = copies()[0];
  expect(a.health.savedCopy()?.copyId).toBe(id);
  expect(await a.store.discardDraftSessionRecord("c")).toBe(id);
  expect(copies()).toEqual([]);
  expect(a.health.savedCopy()).toBeNull();
  expect(disk.c.blocks[0].text).toBe("two");
  // What comes next is kept in another one.
  await a.store.saveChat(chat("c", "next"));
  expect(copies().map((copy) => [copy.id === id, copy.blocks[0].text])).toEqual([[false, "next"]]);
});

it("a draft discarded before its save is refused gets no copy, and one in a copy that another window changed stays there", async () => {
  const [a, b] = await changedInB();
  const saving = a.store.saveChat(chat("c", "draft"));
  const discarding = a.store.discardDraftSessionRecord("c");
  await Promise.all([saving, discarding]);
  expect(await discarding).toBeNull();
  expect(copies()).toEqual([]);
  await a.store.saveChat(chat("c", "another"));
  const { id } = copies()[0];
  await b.store.readSession(id);
  await b.store.saveChat(chat(id, "another, B's"));
  await b.claimed.reportOpenSessions(() => []);
  // Reading it, as a phone does, is not having it.
  await a.store.readSession(id);
  expect(await a.store.discardDraftSessionRecord("c")).toBeNull();
  expect(disk[id].blocks[0].text).toBe("another, B's");
  expect(disk.c.blocks[0].text).toBe("two");
});

it("deleting a changed chat after the question leaves no copy, and one that stays is kept as a copy", async () => {
  for (const agreed of [true, false]) {
    const [a] = await changedInB();
    a.held.holdUnsaved(chat("c", "mine"));
    await expect(a.store.deleteSession("c", [], undefined, true)).rejects.toBeInstanceOf(a.store.ChangedSinceError);
    await settled();
    expect(copies()).toEqual([]);
    if (agreed) await a.store.deleteSession("c", [], undefined, true);
    else await a.store.saveHeld("c");
    await a.store.settleSaves();
    expect([!!disk.c, copies().map((copy) => copy.blocks[0].text)]).toEqual(agreed ? [false, []] : [true, ["mine"]]);
    [disk, open, claims, writers] = [{}, {}, {}, {}];
  }
});
