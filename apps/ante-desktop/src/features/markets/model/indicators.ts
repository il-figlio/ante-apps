// Pure technical-indicator math for Markets (Milestone K-1). No I/O, no globals.
//
// PARITY: apps/markets-mcp/src/indicators.mjs is the same math (transpiled from this file with
// erasable types only). indicators.parity.test.ts runs shared fixtures through both copies; change
// both together. Wording rule: outputs are observations/signals about past data, never advice.
//
// Conventions
// - Every series is aligned 1:1 to the input and holds `null` during warm-up (or when the
//   statistic is undefined, e.g. %B on a zero-width band, VWAP before any volume).
// - Invalid parameters (non-integer / <1 periods) and non-finite inputs yield `null`, never throw.
// - Seeds are textbook: EMA/RMA/ATR seed with the simple mean of the first `n` values; RSI uses
//   Wilder smoothing seeded with the mean of the first `n` changes. No vendor-specific numbers are
//   claimed to match any charting product to the last digit.

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null }
export type Series = Array<number | null>

const DAY_MS = 86_400_000
const isPeriod = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1
const nulls = (len: number): Series => new Array<number | null>(len).fill(null)
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

/** Simple moving average of `c` over `n` values (direct window sum, no drift). */
export function sma(c: readonly number[], n: number): Series {
  const out = nulls(c.length)
  if (!isPeriod(n)) return out
  for (let i = n - 1; i < c.length; i++) {
    let sum = 0
    let ok = true
    for (let j = i - n + 1; j <= i; j++) {
      const x = c[j]
      if (!fin(x)) { ok = false; break }
      sum += x
    }
    if (ok) out[i] = sum / n
  }
  return out
}

/** Exponential smoothing with factor `alpha`, seeded at the first full window by the simple mean. */
function smooth(values: readonly (number | null)[], n: number, alpha: number): Series {
  const out = nulls(values.length)
  if (!isPeriod(n)) return out
  // First index where `n` consecutive finite values end.
  let run = 0
  let prev: number | null = null
  for (let i = 0; i < values.length; i++) {
    const x = values[i]
    if (!fin(x)) { run = 0; prev = null; continue }
    run++
    if (prev !== null) {
      prev = prev + alpha * (x - prev)
      out[i] = prev
    } else if (run === n) {
      let sum = 0
      for (let j = i - n + 1; j <= i; j++) sum += values[j] as number
      prev = sum / n
      out[i] = prev
    }
  }
  return out
}

/** Exponential moving average, alpha = 2/(n+1), seeded with SMA(n). */
export function ema(c: readonly number[], n: number): Series {
  return smooth(c, n, 2 / (n + 1))
}

/** Wilder's running moving average (RMA / SMMA), alpha = 1/n, seeded with SMA(n). */
export function rma(c: readonly number[], n: number): Series {
  return smooth(c, n, 1 / n)
}

function trueRange(candles: readonly Candle[]): Series {
  return candles.map((k, i) => {
    if (!fin(k.h) || !fin(k.l)) return null
    if (i === 0) return k.h - k.l
    const pc = candles[i - 1].c
    if (!fin(pc)) return k.h - k.l
    return Math.max(k.h - k.l, Math.abs(k.h - pc), Math.abs(k.l - pc))
  })
}

/** Average true range (Wilder smoothing of true range), default period 14. */
export function atr(candles: readonly Candle[], n = 14): Series {
  const tr = trueRange(candles)
  return smooth(tr, n, 1 / n)
}

/** Volume-weighted average price of typical price (h+l+c)/3, cumulative and reset each UTC day. `null` until volume has traded that day. */
export function vwap(candles: readonly Candle[]): Series {
  const out = nulls(candles.length)
  let day = Number.NaN
  let pv = 0
  let vol = 0
  for (let i = 0; i < candles.length; i++) {
    const k = candles[i]
    const d = Math.floor(k.t / DAY_MS)
    if (d !== day) { day = d; pv = 0; vol = 0 }
    if (fin(k.v) && k.v > 0 && fin(k.h) && fin(k.l) && fin(k.c)) {
      pv += ((k.h + k.l + k.c) / 3) * k.v
      vol += k.v
    }
    out[i] = vol > 0 ? pv / vol : null
  }
  return out
}

