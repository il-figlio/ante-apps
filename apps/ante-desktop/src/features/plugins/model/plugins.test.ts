import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appCatalog,
  registerCatalogSource,
} from "../../agent-app/model/agentAppCatalog";
import { handleAgentApp, type AgentAppHost } from "../../agent-app/model/agentApp";
import type { Session } from "../../sessions/model/session";
import {
  callPluginAction,
  pluginCatalogEntries,
  pluginCatalogSource,
  setCachedPlugins,
  setPluginCatalogCwd,
  refreshPluginCatalog,
  resetPluginCatalogForTests,
  isTrustChangedError,
  setPluginInvoke,
  trustPlugin,
  type PluginInfo,
} from "./plugins";

const plugin = (over: Partial<PluginInfo> = {}): PluginInfo => ({
  id: "hello",
  scope: "user",
  dir: "/data/plugins/hello",
  projectRoot: null,
  hash: "abc123",
  name: "Hello",
  description: "",
  error: null,
  staleError: null,
  trusted: true,
  trustChanged: false,
  enabled: true,
  shadowed: false,
  active: true,
  commands: [
    {
      name: "greet",
      summary: "Greets.",
      inputSchema: { type: "object" },
      mutates: false,
      destructive: false,
    },
  ],
  schedules: [],
  panels: [],
  hasSkills: false,
  hasInstructions: false,
  hasMcpServers: false,
  ...over,
});

afterEach(() => setCachedPlugins([]));

describe("plugin catalog", () => {
  it("lists management actions plus commands of active plugins only", () => {
    const names = pluginCatalogEntries([
      plugin(),
      plugin({ id: "off", active: false }),
      plugin({ id: "hello", scope: "project" }),
    ]).map((entry) => entry.name);
    expect(names).toContain("plugins.new");
    expect(names).toContain("plugin.hello.greet");
    expect(names).not.toContain("plugin.off.greet");
    expect(names.filter((n) => n === "plugin.hello.greet")).toHaveLength(1);
  });

  it("marks destructive commands as mutating", () => {
    const [entry] = pluginCatalogEntries([
      plugin({
        commands: [
          {
            name: "wipe",
            summary: "Wipes.",
            inputSchema: { type: "object" },
            mutates: false,
            destructive: true,
          },
        ],
      }),
    ]).filter((e) => e.name.startsWith("plugin."));
    expect(entry).toMatchObject({ mutates: true, destructive: true });
  });

  it("reaches the app catalog through registerCatalogSource", () => {
    setCachedPlugins([plugin()]);
    const stop = registerCatalogSource(pluginCatalogSource);
    try {
      expect(appCatalog().map((e) => e.name)).toContain("plugin.hello.greet");
    } finally {
      stop();
    }
  });
});

describe("plugin catalog per project (I-3e)", () => {
  type Pending = { cwd: string | null; resolve: (plugins: PluginInfo[]) => void };
  function transport() {
    const pending: Pending[] = [];
    const invoke = vi.fn((command: string, args?: Record<string, unknown>) => {
      if (command !== "plugins_catalog") return Promise.resolve(undefined);
      return new Promise((resolve) =>
        pending.push({ cwd: (args?.cwd as string | null) ?? null, resolve }),
      );
    });
    setPluginInvoke(invoke as never);
    return { invoke, pending };
  }
  const names = (entries: { name: string }[]) =>
    entries.map((e) => e.name).filter((n) => n.startsWith("plugin."));
  const flush = () => new Promise((r) => setTimeout(r, 0));

  afterEach(() => resetPluginCatalogForTests());

  it("app.catalog lists the caller's project plugins, fetched on demand, not the active project's", async () => {
    const t = transport();
    resetPluginCatalogForTests();
    setPluginCatalogCwd("/a");
    t.pending.shift()!.resolve([plugin({ id: "alpha", scope: "project" })]);
    await flush();
    const stop = registerCatalogSource(pluginCatalogSource);
    try {
      const callerB = { id: "s-b", cwd: "/b" } as unknown as Session;
      const result = handleAgentApp(callerB, "r1", "app.catalog", {}, {
        isAnte: () => false,
        turnOrigin: () => "desktop",
      } as unknown as AgentAppHost) as Promise<{ actions: { name: string }[] }>;
      await flush();
      const request = t.pending.shift()!;
      expect(request.cwd).toBe("/b");
      request.resolve([plugin({ id: "beta", scope: "project" })]);
      const { actions } = await result;
      expect(names(actions)).toEqual(["plugin.beta.greet"]);
      // The palette/Settings still read the active project only.
      expect(names(appCatalog({ cwd: "/a" }))).toEqual(["plugin.alpha.greet"]);
      expect(names(appCatalog())).toEqual(["plugin.alpha.greet"]);
    } finally {
      stop();
    }
  });

  it("running a plugin action does not move the UI catalog to the caller's project", async () => {
    const t = transport();
    resetPluginCatalogForTests();
    setPluginCatalogCwd("/a");
    t.pending.shift()!.resolve([plugin({ id: "alpha" })]);
    await flush();
    await callPluginAction("plugins.list", {}, "/b");
    expect(t.invoke).not.toHaveBeenCalledWith("plugins_catalog", { cwd: "/b" });
    expect(names(pluginCatalogEntries())).toEqual(["plugin.alpha.greet"]);
  });

  it("a stale response never overwrites a newer one", async () => {
    const t = transport();
    resetPluginCatalogForTests();
    setPluginCatalogCwd("/a");
    const first = t.pending.shift()!;
    const refresh = refreshPluginCatalog("/a");
    const second = t.pending.shift()!;
    second.resolve([plugin({ id: "newer" })]);
    await refresh;
    first.resolve([plugin({ id: "older" })]);
    await flush();
    expect(names(pluginCatalogEntries())).toEqual(["plugin.newer.greet"]);
  });
});

