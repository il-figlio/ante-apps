import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { AttentionChat } from "./attentionChats";
import {
  ATTENTION_CHECK_MS,
  createAttentionExchange,
  withOtherWindows,
  type AttentionExchange,
  type AttentionView,
} from "./windowAttention";

type Handler = (payload: unknown) => void;
type Win = { exchange: AttentionExchange; view: () => AttentionView; ids: () => string[] };

let listeners: { label: string; event: string; run: Handler }[];
let sent: { event: string; payload: unknown }[];
let live: string[];
/** Which window has each chat (`window_owner.rs`). */
let holder: Record<string, string>;
let failSends: boolean;

const settle = () => vi.advanceTimersByTimeAsync(1);
const deliver = (event: string, payload: unknown) => {
  for (const entry of [...listeners]) if (entry.event === event) entry.run(payload);
};

async function open(label: string): Promise<Win> {
  live.push(label);
  let view: AttentionView = { chats: [], lost: new Set() };
  const exchange = createAttentionExchange(
    {
      label,
      send: async (event, payload) => {
        if (failSends) throw new Error("no");
        sent.push({ event, payload: structuredClone(payload) });
        deliver(event, structuredClone(payload));
      },
      listen: async (event, run) => {
        const entry = { label, event, run };
        listeners.push(entry);
        return () => void (listeners = listeners.filter((one) => one !== entry));
      },
      liveWindows: async () => [...live],
      isElsewhere: async (id) => !!holder[id] && holder[id] !== label,
    },
    (next) => (view = next),
  );
  exchange.start();
  await settle();
  return { exchange, view: () => view, ids: () => view.chats.map((entry) => entry.id) };
}
/** Gone without a word, as after a crash. */
function vanish(label: string) {
  live = live.filter((one) => one !== label);
  listeners = listeners.filter((one) => one.label !== label);
}

const chat = (id: string, extra: Partial<AttentionChat> = {}): AttentionChat => ({
  session: { id, cwd: "/work/alpha", harness: "codex", model: "m", runtimeMode: "supervised", title: `Chat ${id}`, createdAt: 1, updatedAt: 5 } as SessionSummary,
  openId: id,
  state: "waiting",
  since: 10,
  waiting: { kind: "approval", text: "rm -rf secret" },
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  listeners = [];
  sent = [];
  live = [];
  holder = {};
  failSends = false;
});
afterEach(() => vi.useRealTimers());

it("tells the other windows what waits and works, without the request's text", async () => {
  const a = await open("a");
  const b = await open("b");
  a.exchange.announce([chat("x"), chat("y", { state: "working", waiting: undefined, since: 20 })]);
  await settle();
  expect(b.view().chats).toEqual([
    { id: "x", openId: "x", state: "waiting", kind: "approval", since: 10, title: "Chat x", cwd: "/work/alpha", harness: "codex" },
    { id: "y", openId: "y", state: "working", since: 20, title: "Chat y", cwd: "/work/alpha", harness: "codex" },
  ]);
  expect(a.ids()).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain("secret");
});

it("answers a window that opens later", async () => {
  const a = await open("a");
  a.exchange.announce([chat("x")]);
  await settle();
  const b = await open("b");
  expect(b.ids()).toEqual(["x"]);
});

it("announces a change once, and nothing for the same chats again", async () => {
  const a = await open("a");
  await open("b");
  a.exchange.announce([chat("x")]);
  await settle();
  sent = [];
  for (let i = 0; i < 100; i++)
    a.exchange.announce([chat("x", { waiting: { kind: "approval", text: `other ${i}` }, session: { ...chat("x").session, updatedAt: i } })]);
  await settle();
  expect(sent).toEqual([]);
  a.exchange.announce([]);
  await settle();
  expect(sent).toHaveLength(1);
});

it("withdraws a chat that ended, and all of them when the window closes", async () => {
  const a = await open("a");
  const b = await open("b");
  a.exchange.announce([chat("x"), chat("y")]);
  await settle();
  a.exchange.announce([chat("y")]);
  await settle();
  expect(b.ids()).toEqual(["y"]);
  a.exchange.stop();
  await settle();
  expect(b.ids()).toEqual([]);
});

