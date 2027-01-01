import { invoke } from "@tauri-apps/api/core";

/** Mirrors `menubar.rs`: the config in `menubar.json` plus what can be listed. */
export type MenuBarItemPref = { itemId: string; enabled: boolean };
export type MenuBarConfig = {
  version: number;
  enabled: boolean;
  items: MenuBarItemPref[];
  titleItemId: string | null;
  tickerCoins: string[];
  /**
   * I-4: Notes, Automations and Markets become submenus with their quick
   * actions. Missing in older files reads as true.
   */
  quickActions?: boolean;
};
export type MenuBarAvailable = {
  id: string;
  label: string;
  plugin: boolean;
  hasValue: boolean;
  available: boolean;
  note: string | null;
};
export type MenuBarState = {
  config: MenuBarConfig;
  available: MenuBarAvailable[];
  platform: "macos" | "windows";
};
export type MenuBarPreview = { text: string | null; error: string | null };

export const MAX_COINS = 5;
export const DEFAULT_COIN = "BTC";

export const getMenuBar = () => invoke<MenuBarState>("menubar_get");
/** Sent when the settings changed, in any window. */
export const MENU_BAR_CHANGED_EVENT = "ante-menubar-changed";

/** Mirrors `Change` in `menubar.rs`, which applies it to the settings as they are now. */
export type MenuBarChange =
  | { kind: "enabled" | "quickActions"; on: boolean }
  | { kind: "title"; itemId: string | null }
  | { kind: "coins"; coins: string[] }
  | { kind: "item"; itemId: string; on: boolean }
  | { kind: "move"; itemId: string; past: string; down: boolean }
  /** This coin first in the title, with all that needs switched on. */
  | { kind: "tickerCoin"; coin: string };

export const changeMenuBar = (change: MenuBarChange) =>
  invoke<MenuBarState>("menubar_change", { change });
export const previewMenuBar = (config: MenuBarConfig) =>
  invoke<MenuBarPreview>("menubar_preview", { config });

export type MenuBarRow = MenuBarItemPref & { info: MenuBarAvailable };

/** Config order, minus plugin items whose plugin is gone. */
export function menuBarRows(state: MenuBarState): MenuBarRow[] {
  const byId = new Map(state.available.map((item) => [item.id, item]));
  return state.config.items.flatMap((pref) => {
    const info = byId.get(pref.itemId);
    return info ? [{ ...pref, info }] : [];
  });
}

/** Missing (a file from before I-4) means on. */
export function quickActionsOn(config: MenuBarConfig): boolean {
  return config.quickActions !== false;
}

/** Items that can supply the title: ones with a live value. */
export function titleCandidates(state: MenuBarState): MenuBarAvailable[] {
  return state.available.filter((i) => i.hasValue && i.available);
}

/** "btc, ETH  sol" -> at most 5 distinct coins; empty falls back to BTC. */
export function parseCoins(text: string): string[] {
  const coins: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const coin = raw.trim();
    if (!/^[A-Za-z0-9:._-]{1,16}$/.test(coin)) continue;
    if (coins.some((c) => c.toLowerCase() === coin.toLowerCase())) continue;
    coins.push(coin);
    if (coins.length === MAX_COINS) break;
  }
  return coins.length > 0 ? coins : [DEFAULT_COIN];
}

export const coinsText = (coins: string[]) => coins.join(", ");

const BUILTIN_LABELS: [string, string, boolean][] = [
  ["show-app", "Show Ante Desktop", false],
  ["new-session", "New session", false],
  ["quick-composer", "Quick composer", false],
  ["open-markets", "Open Markets", false],
  ["open-notes", "Open Notes", false],
  ["open-automations", "Open Automations", false],
  ["running-sessions", "Running sessions (count)", false],
  ["next-reminder", "Next reminder", false],
  ["pause-alerts", "Pause alerts", false],
  ["markets-ticker", "Markets ticker", true],
];

/** What Settings shows when the desktop runtime is missing (browser preview). */
export const FALLBACK_STATE: MenuBarState = {
  platform: "macos",
  config: {
    version: 1,
    enabled: false,
    items: BUILTIN_LABELS.map(([itemId]) => ({ itemId, enabled: itemId !== "markets-ticker" })),
    titleItemId: null,
    tickerCoins: [DEFAULT_COIN],
    quickActions: true,
  },
  available: BUILTIN_LABELS.map(([id, label, hasValue]) => ({
    id,
    label,
    plugin: false,
    hasValue,
    available: true,
    note: null,
  })),
};
