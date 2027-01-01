import { HARNESSES } from "../../sessions/model/session";
import { isHarnessSurfaceVisible } from "../../settings/model/otherHarnesses";
import { modelsFor } from "../../sessions/model/models";
import {
  isHarnessAvailable,
  probeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import {
  clampWorkerBudget,
  DEFAULT_ORCHESTRATION_WORKERS,
  validateOrchestrationSettings,
} from "./orchestrationPlan";

export type DelegateDefaults = {
  /** Worker budget from the composer chip; clamped to 1-6. */
  maxWorkers?: number;
  /** Composer model; workers default to it (listed first in the catalog). */
  preferred?: { harness: string; model: string };
  /** G-10 roster: default worker model and settings, when not the composer's. */
  defaultWorker?: {
    harness: string;
    model: string;
    modelSettings: Record<string, string>;
  };
  /** The composer's model: the lead's own, the last routing fallback. */
  composer?: { harness: string; model: string };
  /** Per-project plain-text routing rules; empty or absent = none. */
  routingRules?: string;
};

/** Put the composer's model first so worker defaults inherit from it. */
export function preferChoice<T extends { harness: string; model: string }>(
  choices: T[],
  preferred?: DelegateDefaults["preferred"],
): T[] {
  if (!preferred) return choices;
  const index = choices.findIndex(
    (choice) =>
      choice.harness === preferred.harness && choice.model === preferred.model,
  );
  if (index <= 0) return choices;
  return [choices[index], ...choices.filter((_, i) => i !== index)];
}

/** Discover worker choices only when the user sends an orchestration request. */
export async function discoverOrchestrationSettings(
  defaults: DelegateDefaults = {},
) {
  await probeHarnessAvailability();
  const installed = HARNESSES.filter(
    (id) => isHarnessAvailable(id) && isHarnessSurfaceVisible(id),
  );
  await refreshHarnessCatalogs(installed);
  const choices = installed
    .filter(isHarnessAvailable)
    .flatMap((harness) =>
      modelsFor(harness).map(({ id, name }) => ({
        harness,
        model: id,
        name,
      })),
    );
  return validateOrchestrationSettings({
    maxWorkers:
      defaults.maxWorkers === undefined
        ? DEFAULT_ORCHESTRATION_WORKERS
        : clampWorkerBudget(defaults.maxWorkers),
    choices: preferChoice(choices, defaults.preferred),
    ...(defaults.defaultWorker ? { defaultWorker: defaults.defaultWorker } : {}),
    ...(defaults.composer ? { composer: defaults.composer } : {}),
    ...(defaults.routingRules ? { routingRules: defaults.routingRules } : {}),
  });
}
