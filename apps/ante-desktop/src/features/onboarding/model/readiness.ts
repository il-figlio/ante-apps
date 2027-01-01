import type { NodeStatus } from "./onboardingApi";

/**
 * The final onboarding step: is each part of the app ready, and if not, why
 * and what to do. Pure; the probes (existing status commands) run elsewhere
 * and a probe that failed is passed as `null` and reported as unknown, never
 * as ready.
 */

export type ReadinessId = "engine" | "workspace" | "node" | "slides" | "sheets" | "markets";
export type ReadinessStatus = "ready" | "attention" | "unknown";

export interface ReadinessItem {
  id: ReadinessId;
  label: string;
  status: ReadinessStatus;
  /** One line on what was found. */
  detail: string;
  /** What to do about it; present for everything that is not ready. */
  fix: string | null;
}

/** Plugin ids of the first-party plugins this step reports on. */
export const SLIDES_PLUGIN_ID = "slides";
export const SHEETS_PLUGIN_ID = "sheets";
/** Release decision: Sheets ships labelled preview. Set to "Sheets" to drop the label. */
export const SHEETS_LABEL = "Sheets (preview)";

/** The few `plugins_list` fields this step reads. */
export interface PluginProbe {
  id: string;
  active: boolean;
  trusted: boolean;
  builtin?: boolean;
  bundled?: boolean;
  error: string | null;
}

export interface ReadinessInput {
  /** The ante binary the app will use, or null when there is none. */
  engine: { path: string | null; version: string | null };
  workspace: string | null;
  /** null: the probe failed. */
  node: NodeStatus | null;
  /** null: `plugins_list` failed. */
  plugins: PluginProbe[] | null;
  /** null: `markets_status` failed. */
  markets: { configured: boolean; reason: string } | null;
}

function ready(id: ReadinessId, label: string, detail: string): ReadinessItem {
  return { id, label, status: "ready", detail, fix: null };
}
function attention(id: ReadinessId, label: string, detail: string, fix: string): ReadinessItem {
  return { id, label, status: "attention", detail, fix };
}
function unknown(id: ReadinessId, label: string, detail: string, fix: string): ReadinessItem {
  return { id, label, status: "unknown", detail, fix };
}

function pluginItem(
  id: ReadinessId,
  label: string,
  pluginId: string,
  node: NodeStatus | null,
  plugins: PluginProbe[] | null,
): ReadinessItem {
  if (!plugins) {
    return unknown(
      id,
      label,
      "Could not check the plugin list.",
      "Open Settings › Plugins after setup to see its state.",
    );
  }
  const p = plugins.find((x) => x.id === pluginId);
  if (!p) {
    return attention(
      id,
      label,
      "Not installed.",
      "This build did not include it. Reinstall Ante Desktop to get it.",
    );
  }
  if (p.error) {
    return attention(id, label, `Could not load: ${p.error}`, "Open Settings › Plugins for details.");
  }
  if (!p.trusted && !p.builtin) {
    return attention(
      id,
      label,
      "Installed, but waiting for your approval.",
      "Open Settings › Plugins and trust it before first use.",
    );
  }
  if (!p.active) {
    return attention(id, label, "Installed but turned off.", "Turn it on in Settings › Plugins.");
  }
  if (node && !node.available) {
    return attention(
      id,
      label,
      "Ready, but it needs Node to run and none was found.",
      "Install Node.js (nodejs.org), then reopen the app.",
    );
  }
  return ready(id, label, "Ready.");
}

export function buildReadiness(input: ReadinessInput): ReadinessItem[] {
  const items: ReadinessItem[] = [];

  items.push(
    input.engine.path
      ? ready(
          "engine",
          "ante engine",
          `ante${input.engine.version ? ` ${input.engine.version}` : ""} at ${input.engine.path}`,
        )
      : attention(
          "engine",
          "ante engine",
          "No ante engine found.",
          "Sessions cannot start until it is installed. Run setup again from Settings, or install ante and reopen the app.",
        ),
  );

  items.push(
    input.workspace
      ? ready("workspace", "Workspace folder", input.workspace)
      : attention(
          "workspace",
          "Workspace folder",
          "No workspace folder chosen.",
          "Pick one in Settings; until then new projects ask for a folder each time.",
        ),
  );

  const node = input.node;
  items.push(
    node === null
      ? unknown("node", "Node.js", "Could not check.", "Slides, Sheets and Markets need Node; open them to find out.")
      : node.available
        ? ready("node", "Node.js", node.bundled ? "Built into this app." : `System Node at ${node.path ?? "unknown path"}`)
        : attention(
            "node",
            "Node.js",
            "Not found.",
            "Slides, Sheets and Markets need it. Install Node.js (nodejs.org) and reopen the app.",
          ),
  );

  items.push(pluginItem("slides", "Slides", SLIDES_PLUGIN_ID, node, input.plugins));
  items.push(pluginItem("sheets", SHEETS_LABEL, SHEETS_PLUGIN_ID, node, input.plugins));

  const m = input.markets;
  items.push(
    m === null
      ? unknown("markets", "Markets", "Could not check.", "Open Markets from the sidebar to find out.")
      : m.configured
        ? ready("markets", "Markets", "Connected.")
        : attention(
            "markets",
            "Markets",
            m.reason || "Not set up.",
            "Optional. Set it up in Settings › Markets when you want it.",
          ),
  );

  return items;
}

/** Counts for the summary line. */
export function summarizeReadiness(items: ReadinessItem[]): {
  ready: number;
  attention: number;
  unknown: number;
} {
  const out = { ready: 0, attention: 0, unknown: 0 };
  for (const i of items) out[i.status] += 1;
  return out;
}
