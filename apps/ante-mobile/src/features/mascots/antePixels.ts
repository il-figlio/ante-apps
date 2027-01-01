import { defaultIdentity, identityRects, type AnteEyes, type AnteGlasses } from "@ante/identity";

import { type PixelRect } from "./pixelMascots";

/**
 * The arrowhead and diamond of the Antigma mark as pixel art. It is not the Ante: it only feeds
 * the backdrop's field of tiny Antigma logos (AsciiField), which stay Antigma by design.
 */
export const ANTE_SPRITE: readonly string[] = [
  "....#....",
  "...###...",
  "..#####..",
  ".#######.",
  "#########",
  "####.####",
  "###...###",
  ".#..#..#.",
  "...###...",
  "....#....",
];

type Variant = { eyes: AnteEyes; glasses: AnteGlasses };

/** The cast of the Ante mascot, as small faces in lists and on entry rows. */
const VARIANTS = {
  mark: { eyes: "open", glasses: "none" },
  face: { eyes: "open", glasses: "none" },
  wink: { eyes: "wink", glasses: "none" },
  sleepy: { eyes: "closed", glasses: "none" },
  visor: { eyes: "open", glasses: "visor" },
  gem: { eyes: "sparkle", glasses: "none" },
} satisfies Record<string, Variant>;

export type AnteVariant = keyof typeof VARIANTS;
export const ANTE_VARIANTS = Object.keys(VARIANTS) as AnteVariant[];

const cache = new Map<string, PixelRect[]>();

/** Rects on the 16-unit grid for one Ante mascot of the given variant and colour. */
export function anteRects(variant: AnteVariant, color: string): PixelRect[] {
  const key = `${variant}|${color}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const v: Variant = VARIANTS[variant] ?? VARIANTS.mark;
  const rects = identityRects(
    { ...defaultIdentity("pixel"), ...v, color, blush: false, background: "none", emote: "none" },
    { mood: "idle", frame: 0 },
  );
  cache.set(key, rects);
  return rects;
}
