// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { forgetHarnessSession } from "../../integrations/harness/core/registry";
import { registerPendingSave } from "../../shared/lib/pendingSaves";
import { trackedSave } from "../../features/sessions/model/saveHealth";
import { forgetUnsaved, unsavedChat } from "../../features/sessions/model/unsavedChats";
import { newSession, type Session } from "../../features/sessions/model/session";
import { setComposerDraft } from "../../features/sessions/model/draftCache";
import { newTab } from "../../features/workspace/model/layout";
import { noteEdit } from "../../features/files/model/editorDrafts";
import { trackFileWork } from "../../features/files/model/fileWrites";
import { giveInputBack, HOLD_LIMIT_MS } from "./holdInput";
import {
  abortQuit,
  askQuitConfirmation,
  closeWorkspaceWindow,
  commitQuit,
  lookOnceMore,
  reloadWorkspaceWindow,
  isAppQuitting,
  reportQuitPoll,
  type QuitQuestion,
  setQuitWorkspace,
} from "./appLifecycle";
import type { DockSide } from "../../features/projects/model/projectTerminal";
import {
  collectWorkspaceSnapshot,
  hydrateWorkspaceSnapshot,
  parseWorkspaceSnapshot,
} from "../../features/workspace/model/workspaceSnapshot";
import { loadBootRecords, saveChat, saveWorkspaceSnapshot } from "../../features/sessions/data/sessionStore";
import { setRefused } from "../../features/sessions/model/refusedChats";
import { reconcileProjectReturn } from "../../features/projects/model/projectReturn";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: vi.fn().mockResolvedValue(true),
}));
vi.mock("./windowTransferBootstrap", () => ({
  loadWindowTransfer: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../features/sessions/data/sessionStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../features/sessions/data/sessionStore")>();
  return {
    ...actual,
    loadBootRecords: vi.fn().mockResolvedValue({ fresh: false, snapshots: [], inFlight: [] }),
    listSessionsByProject: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
  };
});
vi.mock("../../integrations/harness/core/registry", () => ({
  bindHarnessSession: vi.fn(),
  isLiveHarness: vi.fn(),
  forgetHarnessSession: vi.fn().mockResolvedValue(undefined),
}));

const onFlush = (flush: () => Promise<unknown>) => registerPendingSave({ flush, unsaved: () => [] });

describe("project choices through lifecycle saves", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ask).mockResolvedValue(true);
    vi.mocked(loadBootRecords).mockResolvedValue({ fresh: false, snapshots: [], inFlight: [] });
  });

  function workspace() {
    const sessions = ["a1", "a2", "b1", "b2"].map((id) => ({
      ...newSession("cursor", id.startsWith("a") ? "/alpha" : "/beta"),
      id,
    }));
    const tabs = sessions.map((session) => ({
      ...newTab(session.id),
      id: `tab-${session.id}`,
    }));
    const memory = new Map([
      ["/alpha", "a2"],
      ["/beta", "b2"],
    ]);
    return {
      sessions,
      tabs,
      memory,
      activeTabId: "tab-b2",
      projectCwd: "/beta",
    };
  }

  function lastSavedMemory() {
    const call = vi
      .mocked(invoke)
      .mock.calls.filter(([command]) => command === "workspace_set_snapshot")
      .at(-1);
    const args = call?.[1];
    const snapshot =
      args && typeof args === "object" && "snapshot" in args
        ? parseWorkspaceSnapshot(args.snapshot)
        : null;
    expect(snapshot).not.toBeNull();
    return snapshot
      ? hydrateWorkspaceSnapshot(snapshot, new Map())?.projectReturnMemory
      : undefined;
  }

  it("keeps both project choices in the final quit save after autosave", async () => {
    const state = workspace();
    const { handleQuitRequested, setQuitWorkspace } =
      await import("./appLifecycle");
    await saveWorkspaceSnapshot(
      collectWorkspaceSnapshot(
        state.tabs,
        state.sessions,
        state.activeTabId,
        state.projectCwd,
        state.memory,
      ),
    );
    const release = setQuitWorkspace(
      () => state.sessions,
      () => state.tabs,
      () => state.activeTabId,
      () => state.projectCwd,
      () => [],
      () => state.memory,
      vi.fn(),
    );
    try {
      await handleQuitRequested();
      expect([...(lastSavedMemory() ?? [])]).toEqual([...state.memory]);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(
            ([command]) => command === "workspace_set_snapshot",
          ),
      ).toHaveLength(2);
    } finally {
      release();
    }
  });

  it("reads committed selection from live getters before autosave", async () => {
    const state = workspace();
    const { handleQuitRequested, setQuitWorkspace } =
      await import("./appLifecycle");
    state.activeTabId = "tab-a1";
    state.projectCwd = "/alpha";
    const readMemory = () => reconcileProjectReturn(state);
    const release = setQuitWorkspace(
      () => state.sessions,
      () => state.tabs,
      () => state.activeTabId,
      () => state.projectCwd,
      () => [],
      readMemory,
      vi.fn(),
    );
    try {
      await handleQuitRequested();
      expect(lastSavedMemory()?.get("/alpha")).toBe("a1");
      expect(lastSavedMemory()?.get("/beta")).toBe("b2");
    } finally {
      release();
    }
  });

  it("preserves choices through unload persistence used by idle close", async () => {
    const state = workspace();
    const { persistQuitState } = await import("./appLifecycle");
    await persistQuitState(
      state.sessions,
      state.tabs,
      state.activeTabId,
      state.projectCwd,
      state.memory,
      "unload",
    );
    expect([...(lastSavedMemory() ?? [])]).toEqual([...state.memory]);
  });

  it("preserves choices when closing a busy window", async () => {
    const state = workspace();
    state.sessions[3].busy = true;
    const release = setQuitWorkspace(
      () => state.sessions,
      () => state.tabs,
      () => state.activeTabId,
      () => state.projectCwd,
      () => [],
      () => state.memory,
      vi.fn(),
    );
    try {
      await closeWorkspaceWindow();
      expect([...(lastSavedMemory() ?? [])]).toEqual([...state.memory]);
      expect(invoke).toHaveBeenCalledWith("destroy_window");
    } finally {
      release();
    }
  });

  it("preserves resumed choices when quitting before App registers live getters", async () => {
    const state = workspace();
    state.sessions[0].worktreeCwd = "/alpha-worktrees/feature";
    vi.mocked(loadBootRecords).mockResolvedValue({
      fresh: false,
      inFlight: [],
      snapshots: [collectWorkspaceSnapshot(
        state.tabs,
        state.sessions,
        state.activeTabId,
        state.projectCwd,
        state.memory,
      )],
    });
    const { handleQuitRequested } = await import("./appLifecycle");
    await handleQuitRequested();
    expect([...(lastSavedMemory() ?? [])]).toEqual([...state.memory]);
    const args = vi.mocked(invoke).mock.calls
      .filter(([command]) => command === "workspace_set_snapshot").at(-1)?.[1];
    const saved = args && typeof args === "object" && "snapshot" in args
      ? parseWorkspaceSnapshot(args.snapshot) : null;
    expect(saved?.sessions.find((session) => session.id === "a1")?.worktreeCwd)
      .toBe("/alpha-worktrees/feature");
  });
});

