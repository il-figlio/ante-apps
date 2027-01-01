import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { linkErrorFrom } from "./linkError";

export type AppCoverState = {
  visible: boolean;
  /** Whether it may go up by itself when the app is left; the lock then takes it down on return. */
  armed: boolean;
  locked: boolean;
  title: string;
  note: string | null;
  action: string;
  background: string;
  content: string;
  muted: string;
};
type NativeLink = {
  execute(input: string): Promise<string>;
  hideScrollEdgeEffects?(testID: string): Promise<boolean>;
  nativeTranscriptVersion?: number;
  typingPostureVersion?: number;
  materializeMarkVersion?: number;
  logoFieldVersion?: number;
  transcriptCacheVersion?: number;
  transcriptCacheOpen?(pin: string): Promise<void>;
  transcriptCacheErase?(pin: string, conversations: string[]): Promise<{ erased?: unknown; legacyKept?: unknown } | null>;
  appCoverVersion?: number;
  setAppCover?(state: AppCoverState): Promise<void>;
  addListener?(event: "onAppCoverUnlock", listener: () => void): { remove(): void };
  timeAwayVersion?: number;
  takeTimeAway?(): number | null;
  backgroundFoldersVersion?: number;
  backgroundFoldersErase?(pin: string): Promise<{ erased?: unknown; legacyKept?: unknown } | null>;
};
/** A native count, or null when it is missing or invalid: unknown is not zero. */
const countOf = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const module = requireOptionalNativeModule<NativeLink>("AnteLink");
// Older development builds and Android retain the existing transcript.
export const hasNativeTranscript =
  Platform.OS === "ios" && module?.nativeTranscriptVersion === 1;

/**
 * The native transcript's snapshots, kept per paired desktop (TranscriptCache in TranscriptSession.swift):
 * opened for each new pairing, and closed and erased by "Forget this desktop".
 */
export const transcriptSnapshots = {
  async open(pin: string) {
    if (hasNativeTranscript && module?.transcriptCacheVersion === 1) await module.transcriptCacheOpen?.(pin);
  },
  async erase(pin: string, conversations: string[]) {
    // Without the native transcript this build keeps no snapshots.
    if (!hasNativeTranscript) return { erased: true, legacyKept: 0 };
    if (module?.transcriptCacheVersion !== 1 || !module.transcriptCacheErase)
      throw new Error("This build cannot erase native transcript snapshots");
    const result = await module.transcriptCacheErase(pin, conversations);
    // Absent or malformed: the native side could not count them, which is not the same as none.
    return { erased: result?.erased === true, legacyKept: countOf(result?.legacyKept) };
  },
};

/**
 * The project-background folders, erased natively (BackgroundFolders.swift): expo-file-system's
 * `exists` is also false for a folder it can't read, so it can't prove one is gone. A build without
 * this control can't either, and says so rather than claim erasure.
 */
export const backgroundFolders = {
  async erase(pin: string) {
    if (module?.backgroundFoldersVersion !== 1 || !module.backgroundFoldersErase)
      throw new Error("This build cannot verify that project backgrounds are erased");
    const result = await module.backgroundFoldersErase(pin);
    return { erased: result?.erased === true, legacyKept: countOf(result?.legacyKept) };
  },
};

/**
 * The iOS lock and privacy cover, in a native window over every screen, sheet and alert (AppCover.swift).
 * Null where there is none (Android), which keeps the Modal.
 */
export const appCover =
  Platform.OS === "ios" && module?.appCoverVersion === 2 && module.setAppCover && module.addListener
    ? {
        set: (state: AppCoverState) => module.setAppCover!(state),
        onUnlock: (listener: () => void) => module.addListener!("onAppCoverUnlock", listener),
      }
    : null;

/** Milliseconds away; "none" when the app never went to the background; "unknown" when it can't be told. */
export type TimeAway = number | "none" | "unknown";

/**
 * The longest time in the background since this was last asked, timed by iOS's own notices
 * (TimeAway.swift). Null only on Android, which has no native clock and leaves the lock its own.
 */
export function takeTimeAway(): TimeAway | null {
  if (Platform.OS !== "ios") return null;
  try {
    if (module?.timeAwayVersion !== 1 || !module.takeTimeAway) return "unknown";
    const away = module.takeTimeAway();
    if (away === null) return "none";
    return typeof away === "number" && Number.isFinite(away) && away >= 0 ? away : "unknown";
  } catch {
    return "unknown";
  }
}

export const hasTypingPosture =
  Platform.OS === "ios" && module?.typingPostureVersion === 1;

export const hasMaterializeMark =
  Platform.OS === "ios" && (module?.materializeMarkVersion ?? 0) >= 1;

/** Version 2 of the mark view takes its shape from JS (a sprite mask); 1 knows only the Antigma mark. */
export const hasMaterializeSprite =
  Platform.OS === "ios" && (module?.materializeMarkVersion ?? 0) >= 2;

/** The tiny-logo backdrop, drawn natively. */
export const hasLogoField =
  Platform.OS === "ios" && module?.logoFieldVersion === 1;

export type Identity = { certificate: string; privateKey: string };
export type Address = { host: string; port: number };
export type Desktop = {
  name: string;
  fingerprint: string;
  addresses: Address[];
  deviceId: string;
  /** Local SecureStore slot. Its absence selects the original invitation identity. */
  boxSlot?: 0 | 1;
};
export type Pairing = { desktop: Desktop; identity: Identity };

export async function nativeCall<T>(input: object): Promise<T> {
  if (!module)
    throw new Error("Rebuild Ante Mobile to connect to Ante Desktop or Ante Box.");
  const response = JSON.parse(await module.execute(JSON.stringify(input)));
  // Carries who failed: only a desktop refusal code may settle a command (N1).
  if (!response.ok) throw linkErrorFrom(response);
  return response.result as T;
}
export function request<T>(
  pairing: Pairing,
  method: string,
  params: object = {},
  id = makeCommandId(),
): Promise<T> {
  return nativeCall({
    operation: "exchange",
    identity: pairing.identity,
    pin: pairing.desktop.fingerprint,
    addresses: pairing.desktop.addresses,
    request: { version: 1, id, method, params },
  });
}
/**
 * Opens a watch: the desktop keeps the request's stream open and writes each
 * change to it. Pull them with `nextUpdates`; `closeWatch` stops it.
 */
export async function openWatch(
  pairing: Pairing,
  method: string,
  params: object,
): Promise<number> {
  const { watchId } = await nativeCall<{ watchId: number }>({
    operation: "watch",
    identity: pairing.identity,
    pin: pairing.desktop.fingerprint,
    addresses: pairing.desktop.addresses,
    request: { version: 1, id: makeCommandId(), method, params },
  });
  return watchId;
}
/** The updates that arrived, waiting up to `timeoutMs` for the first; throws once the watch ended. */
export async function nextUpdates<T>(
  watchId: number,
  timeoutMs: number,
): Promise<T[]> {
  const { updates } = await nativeCall<{ updates: T[] }>({
    operation: "next",
    watchId,
    timeoutMs,
  });
  return updates;
}
export function closeWatch(watchId: number) {
  return nativeCall({ operation: "unwatch", watchId }).catch(() => {});
}
export function makeCommandId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
export { parseInvitation } from "./invitation";

/**
 * Turns off iOS's scroll edge effects on the scroll view tagged `testID`, so
 * only the screen's own gradual blur shows under its header (see
 * ScrollEdgeEffects). Call once the scroll view is laid out.
 */
export function hideScrollEdgeEffects(testID: string) {
  void module?.hideScrollEdgeEffects?.(testID);
}