export type Bollinger = { mid: Series; upper: Series; lower: Series; pctB: Series; bandwidth: Series }

/** Bollinger Bands on closes with population standard deviation. pctB = (c-lower)/(upper-lower); bandwidth = (upper-lower)/mid. */
export function bollinger(candles: readonly Candle[], { n = 20, k = 2 }: { n?: number; k?: number } = {}): Bollinger {
  const len = candles.length
  const mid = nulls(len)
  const upper = nulls(len)
  const lower = nulls(len)
  const pctB = nulls(len)
  const bandwidth = nulls(len)
  if (!isPeriod(n) || !fin(k)) return { mid, upper, lower, pctB, bandwidth }
  const closes = candles.map(x => x.c)
  const mean = sma(closes, n)
  for (let i = n - 1; i < len; i++) {
    const m = mean[i]
    if (m === null) continue
    let sq = 0
    for (let j = i - n + 1; j <= i; j++) sq += (closes[j] - m) ** 2
    const sd = Math.sqrt(sq / n)
    mid[i] = m
    upper[i] = m + k * sd
    lower[i] = m - k * sd
    const width = (upper[i] as number) - (lower[i] as number)
    pctB[i] = width > 0 ? (closes[i] - (lower[i] as number)) / width : null
    bandwidth[i] = m !== 0 ? width / m : null
  }
  return { mid, upper, lower, pctB, bandwidth }
}

/** Wilder RSI on `c`, default 14. First value at index n (needs n changes). avgLoss 0 -> 100; avgGain and avgLoss both 0 -> 50. */
export function rsi(c: readonly number[], n = 14): Series {
  const out = nulls(c.length)
  if (!isPeriod(n)) return out
  let avgGain = 0
  let avgLoss = 0
  let run = 0
  let seeded = false
  const value = () => (avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss))
  for (let i = 1; i < c.length; i++) {
    const a = c[i - 1]
    const b = c[i]
    if (!fin(a) || !fin(b)) { run = 0; seeded = false; avgGain = 0; avgLoss = 0; continue }
    const gain = Math.max(0, b - a)
    const loss = Math.max(0, a - b)
    if (!seeded) {
      avgGain += gain
      avgLoss += loss
      run++
      if (run === n) { avgGain /= n; avgLoss /= n; seeded = true; out[i] = value() }
    } else {
      avgGain = (avgGain * (n - 1) + gain) / n
      avgLoss = (avgLoss * (n - 1) + loss) / n
      out[i] = value()
    }
  }
  return out
}

export type Macd = { line: Series; signal: Series; hist: Series }

/** MACD: EMA(fast) - EMA(slow) of closes; signal = EMA(signal) of the line; hist = line - signal. Defaults 12/26/9. */
export function macd(candles: readonly Candle[], { fast = 12, slow = 26, signal = 9 }: { fast?: number; slow?: number; signal?: number } = {}): Macd {
  const len = candles.length
  const closes = candles.map(x => x.c)
  const f = ema(closes, fast)
  const s = ema(closes, slow)
  const line = nulls(len)
  for (let i = 0; i < len; i++) {
    const a = f[i]
    const b = s[i]
    line[i] = a !== null && b !== null ? a - b : null
  }
  const sig = smooth(line, signal, 2 / (signal + 1))
  const hist = nulls(len)
  for (let i = 0; i < len; i++) {
    const a = line[i]
    const b = sig[i]
    hist[i] = a !== null && b !== null ? a - b : null
  }
  return { line, signal: sig, hist }
}

export type Donchian = { upper: Series; lower: Series }

