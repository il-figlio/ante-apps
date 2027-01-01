import { beforeEach, expect, it, vi } from "vitest";
import { newSession } from "../../features/sessions/model/session";
import { leafIds, newTab, splitPane } from "../../features/workspace/model/layout";
import { collectWorkspaceSnapshot } from "../../features/workspace/model/workspaceSnapshot";

const store = vi.hoisted(() => ({
  loadBootRecords: vi.fn(),
  getSession: vi.fn(),
  upsertSession: vi.fn(),
}));
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../features/sessions/data/sessionStore", async (original) => ({
  ...(await original<
    typeof import("../../features/sessions/data/sessionStore")
  >()),
  ...store,
}));
const dialog = vi.hoisted(() => ({ ask: vi.fn(), message: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("../../integrations/harness/core/registry", () => ({}));
vi.mock("../../integrations/harness/core/child", () => ({}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  store.upsertSession.mockResolvedValue(null);
  invoke.mockReset().mockResolvedValue(undefined);
});

function savedWorkspace() {
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    ...newSession("codex", "/repo"),
    id: `session-${index}`,
    blocks: [{ id: `user-${index}`, role: "user" as const, text: "Hello" }],
  }));
  const tabs = sessions.map((session) => newTab(session.id));
  store.loadBootRecords.mockResolvedValue({
    fresh: false,
    snapshots: [collectWorkspaceSnapshot(tabs, sessions, tabs[0].id, "/repo", new Map())],
    inFlight: [],
  });
  store.getSession.mockImplementation(
    async (id: string) => sessions.find((session) => session.id === id) ?? null,
  );
  return sessions;
}

