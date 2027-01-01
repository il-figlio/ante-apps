import type { DiagnosticsExport, DiagnosticsPreview } from "./diagnosticsApi";

/** The dialog's state, kept pure so the transitions can be tested. */
export type BundleState =
  | { phase: "loading" }
  | { phase: "ready"; preview: DiagnosticsPreview; error: string | null }
  | { phase: "exporting"; preview: DiagnosticsPreview }
  | { phase: "done"; preview: DiagnosticsPreview; result: DiagnosticsExport }
  | { phase: "unavailable"; error: string };

export type BundleEvent =
  | { type: "previewed"; preview: DiagnosticsPreview }
  | { type: "preview-failed"; error: string }
  | { type: "preview-refreshed"; preview: DiagnosticsPreview }
  | { type: "export-started" }
  | { type: "exported"; result: DiagnosticsExport }
  | { type: "export-failed"; error: string }
  | { type: "export-cancelled" };

export const initialBundleState: BundleState = { phase: "loading" };

export function bundleReducer(
  state: BundleState,
  event: BundleEvent,
): BundleState {
  switch (event.type) {
    case "previewed":
      return state.phase === "loading"
        ? { phase: "ready", preview: event.preview, error: null }
        : state;
    case "preview-failed":
      return state.phase === "loading"
        ? { phase: "unavailable", error: event.error }
        : state;
    case "preview-refreshed":
      return state.phase === "ready"
        ? { phase: "ready", preview: event.preview, error: null }
        : state;
    case "export-started":
      return state.phase === "ready"
        ? { phase: "exporting", preview: state.preview }
        : state;
    case "exported":
      return state.phase === "exporting"
        ? { phase: "done", preview: state.preview, result: event.result }
        : state;
    case "export-failed":
      return state.phase === "exporting"
        ? { phase: "ready", preview: state.preview, error: event.error }
        : state;
    case "export-cancelled":
      return state.phase === "exporting"
        ? { phase: "ready", preview: state.preview, error: null }
        : state;
  }
}

/** The dialog can be dismissed any time except while the zip is being built. */
export function canClose(state: BundleState): boolean {
  return state.phase !== "exporting";
}
