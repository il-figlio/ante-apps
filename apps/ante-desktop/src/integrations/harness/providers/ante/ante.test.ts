import { beforeEach, describe, expect, it, vi } from "vitest";

type Handlers = {
  onLine: (line: string) => void;
  onExit: (code: number | null) => void;
};

const h = vi.hoisted(() => ({
  handlers: null as null | { onLine: (l: string) => void; onExit: (c: number | null) => void },
  written: [] as string[],
  killed: 0,
  spawns: 0,
  respond: null as null | ((op: unknown) => void),
  credentialCalls: 0,
  credentialsFail: false,
  staged: [] as Array<Record<string, unknown>>,
  stageFails: false,
}));

vi.mock("../../core/child", () => ({
  sandboxMismatch: async () => false,
  killChild: vi.fn(async () => {
    h.killed += 1;
  }),
  resolveAnteBinary: vi.fn(async () => ({ path: "/bin/ante" })),
  spawnChild: vi.fn(async () => {
    h.spawns += 1;
  }),
  stageHarnessAttachment: vi.fn(async (args: Record<string, unknown>) => {
    h.staged.push(args);
    if (h.stageFails) throw new Error("disk full");
    return `/data/attachments/${args.sessionId}/${args.name}`;
  }),
  unwatchChild: vi.fn(),
  watchChild: vi.fn((_id: string, onLine: Handlers["onLine"], onExit: Handlers["onExit"]) => {
    h.handlers = { onLine, onExit };
  }),
  writeChild: vi.fn(async (_id: string, line: string) => {
    h.written.push(line);
    const op = JSON.parse(line);
    return h.respond?.(op.op ?? op);
  }),
}));

vi.mock("./anteCli", async () => {
  const protocol = await import("./anteProtocol");
  return {
    listAnteCredentials: vi.fn(async () => {
      h.credentialCalls += 1;
      if (h.credentialsFail) throw new Error("no ante");
      protocol.setAnteCredentialReferences([
        { name: "anthropic/personal", reference: "key:anthropic/personal" },
      ]);
      return [];
    }),
  };
});

const pathsInside = vi.hoisted(() => vi.fn());
vi.mock("../../../../platform/tauri/fs", async (real) => ({ ...(await real<object>()), pathsInside }));

import { HarnessInterruptedError, TurnNotReadyError } from "../../core/types";
import { newSession, type Session } from "../../../../features/sessions/model/session";
import {
  canDispatchQueuedHead,
  dequeueQueuedMessage,
  queuedHead,
  queuedMessageForSubmit,
} from "../../../../features/sessions/model/messageQueue";
import {
  bindAnteSession,
  cancelAnteTurn,
  closeAllAnteSessions,
  forgetAnteSession,
  setAnteRestartSleep,
  respondAnteApproval,
  respondAnteQuestion,
  sendAnteTurn,
  steerAnteTurn,
  stageAnteImages,
  stopAnteSession,
  turnText,
  TURN_IDLE_TIMEOUT_MS,
} from "./ante";
import { AnteEventMapper, anteOpLine } from "./anteProtocol";

const emit = (event: unknown, parent = JSON.parse(h.written.at(-1) ?? "{}").id) =>
  h.handlers!.onLine(JSON.stringify({ event, parent }));
const sent = () =>
  h.written.map((l) => {
    const parsed = JSON.parse(l);
    const op = parsed.op ?? parsed;
    return typeof op === "string" ? op : Object.keys(op)[0];
  });
const flush = () => new Promise((r) => setTimeout(r, 0));

const SESSION = {
  session_id: "prov-1",
  cwd: "/work",
  permission_mode: "strict",
  provider: { id: "p" },
  model: { id: "m" },
};

function input(events: unknown[], extra: Record<string, unknown> = {}) {
  return {
    sessionId: "t1",
    cwd: "/work",
    model: "ante:default",
    runtimeMode: "supervised" as const,
    text: "hi",
    onEvent: (e: unknown) => events.push(e),
    ...extra,
  } as never;
}

beforeEach(async () => {
  await forgetAnteSession("t1");
  h.written.length = 0;
  h.killed = 0;
  h.spawns = 0;
  setAnteRestartSleep(async () => undefined);
  h.respond = null;
  h.credentialCalls = 0;
  h.credentialsFail = false;
  h.staged.length = 0;
  h.stageFails = false;
});

describe("anteOpLine sanity", () => {
  it("encodes string ops", () => {
    expect(JSON.parse(anteOpLine("ContextReport")).op ?? "ContextReport").toBe(
      "ContextReport",
    );
  });
});

describe("resume replay gate", () => {
  it("ignores earlier ContextReports replayed after requesting the current barrier", async () => {
    bindAnteSession("t1", "prov-1", "/work");
    const events: Array<{ type: string }> = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "ResumeSession") emit({ SessionStart: SESSION });
      if (name === "ContextReport") {
        emit({ ContextReport: {} }, "op_previous");
        emit({ AgentMessage: "49" }, "op_old_turn");
        emit({ ContextReport: {} });
      }
      if (name === "UserInput") {
        emit({ TurnStart: { turn_id: "new" } });
        emit({ AgentMessage: "yellow" });
        emit({ TurnEnd: { turn_id: "new", status: "Completed" } });
      }
    };
    await sendAnteTurn(input(events));
    expect(events.filter((e) => e.type === "message.delta")).toEqual([
      { type: "message.delta", text: "yellow" },
    ]);
  });

  it("drops replayed events and ignores an old TurnEnd until ContextReport", async () => {
    bindAnteSession("t1", "prov-1", "/work");
    const events: Array<{ type: string }> = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "ResumeSession") {
        queueMicrotask(() => {
          emit({ SessionStart: SESSION });
          emit({ TurnStart: { turn_id: "old" } });
          emit({ MessageDelta: "old text" });
          emit({ AgentMessage: "old text" });
          emit({ TurnEnd: { turn_id: "old", status: "Completed" } });
        });
      }
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "new" } });
          emit({ MessageDelta: "fresh" });
          emit({ TurnEnd: { turn_id: "new", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(input(events));
    expect(sent()).toContain("ContextReport");
    const deltas = events.filter((e) => e.type === "message.delta");
    expect(deltas).toEqual([{ type: "message.delta", text: "fresh" }]);
    expect(events.some((e) => e.type === "turn.started")).toBe(true);
    expect(
      events.filter((e) => e.type === "turn.started"),
    ).toHaveLength(1);
  });
});

