import { describe, expect, it, vi } from "vitest";
import {
  ParallelController,
  harnessIntentFor,
  parallelHarnessIntent,
  type ParallelHost,
  type ParallelSessionInfo,
} from "./parallelController";
import type { ParallelGroup, ParallelTarget } from "./parallelGroup";

const opus: ParallelTarget = { harness: "claude", model: "opus", modelSettings: { effort: "high" } };
const gpt: ParallelTarget = { harness: "codex", model: "gpt-5", modelSettings: { reasoningEffort: "low" } };
const grok: ParallelTarget = { harness: "grok", model: "grok-4", modelSettings: {} };

function setup(overrides: Partial<ParallelHost> = {}) {
  const infos = new Map<string, ParallelSessionInfo>();
  let ids = 0;
  let saved: { version: 1; groups: ParallelGroup[] } | null = null;
  const host: ParallelHost = {
    createWorktree: vi.fn(async (_cwd, branch) => ({ path: `/wt/${branch}`, branch })),
    addSession: vi.fn(async () => {}),
    submit: vi.fn(() => true),
    stop: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}),
    diffStats: vi.fn(async () => ({ files: 0, additions: 0, deletions: 0 })),
    removeCleanWorktree: vi.fn(async () => {}),
    sessionInfo: (id) => infos.get(id),
    saveCouncilNote: vi.fn(async () => ({ id: "note-1" })),
    load: vi.fn(async () => saved),
    save: vi.fn(async (state) => {
      saved = JSON.parse(JSON.stringify(state));
    }),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => new Date(2026, 10, 11).getTime(),
    ...overrides,
  };
  const controller = new ParallelController();
  controller.bind(host);
  const input = {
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
  return { controller, host, infos, input, saved: () => saved };
}

const answer = (infos: Map<string, ParallelSessionInfo>, id: string, text: string) =>
  infos.set(id, { busy: false, hasReply: true, lastAssistantText: text });
const fail = (infos: Map<string, ParallelSessionInfo>, id: string, why: string) =>
  infos.set(id, { busy: false, hasReply: false, failure: why });

describe("Parallel run launch settings (G-10)", () => {
  it("launches each instance with its roster harness, model and settings", async () => {
    const { controller, host } = setup();
    const group = await controller.start({
      prompt: "build it",
      projectCwd: "/repo",
      harness: "claude",
      model: "opus",
      modelSettings: {},
      runtimeMode: "supervised",
      count: 99,
      members: [opus, gpt],
    });
    expect(group.members).toHaveLength(2);
    expect(host.createWorktree).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(host.addSession).mock.calls;
    expect(calls.map((c) => c[0].target)).toEqual([opus, gpt]);
    expect(calls.every((c) => c[0].worktree === true)).toBe(true);
    expect(group.members[1]).toMatchObject({ harness: "codex", model: "gpt-5" });
    expect(vi.mocked(host.submit).mock.calls.map((c) => c[1])).toEqual([
      "build it",
      "build it",
    ]);
  });

  it("without a roster every instance uses the group's model", async () => {
    const { controller, host } = setup();
    await controller.start({
      prompt: "x",
      projectCwd: "/repo",
      harness: "claude",
      model: "opus",
      modelSettings: { effort: "low" },
      runtimeMode: "supervised",
      count: 2,
    });
    expect(vi.mocked(host.addSession).mock.calls.map((c) => c[0].target)).toEqual([
      { harness: "claude", model: "opus", modelSettings: { effort: "low" } },
      { harness: "claude", model: "opus", modelSettings: { effort: "low" } },
    ]);
  });
});

