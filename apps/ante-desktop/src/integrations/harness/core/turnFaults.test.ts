import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type HarnessId } from "../../../features/sessions/model/session";

/** An ACP agent (or `ante serve`) that starts normally and then keeps its first turn open. */
const agent = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
  silent: false,
  onLine: (_line: string) => undefined as void,
  onStderr: undefined as undefined | ((line: string) => void),
}));

vi.mock("./child", async (importOriginal) => {
  const binary = async () => ({ path: "/fake/cli", args: [] });
  return {
    ...(await importOriginal<typeof import("./child")>()),
    sandboxMismatch: async () => false,
    resolveAnteBinary: binary,
    resolveAntigravityBinary: binary,
    resolveCodexBinary: binary,
    resolveCursorBinary: binary,
    resolveDevinBinary: binary,
    resolveGrokBinary: binary,
    resolveHermesBinary: binary,
    execChild: async () => "",
    ensureProjectFiles: async () => undefined,
    spawnChild: async () => undefined,
    unwatchChild: () => undefined,
    killChild: async () => undefined,
    watchChild: (
      _id: string,
      line: (line: string) => void,
      _exit: unknown,
      stderr?: (line: string) => void,
    ) => {
      agent.onLine = line;
      agent.onStderr = stderr;
    },
    writeChild: async (_id: string, line: string) => {
      const frame = JSON.parse(line) as Record<string, unknown>;
      agent.sent.push(frame);
      if (agent.silent) return;
      const op = frame.op as Record<string, unknown> | undefined;
      if (op && typeof op === "object" && "StartSession" in op) {
        const session = { session_id: "p", cwd: "/repo", provider: { id: "x" }, model: { id: "m" } };
        queueMicrotask(() => ante({ SessionStart: session }));
        return;
      }
      if (typeof frame.method !== "string" || frame.id == null) return;
      if (frame.method === "session/prompt") return;
      const result = frame.method === "session/new" ? { sessionId: "S" } : {};
      queueMicrotask(() => push({ jsonrpc: "2.0", id: frame.id, result }));
    },
  };
});

function push(frame: unknown): void {
  agent.onLine(JSON.stringify(frame));
}
function ante(event: unknown): void {
  push({ id: "e", event });
}

import { requeueUndeliveredSteer } from "../../../features/sessions/model/undeliveredMessage";
import { appendSteerUser, applyHarnessEvent, appendUser } from "./apply";
import { registerBuiltinHarnesses } from "./register";
import { resetHarnessIdlePark, requireHarness } from "./registry";
import { TurnNotReadyError, type HarnessEvent } from "./types";

const MINUTE = 60_000;
let seq = 0;

async function startTurn(harness: HarnessId) {
  const sessionId = `faults-${++seq}`;
  const events: HarnessEvent[] = [];
  let session = appendUser(newSession(harness, "/repo"), "go");
  let ended: string | null = null;
  requireHarness(harness)
    .sendTurn({
      sessionId,
      cwd: "/repo",
      model: `${harness}:default`,
      modelSettings: {},
      runtimeMode: "supervised",
      text: "go",
      onEvent: (event) => {
        events.push(event);
        session = applyHarnessEvent(session, event);
      },
    })
    .then(
      () => (ended = "resolved"),
      (error: unknown) => (ended = String(error)),
    );
  await vi.advanceTimersByTimeAsync(50);
  return {
    sessionId,
    events,
    session: () => session,
    ended: () => ended,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  registerBuiltinHarnesses();
  agent.sent = [];
  agent.silent = false;
});
afterEach(() => {
  resetHarnessIdlePark();
  vi.useRealTimers();
});

describe("a stderr line never ends a running turn", () => {
  it.each([
    ["ante", "WARN mcp: access token expired, refreshing"],
    ["grok", "warn: XAI_API_KEY not set, using cached login"],
    ["hermes", "tool github: unauthorized, continuing without it"],
  ] as const)("%s", async (harness, line) => {
    const turn = await startTurn(harness);
    if (harness === "ante") {
      const tools = [{ id: "b", name: "Bash", args: { command: "ls" } }];
      ante({ TurnStart: { turn_id: "T" } });
      ante({ TurnPause: { turn_id: "T", reason: { Approval: { tools } } } });
    } else {
      push({
        jsonrpc: "2.0",
        id: 90,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "b", kind: "execute" }, options: [] },
      });
    }
    await vi.advanceTimersByTimeAsync(10);
    const before = turn.session().blocks.filter((b) => b.approval).length;
    agent.onStderr!(line);
    expect(turn.session().busy).toBe(true);
    expect(
      turn.session().blocks.filter((b) => b.approval && !b.approval.decided),
    ).toHaveLength(before);
    expect(turn.session().blocks.some((b) => b.text.includes(line))).toBe(true);
    await requireHarness(harness).stopSession(turn.sessionId);
  });
});

