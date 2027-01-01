import { useSyncExternalStore } from "react";

export type PreviewPageState = {
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};

export type PreviewUi = {
  /** The pane is shown (the native webview exists while this is true). */
  open: boolean;
  /** Last requested URL; the dock loads it when `seq` changes. */
  url: string;
  /** Project folder for file: URLs and screenshots. */
  cwd?: string;
  seq: number;
  page: PreviewPageState;
};

export const EMPTY_PAGE: PreviewPageState = {
  open: false,
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

let ui: PreviewUi = { open: false, url: "", seq: 0, page: EMPTY_PAGE };
const listeners = new Set<() => void>();

function set(next: PreviewUi) {
  ui = next;
  listeners.forEach((listener) => listener());
}

export function getPreviewUi(): PreviewUi {
  return ui;
}

export function subscribePreview(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePreviewUi(): PreviewUi {
  return useSyncExternalStore(subscribePreview, getPreviewUi, getPreviewUi);
}

/** Opens the pane on `url` (the dock does the native work). */
export function requestPreview(url: string, cwd?: string) {
  set({ ...ui, open: true, url, cwd: cwd ?? ui.cwd, seq: ui.seq + 1 });
}

export function dismissPreview() {
  set({ ...ui, open: false, page: EMPTY_PAGE });
}

const samePage = (a: PreviewPageState, b: PreviewPageState) =>
  a.open === b.open &&
  a.url === b.url &&
  a.title === b.title &&
  a.loading === b.loading &&
  a.canGoBack === b.canGoBack &&
  a.canGoForward === b.canGoForward;

export function setPreviewPage(page: PreviewPageState) {
  if (!ui.open && page.open) return;
  // The dock polls every 1.5 s: an unchanged page must not re-render it.
  if (samePage(ui.page, page)) return;
  set({ ...ui, page });
}
