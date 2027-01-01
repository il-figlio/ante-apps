import type { MarketRow } from "./marketsFeeds";
import { assetOf } from "./tickers";
import {
  CROWDED_APR,
  FUNDING_BASELINE,
  aprOf,
  formatUsd,
  isFundingNotable,
} from "./marketsFormat";

/**
 * The Markets list, after Ante Spotlight's `hyperliquid-markets.mjs`
 * (tabs :52-53, rows :103-169, overview :291-320). Pure: the view only renders.
 */

export const LIST_TABS = ["overview", "all", "watchlist", "gainers", "losers", "funding"] as const;
export type ListTab = (typeof LIST_TABS)[number];
export const LIST_TAB_LABELS: Record<ListTab, string> = {
  overview: "Overview",
  all: "All",
  watchlist: "Watchlist",
  gainers: "Gainers",
  losers: "Losers",
  funding: "Funding",
};

/** Gainers / Losers / Funding show at most this many rows. */
export const TAB_LIMIT = 50;
/** Overview: movers need real volume; this many each way. */
export const MOVER_MIN_VOLUME = 1e6;
export const MOVERS_EACH = 3;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** How far a row's funding sits from the baseline; -1 without a rate. */
export const fundingDistance = (row: MarketRow): number =>
  finite(row.funding) ? Math.abs(row.funding - FUNDING_BASELINE) : -1;

type RankedTab = Exclude<ListTab, "overview">;
const COMPARE: Record<RankedTab, (a: MarketRow, b: MarketRow) => number> = {
  all: (a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0),
  watchlist: () => 0,
  gainers: (a, b) => (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity),
  losers: (a, b) => (a.change24h ?? Infinity) - (b.change24h ?? Infinity),
  funding: (a, b) =>
    fundingDistance(b) - fundingDistance(a) || (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0),
};
const FILTER: Partial<Record<RankedTab, (row: MarketRow) => boolean>> = {
  gainers: (row) => finite(row.change24h) && row.change24h > 0,
  losers: (row) => finite(row.change24h) && row.change24h < 0,
  // Baseline rows are hidden: only a departure from the baseline is news.
  funding: (row) => isFundingNotable(row.funding),
};

const rankedTab = (tab: ListTab): RankedTab => (tab === "overview" ? "all" : tab);

/** Ties break by coin so the order never depends on the server's order. */
const withName = (compare: (a: MarketRow, b: MarketRow) => number) => (a: MarketRow, b: MarketRow) =>
  compare(a, b) || a.coin.localeCompare(b.coin);

/**
 * A tab's natural order (coin → position). Captured while a row is selected so
 * rows do not jump under the cursor when the list refreshes.
 */
export function tabOrder(rows: readonly MarketRow[], tab: ListTab): Map<string, number> {
  const sorted = [...rows].sort(withName(COMPARE[rankedTab(tab)]));
  return new Map(sorted.map((row, i) => [row.coin, i]));
}

/**
 * Search rank: exact 0, prefix 1, contains 2, no match 3. A market is matched
 * by its coin and by its shown name, so `PEPE` finds `kPEPE` and `TSLA` finds
 * `xyz:TSLA` (typing a venue prefix still works too).
 */
export function searchScore(coin: string, query: string): number {
  const q = query.trim().toLowerCase().replace(/^\$/, "");
  if (!q) return 0;
  const names = [coin.toLowerCase(), assetOf(coin).toLowerCase()];
  if (names.some((name) => name === q)) return 0;
  if (names.some((name) => name.startsWith(q))) return 1;
  return names.some((name) => name.includes(q)) ? 2 : 3;
}

export type ListRows = { pinned: MarketRow[]; ranked: MarketRow[]; total: number };

/**
 * Rows of a tab after search. All pins the watchlist as its own section;
 * search ranks exact > prefix > contains before the tab's order; `order`
 * keeps known rows where they were (new rows go to the end).
 */
