import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPreviewUi, dismissPreview } from "../../preview/model/previewStore";
import {
  clearSessionPreviews,
  sessionPreview,
} from "../../preview/model/agentPreviewOutputs";
import { pluginCatalogSource } from "./plugins";
import { dismissPluginPanel, getPluginPanelUi } from "./pluginPanelStore";
import {
  START_GRACE_MS,
  callPluginAction,
  checkPanelPath,
  watchServicePanel,
  openPluginPanel,
  pluginCatalogEntries,
  pluginNavEntries,
  resetPluginCatalogForTests,
  serviceUrl,
  setCachedPlugins,
  setPluginInvoke,
  type PluginInfo,
} from "./plugins";
import { capabilityRows, sourceLabel } from "./pluginView";
import { pluginNavIcon } from "../ui/PluginNavIcon";

const served = (over: Partial<PluginInfo> = {}): PluginInfo => ({
  id: "slides",
  scope: "user",
  dir: "/data/plugins/slides",
  projectRoot: null,
  hash: "h",
  name: "Slides",
  description: "",
  error: null,
  staleError: null,
  trusted: true,
  trustChanged: false,
  enabled: true,
  shadowed: false,
  active: true,
  commands: [],
  schedules: [],
  panels: [
    { id: "studio", title: "Slides", connect: [], service: "studio", path: "/", nav: true, icon: "slides" },
    { id: "board", title: "Board", connect: [], service: null, path: "/", nav: false, icon: "puzzle" },
  ],
  services: [{ id: "studio", run: "bin/serve", readyPath: "/", startTimeoutSec: 60 }],
  bundled: true,
  hasSkills: false,
  hasInstructions: false,
  hasMcpServers: false,
  ...over,
});

type Call = [string, Record<string, unknown> | undefined];

function transport(start: (args: Record<string, unknown>) => Promise<unknown>) {
  const calls: Call[] = [];
  setPluginInvoke(async (command, args) => {
    calls.push([command, args]);
    if (command === "plugin_service_start") return start(args ?? {});
    if (command === "plugin_services") return [{ pluginId: "slides", serviceId: "studio", state: "running" }];
    if (command === "plugin_service_stop") return true;
    if (command === "plugins_catalog") return [served()];
    return undefined;
  });
  return calls;
}

beforeEach(() => {
  resetPluginCatalogForTests();
  setCachedPlugins([served()], "/p");
  dismissPreview();
  dismissPluginPanel();
});
afterEach(() => setPluginInvoke((c) => Promise.reject(new Error(c))));

