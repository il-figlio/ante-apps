import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { deleteSession, getSession, readSession, saveChat, settleSaves, shouldPersistSession, upsertSession } from "../data/sessionStore";
import { rememberLoadedSession, SESSION_LOAD_CACHE_LIMIT, SESSION_LOAD_CACHE_MAX_BYTES, takeLoadedSession } from "../data/sessionCache";
import { newSession, type Block, type Session } from "./session";
import { saveFailure } from "./saveHealth";
import { startSessionSaves } from "./sessionSaves";
import { forgetUnsaved, holdUnsaved, unsavedChat, unsavedChats, updateUnsaved } from "./unsavedChats";

let disk: Record<string, Session>;
/** Each write waits here for its outcome. */
let writes: { session: Session; end: (error?: string) => Promise<void> }[];
let manual: boolean;

const chat = (id: string, text: string, over: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/w"),
  id,
  blocks: [{ id: "u", role: "user", text }],
  ...over,
});
const said = (session: Session | null | undefined) => session?.blocks.at(-1)?.text;
/** What opening a closed chat does. */
const open = async (cache: Map<string, Session>, id: string) => takeLoadedSession(cache, id) ?? (await readSession(id));

beforeEach(() => {
  disk = {};
  writes = [];
  manual = true;
  mocks.invoke.mockImplementation((command: string, args: { session: Session; sessionId: string }) => {
    if (command === "session_get") return Promise.resolve(disk[args.sessionId] ?? null);
    if (command !== "session_upsert") return Promise.resolve(null);
    const store = () => (disk[args.session.id] = structuredClone({ createdAt: 1, updatedAt: 1, ...args.session }));
    if (!manual) return Promise.resolve(store());
    return new Promise((resolve, reject) => {
      writes.push({
        session: args.session,
        end: async (error) => {
          if (error) reject(new Error(error));
          else resolve(store());
          await new Promise((done) => setTimeout(done, 0));
        },
      });
    });
  });
});
afterEach(() => {
  for (const { id } of unsavedChats()) forgetUnsaved(id);
});
const started = (count: number) => vi.waitFor(() => expect(writes).toHaveLength(count));

it("a closed chat is opened again as it was, however large, while its save is under way and after it failed", async () => {
  const words = "x".repeat(SESSION_LOAD_CACHE_MAX_BYTES / 2 + 1);
  for (const newest of ["newest", words]) {
    const cache = new Map<string, Session>();
    disk.a = chat("a", "old");
    const closing = chat("a", newest);
    rememberLoadedSession(cache, closing);
    const save = saveChat(closing).catch(() => undefined);
    await started(1);
    expect(said(await open(cache, "a"))).toBe(newest);
    // Six others are opened and closed in between, which pushes it out of the cache.
    for (let n = 0; n < SESSION_LOAD_CACHE_LIMIT; n += 1) rememberLoadedSession(cache, chat(`o${n}`, "other"));
    await writes[0].end("disk full");
    await save;
    expect(saveFailure()).toBe("disk full");
    // Nor does an older copy in the cache count.
    rememberLoadedSession(cache, chat("a", "older"));
    expect(said(await open(cache, "a"))).toBe(newest);
    expect(said(await getSession("a"))).toBe(newest);
    // Opened again and changed, the newest is what is tried, not the copy that failed.
    holdUnsaved(chat("a", `${newest} and more`));
    writes = [];
    const settled = settleSaves();
    await started(1);
    expect(said(writes[0].session)).toBe(`${newest} and more`);
    await writes[0].end();
    await settled;
    expect(saveFailure()).toBeNull();
    expect(unsavedChat("a")).toBeUndefined();
    expect(said(await open(cache, "a"))).toBe(`${newest} and more`);
    writes = [];
  }
});