it("follows a chat to the window it moved to", async () => {
  const a = await open("a");
  const b = await open("b");
  const c = await open("c");
  holder.x = "a";
  a.exchange.announce([chat("x")]);
  await settle();
  holder.x = "b";
  a.exchange.announce([]);
  b.exchange.announce([chat("x", { state: "working", waiting: undefined })]);
  await settle();
  expect([a.ids(), b.ids(), c.ids()]).toEqual([["x"], [], ["x"]]);
  expect(c.view().chats[0].state).toBe("working");
});

it("the window that has the chat wins over another one's old copy", async () => {
  const a = await open("a");
  const b = await open("b");
  const c = await open("c");
  holder.x = "a";
  a.exchange.announce([chat("x", { state: "working", waiting: undefined })]);
  b.exchange.announce([chat("x")]);
  await settle();
  // B's copy is announced to nobody, and B itself shows A's.
  expect(c.view().chats.map((entry) => entry.state)).toEqual(["working"]);
  const rows = withOtherWindows([chat("x")], b.view(), new Map(), new Map());
  expect(rows.map((row) => [row.state, row.elsewhere])).toEqual([["working", true]]);
  expect(a.ids()).toEqual([]);
  expect(withOtherWindows([chat("x")], a.view(), new Map(), new Map())[0].elsewhere).toBeUndefined();
});

it("withdraws a copy when another window takes the chat", async () => {
  const a = await open("a");
  const b = await open("b");
  a.exchange.announce([chat("x")]);
  await settle();
  expect(b.ids()).toEqual(["x"]);
  holder.x = "b";
  deliver("workspace_session_claimed", "x");
  await settle();
  expect(b.ids()).toEqual([]);
});

it("drops the chats of a window that vanished, at its end or at the next check", async () => {
  const a = await open("a");
  const b = await open("b");
  a.exchange.announce([chat("x")]);
  await settle();
  vanish("a");
  deliver("tauri://destroyed", null);
  await settle();
  expect(b.ids()).toEqual([]);

  const c = await open("c");
  c.exchange.announce([chat("z")]);
  await settle();
  vanish("c");
  await vi.advanceTimersByTimeAsync(ATTENTION_CHECK_MS);
  expect(b.ids()).toEqual([]);
});

it("keeps the chats when the windows cannot be listed", async () => {
  const a = await open("a");
  const b = await open("b");
  a.exchange.announce([chat("x")]);
  await settle();
  live = undefined as never;
  await vi.advanceTimersByTimeAsync(ATTENTION_CHECK_MS);
  expect(b.ids()).toEqual(["x"]);
});

it("sends an announcement that failed again", async () => {
  const a = await open("a");
  const b = await open("b");
  failSends = true;
  a.exchange.announce([chat("x")]);
  await settle();
  failSends = false;
  expect(b.ids()).toEqual([]);
  await vi.advanceTimersByTimeAsync(ATTENTION_CHECK_MS);
  expect(b.ids()).toEqual(["x"]);
});

it("puts the others' chats in their place, with what this window knows of them", () => {
  const theirs = { id: "x", openId: "worker", state: "waiting", kind: "question", since: 5, title: "Now", cwd: "/work/beta", harness: "claude" } as const;
  const stored = { ...chat("x").session, title: "Before", model: "known" };
  const view = { chats: [theirs, { ...theirs, id: "ante", openId: "ante", since: 7 }], lost: new Set<string>() };
  const mine = [chat("m"), chat("w", { state: "working", since: 1 })];
  const rows = withOtherWindows(mine, view, new Map([["x", stored]]), new Map([["ante", "Mo"]]));
  expect(rows.map((row) => row.session.id)).toEqual(["x", "ante", "m", "w"]);
  expect(rows[0]).toMatchObject({ openId: "worker", elsewhere: true, waiting: { kind: "question" }, session: { title: "Now", model: "known" } });
  expect(rows[1]).toMatchObject({ ante: true, session: { cwd: "/work/beta", harness: "claude" } });
  // Nothing from elsewhere: the same list, so nothing renders.
  expect(withOtherWindows(mine, { chats: [], lost: new Set(["m"]) }, new Map(), new Map())).toBe(mine);
});
