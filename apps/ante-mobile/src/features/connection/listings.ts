/**
 * The desktop's lists of what it has (the workspace poll, a conversation's models), numbered as they
 * are asked for, so a pick made on the phone can tell a list asked for after the desktop made it from
 * one asked for before. In memory only.
 */
let asked = 0;
const listeners = new Set<(list: number, conversations: readonly string[]) => void>();

/** Numbers a list as it is asked for. */
export const askList = () => ++asked;
/** How many lists have been asked for so far. */
export const listsAsked = () => asked;

/** List `list` arrived and is shown, saying what `conversations` run with: the workspace's sessions,
 *  or an Ante's own models. */
export function listed(list: number, conversations: readonly string[]) {
  listeners.forEach((listener) => listener(list, conversations));
}

export function onListed(listener: (list: number, conversations: readonly string[]) => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
