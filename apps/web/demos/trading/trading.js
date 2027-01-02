import { $, $$, esc, still, rng, fit, icon, dock, tour, onTourStop } from '../shell.js'
import { MARKETS } from './markets.js'

// ---- Markets. Names are real. Prices start near late December 2026 levels and then move at random.
const MOODS = {
  Calm: { d: 0, v: 0.7 },
  Rally: { d: 0.0016, v: 1 },
  Slide: { d: -0.0016, v: 1 },
  Storm: { d: 0, v: 2.6 },
}
const CLASS_VOL = {
    Crypto: 0.0038,
    Stocks: 0.0019,
    ETFs: 0.0011,
    Indices: 0.0008,
    Futures: 0.0017,
    Currencies: 0.00035,
  },
  OWN_VOL = {
    NVDA: 0.0024,
    TSLA: 0.003,
    PLTR: 0.003,
    SNDK: 0.0034,
    IONQ: 0.0042,
    CRWV: 0.004,
    MSTR: 0.0042,
    SPCX: 0.0028,
    ANT: 0.0028,
    'BRK.B': 0.0011,
    KO: 0.001,
    TQQQ: 0.0032,
    IBIT: 0.003,
    VIX: 0.0055,
    NG: 0.0034,
    BTC: 0.0026,
    LEO: 0.0016,
  },
  STABLE = new Set(['USDT', 'USDC', 'USDe', 'DAI'])
const decimals = (id, cls, p) => {
  if (STABLE.has(id) || id === 'HG') return 4
  if (cls === 'Currencies') return p > 100 ? 2 : 4
  if (id === 'NG') return 3
  if (p < 0.2) return 5
  return p < 5 && cls === 'Crypto' ? 4 : 2
}
const M = Object.entries(MARKETS).flatMap(([cls, l], k) =>
  l.map(([id, name, p], i) => ({
    id,
    name,
    cls,
    p,
    p0: p,
    flat: STABLE.has(id),
    vol: STABLE.has(id) ? 0.00006 : OWN_VOL[id] || CLASS_VOL[cls],
    dp: decimals(id, cls, p),
    r: rng(40 + i * 9 + k * 131),
    f: rng(700 + k),
    g: rng(77),
    b: id === 'VIX' ? -1 : 1,
    bars: [],
    n: 0,
  })),
)
const LEAD = { Crypto: ['BTC', 'ETH', 'SOL', 'XRP'], Currencies: ['EURUSD', 'GBPUSD', 'USDJPY', 'EURUSD'] },
  by = (id) => M.find((m) => m.id === id),
  leads = (k) => (LEAD[k] ? LEAD[k].map(by) : M.filter((m) => m.cls === k).slice(0, 4))
const gauss = (r) => r() + r() + r() + r() - 2
let mood = 'Calm'
// Each move mixes one part shared by everything, one shared by the asset type and one of its own, so related markets move together.
const step = (m) => {
  const k = MOODS[mood],
    w = (gauss(m.g) * 0.38 + gauss(m.f) * 0.5) * m.b + gauss(m.r) * 0.78
  m.p *= 1 + (m.flat ? (1 - m.p) * 0.06 : k.d * m.b * m.vol * 55) + w * m.vol * k.v * 0.42
}
const open = (m) => {
  m.bars.push({ n: m.n++, o: m.p, h: m.p, l: m.p, c: m.p, v: 0 })
  if (m.bars.length > 400) m.bars.shift()
}
const tickM = (m) => {
  step(m)
  const b = m.bars.at(-1)
  b.c = m.p
  b.h = Math.max(b.h, m.p)
  b.l = Math.min(b.l, m.p)
  b.v += m.r()
}
{
  // History with a different temperament per market.
  const plan = [
    [
      ['Calm', 50],
      ['Rally', 45],
      ['Calm', 25],
      ['Slide', 18],
      ['Rally', 32],
    ],
    [
      ['Slide', 60],
      ['Calm', 50],
      ['Slide', 40],
      ['Calm', 20],
    ],
    [
      ['Rally', 40],
      ['Calm', 70],
      ['Storm', 12],
      ['Calm', 48],
    ],
    [
      ['Calm', 60],
      ['Storm', 50],
      ['Calm', 60],
    ],
  ]
  M.forEach((m, i) => {
    for (const [k, n] of plan[(i + (i >> 2)) % 4]) {
      mood = k
      for (let j = 0; j < n; j++) {
        open(m)
        for (let q = 0; q < 12; q++) tickM(m)
      }
    }
    const z = m.flat ? 1 : m.p0 / m.p
    for (const b of m.bars) for (const k of ['o', 'h', 'l', 'c']) b[k] *= z
    m.p *= z
  })
  mood = 'Calm'
}
const px = (m, v) => v.toLocaleString('en-US', { minimumFractionDigits: m.dp, maximumFractionDigits: m.dp }),
  usd = (v) =>
    (v < 0 ? '−$' : '$') +
    Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  sg = (v, f) => `<span class="${v >= 0 ? 'up' : 'dn'}">${v >= 0 ? '▲' : '▼'} ${f}</span>`,
  pct = (v, d = 2) => (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(d) + '%'
const ema = (a, n) => {
    let e = a[0]
    const k = 2 / (n + 1)
    return a.map((v) => (e = v * k + e * (1 - k)))
  },
  atr = (m) => {
    const b = m.bars.slice(-21)
    let s = 0
    for (let i = 1; i < b.length; i++)
      s += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c))
    return s / (b.length - 1)
  }
const day = (m) => m.p / m.bars.at(-49).c - 1
// ---- Signals, worked out from closed bars only
const SIG = {
    cross: { t: 'Average cross', k: 'X' },
    breakout: { t: '20-bar break', k: 'B' },
    wide: { t: 'Wide bar', k: 'W' },
  },
  show = { cross: true, breakout: true, wide: true }
function signals(m) {
  const key = m.bars.at(-1).n
  if (m.sk === key) return m.sg
  const b = m.bars.slice(0, -1),
    c = b.map((x) => x.c),
    a = ema(c, 9),
    z = ema(c, 21),
    o = []
  let lb = -99
  for (let i = 21; i < b.length; i++) {
    const w = b.slice(i - 20, i),
      hi = Math.max(...w.map((x) => x.h)),
      lo = Math.min(...w.map((x) => x.l)),
      rg = w.reduce((s, x) => s + x.h - x.l, 0) / 20,
      push = (k, d, why) => o.push({ k, d, n: b[i].n, p: c[i], why })
    const d = a[i] - z[i],
      e = a[i - 1] - z[i - 1]
    if (d * e < 0)
      push('cross', Math.sign(d), `9-bar average crossed ${d > 0 ? 'above' : 'below'} the 21-bar`)
    if ((c[i] > hi || c[i] < lo) && i - lb > 12) {
      lb = i
      push(
        'breakout',
        c[i] > hi ? 1 : -1,
        `Closed ${c[i] > hi ? 'above' : 'below'} ${px(m, c[i] > hi ? hi : lo)}`,
      )
    }
    if (b[i].h - b[i].l > rg * 2.1)
      push(
        'wide',
        b[i].c >= b[i].o ? 1 : -1,
        `Bar was ${((b[i].h - b[i].l) / rg).toFixed(1)} times its usual size`,
      )
  }
  m.sk = key
  return (m.sg = o)
}
// ---- Profiles: each has its own workspaces, asset type, paper account and stop habit
// ---- Paper book
let bal = 10000,
  habit = 2,
  cash = 10000,
  pos = [],
  log = []
const fillAt = (m, side) => m.p * (1 + side * 0.0005),
  pnl = (p) => (p.m.p - p.entry) * p.side * p.size,
  equity = () => cash + pos.reduce((a, p) => a + pnl(p), 0)
const close = (p, why) => {
  const x = fillAt(p.m, -p.side),
    g = (x - p.entry) * p.side * p.size
  cash += g
  pos = pos.filter((q) => q !== p)
  log.unshift({ m: p.m, why, g })
  log = log.slice(0, 3)
}
// ---- Link groups: panes with the same dot share a market and a draft trade.
const LINKS = { a: '#FF8C42', b: '#7FB0FF', c: '#3DD68C', d: '#E58BD0' },
  LM = Object.fromEntries('abcd'.split('').map((g, i) => [g, leads('Crypto')[i]])),
  TK = {}
const setStop = (g) => {
  const t = TK[g],
    m = LM[g]
  t.stop = +(m.p - t.side * habit * atr(m)).toFixed(m.dp)
  t.size ||= String(+((bal * 0.2) / m.p).toPrecision(2))
}
for (const g in LINKS) {
  TK[g] = { side: 1, size: '', stop: 0, plan: null, used: false }
  setStop(g)
}
const setMarket = (g, m) => {
  LM[g] = m
  Object.assign(TK[g], { size: '', plan: null, used: false })
  setStop(g)
  for (const w of shown()) if (w.link === g) build(w.id)
  paint()
}
const problem = (t, m) => {
  const z = +t.size
  if (!(z > 0)) return 'Enter a size above zero.'
  if (z * m.p > bal * 2) return 'That is more than twice the paper account. Use a smaller size.'
  if (!(t.stop > 0)) return 'Every trade needs a stop.'
  if ((m.p - t.stop) * t.side <= 0)
    return `For a ${t.side > 0 ? 'buy' : 'sell'}, the stop goes ${t.side > 0 ? 'below' : 'above'} the price.`
  return ''
}
// ---- Chart
let focus = null,
  cls = 'Crypto'
const finds = {}
const C = { up: '#3DD68C', dn: '#FF6B3D', dim: '#ABA49C', line: '#2A2725', e1: '#FFC58F', e2: '#7FB0FF' },
  Y = {}
const nice = (lo, hi, n) => {
  const r = (hi - lo) / n,
    p = 10 ** Math.floor(Math.log10(r)),
    s = [1, 2, 5, 10].find((k) => k * p >= r) * p,
    a = []
  for (let v = Math.ceil(lo / s) * s; v < hi; v += s) a.push(v)
  return a
}
const drafting = (g) =>
  shown().some((w) => w.type === 'ticket' && w.link === g) &&
  (TK[g].plan || TK[g].used || !pos.some((p) => p.m === LM[g]))
function chart(w, el) {
  const mk = LM[w.link],
    t = TK[w.link],
    [c, W, H] = fit($('canvas', el))
  if (W < 40 || H < 40) return
  c.clearRect(0, 0, W, H)
  const ax = Math.max(62, px(mk, Math.max(mk.p, mk.bars.at(-20).h)).length * 7.3 + 15),
    cw = W - ax,
    n = Math.max(8, Math.min(mk.bars.length, Math.floor(cw / 9))),
    b = mk.bars.slice(-n),
    cl = mk.bars.map((x) => x.c),
    a = ema(cl, 9).slice(-n),
    z = ema(cl, 21).slice(-n),
    mine = pos.filter((p) => p.m === mk),
    lines = []
  if (drafting(w.link))
    lines.push([t.plan ? t.plan.stop : t.stop, mine.length ? 'New stop' : 'Stop', C.dn, 1])
  mine.forEach((p) => lines.push([p.entry, p.side > 0 ? 'Long' : 'Short', C.e2], [p.stop, 'Stop', C.dn]))
  let lo = Math.min(...b.map((x) => x.l)),
    hi = Math.max(...b.map((x) => x.h))
  const R = hi - lo
  for (const l of lines)
    if (l[0] > lo - R * 0.5 && l[0] < hi + R * 0.5) {
      lo = Math.min(lo, l[0])
      hi = Math.max(hi, l[0])
    }
  const pad = (hi - lo) * 0.07
  lo -= pad
  hi += pad
  const vh = H * 0.13,
    ph = H - vh - 8,
    y = (v) => 6 + ((hi - v) / (hi - lo)) * ph,
    x = (i) => ((i + 0.5) * cw) / n
  Y[w.id] = { inv: (py) => hi - ((py - 6) / ph) * (hi - lo), y }
  c.font = '12px "IBM Plex Mono",monospace'
  c.textBaseline = 'middle'
  for (const v of nice(lo, hi, Math.max(2, H / 60))) {
    c.fillStyle = C.line
    c.fillRect(0, y(v), cw, 1)
    c.fillStyle = C.dim
    c.fillText(px(mk, v), cw + 8, y(v))
  }
  const mv = Math.max(...b.map((x) => x.v)),
    bw = Math.max(2, (cw / n) * 0.64)
  b.forEach((k, i) => {
    c.fillStyle = k.c >= k.o ? C.up : C.dn
    c.globalAlpha = 0.22
    c.fillRect(x(i) - bw / 2, H - (k.v / mv) * vh, bw, (k.v / mv) * vh)
    c.globalAlpha = 1
    c.fillRect(x(i) - 0.5, y(k.h), 1, y(k.l) - y(k.h))
    const q = y(Math.max(k.o, k.c))
    c.fillRect(x(i) - bw / 2, q, bw, Math.max(1, y(Math.min(k.o, k.c)) - q))
  })
  for (const [s, col] of [
    [a, C.e1],
    [z, C.e2],
  ]) {
    c.strokeStyle = col
    c.lineWidth = 1.5
    c.beginPath()
    s.forEach((v, i) => c.lineTo(x(i), y(v)))
    c.stroke()
  }
  if (w.sig !== false) {
    const at = {}
    for (const g of signals(mk)) {
      const i = g.n - b[0].n
      if (i < 0 || i >= n || !show[g.k]) continue
      const up = g.d > 0,
        key = i + '|' + up,
        off = (at[key] = (at[key] || 0) + 1) * 19 - 5,
        q = up ? y(b[i].l) + off : y(b[i].h) - off,
        on = focus && focus.m === mk && focus.n === g.n
      if (q < 9 || q > H - 9) continue
      c.fillStyle = up ? C.up : C.dn
      c.beginPath()
      c.roundRect(x(i) - 8, q - 8, 16, 16, 4)
      c.fill()
      if (on) {
        c.strokeStyle = '#fff'
        c.lineWidth = 2
        c.stroke()
      }
      c.fillStyle = '#141312'
      c.font = '600 11px Inter,sans-serif'
      c.textAlign = 'center'
      c.fillText(SIG[g.k].k, x(i), q + 0.5)
      c.textAlign = 'left'
      c.font = '12px "IBM Plex Mono",monospace'
    }
  }
  const tag = (v, s, col, dash) => {
    const q = y(v)
    if (q < 0 || q > ph + 10) return
    c.strokeStyle = col
    c.lineWidth = 1
    c.setLineDash(dash ? [5, 4] : [])
    c.beginPath()
    c.moveTo(0, q)
    c.lineTo(cw, q)
    c.stroke()
    c.setLineDash([])
    c.fillStyle = col
    c.beginPath()
    c.roundRect(cw + 2, q - 10, ax - 4, 20, 4)
    c.fill()
    c.fillStyle = '#141312'
    c.fillText(px(mk, v), cw + 8, q + 1)
    if (s) {
      const tw = c.measureText(s).width
      c.fillStyle = col
      c.beginPath()
      c.roundRect(8, q - 10, tw + 14, 20, 4)
      c.fill()
      c.fillStyle = '#141312'
      c.fillText(s, 15, q + 1)
    }
  }
  for (const l of lines) l[0] > 0 && tag(...l)
  tag(mk.p, '', mk.bars.at(-1).c >= mk.bars.at(-1).o ? C.up : C.dn, 1)
  let k = b.at(-1)
  if (w.hover && w.hover.x < cw) {
    const i = Math.min(n - 1, Math.floor((w.hover.x / cw) * n))
    k = b[i]
    c.strokeStyle = '#ffffff40'
    c.beginPath()
    c.moveTo(x(i), 0)
    c.lineTo(x(i), H)
    c.stroke()
  }
  $('strong', el).textContent = px(mk, mk.p)
  $('.d', el).innerHTML = sg(day(mk), pct(day(mk)))
  const hs = w.hover && w.sig !== false && signals(mk).filter((g) => g.n === k.n && show[g.k])
  $('.oh', el).textContent = hs?.length
    ? hs.map((g) => g.why).join('. ')
    : `O ${px(mk, k.o)}  H ${px(mk, k.h)}  L ${px(mk, k.l)}  C ${px(mk, k.c)}`
}
function spark(cv, m) {
  const [c, W, H] = fit(cv)
  if (!W) return
  const a = m.bars.slice(-48).map((b) => b.c),
    lo = Math.min(...a),
    hi = Math.max(...a)
  c.clearRect(0, 0, W, H)
  c.strokeStyle = day(m) >= 0 ? C.up : C.dn
  c.lineWidth = 1.5
  c.beginPath()
  a.forEach((v, i) => c.lineTo((i / 47) * W, 2 + ((hi - v) / (hi - lo)) * (H - 4)))
  c.stroke()
}
// ---- Research. Every number and verdict is computed from the frozen snapshot.
const QS = ['Is this trend real?', 'What would prove me wrong?', 'Is it too wild to trade?']
let run = null,
  question = QS[0],
  reports = [],
  reading = null
