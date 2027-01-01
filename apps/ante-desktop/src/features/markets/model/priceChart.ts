import { INDICATOR_META, indicatorLabel, type IndicatorSettings } from "./indicatorSettings";
import { bollinger, donchian, ema, gridLevels, macd, rsi, sma, turtle, vwap, type Series, type TurtleSignalKind } from "./indicators";
import type { Candle } from "./marketsFeeds";
import { formatPrice } from "./marketsFormat";

/**
 * Pure maths for the canvas price chart (PRD I-2, "TradingView-style"):
 * the viewport in candle-index space, price and time scales, and the
 * crosshair readout. The x axis is by candle index, so gaps in trading time
 * collapse the way TradingView's do.
 *
 * Viewport: `span` is how many candle slots fit across the plot; `offset`
 * places the right edge relative to the newest candle (end = n − 1 + offset,
 * positive leaves empty room on the right). Keeping the edge relative to the
 * newest candle means a refresh with the same candles does not move the view.
 */
export type Viewport = { span: number; offset: number };

export const CHART_CANDLES = 300;
export const DEFAULT_SPAN = 120;
export const MIN_SPAN = 10;
export const RIGHT_PAD = 3;
/** At least this many candles stay on screen when panning. */
export const MIN_VISIBLE = 5;
export const ZOOM_STEP = 1.25;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export const maxSpan = (n: number) => Math.max(MIN_SPAN, n + RIGHT_PAD + 20);

export function defaultViewport(n: number): Viewport {
  return clampViewport({ span: Math.min(DEFAULT_SPAN, Math.max(n, MIN_SPAN)) + RIGHT_PAD, offset: RIGHT_PAD }, n);
}

export function clampViewport(vp: Viewport, n: number): Viewport {
  const span = clamp(Number.isFinite(vp.span) ? vp.span : DEFAULT_SPAN, MIN_SPAN, maxSpan(n));
  const last = Math.max(0, n - 1);
  // end ≥ the MIN_VISIBLE-th candle; start ≤ the MIN_VISIBLE-th from the end.
  const lower = Math.min(MIN_VISIBLE - 1, last) - last;
  const upper = Math.max(RIGHT_PAD, span - Math.min(MIN_VISIBLE, n));
  return { span, offset: clamp(Number.isFinite(vp.offset) ? vp.offset : RIGHT_PAD, lower, upper) };
}

/** Visible index range: slots (start, end], end being the rightmost slot's index. */
export function visibleRange(vp: Viewport, n: number): { start: number; end: number } {
  const end = n - 1 + vp.offset;
  return { start: end - vp.span, end };
}

/** Candle indices with any part on screen. */
export function visibleIndices(vp: Viewport, n: number): { from: number; to: number } {
  const { start, end } = visibleRange(vp, n);
  return { from: clamp(Math.ceil(start), 0, Math.max(0, n - 1)), to: clamp(Math.floor(end), -1, n - 1) };
}

/** Centre x of candle `i` in a plot `width` wide. */
export function xOf(i: number, vp: Viewport, n: number, width: number): number {
  const { start } = visibleRange(vp, n);
  return ((i - start - 0.5) / vp.span) * width;
}

/** The candle index under x (not clamped to the data). */
export function indexAt(x: number, vp: Viewport, n: number, width: number): number {
  const { start } = visibleRange(vp, n);
  return Math.round((x / Math.max(1, width)) * vp.span + start + 0.5);
}

export const slotWidth = (vp: Viewport, width: number) => width / vp.span;

/** Zoom by `factor` (> 1 zooms out) keeping the candle at `anchor` (0…1 of the width) in place. */
export function zoomViewport(vp: Viewport, n: number, factor: number, anchor = 1): Viewport {
  const { start } = visibleRange(vp, n);
  const a = clamp(anchor, 0, 1);
  const pivot = start + a * vp.span;
  const span = clamp(vp.span * factor, MIN_SPAN, maxSpan(n));
  const end = pivot - a * span + span;
  return clampViewport({ span, offset: end - (n - 1) }, n);
}

/** Pan by a pixel drag: dragging right reveals older candles. */
export function panViewport(vp: Viewport, n: number, dx: number, width: number): Viewport {
  return clampViewport({ span: vp.span, offset: vp.offset - (dx / Math.max(1, width)) * vp.span }, n);
}

// ─── Price scale ─────────────────────────────────────────────────────────────
/** The smallest 1, 2, 2.5, 5 × 10ⁿ at least `raw`. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const e = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= raw * (1 - 1e-9)) return m * e;
  return 10 * e;
}

/** Decimals that show a tick step exactly (2.5 needs one more). */
export function stepDecimals(step: number): number {
  if (!(step > 0)) return 0;
  let d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  while (d < 10 && Math.abs(Number(step.toFixed(d)) - step) > step * 1e-6) d++;
  return d;
}

