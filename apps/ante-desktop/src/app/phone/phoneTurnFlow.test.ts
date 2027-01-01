// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openAppWindow } from "../../../tests/support/appWindow";
import { newSession, type Session } from "../../features/sessions/model/session";
import { createPhoneCommandHandler } from "./phoneCommandHandler";
import { newTab } from "../../features/workspace/model/layout";
import { mobileProjectId } from "../../features/mobile/model/mobileWorkspace";
import { createAnte, saveAnteSessionId } from "../../features/antes/model/ante";
import { PHONE_ANTE_PREFIX } from "../../shared/lib/desktopUpgrade";
import type { MobileTurn } from "../../features/mobile/model/mobileTranscript";
import { anteAdapter } from "../../integrations/harness/providers/ante/anteAdapter";

// Feed the same public events as the native window. Every native call ends in
// the in-memory window fixture and the model is a deterministic stream.
const events = vi.hoisted(
  () => new Map<string, (event: { payload: object }) => void>(),
);
vi.mock("@tauri-apps/api/event", async (original) => {
  const api = await original<typeof import("@tauri-apps/api/event")>();
  return {
    ...api,
    listen: async (...args: Parameters<typeof api.listen>) => {
      const [name, receive] = args;
      if (name !== "ante-mobile-request" && name !== "ante-mobile-watch")
        return api.listen(...args);
      events.set(name, ({ payload }) =>
        receive({ event: name, id: 1, payload }),
      );
      return () => events.delete(name);
    },
  };
});

