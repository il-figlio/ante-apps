import { APP_VIEW_LABELS, type AppView } from "../../workspace/model/appViewTabs";
import {
  CANDLE_INTERVALS,
  FeedError,
  type CandleInterval,
  type DetailSection,
} from "../../markets/model/marketsFeeds";
import {
  loadIndicators,
  loadMarketDetail,
  loadMarkets,
  searchMarkets,
  syncMenuBarCoins,
} from "../../markets/model/marketsBridge";
import {
  hlCoinsOf,
  isHlCoin,
  loadProjectWatchlist,
  menuBarCoins,
  saveProjectWatchlist,
  tickerOf,
  toggleHl,
} from "../../markets/model/tickers";
import { loadWatchlist, saveWatchlist } from "../../markets/model/marketsStore";
import { loadAlerts, setAlertsPaused } from "../../markets/model/marketsAlerts";
import { getMenuBar } from "../../menubar/model/menubar";

/**
 * What the host supplies for the actions that move the UI or start work. The
 * data actions need nothing: they call the markets bridge and the stores.
 */
export type AppToolsHost = {
  /** Opens an app view as a tab; `coin` opens Markets at that coin. */
  openView?(view: AppView, options?: { coin?: string }): void | Promise<void>;
  /** Starts the session of a manual automation run (the Automations "Run now"). */
  launchAutomation?(
    automation: import("../../automations/model/automations").Automation,
    run: import("../../automations/model/automations").AutomationRun,
  ): Promise<void>;
};

export const MARKETS_ACTION_FIELDS = new Map<string, readonly string[]>([
  ["markets.list", ["query", "limit"]],
  ["markets.get", ["coin", "interval", "sections", "candleCount"]],
  ["markets.search", ["query", "limit"]],
  ["markets.indicators", ["coin", "interval", "candleCount", "indicators"]],
  ["markets.watchlist.list", []],
  ["markets.watchlist.add", ["coin"]],
  ["markets.watchlist.remove", ["coin"]],
  ["markets.alerts.list", []],
  ["markets.alerts.pause", ["paused"]],
  ["markets.open", ["coin"]],
  ["views.open", ["view"]],
  ["menubar.get", []],
]);

const SECTIONS: DetailSection[] = ["stats", "candles", "book", "trades", "funding"];

const INDICATOR_KINDS = ["sma", "ema", "rma", "atr", "vwap", "bollinger", "rsi", "macd", "donchian", "turtle"];

function coinOf(value: unknown): string {
  if (!isHlCoin(value)) throw new Error("coin must be a market symbol such as BTC");
  return value;
}

/** A bridge failure is an answer, not an exception: the agent reads the reason. */
async function liveOrUnavailable<T>(load: () => Promise<T>): Promise<unknown> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof FeedError)
      return { available: false, reason: error.message };
    throw error;
  }
}

type ProjectCoins = {
  coins: string[];
  /** Display names of `coins`, same length and order (Hyperliquid items only). */
  labels: string[];
  /** Saves the coins, then keeps the menu bar ticker in step when the project follows it. */
  save(coins: string[]): Promise<boolean>;
};

/**
 * The watchlist the Markets view shows for `cwd`; the old global list seeds a
 * project with none. An unreadable stored list is an `error`, never a silent
 * fall back to the global list.
 */