export function listRows({
  rows,
  tab,
  query = "",
  watchlist = [],
  order = null,
}: {
  rows: readonly MarketRow[];
  tab: ListTab;
  query?: string;
  watchlist?: readonly string[];
  order?: ReadonlyMap<string, number> | null;
}): ListRows {
  const t = rankedTab(tab);
  const compare = withName(COMPARE[t]);
  const kept = (a: MarketRow, b: MarketRow) => {
    const ia = order?.get(a.coin);
    const ib = order?.get(b.coin);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if ((ia === undefined) !== (ib === undefined)) return ia === undefined ? 1 : -1;
    return compare(a, b);
  };
  const score = (row: MarketRow) => searchScore(row.coin, query);
  if (t === "watchlist") {
    const ranked = watchlist
      .map((coin) => rows.find((row) => row.coin === coin))
      .filter((row): row is MarketRow => !!row && score(row) < 3)
      .sort((a, b) => score(a) - score(b));
    return { pinned: [], ranked, total: ranked.length };
  }
  const filter = FILTER[t];
  const matching = rows
    .filter((row) => score(row) < 3 && (!filter || filter(row)))
    .sort((a, b) => score(a) - score(b) || kept(a, b));
  if (t !== "all") return { pinned: [], ranked: matching.slice(0, TAB_LIMIT), total: matching.length };
  const pinned = watchlist
    .map((coin) => matching.find((row) => row.coin === coin))
    .filter((row): row is MarketRow => !!row);
  const rest = matching.filter((row) => !watchlist.includes(row.coin));
  return { pinned, ranked: rest, total: rest.length };
}

/** The rows in display order (pinned first): what ↑/↓ walks. */
export const flatRows = (list: ListRows): MarketRow[] => [...list.pinned, ...list.ranked];

/** One step of the cursor; clamps at the ends. */
export function moveCursor(rows: readonly MarketRow[], current: string | null, delta: number): string | null {
  if (!rows.length) return null;
  const at = current === null ? -1 : rows.findIndex((row) => row.coin === current);
  if (at < 0) return rows[delta < 0 ? rows.length - 1 : 0].coin;
  return rows[Math.min(rows.length - 1, Math.max(0, at + delta))].coin;
}

export function toggleWatch(watchlist: readonly string[], coin: string): string[] {
  return watchlist.includes(coin) ? watchlist.filter((c) => c !== coin) : [...watchlist, coin];
}

/** Watchlist coins the live feed did not return are flagged, not hidden or priced. */
export function missingFromFeed(watchlist: readonly string[], rows: readonly MarketRow[]): string[] {
  const live = new Set(rows.map((row) => row.coin));
  return watchlist.filter((coin) => !live.has(coin));
}

/** Funding APR is shown in the row only when it departs from the baseline. */
export const showsFunding = (row: MarketRow): boolean => isFundingNotable(row.funding);

// ─── Overview ────────────────────────────────────────────────────────────────
export type OverviewTile = {
  id: "oi" | "volume" | "breadth" | "crowded";
  label: string;
  value: string;
  denominator?: string;
  detail?: string;
  tone?: "up" | "down" | "warn";
  /** A tile that opens a list tab. */
  tab?: ListTab;
};

/** Market-wide tiles: open interest, 24h volume, perps up of N, crowded longs of N. */
export function overviewTiles(rows: readonly MarketRow[]): OverviewTile[] {
  const oi = rows.reduce((sum, r) => sum + (finite(r.openInterestUsd) ? r.openInterestUsd : 0), 0);
  const volume = rows.reduce((sum, r) => sum + (finite(r.volume24h) ? r.volume24h : 0), 0);
  const moved = rows.filter((r) => finite(r.change24h));
  const up = moved.filter((r) => (r.change24h as number) > 0).length;
  const down = moved.filter((r) => (r.change24h as number) < 0).length;
  const flat = moved.length - up - down;
  const funded = rows.filter((r) => finite(r.funding));
  const crowded = funded.filter((r) => aprOf(r.funding as number) >= CROWDED_APR).length;
  const negative = funded.filter((r) => (r.funding as number) < 0).length;
  return [
    { id: "oi", label: "Open interest", value: formatUsd(oi), detail: `${rows.length} perps` },
    {
      id: "volume",
      label: "24h volume",
      value: formatUsd(volume),
      ...(oi > 0 ? { detail: `${(volume / oi).toFixed(1)}× open interest` } : {}),
    },
    {
      id: "breadth",
      label: "Perps up",
      value: String(up),
      denominator: `/${moved.length}`,
      detail: `${down} down${flat ? ` · ${flat} flat` : ""}`,
      ...(up > down ? { tone: "up" as const } : down > up ? { tone: "down" as const } : {}),
      tab: "gainers",
    },
    {
      id: "crowded",
      label: "Crowded longs",
      value: String(crowded),
      denominator: `/${funded.length}`,
      detail: `funding ≥ ${CROWDED_APR}% APR · ${negative} negative`,
      ...(crowded ? { tone: "warn" as const } : {}),
      tab: "funding",
    },
  ];
}

