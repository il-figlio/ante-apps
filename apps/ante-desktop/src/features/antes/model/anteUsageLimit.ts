import { CONTINUE_PROMPT } from "../../sessions/model/inFlight";
import { continueIntent } from "../../sessions/model/turnIntent";
import type { Session } from "../../sessions/model/session";
import { sameProviderAccountId } from "../../providers/model/providerAccounts";
import {
  resumeUsageLimitedSession,
  withUsageLimitAccount,
} from "../../sessions/model/usageLimit";
import { enqueueAnteMessage } from "./anteMessaging";
import { resumeOrigin, submissionAuthority } from "./turnOrigin";

/**
 * Retry the existing outbox in order, or continue the stopped work once.
 *
 * `phoneTriggered` is the authority the continuation carries: the phone asked, or the stopped
 * turn was the phone's. `desktopAsked` is who is asking now. They differ when the owner resumes
 * a phone-started turn at the desktop, which may release the outbox; a phone never may.
 */
export function resumeAnteUsageLimit(session: Session, phoneTriggered = false, commandId?: string, desktopAsked = false): Session {
  if (!session.usageLimit || session.busy) return session;
  // A stopped outbox retains its original authority. Never let a phone resume it.
  if (!desktopAsked && (phoneTriggered || session.usageLimit.resumeOrigin === "phone") && session.queuedMessages?.length) return session;
  // The continue message keeps the phone's authority (N3).
  const origin = resumeOrigin(session, phoneTriggered);
  const resumed = resumeUsageLimitedSession(session);
  return resumed.queuedMessages?.length
    ? resumed
    : enqueueAnteMessage(resumed, {
        id: commandId ?? session.usageLimit.resumeCommandId ?? crypto.randomUUID(),
        text: CONTINUE_PROMPT,
        continues: true,
        intent: continueIntent(session),
        attachments: [],
        ...submissionAuthority(session, { origin }),
      });
}

/** Continue under another account, carrying the native transcript when it
 * was copied there, otherwise through a transcript handoff. */
export function switchAnteUsageLimitAccount(
  session: Session,
  accountId: string,
  carried = false,
  phoneTriggered = false,
  desktopAsked = false,
): Session {
  if (
    !session.usageLimit ||
    session.busy ||
    sameProviderAccountId(session.providerAccountId, accountId)
  )
    return session;
  return resumeAnteUsageLimit(
    withUsageLimitAccount(session, accountId, carried),
    phoneTriggered,
    undefined,
    desktopAsked,
  );
}
