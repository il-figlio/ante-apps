import type { PixelRect } from "./render";

export type Hsl = readonly [h: number, s: number, l: number];
export const FALLBACK: Hsl = [280, 60, 66];

function fromHex(hex: string): Hsl {
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [R, G, B] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, s * 100, l * 100];
}

/** An `hsl(...)` or `#rgb`/`#rrggbb` color as HSL; anything else is the fallback. */
export function parse(color: string): Hsl {
  const m = color.match(/hsl\(\s*([\d.]+)[\s,]+([\d.]+)%[\s,]+([\d.]+)%/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  return hex ? fromHex(hex[1]) : FALLBACK;
}
export const tone = ([h, s, l]: Hsl, amount: number): Hsl => [
  h,
  s,
  amount >= 0 ? l + (100 - l) * amount : l * (1 + amount),
];
export const css = ([h, s, l]: Hsl) => {
  const c = (v: number) => Math.round(Math.max(0, Math.min(100, v)));
  return `hsl(${Math.round(((h % 360) + 360) % 360)} ${c(s)}% ${c(l)}%)`;
};
/** `css` with an alpha, for dim cells. */
export const cssAlpha = ([h, s, l]: Hsl, alpha: number) => {
  const c = (v: number) => Math.round(Math.max(0, Math.min(100, v)));
  return `hsl(${Math.round(((h % 360) + 360) % 360)} ${c(s)}% ${c(l)}% / ${alpha})`;
};
/** The studio's soft pastel take on a palette color. */
export const pastel = ([h, s, l]: Hsl): Hsl => [h, s * 0.55, l + (82 - l) * 0.55];

export const TOP_LIGHT = "rgba(255,255,237,0.24)";
export const LEFT_LIGHT = "rgba(255,255,237,0.13)";

export const r = (x: number, y: number, w: number, h: number, fill: string): PixelRect => ({
  x: Math.round(x * 100) / 100,
  y: Math.round(y * 100) / 100,
  w: Math.round(w * 100) / 100,
  h: Math.round(h * 100) / 100,
  fill,
});
