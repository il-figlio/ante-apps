import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../core/types";
import { AnteEventMapper } from "./ante/anteProtocol";
import { eventsFromAcpUpdate as antigravityEvents } from "./antigravity/antigravityProtocol";
import { eventsFromAcpUpdate as grokEvents } from "./grok/grokProtocol";

const OUTPUT = `$ build\n${"compiling\n".repeat(3_000)}error: x`;

function expectBothEnds(text: string | undefined, max: number) {
  expect(text?.startsWith("$ build\n")).toBe(true);
  expect(text?.endsWith("\nerror: x")).toBe(true);
  expect(text?.match(/characters left out/g)).toHaveLength(1);
  expect(text?.length).toBeLessThanOrEqual(max);
}

function anteEvents(...events: unknown[]): HarnessEvent[] {
  const mapper = new AnteEventMapper();
  return events.flatMap((event) => {
    const parsed = mapper.parse(JSON.stringify({ timestamp: "2026-11-10T00:00:00Z", id: "evt_X", event }));
    return mapper.map(parsed!).events;
  });
}

describe("long tool output keeps its end", () => {
  it.each([
    ["grok", grokEvents],
    ["antigravity", antigravityEvents],
  ])("%s", (_name, map) => {
    for (const output of [
      { content: [{ type: "content", content: { type: "text", text: OUTPUT } }] },
      { rawOutput: OUTPUT },
    ]) {
      const [event] = map({
        update: { sessionUpdate: "tool_call_update", toolCallId: "c", status: "failed", kind: "execute", ...output },
      });
      expectBothEnds(event.type === "tool.updated" ? event.detail : undefined, 8_000);
    }
  });

  it("ante tools", () => {
    const events = anteEvents(
      { ToolStart: { id: "c", name: "Bash", args: { command: "build" } } },
      { ToolUpdate: { tool_use_id: "c", seq: 1, message: OUTPUT } },
      { ToolEnd: { tool_use_id: "c", tool_name: "Bash", status: "Completed", result_json: { output: OUTPUT } } },
    );
    const details = events.flatMap((event) => (event.type === "tool.updated" && event.detail ? [event.detail] : []));
    expect(details.length).toBeGreaterThanOrEqual(2);
    for (const detail of details) expectBothEnds(detail, 8_000);
  });

  // Cut once, to the size a step keeps: a second cut would count only what the first had kept.
  it("ante subagent messages and reports", () => {
    const events = anteEvents(
      { ToolStart: { id: "c", name: "Agent", args: { prompt: "go" } } },
      { ToolUpdate: { tool_use_id: "c", seq: 1, message: OUTPUT } },
      {
        ToolEnd: {
          tool_use_id: "c",
          tool_name: "Agent",
          status: "Completed",
          result_json: { report: `${OUTPUT}\nerror: x` },
        },
      },
    );
    const texts = events.flatMap((event) =>
      event.type === "agent.step" && event.kind === "message" ? [event.text] : [],
    );
    expect(texts.length).toBeGreaterThanOrEqual(2);
    for (const text of texts) expectBothEnds(text, 2_000);
  });
});
