import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { getSession, persistFingerprint, shouldPersistSession, upsertSession } from "../data/sessionStore";
import { STREAM_CHECKPOINT_MS, startStreamCheckpoints } from "./saveHealth";
import { SAVE_DELAY_MS, startSessionSaves, type SaveMemory } from "./sessionSaves";
import { newSession, type Session } from "./session";

let disk: Record<string, unknown>;
let live: Session[];
let changed: () => void;
let stop: Array<() => void>;
let memory: SaveMemory;
let discarded: string[] = [];
const persisted = new Map<string, string>();

const persist = (session: Session) => {
  const fingerprint = persistFingerprint(session);
  if (persisted.get(session.id) === fingerprint) return;
  void upsertSession(session).then(() => persisted.set(session.id, fingerprint));
};
const set = (update: (session: Session) => Session) => {
  live = live.map(update);
  changed();
};
const reply = (text: string) =>
  set((session) => ({
    ...session,
    blocks: [...session.blocks.slice(0, 1), { id: "a", role: "assistant", text }],
  }));

beforeEach(() => {
  vi.useFakeTimers();
  disk = {};
  persisted.clear();
  const { id } = newSession("claude", "/w");
  live = [{ ...newSession("claude", "/w"), id }];
  mocks.invoke.mockImplementation(async (command: string, args: { session?: { id: string }; sessionId?: string }) => {
    if (command === "session_upsert") {
      disk[args.session!.id] = structuredClone({ createdAt: 1, updatedAt: 1, ...args.session });
      return disk[args.session!.id];
    }
    if (command === "session_get") return disk[args.sessionId!] ?? null;
    return null;
  });
  memory = { observed: new Map(), pending: new Set(), lastPersisted: persisted, lastBoundProvider: new Map(), lastUserBlock: new Map() };
  stop = [
    startSessionSaves({
      sessions: () => live,
      subscribe: (listener) => {
        changed = listener;
        return () => undefined;
      },
      visibleIds: () => new Set(live.map((session) => session.id)),
      skip: () => false,
      shouldPersist: shouldPersistSession,
      lastUserBlockId: (session) => session.blocks.filter((block) => block.role === "user").pop()?.id,
      persist,
      discard: (id) => void discarded.push(id),
      memory,
    }),
    startStreamCheckpoints(() => live, persist),
  ];
});
afterEach(() => {
  for (const end of stop) end();
  vi.useRealTimers();
});

const begin = async () => {
  set((session) => ({ ...session, busy: true, blocks: [{ id: "u", role: "user", text: "Go" }] }));
  // The provider binds while the first words arrive, so a save is waiting from here on.
  set((session) => ({ ...session, providerSessionId: "p-1" }));
  await vi.advanceTimersByTimeAsync(10);
};

it("a pause in a long reply does not put back an older copy of the chat", async () => {
  await begin();
  const id = live[0].id;
  // Words keep coming, so the waiting save never gets its quiet moment until after a checkpoint.
  let text = "";
  for (let at = 0; at < STREAM_CHECKPOINT_MS + 1_000; at += 200) {
    reply((text += "word "));
    if (at === 4_000)
      set((session) => ({
        ...session,
        queuedMessages: [{ id: "q", text: "And then this", attachments: [] }],
        queueStatus: "active",
      }));
    await vi.advanceTimersByTimeAsync(200);
  }
  await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
  // The window crashes here, and the chat is opened again.
  const reopened = (await getSession(id))!;
  expect(reopened.blocks.map((block) => block.text)).toEqual(["Go", text]);
  expect(reopened.queuedMessages?.map((message) => message.text)).toEqual(["And then this"]);
});

it("a chat that was closed or is being deleted is not written by a save that was waiting", async () => {
  await begin();
  mocks.invoke.mockClear();
  live = [];
  changed();
  await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(memory.pending.size).toBe(0);
});

it("a chat that moved while its save waited is saved in its new place", async () => {
  await begin();
  live = live.map((session) => ({ ...session, cwd: "/moved" }));
  await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
  expect((await getSession(live[0].id))!.cwd).toBe("/moved");
});

it("removing the queued message that a chat was saved for removes what was saved", async () => {
  discarded = [];
  set((session) => ({ ...session, queuedMessages: [{ id: "q", text: "Refused late", attachments: [] }], queueStatus: "paused" }));
  await vi.advanceTimersByTimeAsync(10);
  expect((await getSession(live[0].id))?.queuedMessages).toHaveLength(1);
  set((session) => ({ ...session, queuedMessages: undefined, queueStatus: undefined }));
  expect(discarded).toEqual([live[0].id]);
  expect(memory.pending.size).toBe(0);
});
