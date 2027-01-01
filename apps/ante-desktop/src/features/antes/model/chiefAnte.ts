import { storeItem } from "../../../shared/lib/storedChange";
import type { Session } from "../../sessions/model/session";
import { modelCatalog } from "../../sessions/model/models";
import {
  loadAnteProviderDefaults,
  saveAnteDefault,
  type ProviderModelChoice,
} from "../../settings/model/anteProviderDefaults";
import { anteIdentityFor, saveAnteIdentity } from "./anteIdentity";
import { anteMeta, setAnteMeta } from "./anteMeta";
import { launchedSessionState, anteSpawnedSessions } from "./anteSpawnedSessions";
import { loadAnteFiles, memoryWithinBudget } from "./anteFiles";
import { loadHabits } from "./anteHabits";
import { validateIdentity, type AnteIdentity } from "@ante/identity";
import {
  WORKSPACE_AGENT_ID,
  createAnte,
  findAnte,
  listAntes,
  anteLook,
  anteState,
  updateAnte,
  type Ante,
} from "./ante";

/**
 * The chief Ante: one Ante with operator access and its own memory. By
 * default the built-in workspace agent; Settings can choose another.
 */
const CHIEF_KEY = "ante:chief-ante-id";

/** The chosen chief's id, falling back to the built-in agent when it is gone. */
export function chiefAnteId(): string {
  let chosen: string | null = null;
  try {
    chosen = localStorage.getItem(CHIEF_KEY);
  } catch {
    chosen = null;
  }
  if (chosen && findAnte(chosen) && !anteMeta(chosen).archived) return chosen;
  return WORKSPACE_AGENT_ID;
}

export function setChiefAnteId(id: string | undefined): void {
  try {
    if (id && findAnte(id)) storeItem(CHIEF_KEY, id);
    else localStorage.removeItem(CHIEF_KEY);
  } catch {
    // Setting is best effort; the default stays.
  }
}

/**
 * The chief's memory lives in its own folder, apart from the Ante's own
 * (valid ids are letters, digits and hyphens, as for any agent folder).
 */
export function chiefMemoryNamespace(chiefId: string): string {
  return `chief-memory-${chiefId.replace(/[^A-Za-z0-9-]/g, "-")}`;
}

export { anteMeta, setAnteMeta, type AnteMeta } from "./anteMeta";

export type AnteSummary = {
  id: string;
  name: string;
  builtin: boolean;
  archived: boolean;
  projects: string[];
  identity?: unknown;
  providerDefaults?: unknown;
};

export type AnteTriage = {
  id: string;
  name: string;
  state: { status: string; activity?: string } | { status: "no conversation yet" };
  recentSessions: { sessionId: string; title: string; state: string }[];
  failures: { kind: "session" | "habit"; title: string; detail?: string }[];
  memory: { lines: number; bytes: number; notLoaded: number };
};

/** What the chief's antes.* actions need from the app. */
export type AntesHost = {
  list(): AnteSummary[];
  read(id: string): Promise<(AnteSummary & { soul: string; soulHash: string }) | null>;
  create(input: {
    name: string;
    soul: string;
    identity?: unknown;
    providerDefaults?: unknown;
  }): Promise<AnteSummary>;
  /**
   * Name, identity and provider defaults, which take effect at once: identity
   * through the validating identity save, provider defaults into the provider
   * settings store. Throws on a value it cannot honour.
   */
  update(
    id: string,
    patch: { name?: string; identity?: unknown; providerDefaults?: unknown },
  ): Promise<AnteSummary | undefined>;
  /** Hides it from the roster of active Antes. Nothing is deleted. */
  archive(id: string): AnteSummary | undefined;
  triage(id: string): Promise<AnteTriage | undefined>;
};

function summary(ante: Ante): AnteSummary {
  const meta = anteMeta(ante.id);
  const providerDefaults = loadAnteProviderDefaults().antes?.[ante.id];
  return {
    id: ante.id,
    name: anteLook(ante).name,
    builtin: ante.builtin === true,
    archived: meta.archived === true,
    projects: ante.projects,
    // What the Ante draws and starts with now, not a copy kept on the side.
    identity: anteIdentityFor(ante.id, { color: ante.color }),
    ...(providerDefaults ? { providerDefaults } : {}),
  };
}

/**
 * An Ante's provider and model defaults, as the provider settings store holds
 * them. Anything else (a permission mode, say) is refused: it would be
 * accepted and then ignored, and an Ante's permission mode is set on the
 * desktop.
 */
