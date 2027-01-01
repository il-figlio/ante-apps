import { describe, expect, it, vi } from "vitest";
import { ParallelController, type ParallelHost, type ParallelSessionInfo } from "./parallelController";
import { canKeep, parseSwarmItems, swarmPrompt, type ParallelGroup } from "./parallelGroup";

function setup(overrides: Partial<ParallelHost> = {}) {
  const infos = new Map<string, ParallelSessionInfo>();
  let ids = 0;
  let pressure: number | null = 1;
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
    memoryPressure: () => pressure,
    load: vi.fn(async () => null),
    save: vi.fn(async () => {}),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => 42,
    ...overrides,
  };
  const controller = new ParallelController();
  controller.bind(host);
  const start = (items: string[], cap: number, check = false) =>
    controller.start({
      prompt: "Fix the {item} page",
      projectCwd: "/repo",
      harness: "ante",
      model: "m",
      modelSettings: {},
      runtimeMode: "supervised",
      count: 0,
      kind: "swarm",
      swarm: { items, cap, check },
    });
  return { controller, host, infos, start, setPressure: (p: number | null) => (pressure = p) };
}

const submitted = (host: ParallelHost) => vi.mocked(host.submit).mock.calls.map((c) => c[1]);
const done = (infos: Map<string, ParallelSessionInfo>, id: string) =>
  infos.set(id, { busy: false, hasReply: true, lastAssistantText: "ok" });
const states = (g: ParallelGroup) => g.members.map((m) => m.state);

describe("swarm items", () => {
  it("parses one item per line, strips list markers and drops repeats", () => {
    expect(parseSwarmItems("- login\n\n2. signup\n* login\n  billing  ")).toEqual(["login", "signup", "billing"]);
  });

  it("puts the item where {item} is, or appends it", () => {
    expect(swarmPrompt("Fix {item}; test {item}", "a")).toBe("Fix a; test a");
    expect(swarmPrompt("Fix it\n", "b")).toBe("Fix it\n\nItem: b");
  });
});

