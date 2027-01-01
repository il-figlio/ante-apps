import { getRecordingPermissionsAsync } from "expo-audio";
import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";

/**
 * Microphone access as the idle mic button shows it. Speech-recognition
 * authorization is not asked for: the native module drives `SpeechTranscriber`
 * on a file, which has no authorization API in the package (see
 * VOICE_SPEC 1.6; CLICKTHROUGH 3.6 on a fresh install is the proof).
 */
export type MicAccess = "unknown" | "granted" | "undetermined" | "denied";

export function micAccessFrom(p: { granted: boolean; canAskAgain: boolean }): MicAccess {
  if (p.granted) return "granted";
  return p.canAskAgain ? "undetermined" : "denied";
}

export async function readMicAccess(): Promise<MicAccess> {
  try {
    return micAccessFrom(await getRecordingPermissionsAsync());
  } catch {
    return "unknown";
  }
}

/** The current access, re-read when the app returns (the person may have used Settings). */
export function useMicAccess() {
  const [access, setAccess] = useState<MicAccess>("unknown");
  const refresh = useCallback(() => {
    void readMicAccess().then(setAccess);
  }, []);
  useEffect(() => {
    refresh();
    const sub = AppState.addEventListener("change", (s) => s === "active" && refresh());
    return () => sub.remove();
  }, [refresh]);
  return { access, refresh };
}