type Frame = {
  busy: boolean;
  turns: MobileTurn[];
  stage?: { name: string; requestId?: string };
};
let app: Awaited<ReturnType<typeof openAppWindow>> | undefined;
afterEach(async () => {
  // Let the simulated chat entrance finish before happy-dom unmounts.
  await app?.wait(500);
  await app?.close();
  app = undefined;
  events.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const prompt = "How many tests passed?";

async function openPhone(
  route: "existing" | "new" | "agent",
  result: "answer" | "progress" | "failure" | "empty" | "paused" = "answer",
) {
  const network = vi.fn(async () => {
    throw new Error("Offline");
  });
  vi.stubGlobal("fetch", network);
  const session = { ...newSession("ante", "/work/demo"), title: "Example" };
  localStorage.setItem(
    "ante-desktop.recentProjects",
    JSON.stringify([{ path: session.cwd, openedAt: 1 }]),
  );
  const agent = route === "agent" ? createAnte() : undefined;
  if (agent) saveAnteSessionId(agent.id, session.id);
  if (result === "paused") {
    session.queueStatus = "paused";
    session.queuedMessages = [
      { id: "earlier", text: "Earlier draft", attachments: [] },
    ];
  }
  const sessionId = route === "new" ? "phone-session" : session.id;
  const conversationId = agent ? PHONE_ANTE_PREFIX + agent.id : sessionId;
  vi.spyOn(anteAdapter, "refreshCatalog");
  vi.mocked(anteAdapter.refreshCatalog!).mockResolvedValue(undefined);
  let turns = 0;
  const send = vi
    .spyOn(anteAdapter, "sendTurn")
    .mockImplementation(async (input) => {
      if (result === "failure") throw new Error("Example model unavailable");
      input.onAccepted?.();
      input.onEvent({ type: "turn.ready" });
      if (result === "empty") return;
      if (result === "progress") {
        input.onEvent({ type: "message.delta", text: "Checking the file." });
        input.onEvent({ type: "message.completed" });
        input.onEvent({ type: "tool.started", callId: "read", title: "Read" });
        input.onEvent({ type: "tool.updated", callId: "read", status: "completed" });
        return;
      }
      input.onEvent({
        type: "message.delta",
        text: ++turns === 1 ? "Four " : "Two more ",
      });
      input.onEvent({ type: "message.delta", text: "tests passed." });
      input.onEvent({ type: "message.completed" });
    });
  const replies: unknown[] = [];
  const frames: Frame[] = [];
  const w = await openAppWindow({
    sessions: [session],
    tabs: [newTab(session.id)],
    answers: {
      mobile_status: () => ({ enabled: true }),
      mobile_ack: () => true,
      mobile_reply: ({ response }) => replies.push(response),
      mobile_push: ({ update }) => frames.push(update as Frame),
      home_dir: () => "/work",
      app_cli_path: () => "/work/example/bin/ante",
      ante_read: () => ({ text: "[]", hash: "empty" }),
      ante_verify: () => ({ ok: true, manifest: "valid", changes: [] }),
      ante_load: () => ({
        id: agent?.id,
        dir: "/work/example",
        soul: "# Soul",
        soulHash: "s",
        memory: "",
        memoryHash: "m",
        memoryPath: "/work/example/MEMORY.md",
        topics: [],
      }),
    },
  });
  app = w;
  const watch = () =>
    w.act(() =>
      events.get("ante-mobile-watch")!({
        payload: { id: "watch", action: "start", conversationId },
      }),
    );
  let count = 0;
  async function ask(text: string) {
    const index = ++count;
    const start = route === "new" && index === 1;
    if (index === 1 && !start) await watch();
    await w.act(() =>
      events.get("ante-mobile-request")!({
        payload: {
          id: `request-${index}`,
          method: start ? "session.start" : "conversation.send",
          commandId: `phone:${index}`,
          params: start
            ? {
                projectId: mobileProjectId(session.cwd),
                sessionId,
                text,
                harness: "ante",
                model: session.model,
                runtimeMode: "supervised",
              }
            : { conversationId, text, shownMode: "supervised" },
        },
      }),
    );
    await w.until(() => replies.length >= index);
    expect(replies[index - 1]).toEqual({ ok: true, result: { sessionId } });
    if (start) await watch();
    const settled = () =>
      frames.find(
        (frame) =>
          !frame.busy &&
          frame.turns?.some((turn) =>
            turn.items.some(
              (item) => item.type === "user" && item.text === text,
            ),
          ),
      );
    await w.until(settled);
    const frame = settled()!;
    const items = frame.turns.flatMap((turn) => turn.items);
    expect(send).toHaveBeenCalledTimes(result === "paused" ? 0 : index);
    expect(network).not.toHaveBeenCalled();
    return { frame, items };
  }
  return { ...(await ask(prompt)), ask };
}

it.each(["existing", "new", "agent"] as const)(
  "returns the streamed answer and follow-up through the Desktop %s session and watch",
  async (route) => {
    const { frame, items, ask } = await openPhone(route);
    expect(items).toContainEqual(
      expect.objectContaining({ type: "text", text: "Four tests passed." }),
    );
    expect(frame.stage).toMatchObject({
      name: "completed",
      requestId: "phone:1",
    });
    const next = await ask("How many more passed?");
    expect(next.items).toContainEqual(
      expect.objectContaining({ type: "text", text: "Two more tests passed." }),
    );
    expect(next.frame.stage).toMatchObject({
      name: "completed",
      requestId: "phone:2",
    });
  },
  60_000,
);

it("shows a failure in the watched phone transcript after Desktop accepted the message", async () => {
  const { frame, items } = await openPhone("existing", "failure");
  expect(items).toContainEqual(
    expect.objectContaining({
      type: "notice",
      error: true,
      text: "Example model unavailable",
    }),
  );
  expect(frame.stage).toMatchObject({ name: "failed", requestId: "phone:1" });
}, 60_000);

it("continues from the saved chat within the failed turn's mode after the phone shows a higher one", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("Offline");
  }));
  const session = { ...newSession("ante", "/work/demo"), title: "Example" };
  session.blocks = [
    { id: "asked", role: "user", text: prompt, startedAt: 1, origin: "phone", shownMode: "supervised" },
    { id: "failed", role: "system", text: "Could not resume", notice: "error", resumeMissing: { savedContext: true } },
  ];
  localStorage.setItem(
    "ante-desktop.recentProjects",
    JSON.stringify([{ path: session.cwd, openedAt: 1 }]),
  );
  vi.spyOn(anteAdapter, "refreshCatalog");
  vi.mocked(anteAdapter.refreshCatalog!).mockResolvedValue(undefined);
  const send = vi.spyOn(anteAdapter, "sendTurn").mockImplementation(async (input) => {
    input.onAccepted?.();
    input.onEvent({ type: "turn.ready" });
    input.onEvent({ type: "message.delta", text: "Four tests passed." });
    input.onEvent({ type: "message.completed" });
  });
  const replies: unknown[] = [];
  const w = await openAppWindow({
    sessions: [session],
    tabs: [newTab(session.id)],
    answers: {
      mobile_status: () => ({ enabled: true }),
      mobile_ack: () => true,
      mobile_reply: ({ response }) => replies.push(response),
      home_dir: () => "/work",
      app_cli_path: () => "/work/example/bin/ante",
    },
  });
  app = w;
  await w.act(() =>
    events.get("ante-mobile-request")!({
      payload: {
        id: "request-1",
        method: "conversation.send",
        commandId: "phone:1",
        params: { conversationId: session.id, text: "", continueFromSaved: true, shownMode: "auto" },
      },
    }),
  );
  await w.until(() => replies.length);
  expect(replies[0]).toEqual({ ok: true, result: { sessionId: session.id, newSession: true } });
  const again = () =>
    w.saved(session.id).flatMap((saved) => saved.blocks).find((block) => block.role === "user" && block.appRequestId === "phone:1");
  await w.until(again);
  expect(again()).toMatchObject({ text: prompt, origin: "phone", shownMode: "supervised" });
  await w.until(() => send.mock.calls.length);
  expect(send).toHaveBeenCalledTimes(1);
}, 60_000);

