import { describe, expect, it } from 'vitest'
import {
  atr, bollinger, computeIndicators, donchian, ema, gridLevels, macd, rma, rsi, sma, turtle, vwap,
  type Candle,
} from './indicators'

const HOUR = 3_600_000
const bar = (i: number, c: number, spread = 0, v: number | null = 1, t = i * HOUR): Candle => ({ t, o: c, h: c + spread, l: c - spread, c, v })
const series = (closes: number[], spread = 0): Candle[] => closes.map((c, i) => bar(i, c, spread))
const range = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)
const closeTo = (a: number | null, b: number, d = 9) => { expect(a).not.toBeNull(); expect(a as number).toBeCloseTo(b, d) }

describe('sma / ema / rma', () => {
  it('SMA20 of 1..20 is 10.5 and warm-up is null', () => {
    const out = sma(range(20), 20)
    expect(out).toHaveLength(20)
    expect(out.slice(0, 19).every(x => x === null)).toBe(true)
    expect(out[19]).toBe(10.5)
  })
  it('keeps alignment with the input length and rolls the window', () => {
    const out = sma(range(25), 5)
    expect(out).toHaveLength(25)
    expect(out.filter(x => x !== null)).toHaveLength(21)
    expect(out[4]).toBe(3)
    expect(out[24]).toBe(23)
  })
  it('EMA/RMA seed with the simple mean and are flat on a constant series', () => {
    const e = ema(range(10), 3)
    expect(e.slice(0, 2)).toEqual([null, null])
    expect(e[2]).toBe(2)
    closeTo(e[3], 0.5 * 4 + 0.5 * 2) // alpha = 2/(3+1)
    const r = rma(range(10), 3)
    expect(r[2]).toBe(2)
    closeTo(r[3], (1 / 3) * 4 + (2 / 3) * 2)
    expect(ema(Array(12).fill(7), 5)[11]).toBe(7)
    expect(rma(Array(12).fill(7), 5)[11]).toBe(7)
  })
  it('short input and invalid periods give all null', () => {
    expect(sma([1, 2, 3], 5)).toEqual([null, null, null])
    expect(ema([1, 2], 5)).toEqual([null, null])
    expect(sma([1, 2, 3], 0)).toEqual([null, null, null])
    expect(sma([1, 2, 3], 1.5)).toEqual([null, null, null])
    expect(sma([], 3)).toEqual([])
  })
})

describe('atr', () => {
  it('constant true range gives constant ATR and null warm-up', () => {
    const candles = series(Array(30).fill(100), 1) // h-l = 2, no gaps
    const a = atr(candles, 14)
    expect(a).toHaveLength(30)
    expect(a.slice(0, 13).every(x => x === null)).toBe(true)
    closeTo(a[13], 2)
    closeTo(a[29], 2)
  })
  it('uses gaps against the previous close', () => {
    const candles: Candle[] = [bar(0, 10, 0), { t: HOUR, o: 20, h: 20, l: 20, c: 20, v: 1 }]
    // TR[1] = |20-10| = 10
    const a = atr(candles, 1)
    expect(a).toEqual([0, 10])
  })
})

describe('vwap', () => {
  it('weights typical price by volume', () => {
    const candles: Candle[] = [
      { t: 0, o: 10, h: 10, l: 10, c: 10, v: 1 },
      { t: HOUR, o: 20, h: 20, l: 20, c: 20, v: 3 },
    ]
    expect(vwap(candles)).toEqual([10, 17.5])
  })
  it('resets at the UTC day boundary', () => {
    const day = 24 * HOUR
    const candles: Candle[] = [
      { t: day - HOUR, o: 10, h: 10, l: 10, c: 10, v: 1 },
      { t: day, o: 50, h: 50, l: 50, c: 50, v: 1 },
      { t: day + HOUR, o: 70, h: 70, l: 70, c: 70, v: 1 },
    ]
    expect(vwap(candles)).toEqual([10, 50, 60])
  })
  it('is null without volume', () => {
    expect(vwap([bar(0, 10, 0, null), bar(1, 11, 0, 0)])).toEqual([null, null])
  })
})

