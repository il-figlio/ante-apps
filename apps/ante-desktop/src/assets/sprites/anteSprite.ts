/**
 * The Ante mascot follows the original pixel artwork in
 * mascot-{neutral,walking}.svg, kept verbatim on
 * its 180×120 viewBox so it stays crisp at any size. Two frames, like the
 * source rig: `neutral` stands, `walking` shuffles its feet and kicks up dust.
 * The eyes are holes in the body (even-odd fill), so they take whatever is
 * behind the sprite.
 */

export const ANTE_VIEWBOX = { width: 180, height: 120 } as const;

/** Antigma orange, the brand's only accent (apps/auth/site/brand/tokens.css). */
export const ANTE_ORANGE = "#EA5518";

export const ANTE_NEUTRAL_PATH =
  "M40 10L50 10L50 0L40 0L40 10ZM70 20L60 20L60 30L50 30L50 20L40 20L40 30L30 30L30 40L30 50L20 50L20 40L10 40L5 40L5 60L10 60L20 60L20 80L30 80L30 100L40 100L40 110L50 110L50 120L60 120L70 120L70 110L80 110L90 110L100 110L110 110L110 120L120 120L130 120L130 110L140 110L140 100L150 100L150 80L160 80L160 60L170 60L175 60L175 40L170 40L160 40L160 50L150 50L150 40L150 30L140 30L140 20L130 20L130 30L120 30L120 20L110 20L110 10L100 10L100 0L90 0L80 0L80 10L70 10L70 20ZM60 80L55 80L55 60L60 60L70 60L70 80L60 80ZM125 60L125 80L120 80L110 80L110 60L120 60L125 60ZM130 10L140 10L140 0L130 0L130 10Z";

export const ANTE_WALKING_PATH =
  "M40 10L50 10L50 0L40 0L40 10ZM12 30L14 30L14 28L12 28L12 30ZM50 20L40 20L40 30L30 30L30 40L30 50L20 50L20 40L10 40L5 40L5 60L10 60L20 60L20 80L30 80L30 100L20 100L20 110L30 110L40 110L40 100L50 100L60 100L70 100L80 100L90 100L100 100L110 100L120 100L120 110L130 110L140 110L150 110L150 100L150 80L160 80L160 60L170 60L175 60L175 40L170 40L160 40L160 50L150 50L150 40L150 30L140 30L140 20L130 20L130 30L120 30L120 20L110 20L110 10L100 10L100 0L90 0L80 0L80 10L70 10L70 20L60 20L60 30L50 30L50 20ZM55 80L55 60L60 60L70 60L70 80L60 80L55 80ZM110 60L120 60L125 60L125 80L120 80L110 80L110 60ZM10 32L12 32L12 30L10 30L10 32ZM14 32L16 32L16 30L14 30L14 32ZM18 32L20 32L20 30L18 30L18 32ZM16 34L18 34L18 32L16 32L16 34ZM130 10L140 10L140 0L130 0L130 10Z";

/** The two eye holes, as [x, y, w, h] on the 180×120 viewBox. */
export const ANTE_EYES: readonly (readonly [number, number, number, number])[] = [
  [55, 60, 15, 20],
  [110, 60, 15, 20],
];

export type AnteFrame = "neutral" | "walking";

export const anteFramePath = (frame: AnteFrame): string =>
  frame === "walking" ? ANTE_WALKING_PATH : ANTE_NEUTRAL_PATH;

/** Ghost roles keep the classic order (chaser, ambusher, flanker, wanderer). */
export const ANTE_GHOSTS = [
  { name: "orange", color: ANTE_ORANGE },
  { name: "pink", color: "#F472B6" },
  { name: "cyan", color: "#22C7E6" },
  { name: "violet", color: "#9B7BFF" },
] as const;

export type AnteGhostName = (typeof ANTE_GHOSTS)[number]["name"];

export const anteGhostColor = (name: string): string =>
  ANTE_GHOSTS.find((ghost) => ghost.name === name)?.color ?? ANTE_ORANGE;

/** Edible ghosts: deep blue, flashing white as the power-up runs out. */
export const ANTE_FRIGHT = {
  blue: { body: "#2F4BFF", eyes: "#F4F1EA" },
  white: { body: "#F4F1EA", eyes: "#2F4BFF" },
} as const;
export type AnteFright = keyof typeof ANTE_FRIGHT;

/** Eaten ghosts leave only the eyes; these are the eye holes' centres. */
export const ANTE_EYE_COLOR = "#F4F1EA";
