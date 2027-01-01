import { startsTurn, type Session } from "./session";

/** The app's own message that goes on with the turn before. */
export const CONTINUE_PROMPT = "Continue from where you left off.";

/** The message that started the chat's last turn. A draft, a queued row and one that joined a turn do not. */
export function lastTurn(session: Session, before = session.blocks.length): number {
  for (let index = before - 1; index >= 0; index -= 1) {
    const block = session.blocks[index];
    if (block.role !== "user" || block.draft || !startsTurn(block)) continue;
    if (session.queuedMessages?.some((message) => message.blockId === block.id)) continue;
    return index;
  }
  return -1;
}

function answered(session: Session, start: number, end = session.blocks.length): boolean {
  return session.blocks.slice(start + 1, end).some((block) => block.role !== "user" && block.role !== "system");
}

/** Whether the last turn has ended. Then the chat works on something else, such as `/compact`. */
export function lastTurnEnded(session: Session): boolean {
  const start = lastTurn(session);
  return start >= 0 && session.blocks[start].durationMs != null;
}

/**
 * Notes on the message that started it that the running turn ended before it was finished: it was stopped, failed or
 * the app quit. Only for a turn the agent had taken. A message that never got that far left nothing to continue.
 */
export function cutTurnShort(session: Session): Session {
  const start = lastTurn(session);
  if (start < 0) return session;
  const { startedAt, durationMs, cutShort } = session.blocks[start];
  if (cutShort || startedAt == null || durationMs != null || !(session.turnReady || answered(session, start))) return session;
  const blocks = session.blocks.slice();
  blocks[start] = { ...blocks[start], cutShort: true };
  return { ...session, blocks };
}

/** Whether there is a last turn that the agent never had: its message still is to be sent. Read after `cutTurnShort`. */
export function lastTurnUntaken(session: Session): boolean {
  const start = lastTurn(session);
  // Without the note (0.17.7 and before) an answer shows that it was taken.
  return start >= 0 && !resumesTurn(session) && !answered(session, start);
}

/**
 * Whether Resume and Retry first continue a turn. Otherwise the first waiting message is sent. This reads only the
 * note above: chats saved before 0.17.8 have none, and there nothing is sent but what the person can see waiting.
 */
export function resumesTurn(session: Session): boolean {
  let end = session.blocks.length;
  for (;;) {
    const start = lastTurn(session, end);
    if (start < 0) return false;
    const block = session.blocks[start];
    if (block.cutShort) return true;
    // A Continue the agent did not take: what it was to continue still is unfinished.
    if (!block.continues || answered(session, start, end)) return false;
    end = start;
  }
}
