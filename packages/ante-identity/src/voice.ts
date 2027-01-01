import type { PixelRect } from "./render";
import { IDENTITY_GRID } from "./render";
import { LEFT_LIGHT, TOP_LIGHT, css, cssAlpha, parse, r, tone, type Hsl } from "./shading";

/**
 * The shared voice pixel art: the record button and the waveform, drawn on the
 * same 16-unit grid and in the same shading as `identityRects` (lit top edge,
 * lit left edge, extrusion down-right at -32% tone). Pure and deterministic;
 * the desktop renders the rects as SVG, the phone as Views.
 */

export type RecordButtonState = "idle" | "listening" | "processing" | "error" | "permission";

/** The recording colour: the palette's warm red-orange, so a live mic reads as live. */
const ACTIVE: Hsl = [12, 80, 58];
/** Muted tone for a microphone that is not recording. */
const MUTED: Hsl = [220, 10, 62];
const CRADLE: Hsl = [220, 10, 50];
const PLATE: Hsl = [12, 30, 24];
const BANG = "#e5484d";
const DOTS = "#8a8f98";
const CROSS = "#e5484d";

const MIC_ROWS = [
  "..####..",
  "..####..",
  "..####..",
  "..####..",
  "u.####.u",
  "u.####.u",
  ".u....u.",
  "..uuuu..",
  "...uu...",
  "..uuuu..",
] as const;
const MIC_X = 4;
const MIC_Y = 3;

const LOOP: Record<RecordButtonState, { frames: number; ms: number }> = {
  idle: { frames: 1, ms: 0 },
  permission: { frames: 1, ms: 0 },
  // The mascots' rest/talk cadence.
  listening: { frames: 2, ms: 300 },
  // The `working` mood's dots: 1, 2, 3, 2.
  processing: { frames: 4, ms: 250 },
  // The `error` mood's shake, 160 ms a frame.
  error: { frames: 2, ms: 160 },
};

/** How many frames a state loops through (1 for a still state, else 2 to 4). */
export function recordButtonFrameCount(state: RecordButtonState): number {
  return LOOP[state].frames;
}

/** How long each frame shows, in milliseconds (0 for a still state). */
export function recordButtonFrameMs(state: RecordButtonState): number {
  return LOOP[state].ms;
}

/** A shaded block of cells: extrusion first, then the face and its lit edges. */
function block(
  out: PixelRect[],
  x: number,
  y: number,
  w: number,
  h: number,
  color: Hsl,
  edges: { top: boolean; left: boolean } = { top: true, left: true },
) {
  out.push(r(x + 0.14, y + 0.09, w, h, css(tone(color, -0.32))));
  out.push(r(x, y, w, h, css(color)));
  if (edges.top) out.push(r(x, y, w, 0.08, TOP_LIGHT));
  if (edges.left) out.push(r(x, y, 0.06, h, LEFT_LIGHT));
}

function mic(out: PixelRect[], dx: number, body: Hsl, cradle: Hsl) {
  const cells: { x: number; y: number; kind: string }[] = [];
  MIC_ROWS.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) if (row[x] !== ".") cells.push({ x, y, kind: row[x] });
  });
  const has = (x: number, y: number) => cells.some((c) => c.x === x && c.y === y);
  const shade = (kind: string, y: number) =>
    tone(kind === "u" ? cradle : body, 0.04 + (MIC_ROWS.length - y) * 0.009);
  for (const c of cells) {
    out.push(r(MIC_X + c.x + dx + 0.14, MIC_Y + c.y + 0.09, 1, 1, css(tone(shade(c.kind, c.y), -0.32))));
  }
  for (const c of cells) {
    const x = MIC_X + c.x + dx;
    const y = MIC_Y + c.y;
    out.push(r(x, y, 1, 1, css(shade(c.kind, c.y))));
    if (!has(c.x, c.y - 1)) out.push(r(x, y, 1, 0.08, TOP_LIGHT));
    if (!has(c.x - 1, c.y)) out.push(r(x, y, 0.06, 1, LEFT_LIGHT));
  }
}

/**
 * The record button as shaded pixel rects on the 16-unit grid, in paint order.
 *
 * - idle: a pixel microphone in a muted tone.
 * - permission: the microphone with the red `bang` at top right.
 * - listening: a solid stop square in the recording colour on a darker plate,
 *   pulsing between two sizes (2 frames).
 * - processing: the microphone with three dots filling 1, 2, 3, 2 (4 frames).
 * - error: the microphone crossed out, shaking by half a cell (2 frames).
 *
 * `frame` wraps over the state's loop; a still state ignores it.
 */
