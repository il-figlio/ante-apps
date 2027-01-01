import { chatsWithUnsent } from "./unsentDrafts";

export type DeletedChat = { id: string; title: string; busy: boolean };

/** Up to three by name, for a question. */
function named(chats: readonly DeletedChat[]): string {
  const names = chats.slice(0, chats.length > 4 ? 3 : 4).map(({ title }) => `“${title}”`);
  if (chats.length > names.length) names.push(`${chats.length - names.length} more`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
}

/** What a deletion ends or takes along besides the chats themselves, in sentences. Empty when there is nothing. */
export function alsoGone(chats: readonly DeletedChat[]): string {
  const running = chats.filter(({ busy }) => busy);
  const typed = chatsWithUnsent(chats.map(({ id }) => id));
  const written = chats.filter(({ id }) => typed.has(id));
  const said: string[] = [];
  if (chats.length === 1) {
    if (running.length) said.push("Its reply is still running and stops.");
    if (written.length) said.push("What you typed or attached there was never sent and is lost.");
  } else {
    if (running.length) said.push(`${named(running)} ${running.length === 1 ? "is still running and stops" : "are still running and stop"}.`);
    if (written.length) said.push(`What you typed or attached in ${named(written)} was never sent and is lost.`);
  }
  return said.join(" ");
}
