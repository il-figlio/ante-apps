// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSession } from "../../connections/model/protocol";
import { rememberRemoteProject, remotePath } from "../../connections/model/remoteProjects";
import type { ParallelGroup, ParallelMember } from "./parallelGroup";
import { RemoteSwarm } from "./remoteSwarm";

const ENV = "env-vm1";
const ROOT = remotePath(ENV, "/home/exedev/app");

function fakeHost() {
  const receipts = new Map<string, { commandId: string; sessionId: string; revision: number }>();
  const commands: Record<string, unknown>[] = [];
  let sessions = 0;
  const snapshots = new Map<string, HostSession>();
  const request = vi.fn(async (_machine: string, method: string, params: unknown) => {
    const command = params as Record<string, unknown>;
    if (method === "git.worktreeCreate")
      return { path: `/home/exedev/wt/${command.branch}`, branch: command.branch, head: "h", isMain: false, missing: false };
    if (method !== "commands.dispatch") throw new Error(method);
    commands.push(command);
    const id = String(command.commandId);
    if (!receipts.has(id))
      receipts.set(id, {
        commandId: id,
        sessionId: command.type === "create" ? `host-${++sessions}` : String(command.sessionId),
        revision: 1,
      });
    return receipts.get(id);
  });
  const load = vi.fn(async (_machine: string, hostId: string) => snapshots.get(hostId)!);
  const swarm = new RemoteSwarm({
    request: request as never,
    load,
    info: (s) => ({ busy: false, hasReply: s.session.blocks.length > 0, lastAssistantText: "ok" }),
  });
  const setSnapshot = (hostId: string, status: HostSession["status"], revision: number, runId?: string) =>
    snapshots.set(hostId, {
      session: { blocks: revision > 1 ? [{}] : [] } as never,
      projectId: "p1",
      revision,
      status,
      updatedAt: 0,
      ...(runId ? { runId } : {}),
    });
  const swarmLoad = async (id: string) => snapshots.get(id)!;
  return { swarm, request, commands, setSnapshot, swarmLoad };
}

const group = {
  id: "g",
  harness: "ante",
  model: "m",
  modelSettings: {},
  runtimeMode: "supervised",
  machineId: "machine-1",
  machineCwd: ROOT,
} as unknown as ParallelGroup;
const member = {
  n: 1,
  sessionId: "member-1",
  worktreePath: remotePath(ENV, "/home/exedev/wt/ante/g-1"),
  branch: "ante/g-1",
  state: "starting",
} as ParallelMember;

