// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../integrations/harness/core/availability", async (original) => ({
  ...(await original<typeof import("../../../integrations/harness/core/availability")>()),
  isHarnessAvailable: (id: string) => id === "ante",
}));

import { newDefaultSession } from "../../sessions/model/session";
import {
  resetHarnessModelOverlays,
  setHarnessModels,
  setModelRegistryForTests,
} from "../../sessions/model/models";
import { mobileModels } from "./mobileWorkspace";

afterEach(() => {
  setModelRegistryForTests();
  resetHarnessModelOverlays();
  localStorage.clear();
});

describe("mobileModels", () => {
  it("sends the registry summary for models that have one, and no summary key otherwise", async () => {
    setModelRegistryForTests([
      {
        id: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        provider: "openai",
        summary: "Synthetic summary",
        description: "Synthetic test entry.",
        bestFor: ["implementation"],
        cautions: [],
        input: ["text"],
        sources: ["https://example.com/models"],
        reviewed: "2026-12-14",
      },
    ]);
    const pick = (model: string) => ({
      id: `ante:openai~work~${model}`,
      harness: "ante" as const,
      name: model,
      nativeId: model,
      provider: { id: "openai~work", name: "OpenAI · work" },
    });
    setHarnessModels("ante", [pick("gpt-6.1-sol"), pick("gpt-9-unknown")]);
    const session = { ...newDefaultSession("/repo"), harness: "ante" as const, id: "s1" };

    const result = await mobileModels({ conversationId: "s1" }, [session]);

    const byId = new Map(result.models.map((model) => [model.id, model]));
    expect(byId.get("ante:openai~work~gpt-6.1-sol")).toMatchObject({
      name: "GPT-6.1 Sol",
      summary: "Synthetic summary",
    });
    expect(byId.get("ante:openai~work~gpt-9-unknown")).not.toHaveProperty("summary");
  });
});
