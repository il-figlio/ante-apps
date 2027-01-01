import { use, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import {
  IDENTITY_GRID,
  identityRects,
  moodForIdentity,
  moodFrameCount,
  moodFrameMs,
  resolveIdentity,
  type AnteIdentity,
  type AnteMood,
  type PixelRect,
} from "@ante/identity";

import { AnimationsPaused } from "@/ui/AnimationsPaused";

import type { MascotStatus } from "./PixelMascot";

/**
 * The Ante's identity as the desktop sent it (or its default from the id, in
 * the Ante's own colour), ready to draw. Anything the desktop sent that does
 * not check out falls back per field, so an older or newer desktop is safe.
 */
export function anteIdentityOf(ante: { id: string; color: string; identity?: unknown }): AnteIdentity {
  return resolveIdentity(ante.identity, ante.id, { color: ante.color });
}

/** Steps through a mood's loop while `running`, holding frame 0 otherwise. */
function useMoodFrame(mood: AnteMood, running: boolean) {
  const paused = use(AnimationsPaused);
  const [tick, setTick] = useState(0);
  const active = running && !paused;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((t) => t + 1), moodFrameMs(mood));
    return () => clearInterval(timer);
  }, [mood, active]);
  // Frame 0 while still; otherwise step through the loop.
  return active ? tick % moodFrameCount(mood) : 0;
}

function Rects({ rects, unit }: { rects: readonly PixelRect[]; unit: number }) {
  return (
    <>
      {rects.map(({ x, y, w, h, fill }, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: x * unit,
            top: y * unit,
            width: w * unit,
            height: h * unit,
            backgroundColor: fill,
          }}
        />
      ))}
    </>
  );
}

/**
 * An Ante's pixel avatar, drawn with Views from the shared renderer so it
 * matches the desktop's. The mood follows `status`; it moves while the Ante is
 * doing something and holds still while idle, as the project mascots do.
 */
export function AnteMascot({
  ante,
  status = "idle",
  size = 22,
  still = false,
}: {
  ante: { id: string; color: string; identity?: unknown };
  status?: MascotStatus;
  size?: number;
  still?: boolean;
}) {
  // The desktop resends the whole catalog; compare by content.
  const identityKey = `${ante.id}|${ante.color}|${JSON.stringify(ante.identity)}`;
  const identity = useMemo(
    () => anteIdentityOf(ante),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [identityKey],
  );
  const mood = moodForIdentity(identity, status);
  const frame = useMoodFrame(mood, !still && status !== "idle");
  const rects = useMemo(() => identityRects(identity, { mood, frame }), [identity, mood, frame]);
  const unit = size / IDENTITY_GRID;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden>
      <Rects rects={rects} unit={unit} />
    </View>
  );
}
