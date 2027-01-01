/**
 * Row sparklines (owner-approved amendment to M-2, PRD I-2): recent hourly
 * closes held in memory only, never stored. A series older than
 * SPARK_TTL_MS is hidden, not shown; fetches run for the coins asked for
 * (watchlist + visible rows) with at most SPARK_CONCURRENCY in flight, since
 * each call spawns the MCP server.
 */
export const SPARK_TTL_MS = 5 * 60_000;
export const SPARK_RETRY_MS = 60_000;
export const SPARK_CONCURRENCY = 4;
export const SPARK_POINTS = 24;
/** Rows of a tab whose sparklines are worth fetching. */
export const SPARK_ROWS = 40;

type Entry = { closes: number[]; at: number };

export type SparklineCache = {
  /** Fresh closes, or null when missing or older than the TTL. */
  get(coin: string, now?: number): number[] | null;
  /** Coins wanted now, most important first; replaces what is still queued. */
  request(coins: readonly string[]): void;
  subscribe(listener: () => void): () => void;
  inFlight(): number;
  clear(): void;
};

export function createSparklineCache(
  load: (coin: string) => Promise<number[]>,
  options: { now?: () => number; ttlMs?: number; retryMs?: number; concurrency?: number } = {},
): SparklineCache {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? SPARK_TTL_MS;
  const retry = options.retryMs ?? SPARK_RETRY_MS;
  const limit = options.concurrency ?? SPARK_CONCURRENCY;
  const entries = new Map<string, Entry>();
  const failedAt = new Map<string, number>();
  const running = new Set<string>();
  // Loads actually in flight, across clear(): a cleared generation's calls are
  // still running processes, so they count against the cap until they settle.
  let active = 0;
  let queue: string[] = [];
  let generation = 0;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  const fresh = (coin: string, at: number) => {
    const entry = entries.get(coin);
    return !!entry && at - entry.at <= ttl;
  };

  const pump = () => {
    while (active < limit && queue.length) {
      const coin = queue.shift() as string;
      if (running.has(coin) || fresh(coin, now())) continue;
      running.add(coin);
      active++;
      const gen = generation;
      load(coin)
        .then((closes) => {
          if (gen !== generation) return;
          const clean = closes.filter((n) => Number.isFinite(n)).slice(-SPARK_POINTS);
          if (clean.length >= 2) {
            entries.set(coin, { closes: clean, at: now() });
            failedAt.delete(coin);
          } else {
            failedAt.set(coin, now());
          }
        })
        .catch(() => {
          if (gen === generation) failedAt.set(coin, now());
        })
        .finally(() => {
          active--;
          if (gen === generation) {
            running.delete(coin);
            notify();
          }
          pump();
        });
    }
  };

  return {
    get(coin, at = now()) {
      const entry = entries.get(coin);
      if (!entry) return null;
      if (at - entry.at > ttl) {
        entries.delete(coin);
        return null;
      }
      return entry.closes;
    },
    request(coins) {
      const at = now();
      queue = [...new Set(coins)].filter((coin) => {
        if (running.has(coin) || fresh(coin, at)) return false;
        const failed = failedAt.get(coin);
        return failed === undefined || at - failed >= retry;
      });
      pump();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    inFlight: () => active,
    clear() {
      generation++;
      entries.clear();
      failedAt.clear();
      running.clear();
      queue = [];
    },
  };
}

/** SVG polyline points for closes in a w×h box (1 px inset). */
export function sparkPath(closes: readonly number[], width: number, height: number): string {
  if (closes.length < 2) return "";
  const lo = Math.min(...closes);
  const hi = Math.max(...closes);
  const span = hi - lo || 1;
  return closes
    .map((c, i) => {
      const x = (i / (closes.length - 1)) * (width - 2) + 1;
      const y = hi === lo ? height / 2 : (1 - (c - lo) / span) * (height - 2) + 1;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}
