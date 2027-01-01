import { describe, expect, it } from "vitest";
import { searchPickerModels } from "../../../../features/sessions/model/modelSearch";
import { withRegistryInfo } from "../../../../features/sessions/model/models";
import {
  buildAnteModels,
  decodeAnteModelId,
  parseAnteCatalog,
  type AnteCredential,
} from "./anteProtocol";

// Ante 0.5.0 reports plain model IDs for both connections, with no display_name.
const routes = [
  ["anthropic-subscription", "Anthropic Subscription", "oauth", "team"],
  ["anthropic", "Anthropic", "secret", "lab"],
] as const;

function catalog(preferred_models: { id: string; display_name?: string }[]) {
  const providers = parseAnteCatalog(JSON.stringify({
    providers: routes.map(([id, display_name]) => ({ id, display_name, preferred_models })),
  }));
  const connections: AnteCredential[] = routes.map(([id, , kind, label]) => ({
    reference: `${kind}:anthropic/${label}`,
    kind,
    provider: "anthropic",
    name: `anthropic/${label}`,
    label,
    state: "valid",
    usedBy: [id],
  }));
  return buildAnteModels(providers, connections).map(item => withRegistryInfo(item));
}

describe("live Ante catalog", () => {
  it("finds Opus 5.6 by version or ID and keeps each advertised connection distinct", () => {
    const models = catalog([
      { id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-6" },
      { id: "claude-opus-5-6" }, { id: "claude-fable-5-2" },
    ]);
    for (const query of ["Opus 5.6", "claude-opus-5-6", "opus-5.6"]) {
      const { others } = searchPickerModels({
        query, harnesses: ["ante"], modelsFor: () => models, favorites: [], recents: [],
      });
      expect(others.map(item => item.name)).toEqual(["Claude Opus 5.6", "Claude Opus 5.6"]);
      expect(others.map(item => item.provider?.name)).toEqual([
        "Anthropic subscription · team", "Anthropic API · lab",
      ]);
      expect(others.map(item => decodeAnteModelId(item.id))).toEqual(
        routes.map(([providerId, , , label]) => ({
          providerId, credentialName: `anthropic/${label}`, modelId: "claude-opus-5-6",
        })),
      );
    }
  });

  it("preserves an explicit name and never invents missing releases", () => {
    const models = catalog([
      { id: "claude-opus-8-12", display_name: "Custom Opus" },
      { id: "claude-sonnet-6-7" },
      { id: "other-v2" },
    ]);
    expect(models.slice(1, 4).map(item => item.name)).toEqual(["Custom Opus", "Claude Sonnet 6.7", "other-v2"]);
    expect(models.some(item => item.nativeId === "claude-opus-5-6")).toBe(false);
  });
});