export type PriceScale = { lo: number; hi: number; step: number; ticks: number[]; decimals: number };

/** Low/high of the visible candles (and an extra price, e.g. the live one), padded. */
export function priceScale(
  candles: readonly Candle[],
  from: number,
  to: number,
  height: number,
  extra: number | null = null,
  minTickPx = 36,
  /** Overlay values (moving averages, bands) that should stay on screen. */
  extraRange: { lo: number; hi: number } | null = null,
): PriceScale {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = Math.max(0, from); i <= Math.min(candles.length - 1, to); i++) {
    lo = Math.min(lo, candles[i].l);
    hi = Math.max(hi, candles[i].h);
  }
  if (extra !== null && Number.isFinite(extra)) {
    lo = Math.min(lo, extra);
    hi = Math.max(hi, extra);
  }
  if (extraRange && Number.isFinite(extraRange.lo) && Number.isFinite(extraRange.hi)) {
    lo = Math.min(lo, extraRange.lo);
    hi = Math.max(hi, extraRange.hi);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0;
    hi = 1;
  }
  if (hi === lo) {
    const pad = Math.abs(hi) * 0.01 || 1;
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
  }
  const count = Math.max(2, Math.floor(height / minTickPx));
  const step = niceStep((hi - lo) / count);
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return { lo, hi, step, ticks, decimals: stepDecimals(step) };
}

export const yOf = (price: number, scale: Pick<PriceScale, "lo" | "hi">, top: number, height: number) =>
  top + (1 - (price - scale.lo) / (scale.hi - scale.lo || 1)) * height;

export const priceAt = (y: number, scale: Pick<PriceScale, "lo" | "hi">, top: number, height: number) =>
  scale.lo + (1 - (y - top) / Math.max(1, height)) * (scale.hi - scale.lo);

