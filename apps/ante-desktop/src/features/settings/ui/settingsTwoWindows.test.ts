// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { loadInboxRepoSettings } from "../../inbox/model/inboxRepos";
import { FALLBACK_STATE, type MenuBarState } from "../../menubar/model/menubar";
import { DEFAULT_NOTES_CONFIG, loadNotesConfig } from "../../notes/notesConfig";
import {
  DEFAULT_SESSION_SIDEBAR_FILTERS,
  changeSessionSidebarFilters,
  loadSessionSidebarFilters,
} from "../../sessions/model/sessionFilters";
import { loadRunningAgentLimits, type SettingsSectionId } from "../model/settings";
import { SettingsView } from "./SettingsView";

const events = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: () => void) => {
    events.set(name, handler);
    return () => events.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isMaximized: async () => false, onResized: async () => () => {} }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true) }));

const configureTurnSlots = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../integrations/harness/core/turnSlots", async (original) => ({
  ...(await original<typeof import("../../../integrations/harness/core/turnSlots")>()),
  configureTurnSlots,
}));

let container: HTMLDivElement;
let root: Root;
let menuBar: MenuBarState;

async function render(section: SettingsSectionId) {
  await act(async () =>
    root.render(
      createElement(SettingsView, {
        section,
        cwd: "/repo",
        sessions: [],
        onClose: vi.fn(),
        onSelectSection: vi.fn(),
        onOpenSession: vi.fn(),
        onArchiveSession: vi.fn(),
        onDeleteSession: vi.fn(),
        onOpenWhatsNew: vi.fn(),
      }),
    ),
  );
}

const labelled = <T extends HTMLElement = HTMLElement>(label: string) => {
  const found = document.querySelector<T>(`[aria-label="${label}"]`);
  expect(found, label).not.toBeNull();
  return found!;
};
const click = (label: string) => act(async () => labelled(label).click());
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const blur = (input: HTMLInputElement) =>
  act(async () => void input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
/** Another window saves; this one hears of it only with `announce`. */
const elsewhere = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));
const announce = (key: string) =>
  act(async () => void window.dispatchEvent(new StorageEvent("storage", { key })));
