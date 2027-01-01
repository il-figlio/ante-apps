import { useEffect, useRef } from "react";

/**
 * True while the window is on screen and focused. Focus is tracked from the
 * window's own events (`document.hasFocus()` is unreliable in webviews and
 * absent in some test hosts), so it starts out true.
 */
let focused = true;
let wired = false;
const listeners = new Set<(foreground: boolean) => void>();

export function isForeground(): boolean {
  return focused && !(typeof document !== "undefined" && document.hidden);
}

/** True while the window is on screen, focused or not. */
export function isVisible(): boolean {
  return !(typeof document !== "undefined" && document.hidden);
}

function emit() {
  const now = isForeground();
  for (const listener of [...listeners]) listener(now);
}

function wire() {
  if (wired || typeof window === "undefined") return;
  wired = true;
  window.addEventListener("focus", () => {
    focused = true;
    emit();
  });
  window.addEventListener("blur", () => {
    focused = false;
    emit();
  });
  document.addEventListener("visibilitychange", emit);
}

/** Calls `listener(foreground)` whenever visibility or focus changes. */
export function onForegroundChange(listener: (foreground: boolean) => void): () => void {
  wire();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * `setInterval` that pauses while the window is hidden or unfocused and, on
 * return, runs `fn` once at once before resuming the cadence. Starts running
 * only if the window is in the foreground now; the caller does its own first
 * run. Returns a stop function.
 */
export function startVisibleInterval(
  fn: () => void,
  ms: number,
  options: { requireFocus?: boolean } = {},
): () => void {
  // Markets passes requireFocus: false so a visible window on another monitor
  // keeps refreshing while the user works elsewhere.
  const active = options.requireFocus === false ? isVisible : isForeground;
  let timer: ReturnType<typeof setInterval> | null = null;
  const run = () => {
    if (timer === null && active()) timer = setInterval(fn, ms);
  };
  const halt = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const off = onForegroundChange(() => {
    if (active()) {
      if (timer === null) {
        fn();
        run();
      }
    } else {
      halt();
    }
  });
  run();
  return () => {
    halt();
    off();
  };
}

/** React form of `startVisibleInterval`; `fn` may change between renders. */
export function useVisibleInterval(fn: () => void, ms: number, enabled = true): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    return startVisibleInterval(() => ref.current(), ms);
  }, [ms, enabled]);
}
