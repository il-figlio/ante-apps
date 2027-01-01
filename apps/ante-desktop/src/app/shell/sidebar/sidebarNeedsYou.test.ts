// @vitest-environment happy-dom
import { act, createElement, useMemo, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  loadSessionFolders,
  saveSessionFolders,
} from "../../../features/sessions/model/sessionFolders";
import {
  newSession,
  type Session,
} from "../../../features/sessions/model/session";
import type { WaitingFor } from "../../../features/sessions/model/waitingFor";
import { useAttentionChats, type AttentionChat } from "./attentionChats";
import { Sidebar } from "./Sidebar";
import { parallelController } from "../../../features/parallel/model/parallelController";
import type { ParallelGroup } from "../../../features/parallel/model/parallelGroup";
import { saveNeedsYouFirst } from "./sessionGrouping";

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
const sidebarRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../features/source-control/hooks/useProjectDiffStats", () => ({
  // Called once in every render of the sidebar.
  useProjectDiffStats: () => {
    sidebarRenders.count++;
    return null;
  },
}));
vi.mock("../../../features/source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("../../../features/files/ui/FileTree", () => ({ FileTree: () => null }));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));

const CWD = "/work/alpha";
let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof Sidebar>;

const summary = (
  id: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary => ({
  id,
  cwd: CWD,
  harness: "codex",
  model: "",
  runtimeMode: "supervised",
  title: `Chat ${id}`,
  createdAt: 1,
  updatedAt: 1_000 - id.charCodeAt(0),
  ...extra,
});
const waits = (
  session: SessionSummary,
  since: number,
  extra: Partial<AttentionChat> = {},
): AttentionChat => ({
  session,
  openId: session.id,
  state: "waiting",
  since,
  waiting: { kind: "question", text: `Ask ${session.id}?` } as WaitingFor,
  ...extra,
});
const works = (session: SessionSummary, since: number): AttentionChat => ({
  session,
  openId: session.id,
  state: "working",
  since,
});
/** As the app passes it: the groups, and the ids that wait or work. */
function attention(...chats: AttentionChat[]) {
  props.attention = [...chats].sort((x, y) => x.since - y.since);
  const ids = (state: string) =>
    new Set(chats.filter((c) => c.state === state).map((c) => c.session.id));
  props.approvalSessionIds = ids("waiting");
  props.busySessionIds = ids("working");
}
const render = () => act(() => root.render(createElement(Sidebar, props)));
const cardsIn = (el: ParentNode | null) =>
  [...(el?.querySelectorAll<HTMLElement>("[data-session-card]") ?? [])].map(
    (card) => card.dataset.sessionCard,
  );
const group = (state: string) =>
  container.querySelector<HTMLElement>(`[data-session-group="${state}"]`);
const rest = () => cardsIn(container.querySelector("[data-session-list]"));
const card = (id: string) =>
  container.querySelector<HTMLElement>(`[data-session-card="${id}"]`)!;
const scroller = () =>
  container.querySelector<HTMLElement>(".sidebar-session-scroll")!;
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find(
    (item) => item.textContent?.startsWith(label),
  );
const press = (id: string, init: MouseEventInit) =>
  act(() => {
    card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));
  });
const selected = () =>
  [...container.querySelectorAll<HTMLElement>("[data-session-selected]")].map(
    (el) => el.dataset.sessionCard,
  );
