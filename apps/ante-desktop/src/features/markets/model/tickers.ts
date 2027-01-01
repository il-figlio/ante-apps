import { projectKey } from "../../../shared/lib/paths";
import { announceStored, readInPart, storeItem, subscribeStored } from "../../../shared/lib/storedChange";

/**
 * Tickers: one model for what Markets shows and links out to.
 *
 * - A Hyperliquid ticker is a Hyperliquid coin name (`BTC`, `kPEPE`,
 *   `xyz:TSLA`, `@107`). It has live data (price, 24h, sparkline) and can feed
 *   the menu bar.
 * - A TradingView ticker (`NASDAQ:TSLA`) is link-only: stored and opened in the
 *   default browser, never priced here, never in the menu bar (no unofficial
 *   TradingView quote feed in desktop).
 *
 * Display never shows a builder-DEX prefix (`xyz:`). Builder markets render as
 * `TSLA` with a small muted venue chip; k-prefixed markets (price per 1000
 * units) render as `PEPE ×1000`.
 *
 * No network. Persistence takes a `StorageLike`.
 */

export type TickerSource = "hyperliquid" | "tradingview";
export type TickerMarket = "perp" | "spot" | "builder" | "equity" | "fx" | "other";

export type Ticker = {
  /** `hl:<coin>` or `tv:<EXCHANGE:SYMBOL>`; unique per watchlist. */
  id: string;
  source: TickerSource;
  /** The Hyperliquid coin name, or the TradingView `EXCHANGE:SYMBOL`. */
  symbol: string;
  exchange?: string;
  market: TickerMarket;
  /** Plain text for menus, aria labels, notices: `TSLA`, `PEPE ×1000`. Never has a `dex:` prefix. */
  display: string;
  /** The asset name without the ×N suffix: `TSLA`, `PEPE`. */
  name: string;
  /** Small muted chip: the builder venue (`xyz`). */
  venue?: string;
  /** TradingView symbol: the user's override, else a known mapping. Absent when unknown. */
  tvSymbol?: string;
  /** Units per Hyperliquid price unit: 1000 for k-prefixed markets. */
  scale?: number;
  /** True when the TradingView mapping is a best guess. */
  approximate?: boolean;
  /** The user's TradingView symbol for this ticker. */
  tvOverride?: string;
};

// ─── Hyperliquid names ───────────────────────────────────────────────────────

// `/` is allowed for named spot pairs (`PURR/USDC`), as the markets server accepts them.
const HL_COIN = /^[A-Za-z0-9@:._/-]{1,32}$/;
const K_PREFIX = /^k[A-Z0-9]+$/;
const BUILDER = /^([a-z][a-z0-9]{0,15}):(.+)$/;

export const isHlCoin = (value: unknown): value is string => typeof value === "string" && HL_COIN.test(value);

export type HlName = { coin: string; dex: string | null; base: string; scale: number; spot: boolean };

/**
 * Builder-dex (HIP-3) ids: the venues listed at release, plus every dex of a
 * coin this window has parsed (markets list, watchlist, strategies).
 */
const BUILDER_DEXES = new Set(["xyz", "flx", "vntl", "hyna", "km"]);

/** Builder-dex ids known so far, longest first (for prefix stripping). */
export function knownBuilderDexes(): string[] {
  return [...BUILDER_DEXES].sort((a, b) => b.length - a.length);
}

/** Splits a Hyperliquid coin into venue, asset and unit scale. Null when it is not a coin name. */
export function parseHlCoin(coin: string): HlName | null {
  if (!isHlCoin(coin)) return null;
  const builder = BUILDER.exec(coin);
  const dex = builder ? builder[1] : null;
  if (dex) BUILDER_DEXES.add(dex);
  const rest = builder ? builder[2] : coin;
  const spot = !dex && (/^@\d+$/.test(rest) || /^[A-Za-z0-9]{1,16}\/[A-Za-z0-9]{1,16}$/.test(rest));
  const scaled = !spot && K_PREFIX.test(rest);
  return { coin, dex, base: scaled ? rest.slice(1) : rest, scale: scaled ? 1000 : 1, spot };
}

