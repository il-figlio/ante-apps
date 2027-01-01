import { createContext, useContext } from "react";
import type { RoamAppearance } from "./roamAppearance";

export type RoamEntry = {
  fromChat: (request: string) => void;
  ask: (request?: string) => void;
  history: () => void;
  preview: (layout: RoamAppearance) => void;
};

// Only the main Roam workspace supplies these gestures. No command is
// available to plugins, transcript blocks, background sessions or the phone.
export const RoamEntryContext = createContext<RoamEntry | null>(null);
export function useRoamEntry() {
  return useContext(RoamEntryContext);
}
