import { afterSubmit } from "../../mobile/model/afterSubmit";
import { isSaveRefused, readSession, renameClosedChat } from "../data/sessionStore";
import { hasSaveFailure } from "./saveHealth";
import { formatSessionTitle, type Session } from "./session";
import { withSessionClaim } from "./windowSessions";

/**
 * Rejects when the title is not changed, and with an `AfterSubmitError` when it is on the screen but not saved yet:
 * a phone is told what came of it.
 */
export async function renameChat(
  sessionId: string,
  title: string,
  app: { open: (id: string) => Session | undefined; show: (session: Session) => void; persist: (session: Session) => Promise<unknown> },
): Promise<void> {
  const open = app.open(sessionId);
  if (open) {
    if (isSaveRefused(sessionId)) throw new Error("This chat was opened, changed or deleted in another window.");
    const updated = { ...open, title: formatSessionTitle(open.harness, title) };
    app.show(updated);
    return afterSubmit(async () => {
      await app.persist(updated);
      if (isSaveRefused(sessionId) || hasSaveFailure(sessionId))
        throw new Error("The title is changed on the desktop, but it is not saved yet.");
    });
  }
  // Claimed, so the other windows drop the copy they may keep of it, with the old title.
  const renamed = await withSessionClaim(sessionId, async () => {
    const stored = await readSession(sessionId);
    if (!stored) throw new Error("This chat is no longer available.");
    await renameClosedChat(sessionId, formatSessionTitle(stored.harness, title));
    return true;
  });
  if (!renamed) throw new Error("This chat is open in another window. Rename it there.");
}
