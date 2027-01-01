// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  pressureFromMemory,
  provisionSandboxes,
  connectSandbox,
  type Sandbox,
} from "./sandboxes";
import { loadRunningAgentLimits } from "../../settings/model/settings";
import { remoteProjectFor } from "./remoteProjects";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./remoteGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remoteGate")>()),
  remoteMachinesBuilt: () => true,
}));

const vm = (name: string, extra: Partial<Sandbox> = {}): Sandbox => ({
  provider: "exe",
  name,
  status: "running",
  sshTarget: `${name}.exe.xyz`,
  tags: ["ante-desktop", "swarm-abc"],
  receipt: `created-${name}`,
  ...extra,
});

beforeEach(() => {
  localStorage.clear();
  vi.mocked(invoke).mockReset();
});

it("binds uploads to setup jobs and reports manual cleanup independently of other VMs", async () => {
  let made = 0;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const a = args as Record<string, unknown>;
    switch (command) {
      case "sandbox_create":
        return vm(`s${++made}`);
      case "sandbox_connect":
        return `job-${String(a.receipt).slice(8)}.exe.xyz`;
      case "remote_ssh_poll": {
        const target = String(a.jobId).slice(4);
        const machine = {
          id: `m-${target}`,
          name: target,
          environmentId: `env-${target.split(".")[0]}`,
          ssh: { target },
        };
        return { done: true, machine };
      }
      case "sandbox_push_project":
        if (a.machineId === "m-s2.exe.xyz") throw "disk full";
        return { cwd: "/home/exedev/projects/app", commit: "c".repeat(40) };
      case "remote_request":
        return { id: "p1", cwd: "/home/exedev/projects/app", name: "app" };
      case "turn_slots_configure":
        return {};
    }
    throw new Error(`Unexpected ${command}`);
  });
  const results = await provisionSandboxes({
    count: 3,
    tags: ["swarm-abc"],
    project: { cwd: "/Users/me/app" },
  });
  expect(results.map((r) => r.ok)).toEqual([true, false, true]);
  expect(results[0]).toMatchObject({
    machineId: "m-s1.exe.xyz",
    cwd: "remote://env-s1/home/exedev/projects/app",
    hostCwd: "/home/exedev/projects/app",
    projectId: "p1",
  });
  // Remembered like a project opened by hand, so the swarm can offer this machine.
  expect(
    remoteProjectFor("remote://env-s1/home/exedev/projects/app"),
  ).toMatchObject({
    environmentId: "env-s1",
    projectId: "p1",
  });
  expect(results[1]).toMatchObject({
    ok: false,
    error: expect.stringContaining("disk full. Delete s2 on exe.dev"),
  });
  expect(invoke).toHaveBeenCalledWith(
    "sandbox_push_project",
    expect.objectContaining({
      jobId: "job-s2.exe.xyz",
      machineId: "m-s2.exe.xyz",
    }),
  );
  expect(
    vi.mocked(invoke).mock.calls.map(([command]) => command),
  ).not.toContain("remote_disconnect");
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "m-s1.exe.xyz",
    method: "projects.open",
    params: { cwd: "/home/exedev/projects/app" },
  });
  expect(loadRunningAgentLimits().machines).toMatchObject({
    "m-s1.exe.xyz": 16,
    "m-s3.exe.xyz": 16,
  });
});

it("cancels only its setup job and identifies the billable VM", async () => {
  const controller = new AbortController();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "sandbox_create") return vm("s1");
    if (command === "sandbox_connect") return "job";
    if (command === "remote_ssh_poll") {
      controller.abort();
      return { done: false };
    }
    return undefined;
  });
  const results = await provisionSandboxes({
    count: 1,
    project: { cwd: "/Users/me/app" },
    signal: controller.signal,
  });
  expect(results).toEqual([
    {
      ok: false,
      sandbox: vm("s1"),
      error: "Cancelled. Delete s1 on exe.dev to stop billing.",
    },
  ]);
  expect(invoke).toHaveBeenCalledWith("remote_ssh_cancel", { jobId: "job" });
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual([
    "sandbox_create",
    "sandbox_connect",
    "remote_ssh_poll",
    "remote_ssh_cancel",
  ]);
});

it("never bootstraps a listed VM from its name and swarm tags", async () => {
  await expect(connectSandbox(vm("a", { receipt: undefined }))).rejects.toThrow(
    "Only new sandboxes",
  );
  expect(invoke).not.toHaveBeenCalled();
});

it("does not create billable VMs for an already cancelled run", async () => {
  const results = await provisionSandboxes({
    count: 2,
    project: { cwd: "/example" },
    signal: AbortSignal.abort(),
  });
  expect(results).toEqual(Array(2).fill({ ok: false, error: "Cancelled" }));
  expect(invoke).not.toHaveBeenCalled();
});

it("maps host memory onto the local pressure scale", () => {
  expect(pressureFromMemory({ totalKb: 1000, availableKb: 500 })).toBe(1);
  expect(pressureFromMemory({ totalKb: 1000, availableKb: 199 })).toBe(2);
  expect(pressureFromMemory({ totalKb: 1000, availableKb: 200 })).toBe(1);
  expect(pressureFromMemory({ totalKb: 1000, availableKb: 99 })).toBe(4);
  expect(pressureFromMemory({ totalKb: 0, availableKb: 0 })).toBeNull();
  expect(pressureFromMemory(undefined)).toBeNull();
});