describe('bollinger', () => {
  it('1..20: mid 10.5, population sigma sqrt(33.25)', () => {
    const b = bollinger(series(range(20)), { n: 20, k: 2 })
    const sd = Math.sqrt(33.25)
    expect(b.mid[19]).toBe(10.5)
    closeTo(b.upper[19], 10.5 + 2 * sd)
    closeTo(b.lower[19], 10.5 - 2 * sd)
    closeTo(b.bandwidth[19], (4 * sd) / 10.5)
    closeTo(b.pctB[19], (20 - (10.5 - 2 * sd)) / (4 * sd))
    expect(b.mid.slice(0, 19).every(x => x === null)).toBe(true)
  })
  it('constant series has zero bandwidth and undefined %B', () => {
    const b = bollinger(series(Array(25).fill(50)))
    expect(b.mid[24]).toBe(50)
    expect(b.upper[24]).toBe(50)
    expect(b.lower[24]).toBe(50)
    expect(b.bandwidth[24]).toBe(0)
    expect(b.pctB[24]).toBeNull()
  })
  it('short input is all null in every field', () => {
    const b = bollinger(series([1, 2, 3]))
    for (const s of Object.values(b)) expect(s).toEqual([null, null, null])
  })
})

describe('rsi', () => {
  it('constant series is 50', () => {
    const r = rsi(Array(30).fill(10), 14)
    expect(r.slice(0, 14).every(x => x === null)).toBe(true)
    expect(r[14]).toBe(50)
    expect(r[29]).toBe(50)
  })
  it('strictly rising is 100', () => {
    const r = rsi(range(30), 14)
    expect(r[13]).toBeNull()
    expect(r[14]).toBe(100)
    expect(r[29]).toBe(100)
  })
  it('strictly falling is 0', () => {
    expect(rsi(range(30).reverse(), 14)[29]).toBe(0)
  })
  it('Wilder smoothing on a small hand-computed case', () => {
    // n=2, closes 1,2,1,2: changes +1,-1,+1. seed avgGain=.5 avgLoss=.5 -> RS 1 -> 50.
    // next: gain 1 -> avgGain=(0.5*1+1)/2=.75, avgLoss=.25 -> RS 3 -> 75.
    const r = rsi([1, 2, 1, 2], 2)
    expect(r[0]).toBeNull()
    expect(r[1]).toBeNull()
    closeTo(r[2], 50)
    closeTo(r[3], 75)
  })
  it('short input is all null', () => {
    expect(rsi([1, 2, 3], 14)).toEqual([null, null, null])
  })
})

describe('macd', () => {
  it('constant series is zero wherever defined', () => {
    const m = macd(series(Array(60).fill(100)))
    expect(m.line).toHaveLength(60)
    expect(m.line[24]).toBeNull()
    expect(m.line[25]).toBe(0)
    expect(m.signal[32]).toBeNull()
    expect(m.signal[33]).toBe(0) // slow-1 + signal-1 = 33
    expect(m.hist[33]).toBe(0)
    expect(m.hist[59]).toBe(0)
  })
  it('rising series has a positive line', () => {
    const m = macd(series(range(60)))
    expect(m.line[59] as number).toBeGreaterThan(0)
  })
  it('short input is all null', () => {
    const m = macd(series(range(10)))
    for (const s of Object.values(m)) expect(s.every(x => x === null)).toBe(true)
  })
})

describe('donchian', () => {
  it('uses prior bars only', () => {
    const candles = series([1, 2, 3, 4, 5], 0.5)
    const d = donchian(candles, 3)
    expect(d.upper.slice(0, 3)).toEqual([null, null, null])
    expect(d.upper[3]).toBe(3.5) // highs of bars 0..2
    expect(d.lower[3]).toBe(0.5)
    expect(d.upper[4]).toBe(4.5)
  })
  it('short input is null', () => {
    expect(donchian(series([1, 2]), 5)).toEqual({ upper: [null, null], lower: [null, null] })
  })
})

