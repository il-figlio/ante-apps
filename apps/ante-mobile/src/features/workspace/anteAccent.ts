import { previousPreferences } from "@/features/connection/anteIdentity";
import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

import { ACCENTS } from "@/ui/theme";

/** An accent picked for one Ante's chat, or "theme" for the app's own. */
export type AnteAccent = keyof typeof ACCENTS | "theme";

// Kept on this phone, per desktop and Ante, as reactions are.
const KEY = "ante.accents";
let accents: Readonly<Record<string, AnteAccent>> = load();
const listeners = new Set<() => void>();

function load() {
  try {
    return JSON.parse(Storage.getItemSync(KEY) ?? Storage.getItemSync(previousPreferences.accents) ?? "{}") as Record<string, AnteAccent>;
  } catch {
    return {};
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Draws this Ante's chat in `accent`, or back in the app's own for "theme". */
export function setAnteAccent(anteId: string, accent: AnteAccent) {
  const { [anteId]: _, ...rest } = accents;
  accents = accent === "theme" ? rest : { ...rest, [anteId]: accent };
  void Storage.setItem(KEY, JSON.stringify(accents));
  listeners.forEach((listener) => listener());
}

/** The accent picked for this Ante's chat. */
export function useAnteAccent(anteId: string | undefined): AnteAccent {
  return useSyncExternalStore(subscribe, () => (anteId ? accents[anteId] : undefined) ?? "theme");
}
