import { discardDraftSessionRecord } from "../data/sessionStore";
import { refusedChat, refusedInto } from "./refusedChats";

/** What `App.tsx` decides about chats that another window has, saved or deleted. Here so that tests can run it. */

/**
 * Why nothing may be started, changed or stopped in the chat from here, or null. Another window may drive its agent
 * by now. With `running`, a turn of this window still runs in it, and may be answered and stopped.
 */
export function refusedReason(id: string, running = false): string | null {
  const chat = refusedChat(id);
  if (!chat || running) return null;
  return `This chat was opened, changed or deleted in another window. ${chat.copyTitle ? `Go on in “${chat.copyTitle}”, or reload` : "Reload"} this window.`;
}

type Known = { has(id: string): boolean };

/** Whether a chat may be read before it is opened. Not one that is here already, or that this read would show too old. */
export function mayReadAhead(id: string, now: { removing: Known; open: readonly { id: string }[]; read: Known; reading: Known }): boolean {
  return (
    !now.removing.has(id) &&
    !now.open.some((chat) => chat.id === id) &&
    !now.read.has(id) &&
    !now.reading.has(id) &&
    // Still being written to by the chat it is a copy of.
    refusedInto(id).length === 0
  );
}

/** Asks before a chat goes that another window changed. The CLI cannot be asked: the deletion fails and says why. */
export function changedChatQuestion(
  origin: string | undefined,
  label: string,
  ask: (text: string) => Promise<boolean>,
): { confirmChanged?: (title: string) => Promise<boolean> } {
  if (origin === "cli") return {};
  return { confirmChanged: (title) => ask(`“${title || label}” was changed in another window. Delete it with what is new in it?`) };
}

/** Removes the record of a chat with nothing left in it, and from the lists only the record that is gone. */
export async function discardRecord(id: string, unlist: (id: string) => void): Promise<void> {
  const gone = await discardDraftSessionRecord(id);
  if (gone !== null) unlist(gone);
}
