import { isBlankSession, isDisposableSession } from "../../projects/model/projectReturn";
import { sessionDisplayTitle, type Session } from "./session";

/** Chats without a message that hold something not sent yet. Nothing saves them, so what is in them goes when they close. */
export function unsentChats(sessions: readonly Session[], ids: Iterable<string>): Session[] {
  const closing = new Set(ids);
  return sessions.filter((session) => closing.has(session.id) && isBlankSession(session) && !isDisposableSession(session));
}

export function unsentQuestion(chats: readonly Session[]): string {
  return chats.length === 1
    ? `Close “${sessionDisplayTitle(chats[0].title, chats[0].harness)}” without sending? What you wrote or attached there was never sent and will be lost.`
    : `Close ${chats.length} conversations without sending? What you wrote or attached there was never sent and will be lost.`;
}

/**
 * Asks once for all of them, then asks what `rest` asks (files, terminals). A chat that got its text meanwhile is asked
 * about too. On true, close at once.
 */
export async function closingChatsConfirmed(input: {
  unsent: () => Session[];
  ask: (question: string) => Promise<boolean>;
  rest: () => Promise<boolean>;
}): Promise<boolean> {
  const asked = new Set<string>();
  const open = () => input.unsent().filter((session) => !asked.has(session.id));
  for (;;) {
    const chats = open();
    if (chats.length) {
      if (!(await input.ask(unsentQuestion(chats)))) return false;
      for (const chat of chats) asked.add(chat.id);
    }
    if (!(await input.rest())) return false;
    if (open().length === 0) return true;
  }
}
