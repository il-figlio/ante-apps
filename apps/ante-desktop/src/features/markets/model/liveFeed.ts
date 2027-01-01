import type { Feed } from "./marketsFeeds";

/** A feed older than this many refresh intervals is no longer "live". */
export const STALE_AFTER_INTERVALS = 2.5;

export const LIST_REFRESH_MS = 15_000;
export const DETAIL_REFRESH_MS = 10_000;

/**
 * The state the UI may render. A feed that stopped refreshing becomes
 * unavailable rather than showing old numbers as if they were current.
 */
export function liveView<T>(feed: Feed<T>, now: number, refreshMs: number): Feed<T> {
  if (feed.status !== "ready") return feed;
  if (now - feed.fetchedAt > refreshMs * STALE_AFTER_INTERVALS) {
    return { status: "unavailable", error: "The live feed stopped refreshing, so the last numbers are hidden." };
  }
  return feed;
}

export function updatedLabel(fetchedAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - fetchedAt) / 1000));
  return seconds < 2 ? "Updated just now" : `Updated ${seconds}s ago`;
}
