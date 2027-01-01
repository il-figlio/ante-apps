import { readInPart, storeItem } from "../../../shared/lib/storedChange";
import { useSyncExternalStore } from "react";
import type { PluginInfo } from "./plugins";

/**
 * The user's arrangement of the sidebar's view links: an order, display-name
 * overrides and hidden entries, all keyed by a stable id, never by the label
 * (a label is editable, so it cannot be an identity). Built-in views use
 * `nav:<view>`; an extension's panel uses `plugin:<pluginId>/<panelId>`.
 * Renaming or reordering changes only what is shown: what a link opens and
 * what the extension may do come from the id.
 */
export type NavPrefs = {
  /** Entry ids, first to last. Entries not listed keep their default place after the listed ones. */
  order: string[];
  /** Display name per entry id. Absent: the entry's own title. */
  names: Record<string, string>;
  /** Entry ids hidden from the sidebar. Hiding is navigation only: the view and its extension are untouched. */
  hidden: string[];
};

export const EMPTY_NAV_PREFS: NavPrefs = { order: [], names: {}, hidden: [] };
export const NAV_PREFS_KEY = "ante.navPrefs.v1";
export const NAV_NAME_MAX = 40;

export const builtinNavId = (view: string) => `nav:${view}`;
export const pluginNavId = (pluginId: string, panelId: string) =>
  `plugin:${pluginId}/${panelId}`;

const cleanName = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim().slice(0, NAV_NAME_MAX);
  return name || null;
};

/** Reads whatever was stored; anything malformed is dropped, never thrown. */
export function parseNavPrefs(raw: unknown): NavPrefs {
  if (!raw || typeof raw !== "object") return EMPTY_NAV_PREFS;
  const value = raw as Record<string, unknown>;
  const ids = (list: unknown) =>
    Array.isArray(list)
      ? [...new Set(list.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
  const names: Record<string, string> = {};
  if (value.names && typeof value.names === "object")
    for (const [id, name] of Object.entries(value.names)) {
      const clean = cleanName(name);
      if (clean) names[id] = clean;
    }
  return { order: ids(value.order), names, hidden: ids(value.hidden) };
}

export type NavEntry = { id: string; label: string };

/** Applies order and names. Hidden entries are kept (with `hidden`) so a settings list can still show them. */
export function applyNavPrefs<T extends NavEntry>(
  entries: readonly T[],
  prefs: NavPrefs,
): (T & { hidden: boolean })[] {
  const rank = new Map(prefs.order.map((id, index) => [id, index]));
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const ra = rank.get(a.entry.id);
      const rb = rank.get(b.entry.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.index - b.index;
    })
    .map(({ entry }) => ({
      ...entry,
      label: prefs.names[entry.id] ?? entry.label,
      hidden: prefs.hidden.includes(entry.id),
    }));
}

/** The visible entries only, in the user's order, for the sidebar. */
export const visibleNavEntries = <T extends NavEntry>(
  entries: readonly T[],
  prefs: NavPrefs,
): (T & { hidden: boolean })[] =>
  applyNavPrefs(entries, prefs).filter((entry) => !entry.hidden);

/** Moves `id` by `delta` places in the current display order of `ids`. */
export function moveNavEntry(
  prefs: NavPrefs,
  ids: readonly string[],
  id: string,
  delta: number,
): NavPrefs {
  const current = applyNavPrefs(
    ids.map((entryId) => ({ id: entryId, label: entryId })),
    prefs,
  ).map((entry) => entry.id);
  const from = current.indexOf(id);
  if (from < 0) return prefs;
  const to = Math.max(0, Math.min(current.length - 1, from + delta));
  if (to === from) return prefs;
  current.splice(to, 0, current.splice(from, 1)[0]);
  return { ...prefs, order: current };
}

/** Sets a display name; a blank name (or the entry's own title) clears the override. */
export function renameNavEntry(prefs: NavPrefs, id: string, name: string, ownTitle?: string): NavPrefs {
  const clean = cleanName(name);
  const { [id]: _removed, ...rest } = prefs.names;
  if (!clean || clean === ownTitle) return { ...prefs, names: rest };
  return { ...prefs, names: { ...rest, [id]: clean } };
}

export function setNavEntryHidden(prefs: NavPrefs, id: string, hidden: boolean): NavPrefs {
  const rest = prefs.hidden.filter((entry) => entry !== id);
  return { ...prefs, hidden: hidden ? [...rest, id] : rest };
}

// ---------------------------------------------------------------------------
// Four different reasons an extension's link is not in the sidebar.

export type NavAbsence =
  /** The user hid the link. The extension is installed, enabled and unaffected. */
  | "hidden"
  /** The extension is installed but turned off, so it has no link. */
  | "disabled"
  /** The extension has no usable copy to run (invalid, replaced or untrusted). */
  | "inactive"
  /** The extension is not installed: a stored arrangement refers to an id the catalog lacks. */
  | "uninstalled";

export const NAV_ABSENCE_LABEL: Record<NavAbsence, string> = {
  hidden: "Hidden from sidebar",
  disabled: "Disabled",
  inactive: "Not active",
  uninstalled: "Not installed",
};

/**
 * Why the link for a nav entry id is missing, or null when it is shown.
 * A stopped service is not here: it is the server's state, shown by
 * `serviceDot`, and the link stays.
 */
export function navAbsence(
  id: string,
  plugins: readonly PluginInfo[],
  prefs: NavPrefs,
): NavAbsence | null {
  const match = /^plugin:([^/]+)\/(.+)$/.exec(id);
  if (!match) return prefs.hidden.includes(id) ? "hidden" : null;
  const plugin = plugins.find((p) => p.id === match[1]);
  if (!plugin) return "uninstalled";
  if (!plugin.enabled) return "disabled";
  if (!plugin.active) return "inactive";
  return prefs.hidden.includes(id) ? "hidden" : null;
}

// ---------------------------------------------------------------------------
// Storage

const EVENT = "ante:navprefschange";
let cached: { raw: string | null; prefs: NavPrefs } | null = null;
let unsaved: NavPrefs | null = null;

export function loadNavPrefs(): NavPrefs {
  if (unsaved) return unsaved;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(NAV_PREFS_KEY);
  } catch {
    return EMPTY_NAV_PREFS;
  }
  if (cached && cached.raw === raw) return cached.prefs;
  let prefs = EMPTY_NAV_PREFS;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed) prefs = readInPart(NAV_PREFS_KEY, parsed, parseNavPrefs(parsed));
  } catch {
    // A corrupt value is the same as none.
  }
  cached = { raw, prefs };
  return prefs;
}

export function saveNavPrefs(next: NavPrefs) {
  const prefs = parseNavPrefs(next);
  try {
    storeItem(NAV_PREFS_KEY, JSON.stringify(prefs));
    unsaved = null;
  } catch {
    // Storage unavailable: keep it for this window.
    unsaved = prefs;
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

function subscribe(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === NAV_PREFS_KEY || event.key === null) onChange();
  };
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useNavPrefs(): NavPrefs {
  return useSyncExternalStore(subscribe, loadNavPrefs, () => EMPTY_NAV_PREFS);
}