describe("openPluginPanel", () => {
  it("starts a service panel's server, then shows url + path in the preview pane", async () => {
    const calls = transport(async () => ({ url: "http://127.0.0.1:5183", state: "running" }));
    const before = getPreviewUi().seq;
    const result = await openPluginPanel("/p", "slides", "studio", "/deck/q3?x=1");
    expect(calls).toContainEqual([
      "plugin_service_start",
      { cwd: "/p", pluginId: "slides", serviceId: "studio" },
    ]);
    expect(result).toEqual({
      opened: "preview",
      pluginId: "slides",
      panelId: "studio",
      service: "studio",
      url: "http://127.0.0.1:5183/deck/q3?x=1",
    });
    const preview = getPreviewUi();
    expect(preview).toMatchObject({ open: true, url: "http://127.0.0.1:5183/deck/q3?x=1", cwd: "/p" });
    expect(preview.seq).toBe(before + 1);
    // The "Starting…" message was dismissed.
    expect(getPluginPanelUi().open).toBe(false);
    // Default path: the panel's own.
    await openPluginPanel("/p", "slides", "studio");
    expect(getPreviewUi().url).toBe("http://127.0.0.1:5183/");
  });

  it("shows 'Starting…' in the dock while the server starts", async () => {
    let finish!: (v: unknown) => void;
    transport(() => new Promise((resolve) => (finish = resolve)));
    const pending = openPluginPanel("/p", "slides", "studio");
    await new Promise((r) => setTimeout(r, 0));
    expect(getPluginPanelUi()).toMatchObject({ open: true, message: "Starting Slides…", pluginId: "slides" });
    finish({ url: "http://127.0.0.1:1", state: "running" });
    await pending;
    expect(getPluginPanelUi().open).toBe(false);
  });

  it("opens an entry panel in the plugin dock without starting anything", async () => {
    const calls = transport(async () => {
      throw new Error("should not start");
    });
    const before = getPreviewUi().seq;
    await expect(openPluginPanel("/p", "slides", "board")).resolves.toEqual({
      opened: "panel",
      pluginId: "slides",
      panelId: "board",
    });
    expect(getPluginPanelUi()).toMatchObject({
      open: true,
      cwd: "/p",
      pluginId: "slides",
      panelId: "board",
      title: "Board",
      message: null,
    });
    expect(getPreviewUi().seq).toBe(before);
    expect(calls.some(([c]) => c === "plugin_service_start")).toBe(false);
  });

  it("a failed start leaves the error (setup steps) in the dock instead of a blank pane", async () => {
    transport(async () => {
      throw "Service \"studio\" exited (exit 2). Log tail:\nNo editor configured. Steps: …";
    });
    const before = getPreviewUi().seq;
    await expect(openPluginPanel("/p", "slides", "studio")).rejects.toThrow(/No editor configured/);
    const dock = getPluginPanelUi();
    expect(dock.open).toBe(true);
    expect(dock.message).toContain("Slides could not start.");
    expect(dock.message).toContain("No editor configured. Steps: …");
    expect(getPreviewUi().seq).toBe(before);
  });

  it("from a background session: starts the service, records the page, leaves the pane alone", async () => {
    clearSessionPreviews();
    const calls = transport(async () => ({ url: "http://127.0.0.1:5183", state: "running" }));
    const before = getPreviewUi().seq;
    const result = await pluginCatalogSource.call!(
      "plugins.openPanel",
      { id: "slides", panel: "studio", path: "/slides/q3" },
      { sessionId: "app-chat-r1", cwd: "/p", requestId: "r", foreground: false },
    );
    expect(result).toMatchObject({
      deferred: true,
      pluginId: "slides",
      panelId: "studio",
      url: "http://127.0.0.1:5183/slides/q3",
    });
    expect(calls.some(([c]) => c === "plugin_service_start")).toBe(true);
    expect(getPreviewUi().seq).toBe(before);
    expect(getPluginPanelUi().open).toBe(false);
    expect(sessionPreview("app-chat-r1")?.url).toBe("http://127.0.0.1:5183/slides/q3");
    // An entry panel is not opened over what the user is looking at either.
    await expect(
      openPluginPanel("/p", "slides", "board", undefined, { sessionId: "s", foreground: false }),
    ).resolves.toMatchObject({ deferred: true, panelId: "board" });
    expect(getPluginPanelUi().open).toBe(false);
    clearSessionPreviews();
  });

  it("from the foreground session: opens the pane and records the page", async () => {
    clearSessionPreviews();
    transport(async () => ({ url: "http://127.0.0.1:5183", state: "running" }));
    const before = getPreviewUi().seq;
    await pluginCatalogSource.call!(
      "plugins.openPanel",
      { id: "slides", panel: "studio" },
      { sessionId: "s1", cwd: "/p", requestId: "r", foreground: true },
    );
    expect(getPreviewUi().seq).toBe(before + 1);
    expect(sessionPreview("s1")?.url).toBe("http://127.0.0.1:5183/");
    clearSessionPreviews();
  });

  it("refuses inactive plugins, unknown panels and bad paths before starting anything", async () => {
    const calls = transport(async () => ({ url: "http://127.0.0.1:1", state: "running" }));
    setCachedPlugins([served({ active: false, trusted: false })], "/p");
    await expect(openPluginPanel("/p", "slides", "studio")).rejects.toThrow(/not active/);
    setCachedPlugins([served()], "/p");
    await expect(openPluginPanel("/p", "slides", "nope")).rejects.toThrow(/no panel "nope"/);
    for (const bad of ["deck", "//evil.com/x", "/a b", "/\\x", `/${"a".repeat(512)}`])
      await expect(openPluginPanel("/p", "slides", "studio", bad)).rejects.toThrow(/path/);
    expect(calls.some(([c]) => c === "plugin_service_start")).toBe(false);
  });
});

describe("panel paths", () => {
  it("never leave the service origin", () => {
    expect(serviceUrl("http://127.0.0.1:9", "/a/b?c#d")).toBe("http://127.0.0.1:9/a/b?c#d");
    expect(serviceUrl("http://127.0.0.1:9", "/../x")).toBe("http://127.0.0.1:9/x");
    expect(() => serviceUrl("http://127.0.0.1:9", "//evil.com")).toThrow();
    expect(() => checkPanelPath(5)).toThrow(/start with/);
  });
});

