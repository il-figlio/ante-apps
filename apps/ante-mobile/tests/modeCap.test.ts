import { describe, expect, it } from "vitest";

import { ACCESS_MODES, capChoice, capMode, PHONE_MODES, startMode } from "@/features/models/access";
import type { RuntimeMode } from "@/features/models/types";

const ALL: RuntimeMode[] = ["supervised", "auto-accept-edits", "auto", "full-access"];

describe("the phone's mode cap", () => {
  it("offers supervised, auto-accept-edits and auto, never full-access", () => {
    expect(ACCESS_MODES.map((mode) => mode.id)).toEqual(["supervised", "auto-accept-edits", "auto"]);
    expect([...PHONE_MODES]).toEqual(["supervised", "auto-accept-edits", "auto"]);
  });

  it("caps at auto and never raises a lower mode", () => {
    expect(ALL.map((mode) => capMode(mode))).toEqual(["supervised", "auto-accept-edits", "auto", "auto"]);
    expect(capMode(undefined)).toBeUndefined();
  });

  it("starts at the lower of the project default and auto", () => {
    expect(startMode(undefined, null, "full-access")).toBe("auto");
    expect(startMode(undefined, null, "auto")).toBe("auto");
    expect(startMode(undefined, null, "supervised")).toBe("supervised");
    expect(startMode(undefined, null, "auto-accept-edits")).toBe("auto-accept-edits");
  });

  it("always names a mode, so the desktop never picks its own", () => {
    expect(startMode(undefined, null, undefined)).toBe("supervised");
  });

  it("lets a pick or a stored default win, still capped", () => {
    expect(startMode("supervised", null, "auto-accept-edits")).toBe("supervised");
    expect(startMode(undefined, "full-access", "supervised")).toBe("auto");
    expect(startMode("full-access", null, undefined)).toBe("auto");
  });

  it("never lets full-access leave in a start or configure payload", () => {
    for (const mode of ALL) {
      const choice = { model: "m", runtimeMode: mode };
      expect(capChoice(choice)?.runtimeMode).not.toBe("full-access");
    }
    const plain = { model: "m" };
    expect(capChoice(plain)).toEqual({ model: "m" });
    expect(capChoice(undefined)).toBeUndefined();
  });
});
