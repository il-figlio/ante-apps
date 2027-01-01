/**
 * Runs Parallel groups: creates worktrees and sessions, enforces the
 * concurrency cap, tracks member states, persists the group records and
 * performs Choose/Keep. All side effects go through an injected host so the
 * state machine stays testable with mocked calls.
 */
import {
  PARALLEL_CONCURRENCY,
  activeCount,
  boundedAnswer,
  cancelGroup,
  clampParallelCount,
  firstLine,
  isCouncil,
  isLive,
  isTerminal,
  keepMember,
  memberTarget,
  parallelBranchName,
  parseGroups,
  setMemberState,
  startable,
  clampSwarmCap,
  isSwarm,
  swarmPrompt,
  swarmStartable,
  memberMachine,
  SWARM_MAX,
  type ParallelDiffStat,
  type SwarmCheckResult,
  type ParallelGroup,
  type ParallelGroupKind,
  type ParallelMember,
  type ParallelMemberState,
  type ParallelTarget,
} from "./parallelGroup";
import {
  answeredMembers,
  councilMemberPrompt,
  councilMemberTitle,
  councilSynthesisTitle,
  councilNoteMarkdown,
  councilNoteTitle,
  councilSynthesisPrompt,
} from "./council";
import { rosterMemberLabel } from "./roster";
import type { ApprovalToolRequest, HarnessId, RuntimeMode, TurnIntent } from "../../sessions/model/session";
import type { TurnSlotWait } from "../../../integrations/harness/core/turnScheduler";

export type ParallelSessionInfo = {
  busy: boolean;
  /** At least one finished assistant message exists. */
  hasReply: boolean;
  lastAssistantText?: string;
  /** The turn ended with an error and no reply (set by the bridge). */
  failure?: string;
  /**
   * Changes whenever the harness produces anything (new or growing block, a
   * state change). The idle watchdog restarts its clock when this changes.
   */
  activityKey?: string;
  /** An approval or question is waiting on a human: never "silent". */
  awaitingInput?: boolean;
  /** A tool approval (not a question) is waiting: Approve / Deny apply. */
  pendingApproval?: boolean;
  /** The whole call that approval would allow, when the harness stated it. */
  pendingRequest?: ApprovalToolRequest;
  /**
   * The turn is recorded but waits for an app-wide running-turn slot: not
   * started, so no watchdog runs yet.
   */
  slotWait?: TurnSlotWait;
};

const STOPPED_WAITING = "Stopped before it started";

function sameWait(a: TurnSlotWait | undefined, b: TurnSlotWait | undefined) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * What `ParallelHost.submit` resolves to. `reason` is the user-facing sentence
 * for a rejection; `missing` marks a session that was no longer loaded and
 * could not be reloaded (the controller recreates a synthesizer once).
 */
export type ParallelSubmitResult = {
  accepted: boolean;
  reason?: string;
  missing?: boolean;
};

/** Plain booleans are accepted from simple hosts; normalize them. */
export function submitResult(value: boolean | ParallelSubmitResult): ParallelSubmitResult {
  return typeof value === "boolean" ? { accepted: value } : value;
}

const MEMBER_START_FALLBACK =
  "The run could not be started (its session could not be loaded or rejected the prompt)";
const SYNTHESIS_START_FALLBACK = "The synthesis could not be started";

/** A member that never reports busy within this window is failed. */
export const PARALLEL_START_TIMEOUT_MS = 120_000;
/** A working member with no harness events for this long "went silent". */
export const PARALLEL_IDLE_TIMEOUT_MS = 300_000;
/**
 * Hard cap on one member's (or the synthesizer's) turn, from the moment its
 * prompt is accepted. Unlike the idle window it also fires on a member that
 * keeps producing output forever. Configurable within the bounds below.
 */
export const PARALLEL_TURN_TIMEOUT_MS = 20 * 60_000;
export const PARALLEL_TURN_TIMEOUT_MIN_MS = 60_000;
export const PARALLEL_TURN_TIMEOUT_MAX_MS = 4 * 60 * 60_000;

export function clampTurnTimeout(ms: number): number {
  if (!Number.isFinite(ms)) return PARALLEL_TURN_TIMEOUT_MS;
  return Math.min(
    PARALLEL_TURN_TIMEOUT_MAX_MS,
    Math.max(PARALLEL_TURN_TIMEOUT_MIN_MS, Math.round(ms)),
  );
}

/** How often the watchdog looks while any member is working. */
export const PARALLEL_IDLE_CHECK_MS = 15_000;

export type ParallelHost = {
  createWorktree(
    cwd: string,
    branch: string,
    base: string,
  ): Promise<{ path: string; branch: string | null }>;
  /**
   * Create the session (persisted, hidden from the main list). `target` is the
   * member's harness/model/settings (G-10 roster); `worktree` is false for a
   * read-only council member or the synthesizer, which run in the project.
   */
  addSession(
    member: {
      sessionId: string;
      title: string;
      worktreePath: string;
      branch: string;
      target?: ParallelTarget;
      worktree?: boolean;
    },
    group: ParallelGroup,
  ): Promise<void>;
  /**
   * Council (G-11): save the synthesis and member answers as a project note
   * (`.ante/notes/council/<date>-<slug>.md`). Optional for hosts without notes.
   */
  saveCouncilNote?(
    group: ParallelGroup,
    note: { title: string; markdown: string },
  ): Promise<{ id: string; version?: number }>;
  /**
   * Submit the prompt as the member's first turn. Resolves `{ accepted,
   * reason? }`; a bare boolean is accepted as `{ accepted }`.
   */
  submit(
    sessionId: string,
    prompt: string,
  ):
    | boolean
    | ParallelSubmitResult
    | Promise<boolean | ParallelSubmitResult>;
  /** Answer the session's pending tool approval (council card). */
  respondApproval?(sessionId: string, decision: "allow" | "deny"): void;
  stop(sessionId: string): void | Promise<void>;
  archive(sessionIds: string[]): Promise<string[] | void>;
  /** Show a session in the normal list again (Keep). */
  reveal(sessionId: string): Promise<void>;
  diffStats(worktreePath: string): Promise<ParallelDiffStat>;
  /** Throws when the worktree has changes or cannot be removed safely. */
  removeCleanWorktree(cwd: string, path: string): Promise<void>;
  /** Sync for open sessions; may be async for sessions only in storage. */
  sessionInfo(
    sessionId: string,
  ): ParallelSessionInfo | undefined | Promise<ParallelSessionInfo | undefined>;
  /**
   * Swarm: macOS memory pressure (1 normal, 2 warn, 4 critical); null when
   * unknown. Absent on hosts without a reading.
   */
  memoryPressure?(machineId?: string): number | null | Promise<number | null>;
  /** Swarm: run the project's approved check in a finished member's worktree. */
  runSwarmCheck?(projectCwd: string, worktreePath: string): Promise<SwarmCheckResult>;
  /** Swarm: approve the project's check script at `hash` (the one the user reviewed). */
  approveSwarmCheck?(projectCwd: string, hash: string): Promise<void>;
  load(): Promise<unknown>;
  save(state: { version: 1; groups: ParallelGroup[] }): Promise<void>;
  newId(): string;
  now(): number;
};

