// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadPinnedProjects,
  loadProjectRailOrder,
  savePinnedProjects,
} from "../../../features/projects/model/recents";
import {
  loadSessionFolders,
  type SessionFolder,
} from "../../../features/sessions/model/sessionFolders";
import { Sidebar } from "./Sidebar";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("../../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: () => null,
}));
vi.mock("../../../features/source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));
vi.mock("../../../features/files/ui/FileTree", () => ({ FileTree: () => null }));

const CWD = "/workspace/project";
const KEY = "ante-desktop.sessionFolders";
let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof Sidebar>;
/** Chats the store has, and those open in the other window. */
let saved: string[];
let openElsewhere: string[];

const folder = (id: string, ...sessionIds: string[]): SessionFolder => ({
  id,
  name: id,
  sessionIds,
  collapsed: false,
});
const summary = (id: string) => ({
  id,
  cwd: CWD,
  harness: "codex" as const,
  model: "",
  runtimeMode: "supervised" as const,
  title: id,
  createdAt: 1,
  updatedAt: 1,
});
const names = () => loadSessionFolders(CWD).map((entry) => entry.name);
/** The other window saves; this one hears of it only with `announce`. */
const elsewhere = (...folders: SessionFolder[]) =>
  localStorage.setItem(KEY, JSON.stringify({ [CWD]: folders }));
const announce = (key: string) =>
  act(async () => void window.dispatchEvent(new StorageEvent("storage", { key })));
const render = () => act(async () => root.render(createElement(Sidebar, props)));
const row = (name: string) =>
  [...container.querySelectorAll<HTMLElement>("button")].find((button) =>
    button.textContent?.includes(name),
  );
const later = () => act(async () => void (await vi.advanceTimersByTimeAsync(11_000)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
    clear: () => stored.clear(),
  });
  saved = ["a", "b"];
  openElsewhere = [];
  invoke.mockReset().mockImplementation(async (command: string, args?: { sessionId?: string }) => {
    if (command === "workspace_session_elsewhere") return openElsewhere.includes(args!.sessionId!);
    if (command === "session_list_by_project") return saved.map(summary);
    return undefined;
  });
  props = {
    cwd: CWD,
    open: true,
    sessions: [summary("a"), summary("b")],
    busySessionIds: new Set(),
    approvalSessionIds: new Set(),
    activeSessionId: "a",
    status: "idle",
    pending: false,
    tab: "sessions",
    filesSearchOpen: false,
    onSelectSession: vi.fn(),
    onOpenFile: vi.fn(),
    onTabChange: vi.fn(),
    onFilesSearchOpenChange: vi.fn(),
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("collapsing a folder keeps the folders another window made, renamed or removed", async () => {
  elsewhere(folder("One", "a"), folder("Two", "b"));
  await render();
  elsewhere({ ...folder("One", "a"), name: "Renamed" }, folder("Theirs", "x"));
  await act(async () => row("One")!.click());
  expect(loadSessionFolders(CWD)).toEqual([
    { ...folder("One", "a"), name: "Renamed", collapsed: true },
    folder("Theirs", "x"),
  ]);
  expect(container.textContent).toContain("Renamed");
});

it("shows a folder another window made and collapses on its own", async () => {
  elsewhere(folder("One", "a"));
  await render();
  elsewhere(folder("One", "a"), folder("Theirs", "b"));
  await announce(KEY);
  expect(row("Theirs")).toBeTruthy();
  await act(async () => row("Theirs")!.click());
  expect(loadSessionFolders(CWD).map((entry) => entry.collapsed)).toEqual([false, true]);
});

it("tidying up leaves chats this window does not know of and removes those that are gone", async () => {
  // An empty chat open in the other window, and one saved there that this list does not have yet.
  openElsewhere = ["blank"];
  saved = ["a", "b", "new"];
  elsewhere(folder("One", "a", "deleted"), folder("Gone", "deleted-too"), folder("Theirs", "blank", "new"));
  await render();
  await later();
  expect(loadSessionFolders(CWD)).toEqual([folder("One", "a"), folder("Theirs", "blank", "new")]);
});

it("tidying up uses the folders as they are stored now", async () => {
  elsewhere(folder("One", "a", "deleted"));
  await render();
  elsewhere(folder("One", "a", "deleted"), folder("Theirs", "b"));
  await later();
  expect(loadSessionFolders(CWD)).toEqual([folder("One", "a"), folder("Theirs", "b")]);
});

it("removes nothing when the store cannot be read", async () => {
  invoke.mockRejectedValue(new Error("locked"));
  elsewhere(folder("One", "a", "deleted"));
  await render();
  await later();
  expect(loadSessionFolders(CWD)).toEqual([folder("One", "a", "deleted")]);
  expect(names()).toEqual(["One"]);
});

it("the project rail keeps the order and pins of projects another window opened", async () => {
  const mine = [CWD, "/workspace/two"];
  const recent = (path: string) => ({ path, openedAt: 1 });
  props = {
    ...props,
    recents: mine.map(recent),
    projectRailOpen: true,
    compactProjectRail: false,
    onSelectProject: vi.fn(),
    onOpenProject: vi.fn(),
  };
  localStorage.setItem("ante-desktop.projectRailOrder", JSON.stringify(mine));
  await render();
  localStorage.setItem("ante-desktop.recentProjects", JSON.stringify(["/workspace/theirs", ...mine].map(recent)));
  localStorage.setItem("ante-desktop.projectRailOrder", JSON.stringify(["/workspace/theirs", "/workspace/two", CWD]));
  savePinnedProjects(["/workspace/theirs", "/workspace/nowhere"]);
  // This window opens a project of its own.
  props = { ...props, recents: [...mine, "/workspace/three"].map(recent) };
  await render();
  expect(loadProjectRailOrder()).toEqual(["/workspace/theirs", "/workspace/two", CWD, "/workspace/three"]);
  expect(loadPinnedProjects()).toEqual(["/workspace/theirs"]);
});
