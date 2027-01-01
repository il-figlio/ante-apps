// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === "markets_alerts_load")
      return { schemaVersion: 1, rules: [{ id: "r", kind: "priceAbove", threshold: 1 }], alertsPaused: false };
    return null;
  }),
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: () => null,
}));
vi.mock("../../../features/notes/notes", async (original) => ({
  ...(await original<typeof import("../../../features/notes/notes")>()),
  createNote: vi.fn(async () => ({ id: "note-1" })),
}));
vi.mock("../../../features/automations/model/automations", async (original) => ({
  ...(await original<typeof import("../../../features/automations/model/automations")>()),
  listAutomations: vi.fn(async () => [
    { id: "a1", name: "Nightly digest", enabled: true },
    { id: "a2", name: "Paused job", enabled: false },
  ]),
  createManualAutomationRun: vi.fn(async () => ({ id: "run-1" })),
  setAutomationEnabled: vi.fn(async (a: unknown) => a),
}));

import { ProjectRail } from "../sidebar/ProjectRail";
import { createNote } from "../../../features/notes/notes";
import {
  createManualAutomationRun,
  setAutomationEnabled,
} from "../../../features/automations/model/automations";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(label),
  );
  expect(found, label).toBeDefined();
  return found!;
}

async function render(props: Record<string, unknown> = {}) {
  await act(async () =>
    root.render(
      createElement(ProjectRail, {
        cwd: "/repos/work",
        recents: [{ path: "/repos/work", openedAt: 1 }],
        onSelectProject: vi.fn(),
        onOpenProject: vi.fn(),
        onOpenInbox: vi.fn(),
        onOpenNotes: vi.fn(),
        onOpenAutomations: vi.fn(),
        onOpenMarkets: vi.fn(),
        ...props,
      }),
    ),
  );
}

async function rightClick(label: string) {
  const el = container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
  expect(el, label).not.toBeNull();
  await act(async () =>
    el.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    ),
  );
}

it("Notes: New to-do creates the item and opens it", async () => {
  const onAppViewIntent = vi.fn();
  await render({ onAppViewIntent });
  await rightClick("Notes");
  expect(document.querySelector('[aria-label="Notes actions"]')).not.toBeNull();
  await act(async () => button("New to-do").click());
  expect(createNote).toHaveBeenCalledWith({ kind: "todo" });
  expect(onAppViewIntent).toHaveBeenCalledWith({
    kind: "open-view",
    view: "notes",
    itemId: "note-1",
  });
  expect(document.querySelector('[aria-label="Notes actions"]')).toBeNull();
});

it("Notes without the app handler still opens the view", async () => {
  const onOpenNotes = vi.fn();
  await render({ onOpenNotes });
  await rightClick("Notes");
  await act(async () => button("Open board").click());
  expect(onOpenNotes).toHaveBeenCalledOnce();
});

it("Automations: Run launches an enabled automation; Pause all pauses", async () => {
  const onAppViewIntent = vi.fn();
  await render({ onAppViewIntent });
  await rightClick("Automations");
  const run = button("Run");
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  await act(async () => button("Nightly digest").click());
  expect(createManualAutomationRun).toHaveBeenCalledWith("a1");
  expect(onAppViewIntent).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "launch-automation", run: { id: "run-1" } }),
  );
  await rightClick("Automations");
  await act(async () => button("Pause all").click());
  expect(vi.mocked(setAutomationEnabled).mock.calls.map(([a, on]) => [a.id, on])).toEqual([
    ["a1", false],
  ]);
});

it("Markets: Pause alerts and the watchlist", async () => {
  localStorage.setItem("ante.markets.watchlist.v1", JSON.stringify(["ETH"]));
  const onAppViewIntent = vi.fn();
  await render({ onAppViewIntent });
  await rightClick("Markets");
  expect(button("Pause alerts").disabled).toBe(false);
  await act(async () => button("Watchlist").click());
  await act(async () => button("ETH").click());
  expect(onAppViewIntent).toHaveBeenCalledWith({ kind: "open-view", view: "markets", coin: "ETH" });
});
