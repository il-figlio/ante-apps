import { storeItem } from "../../../shared/lib/storedChange";
import { useSyncExternalStore } from "react";

/**
 * Colour-blind mode for swarm tiles (Settings > Appearance, or the legend's
 * toggle). On, the colours come from the Okabe–Ito palette, which stays
 * distinct with red–green and blue–yellow colour blindness: done is blue,
 * failed vermillion, running sky blue, stalled orange, waiting yellow.
 */
export const SWARM_COLOR_BLIND_KEY = "ante-desktop.swarmColorBlind";
export const SWARM_COLOR_BLIND_CHANGE_EVENT = "ante-desktop:swarm-color-blind-change";

export function loadSwarmColorBlind(): boolean {
  try {
    return localStorage.getItem(SWARM_COLOR_BLIND_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveSwarmColorBlind(on: boolean) {
  try {
    storeItem(SWARM_COLOR_BLIND_KEY, String(on));
  } catch {
    // Storage blocked: lasts for this session only via the event below.
  }
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent<boolean>(SWARM_COLOR_BLIND_CHANGE_EVENT, { detail: on }));
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === SWARM_COLOR_BLIND_KEY) onChange();
  };
  window.addEventListener(SWARM_COLOR_BLIND_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SWARM_COLOR_BLIND_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useSwarmColorBlind(): boolean {
  return useSyncExternalStore(subscribe, loadSwarmColorBlind, () => false);
}

/** What a tile shows: the legend groups states the same way. */
export type SwarmTileKind = "queued" | "running" | "waiting" | "stalled" | "done" | "failed" | "stopped";

/** Okabe–Ito fills. */
export const SWARM_SAFE_FILL: Record<SwarmTileKind, string> = {
  queued: "transparent",
  running: "#56B4E9",
  waiting: "#F0E442",
  stalled: "#E69F00",
  done: "#0072B2",
  failed: "#D55E00",
  stopped: "#999999",
};
