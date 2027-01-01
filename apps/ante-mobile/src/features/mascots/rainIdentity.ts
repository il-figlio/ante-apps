import { BRAND_COLORS, randomIdentity, type AnteIdentity } from "@ante/identity";

/** The cast's colours, weighted: mostly orange, some accent-2 and accent-ink, the odd neutral. */
const RAIN_COLORS: readonly string[] = [
  BRAND_COLORS.accent,
  BRAND_COLORS.accent,
  BRAND_COLORS.accent,
  BRAND_COLORS.accent,
  BRAND_COLORS.accent2,
  BRAND_COLORS.accent2,
  BRAND_COLORS.accent2,
  BRAND_COLORS.accentInk,
  BRAND_COLORS.accentInk,
  BRAND_COLORS.dim,
  BRAND_COLORS.ink,
];

/**
 * One Ante for the rain: random eyes, glasses and mood, always the brand mascot in a brand colour
 * (orange, accent-2, accent-ink, with an occasional neutral; no pastels), drawn bare (no backdrop
 * square, no emote floating above) so it falls as a sprite.
 */
export function rainIdentity(rng: () => number = Math.random): AnteIdentity {
  const identity = randomIdentity(rng);
  const color = RAIN_COLORS[Math.min(RAIN_COLORS.length - 1, Math.floor(rng() * RAIN_COLORS.length))];
  return { ...identity, color, body: "ante-mascot", background: "none", emote: "none" };
}
