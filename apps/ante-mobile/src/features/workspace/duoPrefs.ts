import Storage from "expo-sqlite/kv-store";

import type { InspectorSize, SidebarMode } from "./duoLayout";

const SIDEBAR_MODE_KEY = "ante.mobile.duo.sidebarMode";
const INSPECTOR_SIZE_KEY = "ante.mobile.duo.inspectorSize";

export type DuoPrefs = {
  sidebarMode: SidebarMode;
  inspectorSize: InspectorSize;
};

const DEFAULT_PREFS: DuoPrefs = {
  sidebarMode: "expanded",
  inspectorSize: "standard",
};

function isSidebarMode(value: string | null): value is SidebarMode {
  return value === "expanded" || value === "rail";
}

function isInspectorSize(value: string | null): value is InspectorSize {
  return value === "compact" || value === "standard" || value === "wide";
}

/** Reads persisted Duo layout preferences, falling back safely if storage is unavailable. */
export function readDuoPrefs(): DuoPrefs {
  try {
    const sidebar = Storage.getItemSync(SIDEBAR_MODE_KEY);
    const inspector = Storage.getItemSync(INSPECTOR_SIZE_KEY);
    return {
      sidebarMode: isSidebarMode(sidebar) ? sidebar : DEFAULT_PREFS.sidebarMode,
      inspectorSize: isInspectorSize(inspector) ? inspector : DEFAULT_PREFS.inspectorSize,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writeDuoSidebarMode(mode: SidebarMode): void {
  try {
    Storage.setItemSync(SIDEBAR_MODE_KEY, mode);
  } catch {
    // Non-critical UI preference; ignore storage failures.
  }
}

export function writeDuoInspectorSize(size: InspectorSize): void {
  try {
    Storage.setItemSync(INSPECTOR_SIZE_KEY, size);
  } catch {
    // Non-critical UI preference; ignore storage failures.
  }
}
