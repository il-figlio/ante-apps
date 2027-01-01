import { defaultIdentity, randomIdentity } from "@ante/identity";
import { expect, it } from "vitest";

import { spriteMask } from "@/features/connection/spriteMask";
import { rainIdentity } from "@/features/mascots/rainIdentity";

it("rasterizes the mascot body into a centred grid of palette indexes", () => {
  const mask = spriteMask({ ...defaultIdentity("hero"), body: "ante-mascot" }, 48);
  expect(mask.size).toBe(48);
  expect(mask.cells).toHaveLength(48 * 48);
  expect(mask.palette.length).toBeGreaterThan(1);
  for (const color of mask.palette) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  const filled = [...mask.cells].filter((c) => c !== "0").length;
  expect(filled).toBeGreaterThan(48 * 48 * 0.3);
  expect(filled).toBeLessThan(48 * 48 * 0.9);
  // Centred: the filled columns and rows hug both sides about equally.
  const cols = new Set<number>();
  const rows = new Set<number>();
  [...mask.cells].forEach((c, i) => {
    if (c !== "0") {
      cols.add(i % 48);
      rows.add(Math.floor(i / 48));
    }
  });
  expect(Math.abs(Math.min(...cols) - (47 - Math.max(...cols)))).toBeLessThanOrEqual(1);
  expect(Math.abs(Math.min(...rows) - (47 - Math.max(...rows)))).toBeLessThanOrEqual(1);
  // Every index is in the palette.
  for (const c of mask.cells) expect(parseInt(c, 36)).toBeLessThanOrEqual(mask.palette.length);
});

it("differs by colour and by face", () => {
  const a = spriteMask({ ...defaultIdentity("x"), color: "hsl(211 92% 62%)", glasses: "none" });
  const b = spriteMask({ ...defaultIdentity("x"), color: "hsl(12 80% 58%)", glasses: "shades" });
  expect(a.palette[0]).not.toBe(b.palette[0]);
  expect(a.cells).not.toBe(b.cells);
});

it("the rain's Antes are bare mascots with varied looks", () => {
  let n = 0;
  const rng = () => ((n = (n * 7919 + 13) % 1000) / 1000);
  const cast = Array.from({ length: 40 }, () => rainIdentity(rng));
  for (const a of cast) {
    expect(a.body).toBe("ante-mascot");
    expect(a.background).toBe("none");
    expect(a.emote).toBe("none");
  }
  expect(new Set(cast.map((a) => a.color)).size).toBeGreaterThan(3);
  expect(new Set(cast.map((a) => a.eyes)).size).toBeGreaterThan(3);
  expect(new Set(cast.map((a) => a.glasses)).size).toBeGreaterThan(1);
  expect(randomIdentity().version).toBe(rainIdentity().version);
});
