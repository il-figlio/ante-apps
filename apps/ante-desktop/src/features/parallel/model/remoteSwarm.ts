/**
 * Swarm members on another machine. A member whose worktree is a `remote://`
 * path runs as a host-owned session on that machine: its worktree comes from
 * the host's `git.worktreeCreate`, its turn from `commands.dispatch`, and its
 * state from polling `sessions.sync`, mapped onto the same session info the
 * Parallel controller reads for local members.
 *
 * Every command id derives from the member (and, for a send, its attempt),
 * and the host answers a repeated command with its first receipt. So a lost
 * response is resolved by sending the same command again: a restart, a retry
 * of an uncertain send or a resume never creates a second session or sends
 * one attempt twice, while an intentional Retry sends a new attempt.
 *
 * A member is registered before the first request, so Stop always finds it.
 * A stop holds until no request for that member is in flight, any create or
 * send whose outcome was unknown has been answered by the host (the same id
 * again, so a late delivery is a no-op), and a poll that began after that
 * shows the session not running; only then is it reported as confirmed.
 *
 * A host that answers with a refusal took nothing: that member fails (or its
 * stop is confirmed) and the machine stays healthy. Only an unknown outcome
 * (a dropped or unreachable connection) backs the machine off.
 */
import type {
  CommandReceipt,
  HostCommand,
  HostSession,
  HostWorktree,
  RemoteProvider,
} from "../../connections/model/protocol";
import { parseRemotePath, remotePath, remoteProjectFor } from "../../connections/model/remoteProjects";
import { isRemoteProjectPath } from "../../projects/model/recents";
import type { ParallelSessionInfo, ParallelSubmitResult } from "./parallelController";
import { memberMachine, type ParallelGroup, type ParallelMember } from "./parallelGroup";

export type RemoteSwarmDeps = {
  request<T>(machineId: string, method: string, params: unknown): Promise<T>;
  load(machineId: string, hostSessionId: string, known?: HostSession): Promise<HostSession>;
  /** The live session info for a host snapshot (the bridge's `sessionInfoFrom`). */
  info(snapshot: HostSession): ParallelSessionInfo;
  /** Durably record that this attempt's task is about to be sent. */
  beforeSend?(sessionId: string, attempt: number): Promise<void> | void;
  now?(): number;
};

/** First wait after a machine stops answering; doubles per failure up to the max. */
export const REMOTE_BACKOFF_MS = 2_000;
export const REMOTE_BACKOFF_MAX_MS = 60_000;

type Entry = {
  machineId: string;
  /** The create command, replayed until its receipt arrives. */
  create: HostCommand;
  /** Known once the create command's receipt arrived. */
  hostId?: string;
  attempt: number;
  snapshot?: HostSession;
  /**
   * A send whose acceptance is unknown; resent with the same id until the
   * host answers, even after Stop (the host may still apply it late).
   */
  pendingSend?: HostCommand;
  /** The host refused this member's create or send. */
  rejected?: string;
  /** Task to send once a replayed create answers (it may have been sent before). */
  afterCreate?: string;
  /** That task is a Retry not yet sent: it waits like `nextSend`. */
  afterCreateWaits?: boolean;
  /** A Retry's send, held until the previous run is seen not running. */
  nextSend?: HostCommand;
  /** The last attempt Stop was pressed for: never sent after its save. */
  stoppedAttempt?: number;
  /**
   * Snapshots older than this revision belong to an earlier run and are not
   * shown; Infinity while a send has no receipt yet.
   */
  fromRevision?: number;
  /** The send whose receipt set `fromRevision`. */
  receiptFor?: string;
  /** Requests for this member whose outcome is not known yet. */
  inflight: number;
  /** Stop was asked and the host has not yet been seen settled and not running. */
  stopRequested?: boolean;
  /** The last poll of its machine failed: the snapshot is stale. */
  unreachable?: boolean;
};

export const isRemoteMember = (member: Pick<ParallelMember, "worktreePath">) =>
  isRemoteProjectPath(member.worktreePath);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The host's command engine answered and refused the command, so it took
 * nothing. A refused credential, route or a stopping host says nothing about
 * the session, and neither does a timeout, reset or unreachable machine: those
 * stay unknown.
 */
