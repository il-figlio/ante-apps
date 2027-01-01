import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelEntry } from "@ante/models";
import { setModelRegistryForTests } from "../../sessions/model/models";
import {
  completeOrchestrationProposal,
  completeOrRepairOrchestrationProposal,
  orchestrationRepairPrompt,
  orchestrationPlanningPrompt,
  proposalBlock,
  proposalMarkdown,
  validateOrchestrationSettings,
  validateProposedTasks,
  type OrchestrationProposal,
} from "./orchestrationPlan";
import { newSession } from "../../sessions/model/session";
import { sanitizeSessionForPersist } from "../../sessions/data/sessionStore";
import { stopStreaming } from "../../../integrations/harness/core/apply";

const draft: OrchestrationProposal = {
  version: 1,
  leadId: "lead",
  cwd: "/repo",
  request: "Build settings",
  author: { harness: "claude", model: "claude:test", name: "Lead" },
  settings: {
    choices: [{ harness: "codex", model: "codex:test", name: "Worker" }],
    maxWorkers: 2,
  },
  status: "planning",
  title: "Planning",
  summary: "",
  tasks: [],
};
const task = {
  id: "ui",
  title: "Settings UI",
  prompt: "Build the view",
  harness: "codex",
  model: "codex:test",
  files: ["src/settings"],
  dependsOn: [],
};
const payload = {
  title: "Settings",
  summary: "Build the view, then validate",
  tasks: [task],
};

