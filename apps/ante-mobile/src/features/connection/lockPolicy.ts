import type { TimeAway } from "./nativeLink";

/** Face ID or passcode is asked after this long in the background. */
export const LOCK_AFTER_MS = 5 * 60 * 1000;

/**
 * Whether coming back to the foreground needs unlocking: the app was in the
 * background (not merely inactive, which Face ID's own prompt causes) for
 * longer than five minutes. A clock set backwards locks, to be safe.
 *
 * `backgroundedAt` is when JS heard of it. That is too late to time by if iOS suspended the app first, but
 * JS does always hear, before it hears the app is active again. So `timed`, the time iOS counted, decides,
 * and a missing or unknown one locks if JS heard of the background at all. Null: no native clock (Android).
 */
export function needsUnlock(backgroundedAt: number | null, now: number, timed: TimeAway | null = null): boolean {
  if (typeof timed === "number" && !(timed <= LOCK_AFTER_MS)) return true;
  if (backgroundedAt === null) return false;
  if (timed === "none" || timed === "unknown") return true;
  const away = now - backgroundedAt;
  return away < 0 || away > LOCK_AFTER_MS;
}
