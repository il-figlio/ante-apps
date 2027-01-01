import { invoke } from "@tauri-apps/api/core";
import { invokeGit } from "../../../platform/tauri/gitSettings";
import { configureTurnSlots } from "../../../integrations/harness/core/turnSlots";
import {
  loadRunningAgentLimits,
  runningAgentTurnSlotLimits,
  saveRunningAgentLimits,
} from "../../settings/model/settings";
import { remoteRequest } from "./connections";
import type { HostProject, RemoteMachine } from "./protocol";
import { rememberRemoteProject } from "./remoteProjects";

/**
 * Sandboxes are machines the app creates on a provider (exe.dev first). Once created, a sandbox
 * becomes a remote machine through the normal SSH setup with `sshTarget`; from then on it is used like any
 * other machine. This module is the interface swarms build on (docs/ante/SANDBOXES.md).
 */
export type SandboxProvider = "exe";

export type Sandbox = {
  provider: SandboxProvider;
  name: string;
  /** Provider status, such as "running" or "stopped". */
  status: string;
  /** The SSH target to connect, for `remote_ssh_begin`. */
  sshTarget: string;
  httpsUrl?: string | null;
  region?: string | null;
  tags: string[];
  createdAt?: string | null;
  /** One-use setup receipt. Never present on inventory rows. */
  receipt?: string;
};

export type SandboxProviderStatus = {
  provider: SandboxProvider;
  /** "ssh" uses `ssh exe.dev` with the owner's keys; "token" a saved exe.dev API token. */
  auth: "ssh" | "token";
};

export type CreateSandbox = {
  /** Lowercase letters, digits and hyphens. The provider picks one when omitted. */
  name?: string;
  /** Extra tags, such as a swarm id. The app always adds its own `ante-desktop` tag. */
  tags?: string[];
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
};

export const sandboxStatus = () =>
  invoke<SandboxProviderStatus[]>("sandbox_status");

export const setExeToken = (token: string) =>
  invoke<SandboxProviderStatus[]>("sandbox_set_exe_token", { token });

export const createSandbox = (options: CreateSandbox = {}) =>
  invoke<Sandbox>("sandbox_create", { options });

export async function connectSandbox({ receipt }: Sandbox) {
  if (!receipt) throw new Error("Only new sandboxes can start setup here.");
  return invoke<string>("sandbox_connect", { receipt });
}

export type PushedProject = { cwd: string; commit: string };

/** Copies a local Git project, including unpushed commits, onto a connected machine under `~/projects`. */
const pushProject = (
  jobId: string,
  machineId: string,
  projectCwd: string,
  commit?: string,
) =>
  invokeGit<PushedProject>("sandbox_push_project", {
    jobId,
    machineId,
    projectCwd,
    commit: commit ?? null,
  });

export type ProvisionOptions = CreateSandbox & {
  count: number;
  /** The local project to put on every VM, at `commit` (default HEAD). */
  project: { cwd: string; commit?: string };
  signal?: AbortSignal;
};

export type ProvisionResult =
  | {
      ok: true;
      sandbox: Sandbox;
      machineId: string;
      /** The project's `remote://` key, already opened on the host and remembered like any remote project. */
      cwd: string;
      /** The checkout's path on the machine. */
      hostCwd: string;
      /** The host's id for the project, for `git.worktreeCreate` and session creation. */
      projectId: string;
      commit: string;
    }
  | { ok: false; error: string; sandbox?: Sandbox };

/** Running turns allowed on one sandbox machine. A 2 vCPU VM runs out of CPU near 16 real-model agents. */
export const SANDBOX_TURN_LIMIT = 16;

type SetupJob = {
  done: boolean;
  error?: string | null;
  prompt?: { message: string } | null;
  machine?: RemoteMachine | null;
};

const aborted = () => new Error("Cancelled");

