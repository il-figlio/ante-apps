import type { HarnessId } from "./session";

/**
 * Agents that Ante no longer runs: they acted without asking, whatever access mode was shown. Their chats, automations
 * and Antes stay as they are, so the ids stay known. What stops them is where a process is started (`check_harness_binary`
 * in harness.rs, `HostChildBackend`); here they are only not offered, and the reason is said.
 */
const RETIRED: ReadonlyMap<HarnessId, string> = new Map<HarnessId, string>([
  ["pi", "Pi"],
  ["omp", "omp"],
  ["fx", "fx"],
]);

export const isRetiredHarness = (id: HarnessId): boolean => RETIRED.has(id);

/** The words of harness.rs. */
export const retiredNotice = (id: HarnessId): string => `Ante no longer runs ${RETIRED.get(id) ?? id}.`;

export const chooseAnother = (id: HarnessId): string => `${retiredNotice(id)} Choose another agent to go on.`;
