import { describe, expect, it } from "vitest";
import type { Candle } from "./marketsFeeds";
import {
  MIN_SPAN,
  MIN_VISIBLE,
  RIGHT_PAD,
  chooseTimeStep,
  clampViewport,
  defaultViewport,
  indexAt,
  maxVolume,
  niceStep,
  panViewport,
  priceAt,
  priceScale,
  readoutAt,
  revealIndex,
  stepCrosshair,
  stepDecimals,
  timeTicks,
  visibleIndices,
  visibleRange,
  xOf,
  yOf,
  zoomViewport,
} from "./priceChart";

// Synthetic candles: hourly, rising by 1 each hour.
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 1, 0, 0);
const candles = (n: number, interval = HOUR, start = T0): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ t: start + i * interval, o: 100 + i, h: 102 + i, l: 99 + i, c: 101 + i, v: 10 + i }));

describe("viewport", () => {
  it("defaults to the newest 120 candles plus right padding", () => {
    expect(defaultViewport(300)).toEqual({ span: 120 + RIGHT_PAD, offset: RIGHT_PAD });
    const small = defaultViewport(20);
    expect(small.span).toBe(20 + RIGHT_PAD);
    const { from, to } = visibleIndices(small, 20);
    expect([from, to]).toEqual([0, 19]);
  });
  it("x and index invert each other", () => {
    const vp = defaultViewport(300);
    for (const i of [180, 200, 299]) expect(indexAt(xOf(i, vp, 300, 800), vp, 300, 800)).toBe(i);
  });
  it("the newest candle's slot ends RIGHT_PAD slots before the right edge", () => {
    const vp = defaultViewport(300);
    const slot = 800 / vp.span;
    expect(xOf(299, vp, 300, 800)).toBeCloseTo(800 - (RIGHT_PAD + 0.5) * slot);
  });
  it("zoom keeps the candle under the anchor in place and respects the span limits", () => {
    const vp = defaultViewport(300);
    const before = xOf(250, vp, 300, 1000);
    const zoomed = zoomViewport(vp, 300, 0.5, before / 1000);
    expect(zoomed.span).toBeCloseTo(vp.span / 2);
    expect(xOf(250, zoomed, 300, 1000)).toBeCloseTo(before, 5);
    expect(zoomViewport(vp, 300, 0.001).span).toBe(MIN_SPAN);
    expect(zoomViewport(vp, 300, 1000).span).toBeLessThanOrEqual(300 + RIGHT_PAD + 20);
  });
  it("dragging right reveals older candles and is bounded both ways", () => {
    const vp = defaultViewport(300);
    const panned = panViewport(vp, 300, 400, 800);
    expect(visibleRange(panned, 300).end).toBeLessThan(visibleRange(vp, 300).end);
    // Far left: at least MIN_VISIBLE candles remain at the right edge.
    const left = panViewport(vp, 300, 1e7, 800);
    expect(visibleIndices(left, 300).to).toBeGreaterThanOrEqual(MIN_VISIBLE - 1);
    // Far right: the oldest visible candle stays within MIN_VISIBLE of the newest.
    const right = panViewport(vp, 300, -1e7, 800);
    expect(visibleIndices(right, 300).from).toBeLessThanOrEqual(300 - MIN_VISIBLE);
  });
  it("clamps nonsense", () => {
    const vp = clampViewport({ span: Number.NaN, offset: Number.POSITIVE_INFINITY }, 300);
    expect(Number.isFinite(vp.span) && Number.isFinite(vp.offset)).toBe(true);
  });
  it("a refresh with one more candle keeps the right edge on the newest", () => {
    const vp = defaultViewport(300);
    expect(visibleIndices(vp, 301).to).toBe(300);
  });
});