describe("closing a busy window", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ask).mockResolvedValue(true);
  });

  function workspace() {
    const session = newSession("cursor", "C:/test");
    session.busy = true;
    session.blocks = [{ id: "user", role: "user", text: "test" }];
    const tab = newTab(session.id);
    const release = setQuitWorkspace(
      () => [session],
      () => [tab],
      () => tab.id,
      () => session.cwd,
      () => [],
      () => new Map(),
      vi.fn(),
    );
    return { session, release };
  }

  it("stops only its sessions and destroys only its window", async () => {
    const { session, release } = workspace();
    try {
      await closeWorkspaceWindow();
      expect(ask).toHaveBeenCalled();
      expect(forgetHarnessSession).toHaveBeenCalledWith("cursor", session.id);
      expect(invoke).not.toHaveBeenCalledWith("workspace_reap_children");
      expect(invoke).toHaveBeenCalledWith("destroy_window");
      expect(
        vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command === "confirm_quit"),
      ).toBe(false);
    } finally {
      release();
    }
  });

  it("leaves the window and sessions running when closing is cancelled", async () => {
    const { release } = workspace();
    vi.mocked(ask).mockResolvedValue(false);
    try {
      await closeWorkspaceWindow();
      expect(forgetHarnessSession).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith("workspace_reap_children");
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
});

describe("coordinated quit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ask).mockResolvedValue(true);
  });

  function busyWorkspace() {
    const session = newSession("cursor", "C:/test");
    session.busy = true;
    session.blocks = [{ id: "user", role: "user", text: "test" }];
    const tab = newTab(session.id);
    return setQuitWorkspace(
      () => [session],
      () => [tab],
      () => tab.id,
      () => session.cwd,
      () => [],
      () => new Map(),
      vi.fn(),
    );
  }

  function invokedWith(command: string) {
    return vi
      .mocked(invoke)
      .mock.calls.find(([name]) => name === command)?.[1];
  }

  it("reports this window's live turns to the coordinator", async () => {
    const release = busyWorkspace();
    try {
      await reportQuitPoll(7);
      expect(invokedWith("quit_poll_reply")).toEqual({ id: 7, turns: [expect.any(String)], unsaved: 0, drafts: [] });
    } finally {
      release();
    }
  });

  it("counts a running Inbox Ask, which cannot be resumed", async () => {
    const session = newSession("cursor", "C:/test");
    session.busy = true;
    session.inboxAsk = true;
    const tab = newTab(session.id);
    const release = setQuitWorkspace(
      () => [session],
      () => [tab],
      () => tab.id,
      () => session.cwd,
      () => [],
      () => new Map(),
      vi.fn(),
    );
    try {
      await reportQuitPoll(1);
      expect(invokedWith("quit_poll_reply")).toEqual({ id: 1, turns: [expect.any(String)], unsaved: 0, drafts: [] });
    } finally {
      release();
    }
  });

  it("names each turn, so another turn in the same chat is not taken for it", async () => {
    const session = { ...newSession("cursor", "/test"), busy: true };
    const tab = newTab(session.id);
    const release = setQuitWorkspace(
      () => [session], () => [tab], () => tab.id, () => session.cwd, () => [], () => new Map(), vi.fn(),
    );
    const turns = async (blocks: typeof session.blocks) => {
      session.blocks = blocks;
      vi.mocked(invoke).mockClear();
      await reportQuitPoll(1);
      return (invokedWith("quit_poll_reply") as { turns: string[] }).turns;
    };
    try {
      const first = await turns([{ id: "u1", role: "user", text: "a" }]);
      expect(await turns([{ id: "u1", role: "user", text: "a" }, { id: "r1", role: "assistant", text: "b" }])).toEqual(first);
      expect(await turns([{ id: "u1", role: "user", text: "a" }, { id: "u2", role: "user", text: "c" }])).not.toEqual(first);
    } finally {
      release();
    }
  });

  it("reports nothing from a window with no workspace yet", async () => {
    await reportQuitPoll(2);
    expect(invokedWith("quit_poll_reply")).toEqual({ id: 2, turns: [], unsaved: 0, drafts: [] });
  });

  function question(over: Partial<QuitQuestion>): QuitQuestion {
    return { id: 1, inFlight: 0, unsaved: 0, relaunch: false, saveError: null, ...over };
  }

  function dirtyWorkspace(unsaved: number, busy = false) {
    const session = { ...newSession("cursor", "/test"), busy };
    session.blocks = [{ id: "user", role: "user", text: "test" }];
    const tab = newTab(session.id);
    return setQuitWorkspace(
      () => [session], () => [tab], () => tab.id, () => session.cwd, () => [],
      () => new Map(), vi.fn(), () => null, undefined, () => unsaved,
    );
  }

  it("reports unsaved files, so an idle app still asks", async () => {
    const release = dirtyWorkspace(2);
    try {
      await reportQuitPoll(8);
      expect(invokedWith("quit_poll_reply")).toEqual({ id: 8, turns: [], unsaved: 2, drafts: [] });
    } finally {
      release();
    }
    await askQuitConfirmation(question({ id: 8, unsaved: 2, relaunch: true }));
    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining("2 files have unsaved changes"),
      expect.objectContaining({ okLabel: "Relaunch" }),
    );
  });

  it("asks before closing a window with unsaved files, and stays open on no", async () => {
    vi.mocked(ask).mockResolvedValue(false);
    const release = dirtyWorkspace(1);
    try {
      await closeWorkspaceWindow();
      expect(ask).toHaveBeenCalledWith(
        expect.stringContaining("1 file has unsaved changes"),
        expect.anything(),
      );
      expect(invoke).not.toHaveBeenCalled();
      // The window still works: closing asks again.
      vi.mocked(ask).mockResolvedValue(true);
      await closeWorkspaceWindow();
      expect(invoke).toHaveBeenCalledWith("destroy_window");
    } finally {
      release();
    }
  });

  it("closes a clean idle window without asking", async () => {
    const release = dirtyWorkspace(0);
    try {
      await closeWorkspaceWindow();
      expect(ask).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith("destroy_window");
    } finally {
      release();
    }
  });

  it("keeps a window that could not save open, says why, and still saves the rest", async () => {
    const release = dirtyWorkspace(0);
    vi.mocked(ask).mockResolvedValue(false);
    vi.mocked(invoke).mockImplementation((command) =>
      command === "session_upsert"
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve(undefined),
    );
    try {
      await closeWorkspaceWindow();
      expect(ask).toHaveBeenCalledWith(expect.stringContaining("disk full"), expect.anything());
      expect(invokedWith("workspace_set_snapshot")).toBeDefined();
      expect(invoke).not.toHaveBeenCalledWith("destroy_window");
      expect(isAppQuitting()).toBe(false);
    } finally {
      vi.mocked(invoke).mockResolvedValue(undefined);
      release();
    }
  });

  it("explains a failed save on quit and lets the user quit anyway", async () => {
    await askQuitConfirmation(question({ id: 12, saveError: "disk full" }));
    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining("has not quit: disk full."),
      expect.objectContaining({ okLabel: "Quit anyway" }),
    );
    expect(invokedWith("quit_decision")).toEqual({ id: 12, confirmed: true });
  });

  it("tries a chat again that left the window after its last save failed, and says so if it fails", async () => {
    const release = dirtyWorkspace(0);
    let full = true;
    const save = vi.fn(async () => {
      if (full) throw new Error("disk full");
    });
    await trackedSave("archived-chat", save);
    try {
      await commitQuit(21);
      expect(invokedWith("quit_ready")).toMatchObject({ id: 21, error: expect.stringContaining("disk full") });
      full = false;
      await commitQuit(22);
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "quit_ready").at(-1)![1]).toEqual({ id: 22, error: null });
      expect(save).toHaveBeenCalledTimes(3);
    } finally {
      release();
    }
  });

  it.each(["quit", "close", "reload"])("waits for a closed chat whose save fails late, tries it again and then asks: %s", async (how) => {
    const release = dirtyWorkspace(0);
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    const closed = { ...newSession("claude", "/w"), id: "closed", blocks: [{ id: "u", role: "user" as const, text: "newest" }] };
    let fails = 1;
    let tried = 0;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== "session_upsert" || (args as { session: { id: string } }).session.id !== "closed") return undefined;
      tried += 1;
      const failing = tried <= fails;
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (failing) throw new Error("disk full");
      return { id: "closed" };
    });
    const leave = async () => {
      vi.mocked(ask).mockClear();
      if (how === "close") await closeWorkspaceWindow();
      else if (how === "reload") await reloadWorkspaceWindow();
      else {
        await commitQuit(31);
        return vi.mocked(invoke).mock.calls.filter(([command]) => command === "quit_ready").at(-1)![1] as { error: string | null };
      }
      return { error: (vi.mocked(ask).mock.calls[0]?.[0] as string | undefined) ?? null };
    };
    vi.mocked(ask).mockResolvedValue(false);
    try {
      // Still under way when the window is left, and it fails after that.
      void saveChat(closed).catch(() => undefined);
      expect((await leave()).error).toBeNull();
      expect(tried).toBe(2);
      expect(unsavedChat("closed")).toBeUndefined();
      if (how === "reload") expect(reload).toHaveBeenCalledTimes(1);

      fails = 99;
      void saveChat(closed).catch(() => undefined);
      expect((await leave()).error).toContain("disk full");
      expect(unsavedChat("closed")).toBe(closed);
      if (how === "reload") expect(reload).toHaveBeenCalledTimes(1);
      if (how === "close") expect(invoke).toHaveBeenCalledTimes(vi.mocked(invoke).mock.calls.filter(([command]) => command !== "destroy_window").length + 1);
    } finally {
      forgetUnsaved("closed");
      vi.unstubAllGlobals();
      vi.mocked(invoke).mockResolvedValue(undefined);
      release();
    }
  });

  it("waits for text typed just before quitting", async () => {
    const release = dirtyWorkspace(0);
    let saved = false;
    const unregister = onFlush(async () => {
      await Promise.resolve();
      saved = true;
    });
    try {
      vi.mocked(invoke).mockImplementation(async (command) => {
        if (command === "quit_ready") expect(saved).toBe(true);
      });
      await commitQuit(13);
      expect(invokedWith("quit_ready")).toEqual({ id: 13, error: null });
    } finally {
      vi.mocked(invoke).mockResolvedValue(undefined);
      unregister();
      release();
    }
  });

  it("asks the newest question again when an expired dialog is still open", async () => {
    let answer!: (ok: boolean) => void;
    vi.mocked(ask).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const old = askQuitConfirmation(question({ id: 20, inFlight: 1 }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const next = askQuitConfirmation(question({ id: 21, unsaved: 3 }));
    answer(true);
    await Promise.all([old, next]);
    expect(vi.mocked(ask).mock.calls[1]?.[0]).toContain("3 files");
    expect(vi.mocked(invoke).mock.calls.at(-1)).toEqual(["quit_decision", { id: 21, confirmed: true }]);
  });

  it("passes a declined dialog back as a refusal", async () => {
    vi.mocked(ask).mockResolvedValue(false);
    await askQuitConfirmation(question({ id: 3, inFlight: 2 }));
    expect(invokedWith("quit_decision")).toEqual({ id: 3, confirmed: false });
  });

  it("asks once using the count from every window", async () => {
    await askQuitConfirmation(question({ id: 4, inFlight: 5 }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ask).mock.calls[0]?.[0]).toContain("5");
    expect(invokedWith("quit_decision")).toEqual({ id: 4, confirmed: true });
  });

  it("tells the coordinator when a required quit write fails", async () => {
    const release = busyWorkspace();
    vi.mocked(invoke).mockImplementation((command) =>
      command === "workspace_set_snapshot"
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve(undefined),
    );
    try {
      await reportQuitPoll(6);
      await commitQuit(6);
      expect(invokedWith("quit_ready")).toEqual({ id: 6, error: "your latest changes could not be saved (disk full)" });
    } finally {
      vi.mocked(invoke).mockResolvedValue(undefined);
      release();
    }
  });

  it("a last look leaves out only what a question named", async () => {
    const running = (id: string) => ({ ...newSession("claude", "/w"), id, title: id, busy: true, blocks: [{ id: `${id}-u`, role: "user" as const, text: "go" }] });
    const sessions = [running("Agreed")];
    const release = setQuitWorkspace(() => sessions, () => [], () => "", () => "~", () => [], () => new Map(), vi.fn(), () => null, undefined, () => 0);
    let look = 0;
    const said = async (named: boolean) => {
      await lookOnceMore({ id: 50, look: ++look, named: named ? ["main"] : ["window-2"] }, "main");
      return vi.mocked(invoke).mock.calls.filter(([command]) => command === "quit_ready").at(-1)![1];
    };
    try {
      await reportQuitPoll(50);
      expect(await said(false)).toEqual({ id: 50, error: null, lastLook: 1 });
      sessions.push(running("Late"));
      // A save that ends late says it, but the question on the screen was about something else.
      await commitQuit(50);
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "quit_ready").at(-1)![1]).toMatchObject({ error: expect.stringContaining("“Late”") });
      vi.mocked(invoke).mockClear();
      expect(await said(false)).toEqual({ id: 50, error: "“Late” started working meanwhile and would stop", lastLook: 2 });
      sessions.push(running("Later"));
      // The question named “Late” alone.
      expect(await said(true)).toMatchObject({ error: expect.stringContaining("“Later”") });
      expect(await said(true)).toMatchObject({ error: null });
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === "session_upsert")).toBe(false);
    } finally {
      release();
      abortQuit();
    }
  });

  // The whole point of the handshake: no window exits on its own.
  it("persists and reports ready without exiting the app", async () => {
    const release = busyWorkspace();
    try {
      await reportQuitPoll(9);
      await commitQuit(9);
      expect(invokedWith("workspace_set_snapshot")).toBeDefined();
      expect(invokedWith("quit_ready")).toEqual({ id: 9, error: null });
      expect(
        vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command === "confirm_quit"),
      ).toBe(false);
    } finally {
      release();
    }
  });
});

