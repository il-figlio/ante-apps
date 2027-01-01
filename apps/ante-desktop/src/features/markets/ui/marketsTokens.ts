import type { Tone } from "../model/marketsFormat";

/**
 * Ante Spotlight's market colours (`apps/ante-spotlight/src/view.zig:78-137`,
 * `design/DESIGN_SYSTEM.md`): solid tones for prices, bars and dots; tinted
 * pills (a dark tint of the hue behind a lighter tint of the same hue, never
 * white on a saturated fill). Light-theme values come from the same source.
 * The class strings are complete literals so Tailwind can see them.
 */
export const HEX = {
  dark: {
    up: "#2EBF70",
    down: "#E7484E",
    warn: "#E4B639",
    info: "#4790F4",
  },
  light: {
    up: "#1A8A4F",
    down: "#C8323A",
    warn: "#A87508",
    info: "#2A6BD6",
  },
} as const;

/** The categorical data palette, used in order. */
export const DATA_HEX = {
  dark: ["#36C2A8", "#6D8CFD", "#DAC24C", "#F27A6A", "#C36DDA", "#7BC86C"],
  light: ["#1A9A83", "#4664E6", "#A88F12", "#D5503E", "#9C45B6", "#4F9A40"],
} as const;

/** Solid text colour for a tone. */
export const TONE_TEXT: Record<Tone, string> = {
  up: "text-[#2EBF70] [html.theme-light_&]:text-[#1A8A4F]",
  down: "text-[#E7484E] [html.theme-light_&]:text-[#C8323A]",
  warn: "text-[#E4B639] [html.theme-light_&]:text-[#A87508]",
  info: "text-[#4790F4] [html.theme-light_&]:text-[#2A6BD6]",
  muted: "text-content/70",
};

/** Solid fill for a tone (bars, dots). */
export const TONE_BG: Record<Tone, string> = {
  up: "bg-[#2EBF70] [html.theme-light_&]:bg-[#1A8A4F]",
  down: "bg-[#E7484E] [html.theme-light_&]:bg-[#C8323A]",
  warn: "bg-[#E4B639] [html.theme-light_&]:bg-[#A87508]",
  info: "bg-[#4790F4] [html.theme-light_&]:bg-[#2A6BD6]",
  muted: "bg-content/30",
};

/** SVG fill for a tone. */
export const TONE_FILL: Record<Tone, string> = {
  up: "fill-[#2EBF70] [html.theme-light_&]:fill-[#1A8A4F]",
  down: "fill-[#E7484E] [html.theme-light_&]:fill-[#C8323A]",
  warn: "fill-[#E4B639] [html.theme-light_&]:fill-[#A87508]",
  info: "fill-[#4790F4] [html.theme-light_&]:fill-[#2A6BD6]",
  muted: "fill-content/40",
};

/** SVG stroke for a tone. */
export const TONE_STROKE: Record<Tone, string> = {
  up: "stroke-[#2EBF70] [html.theme-light_&]:stroke-[#1A8A4F]",
  down: "stroke-[#E7484E] [html.theme-light_&]:stroke-[#C8323A]",
  warn: "stroke-[#E4B639] [html.theme-light_&]:stroke-[#A87508]",
  info: "stroke-[#4790F4] [html.theme-light_&]:stroke-[#2A6BD6]",
  muted: "stroke-content/40",
};

/** Translucent bar behind book levels (shared scale). */
export const TONE_DEPTH: Record<"up" | "down", string> = {
  up: "bg-[#2EBF70]/15 [html.theme-light_&]:bg-[#1A8A4F]/12",
  down: "bg-[#E7484E]/15 [html.theme-light_&]:bg-[#C8323A]/12",
};

/** Tinted pill: background + same-hue lighter text. */
export const PILL: Record<Tone, string> = {
  up: "bg-[#1C3B2B] text-[#71DDAB] [html.theme-light_&]:bg-[#DCF2E4] [html.theme-light_&]:text-[#177443]",
  down: "bg-[#4B2427] text-[#FF8C9C] [html.theme-light_&]:bg-[#FBE0E2] [html.theme-light_&]:text-[#B02A33]",
  warn: "bg-[#3D331A] text-[#F2C36B] [html.theme-light_&]:bg-[#F8ECCA] [html.theme-light_&]:text-[#855C00]",
  info: "bg-[#1C2C45] text-[#97C3FF] [html.theme-light_&]:bg-[#DFE9FC] [html.theme-light_&]:text-[#2356B5]",
  muted: "bg-content/10 text-content/70",
};

/** Letter-avatar backgrounds, one per data colour. */
export const AVATAR = [
  "bg-[#36C2A8]/20 text-[#36C2A8] [html.theme-light_&]:text-[#1A9A83]",
  "bg-[#6D8CFD]/20 text-[#6D8CFD] [html.theme-light_&]:text-[#4664E6]",
  "bg-[#DAC24C]/20 text-[#DAC24C] [html.theme-light_&]:text-[#A88F12]",
  "bg-[#F27A6A]/20 text-[#F27A6A] [html.theme-light_&]:text-[#D5503E]",
  "bg-[#C36DDA]/20 text-[#C36DDA] [html.theme-light_&]:text-[#9C45B6]",
  "bg-[#7BC86C]/20 text-[#7BC86C] [html.theme-light_&]:text-[#4F9A40]",
] as const;

export function avatarClass(coin: string): string {
  let hash = 0;
  for (let i = 0; i < coin.length; i++) hash = (hash * 31 + coin.charCodeAt(i)) >>> 0;
  return AVATAR[hash % AVATAR.length];
}

/** Type scale (DESIGN_SYSTEM.md): regular-weight hero numbers, sentence-case 12 px headers. */
export const TYPE = {
  hero: "text-[28px] leading-8 font-normal tabular-nums",
  tileValue: "text-[17px] leading-6 font-normal tabular-nums",
  header: "text-[12px] font-normal text-content/50",
  label: "text-[12px] text-content/60",
  caption: "text-[11px] text-content/45",
  sectionTitle: "text-[13px] font-medium text-content",
} as const;

/** Row height of list and table rows. */
export const ROW_HEIGHT = 40;
export const ROW = "h-10";

export const PILL_BASE = "inline-flex items-center rounded-[5px] px-1.5 py-px text-[12px] font-medium tabular-nums";

/** Which theme the document is in, for canvas drawing. */
export const isLightTheme = () =>
  typeof document !== "undefined" && document.documentElement.classList.contains("theme-light");

export const toneHex = (tone: Tone, light = isLightTheme()): string =>
  tone === "muted" ? (light ? "#8A837C" : "#8A837C") : HEX[light ? "light" : "dark"][tone];
