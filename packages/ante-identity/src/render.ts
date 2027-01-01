import { css, parse, tone } from "./shading";
import type { AnteEmote, AnteEyes, AnteIdentity, AnteMood } from "./model";
import { MASCOT_COLS, MASCOT_CHEER, MASCOT_NEUTRAL, MASCOT_WAIT, MASCOT_WALKING, MASCOT_ROWS_COUNT } from "./mascot";

/** A rect on the 16-unit grid, in the shape both apps' pixel mascots draw. */
export type PixelRect = { x: number; y: number; w: number; h: number; fill: string };

export const IDENTITY_GRID = 16;

/** The brand palette (ante-studio brand.css). */
export const BRAND = {
  accent: "#EA5518",
  accent2: "#F28A3C",
  accentInk: "#B33E0E",
  ink: "#211D19",
  paper: "#F4F1EE",
  night: "#1C1A18",
  night2: "#252220",
  nightInk: "#F1ECE6",
  dim: "#9A928B",
  dimDeep: "#625950",
  line: "#DED8D1",
} as const;

/**
 * Brand body shading: a flat fill, an extruded edge in the deep tone and a top light in the
 * bright tone. The brand orange and its two companions use the brand's own tokens (accent-ink
 * and accent-2); any other colour derives the same pair from itself. Kept apart so the tone
 * logic lives in one place.
 */
export function bodyShading(color: string): { fill: string; edge: string; light: string } {
  const c = color.toUpperCase();
  if (c === BRAND.accent) return { fill: color, edge: BRAND.accentInk, light: BRAND.accent2 };
  if (c === BRAND.accent2) return { fill: color, edge: BRAND.accent, light: css(tone(parse(color), 0.3)) };
  if (c === BRAND.accentInk) return { fill: color, edge: css(tone(parse(color), -0.35)), light: BRAND.accent };
  const hsl = parse(color);
  return { fill: color, edge: css(tone(hsl, -0.3)), light: css(tone(hsl, 0.25)) };
}

const EYE = BRAND.ink;
const BLUSH = "rgba(255,226,205,0.7)";
const FRAME = BRAND.ink;
const LENS = "rgba(255,255,255,0.14)";
const SHINE = "rgba(255,255,255,0.85)";
const VISOR = "rgba(112,214,235,0.5)";

const r = (x: number, y: number, w: number, h: number, fill: string): PixelRect => ({
  x: Math.round(x * 100) / 100,
  y: Math.round(y * 100) / 100,
  w: Math.round(w * 100) / 100,
  h: Math.round(h * 100) / 100,
  fill,
});

/** One half-pixel of the brand grid, in 16-unit grid units. */
const U = 0.4;
const OX = (IDENTITY_GRID - MASCOT_COLS * U) / 2;
const OY = 4.8;

type PoseBody = "neutral" | "cheer" | "wait" | "walking";
const BODY_ROWS: Record<PoseBody, readonly string[]> = {
  neutral: MASCOT_NEUTRAL,
  cheer: MASCOT_CHEER,
  wait: MASCOT_WAIT,
  walking: MASCOT_WALKING,
};

type Cell = readonly [x: number, y: number];
/** Top-left half-pixel of each 3 x 4 eye hole in the neutral and walking poses. */
const EYE_HOLES: readonly [Cell, Cell] = [[11, 12], [22, 12]];

/** Eyes drawn into the 3 x 4 hole: `fill` closes the hole first, # ink, p pink, y gold, w white. */
const EYE_MARKS: Partial<Record<AnteEyes | "arc", { fill: boolean; rows: readonly string[]; carve?: boolean }>> = {
  open: { fill: false, rows: [] },
  big: { fill: false, rows: [], carve: true },
  small: { fill: true, rows: ["...", "...", "...", "..."], carve: false },
  closed: { fill: true, rows: ["...", "...", "###", "..."] },
  arc: { fill: true, rows: ["...", ".#.", "#.#", "..."] },
  heart: { fill: true, rows: ["p.p", "ppp", ".p.", "..."] },
  x: { fill: true, rows: ["#.#", ".#.", "#.#", "..."] },
  sparkle: { fill: true, rows: [".y.", "ywy", ".y.", "..."] },
  wink: { fill: false, rows: [] },
};
const MARK_FILL: Record<string, string> = { "#": EYE, p: "#F27A93", y: "#FFCF4A", w: "#FFF6CF" };

