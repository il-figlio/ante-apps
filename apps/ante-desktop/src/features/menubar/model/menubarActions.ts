import type { ItemKind } from "../../notes/notes";
import {
  MENU_APP_VIEWS,
  type MenuAppView,
} from "../../workspace/model/appViewMenu";

/** Mirrors `tray.rs`'s `ACTION_EVENT`. */
export const MENU_BAR_ACTION_EVENT = "ante-menubar-action";

/**
 * One `ante-menubar-action` payload, checked. The tray broadcasts to every
 * window with the label of the one that should act.
 */
export type MenuBarAction =
  | { kind: "new-session" }
  | {
      kind: "panel";
      pluginId: string;
      panelId: string;
      title: string;
      cwd: string | null;
    }
  | { kind: "new-item"; itemKind: ItemKind }
  | { kind: "run-automation"; id: string }
  | { kind: "open-view"; view: MenuAppView; coin?: string; board?: boolean };

const ITEM_KINDS: readonly ItemKind[] = ["note", "todo", "ticket"];
const COIN = /^[A-Za-z0-9:._-]{1,16}$/;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** null for another window's payload or anything malformed. */
export function menuBarActionFrom(
  payload: unknown,
  windowLabel: string,
): MenuBarAction | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.windowLabel !== windowLabel) return null;
  switch (p.kind) {
    case "new-session":
      return { kind: "new-session" };
    // Older trays send open-markets; it is open-view now.
    case "open-markets":
      return { kind: "open-view", view: "markets" };
    case "panel": {
      const pluginId = str(p.pluginId);
      const panelId = str(p.panelId);
      if (!pluginId || !panelId) return null;
      return {
        kind: "panel",
        pluginId,
        panelId,
        title: str(p.title) ?? panelId,
        cwd: str(p.cwd) ?? null,
      };
    }
    case "new-item": {
      const itemKind = (ITEM_KINDS as readonly unknown[]).includes(p.itemKind)
        ? (p.itemKind as ItemKind)
        : null;
      return itemKind ? { kind: "new-item", itemKind } : null;
    }
    case "run-automation": {
      const id = str(p.id);
      return id ? { kind: "run-automation", id } : null;
    }
    case "open-view": {
      const view = (MENU_APP_VIEWS as readonly unknown[]).includes(p.view)
        ? (p.view as MenuAppView)
        : null;
      if (!view) return null;
      const coin = view === "markets" ? str(p.coin) : undefined;
      if (coin !== undefined && !COIN.test(coin)) return null;
      return {
        kind: "open-view",
        view,
        ...(coin ? { coin } : {}),
        ...(view === "notes" && p.board === true ? { board: true } : {}),
      };
    }
    default:
      return null;
  }
}