describe("plugins.* catalog actions (J-2a)", () => {
  it("lists openPanel, services and stopService with the right flags", () => {
    const by = new Map(pluginCatalogEntries([]).map((e) => [e.name, e]));
    expect(by.get("plugins.openPanel")).toMatchObject({ mutates: true, destructive: false });
    expect(by.get("plugins.openPanel")?.inputSchema.required).toEqual(["id", "panel"]);
    expect(by.get("plugins.services")).toMatchObject({ mutates: false, destructive: false });
    expect(by.get("plugins.stopService")).toMatchObject({ mutates: true });
    expect(by.get("plugins.stopService")?.inputSchema.required).toEqual(["id", "service"]);
  });

  it("plugins.openPanel validates its input and opens through openPluginPanel", async () => {
    transport(async () => ({ url: "http://127.0.0.1:7", state: "running" }));
    await expect(callPluginAction("plugins.openPanel", { id: "slides" }, "/p")).rejects.toThrow(/panel is required/);
    await expect(
      callPluginAction("plugins.openPanel", { id: "slides", panel: "studio", x: 1 }, "/p"),
    ).rejects.toThrow(/Unknown field: x/);
    await expect(
      callPluginAction("plugins.openPanel", { id: "slides", panel: "studio", path: "deck" }, "/p"),
    ).rejects.toThrow(/start with \//);
    await expect(
      callPluginAction("plugins.openPanel", { id: "slides", panel: "studio", path: "/d" }, "/p"),
    ).resolves.toMatchObject({ opened: "preview", url: "http://127.0.0.1:7/d" });
    await expect(
      callPluginAction("plugins.openPanel", { id: "slides", panel: "board" }, "/p"),
    ).resolves.toMatchObject({ opened: "panel" });
  });

  it("plugins.services reads and plugins.stopService stops for the caller's project", async () => {
    const calls = transport(async () => ({}));
    await expect(callPluginAction("plugins.services", {}, "/p")).resolves.toEqual({
      services: [{ pluginId: "slides", serviceId: "studio", state: "running" }],
    });
    await expect(callPluginAction("plugins.services", { x: 1 }, "/p")).rejects.toThrow(/Unknown field/);
    await expect(
      callPluginAction("plugins.stopService", { id: "slides", service: "studio" }, "/p"),
    ).resolves.toEqual({ stopped: true, id: "slides", service: "studio" });
    await expect(callPluginAction("plugins.stopService", { id: "slides" }, "/p")).rejects.toThrow(/service is required/);
    expect(calls).toContainEqual(["plugin_services", { cwd: "/p" }]);
    expect(calls).toContainEqual([
      "plugin_service_stop",
      { cwd: "/p", pluginId: "slides", serviceId: "studio" },
    ]);
  });
});

describe("nav entries", () => {
  it("lists nav panels of active plugins only, with a known icon", () => {
    const open = vi.fn(async () => ({ opened: "panel" as const, pluginId: "", panelId: "" }));
    const entries = pluginNavEntries(
      [
        served(),
        served({ id: "off", active: false }),
        served({
          id: "odd",
          panels: [{ id: "x", title: "X", connect: [], nav: true, icon: "rocket" }],
        }),
      ],
      "/p",
      open,
    );
    expect(entries.map((e) => [e.pluginId, e.panelId, e.title, e.icon])).toEqual([
      ["slides", "studio", "Slides", "slides"],
      ["odd", "x", "X", "puzzle"],
    ]);
    entries[0].open();
    expect(open).toHaveBeenCalledWith("/p", "slides", "studio");
    expect(pluginNavIcon("slides")).not.toBe(pluginNavIcon("puzzle"));
    expect(pluginNavIcon("rocket")).toBe(pluginNavIcon("puzzle"));
  });
});

describe("trust prompt rows (services)", () => {
  it("says a local server starts and where a bundled plugin came from", () => {
    const plugin = served({ trusted: false });
    const rows = capabilityRows(plugin);
    expect(rows.map((r) => r.text)).toContain("Starts a local server when you open it");
    expect(rows.find((r) => r.id === "server")?.detail).toMatch(/this Mac/);
    expect(sourceLabel(plugin)).toMatch(/Ante Desktop/);
  });
});

describe("a panel never sits on Starting forever", () => {
  afterEach(() => vi.useRealTimers());

  it("shows progress, then an inline error with the log tail, Retry and Open logs after the start timeout", async () => {
    vi.useFakeTimers();
    const calls: Call[] = [];
    setPluginInvoke(async (command, args) => {
      calls.push([command, args]);
      if (command === "plugin_service_start") return new Promise(() => undefined);
      if (command === "plugins_logs") return "boot failed: EADDRINUSE-ish\n";
      return undefined;
    });
    const pending = openPluginPanel("/p", "slides", "studio").catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getPluginPanelUi().message).toMatch(/^Starting Slides… \d+s/);
    await vi.advanceTimersByTimeAsync(60_000 + START_GRACE_MS);
    const error = await pending;
    expect((error as Error).message).toMatch(/did not start within 75 seconds/);
    const dock = getPluginPanelUi();
    expect(dock.message).toContain("Slides could not start.");
    expect(dock.message).toContain("Log tail:\nboot failed");
    expect(typeof dock.retry).toBe("function");
    expect(dock.logsPluginId).toBe("slides");
    // Retry runs the open again.
    calls.length = 0;
    dock.retry!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.some(([c]) => c === "plugin_service_start")).toBe(true);
  });

  it("keeps the host's own log tail instead of appending the log twice", async () => {
    const calls = transport(async () => {
      throw 'Service "studio" exited (exit 2). Log tail:\nboom';
    });
    await expect(openPluginPanel("/p", "slides", "studio")).rejects.toThrow(/boom/);
    expect(calls.some(([c]) => c === "plugins_logs")).toBe(false);
    expect(getPluginPanelUi().message?.match(/Log tail/g)).toHaveLength(1);
  });
});