export type ParallelStartInput = {
  prompt: string;
  projectCwd: string;
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
  count: number;
  /** Titles are "<prompt> ×N · 2" style; the caller may pass a short title. */
  title?: string;
  /** Per-instance roster (G-10). Its length is the instance count. */
  members?: ParallelTarget[];
  /** "council" (G-11) synthesizes the answers instead of offering Keep. */
  kind?: ParallelGroupKind;
  council?: { synthesizer: ParallelTarget; worktrees: boolean };
  /** "swarm": one member per item, admitted by cap, hold and memory pressure. */
  swarm?: { items: string[]; cap: number; check: boolean };
  /**
   * Swarm: run on another machine. `cwd` is the project's checkout there
   * (`remote://` path); worktrees are cut from it.
   */
  placement?: { machineId: string; cwd: string };
  /** Swarm "isolate each agent": one placement per item, in item order. */
  memberPlacements?: { machineId: string; cwd: string }[];
};

/** How often a swarm held by memory pressure looks again. */
export const SWARM_MEMORY_RECHECK_MS = 15_000;

type Listener = () => void;

/** The prompt a member receives: council members get the council framing. */
export function memberPrompt(group: ParallelGroup, member?: ParallelMember): string {
  if (isSwarm(group) && group.swarm)
    return swarmPrompt(group.swarm.template, member?.item ?? "");
  return isCouncil(group)
    ? councilMemberPrompt(group.prompt, !group.council?.worktrees)
    : group.prompt;
}

/** Patch a council group's synthesis record. */
export function withSynthesis(
  group: ParallelGroup,
  patch: Partial<NonNullable<NonNullable<ParallelGroup["council"]>["synthesis"]>>,
): ParallelGroup {
  const council = group.council;
  if (!council?.synthesis) return group;
  return {
    ...group,
    council: { ...council, synthesis: { ...council.synthesis, ...patch } },
  };
}

export class ParallelController {
  private host: ParallelHost | null = null;
  private groups: ParallelGroup[] = [];
  private listeners = new Set<Listener>();
  private saving: Promise<void> = Promise.resolve();
  private pumping = false;
  /** Groups whose sessions start() is still creating; pump() leaves them alone. */
  private creating = new Set<string>();
  /** Swarm members whose check is being run (each claimed once). */
  private checking = new Set<string>();
  private pumpAgain = false;
  private hydrated = false;
  private snapshot: readonly ParallelGroup[] = [];
  private startTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastActivity = new Map<string, { key: string; at: number }>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private idleMs = PARALLEL_IDLE_TIMEOUT_MS;
  private turnMs = PARALLEL_TURN_TIMEOUT_MS;
  /** When each member's / synthesizer's prompt was accepted (turn clock). */
  private turnStarted = new Map<string, number>();
  /** Retried members that have not reported busy yet; an old reply is not "done". */
  private retrying = new Set<string>();
  /** Council groups whose synthesis is being started (start it once). */
  private synthesisStarting = new Set<string>();
  /** Sessions between addSession and a settled first submit. */
  private holding = new Set<string>();

  /**
   * Sessions the app must keep in memory (I-1a): a blank session is not
   * persisted, so detaching it before its first turn commits loses it.
   * Members queued or running, a synthesis that has not ended, and any
   * session between addSession and its settled submit. Released when the
   * member/synthesis ends or the group is cancelled, kept or dismissed.
   */
  heldSessionIds = (): ReadonlySet<string> => {
    const held = new Set(this.holding);
    for (const group of this.groups) {
      if (group.status === "running")
        for (const member of group.members)
          if (member.state === "queued" || isLive(member.state))
            held.add(member.sessionId);
      const synthesis = group.council?.synthesis;
      if (group.status === "synthesizing" && synthesis && !isTerminal(synthesis.state))
        held.add(synthesis.sessionId);
    }
    return held;
  };

  /**
   * Submit through the host and normalize the result; never rejects. The
   * session stays held until the submit settles. Synchronous hosts stay
   * synchronous so callers resume on the same tick as before.
   */
  private submitTo(
    sessionId: string,
    prompt: string,
  ): ParallelSubmitResult | Promise<ParallelSubmitResult> {
    const host = this.host;
    if (!host) return { accepted: false, reason: "Parallel runs are not ready yet" };
    const failed = (caught: unknown): ParallelSubmitResult => ({
      accepted: false,
      reason: caught instanceof Error ? caught.message : String(caught),
    });
    this.holding.add(sessionId);
    let raw: ReturnType<ParallelHost["submit"]>;
    try {
      raw = host.submit(sessionId, prompt);
    } catch (caught) {
      this.holding.delete(sessionId);
      return failed(caught);
    }
    if (typeof (raw as Promise<unknown>)?.then !== "function") {
      this.holding.delete(sessionId);
      return submitResult(raw as boolean | ParallelSubmitResult);
    }
    return (raw as Promise<boolean | ParallelSubmitResult>)
      .then(submitResult, failed)
      .finally(() => this.holding.delete(sessionId));
  }

  /**
   * Approve or deny a waiting tool approval from the council card. false when
   * the session is not a live member/synthesizer waiting on an approval, or
   * when the call to allow is no longer the one the card showed.
   */
  respondApproval(sessionId: string, decision: "allow" | "deny", shown?: ApprovalToolRequest): boolean {
    if (!this.canRespondApproval(sessionId)) return false;
    if (decision === "allow" && (!shown || this.pendingRequest(sessionId) !== shown)) return false;
    this.host!.respondApproval!(sessionId, decision);
    return true;
  }

  /** A live member/synthesizer waits on a tool approval the card can answer. */
  canRespondApproval(sessionId: string): boolean {
    const host = this.host;
    if (!host?.respondApproval || !this.awaiting.has(sessionId)) return false;
    const info = host.sessionInfo(sessionId);
    if (!info || typeof (info as Promise<unknown>).then === "function") return false;
    return !!(info as ParallelSessionInfo).pendingApproval;
  }

  /** The whole call a waiting member asks to run. */
  pendingRequest(sessionId: string): ApprovalToolRequest | undefined {
    if (!this.canRespondApproval(sessionId)) return undefined;
    return (this.host!.sessionInfo(sessionId) as ParallelSessionInfo).pendingRequest;
  }

  /** Override the per-turn timeout (default 20 minutes; clamped 1 min - 4 h). */
  setTurnTimeout(ms: number) {
    this.turnMs = clampTurnTimeout(ms);
  }

  /** Override the idle window (default 5 minutes). */
  setIdleTimeout(ms: number) {
    this.idleMs = ms;
  }

  bind(host: ParallelHost | null) {
    this.host = host;
  }

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly ParallelGroup[] => this.snapshot;

  /** Live council/parallel sessions blocked on an approval or question. */
  private awaiting: ReadonlySet<string> = new Set();

  getAwaiting = (): ReadonlySet<string> => this.awaiting;

  /** Recompute which live sessions wait on a human; notify only on change. */
  private syncAwaiting() {
    const host = this.host;
    if (!host) return;
    const next = new Set<string>();
    const check = (sessionId: string) => {
      const info = host.sessionInfo(sessionId);
      if (!info || typeof (info as Promise<unknown>).then === "function") return;
      if ((info as ParallelSessionInfo).awaitingInput) next.add(sessionId);
    };
    for (const group of this.groups) {
      if (group.status !== "running" && group.status !== "synthesizing") continue;
      for (const member of group.members)
        if (isLive(member.state)) check(member.sessionId);
      const synthesis = group.council?.synthesis;
      if (synthesis && !isTerminal(synthesis.state)) check(synthesis.sessionId);
    }
    const same =
      next.size === this.awaiting.size &&
      [...next].every((id) => this.awaiting.has(id));
    if (same) return;
    this.awaiting = next;
    for (const listener of this.listeners) listener();
  }

  list(): readonly ParallelGroup[] {
    return this.groups;
  }

  get(id: string) {
    return this.groups.find((group) => group.id === id);
  }

  /** Group that owns a session, if any (members hidden from the main list). */
  forSession(sessionId: string) {
    return groupOf(this.groups, sessionId);
  }

