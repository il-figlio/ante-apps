import {
  appendSteerUser,
  appendUser,
} from "../../../integrations/harness/core/apply";
import { displayAttachments } from "../../sessions/model/attachments";
import { unavailableGroupDraft } from "../../parallel/model/groupRuns";
import {
  canDispatchQueuedHead,
  dequeueQueuedMessage,
} from "../../sessions/model/messageQueue";
import type {
  Attachment,
  Block,
  QueuedMessage,
  Session,
} from "../../sessions/model/session";

type UserCards = Parameters<typeof appendUser>[3];
/** The message's own origin and shown mode, so a bubble (and the turn it starts) keeps them, and whether an agent wrote it. */
const withOrigin = (cards: UserCards, message: QueuedMessage): UserCards =>
  message.origin || message.verbatim || message.continues
    ? {
        ...cards,
        ...(message.origin ? { origin: message.origin } : {}),
        ...(message.origin === "phone" && message.shownMode ? { shownMode: message.shownMode } : {}),
        ...(message.continues ? { continues: true as const } : {}),
        ...(message.verbatim ? { verbatim: true } : {}),
      }
    : cards;
export type MessageDelivery = {
  status: "pending" | "paused" | "failed";
  error?: string;
  /** A stored group command cannot be retried in this build. */
  unavailable?: boolean;
};

/** Show the message now; the outbox only controls its delivery. */
export function enqueueAnteMessage(
  session: Session,
  message: QueuedMessage,
  cards?: UserCards,
): Session {
  const appended = appendSteerUser(
    session,
    message.text,
    displayAttachments(message.attachments),
    withOrigin(cards, message),
  );
  const bubble = {
    ...appended.blocks[appended.blocks.length - 1],
    id: message.id,
  };
  return {
    ...session,
    blocks: [...session.blocks, bubble],
    queuedMessages: [
      ...(session.queuedMessages ?? []),
      { ...message, blockId: bubble.id },
    ],
    queueStatus: session.queueStatus ?? "active",
  };
}

/** Keep the bubble's identity even when a recovery turn overtook the queue. */
export function acknowledgeAnteMessage(
  session: Session,
  message: QueuedMessage,
  options: {
    mode: "follow-up" | "new-turn";
    text?: string;
    attachments?: Attachment[];
    cards?: UserCards;
  },
): Session {
  const remaining = dequeueQueuedMessage(session, message.id);
  const append = options.mode === "new-turn" ? appendUser : appendSteerUser;
  const appended = append(
    remaining,
    options.text ?? message.text,
    options.attachments ?? displayAttachments(message.attachments),
    withOrigin(options.cards, message),
  );
  const accepted = appended.blocks[appended.blocks.length - 1];
  const blocks = message.blockId
    ? remaining.blocks.map((block) =>
        block.id === message.blockId
          ? {
              ...block,
              ...accepted,
              id: block.id,
              sentAt: block.sentAt ?? accepted.sentAt,
            }
          : block,
      )
    : [...remaining.blocks, { ...accepted, id: message.id }];
  if (options.mode === "follow-up") return { ...remaining, blocks };
  const index = blocks.findIndex((block) => block.id === message.blockId);
  if (index >= 0 && blocks.slice(index + 1).some((block) =>
    block.role === "user" && block.startedAt != null,
  )) {
    // Provider events bind to the last delivered prompt. A retry started
    // after this bubble was queued, so promote it after that retry.
    blocks.push(...blocks.splice(index, 1));
  }
  return { ...appended, blocks };
}

export function anteMessageDeliveries(
  session: Session,
): ReadonlyMap<string, MessageDelivery> {
  return new Map(
    (session.queuedMessages ?? [])
      .filter((message) => !message.anteSessionCompletion)
      .map((message) => [
        message.blockId ?? message.id,
        unavailableGroupDraft(message) ? { status: "paused", unavailable: true } : {
          status: message.error
            ? "failed"
            : session.queueStatus === "paused"
              ? "paused"
              : "pending",
          ...(message.error ? { error: message.error } : {}),
        },
      ]),
  );
}

/** Ready reports deliver in the background; only waiting or failed ones need a queue row. */
export function visibleAnteCompletionMessages(
  session: Session,
): QueuedMessage[] {
  const ready = canDispatchQueuedHead(session);
  return (session.queuedMessages ?? []).filter(
    (message) => !!message.anteSessionCompletion && (!ready || !!message.error),
  );
}

const legacyBubbles = new WeakMap<QueuedMessage, Block>();
/** Older queues had no bubble; pending pasted images also need their saved bytes. */
export function antePendingTranscriptBlocks(
  session: Session,
  blocks: Block[],
): Block[] {
  const messages = session.queuedMessages?.filter(
    (message) => !message.anteSessionCompletion,
  );
  if (!messages?.length) return blocks;
  const byBlock = new Map(
    messages.map((message) => [message.blockId ?? message.id, message]),
  );
  let changed = false;
  const visible = blocks.map((block) => {
    const message = byBlock.get(block.id);
    if (
      !message ||
      !message.attachments.some(
        (file) =>
          file.data &&
          !block.attachments?.some(
            (saved) => saved.id === file.id && saved.data === file.data,
          ),
      )
    )
      return block;
    changed = true;
    return { ...block, attachments: displayAttachments(message.attachments) };
  });
  for (const message of messages) {
    if (message.blockId || blocks.some((block) => block.id === message.id))
      continue;
    let bubble = legacyBubbles.get(message);
    if (!bubble) {
      const preview = enqueueAnteMessage(
        { ...session, blocks: [], queuedMessages: undefined },
        message,
      );
      bubble = preview.blocks[0];
      legacyBubbles.set(message, bubble);
    }
    visible.push(bubble);
    changed = true;
  }
  return changed ? visible : blocks;
}
