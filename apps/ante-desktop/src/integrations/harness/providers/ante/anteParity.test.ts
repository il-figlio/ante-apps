import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../../core/types";
import {
  ANTE_TOOLS_WITHHELD,
  AnteEventMapper,
  buildQuestionResponse,
  buildResumeSession,
  buildStartSession,
  type AnteMapped,
} from "./anteProtocol";

// Synthetic `ante serve --stdio` protocol scenarios. All IDs, messages, paths,
// tool data and usage values are invented for these tests.
function fixture(name: string): Record<string, unknown>[] {
  const path = new URL(`./fixtures/${name}`, import.meta.url);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => (JSON.parse(line) as { event: Record<string, unknown> }).event);
}

function play(mapper: AnteEventMapper, events: Record<string, unknown>[]) {
  const mapped: AnteMapped[] = [];
  for (const event of events) mapped.push(mapper.map(event));
  return { mapped, events: mapped.flatMap((m) => m.events) };
}

const of = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) =>
  events.filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === type);

describe("TodoWrite becomes a task list", () => {
  it("emits an authoritative snapshot per call and no tool rows", () => {
    const { events } = play(new AnteEventMapper(), fixture("todo-plan.jsonl"));
    const lists = of(events, "tasks.updated");
    expect(lists).toHaveLength(2);
    expect(lists[0].authoritative).toBe(true);
    expect(lists[0].items.map((i) => [i.text, i.status])).toEqual([
      ["item A", "in_progress"],
      ["item B", "pending"],
    ]);
    expect(lists[1].items.map((i) => i.status)).toEqual(["completed", "pending"]);
    expect(of(events, "tool.started")).toHaveLength(0);
    expect(of(events, "tool.updated")).toHaveLength(0);
  });
});