export function formatAxisPrice(price: number, decimals: number): string {
  return price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

// ─── Time scale ──────────────────────────────────────────────────────────────
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const TIME_STEPS = [
  MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR,
  DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 91 * DAY,
] as const;

export type TimeTick = { index: number; t: number; label: string; major: boolean };

const localMs = (t: number) => t - new Date(t).getTimezoneOffset() * MIN;
/** Bucket of a time for a step; months are calendar months. */
function bucket(t: number, step: number): number {
  if (step >= 30 * DAY) {
    const d = new Date(t);
    const months = Math.round(step / (30 * DAY));
    return Math.floor((d.getFullYear() * 12 + d.getMonth()) / months);
  }
  return Math.floor(localMs(t) / step);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Label: date at a day boundary (or for day steps), else HH:MM. */
export function timeLabel(t: number, step: number): { label: string; major: boolean } {
  const d = new Date(t);
  const midnight = d.getHours() === 0 && d.getMinutes() === 0;
  if (step >= DAY || midnight) {
    if (d.getDate() === 1 && step >= DAY) {
      return { label: d.getMonth() === 0 ? String(d.getFullYear()) : MONTHS[d.getMonth()], major: true };
    }
    return { label: `${d.getDate()} ${MONTHS[d.getMonth()]}`, major: true };
  }
  return { label: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`, major: false };
}

/** The time step that keeps labels at least `minPx` apart. */
export function chooseTimeStep(intervalMs: number, pxPerCandle: number, minPx = 80): number {
  const wanted = (minPx / Math.max(0.01, pxPerCandle)) * intervalMs;
  return TIME_STEPS.find((s) => s >= intervalMs && s >= wanted) ?? TIME_STEPS[TIME_STEPS.length - 1];
}

/** Ticks where the candle time enters a new step bucket; crowded ticks are dropped. */
export function timeTicks(
  candles: readonly Candle[],
  vp: Viewport,
  width: number,
  intervalMs: number,
  minPx = 80,
): TimeTick[] {
  const n = candles.length;
  if (!n) return [];
  const { from, to } = visibleIndices(vp, n);
  const px = slotWidth(vp, width);
  const step = chooseTimeStep(intervalMs, px, minPx);
  const out: TimeTick[] = [];
  let lastX = -Infinity;
  for (let i = Math.max(1, from); i <= to; i++) {
    if (bucket(candles[i].t, step) === bucket(candles[i - 1].t, step)) continue;
    const x = xOf(i, vp, n, width);
    if (x - lastX < minPx * 0.75) continue;
    lastX = x;
    out.push({ index: i, t: candles[i].t, ...timeLabel(candles[i].t, step) });
  }
  return out;
}

/** Crosshair time: "Mon 3 Nov 14:05" (or without the time for daily candles). */
export function crosshairTime(t: number, intervalMs: number): string {
  const d = new Date(t);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  const date = `${day} ${d.getDate()} ${MONTHS[d.getMonth()]} '${String(d.getFullYear()).slice(2)}`;
  return intervalMs >= DAY ? date : `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// ─── Readout ─────────────────────────────────────────────────────────────────
export type Readout = Candle & { index: number; change: number | null; range: number };

export function readoutAt(candles: readonly Candle[], index: number): Readout | null {
  if (!candles.length) return null;
  const i = clamp(Math.round(index), 0, candles.length - 1);
  const c = candles[i];
  return { ...c, index: i, change: c.o ? (c.c - c.o) / c.o : null, range: c.h - c.l };
}

/** Largest volume among the visible candles (0 when none report volume). */
export function maxVolume(candles: readonly Candle[], from: number, to: number): number {
  let max = 0;
  for (let i = Math.max(0, from); i <= Math.min(candles.length - 1, to); i++) {
    const v = candles[i].v;
    if (v !== null && Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

/** First open → last close over the whole window. */
export function candleSummary(candles: readonly Candle[]) {
  if (candles.length < 2) return null;
  const first = candles[0];
  const last = candles[candles.length - 1];
  return {
    count: candles.length,
    open: first.o,
    close: last.c,
    change: first.o ? last.c / first.o - 1 : null,
    high: Math.max(...candles.map((c) => c.h)),
    low: Math.min(...candles.map((c) => c.l)),
  };
}

/** Keyboard crosshair: start from the newest candle, step and clamp. */
export const stepCrosshair = (current: number | null, n: number, delta: number): number | null =>
  n ? clamp((current ?? n - 1) + delta, 0, n - 1) : null;

/** Keeps the crosshair candle in view after keyboard steps. */
export function revealIndex(vp: Viewport, n: number, index: number): Viewport {
  const { start, end } = visibleRange(vp, n);
  if (index > start + 0.5 && index <= end) return vp;
  const shift = index <= start + 0.5 ? index - start - 1 : index - end;
  return clampViewport({ span: vp.span, offset: vp.offset + shift }, n);
}

// ─── Indicators (PRD K-3) ────────────────────────────────────────────────────
/** One line on the price pane. `color` indexes the categorical data palette. */
export type IndicatorLine = { key: string; label: string; values: Series; color: number; dashed?: boolean };

export type ChartSignal = {
  i: number;
  kind: TurtleSignalKind;
  /** Plain-language observation, e.g. "breakout above 20-bar high". */
  label: string;
  /** Triangle direction; up markers sit under the bar, down markers above it. */
  dir: "up" | "down";
  /** Exit observations are drawn as outlines. */
  hollow: boolean;
};

export type ChartIndicators = {
  lines: IndicatorLine[];
  band: { upper: Series; lower: Series; color: number } | null;
  grid: number[];
  signals: ChartSignal[];
  rsi: { label: string; values: Series } | null;
  macd: { label: string; line: Series; signal: Series; hist: Series } | null;
};

export const NO_INDICATORS: ChartIndicators = { lines: [], band: null, grid: [], signals: [], rsi: null, macd: null };

const TURTLE_LENGTHS = { 1: { entry: 20, exit: 10 }, 2: { entry: 55, exit: 20 } } as const;

/** Wording is an observation about past bars, never advice. */
export function signalLabel(kind: TurtleSignalKind, system: 1 | 2): string {
  const { entry, exit } = TURTLE_LENGTHS[system];
  switch (kind) {
    case "breakout-up": return `breakout above ${entry}-bar high`;
    case "breakout-down": return `breakout below ${entry}-bar low`;
    case "exit-long": return `close below ${exit}-bar low (exit-long observation)`;
    case "exit-short": return `close above ${exit}-bar high (exit-short observation)`;
  }
}

export function chartSignal(i: number, kind: TurtleSignalKind, system: 1 | 2): ChartSignal {
  const up = kind === "breakout-up" || kind === "exit-short";
  return { i, kind, label: signalLabel(kind, system), dir: up ? "up" : "down", hollow: kind === "exit-long" || kind === "exit-short" };
}

/** Everything the chart draws for the enabled indicators, aligned to `candles` (nulls during warm-up). */
export function computeChartIndicators(candles: readonly Candle[], s: IndicatorSettings): ChartIndicators {
  if (!candles.length) return NO_INDICATORS;
  const out: ChartIndicators = { lines: [], band: null, grid: [], signals: [], rsi: null, macd: null };
  const closes = candles.map((c) => c.c);
  const color = (id: keyof typeof INDICATOR_META) => INDICATOR_META[id].color;
  if (s.sma.on) out.lines.push({ key: "sma", label: indicatorLabel("sma", s), values: sma(closes, s.sma.n), color: color("sma") });
  if (s.ema.on) out.lines.push({ key: "ema", label: indicatorLabel("ema", s), values: ema(closes, s.ema.n), color: color("ema") });
  if (s.vwap.on) out.lines.push({ key: "vwap", label: indicatorLabel("vwap", s), values: vwap(candles), color: color("vwap") });
  if (s.bollinger.on) {
    const b = bollinger(candles, { n: s.bollinger.n, k: s.bollinger.k });
    const label = indicatorLabel("bollinger", s);
    out.lines.push(
      { key: "bb-mid", label, values: b.mid, color: color("bollinger") },
      { key: "bb-up", label: "BB upper", values: b.upper, color: color("bollinger"), dashed: true },
      { key: "bb-low", label: "BB lower", values: b.lower, color: color("bollinger"), dashed: true },
    );
    out.band = { upper: b.upper, lower: b.lower, color: color("bollinger") };
  }
  if (s.donchian.on) {
    const d = donchian(candles, s.donchian.n);
    const label = indicatorLabel("donchian", s);
    out.lines.push(
      { key: "don-up", label: `${label} high`, values: d.upper, color: color("donchian") },
      { key: "don-low", label: `${label} low`, values: d.lower, color: color("donchian") },
    );
  }
  if (s.grid.on) {
    let low = s.grid.low;
    let high = s.grid.high;
    if (low === null || high === null) {
      low = Math.min(...candles.map((c) => c.l));
      high = Math.max(...candles.map((c) => c.h));
    }
    out.grid = gridLevels({ low, high, levels: s.grid.levels, spacing: s.grid.spacing });
  }
  if (s.turtle.on) out.signals = turtle(candles, { system: s.turtle.system }).signals.map((g) => chartSignal(g.i, g.kind, s.turtle.system));
  if (s.rsi.on) out.rsi = { label: indicatorLabel("rsi", s), values: rsi(closes, s.rsi.n) };
  if (s.macd.on) {
    const m = macd(candles, { fast: s.macd.fast, slow: s.macd.slow, signal: s.macd.signal });
    out.macd = { label: indicatorLabel("macd", s), line: m.line, signal: m.signal, hist: m.hist };
  }
  return out;
}

const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** Inclusive [start, end] index runs of finite values within [from, to]; null gaps (warm-up) split runs. */
export function seriesRuns(values: Series, from: number, to: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = -1;
  const last = Math.min(to, values.length - 1);
  for (let i = Math.max(0, from); i <= last; i++) {
    if (isNum(values[i])) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      runs.push([start, i - 1]);
      start = -1;
    }
  }
  if (start >= 0) runs.push([start, last]);
  return runs;
}

/** Min and max of the finite values of several series within [from, to]; null when none. */
export function seriesRange(all: readonly Series[], from: number, to: number): { lo: number; hi: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const values of all) {
    for (let i = Math.max(0, from); i <= Math.min(values.length - 1, to); i++) {
      const v = values[i];
      if (!isNum(v)) continue;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  }
  return Number.isFinite(lo) && Number.isFinite(hi) ? { lo, hi } : null;
}

/** Range the price scale must include for the overlay lines (grid levels are drawn only when in range). */
export const overlayRange = (ind: ChartIndicators, from: number, to: number) =>
  seriesRange(ind.lines.map((l) => l.values), from, to);

// ─── Panes ───────────────────────────────────────────────────────────────────
export type PaneId = "price" | "rsi" | "macd";
export type Pane = { id: PaneId; top: number; height: number };
/** Each sub-pane takes about this share of the plot height. */
export const SUB_PANE_SHARE = 0.2;
const MAIN_MIN_SHARE = 0.5;
export const PANE_PAD = 4;

/** The price pane on top, then the enabled sub-panes in order; they tile `plotH` exactly. */
export function paneLayout(plotH: number, subs: readonly ("rsi" | "macd")[]): Pane[] {
  const count = subs.length;
  const subH = count ? Math.round(plotH * Math.min(SUB_PANE_SHARE, (1 - MAIN_MIN_SHARE) / count)) : 0;
  const mainH = plotH - subH * count;
  const panes: Pane[] = [{ id: "price", top: 0, height: mainH }];
  subs.forEach((id, k) => panes.push({ id, top: mainH + subH * k, height: subH }));
  return panes;
}

export const paneAt = (panes: readonly Pane[], y: number): Pane | null =>
  panes.find((p) => y >= p.top && y < p.top + p.height) ?? null;

/** The drawable band of a sub-pane, inset so lines and labels do not touch the borders. */
export const paneInner = (pane: Pane) => ({ top: pane.top + PANE_PAD, height: Math.max(1, pane.height - 2 * PANE_PAD) });

export const RSI_GUIDES = [30, 70] as const;

/** RSI is always 0 to 100; ticks are the 30 and 70 guides. */
export const rsiScale = (): PriceScale => ({ lo: 0, hi: 100, step: 20, ticks: [...RSI_GUIDES], decimals: 0 });

/** MACD is centred on zero, wide enough for the line, signal and histogram in view. */
export function macdScale(
  m: { line: Series; signal: Series; hist: Series },
  from: number,
  to: number,
  height: number,
  minTickPx = 28,
): PriceScale {
  const r = seriesRange([m.line, m.signal, m.hist], from, to);
  const reach = r ? Math.max(Math.abs(r.lo), Math.abs(r.hi)) * 1.1 : 0;
  const half = reach > 0 ? reach : 1;
  const count = Math.max(2, Math.floor(height / minTickPx));
  const step = niceStep((half * 2) / count);
  const ticks: number[] = [];
  for (let v = Math.ceil(-half / step) * step; v <= half + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return { lo: -half, hi: half, step, ticks, decimals: stepDecimals(step) };
}

/** Value under a y in a sub-pane. */
export const paneValueAt = (y: number, scale: Pick<PriceScale, "lo" | "hi">, pane: Pane) => {
  const inner = paneInner(pane);
  return priceAt(y, scale, inner.top, inner.height);
};

// ─── Signal markers ──────────────────────────────────────────────────────────
export const visibleSignals = (signals: readonly ChartSignal[], from: number, to: number) =>
  signals.filter((g) => g.i >= from && g.i <= to);

/** The signals on one candle. */
export const signalsAt = (signals: readonly ChartSignal[], index: number) => signals.filter((g) => g.i === index);

export type Point = { x: number; y: number };

/**
 * Triangle for a marker: `edge` is the candle's low (up marker, sits below) or
 * high (down marker, sits above), `gap` px away, `size` px tall and wide.
 */
export function markerTriangle(x: number, edge: number, dir: "up" | "down", size = 7, gap = 4): [Point, Point, Point] {
  const half = size * 0.6;
  if (dir === "up") {
    const tip = edge + gap;
    return [{ x, y: tip }, { x: x - half, y: tip + size }, { x: x + half, y: tip + size }];
  }
  const tip = edge - gap;
  return [{ x, y: tip }, { x: x - half, y: tip - size }, { x: x + half, y: tip - size }];
}

// ─── Indicator readout ───────────────────────────────────────────────────────
export type IndicatorReadout = { pane: PaneId; key: string; label: string; value: string; color: number };

const compact = (v: number) => (Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 1 }) : String(Number(v.toPrecision(4))));

/** Values at a candle for the enabled indicators; warm-up (null) values are left out. */
export function indicatorReadout(ind: ChartIndicators, index: number): IndicatorReadout[] {
  const out: IndicatorReadout[] = [];
  const at = (values: Series) => {
    const v = values[index];
    return isNum(v) ? v : null;
  };
  for (const line of ind.lines) {
    const v = at(line.values);
    if (v !== null) out.push({ pane: "price", key: line.key, label: line.label, value: formatPrice(v), color: line.color });
  }
  if (ind.rsi) {
    const v = at(ind.rsi.values);
    out.push({ pane: "rsi", key: "rsi", label: ind.rsi.label, value: v === null ? "—" : v.toFixed(1), color: INDICATOR_META.rsi.color });
  }
  if (ind.macd) {
    const parts: Array<[string, string, Series, number]> = [
      ["macd-line", "", ind.macd.line, INDICATOR_META.macd.color],
      ["macd-signal", "signal", ind.macd.signal, 3],
      ["macd-hist", "hist", ind.macd.hist, 5],
    ];
    out.push({ pane: "macd", key: "macd-title", label: ind.macd.label, value: "", color: INDICATOR_META.macd.color });
    for (const [key, label, values, color] of parts) {
      const v = at(values);
      out.push({ pane: "macd", key, label, value: v === null ? "—" : compact(v), color });
    }
  }
  return out;
}
