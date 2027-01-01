import type { Block, Session } from "../../sessions/model/session";

export type TurnInput = Pick<
  Session, "blocks" | "busy" | "turnReady" | "turnReadyAt" | "pendingQuestion" | "queuedMessages"
>;

export type TurnState = "received" | "starting" | "running" | "waiting_approval" |
  "failed" | "interrupted" | "incomplete" | "completed";

/** Presence describes recorded content, never semantic success or tool effects. */
export type ReplyState = "missing" | "partial" | "present";

function user(block: Block) {
  return block.role === "user" && !block.draft && !block.internal;
}

export function submittedUsers(session: TurnInput) {
  if (!session.queuedMessages?.length) return user;
  const queued = new Set(
    session.queuedMessages.flatMap((message) =>
      [message.id, message.blockId].filter((id): id is string => !!id),
    ),
  );
  return (block: Block) => user(block) &&
    !queued.has(block.id) && !(block.appRequestId && queued.has(block.appRequestId));
}

/**
 * One raw history feeds both live status and command recovery. A follow-up
 * joins its parent's clock but only output after that follow-up answers it.
 */
export function turnOutcome(session: TurnInput, index: number, submitted = submittedUsers(session)) {
  const { blocks } = session;
  const root = (block: Block) => block.sentAt == null && submitted(block);
  let owner = index;
  while (owner > 0 && !root(blocks[owner])) owner--;
  const start = blocks[owner];
  // Stopping a lost runtime can stamp elapsed time even on an unfinished turn.
  // Older Box histories do not carry cutShort.
  const cutShort = "cutShort" in start && start.cutShort === true;
  const duration = root(start) && !cutShort ? start.durationMs : undefined;

  let next = index + 1;
  let firstOutputAt: number | undefined;
  let output = false;
  let approval: Block | undefined;
  let ending: "interrupted" | "failed" | undefined;
  let prose = -1;
  let lastTool = -1;
  scan: for (; next < blocks.length; next++) {
    const block = blocks[next];
    if (block.internal || block.draft) continue;
    if (block.approval && !block.approval.decided) approval ??= block;
    switch (block.role) {
      case "user":
        if (root(block)) break scan;
        continue;
      case "system":
        if (block.interrupted || block.notice === "interrupt") ending = "interrupted";
        else if (block.notice === "error") ending = "failed";
        continue;
      case "assistant":
      case "plan":
        if ((block.role === "assistant" || !block.orchestration) && block.text.trim()) prose = next;
        break;
      case "tool":
      case "approval":
        lastTool = next;
        break;
      case "reasoning":
      case "tasks":
      case "image":
        break;
      default:
        continue;
    }
    output = true;
    firstOutputAt ??= block.startedAt;
  }
  const latest = next === blocks.length;
  const live = latest && !!session.busy && !blocks[index].draft;
  const waiting = live && (approval || session.pendingQuestion);
  const executed = !blocks[index].draft && (output || (live && !!session.turnReady) || !!waiting);
  let stage: TurnState;
  if (blocks[index].draft) stage = "received";
  else if (live) stage = waiting ? "waiting_approval" : executed ? "running" : "starting";
  else if (ending) stage = ending;
  else if (!executed) stage = "received";
  else stage = duration == null ? "incomplete" : "completed";

  const reply: ReplyState = prose < 0 ? "missing"
    : lastTool > prose || blocks[prose].streaming || stage !== "completed" ? "partial" : "present";
  return { stage, executed, latest, firstOutputAt, approval, duration, reply };
}
