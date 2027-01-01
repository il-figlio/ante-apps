import { IDENTITY_GRID, identityRects, type AnteIdentity, type PixelRect } from "@ante/identity";

/**
 * An Ante sprite as a square grid of colour cells, in the compact form the native
 * MaterializeMarkView takes: `cells` is `size * size` characters, row by row, each a
 * base-36 index into `palette` (1 is palette[0]) or "0" for empty.
 */
export type SpriteMask = { size: number; palette: string[]; cells: string };

type Rgba = [r: number, g: number, b: number, a: number];

function parseColor(fill: string): Rgba {
  const rgba = fill.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?/);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
  const hsl = fill.match(/hsl\(\s*([\d.]+)[\s,]+([\d.]+)%[\s,]+([\d.]+)%/);
  if (hsl) {
    const h = Number(hsl[1]) / 360;
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t: number) => {
      const u = (t + 1) % 1;
      const v = u < 1 / 6 ? p + (q - p) * 6 * u : u < 1 / 2 ? q : u < 2 / 3 ? p + (q - p) * (2 / 3 - u) * 6 : p;
      return Math.round(v * 255);
    };
    return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3), 1];
  }
  const hex = fill.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  return [128, 128, 128, 1];
}

const hex2 = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");

/**
 * The identity's body (no background, no emote) laid onto an n × n grid: the rects
 * are painted in order, translucent ones blended over what is under them, so the
 * shading and the eyes survive. The sprite is centred and fills `fill` of the grid; at the default
 * 69 the neutral mascot lands on 5 cells per grid unit, so each brand half-pixel is exactly 2 cells.
 */
export function spriteMask(identity: AnteIdentity, size = 69, fill = 1): SpriteMask {
  const rects: PixelRect[] = identityRects({ ...identity, background: "none", emote: "none" });
  // Where the body is, to centre it: the grid fits the body's box, not the whole 16 units.
  let minX = IDENTITY_GRID, minY = IDENTITY_GRID, maxX = 0, maxY = 0;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  const span = Math.max(maxX - minX, maxY - minY);
  const scale = (size * fill) / span;
  const offX = (size - (maxX - minX) * scale) / 2 - minX * scale;
  const offY = (size - (maxY - minY) * scale) / 2 - minY * scale;

  const grid: (Rgba | null)[] = new Array(size * size).fill(null);
  for (const r of rects) {
    const color = parseColor(r.fill);
    // Cells whose centres the rect covers.
    const x0 = Math.max(0, Math.ceil(r.x * scale + offX - 0.5));
    const x1 = Math.min(size - 1, Math.ceil((r.x + r.w) * scale + offX - 0.5) - 1);
    const y0 = Math.max(0, Math.ceil(r.y * scale + offY - 0.5));
    const y1 = Math.min(size - 1, Math.ceil((r.y + r.h) * scale + offY - 0.5) - 1);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const under = grid[y * size + x];
        const a = color[3];
        grid[y * size + x] =
          a >= 1 || !under
            ? // A translucent mark over nothing is not part of the sprite.
              a >= 1
              ? color
              : null
            : [
                color[0] * a + under[0] * (1 - a),
                color[1] * a + under[1] * (1 - a),
                color[2] * a + under[2] * (1 - a),
                1,
              ];
      }
  }

  const palette: string[] = [];
  const index = new Map<string, number>();
  let cells = "";
  for (const c of grid) {
    if (!c) {
      cells += "0";
      continue;
    }
    const key = `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}`;
    let i = index.get(key);
    if (i === undefined) {
      palette.push(key);
      i = palette.length;
      index.set(key, i);
    }
    // Base 36 holds 35 colours; past that the nearest earlier one does.
    cells += Math.min(i, 35).toString(36);
  }
  return { size, palette: palette.slice(0, 35), cells };
}