describe('turtle', () => {
  it('ramp: first breakout-up at index 20 and nothing else', () => {
    const t = turtle(series(range(40, 100), 0.25))
    expect(t.signals).toEqual([{ i: 20, kind: 'breakout-up' }])
    expect(t.entryUpper[19]).toBeNull()
    expect(t.entryUpper[20]).toBe(119.25)
    expect(t.exitLower[10]).not.toBeNull()
    expect(t.exitLower[9]).toBeNull()
    expect(t.n).toHaveLength(40)
    expect(t.n[18]).toBeNull()
    expect(t.n[19]).not.toBeNull()
  })
  it('falling ramp breaks down; reversal exits the notional short', () => {
    const closes = [...range(25, 100).reverse(), ...range(10, 101).map(x => x + 20)]
    const t = turtle(series(closes, 0.25))
    expect(t.signals[0]).toEqual({ i: 20, kind: 'breakout-down' })
    expect(t.signals.some(s => s.kind === 'exit-short')).toBe(true)
    expect(t.signals.some(s => s.kind === 'exit-long')).toBe(false)
  })
  it('long exit after a breakout when price falls below the 10-bar low', () => {
    const closes = [...range(25, 100), ...range(15, 120).reverse()]
    const t = turtle(series(closes, 0.25))
    const kinds = t.signals.map(s => s.kind)
    expect(kinds[0]).toBe('breakout-up')
    expect(kinds).toContain('exit-long')
  })
  it('system 2 needs 55 prior bars; short input yields no signals and null channels', () => {
    const s2 = turtle(series(range(54, 1), 0.25), { system: 2 })
    expect(s2.signals).toEqual([])
    expect(s2.entryUpper.every(x => x === null)).toBe(true)
    const t = turtle(series(range(5)))
    expect(t.signals).toEqual([])
    expect(t.entryUpper.every(x => x === null)).toBe(true)
    expect(t.n.every(x => x === null)).toBe(true)
  })
  it('flat series has no signals', () => {
    expect(turtle(series(Array(60).fill(10), 0.5)).signals).toEqual([])
  })
})

describe('gridLevels', () => {
  it('arithmetic includes both endpoints with equal steps', () => {
    expect(gridLevels({ low: 100, high: 200, levels: 5 })).toEqual([100, 125, 150, 175, 200])
  })
  it('geometric has equal ratios', () => {
    const g = gridLevels({ low: 100, high: 400, levels: 3, spacing: 'geometric' })
    expect(g).toHaveLength(3)
    expect(g[0]).toBe(100)
    closeTo(g[1], 200)
    expect(g[2]).toBe(400)
  })
  it('rejects invalid input', () => {
    expect(gridLevels({ low: 10, high: 10, levels: 5 })).toEqual([])
    expect(gridLevels({ low: 10, high: 20, levels: 1 })).toEqual([])
    expect(gridLevels({ low: 0, high: 20, levels: 4, spacing: 'geometric' })).toEqual([])
    expect(gridLevels({ low: Number.NaN, high: 20, levels: 4 })).toEqual([])
  })
})

describe('computeIndicators', () => {
  const candles = series(range(60), 0.5)
  it('returns one aligned result per spec with stable ids and defaults applied', () => {
    const out = computeIndicators(candles, [
      { kind: 'sma', n: 20 }, { kind: 'ema', n: 10 }, { kind: 'rma', n: 5 }, { kind: 'atr' }, { kind: 'vwap' },
      { kind: 'bollinger' }, { kind: 'rsi' }, { kind: 'macd' }, { kind: 'donchian', n: 10 }, { kind: 'turtle' },
    ])
    expect(out.map(o => o.id)).toEqual(['sma20', 'ema10', 'rma5', 'atr14', 'vwap', 'bollinger20x2', 'rsi14', 'macd12-26-9', 'donchian10', 'turtle1'])
    for (const o of out) {
      expect('error' in o).toBe(false)
      if ('output' in o && 'values' in o.output) expect(o.output.values).toHaveLength(60)
    }
    const s = out[0]
    if ('output' in s && s.output.kind === 'sma') expect(s.output.values[19]).toBe(10.5 + 0) // closes 1..20
    const m = out[7]
    if ('output' in m && m.output.kind === 'macd') expect(m.output.hist).toHaveLength(60)
  })
  it('reports invalid specs as errors instead of throwing', () => {
    const out = computeIndicators(candles, [{ kind: 'sma', n: 0 }, { kind: 'macd', fast: 26, slow: 12 }, { kind: 'nope' } as never])
    expect(out.every(o => 'error' in o)).toBe(true)
  })
  it('short input stays aligned and null', () => {
    const [r] = computeIndicators(series([1, 2, 3]), [{ kind: 'rsi' }])
    expect('output' in r && 'values' in r.output && r.output.values).toEqual([null, null, null])
  })
})
