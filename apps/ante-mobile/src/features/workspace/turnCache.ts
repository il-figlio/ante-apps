import Storage from "expo-sqlite/kv-store";

import { turnsIndexKey, turnsKey } from "@/features/connection/hostKeys";
import { hostWrite, type HostLease } from "@/features/connection/hostWrites";
import type { Turn } from "./types";

/** Conversations whose latest turns are kept on the phone, so one opened
 *  again after a restart shows at once while its watch reopens. */
export const CACHED_CONVERSATIONS = 12;

export async function readCachedTurns(desktop: string, id: string): Promise<Turn[] | null> {
  try {
    const saved = await Storage.getItem(turnsKey(desktop, id));
    const turns = saved ? JSON.parse(saved) : null;
    return Array.isArray(turns) ? turns : null;
  } catch {
    return null;
  }
}

/**
 * Keeps a conversation's latest `tail` turns, the most recent conversations only. The whole
 * read-modify-write runs under `lease` (the pairing the watch started under): refused once that desktop
 * is forgotten or paired again, and waited for before "Forget this desktop" deletes anything.
 */
export async function writeCachedTurns(
  desktop: string,
  id: string,
  turns: Turn[],
  tail: number,
  lease: HostLease | null,
) {
  // Its own local echo is not the desktop's.
  const kept = turns.filter((turn) => !turn.id.startsWith("pending:")).slice(-tail);
  if (kept.length === 0) return;
  try {
    await hostWrite(lease, async () => {
      const saved = await Storage.getItem(turnsIndexKey(desktop));
      const index: string[] = saved ? JSON.parse(saved) : [];
      const next = [id, ...index.filter((other) => other !== id)];
      // allSettled, not all: one failing write must not end the fenced operation while its siblings are
      // still writing, or Forget would stop waiting for them and they could land after the erase.
      const results = await Promise.allSettled([
        Storage.setItem(turnsKey(desktop, id), JSON.stringify(kept)),
        Storage.setItem(turnsIndexKey(desktop), JSON.stringify(next.slice(0, CACHED_CONVERSATIONS))),
        ...next.slice(CACHED_CONVERSATIONS).map((old) => Storage.removeItem(turnsKey(desktop, old))),
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
  } catch {
    // A cache only; the watch brings the turns either way.
  }
}
