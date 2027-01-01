import type { ModelEntry } from "./types";

function contextLabel(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/** One line for a prompt: what the model is, what to use it for, what it costs. */
export function modelGuideLine(entry: ModelEntry): string {
  const parts = [`${entry.id} — ${entry.name}: ${entry.summary.replace(/\.$/, "")}.`];
  if (entry.bestFor.length) parts.push(`Best for: ${entry.bestFor.join(", ")}.`);
  if (entry.cautions.length)
    parts.push(`Cautions: ${entry.cautions.map((c) => c.replace(/\.$/, "")).join("; ")}.`);
  if (entry.costTier) parts.push(`Cost: ${"$".repeat(entry.costTier)}.`);
  if (entry.contextWindow) parts.push(`Context: ${contextLabel(entry.contextWindow)}.`);
  return parts.join(" ");
}

/** Compact guide for prompts, one line per entry, in the order given. */
export function modelGuide(entries: readonly ModelEntry[]): string {
  return entries.map(modelGuideLine).join("\n");
}
