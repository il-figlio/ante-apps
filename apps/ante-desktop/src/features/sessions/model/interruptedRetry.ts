import { lastTurn } from "./cutShort";
import type { Block, Session } from "./session";
import { resendOf, type Resend } from "./turnIntent";

/**
 * The message that Retry sends: the one that started the chat's last turn, which is the turn a notice after it is
 * about. Whoever writes such a notice asks here too. None for a turn the app started, such as a report on finished
 * work: it is not on the screen, and the message before it has been answered.
 */
export function turnToRetry(session: Session): Block | undefined {
  const block = session.blocks[lastTurn(session)];
  return block?.internal ? undefined : block;
}

/**
 * What "Retry" re-sends after the harness died mid-turn, only when an interruption notice follows it (so a stale
 * button never re-runs an older turn). `noticeId`: the notice that offers it. The app never resends on its own.
 */
export function interruptedRetryPrompt(
  session: Session,
): (Resend & { noticeId: string }) | undefined {
  const user = turnToRetry(session);
  if (!user) return undefined;
  const notice = session.blocks.slice(session.blocks.indexOf(user) + 1).filter((block) => block.role === "system" && block.interrupted).pop();
  if (!notice) return undefined;
  return { ...resendOf(session, user), noticeId: notice.id };
}

/**
 * The session as Retry leaves it: the interruption notice is dropped (so the
 * button cannot fire twice) and a queue the interruption paused is set to
 * "resuming", which becomes "active" once the retried turn ends. The queued
 * messages then follow the retried prompt instead of replacing it.
 */
export function withInterruptedRetryApplied(session: Session): Session {
  const resume =
    session.queueStatus === "paused" &&
    (session.queuePauseReason === "harness" || !session.queuePauseReason) &&
    !!session.queuedMessages?.length;
  return {
    ...session,
    blocks: session.blocks.filter(
      (block) => !(block.role === "system" && block.interrupted),
    ),
    ...(resume ? { queueStatus: "resuming" as const, queuePauseReason: undefined } : {}),
  };
}
