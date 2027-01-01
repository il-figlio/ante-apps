import { describe, expect, it } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import { sessionInfoFrom } from "./useParallelBridge";

function withBlocks(blocks: Block[], extra: object = {}) {
  return { ...newSession("ante", "/repo"), busy: true, blocks, ...extra };
}
const tool = (detail: string, status = "running", extra: Partial<Block> = {}): Block => ({
  id: "t1",
  role: "tool",
  text: "",
  tool: { status, detail },
  ...extra,
});

describe("sessionInfoFrom activityKey", () => {
  it("changes as a tool streams detail or changes status", () => {
    const a = sessionInfoFrom(withBlocks([tool("a")])).activityKey;
    const b = sessionInfoFrom(withBlocks([tool("ab")])).activityKey;
    const c = sessionInfoFrom(withBlocks([tool("ab", "completed")])).activityKey;
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("changes with the latest agent step", () => {
    const run = (n: number) =>
      sessionInfoFrom(
        withBlocks([
          tool("x", "running", {
            agentRun: {
              name: "r",
              steps: Array.from({ length: n }, (_, i) => ({
                id: String(i),
                kind: "tool" as const,
                text: "s",
              })),
            },
          }),
        ]),
      ).activityKey;
    expect(run(1)).not.toBe(run(2));
  });

  it("flags a pending approval or question as awaiting input", () => {
    const approval = tool("x", "pending", { approval: { requestId: 1 } });
    expect(sessionInfoFrom(withBlocks([approval])).awaitingInput).toBe(true);
    expect(
      sessionInfoFrom(withBlocks([approval.approval ? { ...approval, approval: { requestId: 1, decided: "allow" } } : approval])).awaitingInput,
    ).toBe(false);
    expect(
      sessionInfoFrom(withBlocks([tool("x")], { pendingQuestion: { requestId: 2, questions: [] } })).awaitingInput,
    ).toBe(true);
  });
});

describe("sessionInfoFrom failure (I-1d)", () => {
  const user: Block = { id: "u", role: "user", text: "Pick a cache" };
  const status = (text: string): Block => ({ id: `s-${text}`, role: "system", text });
  const error = (text: string): Block => ({ id: `e-${text}`, role: "system", text, notice: "error" });

  it("does not report a status line such as MCP servers as the error", () => {
    const info = sessionInfoFrom(
      withBlocks([user, status("MCP servers: ante-desktop, github")], { busy: false }),
    );
    expect(info.failure).toBeUndefined();
    expect(info.hasReply).toBe(false);
  });

  it("reports a real error block after the status line", () => {
    const info = sessionInfoFrom(
      withBlocks(
        [user, status("MCP servers: ante-desktop"), error("Not signed in\nRun login")],
        { busy: false },
      ),
    );
    expect(info.failure).toBe("Not signed in");
  });

  it("clears an earlier turn's error on a new user turn", () => {
    const info = sessionInfoFrom(
      withBlocks([user, error("boom"), { ...user, id: "u2" }], { busy: false }),
    );
    expect(info.failure).toBeUndefined();
  });

  it("flags a pending tool approval separately from a question", () => {
    const approval = tool("x", "pending", { approval: { requestId: 7 } });
    expect(sessionInfoFrom(withBlocks([approval])).pendingApproval).toBe(true);
    expect(
      sessionInfoFrom(
        withBlocks([tool("x")], { pendingQuestion: { requestId: 2, questions: [] } }),
      ).pendingApproval,
    ).toBe(false);
  });
});
