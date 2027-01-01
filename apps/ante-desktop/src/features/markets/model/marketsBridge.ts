import { invoke } from "@tauri-apps/api/core";
import {
  FeedError,
  describeToolError,
  parseMarketDetail,
  parseMarkets,
  parseSignals,
  parseSimulation,
  parseStrategyList,
  type CandleInterval,
  type DetailSection,
  type MarketDetail,
  type MarketRow,
  type Simulation,
  type SignalsResult,
  type StrategySummary,
} from "./marketsFeeds";
import { sanitizeGridParams, type GridParams } from "./strategies";
import { changeMenuBar, getMenuBar } from "../../menubar/model/menubar";
import { parseSearchHits, type SearchHit } from "./tickers";

/**
 * The only door to market data: the narrow `markets_call` Tauri command, which
 * runs the user's own `ante-markets` MCP server (read-only Hyperliquid public
 * data). There is no direct network access from the webview.
 */
export type MarketsStatus = { configured: boolean; reason: string };

const NOT_AVAILABLE: MarketsStatus = {
  configured: false,
  reason: "Markets needs the Ante desktop app; the browser preview has no MCP bridge.",
};

export async function fetchMarketsStatus(): Promise<MarketsStatus> {
  try {
    const status = await invoke<MarketsStatus>("markets_status");
    return {
      configured: status?.configured === true,
      reason: typeof status?.reason === "string" ? status.reason : "",
    };
  } catch {
    return NOT_AVAILABLE;
  }
}

async function call(tool: string, args: Record<string, unknown>): Promise<string> {
  try {
    const text = await invoke<string>("markets_call", { tool, arguments: args });
    if (typeof text !== "string") throw new FeedError("The markets bridge returned no text.");
    return text;
  } catch (error) {
    throw new FeedError(describeToolError(error));
  }
}

export async function loadMarkets(): Promise<{ markets: MarketRow[]; fetchedAt: number }> {
  return parseMarkets(await call("hl_markets", { sort: "volume", order: "desc", limit: 100 }));
}

export async function loadMarketDetail(
  coin: string,
  options: {
    interval: CandleInterval;
    sections?: DetailSection[];
    candleCount?: number;
    bookDepth?: number;
    tradeCount?: number;
    fundingHours?: number;
  },
): Promise<MarketDetail> {
  const text = await call("hl_market", {
    coin,
    interval: options.interval,
    candleCount: options.candleCount ?? 72,
    bookDepth: options.bookDepth ?? 12,
    tradeCount: options.tradeCount ?? 25,
    fundingHours: options.fundingHours ?? 72,
    ...(options.sections ? { sections: options.sections } : {}),
  });
  return parseMarketDetail(text, coin);
}

export async function loadSignals(coin: string, levels: 5 | 10 | 20): Promise<SignalsResult> {
  return parseSignals(await call("grid_signals", { coin, levels }));
}

export async function runSimulation(params: GridParams, hours: number): Promise<Simulation> {
  return parseSimulation(await call("grid_simulate", { ...params, hours }));
}

export async function listStrategies(): Promise<StrategySummary[]> {
  return parseStrategyList(await call("strategy_list", {}));
}

export async function getStrategy(id: string): Promise<{ id: string; name: string; notes: string; params: GridParams }> {
  const root: unknown = JSON.parse(await call("strategy_get", { id }));
  const record = root as { id?: unknown; name?: unknown; notes?: unknown; config?: unknown };
  const params = sanitizeGridParams(record?.config);
  if (typeof record?.id !== "string" || typeof record.name !== "string" || !params) {
    throw new FeedError("The saved strategy could not be read.");
  }
  return { id: record.id, name: record.name, notes: typeof record.notes === "string" ? record.notes : "", params };
}

export async function saveStrategy(input: {
  id?: string;
  name: string;
  params: GridParams;
  notes: string;
  overwrite: boolean;
}): Promise<string> {
  const text = await call("strategy_save", {
    name: input.name,
    ...(input.id ? { id: input.id } : {}),
    config: input.params,
    notes: input.notes,
    overwrite: input.overwrite,
  });
  const saved: unknown = JSON.parse(text);
  const id = (saved as { strategy?: { id?: unknown } })?.strategy?.id;
  if (typeof id !== "string") throw new FeedError("The strategy was not confirmed as saved.");
  return id;
}

/**
 * `hl_search` `{ query, market?, limit }` (limit 1-50): markets by name across
 * core perps, builder DEXs and spot. Also the agent-action surface
 * `markets.search`.
 */
export async function searchMarkets(
  query: string,
  limit = 20,
  market?: "perp" | "builder" | "spot",
): Promise<SearchHit[]> {
  const text = query.trim();
  if (!text) throw new FeedError("Enter a symbol or name to search for.");
  const count = Math.min(50, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 20)));
  const hits = parseSearchHits(
    await call("hl_search", { query: text.slice(0, 40), limit: count, ...(market ? { market } : {}) }),
  );
  if (!hits) throw new FeedError("The search answer could not be read.");
  return hits;
}

/**
 * `hl_indicators` (read-only) `{ coin, interval, candleCount, indicators, tail, source }`:
 * indicator series computed by the server from the market's candles.
 * `specs` are the indicator specs of `indicators.ts` (`{ kind: "sma", n: 20 }`)
 * and are sent as the tool's `indicators` argument; with none, the server
 * default set (SMA 20, RSI 14, MACD, Bollinger) applies. `candleCount` is
 * clamped to the tool's 10-500. Returns the server's JSON (`indicators[]` with
 * `latest` and `tail`, `times`, `observations`); also the agent-action surface
 * `markets.indicators`.
 */
export async function loadIndicators(
  coin: string,
  options: {
    interval: CandleInterval;
    specs?: readonly Record<string, unknown>[];
    candleCount?: number;
    tail?: number;
    source?: "auto" | "hyperliquid" | "public-spot";
  },
): Promise<unknown> {
  const count = Math.min(500, Math.max(10, Math.trunc(options.candleCount ?? 200) || 200));
  const text = await call("hl_indicators", {
    coin,
    interval: options.interval,
    candleCount: count,
    ...(options.specs?.length ? { indicators: options.specs.slice(0, 12) } : {}),
    ...(options.tail !== undefined ? { tail: Math.min(100, Math.max(0, Math.trunc(options.tail))) } : {}),
    ...(options.source ? { source: options.source } : {}),
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new FeedError("The indicators answer could not be read.");
  }
}

/**
 * Makes the menu bar ticker follow `coins` (a watchlist's Hyperliquid tickers
 * in order). Only the ticker coins change: the menu bar is not switched on or
 * off and no other setting moves. A no-op when the coins already match.
 */
export async function syncMenuBarCoins(coins: readonly string[]): Promise<boolean> {
  if (!coins.length) return false;
  const state = await getMenuBar();
  const same =
    state.config.tickerCoins.length === coins.length &&
    state.config.tickerCoins.every((coin, i) => coin === coins[i]);
  if (same) return false;
  await changeMenuBar({ kind: "coins", coins: [...coins] });
  return true;
}
