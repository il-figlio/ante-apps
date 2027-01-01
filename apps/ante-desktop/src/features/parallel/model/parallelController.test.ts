import { describe, expect, it, vi } from "vitest";
import { PARALLEL_START_TIMEOUT_MS, ParallelController, type ParallelHost, type ParallelSessionInfo } from "./parallelController";
import type { ParallelGroup } from "./parallelGroup";

function setup(overrides: Partial<ParallelHost> = {}) {
  const infos = new Map<string, ParallelSessionInfo>();
  let ids = 0;
  let saved: { version: 1; groups: ParallelGroup[] } | null = null;
  const host: ParallelHost = {
    createWorktree: vi.fn(async (_cwd, branch) => ({
      path: `/wt/${branch.replace("/", "-")}`,
      branch,
    })),
    addSession: vi.fn(async () => {}),
    submit: vi.fn(() => true),
    stop: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}),
    diffStats: vi.fn(async () => ({ files: 1, additions: 4, deletions: 2 })),
    removeCleanWorktree: vi.fn(async () => {}),
    sessionInfo: (id) => infos.get(id),
    load: vi.fn(async () => saved),
    save: vi.fn(async (state) => {
      saved = JSON.parse(JSON.stringify(state));
    }),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => 42,
    ...overrides,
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
    count: 5,
  };
  return { controller, host, infos, input, saved: () => saved };
}

const finish = (infos: Map<string, ParallelSessionInfo>, id: string) =>
  infos.set(id, { busy: false, hasReply: true, lastAssistantText: "# Done\nok" });
const working = (infos: Map<string, ParallelSessionInfo>, id: string) =>
  infos.set(id, { busy: true, hasReply: false });