const calls = (command: string) =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === command).map(([, args]) => args);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
    clear: () => data.clear(),
  });
  menuBar = FALLBACK_STATE;
  vi.mocked(invoke).mockReset().mockImplementation(async (command) =>
    command === "menubar_get" || command === "menubar_change" ? menuBar : undefined,
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("menu bar: sends only the change and follows changes made elsewhere", async () => {
  await render("menubar");
  const coins = labelled<HTMLInputElement>("Ticker coins");
  // The watchlist changes the coins.
  menuBar = { ...menuBar, config: { ...menuBar.config, tickerCoins: ["SOL", "HYPE"] } };
  await act(async () => events.get("ante-menubar-changed")!());
  expect(coins.value).toBe("SOL, HYPE");
  // Leaving the field untouched saves nothing.
  await blur(coins);
  expect(calls("menubar_change")).toEqual([]);
  await click("Quick actions");
  await click("Show Open Notes");
  await click("Move New session up");
  await click("Move New session down");
  expect(calls("menubar_change")).toEqual([
    { change: { kind: "quickActions", on: false } },
    { change: { kind: "item", itemId: "open-notes", on: false } },
    { change: { kind: "move", itemId: "new-session", past: "show-app", down: false } },
    { change: { kind: "move", itemId: "new-session", past: "quick-composer", down: true } },
  ]);
  // Half typed: a change elsewhere does not replace it.
  await type(coins, "BTC, ET");
  menuBar = { ...menuBar, config: { ...menuBar.config, tickerCoins: ["DOGE"] } };
  await act(async () => events.get("ante-menubar-changed")!());
  expect(coins.value).toBe("BTC, ET");
  await blur(coins);
  expect(calls("menubar_change").at(-1)).toEqual({ change: { kind: "coins", coins: ["BTC", "ET"] } });
  expect(coins.value).toBe("DOGE");
});

it("running agents: keeps the limit of another machine", async () => {
  const key = "ante-desktop.runningAgentLimits";
  const row = () => container.querySelector('[data-setting-id="running-agents"]')!;
  const pick = async (label: string) => {
    await act(async () => row().querySelector<HTMLElement>("button")!.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(option, label).toBeTruthy();
    await act(async () => option!.click());
  };
  await render("providers");
  elsewhere(key, { overall: 9, machines: { "vm-1": 16 } });
  await pick("4");
  expect(loadRunningAgentLimits()).toEqual({ overall: 9, machines: { "vm-1": 16, local: 4 } });
  // What applies at once is the merged value too.
  expect(configureTurnSlots).toHaveBeenLastCalledWith({ overall: 9, machines: { "vm-1": 16, local: 4 } });
  elsewhere(key, { overall: 9, machines: { local: 2 } });
  await announce(key);
  expect(row().querySelector("button")!.textContent).toContain("2");
  await pick("4");
  expect(loadRunningAgentLimits()).toEqual({ overall: 9, machines: { local: 4 } });
});

it("inbox repositories: adding and removing keep another window's changes", async () => {
  const key = "ante-desktop.inboxRepos";
  const add = async (repo: string) => {
    await type(labelled<HTMLInputElement>("Repository to add"), repo);
    await act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Add repository")!.click(),
    );
  };
  await render("inbox");
  await add("me/one");
  expect(loadInboxRepoSettings()).toEqual({ disabled: [], added: ["me/one"] });
  elsewhere(key, { disabled: ["me/off"], added: ["me/one", "me/theirs"] });
  await add("me/two");
  expect(loadInboxRepoSettings()).toEqual({ disabled: ["me/off"], added: ["me/one", "me/theirs", "me/two"] });
  // Removed elsewhere: it stays removed, and a half-typed name stays in the field.
  await type(labelled<HTMLInputElement>("Repository to add"), "me/thr");
  elsewhere(key, { disabled: [], added: ["me/theirs", "me/two"] });
  await announce(key);
  expect(container.querySelector('[aria-label="Remove me/one"]')).toBeNull();
  expect(labelled<HTMLInputElement>("Repository to add").value).toBe("me/thr");
  elsewhere(key, { disabled: [], added: ["me/two"] });
  await click("Remove me/two");
  expect(loadInboxRepoSettings().added).toEqual([]);
});

it("note statuses: one change keeps the others as they are stored now", async () => {
  const key = "ante-desktop.notesConfig";
  const ids = () => loadNotesConfig().statuses.map((status) => status.id);
  const theirs = {
    ...DEFAULT_NOTES_CONFIG,
    statuses: [
      { id: "review", name: "Review", color: "#112233" },
      ...DEFAULT_NOTES_CONFIG.statuses.filter((status) => status.id !== "backlog"),
    ],
  };
  await render("general");
  elsewhere(key, theirs);
  // By id, not by row: the rows moved meanwhile.
  await click("Remove Canceled");
  expect(ids()).toEqual(["review", "todo", "in-progress", "done"]);
  // Deleted elsewhere: a rename does not bring it back, and half-typed text survives the news.
  const names = () => [...container.querySelectorAll<HTMLInputElement>('[aria-label="Status name"]')];
  await type(names()[1], "To d");
  elsewhere(key, { ...theirs, statuses: loadNotesConfig().statuses.filter((status) => status.id !== "done") });
  await announce(key);
  expect(names().map((input) => input.value)).toEqual(["Review", "To d", "In progress"]);
  elsewhere(key, { ...theirs, statuses: loadNotesConfig().statuses.filter((status) => status.id !== "todo") });
  await blur(names()[1]);
  expect(ids()).toEqual(["review", "in-progress"]);
  // On its own, a rename is saved.
  await type(names()[1], "Doing");
  await blur(names()[1]);
  expect(loadNotesConfig().statuses[1].name).toBe("Doing");
});

it("session filters: one switch keeps the others as they are stored now", () => {
  const shown = DEFAULT_SESSION_SIDEBAR_FILTERS;
  const theirs = {
    ...shown,
    time: "7d" as const,
    hiddenHarnesses: ["codex" as const],
    status: { ...shown.status, done: true },
  };
  elsewhere("ante-desktop.sessionSidebarFilters", theirs);
  changeSessionSidebarFilters(shown, { ...shown, showArchived: true });
  changeSessionSidebarFilters(shown, { ...shown, hiddenHarnesses: ["cursor"] });
  changeSessionSidebarFilters(shown, { ...shown, status: { ...shown.status, working: true } });
  expect(loadSessionSidebarFilters()).toEqual({
    showArchived: true,
    time: "7d",
    hiddenHarnesses: ["codex", "cursor"],
    status: { working: true, needsApproval: false, done: true },
  });
  const now = loadSessionSidebarFilters();
  changeSessionSidebarFilters(now, { ...now, hiddenHarnesses: ["cursor"] });
  expect(loadSessionSidebarFilters().hiddenHarnesses).toEqual(["cursor"]);
  changeSessionSidebarFilters(now, DEFAULT_SESSION_SIDEBAR_FILTERS);
  expect(loadSessionSidebarFilters()).toEqual(DEFAULT_SESSION_SIDEBAR_FILTERS);
});