const openMenu = (id: string) =>
  act(() => {
    card(id).dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
const search = (text: string) =>
  act(() => {
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Search conversations"]',
    )!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => summary(id));
const far = summary("far", { cwd: "/work/beta", title: "Far away" });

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
  remote.sessions = [];
  props = {
    cwd: CWD,
    open: true,
    sessions: [a, b, c, d],
    busySessionIds: new Set(),
    approvalSessionIds: new Set(),
    attention: [],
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
  vi.restoreAllMocks();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the groups on top", () => {
  it("are not there when nothing waits or works", () => {
    render();
    expect(container.querySelector("[data-session-group]")).toBeNull();
    expect(container.querySelector("h2")).toBeNull();
    expect(rest()).toEqual(["a", "b", "c", "d"]);
  });

  it("have each chat once, longest first, with counted headings and the project", () => {
    attention(waits(c, 2), waits(far, 1), works(b, 5));
    render();
    expect(cardsIn(group("waiting"))).toEqual(["far", "c"]);
    expect(cardsIn(group("working"))).toEqual(["b"]);
    expect(rest()).toEqual(["a", "d"]);
    expect(
      [...container.querySelectorAll("h2")].map((h) =>
        h.getAttribute("aria-label"),
      ),
    ).toEqual(["Needs you, 2 chats", "Working, 1 chat", "alpha, 2 chats"]);
    expect(group("waiting")!.getAttribute("aria-labelledby")).toBe(
      group("waiting")!.querySelector("h2")!.id,
    );
    expect(card("far").textContent).toContain("beta");
    expect(card("far").textContent).toContain("Question");
    expect(card("far").textContent).toContain("Ask far?");
  });

  it("name the project and the request on a second line of the compact rows", () => {
    props.inset = true;
    attention(waits(far, 1), works(b, 2));
    render();
    const line = (id: string) =>
      card(id).querySelector<HTMLElement>("[data-session-place]");
    expect(line("far")!.textContent).toBe("betaAsk far?");
    expect(line("far")!.title).toContain("Question: Ask far?");
    expect(card("far").querySelector('[aria-label="Question"]')).not.toBeNull();
    expect(line("b")!.textContent).toBe("alpha");
    expect(line("a")).toBeNull();
    // The filter button stays reachable when every chat is on top.
    props.sessions = [b];
    render();
    expect(
      container.querySelector('[aria-label="Filter sessions"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("will show up here");
  });

  it("let a chat go in, across and back to its place", () => {
    render();
    attention(works(b, 1));
    render();
    expect([cardsIn(group("working")), rest()]).toEqual([
      ["b"],
      ["a", "c", "d"],
    ]);
    attention(waits(b, 2));
    render();
    expect(group("working")).toBeNull();
    expect(cardsIn(group("waiting"))).toEqual(["b"]);
    attention();
    render();
    expect(group("waiting")).toBeNull();
    expect(rest()).toEqual(["a", "b", "c", "d"]);
  });

  it("add a newly waiting chat below the ones already there", () => {
    attention(waits(c, 1), waits(b, 2));
    render();
    attention(waits(c, 1), waits(b, 2), waits(a, 3));
    render();
    expect(cardsIn(group("waiting"))).toEqual(["c", "b", "a"]);
  });

  it("do not take a finished chat that was not seen", () => {
    props.unseenFinishedIds = new Set(["a"]);
    render();
    expect(group("waiting")).toBeNull();
    expect(card("a").textContent).toContain("Done");
  });

  it("are left out by the choice, which gives today's list and is remembered", () => {
    saveSessionFolders(CWD, [
      { id: "f", name: "Folder", sessionIds: ["b"], collapsed: false },
    ]);
    attention(waits(b, 1), waits(far, 2), works(c, 3));
    const { attention: chats } = props;
    delete props.attention;
    render();
    const today = scroller().innerHTML;
    props.attention = chats;
    render();
    expect(group("waiting")).not.toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Filter sessions"]')!
        .click(),
    );
    const choice = menuItem("Needs you and Working first")!;
    expect(choice.getAttribute("aria-checked")).toBe("true");
    act(() => choice.click());
    expect(scroller().innerHTML).toBe(today);
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(group("waiting")).toBeNull();
    act(() => saveNeedsYouFirst(true));
    expect(group("waiting")).not.toBeNull();
  });

  it("show a chat of another window only as far as this one knows", () => {
    // It is in the saved list here. That it waits, only its window knows.
    render();
    expect(group("waiting")).toBeNull();
    expect(rest()).toContain("b");
    // Loaded here too, it counts.
    attention(waits(b, 1));
    render();
    expect(cardsIn(group("waiting"))).toEqual(["b"]);
  });

  it("show a remote project's chats by what its host says, beside this computer's", () => {
    const host = (id: string, extra: object) => ({
      id,
      title: `Host ${id}`,
      harness: "codex",
      status: "idle",
      updatedAt: 5,
      ...extra,
    });
    remote.sessions = [
      host("h1", { needsInput: true, status: "running" }),
      host("h2", { status: "running" }),
      host("h3", {}),
    ];
    props.cwd = "remote://host/work/gamma";
    props.sessions = [];
    props.onSelectRemoteSession = vi.fn();
    const order = (props.onSessionNavigationOrder = vi.fn());
    attention(waits(far, 9));
    render();
    expect(cardsIn(group("waiting"))).toEqual(["h1", "far"]);
    expect(card("h1").textContent).toContain("Needs input");
    expect(cardsIn(group("working"))).toEqual(["h2"]);
    expect(rest()).toEqual(["h3"]);
    press("far", {});
    expect(props.onSelectSession).toHaveBeenCalledExactlyOnceWith("far");
    press("h1", {});
    expect(props.onSelectRemoteSession).toHaveBeenCalledExactlyOnceWith(
      props.cwd,
      "h1",
    );
    expect(order).toHaveBeenLastCalledWith(["h1", "h2", "h3"]);
  });
});

describe("a chat that another window has", () => {
  const theirs = (chat: AttentionChat) => ({ ...chat, elsewhere: true as const });

  it("shows as waiting or working, and opens like any other", () => {
    attention(theirs(waits(far, 1, { waiting: { kind: "approval" } })), theirs(works(b, 2)));
    // This window's own sets do not have it.
    props.approvalSessionIds = new Set();
    props.busySessionIds = new Set();
    render();
    expect(cardsIn(group("waiting"))).toEqual(["far"]);
    expect(card("far").textContent).toContain("Approval");
    expect(cardsIn(group("working"))).toEqual(["b"]);
    expect(card("b").textContent).toContain("Working");
    press("far", {});
    expect(props.onSelectSession).toHaveBeenCalledWith("far");
  });
});

describe("a waiting row in light mode", () => {
  it("has a project name darker than the rest", () => {
    attention(waits(far, 1), works(b, 2));
    render();
    const name = (id: string) =>
      [...card(id).querySelectorAll("span")].filter((el) => /^(beta|alpha)$/.test(el.textContent!)).at(-1)!;
    expect(name("far").className).toContain("text-content/75 dark:text-content/50");
    expect(name("b").className).not.toContain("text-content/75");
  });
});

describe("the Working panel", () => {
  const agent = (session: SessionSummary, extra: object = {}) => ({
    id: session.id, cwd: session.cwd, title: session.title, harness: session.harness,
    activity: "Editing", needsApproval: false, done: false, ...extra,
  });
  const panel = () =>
    [...container.querySelectorAll<HTMLElement>("[data-live-agent-card]")].map(
      (el) => el.dataset.liveAgentCard,
    );
  beforeEach(() => {
    props.projectRailOpen = false;
    attention(waits(far, 1), works(b, 2));
    props.liveAgents = [agent(far, { needsApproval: true }), agent(b)];
  });

  it("goes away when the groups show all it has", () => {
    render();
    expect(panel()).toEqual([]);
    expect(container.querySelector("[data-live-agents-preview]")).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')!.textContent).toBe("1 chat needs you");
  });

  it("keeps live Council sessions under the local card and preserves requests for input", () => {
    const council: ParallelGroup = {
      version: 1, id: "council", kind: "council", projectCwd: CWD, prompt: "Compare plans",
      harness: "ante", model: "ante:default", modelSettings: {}, runtimeMode: "full-access",
      createdAt: 1, status: "running",
      council: { synthesizer: { harness: "ante", model: "ante:default", modelSettings: {} }, worktrees: false },
      members: [a, b, c].map((chat, i) => ({
        n: i + 1, sessionId: chat.id, branch: "", worktreePath: CWD, state: "working",
      })),
    };
    vi.spyOn(parallelController, "getSnapshot").mockReturnValue([council]);
    const hidden = { ...a, sidebarHidden: true };
    props.sessions = [hidden, b, c, d];
    props.liveAgents = [agent(hidden), agent(b), agent(c, { needsApproval: true }), agent(far)];
    attention(works(hidden, 1), works(b, 2), waits(c, 3), works(far, 4));
    render();
    expect(cardsIn(group("working"))).toEqual(["far"]);
    expect(cardsIn(group("waiting"))).toEqual(["c"]);
    expect(rest()).toEqual(["d"]);
    expect(panel()).toEqual([]);
    const councilRow = container.querySelector("[data-parallel-group]")!;
    expect(councilRow.textContent).toContain("Read-only");
    expect(councilRow.querySelectorAll("[data-parallel-member]")).toHaveLength(3);
    act(() => councilRow.querySelector<HTMLButtonElement>('[data-parallel-member="a"]')!.click());
    expect(props.onSelectSession).toHaveBeenCalledWith("a");
    props.tab = "files";
    render();
    expect(panel()).toEqual(["a", "b", "c", "far"]);
  });

  it("keeps what the groups do not show: finished chats and those a filter hides", () => {
    props.liveAgents!.push(agent(a, { done: true }));
    render();
    expect(panel()).toEqual(["a"]);
    search("beta");
    expect(panel().sort()).toEqual(["a", "b"]);
  });

  it("is as before with the choice off, and while another tab hides the groups", () => {
    saveNeedsYouFirst(false);
    render();
    expect(panel()).toEqual(["far", "b"]);
    act(() => saveNeedsYouFirst(true));
    expect(panel()).toEqual([]);
    props.tab = "files";
    render();
    expect(panel()).toEqual(["far", "b"]);
  });
});

describe("filters, search and folders", () => {
  it("narrow the groups too, by the project's name as well", () => {
    const invoice = { ...c, title: "Invoices" };
    props.sessions = [a, b, invoice, d];
    attention(waits(far, 1), waits(b, 2), works(invoice, 3));
    render();
    search("invoices");
    expect(group("waiting")).toBeNull();
    expect(cardsIn(group("working"))).toEqual(["c"]);
    expect(container.textContent).not.toContain("No matching sessions");
    search("beta");
    expect(cardsIn(group("waiting"))).toEqual(["far"]);
    search("nothing like it");
    expect(container.querySelector("[data-session-group]")).toBeNull();
    expect(container.textContent).toContain("No matching sessions");
  });

  it("show an archived chat that waits, and no archived one that works", () => {
    const [x, y] = [
      summary("x", { archived: true }),
      summary("y", { archived: true }),
    ];
    props.sessions = [a, x, y];
    attention(waits(x, 1), works(y, 2));
    render();
    expect(cardsIn(group("waiting"))).toEqual(["x"]);
    expect(group("working")).toBeNull();
    expect(rest()).toEqual(["a"]);
  });

  it("keep a folder in place while its only chat is on top", () => {
    saveSessionFolders(CWD, [
      { id: "f", name: "Folder", sessionIds: ["b"], collapsed: false },
    ]);
    attention(waits(b, 1));
    render();
    expect(cardsIn(container)).toEqual(["b", "a", "c", "d"]);
    expect(container.querySelector('[data-session-folder="f"]')).not.toBeNull();
    attention();
    render();
    expect(
      cardsIn(container.querySelector('[data-session-folder="f"]')),
    ).toEqual(["b"]);
    expect(loadSessionFolders(CWD)[0].sessionIds).toEqual(["b"]);
  });

  it("offer no folders for another project's chat and no delete for an Ante's", () => {
    props.onDeleteSession = vi.fn();
    const ante = summary("ante", { cwd: "/antes", title: "AnteInvader" });
    attention(waits(far, 1), waits(ante, 2, { ante: true }));
    render();
    openMenu("far");
    expect(menuItem("New folder")).toBeUndefined();
    expect(menuItem("Delete")).toBeDefined();
    openMenu("ante");
    expect(menuItem("Delete")).toBeUndefined();
    openMenu("a");
    expect(menuItem("New folder")).toBeDefined();
  });
});

describe("the person's place", () => {
  it("keeps the selection, and ranges follow the order on screen", () => {
    attention(waits(c, 1));
    render();
    press("c", { metaKey: true });
    press("a", { shiftKey: true });
    expect(selected()).toEqual(["c", "a"]);
    attention();
    render();
    expect(selected()).toEqual(["a", "c"]);
    const order = (props.onSessionNavigationOrder = vi.fn());
    attention(waits(d, 1), works(b, 2));
    render();
    expect(order).toHaveBeenLastCalledWith(["d", "b", "a", "c"]);
  });

  it("keeps the open chat and the keyboard's place on a row that moves", () => {
    props.activeSessionId = "b";
    render();
    const select = () =>
      card("b").querySelector<HTMLElement>("[data-session-select]")!;
    act(() => select().focus());
    attention(waits(b, 1));
    render();
    expect(document.activeElement).toBe(select());
    expect(select().getAttribute("aria-current")).toBe("true");
    attention();
    render();
    expect(document.activeElement).toBe(select());
    act(() => select().blur());
    attention(waits(b, 1));
    render();
    expect(document.activeElement).not.toBe(select());
  });

  it("opens the worker whose request the lead's row shows", () => {
    attention(waits(a, 1, { openId: "worker" }));
    render();
    press("a", {});
    expect(props.onSelectSession).toHaveBeenCalledExactlyOnceWith("worker");
  });
});

describe("rows stay in place", () => {
  const change = () => {
    attention(waits(d, 1), works(a, 2));
    render();
  };
  const before = ["a", "b", "c", "d"];
  const after = ["d", "a", "b", "c"];

  it("while the pointer is pressed, as in a drag, and until its click is through", () => {
    render();
    act(() => {
      card("a").dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 2 }),
      );
    });
    change();
    expect(cardsIn(container)).toEqual(before);
    act(() => void window.dispatchEvent(new PointerEvent("pointerup")));
    expect(cardsIn(container)).toEqual(before);
    act(() => vi.advanceTimersByTime(1));
    expect(cardsIn(container)).toEqual(after);
  });

  it("while the list scrolls", () => {
    render();
    act(() => void scroller().dispatchEvent(new Event("scroll")));
    change();
    expect(cardsIn(container)).toEqual(before);
    act(() => vi.advanceTimersByTime(200));
    expect(cardsIn(container)).toEqual(after);
  });

  it("while a menu is open", () => {
    render();
    openMenu("a");
    change();
    expect(cardsIn(container)).toEqual(before);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(cardsIn(container)).toEqual(after);
  });

  it("while a chat is renamed", () => {
    props.onRenameSession = vi.fn();
    render();
    act(() => {
      card("b")
        .querySelector("[data-session-select]")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "F2", bubbles: true }),
        );
    });
    const input = () =>
      container.querySelector<HTMLInputElement>("input:not([placeholder])");
    expect(input()).not.toBeNull();
    change();
    expect(cardsIn(container)).toEqual(["a", "c", "d"]);
    act(() => {
      input()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(cardsIn(container)).toEqual(after);
  });
});

