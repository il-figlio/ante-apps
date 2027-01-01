import { invoke } from "@tauri-apps/api/core";
import { parseGroups, type ParallelGroup } from "./parallelGroup";

/**
 * Group records ride the orchestration-run store (`control_save` /
 * `control_load`, SQLite `orchestration_runs`) under one reserved key. The
 * blob has no `tasks` array, so the orchestration sidebar index ignores it.
 */
export const PARALLEL_STORE_KEY = "ante:parallel-groups";

export async function loadParallelState(): Promise<unknown> {
  const raw = await invoke<string | null>("control_load", {
    leadId: PARALLEL_STORE_KEY,
  });
  return raw ? JSON.parse(raw) : null;
}

/**
 * For the start, after which the runs that could be read are saved again. When some could not be, all of it is kept
 * under another key first. Throws when that fails: then nothing may be saved either.
 */
export async function loadParallelStateToKeep(): Promise<unknown> {
  const state = await loadParallelState();
  const groups = (state as { groups?: unknown } | null)?.groups;
  if (state !== null && !(Array.isArray(groups) && parseGroups(state).length === groups.length)) {
    await invoke("control_save", { leadId: `${PARALLEL_STORE_KEY}:kept-${Date.now()}`, state: JSON.stringify({ kept: state }) });
  }
  return state;
}

export async function saveParallelState(state: {
  version: 1;
  groups: ParallelGroup[];
}): Promise<void> {
  await invoke("control_save", {
    leadId: PARALLEL_STORE_KEY,
    state: JSON.stringify(state),
  });
}
