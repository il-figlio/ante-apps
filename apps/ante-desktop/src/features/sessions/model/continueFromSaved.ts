import { NEW_SESSION_FROM_SAVED_NOTICE } from "../../../integrations/harness/core/resumeState";
import { lastTurn } from "./cutShort";
import { turnToRetry } from "./interruptedRetry";
import { appendReadyHandoff, buildDeterministicHandoff } from "./handoff";
import type { Session } from "./session";
import { resendOf, type Resend } from "./turnIntent";

/** The action's label, word for word, on the desktop and on the phone. */
export const CONTINUE_FROM_SAVED_LABEL =
  "Continue in a new session with the saved conversation";

/**
 * Whether the session's latest failure is a provider that could not resume its
 * old session while the conversation saved here can seed a new one. Only the
 * failure after the last user turn counts, so an old notice never offers it.
 */
export function canContinueFromSaved(session: Session): boolean {
  if (session.busy) return false;
  const start = lastTurn(session);
  return session.blocks
    .slice(Math.max(0, start + 1))
    .some((block) => block.resumeMissing?.savedContext === true);
}

/**
 * The session as "Continue in a new session with the saved conversation" leaves
 * it, and the prompt to send next:
 *  - the provider session ID is dropped, so the next turn starts a new runtime
 *    session (nothing of the old process, provider session or files is reused);
 *  - the saved conversation is queued as a handoff brief, which the next turn
 *    delivers to the new session (the same path a provider switch uses);
 *  - a notice says plainly that this is a new session;
 *  - the offer is cleared so it cannot be taken twice.
 * `retry` is the prompt of the turn that failed, re-sent as the new session's first turn.
 * Returns undefined when there is nothing to continue from.
 */
export function continueFromSaved(session: Session):
  | { session: Session; retry?: Resend }
  | undefined {
  if (!canContinueFromSaved(session)) return undefined;
  const start = lastTurn(session);
  // The turn that failed. One of the app's own is not sent again: nobody saw it, and the message before it was answered.
  const user = turnToRetry(session);
  // The brief covers the conversation before the prompt that is re-sent.
  const before: Session = {
    ...session,
    blocks: user ? session.blocks.slice(0, start) : session.blocks,
  };
  const brief = buildDeterministicHandoff(before);
  const cleared: Session = {
    ...session,
    providerSessionId: undefined,
    context: undefined,
    blocks: session.blocks.map((block) =>
      block.resumeMissing ? { ...block, resumeMissing: undefined } : block,
    ),
  };
  const seeded = appendReadyHandoff(cleared, session.harness, session.harness, brief);
  const next: Session = {
    ...seeded,
    blocks: [
      ...seeded.blocks,
      {
        id: crypto.randomUUID(),
        role: "system",
        text: NEW_SESSION_FROM_SAVED_NOTICE,
      },
    ],
  };
  return {
    session: next,
    ...(user && (user.text.trim() || user.attachments?.length || user.noteCard?.body)
      ? { retry: resendOf(session, user) }
      : {}),
  };
}
