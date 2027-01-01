/**
 * Orchestration roster (Milestone G, G-10): which harness, model and model
 * settings (effort / reasoning live in `modelSettings`, as in the composer
 * picker) each role of a run uses.
 *
 * Vocabulary follows Ante Spotlight: Parallel "Mirror" (every instance runs
 * the composer's model) or "Vary" (each instance chooses); Delegate "Inherit"
 * (workers default to the composer's model, the lead may pick per task) or a
 * chosen default worker; Council members plus a synthesizer ("lead") model.
 *
 * Pure apart from the per-project localStorage load/save.
 */
import { readInPart, storeItem } from "../../../shared/lib/storedChange";
import { pathKey } from "../../../shared/lib/paths";
import {
  HARNESS_TITLE,
  HARNESSES,
  type HarnessId,
  type ModelTarget,
} from "../../sessions/model/session";
import {
  isPickerProviderVisible,
  modelEffortLabel,
  modelsFor,
  resolveModel,
} from "../../sessions/model/models";
import {
  hasProbedHarnessAvailability,
  isHarnessAvailable,
} from "../../../integrations/harness/core/availabilityState";
import { clampParallelCount, PARALLEL_MAX } from "./parallelGroup";
import { normalizeRoutingRules } from "../../orchestration/model/modelRouting";

export type RosterMember = ModelTarget;

export type Roster = {
  version: 1;
  /** vary=false mirrors the composer for every instance. */
  parallel: { vary: boolean; members: RosterMember[] };
  /**
   * worker null = inherit: workers default to the composer's model.
   * rules: plain-text model routing rules the lead follows ("" = none).
   */
  delegate: { worker: RosterMember | null; rules: string };
  council: {
    members: RosterMember[];
    /** null = the composer's model synthesizes. */
    synthesizer: RosterMember | null;
    /** false = read-only members in the project checkout (default). */
    worktrees: boolean;
  };
};

export const ROSTER_STORAGE_PREFIX = "ante:orchestration-roster:v1:";

export function emptyRoster(): Roster {
  return {
    version: 1,
    parallel: { vary: false, members: [] },
    delegate: { worker: null, rules: "" },
    council: { members: [], synthesizer: null, worktrees: false },
  };
}

function parseMember(value: unknown): RosterMember | null {
  const item = value as Partial<RosterMember> | null;
  if (!item || typeof item !== "object") return null;
  if (typeof item.harness !== "string" || !HARNESSES.includes(item.harness))
    return null;
  if (typeof item.model !== "string" || !item.model.trim()) return null;
  const settings: Record<string, string> = {};
  if (item.modelSettings && typeof item.modelSettings === "object") {
    for (const [key, entry] of Object.entries(item.modelSettings)) {
      if (typeof entry === "string") settings[key] = entry;
    }
  }
  return { harness: item.harness, model: item.model, modelSettings: settings };
}

function parseMembers(value: unknown): RosterMember[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, PARALLEL_MAX)
    .map(parseMember)
    .filter((member): member is RosterMember => !!member);
}

/** Validate a stored roster; anything malformed falls back to defaults. */
export function parseRoster(raw: unknown): Roster {
  const base = emptyRoster();
  const input = raw as Partial<Roster> | null;
  if (!input || typeof input !== "object" || input.version !== 1) return base;
  return {
    version: 1,
    parallel: {
      vary: input.parallel?.vary === true,
      members: parseMembers(input.parallel?.members),
    },
    delegate: {
      worker: parseMember(input.delegate?.worker),
      rules: normalizeRoutingRules(input.delegate?.rules),
    },
    council: {
      members: parseMembers(input.council?.members),
      synthesizer: parseMember(input.council?.synthesizer),
      worktrees: input.council?.worktrees === true,
    },
  };
}

const storageKey = (project: string) =>
  `${ROSTER_STORAGE_PREFIX}${pathKey(project || "")}`;

/** Last-used roster for a project (per project, G-10). */
export function loadRoster(project: string | undefined): Roster {
  if (!project) return emptyRoster();
  try {
    const raw = localStorage.getItem(storageKey(project));
    if (!raw) return emptyRoster();
    const parsed: unknown = JSON.parse(raw);
    return readInPart(storageKey(project), parsed, parseRoster(parsed));
  } catch {
    return emptyRoster();
  }
}

export function saveRoster(project: string | undefined, roster: Roster) {
  if (!project) return;
  try {
    storeItem(storageKey(project), JSON.stringify(roster));
  } catch {
    // private mode / quota
  }
}