/** The asset's own name: no builder prefix, no k prefix. `xyz:TSLA` → `TSLA`, `kPEPE` → `PEPE`. */
export function assetOf(coin: string): string {
  return parseHlCoin(coin)?.base ?? coin;
}

/** Plain-text label of a Hyperliquid coin. Never contains the `dex:` prefix. */
export function coinLabel(coin: string): string {
  const parsed = parseHlCoin(coin);
  if (!parsed) return coin.replace(/^[a-z][a-z0-9]{0,15}:/, "");
  return parsed.scale === 1000 ? `${parsed.base} ×1000` : parsed.base;
}

// ─── TradingView mapping ─────────────────────────────────────────────────────

/** Perps whose Binance USDⓈ-M contract is the plain `<ASSET>USDT.P`. */
const BINANCE_MAJORS = new Set(
  (
    "BTC ETH SOL BNB XRP DOGE ADA AVAX LINK DOT LTC BCH TRX ATOM UNI NEAR APT ARB OP SUI INJ AAVE FIL ETC XLM HBAR " +
    "TON SEI TIA WLD ENA JUP PENDLE RUNE MKR CRV LDO ONDO FET RENDER IMX STX ALGO ICP"
  ).split(" "),
);

/** Hyperliquid kX markets whose Binance contract is `1000XUSDT` (same unit as Hyperliquid). */
const BINANCE_1000 = new Set(["PEPE", "SHIB", "BONK", "FLOKI", "LUNC", "XEC", "SATS", "RATS", "CAT", "CHEEMS"]);

/** Builder-market equities and macro, by asset name. Exact listings are not approximate. */
const BUILDER_TV: Record<string, { tv: string; approximate?: boolean }> = {
  TSLA: { tv: "NASDAQ:TSLA" },
  NVDA: { tv: "NASDAQ:NVDA" },
  AAPL: { tv: "NASDAQ:AAPL" },
  MSFT: { tv: "NASDAQ:MSFT" },
  GOOGL: { tv: "NASDAQ:GOOGL" },
  GOOG: { tv: "NASDAQ:GOOG" },
  AMZN: { tv: "NASDAQ:AMZN" },
  META: { tv: "NASDAQ:META" },
  AMD: { tv: "NASDAQ:AMD" },
  INTC: { tv: "NASDAQ:INTC" },
  MU: { tv: "NASDAQ:MU" },
  NFLX: { tv: "NASDAQ:NFLX" },
  COIN: { tv: "NASDAQ:COIN" },
  HOOD: { tv: "NASDAQ:HOOD" },
  MSTR: { tv: "NASDAQ:MSTR" },
  PLTR: { tv: "NASDAQ:PLTR" },
  COST: { tv: "NASDAQ:COST" },
  QQQ: { tv: "NASDAQ:QQQ" },
  SPY: { tv: "AMEX:SPY" },
  ORCL: { tv: "NYSE:ORCL" },
  CRCL: { tv: "NYSE:CRCL" },
  BABA: { tv: "NYSE:BABA" },
  TSM: { tv: "NYSE:TSM" },
  GOLD: { tv: "OANDA:XAUUSD", approximate: true },
  SILVER: { tv: "OANDA:XAGUSD", approximate: true },
  EUR: { tv: "FX:EURUSD", approximate: true },
  JPY: { tv: "FX:USDJPY", approximate: true },
  XYZ100: { tv: "NASDAQ:NDX", approximate: true },
  US500: { tv: "SP:SPX", approximate: true },
};

/** `EXCHANGE:SYMBOL`, upper case. Symbols may carry `.`, `!`, `&`, `-` (`BINANCE:BTCUSDT.P`, `CME_MINI:ES1!`). */
const TV_SYMBOL = /^[A-Z0-9_]{1,24}:[A-Z0-9._!&-]{1,32}$/;

/**
 * A TradingView symbol from what a user typed or pasted: `nasdaq:tsla`, or a
 * TradingView chart / symbols URL. Null when it is not recognisable.
 */