describe("orchestration proposals", () => {
  it("recovers an omitted harness from an exact, unambiguous catalog model without another turn", async () => {
    const repair = vi.fn();
    const result = await completeOrRepairOrchestrationProposal(
      draft,
      JSON.stringify({ ...payload, tasks: [{ ...task, harness: undefined }] }),
      repair,
      () => true,
    );
    expect(result.status).toBe("ready");
    expect(result.tasks[0].harness).toBe("codex");
    expect(repair).not.toHaveBeenCalled();
    expect(result.response).toBeUndefined();
  });

  it("never guesses ambiguous harnesses or replaces an explicit unavailable choice", () => {
    const settings = {
      ...draft.settings,
      choices: [
        { harness: "codex" as const, model: "shared", name: "One" },
        { harness: "opencode" as const, model: "shared", name: "Two" },
      ],
    };
    expect(() =>
      validateProposedTasks(
        [{ ...task, model: "shared", harness: undefined }],
        settings,
      ),
    ).toThrow("a harness for assignment 1 (ui)");
    expect(() =>
      validateProposedTasks([{ ...task, harness: "opencode" }], draft.settings),
    ).toThrow("outside the available catalog");
    expect(() =>
      validateProposedTasks(
        [{ ...task, model: "unknown", harness: undefined }],
        settings,
      ),
    ).toThrow("available catalog");
  });

  it("repairs malformed output once with the failed response, exact error and catalog", async () => {
    const invalid = JSON.stringify({
      ...payload,
      tasks: [{ ...task, model: "unknown" }],
    });
    const repair = vi.fn(async () => JSON.stringify(payload));
    const result = await completeOrRepairOrchestrationProposal(
      draft,
      invalid,
      repair,
      () => true,
    );
    expect(result.status).toBe("ready");
    expect(repair).toHaveBeenCalledOnce();
    const prompt = repair.mock.calls[0][0];
    expect(prompt).toContain("assignment 1 (ui)");
    expect(prompt).toContain(invalid);
    expect(prompt).toContain("do not inspect the project again or run tools");
    expect(prompt).toContain('"model":"codex:test"');
  });

  it("stops after one unsuccessful repair and retains its response for manual retry", async () => {
    const repair = vi.fn(async () => "Still invalid");
    const result = await completeOrRepairOrchestrationProposal(
      draft,
      "Invalid",
      repair,
      () => true,
    );
    expect(repair).toHaveBeenCalledOnce();
    expect(result.status).toBe("invalid");
    expect(result.tasks).toEqual([]);
    expect(result.response).toBe("Still invalid");
    expect(orchestrationRepairPrompt(result)).toContain("Still invalid");
  });

  it("does not spend a repair turn after cancellation or retry a failed provider", async () => {
    const repair = vi.fn(async () => {
      throw new Error("Provider unavailable");
    });
    const result = await completeOrRepairOrchestrationProposal(
      draft,
      "Invalid",
      repair,
      () => false,
    );
    expect(result.status).toBe("invalid");
    expect(repair).not.toHaveBeenCalled();
    await expect(
      completeOrRepairOrchestrationProposal(
        draft,
        "Invalid",
        repair,
        () => true,
      ),
    ).rejects.toThrow("Provider unavailable");
    expect(repair).toHaveBeenCalledOnce();
  });

  it("prompts the current lead with the available model catalog and no execution authority", () => {
    const prompt = orchestrationPlanningPrompt(
      draft.request,
      draft.settings,
      draft.cwd,
    );
    expect(prompt).toContain("do not edit files, start workers");
    expect(prompt).toContain('"model":"codex:test"');
    expect(prompt).toContain("until the user confirms");
    expect(prompt).toContain("<ante_proposal>");
    expect(prompt).toContain("fewest useful tasks");
    expect(prompt).toContain("Do not ask the user to assemble a team");
    expect(prompt).toContain("disjoint files");
    expect(prompt).toContain("acceptance checks");
    expect(prompt).toContain('exact checkout root is "/repo"');
    expect(prompt).toContain("returned without the root prefix");
  });
  it("turns the lead's structured response into a ready card without changing the discovered catalog", () => {
    const result = completeOrchestrationProposal(
      draft,
      `Commentary\n<ante_proposal>${JSON.stringify({ ...payload, settings: { choices: [] } })}</ante_proposal>`,
    );
    expect(result.status).toBe("ready");
    // Without rules, a model no other source explains is the lead's choice.
    expect(result.tasks).toEqual(payload.tasks.map((t) => ({ ...t, decidedBy: "lead" })));
    expect(result.settings).toEqual(draft.settings);
    expect(result.author).toEqual(draft.author);
  });
  it("validates discovered paths against the proposal's concrete worktree", () => {
    const worktreeDraft = {
      ...draft,
      checkoutCwd: "/repo-worktrees/feature",
    };
    const result = completeOrchestrationProposal(
      worktreeDraft,
      JSON.stringify({
        ...payload,
        tasks: [
          {
            ...task,
            files: ["/repo-worktrees/feature/src/settings"],
          },
        ],
      }),
    );
    expect(result.status).toBe("ready");
    expect(result.tasks[0].files).toEqual(["src/settings"]);
    expect(orchestrationRepairPrompt(worktreeDraft)).toContain(
      'exact checkout root is "/repo-worktrees/feature"',
    );
  });
  it("accepts fenced JSON and rejects prose or a model outside the available catalog", () => {
    expect(
      completeOrchestrationProposal(
        draft,
        "```json\n" + JSON.stringify(payload) + "\n```",
      ).status,
    ).toBe("ready");
    expect(
      completeOrchestrationProposal(draft, "I will implement it now").status,
    ).toBe("invalid");
    const invalid = completeOrchestrationProposal(
      draft,
      JSON.stringify({
        ...payload,
        tasks: [{ ...task, model: "codex:unselected" }],
      }),
    );
    expect(invalid.status).toBe("invalid");
    expect(invalid.error).toContain("available catalog");
    expect(invalid.tasks).toEqual([]);
  });
  it("validates cycles, unknown dependencies and path escapes before execution", () => {
    const settings = draft.settings;
    expect(() =>
      validateProposedTasks([{ ...task, dependsOn: ["ui"] }], settings),
    ).toThrow("cycle");
    expect(() =>
      validateProposedTasks([{ ...task, dependsOn: ["missing"] }], settings),
    ).toThrow("unknown assignment");
    expect(() =>
      validateProposedTasks([{ ...task, files: ["../outside"] }], settings),
    ).toThrow('Assignment "ui" has invalid file scope "../outside"');
    expect(() => validateProposedTasks([task, task], settings)).toThrow(
      "unique",
    );
    expect(
      validateProposedTasks(
        [
          { ...task, dependsOn: ["data"] },
          { ...task, id: "data" },
        ],
        settings,
      ),
    ).toHaveLength(2);
  });
  it("rebases absolute scopes inside the checkout and identifies outside scopes", () => {
    expect(
      validateProposedTasks(
        [
          {
            ...task,
            files: [
              "/repo/src/settings",
              "src/settings",
              "/repo",
              "./src/shared",
            ],
          },
        ],
        draft.settings,
        draft.cwd,
      )[0].files,
    ).toEqual(["src/settings", ".", "src/shared"]);
    expect(() =>
      validateProposedTasks(
        [{ ...task, files: ["/repo-other/src"] }],
        draft.settings,
        draft.cwd,
      ),
    ).toThrow(
      'Assignment "ui" uses file scope "/repo-other/src" outside the selected checkout "/repo"',
    );
  });
  it("rebases Windows scopes case-insensitively with portable separators", () => {
    expect(
      validateProposedTasks(
        [
          {
            ...task,
            files: ["c:\\work\\repo\\src\\settings", "C:\\Work\\Repo"],
          },
        ],
        draft.settings,
        "C:\\Work\\Repo",
      )[0].files,
    ).toEqual(["src/settings", "."]);
    expect(() =>
      validateProposedTasks(
        [{ ...task, files: ["C:src\\settings"] }],
        draft.settings,
        "C:\\Work\\Repo",
      ),
    ).toThrow('Assignment "ui" has invalid file scope "C:src\\settings"');
  });
  it("keeps an explicitly selected worker effort and rejects malformed settings", () => {
    expect(
      validateProposedTasks(
        [
          {
            ...task,
            modelSettings: { reasoningEffort: "xhigh" },
          },
        ],
        draft.settings,
      )[0].modelSettings,
    ).toEqual({ reasoningEffort: "xhigh" });
    expect(() =>
      validateProposedTasks(
        [{ ...task, modelSettings: { reasoningEffort: 42 } }],
        draft.settings,
      ),
    ).toThrow("model settings");
  });
  it("keeps model edits and assignments through persistence", () => {
    const proposal = completeOrchestrationProposal(
      draft,
      JSON.stringify(payload),
    );
    proposal.tasks[0].prompt = "User edited the instructions";
    const session = {
      ...newSession("claude", "/repo"),
      blocks: [proposalBlock("proposal", proposal)],
    };
    expect(sanitizeSessionForPersist(session).blocks[0].orchestration).toEqual(
      proposal,
    );
  });
  it("makes interrupted planning non-executable on stop and reload", () => {
    const session = {
      ...newSession("claude", "/repo"),
      busy: true,
      blocks: [proposalBlock("proposal", draft)],
    };
    expect(stopStreaming(session).blocks[0].orchestration?.status).toBe(
      "invalid",
    );
    expect(
      sanitizeSessionForPersist(session).blocks[0].orchestration?.status,
    ).toBe("invalid");
  });
});