export const isHostRejection = (error: unknown) => {
  const text = message(error);
  return (
    text.startsWith("Host rejected request:") &&
    !/credential|revoked|origin or route|Host is stopping|Host request failed|identity/i.test(text)
  );
};

function projectFor(checkout: string | undefined) {
  const project = checkout ? remoteProjectFor(checkout) : undefined;
  if (!project)
    throw new Error("The project is not open on that machine. Open its folder there first.");
  return project;
}

const sendCommand = (sessionId: string, hostId: string, attempt: number, text: string): HostCommand => ({
  type: "send",
  commandId: `swarm:${sessionId}:send:${attempt}`,
  sessionId: hostId,
  text,
});

export class RemoteSwarm {
  /** Member session id → its host session and last snapshot. */
  private live = new Map<string, Entry>();
  /** Machine id → consecutive failed polls and when to try it again. */
  private backoff = new Map<string, { failures: number; nextAt: number }>();
  /** Members whose stop the host confirmed since the last `takeConfirmedStops`. */
  private confirmed: string[] = [];

  constructor(private readonly deps: RemoteSwarmDeps) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Cut a worktree on the machine behind a `remote://` checkout path. */
  async createWorktree(machineId: string, checkout: string, branch: string, base: string) {
    const parsed = parseRemotePath(checkout);
    if (!parsed) throw new Error("Not a path on another machine");
    const project = projectFor(checkout);
    const tree = await this.deps.request<HostWorktree>(machineId, "git.worktreeCreate", {
      projectId: project.projectId,
      cwd: parsed.hostPath,
      branch,
      base,
      existing: false,
    });
    return { path: remotePath(parsed.environmentId, tree.path), branch: tree.branch };
  }

  private createCommand(group: ParallelGroup, member: ParallelMember): HostCommand {
    const worktree = parseRemotePath(member.worktreePath);
    if (!worktree) throw new Error("This agent has no machine to run on");
    const project = projectFor(member.machineCwd ?? group.machineCwd);
    return {
      type: "create",
      commandId: `swarm:${member.sessionId}:create`,
      projectId: project.projectId,
      worktreeCwd: worktree.hostPath,
      harness: (member.harness ?? group.harness) as RemoteProvider,
      model: member.model ?? group.model,
      modelSettings: member.modelSettings ?? group.modelSettings,
      runtimeMode: group.runtimeMode,
    };
  }

  /** Dispatch one command for an entry, counting it in flight until it settles. */
  private async dispatch(entry: Entry, command: HostCommand): Promise<CommandReceipt> {
    entry.inflight += 1;
    try {
      return await this.deps.request<CommandReceipt>(entry.machineId, "commands.dispatch", command);
    } finally {
      entry.inflight -= 1;
    }
  }

  /**
   * Send a task. Until its receipt arrives, snapshots from before it are
   * hidden; after, only ones at or past the receipt's revision show.
   */
  private async dispatchSend(entry: Entry, send: HostCommand) {
    if (entry.receiptFor !== send.commandId) entry.fromRevision = Infinity;
    const receipt = await this.dispatch(entry, send);
    entry.receiptFor = send.commandId;
    entry.fromRevision = receipt.revision;
    if (entry.pendingSend === send) entry.pendingSend = undefined;
  }

  /** Stop was pressed for this attempt (since the last check). */
  private stoppedNow(entry: Entry, attempt: number) {
    return entry.stopRequested || entry.stoppedAttempt === attempt;
  }

  /**
   * Create the member's host session in its worktree and send it the task.
   * The member is registered before the first request, so Stop reaches it at
   * any point; a stop seen before the send means the send is never made.
   */
  async submit(group: ParallelGroup, member: ParallelMember, prompt: string): Promise<ParallelSubmitResult> {
    const result = await this.submitSteps(group, member, prompt);
    const entry = this.live.get(member.sessionId);
    if (!result.accepted && entry && !entry.hostId && !entry.stopRequested && entry.inflight === 0)
      this.live.delete(member.sessionId);
    return result;
  }

