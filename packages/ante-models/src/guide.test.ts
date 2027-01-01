import { modelGuide } from "./guide";
import type { ModelEntry } from "./types";

const FULL: ModelEntry = {
  id: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  provider: "anthropic",
  summary: "Deep reasoning for hard code",
  description: "A synthetic test entry.",
  bestFor: ["architecture", "code-review"],
  cautions: ["Slow", "Expensive on long runs."],
  input: ["text", "image"],
  contextWindow: 1_000_000,
  costTier: 4,
  sources: ["https://example.com/a"],
  reviewed: "2026-12-14",
};

const BARE: ModelEntry = {
  id: "glm-5.2-fast",
  name: "GLM 5.2 Fast",
  provider: "zhipu",
  summary: "Quick, cheap edits.",
  description: "A synthetic test entry.",
  bestFor: ["subagent"],
  cautions: [],
  input: ["text"],
  sources: ["https://example.com/b"],
  reviewed: "2026-12-14",
};

describe("modelGuide", () => {
  test("one line per entry, every part present", () => {
    expect(modelGuide([FULL, BARE]).split("\n")).toEqual([
      "claude-opus-5-5 — Claude Opus 5.5: Deep reasoning for hard code. Best for: architecture, code-review. Cautions: Slow; Expensive on long runs. Cost: $$$$. Context: 1M.",
      "glm-5.2-fast — GLM 5.2 Fast: Quick, cheap edits. Best for: subagent.",
    ]);
  });

  test("context sizes read naturally", () => {
    expect(modelGuide([{ ...BARE, contextWindow: 200_000 }])).toMatch(/Context: 200K\.$/);
    expect(modelGuide([{ ...BARE, contextWindow: 1_500_000 }])).toMatch(/Context: 1\.5M\.$/);
  });

  test("empty input gives an empty guide", () => {
    expect(modelGuide([])).toBe("");
  });
});