it.each<[string, Partial<Session>]>([
  ["transcript", { blocks: [{ id: "asked", role: "user", text: prompt, origin: "phone", appRequestId: "phone:1" }] }],
  ["queue", { queuedMessages: [{ id: "phone:1", text: prompt, attachments: [], origin: "phone" }] }],
])("acknowledges a retry of a message in the %s after the chat's access was raised, and refuses a new one", async (_where, held) => {
  const session: Session = { ...newSession("ante", "/work/demo"), ...held, runtimeMode: "full-access" };
  const submit = vi.fn(async () => true);
  const handle = createPhoneCommandHandler(
    () =>
      ({
        ensureOpenSessionRef: { current: async () => session },
        sessionsRef: { current: [session] },
        submitSessionRef: { current: submit },
      }) as never,
  );
  const params = { conversationId: session.id, text: prompt, shownMode: "supervised" };
  await expect(handle("conversation.send", params, "phone:1")).resolves.toEqual({ sessionId: session.id });
  // The same words under another ID are new work, and the limits hold for that.
  await expect(handle("conversation.send", params, "phone:2")).rejects.toThrow("This session has full access");
  expect(submit).not.toHaveBeenCalled();
});

it("explains a paused agent queue without starting a provider", async () => {
  const { items } = await openPhone("agent", "paused");
  expect(items).toContainEqual(
    expect.objectContaining({
      type: "notice",
      text: "Queue paused. Review queued messages in Ante Desktop.",
    }),
  );
}, 60_000);

it.each(["existing", "agent"] as const)(
  "gives the phone a next step when an accepted %s turn ends with no output",
  async (route) => {
    const { frame, items } = await openPhone(route, "empty");
    expect(frame.stage).toMatchObject({
      name: "outcome_unknown",
      requestId: "phone:1",
    });
    expect(items).toContainEqual(
      expect.objectContaining({
        type: "notice",
        text: "No reply recorded. Check before sending again.",
      }),
    );
  },
  60_000,
);

it.each(["existing", "agent"] as const)(
  "keeps progress and warns when a watched %s turn ends on a tool",
  async (route) => {
    const { frame, items } = await openPhone(route, "progress");
    expect(frame.stage).toMatchObject({ name: "completed", requestId: "phone:1", reply: "partial" });
    expect(items).toContainEqual(expect.objectContaining({ type: "text", text: "Checking the file." }));
    expect(items).toContainEqual(expect.objectContaining({
      type: "notice", text: "No final reply confirmed. Check before sending again.",
    }));
  },
  60_000,
);