describe("Council (G-11)", () => {
  it("runs members read-only in the project without worktrees", async () => {
    const { controller, host, input } = setup();
    const group = await controller.start(input);
    expect(host.createWorktree).not.toHaveBeenCalled();
    expect(group.kind).toBe("council");
    expect(group.members.every((m) => m.worktreePath === "/repo" && m.branch === "")).toBe(true);
    expect(vi.mocked(host.addSession).mock.calls.every((c) => c[0].worktree === false)).toBe(true);
    const prompts = vi.mocked(host.submit).mock.calls.map((c) => c[1]);
    expect(prompts).toHaveLength(3);
    expect(prompts.every((p) => p.includes("read-only") && p.includes("Pick a cache"))).toBe(true);
  });

  it("uses worktrees when the roster asks for them", async () => {
    const { controller, host, input } = setup();
    await controller.start({ ...input, council: { synthesizer: gpt, worktrees: true } });
    expect(host.createWorktree).toHaveBeenCalledTimes(3);
  });

  it("starts the synthesizer once after every member settles, then saves the note", async () => {
    const { controller, host, infos, input } = setup();
    const group = await controller.start(input);
    const [a, b, c] = group.members;
    answer(infos, a.sessionId, "Redis, because X.");
    controller.observe();
    expect(controller.get(group.id)!.status).toBe("running");
    answer(infos, b.sessionId, "Memcached.");
    fail(infos, c.sessionId, "Not signed in");
    controller.observe();
    controller.observe();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(4));
    controller.observe();
    void controller.advanceCouncil(group.id);
    await Promise.resolve();
    // Exactly one synthesis session, on the roster's synthesizer model.
    const synthCalls = vi.mocked(host.addSession).mock.calls.filter((call) =>
      call[0].title.endsWith("· Synthesis"),
    );
    expect(synthCalls).toHaveLength(1);
    expect(synthCalls[0][0]).toMatchObject({ target: gpt, worktree: false });
    const g = controller.get(group.id)!;
    expect(g.status).toBe("synthesizing");
    expect(g.members.map((m) => m.state)).toEqual(["done", "done", "failed"]);
    expect(g.members[0].answer).toBe("Redis, because X.");
    const synthesisPrompt = vi.mocked(host.submit).mock.calls[3][1];
    expect(synthesisPrompt).toContain("Redis, because X.");
    expect(synthesisPrompt).toContain("Memcached.");
    expect(synthesisPrompt).toContain('status="failed">\nNo answer: Not signed in');

    const synthId = g.council!.synthesis!.sessionId;
    infos.set(synthId, { busy: true, hasReply: false });
    controller.observe();
    expect(controller.get(group.id)!.council!.synthesis!.state).toBe("working");
    answer(infos, synthId, "## Answer\nRedis.");
    controller.observe();
    await vi.waitFor(() => expect(controller.get(group.id)!.council!.noteId).toBe("note-1"));
    const done = controller.get(group.id)!;
    expect(done.status).toBe("synthesized");
    expect(done.council!.synthesis).toMatchObject({ state: "done", answer: "## Answer\nRedis." });
    expect(host.saveCouncilNote).toHaveBeenCalledTimes(1);
    const [, note] = vi.mocked(host.saveCouncilNote!).mock.calls[0];
    expect(note.title).toBe("2026-11-11 Pick a cache");
    expect(note.markdown).toContain("## Synthesis\n\n## Answer\nRedis.");
    expect(note.markdown).toContain("Redis, because X.");
    expect(note.markdown).toContain("_No answer: Not signed in_");
    // Later observes never start a second synthesis or save a second note.
    controller.observe();
    await controller.advanceCouncil(group.id);
    expect(host.saveCouncilNote).toHaveBeenCalledTimes(1);
    expect(host.submit).toHaveBeenCalledTimes(4);
  });

  it("skips synthesis when no member answered and still saves the note", async () => {
    const { controller, host, infos, input } = setup();
    const group = await controller.start({ ...input, members: [opus, gpt], count: 2 });
    for (const m of group.members) fail(infos, m.sessionId, "boom");
    controller.observe();
    await vi.waitFor(() => expect(host.saveCouncilNote).toHaveBeenCalledTimes(1));
    const g = controller.get(group.id)!;
    expect(g.status).toBe("synthesized");
    expect(g.council!.skipped).toBe("No member returned an answer");
    expect(g.council!.synthesis).toBeUndefined();
    expect(host.submit).toHaveBeenCalledTimes(2);
  });

  it("a rejected or failing synthesis finishes the council, not fatal", async () => {
    const submit = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    const { controller, host, infos, input } = setup({ submit });
    const group = await controller.start({ ...input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(infos, m.sessionId, "ok");
    controller.observe();
    await vi.waitFor(() => expect(controller.get(group.id)!.status).toBe("synthesized"));
    const g = controller.get(group.id)!;
    expect(g.council!.synthesis).toMatchObject({ state: "failed" });
    expect(host.saveCouncilNote).toHaveBeenCalledTimes(1);
    expect(vi.mocked(host.saveCouncilNote!).mock.calls[0][1].markdown).toContain(
      "_Synthesis failed:",
    );
  });

  it("records a note error without failing the council", async () => {
    const { controller, infos, input } = setup({
      saveCouncilNote: vi.fn(async () => {
        throw new Error("disk full");
      }),
      submit: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false),
    });
    const group = await controller.start({ ...input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(infos, m.sessionId, "ok");
    controller.observe();
    await vi.waitFor(() =>
      expect(controller.get(group.id)!.council!.noteError).toBe("disk full"),
    );
    expect(controller.get(group.id)!.status).toBe("synthesized");
  });

  it("cancelling during synthesis stops the synthesizer", async () => {
    const { controller, host, infos, input } = setup();
    const group = await controller.start({ ...input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(infos, m.sessionId, "ok");
    controller.observe();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(3));
    const synthId = controller.get(group.id)!.council!.synthesis!.sessionId;
    await controller.cancel(group.id);
    expect(host.stop).toHaveBeenCalledWith(synthId);
    const g = controller.get(group.id)!;
    expect(g.status).toBe("cancelled");
    expect(g.council!.synthesis!.state).toBe("stopped");
  });

  it("a council never offers Keep", async () => {
    const { controller, infos, input, host } = setup();
    const group = await controller.start({ ...input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(infos, m.sessionId, "ok");
    controller.observe();
    const result = await controller.keep(group.id, group.members[0].sessionId);
    expect(result.archived).toEqual([]);
    expect(host.archive).not.toHaveBeenCalled();
  });

  it("resumes a council interrupted mid-synthesis and saves its note", async () => {
    const first = setup();
    const group = await first.controller.start({ ...first.input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(first.infos, m.sessionId, "ok");
    first.controller.observe();
    await vi.waitFor(() => expect(first.host.submit).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(first.saved()?.groups[0].council?.synthesis).toBeDefined());
    const stored = first.saved();
    const second = setup({ load: vi.fn(async () => stored) });
    const synthId = stored!.groups[0].council!.synthesis!.sessionId;
    second.infos.set(synthId, { busy: false, hasReply: true, lastAssistantText: "Done." });
    await second.controller.hydrate();
    await vi.waitFor(() => expect(second.host.saveCouncilNote).toHaveBeenCalledTimes(1));
    expect(second.controller.get(group.id)!.status).toBe("synthesized");
    expect(second.controller.get(group.id)!.council!.synthesis!.answer).toBe("Done.");
  });
});

describe("Council cancel and partial notes", () => {
  const settle = async (
    c: ReturnType<typeof setup>,
    group: ParallelGroup,
  ) => {
    for (const m of group.members) answer(c.infos, m.sessionId, `answer ${m.n}`);
    c.controller.observe();
  };

  it("cancelling while the synthesis session is being created stops it and never submits", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const c = setup({
      addSession: vi.fn(async () => {
        if (++calls > 2) await gate;
      }),
    });
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    await settle(c, group);
    await vi.waitFor(() => expect(calls).toBe(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    await c.controller.cancel(group.id);
    release();
    await vi.waitFor(() => expect(c.host.stop).toHaveBeenCalledWith(synthId));
    expect(c.host.submit).toHaveBeenCalledTimes(2);
  });

  it("cancelling while the synthesis prompt is being accepted stops the session", async () => {
    let release!: (ok: boolean) => void;
    const gate = new Promise<boolean>((resolve) => (release = resolve));
    let submits = 0;
    const c = setup({ submit: vi.fn(() => (++submits > 2 ? gate : true)) });
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    await settle(c, group);
    await vi.waitFor(() => expect(submits).toBe(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    vi.mocked(c.host.stop).mockClear();
    await c.controller.cancel(group.id);
    vi.mocked(c.host.stop).mockClear();
    release(true);
    await vi.waitFor(() => expect(c.host.stop).toHaveBeenCalledWith(synthId));
  });

  it("a cancelled council saves a partial note when a member answered", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    answer(c.infos, group.members[0].sessionId, "Redis.");
    c.controller.observe();
    await c.controller.cancel(group.id);
    await vi.waitFor(() => expect(c.host.saveCouncilNote).toHaveBeenCalledTimes(1));
    const note = vi.mocked(c.host.saveCouncilNote!).mock.calls[0][1];
    expect(note.markdown).toContain("Cancelled — partial");
    expect(note.markdown).not.toContain("## Synthesis");
    expect(note.markdown).toContain("Redis.");
    await vi.waitFor(() => expect(c.controller.get(group.id)!.council!.noteId).toBe("note-1"));
    await c.controller.cancel(group.id);
    expect(c.host.saveCouncilNote).toHaveBeenCalledTimes(1);
  });

  it("a council cancelled with no answers saves no note", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    await c.controller.cancel(group.id);
    expect(c.host.saveCouncilNote).not.toHaveBeenCalled();
  });

  it("cancelling during synthesis keeps the answers in a partial note", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    await settle(c, group);
    await vi.waitFor(() => expect(c.host.submit).toHaveBeenCalledTimes(3));
    await c.controller.cancel(group.id);
    await vi.waitFor(() => expect(c.host.saveCouncilNote).toHaveBeenCalledTimes(1));
    const md = vi.mocked(c.host.saveCouncilNote!).mock.calls[0][1].markdown;
    expect(md).toContain("Cancelled — partial");
    expect(md).not.toContain("## Synthesis");
    expect(md).toContain("answer 1");
  });

  it("the synthesizer gets the idle watchdog and approvals reset its clock", async () => {
    let now = 1_000;
    const c = setup({ now: () => now });
    c.controller.setIdleTimeout(60_000);
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    await settle(c, group);
    await vi.waitFor(() => expect(c.host.submit).toHaveBeenCalledTimes(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    c.infos.set(synthId, { busy: true, hasReply: false, activityKey: "a" });
    c.controller.observe();
    expect(c.controller.get(group.id)!.council!.synthesis!.state).toBe("working");
    now += 50_000;
    c.infos.set(synthId, { busy: true, hasReply: false, activityKey: "a", awaitingInput: true });
    c.controller.checkIdle();
    now += 50_000;
    c.controller.checkIdle();
    expect(c.controller.get(group.id)!.council!.synthesis!.state).toBe("working");
    c.infos.set(synthId, { busy: true, hasReply: false, activityKey: "a" });
    now += 70_000;
    c.controller.checkIdle();
    const g = c.controller.get(group.id)!;
    expect(g.council!.synthesis).toMatchObject({ state: "failed" });
    expect(c.host.stop).toHaveBeenCalledWith(synthId);
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesized"));
  });
});

describe("Council approvals", () => {
  it("tracks sessions waiting on input and notifies only on change", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    const seen: number[] = [];
    c.controller.subscribe(() => seen.push(c.controller.getAwaiting().size));
    const [a, b] = group.members;
    c.infos.set(a.sessionId, { busy: true, hasReply: false, awaitingInput: true });
    c.infos.set(b.sessionId, { busy: true, hasReply: false });
    c.controller.observe();
    expect([...c.controller.getAwaiting()]).toEqual([a.sessionId]);
    const before = c.controller.getAwaiting();
    c.controller.observe();
    expect(c.controller.getAwaiting()).toBe(before);
    c.infos.set(a.sessionId, { busy: true, hasReply: false });
    c.controller.observe();
    expect(c.controller.getAwaiting().size).toBe(0);
  });

  it("includes the synthesizer in forSession and the read-only rule", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(c.infos, m.sessionId, "ok");
    c.controller.observe();
    await vi.waitFor(() => expect(c.host.submit).toHaveBeenCalledTimes(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    expect(c.controller.forSession(synthId)?.id).toBe(group.id);
    expect(c.controller.isReadOnlySession(synthId)).toBe(true);
    expect(c.controller.isReadOnlySession(group.members[0].sessionId)).toBe(true);
    expect(c.controller.isReadOnlySession("other")).toBe(false);
    const wt = setup();
    const g2 = await wt.controller.start({ ...wt.input, council: { synthesizer: gpt, worktrees: true } });
    expect(wt.controller.isReadOnlySession(g2.members[0].sessionId)).toBe(false);
  });

  it("flags the synthesis session while it waits for approval", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(c.infos, m.sessionId, "ok");
    c.controller.observe();
    await vi.waitFor(() => expect(c.host.submit).toHaveBeenCalledTimes(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    c.infos.set(synthId, { busy: true, hasReply: false, awaitingInput: true });
    c.controller.observe();
    expect(c.controller.getAwaiting().has(synthId)).toBe(true);
  });
});

describe("Council plan intent (I-1e)", () => {
  it("every read-only member and the synthesizer is sent with the plan intent at submit time", async () => {
    const seen: [string, string][] = [];
    let controller!: ParallelController;
    const c = setup({
      submit: vi.fn((id: string) => {
        seen.push([id, parallelHarnessIntent(undefined, id, controller)]);
        return true;
      }),
    });
    controller = c.controller;
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    for (const m of group.members) answer(c.infos, m.sessionId, "ok");
    c.controller.observe();
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    const synthId = c.controller.get(group.id)!.council!.synthesis!.sessionId;
    expect(seen.map(([id]) => id)).toEqual([...group.members.map((m) => m.sessionId), synthId]);
    expect(seen.every(([, intent]) => intent === "plan")).toBe(true);
  });

  it("is read-only for every intent, and leaves worktree councils and other sessions alone", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus], count: 1 });
    const member = group.members[0].sessionId;
    expect(parallelHarnessIntent("default", member, c.controller)).toBe("plan");
    // A plan that such a member made is not a way around it.
    expect(parallelHarnessIntent("build", member, c.controller)).toBe("plan");
    expect(parallelHarnessIntent(undefined, "other", c.controller)).toBe("default");
    const wt = setup();
    const g2 = await wt.controller.start({ ...wt.input, council: { synthesizer: gpt, worktrees: true } });
    expect(parallelHarnessIntent(undefined, g2.members[0].sessionId, wt.controller)).toBe("default");
  });
});

describe("a council member that may only read, in any window", () => {
  const nothing = () => new ParallelController();

  it("stays read-only in a window that has no groups, and in the main window before they are read", async () => {
    const c = setup();
    const group = await c.controller.start({ ...c.input, members: [opus, gpt], count: 2 });
    const saved = async () => JSON.parse(JSON.stringify({ version: 1, groups: [c.controller.get(group.id)] }));
    const member = group.members[0].sessionId;
    expect(await harnessIntentFor("default", member, saved, nothing())).toBe("plan");
    expect(await harnessIntentFor(undefined, member, saved, nothing())).toBe("plan");
    await expect(harnessIntentFor("build", member, saved, nothing())).rejects.toThrow();
    expect(await harnessIntentFor("default", "other", saved, nothing())).toBe("default");
    // One that may write in its own worktree may do so there too.
    const wt = setup();
    const writes = await wt.controller.start({ ...wt.input, council: { synthesizer: gpt, worktrees: true } });
    expect(await harnessIntentFor("default", writes.members[0].sessionId, async () => ({ groups: [writes] }), nothing())).toBe("default");
  });

  it("nothing is sent while that cannot be read, and nothing is read when it is known", async () => {
    const broken = vi.fn(async () => Promise.reject(new Error("locked")));
    await expect(harnessIntentFor("default", "any", broken, nothing())).rejects.toThrow("council");
    expect(await harnessIntentFor("plan", "any", broken, nothing())).toBe("plan");
    const c = setup();
    await c.controller.hydrate();
    broken.mockClear();
    expect(await harnessIntentFor("default", "any", broken, c.controller)).toBe("default");
    expect(broken).not.toHaveBeenCalled();
  });
});
