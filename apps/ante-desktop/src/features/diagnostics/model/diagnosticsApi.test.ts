import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  DiagnosticsApiError,
  errorMessage,
  exportDiagnostics,
  formatBytes,
  kindLabel,
  parseExport,
  parsePreview,
  pickDiagnosticsDestination,
  previewDiagnostics,
  withZipExtension,
} from "./diagnosticsApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

const entry = {
  path: "logs/ante-desktop.log",
  bytes: 2048,
  kind: "app-log",
  truncated: false,
};
const preview = {
  files: [entry],
  totalBytes: 2048,
  excluded: ["Anything under ~/.ante"],
  suggestedName: "ante-desktop-support-20261111-224014.zip",
  includeLogs: false,
  logsWarning: "Logs are free text.",
};

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(save).mockReset();
});

describe("previewDiagnostics", () => {
  it("invokes diagnostics_preview and returns the typed preview", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(preview);
    await expect(previewDiagnostics()).resolves.toEqual(preview);
    expect(invoke).toHaveBeenCalledWith("diagnostics_preview", { includeLogs: false });
  });

  it("rejects a malformed preview", () => {
    expect(() => parsePreview(null)).toThrow(DiagnosticsApiError);
    expect(() => parsePreview({ ...preview, files: "nope" })).toThrow(
      DiagnosticsApiError,
    );
    expect(() =>
      parsePreview({ ...preview, files: [{ ...entry, kind: "secrets" }] }),
    ).toThrow(/file kind/);
    expect(() => parsePreview({ ...preview, totalBytes: -1 })).toThrow(
      DiagnosticsApiError,
    );
  });
});

describe("exportDiagnostics", () => {
  it("passes the destination and parses the result", async () => {
    const result = { path: "/tmp/a.zip", bytes: 900, files: [entry] };
    vi.mocked(invoke).mockResolvedValueOnce(result);
    await expect(exportDiagnostics("/tmp/a.zip")).resolves.toEqual(result);
    expect(invoke).toHaveBeenCalledWith("diagnostics_export", {
      dest: "/tmp/a.zip",
      includeLogs: false,
    });
  });

  it("asks for logs only when told to", async () => {
    vi.mocked(invoke).mockResolvedValue({ path: "/a.zip", bytes: 1, files: [] });
    await exportDiagnostics("/a.zip", true);
    expect(invoke).toHaveBeenLastCalledWith("diagnostics_export", {
      dest: "/a.zip",
      includeLogs: true,
    });
    vi.mocked(invoke).mockResolvedValue({ ...preview, includeLogs: true });
    await previewDiagnostics(true);
    expect(invoke).toHaveBeenLastCalledWith("diagnostics_preview", {
      includeLogs: true,
    });
  });

  it("propagates the backend error string", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("/x: Permission denied");
    await expect(exportDiagnostics("/x/a.zip")).rejects.toBe(
      "/x: Permission denied",
    );
  });

  it("rejects a result without a size", () => {
    expect(() => parseExport({ path: "/a.zip", files: [] })).toThrow(
      DiagnosticsApiError,
    );
  });
});

describe("pickDiagnosticsDestination", () => {
  it("returns null when the dialog is cancelled", async () => {
    vi.mocked(save).mockResolvedValueOnce(null);
    await expect(pickDiagnosticsDestination("a.zip")).resolves.toBeNull();
  });

  it("offers the suggested name and a zip filter", async () => {
    vi.mocked(save).mockResolvedValueOnce("/Users/me/Desktop/a.zip");
    await expect(pickDiagnosticsDestination("a.zip")).resolves.toBe(
      "/Users/me/Desktop/a.zip",
    );
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "a.zip",
        filters: [{ name: "Zip archive", extensions: ["zip"] }],
      }),
    );
  });

  it("adds .zip when the user removed it", async () => {
    vi.mocked(save).mockResolvedValueOnce("/Users/me/Desktop/bundle");
    await expect(pickDiagnosticsDestination("a.zip")).resolves.toBe(
      "/Users/me/Desktop/bundle.zip",
    );
  });
});

describe("helpers", () => {
  it("withZipExtension is case-insensitive", () => {
    expect(withZipExtension("/a/b.ZIP")).toBe("/a/b.ZIP");
    expect(withZipExtension("/a/b")).toBe("/a/b.zip");
  });

  it("formatBytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(200 * 1024)).toBe("200 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("kindLabel covers every kind", () => {
    for (const kind of [
      "summary",
      "app-log",
      "plugin-log",
      "crash-report",
    ] as const) {
      expect(kindLabel(kind)).toMatch(/\w/);
    }
  });

  it("errorMessage prefers the backend text", () => {
    expect(errorMessage("disk full")).toBe("disk full");
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage(undefined)).toBe("Could not create the support bundle.");
  });
});
