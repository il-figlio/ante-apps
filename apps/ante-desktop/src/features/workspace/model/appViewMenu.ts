import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import type { ItemKind } from "../../notes/notes";
import { notificationMuteActions } from "../../notifications/ui/notificationMuteActions";
import type { AppView } from "./appViewTabs";

/**
 * Milestone I-4: the quick-action menu each app view shows on right-click
 * (project rail, inset nav, sidebar header, compact rail, title tab) and, as
 * the same actions, in the menu bar. Pure: a view and what is known about it
 * in, menu rows out; `appViewMenuAction` turns a picked id back into what to
 * do. Inbox keeps its ids ("read-all", "mute:…", "resume", "settings") so its
 * existing handlers and tests are unchanged; the other views namespace theirs
 * as `<view>:…` so they can sit beside a title tab's own rows.
 */
export type MenuAppView = Exclude<AppView, "search">;

export const MENU_APP_VIEWS: readonly MenuAppView[] = [
  "inbox",
  "notes",
  "automations",
  "markets",
];

export function hasAppViewMenu(
  view: AppView | undefined | null,
): view is MenuAppView {
  return !!view && (MENU_APP_VIEWS as readonly string[]).includes(view);
}

/** Submenus list at most this many automations or coins. */
export const MAX_MENU_ROWS = 8;

export type AppViewMenuAutomation = {
  id: string;
  name: string;
  enabled: boolean;
};

export type AppViewMenuContext = {
  inbox?: {
    hasUnread: boolean;
    projectCount: number;
    mutedCount: number;
    canOpenSettings: boolean;
    now?: Date;
  };
  automations?: {
    /** null while the list is loading or could not be read. */
    list: readonly AppViewMenuAutomation[] | null;
    /** Running needs the app's launcher; without it Run is not offered. */
    canRun: boolean;
  };
  markets?: {
    /** null when there are no alerts or they could not be read. */
    alertsPaused: boolean | null;
    watchlist: readonly string[];
  };
};

export type AppViewMenuAction =
  | { kind: "inbox"; id: string }
  | { kind: "new-item"; itemKind: ItemKind }
  | {
      kind: "open-view";
      view: MenuAppView;
      coin?: string;
      board?: boolean;
      newTab?: boolean;
      newAutomation?: boolean;
    }
  | { kind: "run-automation"; id: string }
  | { kind: "automations-enabled"; enabled: boolean }
  | { kind: "alerts-paused"; paused: boolean }
  | { kind: "test-alerts" }
  | { kind: "open-settings"; section: "menubar" };

const NEW_ITEMS: readonly [ItemKind, string][] = [
  ["note", "New note"],
  ["todo", "New to-do"],
  ["ticket", "New ticket"],
];

function inboxItems(ctx: AppViewMenuContext["inbox"]): ExplorerMenuItem[] {
  const state = ctx ?? {
    hasUnread: false,
    projectCount: 0,
    mutedCount: 0,
    canOpenSettings: false,
  };
  const items: ExplorerMenuItem[] = [
    {
      kind: "item",
      id: "read-all",
      label: "Mark all as read",
      disabled: !state.hasUnread,
    },
    { kind: "sep" },
    {
      kind: "item",
      id: "mute",
      label: "Mute all projects",
      disabled: !state.projectCount,
      submenu: notificationMuteActions(state.now ?? new Date(Date.now())),
    },
    {
      kind: "item",
      id: "resume",
      label: "Resume muted projects",
      disabled: !state.mutedCount,
    },
  ];
  if (state.canOpenSettings)
    items.push({ kind: "item", id: "settings", label: "Notification settings…" });
  return items;
}

function notesItems(): ExplorerMenuItem[] {
  return [
    ...NEW_ITEMS.map(([kind, label]) => ({
      kind: "item" as const,
      id: `notes:new:${kind}`,
      label,
    })),
    { kind: "sep" },
    { kind: "item", id: "notes:board", label: "Open board" },
    { kind: "item", id: "notes:new-tab", label: "Open Notes in new tab" },
  ];
}