  private async submitSteps(group: ParallelGroup, member: ParallelMember, prompt: string): Promise<ParallelSubmitResult> {
    const machineId = memberMachine(group, member);
    if (!machineId) return { accepted: false, reason: "This agent has no machine to run on" };
    let command: HostCommand;
    try {
      command = this.createCommand(group, member);
    } catch (error) {
      return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
    }
    const attempt = member.attempt ?? 0;
    let entry = this.live.get(member.sessionId);
    if (!entry) {
      entry = { machineId, create: command, attempt, inflight: 0 };
      this.live.set(member.sessionId, entry);
    } else if (attempt > entry.attempt) {
      // An intentional Retry, after its own stop. The new task waits until
      // the host shows the previous run not running, or it would be refused.
      entry.attempt = attempt;
      entry.rejected = undefined;
      if (entry.hostId) {
        entry.stopRequested = true;
        entry.nextSend = sendCommand(member.sessionId, entry.hostId, attempt, prompt);
        entry.fromRevision = Infinity;
        return { accepted: true };
      }
      entry.stopRequested = false;
    }
    if (this.stoppedNow(entry, attempt)) return { accepted: false, reason: "Stopped before it started" };
    // The whole create → save → send sequence counts as in flight, so no
    // stop is confirmed while any step of it is pending.
    entry.inflight += 1;
    try {
      let created: CommandReceipt;
      try {
        created = await this.dispatch(entry, command);
      } catch (error) {
        // A stopped entry stays: the poller replays the create until the host
        // answers, so a late delivery is found and stopped.
        return { accepted: false, reason: message(error) };
      }
      entry.hostId = created.sessionId;
      if (this.stoppedNow(entry, attempt)) return { accepted: false, reason: "Stopped before it started" };
      const send = sendCommand(member.sessionId, created.sessionId, attempt, prompt);
      try {
        await this.deps.beforeSend?.(member.sessionId, attempt);
      } catch (error) {
        return { accepted: false, reason: message(error) };
      }
      if (this.stoppedNow(entry, attempt)) return { accepted: false, reason: "Stopped before it started" };
      entry.pendingSend = send;
      try {
        await this.dispatchSend(entry, send);
      } catch (error) {
      if (isHostRejection(error)) {
        if (entry.pendingSend === send) entry.pendingSend = undefined;
        return { accepted: false, reason: message(error) };
      }
        // Unknown whether the host took it: the poller resends the same command
        // (the host answers a repeat with its first receipt) until it is
        // acknowledged, and the start timeout fails a member that never runs.
      }
      return { accepted: true };
    } finally {
      entry.inflight -= 1;
    }
  }

  /**
   * Pick a member back up after a restart: the same create command returns
   * the original receipt, so this finds its session without making one. A
   * member that was starting resends its task with the same id; a member
   * whose stop was not yet confirmed is tracked until the host confirms it.
   */
  async resume(
    group: ParallelGroup,
    member: ParallelMember,
    options: { prompt?: string; stop?: boolean; retry?: boolean } = {},
  ) {
    const known = this.live.get(member.sessionId);
    if (known) {
      if (options.stop) known.stopRequested = true;
      return;
    }
    const machineId = memberMachine(group, member);
    if (!machineId || this.waiting(machineId)) return;
    let command: HostCommand;
    try {
      command = this.createCommand(group, member);
    } catch {
      return;
    }
    const attempt = member.attempt ?? 0;
    // The bridge passes the task for a stopped member only when the last run
    // of the app saved it as sent: only the host's receipt for that same send
    // settles whether a run exists, and a task never sent is never sent now.
    const entry: Entry = {
      machineId,
      create: command,
      attempt,
      inflight: 0,
      stopRequested: options.stop || (options.retry && options.prompt !== undefined),
      stoppedAttempt: options.stop ? attempt : undefined,
      fromRevision: options.retry ? Infinity : undefined,
      afterCreate: options.prompt,
      afterCreateWaits: options.retry,
    };
    this.live.set(member.sessionId, entry);
    try {
      this.created(member.sessionId, entry, (await this.dispatch(entry, command)).sessionId);
      this.succeeded(machineId);
    } catch (error) {
      if (isHostRejection(error)) {
        this.reject(member.sessionId, entry, message(error));
        return;
      }
      // A stopped member stays, keeping its task: the poller replays both.
      if (!entry.hostId && !entry.stopRequested) this.live.delete(member.sessionId);
      this.failed(machineId);
    }
  }

