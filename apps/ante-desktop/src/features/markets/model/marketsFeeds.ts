/**
 * Typed, validated views of the `ante-markets` MCP tool answers.
 *
 * Every number shown in the Markets view comes through these parsers from a
 * live tool call. A section or feed that cannot be parsed becomes an explicit
 * `unavailable` state; nothing is defaulted, cached or invented here.
 */

export type Feed<T> =
  | { status: "loading" }
  | { status: "ready"; data: T; fetchedAt: number }
  | { status: "unavailable"; error: string };

export type Section<T> =
  | { status: "ready"; data: T }
  | { status: "unavailable"; error: string }
  /** The section was not requested. */
  | { status: "absent" };

export type MarketRow = {
  coin: string;
  price: number | null;
  mark: number | null;
  /** Fraction: -0.02 is -2%. */
  change24h: number | null;
  /** Hourly funding rate as a fraction. */
  funding: number | null;
  openInterestUsd: number | null;
  volume24h: number | null;
  maxLeverage: number | null;
  /** Spot index price, when the server sent it. */
  oracle?: number | null;
  /** Open interest in coins, when the server sent it. */
  openInterest?: number | null;
};

export type MarketStats = MarketRow & {
  fundingRegime: string | null;
  fundingAprPct: number | null;
};

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null };
export type BookLevel = { px: number; sz: number; n: number };
export type Book = { bids: BookLevel[]; asks: BookLevel[]; time: number | null };
export type Trade = { side: "buy" | "sell"; px: number; sz: number; time: number; tid?: number };
export type FundingSettlement = { time: number; rate: number; premium: number | null };
export type Funding = {
  hours: number;
  settlements: FundingSettlement[];
  latestRate: number | null;
  meanRate: number | null;
  regime: string | null;
};

export type MarketDetail = {
  coin: string;
  fetchedAt: number;
  stats: Section<MarketStats>;
  candles: Section<{ interval: string; candles: Candle[] }>;
  book: Section<Book>;
  trades: Section<Trade[]>;
  funding: Section<Funding>;
};

export type DetailSection = "stats" | "candles" | "book" | "trades" | "funding";
export const CANDLE_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;
/** Milliseconds per candle interval. */
export const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};
export type CandleInterval = (typeof CANDLE_INTERVALS)[number];

const COIN = /^[A-Za-z0-9@:._-]{1,32}$/;
export const isCoin = (value: unknown): value is string =>
  typeof value === "string" && COIN.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const orNull = (value: unknown): number | null => (finite(value) ? value : null);

export class FeedError extends Error {}

function parseJson(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FeedError("The markets server returned something that is not JSON.");
  }
  if (!isRecord(value)) throw new FeedError("The markets server returned an unexpected answer.");
  return value;
}

/** Server timestamp (`fetchedAt`); a feed without one is not trusted as live. */
function fetchedAtOf(root: Record<string, unknown>): number {
  const at = typeof root.fetchedAt === "string" ? Date.parse(root.fetchedAt) : NaN;
  if (!Number.isFinite(at)) throw new FeedError("The markets answer had no timestamp.");
  return at;
}

/** A tool error arrives as JSON `{status, error}` or plain text. */
export function describeToolError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.error === "string") return parsed.error;
  } catch {
    /* plain text */
  }
  return raw.trim() || "The markets server did not answer.";
}

function parseRow(raw: unknown): MarketRow | null {
  if (!isRecord(raw) || !isCoin(raw.coin)) return null;
  return {
    coin: raw.coin,
    price: orNull(raw.price),
    mark: orNull(raw.mark),
    change24h: orNull(raw.change24h),
    funding: orNull(raw.funding),
    openInterestUsd: orNull(raw.openInterestUsd),
    volume24h: orNull(raw.volume24h),
    maxLeverage: orNull(raw.maxLeverage),
    oracle: orNull(raw.oracle),
    openInterest: orNull(raw.openInterest),
  };
}

export function parseMarkets(text: string): { markets: MarketRow[]; fetchedAt: number } {
  const root = parseJson(text);
  if (!Array.isArray(root.markets)) throw new FeedError("The markets list was missing.");
  const markets = root.markets.flatMap((raw) => parseRow(raw) ?? []);
  if (root.markets.length > 0 && markets.length === 0) {
    throw new FeedError("The markets list had no readable rows.");
  }
  return { markets, fetchedAt: fetchedAtOf(root) };
}

function parseCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) throw new FeedError("candles");
  return raw.flatMap((c): Candle[] =>
    isRecord(c) && finite(c.t) && finite(c.o) && finite(c.h) && finite(c.l) && finite(c.c)
      ? [{ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: orNull(c.v) }]
      : [],
  );
}

function parseLevels(raw: unknown): BookLevel[] {
  if (!Array.isArray(raw)) throw new FeedError("book");
  return raw.flatMap((l): BookLevel[] =>
    isRecord(l) && finite(l.px) && finite(l.sz) ? [{ px: l.px, sz: l.sz, n: finite(l.n) ? l.n : 0 }] : [],
  );
}

function parseTrades(raw: unknown): Trade[] {
  if (!Array.isArray(raw)) throw new FeedError("trades");
  return raw.flatMap((t): Trade[] =>
    isRecord(t) && (t.side === "buy" || t.side === "sell") && finite(t.px) && finite(t.sz) && finite(t.time)
      ? [{ side: t.side, px: t.px, sz: t.sz, time: t.time, ...(finite(t.tid) ? { tid: t.tid } : {}) }]
      : [],
  );
}

function parseFunding(raw: unknown): Funding {
  if (!isRecord(raw) || !Array.isArray(raw.settlements)) throw new FeedError("funding");
  const settlements = raw.settlements.flatMap((s): FundingSettlement[] =>
    isRecord(s) && finite(s.time) && finite(s.rate)
      ? [{ time: s.time, rate: s.rate, premium: orNull(s.premium) }]
      : [],
  );
  return {
    hours: finite(raw.hours) ? raw.hours : 0,
    settlements,
    latestRate: orNull(raw.latestRate),
    meanRate: orNull(raw.meanRate),
    regime: typeof raw.regime === "string" ? raw.regime : null,
  };
}

function parseStats(raw: unknown): MarketStats {
  const row = parseRow(raw);
  if (!row || !isRecord(raw)) throw new FeedError("stats");
  return {
    ...row,
    fundingRegime: typeof raw.fundingRegime === "string" ? raw.fundingRegime : null,
    fundingAprPct: orNull(raw.fundingAprPct),
  };
}

function section<T>(raw: unknown, parse: (raw: unknown) => T): Section<T> {
  if (raw === undefined) return { status: "absent" };
  if (isRecord(raw) && raw.status === "unavailable") {
    return {
      status: "unavailable",
      error: typeof raw.error === "string" ? raw.error : "This feed is unavailable.",
    };
  }
  try {
    return { status: "ready", data: parse(raw) };
  } catch {
    return { status: "unavailable", error: "The markets server returned unreadable data for this feed." };
  }
}

export function parseMarketDetail(text: string, coin: string): MarketDetail {
  const root = parseJson(text);
  if (root.coin !== coin) throw new FeedError("The answer was for a different market.");
  const candlesRaw = root.candles;
  return {
    coin,
    fetchedAt: fetchedAtOf(root),
    stats: section(root.stats, parseStats),
    candles: section(candlesRaw, (raw) => {
      if (!isRecord(raw) || typeof raw.interval !== "string") throw new FeedError("candles");
      return { interval: raw.interval, candles: parseCandles(raw.candles) };
    }),
    book: section(root.book, (raw) => {
      if (!isRecord(raw)) throw new FeedError("book");
      return { bids: parseLevels(raw.bids), asks: parseLevels(raw.asks), time: orNull(raw.time) };
    }),
    trades: section(root.trades, parseTrades),
    funding: section(root.funding, parseFunding),
  };
}

export type SignalsResult = {
  coin: string;
  fetchedAt: number;
  status: "signals" | "suppressed";
  reason?: string;
  currentPrice?: number;
  levels: number[];
  candles: Candle[];
  tiles: { label: string; value: string }[];
  warnings: string[];
};