function automationsItems(
  ctx: AppViewMenuContext["automations"],
): ExplorerMenuItem[] {
  const list = ctx?.list ?? null;
  const enabled = (list ?? []).filter((a) => a.enabled);
  const runnable = enabled.slice(0, MAX_MENU_ROWS);
  const canRun = !!ctx?.canRun;
  const runDescription =
    list === null
      ? "Loading…"
      : !canRun
        ? "Open Automations to run one"
        : runnable.length
          ? undefined
          : "No enabled automations";
  return [
    {
      kind: "item",
      id: "automations:run",
      label: "Run",
      description: runDescription,
      disabled: !canRun || !runnable.length,
      submenu: canRun
        ? runnable.map((a) => ({
            kind: "item" as const,
            id: `automations:run:${a.id}`,
            label: a.name.trim() || "Untitled automation",
          }))
        : undefined,
    },
    { kind: "sep" },
    {
      kind: "item",
      id: "automations:pause-all",
      label: "Pause all",
      disabled: !enabled.length,
    },
    {
      kind: "item",
      id: "automations:resume-all",
      label: "Resume all",
      disabled: !(list ?? []).some((a) => !a.enabled),
    },
    { kind: "sep" },
    { kind: "item", id: "automations:new", label: "New automation…" },
    { kind: "item", id: "automations:open", label: "Open Automations" },
  ];
}

function marketsItems(ctx: AppViewMenuContext["markets"]): ExplorerMenuItem[] {
  const paused = ctx?.alertsPaused ?? null;
  const coins = (ctx?.watchlist ?? []).slice(0, MAX_MENU_ROWS);
  return [
    {
      kind: "item",
      id: paused ? "markets:alerts:resume" : "markets:alerts:pause",
      label: paused ? "Resume alerts" : "Pause alerts",
      description: paused === null ? "No alerts yet" : undefined,
      disabled: paused === null,
    },
    {
      kind: "item",
      id: "markets:test-alerts",
      label: "Test alerts now",
      disabled: paused === null,
    },
    { kind: "sep" },
    {
      kind: "item",
      id: "markets:watchlist",
      label: "Watchlist",
      description: coins.length ? undefined : "No coins watched",
      disabled: !coins.length,
      submenu: coins.length
        ? coins.map((coin) => ({
            kind: "item" as const,
            id: `markets:coin:${coin}`,
            label: coin,
          }))
        : undefined,
    },
    { kind: "item", id: "markets:ticker", label: "Set menu bar ticker…" },
    { kind: "sep" },
    { kind: "item", id: "markets:open", label: "Open Markets" },
  ];
}

export function appViewMenu(
  view: MenuAppView,
  ctx: AppViewMenuContext = {},
): ExplorerMenuItem[] {
  switch (view) {
    case "inbox":
      return inboxItems(ctx.inbox);
    case "notes":
      return notesItems();
    case "automations":
      return automationsItems(ctx.automations);
    case "markets":
      return marketsItems(ctx.markets);
  }
}

const INBOX_IDS = /^(read-all|mute|mute:[a-z0-9]+|resume|settings)$/;

/** What a picked id from `appViewMenu(view)` asks for; null when not ours. */
export function appViewMenuAction(
  view: MenuAppView,
  id: string,
): AppViewMenuAction | null {
  if (view === "inbox") return INBOX_IDS.test(id) ? { kind: "inbox", id } : null;
  const prefix = `${view}:`;
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  if (view === "notes") {
    if (rest === "board") return { kind: "open-view", view, board: true };
    if (rest === "new-tab") return { kind: "open-view", view, newTab: true };
    const kind = rest.startsWith("new:") ? rest.slice(4) : "";
    return NEW_ITEMS.some(([k]) => k === kind)
      ? { kind: "new-item", itemKind: kind as ItemKind }
      : null;
  }
  if (view === "automations") {
    if (rest === "pause-all") return { kind: "automations-enabled", enabled: false };
    if (rest === "resume-all") return { kind: "automations-enabled", enabled: true };
    if (rest === "new") return { kind: "open-view", view, newAutomation: true };
    if (rest === "open") return { kind: "open-view", view };
    if (rest.startsWith("run:") && rest.length > 4)
      return { kind: "run-automation", id: rest.slice(4) };
    return null;
  }
  if (rest === "alerts:pause") return { kind: "alerts-paused", paused: true };
  if (rest === "alerts:resume") return { kind: "alerts-paused", paused: false };
  if (rest === "test-alerts") return { kind: "test-alerts" };
  if (rest === "ticker") return { kind: "open-settings", section: "menubar" };
  if (rest === "open") return { kind: "open-view", view };
  if (rest.startsWith("coin:") && rest.length > 5)
    return { kind: "open-view", view, coin: rest.slice(5) };
  return null;
}

/** Ids a view's menu owns (including submenu rows), for menus that merge. */
export function appViewMenuIds(items: readonly ExplorerMenuItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind !== "item") continue;
    ids.add(item.id);
    for (const child of item.submenu ?? []) ids.add(child.id);
  }
  return ids;
}