describe("price scale", () => {
  it("nice steps are 1, 2, 2.5, 5 × 10ⁿ", () => {
    expect(niceStep(0.7)).toBe(1);
    expect(niceStep(1.3)).toBe(2);
    expect(niceStep(2.2)).toBe(2.5);
    expect(niceStep(3)).toBe(5);
    expect(niceStep(60)).toBe(100);
    expect(stepDecimals(2.5)).toBe(1);
    expect(stepDecimals(0.025)).toBe(3);
    expect(stepDecimals(50)).toBe(0);
  });
  it("covers the visible candles (and the live price) with padding and round ticks", () => {
    const data = candles(10);
    const s = priceScale(data, 0, 9, 300, 120);
    expect(s.lo).toBeLessThan(99);
    expect(s.hi).toBeGreaterThan(120);
    expect(s.ticks.every((t) => t >= s.lo && t <= s.hi)).toBe(true);
    expect(s.ticks.every((t) => Math.abs(t / s.step - Math.round(t / s.step)) < 1e-6)).toBe(true);
  });
  it("a flat window still has a range", () => {
    const flat: Candle[] = [{ t: 1, o: 5, h: 5, l: 5, c: 5, v: 1 }];
    const s = priceScale(flat, 0, 0, 200);
    expect(s.hi).toBeGreaterThan(s.lo);
  });
  it("y and price invert each other", () => {
    const scale = { lo: 100, hi: 200 };
    expect(yOf(200, scale, 10, 100)).toBe(10);
    expect(yOf(100, scale, 10, 100)).toBe(110);
    expect(priceAt(yOf(137.5, scale, 10, 100), scale, 10, 100)).toBeCloseTo(137.5);
  });
});

describe("time axis", () => {
  it("chooses a step that keeps labels apart and is at least the interval", () => {
    expect(chooseTimeStep(HOUR, 8, 80)).toBe(12 * HOUR);
    expect(chooseTimeStep(HOUR, 100, 80)).toBe(HOUR);
    expect(chooseTimeStep(86_400_000, 1, 80)).toBeGreaterThanOrEqual(86_400_000);
  });
  it("labels bucket changes, skips gaps by index and drops crowded labels", () => {
    // 48 hourly candles with a 10-hour gap in the middle.
    const a = candles(24);
    const b = candles(24, HOUR, T0 + 34 * HOUR);
    const data = [...a, ...b];
    const vp = defaultViewport(data.length);
    const ticks = timeTicks(data, vp, 900, HOUR, 80);
    expect(ticks.length).toBeGreaterThan(1);
    const xs = ticks.map((t) => xOf(t.index, vp, data.length, 900));
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(60);
    expect(ticks.every((t) => /^\d{2}:\d{2}$|^\d{1,2} [A-Z][a-z]{2}$|^[A-Z][a-z]{2}$|^\d{4}$/.test(t.label))).toBe(true);
  });
});

describe("crosshair and readout", () => {
  it("reads OHLCV and the candle's change", () => {
    const data = candles(5);
    const r = readoutAt(data, 2)!;
    expect(r).toMatchObject({ o: 102, h: 104, l: 101, c: 103, v: 12, index: 2 });
    expect(r.change).toBeCloseTo(1 / 102);
    expect(readoutAt(data, 99)!.index).toBe(4);
    expect(readoutAt([], 0)).toBeNull();
  });
  it("keyboard steps start at the newest candle and clamp", () => {
    expect(stepCrosshair(null, 10, -1)).toBe(8);
    expect(stepCrosshair(0, 10, -1)).toBe(0);
    expect(stepCrosshair(9, 10, 1)).toBe(9);
    expect(stepCrosshair(null, 0, 1)).toBeNull();
  });
  it("reveal scrolls the view to keep the crosshair candle visible", () => {
    const vp = defaultViewport(300);
    const moved = revealIndex(vp, 300, 10);
    const { from, to } = visibleIndices(moved, 300);
    expect(10).toBeGreaterThanOrEqual(from);
    expect(10).toBeLessThanOrEqual(to);
    expect(revealIndex(vp, 300, 299)).toBe(vp);
  });
  it("max volume ignores missing values", () => {
    const data = candles(3);
    data[2] = { ...data[2], v: null };
    expect(maxVolume(data, 0, 2)).toBe(11);
  });
});

