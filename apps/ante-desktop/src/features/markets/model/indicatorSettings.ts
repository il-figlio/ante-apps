import { projectKey } from "../../../shared/lib/paths";
import { announceStored, storeItem, subscribeStored } from "../../../shared/lib/storedChange";

/**
 * Which chart indicators are on, and their parameters (PRD K-3). Stored per
 * project in local storage; every read is validated and clamped, so a hand-
 * edited or older value never reaches the chart. Nothing here is market data.
 */
export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export const INDICATOR_IDS = ["sma", "ema", "vwap", "bollinger", "donchian", "turtle", "grid", "rsi", "macd"] as const;
export type IndicatorId = (typeof INDICATOR_IDS)[number];

export type GridSpacing = "arithmetic" | "geometric";

export type IndicatorSettings = {
  sma: { on: boolean; n: number };
  ema: { on: boolean; n: number };
  vwap: { on: boolean };
  bollinger: { on: boolean; n: number; k: number };
  donchian: { on: boolean; n: number };
  turtle: { on: boolean; system: 1 | 2 };
  /** `low`/`high` null: the range of the candles on the chart. */
  grid: { on: boolean; low: number | null; high: number | null; levels: number; spacing: GridSpacing };
  rsi: { on: boolean; n: number };
  macd: { on: boolean; fast: number; slow: number; signal: number };
};

type Num = { key: string; label: string; min: number; max: number; step: number; int: boolean };

export type IndicatorMeta = {
  id: IndicatorId;
  label: string;
  /** Where it draws. */
  pane: "price" | "rsi" | "macd";
  /** One short line for the menu. */
  hint: string;
  /** Index into the categorical data palette (marketsTokens DATA_HEX). */
  color: number;
  params: readonly Num[];
};

export const INDICATOR_META: Record<IndicatorId, IndicatorMeta> = {
  sma: { id: "sma", label: "SMA", pane: "price", hint: "Simple moving average of closes", color: 2, params: [{ key: "n", label: "Length", min: 2, max: 400, step: 1, int: true }] },
  ema: { id: "ema", label: "EMA", pane: "price", hint: "Exponential moving average of closes", color: 1, params: [{ key: "n", label: "Length", min: 2, max: 400, step: 1, int: true }] },
  vwap: { id: "vwap", label: "VWAP", pane: "price", hint: "Volume-weighted average price, resets each UTC day", color: 4, params: [] },
  bollinger: {
    id: "bollinger",
    label: "Bollinger",
    pane: "price",
    hint: "Band of k standard deviations around the average",
    color: 0,
    params: [
      { key: "n", label: "Length", min: 2, max: 400, step: 1, int: true },
      { key: "k", label: "Width (σ)", min: 0.5, max: 5, step: 0.5, int: false },
    ],
  },
  donchian: { id: "donchian", label: "Donchian", pane: "price", hint: "Highest high and lowest low of the prior bars", color: 3, params: [{ key: "n", label: "Length", min: 2, max: 400, step: 1, int: true }] },
  turtle: { id: "turtle", label: "Turtle signals", pane: "price", hint: "Channel breakout observations (system 1: 20/10, system 2: 55/20)", color: 5, params: [{ key: "system", label: "System", min: 1, max: 2, step: 1, int: true }] },
  grid: {
    id: "grid",
    label: "Grid levels",
    pane: "price",
    hint: "Dashed price levels between a low and a high",
    color: 5,
    params: [{ key: "levels", label: "Levels", min: 2, max: 60, step: 1, int: true }],
  },
  rsi: { id: "rsi", label: "RSI", pane: "rsi", hint: "Relative strength index, 30 and 70 guides", color: 4, params: [{ key: "n", label: "Length", min: 2, max: 100, step: 1, int: true }] },
  macd: {
    id: "macd",
    label: "MACD",
    pane: "macd",
    hint: "Fast minus slow EMA, signal line and histogram",
    color: 1,
    params: [
      { key: "fast", label: "Fast", min: 2, max: 200, step: 1, int: true },
      { key: "slow", label: "Slow", min: 3, max: 400, step: 1, int: true },
      { key: "signal", label: "Signal", min: 2, max: 100, step: 1, int: true },
    ],
  },
};