type Pose = {
  body?: PoseBody;
  /** Offsets in half-pixels (2 per brand pixel). */
  dx?: number;
  dy?: number;
  eyes?: AnteEyes | "arc";
  /** Eye shift in half-pixels; positive looks down. */
  look?: number;
};

type MoodLoop = { ms: number; poses: readonly Pose[] };

const LOOPS: Record<AnteMood, MoodLoop> = {
  idle: {
    ms: 500,
    poses: [{}, { dy: -1 }, {}, { eyes: "closed" }],
  },
  working: {
    ms: 250,
    poses: [{ body: "walking" }, { body: "neutral", dy: -1 }, { body: "walking" }, { body: "neutral", dy: -1 }],
  },
  "needs-you": {
    ms: 400,
    poses: [{ body: "wait" }, { body: "wait", dy: -1 }, { body: "wait" }],
  },
  happy: {
    ms: 220,
    poses: [{ body: "cheer" }, { body: "cheer", dy: -2 }, { body: "cheer" }, { body: "cheer", dy: -1 }],
  },
  sleepy: {
    ms: 700,
    poses: [{ eyes: "closed" }, { eyes: "closed" }, { eyes: "closed", dy: 1 }, { eyes: "closed", dy: 1 }],
  },
  error: {
    ms: 160,
    poses: [{ eyes: "x", dx: -1 }, { eyes: "x", dx: 1 }],
  },
};

/** How many frames a mood loops through (2 to 4). */
export function moodFrameCount(mood: AnteMood): number {
  return LOOPS[mood].poses.length;
}

/** How long each frame of a mood shows, in milliseconds. */
export function moodFrameMs(mood: AnteMood): number {
  return LOOPS[mood].ms;
}

type GlyphSpec = { rows: readonly string[]; colors: Record<string, string> };
const GLYPHS: Record<Exclude<AnteEmote, "none"> | "bulb", GlyphSpec> = {
  sparkle: {
    rows: ["..y..", ".yyy.", "yywyy", ".yyy.", "..y.."],
    colors: { y: "#ffcf4a", w: "#fff6cf" },
  },
  q: { rows: [".##.", "#..#", "..#.", "....", "..#."], colors: { "#": "#5b8def" } },
  bang: { rows: ["##", "##", "##", "..", "##"], colors: { "#": "#e5484d" } },
  z: { rows: ["####", "..#.", ".#..", "#...", "####"], colors: { "#": "#7c8fb3" } },
  heart: {
    rows: ["##.##", "#####", "#####", ".###.", "..#.."],
    colors: { "#": "#f27a93" },
  },
  drop: { rows: [".#.", ".#.", "###", "###", ".#."], colors: { "#": "#6fb7f2" } },
  dots: { rows: ["#.#.#"], colors: { "#": "#8a8f98" } },
  puff: {
    rows: [".##..", "####.", "#####", ".###.", "....."],
    colors: { "#": "#c5c9d1" },
  },
  bulb: {
    rows: [".ll.", "yyyy", "yyyy", ".oo.", ".gg."],
    colors: { l: "#fff3b0", y: "#ffd24a", o: "#f29a1f", g: "#8c8680" },
  },
};

const GLYPH_CELL = 0.75;

function glyph(spec: GlyphSpec, right: number, top: number, count?: number): PixelRect[] {
  const width = Math.max(...spec.rows.map((row) => row.length));
  const x0 = right - width * GLYPH_CELL;
  const out: PixelRect[] = [];
  spec.rows.forEach((row, y) => {
    let dot = 0;
    for (let x = 0; x < row.length; x++) {
      const fill = spec.colors[row[x]];
      if (!fill) continue;
      dot++;
      if (count !== undefined && dot > count) continue;
      out.push(r(x0 + x * GLYPH_CELL, top + y * GLYPH_CELL, GLYPH_CELL, GLYPH_CELL, fill));
    }
  });
  return out;
}

/** The glyph above the head: the mood's own, else the identity's emote. */
function props(identity: AnteIdentity, mood: AnteMood, frame: number): PixelRect[] {
  const bob = frame % 2 === 1 ? 0.5 : 0;
  switch (mood) {
    case "working": {
      // Three dots filling in: 1, 2, 3, 2; each is two cells tall so it reads at avatar sizes.
      const count = [1, 2, 3, 2][frame % 4];
      return glyph(GLYPHS.dots, 15, 1.5, count).flatMap((p) => [p, { ...p, y: p.y + GLYPH_CELL }]);
    }
    case "needs-you":
      return glyph(GLYPHS.bulb, 15, 0.25 + bob * 0.5);
    case "sleepy":
      return glyph(GLYPHS.z, 15, 0.25 + bob);
    case "error":
      return glyph(GLYPHS.bang, 15, 0.25 + bob * 0.5);
    case "happy":
      return glyph(GLYPHS.sparkle, 15, 0.25 + bob);
    default:
      return identity.emote === "none" ? [] : glyph(GLYPHS[identity.emote], 15, 0.25 + bob);
  }
}

