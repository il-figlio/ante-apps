/**
 * Milestone I-1: Parallel/Council sessions must survive the idle detach until
 * their first turn commits, and every start failure must say why.
 *
 * The host below mirrors the real bridge: a blank session lives only in app
 * state (shouldPersistSession needs a user block), so once the detach timer
 * evicts it, submit cannot reload it and is rejected as missing.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ParallelController,
  type ParallelHost,
  type ParallelSessionInfo,
  type ParallelSubmitResult,
} from "./parallelController";
import type { ParallelGroup, ParallelTarget } from "./parallelGroup";

const opus: ParallelTarget = { harness: "claude", model: "opus", modelSettings: {} };
const gpt: ParallelTarget = { harness: "codex", model: "gpt-5", modelSettings: {} };
const grok: ParallelTarget = { harness: "grok", model: "grok-4", modelSettings: {} };

type EvictAt = "afterAdd" | "beforeSubmit" | "none";

/**
 * `respectHeld: false` reproduces the pre-fix detach (no held set).
 * `evictAt` picks the point between addSession and the committed turn at which
 * the detach timer fires.
 */
function harness(options: {
  respectHeld?: boolean;
  evictAt?: (sessionId: string, call: number) => EvictAt;
  overrides?: Partial<ParallelHost>;
}) {
  const respectHeld = options.respectHeld ?? true;
  const infos = new Map<string, ParallelSessionInfo>();
  const live = new Set<string>();
  /** Sessions with a committed user turn (persisted, reloadable). */
  const persisted = new Set<string>();
  let ids = 0;
  let calls = 0;
  const controller = new ParallelController();
  const detach = () => {
    const held = respectHeld ? controller.heldSessionIds() : new Set<string>();
    for (const id of [...live]) {
      if (held.has(id) || infos.get(id)?.busy) continue;
      live.delete(id);
    }
  };
  const host: ParallelHost = {
    createWorktree: vi.fn(async (_cwd, branch) => ({ path: `/wt/${branch}`, branch })),
    addSession: vi.fn(async (member) => {
      live.add(member.sessionId);
      if (options.evictAt?.(member.sessionId, ++calls) === "afterAdd") detach();
    }),
    submit: vi.fn(async (id: string): Promise<ParallelSubmitResult> => {
      if (options.evictAt?.(id, ++calls) === "beforeSubmit") detach();
      await Promise.resolve();
      if (!live.has(id) && !persisted.has(id))
        return {
          accepted: false,
          reason: "The session was closed before its first turn",
          missing: true,
        };
      live.add(id);
      persisted.add(id);
      return { accepted: true };
    }),
    stop: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}),
    diffStats: vi.fn(async () => ({ files: 0, additions: 0, deletions: 0 })),
    removeCleanWorktree: vi.fn(async () => {}),
    sessionInfo: (id) => infos.get(id),
    saveCouncilNote: vi.fn(async () => ({ id: "note-1" })),
    load: vi.fn(async () => null),
    save: vi.fn(async () => {}),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => new Date(2026, 10, 11).getTime(),
    ...options.overrides,
  };
  controller.bind(host);
  return { controller, host, infos, live, detach };
}

const councilInput = {
  prompt: "Pick a cache",
  projectCwd: "/repo",
  harness: "claude" as const,
  model: "opus",
  modelSettings: {},
  runtimeMode: "full-access" as const,
  count: 3,
  kind: "council" as const,
  members: [opus, gpt, grok],
  council: { synthesizer: gpt, worktrees: false },
};

const answerAll = (
  infos: Map<string, ParallelSessionInfo>,
  group: ParallelGroup,
) => {
  for (const m of group.members)
    infos.set(m.sessionId, { busy: false, hasReply: true, lastAssistantText: `answer ${m.n}` });
};

function synthesisCalls(host: ParallelHost) {
  return vi
    .mocked(host.addSession)
    .mock.calls.filter((call) => call[0].title.endsWith("· Synthesis"));
}