  private created(sessionId: string, entry: Entry, hostId: string) {
    entry.hostId = hostId;
    if (entry.afterCreate !== undefined) {
      const send = sendCommand(sessionId, hostId, entry.attempt, entry.afterCreate);
      if (entry.afterCreateWaits) entry.nextSend = send;
      else entry.pendingSend = send;
    }
    entry.afterCreate = undefined;
    entry.afterCreateWaits = undefined;
  }

  /** The host refused this member: nothing runs for it there. */
  private reject(sessionId: string, entry: Entry, reason: string) {
    entry.pendingSend = undefined;
    entry.nextSend = undefined;
    entry.rejected = reason;
    // With a session, an earlier run may still be going: a poll must show it
    // not running first. Without one (a refused create), nothing runs.
    if (entry.stopRequested && entry.inflight === 0 && !entry.hostId) {
      entry.stopRequested = false;
      this.confirmed.push(sessionId);
    }
  }

  /** Latest polled state; undefined until the first poll after a start. */
  sessionInfo(sessionId: string): ParallelSessionInfo | undefined {
    const entry = this.live.get(sessionId);
    if (entry?.rejected) return { busy: false, hasReply: false, failure: entry.rejected };
    const snapshot = entry?.snapshot;
    if (!entry || !snapshot) return undefined;
    // An earlier run's state, while a Retry waits or its send has no receipt.
    if (entry.nextSend || entry.afterCreateWaits || snapshot.revision < (entry.fromRevision ?? 0)) return undefined;
    const info = { ...this.deps.info(snapshot), busy: snapshot.status === "running" };
    // A stale snapshot must not keep the idle watchdog paused forever.
    return entry.unreachable ? { ...info, awaitingInput: false, pendingApproval: false } : info;
  }

  private waiting(machineId: string) {
    const state = this.backoff.get(machineId);
    return !!state && this.now() < state.nextAt;
  }

  private failed(machineId: string) {
    const failures = (this.backoff.get(machineId)?.failures ?? 0) + 1;
    const delay = Math.min(REMOTE_BACKOFF_MAX_MS, REMOTE_BACKOFF_MS * 2 ** (failures - 1));
    this.backoff.set(machineId, { failures, nextAt: this.now() + delay });
  }

  private succeeded(machineId: string) {
    this.backoff.delete(machineId);
  }

  /** Machines with a tracked member. */
  machines(): string[] {
    return [...new Set([...this.live.values()].map((entry) => entry.machineId))];
  }

