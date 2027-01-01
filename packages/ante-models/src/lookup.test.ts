import { findModelEntry, modelKey } from "./lookup";
import type { ModelEntry } from "./types";

// Synthetic entries: the shipped registry may be empty, and tests must not depend on its contents.
function entry(id: string, extra: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id,
    name: id,
    provider: "openai",
    summary: "Test model",
    description: "A synthetic test entry.",
    bestFor: ["implementation"],
    cautions: [],
    input: ["text"],
    sources: ["https://example.com/models"],
    reviewed: "2026-12-14",
    ...extra,
  };
}

const OPUS = entry("claude-opus-5-5", { provider: "anthropic", aliases: ["opus-5.5-latest"] });
const SOL = entry("gpt-6.2-sol");
const SOL_PRO = entry("gpt-6.2-sol-pro");
const GLM = entry("glm-5.2-fast", { provider: "zhipu" });
const ENTRIES = [OPUS, SOL, SOL_PRO, GLM];

describe("findModelEntry", () => {
  test("exact ids resolve", () => {
    expect(findModelEntry("claude-opus-5-5", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("gpt-6.2-sol", ENTRIES)).toBe(SOL);
  });

  test("Ante ids resolve by the model after the last ~", () => {
    expect(findModelEntry("ante:anthropic~work~claude-opus-5-5", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("ante:openai~me@example.com~gpt-6.2-sol", ENTRIES)).toBe(SOL);
    // A gateway model inside an Ante id.
    expect(findModelEntry("ante:openrouter~key~anthropic/claude-opus-5.5", ENTRIES)).toBe(OPUS);
  });

  test("gateway ids with dots resolve", () => {
    expect(findModelEntry("anthropic/claude-opus-5.5", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("openai/GPT-6.2-Sol", ENTRIES)).toBe(SOL);
    expect(findModelEntry("fx:zai/glm-5.2-fast", ENTRIES)).toBe(GLM);
  });

  test("harness prefixes and Claude Code's short ids resolve", () => {
    expect(findModelEntry("claude:opus-5-5", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("opus-5.5", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("cursor:gpt-6.2-sol", ENTRIES)).toBe(SOL);
  });

  test("bracket suffixes and date stamps are dropped", () => {
    expect(findModelEntry("claude-opus-5-5[1m]", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("claude-opus-5-5-20261017", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("gpt-6.2-sol-2026-10-17", ENTRIES)).toBe(SOL);
    expect(findModelEntry("claude:opus-5-5-20261017[effort=high,fast=false]", ENTRIES)).toBe(OPUS);
  });

  test("a four-digit build suffix is a different build unless an entry lists it", () => {
    expect(findModelEntry("gpt-6.2-sol-1017", ENTRIES)).toBeUndefined();
    const pinned = { ...SOL, aliases: ["gpt-6.2-sol-1017"] };
    expect(findModelEntry("gpt-6.2-sol-1017", [pinned])).toBe(pinned);
  });

  test("a trailing gateway or runtime tag is dropped when the id misses", () => {
    expect(findModelEntry("anthropic/claude-opus-5.5:thinking", ENTRIES)).toBe(OPUS);
    expect(findModelEntry("ante:ollama~local~gpt-6.2-sol:latest", ENTRIES)).toBe(SOL);
    expect(findModelEntry("openrouter/gpt-6.2-sol-pro:free", [SOL])).toBeUndefined();
    // A bare id's first ":" is a harness prefix, not a tag.
    expect(findModelEntry("claude:unknown-model", ENTRIES)).toBeUndefined();
  });

  test("aliases resolve with the same normalization", () => {
    expect(findModelEntry("opus-5-5-latest", ENTRIES)).toBe(OPUS);
  });

  test("a -pro variant never resolves to its base model, nor the base to the variant", () => {
    expect(findModelEntry("gpt-6.2-sol-pro", ENTRIES)).toBe(SOL_PRO);
    expect(findModelEntry("gpt-6.2-sol-pro", [SOL])).toBeUndefined();
    expect(findModelEntry("ante:openai~me~gpt-6.2-sol-pro-20261017", [SOL])).toBeUndefined();
    expect(findModelEntry("gpt-6.2-sol", [SOL_PRO])).toBeUndefined();
  });

  test("unknown and empty ids return undefined", () => {
    expect(findModelEntry("gpt-6.2", ENTRIES)).toBeUndefined();
    expect(findModelEntry("claude-opus-5", ENTRIES)).toBeUndefined();
    expect(findModelEntry("", ENTRIES)).toBeUndefined();
    expect(findModelEntry("ante:default", ENTRIES)).toBeUndefined();
    expect(findModelEntry("pi:", ENTRIES)).toBeUndefined();
  });

  test("the index follows the entries array, not the first one seen", () => {
    expect(findModelEntry("gpt-6.2-sol", [SOL])).toBe(SOL);
    expect(findModelEntry("gpt-6.2-sol", [OPUS])).toBeUndefined();
  });
});

describe("modelKey", () => {
  test("version digits are kept, only the date stamp goes", () => {
    expect(modelKey("claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
    expect(modelKey("gemini-3.8-flash-high")).toBe("gemini-3-8-flash-high");
    expect(modelKey("kimi_k2.5")).toBe("kimi-k2-5");
  });
});
