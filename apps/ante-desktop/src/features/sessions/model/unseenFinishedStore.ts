import { announceStored, readInPart, storeItem } from "../../../shared/lib/storedChange";

/** Chats that finished and were not looked at yet, shared by all windows and kept across restarts. */
export const UNSEEN_FINISHED_KEY = "ante-desktop.unseenFinished";

const MAX_ENTRIES = 200;
/** A deleted chat is never looked at, so its mark ends by itself. */
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type Entry = { id: string; at: number };

function isEntry(value: unknown): value is Entry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<Entry>;
  return typeof entry.id === "string" && !!entry.id && Number.isFinite(entry.at);
}

function readEntries(now: number): Entry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(UNSEEN_FINISHED_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    // Expired entries are dropped on purpose, so only the unreadable ones count as lost.
    return readInPart(UNSEEN_FINISHED_KEY, parsed, parsed.filter(isEntry)).filter(
      (entry) => now - entry.at < MAX_AGE_MS,
    );
  } catch {
    return [];
  }
}

export function loadUnseenFinished(now = Date.now()): Set<string> {
  return new Set(readEntries(now).map((entry) => entry.id));
}

/**
 * Applies one window's changes to what is stored now, so that windows do not
 * undo each other's. Writes only when that changes something. False when it
 * could not be saved.
 */
export function applyUnseenDelta(
  added: Iterable<string>,
  removed: Iterable<string>,
  now = Date.now(),
): boolean {
  const fresh = new Set(added);
  const gone = new Set(removed);
  const entries = readEntries(now);
  if (!fresh.size && !entries.some((entry) => gone.has(entry.id))) return true;
  const next = [
    ...entries.filter((entry) => !gone.has(entry.id) && !fresh.has(entry.id)),
    ...[...fresh].map((id) => ({ id, at: now })),
  ].slice(-MAX_ENTRIES);
  try {
    storeItem(UNSEEN_FINISHED_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  announceStored(UNSEEN_FINISHED_KEY);
  return true;
}