export function sameTarget(a: RosterMember, b: RosterMember): boolean {
  return (
    a.harness === b.harness &&
    a.model === b.model &&
    JSON.stringify(sortedRecord(a.modelSettings)) ===
      JSON.stringify(sortedRecord(b.modelSettings))
  );
}

function sortedRecord(record: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * Whether the composer's pickers would offer this harness/model: the provider
 * is visible ("Show other harnesses", not hidden by the user), allowed on this
 * surface, installed once probed, and the model is in its catalog (an empty
 * catalog is not known yet, so it is not held against the choice).
 */
export function isTargetOffered(
  target: RosterMember,
  allowedHarnesses?: readonly HarnessId[],
): boolean {
  if (allowedHarnesses && !allowedHarnesses.includes(target.harness))
    return false;
  if (!isPickerProviderVisible(target.harness)) return false;
  if (hasProbedHarnessAvailability() && !isHarnessAvailable(target.harness))
    return false;
  const catalog = modelsFor(target.harness);
  return !catalog.length || catalog.some((model) => model.id === target.model);
}

export type OfferedCheck = (target: RosterMember) => boolean;

const copy = (target: RosterMember): RosterMember => ({
  harness: target.harness,
  model: target.model,
  modelSettings: { ...target.modelSettings },
});

/**
 * Exactly `count` members: saved rows first (a row the pickers no longer offer
 * falls back to the composer), padded with the composer's model.
 */
export function resolveMembers(
  saved: readonly RosterMember[],
  composer: RosterMember,
  count: number,
  offered: OfferedCheck = isTargetOffered,
): RosterMember[] {
  return Array.from({ length: count }, (_, i) => {
    const row = saved[i];
    return copy(row && offered(row) ? row : composer);
  });
}

export function resolveParallelMembers(
  roster: Roster,
  composer: RosterMember,
  count: number,
  offered: OfferedCheck = isTargetOffered,
): RosterMember[] {
  const n = clampParallelCount(count);
  return roster.parallel.vary
    ? resolveMembers(roster.parallel.members, composer, n, offered)
    : Array.from({ length: n }, () => copy(composer));
}

export function resolveCouncil(
  roster: Roster,
  composer: RosterMember,
  count: number,
  offered: OfferedCheck = isTargetOffered,
): { members: RosterMember[]; synthesizer: RosterMember; worktrees: boolean } {
  const synth = roster.council.synthesizer;
  return {
    members: resolveMembers(
      roster.council.members,
      composer,
      clampParallelCount(count),
      offered,
    ),
    synthesizer: copy(synth && offered(synth) ? synth : composer),
    worktrees: roster.council.worktrees,
  };
}

/** The project's routing rules for Delegate, trimmed; "" when none. */
export function delegateRoutingRules(roster: Roster): string {
  return normalizeRoutingRules(roster.delegate.rules);
}

/** The chosen default worker, or null when workers inherit the composer. */
export function resolveDelegateWorker(
  roster: Roster,
  composer: RosterMember,
  offered: OfferedCheck = isTargetOffered,
): RosterMember | null {
  const worker = roster.delegate.worker;
  if (!worker || !offered(worker) || sameTarget(worker, composer)) return null;
  return copy(worker);
}

/** Update one row, filling earlier empty rows with the composer's model. */
export function setRosterRow(
  rows: readonly RosterMember[],
  index: number,
  composer: RosterMember,
  patch: Partial<RosterMember>,
): RosterMember[] {
  const next = rows.slice(0, PARALLEL_MAX).map(copy);
  while (next.length <= index) next.push(copy(composer));
  next[index] = { ...next[index], ...patch };
  return next;
}

/** "Claude · Opus 5.5 · High": provider, model name and effort if any. */
export function rosterMemberLabel(
  target: Pick<RosterMember, "harness" | "model"> & {
    modelSettings?: Record<string, string>;
  },
  options: { harness?: boolean } = {},
): string {
  const model = resolveModel(target.harness, target.model);
  const effort = modelEffortLabel(model, target.modelSettings);
  return [
    options.harness === false ? undefined : HARNESS_TITLE[target.harness],
    // "Claude Code · Opus 5.5", not "Claude Code · Claude Opus 5.5".
    (target.harness === "claude" ? model.name.replace(/^Claude /, "") : model.name) ||
      target.model,
    effort,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "Claude · Opus 5.5 ×2, Codex · GPT-5" for footers and summaries. */
export function rosterSummary(members: readonly RosterMember[]): string {
  const counts = new Map<string, number>();
  for (const member of members) {
    const label = rosterMemberLabel(member);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(", ");
}