it("restores ten idle tabs without rewriting their transcripts before first paint", async () => {
  const sessions = savedWorkspace();
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  expect(restored?.sessions.map((session) => session.id)).toEqual(
    sessions.map((session) => session.id),
  );
  expect(restored?.tabs).toHaveLength(10);
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("still persists the interruption marker for a recovered running turn", async () => {
  const sessions = savedWorkspace();
  store.loadBootRecords.mockResolvedValue({
    ...(await store.loadBootRecords()),
    inFlight: [{ sessionId: sessions[0].id, cwd: "/repo" }],
  });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  expect(store.upsertSession).toHaveBeenCalledTimes(1);
  expect(store.upsertSession).toHaveBeenCalledWith(restored?.sessions[0]);
  expect(restored?.sessions[0].blocks.at(-1)?.notice).toBe("interrupt");
});

it("starts a window opened beside a live one blank, and writes nothing", async () => {
  savedWorkspace();
  store.loadBootRecords.mockResolvedValue({ fresh: true, snapshots: [], inFlight: [] });
  const { loadBootWorkspace } = await import("./appLifecycle");
  const boot = await loadBootWorkspace();
  expect(boot).toMatchObject({ fresh: true, resumed: null });
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("restores the tabs and running turns of every window of the last run", async () => {
  const sessions = savedWorkspace();
  const saved = (from: number, to: number) => {
    const own = sessions.slice(from, to);
    const tabs = own.map((session) => newTab(session.id));
    return collectWorkspaceSnapshot(tabs, own, tabs[0].id, "/repo", new Map());
  };
  store.loadBootRecords.mockResolvedValue({
    fresh: false,
    // The second window also had a chat the first one shows.
    snapshots: [saved(0, 2), saved(1, 4), { unreadable: true }],
    inFlight: [{ sessionId: sessions[3].id, cwd: "/repo" }],
  });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  expect(restored?.sessions.map((session) => session.id)).toEqual(
    sessions.slice(0, 4).map((session) => session.id),
  );
  expect(restored?.tabs).toHaveLength(4);
  expect(restored?.activeTabId).toBe(restored?.tabs[0].id);
  expect(restored?.sessions[3].blocks.at(-1)?.notice).toBe("interrupt");
});

it("claims each chat before reading it, and leaves out those another window opened meanwhile", async () => {
  const sessions = savedWorkspace().slice(0, 3);
  const [mine, taken, alone] = sessions.map((session) => session.id);
  const split = newTab(mine);
  split.layout = splitPane(split.layout, mine, "right", taken);
  split.focusedId = taken;
  store.loadBootRecords.mockResolvedValue({
    fresh: false,
    snapshots: [collectWorkspaceSnapshot([split, newTab(alone)], sessions, split.id, "/repo", new Map())],
    inFlight: [{ sessionId: alone, cwd: "/repo" }],
  });
  invoke.mockImplementation(async (command: string, args: { sessionId: string }) => {
    if (command !== "workspace_claim_session") return undefined;
    expect(store.getSession).not.toHaveBeenCalledWith(args.sessionId);
    return args.sessionId === mine;
  });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  expect(restored?.sessions.map((session) => session.id)).toEqual([mine]);
  expect(restored?.tabs.map((tab) => [leafIds(tab.layout), tab.focusedId])).toEqual([[[mine], mine]]);
  expect(store.getSession.mock.calls).toEqual([[mine]]);
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("leaves a chat it could not read in history instead of opening a blank one over it", async () => {
  const sessions = savedWorkspace().slice(0, 3);
  const [good, unreadable, gone] = sessions.map((session) => session.id);
  store.loadBootRecords.mockResolvedValue({
    fresh: false,
    snapshots: [
      collectWorkspaceSnapshot(sessions.map((session) => newTab(session.id)), sessions, good, "/repo", new Map()),
    ],
    inFlight: [{ sessionId: unreadable, cwd: "/repo" }],
  });
  store.getSession.mockImplementation(async (id: string) => {
    if (id === unreadable) throw new Error("disk I/O error");
    return id === gone ? null : sessions.find((session) => session.id === id)!;
  });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  // One that was never saved has nothing to lose, and keeps its tab.
  expect(restored?.sessions.map((session) => session.id)).toEqual([good, gone]);
  expect(restored?.tabs.flatMap((tab) => leafIds(tab.layout))).toEqual([good, gone]);
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("decides once which chats go on by themselves: not one with a queue, also not after the next reload", async () => {
  const sessions = savedWorkspace().slice(0, 3);
  const [alone, queued, idle] = sessions;
  Object.assign(alone, { providerSessionId: "p1", blocks: [...alone.blocks, { id: "a", role: "assistant", text: "so far" }] });
  Object.assign(queued, { providerSessionId: "p2", queueStatus: "paused", queuedMessages: [{ id: "q", text: "next", attachments: [] }] });
  // Stopped by an earlier quit, and not among the turns of the last one.
  Object.assign(idle, { providerSessionId: "p3" });
  idle.blocks.push({ id: "i", role: "system" as never, text: "Turn interrupted when Ante Desktop quit." });
  store.loadBootRecords.mockResolvedValue({
    ...(await store.loadBootRecords()),
    inFlight: [alone, queued].map(({ id }) => ({ sessionId: id, cwd: "/repo" })),
  });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const restored = await loadResumedWorkspace();
  expect(restored?.continues).toEqual([alone.id]);
  expect(invoke).toHaveBeenCalledWith("session_set_in_flight", { sessions: [{ sessionId: alone.id, cwd: "/repo" }] });
});

it("lets no chat go on after a reload that could not stop an agent, but marks its turn as interrupted", async () => {
  const [one] = savedWorkspace();
  Object.assign(one, { providerSessionId: "p1", blocks: [...one.blocks, { id: "a", role: "assistant", text: "so far" }] });
  store.loadBootRecords.mockResolvedValue({ ...(await store.loadBootRecords()), inFlight: [{ sessionId: one.id, cwd: "/repo" }] });
  const kept = new Map([["ante-ask-before-continuing", "1"]]);
  vi.stubGlobal("window", {
    addEventListener: () => undefined,
    sessionStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) },
  });
  try {
    const { loadResumedWorkspace } = await import("./appLifecycle");
    const restored = await loadResumedWorkspace();
    expect(restored?.continues).toEqual([]);
    expect(restored?.sessions[0].blocks.at(-1)?.notice).toBe("interrupt");
    expect(invoke).toHaveBeenCalledWith("session_set_in_flight", { sessions: [] });
    expect(kept.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("saves again when a later try could read the workspace", async () => {
  const sessions = savedWorkspace();
  store.loadBootRecords.mockRejectedValueOnce(new Error("database is locked"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const { saveWorkspaceSnapshot } = await import("../../features/sessions/data/sessionStore");
  expect((await loadResumedWorkspace())?.sessions).toHaveLength(sessions.length);
  await saveWorkspaceSnapshot({ tabs: [] });
  expect(invoke).toHaveBeenCalledWith("workspace_set_snapshot", { snapshot: { tabs: [] } });
});

it("says that a damaged list of tabs is not opened, and goes on saving", async () => {
  store.loadBootRecords.mockResolvedValueOnce({ fresh: false, snapshots: [], inFlight: [], damaged: 1 });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  const { saveWorkspaceSnapshot } = await import("../../features/sessions/data/sessionStore");
  await loadResumedWorkspace();
  await vi.waitFor(() => expect(dialog.message).toHaveBeenCalledOnce());
  expect(dialog.message.mock.calls[0][0]).toContain("damaged");
  await saveWorkspaceSnapshot({ tabs: [] });
  expect(invoke).toHaveBeenCalledWith("workspace_set_snapshot", { snapshot: { tabs: [] } });
});

it("keeps a list of tabs that it cannot use before it saves another", async () => {
  const refused = { tabs: [{ id: 7 }], activeTabId: "gone" };
  store.loadBootRecords.mockResolvedValueOnce({ fresh: false, snapshots: [refused], inFlight: [], damaged: 0 });
  const { loadResumedWorkspace } = await import("./appLifecycle");
  await loadResumedWorkspace();
  expect(invoke).toHaveBeenCalledWith("workspace_keep_damaged", { snapshot: refused });
  await vi.waitFor(() => expect(dialog.message).toHaveBeenCalledOnce());
});

// Last: the store keeps its answer for the rest of this file.
it("never saves over a workspace that could not be read, and says so", async () => {
  vi.useFakeTimers();
  try {
    store.loadBootRecords.mockReset().mockRejectedValue(new Error("disk I/O error"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { loadResumedWorkspace } = await import("./appLifecycle");
    const { replaceInFlightSessions, saveWorkspaceSnapshot } = await import("../../features/sessions/data/sessionStore");
    const restored = loadResumedWorkspace();
    await vi.runAllTimersAsync();
    expect(await restored).toBeNull();
    expect(store.loadBootRecords).toHaveBeenCalledTimes(3);
    await saveWorkspaceSnapshot({ tabs: [] });
    await replaceInFlightSessions([]);
    const writes = () => invoke.mock.calls.map(([command]) => command).filter((name) => /set_snapshot|set_in_flight/.test(name));
    expect(writes()).toEqual([]);
    expect(dialog.message).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
