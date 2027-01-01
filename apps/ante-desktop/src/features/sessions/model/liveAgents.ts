import { composeToolTitle } from "../../../integrations/harness/core/preview";
import { displayPath } from "../../../shared/lib/paths";
import {
  sessionDisplayTitle,
  type Block,
  type HarnessId,
  type Session,
} from "./session";
import { waitingForSessions, waitingLabel, type WaitingFor } from "./waitingFor";

export type LiveAgent = {
  id: string;
  cwd: string;
  title: string;
  harness: HarnessId;
  activity: string;
  startedAt?: number;
  durationMs?: number;
  /** What the chat needs from the owner; `needsApproval` says that it needs something. */
  waiting?: WaitingFor;
  needsApproval: boolean;
  done: boolean;
};

/** Inbox discussions and orchestration workers have their own panels and
 * never appear as live agents. */
export function isLiveAgentSession(
  session: Pick<Session, "inboxAsk" | "orchestrationLeadId">,
): boolean {
  return !session.inboxAsk && !session.orchestrationLeadId;
}

export function liveAgentsFromSessions(
  sessions: Session[],
  unseenFinishedIds: ReadonlySet<string> = new Set(),
  excludedIds: ReadonlySet<string> = new Set(),
  /** Names that replace a chat's own title, by session id (an Ante's name). */
  titles?: ReadonlyMap<string, string>,
): LiveAgent[] {
  const waitingById = waitingForSessions(sessions);
  const agents: LiveAgent[] = [];
  for (const session of sessions) {
    if (excludedIds.has(session.id) || !isLiveAgentSession(session)) continue;
    const waiting = session.worktreeRemoved
      ? undefined
      : waitingById.get(session.id);
    const inFlight = !session.worktreeRemoved && (!!session.busy || !!waiting);
    if (!inFlight && !unseenFinishedIds.has(session.id)) continue;
    agents.push(
      toLiveAgent(session, !inFlight, waiting, titles?.get(session.id)),
    );
  }
  return agents.sort(compareLiveAgents);
}

export type LiveAgentState = "waiting" | "working" | "finished";

export function liveAgentState(
  agent: Pick<LiveAgent, "needsApproval" | "done">,
): LiveAgentState {
  if (agent.needsApproval) return "waiting";
  return agent.done ? "finished" : "working";
}

/** The panel's title, and one sentence that counts every state for screen readers. */
export function liveAgentsHeading(agents: readonly LiveAgent[]): {
  title: "Working" | "Waiting for you" | "Finished";
  spoken: string;
} {
  const count = { waiting: 0, working: 0, finished: 0 };
  for (const agent of agents) count[liveAgentState(agent)]++;
  const spoken = [
    { n: count.waiting, says: "waiting for you" },
    { n: count.working, says: "working" },
    { n: count.finished, says: "finished" },
  ]
    .filter(({ n }) => n > 0)
    .map(({ n, says }, i) =>
      i > 0 ? `${n} ${says}` : `${n} ${n === 1 ? "chat" : "chats"} ${says}`,
    )
    .join(", ");
  return {
    title: count.working
      ? "Working"
      : count.waiting
        ? "Waiting for you"
        : "Finished",
    spoken,
  };
}

export function formatLiveElapsed(startedAt: number, now: number): string {
  const seconds = Math.max(1, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const minRest = minutes % 60;
  return minRest ? `${hours}h ${minRest}m` : `${hours}h`;
}

function toLiveAgent(
  session: Session,
  done: boolean,
  waiting: WaitingFor | undefined,
  title: string | undefined,
): LiveAgent {
  return {
    id: session.id,
    cwd: session.cwd,
    title: title ?? sessionDisplayTitle(session.title, session.harness),
    harness: session.harness,
    activity: done
      ? "Done"
      : waiting
        ? (waiting.text ?? waitingLabel(waiting))
        : activityLabel(lastActivityBlock(session.blocks), session.cwd),
    startedAt: turnStartedAt(session.blocks),
    durationMs: done ? turnDurationMs(session.blocks) : undefined,
    ...(waiting ? { waiting } : {}),
    needsApproval: !!waiting,
    done,
  };
}

function compareLiveAgents(a: LiveAgent, b: LiveAgent): number {
  if (a.needsApproval !== b.needsApproval) return a.needsApproval ? -1 : 1;
  if (a.done !== b.done) return a.done ? 1 : -1;
  return (
    (a.startedAt ?? Number.MAX_SAFE_INTEGER) -
    (b.startedAt ?? Number.MAX_SAFE_INTEGER)
  );
}

function lastActivityBlock(blocks: Block[]): Block | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role === "tool" || block.role === "approval") return block;
    if (block.role === "handoff" && block.handoff?.status === "preparing") {
      return block;
    }
  }
  return undefined;
}

function turnStartedAt(blocks: Block[]): number | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].role === "user") return blocks[i].startedAt;
  }
  return undefined;
}

function turnDurationMs(blocks: Block[]): number | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].role === "user") return blocks[i].durationMs;
  }
  return undefined;
}

function activityLabel(block: Block | undefined, cwd: string): string {
  if (!block) return "Working";
  if (block.role === "handoff" && block.handoff?.status === "preparing") {
    return "Preparing a handoff";
  }
  const preview = block.tool?.preview;
  const path = preview?.path
    ? displayPath(preview.path, cwd)
    : preview?.fileName;
  return (
    composeToolTitle({
      kind: block.tool?.kind,
      title: block.text || block.tool?.title,
      path,
      query: preview?.query,
      previewKind: preview?.kind,
      cwd,
    }) || "Working"
  );
}
