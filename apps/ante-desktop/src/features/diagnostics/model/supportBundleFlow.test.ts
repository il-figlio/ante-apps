import { describe, expect, it } from "vitest";
import {
  bundleReducer,
  canClose,
  initialBundleState,
  type BundleState,
} from "./supportBundleFlow";
import type { DiagnosticsExport, DiagnosticsPreview } from "./diagnosticsApi";

const preview: DiagnosticsPreview = {
  files: [],
  totalBytes: 0,
  excluded: [],
  suggestedName: "a.zip",
  includeLogs: false,
  logsWarning: "",
};
const result: DiagnosticsExport = { path: "/a.zip", bytes: 10, files: [] };

describe("bundleReducer", () => {
  it("goes loading -> ready -> exporting -> done", () => {
    let s: BundleState = initialBundleState;
    s = bundleReducer(s, { type: "previewed", preview });
    expect(s).toEqual({ phase: "ready", preview, error: null });
    s = bundleReducer(s, { type: "export-started" });
    expect(s.phase).toBe("exporting");
    s = bundleReducer(s, { type: "exported", result });
    expect(s).toEqual({ phase: "done", preview, result });
  });

  it("returns to ready with the error when the export fails", () => {
    const s = bundleReducer(
      { phase: "exporting", preview },
      { type: "export-failed", error: "Permission denied" },
    );
    expect(s).toEqual({ phase: "ready", preview, error: "Permission denied" });
  });

  it("swaps the preview when logs are turned on, only while ready", () => {
    const withLogs = { ...preview, includeLogs: true };
    expect(
      bundleReducer(
        { phase: "ready", preview, error: "x" },
        { type: "preview-refreshed", preview: withLogs },
      ),
    ).toEqual({ phase: "ready", preview: withLogs, error: null });
    const exporting: BundleState = { phase: "exporting", preview };
    expect(
      bundleReducer(exporting, { type: "preview-refreshed", preview: withLogs }),
    ).toBe(exporting);
  });

  it("returns to ready quietly when the picker is cancelled", () => {
    const s = bundleReducer(
      { phase: "exporting", preview },
      { type: "export-cancelled" },
    );
    expect(s).toEqual({ phase: "ready", preview, error: null });
  });

  it("is unavailable when the preview fails", () => {
    expect(
      bundleReducer(initialBundleState, { type: "preview-failed", error: "x" }),
    ).toEqual({ phase: "unavailable", error: "x" });
  });

  it("ignores events that do not fit the phase", () => {
    const done: BundleState = { phase: "done", preview, result };
    expect(bundleReducer(done, { type: "export-started" })).toBe(done);
    expect(bundleReducer(done, { type: "previewed", preview })).toBe(done);
    expect(
      bundleReducer(initialBundleState, { type: "exported", result }),
    ).toBe(initialBundleState);
  });

  it("cannot be closed mid-export", () => {
    expect(canClose({ phase: "exporting", preview })).toBe(false);
    expect(canClose(initialBundleState)).toBe(true);
    expect(canClose({ phase: "done", preview, result })).toBe(true);
  });
});
