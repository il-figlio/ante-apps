// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { BRAND_COLORS, defaultIdentity, LEGACY_PALETTE } from "@ante/identity";
import { anteIdentityFor, clearAnteIdentityCache } from "./anteIdentity";
import {
  ANTE_LOOKS_KEY,
  PLAIN_IDENTITY,
  lookFor,
  parseAnteLooks,
  randomLook,
  reloadAnteLooks,
  saveAnteLooks,
} from "./anteLooks";

const own = { ...defaultIdentity("a"), eyes: "heart" as const, glasses: "shades" as const };

describe("Ante looks", () => {
  beforeEach(() => {
    localStorage.clear();
    reloadAnteLooks();
    clearAnteIdentityCache();
  });

  it("keeps each Ante's own look until the setting is changed", () => {
    expect(parseAnteLooks(null).mode).toBe("customized");
    expect(lookFor("a", own)).toBe(own);
  });

  it("default draws the plain brand Ante whatever was saved", () => {
    expect(lookFor("a", own, { mode: "default", traits: [], seed: 0 })).toEqual(PLAIN_IDENTITY);
    expect(PLAIN_IDENTITY.color).toBe(BRAND_COLORS.accent);
  });

  it("random varies only the allowed traits, stays put for an id, and shuffles with the seed", () => {
    const looks = { mode: "random" as const, traits: ["eyes" as const], seed: 0 };
    const ids = Array.from({ length: 40 }, (_, i) => `ante-${i}`);
    const dealt = ids.map((id) => randomLook(id, looks));
    for (const look of dealt) {
      expect({ ...look, eyes: PLAIN_IDENTITY.eyes }).toEqual(PLAIN_IDENTITY);
    }
    expect(new Set(dealt.map((l) => l.eyes)).size).toBeGreaterThan(2);
    expect(dealt.map((l) => l.eyes)).not.toContain("x");
    expect(randomLook("ante-1", looks)).toEqual(dealt[1]);
    const reshuffled = ids.map((id) => randomLook(id, { ...looks, seed: 1 }).eyes);
    expect(reshuffled).not.toEqual(dealt.map((l) => l.eyes));
  });

  it("random colors are brand colors, never the previous palette or ink/paper", () => {
    const colors = new Set(
      Array.from({ length: 60 }, (_, i) => randomLook(`x${i}`, { traits: ["color"], seed: 3 }).color),
    );
    for (const color of colors) {
      expect((LEGACY_PALETTE as readonly string[]).includes(color)).toBe(false);
      expect([BRAND_COLORS.ink, BRAND_COLORS.paper]).not.toContain(color);
    }
    expect(colors.size).toBeGreaterThan(1);
  });

  it("drawn identities follow the setting; the customizer's own look does not", () => {
    const mine = anteIdentityFor("a");
    saveAnteLooks({ mode: "default", traits: [], seed: 0 });
    expect(anteIdentityFor("a")).toEqual(PLAIN_IDENTITY);
    expect(anteIdentityFor("a", {}, { own: true })).toEqual(mine);
    expect(JSON.parse(localStorage.getItem(ANTE_LOOKS_KEY)!).mode).toBe("default");
  });

  it("reads a damaged or partial setting as the defaults", () => {
    expect(parseAnteLooks("{")).toEqual(parseAnteLooks(null));
    expect(parseAnteLooks('{"mode":"random","traits":["eyes","wings"]}')).toEqual({
      mode: "random",
      traits: ["eyes"],
      seed: 0,
    });
  });
});