function projectCoins(cwd: string): ({ status: "ok" } & ProjectCoins) | { status: "error"; error: string } {
  const loaded = loadProjectWatchlist(cwd, loadWatchlist());
  if (loaded.status !== "ok") return { status: "error", error: loaded.error };
  const { watchlist } = loaded;
  const hlItems = watchlist.items.filter((item) => item.source === "hyperliquid");
  return {
    status: "ok",
    coins: hlCoinsOf(watchlist.items),
    labels: hlItems.map((item) => tickerOf(item)?.display ?? item.symbol),
    save: async (coins) => {
      let items = watchlist.items;
      const have = new Set(hlCoinsOf(items));
      for (const coin of coins) if (!have.has(coin)) items = toggleHl(items, coin);
      for (const coin of have) if (!coins.includes(coin)) items = toggleHl(items, coin);
      if (!saveProjectWatchlist(cwd, { ...watchlist, items }).ok) return false;
      // Same rule as the Markets view: the menu bar follows the project's list when it is on.
      const before = menuBarCoins(watchlist.items);
      const after = menuBarCoins(items);
      if (watchlist.menuBar && after.length && after.join(",") !== before.join(",")) {
        await syncMenuBarCoins(after).catch(() => undefined);
      }
      return true;
    },
  };
}

/**
 * `context.cwd` is the calling session's project: with it the watchlist
 * actions read and write that project's watchlist (what Markets shows);
 * without it they fall back to the old global list.
 */