it("only a write of the same or a newer copy lets go of what is held", async () => {
  const older = chat("a", "older");
  const newer = chat("a", "newer");
  holdUnsaved(older);
  const first = saveChat(older);
  await started(1);
  holdUnsaved(newer);
  // An older copy does not take its place.
  holdUnsaved(older);
  await writes[0].end();
  await first;
  expect(unsavedChat("a")).toBe(newer);
  // A direct write of something else does not either; one with the same content does.
  const other = upsertSession(chat("a", "from elsewhere"));
  await started(2);
  await writes[1].end();
  await other;
  expect(unsavedChat("a")).toBe(newer);
  const same = upsertSession({ ...newer });
  await started(3);
  await writes[2].end();
  await same;
  expect(unsavedChat("a")).toBeUndefined();
});

it("settling waits for a save that has not failed yet, tries once more, and says what is left", async () => {
  void saveChat(chat("a", "a")).catch(() => undefined);
  await started(1);
  let settled: unknown = "waiting";
  const settling = settleSaves().then(
    () => (settled = "saved"),
    (error: Error) => (settled = error.message),
  );
  await new Promise((done) => setTimeout(done, 5));
  expect(settled).toBe("waiting");
  await writes[0].end("disk full");
  await started(2);
  expect(settled).toBe("waiting");
  await writes[1].end("still full");
  await settling;
  expect(settled).toBe("still full");
  expect(said(unsavedChat("a"))).toBe("a");
});

it("a chat is held from the change on, saved when it leaves the window, and let go when it is deleted", async () => {
  let live = [chat("a", "one"), chat("b", "one"), chat("empty", "", { blocks: [] })];
  let changed = () => {};
  const persist = vi.fn((session: Session) => void saveChat(session).catch(() => undefined));
  const stop = startSessionSaves({
    sessions: () => live,
    subscribe: (listener) => {
      changed = listener;
      return () => undefined;
    },
    visibleIds: () => new Set(["a", "b"]),
    skip: () => false,
    shouldPersist: shouldPersistSession,
    lastUserBlockId: () => "u",
    persist,
    memory: { observed: new Map(), pending: new Set(), lastPersisted: new Map(), lastBoundProvider: new Map(), lastUserBlock: new Map() },
  });
  expect(unsavedChat("empty")).toBeUndefined();
  await started(2);
  for (const write of [...writes]) await write.end();
  expect(unsavedChats()).toEqual([]);
  const blocks: Block[] = [{ id: "u", role: "user", text: "two" }];
  live = live.map((session) => (session.id === "a" ? { ...session, busy: true, blocks } : session));
  persist.mockClear();
  changed();
  // Visible and replying: its save waits, but it is held.
  expect(persist).not.toHaveBeenCalled();
  expect(said(unsavedChat("a"))).toBe("two");
  // As read from the disk, no turn is running.
  expect((await readSession("a"))?.busy).toBe(false);
  live = live.filter((session) => session.id !== "a");
  changed();
  expect(persist).toHaveBeenCalledTimes(1);
  await started(3);
  await writes[2].end("disk full");
  manual = false;
  const moved = updateUnsaved((session) => (session.id === "a" ? { ...session, cwd: "/moved" } : session));
  expect(moved.map((session) => session.id)).toEqual(["a"]);
  expect((await getSession("a"))?.cwd).toBe("/moved");
  await deleteSession("a");
  expect(unsavedChat("a")).toBeUndefined();
  expect(saveFailure()).toBeNull();
  stop();
});

it("a picture that has no file is saved with the chat, in a draft too, until it has one", async () => {
  manual = false;
  const shot = { id: "f", name: "shot.png", mimeType: "image/png", kind: "image" as const, size: 3, data: "AAAA" };
  const draft = (over: object) =>
    chat("p", "look", { blocks: [{ id: "d", role: "user", text: "look", draft: true, attachments: [{ ...shot, ...over }] }] });
  await saveChat(draft({}));
  const read = await readSession("p");
  expect(read?.blocks[0]).toMatchObject({ draft: true, attachments: [{ name: "shot.png", data: "AAAA" }] });
  await saveChat(draft({ path: "/kept/shot.png" }));
  expect((await readSession("p"))?.blocks[0].attachments?.[0]).toMatchObject({ path: "/kept/shot.png" });
  expect((await readSession("p"))?.blocks[0].attachments?.[0].data).toBeUndefined();
});
