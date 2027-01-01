import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

/**
 * Whether this build can take dictation. The build itself says so (`voice_built`), so no flag can disagree with
 * it. Until it has answered, nothing about voice is shown.
 */
let built = false;
let asked = false;
const listeners = new Set<() => void>();

export function voiceBuilt(): boolean {
  return built;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!asked) {
    asked = true;
    void Promise.resolve()
      .then(() => invoke<boolean>("voice_built"))
      .then((value) => {
        built = value === true;
        for (const each of [...listeners]) each();
      })
      .catch(() => {
        asked = false;
      });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function useVoiceBuilt(): boolean {
  return useSyncExternalStore(subscribe, voiceBuilt, voiceBuilt);
}

/** Test seam. */
export function setVoiceBuilt(value: boolean): void {
  asked = true;
  built = value;
  for (const each of [...listeners]) each();
}