export async function handleMarketsAction(
  action: string,
  input: Record<string, unknown>,
  host: { appTools?: AppToolsHost },
  context: { cwd?: string | null } = {},
): Promise<unknown> {
  switch (action) {
    case "markets.list": {
      const limit = input.limit ?? 25;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100)
        throw new Error("limit must be an integer from 1 to 100");
      if (
        input.query !== undefined &&
        (typeof input.query !== "string" || input.query.length > 32)
      )
        throw new Error("query must be a string under 32 characters");
      const query = ((input.query as string | undefined) ?? "").trim().toUpperCase();
      return liveOrUnavailable(async () => {
        const { markets, fetchedAt } = await loadMarkets();
        const rows = query
          ? markets.filter((row) => row.coin.toUpperCase().includes(query))
          : markets;
        return {
          available: true,
          fetchedAt,
          total: rows.length,
          markets: rows.slice(0, limit as number),
        };
      });
    }
    case "markets.get": {
      const coin = coinOf(input.coin);
      const interval = (input.interval ?? "1h") as CandleInterval;
      if (!CANDLE_INTERVALS.includes(interval))
        throw new Error(`interval must be one of ${CANDLE_INTERVALS.join(", ")}`);
      let sections: DetailSection[] | undefined;
      if (input.sections !== undefined) {
        if (
          !Array.isArray(input.sections) ||
          input.sections.some((s) => !SECTIONS.includes(s as DetailSection))
        )
          throw new Error(`sections must list some of ${SECTIONS.join(", ")}`);
        sections = input.sections as DetailSection[];
      }
      const candleCount = input.candleCount ?? 72;
      if (!Number.isInteger(candleCount) || (candleCount as number) < 1 || (candleCount as number) > 300)
        throw new Error("candleCount must be an integer from 1 to 300");
      return liveOrUnavailable(async () => ({
        available: true,
        detail: await loadMarketDetail(coin, {
          interval,
          sections,
          candleCount: candleCount as number,
        }),
      }));
    }
    case "markets.search": {
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query || query.length > 40 || !/[A-Za-z0-9]/.test(query))
        throw new Error("query must be 1-40 characters with letters or digits, such as btc or tsla");
      const limit = input.limit ?? 15;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 50)
        throw new Error("limit must be an integer from 1 to 50");
      return liveOrUnavailable(async () => {
        const hits = await searchMarkets(query, limit as number);
        return {
          available: true,
          total: hits.length,
          // `coin` is the identifier to pass to the other markets actions; `label` is the display name.
          results: hits.map(({ ticker }) => ({
            coin: ticker.symbol,
            label: ticker.display,
            market: ticker.market,
            ...(ticker.venue ? { venue: ticker.venue } : {}),
          })),
        };
      });
    }
    case "markets.indicators": {
      const coin = coinOf(input.coin);
      const interval = (input.interval ?? "1h") as CandleInterval;
      if (!CANDLE_INTERVALS.includes(interval))
        throw new Error(`interval must be one of ${CANDLE_INTERVALS.join(", ")}`);
      const candleCount = input.candleCount ?? 200;
      if (!Number.isInteger(candleCount) || (candleCount as number) < 10 || (candleCount as number) > 500)
        throw new Error("candleCount must be an integer from 10 to 500");
      let specs: Record<string, unknown>[] | undefined;
      if (input.indicators !== undefined) {
        const list = input.indicators;
        if (
          !Array.isArray(list) ||
          list.length < 1 ||
          list.length > 12 ||
          list.some(
            (spec) =>
              typeof spec !== "object" ||
              spec === null ||
              !INDICATOR_KINDS.includes((spec as { kind?: unknown }).kind as string),
          )
        )
          throw new Error(
            `indicators must list 1-12 specs like {"kind":"sma","n":20}; kind is one of ${INDICATOR_KINDS.join(", ")}`,
          );
        specs = list as Record<string, unknown>[];
      }
      return liveOrUnavailable(async () => {
        const answer = await loadIndicators(coin, { interval, candleCount: candleCount as number, specs });
        // The server's answer: feed, candles, times, indicators[] (latest + tail), observations.
        return { available: true, ...(typeof answer === "object" && answer !== null ? answer : { answer }) };
      });
    }
    case "markets.watchlist.list": {
      if (!context.cwd) return { coins: loadWatchlist() };
      const project = projectCoins(context.cwd);
      if (project.status !== "ok") return { available: false, reason: project.error };
      return { coins: project.coins, labels: project.labels };
    }
    case "markets.watchlist.add":
    case "markets.watchlist.remove": {
      const coin = coinOf(input.coin);
      const adding = action.endsWith(".add");
      const project = context.cwd ? projectCoins(context.cwd) : null;
      if (project && project.status !== "ok") throw new Error(project.error);
      const current = project ? project.coins : loadWatchlist();
      const next = adding
        ? current.includes(coin)
          ? current
          : [...current, coin]
        : current.filter((entry) => entry !== coin);
      if (next !== current && !(project ? await project.save(next) : saveWatchlist(next)))
        throw new Error("The watchlist could not be saved");
      if (!project) return { coins: next };
      const saved = projectCoins(context.cwd as string);
      if (saved.status !== "ok") throw new Error(saved.error);
      if (adding && !saved.coins.includes(coin))
        throw new Error("The watchlist is full (50 tickers)");
      return { coins: saved.coins, labels: saved.labels };
    }
    case "markets.alerts.list": {
      const file = await loadAlerts();
      return { alertsPaused: file.alertsPaused, rules: file.rules };
    }
    case "markets.alerts.pause": {
      const paused = input.paused ?? true;
      if (typeof paused !== "boolean") throw new Error("paused must be a boolean");
      const file = await setAlertsPaused(paused);
      return { alertsPaused: file.alertsPaused };
    }
    case "markets.open": {
      const coin = coinOf(input.coin);
      if (!host.appTools?.openView) throw new Error("Opening views is not available here");
      await host.appTools.openView("markets", { coin });
      return { opened: "markets", coin };
    }
    case "views.open": {
      const view = input.view;
      if (
        typeof view !== "string" ||
        !Object.prototype.hasOwnProperty.call(APP_VIEW_LABELS, view)
      )
        throw new Error(`view must be one of ${Object.keys(APP_VIEW_LABELS).join(", ")}`);
      if (!host.appTools?.openView) throw new Error("Opening views is not available here");
      await host.appTools.openView(view as AppView);
      return { opened: view };
    }
    case "menubar.get": {
      const state = await getMenuBar();
      return {
        enabled: state.config.enabled,
        platform: state.platform,
        titleItemId: state.config.titleItemId,
        tickerCoins: state.config.tickerCoins,
        items: state.config.items,
        available: state.available.map(({ id, label, plugin, available }) => ({
          id,
          label,
          plugin,
          available,
        })),
      };
    }
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}
