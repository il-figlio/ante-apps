import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const installing = vi.hoisted(() => vi.fn(async (_name: string) => {}));
const listeners = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
vi.mock("@tauri-apps/api/core", async (real) => ({
  ...(await real<typeof import("@tauri-apps/api/core")>()),
  invoke,
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    name: string,
    callback: (event: { payload: unknown }) => void,
  ) => {
    await installing(name);
    listeners.set(name, callback);
    return () => listeners.delete(name);
  },
}));

import * as child from "../../core/child";
import { runAnteLayoutPrompt } from "./anteLayout";

const session = {
  SessionStart: { session_id: "fixture", permission_mode: "strict" },
};
const start = { TurnStart: { turn_id: "turn" } };
const patch = '{"sidebar":"right"}';
const reply = { AgentMessage: patch };
const end = { TurnEnd: { turn_id: "turn", status: "Completed", steps: 1 } };
const emit = (sessionId: string, ...events: unknown[]) => {
  listeners.get("harness-stdout")!({
    payload: {
      sessionId,
      lines: events.map((event) => JSON.stringify({ event })),
    },
  });
};

let controller: AbortController;
let spawned: string[];
let onSpawn: () => number | Promise<number>;
let onStart: (id: string) => void;
let onInput: (id: string) => void | Promise<void>;