export function providerChoiceFrom(value: unknown): ProviderModelChoice | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("providerDefaults must be an object with provider and model, or null to clear");
  const { provider, model, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length)
    throw new Error(
      `providerDefaults supports provider and model only (not ${Object.keys(extra).join(", ")}); permission modes are set on the desktop`,
    );
  if (typeof provider !== "string" || !provider || typeof model !== "string")
    throw new Error("providerDefaults needs a provider and a model");
  const entry = modelCatalog().find((item) => item.id === provider);
  if (!entry) throw new Error(`Unknown provider: ${provider.slice(0, 60)}`);
  const known = (entry.models as readonly (string | { id: string })[]).map((m) =>
    typeof m === "string" ? m : m.id,
  );
  if (model !== "" && known.length && !known.includes(model))
    throw new Error(`Unknown model for ${provider}: ${model.slice(0, 60)}`);
  return { provider, model };
}

async function applyMeta(
  id: string,
  patch: { name?: string; identity?: unknown; providerDefaults?: unknown },
): Promise<void> {
  // Validate everything before applying anything.
  const choice = providerChoiceFrom(patch.providerDefaults);
  if (patch.identity !== undefined) {
    const check = validateIdentity(patch.identity);
    if (!check.ok) throw new Error(`Invalid identity: ${check.errors.join("; ")}`);
  }
  if (patch.name !== undefined) updateAnte(id, (ante) => ({ ...ante, name: patch.name }));
  if (patch.identity !== undefined) {
    // Through the same save the customizer uses, which validates again.
    await saveAnteIdentity(id, patch.identity as AnteIdentity);
  }
  if (choice !== undefined) saveAnteDefault(id, choice ?? undefined);
}

/** The real antes host, over the roster, agent files and live sessions. */
export function createAntesHost(deps: {
  session(id: string): Promise<Session | null | undefined>;
  writeSoul(anteId: string, text: string): Promise<void>;
}): AntesHost {
  return {
    list: () => listAntes().map(summary),
    async read(id) {
      const ante = findAnte(id);
      if (!ante) return null;
      const files = await loadAnteFiles(id);
      return { ...summary(ante), soul: files.soul, soulHash: files.soulHash };
    },
    async create({ name, soul, identity, providerDefaults }) {
      // Validated before the Ante exists, so a bad identity leaves nothing behind.
      const choice = providerChoiceFrom(providerDefaults);
      if (identity !== undefined) {
        const check = validateIdentity(identity);
        if (!check.ok) throw new Error(`Invalid identity: ${check.errors.join("; ")}`);
      }
      const ante = createAnte();
      updateAnte(ante.id, (current) => ({ ...current, name }));
      await deps.writeSoul(ante.id, soul);
      await applyMeta(ante.id, { identity, providerDefaults: choice === undefined ? undefined : choice });
      return summary(findAnte(ante.id) ?? ante);
    },
    async update(id, patch) {
      const ante = findAnte(id);
      if (!ante) return undefined;
      await applyMeta(id, patch);
      return summary(findAnte(id)!);
    },
    archive(id) {
      const ante = findAnte(id);
      if (!ante || ante.builtin) return undefined;
      setAnteMeta(id, { archived: true });
      return summary(ante);
    },
    async triage(id) {
      const ante = findAnte(id);
      if (!ante) return undefined;
      const session = ante.sessionId ? await deps.session(ante.sessionId) : undefined;
      const launched = session ? anteSpawnedSessions(session.blocks).slice(-10) : [];
      const recentSessions = await Promise.all(
        launched.map(async (entry) => {
          const live = await deps.session(entry.sessionId);
          return {
            sessionId: entry.sessionId,
            title: entry.title,
            state: live ? launchedSessionState(live) : "unknown",
          };
        }),
      );
      const habits = await loadHabits(id).catch(() => []);
      const files = await loadAnteFiles(id);
      const budget = memoryWithinBudget(files.memory);
      return {
        id,
        name: anteLook(ante).name,
        state: session ? anteState(session) : { status: "no conversation yet" },
        recentSessions,
        failures: [
          ...recentSessions
            .filter((entry) => entry.state === "failed")
            .map((entry) => ({ kind: "session" as const, title: entry.title })),
          ...habits
            .filter((habit) => habit.lastOutcome === "failed")
            .map((habit) => ({
              kind: "habit" as const,
              title: habit.name,
              ...(habit.lastError ? { detail: habit.lastError.slice(0, 200) } : {}),
            })),
        ],
        memory: { lines: budget.lines, bytes: budget.bytes, notLoaded: budget.droppedLines },
      };
    },
  };
}
