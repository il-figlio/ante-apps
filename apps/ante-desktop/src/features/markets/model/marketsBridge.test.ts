import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { loadIndicators, searchMarkets, syncMenuBarCoins } from "./marketsBridge";

const config = (coins: string[]) => ({
  version: 1,
  enabled: false,
  items: [{ itemId: "markets-ticker", enabled: false }],
  titleItemId: null,
  tickerCoins: coins,
});
beforeEach(() => invoke.mockReset());

it("search sends hl_search's {query, limit, market?} and reads its real answer", async () => {
  invoke.mockResolvedValueOnce(
    JSON.stringify({
      query: "tsla",
      total: 1,
      results: [{ coin: "xyz:TSLA", market: "builder", dex: "xyz", base: "TSLA", display: "TSLA", maxLeverage: 10, szDecimals: 2 }],
      universe: { cached: true, ageSeconds: 4, size: 300 },
    }),
  );
  const hits = await searchMarkets("  tsla ", 5);
  expect(hits[0].ticker.display).toBe("TSLA");
  expect(invoke).toHaveBeenLastCalledWith("markets_call", { tool: "hl_search", arguments: { query: "tsla", limit: 5 } });
  invoke.mockResolvedValueOnce(JSON.stringify({ results: [] }));
  await searchMarkets("x".repeat(80), 500, "spot");
  expect(invoke).toHaveBeenLastCalledWith("markets_call", {
    tool: "hl_search",
    arguments: { query: "x".repeat(40), limit: 50, market: "spot" },
  });
  await expect(searchMarkets("   ")).rejects.toThrow();
  invoke.mockResolvedValueOnce("not json");
  await expect(searchMarkets("x")).rejects.toThrow();
});

it("indicators sends hl_indicators' {coin, interval, candleCount, indicators, tail, source}", async () => {
  invoke.mockResolvedValueOnce(
    JSON.stringify({
      feed: { kind: "hyperliquid" },
      coin: "BTC",
      interval: "1h",
      times: [1, 2],
      indicators: [{ id: "sma20", spec: { kind: "sma", n: 20 }, latest: { value: 1 }, tail: { value: [1, 1] } }],
    }),
  );
  const out = await loadIndicators("BTC", { interval: "1h", specs: [{ kind: "sma", n: 20 }] });
  expect(out).toMatchObject({ indicators: [{ id: "sma20" }] });
  expect(invoke).toHaveBeenLastCalledWith("markets_call", {
    tool: "hl_indicators",
    arguments: { coin: "BTC", interval: "1h", candleCount: 200, indicators: [{ kind: "sma", n: 20 }] },
  });
  invoke.mockResolvedValueOnce(JSON.stringify({ indicators: [] }));
  await loadIndicators("@7", { interval: "4h", candleCount: 5000, tail: 3, source: "hyperliquid" });
  expect(invoke).toHaveBeenLastCalledWith("markets_call", {
    tool: "hl_indicators",
    arguments: { coin: "@7", interval: "4h", candleCount: 500, tail: 3, source: "hyperliquid" },
  });
  invoke.mockResolvedValueOnce("not json");
  await expect(loadIndicators("BTC", { interval: "1h" })).rejects.toThrow();
});

it("the menu bar follows the watchlist coins and touches nothing else", async () => {
  invoke.mockImplementation(async (command: string) => {
    if (command === "menubar_get") return { config: config(["BTC"]), available: [], platform: "macos" };
    return undefined;
  });
  expect(await syncMenuBarCoins(["BTC", "xyz:TSLA"])).toBe(true);
  expect(invoke).toHaveBeenLastCalledWith("menubar_change", { change: { kind: "coins", coins: ["BTC", "xyz:TSLA"] } });
  invoke.mockClear();
  expect(await syncMenuBarCoins(["BTC"])).toBe(false);
  expect(await syncMenuBarCoins([])).toBe(false);
  expect(invoke.mock.calls.some(([c]) => c === "menubar_change")).toBe(false);
});