// ─── Indicators (K-3) ────────────────────────────────────────────────────────
import { defaultIndicatorSettings, updateIndicator, type IndicatorId } from "./indicatorSettings";
import {
  NO_INDICATORS,
  PANE_PAD,
  RSI_GUIDES,
  SUB_PANE_SHARE,
  computeChartIndicators,
  indicatorReadout,
  macdScale,
  markerTriangle,
  overlayRange,
  paneAt,
  paneInner,
  paneLayout,
  paneValueAt,
  rsiScale,
  seriesRange,
  seriesRuns,
  signalLabel,
  signalsAt,
  visibleSignals,
} from "./priceChart";

const withOn = (ids: IndicatorId[], extra: Partial<Record<IndicatorId, Record<string, unknown>>> = {}) =>
  ids.reduce((s, id) => updateIndicator(s, id, { on: true, ...extra[id] }), defaultIndicatorSettings());

describe("seriesRuns and seriesRange", () => {
  it("splits on warm-up nulls and keeps the window", () => {
    const v = [null, null, 1, 2, null, 3, 4, 5];
    expect(seriesRuns(v, 0, 7)).toEqual([[2, 3], [5, 7]]);
    expect(seriesRuns(v, 3, 5)).toEqual([[3, 3], [5, 5]]);
    expect(seriesRuns([null, null], 0, 1)).toEqual([]);
    expect(seriesRuns([1, 2, 3], -5, 99)).toEqual([[0, 2]]);
  });
  it("ranges over finite values only", () => {
    expect(seriesRange([[null, 4, 2], [9, null, NaN]], 0, 2)).toEqual({ lo: 2, hi: 9 });
    expect(seriesRange([[null, null]], 0, 1)).toBeNull();
  });
});

describe("price scale with overlays", () => {
  it("widens to include overlay values", () => {
    const cs = candles(10);
    const plain = priceScale(cs, 0, 9, 300);
    const wide = priceScale(cs, 0, 9, 300, null, 36, { lo: 50, hi: 400 });
    expect(wide.lo).toBeLessThan(plain.lo);
    expect(wide.hi).toBeGreaterThan(plain.hi);
    expect(priceScale(cs, 0, 9, 300, null, 36, null)).toEqual(plain);
  });
});

describe("paneLayout", () => {
  it("is one price pane when no sub-panes are on", () => {
    expect(paneLayout(300, [])).toEqual([{ id: "price", top: 0, height: 300 }]);
  });
  it("gives each sub-pane about 20% and tiles the plot exactly", () => {
    for (const subs of [["rsi"], ["macd"], ["rsi", "macd"]] as const) {
      const panes = paneLayout(400, subs);
      expect(panes.map((p) => p.id)).toEqual(["price", ...subs]);
      expect(panes.reduce((a, p) => a + p.height, 0)).toBe(400);
      panes.forEach((p, i) => i && expect(p.top).toBe(panes[i - 1].top + panes[i - 1].height));
      for (const p of panes.slice(1)) expect(p.height).toBe(Math.round(400 * SUB_PANE_SHARE));
    }
    expect(paneLayout(400, ["rsi", "macd"])[0].height).toBe(240);
  });
  it("finds the pane under y", () => {
    const panes = paneLayout(400, ["rsi", "macd"]);
    expect(paneAt(panes, 10)?.id).toBe("price");
    expect(paneAt(panes, 250)?.id).toBe("rsi");
    expect(paneAt(panes, 399)?.id).toBe("macd");
    expect(paneAt(panes, 400)).toBeNull();
    expect(paneAt(panes, -1)).toBeNull();
  });
  it("insets the drawable band", () => {
    expect(paneInner({ id: "rsi", top: 100, height: 80 })).toEqual({ top: 100 + PANE_PAD, height: 80 - 2 * PANE_PAD });
  });
});

