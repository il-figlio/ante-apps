import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import type { Automation, AutomationRun } from "../../automations/model/automations";
import {
  appViewMenu,
  appViewMenuAction,
  appViewMenuIds,
  hasAppViewMenu,
  MAX_MENU_ROWS,
  type AppViewMenuAutomation,
} from "./appViewMenu";
import {
  applyAppViewIntent,
  performAppViewAction,
  type AppViewIntent,
  type AppViewIntentTargets,
} from "./appViewMenuActions";

const labels = (items: ExplorerMenuItem[]) =>
  items.map((item) => (item.kind === "sep" ? "—" : item.label));
const find = (items: ExplorerMenuItem[], id: string) => {
  const item = items.find((i) => i.kind === "item" && i.id === id);
  if (!item || item.kind !== "item") throw new Error(`missing ${id}`);
  return item;
};

const automation = (id: string, enabled = true): AppViewMenuAutomation => ({
  id,
  name: `Job ${id}`,
  enabled,
});

describe("appViewMenu", () => {
  it("covers inbox, notes, automations and markets but not search", () => {
    expect(hasAppViewMenu("notes")).toBe(true);
    expect(hasAppViewMenu("inbox")).toBe(true);
    expect(hasAppViewMenu("search")).toBe(false);
    expect(hasAppViewMenu(undefined)).toBe(false);
  });

  it("keeps the Inbox menu and its ids", () => {
    const items = appViewMenu("inbox", {
      inbox: { hasUnread: true, projectCount: 2, mutedCount: 0, canOpenSettings: true },
    });
    expect(labels(items)).toEqual([
      "Mark all as read",
      "—",
      "Mute all projects",
      "Resume muted projects",
      "Notification settings…",
    ]);
    expect(find(items, "resume").disabled).toBe(true);
    expect(find(items, "mute").submenu?.some((i) => i.id === "mute:custom")).toBe(true);
    expect(labels(appViewMenu("inbox"))).not.toContain("Notification settings…");
    expect(appViewMenuAction("inbox", "mute:indefinite")).toEqual({ kind: "inbox", id: "mute:indefinite" });
    expect(appViewMenuAction("inbox", "close")).toBeNull();
  });

  it("lists the Notes actions", () => {
    const items = appViewMenu("notes");
    expect(labels(items)).toEqual([
      "New note",
      "New to-do",
      "New ticket",
      "—",
      "Open board",
      "Open Notes in new tab",
    ]);
    expect(appViewMenuAction("notes", "notes:new:todo")).toEqual({ kind: "new-item", itemKind: "todo" });
    expect(appViewMenuAction("notes", "notes:new:ticket")).toEqual({ kind: "new-item", itemKind: "ticket" });
    expect(appViewMenuAction("notes", "notes:board")).toEqual({ kind: "open-view", view: "notes", board: true });
    expect(appViewMenuAction("notes", "notes:new-tab")).toEqual({ kind: "open-view", view: "notes", newTab: true });
    expect(appViewMenuAction("notes", "notes:new:bogus")).toBeNull();
    expect(appViewMenuAction("notes", "automations:open")).toBeNull();
  });

  it("offers Run for up to eight enabled automations", () => {
    const list = [automation("off", false), ...Array.from({ length: 10 }, (_, i) => automation(`a${i}`))];
    const items = appViewMenu("automations", { automations: { list, canRun: true } });
    expect(labels(items)).toEqual([
      "Run",
      "—",
      "Pause all",
      "Resume all",
      "—",
      "New automation…",
      "Open Automations",
    ]);
    const run = find(items, "automations:run");
    expect(run.submenu).toHaveLength(MAX_MENU_ROWS);
    expect(run.submenu?.[0]).toMatchObject({ id: "automations:run:a0", label: "Job a0" });
    expect(find(items, "automations:resume-all").disabled).toBe(false);
    expect(appViewMenuAction("automations", "automations:run:a3")).toEqual({ kind: "run-automation", id: "a3" });
    expect(appViewMenuAction("automations", "automations:pause-all")).toEqual({ kind: "automations-enabled", enabled: false });
    expect(appViewMenuAction("automations", "automations:resume-all")).toEqual({ kind: "automations-enabled", enabled: true });
    expect(appViewMenuAction("automations", "automations:new")).toEqual({ kind: "open-view", view: "automations", newAutomation: true });
    expect(appViewMenuAction("automations", "automations:run:")).toBeNull();
  });

  it("disables Run while loading, without a launcher, or with nothing enabled", () => {
    const loading = find(appViewMenu("automations", { automations: { list: null, canRun: true } }), "automations:run");
    expect(loading).toMatchObject({ disabled: true, description: "Loading…" });
    const noLauncher = find(
      appViewMenu("automations", { automations: { list: [automation("a")], canRun: false } }),
      "automations:run",
    );
    expect(noLauncher.disabled).toBe(true);
    expect(noLauncher.submenu).toBeUndefined();
    const paused = appViewMenu("automations", { automations: { list: [automation("a", false)], canRun: true } });
    expect(find(paused, "automations:run").description).toBe("No enabled automations");
    expect(find(paused, "automations:pause-all").disabled).toBe(true);
  });

  it("lists the Markets actions with alerts state and watchlist coins", () => {
    const watchlist = Array.from({ length: 12 }, (_, i) => `C${i}`);
    const items = appViewMenu("markets", { markets: { alertsPaused: false, watchlist } });
    expect(labels(items)).toEqual([
      "Pause alerts",
      "Test alerts now",
      "—",
      "Watchlist",
      "Set menu bar ticker…",
      "—",
      "Open Markets",
    ]);
    expect(find(items, "markets:watchlist").submenu).toHaveLength(MAX_MENU_ROWS);
    const paused = appViewMenu("markets", { markets: { alertsPaused: true, watchlist: [] } });
    expect(labels(paused)[0]).toBe("Resume alerts");
    expect(find(paused, "markets:watchlist").disabled).toBe(true);
    const none = appViewMenu("markets", { markets: { alertsPaused: null, watchlist: [] } });
    expect(find(none, "markets:alerts:pause").disabled).toBe(true);
    expect(find(none, "markets:test-alerts").disabled).toBe(true);
    expect(appViewMenuAction("markets", "markets:alerts:resume")).toEqual({ kind: "alerts-paused", paused: false });
    expect(appViewMenuAction("markets", "markets:coin:xyz:TSLA")).toEqual({ kind: "open-view", view: "markets", coin: "xyz:TSLA" });
    expect(appViewMenuAction("markets", "markets:ticker")).toEqual({ kind: "open-settings", section: "menubar" });
    expect(appViewMenuAction("markets", "markets:test-alerts")).toEqual({ kind: "test-alerts" });
  });

  it("every row it shows maps back to an action", () => {
    const ctx = {
      inbox: { hasUnread: true, projectCount: 1, mutedCount: 1, canOpenSettings: true },
      automations: { list: [automation("a")], canRun: true },
      markets: { alertsPaused: false, watchlist: ["BTC"] },
    };
    for (const view of ["inbox", "notes", "automations", "markets"] as const) {
      const items = appViewMenu(view, ctx);
      for (const id of appViewMenuIds(items)) {
        const isParent = items.some((i) => i.kind === "item" && i.id === id && i.submenu);
        if (isParent && view !== "inbox") continue;
        expect(appViewMenuAction(view, id), `${view} ${id}`).not.toBeNull();
      }
    }
  });
});