function background(identity: AnteIdentity): PixelRect[] {
  switch (identity.background) {
    case "tint":
      return [r(0, 0, 16, 16, BRAND.paper)];
    case "dots": {
      const out = [r(0, 0, 16, 16, BRAND.paper)];
      for (let y = 1; y < 16; y += 4)
        for (let x = (y % 8 === 1 ? 1 : 3); x < 16; x += 4)
          out.push(r(x, y, 1, 1, BRAND.line));
      return out;
    }
    case "stripes": {
      const out = [r(0, 0, 16, 16, BRAND.paper)];
      for (let y = 0; y < 16; y += 4) out.push(r(0, y, 16, 2, BRAND.line));
      return out;
    }
    case "night": {
      const out = [r(0, 0, 16, 16, BRAND.night)];
      for (let y = 0; y < 16; y += 4) out.push(r(0, y, 16, 2, BRAND.night2));
      for (const [x, y] of [[2, 2], [7, 1], [13, 3], [4, 6], [14, 9], [1, 12], [10, 14]])
        out.push(r(x, y, 1, 1, BRAND.nightInk));
      return out;
    }
    default:
      return [];
  }
}

type Glasses = Exclude<AnteIdentity["glasses"], "none">;
function glassesRects(glasses: Glasses, frame: number, dx: number, dy: number): PixelRect[] {
  const X = (c: number) => OX + c * U + dx;
  const Y = (c: number) => OY + c * U + dy;
  const glint = frame % 4 === 3;
  const [a, b] = EYE_HOLES;
  const out: PixelRect[] = [];
  const bridge = (y: number) => out.push(r(X(a[0] + 4), Y(y), (b[0] - 1 - (a[0] + 4)) * U, U, FRAME));
  switch (glasses) {
    case "round":
      for (const [ex, ey] of [a, b]) {
        const x0 = ex - 1;
        const y0 = ey - 1;
        out.push(r(X(x0), Y(y0), 5 * U, U, FRAME), r(X(x0), Y(y0 + 5), 5 * U, U, FRAME));
        out.push(r(X(x0), Y(y0 + 1), U, 4 * U, FRAME), r(X(x0 + 4), Y(y0 + 1), U, 4 * U, FRAME));
        out.push(r(X(x0 + 1), Y(y0 + 1), 3 * U, 4 * U, LENS));
        if (glint) out.push(r(X(x0 + 1), Y(y0), U, U, SHINE));
      }
      bridge(a[1] + 1);
      return out;
    case "shades":
      for (const [ex, ey] of [a, b]) {
        out.push(r(X(ex - 1), Y(ey - 1), 5 * U, 6 * U, FRAME));
        out.push(r(X(ex), Y(ey), glint ? 3 * U : 2 * U, U, "rgba(255,255,255,0.28)"));
        if (glint) out.push(r(X(ex + 2), Y(ey + 1), U, U, SHINE));
      }
      bridge(a[1]);
      return out;
    default: {
      const x0 = a[0] - 1;
      const w = b[0] + 4 - x0;
      out.push(r(X(x0), Y(a[1] - 1), w * U, 6 * U, VISOR));
      out.push(r(X(x0), Y(a[1] - 1), w * U, U, FRAME));
      out.push(r(X(x0), Y(a[1] + 4), w * U, U, FRAME));
      const sweep = Math.min(w - 2, (frame % 4) * (w / 4));
      out.push(r(X(x0 + sweep), Y(a[1]), U, 4 * U, SHINE));
      return out;
    }
  }
}

/** Filled half-pixel cells to merged horizontal runs. */
function runs(cells: Set<string>): Array<[x: number, y: number, w: number]> {
  const out: Array<[number, number, number]> = [];
  for (let y = 0; y < MASCOT_ROWS_COUNT; y++) {
    for (let x = 0; x < MASCOT_COLS; ) {
      if (!cells.has(`${x},${y}`)) {
        x++;
        continue;
      }
      let end = x + 1;
      while (end < MASCOT_COLS && cells.has(`${end},${y}`)) end++;
      out.push([x, y, end - x]);
      x = end;
    }
  }
  return out;
}