export type StripPoint = { coin: string; apr: number; x: number; tone: "warn" | "info" | "muted"; watched: boolean };
export type FundingStrip = {
  min: number;
  max: number;
  ticks: number[];
  rows: { label: string; points: StripPoint[] }[];
  total: number;
  atBaseline: number;
  crowded: number;
  negative: number;
  clipped: boolean;
};

/** Within half an APR point of the baseline (≈ 11%). */
const atBaseline = (apr: number) => Math.abs(apr - aprOf(FUNDING_BASELINE)) < 0.5;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * Every perp's funding as APR on one axis, in three open-interest tiers.
 * Baseline perps are counted, not drawn (unless watched).
 */
export function fundingStrip(rows: readonly MarketRow[], watchlist: readonly string[] = []): FundingStrip {
  const ranked = rows
    .filter((r) => finite(r.funding))
    .sort((a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0));
  const aprs = ranked.map((r) => aprOf(r.funding as number));
  const drawn = (i: number) => !atBaseline(aprs[i]) || watchlist.includes(ranked[i].coin);
  const shown = aprs.filter((_, i) => drawn(i));
  const min = clamp(Math.floor(Math.min(0, ...shown) / 25) * 25, -100, 0);
  const max = clamp(Math.ceil(Math.max(75, ...shown) / 25) * 25, 75, 200);
  const step = max - min > 150 ? 50 : 25;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) ticks.push(v);
  if (!ticks.includes(CROWDED_APR)) ticks.push(CROWDED_APR);
  ticks.sort((a, b) => a - b);
  const tiers: [number, number, string][] = [
    [0, 10, "Top 10"],
    [10, 50, "11–50"],
    [50, Infinity, "51+"],
  ];
  const point = (i: number): StripPoint => {
    const apr = aprs[i];
    return {
      coin: ranked[i].coin,
      apr,
      x: clamp(apr, min, max),
      tone: apr >= CROWDED_APR ? "warn" : apr < 0 ? "info" : "muted",
      watched: watchlist.includes(ranked[i].coin),
    };
  };
  const stripRows = tiers
    .map(([from, to, label]) => {
      const points: StripPoint[] = [];
      for (let i = from; i < Math.min(to, ranked.length); i++) if (drawn(i)) points.push(point(i));
      return { label, points };
    })
    .filter((row) => row.points.length);
  return {
    min,
    max,
    ticks,
    rows: stripRows,
    total: ranked.length,
    atBaseline: aprs.filter(atBaseline).length,
    crowded: aprs.filter((a) => a >= CROWDED_APR).length,
    negative: aprs.filter((a) => a < 0).length,
    clipped: shown.some((a) => a < min || a > max),
  };
}

/** Biggest 24h movers (gainers then losers) with at least MOVER_MIN_VOLUME. */
export function topMovers(rows: readonly MarketRow[]): MarketRow[] {
  const eligible = rows.filter(
    (r) => finite(r.change24h) && r.change24h !== 0 && (r.volume24h ?? 0) >= MOVER_MIN_VOLUME,
  );
  const up = eligible
    .filter((r) => (r.change24h as number) > 0)
    .sort((a, b) => (b.change24h as number) - (a.change24h as number))
    .slice(0, MOVERS_EACH);
  const down = eligible
    .filter((r) => (r.change24h as number) < 0)
    .sort((a, b) => (a.change24h as number) - (b.change24h as number))
    .slice(0, MOVERS_EACH)
    .reverse();
  return [...up, ...down];
}

/** Round symmetric axis (in %) covering |values|: 1, 2, 5, 10, 20, 50 … */
export function symmetricAxis(values: readonly number[], floor = 1): number {
  const m = Math.max(floor, ...values.map(Math.abs).filter(finite));
  const e = 10 ** Math.floor(Math.log10(m));
  return [1, 2, 5, 10].map((k) => k * e).find((v) => v >= m) ?? 10 * e;
}
