import { describe, expect, it } from "vitest";
import {
  chooseDelegatedModel,
  runRoutingPromptLines,
  MAX_ROUTING_RULES_CHARS,
  namedInRequest,
  normalizeRoutingRules,
  resolveModelSource,
  routingCatalogHint,
  routingPromptLines,
  type RoutingContext,
} from "./modelRouting";

const fast = { harness: "codex", model: "gpt-6-mini" };
const strong = { harness: "claude", model: "claude-opus-5" };
const lead = { harness: "claude", model: "claude-sonnet-5" };
const choices = [
  { ...fast, name: "GPT-6 mini" },
  { ...strong, name: "Opus 5" },
  { ...lead, name: "Sonnet 5" },
];
const context = (over: Partial<RoutingContext> = {}): RoutingContext => ({
  request: "Add a settings page",
  rules: "",
  choices,
  composer: lead,
  ...over,
});

describe("routing rules text", () => {
  it("trims, normalizes line endings and caps; non-text is no rules", () => {
    expect(normalizeRoutingRules("  tests: fast\r\nmigrations: strong \n")).toBe(
      "tests: fast\nmigrations: strong",
    );
    expect(normalizeRoutingRules("   ")).toBe("");
    expect(normalizeRoutingRules(undefined)).toBe("");
    expect(normalizeRoutingRules(42)).toBe("");
    expect(normalizeRoutingRules("x".repeat(MAX_ROUTING_RULES_CHARS + 50))).toHaveLength(
      MAX_ROUTING_RULES_CHARS,
    );
  });

  it("adds nothing to the prompt when empty", () => {
    expect(routingPromptLines({ rules: "", composer: lead })).toEqual([]);
    expect(routingCatalogHint("")).toBe("");
  });

  it("states the order, the fallback for unavailable models, and the rules", () => {
    const lines = routingPromptLines({ rules: "tests: gpt-6-mini", defaultWorker: fast, composer: lead }).join("\n");
    expect(lines).toMatch(/\(1\) a model the user names.*\(2\) the user's routing rules.*\(3\) the default worker \(harness "codex", model "gpt-6-mini"\).*\(4\) your own model \(harness "claude", model "claude-sonnet-5"\)/s);
    expect(lines).toContain("not in <available_models>, skip that rule");
    expect(lines).toContain("<routing_rules>\ntests: gpt-6-mini\n</routing_rules>");
    expect(routingPromptLines({ rules: "x" }).join("\n")).toContain("none is set; skip this step");
  });
});

describe("a model named in the request", () => {
  it("matches the id or catalog name as a whole token", () => {
    expect(namedInRequest("Use gpt-6-mini for the tests.", fast, choices)).toBe(true);
    expect(namedInRequest("use GPT-6 MINI please", fast, choices)).toBe(true);
    expect(namedInRequest("Opus 5, then review", strong, choices)).toBe(true);
    // Not part of a longer id or word.
    expect(namedInRequest("use gpt-6-mini-high", fast, choices)).toBe(false);
    expect(namedInRequest("use claude-opus-5.1", strong, choices)).toBe(false);
    expect(namedInRequest("Add a settings page", fast, choices)).toBe(false);
  });
});

describe("where a task's model came from", () => {
  it("keeps a claim that holds", () => {
    expect(resolveModelSource({ ...strong, decidedBy: "request" }, context({ request: "use opus 5 for the schema" }))).toEqual({ decidedBy: "request" });
    expect(resolveModelSource({ ...fast, decidedBy: "rules" }, context({ rules: "tests: fast model" }))).toEqual({ decidedBy: "rules" });
    expect(resolveModelSource({ ...fast, decidedBy: "roster" }, context({ defaultWorker: fast }))).toEqual({ decidedBy: "roster" });
    expect(resolveModelSource({ ...lead, decidedBy: "composer" }, context())).toEqual({ decidedBy: "composer" });
    expect(resolveModelSource({ ...strong, decidedBy: "lead" }, context())).toEqual({ decidedBy: "lead" });
  });

  it("corrects a claim that does not hold and says so", () => {
    const notNamed = resolveModelSource({ ...strong, decidedBy: "request" }, context());
    expect(notNamed.decidedBy).toBe("lead");
    expect(notNamed.decisionNote).toMatch(/request names this model, but it does not/);
    const noRules = resolveModelSource({ ...fast, decidedBy: "rules" }, context({ defaultWorker: fast }));
    expect(noRules).toMatchObject({ decidedBy: "roster" });
    expect(noRules.decisionNote).toMatch(/none are set/);
    expect(resolveModelSource({ ...strong, decidedBy: "roster" }, context({ defaultWorker: fast })).decisionNote).toMatch(/not it/);
    // With rules set, the lead may not choose freely: an unexplained model is attributed to the rules.
    const free = resolveModelSource({ ...strong, decidedBy: "lead" }, context({ rules: "anything" }));
    expect(free.decidedBy).toBe("rules");
    expect(free.decisionNote).toMatch(/chose freely although routing rules are set/);
  });

  it("never lets the lead claim the user's edit, and ignores junk", () => {
    expect(resolveModelSource({ ...lead, decidedBy: "user" }, context()).decidedBy).toBe("composer");
    expect(resolveModelSource({ ...lead, decidedBy: 7 }, context()).decidedBy).toBe("composer");
  });

  it("infers checkable sources first when the lead gives none", () => {
    const rules = "anything";
    expect(resolveModelSource(strong, context({ rules, request: "opus 5 please" })).decidedBy).toBe("request");
    expect(resolveModelSource(fast, context({ rules, defaultWorker: fast })).decidedBy).toBe("roster");
    expect(resolveModelSource(lead, context({ rules })).decidedBy).toBe("composer");
    expect(resolveModelSource(strong, context({ rules })).decidedBy).toBe("rules");
    expect(resolveModelSource(strong, context()).decidedBy).toBe("lead");
  });

  it("keeps the lead's note, capped, alongside a correction", () => {
    const note = "Rules ask for opus-9, which is not connected; used the default worker.";
    expect(resolveModelSource({ ...fast, decidedBy: "roster", decisionNote: ` ${note} ` }, context({ rules: "x", defaultWorker: fast }))).toEqual({ decidedBy: "roster", decisionNote: note });
    const long = resolveModelSource({ ...fast, decidedBy: "roster", decisionNote: "n".repeat(500) }, context({ defaultWorker: fast }));
    expect(long.decisionNote).toHaveLength(200);
  });
});

describe("workers the lead adds mid-run", () => {
  const permitted = choices;
  const routing = {
    request: "Ship validation; use Opus 5 for the schema",
    rules: "Docs: GPT-6 mini.",
    defaultWorker: { ...fast, modelSettings: { effort: "low" } },
    composer: lead,
  };

  it("fills an omitted model from the default worker, with its effort", () => {
    expect(chooseDelegatedModel({ permitted, routing })).toEqual({
      ok: true, ...fast, modelSettings: { effort: "low" }, decidedBy: "roster",
    });
  });

  it("falls back to the composer's model on another harness, then the first permitted", () => {
    expect(chooseDelegatedModel({ harness: "claude", permitted, routing })).toMatchObject({ ok: true, ...lead, decidedBy: "composer" });
    const noDefaults = chooseDelegatedModel({ harness: "claude", permitted, routing: { request: "x" } });
    expect(noDefaults).toMatchObject({ ok: true, ...strong, decidedBy: "lead" });
    // A default worker that is no longer permitted is skipped.
    expect(chooseDelegatedModel({ permitted: [choices[1], choices[2]], routing })).toMatchObject({ ok: true, ...lead, decidedBy: "composer" });
  });

  it("checks the lead's model and its claim", () => {
    expect(chooseDelegatedModel({ model: "claude-opus-5", decidedBy: "request", permitted, routing })).toMatchObject({ ok: true, ...strong, decidedBy: "request" });
    const wrong = chooseDelegatedModel({ model: "gpt-6-mini", decidedBy: "composer", permitted, routing });
    // gpt-6-mini is the default worker, so the composer claim is corrected; its effort still carries over.
    expect(wrong).toMatchObject({ ok: true, decidedBy: "roster", modelSettings: { effort: "low" } });
    expect(wrong.ok && wrong.decisionNote).toMatch(/composer's model, but this is not it/);
  });

  it("refuses a model the run does not offer, pointing at the routing fallback", () => {
    const refused = chooseDelegatedModel({ model: "gpt-9-ultra", decidedBy: "rules", permitted, routing });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toMatch(/Choose a model ID returned by list: .*use the next source in the routing order/);
    expect(chooseDelegatedModel({ harness: "gemini", permitted, routing: { request: "x" } })).toEqual({
      ok: false, error: expect.stringMatching(/No model is available for gemini/),
    });
  });

  it("asks for a harness when the same model id is on two harnesses", () => {
    const twice = [...permitted, { harness: "ante", model: "gpt-6-mini", name: "GPT-6 mini via Ante" }];
    const result = chooseDelegatedModel({ model: "gpt-6-mini", permitted: twice, routing });
    expect(!result.ok && result.error).toMatch(/several harnesses \(codex, ante\); set "harness"/);
    expect(chooseDelegatedModel({ model: "gpt-6-mini", harness: "ante", permitted: twice, routing })).toMatchObject({ ok: true, harness: "ante" });
  });

  it("adds routing to the lead's prompt only when the run has rules", () => {
    expect(runRoutingPromptLines(undefined)).toEqual([]);
    expect(runRoutingPromptLines({ request: "x", rules: "  " })).toEqual([]);
    const lines = runRoutingPromptLines(routing).join("\n");
    expect(lines).toContain('then the default worker (harness "codex", model "gpt-6-mini")');
    expect(lines).toContain("<routing_rules>\nDocs: GPT-6 mini.\n</routing_rules>");
  });
});
