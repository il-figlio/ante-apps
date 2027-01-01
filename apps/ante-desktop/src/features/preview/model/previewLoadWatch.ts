/**
 * Self-healing for the preview/plugin pane: a page that never finishes loading
 * (a failed navigation raises no "finished" event, and a wedged server leaves
 * the request hanging) is retried once, then reported with a Reload button.
 * Pure: the dock feeds it the page state once a second.
 */

/** A load with no "finished" after this long counts as stalled. */
export const LOAD_STALL_MS = 15_000;
export const MAX_AUTO_RETRIES = 1;

export type LoadWatch = {
  /** The navigation being watched (the pane's request seq). */
  nav: number;
  /** When the current load started, or null while nothing is loading. */
  since: number | null;
  retries: number;
  failed: boolean;
};

export type LoadWatchAction = "none" | "retry" | "failed";

export const freshLoadWatch = (nav = 0): LoadWatch => ({
  nav,
  since: null,
  retries: 0,
  failed: false,
});

export function stepLoadWatch(
  prev: LoadWatch,
  input: { nav: number; open: boolean; loading: boolean; now: number },
  stallMs = LOAD_STALL_MS,
): { next: LoadWatch; action: LoadWatchAction } {
  if (!input.open) return { next: freshLoadWatch(input.nav), action: "none" };
  // A new request starts over, with the full allowance.
  const base = prev.nav === input.nav ? prev : freshLoadWatch(input.nav);
  if (!input.loading) {
    // Finished (or idle): a good load clears an earlier failure.
    return {
      next: { ...base, since: null, failed: false },
      action: "none",
    };
  }
  const since = base.since ?? input.now;
  if (input.now - since < stallMs) {
    return { next: { ...base, since }, action: "none" };
  }
  if (base.retries < MAX_AUTO_RETRIES) {
    return {
      next: { ...base, since: input.now, retries: base.retries + 1 },
      action: "retry",
    };
  }
  return {
    next: { ...base, since: input.now, failed: true },
    action: base.failed ? "none" : "failed",
  };
}
