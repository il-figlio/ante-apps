import * as LocalAuthentication from "expo-local-authentication";
import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

const STORAGE_KEY = "appLock.enabled";
/** Where the pairing is kept (ConnectionProvider's PAIRING key); only its presence is read here. */
const PAIRING_KEY = "ante.mobile.pairing";

/**
 * The app lock is opt-in. Before that, a missing setting meant "on", so a
 * missing value is a legacy install, and the safest choice is to keep the
 * lock on for anyone who already went through it: a phone that is paired to
 * a desktop (and so shows transcripts) had the lock on implicitly, and keeps
 * it. A phone that has never paired had nothing to protect, so starts off.
 * The decision is written back, so it never flips later (e.g. on unpairing).
 */
export function resolveAppLockDefault(stored: string | null, paired: boolean): boolean {
  if (stored === "true") return true;
  if (stored === "false") return false;
  return paired;
}

function load(): boolean {
  try {
    const stored = Storage.getItemSync(STORAGE_KEY);
    const value = resolveAppLockDefault(stored, Storage.getItemSync(PAIRING_KEY) !== null);
    // Written at once, so a choice made later is never overwritten by this one.
    if (stored === null)
      try {
        Storage.setItemSync(STORAGE_KEY, String(value));
      } catch {
        // Not kept: decided again from the pairing on the next launch.
      }
    return value;
  } catch {
    // Unreadable storage: fail closed. The lock is a no-op without a passcode.
    return true;
  }
}

let enabled: boolean | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether the app lock is on (opt-in; see resolveAppLockDefault); not a secret, so plain storage. */
export function isAppLockEnabled(): boolean {
  return (enabled ??= load());
}

/**
 * Saves first, then changes memory, so the switch never shows a setting a cold
 * start would not keep. If the save throws, the error is passed on to the
 * caller, the old setting stays, and listeners are not told.
 */
export function setAppLockEnabled(next: boolean) {
  Storage.setItemSync(STORAGE_KEY, String(next));
  enabled = next;
  listeners.forEach((listener) => listener());
}

export function useAppLockEnabled() {
  return useSyncExternalStore(subscribe, isAppLockEnabled, () => false);
}

/**
 * Whether the device can lock at all: some biometric or passcode is set up.
 * Without one the lock is a no-op, never a lockout. Only the system's own "nothing is set up" counts:
 * when it can't say, the phone asks to authenticate, and stays locked unless that passes.
 */
export async function lockAvailable(): Promise<boolean> {
  try {
    return (
      (await LocalAuthentication.getEnrolledLevelAsync()) !==
      LocalAuthentication.SecurityLevel.NONE
    );
  } catch {
    return true;
  }
}

/**
 * Asks for Face ID, falling back to the device passcode. Resolves true when
 * the user passed, or when the device has nothing enrolled (no lockout); false
 * when they cancelled or failed. Used by the lock, and later before Approve.
 */
export type StrictAuth = "passed" | "cancelled" | "unavailable";

/**
 * Face ID (or the device passcode) before an approval, failing closed:
 * `authenticateAsync` is called directly, with no "nothing enrolled, so no
 * lock" shortcut. Only an explicit success passes. A device with no biometrics
 * or passcode, or any error, is "unavailable": the phone must not decide, and
 * the approval waits for the desktop.
 */
export async function authenticateStrict(reason: string): Promise<StrictAuth> {
  try {
    const result = await LocalAuthentication.authenticateAsync({ promptMessage: reason });
    if (result.success === true) return "passed";
    const error = "error" in result ? String(result.error) : "";
    return /not_enrolled|passcode_not_set|not_available|biometric|no_hardware/i.test(error) ? "unavailable" : "cancelled";
  } catch {
    return "unavailable";
  }
}

export async function authenticate(reason: string): Promise<boolean> {
  if (!(await lockAvailable())) return true;
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
    });
    return result.success;
  } catch {
    return false;
  }
}

export type LockMethod = "face" | "fingerprint" | "passcode" | "none";

/**
 * What the lock will actually ask for. `supportedAuthenticationTypes` lists
 * the hardware, not what is enrolled, so the enrolled level decides first:
 * nothing enrolled is "none", a PIN or passcode alone is "passcode", and only
 * with a biometric enrolled does the hardware type name the method.
 */
export function lockMethod(
  types: readonly number[],
  level: number,
): LockMethod {
  if (level === LocalAuthentication.SecurityLevel.NONE) return "none";
  if (level === LocalAuthentication.SecurityLevel.SECRET) return "passcode";
  if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) return "face";
  if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) return "fingerprint";
  // A biometric is enrolled on a type we don't name (e.g. iris).
  return "passcode";
}

/** Names the method for the person: "Face ID", "Touch ID", or the passcode, in the platform's words. */
export function lockMethodLabel(method: LockMethod, os: string): string {
  const ios = os === "ios";
  switch (method) {
    case "face":
      return ios ? "Face ID" : "face unlock";
    case "fingerprint":
      return ios ? "Touch ID" : "your fingerprint";
    case "passcode":
      return ios ? "your passcode" : "your screen lock";
    default:
      return "";
  }
}

export async function currentLockMethod(): Promise<LockMethod> {
  try {
    const [types, level] = await Promise.all([
      LocalAuthentication.supportedAuthenticationTypesAsync(),
      LocalAuthentication.getEnrolledLevelAsync(),
    ]);
    return lockMethod(types, level);
  } catch {
    // Not "none": Settings turns the lock off without asking on a phone with nothing set up.
    return "passcode";
  }
}

export type LockResult = "passed" | "cancelled" | "lockout" | "unavailable" | "failed";

/** Maps a failed `authenticateAsync` error code. Unknown codes are a plain failure, never a pass. */
export function classifyAuthError(error: string): Exclude<LockResult, "passed"> {
  if (/user_cancel|system_cancel|app_cancel|user_fallback/.test(error)) return "cancelled";
  if (/lockout/.test(error)) return "lockout";
  if (/not_enrolled|passcode_not_set|not_available|no_hardware/.test(error)) return "unavailable";
  return "failed";
}

/**
 * The lock prompt with a result the screen can explain. The device passcode
 * fallback stays enabled (`disableDeviceFallback` is left false), so after
 * failed Face ID or Touch ID attempts the system offers the passcode, and a
 * lockout is cleared by it. A device with nothing enrolled passes: the lock
 * is a no-op there, never a lockout.
 */
export async function authenticateLock(reason: string): Promise<LockResult> {
  if (!(await lockAvailable())) return "passed";
  try {
    const result = await LocalAuthentication.authenticateAsync({ promptMessage: reason });
    if (result.success) return "passed";
    return classifyAuthError("error" in result ? String(result.error) : "");
  } catch {
    return "failed";
  }
}

/** The line shown under the lock after a result other than a pass. */
export function lockResultMessage(result: LockResult): string {
  switch (result) {
    case "cancelled":
      return "Unlock cancelled. Tap Unlock to try again.";
    case "lockout":
      return "Too many attempts. Use your passcode to unlock.";
    case "unavailable":
      return "Face ID and the passcode aren’t available. Check your phone’s settings.";
    default:
      return "Couldn’t unlock. Try again.";
  }
}