describe("model routing rules in Delegate plans", () => {
  const worker = { harness: "codex" as const, model: "codex:fast", name: "Fast" };
  const strong = { harness: "claude" as const, model: "claude:strong", name: "Strong" };
  const base = {
    maxWorkers: 2,
    choices: [worker, strong, { harness: "claude" as const, model: "claude:test", name: "Lead" }],
    defaultWorker: { harness: "codex" as const, model: "codex:fast", modelSettings: {} },
  };
  const routed = {
    ...draft,
    settings: validateOrchestrationSettings({
      ...base,
      composer: { harness: "claude", model: "claude:test" },
      routingRules: "  Tests: codex:fast. Schema work: opus-9.  ",
    }),
  };
  const plan = (tasks: unknown[]) => JSON.stringify({ ...payload, tasks });

  it("leaves the lead's prompt exactly as before when there are no rules", () => {
    const before = validateOrchestrationSettings(base);
    const after = validateOrchestrationSettings({ ...base, composer: { harness: "claude", model: "claude:test" }, routingRules: "   " });
    expect(after.routingRules).toBeUndefined();
    expect(orchestrationPlanningPrompt("Build it", after, "/repo")).toBe(orchestrationPlanningPrompt("Build it", before, "/repo"));
    expect(orchestrationPlanningPrompt("Build it", before, "/repo")).not.toContain("decidedBy");
  });

  it("gives the lead the rules, the order and the decidedBy field when rules are set", () => {
    expect(routed.settings.routingRules).toBe("Tests: codex:fast. Schema work: opus-9.");
    const prompt = orchestrationPlanningPrompt("Build it", routed.settings, "/repo");
    expect(prompt).toContain("<routing_rules>\nTests: codex:fast. Schema work: opus-9.\n</routing_rules>");
    expect(prompt).toContain("It is step (3) of the model routing order below.");
    expect(prompt).toContain('"decidedBy":"request | rules | roster | composer"');
    expect(prompt.indexOf("<routing_rules>")).toBeLessThan(prompt.indexOf("<available_models>"));
  });

  it("labels each task by the source that decided it, correcting claims that do not hold", () => {
    const result = completeOrchestrationProposal(
      { ...routed, request: "Build settings; use Strong for the schema" },
      plan([
        { ...task, id: "schema", harness: "claude", model: "claude:strong", decidedBy: "request" },
        { ...task, id: "tests", harness: "codex", model: "codex:fast", decidedBy: "rules" },
        { ...task, id: "docs", harness: "codex", model: "codex:fast", decidedBy: "composer" },
      ]),
    );
    expect(result.status).toBe("ready");
    expect(result.tasks.map((t) => [t.id, t.decidedBy])).toEqual([
      ["schema", "request"],
      ["tests", "rules"],
      ["docs", "roster"],
    ]);
    expect(result.tasks[2].decisionNote).toMatch(/composer's model, but this is not it/);
    expect(proposalMarkdown(result)).toContain("codex · Fast (Routing rules)");
  });

  it("refuses a model the rules name but the catalog lacks, and the repair falls back with a note", async () => {
    const unavailable = plan([{ ...task, harness: "claude", model: "claude:opus-9", decidedBy: "rules" }]);
    const first = completeOrchestrationProposal(routed, unavailable);
    expect(first.status).toBe("invalid");
    expect(first.error).toContain("outside the available catalog: claude / claude:opus-9");
    expect(first.error).toContain("use the next source in the routing order");
    expect(orchestrationRepairPrompt(first)).toContain("use the next source in the routing order");

    const repaired = await completeOrRepairOrchestrationProposal(
      routed,
      unavailable,
      async () =>
        plan([{ ...task, harness: "codex", model: "codex:fast", decidedBy: "roster", decisionNote: "The rules ask for opus-9, which is not connected." }]),
      () => true,
    );
    expect(repaired.status).toBe("ready");
    expect(repaired.tasks[0]).toMatchObject({
      model: "codex:fast",
      decidedBy: "roster",
      decisionNote: "The rules ask for opus-9, which is not connected.",
    });
  });

  it("keeps a stored label (including the user's edit) when a card is re-validated", () => {
    const tasks = validateProposedTasks(
      [{ ...task, decidedBy: "user" }, { ...task, id: "two", decidedBy: "nonsense" }],
      { ...routed.settings, choices: [...routed.settings.choices, { harness: "codex", model: "codex:test", name: "Worker" }] },
      "/repo",
    );
    expect(tasks[0].decidedBy).toBe("user");
    expect(tasks[1].decidedBy).toBeUndefined();
  });

  it("rejects rules that are not text", () => {
    expect(() => validateOrchestrationSettings({ ...base, routingRules: ["x"] })).toThrow("Routing rules must be text");
  });
});


describe("model guide in the planning prompt", () => {
  const entry = (id: string, extra: Partial<ModelEntry> = {}): ModelEntry => ({
    id,
    name: id,
    provider: "openai",
    summary: `Summary of ${id}`,
    description: "Synthetic test entry.",
    bestFor: ["implementation"],
    cautions: [],
    input: ["text"],
    sources: ["https://example.com/models"],
    reviewed: "2026-12-14",
    ...extra,
  });
  const OPUS = entry("claude-opus-5-5", { name: "Claude Opus 5.5", provider: "anthropic", bestFor: ["architecture"], costTier: 4 });
  const SOL = entry("gpt-6.1-sol", { name: "GPT-6.1 Sol", cautions: ["Terse"], costTier: 2 });
  const NOT_IN_CATALOG = entry("gemini-9-ultra", { provider: "google" });
  const settings = validateOrchestrationSettings({
    maxWorkers: 2,
    choices: [
      { harness: "claude", model: "claude:opus-5-5", name: "Claude Opus 5.5" },
      // The same model through an Ante account: one guide line, not two.
      { harness: "ante", model: "ante:anthropic~work~claude-opus-5-5", name: "Claude Opus 5.5" },
      { harness: "codex", model: "codex:gpt-6.1-sol", name: "gpt-6.1-sol" },
      { harness: "codex", model: "codex:gpt-6.1-sol-pro", name: "gpt-6.1-sol-pro" },
      { harness: "codex", model: "codex:unlisted", name: "Unlisted" },
    ],
  });

  afterEach(() => setModelRegistryForTests());

  it("lists only the catalog's models, once each, after the catalog", () => {
    setModelRegistryForTests([NOT_IN_CATALOG, SOL, OPUS]);
    const prompt = orchestrationPlanningPrompt("Build it", settings, "/repo");
    const guide = /<model_guide>\n([\s\S]*?)\n<\/model_guide>/.exec(prompt)?.[1];
    expect(guide?.split("\n")).toEqual([
      "claude-opus-5-5 — Claude Opus 5.5: Summary of claude-opus-5-5. Best for: architecture. Cost: $$$$.",
      "gpt-6.1-sol — GPT-6.1 Sol: Summary of gpt-6.1-sol. Best for: implementation. Cautions: Terse. Cost: $$.",
    ]);
    expect(prompt).not.toContain("gemini-9-ultra");
    expect(prompt.indexOf("</available_models>")).toBeLessThan(prompt.indexOf("<model_guide>\n"));
    expect(prompt.indexOf("</model_guide>")).toBeLessThan(prompt.indexOf("<user_request>"));
  });

  it("points the lead at the guide instead of forbidding all capability claims", () => {
    setModelRegistryForTests([OPUS]);
    const prompt = orchestrationPlanningPrompt("Build it", settings, "/repo");
    expect(prompt).not.toContain("do not invent model capabilities or prices");
    expect(prompt).toContain("from <model_guide>");
    expect(prompt).toContain("for catalog models the guide does not describe, do not invent capabilities or prices");
  });

  it("omits the block when no catalog model has an entry, and keeps the choices unchanged", () => {
    setModelRegistryForTests([NOT_IN_CATALOG]);
    const prompt = orchestrationPlanningPrompt("Build it", settings, "/repo");
    expect(prompt).not.toContain("</model_guide>");
    expect(prompt).toContain(`<available_models>\n${JSON.stringify(settings.choices)}\n</available_models>`);
  });
});
