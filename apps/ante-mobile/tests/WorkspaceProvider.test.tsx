import { anteConversationId } from "@/features/connection/anteIdentity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useConversation,
  useConversationTurns,
  useUnknownOutcome,
  useWorkspace,
  WorkspaceProvider,
} from "@/features/workspace/WorkspaceProvider";
import type { Project, Turn } from "@/features/workspace/types";
import { CHECK_BEFORE_SENDING, CommandIdentityError, inputDigest, LEGACY_PENDING_KEY } from "@/features/workspace/pendingCommands";
import { AiConsentError } from "@/features/connection/aiConsent";
import { LinkError } from "@/features/connection/linkError";
import { queueChange } from "@/features/models/choiceChanges";
import { useSessionChoice } from "@/features/models/sessionChoice";
import { draftKey, dropDraftsForTests } from "@/features/sessions/drafts";
import { wasRefused } from "@/features/workspace/outcome";

const link = vi.hoisted(() => ({
  pairing: { desktop: { fingerprint: "desktop", deviceId: "first" } },
  connected: false,
  aiConsent: "agreed" as "agreed" | "declined" | null,
  command: vi.fn(),
  refresh: vi.fn(),
  openWatch: vi.fn(),
  nextUpdates: vi.fn(),
  closeWatch: vi.fn(),
  storage: new Map<string, string>(),
  failSyncWrites: false,
  nativeTranscript: false,
  features: ["shownMode"] as string[],
  supportedMethods: undefined as string[] | undefined,
  desktopReport: false,
  sessions: [] as unknown[],
  antes: [] as unknown[],
  commandId: (): string => "request-id",
  capabilities: undefined as string[] | undefined,
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Alert: { alert: vi.fn() },
}));
vi.mock("@/features/settings/defaultModel", () => ({
  useDefaultModel: () => null,
  useDefaultRuntimeMode: () => null,
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (key: string) => link.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void link.storage.set(key, value),
    removeItem: async (key: string) => void link.storage.delete(key),
    getItemSync: (key: string) => link.storage.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      if (link.failSyncWrites) throw new Error("SQLITE_FULL");
      link.storage.set(key, value);
    },
    removeItemSync: (key: string) => void link.storage.delete(key),
  },
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: link.pairing,
    connected: link.connected,
    aiConsent: link.aiConsent,
    catalog: { projects: [{ id: "project", name: "Project", path: "/project" }], antes: link.antes, sessions: link.sessions, capabilities: link.capabilities, supportedMethods: link.supportedMethods,
      host: { owner: "hidden" }, ...(link.desktopReport ? { desktop: { available: true }, compat: { protocol: 1, features: link.features } } : { compat: { features: link.features } }) },
    selection: { projectIds: ["project"], anteIds: [] },
    command: link.command,
    refresh: link.refresh,
  }),
}));
vi.mock("@/features/connection/nativeLink", () => ({
  get hasNativeTranscript() { return link.nativeTranscript; },
  makeCommandId: () => link.commandId(),
  openWatch: link.openWatch,
  nextUpdates: link.nextUpdates,
  closeWatch: link.closeWatch,
}));
vi.mock("@/features/sessions/attachments", () => ({
  toWire: (attachments: { name: string; mimeType: string; data: string }[]) =>
    attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("starting mobile sessions", () => {
  let root: ReturnType<typeof createRoot>;
  let workspace: ReturnType<typeof useWorkspace>;
  let delivery: ReturnType<typeof useUnknownOutcome>;
  let conversation: ReturnType<typeof useConversation> &
    ReturnType<typeof useConversationTurns>;
  let update: ReturnType<typeof deferred<object[]>>;
  let choice: ReturnType<typeof useSessionChoice> | undefined;
  function Choice({ id }: { id: string }) {
    choice = useSessionChoice({ id: "project" } as Project, id);
    return null;
  }
  function Probe({ id, choosing }: { id: string | null; choosing?: string }) {
    workspace = useWorkspace();
    delivery = useUnknownOutcome(id);
    conversation = { ...useConversation(id), ...useConversationTurns(id) };
    return <output>{conversation.turns.flatMap((turn) => turn.items).map((item) =>
      item.type === "user" ? item.text : "",
    )}{choosing ? <Choice id={choosing} /> : null}</output>;
  }
  const render = (id: string | null = null, choosing?: string) => act(() => root.render(
    <WorkspaceProvider><Probe id={id} choosing={choosing} /></WorkspaceProvider>,
  ));
  const frame = (value: object[]) => act(async () => {
    update.resolve(value);
    await Promise.resolve();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    link.nativeTranscript = false;
    link.features = ["shownMode"];
    link.desktopReport = false;
    link.aiConsent = "agreed";
    link.supportedMethods = undefined;
    link.sessions = [];
    link.antes = [];
    link.capabilities = undefined;
    link.commandId = () => "request-id";
    link.storage.clear();
    dropDraftsForTests();
    link.failSyncWrites = false;
    link.connected = false;
    link.pairing = { desktop: { fingerprint: "desktop", deviceId: "first" } };
    vi.stubGlobal("__DEV__", false);
    link.openWatch.mockResolvedValue(1);
    link.nextUpdates.mockImplementation(() => {
      update = deferred<object[]>();
      return update.promise;
    });
    link.closeWatch.mockResolvedValue(undefined);
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const FAKED = ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] as const;
  const notRun = (requestId: string) => ({ requestId, ledger: "none", inFlight: false, evidence: null, verdict: "notRun" });
  const photo = { id: "p", name: "p.jpg", mimeType: "image/jpeg", size: 1, uri: "p", data: "x".repeat(10_000_000) };
  /** The agent asks something, as the native transcript tells it. */
  const ask = (id: string, prompt = "Which?", requestId = 1) => act(() => workspace.nativeTranscriptStatus(id, {
    busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null,
    question: { requestId, questions: [{ id: "q", prompt, multiSelect: false, allowCustom: false, options: [{ id: "a", label: "A" }] }] },
  }));

  it("settles a send the host says never ran, so the retry has a new ID", async () => {
    link.nativeTranscript = true;
    let serial = 0;
    link.commandId = () => `id-${++serial}`;
    const ids: unknown[] = [];
    link.command.mockImplementation(async (method: string, params: { requestId: string }, id: string) => {
      if (method === "command.status") return notRun(params.requestId);
      ids.push(id);
      if (ids.length === 1) throw new LinkError("This session is already running", null, null);
      return {};
    });
    render("c1");
    await act(async () => {
      await expect(workspace.sendMessage("c1", "follow-up")).rejects.toMatchObject({
        name: "CommandIdentityError", reason: "notRun",
        message: expect.stringMatching(/was not sent.*already running/),
      });
    });
    expect(delivery.unresolved.count).toBe(0);
    await act(async () => workspace.sendMessage("c1", "follow-up"));
    expect(ids).toEqual(["id-1", "id-2"]);
  });

  it.each([
    { requestId: "other" }, { verdict: "noTrace" }, { verdict: "unknown" }, { inFlight: true }, { ledger: "expired" },
  ])("keeps the ID without proof that it never ran: %j", async (override) => {
    link.nativeTranscript = true;
    let serial = 0;
    link.commandId = () => `id-${++serial}`;
    const ids: unknown[] = [];
    link.command.mockImplementation(async (method: string, params: { requestId: string }, id: string) => {
      if (method === "command.status") return { ...notRun(params.requestId), ...override };
      ids.push(id);
      throw new LinkError("This session is already running", null, null);
    });
    render("c1");
    await act(async () => {
      await expect(workspace.sendMessage("c1", "follow-up")).rejects.toThrow("already running");
      await expect(workspace.sendMessage("c1", "follow-up")).rejects.toThrow("already running");
    });
    expect(ids).toEqual(["id-1", "id-1"]);
  });

  it("queues follow-ups unless the host publishes its methods without that ability", () => {
    render();
    expect(workspace.queuesFollowUps).toBe(true);
    link.supportedMethods = ["conversation.send"];
    render();
    expect(workspace.queuesFollowUps).toBe(false);
    link.capabilities = ["queue"];
    render();
    expect(workspace.queuesFollowUps).toBe(true);
  });

  it("says which methods the host serves, and all of them without a list", () => {
    render();
    expect(workspace.supports("session.rename")).toBe(true);
    link.supportedMethods = ["session.start"];
    render();
    expect(workspace.supports("session.rename")).toBe(false);
    expect(workspace.supports("session.start")).toBe(true);
  });

  it("does not give up on, or ask about, a large send still uploading", async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    link.nativeTranscript = true;
    link.command.mockImplementation((method: string) =>
      method === "conversation.send" ? new Promise(() => {}) : Promise.resolve(notRun("request-id")));
    render("c1");
    let failed: unknown;
    act(() => { void workspace.sendMessage("c1", "photo", [photo]).catch((reason) => (failed = reason)); });
    // 10 MB: the link itself allows 35 s and 38 s to upload.
    await act(async () => { await vi.advanceTimersByTimeAsync(74_000); });
    expect(failed).toBeUndefined();
    expect(JSON.stringify(conversation.turns)).not.toContain("did not confirm");
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(String(failed)).toContain("Not confirmed");
    // Its exchange is still open, so neither the failure nor a reconnect asks about it.
    await act(async () => workspace.reconcileNow());
    expect(link.command.mock.calls.map(([method]) => method)).toEqual(["conversation.send"]);
    expect(delivery.unresolved.count).toBe(1);
  });

  const busyWith = (stage?: object) => [{ id: "c1", projectId: "project", title: "t", busy: true, ...(stage ? { stage } : {}) }];
  it.each([
    ["with a stage", busyWith({ name: "running", requestId: "dev:previous", at: 1 })],
    ["without one, while another session reports one", [...busyWith(), { id: "c2", projectId: "project", title: "u", stage: { name: "running", requestId: "x" } }]],
  ])("does not say a follow-up never started behind another turn (%s)", async (_, sessions) => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    link.nativeTranscript = true;
    link.sessions = sessions;
    link.command.mockResolvedValue({ sessionId: "c1" });
    render("c1");
    await act(async () => workspace.sendMessage("c1", "follow-up"));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(JSON.stringify(conversation.turns) + conversation.error).not.toContain("No start confirmed");
    // The turn ahead ends and nothing takes its place: now the bound counts.
    link.sessions = [{ ...sessions[0], busy: false }];
    render("c1");
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(JSON.stringify(conversation.turns)).not.toContain("No start confirmed");
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(JSON.stringify(conversation.turns)).toContain("No start confirmed");
  });

  it("goes by the newest catalog when a send is answered after a poll, and still offers its reply check", async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    link.nativeTranscript = true;
    const sending = deferred<object>();
    link.command.mockReturnValueOnce(sending.promise);
    render("c1");
    let sent!: Promise<void>;
    await act(async () => { sent = workspace.sendMessage("c1", "follow-up"); });
    // While it is on its way, a poll lists the chat, busy with an earlier turn, and the transcript has the message.
    link.sessions = busyWith({ name: "running", requestId: "dev:previous", at: 1 });
    render("c1");
    act(() => workspace.nativeTranscriptStatus("c1", { busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await act(async () => { sending.resolve({}); await sent; });
    link.sessions = [{ id: "c1", projectId: "project", title: "t",
      stage: { name: "completed", requestId: "first:request-id", reply: "missing" } }];
    render("c1");
    expect(delivery.reply).toBeTruthy();
    expect(conversation.error).toBeNull();
    expect(link.command.mock.calls.filter(([method]) => method === "conversation.send")).toHaveLength(1);
  });

  it("another session's stage does not fail a message its own transcript already has", async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    link.nativeTranscript = true;
    link.sessions = [
      { id: "c1", projectId: "project", title: "t" },
      { id: "c2", projectId: "project", title: "u", stage: { name: "running", requestId: "x" } },
    ];
    link.command.mockResolvedValue({ sessionId: "c1" });
    render("c1");
    await act(async () => workspace.sendMessage("c1", "quick one"));
    act(() => workspace.nativeTranscriptStatus("c1", { busy: false, error: null, hasTurns: true, userCount: 1, pendingId: null }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(conversation.error).toBeNull();
  });

  it.each(["missing", "partial"])("checks a %s reply with the original ID and never resends", async reply => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue({ sessionId: "c1" });
    render("c1");
    await act(async () => workspace.sendMessage("c1", "Make one edit"));
    const stage = { name: "completed", requestId: "first:request-id", reply };
    link.sessions = [{ id: "c1", projectId: "project", title: "t", stage }];
    render("c1");
    expect(delivery.reply).toBeTruthy();
    expect(delivery.outcome).toBeNull();
    expect(delivery.unresolved.count).toBe(0);
    link.command.mockResolvedValueOnce({ requestId: "request-id", verdict: "ran", stage: "completed" });
    await act(async () => delivery.reply!.check());
    expect(link.command.mock.calls.map(([method]) => method)).toEqual(["conversation.send", "command.status"]);
    expect(link.command).toHaveBeenLastCalledWith("command.status", {
      requestId: "request-id", method: "conversation.send", conversationId: "c1",
    });
    expect(delivery.reply?.message).toContain("Work finished");
    link.sessions = [{ id: "c1", projectId: "project", title: "t", stage: { ...stage, reply: "present" } }];
    render("c1");
    expect(delivery.reply).toBeNull();
  });

  it("checks a new session against the original project and ignores mismatched responses", async () => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue({ sessionId: "c1" });
    render("c1");
    await act(async () => { await workspace.startSession("project", "Make one edit"); });
    link.sessions = [{ id: "c1", projectId: "project", title: "t",
      stage: { name: "outcome_unknown", requestId: "first:request-id", reply: "partial" } }];
    render("c1");
    link.command.mockResolvedValueOnce({ requestId: "other", verdict: "ran", stage: "completed" });
    await act(async () => delivery.reply!.check());
    expect(link.command).toHaveBeenLastCalledWith("command.status", {
      requestId: "request-id", method: "session.start", projectId: "project",
    });
    expect(delivery.reply?.message).toContain("match");
    act(() => delivery.reply!.dismiss());
    expect(delivery.reply).toBeNull();
    expect(link.command).toHaveBeenCalledTimes(2);
  });

  it("a valid watch alone can offer a check and a newer turn retires the old result", async () => {
    link.command.mockImplementation(async (method: string) =>
      method === "conversation.read" ? { messages: [], turns: [], busy: false } : {});
    let serial = 0;
    link.commandId = () => "req-" + ++serial;
    render("c1");
    await act(async () => workspace.sendMessage("c1", "Make one edit"));
    await frame([{ stage: { name: "completed", requestId: "first:req-1", reply: "missing" } }]);
    expect(delivery.reply).toBeTruthy();
    const checked = deferred<object>();
    link.command.mockReturnValueOnce(checked.promise);
    let completion!: Promise<void>;
    act(() => { completion = delivery.reply!.check(); });
    await act(async () => workspace.sendMessage("c1", "New message"));
    await act(async () => {
      checked.resolve({ requestId: "req-1", verdict: "ran", stage: "completed" });
      await completion;
    });
    expect(delivery.reply).toBeNull();
    expect(link.command.mock.calls.filter(([method]) => method === "conversation.send")).toHaveLength(2);
  });

  it("will not ask about a still-uploading send or carry a check across pairings", async () => {
    link.nativeTranscript = true;
    const sending = deferred<object>();
    link.command.mockReturnValueOnce(sending.promise);
    render("c1");
    let sent!: Promise<void>;
    await act(async () => { sent = workspace.sendMessage("c1", "edit"); });
    link.sessions = [{ id: "c1", projectId: "project", title: "t",
      stage: { name: "completed", requestId: "first:request-id", reply: "missing" } }];
    render("c1");
    await act(async () => delivery.reply!.check());
    expect(delivery.reply?.message).toContain("Still sending");
    await act(async () => { sending.resolve({}); await sent; });
    const stale = delivery.reply!;
    link.pairing = { desktop: { fingerprint: "second", deviceId: "new" } };
    render("c1");
    expect(delivery.reply).toBeNull();
    await act(async () => stale.check());
    expect(link.command).toHaveBeenCalledTimes(1);
  });

  it("checks a missing reply from a conversation read without assuming status support", async () => {
    link.supportedMethods = ["conversation.send", "conversation.read"];
    link.command.mockResolvedValueOnce({}).mockResolvedValueOnce({
      messages: [], busy: false, stage: { name: "completed", requestId: "request-id", reply: "missing" },
    });
    render("c1");
    await act(async () => workspace.sendMessage("c1", "edit"));
    await act(async () => delivery.reply!.check());
    expect(delivery.reply?.message).toContain("unavailable");
    expect(link.command.mock.calls.map(([method]) => method)).toEqual(["conversation.send", "conversation.read"]);
  });

  it("leaves an older host and a different request alone", async () => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue({});
    render("c1");
    await act(async () => workspace.sendMessage("c1", "Make one edit"));
    for (const stage of [{ name: "completed", requestId: "other", reply: "missing" }, { name: "completed", requestId: "request-id" }]) {
      link.sessions = [{ id: "c1", projectId: "project", title: "t", stage }];
      render("c1");
      expect(delivery.reply).toBeNull();
    }
    expect(link.command).toHaveBeenCalledTimes(1);
  });

  it("leaves malformed catalog entries out instead of throwing", () => {
    link.sessions = [null, 7, { id: "untitled", projectId: "project" }, { id: "good", projectId: "project", title: "Good" }];
    render("good");
    expect(workspace.sessions.map((session) => session.id)).toEqual(["good"]);
  });

  it("passes the chosen account and model to the desktop when starting a session", async () => {
    link.command.mockResolvedValue({ sessionId: "session" });
    render();
    await act(async () => {
      await workspace.startSession("project", "Hello", {
        harness: "codex", model: "codex:gpt", providerAccountId: "account-work",
      });
    });
    expect(link.command).toHaveBeenCalledWith("session.start", {
      projectId: "project", text: "Hello", harness: "codex", model: "codex:gpt",
      providerAccountId: "account-work",
    }, "request-id");
  });

  it("after an unknown outcome, holds the next send until the original command is checked", async () => {
    render("c1");
    link.command.mockRejectedValueOnce(new Error("Outcome unknown: the desktop restarted while handling this request."));
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Deploy it")).rejects.toThrow(/^Outcome unknown/);
    });
    // A resend would be a fresh ID the desktop cannot match to the first: refused here, unsent.
    link.command.mockClear();
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Deploy it")).rejects.toMatchObject({ name: "CommandIdentityError", reason: "held" });
    });
    expect(link.command).not.toHaveBeenCalledWith("conversation.send", expect.anything(), expect.anything());
    // The check asks about the ORIGINAL request ID, and a completed turn is not sent again.
    link.command.mockResolvedValueOnce({
      requestId: "request-id", ledger: "unknown", inFlight: false, verdict: "ran", stage: "completed",
      evidence: { found: true, where: "turn", sessionId: "c1", busy: false, latestTurnIsThis: true },
    });
    let step: Awaited<ReturnType<typeof workspace.checkUnknown>> | undefined;
    await act(async () => { step = await workspace.checkUnknown("c1"); });
    expect(link.command).toHaveBeenCalledWith("command.status", {
      requestId: "request-id", method: "conversation.send", conversationId: "c1",
    });
    expect(step?.kind).toBe("ran");
  });

  it.each(["declined", null] as const)("without an agreement (%s), a send leaves nothing to check up on later", async (consent) => {
    link.aiConsent = consent;
    render();
    await expect(workspace.sendMessage("session", "hi")).rejects.toThrow("AI data sharing");
    await expect(workspace.startSession("project", "hi")).rejects.toThrow("AI data sharing");
    expect(link.command.mock.calls.filter(([method]) => method !== "command.status")).toEqual([]);
    // Writing a commit message sends the changes to a model; a commit itself stays on the computer.
    const run = vi.fn(async () => "ran");
    await expect(workspace.durable("project.gitAction", { projectId: "project", action: "generate" }, run)).rejects.toThrow("AI data sharing");
    expect([...link.storage.values()].join()).not.toMatch(/conversation\.send|session\.start|gitAction/);
    expect(run).not.toHaveBeenCalled();
    await expect(workspace.durable("project.gitAction", { projectId: "project", action: "commit", message: "m" }, run)).resolves.toBe("ran");
  });

  it("sends nothing when the command ID cannot be saved, and retries persist again", async () => {
    render("c1");
    link.failSyncWrites = true;
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Deploy it")).rejects.toThrow(/was not sent/);
    });
    expect(link.command).not.toHaveBeenCalledWith("conversation.send", expect.anything(), expect.anything());
    // Still failing: the retry is refused too (no memory-only ID).
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Deploy it")).rejects.toThrow(/was not sent/);
    });
    expect(link.command).not.toHaveBeenCalledWith("conversation.send", expect.anything(), expect.anything());
    link.failSyncWrites = false;
    link.command.mockResolvedValue({});
    await act(async () => { await workspace.sendMessage("c1", "Deploy it").catch(() => undefined); });
    expect(link.command).toHaveBeenCalledWith("conversation.send", { conversationId: "c1", text: "Deploy it" }, "request-id");
  });

  it("an unknown outcome on one desktop does not hold back sends to another", async () => {
    render("c1");
    link.command.mockRejectedValueOnce(new Error("Outcome unknown: the desktop restarted."));
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(/^Outcome unknown/);
    });
    expect([...link.storage.keys()]).toContain("ante.commandIdentity.v2.desktop");
    link.pairing = { desktop: { fingerprint: "other-desktop", deviceId: "second" } };
    render("c1");
    link.command.mockResolvedValue({});
    link.command.mockClear();
    await act(async () => { await workspace.sendMessage("c1", "Hi").catch(() => undefined); });
    expect(link.command).toHaveBeenCalledWith("conversation.send", { conversationId: "c1", text: "Hi" }, "request-id");
  });

  it.each(["conversation.send", "session.start"])("requires a manual check after re-pairing a lost %s", async method => {
    const key = method === "session.start" ? "project:project" : "c1";
    const send = () => method === "session.start" ? workspace.startSession("project", "Hi") : workspace.sendMessage("c1", "Hi");
    render();
    link.command.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValue(new Error("requires Tailscale"));
    await act(async () => { await expect(send()).rejects.toThrow("Lost reply"); });
    link.pairing = { desktop: { fingerprint: "desktop", deviceId: "replacement" } };
    link.command.mockClear();
    render();
    await act(async () => {
      await expect(send()).rejects.toThrow(CHECK_BEFORE_SENDING);
      await workspace.reconcileNow();
      await expect(workspace.checkUnknown(key)).resolves.toMatchObject({ kind: "desktop" });
      await expect(send()).rejects.toThrow(CHECK_BEFORE_SENDING);
    });
    expect(link.command).not.toHaveBeenCalled();
  });

  it("holds an exact retry of an unbound v1 send until explicitly checked", async () => {
    const digest = inputDigest(JSON.stringify(["conversation.send", { conversationId: "c1", text: "Hi" }]));
    link.storage.set(LEGACY_PENDING_KEY, JSON.stringify({ [digest]: { id: "old", at: 1 } }));
    render();
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(CHECK_BEFORE_SENDING);
      await expect(workspace.checkUnknown("c1")).resolves.toMatchObject({ kind: "desktop" });
    });
    expect(link.command).not.toHaveBeenCalled();
  });

  it("checks held sends by original ID without offering Stop or querying unsupported cancels", async () => {
    link.supportedMethods = ["command.status", "session.start", "conversation.send"];
    link.storage.set("ante.commandIdentity.v2.desktop", JSON.stringify({
      v: 2, host: "desktop",
      pending: { d1: { id: "cancel", method: "session.cancel", targetId: "c1", at: 1 } },
      unknown: { sent: { requestId: "sent", method: "conversation.send", conversationId: "c1", at: 2, deviceId: "first" } },
    }));
    link.command.mockResolvedValue({ requestId: "sent", verdict: "ran", stage: "completed", evidence: { found: true, sessionId: "c1", stage: "completed" } });
    render();
    expect(workspace.stop).toBeUndefined();
    await act(async () => workspace.reconcileNow());
    expect(link.command).toHaveBeenCalledTimes(1);
    expect(link.command).toHaveBeenCalledWith("command.status", { requestId: "sent", method: "conversation.send", conversationId: "c1" });
    const stored = JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop")!);
    expect(stored.unknown).toEqual({});
    expect(stored.pending.d1.id).toBe("cancel");
    link.supportedMethods = undefined;
    render();
    expect(workspace.stop).toBeUndefined();
    await act(async () => workspace.reconcileNow());
    expect(link.command).toHaveBeenCalledTimes(1);
    link.desktopReport = true;
    render();
    expect(workspace.stop).toBeTypeOf("function");
    link.supportedMethods = [];
    render();
    expect(workspace.stop).toBeUndefined();
    link.supportedMethods = ["session.cancel"];
    render();
    expect(workspace.stop).toBeTypeOf("function");
  });

  it.each([true, false])("keeps a manual hold when status is unsupported (explicit list: %s)", async explicit => {
    if (explicit) link.supportedMethods = ["conversation.send"];
    render("c1");
    link.command.mockRejectedValueOnce(new Error("Outcome unknown: lost reply"));
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(/^Outcome unknown/);
    });
    link.command.mockRejectedValue(new Error("Unsupported phone method"));
    link.command.mockClear();
    await act(async () => {
      await expect(workspace.checkUnknown("c1")).resolves.toMatchObject({ kind: "desktop", message: expect.stringMatching(/conversation.*twice/) });
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(CHECK_BEFORE_SENDING);
    });
    expect(link.command).toHaveBeenCalledTimes(explicit ? 0 : 1);
    act(() => workspace.sendAnyway("c1"));
    expect(delivery.outcome).toMatchObject({ command: { released: true }, step: null, error: null });
    expect(JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop")!).unknown["request-id"].released).toBe(true);
    expect(link.command).toHaveBeenCalledTimes(explicit ? 0 : 1);
  });

  it("on connect, asks the desktop about each pending send and settles a definitive one", async () => {
    link.storage.set("ante.commandIdentity.v2.desktop", JSON.stringify({
      v: 2, host: "desktop", unknown: {},
      pending: { d1: { id: "old-ran", method: "conversation.send", targetId: "c1", at: 1, deviceId: "first" },
        d2: { id: "old-lost", method: "conversation.send", targetId: "c2", at: 1, deviceId: "first" } },
    }));
    link.command.mockImplementation(async (method: string, params: { requestId: string }) =>
      method === "command.status"
        ? { requestId: params.requestId, ledger: "dispatched", inFlight: false, evidence: null,
          verdict: params.requestId === "old-ran" ? "ran" : "noTrace" }
        : {});
    link.connected = true;
    render("c2");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(link.command).toHaveBeenCalledWith("command.status", { requestId: "old-ran", method: "conversation.send", conversationId: "c1" });
    const stored = JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop")!);
    expect(stored.pending).toEqual({});
    // Holds are stored by request ID (R4), on their target.
    expect(stored.unknown["old-lost"]).toMatchObject({ requestId: "old-lost", conversationId: "c2" });
    await act(async () => {
      await expect(workspace.sendMessage("c2", "Hi")).rejects.toThrow(/Check what happened/);
    });
  });

  it("when command.status is unavailable, leaves pending sends alone and reports them", async () => {
    const seeded = JSON.stringify({
      v: 2, host: "desktop", unknown: {},
      pending: { d1: { id: "old", method: "conversation.send", targetId: "c1", at: 1, deviceId: "first" } },
    });
    link.storage.set("ante.commandIdentity.v2.desktop", seeded);
    link.command.mockRejectedValue(new Error("This desktop does not support command.status"));
    link.connected = true;
    let seen: { count: number; unavailable: boolean } | undefined;
    function Count() {
      seen = useUnknownOutcome(null).unresolved;
      return null;
    }
    await act(async () => root.render(<WorkspaceProvider><Count /></WorkspaceProvider>));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(link.storage.get("ante.commandIdentity.v2.desktop")).toBe(seeded);
    expect(seen).toMatchObject({ count: 1, unavailable: true, checking: false });
  });

  it.each(["notRun", "ran"])("a manual %s answer for another ID cannot lift a hold", async verdict => {
    render("c1");
    link.command.mockRejectedValueOnce(new Error("Outcome unknown: lost reply"));
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(/^Outcome unknown/);
    });
    link.command.mockResolvedValueOnce({ requestId: "other", verdict, stage: "completed" });
    await act(async () => {
      await expect(workspace.checkUnknown("c1")).rejects.toThrow(/different request/);
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(CHECK_BEFORE_SENDING);
    });
  });

  it("a check that finds the command never started releases the next send", async () => {
    render("c1");
    link.command.mockRejectedValueOnce(new Error("Outcome unknown: the desktop lost track of this request."));
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(/^Outcome unknown/);
    });
    link.command.mockResolvedValueOnce({ requestId: "request-id", ledger: "accepted", inFlight: false, evidence: null, verdict: "notRun" });
    await act(async () => { await workspace.checkUnknown("c1"); });
    link.command.mockResolvedValue({});
    link.command.mockClear();
    await act(async () => { await workspace.sendMessage("c1", "Hi").catch(() => undefined); });
    expect(link.command).toHaveBeenCalledWith("conversation.send", { conversationId: "c1", text: "Hi" }, "request-id");
  });

  it("shows the first prompt without waiting for the catalog or first watch frame", async () => {
    const catalog = deferred<void>();
    link.refresh.mockReturnValue(catalog.promise);
    link.command.mockResolvedValue({ sessionId: "session" });
    render();
    let started: string | undefined;
    await act(async () => {
      void workspace.startSession("project", "Hello").then((id) => { started = id; });
      await Promise.resolve();
    });
    expect(started).toBe("session");

    await act(async () => { render("session"); });
    expect(conversation.turns).toHaveLength(1);
    expect(conversation.turns[0].items[0]).toMatchObject({ type: "user", text: "Hello" });
    expect(conversation.busy).toBe(true);
    // A local pending ID must never be sent as the watch's desktop history cursor.
    expect(link.openWatch).toHaveBeenCalledWith(expect.anything(), "conversation.watch", {
      conversationId: "session", tail: 3, incremental: true,
    });

    await frame([{ order: [], turns: [], busy: true }]);
    expect(conversation.turns[0].items[0]).toMatchObject({ type: "user", text: "Hello" });

    const confirmed: Turn = {
      id: "confirmed",
      items: [{ type: "user", id: "confirmed", text: "Hello" }],
    };
    await frame([{ order: [confirmed.id], turns: [confirmed], busy: false }]);
    expect(conversation.turns).toEqual([confirmed]);
    expect(conversation.busy).toBe(false);
  });

  // What the connection refuses before anything leaves the phone.
  const refusedHere = [
    ["sharing was just turned off", () => new AiConsentError()],
    ["no desktop is connected", () => new CommandIdentityError("Connect your desktop first", "notConnected")],
    ["the pairing changed", () => new CommandIdentityError("The pairing changed.", "pairingChanged")],
  ] as const;
  const identities = () => JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop")!);
  it.each(refusedHere.flatMap(([why, make]) => (["conversation.send", "session.start"] as const).map((method) => [method, why, make] as const)))(
    "a first %s refused on the phone (%s) leaves nothing to check", async (method, _why, make) => {
      link.nativeTranscript = true;
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      render("c1");
      const send = () => method === "session.start" ? workspace.startSession("project", "Hi") : workspace.sendMessage("c1", "Hi");
      const refusal = make();
      link.command.mockRejectedValueOnce(refusal);
      await act(async () => { await expect(send()).rejects.toBe(refusal); });
      expect(identities()).toMatchObject({ pending: {}, unknown: {} });
      expect(delivery.unresolved.count).toBe(0);
      await act(async () => workspace.reconcileNow());
      expect(link.command).toHaveBeenCalledTimes(1);
      expect(delivery.outcome).toBeNull();
      // Sent once it can go: a new command.
      link.command.mockResolvedValue({ sessionId: "c1" });
      await act(async () => { await send(); });
      expect(link.command.mock.calls.filter(([sent]) => sent === method).map(([, , id]) => id)).toEqual(["id-1", "id-2"]);
    },
  );
  it.each(refusedHere)("a retry refused on the phone (%s) keeps the first send's record, which can still become a hold", async (_why, make) => {
    link.nativeTranscript = true;
    link.supportedMethods = ["conversation.send"];
    render("c1");
    const refusal = make();
    link.command.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValueOnce(refusal);
    await act(async () => {
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow("Lost reply");
      await expect(workspace.sendMessage("c1", "Hi")).rejects.toBe(refusal);
    });
    expect(Object.values(identities().pending)).toEqual([expect.objectContaining({ id: "request-id", uncertain: true })]);
    // A lost reply is a record, not yet a hold. The next check counts it, and keeps it while the desktop works on it.
    expect(identities().unknown).toEqual({});
    link.supportedMethods = undefined;
    render("c1");
    link.command.mockResolvedValueOnce({ requestId: "request-id", ledger: "dispatched", inFlight: true, verdict: "inProgress", evidence: null });
    await act(async () => workspace.reconcileNow());
    expect(delivery.unresolved.count).toBe(1);
    expect(delivery.outcome).toBeNull();
    expect(Object.values(identities().pending)).toEqual([expect.objectContaining({ id: "request-id", uncertain: true })]);
    // The desktop can't tell what became of the first one: the next send still waits for a check.
    link.command.mockResolvedValueOnce({
      requestId: "request-id", ledger: "dispatched", inFlight: false, verdict: "noTrace", evidence: { found: false, sessionId: "c1" },
    });
    await act(async () => workspace.reconcileNow());
    expect(delivery.outcome).toMatchObject({ command: { requestId: "request-id", conversationId: "c1" } });
    expect(delivery.unresolved.count).toBe(1);
    link.command.mockClear();
    await act(async () => { await expect(workspace.sendMessage("c1", "Hi")).rejects.toThrow(CHECK_BEFORE_SENDING); });
    expect(link.command).not.toHaveBeenCalled();
    expect(identities()).toMatchObject({ pending: {}, unknown: { "request-id": { requestId: "request-id" } } });
  });
  // A hold stops the next send before the connection is asked, so it can only meet such a refusal when it was made
  // while that send was already on its way.
  it.each(refusedHere.flatMap(([why, make]) => (["first try", "retry"] as const).map((attempt) => [attempt, why, make] as const)))(
    "a %s refused on the phone (%s) leaves another command's hold on the same project", async (attempt, _why, make) => {
      link.nativeTranscript = true;
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      render("c1");
      const retried = attempt === "retry";
      if (retried) {
        link.command.mockRejectedValueOnce(new Error("Lost reply"));
        await act(async () => { await expect(workspace.startSession("project", "Second")).rejects.toThrow("Lost reply"); });
      }
      const [heldId, refusedId] = retried ? ["id-2", "id-1"] : ["id-1", "id-2"];
      const refusal = make();
      let failFirst!: (reason: unknown) => void;
      let failSecond!: (reason: unknown) => void;
      link.command
        .mockReturnValueOnce(new Promise((_, reject) => { failFirst = reject; }))
        .mockReturnValueOnce(new Promise((_, reject) => { failSecond = reject; }));
      let first!: Promise<void>;
      let second!: Promise<void>;
      await act(async () => {
        first = expect(workspace.startSession("project", "First")).rejects.toThrow(/^Outcome unknown/);
        second = expect(workspace.startSession("project", "Second")).rejects.toBe(refusal);
      });
      await act(async () => { failFirst(new Error("Outcome unknown: the desktop restarted.")); await first; });
      // A real hold, there before the refusal.
      const held = identities().unknown;
      expect(held).toMatchObject({ [heldId]: { requestId: heldId, method: "session.start", projectId: "project" } });
      expect(delivery.unresolved.count).toBe(2);
      await act(async () => { failSecond(refusal); await second; });
      expect(identities().unknown).toEqual(held);
      // Only a new ID goes. One that may have arrived before stays.
      expect(Object.values(identities().pending)).toEqual(retried ? [expect.objectContaining({ id: refusedId, uncertain: true })] : []);
      expect(delivery.unresolved.count).toBe(retried ? 2 : 1);
      link.command.mockClear();
      await act(async () => { await expect(workspace.startSession("project", "Third")).rejects.toThrow(CHECK_BEFORE_SENDING); });
      expect(link.command).not.toHaveBeenCalled();
    },
  );

  it("a refused retry cannot disprove the first send, unlike a first-attempt refusal", async () => {
    link.nativeTranscript = true;
    link.supportedMethods = ["conversation.send"];
    render("session");
    const refusal = new LinkError("Invalid input", "desktop", "invalid");
    link.command.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
    await act(async () => {
      await expect(workspace.sendMessage("session", "Hi")).rejects.toThrow("Lost reply");
      await expect(workspace.sendMessage("session", "Hi")).rejects.toThrow("original message may have arrived");
      await expect(workspace.sendMessage("session", "Other")).rejects.toBe(refusal);
    });
    expect(link.command).toHaveBeenCalledTimes(3);
  });

  it("checks the original send after a lost reply and retires a confirmed turn without replay", async () => {
    link.nativeTranscript = true;
    render("session");
    link.command.mockRejectedValueOnce(new Error("Invalid Host response")).mockResolvedValueOnce({
      requestId: "request-id", ledger: "completed", verdict: "ran", stage: "completed",
      evidence: { found: true, sessionId: "session" },
    });
    await act(async () => workspace.sendMessage("session", "Hello"));
    expect(link.command).toHaveBeenCalledTimes(2);
    expect(link.command).toHaveBeenLastCalledWith("command.status", {
      requestId: "request-id", method: "conversation.send", conversationId: "session",
    });
    expect(conversation.turns).toEqual([]);
    await act(async () => workspace.sendMessage("session", "Hello"));
    expect(conversation.turns).toHaveLength(1);
  });

  it.each([
    { requestId: "other" }, { ledger: "dispatched", verdict: "unknown", evidence: null },
    { ledger: "dispatched", verdict: "noTrace", evidence: { found: false, sessionId: "session" } },
    { verdict: "inProgress", inFlight: true, evidence: null },
    { evidence: { found: true, sessionId: "another" } },
  ])("does not treat unrelated or missing evidence as confirmation: %j", async (override) => {
    link.nativeTranscript = true;
    render("session");
    link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValueOnce({
      requestId: "request-id", ledger: "completed", verdict: "ran", stage: "completed",
      evidence: { found: true, sessionId: "session" }, ...override,
    });
    await act(async () => { await expect(workspace.sendMessage("session", "Retry")).rejects.toThrow("Lost reply"); });
    await act(async () => workspace.sendMessage("session", "Retry"));
    expect(conversation.turns).toEqual([]);
  });

  // Precheck 3, finding 2: found in the conversation, at any stage, it is on the desktop.
  it.each([{ stage: "running", verdict: "inProgress" }, { ledger: "expired" }, { stage: "received", verdict: "received" },
    { stage: null, verdict: "received", evidence: null }])(
    "takes evidence found in the conversation, at any stage, or the desktop's receipt as arrival: %j", async (override) => {
      link.nativeTranscript = true;
      render("session");
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValueOnce({
        requestId: "request-id", ledger: "completed", verdict: "ran", stage: "completed",
        evidence: { found: true, sessionId: "session" }, ...override,
      });
      await act(async () => workspace.sendMessage("session", "Retry"));
      expect(link.command).toHaveBeenCalledTimes(2);
    });

  it("a retry after reconnect clears the count without adding a second native echo", async () => {
    link.nativeTranscript = true;
    let count = 0;
    function Notice() {
      count = useUnknownOutcome("session").unresolved.count;
      return null;
    }
    act(() => root.render(<WorkspaceProvider><Probe id="session" /><Notice /></WorkspaceProvider>));
    link.command.mockRejectedValueOnce(new Error("Lost reply"));
    await act(async () => { await expect(workspace.sendMessage("session", "Retry")).rejects.toThrow("Lost reply"); });
    act(() => workspace.nativeTranscriptStatus("session", {
      busy: false, error: null, hasTurns: true, userCount: 2, lastUserId: "t2/u2", pendingId: null,
    }));
    link.command.mockResolvedValueOnce({ requestId: "request-id", verdict: "inProgress", stage: "running" });
    await act(async () => workspace.reconcileNow());
    expect(count).toBe(1);
    link.command.mockResolvedValue({});
    await act(async () => workspace.sendMessage("session", "Retry"));
    expect.soft(count).toBe(0);
    expect(conversation.turns).toEqual([]);
    // Identical input after settlement really is new work.
    await act(async () => workspace.sendMessage("session", "Retry"));
    expect(conversation.turns).toHaveLength(1);
  });

  it("leaves streaming to native and retires a send only after its native echo", async () => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue(undefined);
    render("session");
    expect(link.openWatch).not.toHaveBeenCalled();
    const status = { busy: false, error: null, hasTurns: true, userCount: 3, pendingId: null };
    act(() => workspace.nativeTranscriptStatus("session", status));
    await act(async () => { await workspace.sendMessage("session", "Next prompt"); });
    expect(link.command).toHaveBeenCalledTimes(1);
    expect(link.command).toHaveBeenCalledWith("conversation.send", expect.objectContaining({ text: "Next prompt" }), "request-id");
    expect(conversation.turns[0].items[0]).toMatchObject({ type: "user", text: "Next prompt" });
    act(() => workspace.nativeTranscriptStatus("session", { ...status, busy: true }));
    expect(conversation.turns).toHaveLength(1);
    expect(conversation.busy).toBe(true);
    act(() => workspace.nativeTranscriptStatus("session", { ...status, userCount: 4 }));
    expect(conversation.turns).toEqual([]); // Confirmed turns remain native.
  });

  it("keeps a new native session busy during its temporary routing error", async () => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue({ sessionId: "session" });
    render();
    await act(async () => { await workspace.startSession("project", "Hello"); });
    render("session");
    act(() => workspace.nativeTranscriptStatus("session", {
      ready: false, busy: false, error: "This workspace item is no longer available",
      hasTurns: true, userCount: 0, pendingId: conversation.turns[0].id,
    }));
    expect(conversation.busy).toBe(true);
    expect(conversation.error).toBeNull();
    expect(conversation.turns[0].items[0]).toMatchObject({ text: "Hello" });
  });

  it("does not create a pending conversation when starting fails", async () => {
    link.command.mockRejectedValue(new Error("Desktop could not start this session"));
    link.refresh.mockResolvedValue(undefined);
    render();
    await act(async () => {
      await expect(workspace.startSession("project", "Hello")).rejects.toThrow("could not start");
    });
    expect(link.refresh).not.toHaveBeenCalled();
    render("session");
    expect(conversation.turns).toEqual([]);
  });

  it("retries a new session's temporary routing error without showing the label", async () => {
    vi.useFakeTimers();
    const unavailable = "This workspace item is no longer available";
    link.refresh.mockResolvedValue(undefined);
    link.command.mockImplementation(async (method: string) => {
      if (method === "session.start") return { sessionId: "session" };
      throw new Error(unavailable);
    });
    link.openWatch.mockRejectedValueOnce(new Error(unavailable));
    render();
    await act(async () => { await workspace.startSession("project", "Hello"); });
    await act(async () => { render("session"); });
    expect(link.command).toHaveBeenCalledWith("conversation.read", { conversationId: "session" });
    expect(conversation.error).toBeNull();
    expect(conversation.turns[0].items[0]).toMatchObject({ type: "user", text: "Hello" });

    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(link.openWatch).toHaveBeenCalledTimes(2);
    await frame([{ error: unavailable }]);
    expect(conversation.error).toBeNull();

    // A real failure is still reported if the desktop never makes the session available.
    vi.setSystemTime(Date.now() + 5_001);
    await frame([{ error: unavailable }]);
    expect(conversation.error).toBe(unavailable);
  });

  it("reports unavailability immediately for an existing conversation", async () => {
    await act(async () => { render("existing"); });
    await frame([{ error: "This workspace item is no longer available" }]);
    expect(conversation.error).toBe("This workspace item is no longer available");
  });

  it("reports other startup errors immediately", async () => {
    link.command.mockResolvedValue({ sessionId: "session" });
    link.refresh.mockResolvedValue(undefined);
    render();
    await act(async () => { await workspace.startSession("project", "Hello"); });
    await act(async () => { render("session"); });
    await frame([{ error: "Update Ante Desktop on both devices" }]);
    expect(conversation.error).toBe("Update Ante Desktop on both devices");
  });

  it("shows a conversation's cached turns at once and keeps the latest for next time", async () => {
    const cached: Turn = { id: "old", items: [{ type: "user", id: "old", text: "Before" }] };
    link.storage.set("ante.mobile.desktop.turns.existing", JSON.stringify([cached]));
    await act(async () => { render("existing"); });
    expect(conversation.turns).toEqual([cached]);
    // Possibly long out of date, so the watch opens on the latest turns.
    expect(link.openWatch).toHaveBeenCalledWith(expect.anything(), "conversation.watch", {
      conversationId: "existing", tail: 3, incremental: true,
    });

    const latest: Turn = { id: "new", items: [{ type: "user", id: "new", text: "After" }] };
    await frame([{ order: [latest.id], turns: [latest], busy: false }]);
    expect(conversation.turns).toEqual([latest]);
    await act(async () => { render(null); });
    expect(JSON.parse(link.storage.get("ante.mobile.desktop.turns.existing")!)).toEqual([latest]);
    expect(JSON.parse(link.storage.get("ante.mobile.desktop.turns")!)).toEqual(["existing"]);
  });

  const question = (requestId: number) => ({
    requestId,
    questions: [{ id: "q", prompt: "Which?", multiSelect: false, allowCustom: false, options: [{ id: "a", label: "A" }] }],
  });
  const reply = { kind: "answered" as const, answers: { q: ["a"] } };

  // Finding 13: a read begun before newer frames put its older question and turns back.
  it("keeps what newer frames brought over a read begun before them", async () => {
    const reading = deferred<object>();
    link.command.mockImplementation((method: string) => method === "conversation.read" ? reading.promise : Promise.resolve({}));
    await act(async () => { render("existing"); });
    let sent!: Promise<void>;
    act(() => { sent = workspace.sendMessage("existing", "Go"); });
    await act(async () => { await Promise.resolve(); });
    expect(link.command.mock.calls.map(([method]) => method)).toContain("conversation.read");
    const newer: Turn = { id: "t2", items: [{ type: "user", id: "u2", text: "Go" }] };
    await frame([{ order: [newer.id], turns: [newer], busy: true, question: question(2) }]);
    await act(async () => {
      reading.resolve({ messages: [], turns: [], busy: false, question: question(1) });
      await sent;
    });
    expect(conversation.question).toMatchObject({ requestId: 2 });
    expect(conversation.busy).toBe(true);
    expect(conversation.turns.map((turn) => turn.id)).toEqual(["t2"]);
  });

  // Precheck 3, finding 8: a frame with only an error, or a newer read that failed, threw away a good read.
  it("keeps a read's question over a later frame that brought only an error", async () => {
    const reading = deferred<object>();
    link.command.mockImplementation((method: string) => method === "conversation.read" ? reading.promise : Promise.resolve({}));
    await act(async () => { render("existing"); });
    let sent!: Promise<void>;
    act(() => { sent = workspace.sendMessage("existing", "Go"); });
    await act(async () => { await Promise.resolve(); });
    await frame([{ error: "The desktop is busy" }]);
    await act(async () => {
      reading.resolve({ messages: [], turns: [], busy: true, question: question(1) });
      await sent;
    });
    expect(conversation.question).toMatchObject({ requestId: 1 });
    expect(conversation.busy).toBe(true);
    // The frame's error is newer than the read: it stays.
    expect(conversation.error).toBe("The desktop is busy");
  });

  it("keeps a read's question when a newer read fails", async () => {
    const reading = deferred<object>();
    let reads = 0;
    link.command.mockImplementation((method: string) => method !== "conversation.read"
      ? Promise.resolve({})
      : ++reads === 1 ? reading.promise : Promise.reject(new Error("Lost reply")));
    await act(async () => { render("existing"); });
    let first!: Promise<void>;
    act(() => { first = workspace.sendMessage("existing", "Go"); });
    await act(async () => { await workspace.sendMessage("existing", "Again"); });
    await act(async () => {
      reading.resolve({ messages: [], turns: [], busy: true, question: question(1) });
      await first;
    });
    expect(conversation.question).toMatchObject({ requestId: 1 });
    expect(conversation.error).toBe("Lost reply");
  });

  it("keeps newer native status over a check's read begun before it", async () => {
    link.nativeTranscript = true;
    const reading = deferred<object>();
    link.command.mockImplementation((method: string, params: { requestId?: string }) => {
      if (method === "conversation.send") return Promise.reject(new Error("Outcome unknown: lost reply"));
      if (method === "command.status") return Promise.resolve({ requestId: params.requestId, ledger: "completed", inFlight: false, stage: "completed",
        evidence: { found: true, sessionId: "session", stage: "completed" }, verdict: "ran" });
      return method === "conversation.read" ? reading.promise : Promise.resolve({});
    });
    render("session");
    act(() => workspace.nativeTranscriptStatus("session", { busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null, question: question(1) }));
    await act(async () => { await workspace.sendMessage("session", "Go").catch(() => undefined); });
    await act(async () => { await workspace.checkUnknown("session"); });
    act(() => workspace.nativeTranscriptStatus("session", { busy: false, error: null, hasTurns: true, userCount: 2, pendingId: null, question: null }));
    await act(async () => { reading.resolve({ messages: [], turns: [], busy: true, question: question(1) }); });
    expect(conversation.question).toBeNull();
    expect(conversation.busy).toBe(false);
  });

  it.each([false, true])("shows a reused ID after a clear (batched: %s)", async (batched) => {
    link.command.mockResolvedValue({ sessionId: "existing" });
    await act(async () => { render("existing"); });
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    expect(conversation.question).toMatchObject(question(1));

    await act(async () => { await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
    expect(link.command).toHaveBeenCalledWith("session.answerQuestion", {
      conversationId: "existing", requestId: 1, reply,
    }, "request-id");
    expect(conversation.question).toBeNull();
    // Sent before the desktop took the answer.
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    expect(conversation.question).toBeNull();

    const clear = { order: [], turns: [], busy: true, question: null };
    const replacement = { order: [], turns: [], busy: true, question: question(1) };
    if (batched) await frame([clear, replacement]);
    else {
      await frame([clear]);
      await frame([replacement]);
    }
    expect(conversation.question).toMatchObject(question(1));
  });

  it("does not hide a reused ID when the desktop's clear lands before the answer's reply", async () => {
    const answered = deferred<unknown>();
    link.command.mockReturnValue(answered.promise);
    await act(async () => { render("existing"); });
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    let done: Promise<void> | undefined;
    act(() => { done = workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
    await frame([{ order: [], turns: [], busy: true, question: null }]);
    await act(async () => {
      answered.resolve({ sessionId: "existing" });
      await done;
    });
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    expect(conversation.question).toMatchObject(question(1));
  });

  it("does not hide a question reusing the ID that appears before the answer's reply", async () => {
    const answered = deferred<unknown>();
    link.command.mockReturnValue(answered.promise);
    await act(async () => { render("existing"); });
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    let done: Promise<void> | undefined;
    act(() => { done = workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
    await frame([
      { order: [], turns: [], busy: true, question: null },
      { order: [], turns: [], busy: true, question: question(1) },
    ]);
    await act(async () => {
      answered.resolve({ sessionId: "existing" });
      await done;
    });
    expect(conversation.question).toMatchObject(question(1));
  });

  it("keeps a question that failed to send", async () => {
    link.command.mockRejectedValue(new Error("This question was already answered"));
    await act(async () => { render("existing"); });
    await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
    await act(async () => {
      await expect(workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId)).rejects.toThrow("already answered");
    });
    expect(conversation.question).toMatchObject(question(1));
  });

  it("a dropped link keeps the ID, and a later desktop refusal of the retry does not drop it (N1, RC2-F1b)", async () => {
    const pending = () =>
      [...link.storage.entries()]
        .filter(([key]) => key.startsWith("ante.commandIdentity.v2."))
        .reduce((n, [, value]) => n + Object.keys(JSON.parse(value).pending ?? {}).length, 0);
    link.command.mockRejectedValueOnce(new LinkError("connection lost: timed out", "link", null));
    render();
    await expect(workspace.keepQuestionOpen("existing", 1)).rejects.toThrow("connection lost");
    expect(pending()).toBe(1);
    link.command.mockRejectedValueOnce(new LinkError("Desktop is busy; try again", "desktop", "unavailable"));
    await expect(workspace.keepQuestionOpen("existing", 1)).rejects.toThrow("busy");
    expect(pending()).toBe(1);
    // A first attempt refused with a desktop code settles at once.
    link.command.mockRejectedValueOnce(new LinkError("Enter a title under 200 characters", "desktop", "invalid"));
    await expect(workspace.renameSession({ id: "existing" } as never, "x")).rejects.toThrow("title");
    expect(pending()).toBe(1);
  });

  // Precheck 3, finding 9: only a message is settled by a reply that comes late; a Stop tapped again keeps its ID.
  it("sends each Stop as a new command, also when the reply to the last one came late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    link.nativeTranscript = true;
    // A desktop that serves Stop.
    link.desktopReport = true;
    let serial = 0;
    link.commandId = () => `id-${++serial}`;
    const cancelled = deferred<unknown>();
    link.command.mockReturnValueOnce(cancelled.promise).mockResolvedValue({});
    render("session");
    let first!: Promise<void>;
    act(() => { first = workspace.stop!("session").catch(() => undefined); });
    await act(async () => { vi.advanceTimersByTime(60_000); await first; });
    await act(async () => { cancelled.resolve({}); await Promise.resolve(); });
    await act(async () => { await workspace.stop!("session"); });
    expect(link.command.mock.calls.filter(([method]) => method === "session.cancel").map(([, , id]) => id)).toEqual(["id-1", "id-2"]);
  });

  // The desktop answers an ID it knows with what it answered before: a Stop of a new turn would only seem to work.
  it.each(["a message sent here", "a turn that ended and another that began", "an Ante's next turn"])("gives a Stop a new ID after an unanswered one and %s", async (how) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    link.nativeTranscript = true;
    link.desktopReport = true;
    let serial = 0;
    link.commandId = () => `id-${++serial}`;
    const at = (busy: boolean) => [{ id: "session", projectId: "project", title: "Session", busy }];
    const ante = how === "an Ante's next turn";
    const id = ante ? anteConversationId("ante") : "session";
    const show = (busy: boolean) => {
      if (ante) link.antes = [{ id: "ante", name: "Ante", status: busy ? "working" : "idle" }];
      else link.sessions = at(busy);
      render(id);
    };
    link.command.mockReturnValueOnce(deferred<unknown>().promise).mockResolvedValue({});
    show(true);
    let first!: Promise<void>;
    act(() => { first = workspace.stop!(id).catch(() => undefined); });
    await act(async () => { vi.advanceTimersByTime(60_000); await first; });
    if (how === "a message sent here") await act(async () => { await workspace.sendMessage("session", "Go on"); });
    else for (const busy of [false, true]) show(busy);
    await act(async () => { await workspace.stop!(id); });
    const ids = link.command.mock.calls.filter(([method]) => method === "session.cancel").map(([, , id]) => id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
  });

  // Precheck 4, finding 6: an older session's summary stayed as it was first opened.
  it("takes a later page's word on an older session the workspace doesn't list, but not an earlier page's", async () => {
    const older = (model: string) => ({ id: "old", projectId: "project", title: "Old", harness: "claude", model }) as never;
    const page = (model: string) => ({ sessions: [older(model)], hasMore: false });
    const slow = deferred<unknown>();
    render("existing");
    const shown = () => workspace.sessions.find((session) => session.id === "old")?.model;
    link.command.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page("b"));
    let first!: Promise<unknown>;
    act(() => { first = workspace.listSessions("project", "", 0); });
    act(() => workspace.rememberSession(older("a")));
    expect(shown()).toBe("a");
    await act(async () => { await workspace.listSessions("project", "", 0); });
    expect(shown()).toBe("b");
    await act(async () => { slow.resolve(page("stale")); await first; });
    expect(shown()).toBe("b");
  });

  it("reports a failed keep-open request so the card can retry", async () => {
    link.command.mockRejectedValueOnce(new Error("Connection lost"));
    render();
    await expect(workspace.keepQuestionOpen("existing", 1)).rejects.toThrow("Connection lost");
    link.command.mockResolvedValueOnce(undefined);
    await workspace.keepQuestionOpen("existing", 1);
    expect(link.command).toHaveBeenLastCalledWith("session.keepQuestionOpen", {
      conversationId: "existing", requestId: 1,
    }, "request-id");
  });

  it.each([
    [undefined, false], [undefined, true], [3, false], [3, true],
  ] as const)("preserves native display on baseline adoption (%s, answered: %s)", async (initialGeneration, answered) => {
    link.nativeTranscript = true;
    link.command.mockResolvedValue(undefined);
    render("session");
    const status = { busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null, question: question(7) };
    act(() => workspace.nativeTranscriptStatus("session", { ...status, questionGeneration: initialGeneration }));
    const displayId = conversation.question!.displayId;
    if (answered) {
      await act(async () => { await workspace.answerQuestion("session", 7, reply, displayId); });
      expect(conversation.question).toBeNull();
    }
    act(() => workspace.nativeTranscriptStatus("session", { ...status, questionGeneration: 1 }));
    if (answered) expect(conversation.question).toBeNull();
    else expect(conversation.question).toEqual({ ...question(7), displayId });
    // The adopted baseline still detects the next real replacement.
    act(() => workspace.nativeTranscriptStatus("session", { ...status, questionGeneration: 3 }));
    expect(conversation.question).toMatchObject(question(7));
    expect(conversation.question!.displayId).not.toBe(displayId);
  });

  it("uses native generations for display identity and protects replacements from old answers", async () => {
    link.nativeTranscript = true;
    const answer = deferred<unknown>();
    link.command.mockReturnValue(answer.promise);
    render("session");
    const status = { busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null };
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: question(2), questionGeneration: 1 }));
    const first = conversation.question!.displayId;
    let done!: Promise<void>;
    act(() => { done = workspace.answerQuestion("session", 2, reply, first); });
    act(() => workspace.nativeTranscriptStatus("session", {
      ...status, question: { ...question(2), autoResolveAt: 1234 }, questionGeneration: 1,
    }));
    expect(conversation.question!.displayId).toBe(first);
    // The clear was folded into this snapshot on native, before JS received it.
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: question(2), questionGeneration: 3 }));
    const replacement = conversation.question!.displayId;
    expect(replacement).not.toBe(first);
    await act(async () => { answer.resolve(undefined); await done; });
    expect(conversation.question).toEqual({ ...question(2), displayId: replacement });

    link.command.mockResolvedValue(undefined);
    await act(async () => { await workspace.answerQuestion("session", 2, reply, replacement); });
    expect(conversation.question).toBeNull();
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: question(2), questionGeneration: 3 }));
    expect(conversation.question).toBeNull();
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: question(2), questionGeneration: 5 }));
    expect(conversation.question).toMatchObject(question(2));
    expect(conversation.question!.displayId).not.toBe(replacement);
  });

  it("shows a native transcript's question, and clears it when the status has none", async () => {
    link.nativeTranscript = true;
    render("session");
    const status = { busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null };
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: question(2) }));
    expect(conversation.question).toMatchObject(question(2));
    act(() => workspace.nativeTranscriptStatus("session", { ...status, question: null }));
    expect(conversation.question).toBeNull();
  });
  const usage = { token: "paused", resetsAt: 123456, resumeAtReset: false, canResume: true,
    canAutoResume: true, resetLabel: "Limit has reset", limitation: "Keep desktop running" };
  it("synchronizes usage preferences and resume state from JavaScript watch frames", async () => {
    link.command.mockResolvedValue({ sessionId: "existing" });
    await act(async () => { render("existing"); });
    await frame([{ order: [], turns: [], usageLimit: usage }]);
    expect(conversation.usageLimit).toEqual(usage);
    await act(async () => { await workspace.recoverUsage("existing", usage, true); });
    expect(link.command).toHaveBeenCalledWith("session.resumeUsageAtReset", { conversationId: "existing", token: usage.token, enabled: true }, "request-id");
    await frame([{ usageLimit: { ...usage, resumeAtReset: true } }]);
    expect(conversation.usageLimit?.resumeAtReset).toBe(true);
    await act(async () => { await workspace.recoverUsage("existing", usage, false); });
    expect(link.command).toHaveBeenCalledWith("session.resumeUsageAtReset", { conversationId: "existing", token: usage.token, enabled: false }, "request-id");
    await frame([{ usageLimit: null }]);
    expect(conversation.usageLimit).toBeNull();
  });
  it("passes native transcript usage state, suppresses duplicate actions, and retries a failed continuation", async () => {
    link.nativeTranscript = true;
    render("session");
    const status = { busy: false, error: null, hasTurns: true, userCount: 1, pendingId: null };
    act(() => workspace.nativeTranscriptStatus("session", { ...status, usageLimit: usage }));
    expect(conversation.usageLimit).toEqual(usage);
    const pending = deferred<object>();
    link.command.mockReturnValueOnce(pending.promise);
    let first!: Promise<void>;
    act(() => { first = workspace.recoverUsage("session", usage); });
    await workspace.recoverUsage("session", usage);
    expect(link.command).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({}); await first; });
    link.command.mockRejectedValueOnce(new Error("Desktop busy"));
    await act(async () => { await expect(workspace.recoverUsage("session", usage)).rejects.toThrow("Desktop busy"); });
    link.command.mockResolvedValueOnce({});
    await act(async () => { await workspace.recoverUsage("session", usage); });
    expect(link.command).toHaveBeenLastCalledWith("session.resumeUsage", { conversationId: "session", token: usage.token }, "request-id");
    act(() => workspace.nativeTranscriptStatus("session", { ...status, usageLimit: null }));
    expect(conversation.usageLimit).toBeNull();
  });

  describe("a model or permissions change made on the phone", () => {
    const pick = { harness: "codex" as const, model: "codex:b", modelSettings: {} };
    const methods = () => link.command.mock.calls.map(([method]) => method as string);
    let ids = 0;
    const change = (conversationId: string) =>
      queueChange("desktop", conversationId, "model", (id) => workspace.configureSession(conversationId, pick, id), {
        delayMs: 400, newId: () => `change-${++ids}`, onRefused: vi.fn(), onFailed: vi.fn(),
      });
    const pendingRecords = () => Object.keys(JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop") ?? "{}").pending ?? {}).length;
    /** A desktop that sets absolute values and answers a known command ID again without applying it. */
    const fakeDesktop = (plan: Record<number, "lost" | "unknown">) => {
      const host = { access: "auto", done: new Set<string>(), unknown: new Set<string>(), configured: 0, sends: [] as { access: string; params: Record<string, unknown>; id: string }[] };
      link.command.mockImplementation(async (method: string, params: Record<string, unknown>, id: string) => {
        if (method === "session.configure") {
          if (host.unknown.has(id)) throw new Error("Outcome unknown: the desktop restarted");
          if (host.done.has(id)) return { sessionId: params.conversationId };
          const fate = plan[++host.configured];
          if (fate === "unknown") {
            host.unknown.add(id);
            throw new Error("Outcome unknown: the desktop restarted");
          }
          if (params.runtimeMode) host.access = params.runtimeMode as string;
          host.done.add(id);
          if (fate === "lost") throw new LinkError("timed out", "link", null);
          return { sessionId: params.conversationId };
        }
        if (method === "conversation.send") host.sends.push({ access: host.access, params, id });
        return {};
      });
      return host;
    };

    it("goes to the desktop before a message, which waits for it", async () => {
      vi.useFakeTimers({ toFake: [...FAKED] });
      link.nativeTranscript = true;
      const configured = deferred<unknown>();
      link.command.mockImplementation((method: string) =>
        method === "session.configure" ? configured.promise : Promise.resolve({}));
      render("session");
      change("session");
      let sent: Promise<void> | undefined;
      act(() => { sent = workspace.sendMessage("session", "Use model B"); });
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(methods()).toEqual(["session.configure"]);
      await act(async () => {
        configured.resolve({});
        await sent;
      });
      expect(methods()).toEqual(["session.configure", "conversation.send"]);
    });

    it.each([
      ["refused", new LinkError("This session is busy", "desktop", "failed"), "The model change was refused, so nothing was sent."],
      ["not confirmed", new LinkError("timed out", "link", null), "The model change was not confirmed, so nothing was sent."],
    ])("sends no message, answer or resume when the change is %s", async (_, failure, words) => {
      link.command.mockImplementation((method: string) =>
        method === "session.configure" ? Promise.reject(failure) : Promise.resolve({}));
      render("session");
      ask("session");
      for (const attempt of [
        () => workspace.sendMessage("session", "Use model B"),
        () => workspace.answerQuestion("session", 1, { kind: "answered", answers: { q: ["a"] } }, conversation.question!.displayId),
        () => workspace.recoverUsage("session", { token: "t" } as never),
      ]) {
        change("session");
        await act(async () => { await expect(attempt()).rejects.toThrow(words); });
      }
      expect(methods()).toContain("session.configure");
      expect(methods()).not.toContain("conversation.send");
      expect(methods()).not.toContain("session.answerQuestion");
      expect(methods()).not.toContain("session.resumeUsage");
    });

    // Finding 1: the third pick reused the first one's ID, so the desktop only answered it again.
    it("runs a message with the mode picked last, after an earlier equal pick's answer was lost", async () => {
      link.nativeTranscript = true;
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      const host = fakeDesktop({ 1: "lost" });
      render("session", "session");
      for (const mode of ["supervised", "auto", "supervised"] as const) {
        act(() => choice!.pickAccess(mode));
        await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
      }
      expect(choice!.access).toBe("supervised");
      await act(async () => workspace.sendMessage("session", "Go", [], { shownMode: choice!.access }));
      expect(host.sends).toHaveLength(1);
      expect(host.sends[0]).toMatchObject({ access: "supervised", params: { shownMode: "supervised" } });
      // No configure record is left to hold anything back.
      expect(pendingRecords()).toBe(0);
    });

    it("sends a message again only if the desktop was not found to have it while it waited", async () => {
      link.nativeTranscript = true;
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      render("session", "session");
      const ran = (requestId: string) => ({ requestId, ledger: "done", inFlight: false, evidence: { found: true, stage: "completed" }, verdict: "ran" });
      link.command.mockRejectedValueOnce(new LinkError("timed out", "link", null)).mockRejectedValueOnce(new Error("offline"));
      let id = "";
      await act(async () => {
        await expect(workspace.sendMessage("session", "Once", [], { onId: (sent) => (id = sent) })).rejects.toThrow("timed out");
      });
      const change = deferred<object>();
      link.command.mockImplementation((method: string, params: { requestId?: string }) =>
        method === "session.configure" ? change.promise : Promise.resolve(method === "command.status" ? ran(params.requestId!) : {}));
      act(() => choice!.pickAccess("supervised"));
      let again!: Promise<void>;
      act(() => { again = workspace.sendMessage("session", "Once", [], { earlierId: id }); });
      link.connected = true;
      await act(async () => { render("session", "session"); });
      await act(async () => { await workspace.reconcileNow?.(); });
      // Under its first ID only, which the desktop is now known to have: nothing more goes.
      await act(async () => {
        change.resolve({});
        await expect(again).rejects.toMatchObject({ name: "CommandIdentityError", reason: "notExact" });
      });
      expect(link.command.mock.calls.filter(([method]) => method === "conversation.send")).toHaveLength(1);
    });

    // Finding 8: an ID the desktop could not tell about came back with every send.
    it("sends a change whose outcome the desktop can't tell again under a new ID, and then the message", async () => {
      link.nativeTranscript = true;
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      const host = fakeDesktop({ 1: "unknown" });
      render("session", "session");
      act(() => choice!.pickAccess("supervised"));
      await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
      await act(async () => workspace.sendMessage("session", "Go", [], { shownMode: choice!.access }));
      expect(host.sends[0]).toMatchObject({ access: "supervised" });
      const configureIds = link.command.mock.calls.filter(([method]) => method === "session.configure").map(([, , id]) => id);
      expect(new Set(configureIds).size).toBe(2);
      expect(pendingRecords()).toBe(0);
    });
  });

  describe("the access mode shown when Send was tapped", () => {
    it("goes with the message, never above auto, and is not part of its identity", async () => {
      link.nativeTranscript = true;
      render("session");
      link.command.mockRejectedValueOnce(new LinkError("timed out", "link", null)).mockResolvedValueOnce({
        requestId: "x", ledger: "dispatched", inFlight: true, evidence: null, verdict: "inProgress",
      });
      await act(async () => {
        await expect(workspace.sendMessage("session", "Hi", [], { shownMode: "full-access" })).rejects.toThrow("timed out");
      });
      link.command.mockResolvedValueOnce({});
      await act(async () => workspace.sendMessage("session", "Hi", [], { shownMode: "supervised" }));
      const sends = link.command.mock.calls.filter(([method]) => method === "conversation.send");
      expect(sends.map(([, params]) => (params as { shownMode?: string }).shownMode)).toEqual(["auto", "supervised"]);
      // The same message under the same ID, whatever the mode.
      expect(sends[0]![2]).toBe(sends[1]![2]);
    });

    it("is left out for a host that does not say it reads it", async () => {
      link.features = [];
      link.command.mockResolvedValue({});
      render("session");
      await act(async () => workspace.sendMessage("session", "Hi", [], { shownMode: "supervised" }));
      expect(link.command.mock.calls.find(([method]) => method === "conversation.send")![1]).not.toHaveProperty("shownMode");
    });

    it("is not sent with an answer or a resume", async () => {
      link.command.mockResolvedValue({});
      render("session");
      ask("session");
      await act(async () => {
        await workspace.answerQuestion("session", 1, { kind: "answered", answers: { q: ["a"] } }, conversation.question!.displayId);
        await workspace.recoverUsage("session", { token: "t" } as never);
      });
      for (const [, params] of link.command.mock.calls) expect(params).not.toHaveProperty("shownMode");
    });
  });

  // Finding 14: a first try the desktop could not take did not run.
  it("tells a first send the desktop was too busy for as not sent, but a busy retry as maybe arrived", async () => {
    link.nativeTranscript = true;
    link.supportedMethods = ["conversation.send"];
    render("session");
    const busy = () => new LinkError("Desktop is busy; try again", "desktop", "unavailable");
    link.command.mockRejectedValueOnce(busy());
    let failure: unknown;
    await act(async () => { failure = await workspace.sendMessage("session", "First").catch((reason: unknown) => reason); });
    expect(wasRefused(failure)).toBe(true);
    expect(delivery.unresolved.count).toBe(0);
    link.command.mockRejectedValueOnce(new LinkError("timed out", "link", null)).mockRejectedValueOnce(busy());
    await act(async () => {
      await expect(workspace.sendMessage("session", "Second")).rejects.toThrow("timed out");
      failure = await workspace.sendMessage("session", "Second").catch((reason: unknown) => reason);
    });
    expect(wasRefused(failure)).toBe(false);
  });

  // Finding 6: a message the desktop ran stayed in the draft, and sent again it was a new command.
  it("drops a kept message once reconnecting shows the desktop ran it", async () => {
    link.storage.set("ante.commandIdentity.v2.desktop", JSON.stringify({
      v: 2, host: "desktop", unknown: {},
      pending: { d1: { id: "sent-1", method: "conversation.send", targetId: "c1", at: 1, deviceId: "first" } },
    }));
    link.storage.set(draftKey("desktop", "c1"), JSON.stringify({
      text: "Later",
      kept: [
        { text: "Yes", files: 0, id: "sent-1", outcome: "unconfirmed" },
        { text: "Other", files: 0, id: "sent-2", outcome: "unconfirmed" },
      ],
    }));
    link.command.mockImplementation(async (method: string, params: { requestId: string }) =>
      method === "command.status"
        ? { requestId: params.requestId, ledger: "completed", inFlight: false, stage: "completed",
          evidence: { found: true, sessionId: "c1" }, verdict: "ran" }
        : {});
    link.connected = true;
    render("c1");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const draft = JSON.parse(link.storage.get(draftKey("desktop", "c1"))!);
    expect(draft.text).toBe("Later");
    expect(draft.kept.map((message: { text: string }) => message.text)).toEqual(["Other"]);
  });

  describe("an answer to a question that is replaced", () => {
    const question = (requestId: number, prompt = "Which?") => ({
      requestId,
      questions: [{ id: "q", prompt, multiSelect: false, allowCustom: false, options: [{ id: "a", label: "A" }] }],
    });
    const reply = { kind: "answered" as const, answers: { q: ["a"] } };

    // Finding 7: the same request and option IDs with other words kept the earlier showing.
    it("is a new showing when the question's words change under the same ID", async () => {
      link.command.mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      const first = conversation.question!.displayId;
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Which one, really?") }]);
      expect(conversation.question!.displayId).not.toBe(first);
    });

    // Final review 12, F4: the desktop compares only an ID that starts again with an agent.
    it("tells a desktop that compares it which question an answer is for", async () => {
      link.features = ["askedQuestion"];
      link.command.mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await workspace.keepQuestionOpen("existing", 1);
        await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId);
      });
      const asked = JSON.stringify([null, [["q", null, "Which?", false, false, [["a", "A", null]]]]]);
      expect(link.command).toHaveBeenCalledWith("session.keepQuestionOpen", { conversationId: "existing", requestId: 1, asked }, expect.anything());
      expect(link.command).toHaveBeenCalledWith("session.answerQuestion", { conversationId: "existing", requestId: 1, reply, asked }, expect.anything());
    });

    // Finding 10: a form's late callback answered the question that replaced it.
    it("is refused for a showing that is no longer the one shown", async () => {
      link.command.mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      const first = conversation.question!.displayId;
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Delete everything?") }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, reply, first)).rejects.toMatchObject({ reason: "questionChanged" });
      });
      expect(link.command.mock.calls.map(([method]) => method)).not.toContain("session.answerQuestion");
    });

    // Finding 10: a lost answer's ID was used again for another question under the same IDs.
    it("answers another question under the same IDs under a new command ID", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId)).rejects.toThrow("Lost reply");
      });
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Delete everything?") }]);
      await act(async () => { await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.answerQuestion").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-2"]);
      // The desktop still gets the request as before.
      expect(link.command).toHaveBeenLastCalledWith("session.answerQuestion", { conversationId: "existing", requestId: 1, reply }, "id-2");
    });

    // Precheck 3, finding 5: after a clear, the same question again took the lost answer's ID.
    it("answers the same question asked again after a clear under a new command ID", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId)).rejects.toThrow("Lost reply");
      });
      await frame([{ order: [], turns: [], busy: true, question: null }]);
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => { await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.answerQuestion").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-2"]);
      expect(JSON.parse(link.storage.get("ante.commandIdentity.v2.desktop")!).pending).toEqual({});
    });

    it("answers the same question asked again after a clear seen after a relaunch under a new command ID", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId)).rejects.toThrow("Lost reply");
      });
      // Closed and opened again: only the ledger is left.
      act(() => root.unmount());
      root = createRoot(document.createElement("div"));
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: null }]);
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => { await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.answerQuestion").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-2"]);
    });

    // Precheck 4, finding 1: another question first seen after a relaunch took the lost answer's ID.
    it("answers another question under the same IDs, first seen after a relaunch, under a new command ID", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, { kind: "skipped" }, conversation.question!.displayId)).rejects.toThrow("Lost reply");
      });
      act(() => root.unmount());
      root = createRoot(document.createElement("div"));
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Delete everything?") }]);
      await act(async () => { await workspace.answerQuestion("existing", 1, { kind: "skipped" }, conversation.question!.displayId); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.answerQuestion").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-2"]);
    });

    it("keeps an answer's ID for a retry while the same question shows, also after leaving its screen", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => {
        await expect(workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId)).rejects.toThrow("Lost reply");
      });
      await act(async () => { render(null); });
      await act(async () => { render("existing"); });
      await act(async () => { await workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.answerQuestion").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-1"]);
    });

    // Precheck 3, another occurrence: keeping a timed question open took the earlier showing's ID.
    it("keeps each showing of a timed question open under its own command ID", async () => {
      let serial = 0;
      link.commandId = () => `id-${++serial}`;
      link.command.mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValue({});
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      await act(async () => { await expect(workspace.keepQuestionOpen("existing", 1)).rejects.toThrow("Lost reply"); });
      // Retried while it shows: the same ID.
      await act(async () => { await workspace.keepQuestionOpen("existing", 1); });
      link.command.mockRejectedValueOnce(new Error("Lost reply"));
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Again?") }]);
      await act(async () => { await expect(workspace.keepQuestionOpen("existing", 1)).rejects.toThrow("Lost reply"); });
      await frame([{ order: [], turns: [], busy: true, question: null }]);
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Again?") }]);
      await act(async () => { await workspace.keepQuestionOpen("existing", 1); });
      const ids = link.command.mock.calls.filter(([method]) => method === "session.keepQuestionOpen").map(([, , id]) => id);
      expect(ids).toEqual(["id-1", "id-1", "id-2", "id-3"]);
    });

    // Finding 11: the same question with its fields in another order was a new showing.
    it("keeps the showing, and an answer waiting for a change, when only the order of fields changes", async () => {
      const configured = deferred<unknown>();
      link.command.mockImplementation((method: string) =>
        method === "session.configure" ? configured.promise : Promise.resolve({}));
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      const first = conversation.question!.displayId;
      queueChange("desktop", "existing", "model", (id) => workspace.configureSession("existing", { harness: "codex", model: "codex:b" }, id), {
        newId: () => "reorder-change", onRefused: vi.fn(), onFailed: vi.fn(),
      });
      let answered: Promise<unknown> | undefined;
      act(() => { answered = workspace.answerQuestion("existing", 1, reply, first); });
      const reordered = {
        questions: [{ options: [{ label: "A", id: "a" }], allowCustom: false, multiSelect: false, prompt: "Which?", id: "q" }],
        requestId: 1,
      };
      await frame([{ order: [], turns: [], busy: true, question: reordered }]);
      expect(conversation.question!.displayId).toBe(first);
      await act(async () => { configured.resolve({}); await answered; });
      expect(link.command.mock.calls.map(([method]) => method)).toContain("session.answerQuestion");
    });

    it("is not sent when the question was replaced while it waited for a change", async () => {
      const configured = deferred<unknown>();
      link.command.mockImplementation((method: string) =>
        method === "session.configure" ? configured.promise : Promise.resolve({}));
      await act(async () => { render("existing"); });
      await frame([{ order: [], turns: [], busy: true, question: question(1) }]);
      queueChange("desktop", "existing", "model", (id) => workspace.configureSession("existing", { harness: "codex", model: "codex:b" }, id), {
        newId: () => "answer-change", onRefused: vi.fn(), onFailed: vi.fn(),
      });
      let answered: Promise<unknown> | undefined;
      act(() => { answered = workspace.answerQuestion("existing", 1, reply, conversation.question!.displayId).catch((reason: unknown) => reason); });
      await frame([{ order: [], turns: [], busy: true, question: question(1, "Delete everything?") }]);
      await act(async () => { configured.resolve({}); });
      expect(await answered).toMatchObject({ reason: "questionChanged" });
      expect(link.command.mock.calls.map(([method]) => method)).not.toContain("session.answerQuestion");
    });

    // Finding 7: a resume waited for a large upload ahead of it.
    it("resumes without waiting for a message still being sent", async () => {
      link.nativeTranscript = true;
      render("session");
      const upload = deferred<object>();
      link.command.mockImplementation((method: string) => method === "conversation.send" ? upload.promise : Promise.resolve({}));
      let sent!: Promise<void>;
      act(() => { sent = workspace.sendMessage("session", "photo", [photo]); });
      await act(async () => { await Promise.resolve(); });
      const state = { token: "t", resumeAtReset: false, canResume: true, canAutoResume: false, resetLabel: "", limitation: "" };
      await act(async () => { await workspace.recoverUsage("session", state); });
      expect(link.command.mock.calls.map(([method]) => method)).toEqual(["conversation.send", "session.resumeUsage"]);
      await act(async () => { upload.resolve({}); await sent; });
    });
  });
});
