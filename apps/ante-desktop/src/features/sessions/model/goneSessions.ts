import { listSessionsByProject } from "../data/sessionStore";
import { isOpenInAnotherWindow } from "./windowSessions";

/**
 * Which of these chats are gone: open in no other window and, for a project on
 * this computer, not saved in it either. A window's own list can be behind, and
 * it never has the empty chats of other windows. Rejects when that is not known.
 */
export async function findGoneSessions(
  cwd: string,
  ids: string[],
  remote: boolean,
): Promise<string[]> {
  const closed: string[] = [];
  for (const id of ids) {
    if (!(await isOpenInAnotherWindow(id))) closed.push(id);
  }
  if (remote || closed.length === 0) return closed;
  // After the question above: a window that closes a chat saves it first.
  const saved = new Set(
    (await listSessionsByProject(cwd)).map((session) => session.id),
  );
  return closed.filter((id) => !saved.has(id));
}
