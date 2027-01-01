import { isRetiredHarness } from "../../sessions/model/retiredHarnesses";
import { storeItem } from "../../../shared/lib/storedChange";
import { useSyncExternalStore } from "react";
import type { HarnessId } from "../../sessions/model/session";

/**
 * "Show other harnesses": Ante is the product's harness. The other providers,
 * their MCP targets, Devin accounts and the idle games/mascot extras stay in
 * the code but are hidden until this is turned on. Existing sessions on a
 * hidden harness still open and run.
 */
const SHOW_OTHER_HARNESSES_KEY = "ante-desktop.showOtherHarnesses";

export const SHOW_OTHER_HARNESSES_DEFAULT = false;

/** Fired on `window` when the setting flips. */
export const SHOW_OTHER_HARNESSES_CHANGE_EVENT =
  "ante-desktop:show-other-harnesses-change";

let testOverride: boolean | null = null;

/** Test seam: pins the setting regardless of storage. `null` unpins it. */
export function setShowOtherHarnessesForTests(value: boolean | null) {
  testOverride = value;
}

const LAST_MODEL_KEY = "ante-desktop.lastModel";
const DEFAULT_MODELS_KEY = "ante-desktop.defaultModels";
const PROJECT_PROVIDERS_KEY = "ante-desktop.projectProviderSettings.v1";

const isOther = (value: unknown): boolean =>
  typeof value === "string" && value !== "" && value !== "ante";

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * True when saved state already points at a non-Ante harness: the last model
 * choice, a per-harness default model, a project default/model, or any given
 * session harness. Used for the one-time migration of installs that predate
 * the "Show other harnesses" setting, so their work does not silently vanish.
 */
export function savedStateUsesOtherHarness(
  sessionHarnesses: readonly string[] = [],
): boolean {
  if (sessionHarnesses.some(isOther)) return true;
  const last = readJson(LAST_MODEL_KEY) as { harness?: unknown } | null;
  if (last && isOther(last.harness)) return true;
  const defaults = readJson(DEFAULT_MODELS_KEY);
  if (defaults && typeof defaults === "object" && Object.keys(defaults).some(isOther))
    return true;
  const projects = readJson(PROJECT_PROVIDERS_KEY);
  if (projects && typeof projects === "object") {
    for (const entry of Object.values(projects as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const settings = entry as { defaultHarness?: unknown; models?: unknown };
      if (isOther(settings.defaultHarness)) return true;
      if (
        settings.models &&
        typeof settings.models === "object" &&
        Object.keys(settings.models).some(isOther)
      )
        return true;
    }
  }
  return false;
}

export function loadShowOtherHarnesses(): boolean {
  if (testOverride !== null) return testOverride;
  try {
    const raw = localStorage.getItem(SHOW_OTHER_HARNESSES_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // private mode / blocked storage
  }
  // Never set: existing installs that already use another harness keep it.
  return savedStateUsesOtherHarness() || SHOW_OTHER_HARNESSES_DEFAULT;
}

/**
 * One-time migration. While the flag was never set, turn it ON (and persist)
 * as soon as saved sessions or settings reference a non-Ante harness. Never
 * overrides an explicit choice. OFF stays the unset default for fresh installs.
 */
export function migrateShowOtherHarnesses(
  sessionHarnesses: readonly string[] = [],
): boolean {
  if (testOverride !== null) return testOverride;
  try {
    if (localStorage.getItem(SHOW_OTHER_HARNESSES_KEY) !== null)
      return loadShowOtherHarnesses();
  } catch {
    return loadShowOtherHarnesses();
  }
  if (savedStateUsesOtherHarness(sessionHarnesses)) {
    saveShowOtherHarnesses(true);
    return true;
  }
  return SHOW_OTHER_HARNESSES_DEFAULT;
}

export function saveShowOtherHarnesses(value: boolean) {
  try {
    storeItem(SHOW_OTHER_HARNESSES_KEY, value ? "1" : "0");
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(SHOW_OTHER_HARNESSES_CHANGE_EVENT, {
      detail: value,
    }),
  );
}

export function subscribeShowOtherHarnesses(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SHOW_OTHER_HARNESSES_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(
      SHOW_OTHER_HARNESSES_CHANGE_EVENT,
      onStoreChange,
    );
}

/** Whether a harness may appear in pickers, settings and new-session choices. */
export function isHarnessSurfaceVisible(
  id: HarnessId,
  show: boolean = loadShowOtherHarnesses(),
): boolean {
  return id === "ante" || (show && !isRetiredHarness(id));
}

export function useShowOtherHarnesses(): boolean {
  return useSyncExternalStore(
    subscribeShowOtherHarnesses,
    loadShowOtherHarnesses,
    () => SHOW_OTHER_HARNESSES_DEFAULT,
  );
}
