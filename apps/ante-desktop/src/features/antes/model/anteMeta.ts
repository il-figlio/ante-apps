import { storeItem } from "../../../shared/lib/storedChange";
import { ANTES_CHANGED, findAnte, listAntes, type Ante } from "./ante";

/**
 * Per-Ante data the chief maintains beside the roster. Kept apart from the
 * roster itself (and from chiefAnte.ts) so the roster's readers can honour
 * `archived` without importing the chief.
 */
const META_KEY = "ante:ante-meta";

export type AnteMeta = {
  /** Archived Antes leave the roster, the phone catalog and the habit scheduler. Nothing is deleted. */
  archived?: boolean;
};

function readMetas(): Record<string, AnteMeta> {
  try {
    const parsed = JSON.parse(localStorage.getItem(META_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function anteMeta(id: string): AnteMeta {
  return readMetas()[id] ?? {};
}

export function setAnteMeta(id: string, patch: AnteMeta): AnteMeta {
  const all = readMetas();
  const next = { ...(all[id] ?? {}), ...patch };
  try {
    storeItem(META_KEY, JSON.stringify({ ...all, [id]: next }));
    window.dispatchEvent(new Event(ANTES_CHANGED));
  } catch {
    // Not persisted; the caller still sees the merged value.
  }
  return next;
}

export function isAnteArchived(id: string): boolean {
  return anteMeta(id).archived === true;
}

/** The roster of Antes in use: archived ones are left out. */
export function listActiveAntes(): Ante[] {
  return listAntes().filter((ante) => !isAnteArchived(ante.id));
}

export function findActiveAnte(id: string): Ante | undefined {
  const ante = findAnte(id);
  return ante && !isAnteArchived(id) ? ante : undefined;
}
