import { describe, expect, it } from "vitest";
import type { Block } from "./session";
import { anteWorkStatus } from "./anteWorkStatus";

const tool = (kind: string): Block => ({
  id: kind,
  role: "tool",
  text: "Private activity details",
  tool: { kind, status: "in_progress" },
});

describe("Ante work status", () => {
  it("stops naming a command as running once it has a result", () => {
    const stopped = { ...tool("shell"), tool: { kind: "shell", status: "failed", detail: "Denied" } };
    expect(anteWorkStatus([stopped], true).label).toBe("Tool denied");
    expect(anteWorkStatus([{ ...tool("shell"), tool: { kind: "shell", status: "completed" } }], true).label).not.toContain("Running");
  });
  it.each([
    ["shell", "Running command…"],
    ["edit", "Editing file…"],
    ["search", "Exploring project…"],
    ["read", "Reading file…"],
    ["agent", "Running agent…"],
    ["other", "Using tool…"],
  ])("uses a short label for %s work", (kind, label) => {
    expect(anteWorkStatus([tool(kind)], true).label).toBe(label);
  });

  it("follows the latest narration and varies labels between messages, not chunks", () => {
    const first: Block = {
      id: "first",
      role: "assistant",
      text: "Private progress note",
      streaming: true,
    };
    const firstStatus = anteWorkStatus([tool("shell"), first], true);
    expect(firstStatus.label).toBe("Thinking…");
    expect(
      anteWorkStatus(
        [tool("shell"), { ...first, text: `${first.text} with another chunk` }],
        true,
      ),
    ).toEqual(firstStatus);
    expect(
      anteWorkStatus(
        [
          first,
          tool("shell"),
          { id: "second", role: "reasoning", text: "Private reasoning" },
        ],
        true,
      ).label,
    ).toBe("Pondering…");
  });

  it("prioritizes an unresolved approval over later narration", () => {
    expect(
      anteWorkStatus(
        [
          { ...tool("edit"), approval: { requestId: 1 } },
          { id: "note", role: "assistant", text: "Waiting" },
        ],
        true,
      ).label,
    ).toBe("Waiting for approval…");
  });

  it("keeps the finished summary and failed delegation visible", () => {
    expect(
      anteWorkStatus([tool("shell"), { ...tool("shell"), id: "second" }], false)
        .label,
    ).toBe("Ran 2 commands");
    const failed = {
      ...tool("agent"),
      tool: { kind: "agent", status: "failed" },
    };
    expect(anteWorkStatus([failed], false).label).toBe("Subagent failed");
  });
});
