import { expect, it } from "vitest";
import type { AgentModel } from "./models";
import { searchPickerModels } from "./modelSearch";
import type { HarnessId } from "./session";

const model = (harness: HarnessId, slug: string, name: string, extra: Partial<AgentModel> = {}): AgentModel => ({
  id: `${harness}:${slug}`,
  harness,
  name,
  nativeId: slug,
  ...extra,
});

const CATALOG: Partial<Record<HarnessId, AgentModel[]>> = {
  claude: [model("claude", "opus-9", "Opus 9"), model("claude", "sonnet-9", "Sonnet 9")],
  cursor: [model("cursor", "opus-9", "Opus 9"), model("cursor", "auto", "Auto")],
  opencode: [
    model("opencode", "zen/opus-9", "Opus 9", { provider: { id: "zen", name: "Zen" } }),
  ],
};

const search = (query: string, patch: Partial<Parameters<typeof searchPickerModels>[0]> = {}) => {
  const found = searchPickerModels({
    query,
    harnesses: ["claude", "cursor", "opencode"],
    modelsFor: (harness) => CATALOG[harness] ?? [],
    favorites: [],
    recents: [],
    ...patch,
  });
  const ids = (models: AgentModel[]) => models.map((item) => item.id);
  return { favorites: ids(found.favorites), recent: ids(found.recent), others: ids(found.others) };
};

it("finds a model in every harness, by name, native id, harness and provider", () => {
  expect(search(" OPUS ").others).toEqual(["claude:opus-9", "cursor:opus-9", "opencode:zen/opus-9"]);
  expect(search("sonnet-9").others).toEqual(["claude:sonnet-9"]);
  expect(search("cursor").others).toEqual(["cursor:opus-9", "cursor:auto"]);
  expect(search("zen").others).toEqual(["opencode:zen/opus-9"]);
  expect(search("nothing")).toEqual({ favorites: [], recent: [], others: [] });
});

it("puts favorites first, then recents, and lists each model once", () => {
  expect(
    search("opus", {
      favorites: ["opencode:zen/opus-9", "opencode:zen/opus-9", "gone:model"],
      recents: [
        { harness: "opencode", model: "opencode:zen/opus-9" },
        { harness: "cursor", model: "cursor:opus-9" },
        { harness: "cursor", model: "cursor:auto" },
      ],
    }),
  ).toEqual({ favorites: ["opencode:zen/opus-9"], recent: ["cursor:opus-9"], others: ["claude:opus-9"] });
});

it("recognizes a numeric alias target without replacing the selected ID", () => {
  const alias = model("claude", "opus", "Opus", { aliasTarget: "claude-opus-5-6" });
  for (const query of ["5.6", "opus-5.6", "claude-opus-5-6"]) {
    expect(search(query, {
      harnesses: ["claude"], modelsFor: () => [alias], favorites: [alias.id],
    })).toEqual({ favorites: [alias.id], recent: [], others: [] });
  }
});

it("never returns a harness that was not given, favorite or recent or not", () => {
  expect(
    search("opus", {
      harnesses: ["claude"],
      favorites: ["cursor:opus-9"],
      recents: [
        { harness: "opencode", model: "opencode:zen/opus-9" },
        // A pair that does not belong together names no model.
        { harness: "cursor", model: "claude:opus-9" },
      ],
    }),
  ).toEqual({ favorites: [], recent: [], others: ["claude:opus-9"] });
});
