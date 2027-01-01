import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessId } from "../../../features/sessions/model/session";

/** A child that starts but never answers, for every harness that spawns one. */
const child = vi.hoisted(() => ({
  spawned: [] as string[],
  sent: [] as string[],
  onLine: undefined as undefined | ((line: string) => void),
  onSpawn: undefined as undefined | (() => Promise<void>),
  onKill: undefined as undefined | (() => Promise<void>),
  binary: Promise.resolve() as Promise<void>,
}));

vi.mock("./child", async (importOriginal) => {
  const binary = async () => {
    await child.binary;
    return { path: "/fake/cli", args: [] };
  };
  return {
    ...(await importOriginal<typeof import("./child")>()),
    sandboxMismatch: async () => false,
    resolveAnteBinary: binary,
    resolveAntigravityBinary: binary,
    resolveClaudeBinary: binary,
    resolveCodexBinary: binary,
    resolveCursorBinary: binary,
    resolveDevinBinary: binary,
    resolveGrokBinary: binary,
    resolveHermesBinary: binary,
    resolveOpenCodeBinary: binary,
    execChild: async () => "1.17.13",
    freeHarnessPort: async () => 1234,
    closeHarnessSse: async () => undefined,
    ensureProjectFiles: async () => undefined,
    spawnChild: async (id: string) => {
      child.spawned.push(id);
      await child.onSpawn?.();
    },
    watchChild: (_id: string, line: (line: string) => void) => {
      child.onLine = line;
    },
    unwatchChild: () => undefined,
    killChild: async () => child.onKill?.(),
    writeChild: async (_id: string, line: string) => {
      child.sent.push(line);
    },
  };
});

import {
  cancelHarnessTurn,
  compactHarnessContext,
  registerHarness,
  resetHarnessIdlePark,
  sendHarnessTurn,
  stopHarnessSession,
  stopHarnessTurn,
  type HarnessAdapter,
} from "./registry";
import { registerBuiltinHarnesses } from "./register";
import { configureTurnSlots } from "./turnSlots";
import { DEFAULT_TURN_SLOT_LIMITS } from "./turnScheduler";

const HARNESSES: HarnessId[] = [
  "ante",
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "devin",
  "grok",
  "hermes",
  "opencode",
];

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
let seq = 0;

function turn(harness: HarnessId, sessionId: string, text = "delete everything") {
  return {
    harness,
    sessionId,
    cwd: "/repo",
    model: `${harness}:default`,
    modelSettings: {},
    runtimeMode: "full-access" as const,
    text,
    onEvent: () => undefined,
  };
}

/** Records how a promise ended, without leaving a rejection unhandled. */
function track(promise: Promise<unknown>): () => string {
  let state = "pending";
  promise.then(
    () => (state = "settled"),
    () => (state = "settled"),
  );
  return () => state;
}

beforeEach(() => {
  registerBuiltinHarnesses();
  child.spawned = [];
  child.sent = [];
  child.onSpawn = undefined;
  child.onKill = undefined;
  child.binary = Promise.resolve();
});

afterEach(async () => {
  resetHarnessIdlePark();
  await configureTurnSlots(DEFAULT_TURN_SLOT_LIMITS);
});

describe.each(HARNESSES)("%s: Stop while the harness starts", (harness) => {
  it("does not start the turn when Stop lands during the binary lookup", async () => {
    let release!: () => void;
    child.binary = new Promise<void>((resolve) => (release = resolve));
    const sessionId = `lookup-${++seq}`;
    const first = track(sendHarnessTurn(turn(harness, sessionId)));
    await tick();
    await stopHarnessTurn(harness, sessionId);
    release();
    await tick(40);
    expect({ spawned: child.spawned.length, first: first() }).toEqual({
      spawned: 0,
      first: "settled",
    });
  });

  it("frees the session at once when Stop lands on an unanswered child", async () => {
    const sessionId = `silent-${++seq}`;
    const first = track(sendHarnessTurn(turn(harness, sessionId)));
    await tick(40);
    expect(child.spawned).toHaveLength(1);
    await stopHarnessTurn(harness, sessionId);
    await tick();
    expect(first()).toBe("settled");
    void sendHarnessTurn(turn(harness, sessionId, "next")).catch(() => undefined);
    await tick(40);
    expect(child.spawned).toHaveLength(2);
    expect(child.sent.join("\n")).not.toContain("delete everything");
    await stopHarnessTurn(harness, sessionId);
  });
});

