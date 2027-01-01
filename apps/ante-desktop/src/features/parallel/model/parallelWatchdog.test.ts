import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PARALLEL_IDLE_TIMEOUT_MS,
  ParallelController,
  type ParallelHost,
  type ParallelSessionInfo,
} from "./parallelController";
import { groupSummaryLine, memberStateLabel } from "./parallelGroup";

const MIN = 60_000;

function setup(count = 2) {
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
  const input = {
    prompt: "build it",
    projectCwd: "/repo",
    harness: "claude" as const,
    model: "m",
    modelSettings: {},
    runtimeMode: "supervised" as const,
    count,
  };
  const busy = (id: string, key: string) =>
    infos.set(id, { busy: true, hasReply: false, activityKey: key });
  return { controller, host, infos, clock, input, busy };
}

async function started(count = 2) {
  const ctx = setup(count);
  const group = await ctx.controller.start(ctx.input);
  const ids = group.members.map((m) => m.sessionId);
  return { ...ctx, group, ids, state: (i: number) => ctx.controller.get(group.id)!.members[i].state };
}

describe("parallel idle watchdog", () => {
  afterEach(() => vi.useRealTimers());

  it("marks a working member silent after the idle window and keeps the group running", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.busy(t.ids[1], "1");
    t.controller.observe();
    expect(t.state(0)).toBe("working");
    t.clock.now += PARALLEL_IDLE_TIMEOUT_MS - 1;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("working");
    t.clock.now += 1;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("silent");
    const group = t.controller.get(t.group.id)!;
    expect(group.status).toBe("running");
    expect(group.members[0].error).toBe("No activity for 5 minutes");
    expect(memberStateLabel(group.members[0])).toBe("Went silent");
    expect(groupSummaryLine(group)).toContain("went silent");
  });

  it("any harness activity restarts the clock", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 4 * MIN;
    t.busy(t.ids[0], "2");
    t.controller.observe();
    t.clock.now += 4 * MIN;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("working");
    t.clock.now += 2 * MIN;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("silent");
  });

  it("recovers on new events but not on a stale busy flag", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("silent");
    t.controller.observe(); // same key, still busy: stays silent
    expect(t.state(0)).toBe("silent");
    t.busy(t.ids[0], "2");
    t.controller.observe();
    expect(t.state(0)).toBe("working");
    expect(t.controller.get(t.group.id)!.members[0].error).toBeUndefined();
  });

  it("a silent member whose session finished is done", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    t.infos.set(t.ids[0], { busy: false, hasReply: true, lastAssistantText: "ok", activityKey: "9" });
    t.controller.observe();
    expect(t.state(0)).toBe("done");
  });

  it("a silent member keeps its slot, so a queued member is not pumped", async () => {
    const t = await started(5);
    for (const id of t.ids.slice(0, 3)) t.busy(id, "1");
    t.controller.observe();
    expect(vi.mocked(t.host.submit)).toHaveBeenCalledTimes(3);
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    await Promise.resolve();
    expect(vi.mocked(t.host.submit)).toHaveBeenCalledTimes(3);
    expect(t.state(0)).toBe("silent");
  });

  it("a member awaiting approval or a question never goes silent", async () => {
    const t = await started();
    t.infos.set(t.ids[0], { busy: true, hasReply: false, activityKey: "1", awaitingInput: true });
    t.controller.observe();
    t.clock.now += 20 * MIN;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("working");
    // Once answered, a fresh idle window starts rather than going silent at once.
    t.infos.set(t.ids[0], { busy: true, hasReply: false, activityKey: "1" });
    t.clock.now += PARALLEL_IDLE_TIMEOUT_MS - 1;
    t.controller.checkIdle();
    expect(t.state(0)).toBe("working");
  });

  it("Retry stops the stalled turn and resubmits; an old reply is not mistaken for done", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    expect(await t.controller.retryMember(t.group.id, t.ids[0])).toBe(true);
    expect(t.host.stop).toHaveBeenCalledWith(t.ids[0]);
    expect(vi.mocked(t.host.submit).mock.calls.at(-1)).toEqual([t.ids[0], "build it"]);
    expect(t.state(0)).toBe("starting");
    // Idle with an earlier partial reply, before the new turn reports busy.
    t.infos.set(t.ids[0], { busy: false, hasReply: true, lastAssistantText: "partial", activityKey: "5" });
    t.controller.observe();
    expect(t.state(0)).toBe("starting");
    t.busy(t.ids[0], "6");
    t.controller.observe();
    expect(t.state(0)).toBe("working");
  });

  it("Retry is refused for a member that is not silent; a rejected retry fails it", async () => {
    const t = await started();
    expect(await t.controller.retryMember(t.group.id, t.ids[0])).toBe(false);
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    vi.mocked(t.host.submit).mockReturnValueOnce(false);
    expect(await t.controller.retryMember(t.group.id, t.ids[0])).toBe(false);
    expect(t.state(0)).toBe("failed");
  });

  it("Stop ends a silent member and lets the group settle", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    await t.controller.stopMember(t.group.id, t.ids[0]);
    expect(t.host.stop).toHaveBeenCalledWith(t.ids[0]);
    expect(t.state(0)).toBe("stopped");
    t.infos.set(t.ids[1], { busy: false, hasReply: true, lastAssistantText: "x", activityKey: "2" });
    t.controller.observe();
    expect(t.controller.get(t.group.id)!.status).toBe("choosing");
  });

  it("cancel stops silent members too", async () => {
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    t.controller.checkIdle();
    await t.controller.cancel(t.group.id);
    expect(t.host.stop).toHaveBeenCalledWith(t.ids[0]);
    expect(t.state(0)).toBe("stopped");
  });

  it("the interval fires the watchdog without any session change", async () => {
    vi.useFakeTimers();
    const t = await started();
    t.busy(t.ids[0], "1");
    t.controller.observe();
    t.clock.now += 6 * MIN;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.state(0)).toBe("silent");
  });
});
