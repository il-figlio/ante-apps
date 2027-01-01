import { expect, it } from "vitest";
import { defaultModelOptions } from "../../../../features/ante/connections/anteAccountsView";
import { searchPickerModels } from "../../../../features/sessions/model/modelSearch";
import { withRegistryInfo } from "../../../../features/sessions/model/models";
import { buildAnteModels, decodeAnteModelId, parseAnteCatalog, type AnteCredential } from "./anteProtocol";

const models = [
  ["claude-opus-5-6", "Claude Opus 5.6"],
  ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
] as const;
const routes = [
  ["anthropic-subscription", "Anthropic Subscription", "Anthropic subscription", "oauth"],
  ["anthropic", "Anthropic", "Anthropic API", "secret"],
] as const;

// Regular tests need no CLI. The release check substitutes the anonymous CLI catalog.
const input = process.env.ANTE_DESKTOP_TEST_CATALOG ?? JSON.stringify({
  providers: routes.map(([id, display_name]) => ({
    id, display_name, preferred_models: models.map(([id]) => ({ id })),
  })),
});
const providers = parseAnteCatalog(input);

it.each(routes)("maps %s models in both the picker and Settings", (providerId, _, providerName, kind) => {
  const account: AnteCredential = {
    reference: kind + ":anthropic/team", provider: "anthropic", kind,
    name: "anthropic/team", label: "team", state: "valid", usedBy: [providerId],
  };
  const picker = buildAnteModels(providers, [account]).map(item => withRegistryInfo(item));
  const defaults = defaultModelOptions(providers, [account]);
  for (const [modelId, name] of models) {
    const { others } = searchPickerModels({
      query: name, harnesses: ["ante"], modelsFor: () => picker, favorites: [], recents: [],
    });
    expect(others, providerId + " should list " + modelId).toHaveLength(1);
    expect(others[0]).toMatchObject({ name, nativeId: modelId, provider: { name: providerName + " · team" } });
    expect(decodeAnteModelId(others[0].id)).toEqual({
      providerId, modelId, credentialName: account.name,
    });
    expect(defaults).toContainEqual({
      provider: providerId, providerName, model: modelId, modelName: name, value: providerId + "~" + modelId,
    });
  }
});