/** Runs the SSH setup for one sandbox and resolves with its machine. exe hosts are pinned, so no prompt is expected. */
async function connectAndWait(sandbox: Sandbox, signal?: AbortSignal) {
  const jobId = await connectSandbox(sandbox);
  for (;;) {
    if (signal?.aborted) {
      await invoke("remote_ssh_cancel", { jobId }).catch(() => {});
      throw aborted();
    }
    const job = await invoke<SetupJob>("remote_ssh_poll", { jobId });
    if (job.done) {
      if (job.machine) return { jobId, machine: job.machine };
      throw new Error(job.error ?? "Setup failed");
    }
    if (job.prompt) {
      await invoke("remote_ssh_cancel", { jobId }).catch(() => {});
      throw new Error(`Setup needs an answer (${job.prompt.message}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Gives a sandbox machine its own running-turn limit, unless the owner already set one. */
function limitSandboxTurns(machineId: string) {
  const limits = loadRunningAgentLimits();
  if (limits.machines[machineId] !== undefined) return;
  const updated = {
    ...limits,
    machines: { ...limits.machines, [machineId]: SANDBOX_TURN_LIMIT },
  };
  saveRunningAgentLimits(updated);
  void configureTurnSlots(runningAgentTurnSlotLimits(updated)).catch(() => {});
}

/**
 * Creates `count` VMs, connects each as a machine, copies the project onto it and opens it there. One
 * result per VM, in order. Cleanup stays with the provider, including after cancellation.
 * VMs are created together, but set up one at a time (the app runs one SSH setup at a time).
 */
export async function provisionSandboxes({
  count,
  project,
  signal,
  ...create
}: ProvisionOptions): Promise<ProvisionResult[]> {
  if (signal?.aborted)
    return Array.from({ length: count }, () => ({
      ok: false,
      error: "Cancelled",
    }));
  const created = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      createSandbox({
        ...create,
        name: create.name ? `${create.name}-${index + 1}` : undefined,
      }).then(
        (sandbox) => ({ sandbox }),
        (reason: unknown) => ({ error: String(reason) }),
      ),
    ),
  );
  const results: ProvisionResult[] = [];
  for (const entry of created) {
    if (!("sandbox" in entry)) {
      results.push({ ok: false, error: entry.error });
      continue;
    }
    const { sandbox } = entry;
    try {
      if (signal?.aborted) throw aborted();
      const { jobId, machine } = await connectAndWait(sandbox, signal);
      if (signal?.aborted) throw aborted();
      limitSandboxTurns(machine.id);
      const pushed = await pushProject(
        jobId,
        machine.id,
        project.cwd,
        project.commit,
      );
      const opened = await remoteRequest<HostProject>(
        machine.id,
        "projects.open",
        { cwd: pushed.cwd },
      );
      // Remembering it is what lists the machine in a swarm's "Run on" choices.
      const remote = rememberRemoteProject(machine.environmentId, opened);
      results.push({
        ok: true,
        sandbox,
        machineId: machine.id,
        cwd: remote.key,
        hostCwd: remote.cwd,
        projectId: remote.projectId,
        commit: pushed.commit,
      });
    } catch (reason) {
      results.push({
        ok: false,
        sandbox,
        error: `${reason instanceof Error ? reason.message : String(reason)}. Delete ${sandbox.name} on exe.dev to stop billing.`,
      });
    }
  }
  return results;
}

/**
 * Memory pressure on a connected machine on the local scale (1 normal, 2 warn, 4 critical), from the
 * host's `machine.stats`. Null when the host cannot say.
 */
export async function machinePressure(
  machineId: string,
): Promise<number | null> {
  try {
    const stats = await remoteRequest<{
      memory?: { totalKb?: number; availableKb?: number };
    }>(machineId, "machine.stats");
    return pressureFromMemory(stats.memory);
  } catch {
    return null;
  }
}

/** Under 10 % available is critical (the host's own low-memory line), under 20 % is a warning. */
export function pressureFromMemory(memory?: {
  totalKb?: number;
  availableKb?: number;
}): number | null {
  const total = memory?.totalKb ?? 0;
  const available = memory?.availableKb;
  if (!(total > 0) || typeof available !== "number") return null;
  const free = available / total;
  return free < 0.1 ? 4 : free < 0.2 ? 2 : 1;
}
