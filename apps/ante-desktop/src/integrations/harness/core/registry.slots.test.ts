import { TurnNotReadyError } from "./types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelHarnessTurn,
  isWaitingForTurnSlot,
  registerHarness,
  resetHarnessIdlePark,
  sendHarnessTurn,
  steerHarnessTurn,
  type HarnessAdapter,
} from "./registry";
import { TurnSlotLedger, type TurnSlotWait } from "./turnScheduler";
import {
  TurnSlotCancelledError,
  configureTurnSlots,
  localTurnSlotAuthority,
  setTurnSlotAuthority,
  turnSlotSnapshot,
} from "./turnSlots";
import type { HarnessEvent, SendTurnInput, SteerTurnInput } from "./types";

/** An adapter whose turns run until the test ends them. */
function controllable() {
  const running = new Map<string, () => void>();
  const sent: string[] = [];
  const steered: { sessionId: string; text: string }[] = [];
  const adapter: HarnessAdapter = {
    id: "codex",
    live: true,
    sendTurn: (input: SendTurnInput) =>
      new Promise<void>((resolve) => {
        sent.push(input.sessionId);
        input.onAccepted?.();
        running.set(input.sessionId, () => {
          running.delete(input.sessionId);
          resolve();
        });
      }),
    async steerTurn(input: SteerTurnInput) {
      steered.push({ sessionId: input.sessionId, text: input.text });
    },
    async cancelTurn(sessionId) {
      running.get(sessionId)?.();
    },
    respondApproval() {},
    async stopSession() {},
    async forgetSession() {},
    bindSession() {},
  };
  registerHarness(adapter);
  return { running, sent, steered };
}