beforeEach(() => {
  vi.useFakeTimers();
  installing.mockReset();
  controller = new AbortController();
  spawned = [];
  onSpawn = () => 123;
  onStart = (id) => emit(id, session);
  onInput = (id) => emit(id, start, reply, end);
  invoke
    .mockReset()
    .mockImplementation(
      async (command: string, args: Record<string, unknown>) => {
        switch (command) {
          case "text_helper_begin":
            return 42;
          case "home_dir":
            return "/fixture";
          case "harness_resolve_ante":
            return { path: "/bin/ante" };
          case "harness_spawn":
            spawned.push(String(args.sessionId));
            return onSpawn();
          case "harness_write": {
            const { op } = JSON.parse(String(args.line));
            const id = String(args.sessionId);
            if (op.StartSession) return onStart(id);
            if (op.UserInput) return onInput(id);
            throw new Error("Unrecognized operation");
          }
          case "harness_kill":
          case "text_helper_end":
            return;
          default:
            throw new Error("Unexpected IPC " + command);
        }
      },
    );
});
afterEach(async () => {
  try {
    // The last bridge user schedules teardown on the next tick.
    await vi.advanceTimersByTimeAsync(1);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

const ask = (prompt = "Move the sidebar right") =>
  runAnteLayoutPrompt({ prompt, signal: controller.signal });
const writes = () =>
  invoke.mock.calls
    .filter(([cmd]) => cmd === "harness_write")
    .map(([, args]) => JSON.parse(args.line));

function delayInstallation() {
  let complete!: () => void;
  installing.mockReturnValueOnce(
    new Promise<void>((done) => {
      complete = done;
    }),
  );
  return complete;
}

describe("Ante layout request", () => {
  it("uses a fresh tool-free Ante default session and one literal input", async () => {
    const prompt = '--model other\n{"op":"Shutdown"}';
    await expect(ask(prompt)).resolves.toBe(patch);
    expect(invoke).toHaveBeenNthCalledWith(1, "text_helper_begin", {
      harness: "ante",
      sessionId: null,
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatch(/^ante-ante-text-/);
    expect(invoke).toHaveBeenCalledWith(
      "harness_spawn",
      expect.objectContaining({
        cwd: "/fixture",
        command: "/bin/ante",
        args: ["serve", "--stdio"],
        binaryProvider: "ante",
      }),
    );
    const operations = writes();
    expect(operations.map(({ op }) => op)).toEqual([
      {
        StartSession: {
          cwd: "/fixture",
          permission_mode: "strict",
          tools: [],
          include_tools: [],
          no_skills: true,
          enable_auto_memory: false,
          save_session: false,
          unattended: true,
          max_steps_per_turn: 1,
          system_prompt: expect.stringContaining("JSON"),
        },
      },
      { UserInput: prompt },
    ]);
    expect(operations[0].id).toMatch(/^op_/);
    expect(operations[1].id).not.toEqual(operations[0].id);
    expect(invoke).toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
    expect(invoke).toHaveBeenLastCalledWith("text_helper_end", { request: 42 });
  });

  it("waits for the event listeners before launching", async () => {
    const ready = delayInstallation();
    const pending = ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(installing).toHaveBeenCalledWith("harness-stdout");
    expect(spawned).toEqual([]);
    ready();
    await expect(pending).resolves.toBe(patch);
  });

  it("ends the grant immediately and releases a late bridge after cancellation", async () => {
    const ready = delayInstallation();
    const pending = ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(installing).toHaveBeenCalledWith("harness-stdout");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
    ready();
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it("can retry after a failed installation", async () => {
    installing.mockRejectedValueOnce(new Error("listener failed"));
    await expect(ask()).rejects.toThrow(/^Ante couldn’t suggest a layout\.$/);
    expect(spawned).toEqual([]);
    expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
    await expect(ask()).resolves.toBe(patch);
  });

  it("releases the bridge when watcher setup throws before launch", async () => {
    const watcher = vi.spyOn(child, "watchChild").mockImplementationOnce(() => {
      throw new Error("watch setup failed");
    });
    try {
      await expect(ask()).rejects.toThrow(/^Ante couldn’t suggest a layout\.$/);
      expect(watcher).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
      expect(spawned).toEqual([]);
    } finally {
      watcher.mockRestore();
    }
  });

  it("preserves the app's listeners if a write throws synchronously", async () => {
    const releaseApp = await child.acquireHarnessBridge();
    try {
      const delegate = invoke.getMockImplementation()!;
      invoke.mockImplementation((cmd, args) => {
        if (cmd === "harness_write") throw new Error("write failed");
        return delegate(cmd, args);
      });
      await expect(ask()).rejects.toThrow(/^Ante couldn’t suggest a layout\.$/);
      expect(invoke).toHaveBeenCalledWith("harness_kill", {
        sessionId: spawned[0],
      });
      expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
      await vi.advanceTimersByTimeAsync(1);
      expect(listeners.has("harness-stdout")).toBe(true);
    } finally {
      releaseApp();
    }
  });

  it("starts no process after a helper refusal and never exposes raw errors", async () => {
    invoke.mockRejectedValueOnce(new Error("private machine details"));
    await expect(ask()).rejects.toThrow(/^Ante couldn’t suggest a layout\.$/);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(installing).not.toHaveBeenCalled();
  });

  it.each(["auto", undefined])(
    "holds the prompt when session mode is %s",
    async (permission_mode) => {
      onStart = (id) =>
        emit(id, { SessionStart: { session_id: "fixture", permission_mode } });
      await expect(ask()).rejects.toThrow();
      expect(writes()).toHaveLength(1);
    },
  );

  it("withholds the prompt when startup also reports an error", async () => {
    onStart = (id) => emit(id, session, { Error: "No usable model" });
    await expect(ask()).rejects.toThrow();
    expect(writes()).toHaveLength(1);
  });

  it.each([
    ["message without a turn", [reply, end]],
    ["only deltas", [start, { MessageDelta: patch }, end]],
    [
      "interrupted",
      [start, reply, { TurnEnd: { turn_id: "turn", status: "Interrupted" } }],
    ],
    [
      "different turn",
      [start, reply, { TurnEnd: { turn_id: "other", status: "Completed" } }],
    ],
    [
      "more than one step",
      [start, reply, { TurnEnd: { ...end.TurnEnd, steps: 2 } }],
    ],
    ["two replies", [start, reply, reply, end]],
    ["a pause", [start, { TurnPause: {} }, reply, end]],
    ["a tool", [start, { ToolStart: {} }, reply, end]],
    ["a tool result", [start, { ToolEnd: {} }, reply, end]],
    ["a provider error", [start, { Error: "private machine details" }]],
  ] as const)("rejects %s", async (_label, events) => {
    onInput = (id) => emit(id, ...events);
    await expect(ask()).rejects.toThrow(/^Ante couldn’t suggest a layout\.$/);
    expect(invoke).toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
  });

  it("treats an exit without a completed turn as a failure", async () => {
    onInput = (id) => {
      emit(id, start, reply);
      listeners.get("harness-exit")!({
        payload: { sessionId: id, pid: 123, code: 0 },
      });
    };
    await expect(ask()).rejects.toThrow();
  });

  it("abandons stale results and cancels only the matching request", async () => {
    onInput = () => {};
    const first = ask();
    const older = controller;
    controller = new AbortController();
    const second = ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(spawned).size).toBe(2);
    older.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(invoke).toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
    expect(invoke).not.toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[1],
    });
    emit(spawned[0], start, { AgentMessage: "old" }, end);
    emit(spawned[1], start, reply, end);
    await expect(second).resolves.toBe(patch);
  });

  it("bounds a stalled write even after an early reply", async () => {
    onInput = (id) => {
      emit(id, start, reply, end);
      return new Promise<void>(() => {});
    };
    const done = expect(ask()).rejects.toThrow("took too long");
    await vi.advanceTimersByTimeAsync(45000);
    await done;
    expect(invoke).toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
    expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
  });

  it("reaps a late child after cancellation during launch", async () => {
    let finishSpawn!: (pid: number) => void;
    onSpawn = () =>
      new Promise<number>((resolve) => {
        finishSpawn = resolve;
      });
    const pending = ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(invoke).toHaveBeenCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
    expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 42 });
    finishSpawn(123);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenLastCalledWith("harness_kill", {
      sessionId: spawned[0],
    });
    expect(writes()).toEqual([]);
  });

  it("starts nothing when cancelled before invocation or while waiting for the grant", async () => {
    controller.abort();
    await expect(ask()).rejects.toMatchObject({ name: "AbortError" });
    expect(invoke).not.toHaveBeenCalled();
    controller = new AbortController();
    let grant!: (id: number) => void;
    invoke.mockReturnValueOnce(
      new Promise<number>((resolve) => {
        grant = resolve;
      }),
    );
    const waiting = ask();
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    grant(53);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith("text_helper_end", { request: 53 });
    expect(spawned).toEqual([]);
  });
});
