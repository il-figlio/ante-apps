/**
 * The identity of one Ante: how its pixel avatar looks. Plain data, versioned,
 * with a validator and a deterministic default derived from the Ante's id so
 * Antes that never customised anything need no migration.
 */

export const IDENTITY_VERSION = 1;

export const BODIES = ["ante-mascot"] as const;
/** Bodies older saves may carry: the Antigma arrowhead body is gone and reads as the mascot. */
const LEGACY_BODIES: readonly string[] = ["ante-mark"];
export const EYES = [
  "open",
  "big",
  "small",
  "closed",
  "heart",
  "x",
  "sparkle",
  "wink",
] as const;
export const GLASSES = ["none", "round", "shades", "visor"] as const;
export const POSES = ["auto", "neutral", "walking", "cheer", "wait"] as const;
export const MOODS = [
  "idle",
  "working",
  "needs-you",
  "happy",
  "sleepy",
  "error",
] as const;
/** Moods an Ante can rest in while nothing is happening. */
export const RESTING_MOODS = ["idle", "happy", "sleepy"] as const;
export const EMOTES = [
  "none",
  "sparkle",
  "q",
  "bang",
  "z",
  "heart",
  "drop",
  "dots",
  "puff",
] as const;
export const BACKGROUNDS = ["none", "tint", "dots", "stripes", "night"] as const;

/** The brand colours (ante-studio brand.css), the first offer of the customizer. */
export const BRAND_COLORS = {
  accent: "#EA5518",
  accent2: "#F28A3C",
  accentInk: "#B33E0E",
  ink: "#211D19",
  paper: "#F4F1EE",
  dim: "#9A928B",
  dimDeep: "#625950",
} as const;

/** What the customizer offers, in order: brand accent and its shades first, then neutrals. */
export const BRAND_PALETTE = [
  BRAND_COLORS.accent,
  BRAND_COLORS.accent2,
  BRAND_COLORS.accentInk,
  BRAND_COLORS.ink,
  BRAND_COLORS.dimDeep,
  BRAND_COLORS.dim,
  BRAND_COLORS.paper,
] as const;

/**
 * The colour of a pre-brand Ante (the desktop's MONO_COLORS: tab-group colors minus grey,
 * plus indigo). No longer offered, but a saved identity keeps it.
 */
export const LEGACY_PALETTE = [
  "hsl(211 92% 62%)",
  "hsl(12 80% 58%)",
  "hsl(45 90% 55%)",
  "hsl(142 55% 50%)",
  "hsl(330 70% 62%)",
  "hsl(280 55% 62%)",
  "hsl(175 55% 48%)",
  "hsl(25 85% 58%)",
  "hsl(245 75% 65%)",
] as const;

/** Every colour an identity may hold: the brand palette first, then the legacy ones. */
export const ANTE_PALETTE = [...BRAND_PALETTE, ...LEGACY_PALETTE] as const;

export type AnteBody = (typeof BODIES)[number];
export type AnteEyes = (typeof EYES)[number];
export type AnteGlasses = (typeof GLASSES)[number];
export type AnteMood = (typeof MOODS)[number];
export type AnteRestingMood = (typeof RESTING_MOODS)[number];
export type AnteEmote = (typeof EMOTES)[number];
export type AnteBackground = (typeof BACKGROUNDS)[number];

export type AnteIdentity = {
  version: typeof IDENTITY_VERSION;
  body: AnteBody;
  /** One of `ANTE_PALETTE`; the brand orange by default. */
  color: string;
  eyes: AnteEyes;
  glasses: AnteGlasses;
  blush: boolean;
  restingMood: AnteRestingMood;
  /** The glyph floating above the head while the mood has none of its own. */
  emote: AnteEmote;
  background: AnteBackground;
  pose?: (typeof POSES)[number];
  still?: boolean;
  quietSound?: boolean;
};

function preferences(v: Record<string, unknown>) {
  return {
    ...(includes(POSES, v.pose) && { pose: v.pose }),
    ...(typeof v.still === "boolean" && { still: v.still }),
    ...(typeof v.quietSound === "boolean" && { quietSound: v.quietSound }),
  };
}

const includes = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

/** FNV-1a: the same id gives the same number everywhere. */
export function hashId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const DEFAULT_EYES: readonly AnteEyes[] = ["open", "open", "big", "small", "wink", "sparkle"];

/**
 * The identity an Ante has until its owner changes it, derived from its id.
 * Always the brand orange mascot: the Ante's own tab colour (`base`) no longer
 * tints it. A colour the owner saved in an identity is kept as it is.
 */
export function defaultIdentity(id: string, _base: { color?: string } = {}): AnteIdentity {
  const h = hashId(id);
  return {
    version: IDENTITY_VERSION,
    body: "ante-mascot",
    color: BRAND_COLORS.accent,
    eyes: DEFAULT_EYES[(h >>> 4) % DEFAULT_EYES.length],
    glasses: (h >>> 8) % 5 === 0 ? GLASSES[1 + ((h >>> 12) % 3)] : "none",
    blush: (h >>> 16) % 4 === 0,
    restingMood: "idle",
    emote: "none",
    background: "none",
  };
}