  /** Whether the saved groups were read. Only the main window does that, some time after it opened. */
  knowsSavedGroups(): boolean {
    return this.savedGroupsRead;
  }

  /**
   * True for a council session that must not write: members of a read-only
   * council and every synthesizer. They run in the harness's plan/read-only
   * mode (writes are denied, not queued for approval).
   */
  isReadOnlySession(sessionId: string): boolean {
    return readsOnly(this.groups, sessionId);
  }

  /** Returns this write, which rejects if it fails; the queue goes on either way. */
  private commit(next: ParallelGroup[]): Promise<void> {
    this.groups = next;
    this.snapshot = next.slice();
    for (const listener of this.listeners) listener();
    const host = this.host;
    if (!host) return Promise.resolve();
    const state = { version: 1 as const, groups: next.filter((g) => g.status !== "dismissed") };
    const write = this.saving.then(() => {
      if (this.unread) throw new Error("The saved groups could not be read, so nothing is saved over them");
      return host.save(state);
    });
    this.saving = write.catch((error) => console.error("Parallel groups were not saved", error));
    return write;
  }

  private replace(group: ParallelGroup) {
    if (this.groups.find((entry) => entry.id === group.id) === group) return;
    this.commit(this.groups.map((entry) => (entry.id === group.id ? group : entry)));
  }

  private savedGroupsRead = false;
  /** Reading them failed. What is there stays until the app starts again. */
  private unread = false;

  /** Persist-and-resume after a restart. Interrupted runs are marked failed. */
  async hydrate() {
    const host = this.host;
    if (!host || this.hydrated) return;
    this.hydrated = true;
    let loaded: ParallelGroup[] = [];
    let read = false;
    try {
      loaded = parseGroups(await host.load());
      read = true;
    } catch (error) {
      this.unread = true;
      console.error("Parallel groups could not be loaded", error);
    }
    const next: ParallelGroup[] = [];
    const restartedStarts: [string, string][] = [];
    for (const group of loaded) {
      if (group.status === "dismissed") continue;
      let current = group;
      for (const member of group.members) {
        if (member.check?.state === "running")
          current = setMemberState(current, member.sessionId, {
            check: { state: "skipped", output: "Interrupted by restart" },
          });
        if (!isLive(member.state)) continue;
        if (isSwarm(group) && memberMachine(group, member)) {
          // The run lives on its machine and the poller finds it again. A
          // member that was starting keeps its place in the cap (its send may
          // have landed); the poller resends it with the same id, which the
          // host never runs twice, and the start timeout fails it if it never runs.
          if (member.state === "starting") restartedStarts.push([group.id, member.sessionId]);
          continue;
        }
        let info: ParallelSessionInfo | undefined;
        try {
          info = await host.sessionInfo(member.sessionId);
        } catch {
          info = undefined;
        }
        current = setMemberState(current, member.sessionId, {
          state: info?.hasReply ? "done" : "failed",
          error: info?.hasReply ? undefined : "Interrupted by restart",
          summary: firstLine(info?.lastAssistantText) || undefined,
          ...(isCouncil(current) && info?.hasReply
            ? { answer: boundedAnswer(info.lastAssistantText) }
            : {}),
        });
      }
      const synthesis = current.council?.synthesis;
      if (current.status === "synthesizing" && synthesis && !isTerminal(synthesis.state)) {
        let info: ParallelSessionInfo | undefined;
        try {
          info = await host.sessionInfo(synthesis.sessionId);
        } catch {
          info = undefined;
        }
        current = withSynthesis(current, {
          state: info?.hasReply ? "done" : "failed",
          answer: info?.hasReply ? boundedAnswer(info.lastAssistantText) : undefined,
          error: info?.hasReply ? undefined : "Interrupted by restart",
        });
      }
      next.push(current);
    }
    this.commit([...next, ...this.groups.filter((g) => !next.some((n) => n.id === g.id))]);
    this.savedGroupsRead = read;
    for (const group of next) {
      if (group.status === "synthesizing") void this.advanceCouncil(group.id);
    }
    for (const [groupId, sessionId] of restartedStarts) this.armStartTimeout(groupId, sessionId);
    void this.pump();
  }

  /** A remote swarm member's stop is pending until its host confirms it. */
  private stopPatch(group: ParallelGroup, sessionId: string) {
    const member = group.members.find((m) => m.sessionId === sessionId);
    return isSwarm(group) && member && memberMachine(group, member) ? { stopPending: true } : {};
  }

  /** Save that a remote member's attempt is being sent, before it goes out. */
  async markSent(sessionId: string, attempt: number) {
    const group = this.forSession(sessionId);
    if (!group) return;
    const members = group.members.map((m) => (m.sessionId === sessionId ? { ...m, sentAttempt: attempt } : m));
    const next = { ...group, members };
    // Rejects when this write fails, so the send is not made unrecorded.
    await this.commit(this.groups.map((entry) => (entry.id === group.id ? next : entry)));
  }

  /** The hosts confirmed these members are not running: free their places. */
  resolveStops(sessionIds: string[]) {
    let freed = false;
    for (const sessionId of sessionIds) {
      const group = this.forSession(sessionId);
      if (!group?.members.some((m) => m.sessionId === sessionId && m.stopPending)) continue;
      const members = group.members.map((m) =>
        m.sessionId === sessionId ? { ...m, stopPending: undefined } : m,
      );
      this.replace({ ...group, members });
      freed = true;
    }
    if (freed) void this.pump();
  }

