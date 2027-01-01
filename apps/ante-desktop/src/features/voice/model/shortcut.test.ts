import { describe, expect, it } from "vitest";
import { DEFAULT_SHORTCUT, Gesture, HOLD_MS, matchesShortcut, parseShortcut, recordShortcut, shortcutLabel } from "./shortcut";

const key = (code: string, mods: Partial<Record<"altKey" | "ctrlKey" | "shiftKey" | "metaKey", boolean>> = {}) => ({
  code,
  altKey: false,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe("shortcut", () => {
  it("defaults to Option+Space", () => {
    expect(DEFAULT_SHORTCUT).toBe("Alt+Space");
    expect(shortcutLabel(DEFAULT_SHORTCUT)).toBe("⌥Space");
  });
  it("parses and rejects", () => {
    expect(parseShortcut("Ctrl+Shift+KeyD")).toEqual({ mods: ["Ctrl", "Shift"], code: "KeyD" });
    expect(parseShortcut("Alt")).toBeNull();
    expect(parseShortcut("")).toBeNull();
    expect(parseShortcut("Alt+Alt+Space")).toBeNull();
  });
  it("matches the exact modifiers only", () => {
    expect(matchesShortcut(key("Space", { altKey: true }), "Alt+Space")).toBe(true);
    expect(matchesShortcut(key("Space", { altKey: true, shiftKey: true }), "Alt+Space")).toBe(false);
    expect(matchesShortcut(key("Space"), "Alt+Space")).toBe(false);
    expect(matchesShortcut(key("KeyD", { altKey: true }), "Alt+Space")).toBe(false);
  });
  it("records only keys with a modifier, never a bare modifier", () => {
    expect(recordShortcut(key("KeyD", { ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+KeyD");
    expect(recordShortcut(key("Space"))).toBeNull();
    expect(recordShortcut(key("AltLeft", { altKey: true }))).toBeNull();
  });
});

describe("tap versus hold", () => {
  it("a tap starts and leaves it listening (toggle)", () => {
    const g = new Gesture();
    expect(g.down(0, false)).toBe("press");
    expect(g.up(120)).toBeNull();
  });
  it("a hold longer than 300 ms finishes on release (push-to-talk)", () => {
    const g = new Gesture();
    g.down(0, false);
    expect(g.up(HOLD_MS + 1)).toBe("finish");
    g.down(1000, false);
    expect(g.up(1000 + HOLD_MS)).toBeNull();
  });
  it("a press while listening finishes at once and its release does nothing", () => {
    const g = new Gesture();
    expect(g.down(0, true)).toBe("press");
    expect(g.up(5000)).toBeNull();
  });
  it("ignores key repeat while down", () => {
    const g = new Gesture();
    expect(g.down(0, false)).toBe("press");
    expect(g.down(50, true)).toBeNull();
    expect(g.isDown).toBe(true);
    g.up(60);
    expect(g.isDown).toBe(false);
  });
  it("a release with no press is nothing", () => {
    expect(new Gesture().up(1)).toBeNull();
  });
});