export function normalizeTvSymbol(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  let candidate = text;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (!/(^|\.)tradingview\.com$/i.test(url.hostname)) return null;
      const query = url.searchParams.get("symbol");
      const path = /^\/symbols\/([^/]+)\/?/.exec(url.pathname)?.[1];
      candidate = query ?? (path ? path.replace("-", ":") : "");
    } catch {
      return null;
    }
  }
  const upper = candidate.trim().toUpperCase();
  return TV_SYMBOL.test(upper) ? upper : null;
}

const tvChartUrl = (symbol: string) => `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(symbol)}`;

export type TvLink = {
  /** The TradingView symbol, or null when only a search is possible. */
  symbol: string | null;
  url: string;
  /** Show the "approximate" badge. */
  approximate: boolean;
  basis: "override" | "native" | "table" | "derived" | "search";
};

type TvInput = Pick<Ticker, "source" | "symbol" | "tvOverride">;

/**
 * Where to open a ticker on TradingView. Order: the user's override, the
 * ticker's own symbol (TradingView tickers), a table of known builder-market
 * equities, then a derivation (`kPEPE` → `BINANCE:1000PEPEUSDT.P`), then a
 * search by asset name. Anything not exact is flagged approximate.
 */
export function tvSymbolFor(ticker: TvInput | string): TvLink {
  const input: TvInput =
    typeof ticker === "string" ? { source: "hyperliquid", symbol: ticker, tvOverride: undefined } : ticker;
  const override = input.tvOverride ? normalizeTvSymbol(input.tvOverride) : null;
  if (override) return { symbol: override, url: tvChartUrl(override), approximate: false, basis: "override" };
  if (input.source === "tradingview") {
    const native = normalizeTvSymbol(input.symbol);
    if (native) return { symbol: native, url: tvChartUrl(native), approximate: false, basis: "native" };
    return { symbol: null, url: tvChartUrl(input.symbol), approximate: true, basis: "search" };
  }
  const parsed = parseHlCoin(input.symbol);
  if (!parsed || parsed.spot) {
    const query = parsed ? parsed.coin : input.symbol;
    return { symbol: null, url: tvChartUrl(query), approximate: true, basis: "search" };
  }
  const asset = parsed.base.toUpperCase();
  if (parsed.dex) {
    const known = BUILDER_TV[asset];
    if (known) {
      return { symbol: known.tv, url: tvChartUrl(known.tv), approximate: known.approximate === true, basis: "table" };
    }
    return { symbol: null, url: tvChartUrl(asset), approximate: true, basis: "search" };
  }
  if (parsed.scale === 1000) {
    const exact = BINANCE_1000.has(asset);
    const symbol = exact ? `BINANCE:1000${asset}USDT.P` : `BINANCE:${asset}USDT.P`;
    return { symbol, url: tvChartUrl(symbol), approximate: !exact, basis: "derived" };
  }
  const symbol = `BINANCE:${asset}USDT.P`;
  return { symbol, url: tvChartUrl(symbol), approximate: !BINANCE_MAJORS.has(asset), basis: "derived" };
}

// ─── Building tickers ────────────────────────────────────────────────────────

function withTv<T extends Ticker>(ticker: T): T {
  const link = tvSymbolFor(ticker);
  return { ...ticker, ...(link.symbol ? { tvSymbol: link.symbol } : {}), approximate: link.approximate };
}

/** A Hyperliquid ticker for a coin name, or null for an invalid name. */
export function hlTicker(coin: string, tvOverride?: string): Ticker | null {
  const parsed = parseHlCoin(coin);
  if (!parsed) return null;
  const market: TickerMarket = parsed.spot ? "spot" : parsed.dex ? "builder" : "perp";
  const override = tvOverride ? normalizeTvSymbol(tvOverride) : null;
  return withTv({
    id: `hl:${coin}`,
    source: "hyperliquid",
    symbol: coin,
    market,
    display: coinLabel(coin),
    name: parsed.spot ? coin : parsed.base,
    ...(parsed.dex ? { venue: parsed.dex } : {}),
    ...(parsed.scale !== 1 ? { scale: parsed.scale } : {}),
    ...(override ? { tvOverride: override } : {}),
  });
}