describe("turn matching", () => {
  async function startLive(events: unknown[]) {
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession") queueMicrotask(() => emit({ SessionStart: SESSION }));
    };
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const promise = sendAnteTurn(input(events, { onAccepted: release }));
    await first;
    return promise;
  }

  it("in Auto-accept edits asks about an edit that is not in the project, or does not say where it is", async () => {
    const events: Array<{ type: string; requestId?: number }> = [];
    h.respond = (op) => {
      if (op && typeof op === "object" && "StartSession" in op) queueMicrotask(() => emit({ SessionStart: SESSION }));
    };
    let accepted!: () => void;
    const started = new Promise<void>((done) => (accepted = done));
    const turn = sendAnteTurn(input(events, { runtimeMode: "auto-accept-edits", onAccepted: accepted }));
    await started;
    await flush();
    emit({ TurnStart: { turn_id: "t" } });
    pathsInside.mockReset().mockImplementation(async (_cwd: string, paths: string[]) => paths.every((path) => path.startsWith("/work/")));
    let call = 0;
    const edit = async (...args: object[]) => {
      events.length = 0;
      h.written.length = 0;
      const tools = args.map((arg) => ({ id: `e${++call}`, name: "Edit", args: arg }));
      emit({ TurnPause: { turn_id: "t", reason: { Approval: { message: "", tools } } } });
      await flush();
      return { asked: events.filter((event) => event.type === "approval.requested").length, answered: h.written.join() };
    };
    const inside = await edit({ file_path: "/work/a", new_string: "x" });
    expect(inside.asked).toBe(0);
    expect(inside.answered).toContain("Accept");
    expect(await edit({ file_path: "/etc/hosts", new_string: "x" })).toEqual({ asked: 1, answered: "" });
    expect(await edit({ patch: "*** Update File: /etc/hosts" })).toEqual({ asked: 1, answered: "" });
    // One of two: neither goes before the owner has answered.
    expect(await edit({ file_path: "/work/a" }, { file_path: "/etc/hosts" })).toEqual({ asked: 1, answered: "" });
    // The answer does not reach Ante: then the owner is asked, who has not seen it.
    h.respond = () => {
      throw new Error("full pipe");
    };
    expect((await edit({ file_path: "/work/a" })).asked).toBe(1);
    h.respond = null;
    // Asked anew while the paths are looked at, with other arguments: the first question is no longer Ante's.
    let looked!: (inside: boolean) => void;
    pathsInside.mockImplementationOnce(() => new Promise<boolean>((resolve) => (looked = resolve)));
    events.length = 0;
    const pause = (file_path: string) =>
      emit({ TurnPause: { turn_id: "t", reason: { Approval: { message: "", tools: [{ id: "again", name: "Edit", args: { file_path } }] } } } });
    pause("/etc/passwd");
    await flush();
    pause("/etc/hosts");
    await flush();
    looked(false);
    await flush();
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
    // Stopped while the paths are looked at.
    pathsInside.mockImplementation(async () => (void cancelAnteTurn("t1"), true));
    const stopped = await edit({ file_path: "/work/a" });
    expect(stopped.asked).toBe(0);
    expect(stopped.answered).not.toContain("Accept");
    await stopAnteSession("t1");
    await turn.catch(() => undefined);
  });

  function pauseForApproval() {
    emit({ TurnStart: { turn_id: "t" } });
    emit({
      TurnPause: {
        turn_id: "t",
        reason: {
          Approval: {
            message: "approve?",
            tools: [
              { id: "a", name: "Bash", args: {} },
              { id: "b", name: "Write", args: {} },
            ],
          },
        },
      },
    });
  }

  it("fails the turn and stops Ante when the approval pipe breaks", async () => {
    const events: Array<{ type: string }> = [];
    const turn = startLive(events);
    await flush();
    pauseForApproval();
    h.respond = (op) => {
      if (op && typeof op === "object" && "ApprovalResponse" in op) {
        throw new Error("broken pipe");
      }
    };
    respondAnteApproval("t1", 1, "allow");
    respondAnteApproval("t1", 2, "deny");
    await expect(turn).rejects.toThrow(/approval response: broken pipe/);
    expect(events.filter((e) => e.type === "approval.resolved")).toEqual([]);
    expect(events).toContainEqual({
      type: "session.error",
      message: expect.stringMatching(/approval response: broken pipe/),
    });
    expect(h.killed).toBe(1);
  });

  it("writes one batch and resolves only after delivery, even with an early TurnEnd", async () => {
    const events: Array<{ type: string }> = [];
    const turn = startLive(events);
    await flush();
    pauseForApproval();
    respondAnteApproval("t1", 1, "deny");
    respondAnteApproval("t1", 1, "allow");
    expect(events.filter((e) => e.type === "approval.staged")).toEqual([
      { type: "approval.staged", requestId: 1 },
    ]);
    expect(sent()).not.toContain("ApprovalResponse");
    respondAnteApproval("t1", 2, "allow");
    respondAnteApproval("t1", 2, "deny");
    expect(events.filter((e) => e.type === "approval.staged")).toHaveLength(2);
    expect(events.filter((e) => e.type === "approval.resolved")).toEqual([]);
    emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
    await turn;
    expect(sent().filter((op) => op === "ApprovalResponse")).toHaveLength(1);
    expect(events.filter((e) => e.type === "approval.resolved")).toEqual([
      { type: "approval.resolved", requestId: 1, decision: "deny" },
      { type: "approval.resolved", requestId: 2, decision: "allow" },
    ]);
  });

  it("a TurnEnd with a different turn_id does not settle the turn", async () => {
    const events: unknown[] = [];
    const promise = startLive(events);
    let settled = false;
    void promise.then(() => (settled = true));
    await flush();
    emit({ TurnStart: { turn_id: "t-A" } });
    emit({ TurnPause: { turn_id: "t-A", reason: { Approval: {
      tools: [{ id: "edit", name: "Write", args: {} }], message: "Approve?",
    } } } });
    emit({ TurnEnd: { turn_id: "stale", status: "Completed" } });
    await flush();
    expect(settled).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "approval.requested" });
    emit({ TurnEnd: { turn_id: "t-A", status: "Completed" } });
    await promise;
    expect(settled).toBe(true);
  });

  it("bounds a stalled UserInput without accepting it or leaving a live child", async () => {
    vi.useFakeTimers();
    try {
      const accepted = vi.fn();
      let release!: () => void;
      h.respond = () => {
        if (sent().at(-1) === "StartSession") emit({ SessionStart: SESSION });
        if (sent().at(-1) === "UserInput") return new Promise<void>((r) => { release = r; });
      };
      const error = vi.fn();
      const turn = sendAnteTurn(input([], { onAccepted: accepted })).catch(error);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/write timed out/i) }));
      expect(h.killed).toBe(1);
      release();
      await turn;
      expect(accepted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails rather than completing a turn whose approval write stalled", async () => {
    vi.useFakeTimers();
    try {
      const events: Array<{ type: string }> = [];
      const failed = vi.fn();
      const turn = startLive(events).catch(failed);
      await vi.advanceTimersByTimeAsync(0);
      pauseForApproval();
      h.respond = () => new Promise<void>(() => {});
      respondAnteApproval("t1", 1, "allow");
      respondAnteApproval("t1", 2, "deny");
      emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(failed).toHaveBeenCalledOnce();
      expect(events.some((e) => e.type === "approval.resolved")).toBe(false);
      expect(h.killed).toBe(1);
      await turn;
    } finally {
      h.respond = null;
      vi.useRealTimers();
    }
  });

  it("kills on the shutdown deadline even if stdin never drains", async () => {
    vi.useFakeTimers();
    try {
      const turn = startLive([]);
      await vi.advanceTimersByTimeAsync(0);
      h.respond = () => new Promise<void>(() => {});
      const stopped = stopAnteSession("t1");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent().at(-1)).toBe("Shutdown");
      expect(h.killed).toBe(1);
      await Promise.all([turn, stopped]);
    } finally {
      h.respond = null;
      vi.useRealTimers();
    }
  });

  it("the turn timeout interrupts Ante before rejecting", async () => {
    vi.useFakeTimers();
    try {
      const events: unknown[] = [];
      const promise = startLive(events);
      const caught = promise.catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(0);
      emit({ TurnStart: { turn_id: "t-A" } });
      await vi.advanceTimersByTimeAsync(TURN_IDLE_TIMEOUT_MS + 30_000);
      const error = await caught;
      expect((error as Error).message).toMatch(/^Ante turn timed out: no activity/);
      expect(sent()).toContain("Interrupt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a turn that keeps streaming outlives the idle limit", async () => {
    vi.useFakeTimers();
    try {
      const events: unknown[] = [];
      const promise = startLive(events);
      let failed = false;
      void promise.catch(() => (failed = true));
      await vi.advanceTimersByTimeAsync(0);
      emit({ TurnStart: { turn_id: "t-A" } });
      // 45 minutes of work, a frame every 5 minutes.
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        emit({ TurnStart: { turn_id: "t-A" } });
      }
      expect(failed).toBe(false);
      expect(sent()).not.toContain("Interrupt");
      emit({ TurnEnd: { turn_id: "t-A", status: "Completed" } });
      await promise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("time waiting on the user does not count toward the idle limit", async () => {
    vi.useFakeTimers();
    const waiting = vi
      .spyOn(AnteEventMapper.prototype, "awaitingUser")
      .mockReturnValue(true);
    try {
      const events: unknown[] = [];
      const promise = startLive(events);
      let failed = false;
      void promise.catch(() => (failed = true));
      await vi.advanceTimersByTimeAsync(0);
      emit({ TurnStart: { turn_id: "t-A" } });
      await vi.advanceTimersByTimeAsync(2 * TURN_IDLE_TIMEOUT_MS);
      expect(failed).toBe(false);
      waiting.mockReturnValue(false);
      emit({ TurnEnd: { turn_id: "t-A", status: "Completed" } });
      await promise;
    } finally {
      waiting.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a mid-turn Error fails the turn and kills the process", async () => {
    const events: Array<{ type: string }> = [];
    const promise = startLive(events);
    const caught = promise.catch((e: Error) => e);
    await flush();
    emit({ TurnStart: { turn_id: "t-A" } });
    emit({ Error: "boom" });
    const error = await caught;
    expect((error as Error).message).toBe("boom");
    await flush();
    expect(h.killed).toBeGreaterThan(0);
  });
});

describe("credential reference", () => {
  it("lists credentials once before StartSession and pins the real reference", async () => {
    const events: unknown[] = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession") {
        queueMicrotask(() => {
          emit({
            SessionStart: {
              ...SESSION,
              provider: { id: "anthropic", credential: "key:anthropic/personal" },
              model: { id: "claude" },
            },
          });
        });
      }
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "x" } });
          emit({ TurnEnd: { turn_id: "x", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(
      input(events, { model: "ante:anthropic~anthropic/personal~claude" }),
    );
    expect(h.credentialCalls).toBe(1);
    const start = h.written
      .map((l) => JSON.parse(l))
      .map((p) => p.op ?? p)
      .find((o) => o.StartSession);
    expect(start.StartSession.credential).toBe("key:anthropic/personal");
  });
});

describe("Ante steering", () => {
  const followUp = {
    sessionId: "t1",
    cwd: "/work",
    model: "ante:default",
    text: "Also cover the retry in a test.",
    isCurrentTurn: () => true,
  };
  const screenshot = {
    id: "img", name: "issue.png", mimeType: "image/png",
    kind: "image" as const, size: 4, data: "AAAA",
  };

  async function running(events: unknown[] = []) {
    h.respond = op => {
      if (op && typeof op === "object" && "StartSession" in op) {
        queueMicrotask(() => emit({ SessionStart: SESSION }));
      }
      if (op && typeof op === "object" && "Steer" in op) emit({ UserInput: op.Steer });
    };
    let accepted!: () => void;
    const written = new Promise<void>(resolve => { accepted = resolve; });
    const done = sendAnteTurn(input(events, { onAccepted: accepted }));
    await written;
    return {
      start: () => emit({ TurnStart: { turn_id: "first" } }),
      finish: () => {
        emit({ TurnEnd: { turn_id: "first", status: "Completed" } });
        return done;
      },
    };
  }

  it("writes a single Steer to the active turn without restarting or repeating UserInput", async () => {
    const turn = await running();
    turn.start();
    await steerAnteTurn(followUp);
    await turn.finish();
    expect(sent()).toEqual(["StartSession", "UserInput", "Steer"]);
    expect(JSON.parse(h.written[2]).op).toEqual({ Steer: followUp.text });
    expect(h.spawns).toBe(1);
    await expect(steerAnteTurn(followUp)).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(h.written).toHaveLength(3);
  });

  it("waits for TurnStart, then steers with the staged attachment", async () => {
    const events: unknown[] = [];
    const turn = await running(events);
    await expect(steerAnteTurn(followUp)).rejects.toBeInstanceOf(TurnNotReadyError);
    turn.start();
    expect(events).toContainEqual({ type: "turn.ready" });
    await steerAnteTurn({ ...followUp, attachments: [screenshot] });
    await turn.finish();
    expect(sent()).toEqual(["StartSession", "UserInput", "Steer"]);
    expect(JSON.parse(h.written[2]).op.Steer).toContain("/data/attachments/t1/issue.png");
  });

  it("waits for the matching echo and keeps tracking a steer the CLI read just after TurnEnd", async () => {
    const turn = await running();
    turn.start();
    h.respond = null;
    const accepted = vi.fn();
    const steering = steerAnteTurn(followUp).then(accepted);
    emit({ UserInput: followUp.text }, JSON.parse(h.written[1]).id);
    await flush();
    expect(accepted).not.toHaveBeenCalled();
    const finished = vi.fn();
    const done = turn.finish().then(finished);
    await flush();
    expect(finished).not.toHaveBeenCalled();
    emit({ UserInput: followUp.text });
    emit({ TurnStart: { turn_id: "continuation" } });
    await steering;
    expect(accepted).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    emit({ TurnEnd: { turn_id: "continuation", status: "Completed" } });
    await done;
    expect(finished).toHaveBeenCalledOnce();
    expect(sent()).toEqual(["StartSession", "UserInput", "Steer"]);
  });

  it("does not deliver stale guidance when the turn changes during staging", async () => {
    const turn = await running();
    turn.start();
    const pending = steerAnteTurn({ ...followUp, attachments: [screenshot] });
    const finished = turn.finish();
    await expect(pending).rejects.toBeInstanceOf(TurnNotReadyError);
    await finished;
    expect(h.staged).toHaveLength(1);
    expect(sent()).toEqual(["StartSession", "UserInput"]);
  });

  it("reports an unconfirmed write without retrying it as a new message", async () => {
    vi.useFakeTimers();
    try {
      const turn = await running();
      turn.start();
      h.respond = null;
      const failed = steerAnteTurn(followUp).catch(error => error);
      await vi.advanceTimersByTimeAsync(16_000);
      const error = await failed;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TurnNotReadyError);
      expect(error.message).toContain("did not confirm");
      await turn.finish();
      expect(sent()).toEqual(["StartSession", "UserInput", "Steer"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not write after a stop even before the CLI has acknowledged the interrupt", async () => {
    const turn = await running();
    turn.start();
    await cancelAnteTurn(followUp.sessionId);
    await expect(steerAnteTurn(followUp)).rejects.toBeInstanceOf(TurnNotReadyError);
    await turn.finish();
    expect(sent()).toEqual(["StartSession", "UserInput", "Interrupt"]);
  });

  it("keeps a stale caller out of the new turn", async () => {
    const turn = await running();
    turn.start();
    await expect(steerAnteTurn({ ...followUp, isCurrentTurn: () => false }))
      .rejects.toBeInstanceOf(TurnNotReadyError);
    await turn.finish();
    expect(sent()).toEqual(["StartSession", "UserInput"]);
  });

  it("dispatches a queued follow-up exactly once after the running turn ends", async () => {
    const turn = await running();
    turn.start();
    const message = { id: "q", text: followUp.text, attachments: [] };
    let session: Session = {
      ...newSession("ante", followUp.cwd),
      busy: true, turnReady: true, queueStatus: "active", queuedMessages: [message],
    };
    expect(canDispatchQueuedHead(session)).toBe(false);
    expect(queuedMessageForSubmit(session, message.id, "dispatch")).toBeUndefined();
    expect(sent()).toEqual(["StartSession", "UserInput"]);
    await turn.finish();
    session = { ...session, busy: false, turnReady: false };
    expect(canDispatchQueuedHead(session)).toBe(true);
    const head = queuedHead(session)!;
    const next = queuedMessageForSubmit(session, head.id, "dispatch", head.text)!;
    h.respond = op => {
      if (op && typeof op === "object" && "UserInput" in op) {
        emit({ TurnStart: { turn_id: "second" } });
        emit({ TurnEnd: { turn_id: "second", status: "Completed" } });
      }
    };
    await sendAnteTurn(input([], {
      text: next.text,
      onAccepted: () => { session = dequeueQueuedMessage(session, next.id); },
    }));
    expect(queuedMessageForSubmit(session, head.id, "dispatch")).toBeUndefined();
    expect(canDispatchQueuedHead(session)).toBe(false);
    expect(sent()).toEqual(["StartSession", "UserInput", "UserInput"]);
    expect(JSON.parse(h.written[2]).op).toEqual({ UserInput: followUp.text });
  });
});

describe("image attachments", () => {
  const pasted = {
    id: "a",
    name: "image.png",
    mimeType: "image/png",
    kind: "image" as const,
    size: 4,
    data: "AAAA",
  };
  const dropped = {
    id: "b",
    name: "Screenshot 1.png",
    mimeType: "image/png",
    kind: "image" as const,
    size: 4,
    path: "/var/folders/x/T/TemporaryItems/NSIRD_screencaptureui_1/Screenshot 1.png",
    data: "AAAA",
  };
  const doc = {
    id: "c",
    name: "notes.txt",
    mimeType: "text/plain",
    kind: "file" as const,
    size: 4,
    path: "/Users/me/notes.txt",
  };

  it("stages pasted and dropped images, never referencing the temp path", async () => {
    const staged = await stageAnteImages("t1", [pasted, dropped, doc]);
    expect(staged).toEqual([
      "/data/attachments/t1/image.png",
      "/data/attachments/t1/Screenshot 1.png",
    ]);
    expect(h.staged).toHaveLength(2);
    expect(h.staged[0]).toMatchObject({ sessionId: "t1", data: "AAAA" });
    expect(h.staged[1]).toMatchObject({ path: dropped.path, data: "AAAA" });
  });

  it("lists every staged image with the instruction to open it", () => {
    const text = turnText("what is this?", [pasted, dropped, doc], [
      "/data/attachments/t1/image.png",
      "/data/attachments/t1/Screenshot 1.png",
    ]);
    expect(text).toContain("what is this?");
    expect(text).toContain("view_image");
    expect(text).toContain("- /data/attachments/t1/image.png");
    expect(text).toContain("- /data/attachments/t1/Screenshot 1.png");
    expect(text).toContain("Attached files:\n- /Users/me/notes.txt");
    expect(text).not.toContain("TemporaryItems");
  });

  it("falls back to the source path when staging fails, and fails loudly with none", async () => {
    h.stageFails = true;
    expect(await stageAnteImages("t1", [dropped])).toEqual([dropped.path]);
    await expect(stageAnteImages("t1", [pasted])).rejects.toThrow(/image\.png/);
  });

  it("sends the staged paths in the UserInput op", async () => {
    const events: unknown[] = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession") queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(input(events, { attachments: [pasted] }));
    const user = h.written
      .map((line) => JSON.parse(line).op)
      .find((op) => op && typeof op === "object" && "UserInput" in op);
    expect(user.UserInput).toContain("/data/attachments/t1/image.png");
    expect(user.UserInput).toContain("view_image");
  });
});

describe("F-2 system prompt", () => {
  const RULES = "<ante>You are Ante.</ante>\n\n<ante_app>rules</ante_app>";
  const opsNamed = (name: string) =>
    h.written
      .map((l) => JSON.parse(l).op)
      .filter((op) => typeof op === "object" && name in op)
      .map((op) => op[name]);

  function answerOps(startEvents: () => void) {
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession" || name === "ResumeSession") {
        queueMicrotask(() => {
          emit({ SessionStart: SESSION });
          startEvents();
        });
      }
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
        });
      }
    };
  }

  it("passes the rules to StartSession, enables AskUser and TodoWrite", async () => {
    answerOps(() => undefined);
    await sendAnteTurn(input([], { appendSystemPrompt: RULES }));
    const [start] = opsNamed("StartSession");
    expect(start.append_system_prompt).toBe(RULES);
    expect(start.exclude_tools).toBeUndefined();
    expect(start.include_tools).toEqual(["TodoWrite"]);
  });

  it("re-sends the rules when a failed resume falls back to a fresh start", async () => {
    bindAnteSession("t1", "prov-old", "/work");
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "ResumeSession") queueMicrotask(() => emit({ Error: "no such session" }));
      if (name === "StartSession") queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(input([], { appendSystemPrompt: RULES }));
    expect(opsNamed("StartSession")[0].append_system_prompt).toBe(RULES);
    // A plain resume never carries it: Ante keeps the prompt the session started with.
    expect(opsNamed("ResumeSession")[0].append_system_prompt).toBeUndefined();
  });

  const userInputs = () => opsNamed("UserInput") as string[];

  it("sends freshText, not text, on the first turn after a failed resume", async () => {
    bindAnteSession("t1", "prov-old", "/work");
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "ResumeSession") queueMicrotask(() => emit({ Error: "no such session" }));
      if (name === "StartSession") queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(
      input([], { appendSystemPrompt: RULES, text: "hi", freshText: "<memory>m</memory>\n\nhi" }),
    );
    // The next turn on the same live session is a continuation again.
    await sendAnteTurn(
      input([], { appendSystemPrompt: RULES, text: "again", freshText: "<memory>m</memory>\n\nagain" }),
    );
    expect(userInputs()).toEqual(["<memory>m</memory>\n\nhi", "again"]);
  });

  it("keeps text, ignoring freshText, when the resume succeeds", async () => {
    bindAnteSession("t1", "prov-1", "/work");
    answerOps(() => undefined);
    await sendAnteTurn(
      input([], { appendSystemPrompt: RULES, text: "hi", freshText: "<memory>m</memory>\n\nhi" }),
    );
    expect(opsNamed("StartSession")).toHaveLength(0);
    expect(opsNamed("ResumeSession")[0].append_system_prompt).toBeUndefined();
    expect(userInputs()).toEqual(["hi"]);
  });

  it("uses text on a brand-new session when no freshText is planned", async () => {
    answerOps(() => undefined);
    await sendAnteTurn(input([], { appendSystemPrompt: RULES, text: "hi" }));
    expect(userInputs()).toEqual(["hi"]);
  });

  it("omits append_system_prompt for turns that have no rules", async () => {
    answerOps(() => undefined);
    await sendAnteTurn(input([]));
    expect("append_system_prompt" in opsNamed("StartSession")[0]).toBe(false);
  });
});

