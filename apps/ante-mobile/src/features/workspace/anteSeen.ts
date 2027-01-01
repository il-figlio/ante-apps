import Storage from "expo-sqlite/kv-store";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { anteSeenKey, previousAnteSeenKey } from "@/features/connection/hostKeys";
import { hostWrite, leaseFor, onHostClosed } from "@/features/connection/hostWrites";

import type { Ante } from "./types";

// What the user last saw of each ante, per desktop: its activity then, so a
// reply that came after reads as new. Kept on the phone, as the desktop sends
// no count of its own.
type Seen = Readonly<Record<string, string>>;

const storageKey = anteSeenKey;
let loadedFor: string | undefined;
let seen: Seen = {};
const listeners = new Set<() => void>();
// A forgotten desktop's marks are dropped from memory too, so no later save puts them back.
onHostClosed((desktop) => {
  if (desktop !== loadedFor) return;
  loadedFor = undefined;
  seen = {};
  listeners.forEach((listener) => listener());
});

function load(desktop: string | undefined) {
  if (!desktop || desktop === loadedFor) return;
  loadedFor = desktop;
  try {
    seen = JSON.parse(Storage.getItemSync(storageKey(desktop)) ?? Storage.getItemSync(previousAnteSeenKey(desktop)) ?? "{}") as Seen;
  } catch {
    seen = {};
  }
}

function save(next: Seen) {
  const desktop = loadedFor;
  // Refused while the desktop is being forgotten (hostWrites.ts): then nothing changes, in memory either.
  if (desktop && !hostWrite(leaseFor(desktop), () => Storage.setItem(storageKey(desktop), JSON.stringify(next))))
    return;
  seen = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** An ante's last reply, as far as the phone can tell; null when it can't,
 *  as when the desktop sends no message for a conversation it hasn't open. */
function activity(ante: Ante) {
  return ante.lastMessage || ante.lastActiveAt
    ? `${ante.lastActiveAt}\n${ante.lastMessage}`
    : null;
}

/** Marks the ante's latest as seen, as its chat shows it. */
export function markAnteSeen(desktop: string | undefined, ante: Ante) {
  load(desktop);
  const now = activity(ante);
  if (now !== null && seen[ante.id] !== now) save({ ...seen, [ante.id]: now });
}

/** Marks the ante's latest as not seen, so it reads as new until opened again. */
export function markAnteUnread(desktop: string | undefined, ante: Ante) {
  load(desktop);
  if (seen[ante.id] !== "") save({ ...seen, [ante.id]: "" });
}

/**
 * The antes with a reply the user hasn't seen. One seen for the first time
 * counts as seen, so a new phone doesn't open to every ante marked; one still
 * working has nothing finished to show yet.
 */
export function useUnreadAntes(desktop: string | undefined, antes: Ante[]): Set<string> {
  load(desktop);
  const current = useSyncExternalStore(subscribe, () => seen);
  useEffect(() => {
    const fresh = antes.filter((ante) => !(ante.id in seen) && activity(ante) !== null);
    if (fresh.length)
      save({ ...seen, ...Object.fromEntries(fresh.map((ante) => [ante.id, activity(ante)!])) });
  }, [antes]);
  return useMemo(
    () =>
      new Set(
        antes
          .filter((ante) => {
            if (ante.status === "working") return false;
            if (ante.unread > 0) return true;
            const now = activity(ante);
            return now !== null && ante.id in current && current[ante.id] !== now;
          })
          .map((ante) => ante.id),
      ),
    [antes, current],
  );
}
