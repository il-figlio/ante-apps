import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFileViewMode, saveFileViewMode } from "./fileViewMode";

describe("default Markdown view", () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens in Preview when nothing is set or the value is unknown", () => {
    expect(loadFileViewMode()).toBe("preview");
    storage.set("ante-desktop.fileViewMode", "garbage");
    expect(loadFileViewMode()).toBe("preview");
  });

  it("follows the Settings choice", () => {
    saveFileViewMode("source");
    expect(loadFileViewMode()).toBe("source");
    saveFileViewMode("preview");
    expect(loadFileViewMode()).toBe("preview");
  });

  it("falls back to Preview when storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(loadFileViewMode()).toBe("preview");
  });
});
