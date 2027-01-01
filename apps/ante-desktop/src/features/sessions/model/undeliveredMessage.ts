import type { QueuedMessage, Session } from "./session";
import { withoutContinue } from "./waitingMessage";

/** What a message typed while a turn runs becomes. */
export type FollowUpDelivery = "steer" | "queue" | "stay-queued" | "refuse";

/**
 * A typed follow-up waits for the turn to end if its harness cannot steer.
 * A row already in the queue keeps its place when a steer is unavailable.
 */
export function followUpDelivery(input: {
  wanted: "steer" | "queue";
  steerable: boolean;
  /** The message is a row of the queue already; queuing it again would send it twice. */
  alreadyQueued: boolean;
}): FollowUpDelivery {
  if (input.wanted === "steer" && input.steerable) return "steer";
  if (input.alreadyQueued)
    return input.wanted === "steer" ? "refuse" : "stay-queued";
  return "queue";
}

function withQueued(session: Session, message: QueuedMessage, first = false): QueuedMessage[] {
  const others = (session.queuedMessages ?? []).filter((entry) => entry.id !== message.id);
  return first ? [message, ...others] : [...others, message];
}

/**
 * A steer the harness never took (its turn was not ready, or had just ended):
 * the message leaves the transcript, where it looked delivered, and waits in
 * the queue. `turnOver`: that turn is over, by Stop or by itself. Then the queue waits for the user, as after a Stop.
 * When another turn runs already, only this message waits: its queue is not the one of the turn before.
 */
export function requeueUndeliveredSteer(
  session: Session,
  steeredBlockId: string,
  message: QueuedMessage,
  turnOver: boolean,
  /** It was a queued row the user chose to send early, so nothing in the queue goes before it. */
  wasQueued = false,
): Session {
  if (!session.blocks.some((block) => block.id === steeredBlockId))
    return session;
  if (turnOver && session.busy) {
    const held = { ...message, held: true, error: "Another turn began before this was sent. Edit the message or send it when the turn finishes." };
    return {
      ...session,
      blocks: session.blocks.filter((block) => block.id !== steeredBlockId),
      queuedMessages: withQueued(session, held),
      queueStatus: session.queueStatus ?? "active",
    };
  }
  const paused = session.queueStatus === "paused";
  return {
    ...session,
    blocks: session.blocks.filter((block) => block.id !== steeredBlockId),
    queuedMessages: withQueued(session, message, wasQueued),
    ...(turnOver && !paused
      ? { queueStatus: "paused", queuePauseReason: "interrupted" }
      : { queueStatus: paused ? "paused" : "active" }),
  };
}

/** A steer that failed and that its sender will be told to send again. */
export function withoutUndeliveredSteer(session: Session, steeredBlockId: string): Session {
  return session.blocks.some((block) => block.id === steeredBlockId)
    ? { ...session, blocks: session.blocks.filter((block) => block.id !== steeredBlockId) }
    : session;
}

/**
 * A message the app refused after the composer had already cleared it. It waits
 * in a paused queue with the reason, so it can be retried or edited, and
 * whatever the user has typed since is left alone.
 */
export function holdRejectedMessage(
  session: Session,
  message: QueuedMessage,
  reason: string,
): Session {
  return {
    ...session,
    noteCard: undefined,
    handoffCard: undefined,
    queuedMessages: withQueued(message.continues ? withoutContinue(session) : session, { ...message, error: reason }),
    queueStatus: "paused",
  };
}
