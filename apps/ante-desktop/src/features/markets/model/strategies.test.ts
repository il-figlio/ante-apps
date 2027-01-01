import { describe, expect, it } from "vitest";
import type { SignalsResult, Simulation } from "./marketsFeeds";
import { DEFAULT_GRID, sanitizeGridParams, signalLevels, strategyContextPrompt, validateGridParams } from "./strategies";

describe("grid params", () => {
  it("accepts the defaults and flags out-of-range fields", () => {
    expect(validateGridParams(DEFAULT_GRID)).toEqual({});
    const errors = validateGridParams({ ...DEFAULT_GRID, rangePct: 1, levels: 2.5, market: "dex:X", allocationPct: NaN });
    expect(Object.keys(errors).sort()).toEqual(["allocationPct", "levels", "market", "rangePct"]);
  });
  it("treats an out-of-range stored config as unreadable instead of repairing it", () => {
    expect(sanitizeGridParams({ ...DEFAULT_GRID, levels: 99 })).toBeNull();
    expect(sanitizeGridParams(null)).toBeNull();
    expect(sanitizeGridParams({ ...DEFAULT_GRID, extra: "ignored" })).toEqual(DEFAULT_GRID);
  });
  it("snaps displayed levels to what grid_signals accepts", () => {
    expect([2, 5, 7, 8, 15, 16, 20].map(signalLevels)).toEqual([5, 5, 5, 10, 10, 20, 20]);
  });
});

describe("strategyContextPrompt", () => {
  const params = { ...DEFAULT_GRID, market: "AAA" };
  it("carries the parameters and asks for research only", () => {
    const text = strategyContextPrompt({ name: "My grid", params });
    expect(text).toContain('"My grid"');
    expect(text).toContain("AAA");
    expect(text).toContain("range ±10%");
    expect(text).toContain("no orders, wallets or keys");
    expect(text).not.toContain("Latest observed signals");
    expect(text).not.toContain("Last simulation");
  });
  it("includes signals and simulation only when they were run, stamped and labelled modeled", () => {
    const signals: SignalsResult = {
      coin: "AAA", fetchedAt: Date.parse("2026-01-01T00:00:00Z"), status: "suppressed", reason: "Spread too wide",
      levels: [], candles: [], tiles: [], warnings: [],
    };
    const simulation: Simulation = {
      fetchedAt: Date.parse("2026-01-01T00:01:00Z"), labelled: "x", market: "AAA", hours: 48, fidelity: null, notes: [],
      results: [{ capital: 10000, status: "complete", reason: null, netReturnPct: 1.5, closeoutEquity: null, fees: 3, funding: null, maxDrawdownPct: 2, filledCount: 4, equityCurve: [], warnings: [] }],
    };
    const text = strategyContextPrompt({ name: "", params, signals, simulation });
    expect(text).toContain("2026-01-01T00:00:00.000Z");
    expect(text).toContain("Spread too wide");
    expect(text).toContain("MODELED");
    expect(text).toContain("net 1.50%");
    expect(text).toContain("funding n/a");
    expect(text).toContain('"untitled"');
  });
});

describe("builder-dex labels in the agent prompt", () => {
  it("names a builder market by asset and venue, never the raw prefix", async () => {
    const { strategyContextPrompt, marketLabel, stripDexPrefixes, DEFAULT_GRID } = await import("./strategies");
    expect(marketLabel("xyz:TSLA")).toBe("TSLA (xyz perp)");
    expect(marketLabel("kPEPE")).toBe("PEPE ×1000");
    expect(marketLabel("BTC")).toBe("BTC");
    expect(stripDexPrefixes("Thin xyz:TSLA book, see https://x.y and 12:30")).toBe("Thin TSLA book, see https://x.y and 12:30");
    // Only a known dex id before a ticker is stripped.
    expect(stripDexPrefixes("ratio:2, spread:High, flx:GOLD, xyz:kPEPE, xyz:Tesla, abc:TSLA")).toBe(
      "ratio:2, spread:High, GOLD, kPEPE, xyz:Tesla, abc:TSLA",
    );
    // A dex seen in a parsed coin becomes known.
    expect(marketLabel("abc:TSLA")).toBe("TSLA (abc perp)");
    expect(stripDexPrefixes("abc:TSLA ratio:2")).toBe("TSLA ratio:2");
    const prompt = strategyContextPrompt({
      name: "t",
      params: { ...DEFAULT_GRID, market: "xyz:TSLA" },
      signals: { coin: "xyz:TSLA", fetchedAt: 0, status: "signals", levels: [], candles: [], tiles: [{ label: "xyz:TSLA mark", value: "1" }], warnings: ["wide xyz:TSLA spread"] },
    });
    expect(prompt).toContain("TSLA (xyz perp)");
    expect(prompt).not.toMatch(/xyz:/);
  });
});
