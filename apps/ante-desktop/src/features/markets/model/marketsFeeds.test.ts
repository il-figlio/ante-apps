import { describe, expect, it } from "vitest";
import { describeToolError, parseMarketDetail, parseMarkets, parseSignals, parseSimulation, parseStrategyList } from "./marketsFeeds";

const at = "2026-01-01T00:00:00.000Z";
const wrap = (value: unknown) => JSON.stringify(value);

describe("parseMarkets", () => {
  it("reads rows, keeping missing numbers null", () => {
    const out = parseMarkets(wrap({ fetchedAt: at, markets: [{ coin: "AAA", price: 2, change24h: null, funding: "x", volume24h: 5 }] }));
    expect(out.fetchedAt).toBe(Date.parse(at));
    expect(out.markets[0]).toMatchObject({ coin: "AAA", price: 2, change24h: null, funding: null, volume24h: 5 });
  });
  it("rejects answers with no timestamp, no list, or only unreadable rows", () => {
    expect(() => parseMarkets(wrap({ markets: [] }))).toThrow(/timestamp/);
    expect(() => parseMarkets(wrap({ fetchedAt: at }))).toThrow(/list/);
    expect(() => parseMarkets(wrap({ fetchedAt: at, markets: [{ coin: "bad coin" }] }))).toThrow(/readable/);
    expect(() => parseMarkets("nope")).toThrow(/JSON/);
  });
});

describe("parseMarketDetail", () => {
  const detail = {
    fetchedAt: at,
    coin: "AAA",
    stats: { coin: "AAA", price: 1, fundingRegime: "baseline", fundingAprPct: 10.9 },
    candles: { interval: "1h", candles: [{ t: 1, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 }, { t: 2, o: "x" }] },
    book: { status: "unavailable", error: "book down" },
    trades: [{ side: "buy", px: 1, sz: 2, time: 3 }, { side: "weird", px: 1, sz: 1, time: 1 }],
    funding: { hours: 3, settlements: [{ time: 1, rate: 0.1, premium: null }], latestRate: 0.1, meanRate: 0.1, regime: "baseline" },
  };
  it("keeps each section's own state", () => {
    const parsed = parseMarketDetail(wrap(detail), "AAA");
    expect(parsed.book).toEqual({ status: "unavailable", error: "book down" });
    expect(parsed.candles.status === "ready" && parsed.candles.data.candles).toHaveLength(1);
    expect(parsed.trades.status === "ready" && parsed.trades.data).toHaveLength(1);
    expect(parsed.stats.status).toBe("ready");
  });
  it("marks absent sections absent and unreadable ones unavailable", () => {
    const parsed = parseMarketDetail(wrap({ ...detail, trades: undefined, funding: "garbage" }), "AAA");
    expect(parsed.trades).toEqual({ status: "absent" });
    expect(parsed.funding.status).toBe("unavailable");
  });
  it("refuses an answer for another market", () => {
    expect(() => parseMarketDetail(wrap(detail), "BBB")).toThrow(/different market/);
  });
});

describe("signals, simulation and strategies", () => {
  it("parses signal blocks and a suppressed reason", () => {
    const signals = parseSignals(
      wrap({
        fetchedAt: at, coin: "AAA", status: "signals",
        blocks: [
          { kind: "grid-chart", gridLevels: [1, 2, 3], currentPrice: 2, candles: [] },
          { kind: "stats", tiles: [{ label: "Spacing", value: "5 bps" }] },
          { kind: "action-card", rows: [{ label: "Spacing ≤ spread", state: "warn" }] },
        ],
      }),
    );
    expect(signals.levels).toEqual([1, 2, 3]);
    expect(signals.tiles).toEqual([{ label: "Spacing", value: "5 bps" }]);
    expect(signals.warnings).toEqual(["Spacing ≤ spread"]);
    expect(parseSignals(wrap({ fetchedAt: at, coin: "AAA", status: "suppressed", reason: "stale" })).reason).toBe("stale");
  });
  it("parses simulation results and keeps the modeled label", () => {
    const sim = parseSimulation(
      wrap({
        fetchedAt: at, kind: "simulation", labelled: "MODELED REPLAY", config: { market: "AAA" }, window: { hours: 48 },
        results: [{ capital: 10000, status: "complete", netReturnPct: -1.2, equityCurve: [{ t: 1, equity: 9900 }] }, { nope: 1 }],
        notes: ["n"],
      }),
    );
    expect(sim.labelled).toBe("MODELED REPLAY");
    expect(sim.results).toHaveLength(1);
    expect(sim.results[0].equityCurve).toEqual([9900]);
    expect(() => parseSimulation(wrap({ fetchedAt: at, kind: "other" }))).toThrow();
  });
  it("parses the strategy list", () => {
    expect(parseStrategyList(wrap({ strategies: [{ id: "a", name: "A", market: "BTC" }, { id: 1 }] }))).toEqual([
      { id: "a", name: "A", market: "BTC", updatedAt: null },
    ]);
  });
  it("turns tool errors into readable text", () => {
    expect(describeToolError(new Error(JSON.stringify({ status: "unavailable", error: "down" })))).toBe("down");
    expect(describeToolError("plain")).toBe("plain");
    expect(describeToolError(undefined)).toMatch(/did not answer/);
  });
});