describe("sub-agent progress", () => {
  const { events } = play(new AnteEventMapper(), fixture("subagents.jsonl"));
  const A = "call_synthetic_docs";
  const B = "call_synthetic_tests";

  it("routes progress to agent.step on the parent Agent call, not the reply", () => {
    const steps = of(events, "agent.step");
    expect(steps.every((s) => s.callId === A || s.callId === B)).toBe(true);
    const first = steps.find((s) => s.callId === A && s.status === "in_progress");
    expect(first).toMatchObject({ kind: "tool", toolKind: "read" });
    expect(first?.text).toBe("Read /tmp/synthetic-project/AGENTS.md");
    // The sub-agent's tool progress never leaks into the main reply text.
    const reply = of(events, "message.delta").map((e) => e.text).join("");
    expect(reply).not.toMatch(/Glob\(|Read\(/);
    expect(of(events, "tool.updated").some((e) => e.detail?.startsWith("Read("))).toBe(false);
  });

  it("closes each step when the next arrives and keeps the report as the last step", () => {
    const steps = of(events, "agent.step").filter((s) => s.callId === A);
    const ids = steps.map((s) => s.stepId);
    expect(new Set(ids).size).toBeLessThan(ids.length); // repeats merge: in_progress then completed
    expect(steps.some((s) => s.status === "completed")).toBe(true);
    expect(steps.at(-1)).toMatchObject({ stepId: `${A}:report`, kind: "message" });
  });

  it("does not repeat the report as the parent row's detail", () => {
    const ended = of(events, "tool.updated").filter((e) => e.callId === A);
    expect(ended).toHaveLength(1);
    expect(ended[0].status).toBe("completed");
    expect(ended[0].detail).toBeUndefined();
  });

  it("keeps the context gauge to the main agent and sums turn usage", () => {
    const contexts = of(events, "context");
    // Sub-agent UsageUpdate frames carry no `context`.
    expect(contexts).toHaveLength(5);
    expect(contexts.every((c) => c.window === 272000)).toBe(true);
    const metrics = of(events, "turn.metrics");
    const last = metrics.at(-1)!;
    expect(last.inputTokens).toBeGreaterThan(contexts.at(-1)!.used!);
    expect(last.cacheHitPercent).toBeGreaterThan(0);
  });
});

describe("ExtensionRefreshed", () => {
  const refreshes = fixture("subagents.jsonl").filter((e) => "ExtensionRefreshed" in e);
  it("does not turn a list of available servers into transcript activity", () => {
    expect(refreshes.length).toBeGreaterThan(1);
    expect(play(new AnteEventMapper(), refreshes).events).toEqual([]);
  });

  it("shows the restriction once when applicable, without listing server names", () => {
    const mapper = new AnteEventMapper();
    mapper.asksFirst = true;
    expect(mapper.map({ ExtensionRefreshed: { mcp_servers: [{}, null] } }).events).toEqual([]);
    expect(play(mapper, refreshes).events).toEqual([
      { type: "status", key: "ante.mcp", text: ANTE_TOOLS_WITHHELD },
    ]);
    expect(ANTE_TOOLS_WITHHELD).toContain("off in this mode");
    expect(ANTE_TOOLS_WITHHELD).not.toMatch(/files|browser|notes|command|args/);
  });
});

describe("AskUser round trip", () => {
  const events = fixture("ask-user.jsonl");
  const pause = events.find((e) => "TurnPause" in e)!;

  it("turns the question pause into question.asked", () => {
    const mapper = new AnteEventMapper();
    const { events: mapped } = play(mapper, events.slice(0, events.indexOf(pause) + 1));
    const asked = of(mapped, "question.asked");
    expect(asked).toHaveLength(1);
    expect(asked[0].callId).toBe("call_synthetic_color");
    expect(asked[0].questions[0]).toMatchObject({
      prompt: "Pick a color",
      multiSelect: false,
    });
    expect(asked[0].questions[0].options.map((o) => o.label)).toEqual(["Red", "Blue"]);
  });

  it("answers with QuestionResponse { Answered: [{ selected }] }", () => {
    const mapper = new AnteEventMapper();
    const { events: mapped } = play(mapper, events.slice(0, events.indexOf(pause) + 1));
    const asked = of(mapped, "question.asked")[0];
    const red = asked.questions[0].options.find((o) => o.label === "Red")!;
    const result = mapper.answer(asked.requestId, {
      kind: "answered",
      answers: { [asked.questions[0].id]: [red.id] },
    });
    expect(result.events).toEqual([
      { type: "question.resolved", requestId: asked.requestId, decision: "answered" },
    ]);
    const sent = (events.find((e) => "TurnPause" in e) as any).TurnPause;
    expect(result.op).toEqual({
      QuestionResponse: {
        turn_id: sent.turn_id,
        tool_use_id: sent.reason.Question.tool_use_id,
        reply: { Answered: [{ selected: ["Red"] }] },
      },
    });
  });

  it("passes a typed answer through as a label and a skip as Dismissed", () => {
    const mapper = new AnteEventMapper();
    const { events: mapped } = play(mapper, events.slice(0, events.indexOf(pause) + 1));
    const asked = of(mapped, "question.asked")[0];
    const skipped = mapper.answer(asked.requestId, { kind: "skipped" });
    expect(skipped.events[0]).toMatchObject({ decision: "skipped" });
    expect(JSON.stringify(skipped.op)).toContain('"reply":"Dismissed"');
    expect(mapper.answer(asked.requestId, { kind: "skipped" }).op).toBeUndefined();

    const q = asked.questions[0];
    expect(
      buildQuestionResponse("t", "u", [q], {
        kind: "answered",
        answers: {},
        custom: { [q.id]: "teal" },
      }),
    ).toMatchObject({
      QuestionResponse: { reply: { Answered: [{ selected: ["teal"] }] } },
    });
  });

  it("dismisses an open question on cancel and clears it at turn end", () => {
    const cancelled = new AnteEventMapper();
    play(cancelled, events.slice(0, events.indexOf(pause) + 1));
    const { events: out, ops } = cancelled.denyAll();
    expect(out[0]).toMatchObject({ type: "question.resolved", decision: "cancelled" });
    expect(JSON.stringify(ops)).toContain("Dismissed");

    const ended = new AnteEventMapper();
    play(ended, events.slice(0, events.indexOf(pause) + 1));
    const { events: after } = play(ended, [
      { TurnEnd: { turn_id: "t", status: "Completed", steps: 1 } },
    ]);
    expect(of(after, "question.resolved")[0].decision).toBe("cancelled");
  });
});

describe("usage limits", () => {
  it("reports usage.limited before a rate-limited turn fails", () => {
    const { events, mapped } = play(new AnteEventMapper(), [
      {
        TurnEnd: {
          turn_id: "t",
          status: { Error: { kind: "rate_limited", headline: "Rate limited", details: ["Try again later"] } },
          steps: 0,
        },
      },
    ]);
    expect(of(events, "usage.limited")).toHaveLength(1);
    expect(mapped[0].turnEnd?.status).toBe("error");
  });

  it("leaves other turn errors alone", () => {
    const { events } = play(new AnteEventMapper(), [
      { TurnEnd: { turn_id: "t", status: { Error: { kind: "oauth", headline: "Sign in", details: [] } } } },
    ]);
    expect(of(events, "usage.limited")).toHaveLength(0);
  });
});

describe("session ops (F-2)", () => {
  it("keeps AskUser enabled and turns TodoWrite on, for start and resume", () => {
    const start = (buildStartSession({ cwd: "/w", mode: "auto", target: {} }) as any).StartSession;
    expect(start.exclude_tools).toBeUndefined();
    expect(start.include_tools).toContain("TodoWrite");
    const resume = (buildResumeSession("ses_synthetic_resume", "auto") as any).ResumeSession;
    expect(resume.exclude_tools).toBeUndefined();
    expect(resume.include_tools).toContain("TodoWrite");
  });

  it("excludes AskUser for unattended sessions (automation, Parallel), start and resume", () => {
    const start = (buildStartSession({ cwd: "/w", mode: "auto", target: {}, unattended: true }) as any).StartSession;
    expect(start.exclude_tools).toEqual(["AskUser"]);
    expect(start.include_tools).toContain("TodoWrite");
    const resume = (buildResumeSession("ses_synthetic_resume", "auto", undefined, true) as any).ResumeSession;
    expect(resume.exclude_tools).toEqual(["AskUser"]);
  });

  it("sends the fixed rules as append_system_prompt only when there are some", () => {
    const withRules = (buildStartSession({
      cwd: "/w",
      mode: "auto",
      target: {},
      appendSystemPrompt: "Always end with PINEAPPLE.",
    }) as any).StartSession;
    expect(withRules.append_system_prompt).toBe("Always end with PINEAPPLE.");
    const without = (buildStartSession({
      cwd: "/w",
      mode: "auto",
      target: {},
      appendSystemPrompt: "  ",
    }) as any).StartSession;
    expect("append_system_prompt" in without).toBe(false);
  });
});
