import { describe, expect, it } from "vitest";
import {
  autoForwardCandidates, estimateCost, filterByMachine, groupRecipes, idleBadge, machineColor, machineStatus,
  phoneMachineRow, previewChip, recipeLabel, rewriteRemoteLoopbackLink, setupSummary, statsLines, THIS_MAC,
} from "./machines";
import type { ForwardView, HostPort, MachineStatsView, RecipeRow, RemoteMachine } from "./protocol";

const fwd = (machineId: string, remotePort: number, localPort: number): ForwardView => ({ machineId, remotePort, localPort, url: `http://localhost:${localPort}` });
const port = (over: Partial<HostPort>): HostPort => ({ port: 5173, address: "127.0.0.1", pid: 1, command: "node", fromSession: true, loopbackOnly: true, projectId: "p", ...over });

describe("machine status and colour", () => {
  it("reports the five states", () => {
    expect(machineStatus({ online: true })).toBe("online");
    expect(machineStatus({ online: false, reconnecting: true })).toBe("reconnecting");
    expect(machineStatus({ online: false })).toBe("unreachable");
    expect(machineStatus({ online: false, needsPrompt: true })).toBe("needs-sign-in");
    expect(machineStatus({ online: true, outdated: true })).toBe("host-outdated");
    expect(machineStatus({ online: undefined })).toBe("checking");
  });
  it("gives a machine one stable colour", () => {
    expect(machineColor("abc")).toBe(machineColor("abc"));
    expect(machineColor("abc")).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe("rail filtering across machines", () => {
  const items = [{ id: 1 }, { id: 2, machineId: "a" }, { id: 3, machineId: "b" }];
  it("defaults to all, and filters to this Mac or one machine", () => {
    expect(filterByMachine(items, "all")).toHaveLength(3);
    expect(filterByMachine(items, THIS_MAC).map((i) => i.id)).toEqual([1]);
    expect(filterByMachine(items, "a").map((i) => i.id)).toEqual([2]);
  });
});

describe("cost and idleness", () => {
  it("multiplies an owner-entered rate by uptime and rejects nonsense", () => {
    expect(estimateCost(0.5, 7200)).toBe(1);
    expect(estimateCost(0.0416, 3600 * 24)).toBe(1);
    expect(estimateCost(-1, 100)).toBe(0);
    expect(estimateCost(NaN, 100)).toBe(0);
  });
  it("badges idle machines only after the threshold", () => {
    expect(idleBadge(null)).toBeNull();
    expect(idleBadge(10 * 60_000)).toBeNull();
    expect(idleBadge(45 * 60_000)).toBe("Idle for 45 min");
    expect(idleBadge(2 * 3_600_000)).toBe("Idle for 2 h");
  });
  const stats = (over: Partial<MachineStatsView> = {}): MachineStatsView => ({
    load: [0, 0, 0], cpuCount: 4, cpuPercent: 12.5, memory: { totalKb: 8388608, availableKb: 4194304, swapTotalKb: 0, swapFreeKb: 0 },
    disks: [{ mount: "/", totalKb: 100, usedKb: 50, availKb: 52428800, percent: 50 }], uptimeSeconds: 10, sessions: [],
    lowDisk: false, lowMemory: false, idleMs: null, sampledAt: 0, ...over,
  });
  it("formats cpu, memory, disk and raises the right banner", () => {
    expect(statsLines(stats())).toMatchObject({ cpu: "12.5% of 4 cores", memory: "4.0 GB of 8.0 GB", disk: "50.0 GB free (50% used)", banner: null });
    expect(statsLines(stats({ lowDisk: true })).banner).toMatch(/Disk/);
    expect(statsLines(stats({ lowMemory: true })).banner).toMatch(/Memory/);
    expect(statsLines(stats({ cpuPercent: null })).cpu).toBe("—");
  });
  it("phone rows carry no endpoint, target or token", () => {
    const m: RemoteMachine = { id: "m", name: "Box", endpoint: "http://127.0.0.1:1", environmentId: "e", ssh: { target: "me@secret-host", remotePort: 3774 } };
    const row = phoneMachineRow(m, "online", stats({ idleMs: 3 * 3_600_000 }), 2);
    expect(Object.keys(row).sort()).toEqual(["colour", "cpuPercent", "id", "idle", "memoryPercent", "name", "sessions", "status"]);
    expect(JSON.stringify(row)).not.toMatch(/secret-host|127\.0\.0\.1|token/);
    expect(row).toMatchObject({ memoryPercent: 50, idle: "Idle for 3 h", cpuPercent: 12.5 });
  });
});

describe("bootstrap progress", () => {
  const rows: RecipeRow[] = [
    { id: "git", title: "git", needsSudo: true, default: true, runAs: "owner", requiresAnteLinux: false, state: "missing" },
    { id: "node", title: "Node", needsSudo: false, default: true, runAs: "owner", requiresAnteLinux: false, state: "already-installed" },
    { id: "ante", title: "Ante", needsSudo: false, default: false, runAs: "agent", requiresAnteLinux: true, state: "requires-ante-linux" },
  ];
  it("summarises 'Setting up n of m' only while running", () => {
    expect(setupSummary(rows, [], false)).toBeNull();
    expect(setupSummary(rows, [{ id: "node", state: "already-installed" }], true)).toBe("Setting up 2 of 3");
    expect(setupSummary(rows, rows.map((r) => ({ id: r.id, state: "done" as const })), true)).toBe("Setting up 3 of 3");
  });
  it("labels every state, marks the Linux ante stub, and groups sudo items", () => {
    expect(recipeLabel(rows[2]).text).toBe("Requires ante for Linux");
    expect(recipeLabel(rows[1])).toEqual({ text: "Already installed", tone: "ok" });
    expect(recipeLabel(rows[0], { id: "git", state: "needs-sudo" }).tone).toBe("warn");
    expect(recipeLabel(rows[0], { id: "git", state: "blocked-unpinned" }).text).toMatch(/pinned/);
    expect(recipeLabel(rows[0], { id: "git", state: "failed", message: "boom" }).text).toBe("Failed: boom");
    const g = groupRecipes(rows);
    expect(g.admin.map((r) => r.id)).toEqual(["git"]);
    expect(g.user.map((r) => r.id)).toEqual(["node"]);
    expect(g.unavailable.map((r) => r.id)).toEqual(["ante"]);
  });
});

describe("preview links from a remote session", () => {
  it("rewrites a loopback link through the machine's mapping, port and all", () => {
    const f = [fwd("m1", 5173, 5173), fwd("m2", 5173, 41000)];
    expect(rewriteRemoteLoopbackLink("http://localhost:5173/app?x=1", "m1", f)).toEqual({ kind: "open", url: "http://localhost:5173/app?x=1" });
    // The same remote port on two machines maps to two local ports.
    expect(rewriteRemoteLoopbackLink("http://127.0.0.1:5173/", "m2", f)).toEqual({ kind: "open", url: "http://localhost:41000/" });
    expect(rewriteRemoteLoopbackLink("http://0.0.0.0:5173/", "m2", f)).toMatchObject({ kind: "open" });
  });
  it("opens a forward on its own .localhost host, not on the Mac's localhost", () => {
    const f = [{ machineId: "m1", remotePort: 5173, localPort: 5173, url: "http://m-1a2b3c4d.localhost:5173" }];
    expect(rewriteRemoteLoopbackLink("http://localhost:5173/app", "m1", f)).toEqual({ kind: "open", url: "http://m-1a2b3c4d.localhost:5173/app" });
  });

  it("never falls through to the Mac's own localhost when there is no mapping", () => {
    expect(rewriteRemoteLoopbackLink("http://localhost:3000/", "m1", [fwd("m1", 5173, 5173)])).toEqual({ kind: "needs-forward", remotePort: 3000 });
    expect(rewriteRemoteLoopbackLink("http://localhost:5173/", "m3", [fwd("m1", 5173, 5173)])).toEqual({ kind: "needs-forward", remotePort: 5173 });
    expect(rewriteRemoteLoopbackLink("http://localhost/", "m1", [])).toEqual({ kind: "needs-forward", remotePort: 80 });
    expect(rewriteRemoteLoopbackLink("http://[::1]:8080/", "m1", [])).toEqual({ kind: "needs-forward", remotePort: 8080 });
  });
  it("leaves external and malformed links alone", () => {
    for (const href of ["https://example.com/", "not a url", "file:///etc/passwd", "javascript:alert(1)"])
      expect(rewriteRemoteLoopbackLink(href, "m1", [])).toEqual({ kind: "not-loopback" });
  });
  it("auto-forwards only this project's session-started, unforwarded, non-privileged ports", () => {
    const ports = [port({}), port({ port: 3000, fromSession: false }), port({ port: 4000, projectId: "other" }), port({ port: 80 }), port({ port: 5000, projectId: undefined }), port({ port: 6000 })];
    expect(autoForwardCandidates(ports, "p", [fwd("m", 6000, 6000)], "m").map((p) => p.port)).toEqual([5173]);
    expect(autoForwardCandidates(ports, undefined, [], "m")).toEqual([]);
  });
  it("labels the preview with its machine", () => {
    expect(previewChip("Dev box", 5173)).toBe("Dev box · localhost:5173");
  });
});