describe("callPluginAction", () => {
  it("leaves other actions alone", () => {
    expect(callPluginAction("sessions.list", {}, "/p")).toBeUndefined();
    expect(callPluginAction("plugin.Bad.x", {}, "/p")).toBeUndefined();
  });

  it("runs plugin commands with the session cwd", async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: 1 });
    setPluginInvoke(invoke);
    await expect(
      callPluginAction("plugin.hello.greet", { name: "x" }, "/p"),
    ).resolves.toEqual({ ok: 1 });
    expect(invoke).toHaveBeenCalledWith("plugins_run", {
      cwd: "/p",
      id: "hello",
      command: "greet",
      input: { name: "x" },
    });
  });

  it("maps plugins.* to the backend and validates fields", async () => {
    const invoke = vi.fn(async (command: string) =>
      command === "plugins_new"
        ? plugin({ scope: "project", trusted: false })
        : command === "plugins_catalog"
          ? []
          : "log",
    );
    setPluginInvoke(invoke);
    const created = (await callPluginAction(
      "plugins.new",
      { id: "hello", scope: "project", template: "panel" },
      "/p",
    )) as { next: string };
    expect(invoke).toHaveBeenCalledWith("plugins_new", {
      cwd: "/p",
      id: "hello",
      scope: "project",
      template: "panel",
    });
    expect(created.next).toMatch(/trust/);
    await expect(
      callPluginAction("plugins.logs", { id: "hello" }, "/p"),
    ).resolves.toEqual({ log: "log" });
    await expect(
      callPluginAction("plugins.enable", { id: "hello", extra: 1 }, "/p"),
    ).rejects.toThrow(/Unknown field/);
    await expect(callPluginAction("plugins.disable", {}, "/p")).rejects.toThrow(
      /id is required/,
    );
    // A change refreshes the caller's project catalog too.
    expect(invoke).toHaveBeenCalledWith("plugins_catalog", { cwd: "/p" });
    // Trust is not an agent action.
    await expect(
      callPluginAction("plugins.trust", { id: "hello" }, "/p"),
    ).rejects.toThrow(/Unknown action/);
  });
});

describe("trustPlugin", () => {
  afterEach(() => setPluginInvoke((c) => Promise.reject(new Error(c))));

  it("sends the reviewed hash and recognises a changed plugin", async () => {
    const calls: [string, unknown][] = [];
    setPluginInvoke(async (command, args) => {
      calls.push([command, args]);
      throw "This plugin changed after you reviewed it. Review it again before trusting it.";
    });
    const failure = await trustPlugin("/p", "hello", true, "abc123").catch(
      (e: unknown) => e,
    );
    expect(calls).toEqual([
      ["plugins_trust", { cwd: "/p", id: "hello", trusted: true, hash: "abc123" }],
    ]);
    expect(isTrustChangedError(failure)).toBe(true);
    expect(isTrustChangedError("No plugin")).toBe(false);
  });
});
