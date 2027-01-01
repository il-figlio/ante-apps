import { useMemo, useState } from "react";
import type { AppActionCatalogEntry } from "../model/agentAppCatalog";
import { appToolRows, filterAppTools, type ToolAccess } from "../model/appTools";

const BADGE: Record<ToolAccess, string> = {
  "read-only": "border-content/10 text-content/60",
  changes: "border-amber-500/40 text-amber-600 dark:text-amber-400",
  destructive: "border-red-500/40 text-red-600 dark:text-red-400",
};

/**
 * Settings › Ante agents › App tools: every action the agent can call, built-in
 * or from a plugin. `entries` is `appCatalog()`; the integrator passes it.
 */
export function AppToolsList({ entries }: { entries: readonly AppActionCatalogEntry[] }) {
  const [query, setQuery] = useState("");
  const rows = useMemo(() => appToolRows(entries), [entries]);
  const shown = useMemo(() => filterAppTools(rows, query), [rows, query]);

  return (
    <section aria-label="App tools" className="flex flex-col gap-2">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={`Search ${rows.length} tools`}
        aria-label="Search app tools"
        spellCheck={false}
        className="h-8 rounded-md border border-content/10 bg-transparent px-2 text-[13px] text-content outline-none placeholder:text-content/40 focus:border-content/30"
      />
      {shown.length === 0 ? (
        <p className="text-[12px] text-content/50">No matching tools</p>
      ) : (
        <div className="max-h-[360px] overflow-auto rounded-md border border-content/10">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead className="text-content/50">
              <tr>
                <th className="sticky top-0 z-10 bg-background-base px-2 py-1.5 font-medium shadow-[inset_0_-1px_0_var(--color-stroke)]">Name</th>
                <th className="sticky top-0 z-10 bg-background-base px-2 py-1.5 font-medium shadow-[inset_0_-1px_0_var(--color-stroke)]">Summary</th>
                <th className="sticky top-0 z-10 bg-background-base px-2 py-1.5 font-medium shadow-[inset_0_-1px_0_var(--color-stroke)]">Access</th>
                <th className="sticky top-0 z-10 bg-background-base px-2 py-1.5 font-medium shadow-[inset_0_-1px_0_var(--color-stroke)]">Source</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <tr key={row.name} className="border-t border-content/5 align-top">
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-content">{row.name}</td>
                  <td className="px-2 py-1.5 text-content/70">{row.summary}</td>
                  <td className="px-2 py-1.5">
                    <span className={`whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] ${BADGE[row.access]}`}>
                      {row.access}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-content/60">{row.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