describe("sub-pane scales", () => {
  it("RSI is fixed 0-100 with the 30 and 70 guides", () => {
    const sc = rsiScale();
    expect([sc.lo, sc.hi]).toEqual([0, 100]);
    expect(sc.ticks).toEqual([...RSI_GUIDES]);
    const pane = { id: "rsi" as const, top: 200, height: 80 };
    const inner = paneInner(pane);
    expect(paneValueAt(inner.top, sc, pane)).toBeCloseTo(100);
    expect(paneValueAt(inner.top + inner.height, sc, pane)).toBeCloseTo(0);
    expect(yOf(70, sc, inner.top, inner.height)).toBeLessThan(yOf(30, sc, inner.top, inner.height));
  });
  it("MACD is symmetric about zero and covers line, signal and histogram", () => {
    const m = { line: [null, 2, -3], signal: [null, null, 1], hist: [null, null, 4] };
    const sc = macdScale(m, 0, 2, 60);
    expect(sc.lo).toBeCloseTo(-sc.hi);
    expect(sc.hi).toBeGreaterThanOrEqual(4);
    expect(sc.ticks).toContain(0);
    const empty = macdScale({ line: [null], signal: [null], hist: [null] }, 0, 0, 60);
    expect(empty.hi).toBe(1);
  });
});

describe("signal markers", () => {
  it("labels are observations, never buy or sell", () => {
    expect(signalLabel("breakout-up", 1)).toBe("breakout above 20-bar high");
    expect(signalLabel("breakout-down", 2)).toBe("breakout below 55-bar low");
    for (const system of [1, 2] as const) {
      for (const kind of ["breakout-up", "breakout-down", "exit-long", "exit-short"] as const) {
        expect(signalLabel(kind, system)).not.toMatch(/\b(buy|sell)\b/i);
      }
    }
    expect(signalLabel("exit-long", 1)).toContain("10-bar low");
    expect(signalLabel("exit-short", 2)).toContain("20-bar high");
  });
  it("places up markers under the bar and down markers above it", () => {
    const [tip, l, r] = markerTriangle(50, 100, "up", 8, 4);
    expect(tip).toEqual({ x: 50, y: 104 });
    expect(l.y).toBe(112);
    expect(r.x - l.x).toBeGreaterThan(0);
    const [dtip, dl] = markerTriangle(50, 100, "down", 8, 4);
    expect(dtip.y).toBe(96);
    expect(dl.y).toBe(88);
  });
  it("filters by visible range and by candle", () => {
    const set = computeChartIndicators(rampCandles(30), withOn(["turtle"]));
    expect(set.signals.length).toBeGreaterThan(0);
    const first = set.signals[0];
    expect(visibleSignals(set.signals, first.i, first.i)).toEqual([first]);
    expect(visibleSignals(set.signals, first.i + 1, 99)).toEqual([]);
    expect(signalsAt(set.signals, first.i)).toContain(first);
    expect(signalsAt(set.signals, 0)).toEqual([]);
  });
});

// A flat run of 20 candles, then a steady ramp: the Turtle system 1 breaks out at index 20.
function rampCandles(n: number): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const base = i < 20 ? 100 : 100 + (i - 19) * 3;
    return { t: T0 + i * HOUR, o: base, h: base + 1, l: base - 1, c: base, v: 10 };
  });
}

