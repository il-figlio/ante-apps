import { useEffect, useState } from "react";

/** How long a native modal needs to finish leaving before another can present. */
export const MODAL_SETTLE_MS = 400;

/**
 * True once `blocked` has been false for `delay` ms without a break. A card
 * that must present over the app waits on this for the app lock's cover or
 * lock screen (itself a Modal) to be gone: a second Modal presented while the
 * first is still dismissing never appears on iOS. Going blocked again at any
 * moment turns it false at once.
 */
export function useSettledAfter(blocked: boolean, delay = MODAL_SETTLE_MS) {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (blocked) return;
    const timer = setTimeout(() => setSettled(true), delay);
    return () => {
      clearTimeout(timer);
      setSettled(false);
    };
  }, [blocked, delay]);
  return settled && !blocked;
}