  /**
   * Refresh one machine's members, unless it is backing off. Stops at the
   * first request whose outcome is unknown. True when any member changed.
   */
  async pollMachine(machineId: string): Promise<boolean> {
    if (this.waiting(machineId)) return false;
    const entries = [...this.live].filter(([, entry]) => entry.machineId === machineId);
    let changed = false;
    const unreachable = () => {
      this.failed(machineId);
      for (const [, entry] of entries) {
        if (!entry.unreachable && entry.snapshot) changed = true;
        entry.unreachable = true;
      }
      return changed;
    };
    for (const [sessionId, entry] of entries) {
      if (entry.rejected && !(entry.stopRequested && entry.hostId)) continue;
      if (!entry.hostId) {
        // Only a stopped member whose create outcome is unknown gets here:
        // replay it, and the task only if it may have been sent before.
        if (entry.inflight > 0 || !entry.stopRequested) continue;
        try {
          this.created(sessionId, entry, (await this.dispatch(entry, entry.create)).sessionId);
        } catch (error) {
          if (!isHostRejection(error)) return unreachable();
          this.reject(sessionId, entry, message(error));
          changed = true;
          continue;
        }
      }
      if (entry.pendingSend && !entry.rejected) {
        const send = entry.pendingSend;
        try {
          await this.dispatchSend(entry, send);
        } catch (error) {
          if (!isHostRejection(error)) return unreachable();
          this.reject(sessionId, entry, message(error));
          changed = true;
          continue;
        }
      }
      // A stop resolves only from a poll that began with nothing in flight.
      const settled = entry.inflight === 0 && !entry.pendingSend;
      let next: HostSession;
      try {
        next = await this.deps.load(machineId, entry.hostId!, entry.snapshot);
      } catch {
        return unreachable();
      }
      if (
        entry.unreachable ||
        next.revision !== entry.snapshot?.revision ||
        next.status !== entry.snapshot?.status
      )
        changed = true;
      entry.snapshot = next;
      entry.unreachable = false;
      if (!entry.stopRequested) continue;
      if (next.status === "running" && next.runId) await this.cancel(entry);
      else if (settled && entry.inflight === 0) {
        entry.stopRequested = false;
        const retry = entry.nextSend;
        entry.nextSend = undefined;
        // An idle host that launches a queued Retry ends only the old run's
        // internal stop; a Stop pressed for the retry needs a later idle poll.
        if (!retry || entry.rejected) this.confirmed.push(sessionId);
        // A Retry waiting on this stop goes now: saved as sent, then sent,
        // all counted in flight; a Stop during the save cancels it.
        if (retry && !entry.rejected) {
          const attempt = entry.attempt;
          entry.inflight += 1;
          try {
            try {
              await this.deps.beforeSend?.(sessionId, attempt);
            } catch {
              entry.nextSend = retry;
              entry.stopRequested = true;
              continue;
            }
            if (this.stoppedNow(entry, attempt)) {
              entry.stopRequested = true;
              continue;
            }
            entry.pendingSend = retry;
            try {
              await this.dispatchSend(entry, retry);
            } catch (error) {
              if (!isHostRejection(error)) return unreachable();
              this.reject(sessionId, entry, message(error));
              changed = true;
            }
          } finally {
            entry.inflight -= 1;
          }
        }
      }
    }
    this.succeeded(machineId);
    return changed;
  }

  /**
   * Refresh every tracked member, one machine at a time per machine but all
   * machines at once. `onChange` runs as each machine with news finishes, so
   * a slow or offline machine never delays the others. True when any changed.
   */
  async poll(onChange?: () => void): Promise<boolean> {
    let any = false;
    await Promise.all(
      this.machines().map(async (machineId) => {
        if (await this.pollMachine(machineId)) {
          any = true;
          onChange?.();
        }
      }),
    );
    return any;
  }

  /** Members whose stop the host confirmed since the last call. */
  takeConfirmedStops(): string[] {
    const out = this.confirmed;
    this.confirmed = [];
    return out;
  }

  /**
   * Stop tracking members that ended. A member with a stop not yet confirmed
   * or a request in flight stays tracked.
   */
  forget(sessionIds: Iterable<string>) {
    for (const id of sessionIds) {
      const entry = this.live.get(id);
      if (entry && !entry.stopRequested && entry.inflight === 0 && !entry.pendingSend)
        this.live.delete(id);
    }
  }

  tracked(): string[] {
    return [...this.live.keys()];
  }

  private async cancel(entry: Entry) {
    const runId = entry.snapshot?.runId;
    if (!runId || !entry.hostId) return;
    try {
      await this.dispatch(entry, {
        type: "cancel",
        commandId: `swarm:${entry.hostId}:cancel:${runId}`,
        sessionId: entry.hostId,
        runId,
      } satisfies HostCommand);
    } catch {
      /* kept requested; the next poll tries again */
    }
  }

  /**
   * Stop the member's run on its machine. A send not yet made is never made;
   * one already made is settled first, and the stop holds until the host is
   * seen not running after that.
   */
  async stop(sessionId: string) {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    entry.nextSend = undefined;
    entry.stoppedAttempt = entry.attempt;
    if (entry.rejected && !entry.hostId) {
      this.confirmed.push(sessionId);
      return;
    }
    entry.stopRequested = true;
    if (entry.snapshot?.status === "running") await this.cancel(entry);
  }
}