describe("performAppViewAction", () => {
  const full = (id: string, enabled = true) =>
    ({ id, name: `Job ${id}`, enabled }) as unknown as Automation;

  it("creates the item and opens it in Notes", async () => {
    const intents: AppViewIntent[] = [];
    const createNote = vi.fn(async () => ({ id: "n1" }) as never);
    await performAppViewAction(
      { kind: "new-item", itemKind: "ticket" },
      { onIntent: (i) => intents.push(i), api: { createNote } },
    );
    expect(createNote).toHaveBeenCalledWith({ kind: "ticket" });
    expect(intents).toEqual([{ kind: "open-view", view: "notes", itemId: "n1" }]);
  });

  it("creates a manual run and hands it to the launcher", async () => {
    const intents: AppViewIntent[] = [];
    const run = { id: "r1" } as AutomationRun;
    const createManualAutomationRun = vi.fn(async () => run);
    await performAppViewAction(
      { kind: "run-automation", id: "b" },
      {
        onIntent: (i) => intents.push(i),
        automations: [full("a"), full("b")],
        api: { createManualAutomationRun },
      },
    );
    expect(createManualAutomationRun).toHaveBeenCalledWith("b");
    expect(intents).toEqual([{ kind: "launch-automation", automation: full("b"), run }]);
  });

  it("refuses a missing or paused automation", async () => {
    const deps = { onIntent: vi.fn(), automations: [full("p", false)], api: { listAutomations: vi.fn(async () => []) } };
    await expect(performAppViewAction({ kind: "run-automation", id: "x" }, deps)).rejects.toThrow("no longer exists");
    await expect(performAppViewAction({ kind: "run-automation", id: "p" }, deps)).rejects.toThrow("paused");
    expect(deps.onIntent).not.toHaveBeenCalled();
  });

  it("pauses every enabled automation and names failures", async () => {
    const setAutomationEnabled = vi.fn(async (a: Automation) => {
      if (a.id === "c") throw new Error("nope");
      return a;
    });
    await expect(
      performAppViewAction(
        { kind: "automations-enabled", enabled: false },
        { onIntent: vi.fn(), automations: [full("a"), full("b", false), full("c")], api: { setAutomationEnabled } },
      ),
    ).rejects.toThrow("Could not pause Job c.");
    expect(setAutomationEnabled.mock.calls.map(([a, on]) => [a.id, on])).toEqual([
      ["a", false],
      ["c", false],
    ]);
  });

  it("pauses alerts, tests them and passes navigation through", async () => {
    const setAlertsPaused = vi.fn(async () => ({}) as never);
    const testAlerts = vi.fn(async () => []);
    const onIntent = vi.fn();
    await performAppViewAction({ kind: "alerts-paused", paused: true }, { onIntent, api: { setAlertsPaused, testAlerts } });
    await performAppViewAction({ kind: "test-alerts" }, { onIntent, api: { setAlertsPaused, testAlerts } });
    await performAppViewAction({ kind: "open-view", view: "markets", coin: "ETH" }, { onIntent });
    await performAppViewAction({ kind: "open-settings", section: "menubar" }, { onIntent });
    expect(setAlertsPaused).toHaveBeenCalledWith(true);
    expect(testAlerts).toHaveBeenCalledOnce();
    expect(onIntent.mock.calls.map(([i]) => i)).toEqual([
      { kind: "open-view", view: "markets", coin: "ETH" },
      { kind: "open-settings", section: "menubar" },
    ]);
  });
});

