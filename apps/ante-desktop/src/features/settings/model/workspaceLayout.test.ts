// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadInsetLayout,
  loadWorkspaceLayout,
  saveInsetLayout,
  saveWorkspaceLayout,
  subscribeInsetLayout,
} from "./appearance";

const key = "ante-desktop.insetLayout";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("Desktop workspace layout", () => {
  it.each([
    [null, "classic"],
    ["0", "classic"],
    ["false", "classic"],
    ["1", "focused"],
    ["true", "focused"],
    ["roam", "roam"],
    ["unknown", "classic"],
  ])("reads %s as %s without rewriting it", (raw, expected) => {
    if (raw !== null) localStorage.setItem(key, raw);
    expect(loadWorkspaceLayout()).toBe(expected);
    expect(loadInsetLayout()).toBe(expected !== "classic");
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("switches between inset layouts even though their shell flag is identical", () => {
    const changes: string[] = [];
    const stop = subscribeInsetLayout(() =>
      changes.push(loadWorkspaceLayout()),
    );
    try {
      saveInsetLayout(true);
      expect(localStorage.getItem(key)).toBe("1");
      saveWorkspaceLayout("roam");
      expect(loadInsetLayout()).toBe(true);
      saveInsetLayout(false);
      expect(localStorage.getItem(key)).toBe("0");
      localStorage.setItem(key, "roam");
      window.dispatchEvent(new StorageEvent("storage", { key: "other" }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    } finally {
      stop();
    }
    saveWorkspaceLayout("roam");
    expect(changes).toEqual(["focused", "roam", "classic", "roam", "classic"]);
  });

  it("falls back when reading storage is unavailable", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("unavailable");
    });
    expect(loadWorkspaceLayout()).toBe("classic");
  });
});
