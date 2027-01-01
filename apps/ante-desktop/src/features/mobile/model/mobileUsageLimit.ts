import type { Session } from "../../sessions/model/session";
import { afterSubmit } from "./afterSubmit";
import { validateMobileUsageLimit } from "../../sessions/model/usageLimit";

/** The command boundary holds the session lock until the desktop action accepts or fails. */
export async function recoverMobileUsage(options: {
  session: Session | undefined;
  token: unknown;
  automatic: boolean;
  enabled: unknown;
  pending: Set<string>;
  resume: (id: string, phoneTriggered?: boolean) => Promise<boolean>;
  setAutomatic: (id: string, enabled: boolean, phoneTriggered?: boolean) => void;
}): Promise<void> {
  const { session, automatic, pending } = options;
  if (!session || session.worktreeRemoved)
    throw new Error("Session is no longer available");
  if (automatic && typeof options.enabled !== "boolean")
    throw new Error("Choose whether to resume at reset");
  validateMobileUsageLimit(session, options.token, automatic);
  if (pending.has(session.id))
    throw new Error(
      "Continuation is already in progress. Wait for the session to refresh.",
    );
  pending.add(session.id);
  try {
    if (automatic) options.setAutomatic(session.id, options.enabled as boolean, true);
    // Only the resume itself is past the point of no return; the validation above stays coded (RC4-F1).
    else if (!(await afterSubmit(() => options.resume(session.id, true))))
      throw new Error(
        "Desktop could not continue this session. Check it on desktop and try again.",
      );
  } finally {
    pending.delete(session.id);
  }
}
