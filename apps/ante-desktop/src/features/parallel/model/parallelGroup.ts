/**
 * Parallel run groups (Milestone C, C-7). Pure state machine: no IO, no React.
 * One send creates N independent runs of the same task, each in its own
 * worktree, with at most PARALLEL_CONCURRENCY running at once.
 */
import type { HarnessId, RuntimeMode } from "../../sessions/model/session";
import {
  SLOT_WAIT_TITLE,
  slotWaitLine,
  type TurnSlotWait,
} from "../../../integrations/harness/core/turnScheduler";

export const PARALLEL_MIN = 2;
export const PARALLEL_MAX = 6;
export const PARALLEL_CONCURRENCY = 3;

export type ParallelMemberState =
  | "queued"
  | "starting"
  /**
   * Started as far as the group is concerned (it holds one of the group's
   * PARALLEL_CONCURRENCY places) but waiting for an app-wide running-turn
   * slot; its watchdog clocks start once it gets one.
   */
  | "waiting"
  | "working"
  /** Working, but no harness events for the idle window (F-7). */
  | "silent"
  | "done"
  | "failed"
  | "stopped";

export type ParallelGroupStatus =
  | "running"
  | "choosing"
  | "kept"
  | "cancelled"
  | "dismissed"
  /** Council (G-11): every member settled; the synthesizer is running. */
  | "synthesizing"
  /** Council: synthesis finished (or failed / was skipped) and the note saved. */
  | "synthesized";

export type ParallelGroupKind = "parallel" | "council" | "swarm";

/** Swarm: most items one swarm takes (one member, worktree and session each). */
export const SWARM_MAX = 32;
/** Swarm: most members running at once; the user can change it while it runs. */
export const SWARM_CAP_MAX = 16;
export const SWARM_CAP_DEFAULT = 4;

/** Why a swarm is not starting more members right now. */
export type SwarmHold =
  /** The user pressed Hold. */
  | "held"
  /** macOS reports memory pressure (warn or critical). */
  | "memory"
  /** As many members run as the swarm's cap allows. */
  | "cap";

export type SwarmCheckResult = {
  state: "running" | "passed" | "failed" | "skipped" | "needs-approval";
  /** Tail of the check's output, or why it did not run. */
  output?: string;
  /** needs-approval: the script's SHA-256 (sent back to approve) and its first lines. */
  hash?: string;
  preview?: string;
};

export type SwarmState = {
  /** The task; `{item}` is replaced by each member's item. */
  template: string;
  /** Members running at once (1..SWARM_CAP_MAX). */
  cap: number;
  /** Hold: running members continue, no new member starts. */
  held: boolean;
  /** Run the project's approved `.ante/swarm-check` when a member finishes. */
  check: boolean;
  /** Last reason the swarm did not start a queued member (for the hive). */
  hold?: SwarmHold;
};

/** One run's harness/model/settings (G-10 roster entry). */
export type ParallelTarget = {
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
};

export type CouncilSynthesis = {
  sessionId: string;
  state: ParallelMemberState;
  /** While `waiting`: why (the app-wide running-turn limit). */
  slotWait?: TurnSlotWait;
  /** The synthesizer's final answer (bounded). */
  answer?: string;
  error?: string;
};

export type CouncilState = {
  synthesizer: ParallelTarget;
  /** Members ran in their own worktrees (otherwise read-only in the project). */
  worktrees: boolean;
  synthesis?: CouncilSynthesis;
  /** Synthesis did not run (for example no member answered). */
  skipped?: string;
  /** Synthesizer sessions replaced by a recreate or "Retry synthesis". */
  retiredSynthesisIds?: string[];
  noteId?: string;
  /** `updatedAt` of the note when the council wrote it. */
  noteVersion?: number;
  noteTitle?: string;
  noteError?: string;
};

export type ParallelDiffStat = {
  files: number;
  additions: number;
  deletions: number;
};