describe("RemoteSwarm", () => {
  beforeEach(() => {
    localStorage.clear();
    rememberRemoteProject(ENV, { id: "p1", cwd: "/home/exedev/app" } as never);
  });

  it("cuts the worktree on the machine and answers with a remote path", async () => {
    const { swarm, request } = fakeHost();
    const tree = await swarm.createWorktree("machine-1", ROOT, "ante/g-1", "HEAD");
    expect(request).toHaveBeenCalledWith("machine-1", "git.worktreeCreate", {
      projectId: "p1", cwd: "/home/exedev/app", branch: "ante/g-1", base: "HEAD", existing: false,
    });
    expect(tree.path).toBe(remotePath(ENV, "/home/exedev/wt/ante/g-1"));
  });

  it("creates the session in the member's worktree and sends the task to that session", async () => {
    const { swarm, commands } = fakeHost();
    expect(await swarm.submit(group, member, "Fix login")).toEqual({ accepted: true });
    expect(commands).toEqual([
      expect.objectContaining({ type: "create", projectId: "p1", worktreeCwd: "/home/exedev/wt/ante/g-1", harness: "ante" }),
      expect.objectContaining({ type: "send", sessionId: "host-1", text: "Fix login" }),
    ]);
  });

  it("finds a started member again after a restart without a second session", async () => {
    const first = fakeHost();
    await first.swarm.submit(group, member, "Fix login");
    const restarted = new RemoteSwarm({
      request: first.request as never,
      load: async () => { throw new Error("offline"); },
      info: () => ({ busy: false, hasReply: false }),
    });
    await restarted.resume(group, member);
    expect(restarted.tracked()).toEqual(["member-1"]);
    expect(first.commands.filter((c) => c.type === "create")).toHaveLength(2);
    expect(new Set(first.commands.filter((c) => c.type === "create").map((c) => c.commandId)).size).toBe(1);
    expect(first.commands.filter((c) => c.type === "send")).toHaveLength(1);
  });

  it("reports busy from the host's run status and cancels the current run", async () => {
    const { swarm, commands, setSnapshot } = fakeHost();
    await swarm.submit(group, member, "Fix login");
    expect(swarm.sessionInfo("member-1")).toBeUndefined();
    setSnapshot("host-1", "running", 1, "run-7");
    expect(await swarm.poll()).toBe(true);
    expect(swarm.sessionInfo("member-1")?.busy).toBe(true);
    await swarm.stop("member-1");
    expect(commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", sessionId: "host-1", runId: "run-7" }));
    setSnapshot("host-1", "idle", 2);
    await swarm.poll();
    expect(swarm.sessionInfo("member-1")).toEqual(expect.objectContaining({ busy: false, hasReply: true }));
  });

  it("keeps control of a member whose send answer was lost, and resends the same command", async () => {
    const host = fakeHost();
    let drop = true;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      const result = await host.request(m, method, params);
      if (drop && (params as { type?: string }).type === "send") {
        drop = false;
        throw new Error("connection reset");
      }
      return result;
    });
    const swarm = new RemoteSwarm({ request: request as never, load: async () => { throw new Error("x"); }, info: () => ({ busy: false, hasReply: false }) });
    expect(await swarm.submit(group, member, "Fix login")).toEqual({ accepted: true });
    expect(swarm.tracked()).toEqual(["member-1"]);
    await swarm.poll();
    const sends = host.commands.filter((c) => c.type === "send");
    expect(sends).toHaveLength(2);
    expect(new Set(sends.map((c) => c.commandId)).size).toBe(1);
  });

  it("Stop before the first poll cancels the run once it shows up", async () => {
    const { swarm, commands, setSnapshot } = fakeHost();
    await swarm.submit(group, member, "Fix login");
    await swarm.stop("member-1");
    swarm.forget(["member-1"]);
    expect(swarm.tracked()).toEqual(["member-1"]);
    setSnapshot("host-1", "running", 1, "run-9");
    await swarm.poll();
    expect(commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", runId: "run-9" }));
    setSnapshot("host-1", "idle", 2);
    await swarm.poll();
    swarm.forget(["member-1"]);
    expect(swarm.tracked()).toEqual([]);
  });

  it("an intentional retry sends a new attempt only once the old run is seen stopped", async () => {
    const { swarm, commands, setSnapshot } = fakeHost();
    await swarm.submit(group, member, "Fix login");
    setSnapshot("host-1", "running", 2, "run-1");
    await swarm.poll();
    await swarm.stop("member-1");
    expect(await swarm.submit(group, { ...member, attempt: 1 }, "Fix login")).toEqual({ accepted: true });
    // The provider is still stopping: the retry waits.
    await swarm.poll();
    expect(commands.filter((c) => c.type === "send")).toHaveLength(1);
    setSnapshot("host-1", "idle", 3);
    await swarm.poll();
    const sends = commands.filter((c) => c.type === "send");
    expect(sends.map((c) => c.commandId)).toEqual(["swarm:member-1:send:0", "swarm:member-1:send:1"]);
  });

  it("backs off a machine that stops answering and drops its stale wait for input", async () => {
    let now = 0;
    const host = fakeHost();
    const load = vi.fn(async () => { throw new Error("offline"); });
    const swarm = new RemoteSwarm({
      request: host.request as never,
      load,
      info: () => ({ busy: true, hasReply: false, awaitingInput: true }),
      now: () => now,
    });
    await swarm.submit(group, member, "x");
    await swarm.poll();
    await swarm.poll();
    expect(load).toHaveBeenCalledTimes(1);
    now = 2_001;
    await swarm.poll();
    expect(load).toHaveBeenCalledTimes(2);
    now = 3_000;
    await swarm.poll();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("Stop while the create is in flight: the task is never sent and the stop holds until confirmed", async () => {
    const host = fakeHost();
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      if ((params as { type?: string }).type === "create") await createGate;
      return host.request(m, method, params);
    });
    const swarm = new RemoteSwarm({ request: request as never, load: async (_m, id) => {
      host.setSnapshot(id, "idle", 1);
      return (await host.swarmLoad(id));
    }, info: () => ({ busy: false, hasReply: false }) });
    const submitting = swarm.submit(group, member, "Fix login");
    await swarm.stop("member-1");
    swarm.forget(["member-1"]);
    expect(swarm.tracked()).toEqual(["member-1"]);
    releaseCreate();
    expect((await submitting).accepted).toBe(false);
    expect(host.commands.filter((c) => c.type === "send")).toHaveLength(0);
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
    swarm.forget(["member-1"]);
    expect(swarm.tracked()).toEqual([]);
  });

  it("Stop while the send is in flight: an idle poll does not confirm, and the landed run is cancelled", async () => {
    const host = fakeHost();
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => (releaseSend = r));
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      if ((params as { type?: string }).type === "send") await sendGate;
      return host.request(m, method, params);
    });
    let status: "idle" | "running" = "idle";
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, status, status === "running" ? 2 : 1, status === "running" ? "run-3" : undefined);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: false }),
    });
    const submitting = swarm.submit(group, member, "Fix login");
    await vi.waitFor(() => expect(request.mock.calls.some((c) => (c[2] as { type?: string }).type === "send")).toBe(true));
    await swarm.stop("member-1");
    // The poll resends the same send and waits for the host's answer.
    const polling = swarm.poll();
    await new Promise((r) => setTimeout(r, 0));
    expect(swarm.takeConfirmedStops()).toEqual([]);
    status = "running";
    releaseSend();
    await submitting;
    await polling;
    expect(host.commands.filter((c) => c.type === "send")).toHaveLength(2);
    expect(new Set(host.commands.filter((c) => c.type === "send").map((c) => c.commandId)).size).toBe(1);
    expect(host.commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", runId: "run-3" }));
    expect(swarm.takeConfirmedStops()).toEqual([]);
    status = "idle";
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("an offline machine stops at its first failure and does not delay a healthy one", async () => {
    const host = fakeHost();
    let hang = false;
    const load = vi.fn(async (machine: string, id: string) => {
      if (machine === "down") {
        if (hang) await new Promise(() => {});
        throw new Error("offline");
      }
      host.setSnapshot(id, "running", 1, "r");
      return host.swarmLoad(id);
    });
    const swarm = new RemoteSwarm({ request: host.request as never, load, info: () => ({ busy: true, hasReply: false }) });
    const down = { ...group, machineId: "down" } as ParallelGroup;
    await swarm.submit(down, member, "x");
    await swarm.submit(down, { ...member, sessionId: "member-2" }, "x");
    await swarm.submit(group, { ...member, sessionId: "member-3" }, "x");
    await swarm.poll();
    expect(load.mock.calls.filter((c) => c[0] === "down")).toHaveLength(1);
    // A machine that hangs does not hold back another machine's update.
    hang = true;
    const onChange = vi.fn();
    void swarm.poll(onChange);
    await vi.waitFor(() => expect(load.mock.calls.filter((c) => c[0] === "machine-1").length).toBeGreaterThan(0));
  });

  it("Stop after a send timed out: the same send is reconciled before an idle host confirms, and the late run is cancelled", async () => {
    const host = fakeHost();
    let timeOut = true;
    let running = false;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      const command = params as { type?: string };
      // The first send never reaches the host before the client gives up.
      if (command.type === "send" && timeOut) {
        timeOut = false;
        throw new Error("The host request did not complete. Retry to confirm its result.");
      }
      if (command.type === "send") running = true;
      if (command.type === "cancel") running = false;
      return host.request(m, method, params);
    });
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, running ? "running" : "idle", running ? 2 : 1, running ? "run-5" : undefined);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: false }),
    });
    expect((await swarm.submit(group, member, "Fix login")).accepted).toBe(true);
    await swarm.stop("member-1");
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual([]);
    const sends = host.commands.filter((c) => c.type === "send");
    expect(sends).toHaveLength(1);
    expect(host.commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", runId: "run-5" }));
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("Stop during a create whose answer is lost: the create is replayed (without the task) until the stop is confirmed", async () => {
    const host = fakeHost();
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    let lose = true;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      if ((params as { type?: string }).type === "create" && lose) {
        lose = false;
        await createGate;
        await host.request(m, method, params);
        throw new Error("The host request did not complete. Retry to confirm its result.");
      }
      return host.request(m, method, params);
    });
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, "idle", 1);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: false }),
    });
    const submitting = swarm.submit(group, member, "Fix login");
    await swarm.stop("member-1");
    releaseCreate();
    expect((await submitting).accepted).toBe(false);
    expect(swarm.tracked()).toEqual(["member-1"]);
    await swarm.poll();
    const creates = host.commands.filter((c) => c.type === "create");
    expect(creates).toHaveLength(2);
    expect(new Set(creates.map((c) => c.commandId)).size).toBe(1);
    expect(host.commands.filter((c) => c.type === "send")).toHaveLength(0);
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("a host that refuses a send fails that member without backing off its machine", async () => {
    const host = fakeHost();
    let refuse = false;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      if ((params as { type?: string }).type === "send" && refuse) throw "Host rejected request: Invalid prompt";
      return host.request(m, method, params);
    });
    const load = vi.fn(async (_m: string, id: string) => {
      host.setSnapshot(id, "running", 1, "r");
      return host.swarmLoad(id);
    });
    const swarm = new RemoteSwarm({ request: request as never, load, info: () => ({ busy: true, hasReply: false }) });
    await swarm.submit(group, member, "ok");
    refuse = true;
    const result = await swarm.submit(group, { ...member, sessionId: "member-2" }, "");
    expect(result).toEqual({ accepted: false, reason: "Host rejected request: Invalid prompt" });
    await swarm.poll();
    await swarm.poll();
    expect(load.mock.calls.filter((c) => c[1] === "host-1")).toHaveLength(2);
  });

  it("after a restart, a stopped member whose task was never sent is not sent it", async () => {
    const host = fakeHost();
    const swarm = new RemoteSwarm({
      request: host.request as never,
      load: async (_m, id) => (host.setSnapshot(id, "idle", 1), host.swarmLoad(id)),
      info: () => ({ busy: false, hasReply: false }),
    });
    await swarm.resume(group, member, { stop: true });
    await swarm.poll();
    expect(host.commands.map((c) => c.type)).toEqual(["create"]);
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("after a restart, a stopped member saved as sent settles that send even when the first create times out", async () => {
    const host = fakeHost();
    let timeOut = true;
    let running = false;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      const type = (params as { type?: string }).type;
      if (type === "create" && timeOut) {
        timeOut = false;
        throw new Error("The host request did not complete. Retry to confirm its result.");
      }
      if (type === "send") running = true;
      if (type === "cancel") running = false;
      return host.request(m, method, params);
    });
    let now = 0;
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, running ? "running" : "idle", running ? 2 : 1, running ? "run-8" : undefined);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: false }),
      now: () => now,
    });
    await swarm.resume(group, member, { stop: true, prompt: "Fix login" });
    expect(swarm.tracked()).toEqual(["member-1"]);
    now = 5_000;
    await swarm.poll();
    // The same send went again (a no-op if it had landed), its run was cancelled, nothing confirmed yet.
    expect(host.commands.filter((c) => c.type === "send").map((c) => c.commandId)).toEqual(["swarm:member-1:send:0"]);
    expect(host.commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", runId: "run-8" }));
    expect(swarm.takeConfirmedStops()).toEqual([]);
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("a refused credential during recovery never confirms a stop", async () => {
    const host = fakeHost();
    const request = vi.fn(async () => {
      throw new Error("Host rejected request: Device credential is invalid or revoked");
    });
    let now = 0;
    const swarm = new RemoteSwarm({ request: request as never, load: host.swarmLoad as never, info: () => ({ busy: false, hasReply: false }), now: () => now });
    await swarm.resume(group, member, { stop: true, prompt: "Fix login" });
    for (const t of [5_000, 20_000, 90_000]) {
      now = t;
      await swarm.poll();
    }
    expect(swarm.takeConfirmedStops()).toEqual([]);
    expect(swarm.tracked()).toEqual(["member-1"]);
    expect(swarm.sessionInfo("member-1")?.failure).toBeUndefined();
  });

  it("Stop while the sent-mark is being saved: no confirmation before the save settles, and the task is never sent", async () => {
    const host = fakeHost();
    let releaseSave!: () => void;
    const saving = new Promise<void>((r) => (releaseSave = r));
    const beforeSend = vi.fn(() => saving);
    const swarm = new RemoteSwarm({
      request: host.request as never,
      load: async (_m, id) => (host.setSnapshot(id, "idle", 1), host.swarmLoad(id)),
      info: () => ({ busy: false, hasReply: false }),
      beforeSend,
    });
    const submitting = swarm.submit(group, member, "Fix login");
    await vi.waitFor(() => expect(beforeSend).toHaveBeenCalled());
    await swarm.stop("member-1");
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual([]);
    releaseSave();
    expect((await submitting).accepted).toBe(false);
    expect(host.commands.filter((c) => c.type === "send")).toHaveLength(0);
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("a Retry shows no state from the old run until the new send's receipt revision", async () => {
    const host = fakeHost();
    let running = true;
    let revision = 2;
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      const command = params as { type?: string; commandId?: string };
      if (command.type === "cancel") (running = false), (revision = 3);
      const receipt = await host.request(m, method, params);
      if (command.commandId === "swarm:member-1:send:1") return { ...receipt, revision: 10 };
      return receipt;
    });
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, running ? "running" : "idle", revision, running ? "run-1" : undefined);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: true, lastAssistantText: "old" }),
    });
    await swarm.submit(group, member, "Fix login");
    await swarm.poll();
    expect(swarm.sessionInfo("member-1")?.busy).toBe(true);
    await swarm.stop("member-1");
    await swarm.submit(group, { ...member, attempt: 1 }, "Fix login");
    expect(swarm.sessionInfo("member-1")).toBeUndefined();
    await swarm.poll();
    expect(swarm.sessionInfo("member-1")).toBeUndefined();
    // The idle poll sends attempt 1; the idle snapshot (revision 3) predates it.
    await swarm.poll();
    expect(host.commands.some((c) => c.commandId === "swarm:member-1:send:1")).toBe(true);
    expect(swarm.sessionInfo("member-1")).toBeUndefined();
    running = true;
    revision = 10;
    await swarm.poll();
    expect(swarm.sessionInfo("member-1")?.busy).toBe(true);
  });

  it("Stop pressed while a Retry's send is in flight is confirmed only by a later idle poll", async () => {
    const host = fakeHost();
    let running = true;
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((r) => (releaseRetry = r));
    const request = vi.fn(async (m: string, method: string, params: unknown) => {
      const command = params as { type?: string; commandId?: string };
      if (command.commandId === "swarm:member-1:send:1") {
        await retryGate;
        running = true;
      }
      if (command.type === "cancel") running = false;
      return host.request(m, method, params);
    });
    const swarm = new RemoteSwarm({
      request: request as never,
      load: async (_m, id) => {
        host.setSnapshot(id, running ? "running" : "idle", running ? 2 : 3, running ? "run-x" : undefined);
        return host.swarmLoad(id);
      },
      info: () => ({ busy: false, hasReply: false }),
    });
    await swarm.submit(group, member, "Fix login");
    await swarm.poll();
    await swarm.stop("member-1");
    // Stop cancelled the old run, so the next poll sees idle and launches the retry.
    await swarm.submit(group, { ...member, attempt: 1 }, "Fix login");
    const launching = swarm.poll();
    await vi.waitFor(() => expect(request.mock.calls.some((c) => (c[2] as { commandId?: string }).commandId === "swarm:member-1:send:1")).toBe(true));
    await swarm.stop("member-1");
    releaseRetry();
    await launching;
    expect(swarm.takeConfirmedStops()).toEqual([]);
    await swarm.poll();
    expect(host.commands.at(-1)).toEqual(expect.objectContaining({ type: "cancel", runId: "run-x" }));
    expect(swarm.takeConfirmedStops()).toEqual([]);
    await swarm.poll();
    expect(swarm.takeConfirmedStops()).toEqual(["member-1"]);
  });

  it("refuses to start a member whose project is not open on that machine", async () => {
    localStorage.clear();
    const { swarm } = fakeHost();
    const result = await swarm.submit(group, member, "x");
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/not open on that machine/);
  });
});
