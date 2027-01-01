import { BRAND_COLORS, type AnteIdentity } from "@ante/identity";

/** A short, editable name. Use the next free number only for a repeated name. */
export function newAgentName(project: string, names: readonly string[]): string {
  const label = project.trim().replace(/\s+/g, " ");
  const base = label && label !== "~" && !/[\\/]/.test(label) && label.length <= 26
    ? `${label} assistant`
    : "Assistant";
  const taken = new Set(names.map((name) => name.trim().toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
}

/**
 * The word an Ante's look gives its name ("AnteShades", "AnteWink"): its most
 * distinctive trait, in this order: glasses, eyes, emote, blush, resting mood,
 * then colour. A plain brand Ante is "AnteClassic".
 */
const GLASSES: Partial<Record<AnteIdentity["glasses"], string>> = {
  round: "Specs",
  shades: "Shades",
  visor: "Visor",
};
const EYES: Partial<Record<AnteIdentity["eyes"], string>> = {
  big: "Bright",
  small: "Beady",
  closed: "Dozy",
  heart: "Heart",
  x: "Dizzy",
  sparkle: "Sparkle",
  wink: "Wink",
};
const EMOTES: Partial<Record<AnteIdentity["emote"], string>> = {
  sparkle: "Glimmer",
  q: "Curious",
  bang: "Alert",
  z: "Snooze",
  heart: "Fond",
  drop: "Drip",
  dots: "Musing",
  puff: "Puff",
};
const MOODS: Partial<Record<AnteIdentity["restingMood"], string>> = {
  happy: "Sunny",
  sleepy: "Sleepy",
};
const COLORS: Record<string, string> = {
  [BRAND_COLORS.accent2]: "Amber",
  [BRAND_COLORS.accentInk]: "Rust",
  [BRAND_COLORS.ink]: "Ink",
  [BRAND_COLORS.dimDeep]: "Slate",
  [BRAND_COLORS.dim]: "Ash",
  [BRAND_COLORS.paper]: "Pearl",
};

export function lookWord(identity: AnteIdentity): string {
  return (
    GLASSES[identity.glasses] ??
    EYES[identity.eyes] ??
    EMOTES[identity.emote] ??
    (identity.blush ? "Blush" : undefined) ??
    MOODS[identity.restingMood] ??
    COLORS[identity.color] ??
    "Classic"
  );
}

export const lookName = (identity: AnteIdentity) => `Ante${lookWord(identity)}`;
