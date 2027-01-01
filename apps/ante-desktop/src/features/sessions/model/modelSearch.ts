import type { AgentModel } from "./models";
import { HARNESS_TITLE, type HarnessId } from "./session";

/** What a typed search is compared with. */
function searchText(item: AgentModel): string {
  // The native id too: registry names replace bare ids, and people still type those.
  return `${item.name} ${item.nativeId ?? item.id} ${item.aliasTarget ?? ""} ${HARNESS_TITLE[item.harness]} ${item.provider?.name ?? ""} ${item.provider?.id ?? ""}`.toLowerCase();
}

// A picker label can say "Opus 5.6" where a CLI or gateway says "opus-5-6".
const versionSpelling = (text: string) => text.replace(/(\d)[.-](?=\d)/g, "$1.");

/**
 * Models of all the given harnesses that match, each once: favorites in their
 * own order, then recent choices, then the rest in catalog order. A favorite
 * or recent choice of a harness that was not given is left out.
 */
export function searchPickerModels({
  query,
  harnesses,
  modelsFor,
  favorites,
  recents,
}: {
  query: string;
  harnesses: readonly HarnessId[];
  modelsFor: (harness: HarnessId) => AgentModel[];
  favorites: readonly string[];
  recents: readonly { harness: HarnessId; model: string }[];
}): { favorites: AgentModel[]; recent: AgentModel[]; others: AgentModel[] } {
  const needle = query.trim().toLowerCase();
  const version = /\d[.-]\d/.test(needle) ? versionSpelling(needle) : "";
  const left = new Map<string, AgentModel>();
  for (const harness of harnesses) {
    for (const item of modelsFor(harness)) {
      const text = searchText(item);
      if (
        !left.has(item.id) &&
        (text.includes(needle) || (version && versionSpelling(text).includes(version)))
      ) left.set(item.id, item);
    }
  }
  const take = (id: string, harness?: HarnessId): AgentModel[] => {
    const item = left.get(id);
    if (!item || (harness && item.harness !== harness)) return [];
    left.delete(id);
    return [item];
  };
  return {
    favorites: favorites.flatMap((id) => take(id)),
    recent: recents.flatMap((choice) => take(choice.model, choice.harness)),
    others: [...left.values()],
  };
}
