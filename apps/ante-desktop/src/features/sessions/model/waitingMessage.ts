import { dequeueQueuedMessage } from "./messageQueue";
import type { QueuedMessage, Session } from "./session";

/**
 * A message that was sent and is not in the conversation yet, because the app first looks something up. The composer
 * is empty by then, so it waits in the chat's queue, which is saved, closed and moved with the chat. It is `held`:
 * nothing sends it but the submission it belongs to, which takes it out in the change that starts the turn.
 */
const waiting = new Set<string>();
/** Those that replace the last message of the chat. */
const resends = new Set<string>();

export function addWaiting(session: Session, message: QueuedMessage, resend = false): Session {
  waiting.add(message.id);
  if (resend) resends.add(message.id);
  const others = (message.continues ? withoutContinue(session) : session).queuedMessages ?? [];
  return { ...session, queuedMessages: [...others, { ...message, held: true }] };
}

/** The chat without that message, as the submission is to see it. */
export function withoutWaiting(session: Session, id: string | undefined): Session {
  return id && session.queuedMessages?.some((message) => message.id === id) ? dequeueQueuedMessage(session, id) : session;
}

/** The chat without the saved draft that is being sent, so that it cannot be sent once more. */
export function withoutDraft(session: Session, id: string | undefined): Session {
  return id ? { ...session, blocks: session.blocks.filter((block) => block.id !== id) } : session;
}

/** The chat without a "Continue" of the app's own that waits there: another one takes its place. */
export function withoutContinue(session: Session): Session {
  return (session.queuedMessages ?? []).filter((message) => message.continues).reduce((chat, message) => dequeueQueuedMessage(chat, message.id), session);
}

/** What is added to the chat now would go with the turn that is being replaced. `own`: the message that replaces it. */
export function resendUnderWay(session: Session, own?: string): boolean {
  return !!session.queuedMessages?.some((message) => message.id !== own && resends.has(message.id));
}

/** Whether a message of the chat is on its way. */
export function isWaiting(session: Session): boolean {
  return !!session.queuedMessages?.some((message) => waiting.has(message.id));
}

/**
 * The queue after the person pressed Resume or Retry: that is for all of it, also for what was held for them. A
 * message still on its way is left to its submission.
 */
export function resumedQueue(session: Session): QueuedMessage[] | undefined {
  return session.queuedMessages?.map((message) =>
    waiting.has(message.id) ? message : { ...message, held: undefined, unfinished: undefined, error: undefined },
  );
}

/** Its submission is over. Where the message still is in a queue, it is a held one like any other. */
export function endWaiting(id: string): void {
  waiting.delete(id);
  resends.delete(id);
}

/** The queue as it is shown: what is on its way is not to be edited or sent once more. */
export function shownQueue(messages: QueuedMessage[] | undefined): QueuedMessage[] | undefined {
  return messages?.some((message) => waiting.has(message.id)) ? messages.filter((message) => !waiting.has(message.id)) : messages;
}