export type ParallelMember = {
  /** 1-based position; also the branch suffix. */
  n: number;
  sessionId: string;
  worktreePath: string;
  branch: string;
  state: ParallelMemberState;
  /** First line of the last assistant message, captured when the member ends. */
  summary?: string;
  diff?: ParallelDiffStat;
  error?: string;
  /** Per-member roster choice (G-10); absent = the group's model. */
  harness?: HarnessId;
  model?: string;
  modelSettings?: Record<string, string>;
  /** Council: the member's full final answer (bounded). */
  answer?: string;
  /** While `waiting`: why (the app-wide running-turn limit). */
  slotWait?: TurnSlotWait;
  /** Swarm: this member's item. */
  item?: string;
  /** Swarm: the project check, run after the member finished. */
  check?: SwarmCheckResult;
  /** Swarm "isolate each agent": this member's machine (overrides the group's). */
  machineId?: string;
  /** The project checkout on `machineId` (`remote://` path) its worktree was cut from. */
  machineCwd?: string;
  /** Times the member was retried; a remote send is one command per attempt. */
  attempt?: number;
  /**
   * Swarm on another machine: stopped here, but the host has not yet confirmed
   * the run is not running. Holds a place in the swarm's cap until it does.
   */
  stopPending?: boolean;
  /**
   * The last attempt whose task was saved as sent before it went to its
   * machine. After a restart, a stopped member resends (to settle) only that.
   */
  sentAttempt?: number;
};

export type ParallelGroup = {
  version: 1;
  id: string;
  prompt: string;
  /** Project identity (repository root the worktrees were cut from). */
  projectCwd: string;
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
  createdAt: number;
  status: ParallelGroupStatus;
  members: ParallelMember[];
  /** Absent on groups saved before Council existed: "parallel". */
  kind?: ParallelGroupKind;
  council?: CouncilState;
  swarm?: SwarmState;
  /** The machine every member runs on unless it names its own; absent = this computer. */
  machineId?: string;
  /** The project checkout on `machineId` (`remote://` path). */
  machineCwd?: string;
  keptSessionId?: string;
  /**
   * Council only. Presentation: the run row is tucked away in the sidebar.
   * Members, synthesis and retired syntheses stay hidden and nested under the
   * run (never revealed as ordinary threads); nothing is cancelled or archived.
   */
  dismissed?: boolean;
  /** Sessions archived together by Keep; shown as one disclosure. */
  archivedSessionIds?: string[];
};

export function clampParallelCount(value: unknown): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return PARALLEL_MIN;
  return Math.min(PARALLEL_MAX, Math.max(PARALLEL_MIN, n));
}

export const isSwarm = (group: Pick<ParallelGroup, "kind">) => group.kind === "swarm";

export function clampSwarmCap(value: unknown): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return SWARM_CAP_DEFAULT;
  return Math.min(SWARM_CAP_MAX, Math.max(1, n));
}

/**
 * Swarm items from free text: one per non-empty line, list markers stripped,
 * duplicates dropped, at most SWARM_MAX.
 */
export function parseSwarmItems(text: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const raw of text.split("\n")) {
    const item = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    items.push(item);
    if (items.length === SWARM_MAX) break;
  }
  return items;
}

/**
 * One member's prompt: `{item}` in the template becomes the item; a template
 * without `{item}` gets the item appended on its own line.
 */
export function swarmPrompt(template: string, item: string): string {
  return template.includes("{item}")
    ? template.split("{item}").join(item)
    : `${template.trimEnd()}\n\nItem: ${item}`;
}

/** Where a member runs: its own machine, else the group's; undefined = this computer. */
export const memberMachine = (group: ParallelGroup, member: ParallelMember) =>
  member.machineId ?? group.machineId;

/** macOS pressure level 2 (warn) or 4 (critical) holds new swarm members. */
export const swarmMemoryHeld = (pressure: number | null | undefined) =>
  (pressure ?? 0) >= 2;

/**
 * Queued swarm members that may start now, and why the rest wait. Running
 * members are never stopped by a hold, a lower cap or memory pressure.
 */
