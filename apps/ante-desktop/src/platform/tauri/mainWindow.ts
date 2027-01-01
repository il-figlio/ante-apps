import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * True in the primary window. Singleton background work (Parallel runs, the
 * reminder poller) runs only here so extra windows cannot duplicate it or
 * overwrite its shared state. Outside Tauri (tests, browser) it is true.
 */
export function isMainWindow(): boolean {
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return true;
  }
}
