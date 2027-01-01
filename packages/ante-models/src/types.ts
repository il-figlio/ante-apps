/** What a model is a good pick for. Keep this list short; README.md defines each word. */
export const MODEL_TASKS = [
  "planning",
  "architecture",
  "implementation",
  "front-end",
  "code-review",
  "debugging",
  "search",
  "subagent",
  "long-context",
  "vision",
  "writing",
  "math",
  "data",
  "agentic",
] as const;
export type ModelTask = (typeof MODEL_TASKS)[number];

export const MODEL_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "moonshot",
  "alibaba",
  "deepseek",
  "zhipu",
  "minimax",
  "meta",
  "tencent",
  "xiaomi",
  "reflection",
  "nvidia",
] as const;
export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];

export const MODEL_INPUTS = ["text", "image", "audio", "video"] as const;
export type ModelInput = (typeof MODEL_INPUTS)[number];

/** Limits the validator enforces (validate.ts) and the README documents. */
export const MODEL_ENTRY_LIMITS = {
  summary: 48,
  description: 240,
  bestForMin: 1,
  bestForMax: 4,
  cautionsMax: 3,
  caution: 60,
} as const;

export type ModelEntry = {
  /** Canonical id, as the vendor's API names it (lowercase). */
  id: string;
  /** Other ids the same model goes by (CLI shorthands, gateway spellings). */
  aliases?: string[];
  /** Display name, e.g. "Claude Opus 5.5". */
  name: string;
  /** Shorter display name for tight spaces. */
  shortName?: string;
  provider: ModelProviderId;
  /** One line, at most 48 characters. */
  summary: string;
  /** At most 240 characters. */
  description: string;
  /** One to four tasks. */
  bestFor: ModelTask[];
  /** Zero to three, each at most 60 characters. */
  cautions: string[];
  input: ModelInput[];
  /** Tokens. */
  contextWindow?: number;
  openWeights?: boolean;
  /** From published output price per million tokens: 1 <= $2, 2 <= $10, 3 <= $30, 4 > $30. */
  costTier?: 1 | 2 | 3 | 4;
  /** YYYY-MM. */
  released?: string;
  /** https URLs backing every fact above; at least one. */
  sources: string[];
  /** YYYY-MM-DD the entry was last checked against its sources. */
  reviewed: string;
};
