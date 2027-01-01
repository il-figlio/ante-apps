import { expect, it, vi } from "vitest";

const child = vi.hoisted(() => ({ line: (_: string): void => {}, killed: 0, written: 0 }));
vi.mock("../../core/child", () => ({
  resolveClaudeBinary: async () => ({ path: "/bin/claude" }),
  watchChild: (_id: string, line: (text: string) => void) => (child.line = line),
  unwatchChild: () => {},
  spawnChild: async () => queueMicrotask(() => child.line('{"type":"system","subtype":"init"}')),
  writeChild: async () => void child.written++,
  killChild: async () => void child.killed++,
}));

import { runClaudeTextPrompt } from "./claudeText";

it.each([
  { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "Bash", input: {} } } },
  { type: "assistant", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t", name: "Bash", input: {} }] } },
  { type: "control_request", request_id: "r", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } },
])("a helper that uses or asks for a tool is stopped, and its text is not taken: $type", async (record) => {
  child.written = 0;
  const run = runClaudeTextPrompt({ cwd: "/w", prompt: "title this" });
  const failed = expect(run).rejects.toThrow("tried to use a tool");
  await vi.waitFor(() => expect(child.written).toBe(1));
  child.killed = 0;
  child.line(JSON.stringify(record));
  expect(child.killed).toBe(1);
  child.line(JSON.stringify({ type: "result", subtype: "success", result: "ok" }));
  await failed;
});
