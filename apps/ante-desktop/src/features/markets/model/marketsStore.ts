import { projectKey } from "../../../shared/lib/paths";
import { announceStored, readInPart, storeItem, subscribeStored } from "../../../shared/lib/storedChange";
import { MAX_DASHBOARDS, parseDashboard, type Dashboard } from "./dashboards";
import { isCoin } from "./marketsFeeds";

/**
 * Local preferences only: a watchlist of coin names and saved dashboard layouts.
 * No market numbers are ever stored here. Dashboards are scoped to a project;
 * the watchlist is one list for the app.
 */
export type StorageLike = Pick<Storage, "getItem" | "setItem">;

const WATCHLIST_KEY = "ante.markets.watchlist.v1";
const DASHBOARDS_KEY = "ante.markets.dashboards.v1";
const MAX_WATCH = 100;

export const dashboardsKey = (cwd: string): string => `${DASHBOARDS_KEY}:${projectKey(cwd)}`;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadWatchlist(storage: StorageLike | null = defaultStorage()): string[] {
  try {
    const raw = storage?.getItem(WATCHLIST_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return readInPart(WATCHLIST_KEY, parsed, [...new Set(parsed.filter(isCoin))].slice(0, MAX_WATCH), storage ?? undefined);
  } catch {
    return [];
  }
}

export function saveWatchlist(coins: readonly string[], storage: StorageLike | null = defaultStorage()): boolean {
  try {
    if (storage) storeItem(WATCHLIST_KEY, JSON.stringify([...new Set(coins)].slice(0, MAX_WATCH)), storage);
    return !!storage;
  } catch {
    return false;
  }
}

export type DashboardsLoad =
  | { status: "ok"; dashboards: Dashboard[] }
  /** Stored layouts exist but cannot be read. They are left untouched. */
  | { status: "error"; error: string };

export function loadDashboards(cwd: string, storage: StorageLike | null = defaultStorage()): DashboardsLoad {
  if (!cwd) return { status: "ok", dashboards: [] };
  let raw: string | null | undefined;
  try {
    raw = storage?.getItem(dashboardsKey(cwd));
  } catch {
    return { status: "error", error: "Saved dashboards could not be read from local storage." };
  }
  if (!raw) return { status: "ok", dashboards: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = (parsed as { dashboards?: unknown })?.dashboards;
    if (!Array.isArray(list)) throw new Error("shape");
    const dashboards = readInPart(dashboardsKey(cwd), list, list.flatMap((d) => parseDashboard(d) ?? []).slice(0, MAX_DASHBOARDS), storage ?? undefined);
    return { status: "ok", dashboards };
  } catch {
    return { status: "error", error: "Saved dashboards for this project are unreadable, so they were left as they are." };
  }
}

export const subscribeDashboards = (cwd: string, onChange: () => void): (() => void) =>
  subscribeStored(dashboardsKey(cwd), onChange);

export function saveDashboards(
  cwd: string,
  dashboards: readonly Dashboard[],
  storage: StorageLike | null = defaultStorage(),
): { ok: true } | { ok: false; error: string } {
  if (!cwd) return { ok: false, error: "Open a project to save dashboards." };
  if (!storage) return { ok: false, error: "Local storage is not available." };
  try {
    storeItem(
      dashboardsKey(cwd),
      JSON.stringify({ version: 1, dashboards: dashboards.slice(0, MAX_DASHBOARDS) }),
      storage,
    );
    announceStored(dashboardsKey(cwd));
    return { ok: true };
  } catch {
    return { ok: false, error: "Dashboards could not be saved to local storage." };
  }
}