describe("Reload", () => {
  const reload = vi.fn();
  const open = (unsaved: number, sessions = [] as ReturnType<typeof newSession>[]) =>
    setQuitWorkspace(() => sessions, () => [], () => "", () => "~", () => [], () => new Map(), vi.fn(), () => null, undefined, () => unsaved);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ask).mockResolvedValue(true);
    vi.stubGlobal("window", { location: { reload } });
    abortQuit();
    return () => vi.unstubAllGlobals();
  });

  it("asks nothing when all is saved, and leaves the list of running turns alone", async () => {
    const release = open(0);
    await reloadWorkspaceWindow();
    expect(ask).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("session_set_in_flight", expect.anything());
    release();
  });

  it("stops the agents of this window first, but does not wait for one for ever", async () => {
    const chat = { ...newSession("claude", "/w"), busy: true, blocks: [{ id: "u", role: "user" as const, text: "hi" }] };
    const release = open(0, [chat]);
    let stopped!: () => void;
    const stopping = new Promise<void>((resolve) => (stopped = resolve));
    let asked = false;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "workspace_reap_children") {
        asked = true;
        await stopping;
      }
    });
    const going = reloadWorkspaceWindow();
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(reload).not.toHaveBeenCalled();
    // The page that goes does not save its stopped turns as ended.
    expect(isAppQuitting()).toBe(true);
    stopped();
    await going;
    expect(reload).toHaveBeenCalledTimes(1);
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "workspace_reap_children") await new Promise(() => undefined);
    });
    vi.useFakeTimers();
    try {
      const again = reloadWorkspaceWindow();
      await vi.advanceTimersByTimeAsync(6_000);
      await again;
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.mocked(invoke).mockResolvedValue(undefined);
      release();
    }
  });

  it("asks about unsaved files, and stays on no", async () => {
    const release = open(1);
    await reloadWorkspaceWindow();
    expect(ask).toHaveBeenCalledWith("Reload Ante Desktop and discard unsaved changes?", {
      title: "Ante Desktop",
      kind: "warning",
      okLabel: "Reload",
    });
    vi.mocked(ask).mockResolvedValue(false);
    await reloadWorkspaceWindow();
    expect(reload).toHaveBeenCalledTimes(1);
    release();
  });

  it("names what was typed in chats and not sent, once, and does not ask about spaces", async () => {
    const release = open(0);
    const closed = ["typed-1", "typed-2"];
    setComposerDraft(closed[0], "   ");
    await reloadWorkspaceWindow();
    expect(ask).not.toHaveBeenCalled();
    for (const id of closed) setComposerDraft(id, "half a thought");
    vi.mocked(ask).mockResolvedValue(false);
    await reloadWorkspaceWindow();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith("Reload Ante Desktop?\n\nWhat you typed or attached in 2 chats or forms was never sent or saved and will be lost.", expect.objectContaining({ okLabel: "Reload" }));
    vi.mocked(ask).mockClear().mockResolvedValue(true);
    await reloadWorkspaceWindow();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(2);
    for (const id of closed) setComposerDraft(id, "");
    release();
  });

  it("asks when an open chat could not be saved", async () => {
    const chat = { ...newSession("claude", "/w"), blocks: [{ id: "u", role: "user" as const, text: "hi" }] };
    const release = open(0, [chat]);
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "session_upsert") throw new Error("disk full");
    });
    vi.mocked(ask).mockResolvedValue(false);
    await reloadWorkspaceWindow();
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("could not save your latest changes: disk full"), expect.objectContaining({ okLabel: "Reload anyway" }));
    expect(reload).not.toHaveBeenCalled();
    forgetUnsaved(chat.id);
    vi.mocked(invoke).mockResolvedValue(undefined);
    release();
  });
});