describe.each(["grok", "hermes", "devin", "antigravity"] as const)(
  "%s prompt deadline",
  (harness) => {
    it("lets a turn that keeps reporting run for hours, then fails a silent one", async () => {
      const turn = await startTurn(harness);
      expect(agent.sent.some((f) => f.method === "session/prompt")).toBe(true);
      for (let i = 0; i < 12; i++) {
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
        push({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "S",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "." },
            },
          },
        });
      }
      expect(turn.ended()).toBeNull();
      await vi.advanceTimersByTimeAsync(31 * MINUTE);
      expect(turn.ended()).toMatch(/session\/prompt timed out|stopped responding/);
    });
  },
);

it.each(["codex", "cursor"] as const)(
  "%s: a child that never answers fails the turn instead of holding it forever",
  async (harness) => {
    agent.silent = true;
    const turn = await startTurn(harness);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(turn.ended()).toContain("initialize timed out");
  },
);

describe("an Ante pause the app cannot show", () => {
  it.each([
    ["an unknown reason", { Handover: { to: "someone" } }, "Handover"],
    ["an approval without tools", { Approval: { tools: [] } }, "Approval"],
    ["a question without an id", { Question: { questions: [] } }, "Question"],
  ])("%s ends the turn with a reason", async (_name, reason, label) => {
    const turn = await startTurn("ante");
    ante({ TurnStart: { turn_id: "T" } });
    ante({ TurnPause: { turn_id: "T", reason } });
    await vi.advanceTimersByTimeAsync(10);
    expect(turn.ended()).toContain(label);
    expect(turn.session().busy).toBe(false);
    expect(turn.session().blocks.some((b) => b.text.includes(label))).toBe(true);
  });
});

describe.each([
  ["cursor", "cursor/ask_question"],
  ["grok", "_x.ai/ask_user_question"],
] as const)("%s questions", (harness, method) => {
  const ask = (id: number, label: string) =>
    push({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        questions: [
          { id: `q${id}`, question: `Q${id}`, options: [{ id: "o", label }] },
        ],
      },
    });

  it("shows simultaneous questions one after the other", async () => {
    const turn = await startTurn(harness);
    ask(71, "A");
    ask(72, "B");
    const adapter = requireHarness(harness);
    expect(turn.session().pendingQuestion?.requestId).toBe(71);
    adapter.respondQuestion!(turn.sessionId, 71, {
      kind: "answered",
      answers: { q71: ["o"] },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(turn.session().pendingQuestion?.requestId).toBe(72);
    adapter.respondQuestion!(turn.sessionId, 72, { kind: "skipped" });
    await vi.advanceTimersByTimeAsync(10);
    expect(turn.session().pendingQuestion).toBeUndefined();
    expect(agent.sent.filter((f) => "result" in f).map((f) => f.id)).toEqual([71, 72]);
    await adapter.stopSession(turn.sessionId);
  });
});

it("Cursor: text it cannot receive is never dropped silently", async () => {
  const turn = await startTurn("cursor");
  push({
    jsonrpc: "2.0",
    id: 80,
    method: "cursor/ask_question",
    params: {
      questions: [{ id: "q", question: "Which?", options: [{ id: "x", label: "Other" }] }],
    },
  });
  expect(turn.session().pendingQuestion?.questions[0].allowCustom).toBe(false);
  requireHarness("cursor").respondQuestion!(turn.sessionId, 80, {
    kind: "answered",
    answers: { q: ["x"] },
    custom: { q: "use the blue one" },
  });
  await vi.advanceTimersByTimeAsync(10);
  expect(
    turn.session().blocks.some((b) => b.text.includes("use the blue one")),
  ).toBe(true);
  await requireHarness("cursor").stopSession(turn.sessionId);
});

it("a steer sent while the harness starts goes back to the queue and the turn runs on", async () => {
  agent.silent = true;
  const turn = await startTurn("codex");
  const steered = appendSteerUser(turn.session(), "two");
  const error = await requireHarness("codex")
    .steerTurn({
      sessionId: turn.sessionId,
      cwd: "/repo",
      model: "codex:default",
      modelSettings: {},
      text: "two",
    })
    .catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(TurnNotReadyError);
  const next = requeueUndeliveredSteer(
    steered,
    steered.blocks[steered.blocks.length - 1].id,
    { id: "m", text: "two", attachments: [], origin: "desktop" },
    false,
  );
  expect(next.busy).toBe(true);
  expect(turn.ended()).toBeNull();
  expect(next.queuedMessages?.map((entry) => entry.text)).toEqual(["two"]);
  await requireHarness("codex").stopSession(turn.sessionId);
});