export function defaultIndicatorSettings(): IndicatorSettings {
  return {
    sma: { on: false, n: 20 },
    ema: { on: false, n: 50 },
    vwap: { on: false },
    bollinger: { on: false, n: 20, k: 2 },
    donchian: { on: false, n: 20 },
    turtle: { on: false, system: 1 },
    grid: { on: false, low: null, high: null, levels: 10, spacing: "arithmetic" },
    rsi: { on: false, n: 14 },
    macd: { on: false, fast: 12, slow: 26, signal: 9 },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/** A finite number within [min, max], rounded when `int`; otherwise the fallback. */
export function clampParam(value: unknown, fallback: number, min: number, max: number, int = true): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const v = int ? Math.round(value) : Math.round(value * 100) / 100;
  return Math.min(max, Math.max(min, v));
}

const price = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** Any stored value → a complete, in-range settings object. Never throws. */
export function parseIndicatorSettings(raw: unknown): IndicatorSettings {
  const d = defaultIndicatorSettings();
  if (!isRecord(raw)) return d;
  const get = (id: IndicatorId): Record<string, unknown> => (isRecord(raw[id]) ? (raw[id] as Record<string, unknown>) : {});
  const meta = (id: IndicatorId, key: string) => INDICATOR_META[id].params.find((p) => p.key === key) as Num;
  const num = (id: IndicatorId, key: string, value: unknown, fallback: number) => {
    const m = meta(id, key);
    return clampParam(value, fallback, m.min, m.max, m.int);
  };
  const sma = get("sma");
  const ema = get("ema");
  const vwap = get("vwap");
  const bb = get("bollinger");
  const don = get("donchian");
  const turtle = get("turtle");
  const grid = get("grid");
  const rsi = get("rsi");
  const macd = get("macd");
  let low = price(grid.low);
  let high = price(grid.high);
  if (low !== null && high !== null && low >= high) {
    low = null;
    high = null;
  }
  const fast = num("macd", "fast", macd.fast, d.macd.fast);
  const slow = num("macd", "slow", macd.slow, d.macd.slow);
  return {
    sma: { on: bool(sma.on, d.sma.on), n: num("sma", "n", sma.n, d.sma.n) },
    ema: { on: bool(ema.on, d.ema.on), n: num("ema", "n", ema.n, d.ema.n) },
    vwap: { on: bool(vwap.on, d.vwap.on) },
    bollinger: { on: bool(bb.on, d.bollinger.on), n: num("bollinger", "n", bb.n, d.bollinger.n), k: num("bollinger", "k", bb.k, d.bollinger.k) },
    donchian: { on: bool(don.on, d.donchian.on), n: num("donchian", "n", don.n, d.donchian.n) },
    turtle: { on: bool(turtle.on, d.turtle.on), system: turtle.system === 2 ? 2 : 1 },
    grid: {
      on: bool(grid.on, d.grid.on),
      low,
      high,
      levels: num("grid", "levels", grid.levels, d.grid.levels),
      spacing: grid.spacing === "geometric" ? "geometric" : "arithmetic",
    },
    rsi: { on: bool(rsi.on, d.rsi.on), n: num("rsi", "n", rsi.n, d.rsi.n) },
    // Fast must stay below slow, or the line is meaningless.
    macd: fast < slow
      ? { on: bool(macd.on, d.macd.on), fast, slow, signal: num("macd", "signal", macd.signal, d.macd.signal) }
      : { on: bool(macd.on, d.macd.on), fast: d.macd.fast, slow: d.macd.slow, signal: num("macd", "signal", macd.signal, d.macd.signal) },
  };
}

export const activeIndicators = (s: IndicatorSettings): IndicatorId[] => INDICATOR_IDS.filter((id) => s[id].on);

/** Compact label of an indicator with its parameters, e.g. "SMA 20", "MACD 12,26,9". */
export function indicatorLabel(id: IndicatorId, s: IndicatorSettings): string {
  switch (id) {
    case "sma": return `SMA ${s.sma.n}`;
    case "ema": return `EMA ${s.ema.n}`;
    case "vwap": return "VWAP";
    case "bollinger": return `BB ${s.bollinger.n}, ${s.bollinger.k}`;
    case "donchian": return `Donchian ${s.donchian.n}`;
    case "turtle": return `Turtle S${s.turtle.system}`;
    case "grid": return "Grid";
    case "rsi": return `RSI ${s.rsi.n}`;
    case "macd": return `MACD ${s.macd.fast},${s.macd.slow},${s.macd.signal}`;
  }
}

/** Set one indicator's field, validated through the same parser. */
export function updateIndicator(s: IndicatorSettings, id: IndicatorId, patch: Record<string, unknown>): IndicatorSettings {
  return parseIndicatorSettings({ ...s, [id]: { ...s[id], ...patch } });
}

// ─── Storage ─────────────────────────────────────────────────────────────────
const KEY = "ante.markets.indicators.v1";
export const indicatorsKey = (cwd: string): string => `${KEY}:${cwd ? projectKey(cwd) : "default"}`;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadIndicatorSettings(cwd: string, storage: StorageLike | null = defaultStorage()): IndicatorSettings {
  try {
    const raw = storage?.getItem(indicatorsKey(cwd));
    return parseIndicatorSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return defaultIndicatorSettings();
  }
}

export const subscribeIndicatorSettings = (cwd: string, onChange: () => void): (() => void) =>
  subscribeStored(indicatorsKey(cwd), onChange);

export function saveIndicatorSettings(cwd: string, settings: IndicatorSettings, storage: StorageLike | null = defaultStorage()): boolean {
  try {
    if (!storage) return false;
    storeItem(indicatorsKey(cwd), JSON.stringify(parseIndicatorSettings(settings)), storage);
    announceStored(indicatorsKey(cwd));
    return true;
  } catch {
    return false;
  }
}
