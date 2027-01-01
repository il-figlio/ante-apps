import { describe, expect, it } from "vitest";
import { BRAND_COLORS, MASCOT_NEUTRAL } from "@ante/identity";
import { ANTE_ARTWORK, mascotPath, projectIconColor } from "./projectMascots";

describe("projectMascots", () => {
  it("colors a project's Ante by the Project icons choice", () => {
    const own = "hsl(142 55% 50%)";
    expect(projectIconColor("project", "relay", own, "#123456")).toBe(own);
    expect(projectIconColor("accent", "relay", own, "#123456")).toBe("#123456");
    expect(projectIconColor("monochrome", "relay", own, "#123456")).toBe(BRAND_COLORS.dim);
    // Ante oranges: a brand orange, the same one for a project every time.
    const orange = projectIconColor("ante", "relay", own, "#123456");
    expect([BRAND_COLORS.accent, BRAND_COLORS.accent2, BRAND_COLORS.accentInk]).toContain(orange);
    expect(projectIconColor("ante", "relay", own, "#000")).toBe(orange);
  });

  it("draws the brand artwork for large pictures", () => {
    expect(ANTE_ARTWORK.restPath).toBe(mascotPath(MASCOT_NEUTRAL));
  });

  it("merges filled runs into one rect each", () => {
    expect(mascotPath(["##..###."])).toBe("M0 0h2v1h-2zM4 0h3v1h-3z");
    expect(mascotPath(["........"])).toBe("");
  });
});
