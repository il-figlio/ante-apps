import { isWaiting } from "./waitingMessage";
import type { Session } from "./session";

/** Why a chat is held. Deleting and resetting end it; from the others it comes out as it is by then. */
export type HoldKind = "delete" | "reset" | "archive" | "worktree" | "move";

export type ChatHold = {
  ids: ReadonlySet<string>;
  add(id: string): void;
  /** Whoever took it calls this in a `finally`. More than once does nothing. */
  release(): void;
};

/**
 * Which chats of this window are being removed or moved. One rule for all of them:
 *
 * - A held chat, and one with a message on its way (`waitingMessage.ts`), stays in memory, tab or not: the operation
 *   goes on with it, and what is put in it meanwhile is not on the disk yet.
 * - A chat that ends takes nothing new. Whoever sends or saves something there is told, and keeps the text.
 * - A hold belongs to the operation that took it, which releases it however it ends. Then the chat is saved.
 */
export function createChatHolds(released: (ids: ReadonlySet<string>) => void) {
  const holds = new Set<{ kind: HoldKind; ids: Set<string>; target?: string }>();
  const some = (id: string, is: (kind: HoldKind) => boolean) => [...holds].some((hold) => hold.ids.has(id) && is(hold.kind));
  const moving = { has: (id: string) => some(id, (kind) => kind === "move") };
  const removing = { has: (id: string) => some(id, (kind) => kind !== "move") };
  const held = { has: (id: string) => some(id, () => true) };
  return {
    /** `target`: the worktree a chat moves to. */
    take(kind: HoldKind, ids: Iterable<string>, target?: string): ChatHold {
      const hold = { kind, ids: new Set(ids), target };
      holds.add(hold);
      return {
        ids: hold.ids,
        add: (id) => void hold.ids.add(id),
        release: () => {
          if (holds.delete(hold)) released(hold.ids);
        },
      };
    },
    moving,
    removing,
    held,
    targets: () => [...holds].flatMap((hold) => hold.target ?? []),
    /** What to tell whoever puts something new in a chat that is about to end. */
    refusal(id: string): string | null {
      if (some(id, (kind) => kind === "delete")) return "This chat is being deleted, so nothing can be added to it.";
      if (some(id, (kind) => kind === "reset")) return "This chat is being reset. Try again when that has finished.";
      return null;
    },
    /** The chats that must stay in memory. */
    kept: (sessions: readonly Session[]) =>
      sessions.filter((session) => held.has(session.id) || isWaiting(session)).map((session) => session.id),
  };
}