const EQUITY_EXCHANGES = new Set(["NASDAQ", "NYSE", "AMEX", "NYSEARCA", "NYSEAMERICAN", "BATS", "TSX", "LSE", "XETR", "EURONEXT", "HKEX", "TSE", "ASX"]);
const FX_EXCHANGES = new Set(["FX", "FX_IDC", "OANDA", "FOREXCOM", "SAXO", "PEPPERSTONE", "CAPITALCOM"]);

/** A link-only TradingView ticker from `EXCHANGE:SYMBOL` (any case), or null. */
export function tvTicker(input: string): Ticker | null {
  const symbol = normalizeTvSymbol(input);
  if (!symbol) return null;
  const [exchange, name] = symbol.split(":") as [string, string];
  const market: TickerMarket = EQUITY_EXCHANGES.has(exchange) ? "equity" : FX_EXCHANGES.has(exchange) ? "fx" : "other";
  return {
    id: `tv:${symbol}`,
    source: "tradingview",
    symbol,
    exchange,
    market,
    display: name,
    name,
    venue: exchange,
    tvSymbol: symbol,
    approximate: false,
  };
}

/** True for a ticker that only opens on TradingView. */
export const isLinkOnly = (ticker: Pick<Ticker, "source">): boolean => ticker.source === "tradingview";

/** Whether a ticker can feed the menu bar (live Hyperliquid perp or builder market). */
export const feedsMenuBar = (ticker: Ticker): boolean =>
  ticker.source === "hyperliquid" && (ticker.market === "perp" || ticker.market === "builder");

// ─── Quotes for the strip ────────────────────────────────────────────────────

export type Quote = {
  price: number | null;
  /** 24h change as a fraction. */
  change: number | null;
  /** `list`: the live market list. `candles`: the last hourly close and the change since the first. */
  from: "list" | "candles" | null;
};

const finiteNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/**
 * What the strip shows for a Hyperliquid ticker: the live list row when there
 * is one (core perps in the top 100), else the recent hourly closes (builder
 * markets and anything outside the list). Nothing at all is "—", never 0.
 */
export function quoteFor(
  row: { price: number | null; change24h: number | null } | null,
  closes: readonly number[] | null,
): Quote {
  if (row && finiteNumber(row.price)) {
    return { price: row.price, change: finiteNumber(row.change24h) ? row.change24h : null, from: "list" };
  }
  if (closes && closes.length >= 2) {
    const first = closes[0];
    const last = closes[closes.length - 1];
    if (finiteNumber(first) && finiteNumber(last)) {
      return { price: last, change: first !== 0 ? last / first - 1 : null, from: "candles" };
    }
  }
  return { price: null, change: null, from: null };
}

// ─── Search answers (`hl_search`) ────────────────────────────────────────────

export type SearchHit = { ticker: Ticker; price: number | null };

/**
 * Reads an `hl_search` answer. The tool returns
 * `{ query, total, results: [{ coin, market: "perp" | "builder" | "spot", base,
 * display, dex?, quote?, maxLeverage?, szDecimals, canonical? }], universe, warnings?,
 * fallbackFeeds? }`. Search is symbol discovery only: rows carry no price, so
 * `price` is null (a `price` field is read when a server adds one). Spot pairs
 * named `@<index>` show the server's `BASE/QUOTE` display. Entries that are not
 * valid coin names are dropped. `null` when the answer is not JSON or has no
 * `results` list.
 */
export function parseSearchHits(text: string): SearchHit[] | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  const list =
    typeof root === "object" && root !== null && !Array.isArray(root)
      ? (root as Record<string, unknown>).results
      : null;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const coin = record.coin;
    if (!isHlCoin(coin) || seen.has(coin)) continue;
    let ticker = hlTicker(coin);
    if (!ticker) continue;
    const display = typeof record.display === "string" ? record.display.trim() : "";
    if (ticker.market === "spot" && display && !/^[a-z][a-z0-9]{0,15}:/.test(display)) {
      ticker = { ...ticker, display, name: display };
    }
    seen.add(coin);
    const price = typeof record.price === "number" && Number.isFinite(record.price) ? record.price : null;
    hits.push({ ticker, price });
  }
  return hits;
}