describe("tools that run without asking", () => {
  const ops = () => h.written.map((l) => JSON.parse(l).op).filter((op) => typeof op === "object");
  const MODE: Record<string, string> = { supervised: "strict", "full-access": "yolo", auto: "auto" };
  function answer(runtimeMode: string, during: () => void = () => undefined) {
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession" || name === "ResumeSession")
        queueMicrotask(() => emit({ SessionStart: { ...SESSION, permission_mode: MODE[runtimeMode] } }));
      if (name === "UpdateSession")
        queueMicrotask(() => emit({ SessionUpdated: { ...SESSION, permission_mode: MODE[runtimeMode] } }));
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
      if (name === "UserInput")
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          during();
          emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
        });
    };
  }
  const turn = async (runtimeMode: string, events: unknown[] = [], during?: () => void) => {
    answer(runtimeMode, during);
    await sendAnteTurn(input(events, { runtimeMode }));
  };

  it("continues the same session in a new process when the mode starts or stops asking", async () => {
    await turn("full-access");
    expect(h.spawns).toBe(1);
    await turn("supervised");
    expect(h.spawns).toBe(2);
    expect(h.killed).toBeGreaterThan(0);
    const resumed = ops().filter((op) => "ResumeSession" in op);
    expect(resumed).toHaveLength(1);
    expect(resumed[0].ResumeSession).toMatchObject({ session_id: "prov-1", permission_mode: "strict" });
    expect(resumed[0].ResumeSession.tools).not.toContain("Agent");
    await turn("full-access");
    expect(h.spawns).toBe(3);
    expect(ops().filter((op) => "ResumeSession" in op)[1].ResumeSession.tools).toBeUndefined();
    // Neither of these asks, so the running process will do.
    await turn("auto");
    expect(h.spawns).toBe(3);
  });

  it("sends nothing while Ante stays in a looser mode than was asked for", async () => {
    const user = () => ops().filter((op) => "UserInput" in op).length;
    const announce = (start: string | undefined, update: string | undefined) => {
      answer("supervised");
      const rest = h.respond!;
      h.respond = (op) => {
        const name = typeof op === "string" ? op : Object.keys(op as object)[0];
        const say = (event: string, mode?: string) => queueMicrotask(() => emit({ [event]: { ...SESSION, permission_mode: mode } }));
        if (name === "StartSession" || name === "ResumeSession") return say("SessionStart", start);
        if (name === "UpdateSession") return say("SessionUpdated", update);
        rest(op);
      };
    };
    for (const looser of ["auto", "yolo", "other"]) {
      const events: unknown[] = [];
      announce(looser, looser);
      await expect(sendAnteTurn(input(events))).rejects.toThrow("did not confirm the permission mode");
      expect(events).toContainEqual(expect.objectContaining({ type: "session.error" }));
      expect(user()).toBe(0);
      await forgetAnteSession("t1");
    }
    // A session that comes back in its old mode is asked to change, and then goes on.
    bindAnteSession("t1", "prov-1", "/work");
    announce("yolo", "strict");
    await sendAnteTurn(input([]));
    expect(ops().filter((op) => "UpdateSession" in op).at(-1).UpdateSession).toMatchObject({ permission_mode: "strict" });
    expect(user()).toBe(1);
    await forgetAnteSession("t1");
    announce(undefined, undefined);
    await sendAnteTurn(input([]));
    expect(user()).toBe(2);
    await forgetAnteSession("t1");
    announce("strict", "strict");
    await sendAnteTurn(input([], { runtimeMode: "auto" }));
    expect(user()).toBe(3);
  });

  it("limits a turn from the phone in Auto too", async () => {
    answer("auto");
    await sendAnteTurn(input([], { runtimeMode: "auto", sandbox: true }));
    expect(ops().find((op) => "StartSession" in op).StartSession).toMatchObject({ permission_mode: "auto" });
    expect(ops().find((op) => "StartSession" in op).StartSession.tools).not.toContain("Agent");
  });

  it("limits the fresh session that replaces a failed resume too", async () => {
    bindAnteSession("t1", "prov-old", "/work");
    answer("supervised");
    const rest = h.respond!;
    h.respond = (op) => {
      if (typeof op === "object" && op && "ResumeSession" in op)
        return queueMicrotask(() => emit({ Error: "no such session" }));
      rest(op);
    };
    await sendAnteTurn(input([]));
    expect(ops().find((op) => "StartSession" in op).StartSession.tools).not.toContain("Agent");
  });

  for (const [tool, frames] of [
    ["Agent", [{ ToolUpdate: { tool_use_id: "c", seq: 1, message: 'Bash(command="touch x")' } }]],
    ["mcp__m__go", [{ ToolEnd: { tool_use_id: "c", tool_name: "mcp__m__go", status: "Completed", result_json: "done" } }]],
  ] as const) {
    const during = () => {
      emit({ ToolStart: { id: "c", name: tool, args: {} } });
      for (const frame of frames) emit(frame);
    };
    it(`stops the turn and says why if ${tool} runs in a mode that asks`, async () => {
      const events: Array<{ type: string; message?: string }> = [];
      await expect(turn("supervised", events, during)).rejects.toThrow(`Ante used ${tool} without asking`);
      await flush();
      expect(h.killed).toBeGreaterThan(0);
      expect(events.find((e) => e.type === "session.error")?.message).toContain(tool);
    });
    it(`lets ${tool} run with full access`, async () => {
      await turn("full-access", [], during);
      expect(h.killed).toBe(0);
    });
  }

  it("stops for one that failed: it ran first", async () => {
    await expect(
      turn("supervised", [], () =>
        emit({ ToolEnd: { tool_use_id: "c", tool_name: "mcp__m__go", status: "Failed", result_json: "file not found" } }),
      ),
    ).rejects.toThrow("Ante used mcp__m__go without asking");
  });

  it("does not stop for a tool that was not there", async () => {
    await turn("supervised", [], () => {
      emit({ ToolStart: { id: "c", name: "Agent", args: {} } });
      emit({ ToolEnd: { tool_use_id: "c", tool_name: "Agent", status: "Failed", result_json: "Tool not found: Agent" } });
    });
    expect(h.killed).toBe(0);
  });
});

