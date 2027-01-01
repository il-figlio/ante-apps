import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "./session";

/** The rules of `window_owner.rs` and `session_store.rs`, over one shared store. */
const app = vi.hoisted(() => {
  const state = {
    sessions: new Map<string, Set<string>>(),
    claims: new Map<string, Set<string>>(),
    disk: new Map<string, { id: string; blocks: { text?: string }[] }>(),
    /** Awaited before a read or a save goes on. */
    slow: new Map<string, Promise<void>>(),
    refused: 0,
  };
  const holder = (id: string, except: string) =>
    [...state.sessions, ...state.claims].some(([label, ids]) => label !== except && ids.has(id));
  const call = async (label: string, command: string, args: Record<string, unknown>) => {
    const id = args.sessionId as string;
    switch (command) {
      case "workspace_set_open_sessions":
        state.sessions.set(label, new Set((args.sessionIds as string[]).filter((open) => !holder(open, label))));
        return;
      case "workspace_claim_session":
        if (holder(id, label)) return false;
        state.claims.set(label, (state.claims.get(label) ?? new Set()).add(id));
        return true;
      case "workspace_end_claim":
        state.claims.get(label)?.delete(id);
        return;
      case "session_get": {
        const record = state.disk.get(id) ?? null;
        await state.slow.get(`${label} get`);
        return record;
      }
      case "session_upsert": {
        await state.slow.get(`${label} save`);
        const session = args.session as { id: string; blocks: { text?: string }[] };
        if (holder(session.id, label)) {
          state.refused++;
          throw "this chat is open in another window, so this window's copy was not saved";
        }
        state.disk.set(session.id, session);
        return { ...session };
      }
    }
  };
  return { state, call };
});
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn() }));

/** One window: its own copy of the modules, and the live set as App keeps it. */
async function openWindow(label: string) {
  vi.resetModules();
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: (command: string, args = {}) => app.call(label, command, args),
  }));
  const windows = await import("./windowSessions");
  const store = await import("../data/sessionStore");
  const { newSession } = await import("./session");
  let live: Session[] = [];
  const report = () => windows.reportOpenSessions(() => live.map((session) => session.id));
  return {
    store,
    report,
    text: () => live[0]?.blocks.map((block) => block.text).join(" "),
    /** `ensureOpenSession` in App.tsx. */
    open: (id: string) =>
      windows.withSessionClaim(id, async () => {
        const loaded = await store.readSession(id);
        if (!loaded) return null;
        live = [...live, loaded];
        void report();
        return loaded;
      }),
    addNew: () => {
      live = [...live, newSession("codex", "/repo")];
      return report();
    },
    say: (id: string, text: string) => {
      live = live.map((session) =>
        session.id === id
          ? { ...session, blocks: [...session.blocks, { id: text, role: "user" as const, text }] }
          : session,
      );
      return store.upsertSession(live.find((session) => session.id === id)!);
    },
    close: (id: string) => {
      live = live.filter((session) => session.id !== id);
      return report();
    },
  };
}

function gate(key: string) {
  let open!: () => void;
  app.state.slow.set(key, new Promise((resolve) => (open = resolve)));
  return () => {
    app.state.slow.delete(key);
    open();
  };
}

const saved = () => app.state.disk.get("s1")!.blocks.map((block) => block.text);
const settle = () => vi.advanceTimersByTimeAsync(1000);

beforeEach(async () => {
  vi.useFakeTimers();
  app.state.sessions.clear();
  app.state.claims.clear();
  app.state.slow.clear();
  app.state.refused = 0;
  const { newSession } = await import("./session");
  app.state.disk.set("s1", {
    ...newSession("codex", "/repo"),
    id: "s1",
    blocks: [{ id: "first", role: "user", text: "first" }],
  } as never);
});
afterEach(() => vi.useRealTimers());

it("keeps a slow-loading chat in one window while unrelated chats change there", async () => {
  const a = await openWindow("a");
  const b = await openWindow("b");
  await a.report();
  const loaded = gate("a get");
  const opening = a.open("s1");
  await settle();
  // An unrelated chat opens in A before s1 is there.
  await a.addNew();
  expect(await b.open("s1")).toBeNull();
  loaded();
  expect((await opening)?.id).toBe("s1");
  await settle();
  expect(app.state.claims.get("a")?.size).toBe(0);
  expect(await b.open("s1")).toBeNull();
  await a.say("s1", "from a");
  expect(saved()).toEqual(["first", "from a"]);
  // Closed there, it opens here with everything that was said.
  await a.close("s1");
  await settle();
  expect(await b.open("s1")).not.toBeNull();
  expect(b.text()).toBe("first from a");
  expect(app.state.refused).toBe(0);
});

it("lets go of a chat that did not load", async () => {
  const a = await openWindow("a");
  const b = await openWindow("b");
  const record = app.state.disk.get("s1")!;
  app.state.disk.delete("s1");
  expect(await a.open("s1")).toBeNull();
  await settle();
  app.state.disk.set("s1", record);
  expect(await b.open("s1")).not.toBeNull();
});

it("holds a closed chat until its last save is through", async () => {
  const a = await openWindow("a");
  const b = await openWindow("b");
  await a.open("s1");
  const written = gate("a save");
  const saving = a.say("s1", "last words");
  await a.close("s1");
  await settle();
  expect(await b.open("s1")).toBeNull();
  written();
  await saving;
  await settle();
  await b.open("s1");
  expect(b.text()).toBe("first last words");
  expect(app.state.refused).toBe(0);
});

it("never lets a refused copy replace what the other window saved, even once that one closed", async () => {
  const a = await openWindow("a");
  const b = await openWindow("b");
  await a.open("s1");
  await settle();
  // However it came about: B has the chat now, and A still shows it.
  app.state.sessions.set("a", new Set());
  await b.open("s1");
  await b.say("s1", "from b");
  // It goes into a chat of its own.
  await a.say("s1", "from a");
  await b.close("s1");
  await settle();
  await a.say("s1", "again");
  expect(saved()).toEqual(["first", "from b"]);
  expect(a.text()).toBe("first from a again");
});
