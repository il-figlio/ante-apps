import { isPreparingHandoff } from "./handoff";
import { unavailableGroupDraft } from "../../parallel/model/groupRuns";
import { consumeOperatorCommand } from "./operatorCommand";
import type { QueuedMessage, Session } from "./session";

/** The message that goes next. Those that wait for the person are passed over. */
export function queuedHead(session: Session): QueuedMessage | undefined {
  return session.queuedMessages?.find((message) => !message.held && !unavailableGroupDraft(message));
}

/** Hold auto-dispatch only while the item about to send is being edited. */
export function isEditingQueuedHead(session: Session): boolean {
  const head = queuedHead(session);
  return Boolean(head && session.editingQueuedMessageId === head.id);
}

export function dequeueQueuedMessage(
  session: Session,
  messageId: string,
): Session {
  const queuedMessages = (session.queuedMessages ?? []).filter(
    (message) => message.id !== messageId,
  );
  return {
    ...session,
    queuedMessages: queuedMessages.length > 0 ? queuedMessages : undefined,
    queueStatus: queuedMessages.length > 0 ? session.queueStatus : undefined,
    editingQueuedMessageId:
      session.editingQueuedMessageId === messageId
        ? undefined
        : session.editingQueuedMessageId,
  };
}

/**
 * True when the idle session can send its queued head as a new turn.
 * Busy / paused / resuming / usage-limited / preparing-handoff /
 * editing-the-head all wait.
 */
export function canDispatchQueuedHead(session: Session): boolean {
  if (session.busy) return false;
  if (session.worktreePreparing || session.worktreeRemoved) return false;
  if (session.usageLimit) return false;
  if (session.queueStatus === "paused" || session.queueStatus === "resuming") {
    return false;
  }
  const head = queuedHead(session);
  if (!head) return false;
  if (isEditingQueuedHead(session)) return false;
  if (isPreparingHandoff(session)) return false;
  return true;
}

/** Antes deliver one waiting follow-up at a time after the provider is ready. Steer can also send one that is not the first. */
export function canSteerQueued(session: Session, message: QueuedMessage | undefined): boolean {
  return (
    !!message &&
    !message.anteSessionCompletion &&
    !message.unfinished &&
    !unavailableGroupDraft(message) &&
    !!session.busy &&
    !!session.turnReady &&
    !session.slotWait &&
    !session.worktreePreparing &&
    !session.worktreeRemoved &&
    !session.pendingSwitch &&
    !session.usageLimit &&
    !(
      session.pendingQuestion && session.pendingQuestion.autoResolveAt == null
    ) &&
    session.queueStatus !== "paused" &&
    session.queueStatus !== "resuming" &&
    session.editingQueuedMessageId !== message.id &&
    !isPreparingHandoff(session) &&
    // The running turn may write, and these may not.
    message.intent !== "plan" &&
    message.intent !== "orchestrate"
  );
}

export type QueuedMessageAction = "steer" | "send" | "wait";

/** An early send starts a new turn when idle. Only a ready adapter can steer. */
export function queuedMessageAction(
  session: Session,
  message: QueuedMessage,
  steerable: boolean,
  /** Named agents acknowledge one queued row at a time, in order. */
  ordered = false,
): QueuedMessageAction | undefined {
  if (
    message.anteSessionCompletion || message.unfinished || unavailableGroupDraft(message) ||
    session.editingQueuedMessageId === message.id ||
    session.queueStatus === "paused" || session.queueStatus === "resuming" ||
    session.usageLimit || session.pendingSwitch || session.worktreePreparing ||
    session.worktreeRemoved || isPreparingHandoff(session)
  ) return undefined;
  if (!session.busy) return "send";
  if (
    steerable && (!ordered || queuedHead(session)?.id === message.id) &&
    canSteerQueued(session, message) &&
    !consumeOperatorCommand(message.text).matched
  ) return "steer";
  return message.held ? undefined : "wait";
}

/** Resolve a queued row for auto-dispatch (head, idle) or an explicit Steer. */
export function queuedMessageForSubmit(
  session: Session,
  messageId: string,
  mode: "dispatch" | "steer",
  /** What is about to be sent. The row may have been edited since it was read. */
  text?: string,
): QueuedMessage | undefined {
  const message = session.queuedMessages?.find(
    (entry) => entry.id === messageId,
  );
  if (!message || unavailableGroupDraft(message) || (text !== undefined && message.text !== text)) return undefined;
  if (session.editingQueuedMessageId === messageId) return undefined;
  if (mode === "steer") return message.anteSessionCompletion ? undefined : message;
  if (queuedHead(session)?.id !== messageId) return undefined;
  if (!canDispatchQueuedHead(session)) return undefined;
  return message;
}

/** A queued message after the person edited it. Changed text is their own, so mentions in it count again. */
export function editedQueuedMessage(message: QueuedMessage, text: string): QueuedMessage {
  return {
    ...message,
    text,
    error: undefined,
    held: undefined,
    unfinished: undefined,
    openEdit: undefined,
    ...(text === message.text ? {} : { verbatim: undefined, continues: undefined }),
  };
}

/** The message with what was written so far, for the person to look at before it is sent. */
export const unfinishedEdit = (message: QueuedMessage, text: string): QueuedMessage => ({
  ...(text.trim() ? editedQueuedMessage(message, text) : message),
  openEdit: undefined,
  unfinished: true,
});

/** Which message is being edited and, when the window is saved, what is in its field. */
export function withOpenEdit(session: Session, messageId?: string, text?: string): Session {
  const queue = session.queuedMessages;
  return {
    ...session,
    editingQueuedMessageId: messageId,
    queuedMessages: queue?.some((message) => message.openEdit !== (message.id === messageId ? text : undefined))
      ? queue.map((message) => ({ ...message, openEdit: message.id === messageId ? text : undefined }))
      : queue,
  };
}

/** The pane went over an open edit: what was written is kept, and nothing is sent until the person has seen it. */
export function holdOpenEdit(session: Session, messageId: string, text: string): Session {
  if (!session.queuedMessages?.some((message) => message.id === messageId)) return session;
  return withUnfinishedPaused({
    ...session,
    editingQueuedMessageId: undefined,
    queuedMessages: session.queuedMessages.map((message) => (message.id === messageId ? unfinishedEdit(message, text) : message)),
  });
}

/**
 * Whatever sets the queue going again by itself, such as a Retry or a limit that is over, does not send a message
 * that was not finished. Once there is none any more, a queue that was paused only for it goes on.
 */
export function withUnfinishedPaused(session: Session): Session {
  if (session.queuedMessages?.some((message) => message.unfinished))
    return session.queueStatus === "paused" ? session : { ...session, queueStatus: "paused", queuePauseReason: "editing" };
  if (session.queueStatus !== "paused" || session.queuePauseReason !== "editing") return session;
  return { ...session, queueStatus: session.queuedMessages?.length ? "active" : undefined, queuePauseReason: undefined };
}

export const canSteerQueuedHead = (session: Session): boolean => canSteerQueued(session, queuedHead(session));

/** The items of a run that did not start go with its text, so that both can be copied from the message that waits. */
export function withSwarmItems(message: QueuedMessage, items: readonly string[] | undefined): QueuedMessage {
  return items?.length ? { ...message, text: `${message.text}\n\nItems:\n${items.join("\n")}`.trim() } : message;
}