// ─── Watchlists (per project) ────────────────────────────────────────────────

export type WatchItem = { source: TickerSource; symbol: string; /** TradingView symbol override. */ tv?: string };
export type Watchlist = {
  items: WatchItem[];
  /** The menu bar ticker follows this list's Hyperliquid tickers, in order. */
  menuBar: boolean;
};

export const WATCH_MAX = 50;
/** Menu bar coins (mirrors `MAX_COINS` of the menu bar). */
export const MENU_BAR_MAX = 5;
export const EMPTY_WATCHLIST: Watchlist = { items: [], menuBar: true };

const itemId = (item: WatchItem) => (item.source === "tradingview" ? `tv:${item.symbol}` : `hl:${item.symbol}`);

/** A valid, deduplicated, capped item list; unknown or malformed entries are dropped. */
export function cleanItems(raw: unknown): WatchItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WatchItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    let item: WatchItem | null = null;
    if (record.source === "tradingview" && typeof record.symbol === "string") {
      const symbol = normalizeTvSymbol(record.symbol);
      if (symbol) item = { source: "tradingview", symbol };
    } else if (record.source === "hyperliquid" && isHlCoin(record.symbol)) {
      const tv = typeof record.tv === "string" ? normalizeTvSymbol(record.tv) : null;
      item = { source: "hyperliquid", symbol: record.symbol, ...(tv ? { tv } : {}) };
    }
    if (!item || seen.has(itemId(item))) continue;
    seen.add(itemId(item));
    out.push(item);
    if (out.length === WATCH_MAX) break;
  }
  return out;
}

export function parseWatchlist(raw: unknown): Watchlist | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as { version?: unknown; items?: unknown; menuBar?: unknown };
  if (record.version !== 1 || !Array.isArray(record.items)) return null;
  return { items: cleanItems(record.items), menuBar: record.menuBar !== false };
}

/** The ticker of a stored item. */
export function tickerOf(item: WatchItem): Ticker | null {
  return item.source === "tradingview" ? tvTicker(item.symbol) : hlTicker(item.symbol, item.tv);
}

export const tickersOf = (items: readonly WatchItem[]): Ticker[] =>
  items.flatMap((item) => tickerOf(item) ?? []);

/** Hyperliquid coins in watchlist order (what the star toggles, sparklines and dashboards use). */
export const hlCoinsOf = (items: readonly WatchItem[]): string[] =>
  items.filter((item) => item.source === "hyperliquid").map((item) => item.symbol);

/** The menu bar's coins: live Hyperliquid perps and builder markets in watchlist order, at most five. */
export function menuBarCoins(items: readonly WatchItem[], max = MENU_BAR_MAX): string[] {
  return tickersOf(items)
    .filter(feedsMenuBar)
    .map((ticker) => ticker.symbol)
    .slice(0, max);
}

const hasHl = (items: readonly WatchItem[], coin: string) => items.some((i) => i.source === "hyperliquid" && i.symbol === coin);

/** Adds or removes a coin; unchanged when it is already so. */
export function setHl(items: readonly WatchItem[], coin: string, watched: boolean): WatchItem[] {
  if (!isHlCoin(coin) || hasHl(items, coin) === watched) return [...items];
  return watched
    ? cleanItems([...items, { source: "hyperliquid", symbol: coin }])
    : items.filter((i) => !(i.source === "hyperliquid" && i.symbol === coin));
}

export const toggleHl = (items: readonly WatchItem[], coin: string): WatchItem[] => setHl(items, coin, !hasHl(items, coin));

