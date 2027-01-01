import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Candle } from "../model/marketsFeeds";
import { formatPercent, formatPrice, formatUsd } from "../model/marketsFormat";
import {
  loadIndicatorSettings,
  saveIndicatorSettings,
  subscribeIndicatorSettings,
  updateIndicator,
  type IndicatorId,
  type IndicatorSettings,
} from "../model/indicatorSettings";
import {
  ZOOM_STEP,
  clampViewport,
  computeChartIndicators,
  crosshairTime,
  defaultViewport,
  formatAxisPrice,
  indexAt,
  indicatorReadout,
  macdScale,
  markerTriangle,
  NO_INDICATORS,
  maxVolume,
  overlayRange,
  paneAt,
  paneInner,
  paneLayout,
  paneValueAt,
  panViewport,
  priceAt,
  priceScale,
  readoutAt,
  revealIndex,
  rsiScale,
  RSI_GUIDES,
  seriesRuns,
  signalsAt,
  slotWidth,
  stepCrosshair,
  timeTicks,
  visibleIndices,
  visibleSignals,
  xOf,
  yOf,
  zoomViewport,
  type ChartIndicators,
  type IndicatorLine,
  type Pane,
  type Viewport,
} from "../model/priceChart";
import { IndicatorMenu } from "./IndicatorMenu";
import { DATA_HEX, isLightTheme, toneHex, TONE_TEXT } from "./marketsTokens";

export type ChartMode = "candles" | "line";

const AXIS_W = 68;
const TIME_H = 22;
const TOP = 8;
const VOLUME_SHARE = 0.18;
const FONT = "11px ui-sans-serif, system-ui, -apple-system, sans-serif";

type Crosshair = { index: number; y: number | null };

/**
 * TradingView-style price chart drawn on a canvas (PRD I-2): candles or line,
 * volume histogram, right price axis, bottom time axis, last-price line and
 * label, crosshair with an OHLCV readout. Wheel or pinch zooms, drag pans,
 * double-click resets. Keys when focused: ←/→ crosshair, +/− zoom, 1–6
 * interval (through `onIntervalKey`), Escape clears the crosshair.
 */
