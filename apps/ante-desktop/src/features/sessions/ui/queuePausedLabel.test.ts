import { describe, expect, it } from "vitest";
import { queuePausedLabel } from "./MessageQueue";

describe("queuePausedLabel", () => {
  it("says who paused the queue, and never blames the user for a crash", () => {
    expect(queuePausedLabel("interrupted")).toBe("Queue paused because you interrupted");
    expect(queuePausedLabel("harness")).toBe("Queue paused: Ante restarted mid-turn");
    expect(queuePausedLabel("error")).toMatch(/last turn failed/);
    expect(queuePausedLabel(undefined)).toBe("Queue paused");
    expect(queuePausedLabel("harness", "messages")).toBe("Messages paused");
  });
});
