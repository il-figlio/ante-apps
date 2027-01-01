// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  ensureWorkspaceAgent,
  findAnte,
  isWorkspaceAgent,
  listAntes,
  anteLook,
  removeAnte,
  createAnte,
  WORKSPACE_AGENT_ID,
} from "./ante";
import { anteContext, WORKSPACE_NOTES_RULES } from "./anteFiles";
import {
  formatWorkspaceContext,
  planWorkspaceContext,
  setWorkspaceFocus,
  setWorkspaceSnapshot,
  workspaceAgentProjects,
  workspaceSnapshot,
  type WorkspaceSnapshot,
} from "./workspaceAgent";
import { resolveAppShortcut } from "../../settings/model/appShortcuts";
import { KEYBINDINGS } from "../../settings/model/settings";
import { IS_MAC } from "../../../platform/tauri/platform";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("creates the workspace agent once, first on the roster", () => {
  createAnte(["/work/app"]);
  const first = ensureWorkspaceAgent();
  const again = ensureWorkspaceAgent();
  expect(again).toEqual(first);
  const roster = listAntes();
  expect(roster.filter(isWorkspaceAgent)).toHaveLength(1);
  expect(roster[0].id).toBe(WORKSPACE_AGENT_ID);
  expect(roster).toHaveLength(2);
  expect(first.projects).toEqual([]);
});

it("is named Ante, and keeps that name after a reset", () => {
  const ante = ensureWorkspaceAgent();
  expect(anteLook(ante)).toMatchObject({ name: "Ante", builtin: true });
  expect(anteLook({ ...ante, name: "" }).name).toBe("Ante");
  expect(anteLook({ ...ante, name: "Atlas" }).name).toBe("Atlas");
  expect(anteLook({ ...ante, name: "AnteCrab" }).name).toBe("AnteCrab");
});

it("cannot be deleted", () => {
  ensureWorkspaceAgent();
  removeAnte(WORKSPACE_AGENT_ID);
  expect(findAnte(WORKSPACE_AGENT_ID)).toBeDefined();
});

const snapshot: WorkspaceSnapshot = {
  project: "/work/app",
  projects: ["/work/app", "/work/site"],
  view: "notes",
  sessions: [
    { id: "s1", title: "Fix inbox", project: "/work/app", busy: true },
    { id: "s2", title: "Docs", busy: false },
  ],
  focus: { kind: "note", id: "n1", title: "Roadmap", folder: "Plans" },
};

it("builds compact context: project, view, selection, sessions", () => {
  const text = formatWorkspaceContext(snapshot);
  expect(text).toContain("Active project: app (/work/app)");
  expect(text).toContain("Other projects: site (/work/site)");
  expect(text).toContain("Viewing: Notes");
  expect(text).toContain('Selected note: "Roadmap", id n1, in folder Plans');
  expect(text).toContain('- s1 "Fix inbox" [app] (busy)');
  expect(text).toContain('- s2 "Docs"');
});

it("only carries the selection while in Notes", () => {
  setWorkspaceSnapshot({ ...snapshot, view: "workspace" });
  setWorkspaceFocus(snapshot.focus);
  expect(workspaceSnapshot().focus).toBeUndefined();
  setWorkspaceSnapshot({ ...snapshot, view: "notes" });
  expect(workspaceSnapshot().focus?.id).toBe("n1");
  setWorkspaceFocus(undefined);
});

it("sends context only when it changed or the native session did", () => {
  const first = planWorkspaceContext("chat", undefined, snapshot);
  expect(first?.text).toContain("<workspace_context>");
  first?.record("native-1");
  expect(planWorkspaceContext("chat", "native-1", snapshot)).toBeUndefined();
  const moved = { ...snapshot, view: "inbox" as const, focus: undefined };
  const next = planWorkspaceContext("chat", "native-1", moved);
  expect(next?.text).toContain("Viewing: Inbox");
  next?.record("native-1");
  expect(planWorkspaceContext("chat", "native-1", moved)).toBeUndefined();
  // A rotated native session starts over.
  expect(planWorkspaceContext("chat", "native-2", moved)).toBeDefined();
});

it("gives the workspace agent notes rules and an all-projects brief", () => {
  const ante = ensureWorkspaceAgent();
  const files = {
    id: ante.id,
    dir: "/d",
    soul: "# Soul",
    soulHash: "h",
    memory: "",
    memoryHash: "m",
    memoryPath: "/d/MEMORY.md",
    topics: [],
  };
  const text = anteContext(anteLook(ante), files, { soul: true, memory: false });
  expect(text).toContain(WORKSPACE_NOTES_RULES);
  expect(text).toContain("items.schema");
  expect(text).toContain("Confirm before anything destructive");
  expect(text).toContain("not tied to one project");
  const other = createAnte(["/work/app"]);
  expect(
    anteContext(anteLook(other), files, { soul: true, memory: false }),
  ).not.toContain("notes_management_rules");
});

const key = (init: Partial<KeyboardEventInit> & { key: string }) =>
  ({
    code: "",
    metaKey: IS_MAC,
    ctrlKey: !IS_MAC,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...init,
  }) as Parameters<typeof resolveAppShortcut>[0];

it("wires the shortcut without taking the terminal's Cmd+J", () => {
  expect(resolveAppShortcut(key({ key: "j", shiftKey: true }))).toBe(
    "App: Ask Ante",
  );
  expect(resolveAppShortcut(key({ key: "j" }))).toBeNull();
  const rows = KEYBINDINGS.filter((row) => row.command === "App: Ask Ante");
  expect(rows).toHaveLength(1);
  const keys = KEYBINDINGS.map((row) => row.keys);
  expect(new Set(keys).size).toBe(keys.length);
});

it("merges known projects for the workspace agent without duplicates or storing them", () => {
  expect(
    workspaceAgentProjects(["/a", "/b/"], ["/b", "/c"], [], ["/a"]),
  ).toEqual(["/a", "/b/", "/c"]);
  expect(ensureWorkspaceAgent().projects).toEqual([]);
});