/** Donchian channel over the PRIOR `n` bars (excludes the current bar): upper = max high, lower = min low. First value at index n. */
export function donchian(candles: readonly Candle[], n: number): Donchian {
  const len = candles.length
  const upper = nulls(len)
  const lower = nulls(len)
  if (!isPeriod(n)) return { upper, lower }
  for (let i = n; i < len; i++) {
    let hi = -Infinity
    let lo = Infinity
    let ok = true
    for (let j = i - n; j < i; j++) {
      const k = candles[j]
      if (!fin(k.h) || !fin(k.l)) { ok = false; break }
      if (k.h > hi) hi = k.h
      if (k.l < lo) lo = k.l
    }
    if (ok) { upper[i] = hi; lower[i] = lo }
  }
  return { upper, lower }
}

export type TurtleSignalKind = 'breakout-up' | 'breakout-down' | 'exit-long' | 'exit-short'
export type TurtleSignal = { i: number; kind: TurtleSignalKind }
export type Turtle = {
  entryUpper: Series
  entryLower: Series
  exitUpper: Series
  exitLower: Series
  /** ATR(20), the Turtle "N" (volatility unit). Illustrative only; no position sizing is implied. */
  n: Series
  signals: TurtleSignal[]
}

/**
 * Turtle channels. System 1: 20-bar entry / 10-bar exit; system 2: 55 / 20. Channels use PRIOR bars.
 * Signals are close-based observations of a notional state machine (flat -> long/short -> flat):
 * `breakout-up`/`breakout-down` when flat and close leaves the entry channel; `exit-long`
 * when long and close < exitLower; `exit-short` when short and close > exitUpper. One signal per
 * state change, so a ramp yields a single breakout. Not trading advice.
 */
export function turtle(candles: readonly Candle[], { system = 1 }: { system?: 1 | 2 } = {}): Turtle {
  const entryN = system === 2 ? 55 : 20
  const exitN = system === 2 ? 20 : 10
  const entry = donchian(candles, entryN)
  const exit = donchian(candles, exitN)
  const signals: TurtleSignal[] = []
  let state: 0 | 1 | -1 = 0
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i].c
    if (!fin(c)) continue
    const eu = entry.upper[i]
    const el = entry.lower[i]
    const xu = exit.upper[i]
    const xl = exit.lower[i]
    if (state === 1 && xl !== null && c < xl) { signals.push({ i, kind: 'exit-long' }); state = 0 }
    else if (state === -1 && xu !== null && c > xu) { signals.push({ i, kind: 'exit-short' }); state = 0 }
    if (state === 0) {
      if (eu !== null && c > eu) { signals.push({ i, kind: 'breakout-up' }); state = 1 }
      else if (el !== null && c < el) { signals.push({ i, kind: 'breakout-down' }); state = -1 }
    }
  }
  return { entryUpper: entry.upper, entryLower: entry.lower, exitUpper: exit.upper, exitLower: exit.lower, n: atr(candles, 20), signals }
}

/** Price levels from `low` to `high` inclusive (`levels` points, >= 2). Arithmetic = equal steps; geometric = equal ratios (needs low > 0). Invalid input -> []. */
export function gridLevels({ low, high, levels, spacing = 'arithmetic' }: { low: number; high: number; levels: number; spacing?: 'arithmetic' | 'geometric' }): number[] {
  if (!fin(low) || !fin(high) || !(high > low) || !Number.isInteger(levels) || levels < 2 || levels > 1000) return []
  if (spacing === 'geometric') {
    if (!(low > 0)) return []
    const ratio = (high / low) ** (1 / (levels - 1))
    return Array.from({ length: levels }, (_, i) => (i === 0 ? low : i === levels - 1 ? high : low * ratio ** i))
  }
  const step = (high - low) / (levels - 1)
  return Array.from({ length: levels }, (_, i) => (i === 0 ? low : i === levels - 1 ? high : low + i * step))
}

// ---- computeIndicators: one call, many indicators (used by the hl_indicators MCP tool) ----

export type IndicatorSpec =
  | { kind: 'sma' | 'ema' | 'rma'; n: number }
  | { kind: 'atr'; n?: number }
  | { kind: 'vwap' }
  | { kind: 'bollinger'; n?: number; k?: number }
  | { kind: 'rsi'; n?: number }
  | { kind: 'macd'; fast?: number; slow?: number; signal?: number }
  | { kind: 'donchian'; n: number }
  | { kind: 'turtle'; system?: 1 | 2 }