/**
 * The identity as shaded pixel rects on a 16-unit grid, in paint order:
 * background, body, eyes, glasses, then the glyph above the head.
 * Pure and deterministic: `frame` picks the step of the mood's loop (wrapped),
 * and `mood` defaults to the identity's resting mood.
 */
export function identityRects(
  identity: AnteIdentity,
  options: { mood?: AnteMood; frame?: number } = {},
): PixelRect[] {
  const mood = options.mood ?? identity.restingMood;
  const loop = LOOPS[mood];
  const frame = ((Math.floor(options.frame ?? 0) % loop.poses.length) + loop.poses.length) % loop.poses.length;
  const pose = loop.poses[frame];
  const bodyKind = identity.pose && identity.pose !== "auto" && mood === identity.restingMood
    ? identity.pose : pose.body ?? "neutral";
  const dx = (pose.dx ?? 0) * U;
  const dy = (pose.dy ?? 0) * U;

  const cells = new Set<string>();
  BODY_ROWS[bodyKind].forEach((row, y) => {
    for (let x = 0; x < row.length; x++) if (row[x] === "#") cells.add(`${x},${y}`);
  });

  // Poses with their own eyes (cheer, wait) carry them in the artwork.
  const ownEyes = bodyKind === "cheer" || bodyKind === "wait";
  const eyes = pose.eyes ?? identity.eyes;
  const marks: PixelRect[] = [];
  const X = (c: number) => OX + c * U + dx;
  const Y = (c: number) => OY + c * U + dy;
  if (!ownEyes && identity.glasses !== "shades") {
    const look = (pose.look ?? 0) * U;
    EYE_HOLES.forEach(([ex, ey], side) => {
      const kind = eyes === "wink" ? (side === 1 ? "arc" : "open") : eyes;
      const spec = EYE_MARKS[kind] ?? EYE_MARKS.open!;
      if (spec.carve) for (let x = 0; x < 3; x++) cells.delete(`${ex + x},${ey - 1}`);
      if (spec.fill) for (let y = 0; y < 4; y++) for (let x = 0; x < 3; x++) cells.add(`${ex + x},${ey + y}`);
      if (kind === "small") {
        for (let x = 0; x < 3; x++) {
          cells.delete(`${ex + x},${ey + 1}`);
          cells.delete(`${ex + x},${ey + 2}`);
        }
      }
      spec.rows.forEach((row, py) => {
        for (let px = 0; px < row.length; px++) {
          const fill = MARK_FILL[row[px]];
          if (fill) marks.push(r(X(ex + px), Y(ey + py) + look, U, U, fill));
        }
      });
    });
  } else if (!ownEyes) {
    // Shades cover the eyes: close the holes so the lenses sit on the face.
    for (const [ex, ey] of EYE_HOLES) for (let y = 0; y < 4; y++) for (let x = 0; x < 3; x++) cells.add(`${ex + x},${ey + y}`);
  }

  const shade = bodyShading(identity.color);
  const out: PixelRect[] = [...background(identity)];
  const all = runs(cells);
  // Extruded edge: the silhouette again, nudged down-right in the deep tone.
  for (const [x, y, w] of all) out.push(r(X(x) + U * 0.5, Y(y) + U * 0.5, w * U, U, shade.edge));
  for (const [x, y, w] of all) out.push(r(X(x), Y(y), w * U, U, shade.fill));
  // Top light on every run that has nothing above it.
  for (const [x, y, w] of all) {
    let from = -1;
    for (let i = 0; i <= w; i++) {
      const lit = i < w && !cells.has(`${x + i},${y - 1}`);
      if (lit && from < 0) from = i;
      if (!lit && from >= 0) {
        out.push(r(X(x + from), Y(y), (i - from) * U, U * 0.5, shade.light));
        from = -1;
      }
    }
  }
  if (identity.blush) {
    for (const [ex, ey] of EYE_HOLES) out.push(r(X(ex - 1), Y(ey + 4), 5 * U, U, BLUSH));
  }
  out.push(...marks);
  if (identity.glasses !== "none") out.push(...glassesRects(identity.glasses, frame, dx, dy));
  out.push(...props(identity, mood, frame));
  return out;
}