const clock = (ago = 0) =>
  new Date(Date.now() - ago * 6e4).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const file = (m, q, s, at) => {
  reports.unshift({
    id: 'r' + nid(),
    m,
    q,
    s,
    at,
    bars: m.bars
      .slice(0, -1)
      .slice(-60)
      .map((b) => ({ ...b })),
    sig: signals(m).slice(-3).reverse(),
  })
  reports = reports.slice(0, 6)
  reading = reports[0].id
}
const words = (r) =>
  [
    `${r.m.name} report, ${r.at}`,
    r.q,
    '',
    r.s.v,
    '',
    ...r.s.claims.map((c) => `${c[1] ? 'Holds' : 'Does not hold'}: ${c[0]}. ${c[2]}.`),
    '',
    `Price ${px(r.m, r.s.p)}, 20-bar high ${px(r.m, r.s.hi)}, 20-bar low ${px(r.m, r.s.lo)}`,
    '',
    'Simulated prices. Not advice.',
  ].join('\n')
function snap(cv, r) {
  const [c, W, H] = fit(cv)
  if (W < 30) return
  c.clearRect(0, 0, W, H)
  const b = r.bars,
    lo = Math.min(r.s.lo, ...b.map((x) => x.l)),
    hi = Math.max(r.s.hi, ...b.map((x) => x.h)),
    y = (v) => 6 + ((hi - v) / (hi - lo)) * (H - 12),
    cw = W / b.length
  c.setLineDash([4, 4])
  c.strokeStyle = '#7d766e'
  for (const v of [r.s.hi, r.s.lo]) {
    c.beginPath()
    c.moveTo(0, y(v))
    c.lineTo(W, y(v))
    c.stroke()
  }
  c.setLineDash([])
  b.forEach((k, i) => {
    c.fillStyle = k.c >= k.o ? C.up : C.dn
    c.fillRect((i + 0.5) * cw - 0.5, y(k.h), 1, y(k.l) - y(k.h))
    const t = y(Math.max(k.o, k.c))
    c.fillRect(i * cw + cw * 0.2, t, cw * 0.6, Math.max(1, y(Math.min(k.o, k.c)) - t))
  })
}
function study(m, q) {
  const b = m.bars.slice(0, -1).slice(-120),
    c = b.map((x) => x.c),
    p = c.at(-1),
    e9 = ema(c, 9).at(-1),
    e21 = ema(c, 21).at(-1),
    r20 = p / c.at(-21) - 1,
    hi = Math.max(...b.slice(-21, -1).map((x) => x.h)),
    lo = Math.min(...b.slice(-21, -1).map((x) => x.l)),
    rg = (a) => a.reduce((s, x) => s + (x.h - x.l) / x.c, 0) / a.length,
    now = rg(b.slice(-10)),
    base = rg(b),
    up = e9 > e21,
    dir = up ? 1 : -1,
    ups = c.slice(-20).filter((v, i, a) => i && (v - a[i - 1]) * dir > 0).length,
    f = (v) => px(m, v)
  const claims = [
    [
      `The short average is ${up ? 'above' : 'below'} the long one`,
      true,
      `9-bar ${f(e9)}, 21-bar ${f(e21)}`,
      'Trend',
    ],
    [
      `The last 20 bars moved ${up ? 'up' : 'down'} with it`,
      r20 * dir > 0.002,
      `${pct(r20)} over 20 bars`,
      'Trend',
    ],
    [
      `Price broke its 20-bar ${up ? 'high' : 'low'}`,
      up ? p > hi : p < lo,
      `Closed at ${f(p)}, 20-bar ${up ? 'high' : 'low'} ${f(up ? hi : lo)}`,
      'Breakout',
    ],
    [`Most bars closed in the trend's direction`, ups >= 11, `${ups} of 19 closes`, 'Skeptic'],
    [
      `Bars are no wilder than usual`,
      now <= base * 1.15,
      `Average bar ${(now * 100).toFixed(2)}%, usual ${(base * 100).toFixed(2)}%`,
      'Risk',
    ],
  ]
  const ok = claims.slice(0, 4).filter((x) => x[1]).length,
    wild = !claims[4][1],
    d = up ? 'uptrend' : 'downtrend'
  const qi = /wrong|prove|against/i.test(q) ? 1 : /wild|risk|volat/i.test(q) ? 2 : 0
  const v =
    qi === 1
      ? `A close ${up ? 'below' : 'above'} ${f(up ? lo : hi)}, the 20-bar ${up ? 'low' : 'high'}, would break the ${d}.`
      : qi === 2
        ? wild
          ? `Wilder than usual: bars are ${(now / base).toFixed(1)}× their normal size. Trade smaller or wait.`
          : `No. Bars are ${(now / base).toFixed(1)}× their normal size.`
        : ok === 4
          ? `The ${d} holds up: all four checks agree.`
          : ok === 3
            ? `Probably. Three of four checks support the ${d}.`
            : `Not proven. Only ${ok} of four checks support${ok === 1 ? 's' : ''} the ${d}.`
  return { claims, v, p, up, lo, hi }
}

const ANTE = $('.brand svg').outerHTML
const WK = [
  [
    'Trend',
    'Reads the averages and momentum',
    ['Loading 120 bars', 'Comparing averages', 'Writing two claims'],
  ],
  [
    'Breakout',
    'Looks for new highs and lows',
    ['Finding the 20-bar range', 'Checking the last close', 'Writing one claim'],
  ],
  [
    'Risk',
    'Measures how big the bars are',
    ['Measuring each bar', 'Comparing with normal', 'Writing one claim'],
  ],
  [
    'Skeptic',
    'Tries to break the others\u2019 claims',
    ['Waiting for claims', 'Counting closes', 'Marking disputes'],
  ],
]

function startRun(m, link) {
  run = { m, link, q: question, t0: performance.now(), s: study(m, question), done: false }
  rebuild('brief', 'swarm', 'report')
}
function runTick(now) {
  if (!run || run.done) return
  const e = (now - run.t0) / 1e3
  let all = true
  WK.forEach((k, i) => {
    const s = [0, 0.4, 0.8, 2.2][i],
      d = [2.4, 2.2, 2.6, 2.2][i],
      p = Math.max(0, Math.min(1, (e - s) / d))
    if (p < 1) all = false
    for (const w of shown())
      if (w.type === 'swarm') {
        const r = $$('.wk', node(w.id))[i]
        if (!r) continue
        $('progress', r).value = p
        $('span', r).textContent = p >= 1 ? 'Done' : p ? 'Working' : 'Queued'
        $('p', r).textContent =
          p >= 1
            ? run.s.claims
                .filter((c) => c[3] === k[0])
                .map((c) => (c[1] ? 'Supported' : 'Disputed'))
                .join(', ')
            : p
              ? k[2][Math.min(2, Math.floor(p * 3))]
              : k[1]
      }
  })
  if (all) {
    run.done = true
    file(run.m, run.q, run.s, clock())
    rebuild('brief', 'swarm', 'report')
  }
}
// ---- Grid strategy
const G = { path: 'Range', levels: 10, width: 8, fee: 3, seed: 5 }
const PATHS = {
  Range: 'Swings around the start',
  Climb: 'Rises and leaves the grid',
  Fall: 'Drops through the grid',
  Spike: 'Jumps, then settles',
}
function gridSim() {
  const r = rng(G.seed),
    P = [100]
  let v = 0
  for (let i = 1; i < 400; i++) {
    const u = i / 400,
      mid =
        G.path === 'Climb'
          ? 100 + u * 14
          : G.path === 'Fall'
            ? 100 - u * 14
            : G.path === 'Spike'
              ? u > 0.45
                ? 100 + 11 * Math.exp(-(u - 0.45) * 9)
                : 100
              : 100 + Math.sin(u * 16) * 4.5
    v = v * 0.9 + gauss(r) * 0.2
    P.push(P.at(-1) + (mid - P.at(-1)) * 0.09 + v)
  }
  const lo = 100 * (1 - G.width / 100),
    hi = 100 * (1 + G.width / 100),
    L = Array.from({ length: G.levels + 1 }, (_, i) => lo + ((hi - lo) * i) / G.levels),
    cap = 10000 / G.levels,
    fee = G.fee / 1e4
  let cash = 10000,
    fees = 0,
    trips = 0
  const cell = L.slice(0, -1).map((b) => ({ b, q: 0 })),
    F = []
  const buy = (c, p) => {
    c.q = cap / (1 + fee) / p
    cash -= cap
    fees += cap - cap / (1 + fee)
  }
  cell.forEach((c, i) => {
    if (L[i] >= 100) buy(c, 100)
  })
  const E = [cash + cell.reduce((a, c) => a + c.q * 100, 0)]
  for (let i = 1; i < P.length; i++) {
    const a = P[i - 1],
      p = P[i]
    cell.forEach((c, k) => {
      if (c.q && p >= L[k + 1] && a < L[k + 1]) {
        const g = c.q * L[k + 1]
        cash += g * (1 - fee)
        fees += g * fee
        c.q = 0
        trips++
        F.push([i, L[k + 1], -1])
      } else if (!c.q && p <= c.b && a > c.b) {
        buy(c, c.b)
        F.push([i, c.b, 1])
      }
    })
    E.push(cash + cell.reduce((s, c) => s + c.q * p, 0))
  }
  let pk = 0,
    dd = 0
  for (const e of E) {
    pk = Math.max(pk, e)
    dd = Math.max(dd, 1 - e / pk)
  }
  return { P, L, F, E, fees, trips, dd, end: E.at(-1), hold: (10000 * P.at(-1)) / 100 }
}

let sim = gridSim(),
  rev = 1