describe("remembering the terminal dock side across restarts", () => {
  // The lifecycle caches its boot resume in module state, and the suites
  // above have already consumed it — reset for a clean quit/restore cycle.
  beforeEach(() => {
    vi.resetModules();
  });

  function dockWorkspace(side: DockSide | null) {
    const sessions = ["a1"].map((id) => ({
      ...newSession("cursor", "/alpha"),
      id,
    }));
    const tabs = sessions.map((session) => ({
      ...newTab(session.id),
      id: `tab-${session.id}`,
    }));
    return {
      sessions,
      tabs,
      activeTabId: "tab-a1",
      projectCwd: "/alpha",
      side,
    };
  }

  async function lastSavedDockSide(): Promise<DockSide | undefined | null> {
    const { invoke } = await import("@tauri-apps/api/core");
    const call = vi
      .mocked(invoke)
      .mock.calls.filter(([command]) => command === "workspace_set_snapshot")
      .at(-1);
    const args = call?.[1];
    const snapshot =
      args && typeof args === "object" && "snapshot" in args
        ? parseWorkspaceSnapshot(args.snapshot)
        : null;
    expect(snapshot).not.toBeNull();
    return snapshot?.lastDockSide;
  }

  it("saves the chosen side on a coordinated quit", async () => {
    const state = dockWorkspace("right");
    const { handleQuitRequested, setQuitWorkspace } = await import(
      "./appLifecycle"
    );
    const release = setQuitWorkspace(
      () => state.sessions,
      () => state.tabs,
      () => state.activeTabId,
      () => state.projectCwd,
      () => [],
      () => new Map(),
      vi.fn(),
      () => state.side,
    );
    try {
      await handleQuitRequested();
      expect(await lastSavedDockSide()).toBe("right");
    } finally {
      release();
    }
  });

  it("saves the side through unload persistence used by reload and tray close", async () => {
    const state = dockWorkspace("left");
    const { persistQuitState } = await import("./appLifecycle");
    await persistQuitState(
      state.sessions,
      state.tabs,
      state.activeTabId,
      state.projectCwd,
      new Map(),
      "unload",
      [],
      "left",
    );
    expect(await lastSavedDockSide()).toBe("left");
  });

  it("leaves a chat that another window has out of what resumes, and its agent's session out of the tabs", async () => {
    const state = dockWorkspace("left");
    const { invoke } = await import("@tauri-apps/api/core");
    const running = {
      ...state.sessions[0], id: "refused", busy: true, providerSessionId: "theirs",
      blocks: [{ id: "u", role: "user" as const, text: "Go" }],
    };
    const { setRefused } = await import("../../features/sessions/model/refusedChats");
    setRefused("refused", { copyId: "app-refused-copy-1" });
    const { persistQuitState } = await import("./appLifecycle");
    vi.mocked(invoke).mockClear();
    await persistQuitState([running], [newTab("refused")], "refused", state.projectCwd, new Map(), "reload");
    const sent = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, never>);
    // Also one written before the refusal goes.
    expect(sent("session_set_in_flight")).toEqual([{ sessions: [] }]);
    const snapshot = parseWorkspaceSnapshot(sent("workspace_set_snapshot").at(-1)!.snapshot);
    expect(snapshot?.sessions.find((stub) => stub.id === "refused")).toMatchObject({ id: "refused" });
    expect(snapshot?.sessions.find((stub) => stub.id === "refused")?.providerSessionId).toBeUndefined();
    // What goes into its copy says that the turn was cut short.
    expect((sent("session_upsert").at(-1)!.session as Session).blocks.at(-1)?.notice).toBe("interrupt");
    setRefused("refused", undefined);
  });

  it.each(["the first try", "a later try"])("a running chat whose last save is refused at %s does not go on by itself", async (when) => {
    const { invoke } = await import("@tauri-apps/api/core");
    const id = `late-${when.length}`;
    const running = {
      ...newSession("claude", "/w"), id, busy: true, providerSessionId: "theirs",
      blocks: [{ id: "u", role: "user" as const, text: "Go" }],
    };
    const release = setQuitWorkspace(
      () => [running],
      () => [newTab(id)],
      () => id,
      () => "/w",
      () => [],
      () => new Map(),
      vi.fn(),
      () => null,
      undefined,
      () => 0,
    );
    let tries = 0;
    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== "session_upsert" || (args as { session: { id: string } }).session.id !== id) return undefined;
      if (when === "a later try" && ++tries === 1) throw new Error("disk full");
      throw new Error("this chat was changed or deleted in another window");
    });
    try {
      await commitQuit(41);
      const last = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command).at(-1)![1] as Record<string, never>;
      expect(last("session_set_in_flight")).toEqual({ sessions: [] });
      expect(parseWorkspaceSnapshot(last("workspace_set_snapshot").snapshot)?.sessions[0]?.providerSessionId).toBeUndefined();
    } finally {
      forgetUnsaved(id);
      vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
      release();
    }
  });

  it("what is written after a refusal is the workspace as it is by then, not as it was when the save began", async () => {
    const chat = (id: string, text: string): Session => ({ ...newSession("claude", "/w"), id, blocks: [{ id: "u", role: "user", text }] });
    let sessions = [{ ...chat("gone", "Go"), busy: true, providerSessionId: "theirs" }, chat("other", "before")];
    const release = setQuitWorkspace(() => sessions, () => [newTab("gone"), newTab("other")], () => "gone", () => "/w", () => [], () => new Map(), vi.fn());
    let tries = 0;
    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const saved = (args as { session?: { id: string } })?.session;
      if (command !== "session_upsert" || saved?.id !== "gone") return undefined;
      if (++tries === 1) throw new Error("disk full");
      sessions = [sessions[0], chat("other", "after")];
      throw new Error("this chat was changed or deleted in another window");
    });
    try {
      await commitQuit(42);
      const others = vi.mocked(invoke).mock.calls
        .filter(([name, args]) => name === "session_upsert" && (args as { session: Session }).session.id === "other")
        .map(([, args]) => (args as { session: Session }).session.blocks[0].text);
      expect(others.at(-1)).toBe("after");
    } finally {
      forgetUnsaved("gone");
      vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
      release();
      abortQuit();
    }
  });

  it("keeps the restored side when quitting before App registers live getters", async () => {
    const state = dockWorkspace("left");
    const store = await import("../../features/sessions/data/sessionStore");
    vi.mocked(store.loadBootRecords).mockResolvedValue({
      fresh: false,
      inFlight: [],
      snapshots: [collectWorkspaceSnapshot(
        state.tabs,
        state.sessions,
        state.activeTabId,
        state.projectCwd,
        new Map(),
        [],
        "left",
      )],
    });
    const { handleQuitRequested } = await import("./appLifecycle");
    await handleQuitRequested();
    expect(await lastSavedDockSide()).toBe("left");
  });
});