export function swarmStartable(
  group: ParallelGroup,
  /** Memory pressure of a member's machine (undefined = this computer). */
  pressureOf: (machineId: string | undefined) => number | null | undefined,
): { start: ParallelMember[]; hold?: SwarmHold } {
  const swarm = group.swarm;
  if (group.status !== "running" || !swarm) return { start: [] };
  const queued = group.members
    .filter((member) => member.state === "queued")
    .sort((a, b) => a.n - b.n);
  if (!queued.length) return { start: [] };
  if (swarm.held) return { start: [], hold: "held" };
  const free = Math.max(0, clampSwarmCap(swarm.cap) - activeCount(group));
  if (!free) return { start: [], hold: "cap" };
  // A machine under pressure holds only its own members: with one VM per
  // agent, the others keep starting.
  const admitted = queued.filter(
    (member) => !swarmMemoryHeld(pressureOf(memberMachine(group, member))),
  );
  if (!admitted.length) return { start: [], hold: "memory" };
  return { start: admitted.slice(0, free) };
}

/** Counts for the hive header and the sidebar row. */
export function swarmTally(group: ParallelGroup) {
  const tally = { queued: 0, running: 0, done: 0, failed: 0, passed: 0, checkFailed: 0 };
  for (const member of group.members) {
    if (member.state === "queued") tally.queued += 1;
    else if (isActive(member.state)) tally.running += 1;
    else if (member.state === "done") tally.done += 1;
    else tally.failed += 1;
    if (member.check?.state === "passed") tally.passed += 1;
    if (member.check?.state === "failed") tally.checkFailed += 1;
  }
  return tally;
}

/** Eight lowercase alphanumerics from the group id. */
export function groupToken(groupId: string): string {
  const token = groupId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase();
  return token || "00000000";
}

export function parallelBranchName(groupId: string, n: number): string {
  return `ante/${groupToken(groupId)}-${n}`;
}

export const MEMBER_TERMINAL: readonly ParallelMemberState[] = [
  "done",
  "failed",
  "stopped",
];
export const isTerminal = (state: ParallelMemberState) =>
  MEMBER_TERMINAL.includes(state);
/**
 * Holds a concurrency slot. A silent member keeps its slot: it may still be
 * running (it can come back on its own), so a queued member must not start
 * until the user Stops it or it finishes.
 */
export const isActive = (state: ParallelMemberState) =>
  state === "starting" ||
  state === "waiting" ||
  state === "working" ||
  state === "silent";
/** Still running as far as the group is concerned (active or silent). */
export const isLive = (state: ParallelMemberState) => isActive(state);

export function activeCount(group: ParallelGroup): number {
  return group.members.filter((member) => isActive(member.state) || member.stopPending).length;
}

/** Queued members that may start now, lowest n first, up to the free slots. */
export function startable(
  group: ParallelGroup,
  cap = PARALLEL_CONCURRENCY,
): ParallelMember[] {
  if (group.status !== "running") return [];
  const free = Math.max(0, cap - activeCount(group));
  return group.members
    .filter((member) => member.state === "queued")
    .sort((a, b) => a.n - b.n)
    .slice(0, free);
}

export function setMemberState(
  group: ParallelGroup,
  sessionId: string,
  patch: Partial<Omit<ParallelMember, "n" | "sessionId">>,
): ParallelGroup {
  let changed = false;
  const members = group.members.map((member) => {
    if (member.sessionId !== sessionId) return member;
    // A stopped or finished member never reverts to running.
    if (
      patch.state &&
      isTerminal(member.state) &&
      !isTerminal(patch.state)
    )
      return member;
    const next = { ...member, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(member)) changed = true;
    return next;
  });
  return changed ? settle({ ...group, members }) : group;
}

/**
 * Derive the group status from its members. A running group whose members have
 * all ended moves to "choosing" (or "cancelled" once cancelled).
 */
export function settle(group: ParallelGroup): ParallelGroup {
  if (group.status !== "running") return group;
  if (!group.members.every((member) => isTerminal(member.state))) return group;
  return { ...group, status: isCouncil(group) ? "synthesizing" : "choosing" };
}

export const isCouncil = (group: ParallelGroup) => group.kind === "council";

/** The harness/model/settings a member runs with. */
export function memberTarget(
  group: ParallelGroup,
  member: ParallelMember,
): ParallelTarget {
  return member.harness && member.model
    ? {
        harness: member.harness,
        model: member.model,
        modelSettings: member.modelSettings ?? {},
      }
    : {
        harness: group.harness,
        model: group.model,
        modelSettings: group.modelSettings,
      };
}

/** Upper bound for answers kept on a group record and fed to synthesis. */
export const ANSWER_MAX_CHARS = 24_000;

