import { previousAnteRoute } from "@/features/connection/anteIdentity";
import Storage from "expo-sqlite/kv-store";

import { lastPlaceKey } from "@/features/connection/hostKeys";
import { hostWrite, leaseFor, onHostClosed } from "@/features/connection/hostWrites";

/** Where the user last was: a project or an ante, opened again at launch. */
export type Place = { kind: "project" | "ante"; id: string };

// Per desktop, since each has its own projects and antes.
const storageKey = lastPlaceKey;
/** The last place written, so revisiting it writes nothing. Dropped when the desktop is forgotten. */
const written = new Map<string, string>();
onHostClosed((desktop) => written.delete(desktop));

export function readLastPlace(desktop: string | undefined): Place | null {
  if (!desktop) return null;
  try {
    const raw = Storage.getItemSync(storageKey(desktop));
    const place = raw ? (JSON.parse(raw) as { kind?: unknown; id?: unknown }) : null;
    const kind = place?.kind === previousAnteRoute ? "ante" : place?.kind;
    return (kind === "project" || kind === "ante") && typeof place?.id === "string"
      ? { kind, id: place.id }
      : null;
  } catch {
    return null;
  }
}

export function rememberPlace(desktop: string | undefined, place: Place) {
  if (!desktop) return;
  const value = JSON.stringify(place);
  if (written.get(desktop) === value) return;
  // Refused while the desktop is being forgotten (hostWrites.ts).
  if (hostWrite(leaseFor(desktop), () => Storage.setItem(storageKey(desktop), value))) written.set(desktop, value);
}
