import { describe, expect, it } from "vitest";
import { PROVIDER_MARKS } from "../../../assets/providers/providerMarks";
import { providerMarkKey } from "./ProviderLogo";

describe("providerMarkKey", () => {
  it("maps Ante catalog ids and registry makers to the same mark", () => {
    expect(providerMarkKey("anthropic-subscription")).toBe("anthropic");
    expect(providerMarkKey("anthropic")).toBe("anthropic");
    expect(providerMarkKey("openrouter-responses")).toBe("openrouter");
    expect(providerMarkKey("openrouter-anthropic")).toBe("openrouter");
    expect(providerMarkKey("zai")).toBe("zhipu");
    expect(providerMarkKey("gemini")).toBe("google");
    expect(providerMarkKey("vertex-gemini")).toBe("google");
    expect(providerMarkKey("openai-subscription")).toBe("openai");
    expect(providerMarkKey("qwen")).toBe("alibaba");
  });

  it("uses the Ante mark for Antix and has a mark for every catalog and registry maker", () => {
    expect(providerMarkKey("antix")).toBeNull();
    const catalog = ["deepseek", "openai-subscription", "anthropic-subscription", "minimax", "openai", "openrouter", "zai", "vertex-gemini", "gemini", "xai", "qwen"];
    const registry = ["anthropic", "openai", "google", "xai", "moonshot", "alibaba", "deepseek", "zhipu", "minimax", "meta", "tencent", "xiaomi", "reflection", "nvidia"];
    for (const key of [...catalog, ...registry].map((id) => providerMarkKey(id)!)) {
      expect(PROVIDER_MARKS[key], key).toMatch(/^[Mm]/);
    }
  });
});