const again = (anim = true) => {
  sim = gridSim()
  rev = anim && !still ? 0 : 1
  rebuild('gres')
}
function gridChart(el) {
  const [c, W, H] = fit($('canvas', el))
  if (W < 60 || H < 60) return
  c.clearRect(0, 0, W, H)
  const s = sim,
    n = Math.max(2, Math.floor(s.P.length * rev)),
    ax = 58,
    w = W - ax,
    top = H * 0.66,
    lo = Math.min(...s.P, s.L[0]) - 1,
    hi = Math.max(...s.P, s.L.at(-1)) + 1,
    y = (v) => 8 + ((hi - v) / (hi - lo)) * (top - 16),
    x = (i) => (i / (s.P.length - 1)) * w
  c.fillStyle = '#FF8C4214'
  c.fillRect(0, y(s.L.at(-1)), w, y(s.L[0]) - y(s.L.at(-1)))
  c.fillStyle = '#FF8C4255'
  for (const l of s.L) c.fillRect(0, y(l), w, 1)
  c.font = '12px "IBM Plex Mono",monospace'
  c.textBaseline = 'middle'
  c.fillStyle = C.dim
  for (const v of nice(lo, hi, 5)) c.fillText(v.toFixed(0), w + 10, y(v))
  c.strokeStyle = '#F1EDE8'
  c.lineWidth = 2
  c.lineJoin = 'round'
  c.beginPath()
  for (let i = 0; i < n; i++) c.lineTo(x(i), y(s.P[i]))
  c.stroke()
  for (const [i, p, d] of s.F)
    if (i < n) {
      c.fillStyle = d > 0 ? C.e2 : C.up
      c.beginPath()
      c.arc(x(i), y(p), 4, 0, 7)
      c.fill()
    }
  const h0 = s.P.map((p) => p * 100),
    all = [...s.E, ...h0],
    a = Math.min(...all),
    b = Math.max(...all),
    y2 = (v) => top + 20 + ((b - v) / (b - a || 1)) * (H - top - 30)
  c.fillStyle = C.line
  c.fillRect(0, top + 6, W, 1)
  for (const [d, col] of [
    [h0, '#8A8178'],
    [s.E, '#FF8C42'],
  ]) {
    c.strokeStyle = col
    c.beginPath()
    for (let i = 0; i < n; i++) c.lineTo(x(i), y2(d[i]))
    c.stroke()
  }
  const e1 = y2(s.E[n - 1])
  let e2 = y2(h0[n - 1])
  if (Math.abs(e1 - e2) < 15) e2 = e1 + (e2 >= e1 ? 15 : -15)
  c.fillStyle = '#FF8C42'
  c.fillText('Grid', x(n - 1) + 8, e1)
  c.fillStyle = C.dim
  c.fillText('Hold', x(n - 1) + 8, e2)
}
// ---- Widgets. html() builds a pane, paint() refreshes it, h is its height when stacked on a phone.
const DEF = {
  markets: {
    t: 'Markets',
    s: 'Search and watch, by asset type',
    h: 430,
    ic: 'M4 7h16M4 12h16M4 17h10',
    sym: 0,
    raw: 1,
    html: (w) =>
      `<div class="mtop"><input class="find" type="search" placeholder="Search ${M.length} markets" aria-label="Search markets" value="${esc(finds[w.id] || '')}"><div class="cls" role="group" aria-label="Asset type">${Object.keys(
        MARKETS,
      )
        .map((k) => `<button data-cls="${k}" aria-pressed="${k === cls && !finds[w.id]}">${k}</button>`)
        .join('')}</div></div><div class="ml"></div>`,
    paint: (w, el) => {
      const q = (finds[w.id] || '').trim().toLowerCase(),
        a = q
          ? M.filter((m) => (m.id + ' ' + m.name + ' ' + m.cls).toLowerCase().includes(q)).sort(
              (a, b) => b.id.toLowerCase().startsWith(q) - a.id.toLowerCase().startsWith(q),
            )
          : M.filter((m) => m.cls === cls),
        box = $('.ml', el),
        key = a.map((m) => m.id).join()
      if (box.dataset.key !== key) {
        box.dataset.key = key
        box.scrollTop = 0
        box.innerHTML =
          a
            .map(
              (m) =>
                `<button class="mkt" data-m="${m.id}"><b>${m.id}</b><span class="num p"></span><small>${esc(m.name)}</small><span class="num d"></span><canvas aria-hidden="true"></canvas></button>`,
            )
            .join('') || '<p class="empty" style="padding:10px">No market matches that.</p>'
      }
      a.forEach((m, i) => {
        const b = box.children[i]
        b.setAttribute('aria-pressed', m === LM[w.link])
        if (b.offsetTop + b.offsetHeight < box.scrollTop || b.offsetTop > box.scrollTop + box.clientHeight)
          return
        $('.p', b).textContent = px(m, m.p)
        $('.d', b).innerHTML = sg(day(m), pct(day(m)))
        spark($('canvas', b), m)
      })
    },
  },
  signals: {
    t: 'Signals',
    s: 'What just fired, and since then',
    h: 360,
    ic: 'M4 13h4l3-8 4 14 2-6h3',
    sym: 0,
    html: () =>
      `<div class="chips">${Object.entries(SIG)
        .map(
          ([k, v]) =>
            `<button data-sig="${k}" aria-pressed="${show[k]}"><b class="sk">${v.k}</b> ${v.t}</button>`,
        )
        .join('')}</div><div class="sl"></div>`,
    paint: (w, el) => {
      const a = M.filter((m) => m.cls === cls && !m.flat)
          .flatMap((m) =>
            signals(m)
              .filter((g) => show[g.k])
              .map((g) => ({ ...g, m, ago: m.bars.at(-1).n - g.n })),
          )
          .sort((a, b) => a.ago - b.ago)
          .slice(0, 12),
        box = $('.sl', el),
        key = a.map((g) => g.m.id + g.k + g.n).join() + (focus ? focus.m.id + focus.n : '')
      if (box.dataset.key !== key) {
        box.dataset.key = key
        box.innerHTML =
          a
            .map(
              (g) =>
                `<button class="sgn" data-go="${g.m.id}|${g.n}" aria-pressed="${!!focus && focus.m === g.m && focus.n === g.n}"><b class="sk ${g.d > 0 ? 'u' : 'd'}">${SIG[g.k].k}</b><b>${g.m.id}</b><span class="num r"></span><span>${g.why}</span><span class="num ag"></span></button>`,
            )
            .join('') || '<p class="empty">Nothing has fired yet.</p>'
      }
      a.forEach((g, i) => {
        const r = $$('.sgn', box)[i],
          v = g.m.p / g.p - 1
        $('.r', r).innerHTML = sg(v, pct(v))
        $('.ag', r).textContent = g.ago + (g.ago === 1 ? ' bar ago' : ' bars ago')
      })
    },
  },
  chart: {
    t: 'Chart',
    s: 'Candles, averages and your levels',
    h: 340,
    ic: 'M7 4v3M7 15v4M5 7h4v8H5zM16 5v4M16 16v3M14 9h4v7h-4z',
    sym: 1,
    raw: 1,
    html: () =>
      '<div class="quote"><strong class="num"></strong><span class="num d"></span><span class="sim">Simulated</span><span class="num oh"></span></div><canvas class="chart" role="img" aria-label="Candlestick chart"></canvas>',
    paint: chart,
  },
  ticket: {
    t: 'Paper trade',
    s: 'Plan a trade with a required stop',
    h: 390,
    ic: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
    sym: 1,
    html: (w) => {
      const t = TK[w.link],
        m = LM[w.link]
      if (t.plan) {
        const p = t.plan,
          risk = Math.abs(p.ref - p.stop) * p.size
        return `<div class="plan"><b>${p.side > 0 ? 'Buy' : 'Sell'} ${p.size} ${p.m.id}</b><dl><dt>Value</dt><dd>${usd(p.size * p.ref)}</dd><dt>Stop</dt><dd>${px(p.m, p.stop)}</dd><dt>Loss at the stop</dt><dd class="dn">${usd(-risk)}</dd><dt>Share of account</dt><dd>${((risk / equity()) * 100).toFixed(2)}%</dd></dl><button class="btn pri" data-do="ok">Approve paper trade</button><button class="btn" data-do="no">Discard</button></div><p class="empty">Nothing fills until you approve it.</p>`
      }
      return `<div class="side" role="group" aria-label="Side"><button data-side="1" aria-pressed="${t.side > 0}">Buy</button><button data-side="-1" aria-pressed="${t.side < 0}">Sell</button></div><div class="two"><div><label for="z${w.id}">Size</label><input id="z${w.id}" data-f="size" inputmode="decimal" value="${esc(t.size)}"></div><div><label for="s${w.id}">Stop, required</label><input id="s${w.id}" data-f="stop" inputmode="decimal" value="${t.stop || ''}"></div></div><div class="chips">${[1, 2, 3].map((n) => `<button data-n="${n}">${n}× range</button>`).join('')}</div><dl class="calc"></dl><button class="btn pri" data-do="make">Review trade</button><p class="dn err" role="status"></p><p class="empty">You can also drag the stop line on a linked chart.</p>`
    },
    paint: (w, el) => {
      const e = $('.calc', el),
        t = TK[w.link],
        m = LM[w.link]
      if (!e) return
      const z = +t.size || 0,
        r = (m.p - t.stop) * t.side * z
      e.innerHTML = `<dt>Value</dt><dd>${usd(z * m.p)}</dd><dt>Loss at the stop</dt><dd class="dn">${r > 0 ? usd(-r) : '–'}</dd>`
      const i = $('[data-f=stop]', el)
      if (document.activeElement !== i && +i.value !== t.stop) i.value = t.stop || ''
    },
  },
  book: {
    t: 'Paper book',
    s: 'Account and open positions',
    h: 220,
    ic: 'M4 5h16v14H4zM4 10h16M10 10v9',
    sym: 0,
    html: () => '<div class="eq num"></div><div class="scroll"></div>',
    paint: (w, el) => {
      const e = equity(),
        box = $('.scroll', el),
        sig = pos.map((p) => p.id).join() || '-'
      $('.eq', el).innerHTML =
        `<div>${usd(e)}<small>Account</small></div><div class="${e >= bal ? 'up' : 'dn'}">${usd(e - bal)}<small>Since start</small></div><div>${usd(pos.reduce((a, p) => a + Math.max(0, (p.entry - p.stop) * p.side * p.size), 0))}<small>At risk</small></div>${log[0] ? `<div>${usd(log[0].g)}<small>${log[0].m.id}, ${log[0].why}</small></div>` : ''}`
      if (box.dataset.sig !== sig) {
        box.dataset.sig = sig
        box.innerHTML = pos.length
          ? `<table><thead><tr><th>Position</th><th>Entry</th><th>Now</th><th>Stop</th><th>Gain</th><th></th></tr></thead><tbody>${pos.map((p) => `<tr><td>${p.side > 0 ? 'Long' : 'Short'} ${p.size} ${p.m.id}</td><td>${px(p.m, p.entry)}</td><td></td><td>${px(p.m, p.stop)}</td><td></td><td><button class="btn" data-x="${p.id}">Close</button></td></tr>`).join('')}</tbody></table>`
          : '<p class="empty">No open positions yet.</p>'
      }
      pos.forEach((p, i) => {
        const r = $$('tbody tr', box)[i].cells
        r[2].textContent = px(p.m, p.m.p)
        r[4].textContent = usd(pnl(p))
        r[4].className = pnl(p) >= 0 ? 'up' : 'dn'
      })
    },
  },
  depth: {
    t: 'Order book',
    s: 'Resting buys and sells',
    h: 360,
    ic: 'M4 6h7M4 10h11M4 14h9M4 18h14',
    sym: 1,
    html: () => '<div class="lad"></div>',
    paint: (w, el) => {
      const m = LM[w.link],
        n = Math.max(3, Math.floor((el.clientHeight - 90) / 50)),
        r = rng(Math.floor(m.p * 999)),
        st = m.p * 0.0006,
        row = (k, s) => {
          const q = ((r() * 0.8 + 0.2) * k * 900) / m.p
          return `<div style="--p:${Math.min(100, (q * m.p) / (n * 9))}%;--b:${s > 0 ? '#1C5B4099' : '#78301A99'}"><span class="${s > 0 ? 'up' : 'dn'}">${px(m, m.p - s * st * k)}</span><span>${q.toFixed(m.p > 50 ? 2 : 0)}</span></div>`
        }
      $('.lad', el).innerHTML =
        Array.from({ length: n }, (_, i) => row(n - i, -1)).join('') +
        `<div class="mid num"><span>${px(m, m.p)}</span><span></span></div>` +
        Array.from({ length: n }, (_, i) => row(i + 1, 1)).join('')
    },
  },
  tape: {
    t: 'Trades',
    s: 'Each trade as it prints',
    h: 300,
    ic: 'M5 4v16M5 8h9M5 13h13M5 18h6',
    sym: 1,
    html: () => '<div class="lad"></div>',
    paint: (w, el) => {
      const m = LM[w.link]
      $('.lad', el).innerHTML = (m.tape || [])
        .slice(0, Math.ceil(el.clientHeight / 24))
        .map(
          (t) =>
            `<div><span class="${t.s > 0 ? 'up' : 'dn'}">${t.s > 0 ? '▲' : '▼'} ${px(m, t.p)}</span><span>${t.q}</span></div>`,
        )
        .join('')
    },
  },
  stats: {
    t: 'Stats',
    s: 'Range, trend and wildness',
    h: 210,
    ic: 'M5 19V9M12 19V5M19 19v-7',
    sym: 1,
    html: () => '<div class="stat num"></div>',
    paint: (w, el) => {
      const m = LM[w.link],
        b = m.bars.slice(-48),
        c = m.bars.map((x) => x.c),
        f = (v) => px(m, v)
      $('.stat', el).innerHTML = [
        ['Change', `<span class="${day(m) >= 0 ? 'up' : 'dn'}">${pct(day(m))}</span>`],
        ['High', f(Math.max(...b.map((x) => x.h)))],
        ['Low', f(Math.min(...b.map((x) => x.l)))],
        ['Average bar', ((atr(m) / m.p) * 100).toFixed(2) + '%'],
        ['9-bar average', f(ema(c, 9).at(-1))],
        ['21-bar average', f(ema(c, 21).at(-1))],
      ]
        .map(([k, v]) => `<div><small>${k}</small>${v}</div>`)
        .join('')
    },
  },
  brief: {
    t: 'Question',
    s: 'Ask a swarm of Ante workers',
    h: 330,
    ic: 'M5 5h14v10h-8l-4 4v-4H5z',
    sym: 1,
    html: () =>
      `<textarea class="q" rows="2" maxlength="140" aria-label="Question">${esc(question)}</textarea><div class="chips">${QS.map((q, i) => `<button data-q="${i}">${q}</button>`).join('')}</div><button class="btn pri" data-do="run" ${run && !run.done ? 'disabled' : ''}>Send the swarm</button><p class="empty">Every worker is an Ante of its own. They're scripted in this demo, and their numbers come from a frozen snapshot of this chart.</p>`,
  },
  swarm: {
    t: 'Swarm',
    s: 'Workers and their progress',
    h: 350,
    ic: 'M12 4v4M12 8 6 14M12 8l6 6M12 8v6M4 14h4v4H4zM10 14h4v4h-4zM16 14h4v4h-4z',
    sym: 0,
    html: () =>
      run
        ? `<div class="plead">${ANTE}<b>Ante</b><span>split the question on ${run.m.id} between four workers</span></div><div>${WK.map(
            (k) =>
              `<div class="wk"><b>${ANTE}${k[0]}</b><span>${run.done ? 'Done' : ''}</span><p>${
                run.done
                  ? run.s.claims
                      .filter((c) => c[3] === k[0])
                      .map((c) => (c[1] ? 'Supported' : 'Disputed'))
                      .join(', ')
                  : k[1]
              }</p><progress max="1" value="${run.done ? 1 : 0}"></progress></div>`,
          ).join('')}</div>`
        : '<p class="empty">Ante splits your question between workers, and each worker is its own Ante. Three take one angle each, a skeptic checks them, and they file a report.</p>',
  },
  report: {
    t: 'Reports',
    s: 'What the swarm wrote up',
    h: 620,
    ic: 'M5 4h14v16H5zM8 9l2 2 4-4M8 15h8',
    sym: 0,
    html: () => {
      const r = reports.find((r) => r.id === reading) || reports[0],
        busy = run && !run.done
      if (!r) return '<p class="empty">Run the swarm to get a report.</p>'
      const s = r.s,
        yes = s.claims.filter((c) => c[1]),
        no = s.claims.filter((c) => !c[1]),
        li = (a) =>
          a
            .map(
              (c) =>
                `<div class="cl"><i class="${c[1] ? 'up' : 'dn'}">${c[1] ? '✓' : '✕'}</i><b>${c[0]}</b><span>${c[2]}. From ${c[3]}.</span></div>`,
            )
            .join('')
      return `${busy ? `<p class="empty">A new report on ${run.m.name} is on its way.</p>` : ''}<div class="chips">${reports.map((x) => `<button data-rep="${x.id}" aria-pressed="${x === r}">${x.m.id}, ${x.at}</button>`).join('')}</div><article><p class="empty">${esc(r.q)}</p><h2 class="verdict">${s.v}</h2><canvas class="snap" role="img" aria-label="${r.m.name} when the report was written"></canvas>
      <h3>What holds up</h3>${li(yes) || '<p class="empty">None of the checks passed.</p>'}${no.length ? `<h3>What doesn't</h3>${li(no)}` : ''}<h3>Levels to watch</h3><dl><dt>Price at the time</dt><dd>${px(r.m, s.p)}</dd><dt>20-bar high</dt><dd>${px(r.m, s.hi)}</dd><dt>20-bar low</dt><dd>${px(r.m, s.lo)}</dd><dt>Price now</dt><dd class="nowp"></dd></dl>${r.sig.length ? `<h3>Recent signals</h3>${r.sig.map((g) => `<p><b class="sk ${g.d > 0 ? 'u' : 'd'}">${SIG[g.k].k}</b> ${g.why}</p>`).join('')}` : ''}
      <div class="row2"><button class="btn pri" data-do="plan">Plan a paper trade</button><button class="btn" data-do="copyrep">Copy report</button></div><p class="empty">Simulated prices. Not advice.</p></article>`
    },
    paint: (w, el) => {
      const r = reports.find((r) => r.id === reading) || reports[0]
      if (!r || !$('.snap', el)) return
      $('.nowp', el).innerHTML = px(r.m, r.m.p) + ' ' + sg(r.m.p / r.s.p - 1, pct(r.m.p / r.s.p - 1))
      snap($('.snap', el), r)
    },
  },
  gset: {
    t: 'Grid settings',
    s: 'Shape a grid strategy',
    h: 370,
    ic: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
    sym: 0,
    html: () =>
      `<div class="chips">${Object.keys(PATHS)
        .map((k) => `<button data-path="${k}" aria-pressed="${k === G.path}">${k}</button>`)
        .join('')}</div>${[
        ['levels', 'Grid steps', 4, 24, ''],
        ['width', 'Width around start', 3, 20, '%'],
        ['fee', 'Fee per fill', 0, 20, ' bps'],
      ]
        .map(
          ([k, l, a, b, u]) =>
            `<label style="margin:0">${l} <b>${G[k]}${u}</b><input type="range" data-g="${k}" data-u="${u}" min="${a}" max="${b}" value="${G[k]}"></label>`,
        )
        .join('')}<button class="btn" data-do="path">Try another path</button>`,
  },
  gres: {
    t: 'Grid result',
    s: 'Fills, and grid against holding',
    h: 430,
    ic: 'M4 6h16M4 12h16M4 18h16M5 15l5-6 4 5 5-8',
    sym: 0,
    raw: 1,
    html: () => {
      const s = sim
      return `<canvas class="chart" role="img" aria-label="Simulated path with grid fills"></canvas><div class="eq num" style="padding:10px 13px"><div class="${s.end >= 10000 ? 'up' : 'dn'}">${usd(s.end - 10000)}<small>Grid on $10,000</small></div><div class="${s.hold >= 10000 ? 'up' : 'dn'}">${usd(s.hold - 10000)}<small>Just holding</small></div><div>${s.trips}<small>Sells</small></div><div>${usd(s.fees)}<small>Fees</small></div><div>${(s.dd * 100).toFixed(1)}%<small>Deepest dip</small></div></div>`
    },
    paint: (w, el) => gridChart(el),
  },
  notes: {
    t: 'Notes',
    s: 'Write down your reasons',
    h: 190,
    ic: 'M5 4h14v11l-5 5H5zM14 20v-5h5',
    sym: 0,
    raw: 1,
    html: (w) =>
      `<textarea class="nt" aria-label="Notes" maxlength="600" placeholder="Why this trade, and what would change your mind?">${esc(w.text || '')}</textarea>`,
  },
}
// ---- Widgets Ante builds. Each is a small spec, so it can be saved, copied and undone like any other pane.
const HUES = ['#FF8C42', '#7FB0FF', '#3DD68C', '#E58BD0', '#FFD166', '#9AD1D4'],
  rets = (m) => {
    const c = m.bars.slice(-97, -1).map((b) => b.c)
    return c.slice(1).map((v, i) => v / c[i] - 1)
  }
const corr = (a, b) => {
  const x = rets(a),
    y = rets(b),
    n = x.length,
    mx = x.reduce((s, v) => s + v) / n,
    my = y.reduce((s, v) => s + v) / n
  let p = 0,
    q = 0,
    r = 0
  x.forEach((v, i) => {
    p += (v - mx) * (y[i] - my)
    q += (v - mx) ** 2
    r += (y[i] - my) ** 2
  })
  return p / Math.sqrt(q * r || 1)
}
const plot = (el, sets, f) => {
  const [c, W, H] = fit($('canvas', el))
  if (W < 40 || H < 30) return
  c.clearRect(0, 0, W, H)
  const all = sets.flatMap((s) => s[0]),
    lo = Math.min(...all),
    hi = Math.max(...all),
    ax = 70,
    y = (v) => 10 + ((hi - v) / (hi - lo || 1)) * (H - 20)
  c.font = '12px "IBM Plex Mono",monospace'
  c.textBaseline = 'middle'
  for (const v of nice(lo, hi, Math.max(2, H / 55))) {
    c.fillStyle = C.line
    c.fillRect(0, y(v), W - ax, 1)
    if (sets.length < 2) {
      c.fillStyle = C.dim
      c.fillText(f(v), W - ax + 8, y(v))
    }
  }
  const tags = sets
    .map(([a, n, col]) => {
      c.strokeStyle = col
      c.lineWidth = 2
      c.lineJoin = 'round'
      c.beginPath()
      a.forEach((v, i) => c.lineTo((i / (a.length - 1)) * (W - ax), y(v)))
      c.stroke()
      return [y(a.at(-1)), n, col]
    })
    .sort((a, b) => a[0] - b[0])
  if (sets.length > 1) {
    for (let i = 1; i < tags.length; i++) tags[i][0] = Math.max(tags[i][0], tags[i - 1][0] + 15)
    const o = Math.max(0, tags.at(-1)[0] - H + 8)
    for (const [v, n, col] of tags) {
      c.fillStyle = col
      c.fillText(n, W - ax + 8, v - o)
    }
  }
}
const pick = (x) => x.ms.map(by),
  cv = '<canvas class="chart" role="img" aria-label="Line chart"></canvas>'
const CW = {
  heat: {
    t: (x) => x.cls + ' heatmap',
    h: 330,
    html: (x) =>
      `<div class="heat">${M.filter((m) => m.cls === x.cls && !m.flat)
        .map((m) => `<button data-m="${m.id}"><b>${m.id}</b><span class="num"></span></button>`)
        .join('')}</div>`,
    paint: (x, el) => {
      $$('.heat button', el).forEach((b) => {
        const m = by(b.dataset.m),
          d = day(m),
          k = Math.min(1, Math.abs(d) / (m.vol * 26))
        $('span', b).textContent = pct(d, 1)
        b.style.background = `color-mix(in srgb,${d >= 0 ? '#1E8C5E' : '#B9431F'} ${Math.round(18 + k * 82)}%,#2B2825)`
      })
    },
  },
  cmp: {
    t: (x) => x.ms.join(', ') + ' compared',
    h: 320,
    raw: 1,
    html: () => `<p class="cap">Percent change over the last 96 bars</p>${cv}`,
    paint: (x, el) =>
      plot(
        el,
        pick(x)
          .map((m, i) => {
            const c = m.bars.slice(-96).map((b) => b.c)
            return [c.map((v) => v / c[0] - 1), m.id + ' ' + pct(c.at(-1) / c[0] - 1, 1), HUES[i]]
          })
          .map(([a, n, c]) => [a, n.split(' ')[0], c]),
        (v) => pct(v, 1),
      ),
  },
  ratio: {
    t: (x) => x.ms[0] + ' against ' + x.ms[1],
    h: 320,
    raw: 1,
    html: () =>
      `<div class="quote"><strong class="num"></strong><span class="num d"></span><span class="sim">Simulated</span></div>${cv}`,
    paint: (x, el) => {
      const [a, b] = pick(x),
        n = Math.min(96, a.bars.length, b.bars.length),
        q = a.bars.slice(-n).map((k, i) => k.c / b.bars.at(i - n).c),
        z = q.at(-1),
        f = (v) => v.toPrecision(4).replace(/e.*/, '')
      $('strong', el).textContent = f(z)
      $('.d', el).innerHTML = sg(z / q[0] - 1, pct(z / q[0] - 1))
      plot(el, [[q, '', '#FF8C42']], f)
    },
  },
  corr: {
    t: () => 'What moves together',
    h: 320,
    html: (x) =>
      `<table class="cor"><thead><tr><th></th>${x.ms.map((i) => `<th>${i}</th>`).join('')}</tr></thead><tbody>${x.ms.map((a) => `<tr><th>${a}</th>${x.ms.map(() => '<td></td>').join('')}</tr>`).join('')}</tbody></table><p class="empty">1 means they move in step, 0 means no link. Last 96 bars.</p>`,
    paint: (x, el) => {
      const a = pick(x),
        k = a.map((m) => m.n).join()
      if (el.dataset.k === k && $('td', el).textContent) return
      el.dataset.k = k
      $$('tbody tr', el).forEach((r, i) =>
        $$('td', r).forEach((c, j) => {
          const v = i === j ? 1 : corr(a[i], a[j])
          c.textContent = v.toFixed(2)
          c.style.background = `color-mix(in srgb,${v >= 0 ? '#D9570F' : '#2F62B8'} ${Math.round(Math.abs(v) * 85)}%,#262422)`
        }),
      )
    },
  },
  rank: {
    t: (x) =>
      (x.by === 'wild' ? 'Wildest ' : 'Biggest moves in ') +
      (x.by === 'wild' ? x.cls.toLowerCase() : x.cls.toLowerCase()),
    h: 340,
    html: () => '<div class="rk"></div>',
    paint: (x, el) => {
      const f = (m) => (x.by === 'wild' ? atr(m) / m.p : day(m)),
        a = M.filter((m) => m.cls === x.cls && !m.flat)
          .map((m) => [m, f(m)])
          .sort((p, q) => Math.abs(q[1]) - Math.abs(p[1]))
          .slice(0, 8),
        hi = Math.abs(a[0][1]) || 1
      $('.rk', el).innerHTML = a
        .map(
          ([m, v]) =>
            `<button data-m="${m.id}"><b>${m.id}</b><i style="width:${(Math.abs(v) / hi) * 100}%;background:${x.by === 'wild' ? '#FF8C42' : v >= 0 ? C.up : C.dn}"></i><span class="num">${x.by === 'wild' ? (v * 100).toFixed(2) + '%' : pct(v)}</span></button>`,
        )
        .join('')
    },
  },
  size: {
    t: (x) => 'Position size for ' + x.ms[0],
    h: 330,
    html: (x) =>
      `<div class="two"><div><label>Risk, % of account<input data-rk="risk" inputmode="decimal" value="${x.risk}"></label></div><div><label>Stop, in average bars<input data-rk="away" inputmode="decimal" value="${x.away}"></label></div></div><div class="stat num"></div>`,
    paint: (x, el) => {
      const [m] = pick(x),
        d = atr(m) * x.away,
        cash = (equity() * x.risk) / 100,
        most = Math.max(0, equity() / m.p),
        n = d ? Math.min(cash / d, most) : 0
      $('.stat', el).innerHTML = [
        ['Buy', n ? (+n.toPrecision(3)).toLocaleString('en-US') + ' ' + m.id : '–'],
        ['That is worth', usd(n * m.p)],
        ['Stop at', px(m, m.p - d)],
        ['Most you would lose', usd(-n * d)],
      ]
        .concat(d && cash / d > most ? [['Limited by', 'Your whole account']] : [])
        .map(([k, v]) => `<div><small>${k}</small>${v}</div>`)
        .join('')
    },
  },
  watch: {
    t: (x) => x.ms[0] + ' price watch',
    h: 230,
    html: () => '<div class="wat"><strong class="num"></strong><p></p><progress max="1"></progress></div>',
    paint: (x, el) => {
      const [m] = pick(x),
        gap = (x.at / m.p - 1) * x.d
      if (gap <= 0 && !x.hit) {
        x.hit = clock()
        save()
      }
      $('strong', el).textContent = px(m, m.p)
      $('p', el).innerHTML = x.hit
        ? `<span class="up">Reached ${px(m, x.at)} at ${x.hit}</span>`
        : `${pct(gap)} to go until ${px(m, x.at)}`
      $('progress', el).value = x.hit ? 1 : Math.max(0.02, 1 - gap / Math.max(0.0001, x.gap))
    },
  },
}
const okSpec = (x) =>
  !!x &&
  !!CW[x.k] &&
  (!x.ms || (Array.isArray(x.ms) && x.ms.length > 0 && x.ms.every(by))) &&
  (!x.cls || !!MARKETS[x.cls])
