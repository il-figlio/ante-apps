import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PARALLEL_IDLE_TIMEOUT_MS,
  PARALLEL_START_TIMEOUT_MS,
  PARALLEL_TURN_TIMEOUT_MS,
  ParallelController,
  type ParallelHost,
  type ParallelSessionInfo,
} from "./parallelController";
import { PARALLEL_CONCURRENCY, groupSummaryLine, memberStateLabel } from "./parallelGroup";
import type { TurnSlotWait } from "../../../integrations/harness/core/turnScheduler";

const wait = (ahead: number, limit = 1): TurnSlotWait => ({
  machine: "local",
  ahead,
  limit,
  scope: "machine",
  running: limit,
});

function setup(count: number) {
  const infos = new Map<string, ParallelSessionInfo>();
  const clock = { now: 1_000_000 };
  let ids = 0;
  const host: ParallelHost = {
    createWorktree: vi.fn(async (_cwd, branch) => ({ path: `/wt/${branch.replace("/", "-")}`, branch })),
    addSession: vi.fn(async () => {}),
    submit: vi.fn(() => true),
    stop: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}),
    diffStats: vi.fn(async () => ({ files: 1, additions: 1, deletions: 0 })),
    removeCleanWorktree: vi.fn(async () => {}),
    sessionInfo: (id) => infos.get(id),
    load: vi.fn(async () => null),
    save: vi.fn(async () => {}),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => clock.now,
  };
  const controller = new ParallelController();
  controller.bind(host);
  return {
    controller,
    host,
    infos,
    clock,
    input: {
      prompt: "build it",
      projectCwd: "/repo",
      harness: "claude" as const,
      model: "m",
      modelSettings: {},
      runtimeMode: "supervised" as const,
      count,
    },
  };
}

describe("parallel members waiting for an app-wide slot", () => {
  afterEach(() => vi.useRealTimers());

  it("shows waiting, keeps the group's cap, and runs no watchdog until the slot is granted", async () => {
    vi.useFakeTimers();
    const t = setup(4);
    const group = await t.controller.start(t.input);
    const ids = group.members.map((m) => m.sessionId);
    const member = (i: number) => t.controller.get(group.id)!.members[i];
    // The group starts its first three; the app-wide limit lets one run.
    expect(t.host.submit).toHaveBeenCalledTimes(PARALLEL_CONCURRENCY);
    t.infos.set(ids[0], { busy: true, hasReply: false, activityKey: "a" });
    t.infos.set(ids[1], { busy: true, hasReply: false, activityKey: "b", slotWait: wait(0) });
    t.infos.set(ids[2], { busy: true, hasReply: false, activityKey: "c", slotWait: wait(1) });
    t.controller.observe();
    expect(member(0).state).toBe("working");
    expect(member(1).state).toBe("waiting");
    expect(member(1).slotWait).toEqual(wait(0));
    expect(memberStateLabel(member(2))).toBe("Waiting for a slot · 1 ahead · limit 1 running");
    expect(groupSummaryLine(t.controller.get(group.id)!)).toBe(
      "1 running · 2 waiting for a slot · 1 queued",
    );
    // A waiting member still holds one of the group's places.
    expect(member(3).state).toBe("queued");
    expect(t.host.submit).toHaveBeenCalledTimes(PARALLEL_CONCURRENCY);

    // Far past every watchdog: the start timer, the idle window, the turn cap.
    t.clock.now += PARALLEL_TURN_TIMEOUT_MS + PARALLEL_IDLE_TIMEOUT_MS;
    vi.advanceTimersByTime(PARALLEL_START_TIMEOUT_MS + 1);
    t.controller.checkIdle();
    t.controller.observe();
    expect(member(1).state).toBe("waiting");
    expect(member(2).state).toBe("waiting");
    expect(t.host.stop).not.toHaveBeenCalledWith(ids[1]);
    expect(t.host.stop).not.toHaveBeenCalledWith(ids[2]);

    // Granted: the clocks start now, not when the member was submitted.
    t.infos.set(ids[1], { busy: true, hasReply: false, activityKey: "b" });
    t.controller.observe();
    expect(member(1).state).toBe("working");
    expect(member(1).slotWait).toBeUndefined();
    t.clock.now += PARALLEL_IDLE_TIMEOUT_MS - 1;
    t.controller.checkIdle();
    expect(member(1).state).toBe("working");
    t.clock.now += 1;
    t.controller.checkIdle();
    expect(member(1).state).toBe("silent");
  });

  it("frees the group's place when a member stops while it waits", async () => {
    const t = setup(4);
    const group = await t.controller.start(t.input);
    const ids = group.members.map((m) => m.sessionId);
    t.infos.set(ids[0], { busy: true, hasReply: false, slotWait: wait(0) });
    t.controller.observe();
    expect(t.controller.get(group.id)!.members[0].state).toBe("waiting");
    // Its turn ended without ever running (Stop, or the wait was withdrawn).
    t.infos.set(ids[0], { busy: false, hasReply: false });
    t.controller.observe();
    const failed = t.controller.get(group.id)!.members[0];
    expect(failed.state).toBe("failed");
    expect(failed.error).toBe("Stopped before it started");
    await vi.waitFor(() => expect(t.host.submit).toHaveBeenCalledTimes(4));
  });

  it("cancelling the group stops waiting members too", async () => {
    const t = setup(2);
    const group = await t.controller.start(t.input);
    const ids = group.members.map((m) => m.sessionId);
    t.infos.set(ids[0], { busy: true, hasReply: false, slotWait: wait(0) });
    t.controller.observe();
    await t.controller.cancel(group.id);
    expect(t.host.stop).toHaveBeenCalledWith(ids[0]);
    expect(t.controller.get(group.id)!.members.every((m) => m.state === "stopped")).toBe(true);
  });

  it("holds a council synthesis in waiting without failing it", async () => {
    vi.useFakeTimers();
    const t = setup(2);
    const group = await t.controller.start({ ...t.input, kind: "council" });
    for (const m of group.members)
      t.infos.set(m.sessionId, { busy: false, hasReply: true, lastAssistantText: "answer" });
    t.controller.observe();
    await vi.waitFor(() =>
      expect(t.controller.get(group.id)!.council?.synthesis?.state).toBe("starting"),
    );
    const synthesisId = t.controller.get(group.id)!.council!.synthesis!.sessionId;
    t.infos.set(synthesisId, { busy: true, hasReply: false, slotWait: wait(2) });
    t.controller.observe();
    expect(t.controller.get(group.id)!.council?.synthesis).toMatchObject({
      state: "waiting",
      slotWait: wait(2),
    });
    t.clock.now += PARALLEL_TURN_TIMEOUT_MS;
    vi.advanceTimersByTime(PARALLEL_START_TIMEOUT_MS + 1);
    t.controller.checkIdle();
    expect(t.controller.get(group.id)!.council?.synthesis?.state).toBe("waiting");
    t.infos.set(synthesisId, { busy: true, hasReply: false, activityKey: "x" });
    t.controller.observe();
    expect(t.controller.get(group.id)!.council?.synthesis?.state).toBe("working");
  });
});