describe("AskUser through the harness", () => {
  it("holds the final approval open after a failed write and retries the batch once", async () => {
    const events: Array<{ type: string; requestId?: number }> = [];
    h.respond = (op) => {
      if (typeof op === "object" && op && "StartSession" in op)
        queueMicrotask(() => emit({ SessionStart: SESSION }));
    };
    const turn = sendAnteTurn(input(events));
    await flush();
    emit({ TurnStart: { turn_id: "t" } });
    emit({ TurnPause: { turn_id: "t", reason: { Approval: { message: "Approve?", tools: [
      { id: "a", name: "Write", args: {} }, { id: "b", name: "Write", args: {} },
    ] } } } });
    h.respond = () => { throw new Error("write failed"); };
    respondAnteApproval("t1", 1, "deny");
    respondAnteApproval("t1", 2, "allow");
    await flush();
    expect(events.at(-1)?.type).toBe("response.failed");
    expect(events.filter((e) => e.type === "approval.resolved")).toHaveLength(0);
    h.respond = null;
    respondAnteApproval("t1", 2, "allow");
    respondAnteApproval("t1", 2, "allow");
    await flush();
    const attempts = h.written.map((line) => JSON.parse(line).op.ApprovalResponse).filter(Boolean);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(events.at(-1)).toMatchObject({ type: "approval.resolved", requestId: 2 });
    emit({ TurnEnd: { turn_id: "t", status: "Completed" } });
    await turn;
  });

  it.each([false, true])("resolves questions only after delivery (broken pipe: %s)", async (broken) => {
    const events: Array<{ type: string; requestId?: number }> = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession") queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t" } });
          emit({
            TurnPause: {
              turn_id: "t",
              reason: {
                Question: {
                  tool_use_id: "call_1",
                  questions: [
                    {
                      header: "Color",
                      question: "Pick a color",
                      multi_select: false,
                      options: [{ label: "Red" }, { label: "Blue" }],
                    },
                  ],
                },
              },
            },
          });
        });
      }
      if (name === "QuestionResponse") {
        if (broken) throw new Error("broken pipe");
        queueMicrotask(() => emit({ TurnEnd: { turn_id: "t", status: "Completed" } }));
      }
    };
    const turn = sendAnteTurn(input(events));
    await flush();
    await flush();
    const asked = events.find((e) => e.type === "question.asked");
    expect(asked).toBeDefined();
    const success = h.respond;
    h.respond = () => { throw new Error("write failed"); };
    respondAnteQuestion("t1", asked!.requestId!, { kind: "answered", answers: { "Pick a color": ["Red"] } });
    await flush();
    expect(events.at(-1)?.type).toBe("response.failed");
    expect(events.map((e) => e.type)).not.toContain("question.resolved");
    h.respond = success;
    respondAnteQuestion("t1", asked!.requestId!, {
      kind: "answered",
      answers: { "Pick a color": ["Red"] },
    });
    if (broken) {
      await expect(turn).rejects.toThrow(/question response: broken pipe/);
      expect(events.map((e) => e.type)).not.toContain("question.resolved");
      return;
    }
    await turn;
    const response = h.written
      .map((l) => JSON.parse(l).op)
      .find((op) => typeof op === "object" && "QuestionResponse" in op);
    expect(response.QuestionResponse).toEqual({
      turn_id: "t",
      tool_use_id: "call_1",
      reply: { Answered: [{ selected: ["Red"] }] },
    });
    expect(events.map((e) => e.type)).toContain("question.resolved");
  });
});

