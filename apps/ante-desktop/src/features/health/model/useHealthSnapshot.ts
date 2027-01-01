import { useCallback, useEffect, useRef, useState } from "react";
import type { HealthSnapshot } from "./healthModel";

/** Polling never runs faster than this. */
export const MIN_POLL_MS = 5_000;
export const DEFAULT_POLL_MS = 10_000;

/**
 * Polls `fetch` while the document is visible. No timer runs while it is
 * hidden; becoming visible again refreshes once immediately, then resumes.
 */
export function useHealthSnapshot(
  fetch: () => Promise<HealthSnapshot>,
  intervalMs: number = DEFAULT_POLL_MS,
): { snapshot: HealthSnapshot | null; refresh: () => Promise<void> } {
  const [snapshot, setSnapshot] = useState<HealthSnapshot | null>(null);
  const fetchRef = useRef(fetch);
  fetchRef.current = fetch;
  const inFlight = useRef(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const next = await fetchRef.current();
      if (alive.current) setSnapshot(next);
    } catch {
      // Keep the last snapshot; a failed read must not become a false alarm.
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    const every = Math.max(MIN_POLL_MS, intervalMs);
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      void refresh();
      timer = setInterval(() => void refresh(), every);
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive.current = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, refresh]);

  return { snapshot, refresh };
}
