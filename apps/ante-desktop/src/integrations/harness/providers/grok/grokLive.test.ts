import { describe, expect, it, vi, beforeEach } from "vitest";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number | null) => void) | undefined;

vi.mock("../../core/child", () => ({
  resolveGrokBinary: async () => ({ path: "/fake/grok" }),
  spawnChild: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (l: string) => void,
    exit: (c: number | null) => void,
  ) => {
    onLine = line;
    onExit = exit;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
  },
}));

const {
  bindGrokSession,
  compactGrokContext,
  forgetGrokSession,
  sendGrokTurn,
  respondGrokApproval,
  stopGrokSession,
} = await import("./grok");
import type { HarnessEvent } from "../../core/types";
import type { RuntimeMode } from "../../../../features/sessions/model/session";

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
const parse = () => sent.map((s) => JSON.parse(s));
const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(parse().map((m) => m.method ?? `reply:${m.id}`))}`,
  );
};

const initResult = {
  protocolVersion: 1,
  authMethods: [{ id: "cached_token" }],
  _meta: {
    defaultAuthMethodId: "cached_token",
    modelState: {
      currentModelId: "grok-4.6",
      availableModels: [
        {
          modelId: "grok-4.6",
          name: "Grok 4.6",
          _meta: { totalContextTokens: 500000 },
        },
      ],
    },
  },
};

async function handshake() {
  await waitFor(
    () => parse().some((m) => m.method === "initialize"),
    "initialize",
  );
  reply(parse().find((m) => m.method === "initialize")!.id, initResult);
  await waitFor(
    () => parse().some((m) => m.method === "authenticate"),
    "authenticate",
  );
  reply(parse().find((m) => m.method === "authenticate")!.id, {});
  await waitFor(
    () => parse().some((m) => m.method === "session/new"),
    "session/new",
  );
  reply(parse().find((m) => m.method === "session/new")!.id, {
    sessionId: "S1",
    models: { currentModelId: "grok-4.6" },
  });
}

describe("grok live turn sequence", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("authenticates, selects the model, and prompts", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t1",
      cwd: "/repo",
      model: "grok:grok-4.6",
      modelSettings: { effort: "high" },
      runtimeMode: "supervised",
      text: "hey",
      attachments: [
        {
          id: "image-1",
          name: "screenshot.png",
          mimeType: "image/png",
          kind: "image",
          size: 3,
          data: "YWJj",
        },
      ],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/set_mode"),
      "set_mode",
    );
    reply(parse().find((m) => m.method === "session/set_mode")!.id, {});
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptRequest = parse().find((m) => m.method === "session/prompt")!;
    expect(promptRequest.params.prompt).toEqual([
      { type: "text", text: "hey" },
      { type: "image", mimeType: "image/png", data: "YWJj" },
    ]);
    reply(promptRequest.id, {
      stopReason: "end_turn",
    });
    await turn;
    expect(events.some((e) => e.type === "session.providerBound")).toBe(true);
    expect(parse().some((m) => m.method === "authenticate")).toBe(true);
    await stopGrokSession("t1");
  });

  it("surfaces a supervised permission request instead of auto-approving", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t2",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "run git",
      attachments: [],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt",
    );
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId: "S1",
          toolCall: {
            toolCallId: "call_a",
            title: "Execute `git status`",
            kind: "execute",
            rawInput: { variant: "Bash", command: "git status" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((e) => e.type === "approval.requested"),
      "approval.requested",
    );
    expect(events.find((e) => e.type === "approval.requested")).toMatchObject({
      request: { tool: "Bash", args: { variant: "Bash", command: "git status" } },
    });
    respondGrokApproval("t2", 1, "allow");
    await waitFor(
      () => parse().some((m) => m.id === 1 && m.result),
      "permission response",
    );
    const response = parse().find((m) => m.id === 1 && m.result);
    expect(response.result.outcome.optionId).toBe("allow-once");
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopGrokSession("t2");
  });

  it("refuses a call that changes while its approval is on screen", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGrokTurn({
      sessionId: "t2b",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "list",
      attachments: [],
      onEvent: (e) => events.push(e),
    });
    await handshake();
    await waitFor(() => parse().some((m) => m.method === "session/prompt"), "prompt");
    const promptId = parse().find((m) => m.method === "session/prompt")!.id;
    const call = (command: string) => ({ toolCallId: "call_b", kind: "execute", rawInput: { variant: "Bash", command } });
    onLine!(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "session/request_permission",
      params: {
        sessionId: "S1",
        toolCall: call("ls"),
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    }));
    await waitFor(() => events.some((e) => e.type === "approval.requested"), "approval.requested");
    onLine!(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "S1", update: { sessionUpdate: "tool_call_update", ...call("rm -rf x") } },
    }));
    await waitFor(() => parse().some((m) => m.id === 1 && m.result), "refusal");
    expect(parse().find((m) => m.id === 1 && m.result).result.outcome.optionId).toBe("reject-once");
    expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({ requestId: 1, decision: "deny" });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    await stopGrokSession("t2b");
  });

  it("routes a late exit to the current turn's listener", async () => {
    const turn1Events: HarnessEvent[] = [];
    const turn2Events: HarnessEvent[] = [];
    const base = {
      sessionId: "t3",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised" as const,
      attachments: [],
    };

    const turn1 = sendGrokTurn({
      ...base,
      text: "hey",
      onEvent: (e) => turn1Events.push(e),
    });
    await handshake();
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t1",
    );
    reply(parse().find((m) => m.method === "session/prompt")!.id, {
      stopReason: "end_turn",
    });
    await turn1;

    sent.length = 0;
    const turn2 = sendGrokTurn({
      ...base,
      text: "again",
      onEvent: (e) => turn2Events.push(e),
    });
    await waitFor(
      () => parse().some((m) => m.method === "session/prompt"),
      "prompt t2",
    );
    onExit!(1);
    await turn2.catch(() => undefined);

    expect(turn2Events.some((e) => e.type === "session.ended")).toBe(true);
    expect(turn1Events.some((e) => e.type === "session.ended")).toBe(false);
    await stopGrokSession("t3");
  });

  type Ways = { intent?: "plan"; refuse?: string[]; freshText?: string; fail?: "before" | "after" };
  let opens = 0;
  const said: HarnessEvent[] = [];
  /** One turn, with an answer to everything Grok is asked. Each new session has its own id. */
  async function turnIn(sessionId: string, runtimeMode: RuntimeMode, { intent, refuse = [], freshText, fail }: Ways = {}) {
    sent.length = 0;
    said.length = 0;
    let done = false;
    const turn = sendGrokTurn({
      sessionId, cwd: "/repo", model: "grok:grok-4.6", runtimeMode, intent, text: "hey", attachments: [], onEvent: (event) => said.push(event),
      ...(freshText ? { freshText } : {}),
    }).catch(() => undefined).finally(() => (done = true));
    const answered = new Set<number>();
    const error = (id: number) => onLine!(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
    while (!done) {
      for (const message of parse()) {
        if (message.id == null || !message.method || answered.has(message.id)) continue;
        answered.add(message.id);
        const prompt = message.method === "session/prompt";
        if (prompt && fail === "after")
          onLine!(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "x", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Yes" } } } }));
        if (refuse.includes(message.method) || (prompt && fail)) error(message.id);
        else reply(message.id, message.method === "initialize" ? initResult : prompt ? { stopReason: "end_turn" } : { ...(message.method === "session/new" ? { sessionId: `N${++opens}` } : {}), models: { currentModelId: "grok-4.6" } });
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await turn;
    const all = parse();
    const methods = all.map((message) => message.method);
    const asked = methods.indexOf("_x.ai/yolo_mode_changed");
    if (asked >= 0 && methods.includes("session/prompt")) expect(asked).toBeLessThan(methods.indexOf("session/prompt"));
    return {
      opened: all.filter((message) => /^session\/(new|resume|load)$/.test(message.method)).map((message) => [message.method.slice(8), message.params._meta]),
      text: all.find((message) => message.method === "session/prompt")?.params.prompt[0].text,
      asks: asked >= 0,
      anew: said.some((event) => event.type === "status" && event.text.includes("starts a new session, so that")),
      bound: said.flatMap((event) => (event.type === "session.providerBound" ? [event.providerSessionId] : [])),
    };
  }
  const AUTO = { autoMode: true };
  const FULL = { yoloMode: true };

  it("continues a session only with at least the access it had", async () => {
    const step = async (mode: RuntimeMode, ways?: Ways) => {
      const { opened, anew, text } = await turnIn("t5", mode, { freshText: "NOTE hey", ...ways });
      return { opened, anew, text };
    };
    const anew = (meta?: object) => ({ opened: [["new", meta]], anew: true, text: "NOTE hey" });
    const goesOn = (meta?: object) => ({ opened: [["resume", meta]], anew: false, text: "hey" });
    const same = { opened: [], anew: false, text: "hey" };
    expect((await turnIn("t5", "auto")).opened).toEqual([["new", AUTO]]);
    expect(await step("auto")).toEqual(same);
    expect(await step("supervised")).toEqual(anew());
    // The app answers for these two itself.
    expect(await step("auto-accept-edits")).toEqual(same);
    expect(await step("auto")).toEqual(goesOn(AUTO));
    expect(await step("auto-accept-edits")).toEqual(anew());
    expect(await step("full-access")).toEqual(goesOn(FULL));
    expect(await step("auto")).toEqual(anew(AUTO));
    expect(await step("supervised", { intent: "plan" })).toEqual(anew());
    expect(await step("supervised")).toEqual(goesOn());
    await stopGrokSession("t5");
  });

  it("knows after a restart of the app what a session was opened with, and takes one it does not know for the most", async () => {
    const [asked] = (await turnIn("t6", "supervised")).bound;
    const [auto] = (await turnIn("t7", "auto")).bound;
    for (const [id, mode, method] of [
      [asked, "supervised", "resume"],
      [asked, "auto", "resume"],
      // It was continued in Auto just now.
      [asked, "supervised", "new"],
      [auto, "auto", "resume"],
      [auto, "supervised", "new"],
      ["old", "auto", "new"],
      ["old", "supervised", "new"],
      ["old", "full-access", "resume"],
    ] as const) {
      await forgetGrokSession("t6");
      bindGrokSession("t6", id!, "/repo");
      expect((await turnIn("t6", mode)).opened.map(([name]) => name), `${id} ${mode}`).toEqual([method]);
    }
    await stopGrokSession("t6");
    await stopGrokSession("t7");
  });

  it("counts a session as opened with the access even when Grok then refuses it", async () => {
    const [id] = (await turnIn("t8", "supervised")).bound;
    await stopGrokSession("t8");
    await turnIn("t8", "auto", { refuse: ["session/resume", "session/load", "session/new"] });
    await forgetGrokSession("t8");
    bindGrokSession("t8", id!, "/repo");
    expect((await turnIn("t8", "supervised")).opened).toEqual([["new", undefined]]);
    await stopGrokSession("t8");
  });

  it("sends the note again until Grok has read it", async () => {
    await turnIn("t9", "auto");
    const freshText = "NOTE hey";
    const failed = await turnIn("t9", "supervised", { freshText, fail: "before" });
    expect([failed.opened, failed.text, failed.bound]).toEqual([[["new", undefined]], freshText, []]);
    const read = await turnIn("t9", "supervised", { freshText, fail: "after" });
    expect([read.opened, read.text, read.bound.length]).toEqual([[["new", undefined]], freshText, 1]);
    const next = await turnIn("t9", "supervised", { freshText });
    expect([next.opened, next.text, next.anew]).toEqual([[["resume", undefined]], "hey", false]);
    await stopGrokSession("t9");
  });

  it("has nothing to compact when the next message starts anew", async () => {
    await turnIn("t10", "auto");
    await stopGrokSession("t10");
    sent.length = 0;
    await expect(compactGrokContext({ sessionId: "t10", cwd: "/repo", model: "grok:grok-4.6", runtimeMode: "supervised", onEvent: () => undefined })).rejects.toThrow("nothing to compact");
    expect(sent).toEqual([]);
  });

  it("does not compact in a session that runs with more access than the chat has now", async () => {
    const compact = (runtimeMode: "supervised" | "auto") =>
      compactGrokContext({ sessionId: "t12", cwd: "/repo", model: "grok:grok-4.6", runtimeMode, onEvent: () => undefined });
    for (const [had, now] of [["auto", "supervised"], ["full-access", "auto"], ["full-access", "supervised"]] as const) {
      await turnIn("t12", had);
      sent.length = 0;
      await expect(compact(now), `${had} ${now}`).rejects.toThrow("nothing to compact");
      expect(sent).toEqual([]);
      await stopGrokSession("t12");
      await forgetGrokSession("t12");
    }
  });

  it("also tells a session to ask, for people whose own Grok settings start in Auto", async () => {
    expect((await turnIn("t11", "supervised")).asks).toBe(true);
    expect((await turnIn("t11", "auto")).asks).toBe(false);
    expect((await turnIn("t11", "full-access")).asks).toBe(false);
    expect((await turnIn("t11", "auto", { refuse: ["session/resume"] })).opened).toEqual([["new", AUTO]]);
    await stopGrokSession("t11");
  });

  it("compacts with Grok's ACP extension instead of a slash-command prompt", async () => {
    const turn = sendGrokTurn({
      sessionId: "t4",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      text: "hey",
      attachments: [],
      onEvent: () => undefined,
    });
    await handshake();
    await waitFor(
      () => parse().some((message) => message.method === "session/prompt"),
      "session/prompt",
    );
    const prompt = parse().find(
      (message) => message.method === "session/prompt",
    )!;
    reply(prompt.id, { stopReason: "end_turn" });
    await turn;
    sent.length = 0;

    const compact = compactGrokContext({
      sessionId: "t4",
      cwd: "/repo",
      model: "grok:grok-4.6",
      runtimeMode: "supervised",
      onEvent: () => undefined,
    });
    await waitFor(
      () =>
        parse().some(
          (message) => message.method === "_x.ai/compact_conversation",
        ),
      "compact_conversation",
    );
    const request = parse().find(
      (message) => message.method === "_x.ai/compact_conversation",
    )!;
    expect(request.params).toEqual({ sessionId: "S1" });
    expect(parse().some((message) => message.method === "session/prompt")).toBe(
      false,
    );
    reply(request.id, {});
    await compact;
    await stopGrokSession("t4");
  });
});
