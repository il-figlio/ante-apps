import { beforeEach, describe, expect, it } from "vitest";
import {
  isHarnessSurfaceVisible,
  loadShowOtherHarnesses,
  migrateShowOtherHarnesses,
  saveShowOtherHarnesses,
  setShowOtherHarnessesForTests,
} from "./otherHarnesses";
import { loadComposerRunner, loadGridArcadeEnabled } from "./settings";
import { setProjectProviderHidden } from "../../sessions/model/projectProviders";
import {
  firstEnabledHarness,
  isPickerProviderVisible,
  showProviderInModelPicker,
} from "../../sessions/model/models";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("show other harnesses", () => {
  beforeEach(() => {
    setShowOtherHarnessesForTests(null);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: memoryStorage(),
    });
  });

  it("is off by default and only Ante is visible", () => {
    expect(loadShowOtherHarnesses()).toBe(false);
    expect(isHarnessSurfaceVisible("ante")).toBe(true);
    expect(isHarnessSurfaceVisible("claude")).toBe(false);
    expect(isHarnessSurfaceVisible("devin")).toBe(false);
    expect(isPickerProviderVisible("codex")).toBe(false);
    expect(showProviderInModelPicker("claude", true, true)).toBe(false);
    expect(showProviderInModelPicker("ante", true, true)).toBe(true);
  });

  it("shows the Ante's game and mascot without other harnesses", () => {
    // They are the Ante's own, so hiding other harnesses must not hide them.
    expect(loadShowOtherHarnesses()).toBe(false);
    expect(loadGridArcadeEnabled()).toBe(true);
    expect(loadComposerRunner()).toBe(true);
    saveShowOtherHarnesses(true);
    expect(loadGridArcadeEnabled()).toBe(true);
    expect(loadComposerRunner()).toBe(true);
  });

  it("lets an open session keep its own harness listed", () => {
    expect(showProviderInModelPicker("claude", true, true, true)).toBe(true);
  });

  it("restores every harness once enabled", () => {
    saveShowOtherHarnesses(true);
    expect(loadShowOtherHarnesses()).toBe(true);
    expect(isHarnessSurfaceVisible("claude")).toBe(true);
    expect(showProviderInModelPicker("claude", true, true)).toBe(true);
    saveShowOtherHarnesses(false);
    expect(showProviderInModelPicker("claude", true, true)).toBe(false);
  });

  it("migrates existing installs that already use another harness", () => {
    localStorage.setItem("ante-desktop.projectProviderSettings.v1", JSON.stringify({ "/repo": { defaultHarness: "codex" } }));
    expect(loadShowOtherHarnesses()).toBe(true);
    expect(migrateShowOtherHarnesses()).toBe(true);
    expect(localStorage.getItem("ante-desktop.showOtherHarnesses")).toBe("1");
  });

  it("migrates on a last model choice or a saved session harness", () => {
    localStorage.setItem("ante-desktop.lastModel", JSON.stringify({ harness: "claude", model: "m" }));
    expect(loadShowOtherHarnesses()).toBe(true);
    localStorage.removeItem("ante-desktop.lastModel");
    expect(loadShowOtherHarnesses()).toBe(false);
    expect(migrateShowOtherHarnesses(["ante", "cursor"])).toBe(true);
    expect(localStorage.getItem("ante-desktop.showOtherHarnesses")).toBe("1");
  });

  it("stays off for Ante-only state and never overrides an explicit choice", () => {
    localStorage.setItem("ante-desktop.lastModel", JSON.stringify({ harness: "ante", model: "m" }));
    expect(migrateShowOtherHarnesses(["ante"])).toBe(false);
    expect(localStorage.getItem("ante-desktop.showOtherHarnesses")).toBeNull();
    saveShowOtherHarnesses(false);
    expect(migrateShowOtherHarnesses(["codex"])).toBe(false);
    expect(loadShowOtherHarnesses()).toBe(false);
  });

  it("firstEnabledHarness never returns a hidden harness", () => {
    expect(firstEnabledHarness("/repo", "codex")).toBe("ante");
    setProjectProviderHidden("/repo", "ante", true);
    expect(firstEnabledHarness("/repo", "codex")).toBe("ante");
  });
});