it("does not render the list again for text that streams, with 200 chats", () => {
  const sessions: Session[] = Array.from({ length: 200 }, (_, i) => ({
    ...newSession("codex", i % 2 ? CWD : "/work/beta"),
    id: `s${i}`,
    title: `Chat ${i}`,
    busy: i < 3,
    blocks: [{ id: "u", role: "user", text: "Go", startedAt: i + 1 }],
  }));
  const history = sessions.map((s) => summary(s.id, { cwd: s.cwd }));
  const own = history.filter((s) => s.cwd === CWD);
  const antes = new Map<string, string>();
  function App({ list }: { list: Session[] }) {
    const chats = useAttentionChats(list, history, antes);
    const busy = useMemo(() => new Set(["s0", "s1", "s2"]), []);
    return createElement(Sidebar, {
      ...stable,
      sessions: own,
      busySessionIds: busy,
      attention: chats,
    });
  }
  const stable = props;
  const show = (list: Session[]) =>
    act(() => root.render(createElement(App, { list })));
  show(sessions);
  expect(cardsIn(group("working"))).toEqual(["s0", "s1", "s2"]);
  sidebarRenders.count = 0;
  let list = sessions;
  for (let token = 0; token < 100; token++) {
    list = list.map((s, i) =>
      i === 0
        ? {
            ...s,
            blocks: [
              s.blocks[0],
              { id: "r", role: "assistant", text: "x".repeat(token) },
            ],
          }
        : s,
    );
    show(list);
  }
  expect(sidebarRenders.count).toBe(0);
  // A chat that stops is a change.
  show(list.map((s, i) => (i === 0 ? { ...s, busy: false } : s)));
  expect(sidebarRenders.count).toBeGreaterThan(0);
  expect(cardsIn(group("working"))).toEqual(["s1", "s2"]);
});
