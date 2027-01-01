import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
  listeners.set(name, handler);
  return () => {};
}) }));

import type { HarnessId } from "../../../features/sessions/model/session";
import { HARNESSES } from "../../../features/sessions/model/session";
import { generateHarnessBranchName, generateHarnessCommitMessage, generateHarnessTitle, getHarness, runHarnessTextPrompt } from "./registry";
import { registerBuiltinHarnesses } from "./register";

registerBuiltinHarnesses();

type Spawn = { sessionId: string; args: string[] };
let calls: string[];
let spawns: Spawn[];
let refused: boolean;
/** The requests that are allowed, by number, as in `phone_sandbox.rs`. */
let allowed: Map<number, string>;
/** Starts succeed, and what is written to the helper goes here. */
let running: ((id: string, line: string) => void) | undefined;

const helperHarness = (id: string) =>
  id.startsWith("ante-title-") ? "ante" : id === "ante-text" ? "cursor" : /^ante-(.*?)-text/.exec(id)?.[1];

beforeEach(() => {
  calls = [];
  spawns = [];
  refused = false;
  allowed = new Map();
  running = undefined;
  let last = 0;
  vi.spyOn(console, "debug").mockImplementation(() => {});
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push(command);
    if (command === "text_helper_begin") {
      if (refused) throw "refused";
      allowed.set(++last, args.harness as string);
      return last;
    }
    if (command === "text_helper_end") return void allowed.delete(args.request as number);
    if (command === "harness_spawn") {
      const harness = helperHarness(args.sessionId as string);
      if (![...allowed.values()].includes(harness ?? "")) throw "This text helper was not asked for.";
      spawns.push(args as Spawn);
      if (running) return 1;
      throw "only the arguments are looked at";
    }
    if (command === "harness_write") return running?.(args.sessionId as string, args.line as string);
    if (command === "codex_ante_store_prepare") return { home: "/store", hasThread: false };
    if (/resolve/.test(command)) return { path: "/bin/agent", version: "9.9.9" };
    if (command === "harness_free_port") return 4100;
    return "1.17.0";
  });
});
afterEach(() => vi.restoreAllMocks());

const pair = (args: string[], name: string) => args[args.indexOf(name) + 1];

/** Started without tools, so that the agent's own settings cannot allow one. */
const WITHOUT_TOOLS: Partial<Record<HarnessId, (args: string[]) => void>> = {
  claude: (args) => {
    expect(pair(args, "--tools")).toBe("");
    expect(["default", "plan"]).toContain(pair(args, "--permission-mode"));
    expect(args).toContain("--setting-sources=user");
    expect(args).toContain("--strict-mcp-config");
    expect(pair(args, "--mcp-config")).toBe('{"mcpServers":{}}');
  },
  ante: (args) => {
    expect(pair(args, "--tools")).toBe("");
    expect(pair(args, "--permission-mode")).toBe("strict");
  },
};

const helpers = (id: HarnessId): [string, () => Promise<unknown>][] => {
  const adapter = getHarness(id);
  return [
    ...(adapter?.generateTitle ? [["title", () => generateHarnessTitle(id, { sessionId: "s", cwd: "/w", message: "m" })] as [string, () => Promise<unknown>]] : []),
    ...(adapter?.generateBranchName ? [["branch", () => generateHarnessBranchName(id, "/w", "m", "s")] as [string, () => Promise<unknown>]] : []),
    ...(adapter?.runTextPrompt && adapter.live
      ? (["ask", "plan", "build"] as const).map((intent) => [`side question, ${intent}`, () => runHarnessTextPrompt({ harness: id, cwd: "/w", prompt: "m", intent: intent as never })] as [string, () => Promise<unknown>])
      : []),
  ];
};

describe("text helpers cannot run tools", () => {
  it.each(HARNESSES.filter((id) => WITHOUT_TOOLS[id]))("%s starts each of them without any", async (id) => {
    expect(helpers(id).length).toBeGreaterThan(0);
    for (const [name, run] of helpers(id)) {
      spawns.length = 0;
      await run().catch(() => undefined);
      expect(spawns, name).toHaveLength(1);
      WITHOUT_TOOLS[id]!(spawns[0].args);
    }
  });

  // Codex, Cursor, Devin, Grok and opencode are told not to by a mode or a rule. What keeps a phone's text from them is this.
  it.each(HARNESSES.filter((id) => helpers(id).length))("%s starts none that Rust was not asked about, or refused", async (id) => {
    for (const [name, run] of helpers(id)) {
      calls.length = 0;
      // Devin waits for its sign-in here.
      await Promise.race([run().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 200))]);
      expect(calls[0], name).toBe("text_helper_begin");
      // Rust knows a helper by this ID (`is_text_helper`).
      for (const spawn of spawns) expect(spawn.sessionId).toMatch(/^(ante-title-|ante-.*text|ante-text)/);
      refused = true;
      calls.length = 0;
      await run().catch(() => undefined);
      expect(calls.filter((command) => command === "harness_spawn"), name).toEqual([]);
      expect(calls[0], name).toBe("text_helper_begin");
      refused = false;
    }
  });

  it("answers no side question about a chat that a phone wrote in with an agent that could use tools", async () => {
    const ask = (id: HarnessId, phoneWrote: boolean) =>
      runHarnessTextPrompt({ harness: id, cwd: "/w", prompt: "m", intent: "plan", chat: { id: "s", phoneWrote } });
    for (const id of HARNESSES.filter((one) => getHarness(one)?.runTextPrompt && getHarness(one)?.live)) {
      calls.length = 0;
      if (WITHOUT_TOOLS[id]) {
        await ask(id, true).catch(() => undefined);
        expect(calls, id).toContain("harness_spawn");
        continue;
      }
      await expect(ask(id, true), id).rejects.toThrow("A phone wrote in this chat");
      expect(calls, id).toEqual([]);
      // Rust knows of a phone message that the web side does not have yet.
      refused = true;
      await expect(ask(id, false), id).rejects.toThrow("A phone wrote in this chat");
      expect(invoke, id).toHaveBeenLastCalledWith("text_helper_begin", { harness: id, sessionId: "s" });
      refused = false;
    }
  });

  it("a request that starts two processes gets both, and nothing starts once it is over", async () => {
    running = (id, line) => {
      const { id: request, method } = JSON.parse(line) as { id?: number; method: string };
      const send = (message: object) =>
        queueMicrotask(() => listeners.get("harness-stdout")!({ payload: { sessionId: id, line: JSON.stringify(message) } }));
      if (request === undefined) return;
      send({ id: request, result: { config: {}, thread: { id: "t" }, turn: { id: "u" } } });
      if (method === "turn/start") {
        send({ method: "item/agentMessage/delta", params: { threadId: "t", delta: "Yes." } });
        send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } });
      }
    };
    const answer = await runHarnessTextPrompt({
      harness: "codex", cwd: "/w", prompt: "m", model: "gpt-5.6-luna", intent: "plan", ephemeral: false, codexStore: "ante", chat: { id: "s", phoneWrote: false },
    });
    expect(answer).toBe("Yes.");
    expect(spawns.map((spawn) => spawn.sessionId)).toEqual(["ante-codex-text:codex-store:default", "ante-codex-text"]);
    expect(allowed.size).toBe(0);
  });

  it("asks before a commit message too", async () => {
    refused = true;
    await expect(generateHarnessCommitMessage("claude", "/w")).rejects.toBe("refused");
    expect(calls).toEqual(["text_helper_begin"]);
  });
});
