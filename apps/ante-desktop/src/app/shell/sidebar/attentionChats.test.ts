import { beforeEach, expect, it } from "vitest";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  newSession,
  type Block,
  type Session,
} from "../../../features/sessions/model/session";
import {
  attentionChats,
  createAttentionClock,
  holdListOrder,
  type AttentionChat,
  type AttentionClock,
} from "./attentionChats";

let clock: AttentionClock;
let history: Map<string, SessionSummary>;
let antes: Map<string, string>;
beforeEach(() => {
  clock = createAttentionClock();
  history = new Map();
  antes = new Map();
});

const user = (startedAt: number): Block => ({
  id: `user-${startedAt}`,
  role: "user",
  text: "Go",
  startedAt,
});
const ask = (requestId = 1): Block => ({
  id: `ask-${requestId}`,
  role: "tool",
  text: "Run command",
  approval: { requestId },
});
const plan = (extra: Partial<Block> = {}): Block => ({
  id: "plan",
  role: "plan",
  text: "1. Do it",
  plan: { status: "ready" },
  ...extra,
});
const chat = (id: string, extra: Partial<Session> = {}): Session => ({
  ...newSession("codex", "/work/alpha"),
  id,
  title: `Chat ${id}`,
  ...extra,
});
const look = (sessions: Session[], now: number) =>
  attentionChats(sessions, history, antes, clock, now);
const places = (chats: AttentionChat[]) =>
  chats.map((entry) => `${entry.state} ${entry.session.id}`);

it("puts the longest waiting chat first and a new one last, in any project", () => {
  const idle = [chat("a"), chat("b", { cwd: "/work/beta" }), chat("c")];
  expect(look(idle, 10)).toEqual([]);
  const b = { ...idle[1], blocks: [user(9), ask()] };
  look([idle[0], b, idle[2]], 20);
  const a = { ...idle[0], blocks: [user(1), ask()] };
  expect(places(look([a, b, idle[2]], 30))).toEqual(["waiting b", "waiting a"]);
});

it("starts anew for the next question and keeps the turn's place in between", () => {
  const busy = chat("a", { busy: true, blocks: [user(5)] });
  const other = chat("b", { busy: true, blocks: [user(6)] });
  look([busy, other], 10);
  const question = (requestId: number) => ({ requestId, questions: [] });
  const first = { ...busy, pendingQuestion: question(1) };
  expect(look([first, other], 20)[0]).toMatchObject({ since: 20 });
  expect(places(look([busy, other], 25))).toEqual(["working a", "working b"]);
  const second = { ...busy, pendingQuestion: question(2) };
  expect(look([second, other], 30)[0]).toMatchObject({ since: 30 });
  // Reading it again does not make it newer.
  expect(look([{ ...second }, other], 40)[0]).toMatchObject({ since: 30 });
});

it("goes by the request's own time after a restart, the same each time", () => {
  const sessions = [
    chat("a", { blocks: [user(200), ask()] }),
    chat("b", { blocks: [user(100), plan()] }),
  ];
  const order = places(look(sessions, 5_000));
  expect(order).toEqual(["waiting b", "waiting a"]);
  clock = createAttentionClock();
  expect(places(look([...sessions].reverse(), 9_000))).toEqual(order);
});

it("counts a finished plan until something is sent after it", () => {
  const waiting = chat("a", { blocks: [user(1), plan()] });
  expect(look([waiting], 10)[0].waiting?.text).toContain("plan");
  const no = [
    { ...waiting, blocks: [...waiting.blocks, user(2)] },
    { ...waiting, blocks: [user(1), plan({ plan: { status: "built" } })] },
    { ...waiting, blocks: [user(1), plan({ plan: { status: "streaming" } })] },
  ];
  for (const session of no) expect(look([session], 20)).toEqual([]);
  history.set("a", { archived: true } as SessionSummary);
  expect(look([{ ...waiting }], 20)).toEqual([]);
});

it("shows a worker under its lead's name, once, and opens the worker", () => {
  const lead = chat("lead", { busy: true, title: "Lead", blocks: [user(1)] });
  const worker = (id: string, extra: Partial<Session> = {}) =>
    chat(id, { orchestrationLeadId: "lead", busy: true, ...extra });
  const [row, ...more] = look(
    [
      lead,
      worker("w1"),
      worker("w2", {
        pendingQuestion: {
          requestId: 1,
          questions: [
            {
              id: "q",
              prompt: "Which port?",
              multiSelect: false,
              allowCustom: true,
              options: [],
            },
          ],
        },
      }),
    ],
    10,
  );
  expect(more).toEqual([]);
  expect(row).toMatchObject({
    state: "waiting",
    openId: "w2",
    session: { id: "lead", title: "Lead" },
    waiting: { kind: "question", text: "Which port?" },
  });
});

it("names an Ante's chat, keeps an archived one that waits, and leaves out what cannot be opened", () => {
  antes.set("ante", "AnteInvader");
  history.set("old", {
    ...({
      id: "old",
      cwd: "/work/beta",
      title: "Old",
      harness: "codex",
    } as SessionSummary),
    archived: true,
    updatedAt: 1,
  });
  const waits = { blocks: [user(1), ask()] };
  const rows = look(
    [
      chat("ante", waits),
      chat("old", waits),
      chat("inbox", { ...waits, inboxAsk: {} as Session["inboxAsk"] }),
      chat("habit", { ...waits, ephemeral: true }),
      chat("shell", { ...waits, cwd: "remote://host/work/x" }),
      chat("auto", { ...waits, automationId: "nightly" }),
    ],
    10,
  );
  expect(rows.map((row) => row.session.id).sort()).toEqual([
    "ante",
    "auto",
    "old",
  ]);
  expect(rows.find((row) => row.ante)?.session.title).toBe("AnteInvader");
  expect(rows.find((row) => row.session.id === "old")?.session.archived).toBe(
    true,
  );
});

it("holds rows in place and says when that differs from now", () => {
  const row = (id: string, state: AttentionChat["state"]) =>
    ({ session: { id }, openId: id, state, since: 0 }) as AttentionChat;
  const shown = {
    key: "k",
    chats: [row("a", "waiting")],
    ids: ["a", "b", "c"],
  };
  const next = {
    key: "k",
    chats: [row("a", "working"), row("b", "waiting")],
    ids: ["new", "c", "a", "b"],
  };
  const held = holdListOrder(shown, next);
  expect(held.differs).toBe(true);
  expect(places(held.order.chats)).toEqual(["waiting a"]);
  expect(held.order.ids).toEqual(["a", "b", "c"]);
  expect(holdListOrder(shown, next, "new").order.ids[0]).toBe("new");
  expect(holdListOrder(shown, { ...next, key: "other" }).order.ids).toEqual(
    next.ids,
  );
});
