import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, SendTurnInput } from "./types";

const h = vi.hoisted(() => ({
  pathsInside: vi.fn(),
  line: undefined as ((line: string) => void) | undefined,
  sent: [] as { id?: number; method?: string; params?: Record<string, unknown>; result?: { outcome?: { optionId?: string } } }[],
}));
vi.mock("../../../platform/tauri/fs", async (real) => ({ ...(await real<object>()), homeDir: async () => "/home/test", pathsInside: h.pathsInside }));
vi.mock("../providers/cursor/cursorStore", () => ({ readStoredCursorToolCalls: async () => [], readStoredCursorSubagentRuns: async () => [] }));
vi.mock("./child", () => {
  const binary = async () => ({ path: "/fake/agent", args: [] });
  return {
    resolveCursorBinary: binary, resolveGrokBinary: binary, resolveHermesBinary: binary, resolveAntigravityBinary: binary,
    ensureProjectFiles: async () => undefined,
    spawnChild: async () => undefined,
    killChild: async () => undefined,
    unwatchChild: () => undefined,
    readHarnessTextFile: async () => "",
    watchChild: (_id: string, line: (value: string) => void) => void (h.line = line),
    writeChild: async (_id: string, text: string) => {
      const message = JSON.parse(text);
      h.sent.push(message);
      if (message.id == null || !message.method || message.method === "session/prompt") return;
      const result = { protocolVersion: 1, sessionId: "s", authMethods: [{ id: "cached_token" }], configOptions: [], models: { currentModelId: "m" } };
      queueMicrotask(() => h.line!(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })));
    },
  };
});

const { sendCursorTurn, respondCursorApproval } = await import("../providers/cursor/cursor");
const { sendGrokTurn, respondGrokApproval } = await import("../providers/grok/grok");
const { sendHermesTurn, respondHermesApproval } = await import("../providers/hermes/hermes");
const { sendAntigravityTurn, respondAntigravityApproval } = await import("../providers/antigravity/antigravity");

type Send = (input: SendTurnInput) => Promise<unknown>;
const AGENTS: [string, string, Send, (session: string, id: number, decision: "deny") => void][] = [
  ["Cursor", "cursor:auto", sendCursorTurn as Send, respondCursorApproval],
  ["Grok", "grok:grok-4.6", sendGrokTurn as Send, respondGrokApproval],
  ["Hermes", "hermes:nous:m", sendHermesTurn as Send, respondHermesApproval],
  ["Antigravity", "antigravity:m1", sendAntigravityTurn as Send, respondAntigravityApproval],
];

beforeEach(() => {
  h.sent.length = 0;
  h.pathsInside.mockReset();
});

describe.each(AGENTS)("%s in Auto-accept edits", (name, model, send, respond) => {
  it("edits in the project without asking, and asks about any other edit", async () => {
    const events: HarnessEvent[] = [];
    const session = `edits-${name}`;
    const turn = send({ sessionId: session, cwd: "/repo", model, runtimeMode: "auto-accept-edits", text: "go", attachments: [], onEvent: (event) => events.push(event) });
    await vi.waitFor(() => expect(h.sent.some((message) => message.method === "session/prompt")).toBe(true));
    let id = 900;
    const ask = async (inside: boolean, rawInput?: object) => {
      h.pathsInside.mockReset().mockResolvedValue(inside);
      const rpc = ++id;
      const asked = () => events.some((event) => event.type === "approval.requested" && event.requestId === rpc);
      const answer = () => h.sent.find((message) => message.id === rpc && message.result)?.result?.outcome?.optionId;
      h.line!(JSON.stringify({
        jsonrpc: "2.0", id: rpc, method: "session/request_permission",
        params: {
          sessionId: "s", toolCall: { toolCallId: `t${rpc}`, title: "Edit", kind: "edit", rawInput },
          options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }],
        },
      }));
      await vi.waitFor(() => expect(asked() || answer()).toBeTruthy());
      if (!asked()) return answer();
      respond(session, rpc, "deny");
      await vi.waitFor(() => expect(answer()).toBe("reject-once"));
      return "asked";
    };
    expect(await ask(true, { path: "/repo/a.ts", content: "x" })).toBe("allow-once");
    expect(h.pathsInside).toHaveBeenCalledWith("/repo", ["/repo/a.ts"]);
    expect(await ask(false, { path: "/elsewhere/a.ts", content: "x" })).toBe("asked");
    expect(await ask(true)).toBe("asked");
    const prompt = h.sent.find((message) => message.method === "session/prompt")!;
    h.line!(JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } }));
    await turn;
  });
});
