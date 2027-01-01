import { describe, expect, it } from "vitest";
import { SPARK_CONCURRENCY, SPARK_TTL_MS, createSparklineCache, sparkPath } from "./sparklines";

const flush = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  let clock = 1_000_000;
  const calls: string[] = [];
  const pending = new Map<string, (closes: number[]) => void>();
  let maxInFlight = 0;
  const cache = createSparklineCache(
    (coin) => {
      calls.push(coin);
      maxInFlight = Math.max(maxInFlight, pending.size + 1);
      return new Promise((resolve) => pending.set(coin, (c) => {
        pending.delete(coin);
        resolve(c);
      }));
    },
    { now: () => clock },
  );
  return {
    cache,
    calls,
    pending,
    maxInFlight: () => maxInFlight,
    advance: (ms: number) => (clock += ms),
  };
}

describe("sparkline cache", () => {
  it("keeps at most four calls in flight and queues the rest in order", async () => {
    const h = harness();
    h.cache.request(["A", "B", "C", "D", "E", "F"]);
    expect(h.calls).toEqual(["A", "B", "C", "D"]);
    expect(h.cache.inFlight()).toBe(SPARK_CONCURRENCY);
    h.pending.get("A")!([1, 2, 3]);
    await flush();
    expect(h.calls).toEqual(["A", "B", "C", "D", "E"]);
    expect(h.maxInFlight()).toBeLessThanOrEqual(SPARK_CONCURRENCY);
    expect(h.cache.get("A")).toEqual([1, 2, 3]);
  });
  it("hides and refetches series older than five minutes", async () => {
    const h = harness();
    h.cache.request(["A"]);
    h.pending.get("A")!([1, 2]);
    await flush();
    h.cache.request(["A"]);
    expect(h.calls).toEqual(["A"]);
    h.advance(SPARK_TTL_MS + 1);
    expect(h.cache.get("A")).toBeNull();
    h.cache.request(["A"]);
    expect(h.calls).toEqual(["A", "A"]);
  });
  it("a new request replaces what is still queued", async () => {
    const h = harness();
    h.cache.request(["A", "B", "C", "D", "E", "F"]);
    h.cache.request(["X"]);
    for (const coin of ["A", "B", "C", "D"]) h.pending.get(coin)!([1, 2]);
    await flush();
    expect(h.calls).toEqual(["A", "B", "C", "D", "X"]);
  });
  it("failures are retried only after a minute, and fewer than two closes count as a failure", async () => {
    const h = harness();
    h.cache.request(["A"]);
    h.pending.get("A")!([1]);
    await flush();
    expect(h.cache.get("A")).toBeNull();
    h.cache.request(["A"]);
    expect(h.calls).toEqual(["A"]);
    h.advance(60_001);
    h.cache.request(["A"]);
    expect(h.calls).toEqual(["A", "A"]);
  });
  it("clear drops everything and ignores late answers", async () => {
    const h = harness();
    h.cache.request(["A"]);
    h.cache.clear();
    h.pending.get("A")!([1, 2]);
    await flush();
    expect(h.cache.get("A")).toBeNull();
  });
  it("clear does not reset the in-flight cap: no fifth load starts until one settles", async () => {
    const h = harness();
    h.cache.request(["A", "B", "C", "D"]);
    expect(h.cache.inFlight()).toBe(4);
    h.cache.clear();
    h.cache.request(["E", "F", "G"]);
    expect(h.calls).toEqual(["A", "B", "C", "D"]);
    expect(h.cache.inFlight()).toBe(4);
    h.pending.get("B")!([1, 2]);
    await flush();
    expect(h.calls).toEqual(["A", "B", "C", "D", "E"]);
    expect(h.cache.get("B")).toBeNull();
    expect(h.maxInFlight()).toBeLessThanOrEqual(SPARK_CONCURRENCY);
    expect(h.cache.inFlight()).toBe(4);
  });
  it("draws a polyline inside the box", () => {
    const points = sparkPath([1, 3, 2], 56, 18).split(" ").map((p) => p.split(",").map(Number));
    expect(points).toHaveLength(3);
    for (const [x, y] of points) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(56);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(18);
    }
    expect(sparkPath([1], 56, 18)).toBe("");
  });
});