describe("ParallelController swarm", () => {
  it("gives each member its own item and starts only up to the cap", async () => {
    const { host, start } = setup();
    const group = await start(["login", "signup", "billing", "search", "admin"], 2);
    expect(group.members.map((m) => m.item)).toEqual(["login", "signup", "billing", "search", "admin"]);
    expect(submitted(host)).toEqual(["Fix the login page", "Fix the signup page"]);
    expect(group.swarm?.hold).toBe("cap");
  });

  it("starts the next item when a member finishes", async () => {
    const { controller, host, infos, start } = setup();
    const group = await start(["a", "b", "c"], 2);
    const [first] = controller.get(group.id)!.members;
    infos.set(first.sessionId, { busy: true, hasReply: false });
    controller.observe();
    done(infos, first.sessionId);
    controller.observe();
    await vi.waitFor(() => expect(submitted(host)).toEqual(["Fix the a page", "Fix the b page", "Fix the c page"]));
  });

  it("holds new members under memory pressure and resumes when it clears", async () => {
    const { controller, host, start, setPressure } = setup();
    setPressure(2);
    const group = await start(["a", "b", "c"], 3);
    expect(host.submit).not.toHaveBeenCalled();
    expect(controller.get(group.id)!.swarm?.hold).toBe("memory");
    setPressure(1);
    await controller.pump();
    expect(submitted(host)).toHaveLength(3);
  });

  it("Hold stops new starts without stopping running members; raising the cap admits more", async () => {
    const { controller, host, start } = setup();
    const group = await start(["a", "b", "c", "d"], 1);
    controller.setSwarmHeld(group.id, true);
    controller.setSwarmCap(group.id, 3);
    await controller.pump();
    expect(host.submit).toHaveBeenCalledTimes(1);
    expect(host.stop).not.toHaveBeenCalled();
    expect(controller.get(group.id)!.swarm?.hold).toBe("held");
    controller.setSwarmHeld(group.id, false);
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(3));
    expect(states(controller.get(group.id)!)).toEqual(["starting", "starting", "starting", "queued"]);
  });

  it("lowering the cap never stops a running member", async () => {
    const { controller, host, start } = setup();
    const group = await start(["a", "b", "c"], 2);
    controller.setSwarmCap(group.id, 1);
    await controller.pump();
    expect(host.stop).not.toHaveBeenCalled();
    expect(states(controller.get(group.id)!)).toEqual(["starting", "starting", "queued"]);
  });

  it("runs the check once per finished member and records its result", async () => {
    const runSwarmCheck = vi.fn(async (_cwd: string, wt: string) =>
      wt.endsWith("-1") ? { state: "passed" as const } : { state: "failed" as const, output: "1 test failed" },
    );
    const { controller, infos, start } = setup({ runSwarmCheck });
    const group = await start(["a", "b"], 2, true);
    for (const m of controller.get(group.id)!.members) {
      infos.set(m.sessionId, { busy: true, hasReply: false });
    }
    controller.observe();
    for (const m of controller.get(group.id)!.members) done(infos, m.sessionId);
    controller.observe();
    controller.observe();
    await vi.waitFor(() =>
      expect(controller.get(group.id)!.members.map((m) => m.check?.state)).toEqual(["passed", "failed"]),
    );
    expect(runSwarmCheck).toHaveBeenCalledTimes(2);
    expect(runSwarmCheck.mock.calls.map((c) => c[0])).toEqual(["/repo", "/repo"]);
    const final = controller.get(group.id)!;
    expect(final.status).toBe("choosing");
    // Every item's work is kept: there is no "keep one, archive the rest".
    expect(canKeep(final, final.members[0].sessionId)).toBe(false);
  });

  it("waits for approval of the check, then runs it for every member that waited", async () => {
    let approved = false;
    const runSwarmCheck = vi.fn(async () =>
      approved
        ? { state: "passed" as const }
        : { state: "needs-approval" as const, hash: "abc", preview: "npm test" },
    );
    const approveSwarmCheck = vi.fn(async () => {
      approved = true;
    });
    const { controller, infos, start } = setup({ runSwarmCheck, approveSwarmCheck });
    const group = await start(["a", "b"], 2, true);
    for (const m of controller.get(group.id)!.members) infos.set(m.sessionId, { busy: true, hasReply: false });
    controller.observe();
    for (const m of controller.get(group.id)!.members) done(infos, m.sessionId);
    controller.observe();
    await vi.waitFor(() =>
      expect(controller.get(group.id)!.members.map((m) => m.check?.state)).toEqual(["needs-approval", "needs-approval"]),
    );
    await controller.approveSwarmCheck(group.id, "abc");
    expect(approveSwarmCheck).toHaveBeenCalledWith("/repo", "abc");
    expect(controller.get(group.id)!.members.map((m) => m.check?.state)).toEqual(["passed", "passed"]);
    expect(runSwarmCheck).toHaveBeenCalledTimes(4);
  });

  it("Hold pressed while the first member is being submitted stops the rest of the batch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const submit = vi.fn(async () => {
      await gate;
      return true;
    });
    const { controller, start } = setup({ submit });
    const starting = start(["a", "b", "c"], 3);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    const id = controller.list()[0].id;
    controller.setSwarmHeld(id, true);
    release();
    await starting;
    await controller.pump();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(controller.get(id)!.swarm?.hold).toBe("held");
  });

  it("a second approval does not run a check twice", async () => {
    let approved = false;
    const runSwarmCheck = vi.fn(async () =>
      approved ? { state: "passed" as const } : { state: "needs-approval" as const, hash: "h", preview: "x" },
    );
    const approveSwarmCheck = vi.fn(async () => {
      approved = true;
    });
    const { controller, infos, start } = setup({ runSwarmCheck, approveSwarmCheck });
    const group = await start(["a"], 1, true);
    const [m] = controller.get(group.id)!.members;
    infos.set(m.sessionId, { busy: true, hasReply: false });
    controller.observe();
    done(infos, m.sessionId);
    controller.observe();
    await vi.waitFor(() => expect(controller.get(group.id)!.members[0].check?.state).toBe("needs-approval"));
    await Promise.all([controller.approveSwarmCheck(group.id, "h"), controller.approveSwarmCheck(group.id, "h")]);
    expect(runSwarmCheck).toHaveBeenCalledTimes(2);
  });

  it("a refused approval re-reads the script so the new preview shows", async () => {
    let preview = "old";
    const runSwarmCheck = vi.fn(async () => ({ state: "needs-approval" as const, hash: preview, preview }));
    const approveSwarmCheck = vi.fn(async () => {
      throw new Error("The script changed after you reviewed it");
    });
    const { controller, infos, start } = setup({ runSwarmCheck, approveSwarmCheck });
    const group = await start(["a"], 1, true);
    const [m] = controller.get(group.id)!.members;
    infos.set(m.sessionId, { busy: true, hasReply: false });
    controller.observe();
    done(infos, m.sessionId);
    controller.observe();
    await vi.waitFor(() => expect(controller.get(group.id)!.members[0].check?.preview).toBe("old"));
    preview = "new";
    await controller.approveSwarmCheck(group.id, "old");
    expect(controller.get(group.id)!.members[0].check?.preview).toBe("new");
  });

  it("after a restart, remote members wait for their machine instead of failing", async () => {
    const saved = {
      version: 1,
      groups: [{
        version: 1, id: "g", prompt: "t", projectCwd: "/repo", harness: "ante", model: "m", modelSettings: {},
        runtimeMode: "supervised", createdAt: 0, status: "running", kind: "swarm", machineId: "vm",
        swarm: { template: "t", cap: 2, held: true, check: true },
        members: [
          { n: 1, sessionId: "a", worktreePath: "remote://e/wt/1", branch: "b1", state: "working", item: "a" },
          { n: 2, sessionId: "b", worktreePath: "remote://e/wt/2", branch: "b2", state: "starting", item: "b" },
          { n: 3, sessionId: "c", worktreePath: "remote://e/wt/3", branch: "b3", state: "done", item: "c", check: { state: "running" } },
        ],
      }],
    };
    const { controller } = setup({ load: vi.fn(async () => saved) });
    await controller.hydrate();
    const g = controller.get("g")!;
    // A member that was starting keeps its place in the cap (its send may have
    // landed); it is not requeued for a second start.
    expect(g.members.map((m) => m.state)).toEqual(["working", "starting", "done"]);
    expect(g.members[2].check).toEqual({ state: "skipped", output: "Interrupted by restart" });
  });

  it("a remote stop keeps its place in the cap until the host confirms it", async () => {
    const { controller, host, start } = setup();
    const group = await controller.start({
      prompt: "t", projectCwd: "/repo", harness: "ante", model: "m", modelSettings: {},
      runtimeMode: "supervised", count: 0, kind: "swarm",
      swarm: { items: ["a", "b"], cap: 1, check: false },
      placement: { machineId: "vm", cwd: "remote://e/app" },
    });
    expect(host.submit).toHaveBeenCalledTimes(1);
    const [a, b] = controller.get(group.id)!.members;
    await controller.stopMember(group.id, a.sessionId);
    await controller.pump();
    expect(controller.get(group.id)!.members.find((m) => m.sessionId === b.sessionId)!.state).toBe("queued");
    controller.resolveStops([a.sessionId]);
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(2));
    void start;
  });

  it("a cancelled remote swarm cannot be dismissed until its stops are confirmed", async () => {
    const { controller, host } = setup();
    const group = await controller.start({
      prompt: "t", projectCwd: "/repo", harness: "ante", model: "m", modelSettings: {},
      runtimeMode: "supervised", count: 0, kind: "swarm",
      swarm: { items: ["a"], cap: 1, check: false },
      placement: { machineId: "vm", cwd: "remote://e/app" },
    });
    await controller.cancel(group.id);
    await controller.dismiss(group.id);
    expect(controller.get(group.id)).toBeDefined();
    const saved = vi.mocked(host.save).mock.calls.at(-1)![0] as { groups: ParallelGroup[] };
    expect(saved.groups.find((g) => g.id === group.id)?.members[0].stopPending).toBe(true);
    controller.resolveStops([group.members[0].sessionId]);
    await controller.dismiss(group.id);
    expect(controller.get(group.id)).toBeUndefined();
  });

  it("a submit refused after Stop leaves the member stopped, not failed", async () => {
    let refuse!: () => void;
    const { controller, host, start } = setup({
      submit: vi.fn(() => new Promise((r) => (refuse = () => r({ accepted: false, reason: "Stopped before it started" })))),
    });
    const starting = start(["a"], 1);
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalled());
    const group = controller.list()[0];
    const [a] = group.members;
    expect(a.state).toBe("starting");
    await controller.stopMember(group.id, a.sessionId);
    refuse();
    await starting;
    await vi.waitFor(() => expect(controller.get(group.id)!.members[0].state).toBe("stopped"));
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.get(group.id)!.members[0].state).toBe("stopped");
  });

  it("markSent rejects when its own save fails, and later saves still go through", async () => {
    let fail = false;
    const { controller, start } = setup({
      save: vi.fn(async () => {
        if (fail) throw new Error("disk full");
      }),
    });
    const group = await start(["a"], 1);
    const id = group.members[0].sessionId;
    fail = true;
    await expect(controller.markSent(id, 0)).rejects.toThrow("disk full");
    fail = false;
    await expect(controller.markSent(id, 1)).resolves.toBeUndefined();
  });

  it("refuses a swarm with no items", async () => {
    const { start } = setup();
    await expect(start([], 2)).rejects.toThrow("at least one item");
  });
});
