import { describe, expect, it } from "vitest";
import { MASCOT_NEUTRAL } from "@ante/identity";

import { ANTE_SPRITE, ANTE_VARIANTS, anteRects } from "@/features/mascots/antePixels";
import { PIXEL_GRID } from "@/features/mascots/pixelMascots";

describe("pixel Ante marks", () => {
  it("keeps the Antigma arrowhead sprite for the backdrop's logos only", () => {
    expect(ANTE_SPRITE[0].trim().replaceAll(".", "")).toBe("#");
    expect(ANTE_SPRITE[4]).toBe("#########");
    expect(ANTE_SPRITE[6]).toBe("###...###");
    expect(ANTE_SPRITE.at(-1)).toBe("....#....");
    for (const row of ANTE_SPRITE) expect(row).toHaveLength(ANTE_SPRITE[0].length);
  });

  it("has a cast of variants, each drawing the brand mascot inside the grid", () => {
    expect(ANTE_VARIANTS.length).toBeGreaterThanOrEqual(5);
    expect(MASCOT_NEUTRAL).toHaveLength(24);
    for (const variant of ANTE_VARIANTS) {
      const rects = anteRects(variant, "#EA5518");
      expect(rects.length).toBeGreaterThan(20);
      for (const r of rects) {
        expect(r.x).toBeGreaterThanOrEqual(0);
        expect(r.y).toBeGreaterThanOrEqual(0);
        expect(r.x + r.w).toBeLessThanOrEqual(PIXEL_GRID + 0.5);
        expect(r.y + r.h).toBeLessThanOrEqual(PIXEL_GRID + 0.5);
      }
    }
  });

  it("colors each mark from the given colour, brand orange with its accent-ink edge", () => {
    const orange = anteRects("mark", "#EA5518").map((r) => r.fill);
    const ink = anteRects("mark", "#211D19").map((r) => r.fill);
    expect(orange).not.toEqual(ink);
    expect(orange).toContain("#EA5518");
    expect(orange).toContain("#B33E0E");
  });

  it("differs between faces", () => {
    const sig = (v: Parameters<typeof anteRects>[0]) => JSON.stringify(anteRects(v, "#EA5518"));
    expect(sig("face")).not.toBe(sig("sleepy"));
    expect(sig("face")).not.toBe(sig("visor"));
    expect(sig("face")).not.toBe(sig("gem"));
  });
});