  /**
   * Create N worktrees and N sessions, then start the first
   * PARALLEL_CONCURRENCY members. Resolves with the group once it exists;
   * members start asynchronously.
   */
  async start(input: ParallelStartInput): Promise<ParallelGroup> {
    const host = this.host;
    if (!host) throw new Error("Parallel runs are not ready yet");
    const roster = input.members?.length ? input.members : undefined;
    const kind: ParallelGroupKind = input.kind ?? "parallel";
    const items =
      kind === "swarm" ? (input.swarm?.items ?? []).slice(0, SWARM_MAX) : [];
    if (kind === "swarm" && !items.length) throw new Error("A swarm needs at least one item");
    const count =
      kind === "swarm" ? items.length : clampParallelCount(roster ? roster.length : input.count);
    const council = kind === "council";
    // A council is read-only in the project checkout unless asked otherwise.
    const worktrees = !council || !!input.council?.worktrees;
    const id = host.newId();
    const members: ParallelMember[] = [];
    try {
      for (let n = 1; n <= count; n += 1) {
        const target = kind === "swarm" ? undefined : roster?.[n - 1];
        const item = kind === "swarm" ? { item: items[n - 1] } : {};
        const perMember = target
          ? {
              harness: target.harness,
              model: target.model,
              modelSettings: { ...target.modelSettings },
            }
          : {};
        if (!worktrees) {
          members.push({
            n,
            sessionId: host.newId(),
            worktreePath: input.projectCwd,
            branch: "",
            state: "queued",
            ...perMember,
            ...item,
          });
          continue;
        }
        const branch = parallelBranchName(id, n);
        const own = kind === "swarm" ? input.memberPlacements?.[n - 1] : undefined;
        const root = own?.cwd ?? (kind === "swarm" ? input.placement?.cwd : undefined) ?? input.projectCwd;
        const tree = await host.createWorktree(root, branch, "HEAD");
        members.push({
          n,
          sessionId: host.newId(),
          worktreePath: tree.path,
          branch: tree.branch ?? branch,
          state: "queued",
          ...perMember,
          ...item,
          ...(own ? { machineId: own.machineId, machineCwd: own.cwd } : {}),
        });
      }
    } catch (error) {
      // Branches already made are kept (never deleted); worktrees stay so no
      // work is lost, and the error tells the user how far it got.
      const made = members.length;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}${
          made ? ` (${made} of ${count} worktrees were created and left in place)` : ""
        }`,
      );
    }
    const group: ParallelGroup = {
      version: 1,
      id,
      prompt: input.prompt,
      projectCwd: input.projectCwd,
      harness: input.harness,
      model: input.model,
      modelSettings: input.modelSettings,
      runtimeMode: input.runtimeMode,
      createdAt: host.now(),
      status: "running",
      members,
      ...(council
        ? {
            kind,
            council: {
              synthesizer: input.council?.synthesizer ?? {
                harness: input.harness,
                model: input.model,
                modelSettings: input.modelSettings,
              },
              worktrees,
            },
          }
        : {}),
      ...(kind === "swarm"
        ? {
            kind,
            ...(input.placement
              ? { machineId: input.placement.machineId, machineCwd: input.placement.cwd }
              : {}),
            swarm: {
              template: input.prompt,
              cap: clampSwarmCap(input.swarm?.cap),
              held: false,
              check: !!input.swarm?.check,
            },
          }
        : {}),
    };
    // Record the group before creating sessions so a failure midway cannot
    // leave hidden sessions and worktrees without a group that owns them.
    // pump() skips the group until every session exists.
    this.creating.add(id);
    this.commit([group, ...this.groups]);
    const created: string[] = [];
    try {
      for (const member of members) {
        this.holding.add(member.sessionId);
        await host.addSession(
          {
            sessionId: member.sessionId,
            title: council
              ? councilMemberTitle(
                  input.title ?? input.prompt,
                  member.n,
                  rosterMemberLabel(memberTarget(group, member)),
                )
              : member.item !== undefined
                ? `Swarm · ${firstLine(member.item, 48)}`
                : `${input.title ?? firstLine(input.prompt, 48)} · ${member.n}`,
            worktreePath: member.worktreePath,
            branch: member.branch,
            target: memberTarget(group, member),
            worktree: worktrees,
          },
          group,
        );
        created.push(member.sessionId);
      }
    } catch (error) {
      this.creating.delete(id);
      for (const member of members) this.holding.delete(member.sessionId);
      for (const sessionId of created) {
        try {
          await host.reveal(sessionId);
        } catch {
          /* best effort */
        }
      }
      let failed = this.get(id) ?? group;
      for (const member of failed.members) {
        failed = setMemberState(failed, member.sessionId, {
          state: "failed",
          error: "The run was not started",
        });
      }
      this.replace({ ...failed, status: "cancelled" });
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} (${created.length} of ${count} sessions were created and shown in the list; worktrees were left in place)`,
      );
    }
    this.creating.delete(id);
    // Queued/live member states hold them from here on.
    for (const member of members) this.holding.delete(member.sessionId);
    await this.pump();
    return this.get(id) ?? group;
  }

  /** Start queued members while slots are free. */
  async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    const host = this.host;
    if (!host) return;
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        for (const initial of this.groups) {
          const group = this.get(initial.id);
          if (!group || this.creating.has(group.id)) continue;
          if (isSwarm(group)) {
            await this.pumpSwarm(group.id);
            continue;
          }
          for (const member of startable(group, PARALLEL_CONCURRENCY)) {
            const current = this.get(group.id);
            if (!current || current.status !== "running") break;
            if (activeCount(current) >= PARALLEL_CONCURRENCY) break;
            this.replace(
              setMemberState(current, member.sessionId, { state: "starting" }),
            );
            const result = await this.submitTo(member.sessionId, memberPrompt(group, member));
            if (result.accepted) {
              this.turnStarted.set(member.sessionId, host.now());
              this.armStartTimeout(group.id, member.sessionId);
            }
            if (!result.accepted) {
              const latest = this.get(group.id);
              if (latest)
                this.replace(
                  setMemberState(latest, member.sessionId, {
                    state: "failed",
                    error: result.reason || MEMBER_START_FALLBACK,
                  }),
                );
              this.pumpAgain = true;
            }
          }
        }
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  /** Start a swarm's queued members while its cap, hold and memory allow. */
  private async pumpSwarm(groupId: string) {
    const host = this.host;
    if (!host) return;
    const before = this.get(groupId);
    if (!before?.swarm) return;
    // One reading per machine a queued member would start on.
    const pressures = new Map<string | undefined, number | null>();
    for (const member of before.members) {
      if (member.state !== "queued") continue;
      const machine = memberMachine(before, member);
      if (pressures.has(machine)) continue;
      let reading: number | null = null;
      try {
        reading = (await host.memoryPressure?.(machine)) ?? null;
      } catch {
        reading = null;
      }
      pressures.set(machine, reading);
    }
    const group = this.get(groupId);
    if (!group?.swarm) return;
    const { start, hold } = swarmStartable(group, (machine) => pressures.get(machine));
    if (group.swarm.hold !== hold)
      this.replace({ ...group, swarm: { ...group.swarm, hold } });
    if (hold === "memory") this.armMemoryRecheck();
    // One member per pass: a submit awaits, and Hold, the cap or memory may
    // change meanwhile, so the next member is admitted on a fresh reading.
    const member = start[0];
    if (!member) return;
    this.pumpAgain = true;
    this.replace(setMemberState(group, member.sessionId, { state: "starting" }));
    const result = await this.submitTo(member.sessionId, memberPrompt(group, member));
    if (result.accepted) {
      this.turnStarted.set(member.sessionId, host.now());
      this.armStartTimeout(groupId, member.sessionId);
      return;
    }
    const latest = this.get(groupId);
    // A Stop or Cancel during the submit already settled this member.
    const now = latest?.members.find((m) => m.sessionId === member.sessionId);
    if (latest && now?.state === "starting")
      this.replace(
        setMemberState(latest, member.sessionId, {
          state: "failed",
          error: result.reason || MEMBER_START_FALLBACK,
        }),
      );
  }

  private memoryRecheck: ReturnType<typeof setTimeout> | null = null;

  /** Memory pressure has no event: look again later while a swarm waits on it. */
  private armMemoryRecheck() {
    if (this.memoryRecheck) return;
    this.memoryRecheck = setTimeout(() => {
      this.memoryRecheck = null;
      void this.pump();
    }, SWARM_MEMORY_RECHECK_MS);
    (this.memoryRecheck as { unref?: () => void }).unref?.();
  }

  /** Swarm: change how many members run at once; running members keep going. */
  setSwarmCap(groupId: string, cap: number) {
    const group = this.get(groupId);
    if (!group?.swarm) return;
    this.replace({ ...group, swarm: { ...group.swarm, cap: clampSwarmCap(cap) } });
    void this.pump();
  }

  /** Swarm: hold starts no new member; releasing it starts queued ones. */
  setSwarmHeld(groupId: string, held: boolean) {
    const group = this.get(groupId);
    if (!group?.swarm || group.swarm.held === held) return;
    this.replace({ ...group, swarm: { ...group.swarm, held } });
    void this.pump();
  }

  /**
   * Swarm: the user reviewed the check script shown for `hash`. Approve it,
   * then run the check for every member that was waiting on that approval.
   */
  async approveSwarmCheck(groupId: string, hash: string) {
    const host = this.host;
    const group = this.get(groupId);
    if (!host?.approveSwarmCheck || !group?.swarm) return;
    let refused: unknown;
    try {
      await host.approveSwarmCheck(group.projectCwd, hash);
    } catch (error) {
      // Usually the script changed after review: running the waiting checks
      // again brings back the current script for a fresh review.
      refused = error;
    }
    // Claim what is still waiting now (another approval may have taken some).
    const latest = this.get(groupId);
    if (!latest) return;
    const waiting = latest.members.filter(
      (m) => m.check?.state === "needs-approval" && !this.checking.has(m.sessionId),
    );
    let next = latest;
    for (const member of waiting) next = setMemberState(next, member.sessionId, { check: undefined });
    this.replace(next);
    await Promise.all(waiting.map((m) => this.checkSwarmMember(groupId, m.sessionId)));
    if (refused) console.error("The swarm check was not approved", refused);
  }

  /** Swarm: run a member's check again (after a restart interrupted it, or it was skipped). */
  async rerunSwarmCheck(groupId: string, sessionId: string) {
    const group = this.get(groupId);
    const member = group?.members.find((m) => m.sessionId === sessionId);
    if (!group || member?.state !== "done" || this.checking.has(sessionId)) return;
    this.replace(setMemberState(group, sessionId, { check: undefined }));
    await this.checkSwarmMember(groupId, sessionId);
  }

  /** Swarm: run the project check for a member that just finished. */
  private async checkSwarmMember(groupId: string, sessionId: string) {
    const host = this.host;
    const group = this.get(groupId);
    const member = group?.members.find((m) => m.sessionId === sessionId);
    if (!group?.swarm?.check || !member || member.check || this.checking.has(sessionId)) return;
    if (memberMachine(group, member)) {
      this.replace(
        setMemberState(group, sessionId, {
          check: { state: "skipped", output: "Checks run only on this computer for now" },
        }),
      );
      return;
    }
    if (!host?.runSwarmCheck) {
      this.replace(
        setMemberState(group, sessionId, {
          check: { state: "skipped", output: "Checks are not available here" },
        }),
      );
      return;
    }
    this.checking.add(sessionId);
    this.replace(setMemberState(group, sessionId, { check: { state: "running" } }));
    let check: SwarmCheckResult;
    try {
      check = await host.runSwarmCheck(group.projectCwd, member.worktreePath);
    } catch (error) {
      check = {
        state: "skipped",
        output: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.checking.delete(sessionId);
    }
    const latest = this.get(groupId);
    if (latest) this.replace(setMemberState(latest, sessionId, { check }));
  }

  /** Feed live session state in; call whenever sessions change. */
  observe() {
    const host = this.host;
    if (!host) return;
    let freed = false;
    for (const initial of this.groups) {
      if (initial.status === "kept" || initial.status === "dismissed") continue;
      let group = this.get(initial.id)!;
      const checks: string[] = [];
      for (const member of initial.members) {
        if (!isLive(member.state)) continue;
        const info = host.sessionInfo(member.sessionId);
        if (!info || typeof (info as Promise<unknown>).then === "function")
          continue;
        const live = info as ParallelSessionInfo;
        const moved = this.noteActivity(member.sessionId, live.activityKey);
        if (live.busy && live.slotWait) {
          // The group started it; the app-wide limit has not yet. It keeps
          // its place in the group's cap, and its clocks wait with it.
          if (member.state !== "waiting" || !sameWait(member.slotWait, live.slotWait))
            group = setMemberState(group, member.sessionId, {
              state: "waiting",
              slotWait: live.slotWait,
              error: undefined,
            });
          this.holdClocks(member.sessionId);
          this.retrying.delete(member.sessionId);
          continue;
        }
        if (live.busy && member.state === "waiting") {
          // Granted: the turn starts now, and so do its clocks.
          this.startClocks(member.sessionId, live.activityKey);
          group = setMemberState(group, member.sessionId, {
            state: "working",
            slotWait: undefined,
          });
          continue;
        }
        if (live.busy) {
          if (member.state === "silent") {
            // Back from silence only on new events, not on a stale busy flag.
            if (!moved) continue;
            group = setMemberState(group, member.sessionId, {
              state: "working",
              error: undefined,
            });
          } else if (member.state !== "working") {
            group = setMemberState(group, member.sessionId, { state: "working" });
          }
          this.clearStartTimeout(member.sessionId);
          this.retrying.delete(member.sessionId);
          continue;
        }
        if (this.retrying.has(member.sessionId) && member.state === "starting") continue;
        if (member.state === "waiting" && !live.failure) {
          // Its turn ended while still waiting for a slot: it never ran.
          group = setMemberState(group, member.sessionId, {
            state: "failed",
            slotWait: undefined,
            error: STOPPED_WAITING,
          });
          freed = true;
          continue;
        }
        // Not busy: finished only after it started (saw busy) or replied.
        if (!live.hasReply && live.failure) {
          group = setMemberState(group, member.sessionId, {
            state: "failed",
            error: live.failure,
          });
          this.clearStartTimeout(member.sessionId);
          freed = true;
          continue;
        }
        if (member.state === "working" || member.state === "silent" || live.hasReply) {
          if (isSwarm(group)) checks.push(member.sessionId);
          group = setMemberState(group, member.sessionId, {
            state: "done",
            summary: firstLine(live.lastAssistantText) || undefined,
            ...(isCouncil(group)
              ? { answer: boundedAnswer(live.lastAssistantText) }
              : {}),
          });
          this.clearStartTimeout(member.sessionId);
          freed = true;
        }
      }
      this.replace(group);
      for (const sessionId of checks) void this.checkSwarmMember(group.id, sessionId);
      const settled = this.get(group.id)!;
      if (settled.status === "choosing") void this.collectDiffs(settled.id);
      if (settled.status === "synthesizing") this.observeSynthesis(settled.id);
    }
    if (freed) void this.pump();
    this.syncAwaiting();
    this.syncIdleTimer();
  }

  /** While a turn waits for a slot, neither its start, idle nor turn clock runs. */
  private holdClocks(sessionId: string) {
    this.clearStartTimeout(sessionId);
    this.turnStarted.delete(sessionId);
    this.lastActivity.delete(sessionId);
  }

  /** A waiting turn got its slot: its turn and idle clocks start now. */
  private startClocks(sessionId: string, activityKey: string | undefined) {
    const now = this.host?.now() ?? Date.now();
    this.turnStarted.set(sessionId, now);
    this.lastActivity.set(sessionId, { key: activityKey ?? "", at: now });
  }

  /** Records harness activity; true when it moved since the last look. */
  private noteActivity(sessionId: string, key: string | undefined): boolean {
    const now = this.host?.now() ?? Date.now();
    const previous = this.lastActivity.get(sessionId);
    const next = key ?? "";
    if (!previous) {
      this.lastActivity.set(sessionId, { key: next, at: now });
      return true;
    }
    if (previous.key === next) return false;
    this.lastActivity.set(sessionId, { key: next, at: now });
    return true;
  }

  private syncIdleTimer() {
    const anyWorking = this.groups.some(
      (group) =>
        (group.status === "running" &&
          group.members.some((member) => isLive(member.state))) ||
        (group.status === "synthesizing" &&
          group.council?.synthesis?.state === "working"),
    );
    if (anyWorking && !this.idleTimer) {
      this.idleTimer = setInterval(() => this.checkIdle(), PARALLEL_IDLE_CHECK_MS);
      (this.idleTimer as { unref?: () => void }).unref?.();
    } else if (!anyWorking && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Idle watchdog: a member that is "working" but whose harness has produced
   * no events for the idle window becomes "silent" (Retry / Stop in the UI).
   * Runs on a timer while members work; callable directly.
   */
  checkIdle() {
    const host = this.host;
    if (!host) return;
    const now = host.now();
    let went = false;
    for (const group of [...this.groups]) {
      if (group.status === "synthesizing") {
        this.checkSynthesisIdle(group.id, now);
        continue;
      }
      if (group.status !== "running") continue;
      let next = group;
      for (const member of group.members) {
        if (member.state !== "working" && member.state !== "silent") continue;
        const seen = this.lastActivity.get(member.sessionId);
        if (!seen) {
          // Never observed (e.g. restored): start the clocks now.
          this.lastActivity.set(member.sessionId, { key: "", at: now });
          if (!this.turnStarted.has(member.sessionId))
            this.turnStarted.set(member.sessionId, now);
          continue;
        }
        const live = host.sessionInfo(member.sessionId);
        if (
          live &&
          typeof (live as Promise<unknown>).then !== "function" &&
          (live as ParallelSessionInfo).awaitingInput
        ) {
          // Waiting on a human, not stalled: keep both clocks paused.
          this.pauseTurnClock(member.sessionId, now - seen.at);
          this.lastActivity.set(member.sessionId, { key: seen.key, at: now });
          continue;
        }
        if (this.turnExpired(member.sessionId, now)) {
          next = setMemberState(next, member.sessionId, {
            state: "failed",
            error: this.turnTimeoutMessage(),
            ...this.stopPatch(next, member.sessionId),
          });
          this.clearStartTimeout(member.sessionId);
          void Promise.resolve(host.stop(member.sessionId)).catch(() => {});
          went = true;
          continue;
        }
        if (member.state !== "working") continue;
        if (now - seen.at < this.idleMs) continue;
        const minutes = Math.max(1, Math.round(this.idleMs / 60_000));
        next = setMemberState(next, member.sessionId, {
          state: "silent",
          error: `No activity for ${minutes} minute${minutes === 1 ? "" : "s"}`,
        });
        went = true;
      }
      if (next !== group) this.replace(next);
    }
    if (went) void this.pump();
    this.syncIdleTimer();
  }

  private pauseTurnClock(sessionId: string, ms: number) {
    const started = this.turnStarted.get(sessionId);
    if (started !== undefined && ms > 0) this.turnStarted.set(sessionId, started + ms);
  }

  private turnExpired(sessionId: string, now: number): boolean {
    const started = this.turnStarted.get(sessionId);
    return started !== undefined && now - started >= this.turnMs;
  }

  private turnTimeoutMessage(): string {
    const minutes = Math.max(1, Math.round(this.turnMs / 60_000));
    return `Timed out after ${minutes} minute${minutes === 1 ? "" : "s"} without finishing`;
  }

  /** The synthesizer gets the same idle watchdog as members; stalled = failed. */
  private checkSynthesisIdle(groupId: string, now: number) {
    const host = this.host;
    const group = this.get(groupId);
    const synthesis = group?.council?.synthesis;
    if (!host || !group || synthesis?.state !== "working") return;
    const seen = this.lastActivity.get(synthesis.sessionId);
    if (!seen) {
      this.lastActivity.set(synthesis.sessionId, { key: "", at: now });
      return;
    }
    const live = host.sessionInfo(synthesis.sessionId);
    if (
      live &&
      typeof (live as Promise<unknown>).then !== "function" &&
      (live as ParallelSessionInfo).awaitingInput
    ) {
      this.pauseTurnClock(synthesis.sessionId, now - seen.at);
      this.lastActivity.set(synthesis.sessionId, { key: seen.key, at: now });
      return;
    }
    const timedOut = this.turnExpired(synthesis.sessionId, now);
    if (!timedOut && now - seen.at < this.idleMs) return;
    const minutes = Math.max(1, Math.round(this.idleMs / 60_000));
    this.replace(
      withSynthesis(group, {
        state: "failed",
        error: timedOut
          ? this.turnTimeoutMessage()
          : `No activity for ${minutes} minute${minutes === 1 ? "" : "s"}`,
      }),
    );
    this.clearStartTimeout(synthesis.sessionId);
    void Promise.resolve(host.stop(synthesis.sessionId)).catch(() => {});
    void this.finishCouncil(groupId);
  }

  /** Retry a silent member: stop the stalled turn, then send the prompt again. */
  async retryMember(groupId: string, sessionId: string): Promise<boolean> {
    const host = this.host;
    const group = this.get(groupId);
    const member = group?.members.find((m) => m.sessionId === sessionId);
    if (!host || !group || member?.state !== "silent") return false;
    try {
      await host.stop(sessionId);
    } catch (error) {
      console.error("Could not stop a silent parallel member", error);
    }
    const current = this.get(groupId);
    if (!current || current.status !== "running") return false;
    if (current.members.find((m) => m.sessionId === sessionId)?.state !== "silent")
      return false;
    this.lastActivity.set(sessionId, { key: "", at: host.now() });
    this.retrying.add(sessionId);
    this.replace(
      setMemberState(current, sessionId, {
        state: "starting",
        error: undefined,
        attempt: (member.attempt ?? 0) + 1,
      }),
    );
    const result = await this.submitTo(sessionId, memberPrompt(group, member));
    if (result.accepted) {
      this.turnStarted.set(sessionId, host.now());
      this.armStartTimeout(groupId, sessionId);
      return true;
    }
    this.retrying.delete(sessionId);
    const latest = this.get(groupId);
    if (latest)
      this.replace(
        setMemberState(latest, sessionId, {
          state: "failed",
          error: result.reason || "The retry could not be started",
        }),
      );
    void this.pump();
    return false;
  }

  /** Stop one member (used for a silent one); its worktree is left in place. */
  async stopMember(groupId: string, sessionId: string) {
    const host = this.host;
    const group = this.get(groupId);
    const member = group?.members.find((m) => m.sessionId === sessionId);
    if (!host || !group || !member || !isLive(member.state)) return;
    this.clearStartTimeout(sessionId);
    this.replace(
      setMemberState(group, sessionId, { state: "stopped", ...this.stopPatch(group, sessionId) }),
    );
    try {
      await host.stop(sessionId);
    } catch (error) {
      console.error("Could not stop a parallel member", error);
    }
    void this.pump();
  }

  private armStartTimeout(groupId: string, sessionId: string) {
    this.clearStartTimeout(sessionId);
    const timer = setTimeout(() => {
      this.startTimers.delete(sessionId);
      const group = this.get(groupId);
      const member = group?.members.find((m) => m.sessionId === sessionId);
      if (!group || member?.state !== "starting") return;
      this.replace(
        setMemberState(group, sessionId, {
          state: "failed",
          error: "No response within 2 minutes of starting",
          ...this.stopPatch(group, sessionId),
        }),
      );
      void Promise.resolve(this.host?.stop(sessionId)).catch(() => {});
      void this.pump();
    }, PARALLEL_START_TIMEOUT_MS);
    this.startTimers.set(sessionId, timer);
  }

  private clearStartTimeout(sessionId: string) {
    const timer = this.startTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.startTimers.delete(sessionId);
  }

  private async collectDiffs(groupId: string) {
    const host = this.host;
    const group = this.get(groupId);
    if (!host || !group) return;
    for (const member of group.members) {
      if (member.diff) continue;
      try {
        const diff = await host.diffStats(member.worktreePath);
        const latest = this.get(groupId);
        if (latest) this.replace(setMemberState(latest, member.sessionId, { diff }));
      } catch {
        // A missing worktree just shows no diff.
      }
    }
  }

  /** Refresh one member's diff, e.g. after the user reviews it. */
  async refreshDiff(groupId: string, sessionId: string) {
    const host = this.host;
    const member = this.get(groupId)?.members.find((m) => m.sessionId === sessionId);
    if (!host || !member) return;
    try {
      const diff = await host.diffStats(member.worktreePath);
      const latest = this.get(groupId);
      if (latest) this.replace(setMemberState(latest, sessionId, { diff }));
    } catch {
      /* ignore */
    }
  }

  /**
   * Council: once every member has settled, start the synthesizer exactly
   * once (or skip it when no member answered), then save the note.
   */
  async advanceCouncil(groupId: string): Promise<void> {
    const host = this.host;
    const group = this.get(groupId);
    const council = group?.council;
    if (!host || !group || !council || group.status !== "synthesizing") return;
    if (council.synthesis) {
      if (isTerminal(council.synthesis.state)) await this.finishCouncil(groupId);
      return;
    }
    if (council.skipped || this.synthesisStarting.has(groupId)) return;
    if (!answeredMembers(group).length) {
      this.replace({
        ...group,
        council: { ...council, skipped: "No member returned an answer" },
      });
      await this.finishCouncil(groupId);
      return;
    }
    this.synthesisStarting.add(groupId);
    let sessionId = host.newId();
    // Recorded before the session exists so a second call never starts another.
    this.replace({
      ...group,
      council: { ...council, synthesis: { sessionId, state: "starting" } },
    });
    let result: ParallelSubmitResult = { accepted: false };
    const created: string[] = [];
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) {
          // The session vanished before its first turn: recreate it once.
          const retired = sessionId;
          sessionId = host.newId();
          const latest = this.get(groupId);
          if (!latest?.council || latest.status !== "synthesizing") break;
          this.replace(
            withSynthesis(
              {
                ...latest,
                council: {
                  ...latest.council,
                  retiredSynthesisIds: [
                    ...(latest.council.retiredSynthesisIds ?? []),
                    retired,
                  ],
                },
              },
              { sessionId, state: "starting", error: undefined },
            ),
          );
        }
        const current = this.get(groupId) ?? group;
        this.holding.add(sessionId);
        try {
          await host.addSession(
            {
              sessionId,
              title: councilSynthesisTitle(group.prompt),
              worktreePath: group.projectCwd,
              branch: "",
              target: council.synthesizer,
              worktree: false,
            },
            current,
          );
          created.push(sessionId);
          // Cancelled while the session was being created: do not start the turn.
          if (this.get(groupId)?.status !== "synthesizing") break;
          result = await this.submitTo(sessionId, councilSynthesisPrompt(current));
        } catch (caught) {
          result = {
            accepted: false,
            reason: caught instanceof Error ? caught.message : String(caught),
          };
        } finally {
          this.holding.delete(sessionId);
        }
        if (result.accepted || !result.missing) break;
      }
    } finally {
      this.synthesisStarting.delete(groupId);
    }
    const latest = this.get(groupId);
    if (!latest || latest.status !== "synthesizing") {
      // Cancel ran while we were awaiting: the synthesizer must not keep running.
      for (const id of created) {
        try {
          await host.stop(id);
        } catch (stopError) {
          console.error("Could not stop the council synthesis", stopError);
        }
      }
      return;
    }
    if (result.accepted) {
      this.turnStarted.set(sessionId, host.now());
      this.armSynthesisTimeout(groupId, sessionId);
      return;
    }
    this.replace(
      withSynthesis(latest, {
        state: "failed",
        error: result.reason || SYNTHESIS_START_FALLBACK,
      }),
    );
    await this.finishCouncil(groupId);
  }

  /** A finished council whose synthesis failed or stopped can run it again. */
  canRetrySynthesis(groupId: string): boolean {
    const group = this.get(groupId);
    const synthesis = group?.council?.synthesis;
    return (
      !!group &&
      group.status === "synthesized" &&
      !!synthesis &&
      (synthesis.state === "failed" || synthesis.state === "stopped") &&
      answeredMembers(group).length > 0 &&
      !this.synthesisStarting.has(groupId)
    );
  }

  /**
   * "Retry synthesis" (I-1c): a new synthesizer session over the same member
   * answers. The failed session is kept (revealed on dismiss) and the saved
   * note is updated in place (its id stays on the group).
   */
  async retrySynthesis(groupId: string): Promise<boolean> {
    if (!this.host || !this.canRetrySynthesis(groupId)) return false;
    const group = this.get(groupId)!;
    const council = group.council!;
    const failed = council.synthesis!;
    this.replace({
      ...group,
      status: "synthesizing",
      council: {
        ...council,
        synthesis: undefined,
        skipped: undefined,
        retiredSynthesisIds: [...(council.retiredSynthesisIds ?? []), failed.sessionId],
      },
    });
    this.lastActivity.delete(failed.sessionId);
    await this.advanceCouncil(groupId);
    return true;
  }

  private observeSynthesis(groupId: string) {
    const host = this.host;
    const group = this.get(groupId);
    const synthesis = group?.council?.synthesis;
    if (!host || !group) return;
    if (!synthesis) {
      void this.advanceCouncil(groupId);
      return;
    }
    if (isTerminal(synthesis.state)) return;
    const info = host.sessionInfo(synthesis.sessionId);
    if (!info || typeof (info as Promise<unknown>).then === "function") return;
    const live = info as ParallelSessionInfo;
    this.noteActivity(synthesis.sessionId, live.activityKey);
    let state: ParallelMemberState | undefined;
    let patch: Parameters<typeof withSynthesis>[1] = {};
    if (live.busy && live.slotWait) {
      this.holdClocks(synthesis.sessionId);
      if (synthesis.state !== "waiting" || !sameWait(synthesis.slotWait, live.slotWait))
        patch = { state: "waiting", slotWait: live.slotWait };
    } else if (live.busy && synthesis.state === "waiting") {
      this.startClocks(synthesis.sessionId, live.activityKey);
      patch = { state: "working", slotWait: undefined };
    } else if (live.busy) {
      if (synthesis.state !== "working") {
        state = "working";
        patch = { state };
      }
      this.clearStartTimeout(synthesis.sessionId);
    } else if (!live.hasReply && live.failure) {
      patch = { state: "failed", error: live.failure, slotWait: undefined };
    } else if (synthesis.state === "waiting") {
      patch = { state: "failed", error: STOPPED_WAITING, slotWait: undefined };
    } else if (synthesis.state === "working" || live.hasReply) {
      patch = { state: "done", answer: boundedAnswer(live.lastAssistantText) };
    }
    if (!patch.state) return;
    this.replace(withSynthesis(group, patch));
    if (isTerminal(patch.state)) {
      this.clearStartTimeout(synthesis.sessionId);
      void this.finishCouncil(groupId);
    }
  }

  private armSynthesisTimeout(groupId: string, sessionId: string) {
    this.clearStartTimeout(sessionId);
    const timer = setTimeout(() => {
      this.startTimers.delete(sessionId);
      const group = this.get(groupId);
      if (group?.council?.synthesis?.state !== "starting") return;
      this.replace(
        withSynthesis(group, {
          state: "failed",
          error: "No response within 2 minutes of starting",
        }),
      );
      void Promise.resolve(this.host?.stop(sessionId)).catch(() => {});
      void this.finishCouncil(groupId);
    }, PARALLEL_START_TIMEOUT_MS);
    this.startTimers.set(sessionId, timer);
  }

  /** Mark the council finished and save its note (once). */
  private async finishCouncil(groupId: string) {
    const host = this.host;
    const group = this.get(groupId);
    if (!host || !group?.council || group.status !== "synthesizing") return;
    const title = councilNoteTitle(group);
    const done: ParallelGroup = {
      ...group,
      status: "synthesized",
      council: { ...group.council, noteTitle: title },
    };
    this.replace(done);
    if (!host.saveCouncilNote) return;
    try {
      const note = await host.saveCouncilNote(done, {
        title,
        markdown: councilNoteMarkdown(done),
      });
      const latest = this.get(groupId);
      if (latest?.council)
        this.replace({
          ...latest,
          council: { ...latest.council, noteId: note.id, noteVersion: note.version, noteError: undefined },
        });
    } catch (error) {
      const latest = this.get(groupId);
      if (latest?.council)
        this.replace({
          ...latest,
          council: {
            ...latest.council,
            noteError: error instanceof Error ? error.message : String(error),
          },
        });
    }
  }

  /** A cancelled council with at least one answer still saves its note, marked partial. */
  private async savePartialCouncilNote(groupId: string) {
    const host = this.host;
    const group = this.get(groupId);
    if (!host?.saveCouncilNote || !group?.council || group.status !== "cancelled")
      return;
    if (!answeredMembers(group).length) return;
    const title = councilNoteTitle(group);
    const marked: ParallelGroup = {
      ...group,
      council: { ...group.council, noteTitle: title },
    };
    this.replace(marked);
    try {
      const note = await host.saveCouncilNote(marked, {
        title,
        markdown: councilNoteMarkdown(marked),
      });
      const latest = this.get(groupId);
      if (latest?.council)
        this.replace({
          ...latest,
          council: { ...latest.council, noteId: note.id, noteVersion: note.version, noteError: undefined },
        });
    } catch (error) {
      const latest = this.get(groupId);
      if (latest?.council)
        this.replace({
          ...latest,
          council: {
            ...latest.council,
            noteError: error instanceof Error ? error.message : String(error),
          },
        });
    }
  }

  async cancel(groupId: string) {
    const group = this.get(groupId);
    const host = this.host;
    if (!group || !host) return;
    const synthesis = group.council?.synthesis;
    const cancelled = cancelGroup(group);
    const { toStop } = cancelled;
    let next = cancelled.group;
    for (const member of toStop) {
      const patch = this.stopPatch(next, member.sessionId);
      if ("stopPending" in patch)
        next = { ...next, members: next.members.map((m) => (m.sessionId === member.sessionId ? { ...m, ...patch } : m)) };
    }
    this.replace(next);
    if (next !== group && isCouncil(next)) void this.savePartialCouncilNote(next.id);
    if (
      group.status === "synthesizing" &&
      synthesis &&
      !isTerminal(synthesis.state)
    ) {
      this.clearStartTimeout(synthesis.sessionId);
      try {
        await host.stop(synthesis.sessionId);
      } catch (error) {
        console.error("Could not stop the council synthesis", error);
      }
    }
    await Promise.all(
      toStop.map(async (member) => {
        try {
          await host.stop(member.sessionId);
        } catch (error) {
          console.error("Could not stop a parallel member", error);
        }
      }),
    );
  }

  /**
   * Keep one member. Others are archived together. Worktrees of the
   * others are removed only when `removeWorktrees` is true and the worktree
   * is clean; branches are never deleted.
   */
  async keep(
    groupId: string,
    sessionId: string,
    options: { removeWorktrees?: boolean } = {},
  ): Promise<{ archived: string[]; removed: string[]; skipped: string[] }> {
    const host = this.host;
    const group = this.get(groupId);
    const result = { archived: [] as string[], removed: [] as string[], skipped: [] as string[] };
    if (!host || !group) return result;
    const { group: next, toArchive } = keepMember(group, sessionId);
    if (next === group) return result;
    this.replace(next);
    await host.reveal(sessionId);
    /** Not archived, because the person said No. Their worktrees stay. */
    let kept: string[] = [];
    if (toArchive.length) {
      kept = (await host.archive(toArchive)) ?? [];
      result.archived = toArchive.filter((id) => !kept.includes(id));
    }
    if (options.removeWorktrees) {
      for (const member of group.members) {
        if (member.sessionId === sessionId) continue;
        if (kept.includes(member.sessionId)) {
          result.skipped.push(member.worktreePath);
          continue;
        }
        try {
          await host.removeCleanWorktree(group.projectCwd, member.worktreePath);
          result.removed.push(member.worktreePath);
        } catch {
          result.skipped.push(member.worktreePath);
        }
      }
    }
    return result;
  }

  /**
   * Dismiss a finished group.
   * - Council: presentation only. The run is tucked away and every member,
   *   synthesis and retired synthesis stays hidden and nested under it; nothing
   *   is revealed, archived or cancelled, so no thread is duplicated or orphaned.
   * - Parallel: the group is forgotten and its sessions become ordinary
   *   threads (the worktree results are the point of that mode).
   */
  async dismiss(groupId: string) {
    const group = this.get(groupId);
    const host = this.host;
    if (!group || !host) return;
    if (group.status === "running" || group.status === "synthesizing") return;
    // A stop a machine has not confirmed lives only in this saved group.
    if (group.members.some((member) => member.stopPending)) return;
    if (isCouncil(group)) {
      this.replace({ ...group, dismissed: true });
      return;
    }
    for (const member of group.members) await host.reveal(member.sessionId);
    this.commit(this.groups.filter((entry) => entry.id !== groupId));
  }

  /** Bring a dismissed council run back into the sidebar. */
  restore(groupId: string) {
    const group = this.get(groupId);
    if (group?.dismissed) this.replace({ ...group, dismissed: false });
  }
}

