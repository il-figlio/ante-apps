import { useContext, useEffect, useState } from "react";
import { startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import { loadMarketDetail } from "../model/marketsBridge";
import { FeedError } from "../model/marketsFeeds";
import { SPARK_POINTS, createSparklineCache, type SparklineCache } from "../model/sparklines";
import { MarketsActiveContext } from "./useLiveFeed";

let shared: SparklineCache | null = null;

/** One in-memory cache per app session; never written to storage. */
function cache(): SparklineCache {
  shared ??= createSparklineCache(async (coin) => {
    const detail = await loadMarketDetail(coin, { interval: "1h", sections: ["candles"], candleCount: SPARK_POINTS });
    if (detail.candles.status !== "ready") throw new FeedError("candles unavailable");
    return detail.candles.data.candles.map((c) => c.c);
  });
  return shared;
}

/** Drops every held series (the Markets view closed). */
export function clearSparklines() {
  shared?.clear();
}

const REQUEST_EVERY_MS = 60_000;

/**
 * Asks for sparklines of `coins` (watchlist first, then visible rows) while
 * the view is active, and re-asks each minute so series past the 5-minute
 * limit are refetched instead of shown. Returns a getter that hides old ones.
 */
export function useSparklines(coins: readonly string[], enabled: boolean): (coin: string) => number[] | null {
  const active = useContext(MarketsActiveContext);
  const [, setVersion] = useState(0);
  const key = coins.join(",");
  useEffect(() => cache().subscribe(() => setVersion((v) => v + 1)), []);
  useEffect(() => {
    if (!enabled || !active || !key) return;
    const wanted = key.split(",");
    cache().request(wanted);
    return startVisibleInterval(() => cache().request(wanted), REQUEST_EVERY_MS, {
      requireFocus: false,
    });
  }, [key, enabled, active]);
  return (coin) => cache().get(coin);
}
