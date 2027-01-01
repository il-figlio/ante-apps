import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { isVisible, startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import { liveView } from "../model/liveFeed";
import { describeToolError, type Feed } from "../model/marketsFeeds";

/** False while the Markets view is a hidden app tab, so it stops polling. */
export const MarketsActiveContext = createContext(true);

/**
 * Polls a live loader. Changing `key` (a different coin, interval...) drops the
 * previous data at once; a failed refresh replaces it with an unavailable state
 * instead of leaving old numbers on screen, and a feed that stops refreshing
 * is hidden by `liveView`.
 */
export function useLiveFeed<T>(
  load: () => Promise<{ data: T; fetchedAt: number }>,
  key: string,
  refreshMs: number,
  enabled = true,
): { feed: Feed<T>; now: number; retry: () => void } {
  const active = useContext(MarketsActiveContext);
  const [state, setState] = useState<{ key: string; feed: Feed<T> }>({ key, feed: { status: "loading" } });
  // A feed belongs to the key it was loaded for; a different key is loading.
  const feed: Feed<T> = state.key === key ? state.feed : { status: "loading" };
  const setFeed = useCallback((next: Feed<T>) => setState({ key, feed: next }), [key]);
  const [now, setNow] = useState(() => Date.now());
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!enabled || !active) return;
    let cancelled = false;
    let inFlight = false;
    setFeed({ status: "loading" });
    const tick = async () => {
      if (inFlight || !isVisible()) return;
      inFlight = true;
      try {
        const result = await loadRef.current();
        if (!cancelled) setFeed({ status: "ready", data: result.data, fetchedAt: result.fetchedAt });
      } catch (error) {
        if (!cancelled) setFeed({ status: "unavailable", error: describeToolError(error) });
      } finally {
        inFlight = false;
      }
    };
    void tick();
    // Poll and clock pause while hidden or unfocused; coming back runs one
    // refresh (and a clock update) at once. The poll's own resume is that
    // refresh, so no separate visibility listener is needed.
    const stopPoll = startVisibleInterval(() => void tick(), refreshMs, { requireFocus: false });
    const stopClock = startVisibleInterval(() => setNow(Date.now()), 1000, {
      requireFocus: false,
    });
    return () => {
      cancelled = true;
      stopPoll();
      stopClock();
    };
  }, [key, refreshMs, enabled, active, attempt, setFeed]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { feed: liveView(feed, now, refreshMs), now, retry };
}
