import { useSyncExternalStore } from "react";

/** Which plugin panel the dock shows (one per window, like the preview pane). */
export type PluginPanelUi = {
  open: boolean;
  cwd: string | null;
  pluginId: string;
  panelId: string;
  title: string;
  /** Bumped on every request so the dock (re)opens the webview. */
  seq: number;
  /**
   * Text shown instead of a page (a service panel starting or failing to
   * start, J-2a). No webview is open while it is set.
   */
  message?: string | null;
  /** A failed start: runs the open again ("Retry"). */
  retry?: (() => void) | null;
  /** Plugin whose log "Open logs" reveals. */
  logsPluginId?: string | null;
};

export type PluginPanelMessageActions = {
  retry?: () => void;
  logsPluginId?: string;
};

let ui: PluginPanelUi = {
  open: false,
  cwd: null,
  pluginId: "",
  panelId: "",
  title: "",
  seq: 0,
};
const listeners = new Set<() => void>();

function set(next: PluginPanelUi) {
  ui = next;
  listeners.forEach((listener) => listener());
}

export function getPluginPanelUi(): PluginPanelUi {
  return ui;
}

export function subscribePluginPanel(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePluginPanelUi(): PluginPanelUi {
  return useSyncExternalStore(
    subscribePluginPanel,
    getPluginPanelUi,
    getPluginPanelUi,
  );
}

export function requestPluginPanel(
  cwd: string | null,
  pluginId: string,
  panelId: string,
  title: string,
) {
  set({ open: true, cwd, pluginId, panelId, title, seq: ui.seq + 1, message: null, retry: null, logsPluginId: null });
}

/**
 * Shows `message` in the dock for a panel (no page). Returns the request's
 * seq. With `replaceSeq`, only replaces that request's message (the user may
 * have opened something else meanwhile).
 */
export function showPluginPanelMessage(
  cwd: string | null,
  pluginId: string,
  panelId: string,
  title: string,
  message: string,
  replaceSeq?: number,
  actions?: PluginPanelMessageActions,
): number {
  if (replaceSeq !== undefined && (ui.seq !== replaceSeq || !ui.open)) return ui.seq;
  const seq = ui.seq + 1;
  set({
    open: true,
    cwd,
    pluginId,
    panelId,
    title,
    seq,
    message,
    retry: actions?.retry ?? null,
    logsPluginId: actions?.logsPluginId ?? null,
  });
  return seq;
}

/** Changes the text of request `seq`'s message in place (progress), keeping its actions. */
export function updatePluginPanelMessage(seq: number, message: string) {
  if (ui.seq !== seq || !ui.open || !ui.message || ui.message === message) return;
  set({ ...ui, message });
}

/** Closes the dock if it still shows the message of request `seq`. */
export function dismissPluginPanelMessage(seq: number) {
  if (ui.seq === seq && ui.open && ui.message) set({ ...ui, open: false, message: null });
}

export function dismissPluginPanel() {
  set({ ...ui, open: false });
}
