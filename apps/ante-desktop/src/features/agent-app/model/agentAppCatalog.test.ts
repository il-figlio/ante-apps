import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { FIELDS, handleAgentApp, type AgentAppHost } from "./agentApp";
import {
  appCatalog,
  BUILT_IN_CATALOG,
  registerCatalogSource,
} from "./agentAppCatalog";
import type { Session } from "../../sessions/model/session";
import { DESKTOP_SOURCE, roamFiles, type RoamSurface } from "./desktopSource";

const source = { id: "s1", cwd: "/tmp/p" } as unknown as Session;
const host = { turnOrigin: () => "desktop" } as unknown as AgentAppHost;

describe("app action catalog", () => {
  it("has an entry for every dispatcher action and nothing else", () => {
    const names = BUILT_IN_CATALOG.map((entry) => entry.name).sort();
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...FIELDS.keys()].sort());
  });

  it("covers every switch case in agentApp.ts and agentItems.ts", () => {
    const names = new Set(BUILT_IN_CATALOG.map((entry) => entry.name));
    for (const file of ["agentApp.ts", "agentItems.ts", "agentPreview.ts"]) {
      let text = "";
      try {
        text = readFileSync(
          new URL(file === "agentPreview.ts" ? "../../preview/model/agentPreview.ts" : `./${file}`, import.meta.url),
          "utf8",
        );
      } catch {
        continue;
      }
      for (const match of text.matchAll(/case "([a-zA-Z]+\.[a-zA-Z]+)"/g))
        expect(names.has(match[1]), `${match[1]} (${file}) missing from catalog`).toBe(true);
    }
  });

  it("schemas only name fields the dispatcher accepts", () => {
    for (const entry of BUILT_IN_CATALOG) {
      const allowed = FIELDS.get(entry.name)!;
      const properties = Object.keys(entry.inputSchema.properties ?? {});
      for (const key of properties)
        expect(allowed, `${entry.name}.${key}`).toContain(key);
      for (const key of entry.inputSchema.required ?? [])
        expect(properties).toContain(key);
      expect(entry.destructive && !entry.mutates).toBe(false);
    }
    const destructive = BUILT_IN_CATALOG.filter((e) => e.destructive).map((e) => e.name);
    expect(destructive).toEqual(expect.arrayContaining(["sessions.delete", "sessions.archive", "sessions.stop"]));
  });

  it("includes the Roam file guide without reading or disclosing the caller’s folder", async () => {
    const result = await handleAgentApp(source, "r0", "app.catalog", {}, host) as {
      desktopSource: typeof DESKTOP_SOURCE;
    };
    expect(result.desktopSource).toEqual(DESKTOP_SOURCE);
    expect(JSON.stringify(result.desktopSource)).not.toContain(source.cwd);
    expect(result.desktopSource.root).toBe("apps/ante-desktop");
    expect(result.desktopSource.liveLayout).toMatchObject({
      workspace: "Roam",
      command: "/customize",
      undo: "/customize undo",
      history: "/customize history",
      choices: { sidebar: ["left", "right"], pin: ["none", "files", "inbox"] },
    });
    expect(Object.keys(result.desktopSource.liveLayout.choices)).toHaveLength(7);
    expect(result.desktopSource.liveLayout).not.toHaveProperty("current");
    const guide = new URL("../../../../" + result.desktopSource.guide, import.meta.url);
    expect(readFileSync(guide, "utf8")).toContain("desktopSource");
    for (const part of Object.keys(result.desktopSource.roam) as RoamSurface[]) {
      for (const path of roamFiles(part)) {
        expect(path).toMatch(/^src\/[a-zA-Z/]+\.(tsx?|css)$/);
        expect(readFileSync(new URL("../../../" + path.slice(4), import.meta.url), "utf8").length).toBeGreaterThan(0);
      }
    }
  });

  describe("sources", () => {
    const undo: Array<() => void> = [];
    afterEach(() => undo.splice(0).forEach((fn) => fn()));

    it("serves app.catalog with built-ins and registered entries", async () => {
      const entry = { name: "plugin.hello.greet", summary: "Greet", inputSchema: { type: "object" }, mutates: false, destructive: false };
      undo.push(registerCatalogSource({ list: () => [entry, { ...entry, name: "sessions.list" }] }));
      const result = (await handleAgentApp(source, "r1", "app.catalog", {}, host)) as { actions: { name: string }[] };
      expect(result.actions.filter((a) => a.name === "plugin.hello.greet")).toHaveLength(1);
      expect(result.actions.filter((a) => a.name === "sessions.list")).toHaveLength(1);
      expect(appCatalog().length).toBe(BUILT_IN_CATALOG.length + 1);
    });

    it("dispatches unknown actions to sources and rejects when none own them", async () => {
      undo.push(
        registerCatalogSource({
          list: () => [],
          call: (action, input) =>
            action === "plugin.hello.greet" ? Promise.resolve({ hi: input.name }) : undefined,
        }),
      );
      await expect(
        handleAgentApp(source, "r1", "plugin.hello.greet", { name: "x" }, host),
      ).resolves.toEqual({ hi: "x" });
      await expect(handleAgentApp(source, "r1", "plugin.nope.x", {}, host)).rejects.toThrow(/Unknown app action/);
    });
  });
});
