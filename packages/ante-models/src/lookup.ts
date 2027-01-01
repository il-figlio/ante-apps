import { MODEL_ENTRIES } from "./entries";
import type { ModelEntry } from "./types";

/**
 * The comparable key for a model id as any harness spells it:
 *
 * - lowercase;
 * - drop a harness prefix up to the first ":" (`claude:opus-5-5`, `ante:...`);
 * - Ante ids (`<provider>~<credential>~<model>`): the text after the last "~";
 * - gateway ids (`anthropic/claude-opus-5.5`): the text after the last "/";
 * - drop a trailing launch suffix in brackets (`[1m]`, `[effort=high]`);
 * - drop a trailing date stamp (`-20261017`, `-2026-10-17`);
 * - "." and "_" become "-" (`claude-opus-5.5` and `claude-opus-5-5` are one key).
 *
 * Nothing else is stripped, so `gpt-6.2-sol-pro` and `gpt-6.2-sol` stay two keys. A four-digit
 * build suffix (`-1214`) is kept too: it can name a different build, so an entry lists the
 * builds it describes as aliases.
 */
export function modelKey(rawId: string): string {
  let id = rawId.trim().toLowerCase();
  const colon = id.indexOf(":");
  if (colon >= 0) id = id.slice(colon + 1);
  id = id.slice(id.lastIndexOf("~") + 1);
  id = id.slice(id.lastIndexOf("/") + 1);
  id = id.replace(/\[[^\]]*\]$/, "");
  id = id.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  return id.replace(/[._]/g, "-");
}

const indexes = new WeakMap<readonly ModelEntry[], Map<string, ModelEntry>>();

function indexFor(entries: readonly ModelEntry[]): Map<string, ModelEntry> {
  let index = indexes.get(entries);
  if (!index) {
    index = new Map();
    for (const entry of entries) {
      for (const id of [entry.id, ...(entry.aliases ?? [])]) {
        const key = modelKey(id);
        // First writer wins; validateEntries reports the clash.
        if (key && !index.has(key)) index.set(key, entry);
      }
    }
    indexes.set(entries, index);
  }
  return index;
}

/** The registry entry for a raw model id from any harness, or undefined. */
export function findModelEntry(
  rawId: string,
  entries: readonly ModelEntry[] = MODEL_ENTRIES,
): ModelEntry | undefined {
  const index = indexFor(entries);
  const lookup = (id: string) => {
    const key = modelKey(id);
    if (!key) return undefined;
    // Claude Code's native ids drop the vendor prefix (`opus-5-5`).
    return (
      index.get(key) ??
      (key.startsWith("claude-") ? undefined : index.get(`claude-${key}`))
    );
  };
  // A trailing gateway or runtime tag (`:free`, `:thinking`, `:latest`) after the model name.
  // The first ":" of a bare id is a harness prefix (`claude:opus-5-5`), never a tag.
  const tag = /^(.*[~/:][^:]+):[a-z0-9-]+$/i.exec(rawId.trim());
  return lookup(rawId) ?? (tag ? lookup(tag[1]) : undefined);
}
