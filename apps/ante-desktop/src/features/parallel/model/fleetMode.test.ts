import { describe, expect, it } from "vitest";
import {
  fleetChipLabel,
  setFleetCount,
  switchFleetKind,
  SINGLE_FLEET,
} from "./fleetMode";
import {
  clampWorkerBudget,
  orchestrationPlanningPrompt,
  validateOrchestrationSettings,
  validateProposedTasks,
} from "../../orchestration/model/orchestrationPlan";

describe("fleet chip", () => {
  it("labels each mode", () => {
    expect(fleetChipLabel(SINGLE_FLEET)).toBe("Single");
    expect(fleetChipLabel({ kind: "parallel", count: 3 })).toBe("Parallel ×3");
    expect(fleetChipLabel({ kind: "delegate", workers: 4 })).toBe(
      "Delegate · 4 workers",
    );
    expect(fleetChipLabel({ kind: "delegate", workers: 1 })).toBe(
      "Delegate · 1 worker",
    );
  });
  it("keeps a sensible count when switching", () => {
    expect(switchFleetKind(SINGLE_FLEET, "parallel")).toEqual({
      kind: "parallel",
      count: 3,
    });
    expect(
      switchFleetKind({ kind: "delegate", workers: 1 }, "parallel"),
    ).toEqual({ kind: "parallel", count: 2 });
    expect(setFleetCount({ kind: "parallel", count: 3 }, 9)).toEqual({
      kind: "parallel",
      count: 6,
    });
  });
});

describe("Delegate worker budget", () => {
  const choices = [{ harness: "codex", model: "m", name: "M" }];
  it("clamps to 1-6", () => {
    expect(clampWorkerBudget(0)).toBe(1);
    expect(clampWorkerBudget(9)).toBe(6);
    expect(clampWorkerBudget(4)).toBe(4);
    expect(clampWorkerBudget(undefined)).toBe(2);
  });
  it("validates 1-6 and rejects the rest", () => {
    for (const n of [1, 6])
      expect(validateOrchestrationSettings({ maxWorkers: n, choices }).maxWorkers).toBe(n);
    for (const n of [0, 7, 2.5])
      expect(() => validateOrchestrationSettings({ maxWorkers: n, choices })).toThrow(
        "Choose 1 to 6 parallel workers",
      );
  });
});

describe("Council run mode (G-11)", () => {
  it("labels, switches and clamps like Parallel", () => {
    expect(fleetChipLabel({ kind: "council", count: 4 })).toBe("Council ×4");
    expect(switchFleetKind({ kind: "parallel", count: 5 }, "council")).toEqual({
      kind: "council",
      count: 5,
    });
    expect(switchFleetKind({ kind: "delegate", workers: 1 }, "council")).toEqual({
      kind: "council",
      count: 2,
    });
    expect(setFleetCount({ kind: "council", count: 3 }, 1)).toEqual({
      kind: "council",
      count: 2,
    });
  });
});

describe("Delegate default worker (G-10)", () => {
  const choices = [
    { harness: "claude", model: "opus", name: "Opus" },
    { harness: "codex", model: "gpt-5", name: "GPT-5" },
  ];
  const worker = { harness: "codex", model: "gpt-5", modelSettings: { reasoningEffort: "high" } };
  it("keeps a default worker that is in the catalog and drops one that is not", () => {
    expect(
      validateOrchestrationSettings({ maxWorkers: 2, choices, defaultWorker: worker }).defaultWorker,
    ).toEqual(worker);
    expect(
      validateOrchestrationSettings({
        maxWorkers: 2,
        choices,
        defaultWorker: { ...worker, model: "gone" },
      }).defaultWorker,
    ).toBeUndefined();
    expect("defaultWorker" in validateOrchestrationSettings({ maxWorkers: 2, choices })).toBe(false);
  });
  it("tells the lead about it and gives matching tasks its settings unless overridden", () => {
    const settings = validateOrchestrationSettings({ maxWorkers: 2, choices, defaultWorker: worker });
    expect(orchestrationPlanningPrompt("do it", settings, "/repo")).toContain(
      'The user chose a default worker: harness "codex", model "gpt-5", model settings {"reasoningEffort":"high"}',
    );
    expect(orchestrationPlanningPrompt("do it", { maxWorkers: 2, choices: settings.choices }, "/repo")).not.toContain(
      "default worker",
    );
    const task = { id: "t1", title: "T", prompt: "P", files: ["src"], dependsOn: [] };
    const [inherited, overridden, other] = validateProposedTasks(
      [
        { ...task, harness: "codex", model: "gpt-5" },
        { ...task, id: "t2", harness: "codex", model: "gpt-5", modelSettings: { reasoningEffort: "low" } },
        { ...task, id: "t3", harness: "claude", model: "opus" },
      ],
      settings,
      "/repo",
    );
    expect(inherited.modelSettings).toEqual({ reasoningEffort: "high" });
    expect(overridden.modelSettings).toEqual({ reasoningEffort: "low" });
    expect(other.modelSettings).toBeUndefined();
  });
});
