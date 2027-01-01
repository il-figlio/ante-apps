/**
 * The logo backdrop's numbers and touch math. The native LogoFieldView (modules/ante-link)
 * implements the same formulas; these are the reference it follows, and the constants it is given.
 */
export const LOGO_FIELD = {
  /** Spacing between logo centres, in points. */
  cellWidth: 13,
  cellHeight: 14,
  /** Points per sprite pixel. */
  pixel: 1,
  /** How far down the field reaches, as a share of the height. */
  reach: 0.55,
  /** The finger's reach, in points, and how far a logo right under it is pushed. */
  radius: 72,
  push: 22,
  /** Spring back to rest: stiffness and damping, per second. */
  stiffness: 90,
  damping: 11,
} as const;

/** How many columns and rows of logos fill a view. */
export function fieldGrid(width: number, height: number) {
  return {
    cols: Math.ceil(width / LOGO_FIELD.cellWidth),
    rows: Math.ceil((height * LOGO_FIELD.reach) / LOGO_FIELD.cellHeight),
  };
}

/**
 * Where a logo is pushed to while a finger is at (fx, fy): straight away from it,
 * farthest right under it, nothing at `radius`. (dx, dy) is the logo's rest position
 * minus the finger's.
 */
export function scatterTarget(dx: number, dy: number, radius = LOGO_FIELD.radius, push = LOGO_FIELD.push) {
  const d = Math.hypot(dx, dy);
  if (d >= radius) return { x: 0, y: 0 };
  // Straight down from the finger has no direction: go up.
  const ux = d < 1e-6 ? 0 : dx / d;
  const uy = d < 1e-6 ? -1 : dy / d;
  const falloff = (1 - d / radius) ** 2;
  return { x: ux * push * falloff, y: uy * push * falloff };
}

export type Spring = { x: number; y: number; vx: number; vy: number };

/** One step of a logo springing toward `target` (a finger's push, or rest at 0, 0). */
export function springStep(
  s: Spring,
  target: { x: number; y: number },
  dt: number,
  stiffness = LOGO_FIELD.stiffness,
  damping = LOGO_FIELD.damping,
): Spring {
  const vx = s.vx + ((target.x - s.x) * stiffness - s.vx * damping) * dt;
  const vy = s.vy + ((target.y - s.y) * stiffness - s.vy * damping) * dt;
  return { x: s.x + vx * dt, y: s.y + vy * dt, vx, vy };
}

/** The wave level (0…1) at a cell and time: the field's ambient shimmer, as the ASCII field had. */
export function waveLevel(x: number, y: number, rows: number, cols: number, t: number) {
  const fade = (1 - y / rows) ** 1.6;
  const dx = x - cols / 2;
  const dy = (y + rows * 0.1) * 2;
  const wave =
    Math.sin(x * 0.11 + t * 0.6) +
    Math.sin(y * 0.23 - t * 0.45) +
    Math.sin((x + y * 2) * 0.07 + t * 0.3) +
    Math.sin(Math.sqrt(dx * dx + dy * dy) * 0.16 - t * 0.9) +
    Math.sin(x * 0.42 - y * 0.6 + t * 1.3) * 0.6;
  return { level: ((wave + 4.6) / 9.2) ** 1.4 * fade, wave };
}
