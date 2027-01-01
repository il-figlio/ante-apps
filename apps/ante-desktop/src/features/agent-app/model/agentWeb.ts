import { invoke } from "@tauri-apps/api/core";

/**
 * Web search for agents. The providers (Parallel, Exa, Firecrawl) and their
 * keys live in Rust (`web_search.rs`); these actions only check the input
 * shape and pass it on, so every agent with app access, swarm workers
 * included, uses one interface whichever provider answers.
 */
export const WEB_ACTION_FIELDS = new Map<string, readonly string[]>([
  ["web.providers", []],
  [
    "web.search",
    [
      "query",
      "objective",
      "limit",
      "includeDomains",
      "excludeDomains",
      "provider",
    ],
  ],
  ["web.fetch", ["urls", "objective", "maxChars", "provider"]],
]);

export type WebProviderStatus = {
  id: string;
  label: string;
  configured: boolean;
};

export function listWebProviders(): Promise<WebProviderStatus[]> {
  return invoke<WebProviderStatus[]>("web_search_providers");
}

export function saveWebProviderKey(
  providerId: string,
  key: string,
): Promise<void> {
  return invoke("web_search_key_save", { providerId, key });
}

export function removeWebProviderKey(providerId: string): Promise<void> {
  return invoke("web_search_key_remove", { providerId });
}

function optionalString(
  input: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
}

function optionalInt(
  input: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) throw new Error(`${field} must be an integer`);
  return value as number;
}

function optionalStrings(
  input: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`${field} must be a list of strings`);
  return value as string[];
}

/**
 * Provider failures (no key, bad key, out of credits, offline) come back as
 * `{available: false, reason}` so the agent can read them and move on, as the
 * markets actions do. Bad input still throws.
 */
async function liveOrUnavailable(
  load: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return { available: true, ...((await load()) as object) };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function handleWebAction(
  action: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (action) {
    case "web.providers": {
      const providers = await listWebProviders();
      return {
        providers: providers.map(({ id, label, configured }) => ({
          id,
          label,
          configured,
        })),
        // With no key, searches go to Parallel's, then Exa's, free rate-limited server.
        default:
          providers.find((provider) => provider.configured)?.id ?? "keyless",
      };
    }
    case "web.search": {
      const query = optionalString(input, "query");
      if (!query?.trim()) throw new Error("query is required");
      const args = {
        query,
        objective: optionalString(input, "objective"),
        limit: optionalInt(input, "limit"),
        includeDomains: optionalStrings(input, "includeDomains"),
        excludeDomains: optionalStrings(input, "excludeDomains"),
        provider: optionalString(input, "provider"),
      };
      return liveOrUnavailable(() => invoke("web_search", args));
    }
    case "web.fetch": {
      const urls = optionalStrings(input, "urls");
      if (!urls?.length) throw new Error("urls must list at least one address");
      const args = {
        urls,
        objective: optionalString(input, "objective"),
        maxChars: optionalInt(input, "maxChars"),
        provider: optionalString(input, "provider"),
      };
      return liveOrUnavailable(() => invoke("web_fetch", args));
    }
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}