describe("the last save before the window goes", () => {
  const noted = new Map<string, string>();
  const reload = vi.fn();
  const stopTurn = vi.fn();
  let unsaved = 0;
  let release = () => {};
  let sessions: Session[] = [];
  const held = () => document.getElementById("root")!.hasAttribute("inert");
  const sent = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(ask).mockResolvedValue(true);
    vi.mocked(invoke).mockResolvedValue(undefined);
    noted.clear();
    vi.stubGlobal("window", { location: { reload }, sessionStorage: {
      getItem: (key: string) => noted.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => void noted.set(key, value)),
      removeItem: (key: string) => void noted.delete(key),
    } });
    document.body.innerHTML = '<div id="root"></div>';
    unsaved = 0;
    sessions = [];
    release = setQuitWorkspace(() => sessions, () => [], () => "", () => "~", () => [], () => new Map(), vi.fn(), () => null, undefined, () => unsaved, stopTurn);
  });
  afterEach(() => {
    release();
    abortQuit();
    giveInputBack();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const hang = () => {
    let done!: () => void;
    const off = onFlush(() => new Promise<void>((resolve) => (done = resolve)));
    return { done: () => done(), off };
  };

  it.each(["close", "reload"])("a save that never ends gives the input back and asks: %s", async (way) => {
    const save = hang();
    let heldAtQuestion: boolean | undefined;
    vi.mocked(ask).mockImplementation(async () => {
      heldAtQuestion = held();
      return false;
    });
    const going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    expect(held()).toBe(true);
    await vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
    await going;
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("still saving"), expect.anything());
    expect(heldAtQuestion).toBe(false);
    expect(held()).toBe(false);
    expect(isAppQuitting()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(sent("destroy_window")).toHaveLength(0);
    save.off();
  });

  it.each(["close", "reload"])("an agent that does not stop does not keep the window: %s", async (way) => {
    sessions = [{ ...newSession("claude", "/w"), busy: true, blocks: [{ id: "u", role: "user", text: "hi" }] }];
    vi.mocked(forgetHarnessSession).mockImplementationOnce(() => new Promise(() => undefined));
    const going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
    await going;
    expect(way === "close" ? sent("destroy_window") : reload.mock.calls).toHaveLength(1);
  });

  it.each(["close", "reload"])("a file edited after the question is asked about again: %s", async (way) => {
    unsaved = 1;
    let going: Promise<void>;
    vi.mocked(ask).mockImplementation(async () => {
      // The first question; the edit comes while it is open.
      if (vi.mocked(ask).mock.calls.length === 1) noteEdit();
      return vi.mocked(ask).mock.calls.length === 1;
    });
    going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(ask).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ask).mock.calls[1][0]).toContain("changes that are not saved");
    expect(reload).not.toHaveBeenCalled();
    expect(sent("destroy_window")).toHaveLength(0);
  });

  it("waits for what the agents that are stopped still have saved", async () => {
    const chat: Session = { ...newSession("claude", "/w"), id: "ends", busy: true, blocks: [{ id: "u", role: "user", text: "hi" }] };
    sessions = [chat];
    let written!: () => void;
    vi.mocked(forgetHarnessSession).mockImplementationOnce(async () => {
      vi.mocked(invoke).mockImplementation((command) => (command === "session_upsert" ? new Promise((resolve) => (written = () => resolve(undefined))) : Promise.resolve(undefined)));
      void saveChat({ ...chat, blocks: [...chat.blocks, { id: "a", role: "assistant", text: "last words" }] }).catch(() => undefined);
    });
    const going = reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValue(undefined);
    written();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(reload).toHaveBeenCalledTimes(1);
    forgetUnsaved("ends");
  });

  it("asks once about a file that is left alone", async () => {
    unsaved = 1;
    noteEdit();
    const going = reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("quit: a file edited in any window after the question stops it, an unchanged one does not", async () => {
    unsaved = 1;
    await reportQuitPoll(1);
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: null });
    expect(held()).toBe(true);
    abortQuit();
    noteEdit();
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: expect.stringContaining("changes that are not saved") });
    expect(held()).toBe(false);
  });

  const running = (id: string, title: string): Session => ({
    ...newSession("claude", "/w"), id, title, busy: true, blocks: [{ id: `u-${id}`, role: "user", text: "hi", startedAt: 1 }],
  });
  /** Its agent has begun to answer, so it goes on by itself after a reload. */
  const goingOn = (id: string, title: string): Session => {
    const chat = running(id, title);
    return { ...chat, providerSessionId: `p-${id}`, blocks: [...chat.blocks, { id: `a-${id}`, role: "assistant", text: "so far" }] };
  };

  it("quit: a turn that began in any window while the question was open is named, and stops it", async () => {
    sessions = [running("one", "Agreed")];
    await reportQuitPoll(1);
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: null });
    abortQuit();
    sessions = [...sessions, running("two", "Fix the parser")];
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: expect.stringContaining("“Fix the parser” started working") });
    expect(held()).toBe(false);
    // The same chat, but another turn than the one that was agreed to.
    sessions = [{ ...running("one", "Agreed"), blocks: [{ id: "later", role: "user", text: "more", startedAt: 2 }] }];
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: expect.stringContaining("“Agreed” started working") });
  });

  it("quit: text typed in a chat stops it unless the question covered that text", async () => {
    setComposerDraft("typed", "one");
    await reportQuitPoll(1);
    expect((sent("quit_poll_reply").at(-1) as { drafts: string[] }).drafts).toHaveLength(1);
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: null });
    abortQuit();
    setComposerDraft("typed", "one two");
    await commitQuit(1);
    expect(sent("quit_ready").at(-1)).toEqual({ id: 1, error: "what you typed or attached in 1 chat or form was not sent or saved" });
    setComposerDraft("typed", "");
  });

  it("closing a window names it too", async () => {
    setComposerDraft("typed", "one");
    vi.mocked(ask).mockResolvedValueOnce(false);
    await closeWorkspaceWindow();
    expect(vi.mocked(ask).mock.calls.at(-1)![0]).toContain("in 1 chat or form was never sent or saved and will be lost.");
    setComposerDraft("typed", "");
  });

  it("quit: a turn and an edit after the question are both named, and only then agreed to", async () => {
    unsaved = 1;
    await reportQuitPoll(1);
    sessions = [running("two", "Fix the parser")];
    noteEdit();
    await lookOnceMore({ id: 1, look: 1, named: [] }, "main");
    const both = String(sent("quit_ready").at(-1)!.error);
    expect(both).toContain("“Fix the parser” started working");
    expect(both).toContain("changes that are not saved");
    await lookOnceMore({ id: 1, look: 2, named: ["main"] }, "main");
    expect(sent("quit_ready").at(-1)).toMatchObject({ error: null });
  });

  it("quit: text written after the question is named with where it is, and only text the question did not cover", async () => {
    const written = [{ what: "the note “Plan”", text: "n1 body one" }];
    const off = registerPendingSave({ flush: () => Promise.reject(new Error("disk full")), unsaved: () => written });
    await reportQuitPoll(1);
    written[0] = { what: "the note “Plan”", text: "n1 body one two" };
    await lookOnceMore({ id: 1, look: 1, named: [] }, "main");
    expect(String(sent("quit_ready").at(-1)!.error)).toContain("the note “Plan” has changes that are not saved");
    await lookOnceMore({ id: 1, look: 2, named: ["main"] }, "main");
    expect(sent("quit_ready").at(-1)).toMatchObject({ error: null });
    off();
  });

  it("quit: text written after the question is saved in the last look, and then needs no question", async () => {
    let written: { what: string; text: string }[] = [];
    const flush = vi.fn(async () => void (written = []));
    const off = registerPendingSave({ flush, unsaved: () => written });
    await reportQuitPoll(1);
    flush.mockClear();
    written = [{ what: "the note “Plan”", text: "n1 body one" }];
    await lookOnceMore({ id: 1, look: 1, named: [] }, "main");
    expect(flush).toHaveBeenCalled();
    expect(sent("quit_ready").at(-1)).toMatchObject({ error: null });
    off();
  });

  it("quit: a chat that a flush changes in the last look is written before the answer, and a running turn stays marked", async () => {
    const chat = running("one", "Agreed");
    sessions = [chat];
    await reportQuitPoll(1);
    let written: { what: string; text: string }[] = [{ what: "a waiting message", text: "queue-edit q half" }];
    // Nothing else saves here, as when the chat's own save waits for its timer.
    const flush = async () => {
      sessions = [{ ...chat, queuedMessages: [{ id: "q", text: "old", attachments: [], openEdit: "half" }] }];
      written = [];
    };
    const off = registerPendingSave({ flush, unsaved: () => written });
    vi.mocked(invoke).mockClear();
    await lookOnceMore({ id: 1, look: 1, named: [] }, "main");
    const order = vi.mocked(invoke).mock.calls.map(([command]) => command).filter((command) => command === "session_upsert" || command === "quit_ready");
    expect(order).toEqual(["session_upsert", "quit_ready"]);
    const saved = sent("session_upsert").at(-1)!.session as Session;
    expect(saved.queuedMessages).toMatchObject([{ text: "old", openEdit: "half" }]);
    expect(saved.blocks.at(-1)?.notice).toBe("interrupt");
    off();
  });

  it("quit: a save that fails does not hide what is new", async () => {
    await reportQuitPoll(1);
    sessions = [running("two", "Fix the parser")];
    const off = onFlush(() => Promise.reject(new Error("disk full")));
    await commitQuit(1);
    off();
    expect(sent("quit_ready").at(-1)!.error).toMatch(/disk full.*“Fix the parser” started working/);
  });

  it.each(["close", "reload"])("a save that fails, a turn and an edit are all named in one question: %s", async (way) => {
    unsaved = 1;
    const off = onFlush(() => Promise.reject(new Error("disk full")));
    vi.mocked(ask).mockImplementation(async () => {
      const first = vi.mocked(ask).mock.calls.length === 1;
      if (first) {
        sessions = [running("two", "Fix the parser")];
        noteEdit();
      }
      return first;
    });
    const going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    off();
    for (const part of ["disk full", "“Fix the parser” started working", "changes that are not saved"]) expect(vi.mocked(ask).mock.calls[1]?.[0]).toContain(part);
  });

  it("the question before a reload names the chats that work too", async () => {
    unsaved = 1;
    sessions = [running("one", "Agreed")];
    vi.mocked(ask).mockResolvedValue(false);
    await reloadWorkspaceWindow();
    expect(vi.mocked(ask).mock.calls[0][0]).toContain("1 chat is still working");
  });

  it("reload: an agent that does not confirm its stop is stopped natively, and no chat goes on by itself", async () => {
    sessions = [running("one", "Agreed")];
    vi.mocked(forgetHarnessSession).mockImplementationOnce(() => new Promise(() => undefined));
    const going = reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
    await going;
    expect(sent("harness_kill")).toEqual([{ sessionId: "one" }]);
    expect(reload).toHaveBeenCalledTimes(1);
    // The list was emptied first, so a write that fails leaves none that would go on. What is named after that asks first.
    expect(sent("session_set_in_flight").map((args) => args.sessions)).toEqual([[], [expect.objectContaining({ sessionId: "one" })]]);
    expect(noted.size).toBe(1);
  });

  it("reload: a chat whose agent did not confirm its stop is named, so that its turn counts as interrupted, but asks first", async () => {
    sessions = [goingOn("one", "Agreed")];
    vi.mocked(forgetHarnessSession).mockImplementationOnce(() => new Promise(() => undefined));
    const reloading = Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS)]);
    await reloading;
    expect(sent("session_set_in_flight").at(-1)?.sessions).toEqual([expect.objectContaining({ sessionId: "one" })]);
    expect(noted.get("ante-ask-before-continuing")).toBe("1");
    // The next reload, with an agent that stops, is an ordinary one again.
    await Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS)]);
    expect(noted.size).toBe(0);
  });

  it("reload: when that cannot be noted, no chat is named", async () => {
    sessions = [goingOn("one", "Agreed")];
    vi.mocked(forgetHarnessSession).mockImplementationOnce(() => new Promise(() => undefined));
    vi.mocked(window.sessionStorage.setItem).mockImplementation(() => {
      throw new Error("full");
    });
    await Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS)]);
    expect(sent("session_set_in_flight").every((args) => (args.sessions as unknown[]).length === 0)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reload: a chat that the last save was refused for is not on the list", async () => {
    sessions = [goingOn("one", "Agreed"), goingOn("theirs", "Refused")];
    // Another window took it over while this one stopped its agents.
    vi.mocked(forgetHarnessSession).mockImplementationOnce(async () => {
      setRefused("theirs", { copyId: "app-refused-copy-9" });
    });
    await Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS)]);
    setRefused("theirs", undefined);
    expect(sent("session_set_in_flight").at(-1)?.sessions).toEqual([expect.objectContaining({ sessionId: "one" })]);
  });

  it("reload: a chat goes on by itself only once its agent is known to have stopped", async () => {
    sessions = [goingOn("one", "Agreed")];
    let stopped!: () => void;
    vi.mocked(forgetHarnessSession).mockImplementationOnce(() => new Promise((resolve) => (stopped = () => resolve(undefined))));
    const going = reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent("session_set_in_flight").at(-1)?.sessions).toEqual([]);
    stopped();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(ask).not.toHaveBeenCalled();
    expect(sent("session_set_in_flight").at(-1)?.sessions).toEqual([expect.objectContaining({ sessionId: "one" })]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reload: a list that cannot be written lets nothing go on, and does not keep the window", async () => {
    sessions = [goingOn("one", "Agreed")];
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === "session_set_in_flight" && (args as { sessions: unknown[] }).sessions.length > 0
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve(undefined),
    );
    await Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS)]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reload: asks about work that does not go on by itself, and only then", async () => {
    // An Inbox Ask has no tab, and a chat without an answer has nothing to continue.
    sessions = [goingOn("goes", "Goes on"), running("ends", "Inbox question")];
    vi.mocked(ask).mockResolvedValue(false);
    await Promise.all([reloadWorkspaceWindow(), vi.advanceTimersByTimeAsync(100)]);
    expect(vi.mocked(ask).mock.calls.map(([text]) => text)).toEqual([
      "Reload Ante Desktop?\n\n2 chats are still working and will stop.\n\n“Inbox question” will not go on by itself afterwards.",
    ]);
    expect(reload).not.toHaveBeenCalled();
    expect(forgetHarnessSession).not.toHaveBeenCalled();
  });

  it.each(["close", "reload"])("a file that is just being saved is waited for, not asked about: %s", async (way) => {
    unsaved = 1;
    let written!: () => void;
    void trackFileWork(new Promise<void>((resolve) => (written = resolve)));
    const going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    expect(ask).not.toHaveBeenCalled();
    unsaved = 0;
    written();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(ask).not.toHaveBeenCalled();
    expect(way === "close" ? sent("destroy_window") : reload.mock.calls).toHaveLength(1);
  });

  it("reload: asks when what the stopped agents wrote last cannot be saved, and can be cancelled", async () => {
    const chat = goingOn("ends", "Ends");
    sessions = [chat];
    vi.mocked(forgetHarnessSession).mockImplementationOnce(async () => {
      vi.mocked(invoke).mockImplementation((command) => (command === "session_upsert" ? Promise.reject(new Error("disk full")) : Promise.resolve(undefined)));
      void saveChat({ ...chat, blocks: [...chat.blocks, { id: "a", role: "assistant", text: "last words" }] }).catch(() => undefined);
    });
    vi.mocked(ask).mockResolvedValue(false);
    const going = reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
    await going;
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("disk full"), expect.anything());
    expect(reload).not.toHaveBeenCalled();
    expect(held()).toBe(false);
    expect(isAppQuitting()).toBe(false);
    // Its agent is gone, so its turn is over and not left working for ever.
    expect(stopTurn.mock.calls).toEqual([["ends"]]);
    vi.mocked(invoke).mockResolvedValue(undefined);
    forgetUnsaved("ends");
  });

  it.each(["close", "reload"])("a turn that begins after the question is asked about too: %s", async (way) => {
    sessions = [running("one", "Agreed")];
    unsaved = 1;
    vi.mocked(ask).mockImplementation(async () => {
      const first = vi.mocked(ask).mock.calls.length === 1;
      if (first) sessions = [...sessions, running("two", "Fix the parser")];
      return first;
    });
    const going = way === "close" ? closeWorkspaceWindow() : reloadWorkspaceWindow();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(vi.mocked(ask).mock.calls[1]?.[0]).toContain("“Fix the parser” started working");
    expect(reload).not.toHaveBeenCalled();
    expect(sent("destroy_window")).toHaveLength(0);
  });

  it("quit: called off by another window, or waiting too long for one, this window is usable again", async () => {
    await commitQuit(2);
    expect(held()).toBe(true);
    abortQuit();
    expect(held()).toBe(false);
    await commitQuit(3);
    await vi.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
    expect(held()).toBe(false);
    expect(isAppQuitting()).toBe(false);
  });

  it("quit: the question about a save that takes too long finds the window usable, and the save still counts later", async () => {
    const save = hang();
    const going = commitQuit(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(held()).toBe(true);
    let heldAtQuestion: boolean | undefined;
    vi.mocked(ask).mockImplementation(async () => {
      heldAtQuestion = held();
      return false;
    });
    await askQuitConfirmation({ id: 4, inFlight: 0, unsaved: 0, relaunch: false, saveError: "a window is still saving" });
    expect(heldAtQuestion).toBe(false);
    save.done();
    save.off();
    await vi.advanceTimersByTimeAsync(100);
    await going;
    expect(sent("quit_ready").at(-1)).toEqual({ id: 4, error: null });
  });
});
