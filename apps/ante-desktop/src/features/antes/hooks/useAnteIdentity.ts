import { useEffect, useState, useSyncExternalStore } from "react";
import {
  moodForIdentity,
  moodFrameCount,
  moodFrameMs,
  type AnteIdentity,
  type AnteMood,
} from "@ante/identity";
import {
  anteIdentityFor,
  subscribeAnteIdentity,
} from "../model/anteIdentity";

/**
 * The Ante's identity as drawn (per the Ante looks setting), following changes
 * from any panel or window. `own` gives its saved look instead, for editing.
 */
export function useAnteIdentity(id: string, color?: string, own = false): AnteIdentity {
  return useSyncExternalStore(
    subscribeAnteIdentity,
    () => anteIdentityFor(id, { color }, { own }),
    () => anteIdentityFor(id, { color }, { own }),
  );
}

/** The mood a live status plays for this identity. */
export function identityMood(identity: AnteIdentity, status: string | undefined): AnteMood {
  return moodForIdentity(identity, status);
}

/** Steps through a mood's loop; stays on frame 0 when `still` or motion is reduced. */
export function useIdentityFrame(mood: AnteMood, still: boolean): number {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    setFrame(0);
    if (still) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;
    const count = moodFrameCount(mood);
    const timer = window.setInterval(
      () => setFrame((f) => (f + 1) % count),
      moodFrameMs(mood),
    );
    return () => window.clearInterval(timer);
  }, [mood, still]);
  return frame;
}
