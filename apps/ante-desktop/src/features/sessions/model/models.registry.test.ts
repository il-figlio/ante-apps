import { afterEach, describe, expect, it } from "vitest";
import type { ModelEntry } from "@ante/models";
import {
  MODELS,
  findModel,
  modelRegistryEntry,
  modelsFor,
  resetHarnessModelOverlays,
  setHarnessModels,
  setModelRegistryForTests,
  withRegistryInfo,
  type AgentModel,
} from "./models";

// Synthetic registry entries; the shipped registry may be empty.
function entry(id: string, extra: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id,
    name: id,
    provider: "openai",
    summary: `Summary of ${id}`,
    description: `Description of ${id}`,
    bestFor: ["implementation"],
    cautions: [],
    input: ["text"],
    sources: ["https://example.com/models"],
    reviewed: "2026-12-14",
    ...extra,
  };
}

const SOL = entry("gpt-6.1-sol", { name: "GPT-6.1 Sol", summary: "Fast general coding" });
const OPUS = entry("claude-opus-5-5", { name: "Claude Opus 5.5 (registry)", provider: "anthropic" });
const COMPOSER = entry("composer-2.5", { name: "Cursor Composer 2.5" });
const ENTRIES = [SOL, OPUS, COMPOSER];

const antePick = (model: string, name = model): AgentModel => ({
  id: `ante:openai~work~${model}`,
  harness: "ante",
  name,
  nativeId: model,
  provider: { id: "openai~work", name: "OpenAI · work" },
});

afterEach(() => {
  setModelRegistryForTests();
  resetHarnessModelOverlays();
});

describe("withRegistryInfo", () => {
  it("gives an Ante model with no display name the registry name and summary", () => {
    const out = withRegistryInfo(antePick("gpt-6.1-sol"), ENTRIES);
    expect(out.name).toBe("GPT-6.1 Sol");
    expect(out.summary).toBe("Fast general coding");
    expect(out.description).toBe("Description of gpt-6.1-sol");
    expect(out.id).toBe("ante:openai~work~gpt-6.1-sol");
    expect(out.nativeId).toBe("gpt-6.1-sol");
  });

  it("keeps a vendor's display name that has spaces, but adds the summary", () => {
    const out = withRegistryInfo(
      { id: "claude:opus-5-5", harness: "claude", name: "Claude Opus 5.5", nativeId: "claude-opus-5-5" },
      ENTRIES,
    );
    expect(out.name).toBe("Claude Opus 5.5");
    expect(out.summary).toBe(OPUS.summary);
  });

  it("replaces a name equal to the native id even when it has spaces", () => {
    const odd = entry("odd model", { name: "Odd Model" });
    expect(withRegistryInfo(antePick("odd model"), [odd]).name).toBe("Odd Model");
  });

  it("keeps an existing description", () => {
    const out = withRegistryInfo({ ...antePick("gpt-6.1-sol"), description: "Harness text" }, ENTRIES);
    expect(out.description).toBe("Harness text");
  });

  it("looks up the native id, not the picker key", () => {
    // The key's slug (`composer`) is not in the registry; the native id is.
    const out = withRegistryInfo({ id: "cursor:composer", harness: "cursor", name: "composer", nativeId: "composer-2.5" }, ENTRIES);
    expect(out.name).toBe("Cursor Composer 2.5");
  });

  it("looks up an alias row by the model it launches", () => {
    // Claude Code lists Opus 5.5 as the `opus` alias; the registry knows the concrete id.
    const alias: AgentModel = {
      id: "claude:opus",
      harness: "claude",
      name: "Opus 5.5",
      nativeId: "opus",
      aliasTarget: "claude-opus-5-5",
    };
    expect(withRegistryInfo(alias, ENTRIES).summary).toBe(OPUS.summary);
    setModelRegistryForTests(ENTRIES);
    expect(modelRegistryEntry(alias)).toBe(OPUS);
  });

  it("leaves Ante default and unknown models untouched", () => {
    const ante = MODELS.find((model) => model.id === "ante:default")!;
    expect(withRegistryInfo(ante, [entry("ante-default"), entry("default")])).toBe(ante);
    const unknown = antePick("gpt-9-unknown");
    expect(withRegistryInfo(unknown, ENTRIES)).toBe(unknown);
  });

  it("does not give a -pro variant its base model's name", () => {
    const pro = antePick("gpt-6.1-sol-pro");
    expect(withRegistryInfo(pro, ENTRIES)).toBe(pro);
  });
});

describe("setHarnessModels", () => {
  it("enriches a live catalog from the registry", () => {
    setModelRegistryForTests(ENTRIES);
    setHarnessModels("ante", [antePick("gpt-6.1-sol"), antePick("gpt-9-unknown")]);
    const [sol, unknown] = modelsFor("ante");
    expect(sol.name).toBe("GPT-6.1 Sol");
    expect(sol.summary).toBe("Fast general coding");
    expect(findModel("ante:openai~work~gpt-6.1-sol")?.name).toBe("GPT-6.1 Sol");
    expect(unknown.name).toBe("gpt-9-unknown");
    expect(unknown.summary).toBeUndefined();
  });

  it("uses the shipped registry once the test seam is reset", () => {
    const synthetic = entry("zz-synthetic-test-model");
    setModelRegistryForTests([synthetic]);
    setModelRegistryForTests();
    setHarnessModels("ante", [antePick("zz-synthetic-test-model")]);
    expect(modelsFor("ante")[0].summary).toBeUndefined();
  });
});

describe("modelRegistryEntry", () => {
  it("resolves a saved id through the catalog's native id", () => {
    setModelRegistryForTests(ENTRIES);
    expect(modelRegistryEntry("claude:opus-5-5")).toBe(OPUS);
    expect(modelRegistryEntry("ante:openai~work~gpt-6.1-sol")).toBe(SOL);
    expect(modelRegistryEntry("ante:default")).toBeUndefined();
  });
});