function turn(sessionId: string, events: HarnessEvent[] = [], extra = {}) {
  return sendHarnessTurn({
    harness: "codex",
    sessionId,
    cwd: "/tmp",
    model: "m",
    text: "hi",
    onEvent: (event) => events.push(event),
    ...extra,
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("turn scheduler gate in sendHarnessTurn", () => {
  beforeEach(() => {
    setTurnSlotAuthority(
      localTurnSlotAuthority(new TurnSlotLedger({ local: 1 })),
    );
  });
  afterEach(() => {
    setTurnSlotAuthority();
    resetHarnessIdlePark();
    vi.useRealTimers();
  });

  it("holds a second turn until the first ends, and says why it waits", async () => {
    const h = controllable();
    const first: HarnessEvent[] = [];
    const second: HarnessEvent[] = [];
    const a = turn("slot-a", first);
    await vi.waitFor(() => expect(h.sent).toEqual(["slot-a"]));
    const b = turn("slot-b", second);
    await vi.waitFor(() =>
      expect(second).toContainEqual({
        type: "turn.slot",
        wait: { machine: "local", ahead: 0, limit: 1, scope: "machine", running: 1 },
      }),
    );
    expect(isWaitingForTurnSlot("slot-b")).toBe(true);
    // Not accepted, not sent: the phone must not see it as running.
    expect(second.some((event) => event.type === "turn.ready")).toBe(false);
    expect(h.sent).toEqual(["slot-a"]);

    h.running.get("slot-a")!();
    await a;
    await vi.waitFor(() => expect(h.sent).toEqual(["slot-a", "slot-b"]));
    // The wait is cleared before the provider accepts the turn.
    const cleared = second.findIndex((event) => event.type === "turn.slot" && !event.wait);
    const ready = second.findIndex((event) => event.type === "turn.ready");
    expect(cleared).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(cleared);
    h.running.get("slot-b")!();
    await b;
    expect((await turnSlotSnapshot()).running).toEqual([]);
  });

  it("never holds a steer into the running turn, even while others wait", async () => {
    const h = controllable();
    const a = turn("steer-a");
    await vi.waitFor(() => expect(h.sent).toEqual(["steer-a"]));
    const b = turn("steer-b");
    await vi.waitFor(() => expect(isWaitingForTurnSlot("steer-b")).toBe(true));
    await steerHarnessTurn({
      harness: "codex",
      sessionId: "steer-a",
      cwd: "/tmp",
      model: "m",
      text: "also this",
      isCurrentTurn: () => true,
    });
    // Written for a turn that has ended meanwhile: the one that runs now does not get it.
    await expect(
      steerHarnessTurn({ harness: "codex", sessionId: "steer-a", cwd: "/tmp", model: "m", text: "too late", isCurrentTurn: () => false }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(h.steered).toEqual([{ sessionId: "steer-a", text: "also this" }]);
    h.running.get("steer-a")!();
    await a;
    await vi.waitFor(() => expect(h.running.has("steer-b")).toBe(true));
    h.running.get("steer-b")!();
    await b;
  });

  it("Stop withdraws a waiting turn: it never reaches the provider and leaves the line", async () => {
    const h = controllable();
    const a = turn("stop-a");
    await vi.waitFor(() => expect(h.sent).toEqual(["stop-a"]));
    const b = turn("stop-b");
    await vi.waitFor(() => expect(isWaitingForTurnSlot("stop-b")).toBe(true));
    await cancelHarnessTurn("codex", "stop-b");
    await expect(b).rejects.toBeInstanceOf(TurnSlotCancelledError);
    expect(isWaitingForTurnSlot("stop-b")).toBe(false);
    expect((await turnSlotSnapshot()).waiting).toEqual([]);
    h.running.get("stop-a")!();
    await a;
    await settle();
    expect(h.sent).toEqual(["stop-a"]);
  });

  it("exempt turns bypass the limit", async () => {
    const h = controllable();
    const a = turn("exempt-a");
    await vi.waitFor(() => expect(h.sent).toEqual(["exempt-a"]));
    const lead = turn("exempt-lead", [], {
      slot: { kind: "exempt", reason: "delegate-lead" },
    });
    const repair = turn("exempt-repair", [], {
      slot: { kind: "exempt", reason: "continuation" },
    });
    await vi.waitFor(() =>
      expect(h.sent).toEqual(["exempt-a", "exempt-lead", "exempt-repair"]),
    );
    // Exempt turns do not count against the limit either.
    expect((await turnSlotSnapshot()).running.length).toBe(1);
    for (const id of ["exempt-a", "exempt-lead", "exempt-repair"]) h.running.get(id)!();
    await Promise.all([a, lead, repair]);
  });

  it("a limit of 0 holds every new turn; raising it starts them", async () => {
    const h = controllable();
    await configureTurnSlots({ overall: null, machines: { local: 0 } });
    const events: HarnessEvent[] = [];
    const a = turn("hold-a", events);
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({ type: "turn.slot", wait: { limit: 0 } }),
    );
    expect(h.sent).toEqual([]);
    await configureTurnSlots({ overall: null, machines: { local: 2 } });
    await vi.waitFor(() => expect(h.sent).toEqual(["hold-a"]));
    h.running.get("hold-a")!();
    await a;
  });

  it("updates the waiting position as turns ahead leave", async () => {
    const h = controllable();
    const a = turn("pos-a");
    await vi.waitFor(() => expect(h.sent).toEqual(["pos-a"]));
    const b = turn("pos-b");
    await vi.waitFor(() => expect(isWaitingForTurnSlot("pos-b")).toBe(true));
    const events: HarnessEvent[] = [];
    const c = turn("pos-c", events);
    const ahead = () =>
      events
        .filter((event): event is { type: "turn.slot"; wait: TurnSlotWait } =>
          event.type === "turn.slot" && !!event.wait,
        )
        .map((event) => event.wait.ahead);
    await vi.waitFor(() => expect(ahead()).toEqual([1]));
    await cancelHarnessTurn("codex", "pos-b");
    await expect(b).rejects.toBeInstanceOf(TurnSlotCancelledError);
    await vi.waitFor(() => expect(ahead()).toEqual([1, 0]));
    h.running.get("pos-a")!();
    await a;
    await vi.waitFor(() => expect(h.sent).toEqual(["pos-a", "pos-c"]));
    h.running.get("pos-c")!();
    await c;
  });

  it("fails open when the scheduler itself errors", async () => {
    const h = controllable();
    const broken = localTurnSlotAuthority();
    setTurnSlotAuthority({
      ...broken,
      acquire: async () => {
        throw new Error("backend unavailable");
      },
    });
    const a = turn("open-a");
    await vi.waitFor(() => expect(h.sent).toEqual(["open-a"]));
    h.running.get("open-a")!();
    await a;
  });
});
