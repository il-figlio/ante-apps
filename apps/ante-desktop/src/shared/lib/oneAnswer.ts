import { useEffect, useState } from "react";

/** Longer than a double click. */
export const ANSWER_GAP_MS = 600;

/** What is read of a click. `detail` is 0 for one from the keyboard. */
type Click = { detail: number; clientX?: number; clientY?: number; currentTarget?: unknown };

/** A hand moves this little between the clicks of a double click. */
const SAME_PLACE_PX = 12;

let last: (Click & { at: number }) | undefined;

/** Whether the click falls where the last answer was given: only there can another request have taken its place. */
function samePlace(event: Click | undefined): boolean {
  if (!last || performance.now() - last.at >= ANSWER_GAP_MS) return false;
  if (!event || event.detail === 0 || last.detail === 0)
    // A key held down on a button that now belongs to the next request.
    return event?.detail === last.detail && event?.currentTarget === last.currentTarget;
  const near = (one = 0, other = 0) => Math.abs(one - other) <= SAME_PLACE_PX;
  return near(event.clientX, last.clientX) && near(event.clientY, last.clientY);
}

function note(event: Click | undefined): void {
  const { detail = 0, clientX, clientY, currentTarget } = event ?? {};
  last = { detail, clientX, clientY, currentTarget, at: performance.now() };
}

/**
 * Whether a click on Allow, Deny or the like is an answer of its own. Once a request is answered the next one may
 * take its place under the pointer, and the second click of a double click is not an answer to that. A click on
 * another request that is shown as well always is one.
 */
export function isOwnAnswer(event?: Click): boolean {
  if ((event?.detail ?? 0) > 1 || samePlace(event)) return false;
  note(event);
  return true;
}

/** Deny is never late: only the second click of a double click is not taken for the next request too. */
export function isOwnDenial(event?: Click): boolean {
  if ((event?.detail ?? 0) > 1) return false;
  note(event);
  return true;
}

/** Test hook. */
export function resetAnswers(): void {
  last = undefined;
}

/** False for a moment after `shown` is something else: nobody can have read it yet. */
export function useSettled(shown: string | undefined): boolean {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    if (shown === undefined) return;
    const timer = setTimeout(() => setSettled(shown), ANSWER_GAP_MS);
    return () => {
      clearTimeout(timer);
      setSettled(undefined);
    };
  }, [shown]);
  return shown !== undefined && settled === shown;
}