export function addTv(items: readonly WatchItem[], input: string): { items: WatchItem[]; error?: string } {
  const symbol = normalizeTvSymbol(input);
  if (!symbol) return { items: [...items], error: "Use EXCHANGE:SYMBOL, such as NASDAQ:TSLA, or paste a TradingView link." };
  if (items.some((i) => i.source === "tradingview" && i.symbol === symbol)) return { items: [...items], error: `${symbol} is already listed.` };
  if (items.length >= WATCH_MAX) return { items: [...items], error: `A watchlist holds up to ${WATCH_MAX} tickers.` };
  return { items: [...items, { source: "tradingview", symbol }] };
}

export function removeItem(items: readonly WatchItem[], id: string): WatchItem[] {
  return items.filter((item) => itemId(item) !== id);
}

/** Moves the item with `id` by `delta` places; clamps at the ends. */
export function moveItem(items: readonly WatchItem[], id: string, delta: number): WatchItem[] {
  const from = items.findIndex((item) => itemId(item) === id);
  if (from < 0) return [...items];
  const to = Math.min(items.length - 1, Math.max(0, from + delta));
  if (to === from) return [...items];
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Sets (or, with an empty value, clears) the TradingView override of a Hyperliquid ticker. */
export function setOverride(items: readonly WatchItem[], id: string, input: string): { items: WatchItem[]; error?: string } {
  const text = input.trim();
  const tv = text ? normalizeTvSymbol(text) : null;
  if (text && !tv) return { items: [...items], error: "Use EXCHANGE:SYMBOL, such as NASDAQ:TSLA." };
  return {
    items: items.map((item) => {
      if (itemId(item) !== id || item.source !== "hyperliquid") return item;
      const { tv: _old, ...rest } = item;
      void _old;
      return tv ? { ...rest, tv } : rest;
    }),
  };
}

// ─── Persistence ─────────────────────────────────────────────────────────────

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

const KEY = "ante.markets.watchlist.v2";
export const watchlistKey = (cwd: string): string => `${KEY}:${cwd ? projectKey(cwd) : "_"}`;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export type WatchlistLoad =
  | { status: "ok"; watchlist: Watchlist; /** Seeded from the old global list: nothing is stored for this project yet. */ seeded: boolean }
  /** Stored data exists but cannot be read. It is left untouched and not overwritten. */
  | { status: "error"; error: string };

export const subscribeProjectWatchlist = (cwd: string, onChange: () => void): (() => void) =>
  subscribeStored(watchlistKey(cwd), onChange);

/** A project's watchlist. With nothing stored it is seeded from `legacy` (the old one global coin list). */
export function loadProjectWatchlist(
  cwd: string,
  legacy: readonly string[] = [],
  storage: StorageLike | null = defaultStorage(),
): WatchlistLoad {
  let raw: string | null | undefined;
  try {
    raw = storage?.getItem(watchlistKey(cwd));
  } catch {
    return { status: "error", error: "The saved watchlist could not be read from local storage." };
  }
  if (!raw) {
    const items = cleanItems(legacy.map((symbol) => ({ source: "hyperliquid", symbol })));
    return { status: "ok", watchlist: { items, menuBar: true }, seeded: true };
  }
  try {
    const stored: unknown = JSON.parse(raw);
    const parsed = parseWatchlist(stored);
    if (!parsed) throw new Error("shape");
    return { status: "ok", watchlist: readInPart(watchlistKey(cwd), { items: (stored as Watchlist).items }, parsed, storage ?? undefined), seeded: false };
  } catch {
    return { status: "error", error: "This project's saved watchlist is unreadable, so it was left as it is." };
  }
}

export function saveProjectWatchlist(
  cwd: string,
  watchlist: Watchlist,
  storage: StorageLike | null = defaultStorage(),
): { ok: true } | { ok: false; error: string } {
  if (!storage) return { ok: false, error: "Local storage is not available." };
  try {
    storeItem(
      watchlistKey(cwd),
      JSON.stringify({ version: 1, items: cleanItems(watchlist.items), menuBar: watchlist.menuBar }),
      storage,
    );
    announceStored(watchlistKey(cwd));
    return { ok: true };
  } catch {
    return { ok: false, error: "The watchlist could not be saved to local storage." };
  }
}
