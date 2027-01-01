import { invoke } from "@tauri-apps/api/core";
import { listAntes } from "./ante";

/** The owner of a session an Ante may have started when nothing says which one; `UNKNOWN_ANTE` in operator.rs. */
export const UNKNOWN_ANTE = "unknown";

/**
 * Records whose session `sessionId` is before it starts. A habit run is deleted when it ends
 * and its launch card pages out of the Ante's chat, so neither can say so later. A launch that
 * cannot be recorded must not happen: a phone on the local network could then read it.
 */
export function noteSessionLaunch(
  sessionId: string,
  launcherId: string,
  anteId?: string,
): Promise<void> {
  return invoke("session_note_launch", { sessionId, launcherId, anteId });
}

/** The Ante that started each of these sessions, for those one did or may have. */
export async function recordedOwners(
  sessionIds: readonly string[],
): Promise<Map<string, string>> {
  // Only a session started through the app CLI has a launcher.
  const ids = sessionIds.filter((id) => id.startsWith("app-"));
  if (!ids.length) return new Map();
  const antes = listAntes().flatMap(({ id, sessionId }) => (sessionId ? [{ id, sessionId }] : []));
  try {
    return new Map(
      Object.entries(await invoke<Record<string, string>>("session_owners", { antes, sessionIds: ids })),
    );
  } catch (error) {
    // Unread is not unowned: keep them all off the local network until it can be read.
    console.warn("Could not read who started these sessions", error);
    return new Map(ids.map((id) => [id, UNKNOWN_ANTE]));
  }
}