const groupOf = (groups: readonly ParallelGroup[], sessionId: string) =>
  groups.find((group) => group.members.some((member) => member.sessionId === sessionId) || group.council?.synthesis?.sessionId === sessionId);

function readsOnly(groups: readonly ParallelGroup[], sessionId: string): boolean {
  const group = groupOf(groups, sessionId);
  if (!group || !isCouncil(group) || !group.council) return false;
  return group.council.synthesis?.sessionId === sessionId || !group.council.worktrees;
}

export const parallelController = new ParallelController();

/**
 * The intent a turn is sent to the harness with (PRD I-1e). Read-only council
 * members (`worktree === false`) and the synthesizer run in the harness's
 * existing plan/read-only mode, so a write is denied instead of queued for an
 * approval nobody sees. Only the harness intent changes: the composer intent
 * stays "default", so the prompt is not wrapped as a plan request and the
 * reply is not promoted to a plan card. That holds for every intent: a plan
 * such a chat has made is built somewhere else.
 */
export function parallelHarnessIntent(
  intent: TurnIntent | undefined,
  sessionId: string,
  controller: Pick<ParallelController, "isReadOnlySession"> = parallelController,
): TurnIntent {
  const requested = intent ?? "default";
  return controller.isReadOnlySession(sessionId) ? "plan" : requested;
}

/** Why Build is refused there. Sent as a plan turn it would look as if the agent did not want to. */
export const READ_ONLY_COUNCIL =
  "This council chat may only read, so it cannot build the plan. Copy the plan to another chat to build it there.";

/**
 * The same for any window at any time. Only the main window has the groups, and not at once after a start: until then,
 * and in every other window, the saved ones are asked. Fails when they cannot be read, so that nobody writes who may not.
 */
export async function harnessIntentFor(
  intent: TurnIntent | undefined,
  sessionId: string,
  load: () => Promise<unknown>,
  controller: Pick<ParallelController, "isReadOnlySession" | "knowsSavedGroups"> = parallelController,
): Promise<TurnIntent> {
  const known = parallelHarnessIntent(intent, sessionId, controller);
  const only = (): TurnIntent => {
    if (intent === "build") throw new Error(READ_ONLY_COUNCIL);
    return "plan";
  };
  if (controller.isReadOnlySession(sessionId)) return only();
  if (known === "plan" || controller.knowsSavedGroups()) return known;
  const groups = await load().then(parseGroups, () => {
    throw new Error("Could not check whether this chat belongs to a council that may only read, so nothing was sent. Try again.");
  });
  return readsOnly(groups, sessionId) ? only() : known;
}
