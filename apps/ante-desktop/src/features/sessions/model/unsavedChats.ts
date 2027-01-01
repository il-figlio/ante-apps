import { clearSaveFailure } from "./saveHealth";
import type { Session } from "./session";

/**
 * The newest copy of every chat that has changes not on disk yet, from the change until a write of that copy, or
 * of a newer one, succeeds. Whoever opens a chat reads it here first: a chat can be closed while its save is
 * under way or has failed, and what is on disk is then an older one. Has no limit, unlike the cache of closed
 * chats: dropping one would lose it. It holds references, not copies.
 */
const unsaved = new Map<string, { session: Session; order: number }>();
/** When each copy was first seen: a write tells by it whether what is held is still newer. */
const orders = new WeakMap<Session, number>();
const saving = new Map<Promise<unknown>, { id: string; order: number }>();
let last = 0;
let onHeld: (id: string) => void = () => undefined;

/** `listener` hears of each chat that has something unsaved now and had not before. */
export function watchHeld(listener: (id: string) => void): void {
  onHeld = listener;
}

/** Later than every copy seen so far. */
export const laterThanAll = (): number => ++last;

export function orderOf(session: Session): number {
  let order = orders.get(session);
  if (order === undefined) orders.set(session, (order = ++last));
  return order;
}

/** `session` has changes. An older copy than the one held does not replace it. */
export function holdUnsaved(session: Session): void {
  const order = orderOf(session);
  const held = unsaved.get(session.id);
  if (!held || order >= held.order) unsaved.set(session.id, { session, order });
  if (!held) onHeld(session.id);
}

/** `session` is on disk. What changed after it stays. */
export function noteSaved(session: Session): void {
  const held = unsaved.get(session.id);
  if (held && held.order > orderOf(session)) return;
  unsaved.delete(session.id);
  clearSaveFailure(session.id);
}

/** Deleted, or nothing of it is ever saved. */
export function forgetUnsaved(id: string): void {
  unsaved.delete(id);
  clearSaveFailure(id);
}

export function unsavedChat(id: string): Session | undefined {
  return unsaved.get(id)?.session;
}

export function unsavedChats(): Session[] {
  return [...unsaved.values()].map((held) => held.session);
}

/**
 * What the app changes about closed chats on disk, such as their folder, it changes here too. Gives the changed
 * ones, to be saved: a write of the copy before may still be under way.
 */
export function updateUnsaved(change: (session: Session) => Session): Session[] {
  return unsavedChats().flatMap((session) => {
    const next = change(session);
    if (next === session) return [];
    holdUnsaved(next);
    return [next];
  });
}

/** Counts `save` as a write of `session` until it has settled and its outcome is noted. */
export function trackSaving<T>(session: Session, save: Promise<T>): Promise<T> {
  const tracked = save.finally(() => saving.delete(tracked));
  saving.set(tracked, { id: session.id, order: orderOf(session) });
  return tracked;
}

/** Held, and no write under way would bring it to disk. */
export function needsSave(id: string): boolean {
  const held = unsaved.get(id);
  return !!held && ![...saving.values()].some((write) => write.id === id && write.order >= held.order);
}

export async function savesSettled(): Promise<void> {
  while (saving.size) await Promise.allSettled([...saving.keys()]);
}