function fake(extra: Partial<HarnessAdapter>): HarnessAdapter {
  return {
    id: "codex",
    live: true,
    async sendTurn() {},
    async steerTurn() {},
    async cancelTurn() {},
    respondApproval() {},
    async stopSession() {},
    async forgetSession() {},
    bindSession() {},
    ...extra,
  };
}

describe("a stopped turn never reaches the adapter", () => {
  it("withdraws turns and compactions still queued behind the running one", async () => {
    let finish!: () => void;
    const sendTurn = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const compactContext = vi.fn(async () => undefined);
    registerHarness(
      fake({ sendTurn, compactContext, cancelTurn: async () => finish() }),
    );
    const sessionId = `queued-${++seq}`;
    void sendHarnessTurn(turn("codex", sessionId, "running"));
    await tick(5);
    const queued = sendHarnessTurn(turn("codex", sessionId, "queued"));
    const compaction = compactHarnessContext(turn("codex", sessionId));
    const outcomes = Promise.allSettled([queued, compaction]);
    await stopHarnessTurn("codex", sessionId);
    expect((await outcomes).map((entry) => entry.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(sendTurn).toHaveBeenCalledOnce();
    expect(compactContext).not.toHaveBeenCalled();
  });

  it("runs the prompt sent right after Stop, and the late teardown spares it", async () => {
    const order: string[] = [];
    let finish!: () => void;
    const sendTurn = vi.fn(async (input: { text: string }) => {
      order.push(`send ${input.text}`);
      if (input.text === "one")
        await new Promise<void>((resolve) => (finish = resolve));
      else await tick(40);
      order.push(`done ${input.text}`);
    });
    registerHarness(
      fake({
        sendTurn,
        // The provider settles the turn before its cancel call returns.
        cancelTurn: async () => {
          finish();
          await tick(20);
        },
        stopSession: async () => {
          order.push("stop");
        },
      }),
    );
    const sessionId = `after-${++seq}`;
    void sendHarnessTurn(turn("codex", sessionId, "one"));
    await tick(5);
    const stopping = stopHarnessTurn("codex", sessionId);
    const next = sendHarnessTurn(turn("codex", sessionId, "two"));
    await stopping;
    await next;
    expect(order).toEqual(["send one", "done one", "send two", "done two"]);
  });

  it("starts the next turn only after a teardown in progress has finished", async () => {
    const order: string[] = [];
    registerHarness(
      fake({
        sendTurn: async () => void order.push("send"),
        stopSession: async () => {
          await tick(20);
          order.push("stopped");
        },
      }),
    );
    const sessionId = `teardown-${++seq}`;
    const stopping = stopHarnessSession("codex", sessionId);
    await sendHarnessTurn(turn("codex", sessionId));
    await stopping;
    expect(order).toEqual(["stopped", "send"]);
  });
});

it("a cancel on an idle session does not swallow the next prompt", async () => {
  const sessionId = `idle-${++seq}`;
  await cancelHarnessTurn("codex", sessionId);
  void sendHarnessTurn(turn("codex", sessionId, "next")).catch(() => undefined);
  await tick();
  const answer = async (method: string, result: unknown) => {
    const frame = child.sent
      .map((line) => JSON.parse(line) as { id?: number; method?: string })
      .find((entry) => entry.method === method);
    expect(frame, method).toBeDefined();
    child.onLine?.(JSON.stringify({ id: frame!.id, result }));
    await tick();
  };
  await answer("initialize", {});
  await answer("thread/start", { thread: { id: "t" } });
  expect(child.sent.join("\n")).toContain("turn/start");
  await stopHarnessTurn("codex", sessionId);
});

it("Stop during start-up releases the app-wide turn slot", async () => {
  await configureTurnSlots({ overall: 1, machines: {} } as never);
  const stopped = `slot-${++seq}`;
  void sendHarnessTurn(turn("codex", stopped)).catch(() => undefined);
  await tick();
  await stopHarnessTurn("codex", stopped);
  const other = `slot-${++seq}`;
  void sendHarnessTurn(turn("codex", other)).catch(() => undefined);
  await tick(40);
  expect(child.spawned).toEqual([stopped, other]);
  await stopHarnessTurn("codex", other);
});
