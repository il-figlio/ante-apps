import {
  recordButtonFrameCount,
  recordButtonFrameMs,
  recordButtonRects,
  waveformRects,
  type PixelRect,
  type RecordButtonState,
} from "@ante/identity";
import { use, useEffect, useMemo, useState } from "react";
import { AccessibilityInfo, View, type LayoutChangeEvent } from "react-native";

import { AnimationsPaused } from "@/ui/AnimationsPaused";

/** Whether the system's Reduce Motion is on. */
export function useReduceMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then((value) => live && setReduced(value))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", setReduced);
    return () => {
      live = false;
      sub?.remove();
    };
  }, []);
  return reduced;
}

/** The record button's frame: its loop, held at 0 under Reduce Motion or a paused scene. */
export function useRecordFrame(state: RecordButtonState) {
  const reduced = useReduceMotion();
  const paused = use(AnimationsPaused);
  const [frame, setFrame] = useState(0);
  const count = recordButtonFrameCount(state);
  const ms = recordButtonFrameMs(state);
  useEffect(() => {
    if (reduced || paused || count < 2 || ms === 0) return;
    const timer = setInterval(() => setFrame((f) => (f + 1) % count), ms);
    return () => clearInterval(timer);
  }, [reduced, paused, count, ms]);
  return reduced || paused ? 0 : frame % count;
}

/** Rects drawn as absolutely positioned Views, scaled by `unit` (like AntePixel). */
export function PixelRects({ rects, unit = 1 }: { rects: PixelRect[]; unit?: number }) {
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

/** The shared pixel microphone, sized `size` (36 on the phone). */
export function RecordSprite({ state, size = 36 }: { state: RecordButtonState; size?: number }) {
  const frame = useRecordFrame(state);
  const rects = useMemo(() => recordButtonRects(state, { frame }), [state, frame]);
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <PixelRects rects={rects} unit={size / 16} />
    </View>
  );
}

/** Lit bars of five for the Reduce Motion block. */
export const REDUCED_BARS = 5;
export const litBars = (level: number) => Math.round(Math.min(1, Math.max(0, level)) * REDUCED_BARS);

/**
 * The live pixel waveform. `getLevel` is read every `intervalMs`; each reading
 * shifts the row a column. Under Reduce Motion a fixed block of five bars
 * shows the level, refreshed at most twice a second.
 */
export function PixelWaveform({
  getLevel,
  color,
  height = 24,
  dimmed = false,
  intervalMs = 80,
}: {
  getLevel: () => number;
  color: string;
  height?: number;
  dimmed?: boolean;
  intervalMs?: number;
}) {
  const reduced = useReduceMotion();
  const [width, setWidth] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  useEffect(() => {
    if (dimmed) return;
    const tick = () =>
      setLevels((history) =>
        reduced ? [litBars(getLevel()) / REDUCED_BARS] : [...history, getLevel()].slice(-128),
      );
    const timer = setInterval(tick, reduced ? 500 : intervalMs);
    return () => clearInterval(timer);
  }, [getLevel, intervalMs, dimmed, reduced]);

  const rects = useMemo(() => {
    if (reduced) {
      const lit = Math.round((levels[0] ?? 0) * REDUCED_BARS);
      const bars = Array.from({ length: REDUCED_BARS }, (_, i) => (i < lit ? 1 : 0));
      const cell = Math.max(1, Math.floor(height / 8));
      return waveformRects(bars, { width: (REDUCED_BARS * 2 - 1) * cell, height, color });
    }
    return waveformRects(levels, { width, height, color });
  }, [levels, width, height, color, reduced]);

  return (
    <View
      style={{
        height,
        opacity: dimmed ? 0.4 : 1,
        ...(reduced ? { width: (REDUCED_BARS * 2 - 1) * Math.max(1, Math.floor(height / 8)) } : { flex: 1 }),
      }}
      onLayout={(e: LayoutChangeEvent) => setWidth(Math.floor(e.nativeEvent.layout.width))}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <PixelRects rects={rects} />
    </View>
  );
}
