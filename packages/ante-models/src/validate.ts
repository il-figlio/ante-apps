import { modelKey } from "./lookup";
import { MODEL_PROVIDERS } from "./providers";
import {
  MODEL_ENTRY_LIMITS as LIMITS,
  MODEL_INPUTS,
  MODEL_TASKS,
  type ModelEntry,
} from "./types";

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

// A regex rather than `new URL`: the package's lib is plain ES2020, no DOM or Node globals.
const HTTPS_URL = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i;

function isHttps(url: string): boolean {
  return HTTPS_URL.test(url);
}

/**
 * Text that goes into an agent's prompt as one line of <model_guide>: a line break or an angle
 * bracket there could end the block early or start a new instruction.
 */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f<>]/;

/** Every problem with the entries, one line each; empty means valid. */
export function validateEntries(entries: readonly ModelEntry[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const keys = new Map<string, string>();
  const keyEntry = new Map<string, string>();
  for (const [i, entry] of entries.entries()) {
    const at = `${entry?.id || `entry ${i}`}:`;
    const fail = (message: string) => problems.push(`${at} ${message}`);
    if (!entry.id || entry.id !== entry.id.trim()) fail("id is empty or padded");
    if (ids.has(entry.id)) fail("duplicate id");
    ids.add(entry.id);
    for (const id of [entry.id, ...(entry.aliases ?? [])]) {
      const key = modelKey(id);
      if (!key) {
        fail(`"${id}" has an empty lookup key`);
        continue;
      }
      // An id the lookup rewrites (uppercase, a prefix, a date stamp) would match other ids too.
      if (id !== id.toLowerCase() || key !== id.replace(/[._]/g, "-"))
        fail(`"${id}" is not a plain lowercase id (its lookup key is "${key}")`);
      const owner = keys.get(key);
      if (owner !== undefined)
        fail(`"${id}" has the same lookup key "${key}" as "${owner}"`);
      else {
        keys.set(key, id);
        keyEntry.set(key, entry.id);
      }
    }
    for (const [field, text] of [
      ["id", entry.id],
      ...(entry.aliases ?? []).map((alias) => ["alias", alias]),
      ["name", entry.name],
      ["shortName", entry.shortName],
      ["summary", entry.summary],
      ["description", entry.description],
      ...(entry.cautions ?? []).map((caution) => ["caution", caution]),
    ] as const)
      if (typeof text === "string" && UNSAFE_TEXT.test(text))
        fail(`${field} has a line break, control character or angle bracket`);
    if (!entry.name?.trim()) fail("name is empty");
    if (entry.shortName !== undefined && !entry.shortName.trim())
      fail("shortName is empty");
    if (!Object.prototype.hasOwnProperty.call(MODEL_PROVIDERS, entry.provider))
      fail(`unknown provider "${entry.provider}"`);
    if (!entry.summary?.trim()) fail("summary is empty");
    else if (entry.summary.length > LIMITS.summary)
      fail(`summary is ${entry.summary.length} characters (max ${LIMITS.summary})`);
    if (!entry.description?.trim()) fail("description is empty");
    else if (entry.description.length > LIMITS.description)
      fail(
        `description is ${entry.description.length} characters (max ${LIMITS.description})`,
      );
    const bestFor = entry.bestFor ?? [];
    if (bestFor.length < LIMITS.bestForMin || bestFor.length > LIMITS.bestForMax)
      fail(`bestFor has ${bestFor.length} tasks (${LIMITS.bestForMin}-${LIMITS.bestForMax})`);
    if (new Set(bestFor).size !== bestFor.length) fail("bestFor repeats a task");
    for (const task of bestFor)
      if (!(MODEL_TASKS as readonly string[]).includes(task))
        fail(`unknown task "${task}"`);
    const cautions = entry.cautions ?? [];
    if (cautions.length > LIMITS.cautionsMax)
      fail(`${cautions.length} cautions (max ${LIMITS.cautionsMax})`);
    for (const caution of cautions) {
      if (!caution.trim()) fail("empty caution");
      else if (caution.length > LIMITS.caution)
        fail(`caution "${caution}" is ${caution.length} characters (max ${LIMITS.caution})`);
    }
    if (!entry.input?.length) fail("input is empty");
    for (const input of entry.input ?? [])
      if (!(MODEL_INPUTS as readonly string[]).includes(input))
        fail(`unknown input "${input}"`);
    if (
      entry.contextWindow !== undefined &&
      !(Number.isInteger(entry.contextWindow) && entry.contextWindow > 0)
    )
      fail("contextWindow is not a positive integer");
    if (entry.costTier !== undefined && ![1, 2, 3, 4].includes(entry.costTier))
      fail(`costTier ${entry.costTier} is not 1-4`);
    if (entry.released !== undefined && !MONTH.test(entry.released))
      fail(`released "${entry.released}" is not YYYY-MM`);
    if (!entry.sources?.length) fail("no sources");
    for (const source of entry.sources ?? [])
      if (!isHttps(source)) fail(`source "${source}" is not an https URL`);
    if (!DATE.test(entry.reviewed ?? ""))
      fail(`reviewed "${entry.reviewed}" is not YYYY-MM-DD`);
  }
  // Claude Code's short ids (`opus-5-5`) fall back to `claude-<id>`; a bare key that another entry
  // has with that prefix would answer first and take its lookups.
  for (const [key, id] of keys)
    if (
      !key.startsWith("claude-") &&
      keys.has(`claude-${key}`) &&
      keyEntry.get(`claude-${key}`) !== keyEntry.get(key)
    )
      problems.push(`${id}: its lookup key "${key}" hides "${keys.get(`claude-${key}`)}" from Claude Code ids`);
  return problems;
}
