import { useMemo, useSyncExternalStore } from "react";
import {
  announceStored,
  storeItem,
  subscribeStored,
} from "../../../shared/lib/storedChange";

import { ROAM_OPTIONS, type RoamAppearance, type RoamKey } from "./roamSchema";
export { ROAM_OPTIONS, type RoamAppearance, type RoamKey } from "./roamSchema";

const KEY = "ante-desktop.roamAppearance";
export const ROAM_HISTORY_LIMIT = 20;

export const ROAM_DEFAULTS: RoamAppearance = {
  width: "reading",
  spacing: "compact",
  sidebar: "left",
  text: "standard",
  tabs: "standard",
  composer: "standard",
  pin: "none",
};
const labels: Record<RoamKey, string> = {
  width: "Chat width",
  spacing: "Spacing",
  sidebar: "Sidebar",
  text: "Chat text",
  tabs: "Tabs",
  composer: "Composer",
  pin: "Pinned shortcut",
};
const fields = Object.keys(ROAM_OPTIONS) as RoamKey[];

type Entry = { at: number; layout: RoamAppearance };
export type RoamSnapshot = {
  raw: string | null;
  layout: RoamAppearance;
  history: Entry[];
  newer?: boolean;
};

export function roamChanges(before: RoamAppearance, after: RoamAppearance) {
  return fields
    .filter((key) => before[key] !== after[key])
    .map((key) => {
      const options: Record<string, string> = ROAM_OPTIONS[key];
      return {
        key,
        label: labels[key],
        before: options[before[key]],
        after: options[after[key]],
      };
    });
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Reject an entire mixed suggestion rather than show a misleading partial preview. */
export function validRoamPatch(
  value: unknown,
): value is Partial<RoamAppearance> {
  if (!record(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.length <= fields.length &&
    entries.every(
      ([key, selected]) =>
        Object.prototype.hasOwnProperty.call(ROAM_OPTIONS, key) &&
        typeof selected === "string" &&
        Object.prototype.hasOwnProperty.call(
          ROAM_OPTIONS[key as RoamKey],
          selected,
        ),
    )
  );
}
function validLayout(value: unknown): value is RoamAppearance {
  return validRoamPatch(value) && Object.keys(value).length === fields.length;
}

function readRaw() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function decode(raw: string | null): RoamSnapshot {
  const defaults = { raw, layout: ROAM_DEFAULTS, history: [] };
  if (!raw) return defaults;
  // Read the first Roam release's width-spacing pair without writing on launch.
  if (/^(reading|wide)-(compact|roomy)$/.test(raw)) {
    const [width, spacing] = raw.split("-") as [
      RoamAppearance["width"],
      RoamAppearance["spacing"],
    ];
    return { ...defaults, layout: { ...ROAM_DEFAULTS, width, spacing } };
  }
  if (raw.length > 16000) return { ...defaults, newer: true };
  try {
    const saved: unknown = JSON.parse(raw);
    if (!record(saved)) return defaults;
    if (saved.version !== 1) return { ...defaults, newer: true };
    if (!validLayout(saved.layout)) return defaults;
    const history: Entry[] = [];
    if (Array.isArray(saved.history)) {
      for (const entry of saved.history.slice(0, ROAM_HISTORY_LIMIT)) {
        if (
          record(entry) &&
          typeof entry.at === "number" &&
          Number.isSafeInteger(entry.at) &&
          entry.at > 0 &&
          entry.at < 8640000000000000 &&
          validLayout(entry.layout)
        ) {
          history.push({ at: entry.at, layout: entry.layout });
        }
      }
    }
    return { raw, layout: saved.layout, history };
  } catch {
    return defaults;
  }
}

export function readRoamSnapshot() {
  return decode(readRaw());
}

function subscribe(changed: () => void) {
  return subscribeStored(KEY, changed);
}
const inactive = () => null;
const noopSubscribe = () => () => {};

export function useRoamSnapshot(enabled = true) {
  const raw = useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? readRaw : inactive,
    inactive,
  );
  return useMemo(() => decode(raw), [raw]);
}

export function useRoamAppearance(enabled = true): RoamAppearance {
  return useRoamSnapshot(enabled).layout;
}

export type SaveResult = "saved" | "stale" | "failed" | "unchanged";

// One write records the new layout and the complete previous state together.
// No requests, project names, paths, or provider responses are retained.
export function saveRoamAppearance(
  layout: RoamAppearance,
  expected?: string | null,
): SaveResult {
  if (!validLayout(layout)) return "failed";
  try {
    const current = decode(localStorage.getItem(KEY));
    if (expected !== undefined && current.raw !== expected) return "stale";
    if (current.newer) return "failed";
    if (!roamChanges(current.layout, layout).length) return "unchanged";
    const previous = { at: Date.now(), layout: current.layout };
    storeItem(
      KEY,
      JSON.stringify({
        version: 1,
        layout,
        history: [
          previous,
          ...current.history.slice(0, ROAM_HISTORY_LIMIT - 1),
        ],
      }),
    );
  } catch {
    return "failed";
  }
  announceStored(KEY);
  return "saved";
}