export function recordButtonRects(
  state: RecordButtonState,
  { frame }: { frame: number },
): PixelRect[] {
  const count = LOOP[state].frames;
  const f = ((Math.floor(frame) % count) + count) % count;
  const out: PixelRect[] = [];
  switch (state) {
    case "listening": {
      block(out, 2, 2, 12, 12, PLATE);
      const size = f === 0 ? 6 : 8;
      const at = (IDENTITY_GRID - size) / 2;
      block(out, at, at, size, size, f === 0 ? ACTIVE : tone(ACTIVE, 0.1));
      return out;
    }
    case "permission":
      mic(out, 0, MUTED, CRADLE);
      for (const [x, y, w, h] of [[12, 1, 2, 3], [12, 5, 2, 1]]) out.push(r(x, y, w, h, BANG));
      return out;
    case "processing": {
      mic(out, 0, MUTED, CRADLE);
      // Each dot is two cells tall so it reads at 28 px.
      for (let i = 0; i <= [0, 1, 2, 1][f]; i++) out.push(r(9 + i * 2, 1, 1, 2, DOTS));
      return out;
    }
    case "error": {
      const dx = f === 0 ? -0.5 : 0.5;
      mic(out, dx, MUTED, CRADLE);
      // The `x` eye pattern grown into a cross over the capsule.
      for (let i = 0; i < 6; i++) {
        out.push(r(MIC_X + 1 + i + dx, MIC_Y + 1 + i, 1, 1, CROSS));
        out.push(r(MIC_X + 6 - i + dx, MIC_Y + 1 + i, 1, 1, CROSS));
      }
      return out;
    }
    default:
      mic(out, 0, MUTED, CRADLE);
      return out;
  }
}

/** Bars show 0, 2, 4, 6 or 8 of the 8 rows. */
export const WAVEFORM_ROWS = 8;

/** A level 0..1 quantised to 0, 2, 4, 6 or 8 cells. */
export function quantiseLevel(level: number): 0 | 2 | 4 | 6 | 8 {
  const v = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  return (Math.round(v * 4) * 2) as 0 | 2 | 4 | 6 | 8;
}

/**
 * Block-bar waveform in pixels (not the 16 grid): `levels` (0..1, newest last)
 * as bars one cell wide with a one-cell gap, mirrored about the centre line,
 * `height / 8` per cell snapped down to whole pixels, as many columns as fit,
 * newest at the right. A zero level is a single dim centre cell. A full bar
 * (8 cells) is one tone step lighter. At most 4 rects per column.
 */
export function waveformRects(
  levels: number[],
  { width, height, color }: { width: number; height: number; color: string },
): PixelRect[] {
  const cell = Math.max(1, Math.floor(height / WAVEFORM_ROWS));
  const columns = Math.max(0, Math.floor((width + cell) / (2 * cell)));
  if (columns === 0 || !(width > 0) || !(height > 0)) return [];
  const base = parse(color);
  const top = Math.floor((height - cell * WAVEFORM_ROWS) / 2);
  const left = width - (columns * 2 - 1) * cell;
  const shown = levels.slice(-columns);
  const pad = columns - shown.length;
  const out: PixelRect[] = [];
  const bar = (v: number, i: number) => {
    const x = left + i * 2 * cell;
    const cells = quantiseLevel(v);
    if (cells === 0) {
      out.push(r(x, top + 3.5 * cell, cell, cell, cssAlpha(base, 0.35)));
      return;
    }
    const face = tone(base, cells === 8 ? 0.14 : 0);
    const y = top + ((WAVEFORM_ROWS - cells) / 2) * cell;
    const h = cells * cell;
    out.push(r(x + cell * 0.14, y + cell * 0.09, cell, h, css(tone(face, -0.32))));
    out.push(r(x, y, cell, h, css(face)));
    out.push(r(x, y, cell, cell * 0.08, TOP_LIGHT));
    out.push(r(x, y, cell * 0.06, h, LEFT_LIGHT));
  };
  for (let i = 0; i < columns; i++) bar(i < pad ? 0 : shown[i - pad], i);
  return out;
}