describe("Council synthesis survives the idle detach (I-1a)", () => {
  it("reproduces the owner's generic failure when the blank synthesizer is evicted", async () => {
    // Pre-fix behaviour: no held set, and a host that answers a bare false.
    const c = harness({
      respectHeld: false,
      evictAt: (id) => (id === "id00000005" ? "afterAdd" : "none"),
    });
    vi.mocked(c.host.submit).mockImplementation(async (id: string) => c.live.has(id));
    const group = await c.controller.start(councilInput);
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
    expect(c.controller.get(group.id)!.council!.synthesis).toMatchObject({
      state: "failed",
      error: "The synthesis could not be started",
    });
  });

  it.each(Array.from({ length: 20 }, (_, run) => run))(
    "run %i: starts the synthesis whenever the detach timer fires",
    async (run) => {
      // Alternate the firing point across runs and fire on every call.
      const point: EvictAt = run % 2 === 0 ? "afterAdd" : "beforeSubmit";
      const c = harness({ evictAt: () => point });
      const group = await c.controller.start(councilInput);
      answerAll(c.infos, group);
      c.detach();
      c.controller.observe();
      await vi.waitFor(() =>
        expect(c.controller.get(group.id)!.council?.synthesis?.state).toBe("starting"),
      );
      const synthesis = c.controller.get(group.id)!.council!.synthesis!;
      expect(synthesisCalls(c.host)).toHaveLength(1);
      expect(c.live.has(synthesis.sessionId)).toBe(true);
      // Fire again while it starts: still held.
      c.detach();
      expect(c.live.has(synthesis.sessionId)).toBe(true);
      c.infos.set(synthesis.sessionId, { busy: false, hasReply: true, lastAssistantText: "## Answer\nRedis." });
      c.controller.observe();
      await vi.waitFor(() => expect(c.controller.get(group.id)!.council!.noteId).toBe("note-1"));
      expect(c.controller.get(group.id)!.council!.synthesis).toMatchObject({ state: "done" });
    },
  );

  it("Parallel ×6 starts members 4-6 after members 1-3 finish", async () => {
    const c = harness({ evictAt: () => "beforeSubmit" });
    const group = await c.controller.start({
      prompt: "build it",
      projectCwd: "/repo",
      harness: "claude",
      model: "opus",
      modelSettings: {},
      runtimeMode: "supervised",
      count: 6,
    });
    // Queued members sit blank and tabless while the timer fires.
    c.detach();
    const queued = group.members.slice(3);
    for (const m of queued) expect(c.live.has(m.sessionId)).toBe(true);
    for (const m of group.members.slice(0, 3))
      c.infos.set(m.sessionId, { busy: false, hasReply: true, lastAssistantText: "ok" });
    c.controller.observe();
    await vi.waitFor(() =>
      expect(
        c.controller.get(group.id)!.members.slice(3).map((m) => m.state),
      ).toEqual(["starting", "starting", "starting"]),
    );
  });
});

describe("Held sessions are released (no leaks)", () => {
  it("holds queued, live members and a starting synthesis only", async () => {
    const c = harness({});
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    const [a, b] = group.members;
    expect(c.controller.heldSessionIds()).toEqual(new Set([a.sessionId, b.sessionId]));
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.council?.synthesis).toBeDefined());
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    expect(c.controller.heldSessionIds()).toEqual(new Set([synthId]));
    c.infos.set(synthId, { busy: false, hasReply: true, lastAssistantText: "done" });
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
    await vi.waitFor(() => expect(c.controller.heldSessionIds().size).toBe(0));
  });

  it("releases on cancel, keep and dismiss", async () => {
    const c = harness({});
    const council = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    await c.controller.cancel(council.id);
    expect(c.controller.heldSessionIds().size).toBe(0);

    const p = await c.controller.start({
      prompt: "x",
      projectCwd: "/repo",
      harness: "claude",
      model: "opus",
      modelSettings: {},
      runtimeMode: "supervised",
      count: 4,
    });
    expect(c.controller.heldSessionIds().size).toBe(4);
    for (const m of p.members)
      c.infos.set(m.sessionId, { busy: false, hasReply: true, lastAssistantText: "ok" });
    await vi.waitFor(() => {
      c.controller.observe();
      expect(c.controller.get(p.id)!.status).toBe("choosing");
    });
    expect(c.controller.heldSessionIds().size).toBe(0);
    await c.controller.keep(p.id, p.members[0].sessionId);
    await c.controller.dismiss(council.id);
    expect(c.controller.heldSessionIds().size).toBe(0);
  });
});

describe("Rejections carry a reason (I-1b)", () => {
  it("shows a member's specific rejection on its row", async () => {
    const c = harness({
      overrides: {
        submit: vi.fn(async () => ({
          accepted: false,
          reason: "This chat is switching workspace. Try again when it has opened.",
        })),
      },
    });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    expect(c.controller.get(group.id)!.members[0]).toMatchObject({
      state: "failed",
      error: "This chat is switching workspace. Try again when it has opened.",
    });
  });

  it("falls back to the generic text only without a reason", async () => {
    const c = harness({ overrides: { submit: vi.fn(() => false) } });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    expect(c.controller.get(group.id)!.members[0].error).toContain(
      "The run could not be started",
    );
  });

  it("shows a forced synthesis rejection's reason", async () => {
    let n = 0;
    const c = harness({
      overrides: {
        submit: vi.fn(async () =>
          ++n <= 2
            ? { accepted: true }
            : { accepted: false, reason: "This conversation uses a removed provider account." },
        ),
      },
    });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
    expect(c.controller.get(group.id)!.council!.synthesis).toMatchObject({
      state: "failed",
      error: "This conversation uses a removed provider account.",
    });
  });
});