export type IndicatorOutput =
  | { kind: 'sma' | 'ema' | 'rma' | 'atr' | 'vwap' | 'rsi'; values: Series }
  | ({ kind: 'bollinger' } & Bollinger)
  | ({ kind: 'macd' } & Macd)
  | ({ kind: 'donchian' } & Donchian)
  | ({ kind: 'turtle' } & Turtle)

/** `id` is a stable label such as `sma20`, `bollinger20x2`, `macd12-26-9`, `turtle1`; `spec` echoes the spec with defaults applied. */
export type ComputedIndicator = { id: string; spec: IndicatorSpec; output: IndicatorOutput } | { id: string; spec: unknown; error: string }

export function computeIndicators(candles: readonly Candle[], specs: readonly IndicatorSpec[]): ComputedIndicator[] {
  const closes = candles.map(x => x.c)
  return specs.map((raw): ComputedIndicator => {
    const kind = (raw as { kind?: unknown } | null)?.kind
    switch (kind) {
      case 'sma':
      case 'ema':
      case 'rma': {
        const n = (raw as { n: number }).n
        if (!isPeriod(n)) return { id: String(kind), spec: raw, error: 'n must be a positive integer' }
        const values = kind === 'sma' ? sma(closes, n) : kind === 'ema' ? ema(closes, n) : rma(closes, n)
        return { id: `${kind}${n}`, spec: { kind, n }, output: { kind, values } }
      }
      case 'atr': {
        const n = (raw as { n?: number }).n ?? 14
        if (!isPeriod(n)) return { id: 'atr', spec: raw, error: 'n must be a positive integer' }
        return { id: `atr${n}`, spec: { kind, n }, output: { kind, values: atr(candles, n) } }
      }
      case 'vwap':
        return { id: 'vwap', spec: { kind }, output: { kind, values: vwap(candles) } }
      case 'rsi': {
        const n = (raw as { n?: number }).n ?? 14
        if (!isPeriod(n)) return { id: 'rsi', spec: raw, error: 'n must be a positive integer' }
        return { id: `rsi${n}`, spec: { kind, n }, output: { kind, values: rsi(closes, n) } }
      }
      case 'bollinger': {
        const { n = 20, k = 2 } = raw as { n?: number; k?: number }
        if (!isPeriod(n) || !fin(k)) return { id: 'bollinger', spec: raw, error: 'n must be a positive integer and k a finite number' }
        return { id: `bollinger${n}x${k}`, spec: { kind, n, k }, output: { kind, ...bollinger(candles, { n, k }) } }
      }
      case 'macd': {
        const { fast = 12, slow = 26, signal = 9 } = raw as { fast?: number; slow?: number; signal?: number }
        if (!isPeriod(fast) || !isPeriod(slow) || !isPeriod(signal) || fast >= slow) return { id: 'macd', spec: raw, error: 'fast, slow, signal must be positive integers with fast < slow' }
        return { id: `macd${fast}-${slow}-${signal}`, spec: { kind, fast, slow, signal }, output: { kind, ...macd(candles, { fast, slow, signal }) } }
      }
      case 'donchian': {
        const n = (raw as { n: number }).n
        if (!isPeriod(n)) return { id: 'donchian', spec: raw, error: 'n must be a positive integer' }
        return { id: `donchian${n}`, spec: { kind, n }, output: { kind, ...donchian(candles, n) } }
      }
      case 'turtle': {
        const system = (raw as { system?: number }).system ?? 1
        if (system !== 1 && system !== 2) return { id: 'turtle', spec: raw, error: 'system must be 1 or 2' }
        return { id: `turtle${system}`, spec: { kind, system }, output: { kind, ...turtle(candles, { system }) } }
      }
      default:
        return { id: String(kind ?? 'unknown'), spec: raw, error: 'unknown indicator kind' }
    }
  })
}