describe("applyAppViewIntent (every intent field has an effect)", () => {
  function targets() {
    const calls: unknown[][] = [];
    const record =
      (name: string) =>
      (...args: unknown[]) =>
        calls.push([name, ...args]);
    const to: AppViewIntentTargets = {
      openView: record("openView"),
      focusNotes: record("focusNotes"),
      focusMarkets: record("focusMarkets"),
      newAutomation: record("newAutomation"),
      openSettings: record("openSettings"),
      launchAutomation: record("launchAutomation"),
    };
    return { to, calls };
  }
  const apply = (intent: AppViewIntent) => {
    const t = targets();
    applyAppViewIntent(intent, t.to);
    return t.calls;
  };

  it("view alone just opens the view", () => {
    expect(apply({ kind: "open-view", view: "notes" })).toEqual([["openView", "notes", { newTab: false }]]);
  });
  it("board opens Notes on the board, before the view opens", () => {
    expect(apply({ kind: "open-view", view: "notes", board: true })).toEqual([
      ["focusNotes", { board: true }],
      ["openView", "notes", { newTab: false }],
    ]);
  });
  it("itemId selects the item", () => {
    expect(apply({ kind: "open-view", view: "notes", itemId: "n1" })).toEqual([
      ["focusNotes", { board: false, itemId: "n1" }],
      ["openView", "notes", { newTab: false }],
    ]);
  });
  it("newTab asks for Notes' own tab", () => {
    expect(apply({ kind: "open-view", view: "notes", newTab: true })).toEqual([
      ["openView", "notes", { newTab: true }],
    ]);
  });
  it("coin focuses Markets", () => {
    expect(apply({ kind: "open-view", view: "markets", coin: "BTC" })).toEqual([
      ["focusMarkets", "BTC"],
      ["openView", "markets", { newTab: false }],
    ]);
  });
  it("newAutomation starts a new automation", () => {
    expect(apply({ kind: "open-view", view: "automations", newAutomation: true })).toEqual([
      ["newAutomation"],
      ["openView", "automations", { newTab: false }],
    ]);
  });
  it("fields of another view are ignored", () => {
    expect(apply({ kind: "open-view", view: "markets", board: true, newAutomation: true, newTab: true })).toEqual([
      ["openView", "markets", { newTab: false }],
    ]);
  });
  it("settings and launches go to their handlers", () => {
    expect(apply({ kind: "open-settings", section: "menubar" })).toEqual([["openSettings", "menubar"]]);
    const automation = { id: "a" } as Automation;
    const run = { id: "r" } as AutomationRun;
    expect(apply({ kind: "launch-automation", automation, run })).toEqual([["launchAutomation", automation, run]]);
  });
  it("menu picks reach the right effect end to end", async () => {
    const run = async (id: string, view: "notes" | "automations") => {
      const t = targets();
      const action = appViewMenuAction(view, id)!;
      await performAppViewAction(action, {
        onIntent: (intent) => applyAppViewIntent(intent, t.to),
        api: { createNote: async () => ({ id: "new-ticket" }) as never },
      });
      return t.calls;
    };
    expect(await run("notes:board", "notes")).toContainEqual(["focusNotes", { board: true }]);
    expect(await run("notes:new-tab", "notes")).toContainEqual(["openView", "notes", { newTab: true }]);
    expect(await run("notes:new:ticket", "notes")).toContainEqual(["focusNotes", { board: false, itemId: "new-ticket" }]);
    expect(await run("automations:new", "automations")).toContainEqual(["newAutomation"]);
  });
});