describe("open service panels are health-checked", () => {
  afterEach(() => vi.useRealTimers());

  function health(reports: Array<Record<string, unknown>>) {
    const calls: Call[] = [];
    setPluginInvoke(async (command, args) => {
      calls.push([command, args]);
      if (command === "plugin_service_start") return { url: "http://127.0.0.1:5183", state: "running" };
      if (command === "plugin_service_health") return reports.shift() ?? { state: "running", healthy: true, restarted: false };
      return undefined;
    });
    return calls;
  }

  it("reloads the page when the host restarted the service", async () => {
    vi.useFakeTimers();
    health([{ state: "running", healthy: true, restarted: true, url: "http://127.0.0.1:5199" }]);
    await openPluginPanel("/p", "slides", "studio", "/deck/q3");
    const before = getPreviewUi().seq;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getPreviewUi().seq).toBe(before + 1);
    expect(getPreviewUi().url).toBe("http://127.0.0.1:5199/deck/q3");
  });

  it("a healthy service is left alone, and the watch ends when the pane shows something else", async () => {
    vi.useFakeTimers();
    const calls = health([]);
    await openPluginPanel("/p", "slides", "studio");
    const before = getPreviewUi().seq;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getPreviewUi().seq).toBe(before);
    const probes = calls.filter(([c]) => c === "plugin_service_health").length;
    expect(probes).toBe(2);
    dismissPreview();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.filter(([c]) => c === "plugin_service_health").length).toBe(probes);
  });

  it("a service that stays down over two probes shows the error with Retry and Open logs", async () => {
    vi.useFakeTimers();
    health([
      { state: "exited", healthy: false, restarted: false, error: "gave up" },
      { state: "exited", healthy: false, restarted: false, error: "gave up" },
    ]);
    await openPluginPanel("/p", "slides", "studio");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getPluginPanelUi().message).toBeFalsy();
    await vi.advanceTimersByTimeAsync(15_000);
    const dock = getPluginPanelUi();
    expect(dock.message).toContain("could not be restarted");
    expect(dock.message).toContain("gave up");
    expect(dock.retry).toBeTruthy();
    expect(dock.logsPluginId).toBe("slides");
  });

  it("a service that is merely slow (running, not answering) is never reloaded", async () => {
    vi.useFakeTimers();
    health([
      { state: "running", healthy: false, restarted: false },
      { state: "running", healthy: false, restarted: false },
      { state: "running", healthy: true, restarted: false, url: "http://127.0.0.1:5183" },
    ]);
    await openPluginPanel("/p", "slides", "studio");
    const before = getPreviewUi().seq;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(getPreviewUi().seq).toBe(before);
  });

  it("keeps watching at the service's new origin after a restart", async () => {
    vi.useFakeTimers();
    const calls = health([
      { state: "running", healthy: true, restarted: true, url: "http://127.0.0.1:5199" },
    ]);
    await openPluginPanel("/p", "slides", "studio");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getPreviewUi().url).toBe("http://127.0.0.1:5199/");
    const probes = () => calls.filter(([c]) => c === "plugin_service_health").length;
    const after = probes();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probes()).toBe(after + 2);
  });

  it("reloads when the service came back on another port without this poll restarting it", async () => {
    vi.useFakeTimers();
    health([{ state: "running", healthy: true, restarted: false, url: "http://127.0.0.1:5200" }]);
    await openPluginPanel("/p", "slides", "studio");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getPreviewUi().url).toBe("http://127.0.0.1:5200/");
  });

  it("ticks never overlap while a health call is still pending", async () => {
    vi.useFakeTimers();
    let pending = 0;
    let started = 0;
    let release!: () => void;
    setPluginInvoke(async (command) => {
      if (command === "plugin_service_start") return { url: "http://127.0.0.1:5183", state: "running" };
      if (command === "plugin_service_health") {
        started++;
        pending++;
        await new Promise<void>((resolve) => (release = resolve));
        pending--;
        return { state: "running", healthy: true, restarted: false };
      }
      return undefined;
    });
    await openPluginPanel("/p", "slides", "studio");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);
    expect(pending).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(started).toBe(2);
  });

  it("watchServicePanel ignores an unparseable url", () => {
    expect(() => watchServicePanel("/p", { id: "slides", panelTitle: "S", panelId: "studio", service: "studio" }, "nope")()).not.toThrow();
  });
});