/** A random identity; pass a seeded `rng` in tests. */
export function randomIdentity(rng: () => number = Math.random): AnteIdentity {
  const pick = <T,>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
  return {
    version: IDENTITY_VERSION,
    body: pick(BODIES),
    color: pick(BRAND_PALETTE),
    eyes: pick(EYES),
    glasses: pick(GLASSES),
    blush: rng() < 0.35,
    restingMood: pick(RESTING_MOODS),
    emote: pick(EMOTES),
    background: pick(BACKGROUNDS),
  };
}

export type IdentityCheck =
  | { ok: true; value: AnteIdentity }
  | { ok: false; errors: string[] };

/** Strict check of a stored value: every field present and in range. */
export function validateIdentity(value: unknown): IdentityCheck {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["identity must be an object"] };
  }
  const v = value as Record<string, unknown>;
  if (v.version !== IDENTITY_VERSION) errors.push(`version must be ${IDENTITY_VERSION}`);
  if (!includes(BODIES, v.body) && !LEGACY_BODIES.includes(v.body as string)) errors.push("body is not a known body");
  if (!includes(ANTE_PALETTE, v.color)) errors.push("color is not in the palette");
  if (!includes(EYES, v.eyes)) errors.push("eyes is not a known eye style");
  if (!includes(GLASSES, v.glasses)) errors.push("glasses is not a known style");
  if (typeof v.blush !== "boolean") errors.push("blush must be true or false");
  if (!includes(RESTING_MOODS, v.restingMood)) errors.push("restingMood is not a resting mood");
  if (!includes(EMOTES, v.emote)) errors.push("emote is not a known emote");
  if (!includes(BACKGROUNDS, v.background)) errors.push("background is not a known background");
  if (v.pose !== undefined && !includes(POSES, v.pose)) errors.push("unknown pose");
  if (v.still !== undefined && typeof v.still !== "boolean") errors.push("invalid motion setting");
  if (v.quietSound !== undefined && typeof v.quietSound !== "boolean") errors.push("invalid sound setting");
  if (errors.length) return { ok: false, errors };
  // Rebuilt from the checked fields: an extra key on the input (a huge string,
  // a nested object) never travels on in the value.
  return {
    ok: true,
    value: {
      version: IDENTITY_VERSION,
      body: "ante-mascot",
      color: v.color as string,
      eyes: v.eyes as AnteEyes,
      glasses: v.glasses as AnteGlasses,
      blush: v.blush as boolean,
      restingMood: v.restingMood as AnteRestingMood,
      emote: v.emote as AnteEmote,
      background: v.background as AnteBackground,
      ...preferences(v),
    },
  };
}

/**
 * Whatever was stored, as a usable identity: fields that check out are kept,
 * the rest come from the id's default. Missing or unreadable data is the
 * default whole, so an Ante that never saved one needs no migration.
 */
export function resolveIdentity(
  stored: unknown,
  id: string,
  base: { color?: string } = {},
): AnteIdentity {
  const fallback = defaultIdentity(id, base);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return fallback;
  const v = stored as Record<string, unknown>;
  // A newer version may mean different fields; don't guess at it.
  if (typeof v.version === "number" && v.version > IDENTITY_VERSION) return fallback;
  return {
    version: IDENTITY_VERSION,
    body: "ante-mascot",
    color: includes(ANTE_PALETTE, v.color) ? v.color : fallback.color,
    eyes: includes(EYES, v.eyes) ? v.eyes : fallback.eyes,
    glasses: includes(GLASSES, v.glasses) ? v.glasses : fallback.glasses,
    blush: typeof v.blush === "boolean" ? v.blush : fallback.blush,
    restingMood: includes(RESTING_MOODS, v.restingMood) ? v.restingMood : fallback.restingMood,
    emote: includes(EMOTES, v.emote) ? v.emote : fallback.emote,
    background: includes(BACKGROUNDS, v.background) ? v.background : fallback.background,
    ...preferences(v),
  };
}

/** What the live state of an Ante's work looks like to the resolver. */
export type AnteStatus =
  | "idle"
  | "working"
  | "needs-you"
  | "finished"
  | "error"
  | "offline";

/** The mood a live status plays; idle plays whatever the Ante rests in. */
export function moodFor(status: AnteStatus | string | undefined): AnteMood {
  switch (status) {
    case "working":
      return "working";
    case "needs-you":
      return "needs-you";
    case "finished":
      return "happy";
    case "error":
      return "error";
    case "offline":
      return "sleepy";
    default:
      return "idle";
  }
}

/** `moodFor`, but an idle Ante plays its own resting mood. */
export function moodForIdentity(
  identity: Pick<AnteIdentity, "restingMood">,
  status: AnteStatus | string | undefined,
): AnteMood {
  const mood = moodFor(status);
  return mood === "idle" ? identity.restingMood : mood;
}
