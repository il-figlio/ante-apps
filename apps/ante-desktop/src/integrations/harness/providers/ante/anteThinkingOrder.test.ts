import { describe, expect, it } from "vitest";
import { AnteEventMapper } from "./anteProtocol";
import { applyHarnessEvents } from "../../core/apply";
import { groupAnteTurnItems } from "../../../../features/sessions/model/transcriptActivity";
import type { HarnessEvent } from "../../core/types";
import type { Session } from "../../../../features/sessions/model/session";

/**
 * Event order captured from a live `ante serve --stdio` v0.3.4 turn that used
 * tools: `Thinking` is the finished record of a reasoning item and arrives
 * after the answer's own MessageDelta/AgentMessage events, repeating text
 * that already streamed as ThinkingDelta. Text is shortened; order is real.
 */
const FINAL = "# Report\n\nThe full multi-paragraph answer.\n\nSecond paragraph.";
const CAPTURED: Record<string, unknown>[] = [
  { TurnStart: { turn_id: "op_1" } },
  { MessageDelta: "I’ll look" },
  { MessageDelta: " at the files." },
  { AgentMessage: "I’ll look at the files." },
  { ToolStart: { id: "call_1", name: "Read", args: { file_path: "/w/a.ts" } } },
  { ToolEnd: { tool_use_id: "call_1", tool_name: "Read", status: "Completed", result_json: {} } },
  { ThinkingDelta: "**Checking web availability**" },
  { MessageDelta: "Both summaries" },
  { MessageDelta: " are complete." },
  { ThinkingDelta: "**Writing the answer**" },
  { Thinking: "**Checking web availability**" },
  { AgentMessage: "Both summaries are complete." },
  { Thinking: "**Writing the answer**" },
  { ToolStart: { id: "call_2", name: "Read", args: { file_path: "/w/b.ts" } } },
  { ToolEnd: { tool_use_id: "call_2", tool_name: "Read", status: "Completed", result_json: {} } },
  { ThinkingDelta: "**Settling the final answer**" },
  { MessageDelta: FINAL.slice(0, 20) },
  { MessageDelta: FINAL.slice(20) },
  { AgentMessage: FINAL },
  { Thinking: "**Settling the final answer**" },
  { UsageUpdate: { context: { used_tokens: 1, limit_tokens: 2 } } },
  { TurnEnd: { turn_id: "op_1", status: "Completed", steps: 5 } },
];

function replay(): HarnessEvent[] {
  const mapper = new AnteEventMapper({ cwd: "/w" });
  return CAPTURED.flatMap((event) => {
    const parsed = mapper.parse(JSON.stringify({ event }));
    return parsed ? mapper.map(parsed).events : [];
  });
}

describe("Ante Thinking records that trail the answer", () => {
  it("does not repeat reasoning that already streamed", () => {
    const reasoning = replay()
      .filter((event) => event.type === "reasoning.delta")
      .map((event) => (event as { text: string }).text);
    expect(reasoning).toEqual([
      "**Checking web availability**",
      "**Writing the answer**",
      "**Settling the final answer**",
    ]);
  });

  it("still shows a Thinking record that never streamed", () => {
    const mapper = new AnteEventMapper();
    const events = [{ Thinking: "**Planning**" }].flatMap((event) => {
      const parsed = mapper.parse(JSON.stringify({ event }));
      return parsed ? mapper.map(parsed).events : [];
    });
    expect(events).toEqual([
      { type: "reasoning.delta", text: "**Planning**" },
      { type: "reasoning.completed" },
    ]);
  });

  it("keeps the final reply visible in an Ante chat after the turn settles", () => {
    const session = applyHarnessEvents(
      { id: "s", blocks: [{ id: "u", role: "user", text: "Research it" }] } as unknown as Session,
      replay(),
    );
    const items = groupAnteTurnItems(session.blocks);
    const last = items.at(-1);
    expect(last).toMatchObject({ type: "block", block: { role: "assistant", text: FINAL } });
    // No reasoning row is left dangling under the answer.
    expect(session.blocks.at(-1)).toMatchObject({ role: "assistant", text: FINAL });
  });
});
