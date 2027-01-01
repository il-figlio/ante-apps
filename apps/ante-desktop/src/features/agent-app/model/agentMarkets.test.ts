import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { handleAgentApp, type AgentAppHost } from "./agentApp";
import type { Session } from "../../sessions/model/session";
import { handleMarketsAction } from "./agentMarkets";
import { watchlistKey } from "../../markets/model/tickers";

const source = { id: "s1", cwd: "/tmp/p" } as unknown as Session;
const call = (action: string, input: Record<string, unknown> = {}, host: Partial<AgentAppHost> = {}) =>
  handleAgentApp(source, "r1", action, input, { isAnte: () => false, turnOrigin: () => "desktop", ...host } as AgentAppHost);

beforeEach(() => {
  invoke.mockReset();
  localStorage.clear();
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
});

describe("markets, views and menubar actions", () => {
  it("returns the unavailable reason instead of throwing", async () => {
    invoke.mockRejectedValue("not configured");
    const result = (await call("markets.list")) as { available: boolean; reason: string };
    expect(result.available).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it("edits the watchlist idempotently and validates coins", async () => {
    await call("markets.watchlist.add", { coin: "BTC" });
    await call("markets.watchlist.add", { coin: "BTC" });
    // Agents in a project read the project watchlist, which also carries display labels.
    expect(await call("markets.watchlist.list")).toEqual({ coins: ["BTC"], labels: ["BTC"] });
    expect(await call("markets.watchlist.remove", { coin: "BTC" })).toEqual({ coins: [], labels: [] });
    await expect(call("markets.watchlist.add", { coin: "bad coin!" })).rejects.toThrow(/coin/);
    await expect(call("markets.watchlist.add", { coin: "BTC", extra: 1 })).rejects.toThrow(/Unknown/);
  });

  it("opens views through the host and rejects unknown views", async () => {
    const openView = vi.fn();
    await call("markets.open", { coin: "ETH" }, { appTools: { openView } });
    expect(openView).toHaveBeenCalledWith("markets", { coin: "ETH" });
    await call("views.open", { view: "notes" }, { appTools: { openView } });
    expect(openView).toHaveBeenLastCalledWith("notes");
    await expect(call("views.open", { view: "nope" }, { appTools: { openView } })).rejects.toThrow(/view/);
    await expect(call("views.open", { view: "notes" })).rejects.toThrow(/not available/);
  });

  it("reads the menu bar without exposing more than its settings", async () => {
    invoke.mockResolvedValue({
      config: { version: 1, enabled: true, items: [{ itemId: "a", enabled: true }], titleItemId: null, tickerCoins: ["BTC"] },
      available: [{ id: "a", label: "A", plugin: false, hasValue: false, available: true, note: null }],
      platform: "macos",
    });
    const result = (await call("menubar.get")) as { enabled: boolean; tickerCoins: string[] };
    expect(result.enabled).toBe(true);
    expect(result.tickerCoins).toEqual(["BTC"]);
  });
});

describe("markets.search and markets.indicators", () => {
  it("searches through hl_search and labels builder and spot markets without a venue prefix", async () => {
    invoke.mockResolvedValue(
      JSON.stringify({
        query: "t",
        total: 3,
        results: [
          { coin: "tdex:TSLA", market: "builder", dex: "tdex", base: "TSLA", display: "TSLA", maxLeverage: 10, szDecimals: 2 },
          { coin: "kPEPE", market: "perp", base: "kPEPE", display: "kPEPE", maxLeverage: 10, szDecimals: 0 },
          { coin: "@7", market: "spot", base: "TESTY", quote: "USDC", display: "TESTY/USDC", canonical: false, szDecimals: 3 },
        ],
        universe: { cached: false, ageSeconds: 0, size: 3 },
      }),
    );
    const result = (await call("markets.search", { query: " tsla ", limit: 3 })) as {
      available: boolean;
      results: { coin: string; label: string; market: string; venue?: string }[];
    };
    expect(invoke).toHaveBeenCalledWith("markets_call", { tool: "hl_search", arguments: { query: "tsla", limit: 3 } });
    expect(result.available).toBe(true);
    expect(result.results).toEqual([
      { coin: "tdex:TSLA", label: "TSLA", market: "builder", venue: "tdex" },
      { coin: "kPEPE", label: "PEPE ×1000", market: "perp" },
      { coin: "@7", label: "TESTY/USDC", market: "spot" },
    ]);
    await expect(call("markets.search", { query: "  " })).rejects.toThrow(/query/);
    await expect(call("markets.search", { query: "btc", limit: 51 })).rejects.toThrow(/limit/);
    await expect(call("markets.search", { query: "btc", market: "spot" })).rejects.toThrow(/Unknown/);
    invoke.mockRejectedValue("not configured");
    expect(((await call("markets.search", { query: "btc" })) as { available: boolean }).available).toBe(false);
  });

  it("computes indicators through hl_indicators and validates the arguments", async () => {
    invoke.mockResolvedValue(
      JSON.stringify({ feed: { kind: "hyperliquid" }, coin: "BTC", interval: "1h", times: [1], indicators: [{ id: "sma20", latest: { value: 1 } }], observations: [] }),
    );
    const result = (await call("markets.indicators", {
      coin: "BTC",
      interval: "4h",
      candleCount: 120,
      indicators: [{ kind: "sma", n: 20 }],
    })) as { available: boolean; indicators: { id: string }[] };
    expect(invoke).toHaveBeenCalledWith("markets_call", {
      tool: "hl_indicators",
      arguments: { coin: "BTC", interval: "4h", candleCount: 120, indicators: [{ kind: "sma", n: 20 }] },
    });
    expect(result.available).toBe(true);
    expect(result.indicators[0].id).toBe("sma20");
    await expect(call("markets.indicators", { coin: "BTC", candleCount: 5 })).rejects.toThrow(/candleCount/);
    await expect(call("markets.indicators", { coin: "BTC", interval: "2h" })).rejects.toThrow(/interval/);
    await expect(call("markets.indicators", { coin: "BTC", indicators: [{ kind: "nope" }] })).rejects.toThrow(/indicators/);
    await expect(call("markets.indicators", { coin: "BTC", indicators: [] })).rejects.toThrow(/indicators/);
    await expect(call("markets.indicators", { coin: "bad coin" })).rejects.toThrow(/coin/);
  });
});

describe("project watchlist actions", () => {
  it("reads and writes the watchlist Markets shows for the caller's project", async () => {
    localStorage.setItem(
      watchlistKey("/work/a"),
      JSON.stringify({ version: 1, menuBar: false, items: [{ source: "hyperliquid", symbol: "xyz:TSLA" }, { source: "tradingview", symbol: "NASDAQ:NVDA" }] }),
    );
    const ctx = { cwd: "/work/a" };
    expect(await handleMarketsAction("markets.watchlist.list", {}, {}, ctx)).toEqual({ coins: ["xyz:TSLA"], labels: ["TSLA"] });
    expect(await handleMarketsAction("markets.watchlist.add", { coin: "kPEPE" }, {}, ctx)).toEqual({
      coins: ["xyz:TSLA", "kPEPE"],
      // labels line up with coins: TradingView-only items are not listed.
      labels: ["TSLA", "PEPE ×1000"],
    });
    const stored = JSON.parse(localStorage.getItem(watchlistKey("/work/a")) as string);
    expect(stored.menuBar).toBe(false);
    expect(stored.items).toHaveLength(3);
    expect(await handleMarketsAction("markets.watchlist.remove", { coin: "xyz:TSLA" }, {}, ctx)).toMatchObject({ coins: ["kPEPE"] });
    // Another project and the no-project path are separate.
    expect(await handleMarketsAction("markets.watchlist.list", {}, {}, { cwd: "/work/b" })).toMatchObject({ coins: [] });
    expect(await handleMarketsAction("markets.watchlist.list", {}, {})).toEqual({ coins: [] });
  });
});

describe("project watchlist safety and menu bar sync", () => {
  it("reports an unreadable project watchlist instead of falling back to the global list", async () => {
    localStorage.setItem("ante.markets.watchlist.v1", JSON.stringify(["ETH"]));
    localStorage.setItem(watchlistKey("/work/bad"), "{not json");
    const ctx = { cwd: "/work/bad" };
    const listed = (await handleMarketsAction("markets.watchlist.list", {}, {}, ctx)) as { available: boolean; reason: string };
    expect(listed.available).toBe(false);
    expect(listed.reason).toMatch(/unreadable/);
    await expect(handleMarketsAction("markets.watchlist.add", { coin: "BTC" }, {}, ctx)).rejects.toThrow(/unreadable/);
    // Left untouched.
    expect(localStorage.getItem(watchlistKey("/work/bad"))).toBe("{not json");
  });

  it("keeps the menu bar ticker in step when the project follows it", async () => {
    const config = (coins: string[]) => ({
      version: 1, enabled: true, items: [{ itemId: "markets-ticker", enabled: true }], titleItemId: null, tickerCoins: coins,
    });
    invoke.mockImplementation(async (command: string) =>
      command === "menubar_get" ? { config: config(["BTC"]), available: [], platform: "macos" } : undefined,
    );
    localStorage.setItem(
      watchlistKey("/work/m"),
      JSON.stringify({ version: 1, menuBar: true, items: [{ source: "hyperliquid", symbol: "BTC" }] }),
    );
    await handleMarketsAction("markets.watchlist.add", { coin: "ETH" }, {}, { cwd: "/work/m" });
    expect(invoke).toHaveBeenCalledWith("menubar_change", { change: { kind: "coins", coins: ["BTC", "ETH"] } });
    // A failing menu bar never fails the watchlist edit.
    invoke.mockReset();
    invoke.mockRejectedValue(new Error("no menu bar"));
    await expect(handleMarketsAction("markets.watchlist.remove", { coin: "ETH" }, {}, { cwd: "/work/m" })).resolves.toMatchObject({ coins: ["BTC"] });
    // Off: nothing is synced.
    localStorage.setItem(
      watchlistKey("/work/off"),
      JSON.stringify({ version: 1, menuBar: false, items: [] }),
    );
    invoke.mockReset();
    await handleMarketsAction("markets.watchlist.add", { coin: "SOL" }, {}, { cwd: "/work/off" });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("automations actions", () => {
  const automation = (id: string, cwd: string) => ({
    id, name: id, cwd, enabled: true, scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1,
    nextRunAt: 1, prompt: "p",
  });

  it("scopes the list to the caller's project", async () => {
    invoke.mockResolvedValue([automation("a", "/tmp/p"), automation("b", "/tmp/other")]);
    const result = (await call("automations.list")) as { automations: { id: string }[] };
    expect(result.automations.map((a) => a.id)).toEqual(["a"]);
  });

  it("runs through the host launcher and treats other projects as missing", async () => {
    const launchAutomation = vi.fn().mockResolvedValue(undefined);
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "automations_list") return [automation("a", "/tmp/p"), automation("b", "/tmp/other")];
      if (cmd === "automation_run_now") return { id: "run1" };
      return undefined;
    });
    const result = await call("automations.run", { id: "a" }, { appTools: { launchAutomation } });
    expect(result).toMatchObject({ started: true, runId: "run1" });
    expect(launchAutomation).toHaveBeenCalledOnce();
    await expect(call("automations.run", { id: "b" }, { appTools: { launchAutomation } })).rejects.toThrow(/not found/);
    await expect(call("automations.run", { id: "a" })).rejects.toThrow(/not available/);
  });

  it("refuses paused automations and an automation's own session running it again", async () => {
    const launchAutomation = vi.fn().mockResolvedValue(undefined);
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "automations_list")
        return [automation("a", "/tmp/p"), { ...automation("paused", "/tmp/p"), enabled: false }];
      if (cmd === "automation_run_now") return { id: "run1" };
      return undefined;
    });
    await expect(
      call("automations.run", { id: "paused" }, { appTools: { launchAutomation } }),
    ).rejects.toThrow(/paused/);
    const ownSession = { id: "s2", cwd: "/tmp/p", automationId: "a" } as unknown as Session;
    await expect(
      handleAgentApp(ownSession, "r2", "automations.run", { id: "a" }, {
        isAnte: () => false,
        turnOrigin: () => "desktop",
        appTools: { launchAutomation },
      } as unknown as AgentAppHost),
    ).rejects.toThrow(/cannot run itself/);
    expect(launchAutomation).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("automation_run_now", expect.anything());
  });
});