describe("ParallelController", () => {
  it("creates N worktrees from HEAD on ante/<group8>-<n> and N sessions", async () => {
    const { controller, host, input } = setup();
    const group = await controller.start(input);
    expect(host.createWorktree).toHaveBeenCalledTimes(5);
    const calls = vi.mocked(host.createWorktree).mock.calls;
    expect(calls.map((c) => c[1])).toEqual(
      [1, 2, 3, 4, 5].map((n) => `ante/${group.id.slice(0, 8)}-${n}`),
    );
    expect(calls.every((c) => c[0] === "/repo" && c[2] === "HEAD")).toBe(true);
    expect(host.addSession).toHaveBeenCalledTimes(5);
  });

  it("runs at most three and queues the rest until slots free", async () => {
    const { controller, host, infos, input } = setup();
    const group = await controller.start(input);
    expect(host.submit).toHaveBeenCalledTimes(3);
    expect(vi.mocked(host.submit).mock.calls.every((c) => c[1] === "build it")).toBe(true);
    let g = controller.get(group.id)!;
    expect(g.members.map((m) => m.state)).toEqual([
      "starting", "starting", "starting", "queued", "queued",
    ]);
    const [a, b] = g.members;
    working(infos, a.sessionId);
    working(infos, b.sessionId);
    controller.observe();
    finish(infos, a.sessionId);
    controller.observe();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(4));
    g = controller.get(group.id)!;
    expect(g.members[0].state).toBe("done");
    expect(g.members[0].summary).toBe("Done");
    expect(g.members[3].state).toBe("starting");
    expect(g.members[4].state).toBe("queued");
  });

  it("saves nothing over groups that could not be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { controller, host, input } = setup({ load: vi.fn(async () => Promise.reject(new Error("locked"))) });
    await controller.hydrate();
    const group = await controller.start({ ...input, count: 1 });
    expect(controller.get(group.id)).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.save).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("marks a rejected submit failed and moves on", async () => {
    const submit = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { controller, host, input } = setup({ submit });
    const group = await controller.start({ ...input, count: 2 });
    expect(host.submit).toHaveBeenCalledTimes(2);
    expect(controller.get(group.id)!.members[0].state).toBe("failed");
  });

  it("cancels running members and stops queued ones", async () => {
    const { controller, host, input } = setup();
    const group = await controller.start(input);
    await controller.cancel(group.id);
    expect(host.stop).toHaveBeenCalledTimes(3);
    const g = controller.get(group.id)!;
    expect(g.status).toBe("cancelled");
    expect(g.members.every((m) => m.state === "stopped")).toBe(true);
    expect(host.submit).toHaveBeenCalledTimes(3);
  });

  it("offers Choose with diff stats, then keeps one and archives the rest together", async () => {
    const { controller, host, infos, input } = setup();
    const group = await controller.start({ ...input, count: 3 });
    for (const m of group.members) finish(infos, m.sessionId);
    controller.observe();
    await vi.waitFor(() => expect(host.diffStats).toHaveBeenCalledTimes(3));
    let g = controller.get(group.id)!;
    expect(g.status).toBe("choosing");
    await vi.waitFor(() =>
      expect(controller.get(group.id)!.members.every((m) => m.diff)).toBe(true),
    );
    const keep = g.members[1].sessionId;
    const result = await controller.keep(group.id, keep);
    g = controller.get(group.id)!;
    expect(g.status).toBe("kept");
    expect(host.reveal).toHaveBeenCalledWith(keep);
    expect(host.archive).toHaveBeenCalledTimes(1);
    expect(host.archive).toHaveBeenCalledWith(
      g.members.filter((m) => m.sessionId !== keep).map((m) => m.sessionId),
    );
    expect(result.removed).toEqual([]);
    expect(host.removeCleanWorktree).not.toHaveBeenCalled();
  });

  it("removes other worktrees only when asked, skipping unclean ones", async () => {
    const removeCleanWorktree = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("dirty"));
    const { controller, infos, input } = setup({ removeCleanWorktree });
    const group = await controller.start({ ...input, count: 3 });
    for (const m of group.members) finish(infos, m.sessionId);
    controller.observe();
    const result = await controller.keep(group.id, group.members[0].sessionId, {
      removeWorktrees: true,
    });
    expect(result.removed).toHaveLength(1);
    expect(result.skipped).toHaveLength(1);
  });

  it("leaves the worktree of a chat that the person did not archive", async () => {
    const declined: string[] = [];
    const { controller, infos, input, host } = setup({ archive: vi.fn(async () => declined) });
    const group = await controller.start({ ...input, count: 3 });
    for (const m of group.members) finish(infos, m.sessionId);
    controller.observe();
    const [keep, archived, kept] = group.members;
    declined.push(kept.sessionId);
    const result = await controller.keep(group.id, keep.sessionId, { removeWorktrees: true });
    expect(result).toEqual({ archived: [archived.sessionId], removed: [archived.worktreePath], skipped: [kept.worktreePath] });
    expect(host.removeCleanWorktree).toHaveBeenCalledTimes(1);
  });

  it("persists groups and restores them after a restart", async () => {
    const first = setup();
    const group = await first.controller.start({ ...first.input, count: 2 });
    await vi.waitFor(() =>
      expect(first.saved()?.groups[0]?.members.map((m) => m.state)).toEqual([
        "starting",
        "starting",
      ]),
    );
    const persisted = first.saved();
    const second = setup({ load: async () => persisted });
    second.infos.set(group.members[0].sessionId, {
      busy: false,
      hasReply: true,
      lastAssistantText: "Finished",
    });
    await second.controller.hydrate();
    const restored = second.controller.get(group.id)!;
    expect(restored.prompt).toBe("build it");
    expect(restored.members[0].state).toBe("done");
    expect(restored.members[1].state).toBe("failed");
    expect(restored.members[1].error).toMatch(/restart/);
    expect(restored.status).toBe("choosing");
  });

  it("reports how far worktree creation got and keeps what was made", async () => {
    let n = 0;
    const createWorktree = vi.fn(async (_c: string, branch: string) => {
      if (++n === 3) throw new Error("disk full");
      return { path: `/wt/${branch}`, branch };
    });
    const { controller, host, input } = setup({ createWorktree });
    await expect(controller.start(input)).rejects.toThrow(
      /disk full.*2 of 5 worktrees/,
    );
    expect(host.addSession).not.toHaveBeenCalled();
  });

  it("fails a starting member whose turn errored with no reply", async () => {
    const { controller, infos, input } = setup();
    const group = await controller.start({ ...input, count: 2 });
    const id = group.members[0].sessionId;
    infos.set(id, { busy: false, hasReply: false, failure: "Auth failed" });
    controller.observe();
    const m = controller.get(group.id)!.members[0];
    expect(m.state).toBe("failed");
    expect(m.error).toBe("Auth failed");
  });

  it("fails a member that never reports busy within the timeout", async () => {
    vi.useFakeTimers();
    try {
      const { controller, host, input } = setup();
      const group = await controller.start({ ...input, count: 2 });
      await vi.advanceTimersByTimeAsync(PARALLEL_START_TIMEOUT_MS + 1);
      const states = controller.get(group.id)!.members.map((m) => m.state);
      expect(states).toEqual(["failed", "failed"]);
      expect(controller.get(group.id)!.members[0].error).toMatch(/2 minutes/);
      expect(host.stop).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not time out a member that went busy", async () => {
    vi.useFakeTimers();
    try {
      const { controller, infos, input } = setup();
      const group = await controller.start({ ...input, count: 2 });
      for (const m of group.members) working(infos, m.sessionId);
      controller.observe();
      await vi.advanceTimersByTimeAsync(PARALLEL_START_TIMEOUT_MS + 1);
      expect(controller.get(group.id)!.members.map((m) => m.state)).toEqual([
        "working",
        "working",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves the group before sessions exist and unwinds when addSession throws", async () => {
    let calls = 0;
    const addSession = vi.fn(async () => {
      if (++calls === 2) throw new Error("db down");
    });
    const { controller, host, input, saved } = setup({ addSession });
    await expect(controller.start({ ...input, count: 3 })).rejects.toThrow(
      /db down.*1 of 3 sessions/,
    );
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.reveal).toHaveBeenCalledTimes(1);
    const g = controller.list()[0]!;
    expect(g.status).toBe("cancelled");
    expect(g.members.map((m) => m.state)).toEqual(["failed", "failed", "failed"]);
    await vi.waitFor(() => expect(saved()?.groups[0]?.id).toBe(g.id));
  });

  it("resumes queued members after a restart by submitting them", async () => {
    const first = setup();
    const group = await first.controller.start({ ...first.input, count: 5 });
    await vi.waitFor(() => expect(first.saved()?.groups).toHaveLength(1));
    const persisted = JSON.parse(JSON.stringify(first.saved()));
    persisted.groups[0].members.forEach((m: { state: string }, i: number) => {
      m.state = i < 3 ? "failed" : "queued";
    });
    const second = setup({ load: async () => persisted });
    await second.controller.hydrate();
    expect(second.host.submit).toHaveBeenCalledTimes(2);
    expect(second.controller.get(group.id)!.members.slice(3).map((m) => m.state)).toEqual([
      "starting",
      "starting",
    ]);
  });
});
