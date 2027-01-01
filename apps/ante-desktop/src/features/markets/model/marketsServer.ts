import { invoke } from "@tauri-apps/api/core";

/** Settings › Markets: where `ante-markets` points (see `markets_server_report`). */
export type MarketsServerReport = {
  settingsPath: string;
  configured: boolean;
  reason: string;
  entry: boolean;
  command: string | null;
  serverPath: string | null;
  serverFileExists: boolean | null;
  usesBundled: boolean;
  bundledPath: string | null;
  bundledExists: boolean;
  nodePath: string | null;
  hasComments: boolean;
};

/** What "Use bundled ante-markets" did (same shape as the App tools sync). */
export type MarketsServerSync = {
  status: "changed" | "unchanged" | "has-comments" | "skipped-debug";
  message: string | null;
  snippet: string | null;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error ?? "");

export async function fetchMarketsServerReport(): Promise<MarketsServerReport> {
  try {
    return await invoke<MarketsServerReport>("markets_server_report");
  } catch (error) {
    throw new Error(message(error) || "The markets server status is unavailable.");
  }
}

/** Only ever on an explicit click; never at launch. */
export async function registerBundledMarketsServer(): Promise<MarketsServerSync> {
  try {
    return await invoke<MarketsServerSync>("markets_use_bundled");
  } catch (error) {
    throw new Error(message(error) || "Could not register the bundled server.");
  }
}

export type ServerSummary = { tone: "ok" | "warn" | "off"; label: string };

/** One-line status for the Settings row. */
export function summarizeServer(report: MarketsServerReport): ServerSummary {
  if (report.entry && report.serverFileExists === false) {
    return { tone: "warn", label: "Server file missing" };
  }
  if (report.configured) {
    return {
      tone: "ok",
      label: report.usesBundled ? "Using the bundled server" : "Configured (your own server)",
    };
  }
  if (report.hasComments && !report.entry) {
    return { tone: "off", label: "Not configured (settings.json has comments)" };
  }
  return { tone: report.entry ? "warn" : "off", label: report.reason || "Not configured" };
}

/** Offer the button unless the entry already runs the bundled server. */
export const offerBundled = (report: MarketsServerReport): boolean =>
  report.bundledExists && !(report.configured && report.usesBundled && report.serverFileExists);
