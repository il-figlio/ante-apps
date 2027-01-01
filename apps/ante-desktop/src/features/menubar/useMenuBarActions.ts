import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  performAppViewAction,
  type AppViewIntentHandler,
} from "../workspace/model/appViewMenuActions";
import {
  MENU_BAR_ACTION_EVENT,
  menuBarActionFrom,
  type MenuBarAction,
} from "./model/menubarActions";

export type MenuBarActionHandlers = {
  onNewSession: () => void;
  onPanel: (action: Extract<MenuBarAction, { kind: "panel" }>) => void;
  /** The same handler the app views' right-click menus use (I-4). */
  onIntent: AppViewIntentHandler;
  /** A quick action that failed (e.g. the automation was deleted). */
  onError?: (message: string) => void;
};

/**
 * Listens for menu bar clicks that need this window (H-3, I-4). Mount once
 * per window; handlers are read through a ref so they may change freely.
 */
export function useMenuBarActions(handlers: MenuBarActionHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let label: string;
    try {
      label = getCurrentWindow().label;
    } catch {
      return;
    }
    void listen(MENU_BAR_ACTION_EVENT, ({ payload }) => {
      const action = menuBarActionFrom(payload, label);
      if (action) dispatchMenuBarAction(action, ref.current);
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);
}

export function dispatchMenuBarAction(
  action: MenuBarAction,
  handlers: MenuBarActionHandlers,
): Promise<void> {
  const fail = (reason: unknown) =>
    handlers.onError?.(reason instanceof Error ? reason.message : String(reason));
  switch (action.kind) {
    case "new-session":
      handlers.onNewSession();
      return Promise.resolve();
    case "panel":
      handlers.onPanel(action);
      return Promise.resolve();
    case "new-item":
      return performAppViewAction(
        { kind: "new-item", itemKind: action.itemKind },
        { onIntent: handlers.onIntent },
      ).catch(fail);
    case "run-automation":
      return performAppViewAction(
        { kind: "run-automation", id: action.id },
        { onIntent: handlers.onIntent },
      ).catch(fail);
    case "open-view": {
      const { kind: _kind, ...rest } = action;
      handlers.onIntent({ kind: "open-view", ...rest });
      return Promise.resolve();
    }
  }
}