DEF.custom = {
  t: 'Ante widget',
  s: '',
  h: 330,
  ic: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z',
  sym: 0,
  raw: 1,
  html: (w) =>
    CW[w.spec.k].raw ? CW[w.spec.k].html(w.spec) : `<div class="in">${CW[w.spec.k].html(w.spec)}</div>`,
  paint: (w, el) => CW[w.spec.k].paint(w.spec, el),
}
const nameOf = (w) => (w.spec ? CW[w.spec.k].t(w.spec) : DEF[w.type].t)
// ---- Layout: a tree of splits. A leaf is {id}; a split is {d:'v'|'h',r,a,b}, where r is the share given to a.
const V = (r, a, b) => ({ d: 'v', r, a, b }),
  H = (r, a, b) => ({ d: 'h', r, a, b }),
  L = (type, link = 'a') => ({ type, link })
const TPL = {
  Trading: {
    s: 'Chart, ticket and positions',
    t: () => V(0.19, L('markets'), V(0.7, H(0.66, L('chart'), L('book')), L('ticket'))),
  },
  'Order flow': {
    s: 'Depth and trades beside the chart',
    t: () =>
      V(
        0.56,
        H(0.68, L('chart', 'b'), V(0.56, L('stats', 'b'), L('notes'))),
        V(0.52, L('depth', 'b'), L('tape', 'b')),
      ),
  },
  Research: {
    s: 'Ask, watch the swarm, read the report',
    t: () => V(0.25, L('brief'), V(0.46, H(0.48, L('chart'), L('swarm')), L('report'))),
  },
  Signals: {
    s: 'What fired, next to the chart',
    t: () => V(0.3, L('signals'), H(0.7, L('chart'), V(0.5, L('stats'), L('markets')))),
  },
  'Four charts': {
    s: 'Every market at once',
    t: () => V(0.5, H(0.5, L('chart', 'a'), L('chart', 'b')), H(0.5, L('chart', 'c'), L('chart', 'd'))),
  },
  Grid: { s: 'Test a grid strategy', t: () => V(0.25, L('gset'), L('gres')) },
  Blank: { s: 'Start empty and add widgets', t: () => null },
}
let uid = Date.now() % 1e7
const nid = () => 'w' + (uid++).toString(36)
const inst = (key) => {
  const wid = {},
    walk = (n) => {
      if (!n) return n
      if (n.type) {
        const id = nid()
        wid[id] = { id, ...n }
        return { id }
      }
      return { ...n, a: walk(n.a), b: walk(n.b) }
    }
  return { id: nid(), name: key === 'Blank' ? 'My workspace' : key, tree: walk(TPL[key].t()), wid }
}
const leaves = (n, o = []) => {
  if (n) n.id ? o.push(n.id) : (leaves(n.a, o), leaves(n.b, o))
  return o
}
const drop = (n, id) =>
  !n || n.id === id
    ? null
    : n.id
      ? n
      : ((a) => {
          const b = drop(n.b, id)
          return a && b ? { ...n, a, b } : a || b
        })(drop(n.a, id))
