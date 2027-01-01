import type { AppActionCatalogEntry } from "./agentAppCatalog";

export type ToolAccess = "read-only" | "changes" | "destructive";
export type AppToolRow = {
  name: string;
  summary: string;
  access: ToolAccess;
  source: "built-in" | "plugin";
};

export const toolAccess = (entry: AppActionCatalogEntry): ToolAccess =>
  entry.destructive ? "destructive" : entry.mutates ? "changes" : "read-only";

export const toolSource = (name: string): "built-in" | "plugin" =>
  name.startsWith("plugin.") ? "plugin" : "built-in";

export function appToolRows(entries: readonly AppActionCatalogEntry[]): AppToolRow[] {
  return entries.map((entry) => ({
    name: entry.name,
    summary: entry.summary,
    access: toolAccess(entry),
    source: toolSource(entry.name),
  }));
}

/** Case-insensitive match on name, summary, badge and source; every word must hit. */
export function filterAppTools(rows: readonly AppToolRow[], query: string): AppToolRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...rows];
  return rows.filter((row) => {
    const hay = `${row.name} ${row.summary} ${row.access} ${row.source}`.toLowerCase();
    return words.every((word) => hay.includes(word));
  });
}

export type PaletteCommand = {
  /** `app:<action name>`; the integrator runs it through the app-action handler. */
  id: string;
  label: string;
  hint?: string;
  source: "built-in" | "plugin";
};

/** Whether an action can run with an empty input. */
const needsNoInput = (entry: AppActionCatalogEntry) =>
  !(entry.inputSchema.required?.length);

/**
 * Catalog actions that take no required input (the command palette runs them
 * with `{}`) and every plugin command, which may ask for nothing or take a
 * default. `app.catalog` itself is left out: it shows nothing in the palette.
 */
export function paletteCommands(entries: readonly AppActionCatalogEntry[]): PaletteCommand[] {
  return entries
    .filter((entry) => entry.name !== "app.catalog")
    .filter((entry) => toolSource(entry.name) === "plugin" || needsNoInput(entry))
    .map((entry) => ({
      id: `app:${entry.name}`,
      label: entry.name,
      hint: toolAccess(entry) === "read-only" ? undefined : toolAccess(entry),
      source: toolSource(entry.name),
    }));
}
