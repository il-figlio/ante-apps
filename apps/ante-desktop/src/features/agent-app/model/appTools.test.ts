import { describe, expect, it } from "vitest";
import { BUILT_IN_CATALOG } from "./agentAppCatalog";
import { appToolRows, filterAppTools, paletteCommands } from "./appTools";

describe("app tools rows and palette", () => {
  const plugin = { name: "plugin.hello.greet", summary: "Greet", inputSchema: { type: "object" }, mutates: false, destructive: false };
  const entries = [...BUILT_IN_CATALOG, plugin];

  it("badges access and source", () => {
    const rows = new Map(appToolRows(entries).map((r) => [r.name, r]));
    expect(rows.get("markets.list")).toMatchObject({ access: "read-only", source: "built-in" });
    expect(rows.get("automations.run")?.access).toBe("changes");
    expect(rows.get("sessions.delete")?.access).toBe("destructive");
    expect(rows.get("plugin.hello.greet")?.source).toBe("plugin");
  });

  it("filters by every word across name, summary, badge and source", () => {
    const rows = appToolRows(entries);
    expect(filterAppTools(rows, "markets watchlist").map((r) => r.name)).toEqual([
      "markets.watchlist.list", "markets.watchlist.add", "markets.watchlist.remove",
    ]);
    expect(filterAppTools(rows, "hello").length).toBe(1);
    expect(filterAppTools(rows, "destructive").map((r) => r.name)).toContain("sessions.delete");
    expect(filterAppTools(rows, "")).toHaveLength(rows.length);
  });

  it("palette lists no-required-input actions and plugin commands only", () => {
    const ids = paletteCommands(entries).map((c) => c.id);
    expect(ids).toContain("app:markets.list");
    expect(ids).toContain("app:automations.list");
    expect(ids).toContain("app:plugin.hello.greet");
    expect(ids).not.toContain("app:markets.get");
    expect(ids).not.toContain("app:automations.run");
    expect(ids).not.toContain("app:app.catalog");
  });
});