export function boundedAnswer(text: string | undefined): string | undefined {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > ANSWER_MAX_CHARS
    ? `${trimmed.slice(0, ANSWER_MAX_CHARS)}\n\n[… truncated]`
    : trimmed;
}

/**
 * Cancel the group. Running members are listed so the caller can stop them;
 * every non-finished member becomes stopped, including queued ones.
 */
export function cancelGroup(group: ParallelGroup): {
  group: ParallelGroup;
  toStop: ParallelMember[];
} {
  if (group.status === "synthesizing" && group.council) {
    // Cancelling during synthesis stops the synthesizer; member answers stay.
    const synthesis = group.council.synthesis;
    const live = synthesis && !isTerminal(synthesis.state);
    return {
      group: {
        ...group,
        status: "cancelled",
        council: {
          ...group.council,
          ...(synthesis
            ? {
                synthesis: live
                  ? { ...synthesis, state: "stopped" as const }
                  : synthesis,
              }
            : {}),
        },
      },
      toStop: [],
    };
  }
  if (group.status !== "running") return { group, toStop: [] };
  const toStop = group.members.filter((member) => isLive(member.state));
  const members = group.members.map((member) =>
    isTerminal(member.state) ? member : { ...member, state: "stopped" as const },
  );
  return { group: { ...group, members, status: "cancelled" }, toStop };
}

export function canKeep(group: ParallelGroup, sessionId: string): boolean {
  // A swarm's members did different items: every result is kept, none archived.
  return (
    !isCouncil(group) &&
    !isSwarm(group) &&
    (group.status === "choosing" || group.status === "cancelled") &&
    group.members.some((member) => member.sessionId === sessionId)
  );
}

/** Keep one member; every other member's session is archived together. */
export function keepMember(
  group: ParallelGroup,
  sessionId: string,
): { group: ParallelGroup; toArchive: string[] } {
  if (!canKeep(group, sessionId)) return { group, toArchive: [] };
  const toArchive = group.members
    .map((member) => member.sessionId)
    .filter((id) => id !== sessionId);
  return {
    group: {
      ...group,
      status: "kept",
      keptSessionId: sessionId,
      archivedSessionIds: toArchive,
    },
    toArchive,
  };
}

/** First non-empty line of a message, trimmed to a sidebar-friendly length. */
export function firstLine(text: string | undefined, max = 140): string {
  const line =
    (text ?? "")
      .split("\n")
      .map((entry) => entry.replace(/^[#>*\-\s`]+/, "").trim())
      .find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function memberStateLabel(
  member: Pick<ParallelMember, "state" | "slotWait">,
): string {
  switch (member.state) {
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "waiting":
      return member.slotWait ? slotWaitLine(member.slotWait) : SLOT_WAIT_TITLE;
    case "working":
      return "Working";
    case "silent":
      return "Went silent";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** "3 run at once · 2 will queue", shown whenever N exceeds the cap. */
export function slotCaption(count: number, cap = PARALLEL_CONCURRENCY): string {
  const running = Math.min(count, cap);
  const queued = Math.max(0, count - cap);
  return queued
    ? `${running} run at once · ${queued} will queue`
    : `${running} run at once`;
}

export function groupSummaryLine(group: ParallelGroup): string {
  const count = (state: ParallelMemberState) =>
    group.members.filter((member) => member.state === state).length;
  const parts = [
    [count("working") + count("starting"), "running"],
    [count("waiting"), "waiting for a slot"],
    [count("silent"), "went silent"],
    [count("queued"), "queued"],
    [count("done"), "done"],
    [count("failed"), "failed"],
    [count("stopped"), "stopped"],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${n} ${label}`)
    .join(" · ");
}

/** Validate a persisted blob; drop anything malformed rather than throwing. */
export function parseGroups(raw: unknown): ParallelGroup[] {
  const list = (raw as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is ParallelGroup => {
    const group = entry as Partial<ParallelGroup> | null;
    return (
      !!group &&
      group.version === 1 &&
      typeof group.id === "string" &&
      typeof group.prompt === "string" &&
      Array.isArray(group.members) &&
      group.members.every(
        (member) =>
          typeof member?.sessionId === "string" &&
          typeof member?.n === "number" &&
          typeof member?.branch === "string",
      )
    );
  });
}
