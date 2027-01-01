import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("../../notes/notes", async (original) => ({
  ...(await original<typeof import("../../notes/notes")>()),
  createNote: vi.fn(),
}));
vi.mock("../../automations/model/automations", async (original) => ({
  ...(await original<typeof import("../../automations/model/automations")>()),
  peekAutomations: vi.fn(),
  listAutomations: vi.fn(),
  createManualAutomationRun: vi.fn(),
}));

import { menuBarActionFrom } from "./menubarActions";
import { dispatchMenuBarAction } from "../useMenuBarActions";
import { quickActionsOn, FALLBACK_STATE } from "./menubar";
import * as automations from "../../automations/model/automations";
import * as notes from "../../notes/notes";

const at = (payload: Record<string, unknown>) =>
  menuBarActionFrom({ windowLabel: "main", ...payload }, "main");

describe("menu bar actions", () => {
  it("only the named window acts", () => {
    expect(menuBarActionFrom({ windowLabel: "other", kind: "new-session" }, "main")).toBeNull();
    expect(menuBarActionFrom(null, "main")).toBeNull();
    expect(at({ kind: "new-session" })).toEqual({ kind: "new-session" });
  });

  it("reads the I-4 kinds and maps the old open-markets", () => {
    expect(at({ kind: "open-markets" })).toEqual({ kind: "open-view", view: "markets" });
    expect(at({ kind: "new-item", itemKind: "todo" })).toEqual({ kind: "new-item", itemKind: "todo" });
    expect(at({ kind: "new-item", itemKind: "folder" })).toBeNull();
    expect(at({ kind: "run-automation", id: "a1" })).toEqual({ kind: "run-automation", id: "a1" });
    expect(at({ kind: "run-automation" })).toBeNull();
    expect(at({ kind: "open-view", view: "markets", coin: "ETH" })).toEqual({
      kind: "open-view",
      view: "markets",
      coin: "ETH",
    });
    expect(at({ kind: "open-view", view: "markets", coin: "bad coin" })).toBeNull();
    expect(at({ kind: "open-view", view: "notes", board: true })).toEqual({
      kind: "open-view",
      view: "notes",
      board: true,
    });
    expect(at({ kind: "open-view", view: "search" })).toBeNull();
    expect(at({ kind: "panel", pluginId: "p", panelId: "x", cwd: null })).toEqual({
      kind: "panel",
      pluginId: "p",
      panelId: "x",
      title: "x",
      cwd: null,
    });
    expect(at({ kind: "panel", pluginId: "p" })).toBeNull();
  });

  it("dispatches new items and runs through the app view actions", async () => {
    vi.mocked(notes.createNote).mockResolvedValue({ id: "n9" } as never);
    vi.mocked(automations.peekAutomations).mockReturnValue([
      { id: "a1", name: "Nightly", enabled: true } as never,
    ]);
    const run = { id: "r1" } as never;
    vi.mocked(automations.createManualAutomationRun).mockResolvedValue(run);
    const onIntent = vi.fn();
    const onError = vi.fn();
    const handlers = { onNewSession: vi.fn(), onPanel: vi.fn(), onIntent, onError };
    await dispatchMenuBarAction({ kind: "new-item", itemKind: "note" }, handlers);
    await dispatchMenuBarAction({ kind: "run-automation", id: "a1" }, handlers);
    await dispatchMenuBarAction({ kind: "open-view", view: "notes", board: true }, handlers);
    expect(onIntent.mock.calls.map(([i]) => i.kind)).toEqual([
      "open-view",
      "launch-automation",
      "open-view",
    ]);
    expect(onIntent.mock.calls[0][0]).toEqual({ kind: "open-view", view: "notes", itemId: "n9" });
    expect(onIntent.mock.calls[2][0]).toEqual({ kind: "open-view", view: "notes", board: true });
    vi.mocked(automations.peekAutomations).mockReturnValue(null);
    vi.mocked(automations.listAutomations).mockResolvedValue([]);
    await dispatchMenuBarAction({ kind: "run-automation", id: "gone" }, handlers);
    expect(onError).toHaveBeenCalledWith("That automation no longer exists.");
  });

  it("quick actions default on", () => {
    const { quickActions: _q, ...old } = FALLBACK_STATE.config;
    expect(quickActionsOn(old)).toBe(true);
    expect(quickActionsOn({ ...old, quickActions: false })).toBe(false);
  });
});