export function parseSignals(text: string): SignalsResult {
  const root = parseJson(text);
  if (!isCoin(root.coin)) throw new FeedError("The signals answer had no market.");
  const status = root.status === "signals" ? "signals" : root.status === "suppressed" ? "suppressed" : null;
  if (!status) throw new FeedError("The signals answer had no status.");
  const blocks = Array.isArray(root.blocks) ? root.blocks.filter(isRecord) : [];
  const chart = blocks.find((b) => b.kind === "grid-chart");
  const stats = blocks.find((b) => b.kind === "stats");
  const card = blocks.find((b) => b.kind === "action-card");
  const levels = chart && Array.isArray(chart.gridLevels) ? chart.gridLevels.filter(finite) : [];
  const tiles =
    stats && Array.isArray(stats.tiles)
      ? stats.tiles.flatMap((t) =>
          isRecord(t) && typeof t.label === "string" && typeof t.value === "string"
            ? [{ label: t.label, value: t.value }]
            : [],
        )
      : [];
  const warnings =
    card && Array.isArray(card.rows)
      ? card.rows.flatMap((r) =>
          isRecord(r) && r.state === "warn" && typeof r.label === "string" ? [r.label] : [],
        )
      : [];
  return {
    coin: root.coin,
    fetchedAt: fetchedAtOf(root),
    status,
    ...(typeof root.reason === "string" ? { reason: root.reason } : {}),
    ...(chart && finite(chart.currentPrice) ? { currentPrice: chart.currentPrice } : {}),
    levels,
    candles: chart ? parseCandles(chart.candles) : [],
    tiles,
    warnings,
  };
}

export type SimulationResult = {
  capital: number;
  status: string;
  reason: string | null;
  netReturnPct: number | null;
  closeoutEquity: number | null;
  fees: number | null;
  funding: number | null;
  maxDrawdownPct: number | null;
  filledCount: number | null;
  equityCurve: number[];
  warnings: string[];
};

export type Simulation = {
  fetchedAt: number;
  labelled: string;
  market: string;
  hours: number;
  fidelity: string | null;
  results: SimulationResult[];
  notes: string[];
};

export function parseSimulation(text: string): Simulation {
  const root = parseJson(text);
  if (root.kind !== "simulation" || !Array.isArray(root.results)) {
    throw new FeedError("The simulation answer was not readable.");
  }
  const config = isRecord(root.config) ? root.config : {};
  const window = isRecord(root.window) ? root.window : {};
  const dataset = isRecord(root.dataset) ? root.dataset : {};
  const strings = (raw: unknown) =>
    Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
  const results = root.results.flatMap((r): SimulationResult[] => {
    if (!isRecord(r) || !finite(r.capital) || typeof r.status !== "string") return [];
    return [
      {
        capital: r.capital,
        status: r.status,
        reason: typeof r.reason === "string" ? r.reason : null,
        netReturnPct: orNull(r.netReturnPct),
        closeoutEquity: orNull(r.closeoutEquity),
        fees: orNull(r.fees),
        funding: orNull(r.funding),
        maxDrawdownPct: orNull(r.maxDrawdownPct),
        filledCount: orNull(r.filledCount),
        equityCurve: Array.isArray(r.equityCurve)
          ? r.equityCurve.flatMap((p) => {
              const value = Array.isArray(p) ? p[1] : isRecord(p) ? (p.equity ?? p.e) : p;
              return finite(value) ? [value] : [];
            })
          : [],
        warnings: strings(r.warnings),
      },
    ];
  });
  return {
    fetchedAt: fetchedAtOf(root),
    labelled: typeof root.labelled === "string" ? root.labelled : "Modeled replay.",
    market: typeof config.market === "string" ? config.market : "",
    hours: finite(window.hours) ? window.hours : 0,
    fidelity: typeof dataset.fidelity === "string" ? dataset.fidelity : null,
    results,
    notes: strings(root.notes),
  };
}

export type StrategySummary = { id: string; name: string; market: string | null; updatedAt: string | null };

export function parseStrategyList(text: string): StrategySummary[] {
  const root = parseJson(text);
  if (!Array.isArray(root.strategies)) throw new FeedError("The strategy list was missing.");
  return root.strategies.flatMap((s): StrategySummary[] =>
    isRecord(s) && typeof s.id === "string" && typeof s.name === "string"
      ? [
          {
            id: s.id,
            name: s.name,
            market: typeof s.market === "string" ? s.market : null,
            updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : null,
          },
        ]
      : [],
  );
}
