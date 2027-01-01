/**
 * Particle Antigma mark for the boot splash. Pure geometry + timing: the cell
 * field is derived deterministically (mulberry32 seed 7) by rasterising the
 * mark's outline onto a grid, and `cellFrame` is a pure function of time, so
 * the same inputs always produce the same picture. Ported from the studio
 * series engine's end card.
 */

export const SPLASH_BG = "#171717";
export const MARK_ORANGE = "#ea5518";
export const MARK_CREAM = "#f4f1ee";
export const CREAM_SHARE = 0.18;
export const CELL_SEED = 7;

/** The Antigma mark outline: a peak and a stem, in a 28.2308 x 32 box. */
export const MARK_PATHS: readonly string[] = [
  "M15.4735 25.7564L16.831 27.5194C17.3384 28.1811 17.3253 29.1045 16.797 29.7479L15.4839 31.3461C14.7515 32.238 13.3809 32.2145 12.6773 31.299L11.3669 29.5884C10.8725 28.9449 10.8725 28.0504 11.3669 27.4069L12.6328 25.7564C13.3495 24.8226 14.7568 24.8226 15.4735 25.7564Z",
  "M12.6572 0.753317L0.332215 18.0559C-0.115063 18.6837 -0.109832 19.5259 0.342677 20.1484L4.69252 26.1278C5.39352 27.093 6.8269 27.114 7.55667 26.1723L12.7017 19.5364C13.4184 18.6104 14.8151 18.6104 15.5318 19.5364L20.6768 26.1723C21.4092 27.1166 22.84 27.093 23.541 26.1278L27.8908 20.1484C28.3433 19.5259 28.3486 18.6837 27.9013 18.0559L15.5737 0.753317C14.8596 -0.248481 13.3687 -0.248481 12.6546 0.753317H12.6572Z",
];
export const MARK_BOX = { w: 28.2308, h: 32 } as const;

export const SPLASH_TIMING = {
  /** The solid mark starts fading in here. */
  cardAt: 1.75,
  born: 0.45,
  grow: 0.25,
  gatherAt: 0.35,
  spread: 0.7,
  gather: 0.6,
  wander: 26,
  /** Cells cross-fade into the solid mark over this long. */
  solidFade: 0.4,
  /** Whole splash, including a short hold on the finished mark. */
  total: 2.4,
} as const;
export type SplashTiming = typeof SPLASH_TIMING;

/** Reduced motion: static mark, faded in over this long. */
export const REDUCED_MOTION_FADE_MS = 300;
/** Reduced motion: how long the static mark is held before moving on. */
export const REDUCED_MOTION_HOLD_MS = 700;

export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const prog = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
export const ease = {
  out: (x: number) => 1 - Math.pow(1 - x, 3),
  in: (x: number) => x * x * x,
  quint: (x: number) => 1 - Math.pow(1 - x, 5),
  inOut: (x: number) =>
    x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2,
};

/** mulberry32. */
export function rng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- path rasterising (no DOM: works in node and in tests) ----------

type Pt = readonly [number, number];
export type Polygon = readonly Pt[];

/**
 * Flatten an absolute SVG path (M L H V C Z) into closed polygons. Throws on
 * any other command so a future edit to the mark cannot silently mis-render.
 */
export function flattenPath(d: string, steps = 16): Polygon[] {
  const tokens = d.match(/[MLHVCZz]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
  const polys: Pt[][] = [];
  let cur: Pt[] = [];
  let x = 0;
  let y = 0;
  let i = 0;
  const num = () => {
    const v = Number(tokens[i++]);
    if (!Number.isFinite(v)) throw new Error(`bad path number near token ${i}`);
    return v;
  };
  const isNum = () => i < tokens.length && !/^[MLHVCZz]$/.test(tokens[i]);
  let cmd = "";
  while (i < tokens.length) {
    if (/^[MLHVCZz]$/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) throw new Error("path data starts with a number");
    switch (cmd) {
      case "M":
        if (cur.length) polys.push(cur);
        x = num();
        y = num();
        cur = [[x, y]];
        cmd = "L";
        break;
      case "L":
        do {
          x = num();
          y = num();
          cur.push([x, y]);
        } while (isNum());
        break;
      case "H":
        do {
          x = num();
          cur.push([x, y]);
        } while (isNum());
        break;
      case "V":
        do {
          y = num();
          cur.push([x, y]);
        } while (isNum());
        break;
      case "C":
        do {
          const x1 = num(), y1 = num(), x2 = num(), y2 = num();
          const ex = num(), ey = num();
          for (let s = 1; s <= steps; s++) {
            const u = s / steps, v = 1 - u;
            cur.push([
              v * v * v * x + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * ex,
              v * v * v * y + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * ey,
            ]);
          }
          x = ex;
          y = ey;
        } while (isNum());
        break;
      case "Z":
      case "z":
        if (cur.length) {
          polys.push(cur);
          x = cur[0][0];
          y = cur[0][1];
          cur = [];
        }
        break;
      default:
        throw new Error(`unsupported path command ${cmd}`);
    }
  }
  if (cur.length) polys.push(cur);
  return polys;
}

/** Non-zero winding point-in-polygons test (the Path2D default fill rule). */
export function insidePolygons(polys: readonly Polygon[], px: number, py: number): boolean {
  let winding = 0;
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % poly.length];
      if (y1 <= py) {
        if (y2 > py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) > 0) winding++;
      } else if (y2 <= py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) < 0) {
        winding--;
      }
    }
  }
  return winding !== 0;
}

