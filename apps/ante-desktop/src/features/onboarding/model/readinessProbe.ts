import { invoke } from "@tauri-apps/api/core";
import { loadNodeStatus } from "./onboardingApi";
import type { PluginProbe, ReadinessInput } from "./readiness";

type Probes = {
  node: () => Promise<ReadinessInput["node"]>;
  plugins: () => Promise<PluginProbe[]>;
  markets: () => Promise<{ configured: boolean; reason: string }>;
};

function parsePlugins(raw: unknown): PluginProbe[] {
  const list = (raw as { plugins?: unknown } | null)?.plugins;
  if (!Array.isArray(list)) throw new Error("plugins_list: unexpected shape");
  return list
    .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
    .map((p) => ({
      id: String(p.id ?? ""),
      active: p.active === true,
      trusted: p.trusted === true,
      builtin: p.builtin === true,
      bundled: p.bundled === true,
      error: typeof p.error === "string" && p.error ? p.error : null,
    }));
}

function parseMarkets(raw: unknown): { configured: boolean; reason: string } {
  const o = (raw ?? {}) as { configured?: unknown; reason?: unknown };
  return { configured: o.configured === true, reason: typeof o.reason === "string" ? o.reason : "" };
}

const defaultProbes: Probes = {
  node: loadNodeStatus,
  plugins: async () => parsePlugins(await invoke("plugins_list", { cwd: null })),
  markets: async () => parseMarkets(await invoke("markets_status")),
};

/**
 * Runs the existing status commands side by side. A probe that fails (an
 * older backend, no Tauri) yields null and is reported as unknown, so one
 * broken probe never hides the others or blocks "Open Ante".
 */
export async function probeReadiness(
  base: Pick<ReadinessInput, "engine" | "workspace">,
  probes: Probes = defaultProbes,
): Promise<ReadinessInput> {
  const [node, plugins, markets] = await Promise.allSettled([
    probes.node(),
    probes.plugins(),
    probes.markets(),
  ]);
  return {
    ...base,
    node: node.status === "fulfilled" ? node.value : null,
    plugins: plugins.status === "fulfilled" ? plugins.value : null,
    markets: markets.status === "fulfilled" ? markets.value : null,
  };
}

export { parsePlugins, parseMarkets };
