import { readInPart, storeItem } from "../../../shared/lib/storedChange";

/**
 * Default provider + model for new sessions: global, for the chief Ante, and
 * per Ante (an Ante, keyed by its id). Stored locally like the other settings.
 * Pure of the model catalog: callers pass it in, so nothing here imports it.
 */
export type ProviderModelChoice = { provider: string; model: string };

export type AnteProviderDefaults = {
  global?: ProviderModelChoice;
  chief?: ProviderModelChoice;
  /** Per-Ante override, keyed by Ante id. */
  antes?: Record<string, ProviderModelChoice>;
};

export type ModelCatalog = readonly {
  id: string;
  models: readonly { id: string }[] | readonly string[];
}[];

const KEY = "ante-desktop.anteProviderDefaults.v1";
const CHANGE_EVENT = "ante-desktop:ante-provider-defaults-change";

/** What Ante Desktop starts with when nothing is set. */
export const BUILTIN_MODEL_CHOICE: ProviderModelChoice = {
  provider: "ante",
  model: "ante:default",
};

const modelId = (entry: string | { id: string }) =>
  typeof entry === "string" ? entry : entry.id;

function isChoice(value: unknown): value is ProviderModelChoice {
  const c = value as ProviderModelChoice | null;
  return (
    !!c &&
    typeof c === "object" &&
    typeof c.provider === "string" &&
    c.provider !== "" &&
    typeof c.model === "string"
  );
}

/** A saved choice still points at a provider and model the catalog lists. */
function usable(
  choice: ProviderModelChoice | undefined,
  catalog: ModelCatalog,
): choice is ProviderModelChoice {
  if (!isChoice(choice)) return false;
  const entry = catalog.find((item) => item.id === choice.provider);
  if (!entry) return false;
  if (choice.model === "" || entry.models.length === 0) return true;
  return (entry.models as readonly (string | { id: string })[]).some(
    (item) => modelId(item) === choice.model,
  );
}

/**
 * The saved choice that applies, or undefined when none does. Order:
 * per-Ante, chief, global. Stale choices (provider or model gone) are skipped.
 */
export function resolveStoredChoice({
  anteId,
  isChief,
  settings,
  catalog,
}: {
  anteId?: string;
  isChief?: boolean;
  settings: AnteProviderDefaults;
  catalog: ModelCatalog;
}): ProviderModelChoice | undefined {
  const own = anteId ? settings.antes?.[anteId] : undefined;
  const tiers = [own, isChief ? settings.chief : undefined, settings.global];
  return tiers.find((choice) => usable(choice, catalog));
}

/** Per-Ante -> chief -> global -> built-in default. */
export function resolveModelDefaults(args: {
  anteId?: string;
  isChief?: boolean;
  settings: AnteProviderDefaults;
  catalog: ModelCatalog;
  builtin?: ProviderModelChoice;
}): ProviderModelChoice {
  const found = resolveStoredChoice(args);
  const { provider, model } = found ?? args.builtin ?? BUILTIN_MODEL_CHOICE;
  return { provider, model };
}

export function loadAnteProviderDefaults(): AnteProviderDefaults {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const source = parsed as AnteProviderDefaults;
    const out: AnteProviderDefaults = {};
    if (isChoice(source.global)) out.global = clean(source.global);
    if (isChoice(source.chief)) out.chief = clean(source.chief);
    if (source.antes && typeof source.antes === "object") {
      const antes: Record<string, ProviderModelChoice> = {};
      for (const [id, choice] of Object.entries(source.antes))
        if (isChoice(choice)) antes[id] = clean(choice);
      if (Object.keys(antes).length) out.antes = antes;
    }
    return readInPart(KEY, parsed, out);
  } catch {
    return {};
  }
}

const clean = (c: ProviderModelChoice): ProviderModelChoice => ({
  provider: c.provider,
  model: c.model,
});

function save(next: AnteProviderDefaults) {
  try {
    storeItem(KEY, JSON.stringify(next));
  } catch {
    // private mode / quota
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function subscribeAnteProviderDefaults(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

/** Cached JSON so useSyncExternalStore gets a stable snapshot. */
export function anteProviderDefaultsSnapshot(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

/** `undefined` clears the choice. */
export function saveGlobalDefault(choice: ProviderModelChoice | undefined) {
  const { global: _, ...rest } = loadAnteProviderDefaults();
  save(choice ? { ...rest, global: choice } : rest);
}

export function saveChiefDefault(choice: ProviderModelChoice | undefined) {
  const { chief: _, ...rest } = loadAnteProviderDefaults();
  save(choice ? { ...rest, chief: choice } : rest);
}

export function saveAnteDefault(
  anteId: string,
  choice: ProviderModelChoice | undefined,
) {
  const current = loadAnteProviderDefaults();
  const { [anteId]: _, ...others } = current.antes ?? {};
  const antes = choice ? { ...others, [anteId]: choice } : others;
  const { antes: __, ...rest } = current;
  save(Object.keys(antes).length ? { ...rest, antes } : rest);
}
