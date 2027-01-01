// Voice settings: per-viewer conveniences kept in localStorage (enable, shortcut, history opt-in). The private
// dictionary and the history file live in Rust, under the app data directory, never here.
import { storeItem } from "../../../shared/lib/storedChange";
import { DEFAULT_SHORTCUT, parseShortcut } from "./shortcut";

const KEYS = { enabled: "ante.voice.enabled", shortcut: "ante.voice.shortcut", history: "ante.voice.history" } as const;
const EVENT = "ante-voice-settings";

export type VoiceSettings = { enabled: boolean; shortcut: string; history: boolean };

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function loadVoiceSettings(): VoiceSettings {
  const shortcut = read(KEYS.shortcut);
  return {
    enabled: read(KEYS.enabled) !== "0",
    shortcut: shortcut && parseShortcut(shortcut) ? shortcut : DEFAULT_SHORTCUT,
    // History is sensitive plaintext: off unless the owner turned it on.
    history: read(KEYS.history) === "1",
  };
}

export function saveVoiceSettings(patch: Partial<VoiceSettings>): VoiceSettings {
  const next = { ...loadVoiceSettings(), ...patch };
  if (!parseShortcut(next.shortcut)) next.shortcut = DEFAULT_SHORTCUT;
  try {
    storeItem(KEYS.enabled, next.enabled ? "1" : "0");
    storeItem(KEYS.shortcut, next.shortcut);
    storeItem(KEYS.history, next.history ? "1" : "0");
  } catch {
    // private mode or quota: the settings stay at their defaults
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
  return next;
}

export function subscribeVoiceSettings(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

/** A stable snapshot for useSyncExternalStore. */
let cached: { key: string; value: VoiceSettings } | null = null;
export function voiceSettingsSnapshot(): VoiceSettings {
  const v = loadVoiceSettings();
  const key = JSON.stringify(v);
  if (!cached || cached.key !== key) cached = { key, value: v };
  return cached.value;
}