describe("computeChartIndicators", () => {
  it("is empty when nothing is on, or there are no candles", () => {
    expect(computeChartIndicators(candles(50), defaultIndicatorSettings())).toEqual(NO_INDICATORS);
    expect(computeChartIndicators([], withOn(["sma", "rsi"]))).toBe(NO_INDICATORS);
  });
  it("keeps warm-up nulls and aligns to the candles", () => {
    const cs = candles(60);
    const out = computeChartIndicators(cs, withOn(["sma"], { sma: { n: 10 } }));
    const sma = out.lines.find((l) => l.key === "sma")!;
    expect(sma.values).toHaveLength(60);
    expect(sma.values.slice(0, 9).every((v) => v === null)).toBe(true);
    expect(sma.values[9]).not.toBeNull();
    expect(sma.label).toBe("SMA 10");
  });
  it("adds the Bollinger band and its three lines", () => {
    const out = computeChartIndicators(candles(60), withOn(["bollinger"]));
    expect(out.band).not.toBeNull();
    expect(out.lines.map((l) => l.key)).toEqual(["bb-mid", "bb-up", "bb-low"]);
    expect(out.lines.filter((l) => l.dashed)).toHaveLength(2);
  });
  it("grid levels default to the candle range and honour a set range", () => {
    const cs = candles(40);
    const auto = computeChartIndicators(cs, withOn(["grid"], { grid: { levels: 5 } })).grid;
    expect(auto).toHaveLength(5);
    expect(auto[0]).toBe(Math.min(...cs.map((c) => c.l)));
    expect(auto[4]).toBe(Math.max(...cs.map((c) => c.h)));
    const fixed = computeChartIndicators(cs, withOn(["grid"], { grid: { levels: 3, low: 100, high: 200 } })).grid;
    expect(fixed).toEqual([100, 150, 200]);
    const geo = computeChartIndicators(cs, withOn(["grid"], { grid: { levels: 3, low: 100, high: 400, spacing: "geometric" } })).grid;
    expect(geo.map(Math.round)).toEqual([100, 200, 400]);
  });
  it("RSI stays within 0-100 and MACD has three aligned series", () => {
    const cs = candles(80);
    const out = computeChartIndicators(cs, withOn(["rsi", "macd"]));
    expect(out.rsi!.values.filter((v): v is number => v !== null).every((v) => v >= 0 && v <= 100)).toBe(true);
    expect(out.macd!.line).toHaveLength(80);
    expect(out.macd!.signal).toHaveLength(80);
    expect(out.macd!.hist).toHaveLength(80);
    expect(out.macd!.line[0]).toBeNull();
  });
  it("the ramp produces a single turtle breakout at index 20", () => {
    const out = computeChartIndicators(rampCandles(30), withOn(["turtle"]));
    expect(out.signals[0]).toMatchObject({ i: 20, kind: "breakout-up", dir: "up", hollow: false, label: "breakout above 20-bar high" });
  });
  it("overlayRange covers the lines in view only", () => {
    const out = computeChartIndicators(candles(60), withOn(["sma"], { sma: { n: 5 } }));
    const r = overlayRange(out, 10, 20)!;
    const vals = out.lines[0].values.slice(10, 21) as number[];
    expect(r).toEqual({ lo: Math.min(...vals), hi: Math.max(...vals) });
    expect(overlayRange(NO_INDICATORS, 0, 10)).toBeNull();
  });
});

describe("indicatorReadout", () => {
  it("skips warm-up values on the price pane and shows a dash in sub-panes", () => {
    const out = computeChartIndicators(candles(60), withOn(["sma", "rsi", "macd"], { sma: { n: 20 } }));
    const early = indicatorReadout(out, 3);
    expect(early.some((r) => r.key === "sma")).toBe(false);
    expect(early.find((r) => r.key === "rsi")?.value).toBe("—");
    const late = indicatorReadout(out, 59);
    expect(late.find((r) => r.key === "sma")?.value).not.toBe("—");
    expect(Number(late.find((r) => r.key === "rsi")!.value)).toBeGreaterThanOrEqual(0);
    expect(late.filter((r) => r.pane === "macd").map((r) => r.key)).toEqual(["macd-title", "macd-line", "macd-signal", "macd-hist"]);
  });
});
