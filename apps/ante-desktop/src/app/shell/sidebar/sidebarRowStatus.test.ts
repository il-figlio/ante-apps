// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSessionSummary } from "../../../features/connections/model/protocol";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  ON_REPLY_DUE_AT,
  type SessionReminder,
} from "../../../features/sessions/model/sessionReminders";
import type { WaitingFor } from "../../../features/sessions/model/waitingFor";
import { Sidebar } from "./Sidebar";

const remote = vi.hoisted(() => ({ sessions: [] as unknown[] }));
vi.mock(
  "../../../features/connections/model/connections",
  async (original) => ({
    ...(await original<
      typeof import("../../../features/connections/model/connections")
    >()),
    useRemoteProjectSessions: () => ({
      machine: undefined,
      sessions: remote.sessions,
      loaded: true,
    }),
  }),
);
vi.mock("../../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: () => null,
}));
vi.mock("../../../features/source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));

const CWD = "/workspace/project";
const LONG = "Which of these ports should the preview server use? ".repeat(3);
let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof Sidebar>;

const summary = (id: string): SessionSummary => ({
  id,
  cwd: CWD,
  harness: "codex",
  model: "",
  runtimeMode: "supervised",
  title: `Chat ${id}`,
  repo: "project",
  branch: "main",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const render = () => act(() => root.render(createElement(Sidebar, props)));
const card = (id = "a") =>
  container.querySelector<HTMLElement>(`[data-session-card="${id}"]`)!;
const reason = (id = "a") =>
  card(id).querySelector<HTMLElement>("[data-waiting-for]");
const waits = (id: string, waiting?: WaitingFor) => {
  props.approvalSessionIds = new Set([id]);
  props.waitingFor = waiting ? new Map([[id, waiting]]) : undefined;
};
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.startsWith(label),
  );

function openMenu(id = "a") {
  act(() => {
    card(id).dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
}

function openSubmenu(label: string) {
  act(() => {
    menuItem(label)!.dispatchEvent(
      new MouseEvent("mouseover", { bubbles: true }),
    );
  });
  return document.querySelector<HTMLElement>(
    `[role="menu"][aria-label="${label}"]`,
  )!;
}

function choose(id: string) {
  act(() => {
    card(id).dispatchEvent(
      new MouseEvent("click", { bubbles: true, metaKey: true }),
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
    clear: () => stored.clear(),
  });
  remote.sessions = [];
  props = {
    cwd: CWD,
    open: true,
    sessions: [summary("a"), summary("b")],
    busySessionIds: new Set(),
    approvalSessionIds: new Set(),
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

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("what a chat waits for", () => {
  it("shows a long question as one cut line in the branch's place", () => {
    render();
    const lines = card().children.length;
    waits("a", { kind: "question", text: LONG });
    render();
    expect(card().textContent).toContain("Question");
    expect(reason()!.textContent).toBe(LONG);
    expect(reason()!.title).toContain(`Question: ${LONG}`);
    expect(reason()!.title).toContain("project/main");
    expect(reason()!.className).toContain("min-w-0");
    expect(reason()!.querySelector(".truncate")).not.toBeNull();
    // As many lines as before, so the rows below stay where they are.
    expect(card().children).toHaveLength(lines);
    expect(card().textContent).not.toContain("project/main");
    // The line is outside the row's button, which points to it.
    expect(
      card()
        .querySelector("[data-session-select]")!
        .getAttribute("aria-describedby"),
    ).toBe(reason()!.id);
  });

  it("follows the reason as it changes and goes away", () => {
    waits("a", { kind: "question", text: "Which port?" });
    render();
    waits("a", { kind: "approval", text: "Run git" });
    render();
    expect(card().textContent).toContain("Approval");
    expect(card().textContent).not.toContain("Question");
    expect(reason()!.textContent).toBe("Run git");
    props.approvalSessionIds = new Set();
    props.waitingFor = new Map();
    render();
    expect(reason()).toBeNull();
    expect(card().textContent).toContain("project/main");
  });

  it("says Needs input when the reason is not known", () => {
    waits("a");
    render();
    expect(card().textContent).toContain("Needs input");
    expect(card().textContent).toContain("project/main");
    expect(reason()).toBeNull();
  });

  it("names the compact icon in full and keeps it on hover and focus", () => {
    props.inset = true;
    props.onArchiveSession = vi.fn();
    waits("a", { kind: "question", text: "Which port?" });
    render();
    const icon = card().querySelector('[aria-label="Question: Which port?"]')!;
    expect(icon.getAttribute("role")).toBe("img");
    expect(icon.closest('[class*="group-focus-within:hidden"]')).toBeNull();
    expect(icon.closest("[title]")!.getAttribute("title")).toBe(
      "Question: Which port?",
    );
    waits("a");
    render();
    expect(card().querySelector('[aria-label="Needs input"]')).not.toBeNull();
  });
});

describe("finished chats", () => {
  it("does not mark an archived chat as done", () => {
    props.sessions = [summary("a"), { ...summary("b"), archived: true }];
    props.unseenFinishedIds = new Set(["a", "b"]);
    render();
    expect(card("a").textContent).toContain("Done");
    act(() => root.unmount());
    root = createRoot(container);
    localStorage.setItem(
      "ante-desktop.sessionSidebarFilters",
      JSON.stringify({ showArchived: true }),
    );
    render();
    expect(card("b").textContent).not.toContain("Done");
  });
});

describe("remind me when it replies", () => {
  const ON_REPLY = "When it replies or needs me";
  beforeEach(() => {
    props.onSetReminders = vi.fn();
    props.onCancelReminders = vi.fn();
  });

  it("is offered for a working chat and passes its own time", () => {
    props.busySessionIds = new Set(["a"]);
    render();
    openMenu();
    const preset = [
      ...openSubmenu("Remind me").querySelectorAll("button"),
    ].find((item) => item.textContent === ON_REPLY)!;
    act(() => preset.click());
    expect(props.onSetReminders).toHaveBeenCalledExactlyOnceWith(
      ["a"],
      ON_REPLY_DUE_AT,
    );
  });

  it.each([
    ["is idle", [], []],
    ["waits for an answer", ["a"], ["a"]],
  ])("is not offered when the chat %s", (_, busy, waiting) => {
    props.busySessionIds = new Set(busy);
    props.approvalSessionIds = new Set(waiting);
    render();
    openMenu();
    expect(openSubmenu("Remind me").textContent).not.toContain(ON_REPLY);
  });

  it.each([
    [["a"], false],
    [["a", "b"], true],
  ])("for two chosen chats needs both working (%s)", (busy, offered) => {
    props.busySessionIds = new Set(busy);
    render();
    choose("a");
    choose("b");
    openMenu();
    expect(openSubmenu("Remind me").textContent!.includes(ON_REPLY)).toBe(
      offered,
    );
  });

  it("is described in words when it can be cancelled", () => {
    props.reminders = [
      {
        sessionId: "a",
        dueAt: ON_REPLY_DUE_AT,
        firedAt: null,
        title: "Chat a",
        harness: "codex",
        cwd: CWD,
        onReply: true,
      } satisfies SessionReminder,
    ];
    render();
    openMenu();
    expect(menuItem("Cancel reminder")!.textContent).toBe(
      "Cancel reminderWhen it replies or needs you",
    );
  });
});

describe("export as Markdown", () => {
  it.each([
    ["Conversation only", false],
    ["With tool output", true],
  ])("exports one chat: %s", (label, toolOutput) => {
    props.onExportSession = vi.fn();
    render();
    openMenu();
    const item = [
      ...openSubmenu("Export as Markdown…").querySelectorAll("button"),
    ].find((entry) => entry.textContent === label)!;
    act(() => item.click());
    expect(props.onExportSession).toHaveBeenCalledExactlyOnceWith("a", {
      toolOutput,
    });
  });

  it("is not offered for several chats or without a handler", () => {
    render();
    openMenu();
    expect(menuItem("Export as Markdown…")).toBeUndefined();
    props.onExportSession = vi.fn();
    render();
    expect(menuItem("Export as Markdown…")).toBeDefined();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    choose("a");
    choose("b");
    openMenu();
    expect(menuItem("Export as Markdown…")).toBeUndefined();
  });
});

it("a remote chat says Needs input and offers neither export nor a reply reminder", () => {
  const host = (id: string, extra: Partial<HostSessionSummary>) => ({
    id,
    title: `Chat ${id}`,
    harness: "codex",
    status: "running",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...extra,
  });
  remote.sessions = [host("a", { needsInput: true }), host("b", {})];
  props.cwd = "remote://host/work/project";
  props.sessions = [];
  // Another machine's chats can share an id with one of this window's.
  waits("a", { kind: "question", text: "A local question" });
  props.onSetReminders = vi.fn();
  props.onExportSession = vi.fn();
  render();
  expect(card().textContent).toContain("Needs input");
  expect(card().textContent).not.toContain("A local question");
  openMenu("b");
  expect(menuItem("Export as Markdown…")).toBeUndefined();
  expect(openSubmenu("Remind me").textContent).not.toContain("When it replies");
});