const split = (node, leaf, side, r = 0.5) => {
  const d = side === 'l' || side === 'r' ? 'v' : 'h',
    first = side === 'l' || side === 't'
  return { d, r: first ? r : 1 - r, a: first ? leaf : node, b: first ? node : leaf }
}
const beside = (n, at, leaf, side) =>
  n.id
    ? n.id === at
      ? split(n, leaf, side)
      : n
    : { ...n, a: beside(n.a, at, leaf, side), b: beside(n.b, at, leaf, side) }
const swap = (n, x, y) =>
  n.id ? { id: n.id === x ? y : n.id === y ? x : n.id } : { ...n, a: swap(n.a, x, y), b: swap(n.b, x, y) }
const MINW = 150,
  MINH = 92,
  minOf = (n, ax) =>
    n.id
      ? ax === 'v'
        ? MINW
        : MINH
      : n.d === ax
        ? minOf(n.a, ax) + minOf(n.b, ax)
        : Math.max(minOf(n.a, ax), minOf(n.b, ax))
const KEY = 'ante-trading-4'
const PRO = [
  ['Day trader', '#EA5518', 'Crypto', 10000, 1, ['Trading', 'Signals', 'Order flow', 'Research']],
  ['Swing', '#3B7BEA', 'Stocks', 25000, 2, ['Research', 'Trading', 'Four charts']],
  ['Long view', '#2C9A6A', 'ETFs', 50000, 3, ['Four charts', 'Research']],
]
const start = (w = PRO[pro ? pro.kind : 0][5]) => ({ at: 0, ws: w.map(inst) })
const mkPro = (i, name = PRO[i][0], hue = PRO[i][1]) => ({
  kind: i,
  name,
  hue,
  cls: PRO[i][2],
  bal: PRO[i][3],
  habit: PRO[i][4],
  S: start(PRO[i][5]),
})
const okTree = (n, wid) =>
  n === null ||
  (!!n &&
    (typeof n.id === 'string'
      ? !!DEF[wid[n.id]?.type] &&
        (wid[n.id].type !== 'custom' || okSpec(wid[n.id].spec)) &&
        !!LINKS[wid[n.id].link]
      : (n.d === 'v' || n.d === 'h') &&
        n.r > 0 &&
        n.r < 1 &&
        !!n.a &&
        !!n.b &&
        okTree(n.a, wid) &&
        okTree(n.b, wid)))
const okS = (s) =>
  s?.ws?.length > 0 &&
  (!s.made || (Array.isArray(s.made) && s.made.every(okSpec))) &&
  s.ws.every((w) => typeof w.name === 'string' && okTree(w.tree, w.wid))
let pro = null,
  pros = (() => {
    try {
      const a = JSON.parse(localStorage.getItem(KEY))
      if (
        a?.p?.length &&
        a.p.every(
          (p) =>
            PRO[p.kind] &&
            typeof p.name === 'string' &&
            /^#[0-9A-F]{6}$/i.test(p.hue) &&
            MARKETS[p.cls] &&
            p.bal > 0 &&
            p.habit > 0 &&
            okS(p.S),
        )
      ) {
        a.p.forEach((p) => (p.S.at = Math.min(p.S.at | 0, p.S.ws.length - 1)))
        pro = a.p[Math.min(a.at | 0, a.p.length - 1)]
        return a.p
      }
    } catch {}
    return PRO.map((_, i) => mkPro(i))
  })()
pro ||= pros[0]
let S = pro.S
const setClass = (k) => {
  cls = pro.cls = k
  focus = null
  leads(k).forEach((m, i) => {
    const g = 'abcd'[i]
    LM[g] = m
    Object.assign(TK[g], { side: 1, size: '', plan: null, used: false })
    setStop(g)
  })
}
const books = new Map(),
  enter = (p) => {
    books.set(pro, { cash, pos, log })
    pro = p
    S = p.S
    bal = p.bal
    habit = p.habit
    ;({ cash, pos, log } = books.get(p) || { cash: p.bal, pos: [], log: [] })
    setClass(p.cls)
    undo = []
    if (run && !run.done) run = null
  }
let undo = [],
  max = null,
  stacked = false,
  drag = null
const ws = () => S.ws[S.at],
  shown = () => leaves(ws().tree).map((id) => ws().wid[id]),
  node = (id) => $(`.wg[data-id="${id}"]`),
  lay = $('#lay')
const strip = () => JSON.stringify(S, (k, v) => (k === 'hover' ? undefined : v)),
  save = () => {
    pro.S = S
    try {
      localStorage.setItem(
        KEY,
        JSON.stringify({ at: pros.indexOf(pro), p: pros }, (k, v) => (k === 'hover' ? undefined : v)),
      )
    } catch {}
  }
