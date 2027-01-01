import { storeItem } from "../../../shared/lib/storedChange";
import {
  BRAND_COLORS,
  EYES,
  IDENTITY_VERSION,
  hashId,
  randomIdentity,
  type AnteIdentity,
} from "@ante/identity";

/**
 * How Antes look across the app (Settings > Chat > Ante looks):
 * - default: every Ante is the plain brand Ante;
 * - random: each Ante gets its own generated variation, stable for its id and
 *   the current shuffle, varying only the traits the user allows;
 * - customized: what each Ante saved in its customizer (else its own default).
 * Saved identities are never changed by this; it only decides what is drawn.
 */
export type AnteLooksMode = "default" | "random" | "customized";

export const ANTE_LOOK_TRAITS = [
  "color",
  "eyes",
  "glasses",
  "blush",
  "restingMood",
  "emote",
] as const;
export type AnteLookTrait = (typeof ANTE_LOOK_TRAITS)[number];

export type AnteLooks = {
  mode: AnteLooksMode;
  /** The traits a random look may change; the rest stay the plain Ante's. */
  traits: AnteLookTrait[];
  /** Changed by Shuffle, so every Ante is dealt a new variation. */
  seed: number;
};

export const ANTE_LOOKS_KEY = "ante-desktop:ante-looks";
export const ANTE_LOOKS_CHANGE_EVENT = "ante-desktop:ante-looks-change";
export const DEFAULT_ANTE_LOOKS: AnteLooks = {
  // Keeps what people already customized showing after an update.
  mode: "customized",
  traits: ["color", "eyes", "glasses", "blush"],
  seed: 0,
};

/**
 * Colors a random look picks from: the brand oranges and the dim greys. Not
 * the near-black ink or the paper white (each vanishes on one theme), and not
 * the older tab colors, so Antes have a distinct palette.
 */
const RANDOM_COLORS = [
  BRAND_COLORS.accent,
  BRAND_COLORS.accent2,
  BRAND_COLORS.accentInk,
  BRAND_COLORS.dim,
];

/** Eyes a random look picks from: not X, which reads as a failed agent. */
const RANDOM_EYES = EYES.filter((eyes) => eyes !== "x");

/** The plain brand Ante. */
export const PLAIN_IDENTITY: AnteIdentity = {
  version: IDENTITY_VERSION,
  body: "ante-mascot",
  color: BRAND_COLORS.accent,
  eyes: "open",
  glasses: "none",
  blush: false,
  restingMood: "idle",
  emote: "none",
  background: "none",
};

export function parseAnteLooks(raw: string | null): AnteLooks {
  try {
    const v = JSON.parse(raw ?? "") as Partial<AnteLooks>;
    const mode = (["default", "random", "customized"] as const).find((m) => m === v.mode);
    return {
      mode: mode ?? DEFAULT_ANTE_LOOKS.mode,
      traits: Array.isArray(v.traits)
        ? ANTE_LOOK_TRAITS.filter((t) => v.traits!.includes(t))
        : DEFAULT_ANTE_LOOKS.traits,
      seed: Number.isInteger(v.seed) ? (v.seed as number) : 0,
    };
  } catch {
    return DEFAULT_ANTE_LOOKS;
  }
}

let cached: AnteLooks | null = null;

export function loadAnteLooks(): AnteLooks {
  if (cached) return cached;
  try {
    cached = parseAnteLooks(localStorage.getItem(ANTE_LOOKS_KEY));
  } catch {
    cached = DEFAULT_ANTE_LOOKS;
  }
  return cached;
}

export function saveAnteLooks(looks: AnteLooks) {
  cached = looks;
  try {
    storeItem(ANTE_LOOKS_KEY, JSON.stringify(looks));
  } catch {
    // Storage blocked: the choice lasts for this session.
  }
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(ANTE_LOOKS_CHANGE_EVENT));
}

/** Forgets the cached choice; for tests and other windows' changes. */
export function reloadAnteLooks() {
  cached = null;
}

/** mulberry32 over a hash: the same id and seed give the same sequence. */
function seededRng(key: string): () => number {
  let state = hashId(key);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One Ante's random look: the plain Ante with the allowed traits varied. */
export function randomLook(id: string, looks: Pick<AnteLooks, "traits" | "seed">): AnteIdentity {
  const rng = seededRng(`${looks.seed}:${id}`);
  const dealt: AnteIdentity = {
    ...randomIdentity(rng),
    color: RANDOM_COLORS[Math.floor(rng() * RANDOM_COLORS.length)],
    eyes: RANDOM_EYES[Math.floor(rng() * RANDOM_EYES.length)],
  };
  const look: AnteIdentity = { ...PLAIN_IDENTITY };
  for (const trait of looks.traits) (look as Record<AnteLookTrait, unknown>)[trait] = dealt[trait];
  return look;
}

/** What to draw for an Ante whose own (saved or default) identity is `own`. */
export function lookFor(id: string, own: AnteIdentity, looks: AnteLooks = loadAnteLooks()): AnteIdentity {
  if (looks.mode === "default") return PLAIN_IDENTITY;
  if (looks.mode === "random") return randomLook(id, looks);
  return own;
}
