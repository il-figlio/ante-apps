import { waveformRects } from "@ante/identity";

export const WAVE_WIDTH = 96;
export const WAVE_WIDTH_COMPACT = 56;
export const WAVE_HEIGHT = 24;
const METER_BARS = 5;

/** Reduce Motion: a fixed block of five bars showing the current level as 0 to 5 lit bars. */
export function meterLevels(level: number): number[] {
  const lit = Math.round(Math.min(1, Math.max(0, level)) * METER_BARS);
  return Array.from({ length: METER_BARS }, (_, i) => (i < lit ? 0.75 : 0));
}

/** The pixel waveform: the rolling row, or the five-bar meter with Reduce Motion. Bars step, never tween. */
export function VoiceWaveform({
  levels,
  meter,
  reducedMotion,
  processing = false,
  compact = false,
  color,
}: {
  levels: number[];
  meter: number;
  reducedMotion: boolean;
  processing?: boolean;
  compact?: boolean;
  color: string;
}) {
  const width = reducedMotion ? 5 * 2 * 4 - 4 : compact ? WAVE_WIDTH_COMPACT : WAVE_WIDTH;
  const rects = waveformRects(reducedMotion ? meterLevels(meter) : levels, { width, height: WAVE_HEIGHT, color });
  return (
    <svg
      aria-hidden
      data-voice-waveform={reducedMotion ? "meter" : "row"}
      width={width}
      height={WAVE_HEIGHT}
      viewBox={`0 0 ${width} ${WAVE_HEIGHT}`}
      shapeRendering="crispEdges"
      className="shrink-0"
      // Processing freezes the row and dims it to 40%.
      opacity={processing ? 0.4 : 1}
    >
      {rects.map(({ x, y, w, h, fill }, i) => (
        <rect key={i} x={x} y={y} width={w} height={h} fill={fill} />
      ))}
    </svg>
  );
}

/** The theme accent as the waveform colour: `--color-accent` when it is hsl or hex, else the shared default. */
export function readAccent(): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim();
    if (/^(#[0-9a-f]{3,6}|hsl\()/i.test(v)) return v;
  } catch {
    // no DOM
  }
  return "hsl(215,80%,62%)";
}
