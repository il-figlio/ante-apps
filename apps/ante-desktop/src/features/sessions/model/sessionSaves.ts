import type { Session } from "./session";
import { forgetUnsaved, holdUnsaved, needsSave, unsavedChat } from "./unsavedChats";

export const SAVE_DELAY_MS = 650;

/** What the window remembers about saves between two changes. Shared with the code that deletes or moves chats. */
export type SaveMemory = {
  observed: Map<string, Session>;
  /**
   * Chats with a change that waits for its save. Only their ids: a chat kept here would be
   * out of date by the time it is written, and would replace what was saved in between.
   */
  pending: Set<string>;
  lastPersisted: { has(id: string): boolean };
  lastBoundProvider: Map<string, string>;
  lastUserBlock: Map<string, string>;
};

/**
 * Saves chats as they change: at once for a new message, a new provider session or a changed queue,
 * and otherwise when nothing has changed for a moment. A visible chat that is still replying is left to
 * `startStreamCheckpoints` and the end of its turn.
 */
export function startSessionSaves(input: {
  sessions: () => readonly Session[];
  subscribe: (listener: () => void) => () => void;
  visibleIds: () => ReadonlySet<string>;
  /** Being deleted or moved: someone else writes it. */
  skip: (id: string) => boolean;
  shouldPersist: (session: Session) => boolean;
  lastUserBlockId: (session: Session) => string | undefined | null;
  persist: (session: Session) => void;
  /** Nothing is left to save of a chat that was saved. */
  discard: (id: string) => void;
  memory: SaveMemory;
}): () => void {
  const { memory, persist, shouldPersist } = input;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    const due = new Set(memory.pending);
    memory.pending.clear();
    for (const session of input.sessions()) if (due.has(session.id)) persist(session);
  };
  const observe = () => {
    const sessions = input.sessions();
    const visible = input.visibleIds();
    for (const session of sessions) {
      if (input.skip(session.id)) continue;
      const previous = memory.observed.get(session.id);
      if (previous === session) continue;
      memory.observed.set(session.id, session);
      const queueChanged =
        previous?.queuedMessages !== session.queuedMessages ||
        previous?.queueStatus !== session.queueStatus;
      const newlyBound =
        !!session.providerSessionId &&
        memory.lastBoundProvider.get(session.id) !== session.providerSessionId;
      const lastUserId = input.lastUserBlockId(session);
      const newUserTurn = !!lastUserId && memory.lastUserBlock.get(session.id) !== lastUserId;
      if (newlyBound && session.providerSessionId)
        memory.lastBoundProvider.set(session.id, session.providerSessionId);
      if (newUserTurn && lastUserId) memory.lastUserBlock.set(session.id, lastUserId);
      if (!shouldPersist(session)) {
        forgetUnsaved(session.id);
        memory.pending.delete(session.id);
        // It was saved for its queue alone, which is empty now: the message would come back.
        if (previous && shouldPersist(previous) && !previous.blocks.some((block) => block.role === "user"))
          input.discard(session.id);
        continue;
      }
      // From the change on, not from its save: the chat may be closed, or the window left, before that.
      holdUnsaved(session);
      if (newlyBound || newUserTurn || queueChanged) persist(session);
      if (
        !session.busy ||
        !visible.has(session.id) ||
        newlyBound ||
        newUserTurn ||
        !memory.lastPersisted.has(session.id)
      )
        memory.pending.add(session.id);
    }
    const live = new Set(sessions.map((session) => session.id));
    for (const id of memory.observed.keys()) {
      if (live.has(id)) continue;
      memory.observed.delete(id);
      memory.pending.delete(id);
      if (!input.skip(id) && needsSave(id)) persist(unsavedChat(id)!);
    }
    if (memory.pending.size === 0) return;
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY_MS);
  };
  observe();
  const unsubscribe = input.subscribe(observe);
  return () => {
    unsubscribe();
    clearTimeout(timer);
  };
}
