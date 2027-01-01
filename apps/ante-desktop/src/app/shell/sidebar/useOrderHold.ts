import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";

/** The list counts as scrolling until this long after its last scroll event. */
const SCROLL_REST_MS = 160;

/**
 * Whether the person has hold of the list: it scrolls, or a pointer is pressed
 * in it, which a drag also is. Rows then stay where they are. Renders again
 * when the hold ends, only if `defer` was called in the meantime.
 */
export function useOrderHold(): {
  held: () => boolean;
  /** Notes that a move was put off. */
  defer: () => void;
  onScroll: () => void;
  onPointerDown: (event: ReactPointerEvent) => void;
} {
  const [, render] = useReducer((count: number) => count + 1, 0);
  const pressed = useRef(false);
  const scrollTimer = useRef<number | undefined>(undefined);
  const releaseTimer = useRef<number | undefined>(undefined);
  const deferred = useRef(false);

  const release = useCallback(() => {
    if (pressed.current || scrollTimer.current !== undefined) return;
    if (!deferred.current) return;
    deferred.current = false;
    render();
  }, []);

  useEffect(() => {
    const onUp = () => {
      if (!pressed.current) return;
      // After the click that follows, which would miss a row that moved away.
      window.clearTimeout(releaseTimer.current);
      releaseTimer.current = window.setTimeout(() => {
        pressed.current = false;
        release();
      }, 0);
    };
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    window.addEventListener("blur", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("blur", onUp);
      window.clearTimeout(releaseTimer.current);
      window.clearTimeout(scrollTimer.current);
      scrollTimer.current = undefined;
    };
  }, [release]);

  return useMemo(
    () => ({
      held: () => pressed.current || scrollTimer.current !== undefined,
      defer: () => {
        deferred.current = true;
      },
      onScroll: () => {
        window.clearTimeout(scrollTimer.current);
        scrollTimer.current = window.setTimeout(() => {
          scrollTimer.current = undefined;
          release();
        }, SCROLL_REST_MS);
      },
      onPointerDown: () => {
        window.clearTimeout(releaseTimer.current);
        pressed.current = true;
      },
    }),
    [release],
  );
}