describe("Synthesis recovery (I-1c)", () => {
  it("recreates a missing synthesis session once", async () => {
    // Pre-fix detach: the first synthesizer is evicted before submit.
    const c = harness({
      respectHeld: false,
      evictAt: (id) => (id === "id00000004" ? "afterAdd" : "none"),
    });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(synthesisCalls(c.host)).toHaveLength(2));
    await vi.waitFor(() =>
      expect(c.controller.get(group.id)!.council!.synthesis).toMatchObject({
        sessionId: "id00000005",
        state: "starting",
      }),
    );
  });

  it("fails with the reason after the second missing session", async () => {
    const c = harness({
      respectHeld: false,
      evictAt: (id) => (Number(id.slice(2)) >= 4 ? "afterAdd" : "none"),
    });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
    expect(synthesisCalls(c.host)).toHaveLength(2);
    expect(c.controller.get(group.id)!.council!.synthesis).toMatchObject({
      state: "failed",
      error: "The session was closed before its first turn",
    });
  });

  it("Retry synthesis starts a new session with the same answers and updates the note", async () => {
    let n = 0;
    const c = harness({
      overrides: {
        submit: vi.fn(async () =>
          ++n === 3 ? { accepted: false, reason: "Busy" } : { accepted: true },
        ),
      },
    });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    answerAll(c.infos, group);
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.council!.noteId).toBe("note-1"));
    const failed = c.controller.get(group.id)!.council!.synthesis!;
    expect(failed.state).toBe("failed");
    expect(c.controller.canRetrySynthesis(group.id)).toBe(true);
    await expect(c.controller.retrySynthesis(group.id)).resolves.toBe(true);
    const retried = c.controller.get(group.id)!;
    expect(retried.status).toBe("synthesizing");
    expect(retried.council!.synthesis!.sessionId).not.toBe(failed.sessionId);
    expect(retried.council!.retiredSynthesisIds).toEqual([failed.sessionId]);
    const prompt = vi.mocked(c.host.submit).mock.calls[3][1];
    expect(prompt).toContain("answer 1");
    expect(prompt).toContain("answer 2");
    c.infos.set(retried.council!.synthesis!.sessionId, {
      busy: false,
      hasReply: true,
      lastAssistantText: "Second try.",
    });
    c.controller.observe();
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
    await vi.waitFor(() => expect(c.host.saveCouncilNote).toHaveBeenCalledTimes(2));
    // The second save carries the first note's id so it updates in place.
    expect(vi.mocked(c.host.saveCouncilNote!).mock.calls[1][0].council!.noteId).toBe("note-1");
    await c.controller.dismiss(group.id);
    // Council dismissal is presentation only: the failed (retired) synthesis
    // stays hidden and nested, never revealed as an ordinary thread.
    expect(c.host.reveal).not.toHaveBeenCalled();
    expect(c.controller.get(group.id)!.dismissed).toBe(true);
  });
});

describe("Council approvals from the card (I-1e)", () => {
  it("routes Approve and Deny to the host for a waiting member", async () => {
    const respondApproval = vi.fn();
    const shown = { tool: "Bash", args: { command: "npm test" } };
    const c = harness({ overrides: { respondApproval } });
    const group = await c.controller.start({ ...councilInput, members: [opus, gpt], count: 2 });
    const [a] = group.members;
    expect(c.controller.respondApproval(a.sessionId, "allow", shown)).toBe(false);
    c.infos.set(a.sessionId, { busy: true, hasReply: false, awaitingInput: true, pendingApproval: true, pendingRequest: shown });
    c.controller.observe();
    // Only the call the card showed can be allowed; a newer one needs a new look.
    expect(c.controller.respondApproval(a.sessionId, "allow")).toBe(false);
    expect(c.controller.respondApproval(a.sessionId, "allow", { ...shown })).toBe(false);
    expect(respondApproval).not.toHaveBeenCalled();
    expect(c.controller.respondApproval(a.sessionId, "allow", shown)).toBe(true);
    expect(respondApproval).toHaveBeenCalledWith(a.sessionId, "allow");
    expect(c.controller.respondApproval("unrelated", "deny")).toBe(false);
  });
});
