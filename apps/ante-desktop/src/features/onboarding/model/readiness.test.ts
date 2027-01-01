import { describe, expect, it } from "vitest";
import {
  buildReadiness,
  summarizeReadiness,
  type PluginProbe,
  type ReadinessInput,
} from "./readiness";
import { probeReadiness } from "./readinessProbe";

const plugin = (id: string, o: Partial<PluginProbe> = {}): PluginProbe => ({
  id,
  active: true,
  trusted: true,
  builtin: true,
  bundled: true,
  error: null,
  ...o,
});

const good: ReadinessInput = {
  engine: { path: "/h/.ante/bin/ante", version: "0.3.4" },
  workspace: "/h/Ante",
  node: { available: true, bundled: true, path: "/App/node" },
  plugins: [plugin("slides"), plugin("sheets")],
  markets: { configured: true, reason: "" },
};

const byId = (items: ReturnType<typeof buildReadiness>, id: string) => {
  const item = items.find((i) => i.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};

describe("buildReadiness", () => {
  it("reports all six areas, all ready on a healthy machine", () => {
    const items = buildReadiness(good);
    expect(items.map((i) => i.id)).toEqual(["engine", "workspace", "node", "slides", "sheets", "markets"]);
    expect(items.every((i) => i.status === "ready" && i.fix === null)).toBe(true);
    expect(summarizeReadiness(items)).toEqual({ ready: 6, attention: 0, unknown: 0 });
  });

  it("labels Sheets as a preview", () => {
    expect(byId(buildReadiness(good), "sheets").label).toBe("Sheets (preview)");
  });

  it("explains every missing item with a fix", () => {
    const items = buildReadiness({
      engine: { path: null, version: null },
      workspace: null,
      node: { available: false, bundled: false, path: null },
      plugins: [],
      markets: { configured: false, reason: "ante-markets is not listed in Ante's settings" },
    });
    expect(items.every((i) => i.status === "attention")).toBe(true);
    for (const i of items) {
      expect(i.detail.length).toBeGreaterThan(0);
      expect(i.fix && i.fix.length).toBeTruthy();
    }
    expect(byId(items, "markets").detail).toContain("not listed");
  });

  it("flags a plugin that needs trust, is off or fails to load", () => {
    const items = buildReadiness({
      ...good,
      plugins: [
        plugin("slides", { trusted: false, builtin: false }),
        plugin("sheets", { error: "bad manifest" }),
      ],
    });
    expect(byId(items, "slides").detail).toContain("approval");
    expect(byId(items, "sheets").detail).toContain("bad manifest");
    const off = buildReadiness({ ...good, plugins: [plugin("slides", { active: false }), plugin("sheets")] });
    expect(byId(off, "slides").status).toBe("attention");
    expect(byId(off, "sheets").status).toBe("ready");
  });

  it("a builtin plugin needs no trust click", () => {
    const items = buildReadiness({ ...good, plugins: [plugin("slides", { trusted: false, builtin: true }), plugin("sheets")] });
    expect(byId(items, "slides").status).toBe("ready");
  });

  it("a ready plugin is not ready without Node", () => {
    const items = buildReadiness({ ...good, node: { available: false, bundled: false, path: null } });
    expect(byId(items, "slides").status).toBe("attention");
    expect(byId(items, "slides").detail).toContain("Node");
  });

  it("a failed probe is unknown, never ready", () => {
    const items = buildReadiness({ ...good, node: null, plugins: null, markets: null });
    expect(byId(items, "node").status).toBe("unknown");
    expect(byId(items, "slides").status).toBe("unknown");
    expect(byId(items, "sheets").status).toBe("unknown");
    expect(byId(items, "markets").status).toBe("unknown");
    expect(byId(items, "engine").status).toBe("ready");
    expect(items.filter((i) => i.status !== "ready").every((i) => i.fix)).toBe(true);
  });
});

describe("probeReadiness", () => {
  it("fails soft per probe", async () => {
    const input = await probeReadiness(
      { engine: { path: null, version: null }, workspace: "/w" },
      {
        node: async () => ({ available: true, bundled: false, path: "/n" }),
        plugins: async () => {
          throw new Error("old backend");
        },
        markets: async () => ({ configured: false, reason: "x" }),
      },
    );
    expect(input.node?.available).toBe(true);
    expect(input.plugins).toBeNull();
    expect(input.markets).toEqual({ configured: false, reason: "x" });
    expect(input.workspace).toBe("/w");
  });
});
