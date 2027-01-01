// The Tauri side of dictation. The webview never opens the microphone: it receives a level, the elapsed time
// and the final text. No call takes a path or returns audio.
import { Channel, invoke } from "@tauri-apps/api/core";
import type { VoiceStatus } from "./voiceMachine";

export type VoiceChannelEvent =
  | { kind: "level"; level: number; elapsedMs: number }
  | { kind: "limit" }
  | { kind: "error"; code: string };

export type VoiceResult = { text: string; seconds: number; cancelled: boolean };

export type DictionaryTerm = { canonical: string; aliases: string[]; pronunciation?: string | null; enabled: boolean };
export type VoiceDictionary = { terms: DictionaryTerm[] };

export interface VoiceApi {
  status(): Promise<VoiceStatus>;
  start(onEvent: (event: VoiceChannelEvent) => void): Promise<void>;
  finish(): Promise<VoiceResult>;
  cancel(): Promise<void>;
  openMicrophoneSettings(): Promise<void>;
  dictionaryGet(): Promise<VoiceDictionary>;
  dictionaryPut(dictionary: VoiceDictionary): Promise<void>;
  historyAppend(text: string, seconds: number): Promise<void>;
  /** Mirror the owner's history switch into Rust, which refuses appends while it is off (main window only). */
  setHistory?(enabled: boolean): Promise<void>;
  /** Voice was turned off: Rust unloads the helper's LaunchAgent and removes its plist (main window only). */
  release?(): Promise<void>;
  historyGet(): Promise<string>;
  historyClear(): Promise<void>;
}

/** Tauri rejects with the Rust error string (a short code). */
export const errorCode = (e: unknown): string => (typeof e === "string" ? e : e instanceof Error ? e.message : "failed");

export const voiceApi: VoiceApi = {
  status: () => invoke<VoiceStatus>("voice_status"),
  start: (onEvent) => {
    const channel = new Channel<VoiceChannelEvent>();
    channel.onmessage = onEvent;
    return invoke("voice_start", { channel });
  },
  finish: () => invoke<VoiceResult>("voice_finish"),
  cancel: () => invoke("voice_cancel"),
  openMicrophoneSettings: () => invoke("voice_open_microphone_settings"),
  dictionaryGet: () => invoke<VoiceDictionary>("voice_dictionary_get"),
  dictionaryPut: (dictionary) => invoke("voice_dictionary_put", { dictionary }),
  historyAppend: (text, seconds) => invoke("voice_history_append", { text, seconds }),
  setHistory: (enabled) => invoke("voice_history_set", { enabled }),
  release: () => invoke("voice_release"),
  historyGet: () => invoke<string>("voice_history_get"),
  historyClear: () => invoke("voice_history_clear"),
};