const edit = (fn) => {
  undo.push(strip())
  if (undo.length > 50) undo.shift()
  fn()
  const w = ws(),
    keep = new Set(leaves(w.tree))
  for (const id in w.wid) if (!keep.has(id)) delete w.wid[id]
  save()
  arrange()
  tabs()
}
const X = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`
function build(id) {
  const w = ws().wid[id],
    d = DEF[w.type],
    el = node(id)
  if (!el) return
  const body = $('.bd', el) || el.firstChild.lastChild
  $('.hd', el).innerHTML =
    `<button class="dot" data-do="link" style="--c:${LINKS[w.link]}" aria-label="Link group. Panes with the same color share a market" title="Panes with the same color share a market"></button>${w.spec ? `<span class="by" title="Built by Ante">${ANTE}</span>` : ''}<b>${esc(nameOf(w))}</b>${
      d.sym
        ? `<select class="sym" aria-label="Market">${Object.keys(MARKETS)
            .map(
              (k) =>
                `<optgroup label="${k}">${M.filter((m) => m.cls === k)
                  .map(
                    (m) =>
                      `<option value="${m.id}" ${m === LM[w.link] ? 'selected' : ''}>${m.id}, ${esc(m.name)}</option>`,
                  )
                  .join('')}</optgroup>`,
            )
            .join('')}</select>`
        : ''
    }<span class="grow"></span>${w.type === 'chart' ? `<button class="ib sgb" data-do="sig" aria-pressed="${w.sig !== false}" aria-label="Signals on this chart" title="Signals on this chart">${X(DEF.signals.ic)}</button>` : ''}<button class="ib" data-do="max" aria-label="${max === id ? 'Restore' : 'Fill workspace'}">${X(max === id ? 'M9 4v5H4M15 20v-5h5' : 'M14 4h6v6M10 20H4v-6')}</button><button class="ib" data-do="close" aria-label="Remove ${esc(nameOf(w))}">${X('M6 6l12 12M18 6 6 18')}</button>`
  body.className = 'bd ' + (d.raw ? 'rawb' : 'in')
  body.style.cssText = d.raw ? 'flex:1;min-height:0;display:flex;flex-direction:column' : ''
  body.innerHTML = d.html(w)
  if (d.paint) d.paint(w, el)
}
const rebuild = (...types) => {
  for (const w of shown()) if (types.includes(w.type)) build(w.id)
}
const ro = new ResizeObserver((es) => {
  for (const e of es) {
    const el = e.target.closest('.wg'),
      w = ws().wid[el?.dataset.id]
    if (w && DEF[w.type].paint) DEF[w.type].paint(w, el)
  }
})
function arrange() {
  const W = ws(),
    T = W.tree,
    ids = leaves(T)
  if (max && !ids.includes(max)) max = null
  stacked = $('#win').clientWidth < 760
  $('#win').classList.toggle('stack', stacked)
  for (const el of $$('.wg', lay))
    if (!ids.includes(el.dataset.id)) {
      ro.unobserve(el.firstChild)
      el.remove()
    }
  for (const id of ids)
    if (!node(id)) {
      const el = document.createElement('div')
      el.className = 'wg ' + W.wid[id].type
      el.dataset.id = id
      el.tabIndex = 0
      el.setAttribute('role', 'group')
      el.setAttribute('aria-label', nameOf(W.wid[id]) + ' pane. Alt and arrow keys move it.')
      el.innerHTML = '<section><div class="hd"></div><div class="bd"></div></section><div class="grip"></div>'
      lay.append(el)
      build(id)
      ro.observe(el.firstChild)
    }
  $$('.gut,.none', lay).forEach((e) => e.remove())
  if (!T) {
    lay.insertAdjacentHTML(
      'beforeend',
      '<div class="none"><p class="empty">This workspace is empty.</p><button class="btn pri" data-do="shelf">Add a widget</button></div>',
    )
    lay.style.height = stacked ? '300px' : ''
    return
  }
  lay.style.height = ''
  if (stacked) {
    for (const id of ids) {
      const el = node(id)
      lay.append(el)
      el.hidden = !!max && max !== id
      el.style.height = (W.wid[id].h || DEF[W.wid[id].type].h) + 'px'
    }
    return
  }
  const R = rects()
  for (const id of ids) {
    const r = max === id ? [0, 0, lay.clientWidth, lay.clientHeight] : R.leaf[id],
      el = node(id)
    el.hidden = !!max && max !== id
    ;[el.style.left, el.style.top, el.style.width, el.style.height] = r.map((v) => v + 'px')
  }
  if (!max)
    R.cut.forEach((g, i) => {
      const e = document.createElement('div'),
        v = g.n.d === 'v',
        p = v ? g.x + g.w * g.n.r : g.y + g.h * g.n.r
      e.className = 'gut ' + g.n.d
      e.tabIndex = 0
      e.setAttribute('role', 'separator')
      e.setAttribute('aria-orientation', v ? 'vertical' : 'horizontal')
      e.setAttribute('aria-label', 'Resize panes')
      e.style.cssText = v
        ? `left:${p - 5}px;top:${g.y}px;width:10px;height:${g.h}px`
        : `left:${g.x}px;top:${p - 5}px;width:${g.w}px;height:10px`
      e.g = g
      lay.append(e)
    })
}
function rects() {
  const leaf = {},
    cut = [],
    go = (n, x, y, w, h) => {
      if (n.id) {
        leaf[n.id] = [x, y, w, h]
        return
      }
      cut.push({ n, x, y, w, h })
      if (n.d === 'v') {
        go(n.a, x, y, w * n.r, h)
        go(n.b, x + w * n.r, y, w * (1 - n.r), h)
      } else {
        go(n.a, x, y, w, h * n.r)
        go(n.b, x, y + h * n.r, w, h * (1 - n.r))
      }
    }
  go(ws().tree, 0, 0, lay.clientWidth, lay.clientHeight)
  return { leaf, cut }
}
const ratio = (g, r) => {
  const ax = g.n.d,
    t = ax === 'v' ? g.w : g.h,
    a = minOf(g.n.a, ax) / t,
    b = 1 - minOf(g.n.b, ax) / t
  g.n.r = a < b ? Math.max(a, Math.min(b, r)) : 0.5
}
function addWidget(type, at, side, spec) {
  const id = nid(),
    w = ws(),
    T = w.tree
  if (!at && T && !stacked) {
    const R = rects().leaf
    at = Object.keys(R).sort((a, b) => R[b][2] * R[b][3] - R[a][2] * R[a][3])[0]
    side = R[at][2] > R[at][3] * 1.25 ? 'r' : 'b'
  }
  edit(() => {
    max = null
    w.wid[id] = { id, type, ...(spec ? { spec: { ...spec } } : {}), link: T ? w.wid[leaves(T)[0]].link : 'a' }
    w.tree = !T
      ? { id }
      : at === '*'
        ? split(T, { id }, side, 0.27)
        : at
          ? beside(T, at, { id }, side)
          : split(T, { id }, 't')
  })
  const el = node(id)
  if (stacked) el.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
  return id
}
// ---- Dragging panes, from a header or from the widget shelf
const dragStart = (o, x, y) => {
  drag = { ...o, hit: null }
  const g = document.createElement('div')
  g.id = 'ghost'
  g.textContent = o.id ? nameOf(ws().wid[o.id]) : o.spec ? nameOf(o) : DEF[o.type].t
  document.body.append(g)
  const z = document.createElement('div')
  z.id = 'drop'
  z.hidden = true
  lay.append(z)
  if (o.id) node(o.id).classList.add('drag')
  dragMove(x, y)
}
function dragMove(x, y) {
  $('#ghost').style.transform = `translate(${x + 12}px,${y + 12}px)`
  const b = lay.getBoundingClientRect(),
    z = $('#drop')
  let hit = null,
    r
  const px0 = x - b.left,
    py0 = y - b.top,
    inb = px0 >= -8 && py0 >= -8 && px0 <= b.width + 8 && py0 <= b.height + 8,
    others = ws().tree && leaves(ws().tree).some((i) => i !== drag.id)
  if (inb && !ws().tree) {
    hit = { at: null }
    r = [0, 0, b.width, b.height]
  } else if (inb && others) {
    const e = 18,
      edge = stacked
        ? ''
        : px0 < e
          ? 'l'
          : px0 > b.width - e
            ? 'r'
            : py0 < e
              ? 't'
              : py0 > b.height - e
                ? 'b'
                : ''
    if (edge) {
      hit = { at: '*', side: edge }
      const w = b.width * 0.27,
        h = b.height * 0.27
      r =
        edge === 'l'
          ? [0, 0, w, b.height]
          : edge === 'r'
            ? [b.width - w, 0, w, b.height]
            : edge === 't'
              ? [0, 0, b.width, h]
              : [0, b.height - h, b.width, h]
    } else
      for (const id of leaves(ws().tree)) {
        if (id === drag.id) continue
        const q = node(id).getBoundingClientRect()
        if (x < q.left || x > q.right || y < q.top || y > q.bottom) continue
        const u = (x - q.left) / q.width,
          v = (y - q.top) / q.height,
          l = q.left - b.left,
          t = q.top - b.top,
          w = q.width,
          h = q.height
        if (stacked) {
          hit = { at: id, side: v < 0.5 ? 't' : 'b' }
          r = [l, v < 0.5 ? t - 4 : t + h - 4, w, 8]
        } else if (drag.id && u > 0.32 && u < 0.68 && v > 0.32 && v < 0.68) {
          hit = { at: id, side: 'x' }
          r = [l, t, w, h]
        } else {
          const s = [
            ['l', u],
            ['r', 1 - u],
            ['t', v],
            ['b', 1 - v],
          ].sort((a, c) => a[1] - c[1])[0][0]
          hit = { at: id, side: s }
          r =
            s === 'l'
              ? [l, t, w / 2, h]
              : s === 'r'
                ? [l + w / 2, t, w / 2, h]
                : s === 't'
                  ? [l, t, w, h / 2]
                  : [l, t + h / 2, w, h / 2]
        }
        break
      }
  }
  drag.hit = hit
  z.hidden = !hit
  if (r) [z.style.left, z.style.top, z.style.width, z.style.height] = r.map((v) => v + 'px')
}
function dragEnd(ok = true) {
  if (!drag) return
  const d = drag
  drag = null
  $('#ghost')?.remove()
  $('#drop')?.remove()
  if (d.id) node(d.id)?.classList.remove('drag')
  if (!ok || !d.hit) return
  const { at, side } = d.hit
  if (!d.id) return addWidget(d.type, at, side, d.spec)
  edit(() => {
    const w = ws(),
      leaf = { id: d.id }
    if (side === 'x') w.tree = swap(w.tree, d.id, at)
    else {
      const T = drop(w.tree, d.id)
      w.tree = at === '*' ? split(T, leaf, side, 0.27) : beside(T, at, leaf, side)
    }
  })
}
onTourStop(() => dragEnd(false))
let press = null
addEventListener('pointerdown', (e) => {
  if (e.button) return
  const h = e.target.closest('.hd'),
    p = e.target.closest('.pick')
  if ((h && !e.target.closest('button,select') && !max) || (p && e.pointerType !== 'touch')) {
    const w = h && ws().wid[h.closest('.wg').dataset.id]
    press = {
      x: e.clientX,
      y: e.clientY,
      o: h
        ? { id: w.id, type: w.type }
        : p.dataset.made != null
          ? { type: 'custom', spec: S.made[p.dataset.made] }
          : { type: p.dataset.add },
    }
  }
})
addEventListener('pointermove', (e) => {
  if (press && !drag && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) {
    dragStart(press.o, e.clientX, e.clientY)
    press.moved = true
  }
  if (drag && press) {
    e.preventDefault()
    dragMove(e.clientX, e.clientY)
    if (stacked) {
      if (e.clientY < 80) scrollBy(0, -12)
      if (e.clientY > innerHeight - 80) scrollBy(0, 12)
    }
  }
})
let dragged = false
addEventListener('pointerup', () => {
  dragged = !!press?.moved
  if (press && drag) dragEnd()
  press = null
  setTimeout(() => (dragged = false))
})
addEventListener('pointercancel', () => {
  if (press) dragEnd(false)
  press = null
})
// ---- Pane input
let gut = null
lay.addEventListener('pointerdown', (e) => {
  const g = e.target.closest('.gut'),
    k = e.target.closest('.grip')
  if (g) {
    undo.push(strip())
    gut = { el: g, g: g.g }
    lay.setPointerCapture(e.pointerId)
    $('#win').classList.add('live')
    e.preventDefault()
  }
  if (k) {
    const el = k.closest('.wg')
    gut = { w: ws().wid[el.dataset.id], el, y: e.clientY, h: el.offsetHeight }
    undo.push(strip())
    lay.setPointerCapture(e.pointerId)
  }
  if (e.target.matches('.chart.chart') && e.target.closest('.wg.chart')) {
    const w = ws().wid[e.target.closest('.wg').dataset.id],
      y = e.clientY - e.target.getBoundingClientRect().top
    if (nearStop(w, y)) {
      gut = { stop: w, cv: e.target }
      lay.setPointerCapture(e.pointerId)
      e.preventDefault()
    }
  }
})
const nearStop = (w, y) =>
  Y[w.id] && drafting(w.link) && !TK[w.link].plan && Math.abs(Y[w.id].y(TK[w.link].stop) - y) < 12
lay.addEventListener('pointermove', (e) => {
  if (gut?.g) {
    const b = lay.getBoundingClientRect(),
      g = gut.g
    ratio(g, g.n.d === 'v' ? (e.clientX - b.left - g.x) / g.w : (e.clientY - b.top - g.y) / g.h)
    arrange()
    return
  }
  if (gut?.w) {
    gut.w.h = Math.max(130, Math.min(800, gut.h + e.clientY - gut.y))
    gut.el.style.height = gut.w.h + 'px'
    return
  }
  if (gut?.stop) {
    const w = gut.stop,
      m = LM[w.link]
    TK[w.link].stop = +Y[w.id].inv(e.clientY - gut.cv.getBoundingClientRect().top).toFixed(m.dp)
    TK[w.link].used = true
    paint()
    return
  }
  const el = e.target.closest?.('.wg.chart')
  if (el && e.target.matches('canvas')) {
    const w = ws().wid[el.dataset.id],
      b = e.target.getBoundingClientRect()
    w.hover = { x: e.clientX - b.left }
    e.target.style.cursor = nearStop(w, e.clientY - b.top) ? 'ns-resize' : 'crosshair'
    chart(w, el)
  }
})
const gutEnd = () => {
  if (gut) {
    const n = gut.g || gut.w
    gut = null
    $('#win').classList.remove('live')
    if (n) {
      save()
      tabs()
    }
  }
}
lay.addEventListener('pointerup', gutEnd)
lay.addEventListener('pointercancel', gutEnd)
lay.addEventListener('pointerout', (e) => {
  const el = e.target.closest?.('.wg.chart')
  if (el) {
    const w = ws().wid[el.dataset.id]
    if (w) delete w.hover
  }
})
lay.addEventListener(
  'touchstart',
  (e) => {
    const c = e.target
    if (
      c.matches('.wg.chart canvas') &&
      nearStop(ws().wid[c.closest('.wg').dataset.id], e.touches[0].clientY - c.getBoundingClientRect().top)
    )
      e.preventDefault()
  },
  { passive: false },
)
lay.addEventListener('dblclick', (e) => {
  const h = e.target.closest('.hd')
  if (h && !e.target.closest('button,select')) toggleMax(h.closest('.wg').dataset.id)
})
const toggleMax = (id) => {
  const was = max
  max = max === id ? null : id
  arrange()
  for (const i of [was, id]) if (i && node(i)) build(i)
}
lay.addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!b) return
  const d = b.dataset
  if (d.do === 'shelf') return shelf(true)
  const el = b.closest('.wg')
  if (!el) return
  const w = ws().wid[el.dataset.id],
    t = TK[w.link],
    m = LM[w.link],
    again_ = () => {
      rebuild('ticket')
      paint()
    }
  if (d.do === 'close')
    return edit(() => {
      max = null
      ws().tree = drop(ws().tree, w.id)
    })
  if (d.do === 'max') return toggleMax(w.id)
  if (d.do === 'link') {
    const k = Object.keys(LINKS)
    edit(() => {
      w.link = k[(k.indexOf(w.link) + 1) % 4]
    })
    build(w.id)
    return paint()
  }
  if (d.cls) {
    delete finds[w.id]
    setClass(d.cls)
    save()
    proBar()
    for (const x of shown()) build(x.id)
    return paint()
  }
  if (d.sig) {
    show[d.sig] = !show[d.sig]
    rebuild('signals')
    return paint()
  }
  if (d.do === 'sig') {
    w.sig = w.sig === false
    save()
    build(w.id)
    return paint()
  }
  if (d.go) {
    const [id, n] = d.go.split('|'),
      mm = M.find((x) => x.id === id)
    focus = { m: mm, n: +n }
    setMarket(w.link, mm)
    return
  }
  if (d.rep) {
    reading = d.rep
    return rebuild('report')
  }
  if (d.do === 'copyrep') {
    const r = reports.find((r) => r.id === reading) || reports[0],
      ok = () => {
        b.textContent = 'Copied'
        setTimeout(() => {
          if (b.isConnected) b.textContent = 'Copy report'
        }, 1500)
      },
      old = () => {
        const t = document.createElement('textarea')
        t.value = words(r)
        document.body.append(t)
        t.select()
        if (document.execCommand('copy')) ok()
        t.remove()
      }
    navigator.clipboard?.writeText ? navigator.clipboard.writeText(words(r)).then(ok, old) : old()
    return
  }
  if (d.do === 'plan') {
    const r = reports.find((r) => r.id === reading) || reports[0]
    setMarket(w.link, r.m)
    TK[w.link].side = r.s.up ? 1 : -1
    setStop(w.link)
    TK[w.link].used = true
    if (!shown().some((x) => x.type === 'ticket' && x.link === w.link)) {
      const nw = addWidget('ticket', stacked ? undefined : w.id, 'b')
      ws().wid[nw].link = w.link
      build(nw)
      save()
    } else rebuild('ticket')
    return paint()
  }
  if (d.m)
    return setMarket(
      w.link,
      M.find((x) => x.id === d.m),
    )
  if (d.side) {
    t.side = +d.side
    t.used = true
    setStop(w.link)
    again_()
  }
  if (d.n) {
    t.stop = +(m.p - t.side * d.n * atr(m)).toFixed(m.dp)
    t.used = true
    again_()
  }
  if (d.do === 'make') {
    const p = problem(t, m)
    if (p) $('.err', el).textContent = p
    else {
      t.plan = { m, side: t.side, size: +t.size, stop: t.stop, ref: m.p }
      again_()
    }
  }
  if (d.do === 'no') {
    t.plan = null
    again_()
  }
  if (d.do === 'ok') {
    const p = t.plan
    t.plan = null
    t.used = false
    if ((p.m.p - p.stop) * p.side <= 0) {
      again_()
      $('.err', node(w.id)).textContent = 'Price already passed the stop, so nothing filled.'
    } else {
      pos.push({ ...p, id: 'p' + nid(), entry: fillAt(p.m, p.side) })
      setStop(w.link)
      again_()
    }
  }
  if (d.x) {
    close(
      pos.find((p) => p.id === d.x),
      'closed by you',
    )
    paint()
  }
  if (d.q) {
    question = QS[d.q]
    rebuild('brief')
  }
  if (d.do === 'run') startRun(m, w.link)
  if (d.path) {
    G.path = d.path
    rebuild('gset')
    again()
  }
  if (d.do === 'path') {
    G.seed++
    again()
  }
})
lay.addEventListener('change', (e) => {
  if (e.target.matches('.sym'))
    setMarket(
      ws().wid[e.target.closest('.wg').dataset.id].link,
      M.find((m) => m.id === e.target.value),
    )
})
lay.addEventListener('input', (e) => {
  const x = e.target,
    el = x.closest('.wg')
  if (!el) return
  const w = ws().wid[el.dataset.id]
  if (x.dataset.f) {
    const t = TK[w.link]
    t.used = true
    t[x.dataset.f] = x.dataset.f === 'size' ? x.value : +x.value || 0
    $('.err', el).textContent = ''
    paint()
  }
  if (x.matches('.find')) {
    finds[w.id] = x.value
    $$('[data-cls]', el).forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.cls === cls && !x.value.trim()),
    )
    DEF.markets.paint(w, el)
  }
  if (x.dataset.rk) {
    w.spec[x.dataset.rk] = Math.max(0, +x.value || 0)
    save()
    paint()
  }
  if (x.matches('.q')) question = x.value.trim() || QS[0]
  if (x.matches('.nt')) {
    w.text = x.value
    save()
  }
  if (x.dataset.g) {
    G[x.dataset.g] = +x.value
    $('b', x.parentNode).textContent = x.value + x.dataset.u
    again(false)
  }
})
lay.addEventListener('keydown', (e) => {
  const k = { ArrowLeft: 'l', ArrowRight: 'r', ArrowUp: 't', ArrowDown: 'b' }[e.key]
  if (!k) return
  if (e.target.matches('.gut')) {
    const g = e.target.g,
      i = $$('.gut').indexOf(e.target),
      s = (k === 'l' || k === 't' ? -1 : 1) * 0.03
    e.preventDefault()
    ratio(g, g.n.r + s)
    arrange()
    save()
    $$('.gut')[i]?.focus()
    return
  }
  if (e.altKey && e.target.matches('.wg')) {
    e.preventDefault()
    const id = e.target.dataset.id,
      R = rects().leaf,
      c = R[id],
      mid = (r) => [r[0] + r[2] / 2, r[1] + r[3] / 2],
      [x, y] = mid(c),
      to = Object.keys(R)
        .filter((i) => {
          const [a, b] = mid(R[i])
          return (
            i !== id && (k === 'l' ? a < x - 1 : k === 'r' ? a > x + 1 : k === 't' ? b < y - 1 : b > y + 1)
          )
        })
        .sort(
          (p, q) =>
            Math.hypot(mid(R[p])[0] - x, mid(R[p])[1] - y) - Math.hypot(mid(R[q])[0] - x, mid(R[q])[1] - y),
        )[0]
    if (to) {
      edit(() => {
        ws().tree = swap(ws().tree, id, to)
      })
      node(id).focus()
    }
  }
})
// ---- Workspaces, templates and the widget shelf
let naming = false
function tabs() {
  $('#ws').innerHTML =
    S.ws
      .map((w, i) =>
        i === S.at && naming
          ? `<input id="wname" aria-label="Workspace name" maxlength="24" value="${esc(w.name)}">`
          : `<button data-w="${i}" aria-pressed="${i === S.at}">${esc(w.name)}</button>${i === S.at ? '<button class="more" data-more aria-label="Workspace menu">⋯</button>' : ''}`,
      )
      .join('') + '<button data-new aria-label="New workspace">+ New</button>'
  $('#undo').disabled = !undo.length
  if (naming) {
    const i = $('#wname')
    i.focus()
    i.select()
  }
  sync()
}
const openWs = (i) => {
  pro.S = S
  S.at = i
  max = null
  naming = false
  lay.replaceChildren()
  arrange()
  tabs()
  save()
  const b = $('#ws [aria-pressed=true]')
  if (b) b.parentNode.scrollLeft = b.offsetLeft - 60
}
const create = (key) => {
  undo.push(strip())
  S.ws.push(inst(key))
  $('#tpl').hidden = true
  openWs(S.ws.length - 1)
  if (key === 'Blank') shelf(true)
}
const mini = (key) => {
  const t = TPL[key].t()
  let o = ''
  const go = (n, x, y, w, h) => {
    if (!n) return
    if (n.type) {
      o += `<i class="${/chart|gres|report/.test(n.type) ? 'k' : ''}" style="left:${x}%;top:${y}%;width:${w}%;height:${h}%"></i>`
      return
    }
    n.d === 'v'
      ? (go(n.a, x, y, w * n.r, h), go(n.b, x + w * n.r, y, w * (1 - n.r), h))
      : (go(n.a, x, y, w, h * n.r), go(n.b, x, y + h * n.r, w, h * (1 - n.r)))
  }
  go(t, 0, 0, 100, 100)
  return `<div class="mini">${o}</div>`
}
$('#tpl').innerHTML =
  `<h2>New workspace <button class="btn" data-close>Cancel</button></h2><div>${Object.entries(TPL)
    .map(([k, t]) => `<button class="tp" data-t="${k}">${mini(k)}<b>${k}</b><span>${t.s}</span></button>`)
    .join('')}</div>`
const shelfList = () =>
  ($('#shelf').innerHTML =
    `<h2>Widgets <button class="btn" data-close>Done</button></h2><p class="empty">Drag one into place, or click to add it.</p>${(S.made || []).map((x, i) => `<button class="pick" data-made="${i}">${X(DEF.custom.ic)}<b>${esc(CW[x.k].t(x))}</b><span>Built by Ante</span></button>`).join('')}<button class="pick new" data-askme>${X(DEF.custom.ic)}<b>Something else</b><span>Describe it and Ante builds it</span></button>${Object.entries(
      DEF,
    )
      .filter(([k]) => k !== 'custom')
      .map(
        ([k, d]) =>
          `<button class="pick" data-add="${k}">${X(d.ic)}<b>${d.t}</b><span>${d.s}</span></button>`,
      )
      .join('')}`)
const shelf = (on) => {
  if (on) {
    shelfList()
    askOpen(false)
  }
  $('#shelf').hidden = !on
  $('#add').setAttribute('aria-expanded', on)
  arrange()
  if (on && stacked) $('#win').scrollIntoView({ block: 'start' })
}
$('#add').onclick = () => shelf($('#shelf').hidden)
$('#shelf').onclick = (e) => {
  if (e.target.closest('[data-close]')) return shelf(false)
  if (e.target.closest('[data-askme]')) return askOpen(true)
  const b = e.target.closest('[data-add],[data-made]')
  if (b && !dragged) {
    b.dataset.made != null
      ? addWidget('custom', undefined, undefined, S.made[b.dataset.made])
      : addWidget(b.dataset.add)
    if (stacked) shelf(false)
  }
}
$('#tpl').onclick = (e) => {
  const b = e.target.closest('[data-t]')
  if (b) create(b.dataset.t)
  if (e.target.closest('[data-close]')) $('#tpl').hidden = true
}
$('#ws').onclick = (e) => {
  const b = e.target.closest('button')
  if (!b) return
  $('#menu').hidden = true
  if ('new' in b.dataset) {
    $('#tpl').hidden = !$('#tpl').hidden
    return
  }
  if ('more' in b.dataset) {
    const r = b.getBoundingClientRect(),
      p = $('#win').getBoundingClientRect(),
      m = $('#menu')
    m.innerHTML = `<button data-k="name">Rename</button><button data-k="copy">Duplicate</button>${S.ws.length > 1 ? '<button data-k="del">Delete</button>' : ''}<button data-k="reset">Reset demo</button>`
    m.hidden = false
    m.style.left = Math.max(6, Math.min(r.left - p.left, p.width - 150)) + 'px'
    m.style.top = '2px'
    return
  }
  if (b.dataset.w != null && +b.dataset.w !== S.at) openWs(+b.dataset.w)
}
$('#ws').ondblclick = (e) => {
  if (e.target.dataset.w != null) {
    naming = true
    tabs()
  }
}
const named = () => {
  if (!naming) return
  naming = false
  const v = $('#wname').value.trim()
  if (v) ws().name = v
  tabs()
  save()
}
$('#ws').onkeydown = (e) => {
  if (e.target.id === 'wname') {
    if (e.key === 'Enter') named()
    if (e.key === 'Escape') {
      naming = false
      tabs()
    }
  }
}
$('#ws').addEventListener('focusout', (e) => e.target.id === 'wname' && named())
$('#menu').onclick = (e) => {
  const k = e.target.dataset.k
  if (!k) return
  $('#menu').hidden = true
  if (k === 'name') {
    naming = true
    tabs()
    return
  }
  undo.push(strip())
  if (k === 'copy') {
    const c = JSON.parse(JSON.stringify(ws(), (k, v) => (k === 'hover' ? undefined : v)))
    let s = JSON.stringify(c)
    for (const id of [c.id, ...Object.keys(c.wid)]) s = s.replaceAll(`"${id}"`, `"${nid()}"`)
    const n = JSON.parse(s)
    n.name = (c.name + ' copy').slice(0, 24)
    S.ws.splice(S.at + 1, 0, n)
    openWs(S.at + 1)
  }
  if (k === 'del') {
    S.ws.splice(S.at, 1)
    openWs(Math.max(0, S.at - 1))
  }
  if (k === 'reset') {
    S = start()
    openWs(0)
  }
}
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#menu,[data-more]')) $('#menu').hidden = true
})
const doUndo = () => {
  if (!undo.length) return
  S = JSON.parse(undo.pop())
  openWs(S.at)
}
$('#undo').onclick = doUndo
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (drag) {
      dragEnd(false)
      press = null
    } else if (!$('#tpl').hidden) $('#tpl').hidden = true
    else if (max) toggleMax(max)
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !/INPUT|TEXTAREA/.test(e.target.tagName)) {
    e.preventDefault()
    doUndo()
  }
})
// ---- Ask Ante. Replies are scripted, but what it builds is a working widget on the simulated prices.
const TRY = [
  'Heatmap of stocks',
  'Compare BTC, ETH and SOL',
  'ETH against BTC',
  'Tell me when NVDA breaks out',
  'What moves together in ETFs?',
  'Send a swarm to check TSLA',
]
let talk = []
const ODD = new Set(['COST', 'ANT', 'LINK', 'CC', 'V', 'KO', 'F', 'LEO', 'MU', 'CL', 'HG', 'SI', 'NG'])
function marketsIn(t) {
  const low = ' ' + t.toLowerCase().replace(/[^a-z0-9.&]+/g, ' ') + ' ',
    o = []
  for (const m of M) {
    const re = new RegExp(
        '(^|[^A-Za-z0-9])' + m.id.replace('.', '\\.') + '(?![A-Za-z0-9])',
        ODD.has(m.id) ? '' : 'i',
      ),
      k = t.search(re),
      q = low.indexOf(' ' + m.name.toLowerCase().replace(/[^a-z0-9.&]+/g, ' ') + ' ')
    if (k >= 0 || q >= 0) o.push([k >= 0 ? k : q, m])
  }
  return o
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1])
    .filter((m, i, a) => !a.some((n, j) => j < i && n.name === m.name))
    .slice(0, 6)
}
function read(t) {
  const ms = marketsIn(t),
    has = (r) => r.test(t),
    c = has(/etf|funds?\b/i)
      ? 'ETFs'
      : has(/crypto|coins?\b/i)
        ? 'Crypto'
        : has(/stocks?\b|shares|equit|s&p/i)
          ? 'Stocks'
          : has(/index|indices/i)
            ? 'Indices'
            : has(/futures|commodit/i)
              ? 'Futures'
              : has(/currenc|forex|\bfx\b/i)
                ? 'Currencies'
                : ms[0]?.cls || cls,
    one = ms[0] || shownMarket(),
    ids = (n, d = leads(c)) =>
      (ms.length >= n ? ms : [...new Set([...ms, ...d])].slice(0, Math.max(n, 4))).map((m) => m.id)
  if (has(/swarm|research|investigat|look into|is .*(trend|real|safe)/i)) return { go: one }
  if (has(/tell me|alert|notify|watch|let me know|\bwhen\b/i)) {
    const n = t.match(
        /(?:above|below|over|under|hits?|reach(?:es)?|breaks?|at|to|past)\s*\$?([\d][\d,]*\.?\d*)\s*(k)?/i,
      ),
      v = n ? +n[1].replace(/,/g, '') * (n[2] ? 1e3 : 1) : 0,
      b = one.bars.slice(-21, -1),
      low = has(/below|under|drops?|falls?/i),
      at =
        v > 0
          ? v
          : low
            ? Math.min(...b.map((x) => x.l), one.p * 0.997)
            : Math.max(...b.map((x) => x.h), one.p * 1.003),
      d = at >= one.p ? 1 : -1
    return {
      spec: { k: 'watch', ms: [one.id], at: +at.toFixed(one.dp), d, gap: Math.abs(at / one.p - 1) },
      why: v ? '' : `I set the level at the 20-bar ${d > 0 ? 'high' : 'low'}.`,
    }
  }
  if (has(/\brisk|position siz|how (big|much|many)|size\b/i)) {
    const n = t.match(/([\d.]+)\s*%/)
    return { spec: { k: 'size', ms: [one.id], risk: n ? +n[1] : 1, away: 2 } }
  }
  if (has(/correlat|together|in step|linked/i)) return { spec: { k: 'corr', ms: ids(2) } }
  if (has(/heat ?map|\bmap\b/i)) return { spec: { k: 'heat', cls: c } }
  if (ms.length === 2 && has(/ratio|against|versus|\bvs\b|relative|spread/i))
    return { spec: { k: 'ratio', ms: ids(2) } }
  if (has(/compare|overlay|versus|\bvs\b|against|side by side/i) || ms.length > 2)
    return { spec: { k: 'cmp', ms: ids(2) } }
  if (has(/wild|volatil/i)) return { spec: { k: 'rank', cls: c, by: 'wild' } }
  if (has(/mover|moves|gainer|loser|biggest|rank|\btop\b/i))
    return { spec: { k: 'rank', cls: c, by: 'move' } }
  const old = [
    ['depth', /order book|depth/i],
    ['tape', /\btape\b|trades\b/i],
    ['signals', /signal/i],
    ['notes', /note/i],
    ['stats', /stat/i],
    ['gres', /grid/i],
    ['book', /positions|paper book|account/i],
    ['report', /report/i],
    ['chart', /chart|candle/i],
  ].find((x) => x[1].test(t))
  if (old) return { old: old[0], m: ms[0] }
  return {}
}
const shownMarket = () => LM[shown()[0]?.link || 'a']
function ask(t) {
  t = t.trim().slice(0, 140)
  if (!t || talk[0]?.busy) return
  const a = read(t),
    e = { t, a, busy: 1, i: 0 }
  e.steps = a.spec
    ? [
        'Checked your widgets. None does this',
        `Wrote “${CW[a.spec.k].t(a.spec)}”`,
        'Ran it on the simulated prices',
      ]
    : a.old
      ? ['Checked your widgets', `Found “${DEF[a.old].t}”`]
      : a.go
        ? ['Froze a snapshot of ' + a.go.id, 'Split the question between four Ante workers']
        : ['Checked your widgets']
  talk.unshift(e)
  talk = talk.slice(0, 6)
  askDraw()
  const next = () => {
    if (!talk.includes(e)) return
    if (++e.i < e.steps.length) {
      askDraw()
      setTimeout(next, still ? 80 : 720)
      return
    }
    e.busy = 0
    if (a.go) sendSwarm(a.go)
    askDraw()
  }
  setTimeout(next, still ? 80 : 720)
}
function sendSwarm(m) {
  const g = shown()[0]?.link || 'a'
  question = QS[0]
  setMarket(g, m)
  for (const t of ['swarm', 'report'])
    if (!shown().some((w) => w.type === t)) {
      const id = addWidget(t)
      ws().wid[id].link = g
    }
  save()
  startRun(m, g)
}
function askDraw() {
  const P = $('#askp')
  if (P.hidden) return
  const had = $('#askq')?.value || '',
    foc = document.activeElement?.id === 'askq'
  P.innerHTML = `<h2>${ANTE}Ask Ante<span class="grow"></span><button class="btn" data-ask="shut">Done</button></h2><form><input id="askq" aria-label="Describe a widget" placeholder="Describe a widget" maxlength="140" autocomplete="off" value="${esc(had)}"><button class="btn pri">Ask</button></form>
  ${talk
    .map(
      (e, i) =>
        `<div class="ex"><p class="you">${esc(e.t)}</p><ul>${e.steps
          .slice(0, e.i + 1)
          .map((x, j) => `<li class="${j < e.i || !e.busy ? 'ok' : ''}">${esc(x)}</li>`)
          .join(
            '',
          )}</ul>${e.busy ? '' : e.a.spec ? `<div class="card" data-pv="${i}"><b>${esc(CW[e.a.spec.k].t(e.a.spec))}</b><div class="pv">${DEF.custom.html({ spec: e.a.spec })}</div></div>${e.a.why ? `<p class="empty">${e.a.why}</p>` : ''}<div class="row2">${e.done ? `<p class="empty">${e.done}</p>` : `<button class="btn pri" data-ask="add" data-i="${i}">Add to workspace</button><button class="btn" data-ask="no" data-i="${i}">Discard</button>`}</div>` : e.a.old ? `<div class="row2">${e.done ? `<p class="empty">${e.done}</p>` : `<button class="btn pri" data-ask="add" data-i="${i}">Add ${DEF[e.a.old].t.toLowerCase()}</button>`}</div>` : e.a.go ? '<p class="empty">The swarm is working. Its report opens on your desk.</p>' : '<p class="empty">This demo can\'t build that one. Try a heatmap, a comparison, a ratio, a price watch, a position size or a swarm.</p>'}</div>`,
    )
    .join('')}
  <div class="chips">${TRY.filter((x) => !talk.some((e) => e.t === x))
    .slice(0, talk.length ? 3 : 6)
    .map((x) => `<button data-try="${esc(x)}">${esc(x)}</button>`)
    .join('')}</div><p class="empty">Ante proposes, you decide what goes on the desk.</p>`
  if (foc) $('#askq').focus()
  askPaint()
}
const askPaint = () => {
  if (!$('#askp').hidden)
    for (const c of $$('#askp [data-pv]')) {
      const e = talk[c.dataset.pv]
      if (e?.a.spec) CW[e.a.spec.k].paint(e.a.spec, c)
    }
}
const askOpen = (on) => {
  if (on) shelf(false)
  $('#askp').hidden = !on
  $('#askb').setAttribute('aria-expanded', on)
  askDraw()
  arrange()
  if (on && stacked) $('#win').scrollIntoView({ block: 'start' })
}
$('#askb').innerHTML = ANTE + '<span>Ask Ante</span>'
$('#askb').onclick = () => askOpen($('#askp').hidden)
$('#askp').onsubmit = (e) => {
  e.preventDefault()
  const v = $('#askq').value
  $('#askq').value = ''
  ask(v)
}
$('#askp').oninput = (e) => {
  const x = e.target,
    c = x.closest('[data-pv]')
  if (c && x.dataset.rk) {
    talk[c.dataset.pv].a.spec[x.dataset.rk] = Math.max(0, +x.value || 0)
    askPaint()
  }
}
$('#askp').onclick = (e) => {
  const b = e.target.closest('button')
  if (!b) return
  const d = b.dataset
  if (d.try) return ask(d.try)
  if (d.ask === 'shut') return askOpen(false)
  const x = talk[d.i]
  if (!x) return
  if (d.ask === 'no') {
    talk.splice(d.i, 1)
    return askDraw()
  }
  if (d.ask === 'add') {
    if (stacked) askOpen(false)
    if (x.a.spec) {
      edit(() => {
        S.made = [
          x.a.spec,
          ...(S.made || []).filter((y) => CW[y.k].t(y) !== CW[x.a.spec.k].t(x.a.spec)),
        ].slice(0, 8)
      })
      undo.pop()
      addWidget('custom', undefined, undefined, x.a.spec)
    } else {
      const id = addWidget(x.a.old)
      if (x.a.m) setMarket(ws().wid[id].link, x.a.m)
    }
    x.done = 'Added to your workspace.'
    askDraw()
  }
}
// ---- Clock
let sync = () => {}
const weather = (k) => {
  mood = k
  sync()
}
const face = (p) =>
  `<i class="face" style="background:${p.hue}">${esc(p.name.trim()[0] || '?').toUpperCase()}</i>`
function proBar() {
  $('#pro').innerHTML = `${face(pro)}<span>${esc(pro.name)}</span>`
  $('#pro').setAttribute('aria-label', 'Profile: ' + pro.name)
  $('#pros').innerHTML =
    pros
      .map(
        (p, i) =>
          `<button data-p="${i}" aria-pressed="${p === pro}">${face(p)}<b>${esc(p.name)}</b><span>${p.cls}, ${usd(p.bal).replace('.00', '')} on paper, stops ${p.habit}× range</span></button>`,
      )
      .join('') +
    `<form><input id="pname" aria-label="Name for this profile" maxlength="18" value="${esc(pro.name)}"><button class="btn">Rename</button></form><div class="row2"><button class="btn" data-newp>New profile</button>${pros.length > 1 ? '<button class="btn" data-delp>Delete this one</button>' : ''}</div>`
}
const swapPro = (p) => {
  enter(p)
  openWs(S.at)
  proBar()
  paint()
}
const prosOpen = (on) => {
  $('#pros').hidden = !on
  $('#pro').setAttribute('aria-expanded', on)
  if (on) proBar()
}
$('#pro').onclick = () => prosOpen($('#pros').hidden)
$('#pros').onclick = (e) => {
  const b = e.target.closest('button')
  if (!b) return
  if (b.dataset.p != null) {
    const p = pros[b.dataset.p]
    prosOpen(false)
    if (p !== pro) swapPro(p)
  }
  if ('newp' in b.dataset) {
    const n = pros.length,
      p = mkPro(0, 'Profile ' + (n + 1), ['#8A56D8', '#C2447A', '#B8860B', '#2F8C9C'][n % 4])
    pros.push(p)
    swapPro(p)
    prosOpen(true)
    $('#pname').focus()
    $('#pname').select()
  }
  if ('delp' in b.dataset) {
    const p = pro
    swapPro(pros.find((q) => q !== p))
    pros = pros.filter((q) => q !== p)
    books.delete(p)
    save()
    prosOpen(true)
  }
}
$('#pros').onsubmit = (e) => {
  e.preventDefault()
  pro.name = $('#pname').value.trim() || pro.name
  save()
  prosOpen(false)
  proBar()
}
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#pros,#pro')) prosOpen(false)
})
function paint() {
  for (const w of shown()) {
    const el = node(w.id),
      d = DEF[w.type]
    if (el && !el.hidden && d.paint && w.type !== 'gres') d.paint(w, el)
  }
  askPaint()
}
let last = 0,
  n = 0,
  wide = 0
function loop(now) {
  if (now - last > 260) {
    last = now
    n++
    for (const m of M) {
      const q = m.p
      if (n % 14 === 0) open(m)
      tickM(m)
      ;(m.tape ||= []).unshift({
        p: m.p,
        s: m.p >= q ? 1 : -1,
        q: ((m.r() * 1800) / m.p + 0.01).toFixed(m.p > 50 ? 2 : 0),
      })
      m.tape.length = Math.min(60, m.tape.length)
    }
    for (const p of [...pos]) if ((p.m.p - p.stop) * p.side <= 0) close(p, 'stopped out')
    paint()
  }
  runTick(now)
  if (rev < 1 || n % 8 === 0) {
    rev = Math.min(1, rev + 0.018)
    for (const w of shown()) if (w.type === 'gres') gridChart(node(w.id))
  }
  requestAnimationFrame(loop)
}
new ResizeObserver(() => {
  const k = $('#win').clientWidth + 'x' + (stacked ? 0 : lay.clientHeight)
  if (k !== wide) {
    wide = k
    arrange()
  }
}).observe($('#win'))
// ---- Tour
const mid = (sel, x = 0.5, y = 0.5) => {
  const b = (typeof sel === 'string' ? $(sel) : sel).getBoundingClientRect()
  return [b.left + b.width * x, b.top + b.height * y]
}
const haul = (o, sel, x, y) => async (el, move, live) => {
  const a = mid(el),
    b = mid(sel, x, y)
  dragStart(o(), ...a)
  move(...b)
  for (let i = 1; i <= 12; i++) {
    await new Promise((r) => setTimeout(r, 62))
    if (!live()) return
    const k = i / 12
    dragMove(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k)
  }
  await new Promise((r) => setTimeout(r, 450))
  if (live()) dragEnd()
}
const idOf = (t) => {
  const w = shown().find((w) => w.type === t)
  return { id: w.id, type: t }
}
const guide = () => {
  pros = [...PRO.map((_, i) => mkPro(i)), ...pros.filter((p) => !PRO.some((q) => q[0] === p.name))]
  enter(pros[0])
  proBar()
  run = null
  talk = []
  weather('Calm')
  shelf(false)
  askOpen(false)
  openWs(0)
  tour([
    {
      at: '.wg.ticket .hd b',
      say: 'Every pane moves. Drag it by the header.',
      run: haul(() => idOf('ticket'), '.wg.markets', stacked ? 0.5 : 0.5, stacked ? 0.1 : 0.8),
      hold: 2400,
    },
    {
      at: '.wg.chart .hd b',
      say: 'Drop it on any side, or in the middle to swap.',
      run: haul(() => idOf('chart'), '.wg.book', 0.5, stacked ? 0.9 : 0.9),
      hold: 2400,
    },
    ...(stacked
      ? []
      : [
          {
            at: '.gut.v',
            say: 'Pull a gap to resize.',
            run: async (el, move, live) => {
              const g = el.g,
                a = g.n.r,
                [x, y] = mid(el)
              move(x + g.w * 0.14, y)
              $('#win').classList.add('live')
              for (let i = 1; i <= 14; i++) {
                await new Promise((r) => setTimeout(r, 45))
                if (!live()) break
                ratio(g, a + (0.14 * i) / 14)
                arrange()
              }
              $('#win').classList.remove('live')
              save()
            },
          },
        ]),
    { at: '#add', say: 'Need something else? Open the widgets.' },
    {
      at: '[data-add=depth]',
      say: 'Place one exactly where you want it.',
      run: stacked ? undefined : haul(() => ({ type: 'depth' }), '#lay', 0.995, 0.5),
      hold: 2400,
    },
    ...(stacked
      ? []
      : [{ at: '#shelf [data-close]', say: 'Panes with the same color dot share a market.', hold: 1500 }]),
    { at: '#askb', say: "Want a widget that doesn't exist? Ask Ante.", hold: 1100 },
    {
      at: '#askq',
      say: 'Say what you need.',
      run: async (el, move, live) => {
        const t = 'Heatmap of the top crypto'
        for (let i = 1; i <= t.length; i++) {
          await new Promise((r) => setTimeout(r, 42))
          if (!live()) return
          $('#askq').value = t.slice(0, i)
        }
        $('#askq').value = ''
        ask(t)
      },
      hold: 3300,
    },
    { at: '[data-ask=add]', say: 'Ante built it. Look it over, then add it.', hold: 2500 },
    ...(stacked ? [] : [{ at: '[data-ask=shut]', say: 'It now lives with your other widgets.', hold: 1300 }]),
    { at: '[data-cls=Stocks]', say: 'Switch to stocks, ETFs, indices and more.', hold: 1900 },
    { at: '[data-w="1"]', say: 'Signals has its own workspace.', hold: 1500 },
    { at: '.sgn:nth-child(3)', say: 'Pick a signal to see it on the chart.', hold: 2600 },
    { at: '[data-w="3"]', say: 'Each job can have its own workspace.', hold: 1300 },
    { at: '[data-do=run]', say: 'Send a swarm of Ante workers to check the trend.', hold: 5400 },
    { at: '.report .verdict', say: 'It comes back with a report.', run: null, hold: 2400 },
    { at: '#pro', say: 'Your profile keeps its own desk and account.', hold: 1500 },
    { at: '[data-p="1"]', say: 'Switch, and everything changes with it.', hold: 2800 },
  ])
}
$('#tourb').onclick = guide
const jump = (name, h, ic) => ({
    name: name + ' workspace',
    icon: ic,
    run: () => {
      const i = S.ws.findIndex((w) => w.name === name)
      i < 0 ? create(name) : openWs(i)
    },
    on: () => ws().name === name,
  }),
  Wm = (k, h, ic) => ({ name: k + ' market', h, icon: ic, run: () => weather(k), on: () => mood === k })
sync = dock([
  jump('Trading', 0, DEF.chart.ic),
  jump('Order flow', 0, DEF.depth.ic),
  jump('Research', 0, 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16 16l5 5'),
  jump('Signals', 0, DEF.signals.ic),
  jump('Grid', 0, DEF.gres.ic),
  null,
  Wm('Calm', 200, 'M3 9c3-3 6 3 9 0s6 3 9 0M3 15c3-3 6 3 9 0s6 3 9 0'),
  Wm('Rally', 145, 'M4 18 10 11l4 4 6-9M15 6h5v5'),
  Wm('Slide', 14, 'M4 6l6 7 4-4 6 9M15 18h5v-5'),
  Wm('Storm', 265, 'M13 3 5 14h6l-1 7 8-11h-6z'),
  null,
  { name: 'Watch the tour', tour: 1, icon: 'M8 5l11 7-11 7z', run: guide },
])
setClass(pro.cls)
bal = pro.bal
habit = pro.habit
cash = bal
for (const g in TK) {
  TK[g].size = ''
  setStop(g)
}
{
  const m = LM.b
  file(m, QS[1], study(m, QS[1]), clock(42))
  const k = LM.a
  file(k, QS[0], study(k, QS[0]), clock(9))
}
proBar()
arrange()
tabs()
weather('Calm')
requestAnimationFrame(loop)
