import {
  createManualAutomationRun,
  listAutomations,
  peekAutomations,
  setAutomationEnabled,
  type Automation,
  type AutomationRun,
} from "../../automations/model/automations";
import { setAlertsPaused, testAlerts } from "../../markets/model/marketsAlerts";
import { createNote } from "../../notes/notes";
import type { AppViewMenuAction, MenuAppView } from "./appViewMenu";

/**
 * What a quick action asks the app to do once its own work is done. The app
 * (App.tsx) owns navigation and session launching; the menus and the menu bar
 * reach it through this one callback.
 */
export type AppViewIntent =
  | {
      kind: "open-view";
      view: MenuAppView;
      /** Markets: open the detail for this coin. */
      coin?: string;
      /** Notes: show the board. */
      board?: boolean;
      /**
       * Notes: open as its own app-view title tab. App views are single
       * instances (one tab per view), so this opens or focuses the Notes tab
       * rather than a second one; a layout without title tabs opens the view.
       */
      newTab?: boolean;
      /** Notes: the item a quick action just created. */
      itemId?: string;
      /** Automations: start a new automation. */
      newAutomation?: boolean;
    }
  | { kind: "open-settings"; section: "menubar" }
  | { kind: "launch-automation"; automation: Automation; run: AutomationRun };

export type AppViewIntentHandler = (intent: AppViewIntent) => void;

/** What the app does for each part of an intent (App.tsx supplies these). */
export type AppViewIntentTargets = {
  /** Shows the view; `newTab` asks for its own title tab (see `newTab`). */
  openView(view: MenuAppView, options: { newTab: boolean }): void;
  /** Notes: switch to the board and/or select an item. */
  focusNotes(request: { board: boolean; itemId?: string }): void;
  /** Markets: open the detail for a coin. */
  focusMarkets(coin: string): void;
  /** Automations: start creating a new automation. */
  newAutomation(): void;
  openSettings(section: "menubar"): void;
  launchAutomation(automation: Automation, run: AutomationRun): void;
};

/**
 * Applies an intent: every field has an effect, and fields that belong to
 * another view are ignored. The view's own request is set before it opens,
 * so a view that mounts on open sees it.
 */
export function applyAppViewIntent(intent: AppViewIntent, to: AppViewIntentTargets): void {
  if (intent.kind === "launch-automation") {
    to.launchAutomation(intent.automation, intent.run);
    return;
  }
  if (intent.kind === "open-settings") {
    to.openSettings(intent.section);
    return;
  }
  const { view } = intent;
  if (view === "notes" && (intent.board || intent.itemId))
    to.focusNotes({
      board: intent.board === true,
      ...(intent.itemId ? { itemId: intent.itemId } : {}),
    });
  if (view === "markets" && intent.coin) to.focusMarkets(intent.coin);
  if (view === "automations" && intent.newAutomation) to.newAutomation();
  to.openView(view, { newTab: view === "notes" && intent.newTab === true });
}

export type AppViewActionDeps = {
  onIntent: AppViewIntentHandler;
  /** The list the menu showed, to avoid a second read. */
  automations?: readonly Automation[] | null;
  /** Injected in tests. */
  api?: Partial<typeof defaultApi>;
};

const defaultApi = {
  createNote,
  listAutomations,
  createManualAutomationRun,
  setAutomationEnabled,
  setAlertsPaused,
  testAlerts,
};

async function findAutomation(
  id: string,
  deps: AppViewActionDeps,
  api: typeof defaultApi,
): Promise<Automation> {
  const known = deps.automations ?? peekAutomations();
  const found =
    known?.find((a) => a.id === id) ??
    (await api.listAutomations()).find((a) => a.id === id);
  if (!found) throw new Error("That automation no longer exists.");
  return found;
}

/**
 * Runs one quick action. Inbox actions are handled by the Inbox menu itself
 * and are ignored here. Throws with a readable message when the action fails.
 */
export async function performAppViewAction(
  action: AppViewMenuAction,
  deps: AppViewActionDeps,
): Promise<void> {
  const api = { ...defaultApi, ...deps.api };
  switch (action.kind) {
    case "inbox":
      return;
    case "open-view": {
      const { kind: _kind, ...rest } = action;
      deps.onIntent({ kind: "open-view", ...rest });
      return;
    }
    case "open-settings":
      deps.onIntent({ kind: "open-settings", section: action.section });
      return;
    case "new-item": {
      const note = await api.createNote({ kind: action.itemKind });
      deps.onIntent({ kind: "open-view", view: "notes", itemId: note.id });
      return;
    }
    case "run-automation": {
      const automation = await findAutomation(action.id, deps, api);
      if (!automation.enabled) throw new Error(`“${automation.name}” is paused.`);
      const run = await api.createManualAutomationRun(automation.id);
      deps.onIntent({ kind: "launch-automation", automation, run });
      return;
    }
    case "automations-enabled": {
      const list = deps.automations ?? (await api.listAutomations());
      const failed: string[] = [];
      for (const automation of list) {
        if (automation.enabled === action.enabled) continue;
        try {
          await api.setAutomationEnabled(automation, action.enabled);
        } catch {
          failed.push(automation.name);
        }
      }
      if (failed.length)
        throw new Error(
          `Could not ${action.enabled ? "resume" : "pause"} ${failed.join(", ")}.`,
        );
      return;
    }
    case "alerts-paused":
      await api.setAlertsPaused(action.paused);
      return;
    case "test-alerts":
      await api.testAlerts();
      return;
  }
}