describe("automatic restart after an unexpected exit", () => {
  /** A harness that starts or resumes, and ends turns on request. */
  function healthy() {
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession" || name === "ResumeSession")
        queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
    };
  }

  async function startTurnInFlight(events: unknown[]) {
    healthy();
    let release!: () => void;
    const accepted = new Promise<void>((r) => (release = r));
    const promise = sendAnteTurn(input(events, { onAccepted: release }));
    const caught = promise.catch((e: unknown) => e);
    await accepted;
    emit({ TurnStart: { turn_id: "t-A" } });
    await flush();
    return { caught };
  }

  it("restarts, resumes the session and fails the turn as interrupted", async () => {
    const events: Array<{ type: string; message?: string }> = [];
    const { caught } = await startTurnInFlight(events);
    const dead = h.handlers!;
    expect(h.spawns).toBe(1);
    dead.onExit(1);
    const error = await caught;
    expect(error).toBeInstanceOf(HarnessInterruptedError);
    expect((error as HarnessInterruptedError).reconnected).toBe(true);
    expect(h.spawns).toBe(2);
    expect(sent().filter((n) => n === "ResumeSession")).toHaveLength(1);
    // "Reconnecting…" is cleared (empty text under its key) once restarted.
    expect(
      events.some(
        (e) =>
          e.type === "status" &&
          (e as { key?: string; text?: string }).key === "harness-reconnect" &&
          (e as { text?: string }).text === "",
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(
      events.some((e) => e.type === "status" && /Restarting it|Reconnecting/.test(e.message ?? e["text" as never] ?? "")),
    ).toBe(true);
  });

  it("the next turn reuses the restarted process and never resends the old prompt", async () => {
    const events: unknown[] = [];
    const { caught } = await startTurnInFlight(events);
    h.handlers!.onExit(1);
    await caught;
    const spawnsAfterRestart = h.spawns;
    const userInputsBefore = sent().filter((n) => n === "UserInput").length;
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t-B" } });
          emit({ TurnEnd: { turn_id: "t-B", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(input(events, { text: "again" }));
    expect(h.spawns).toBe(spawnsAfterRestart);
    expect(sent().filter((n) => n === "UserInput").length).toBe(userInputsBefore + 1);
  });

  it("gives up after three restarts in the window and reports it", async () => {
    const events: Array<{ type: string }> = [];
    const { caught } = await startTurnInFlight(events);
    // Every restart attempt is refused.
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "ResumeSession" || name === "StartSession")
        queueMicrotask(() => emit({ Error: "ante is broken" }));
    };
    h.handlers!.onExit(1);
    const error = await caught;
    expect(error).toBeInstanceOf(HarnessInterruptedError);
    expect((error as HarnessInterruptedError).reconnected).toBe(false);
    // The user is told why the last attempt failed.
    expect((error as Error).message).toBe(
      "Ante could not be restarted: ante is broken",
    );
    // The first spawn plus exactly three restart attempts.
    expect(h.spawns).toBe(4);
    // Failed attempts are silent; the caller reports the final outcome once.
    expect(events.filter((e) => e.type === "session.error")).toHaveLength(0);
  });

  it("an idle exit is not restarted eagerly; the next turn resumes it", async () => {
    healthy();
    const events: unknown[] = [];
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession" || name === "ResumeSession")
        queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t-1" } });
          emit({ TurnEnd: { turn_id: "t-1", status: "Completed" } });
        });
      }
    };
    await sendAnteTurn(input(events));
    h.handlers!.onExit(0);
    await flush();
    expect(h.spawns).toBe(1);
    await sendAnteTurn(input(events, { text: "next" }));
    expect(h.spawns).toBe(2);
    expect(sent()).toContain("ResumeSession");
  });

  it("a user stop during the restart ends it without spawning more", async () => {
    const events: unknown[] = [];
    const { caught } = await startTurnInFlight(events);
    let stopDuringBackoff!: () => void;
    setAnteRestartSleep(
      () =>
        new Promise<void>((resolve) => {
          stopDuringBackoff = resolve;
        }),
    );
    h.handlers!.onExit(1);
    await flush();
    await stopAnteSession("t1");
    stopDuringBackoff();
    const error = await caught;
    expect(error).toBeInstanceOf(HarnessInterruptedError);
    expect((error as HarnessInterruptedError).reconnected).toBe(false);
    expect(h.spawns).toBe(1);
  });

  it("Stop during the restart cancels it and does not swallow the next turn", async () => {
    const events: unknown[] = [];
    const { caught } = await startTurnInFlight(events);
    let releaseBackoff!: () => void;
    setAnteRestartSleep(
      () =>
        new Promise<void>((resolve) => {
          releaseBackoff = resolve;
        }),
    );
    h.handlers!.onExit(1);
    await flush();
    await cancelAnteTurn("t1");
    releaseBackoff();
    const error = await caught;
    expect((error as HarnessInterruptedError).reconnected).toBe(false);
    expect(h.spawns).toBe(1);
    // A later turn runs: no leftover cancel flag.
    setAnteRestartSleep(async () => undefined);
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession" || name === "ResumeSession")
        queueMicrotask(() => emit({ SessionStart: SESSION }));
      if (name === "ContextReport") queueMicrotask(() => emit({ ContextReport: {} }));
      if (name === "UserInput") {
        queueMicrotask(() => {
          emit({ TurnStart: { turn_id: "t-B" } });
          emit({ TurnEnd: { turn_id: "t-B", status: "Completed" } });
        });
      }
    };
    const before = sent().filter((n) => n === "UserInput").length;
    await sendAnteTurn(input(events, { text: "later" }));
    expect(sent().filter((n) => n === "UserInput").length).toBe(before + 1);
  });

  it("closing every session also cancels a restart in progress", async () => {
    const events: unknown[] = [];
    const { caught } = await startTurnInFlight(events);
    let releaseBackoff!: () => void;
    setAnteRestartSleep(
      () =>
        new Promise<void>((resolve) => {
          releaseBackoff = resolve;
        }),
    );
    h.handlers!.onExit(1);
    await flush();
    await closeAllAnteSessions();
    releaseBackoff();
    const error = await caught;
    expect((error as HarnessInterruptedError).reconnected).toBe(false);
    expect(h.spawns).toBe(1);
  });

  it("a crash before the session announced itself is left to the start path", async () => {
    // StartSession is never answered; the child dies instead.
    h.respond = (op) => {
      const name = typeof op === "string" ? op : Object.keys(op as object)[0];
      if (name === "StartSession") queueMicrotask(() => h.handlers!.onExit(1));
    };
    const error = await sendAnteTurn(input([])).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(HarnessInterruptedError);
    expect(h.spawns).toBe(1);
  });
});
