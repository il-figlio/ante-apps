import { coinLabel } from "../model/tickers";
import type { Book, BookLevel, Candle, FundingSettlement, MarketStats, Trade } from "../model/marketsFeeds";
import {
  FUNDING_BASELINE,
  HOURS_PER_YEAR,
  ago,
  aprOf,
  formatAmount,
  formatFundingApr,
  formatFundingRate,
  formatPercent,
  formatPrice,
  formatShare,
  formatUsd,
  fundingDelta,
  fundingRegime,
  fundingTone,
  signTone,
  type Tone,
} from "../model/marketsFormat";

/**
 * Pure builders for the market detail tabs, after Spotlight's
 * `hyperliquid-markets.mjs` (overview :450-560, book :663-689, trades
 * :697-759, funding :645-655). Every value derives from the live answer.
 */

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const mean = (list: readonly number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

export const BOOK_DEPTH = 10;
export const BOOK_STALE_MS = 15_000;
export const LARGE_TRADE_SHARE = 0.00005;
export const LARGE_TRADE_FLOOR = 10_000;
export const FLOW_MINUTES = 10;
export const FLOW_SLICES = 6;
export const FLOW_LOG_MAX = 5000;

export type Tile = {
  id: string;
  label: string;
  value: string;
  /** What ⌘C or a click copies: full precision, unformatted; null = nothing to copy. */
  raw: string | null;
  detail?: string;
  tone?: Tone;
  delta?: { text: string; tone: Tone } | null;
  denominator?: string;
};

const tile = (
  id: string,
  label: string,
  value: string,
  raw: number | string | null | undefined,
  extra: Omit<Tile, "id" | "label" | "value" | "raw"> = {},
): Tile => ({
  id,
  label,
  value,
  raw: raw === null || raw === undefined || (typeof raw === "number" && !Number.isFinite(raw)) ? null : String(raw),
  ...extra,
});

// ─── Overview ────────────────────────────────────────────────────────────────
/** 24h low/high from hourly candles, widened by the live price. */
export function dayRange(candles: readonly Candle[] | null, price: number | null): { low: number; high: number } | null {
  const rows = (candles ?? []).filter((c) => finite(c.c));
  if (!rows.length) return null;
  let low = Math.min(...rows.map((c) => c.l));
  let high = Math.max(...rows.map((c) => c.h));
  if (finite(price)) {
    low = Math.min(low, price);
    high = Math.max(high, price);
  }
  return high > low ? { low, high } : null;
}

/** The eight Overview tiles: price, change, mark, oracle, funding, open interest, volume, 24h range. */
export function overviewTiles(coin: string, stats: MarketStats | null, day: readonly Candle[] | null): Tile[] {
  const m: Partial<MarketStats> = stats ?? {};
  const price = m.price ?? null;
  const change = m.change24h ?? null;
  const prev = finite(price) && finite(change) ? price / (1 + change) : null;
  const oracle = m.oracle ?? null;
  const mark = m.mark ?? null;
  const basis = finite(mark) && finite(oracle) && oracle ? (mark / oracle - 1) * 10000 : null;
  const range = dayRange(day, price);
  const position = range && finite(price) ? (price - range.low) / (range.high - range.low) : null;
  const oiCoins = m.openInterest ?? null;
  return [
    tile("price", "Price", formatPrice(price), price, { detail: "mid" }),
    tile("change", "24h change", formatPercent(change), finite(change) ? change * 100 : null, {
      detail: prev ? `from ${formatPrice(prev)}` : "",
      tone: signTone(change),
    }),
    tile("mark", "Mark", formatPrice(mark), mark, {
      detail: basis === null ? "" : `${basis >= 0 ? "+" : ""}${basis.toFixed(1)} bps vs oracle`,
    }),
    tile("oracle", "Oracle", formatPrice(oracle), oracle, { detail: "spot index" }),
    tile("funding", "Funding", `${formatFundingApr(m.funding)} APR`, m.funding, {
      detail: formatFundingRate(m.funding),
      tone: fundingTone(m.funding),
      delta: fundingDelta(m.funding),
    }),
    tile("oi", "Open interest", formatUsd(m.openInterestUsd), m.openInterestUsd, {
      detail: finite(oiCoins) ? `${formatAmount(Math.round(oiCoins))} ${coinLabel(coin)}` : "",
    }),
    tile("volume", "24h volume", formatUsd(m.volume24h), m.volume24h, {
      detail:
        finite(m.volume24h) && finite(m.openInterestUsd) && m.openInterestUsd > 0
          ? `${(m.volume24h / m.openInterestUsd).toFixed(1)}× open interest`
          : "",
    }),
    tile(
      "range",
      "24h range",
      range ? `${formatPrice(range.low)} – ${formatPrice(range.high)}` : "—",
      range ? `${range.low}-${range.high}` : null,
      {
        detail: position === null ? "" : `at ${formatShare(position)} of range`,
        tone: position === null ? undefined : position >= 0.85 ? "up" : position <= 0.15 ? "down" : undefined,
      },
    ),
  ];
}

export type Insight = { label: string; detail: string; tone: Tone };

export function marketInsights(input: {
  stats: MarketStats | null;
  day: readonly Candle[] | null;
  book: Book | null;
  trades: readonly Trade[] | null;
  now: number;
}): Insight[] {
  const m: Partial<MarketStats> = input.stats ?? {};
  const out: (Insight | null)[] = [];
  const range = dayRange(input.day, m.price ?? null);
  if (range && finite(m.price)) {
    const position = Math.min(1, Math.max(0, (m.price - range.low) / (range.high - range.low)));
    const detail = `24h low ${formatPrice(range.low)} · high ${formatPrice(range.high)} · ${((range.high / range.low - 1) * 100).toFixed(1)}% wide`;
    out.push(
      position >= 0.85
        ? { label: `Near the 24h high · ${formatShare(position)} of range`, detail, tone: "up" }
        : position <= 0.15
          ? { label: `Near the 24h low · ${formatShare(position)} of range`, detail, tone: "down" }
          : { label: `Mid-range · ${formatShare(position)} of the 24h range`, detail, tone: "muted" },
    );
  }
  const closes = (input.day ?? []).map((c) => c.c).filter(finite);
  if (closes.length >= 5) {
    const last = finite(m.price) ? m.price : closes[closes.length - 1];
    const hour = last / closes[closes.length - 2] - 1;
    const four = last / closes[closes.length - 5] - 1;
    const detail = `4h ${formatPercent(four)}${closes.length >= 24 ? ` · 24h ${formatPercent(last / closes[closes.length - 24] - 1)}` : ""} · from hourly closes`;
    out.push(
      Math.abs(hour) < 0.002
        ? { label: `Flat over the last hour · ${formatPercent(hour)}`, detail, tone: "muted" }
        : {
            label: `${hour > 0 ? "Up" : "Down"} ${formatPercent(Math.abs(hour)).replace(/^\+/, "")} in the last hour`,
            detail,
            tone: hour > 0 ? "up" : "down",
          },
    );
  }
  if (finite(m.funding)) {
    const rate = m.funding;
    const apr = formatFundingApr(Math.abs(rate)).replace(/^\+/, "");
    const detail = `${formatFundingRate(rate)} · baseline ${formatFundingRate(FUNDING_BASELINE)}`;
    const regime = fundingRegime(rate);
    out.push(
      regime === "crowded-long"
        ? { label: `Funding ${(rate / FUNDING_BASELINE).toFixed(1)}× baseline · longs pay ≈ ${apr} APR`, detail, tone: "warn" }
        : regime === "shorts-pay"
          ? { label: `Negative funding · shorts pay ≈ ${apr} APR`, detail, tone: "info" }
          : regime === "low"
            ? { label: `Funding below baseline · ≈ ${apr} APR`, detail, tone: "muted" }
            : { label: `Funding at baseline · ≈ ${apr} APR`, detail, tone: "muted" },
    );
  }
  if (finite(m.mark) && finite(m.oracle) && m.oracle) {
    const bps = (m.mark / m.oracle - 1) * 10000;
    out.push(
      Math.abs(bps) < 2
        ? {
            label: `Mark in line with the oracle · ${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bps`,
            detail: `mark ${formatPrice(m.mark)} · oracle ${formatPrice(m.oracle)}`,
            tone: "muted",
          }
        : {
            label: `Mark ${Math.abs(bps).toFixed(1)} bps ${bps > 0 ? "above" : "below"} the oracle`,
            detail: bps > 0 ? "The perp trades at a premium to the spot index" : "The perp trades at a discount to the spot index",
            tone: Math.abs(bps) >= 10 ? "warn" : "muted",
          },
    );
  }
  const d = input.book ? bookDepth(input.book) : null;
  if (d) {
    const share = d.bidShare;
    out.push({
      label: `${share >= 0.5 ? `Bids ${formatShare(share)}` : `Asks ${formatShare(1 - share)}`} of top-${BOOK_DEPTH} depth`,
      detail: `${formatUsd(d.bids)} bids · ${formatUsd(d.asks)} asks${d.spreadBps === null ? "" : ` · spread ${d.spreadBps.toFixed(2)} bps`}`,
      tone: share >= 0.6 ? "up" : share <= 0.4 ? "down" : "muted",
    });
  }
  const prints = aggregateTrades(input.trades ?? []);
  if (prints.length) {
    const threshold = largeTradeThreshold(m.volume24h ?? null);
    const large = prints.filter((t) => t.notional >= threshold);
    if (!large.length) {
      out.push({
        label: `No trade ≥ ${formatUsd(threshold)} in the last ${prints.length} prints`,
        detail: `largest ${formatUsd(Math.max(...prints.map((t) => t.notional)))}`,
        tone: "muted",
      });
    } else {
      const t = large[0];
      out.push({
        label: `${formatUsd(t.notional)} ${t.side} ${ago(input.now - t.time)}`,
        detail: `at ${formatPrice(t.px)} · ${large.length} of the last ${prints.length} prints ≥ ${formatUsd(threshold)}`,
        tone: t.side === "buy" ? "up" : "down",
      });
    }
  }
  if (finite(m.volume24h) && finite(m.openInterestUsd) && m.openInterestUsd > 0) {
    const x = m.volume24h / m.openInterestUsd;
    out.push({
      label: `24h volume ${x.toFixed(1)}× open interest`,
      detail: x >= 3 ? "Heavy turnover: positions are churning" : x <= 0.5 ? "Light turnover: positions are sitting" : "Ordinary turnover",
      tone: "muted",
    });
  }
  return out.filter((x): x is Insight => x !== null);
}

// ─── Book ────────────────────────────────────────────────────────────────────
const bookSide = (levels: readonly BookLevel[], bid: boolean, depth: number) =>
  levels
    .filter((l) => finite(l.px) && l.px > 0 && finite(l.sz) && l.sz > 0)
    .sort((a, b) => (bid ? b.px - a.px : a.px - b.px))
    .slice(0, depth);

export function bookDepth(book: Book, depth = BOOK_DEPTH) {
  const bidLevels = bookSide(book.bids, true, depth);
  const askLevels = bookSide(book.asks, false, depth);
  const side = (levels: BookLevel[]) => levels.reduce((sum, l) => sum + l.px * l.sz, 0);
  const bids = side(bidLevels);
  const asks = side(askLevels);
  if (!(bids > 0) || !(asks > 0)) return null;
  const bestBid = bidLevels[0].px;
  const bestAsk = askLevels[0].px;
  const mid = bestBid / 2 + bestAsk / 2;
  const spreadBps = ((bestAsk - bestBid) / mid) * 10000;
  return { bids, asks, bidShare: bids / (bids + asks), mid, spread: bestAsk - bestBid, spreadBps: finite(spreadBps) ? spreadBps : null };
}

export type BookRow = {
  bid: { px: number; sz: number; total: number; fill: number } | null;
  ask: { px: number; sz: number; total: number; fill: number } | null;
};

/** Paired best-first rows with cumulative size on one scale shared by both sides. */
export function bookTable(book: Book, depth = BOOK_DEPTH) {
  const bids = bookSide(book.bids, true, depth);
  const asks = bookSide(book.asks, false, depth);
  const cumulative = (levels: BookLevel[]) => {
    let total = 0;
    return levels.map((l) => (total += l.sz));
  };
  const bidTotals = cumulative(bids);
  const askTotals = cumulative(asks);
  const largest = Math.max(0, ...bidTotals, ...askTotals);
  const rows: BookRow[] = Array.from({ length: Math.max(bids.length, asks.length) }, (_, i) => ({
    bid: bids[i] ? { px: bids[i].px, sz: bids[i].sz, total: bidTotals[i], fill: largest ? bidTotals[i] / largest : 0 } : null,
    ask: asks[i] ? { px: asks[i].px, sz: asks[i].sz, total: askTotals[i], fill: largest ? askTotals[i] / largest : 0 } : null,
  }));
  const bestBid = bids[0]?.px;
  const bestAsk = asks[0]?.px;
  const mid = finite(bestBid) && finite(bestAsk) ? bestBid / 2 + bestAsk / 2 : null;
  const spread = mid === null ? null : (bestAsk as number) - (bestBid as number);
  const spreadBps = mid && spread !== null ? (spread / mid) * 10000 : null;
  return { rows, largest, mid, spread, spreadBps, bids: bids.length, asks: asks.length };
}

/** "Snapshot · 14:05:09", or "Stale snapshot · …" when older than 15 s. */
export function snapshotStatus(time: number | null, now: number): { text: string; stale: boolean } {
  if (!finite(time) || time <= 0) return { text: "Snapshot time unknown", stale: false };
  const stale = now - time > BOOK_STALE_MS;
  return {
    text: `${stale ? "Stale snapshot" : "Snapshot"} · ${new Date(time).toLocaleTimeString("en-GB", { hour12: false })}`,
    stale,
  };
}

export function bookTiles(book: Book | null): Tile[] {
  const d = book ? bookDepth(book) : null;
  const regime = !d ? "" : d.bidShare >= 0.6 ? "bid-heavy" : d.bidShare <= 0.4 ? "ask-heavy" : "balanced";
  return [
    tile("spread", "Spread", d && d.spreadBps !== null ? `${d.spreadBps.toFixed(2)} bps` : "—", d?.spread ?? null, {
      detail: d ? `${formatPrice(d.spread)} wide` : "",
    }),
    tile("mid", "Mid", formatPrice(d?.mid ?? null), d?.mid ?? null, { detail: "best bid/ask" }),
    tile("bid-depth", "Bid depth", formatUsd(d?.bids ?? null), d?.bids ?? null, {
      detail: `top ${BOOK_DEPTH} levels`,
      tone: d ? "up" : undefined,
    }),
    tile("ask-depth", "Ask depth", formatUsd(d?.asks ?? null), d?.asks ?? null, {
      detail: `top ${BOOK_DEPTH} levels`,
      tone: d ? "down" : undefined,
    }),
    tile("imbalance", "Imbalance", d ? `Bids ${formatShare(d.bidShare)}` : "—", d ? d.bidShare * 100 : null, {
      detail: regime,
      tone: regime === "bid-heavy" ? "up" : regime === "ask-heavy" ? "down" : undefined,
    }),
  ];
}

// ─── Trades ──────────────────────────────────────────────────────────────────
export type Print = { side: "buy" | "sell"; time: number; px: number; sz: number; notional: number; fills: number };

/** Same-side fills with the same timestamp (one taker sweep) become one print, newest first. */
export function aggregateTrades(trades: readonly Trade[]): Print[] {
  const out: Print[] = [];
  for (const t of [...trades].filter((t) => finite(t.px) && finite(t.sz)).sort((a, b) => b.time - a.time)) {
    const last = out[out.length - 1];
    if (last && last.time === t.time && last.side === t.side) {
      last.notional += t.px * t.sz;
      last.sz += t.sz;
      last.fills++;
      last.px = last.notional / last.sz;
    } else {
      out.push({ side: t.side, time: t.time, px: t.px, sz: t.sz, notional: t.px * t.sz, fills: 1 });
    }
  }
  return out;
}

export const largeTradeThreshold = (volume24h: number | null) =>
  Math.max(LARGE_TRADE_FLOOR, finite(volume24h) ? volume24h * LARGE_TRADE_SHARE : 0);

export function tradeTiles(trades: readonly Trade[] | null, volume24h: number | null, now: number): Tile[] {
  const prints = aggregateTrades(trades ?? []);
  const notional = prints.reduce((sum, t) => sum + t.notional, 0);
  const bought = prints.filter((t) => t.side === "buy").reduce((sum, t) => sum + t.notional, 0);
  const threshold = largeTradeThreshold(volume24h);
  const large = prints.filter((t) => t.notional >= threshold);
  const last = prints[0];
  const size = prints.reduce((sum, t) => sum + t.sz, 0);
  const buyShare = notional ? bought / notional : null;
  return [
    tile("buy-share", "Buy share", formatShare(buyShare), buyShare === null ? null : buyShare * 100, {
      detail: notional ? `${formatUsd(bought)} of ${formatUsd(notional)} · ${prints.length} prints` : "",
      tone: buyShare === null ? undefined : buyShare >= 0.6 ? "up" : buyShare <= 0.4 ? "down" : undefined,
    }),
    tile("large-trades", "Large trades", prints.length ? String(large.length) : "—", prints.length ? large.length : null, {
      detail: `≥ ${formatUsd(threshold)} each`,
      tone: large.length ? "warn" : undefined,
      denominator: prints.length ? `/${prints.length}` : "",
    }),
    tile("last-trade", "Last trade", formatPrice(last?.px ?? null), last?.px ?? null, {
      detail: last ? `${last.side} ${formatUsd(last.notional)} · ${ago(now - last.time)}` : "",
      tone: last ? (last.side === "buy" ? "up" : "down") : undefined,
    }),
    tile("vwap", "VWAP", size ? formatPrice(notional / size) : "—", size ? notional / size : null, {
      detail: prints.length ? `last ${prints.length} prints` : "",
    }),
  ];
}

const MINUTE = 60_000;
const tradeKey = (t: Trade) => (t.tid !== undefined ? `t${t.tid}` : `${t.time}|${t.side}|${t.px}|${t.sz}`);

/** Adds polled trades to an in-memory flow log, dropping ones older than the kept minutes. */
export function addToFlowLog(log: Map<string, Trade>, trades: readonly Trade[], now: number, minutes = FLOW_MINUTES) {
  const since = Math.floor(now / MINUTE) * MINUTE - minutes * MINUTE;
  for (const t of trades) {
    if (!finite(t.time) || !finite(t.px) || !finite(t.sz) || t.time < since) continue;
    log.set(tradeKey(t), t);
  }
  for (const [key, t] of log) if (t.time < since) log.delete(key);
  while (log.size > FLOW_LOG_MAX) log.delete(log.keys().next().value as string);
  return log;
}

export type FlowBucket = { start: number; buy: number; sell: number; up: number[]; down: number[]; count: number };

/** One-minute buy/sell buckets, newest first, back to the oldest observed trade. */
export function flowByMinute(trades: readonly Trade[], now: number, minutes = FLOW_MINUTES, slices = FLOW_SLICES): FlowBucket[] {
  const list = trades.filter((t) => finite(t.time) && finite(t.px) && finite(t.sz));
  if (!list.length) return [];
  const current = Math.floor(now / MINUTE) * MINUTE;
  const oldest = Math.floor(Math.min(...list.map((t) => t.time)) / MINUTE) * MINUTE;
  const first = Math.max(current - (minutes - 1) * MINUTE, Math.min(current, oldest));
  const buckets: FlowBucket[] = [];
  for (let start = current; start >= first; start -= MINUTE) {
    buckets.push({ start, buy: 0, sell: 0, up: Array(slices).fill(0), down: Array(slices).fill(0), count: 0 });
  }
  for (const t of list) {
    const i = Math.max(0, (current - Math.floor(t.time / MINUTE) * MINUTE) / MINUTE);
    if (i >= buckets.length) continue;
    const b = buckets[i];
    const notional = t.px * t.sz;
    const slice = Math.min(slices - 1, Math.max(0, Math.floor((t.time - b.start) / (MINUTE / slices))));
    if (t.side === "buy") {
      b.buy += notional;
      b.up[slice] += notional;
    } else {
      b.sell += notional;
      b.down[slice] += notional;
    }
    b.count++;
  }
  return buckets;
}

// ─── Funding ─────────────────────────────────────────────────────────────────
export const FUNDING_WINDOWS = ["24h", "7d"] as const;
export type FundingWindow = (typeof FUNDING_WINDOWS)[number];

/** Settlements in the window: the last 24 for 24h, everything returned (≤ 7 d) for 7d. */
export function fundingWindow(settlements: readonly FundingSettlement[], window: FundingWindow): FundingSettlement[] {
  const all = settlements.filter((s) => finite(s.rate));
  return window === "24h" ? all.slice(-24) : all.slice(-24 * 7);
}

export const settlementApr = (s: FundingSettlement) => Math.round(s.rate * HOURS_PER_YEAR * 1000) / 10;

export function fundingTiles(rate: number | null, settlements: readonly FundingSettlement[]): Tile[] {
  const rates = settlements.filter((s) => finite(s.rate)).map((s) => s.rate);
  const avg24 = mean(rates.slice(-24));
  const avgAll = mean(rates.slice(-24 * 7));
  const positive = rates.filter((r) => r > 0).length;
  const hours = Math.min(rates.length, 24 * 7);
  const detail = (r: number | null) =>
    finite(r) ? `${formatFundingRate(r)} · ${Math.abs(r - FUNDING_BASELINE) < 1e-10 ? "baseline" : `${(r / FUNDING_BASELINE).toFixed(1)}× baseline`}` : "";
  return [
    tile("funding-now", "Current", `${formatFundingApr(rate)} APR`, rate, {
      detail: formatFundingRate(rate),
      tone: fundingTone(rate),
      delta: fundingDelta(rate),
    }),
    tile("funding-24h", "24h average", avg24 === null ? "—" : `${formatFundingApr(avg24)} APR`, avg24, {
      detail: detail(avg24),
      tone: avg24 === null ? undefined : fundingTone(avg24),
    }),
    tile("funding-7d", hours >= 24 * 7 ? "7d average" : `${hours}h average`, avgAll === null ? "—" : `${formatFundingApr(avgAll)} APR`, avgAll, {
      detail: detail(avgAll),
      tone: avgAll === null ? undefined : fundingTone(avgAll),
    }),
    tile("funding-positive", "Hours positive", rates.length ? formatShare(positive / rates.length) : "—", rates.length ? (positive / rates.length) * 100 : null, {
      detail: rates.length ? `${positive} of ${rates.length} h` : "",
    }),
  ];
}

export { aprOf };