let markPolys: Polygon[][] | null = null;
function markPolygons(): Polygon[][] {
  return (markPolys ??= MARK_PATHS.map((d) => flattenPath(d)));
}

// ---------- layout + cells ----------

export interface MarkLayout {
  width: number;
  height: number;
  /** The mark's box in CSS pixels. */
  logo: { x: number; y: number; w: number; h: number };
  /** Grid pitch in CSS pixels. */
  cell: number;
}

/** Center the mark in a viewport, about 30% of the short side tall. */
export function layoutFor(width: number, height: number): MarkLayout {
  const h = clamp(Math.min(width, height) * 0.3, 120, 320);
  const w = (h * MARK_BOX.w) / MARK_BOX.h;
  return {
    width,
    height,
    logo: { x: width / 2 - w / 2, y: height / 2 - h / 2, w, h },
    cell: h / 29,
  };
}

export interface Cell {
  /** Target (inside the mark) and scatter positions, CSS pixels. */
  tx: number;
  ty: number;
  sx: number;
  sy: number;
  born: number;
  delay: number;
  ph: number;
  sp: number;
  cream: boolean;
}

/** Grid cells whose centers fall inside the mark, in scan order. */
export function buildCells(layout: MarkLayout, seed = CELL_SEED): Cell[] {
  const { logo, cell, width: W, height: H } = layout;
  const r = rng(seed);
  const s = logo.h / MARK_BOX.h;
  const polys = markPolygons();
  const out: Cell[] = [];
  for (let y = logo.y + cell / 2; y < logo.y + logo.h; y += cell) {
    for (let x = logo.x + cell / 2; x < logo.x + logo.w; x += cell) {
      const lx = (x - logo.x) / s;
      const ly = (y - logo.y) / s;
      if (!polys.some((p) => insidePolygons(p, lx, ly))) continue;
      const ang = r() * Math.PI * 2;
      const rad = lerp(0.25, 0.75, r()) * Math.max(W, H);
      out.push({
        tx: x,
        ty: y,
        sx: W / 2 + Math.cos(ang) * rad,
        sy: H / 2 + Math.sin(ang) * rad * 0.8,
        born: r(),
        delay: r(),
        ph: r() * 6.28,
        sp: lerp(0.6, 1.6, r()),
        cream: r() < CREAM_SHARE,
      });
    }
  }
  return out;
}

export interface CellFrame {
  x: number;
  y: number;
  size: number;
  alpha: number;
  fill: string;
  radius: number;
}

/** Opacity of the solid mark at time `t` seconds. */
export function solidAlpha(t: number, timing: SplashTiming = SPLASH_TIMING): number {
  return ease.out(prog(t, timing.cardAt, timing.cardAt + timing.solidFade));
}

/** One cell at time `t` seconds, or null while it is not yet born. */
export function cellFrame(
  c: Cell,
  t: number,
  layout: MarkLayout,
  timing: SplashTiming = SPLASH_TIMING,
): CellFrame | null {
  const bornAt = c.born * timing.born;
  const b = ease.out(prog(t, bornAt, bornAt + timing.grow));
  if (b <= 0) return null;
  const gs = timing.gatherAt + c.delay * timing.spread;
  const g = ease.inOut(prog(t, gs, gs + timing.gather));
  const wander = (1 - g) * timing.wander * (layout.cell / 11);
  const size = layout.cell * (8.5 / 11) * b;
  return {
    x: lerp(c.sx, c.tx, g) + Math.sin(t * 3 * c.sp + c.ph) * wander,
    y: lerp(c.sy, c.ty, g) + Math.cos(t * 2.6 * c.sp + c.ph) * wander,
    size,
    alpha: clamp(b) * (1 - solidAlpha(t, timing)),
    fill: c.cream && g < 1 ? MARK_CREAM : MARK_ORANGE,
    radius: size * 0.28,
  };
}

/** The slice of CanvasRenderingContext2D the renderer uses (fakeable in tests). */
export interface SplashContext {
  clearRect(x: number, y: number, w: number, h: number): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  beginPath(): void;
  fill(path?: unknown): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect?(x: number, y: number, w: number, h: number, r: number): void;
  globalAlpha: number;
  fillStyle: string | CanvasGradient | CanvasPattern;
}

/** Draw one frame. `solid` are Path2D copies of MARK_PATHS (browser only). */
export function drawSplashFrame(
  ctx: SplashContext,
  cells: readonly Cell[],
  layout: MarkLayout,
  t: number,
  solid: readonly unknown[] | null,
  timing: SplashTiming = SPLASH_TIMING,
): void {
  ctx.clearRect(0, 0, layout.width, layout.height);
  for (const c of cells) {
    const f = cellFrame(c, t, layout, timing);
    if (!f || f.alpha <= 0) continue;
    ctx.globalAlpha = f.alpha;
    ctx.fillStyle = f.fill;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(f.x - f.size / 2, f.y - f.size / 2, f.size, f.size, f.radius);
    else ctx.rect(f.x - f.size / 2, f.y - f.size / 2, f.size, f.size);
    ctx.fill();
  }
  const a = solidAlpha(t, timing);
  if (solid && a > 0) {
    const s = layout.logo.h / MARK_BOX.h;
    ctx.save();
    ctx.translate(layout.logo.x, layout.logo.y);
    ctx.scale(s, s);
    ctx.globalAlpha = a;
    ctx.fillStyle = MARK_ORANGE;
    for (const p of solid) ctx.fill(p);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}