export function PriceChart({
  candles,
  intervalMs,
  height = 360,
  mode = "candles",
  livePrice = null,
  compact = false,
  label = "Price",
  cwd = "",
  onIntervalKey,
  keyRef,
}: {
  candles: readonly Candle[];
  intervalMs: number;
  height?: number;
  mode?: ChartMode;
  livePrice?: number | null;
  compact?: boolean;
  label?: string;
  /** Project folder; indicator choices are remembered per project. */
  cwd?: string;
  onIntervalKey?: (index: number) => void;
  /**
   * Receives the chart's key handler so a focused container can route keys
   * to it; the handler returns true when it used the key.
   */
  keyRef?: MutableRefObject<((event: ReactKeyboardEvent) => boolean) | null>;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const n = candles.length;
  const [width, setWidth] = useState(0);
  const [rawViewport, setViewport] = useState<Viewport>(() => defaultViewport(n));
  const viewport = useMemo(() => clampViewport(rawViewport, n), [rawViewport, n]);
  const [cross, setCross] = useState<Crosshair | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  const drag = useRef<{ x: number; viewport: Viewport; moved: boolean } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; viewport: Viewport; anchor: number } | null>(null);

  const plotW = Math.max(1, width - AXIS_W);
  const plotH = Math.max(1, height - TIME_H);

  const [settings, setSettings] = useState<IndicatorSettings>(() => loadIndicatorSettings(cwd));
  const settingsCwd = useRef(cwd);
  useEffect(() => {
    if (settingsCwd.current === cwd) return;
    settingsCwd.current = cwd;
    setSettings(loadIndicatorSettings(cwd));
  }, [cwd]);
  useEffect(() => subscribeIndicatorSettings(cwd, () => setSettings(loadIndicatorSettings(cwd))), [cwd]);
  const changeSettings = useCallback(
    (id: IndicatorId, patch: Record<string, unknown>) => {
      const next = updateIndicator(loadIndicatorSettings(cwd), id, patch);
      saveIndicatorSettings(cwd, next);
      setSettings(loadIndicatorSettings(cwd));
    },
    [cwd],
  );
  // Compact charts (dashboard widgets) stay plain: no menu, no overlays.
  const indicators = useMemo(() => (compact ? NO_INDICATORS : computeChartIndicators(candles, settings)), [candles, settings, compact]);
  const subs = useMemo(
    () => [...(indicators.rsi ? (["rsi"] as const) : []), ...(indicators.macd ? (["macd"] as const) : [])],
    [indicators.rsi, indicators.macd],
  );
  const panes = useMemo(() => paneLayout(plotH, subs), [plotH, subs]);

  // Size with the container.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.floor(el.clientWidth || 600));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Redraw when the app theme flips.
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setThemeTick((t) => t + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const lastPrice = livePrice ?? (n ? candles[n - 1].c : null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!n) return;
    draw(ctx, {
      candles,
      viewport,
      width,
      height,
      plotW,
      plotH,
      mode,
      lastPrice,
      cross,
      intervalMs,
      indicators,
      panes,
      text: getComputedStyle(canvas).color || "#999",
      light: isLightTheme(),
    });
  }, [candles, viewport, width, height, plotW, plotH, mode, lastPrice, cross, intervalMs, n, themeTick, indicators, panes]);

  const localX = (clientX: number) => clientX - (canvasRef.current?.getBoundingClientRect().left ?? 0);
  const localY = (clientY: number) => clientY - (canvasRef.current?.getBoundingClientRect().top ?? 0);

  // Wheel needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const x = localX(event.clientX);
      if (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        setViewport((vp) => panViewport(clampViewport(vp, n), n, -event.deltaX, plotW));
        return;
      }
      const factor = Math.exp(event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
      setViewport((vp) => zoomViewport(clampViewport(vp, n), n, factor, x / plotW));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [n, plotW]);

  const crossAt = (x: number, y: number): Crosshair | null => {
    if (!n || x < 0 || x > plotW) return null;
    const index = Math.min(n - 1, Math.max(0, indexAt(x, viewport, n, plotW)));
    return { index, y: y >= 0 && y <= plotH ? y : null };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    canvasRef.current?.focus({ preventScroll: true });
    pointers.current.set(event.pointerId, { x: localX(event.clientX), y: localY(event.clientY) });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, viewport, anchor: (a.x + b.x) / 2 / plotW };
      drag.current = null;
      return;
    }
    drag.current = { x: localX(event.clientX), viewport, moved: false };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const x = localX(event.clientX);
    const y = localY(event.clientY);
    if (pointers.current.has(event.pointerId)) pointers.current.set(event.pointerId, { x, y });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const start = pinch.current;
      setViewport(zoomViewport(start.viewport, n, start.distance / distance, start.anchor));
      return;
    }
    const d = drag.current;
    if (d) {
      const dx = x - d.x;
      if (Math.abs(dx) > 2) d.moved = true;
      if (d.moved) {
        setViewport(panViewport(d.viewport, n, dx, plotW));
        setCross(null);
        return;
      }
    }
    setCross(crossAt(x, y));
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    drag.current = null;
  };

  const reset = useCallback(() => {
    setViewport(defaultViewport(n));
    setCross(null);
  }, [n]);

  const onKeyDown = (event: ReactKeyboardEvent): boolean => {
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    let handled = true;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const next = stepCrosshair(cross?.index ?? null, n, event.key === "ArrowLeft" ? -1 : 1);
      if (next !== null) {
        setCross({ index: next, y: null });
        setViewport((vp) => revealIndex(clampViewport(vp, n), n, next));
      }
    } else if (event.key === "+" || event.key === "=") {
      const anchor = cross ? xOf(cross.index, viewport, n, plotW) / plotW : 1;
      setViewport((vp) => zoomViewport(clampViewport(vp, n), n, 1 / ZOOM_STEP, anchor));
    } else if (event.key === "-" || event.key === "_") {
      const anchor = cross ? xOf(cross.index, viewport, n, plotW) / plotW : 1;
      setViewport((vp) => zoomViewport(clampViewport(vp, n), n, ZOOM_STEP, anchor));
    } else if (/^[1-6]$/.test(event.key) && onIntervalKey) {
      onIntervalKey(Number(event.key) - 1);
    } else if (event.key === "0") {
      reset();
    } else if (event.key === "Escape" && cross) {
      setCross(null);
    } else {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
    return handled;
  };
  if (keyRef) keyRef.current = onKeyDown;
  useEffect(() => () => {
    if (keyRef) keyRef.current = null;
  }, [keyRef]);

  // A focused canvas that unmounts (interval switch) hands focus to its focusable container.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const home = canvas?.parentElement?.closest<HTMLElement>("[tabindex]") ?? null;
    return () => {
      if (home && (document.activeElement === canvas || document.activeElement === document.body)) {
        requestAnimationFrame(() => {
          if (home.isConnected && (document.activeElement === document.body || document.activeElement === null)) {
            home.focus({ preventScroll: true });
          }
        });
      }
    };
  }, []);

  const readout = readoutAt(candles, cross?.index ?? n - 1);
  const atIndex = cross?.index ?? n - 1;
  const priceReadouts = indicatorReadout(indicators, atIndex).filter((r) => r.pane === "price");
  const atSignals = signalsAt(indicators.signals, atIndex);
  const palette = DATA_HEX[isLightTheme() ? "light" : "dark"];
  const tone = readout ? (readout.c >= readout.o ? "up" : "down") : "muted";
  return (
    <div ref={wrapRef} className="relative w-full min-w-0 select-none" style={{ height }} data-price-chart>
      {readout ? (
        <div className="pointer-events-none absolute left-2 top-1 z-10 flex max-w-[calc(100%-8rem)] flex-col gap-0.5">
          <div
            aria-live="polite"
            data-chart-readout
            className={`flex flex-wrap gap-x-2.5 tabular-nums ${compact ? "text-[10px]" : "text-[11px]"} text-content/55`}
          >
            {compact ? null : <span className="text-content/70">{crosshairTime(readout.t, intervalMs)}</span>}
            <span>O <span className={TONE_TEXT[tone]}>{formatPrice(readout.o)}</span></span>
            <span>H <span className={TONE_TEXT[tone]}>{formatPrice(readout.h)}</span></span>
            <span>L <span className={TONE_TEXT[tone]}>{formatPrice(readout.l)}</span></span>
            <span>C <span className={TONE_TEXT[tone]}>{formatPrice(readout.c)}</span></span>
            {readout.v !== null ? <span>V <span className="text-content/75">{formatUsd(readout.v * readout.c)}</span></span> : null}
            <span className={TONE_TEXT[tone]}>{formatPercent(readout.change)}</span>
          </div>
          {priceReadouts.length || atSignals.length ? (
            <div data-indicator-readout className={`flex flex-wrap gap-x-2.5 tabular-nums ${compact ? "text-[10px]" : "text-[11px]"} text-content/55`}>
              {priceReadouts.map((r) => (
                <span key={r.key}>
                  {r.label} <span style={{ color: palette[r.color] }}>{r.value}</span>
                </span>
              ))}
              {atSignals.map((g) => (
                <span key={g.kind} className="text-content/75">
                  {g.dir === "up" ? "▲" : "▼"} signal: {g.label}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {compact ? null : (
        <div className="absolute top-1 z-20" style={{ right: AXIS_W + 8 }}>
          <IndicatorMenu settings={settings} onChange={changeSettings} />
        </div>
      )}
      <canvas
        ref={canvasRef}
        role="img"
        tabIndex={0}
        aria-label={`${label} chart, ${n} candles${lastPrice !== null ? `, last ${formatPrice(lastPrice)}` : ""}. Arrow keys move the crosshair, plus and minus zoom.`}
        data-chart-canvas
        className="block cursor-crosshair rounded-md text-content outline-none focus-visible:ring-1 focus-visible:ring-content/30"
        style={{ width: "100%", height, touchAction: "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => {
          if (!drag.current) setCross(null);
        }}
        onDoubleClick={reset}
        onKeyDown={(event) => void onKeyDown(event)}
      />
    </div>
  );
}

type DrawInput = {
  candles: readonly Candle[];
  viewport: Viewport;
  width: number;
  height: number;
  plotW: number;
  plotH: number;
  mode: ChartMode;
  lastPrice: number | null;
  cross: Crosshair | null;
  intervalMs: number;
  indicators: ChartIndicators;
  panes: readonly Pane[];
  text: string;
  light: boolean;
};

/** Strokes the finite runs of a series; warm-up nulls are never drawn. */
function strokeSeries(
  ctx: CanvasRenderingContext2D,
  values: IndicatorLine["values"],
  from: number,
  to: number,
  x: (i: number) => number,
  y: (v: number) => number,
) {
  for (const [a, b] of seriesRuns(values, from, to)) {
    ctx.beginPath();
    for (let i = a; i <= b; i++) {
      const px = x(i);
      const py = y(values[i] as number);
      if (i === a) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }
}

function draw(ctx: CanvasRenderingContext2D, d: DrawInput) {
  const { candles, viewport, plotW, plotH, width, height, indicators, panes } = d;
  const n = candles.length;
  const up = toneHex("up", d.light);
  const down = toneHex("down", d.light);
  const palette = DATA_HEX[d.light ? "light" : "dark"];
  const main = panes[0];
  const mainH = main.height;
  const volumeH = Math.round(mainH * VOLUME_SHARE);
  const priceH = mainH - volumeH - TOP - 4;
  const { from, to } = visibleIndices(viewport, n);
  // Overlays that continue just off screen keep their line to the edge.
  const lineFrom = Math.max(0, from - 1);
  const lineTo = Math.min(n - 1, to + 1);
  const overlays = overlayRange(indicators, from, to);
  const scale = priceScale(candles, from, to, priceH, d.lastPrice !== null && to === n - 1 ? d.lastPrice : null, 36, overlays);
  const y = (price: number) => yOf(price, scale, TOP, priceH);
  const x = (i: number) => xOf(i, viewport, n, plotW);
  const slot = slotWidth(viewport, plotW);
  ctx.font = FONT;
  ctx.textBaseline = "middle";

  // Grid.
  ctx.save();
  ctx.strokeStyle = d.text;
  ctx.globalAlpha = 0.07;
  ctx.lineWidth = 1;
  for (const tick of scale.ticks) {
    const ty = Math.round(y(tick)) + 0.5;
    if (ty < TOP || ty > TOP + priceH) continue;
    ctx.beginPath();
    ctx.moveTo(0, ty);
    ctx.lineTo(plotW, ty);
    ctx.stroke();
  }
  const ticks = timeTicks(candles, viewport, plotW, d.intervalMs);
  for (const tick of ticks) {
    const tx = Math.round(x(tick.index)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(tx, 0);
    ctx.lineTo(tx, plotH);
    ctx.stroke();
  }
  ctx.restore();

  // Price pane clip.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotW, mainH);
  ctx.clip();

  // Volume.
  const vMax = maxVolume(candles, from, to);
  if (vMax > 0) {
    ctx.save();
    ctx.globalAlpha = 0.3;
    for (let i = from; i <= to; i++) {
      const v = candles[i].v;
      if (v === null || !(v > 0)) continue;
      const h = Math.max(1, (v / vMax) * (volumeH - 2));
      const w = Math.max(1, slot * 0.7);
      ctx.fillStyle = candles[i].c >= candles[i].o ? up : down;
      ctx.fillRect(x(i) - w / 2, mainH - h, w, h);
    }
    ctx.restore();
  }

  // Bollinger band, under the price.
  if (indicators.band) {
    const { upper, lower, color } = indicators.band;
    ctx.save();
    ctx.globalAlpha = 0.09;
    ctx.fillStyle = palette[color];
    for (const [a, b] of seriesRuns(upper, lineFrom, lineTo)) {
      ctx.beginPath();
      for (let i = a; i <= b; i++) {
        if (i === a) ctx.moveTo(x(i), y(upper[i] as number));
        else ctx.lineTo(x(i), y(upper[i] as number));
      }
      for (let i = b; i >= a; i--) ctx.lineTo(x(i), y((lower[i] ?? upper[i]) as number));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // Price.
  if (d.mode === "line") {
    const first = candles[Math.max(0, from)];
    const last = candles[Math.max(0, to)];
    const color = last && first && last.c < first.c ? down : up;
    ctx.beginPath();
    for (let i = from; i <= to; i++) {
      const px = x(i);
      const py = y(candles[i].c);
      if (i === from) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";
    ctx.stroke();
    if (to > from) {
      ctx.lineTo(x(to), TOP + priceH);
      ctx.lineTo(x(from), TOP + priceH);
      ctx.closePath();
      ctx.globalAlpha = 0.08;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  } else {
    const body = Math.max(1, Math.min(slot * 0.7, slot - 1));
    for (let i = from; i <= to; i++) {
      const c = candles[i];
      const cx = Math.round(x(i));
      const color = c.c >= c.o ? up : down;
      ctx.fillStyle = color;
      ctx.fillRect(cx, Math.round(y(c.h)), 1, Math.max(1, Math.round(y(c.l)) - Math.round(y(c.h))));
      const top = Math.round(Math.min(y(c.o), y(c.c)));
      const h = Math.max(1, Math.round(Math.abs(y(c.o) - y(c.c))));
      if (body >= 2) ctx.fillRect(Math.round(cx + 0.5 - body / 2), top, Math.round(body), h);
    }
  }

  // Grid levels: dashed, only those inside the price range.
  if (indicators.grid.length) {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = palette[5];
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const level of indicators.grid) {
      if (level < scale.lo || level > scale.hi) continue;
      const ly = Math.round(y(level)) + 0.5;
      ctx.moveTo(0, ly);
      ctx.lineTo(plotW, ly);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Overlay lines.
  ctx.save();
  ctx.lineJoin = "round";
  for (const line of indicators.lines) {
    ctx.strokeStyle = palette[line.color];
    ctx.lineWidth = line.dashed ? 1 : 1.25;
    ctx.setLineDash(line.dashed ? [3, 3] : []);
    ctx.globalAlpha = line.dashed ? 0.7 : 0.95;
    strokeSeries(ctx, line.values, lineFrom, lineTo, x, y);
  }
  ctx.restore();

  // Signal markers: small triangles beside the bar; exits are outlines.
  for (const g of visibleSignals(indicators.signals, from, to)) {
    const c = candles[g.i];
    if (!c) continue;
    const tri = markerTriangle(x(g.i), g.dir === "up" ? y(c.l) : y(c.h), g.dir);
    const color = g.dir === "up" ? up : down;
    ctx.beginPath();
    ctx.moveTo(tri[0].x, tri[0].y);
    ctx.lineTo(tri[1].x, tri[1].y);
    ctx.lineTo(tri[2].x, tri[2].y);
    ctx.closePath();
    if (g.hollow) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.stroke();
    } else {
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  // Last-price line.
  if (d.lastPrice !== null) {
    const ly = Math.round(y(d.lastPrice)) + 0.5;
    const lastCandle = candles[n - 1];
    const color = lastCandle && d.lastPrice >= lastCandle.o ? up : down;
    ctx.save();
    ctx.setLineDash([2, 3]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, ly);
    ctx.lineTo(plotW, ly);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();

  // Sub-panes (RSI, MACD) share the x scale; each has its own value scale.
  const subScales = new Map<Pane["id"], ReturnType<typeof rsiScale>>();
  for (const pane of panes.slice(1)) {
    const inner = paneInner(pane);
    const sy = (scale: ReturnType<typeof rsiScale>) => (v: number) => yOf(v, scale, inner.top, inner.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, pane.top, plotW, pane.height);
    ctx.clip();
    ctx.font = FONT;
    if (pane.id === "rsi" && indicators.rsi) {
      const sc = rsiScale();
      subScales.set("rsi", sc);
      const yy = sy(sc);
      ctx.fillStyle = palette[4];
      ctx.globalAlpha = 0.06;
      ctx.fillRect(0, yy(RSI_GUIDES[1]), plotW, yy(RSI_GUIDES[0]) - yy(RSI_GUIDES[1]));
      ctx.globalAlpha = 0.3;
      ctx.strokeStyle = d.text;
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const g of RSI_GUIDES) {
        const gy = Math.round(yy(g)) + 0.5;
        ctx.moveTo(0, gy);
        ctx.lineTo(plotW, gy);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = palette[4];
      ctx.lineWidth = 1.25;
      ctx.lineJoin = "round";
      strokeSeries(ctx, indicators.rsi.values, lineFrom, lineTo, x, yy);
    } else if (pane.id === "macd" && indicators.macd) {
      const m = indicators.macd;
      const sc = macdScale(m, from, to, inner.height);
      subScales.set("macd", sc);
      const yy = sy(sc);
      const zero = yy(0);
      ctx.globalAlpha = 0.18;
      ctx.strokeStyle = d.text;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(zero) + 0.5);
      ctx.lineTo(plotW, Math.round(zero) + 0.5);
      ctx.stroke();
      ctx.globalAlpha = 0.55;
      const w = Math.max(1, slot * 0.6);
      for (let i = from; i <= to; i++) {
        const v = m.hist[i];
        if (v === null || v === undefined) continue;
        ctx.fillStyle = v >= 0 ? up : down;
        const top = Math.min(zero, yy(v));
        ctx.fillRect(x(i) - w / 2, top, w, Math.max(1, Math.abs(yy(v) - zero)));
      }
      ctx.globalAlpha = 0.95;
      ctx.lineWidth = 1.25;
      ctx.lineJoin = "round";
      ctx.strokeStyle = palette[1];
      strokeSeries(ctx, m.line, lineFrom, lineTo, x, yy);
      ctx.strokeStyle = palette[3];
      strokeSeries(ctx, m.signal, lineFrom, lineTo, x, yy);
    }
    ctx.restore();

    // Header: name and the values at the crosshair (or the newest candle).
    const at = d.cross?.index ?? n - 1;
    ctx.save();
    ctx.textAlign = "left";
    let hx = 8;
    for (const r of indicatorReadout(indicators, at).filter((e) => e.pane === pane.id)) {
      const text = r.value ? (r.label ? `${r.label} ${r.value}` : r.value) : r.label;
      ctx.globalAlpha = r.value && r.label !== "" ? 0.9 : 0.6;
      ctx.fillStyle = r.value ? palette[r.color] : d.text;
      ctx.fillText(text, hx, pane.top + 10);
      hx += ctx.measureText(text).width + 10;
    }
    ctx.restore();
  }

  // Crosshair lines: vertical through every pane, horizontal in the pane under the pointer.
  if (d.cross) {
    const cx = Math.round(x(d.cross.index)) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = d.text;
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, plotH);
    if (d.cross.y !== null) {
      const cy = Math.round(d.cross.y) + 0.5;
      ctx.moveTo(0, cy);
      ctx.lineTo(plotW, cy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Pane separators.
  ctx.save();
  ctx.strokeStyle = d.text;
  ctx.globalAlpha = 0.12;
  ctx.beginPath();
  for (const pane of panes.slice(1)) {
    ctx.moveTo(0, pane.top + 0.5);
    ctx.lineTo(width, pane.top + 0.5);
  }
  ctx.stroke();
  ctx.restore();

  // Axes.
  ctx.save();
  ctx.fillStyle = d.text;
  ctx.globalAlpha = 0.55;
  ctx.textAlign = "left";
  for (const tick of scale.ticks) {
    const ty = y(tick);
    if (ty < TOP + 4 || ty > TOP + priceH - 4) continue;
    ctx.fillText(formatAxisPrice(tick, scale.decimals), plotW + 8, ty);
  }
  for (const pane of panes.slice(1)) {
    const sc = subScales.get(pane.id);
    if (!sc) continue;
    const inner = paneInner(pane);
    for (const tick of sc.ticks) {
      const ty = yOf(tick, sc, inner.top, inner.height);
      if (ty < pane.top + 6 || ty > pane.top + pane.height - 6) continue;
      ctx.fillText(formatAxisPrice(tick, sc.decimals), plotW + 8, ty);
    }
  }
  ctx.textAlign = "center";
  for (const tick of ticks) {
    const tx = x(tick.index);
    if (tx < 16 || tx > plotW - 16) continue;
    ctx.globalAlpha = tick.major ? 0.8 : 0.55;
    ctx.fillText(tick.label, tx, plotH + TIME_H / 2);
  }
  ctx.restore();
  ctx.save();
  ctx.strokeStyle = d.text;
  ctx.globalAlpha = 0.12;
  ctx.beginPath();
  ctx.moveTo(plotW + 0.5, 0);
  ctx.lineTo(plotW + 0.5, plotH);
  ctx.moveTo(0, plotH + 0.5);
  ctx.lineTo(width, plotH + 0.5);
  ctx.stroke();
  ctx.restore();

  const decimals = Math.max(scale.decimals, d.lastPrice !== null && Math.abs(d.lastPrice) < 1 ? 4 : scale.decimals);
  const tag = (ty: number, textValue: string, bg: string, fg: string, top0 = 0, bottom = mainH) => {
    const h = 18;
    const top = Math.min(Math.max(ty - h / 2, top0), Math.max(top0, bottom - h));
    ctx.fillStyle = bg;
    ctx.fillRect(plotW + 1, top, AXIS_W - 1, h);
    ctx.fillStyle = fg;
    ctx.textAlign = "left";
    ctx.fillText(textValue, plotW + 6, top + h / 2);
  };
  if (d.lastPrice !== null) {
    const lastCandle = candles[n - 1];
    tag(y(d.lastPrice), formatAxisPrice(d.lastPrice, decimals), lastCandle && d.lastPrice >= lastCandle.o ? up : down, "#FFFFFF");
  }
  if (d.cross) {
    const neutralBg = d.light ? "#3A3734" : "#E8E3DD";
    const neutralFg = d.light ? "#FFFFFF" : "#1C1A18";
    if (d.cross.y !== null) {
      const pane = paneAt(panes, d.cross.y);
      if (!pane || pane.id === "price") {
        tag(d.cross.y, formatAxisPrice(priceAt(d.cross.y, scale, TOP, priceH), decimals), neutralBg, neutralFg);
      } else {
        const sc = subScales.get(pane.id);
        if (sc) {
          const v = paneValueAt(d.cross.y, sc, pane);
          tag(d.cross.y, pane.id === "rsi" ? v.toFixed(1) : formatAxisPrice(v, Math.max(sc.decimals, 2)), neutralBg, neutralFg, pane.top, pane.top + pane.height);
        }
      }
    }
    const c = candles[d.cross.index];
    if (c) {
      const label = crosshairTime(c.t, d.intervalMs);
      const w = ctx.measureText(label).width + 12;
      const cx = Math.min(Math.max(x(d.cross.index) - w / 2, 0), plotW - w);
      ctx.fillStyle = neutralBg;
      ctx.fillRect(cx, plotH + 2, w, TIME_H - 4);
      ctx.fillStyle = neutralFg;
      ctx.textAlign = "center";
      ctx.fillText(label, cx + w / 2, plotH + TIME_H / 2);
    }
  }
  void height;
}
