import { describe, expect, it } from "vitest";
import {
  addTv,
  assetOf,
  cleanItems,
  coinLabel,
  hlCoinsOf,
  hlTicker,
  loadProjectWatchlist,
  menuBarCoins,
  moveItem,
  parseSearchHits,
  quoteFor,
  normalizeTvSymbol,
  parseHlCoin,
  removeItem,
  saveProjectWatchlist,
  setOverride,
  tickersOf,
  toggleHl,
  tvSymbolFor,
  tvTicker,
  watchlistKey,
  type StorageLike,
  type WatchItem,
} from "./tickers";

const memory = (): StorageLike & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};
const hl = (symbol: string, tv?: string): WatchItem => ({ source: "hyperliquid", symbol, ...(tv ? { tv } : {}) });
const tv = (symbol: string): WatchItem => ({ source: "tradingview", symbol });

describe("names", () => {
  it("splits venue, asset and scale", () => {
    expect(parseHlCoin("BTC")).toMatchObject({ dex: null, base: "BTC", scale: 1 });
    expect(parseHlCoin("kPEPE")).toMatchObject({ dex: null, base: "PEPE", scale: 1000 });
    expect(parseHlCoin("xyz:TSLA")).toMatchObject({ dex: "xyz", base: "TSLA", scale: 1 });
    expect(parseHlCoin("@107")).toMatchObject({ spot: true });
    expect(parseHlCoin("PURR/USDC")).toMatchObject({ spot: true, scale: 1 });
    expect(parseHlCoin("bad name")).toBeNull();
    expect(assetOf("xyz:kPEPE")).toBe("PEPE");
  });

  it("never shows a dex prefix", () => {
    expect(coinLabel("xyz:TSLA")).toBe("TSLA");
    expect(coinLabel("kPEPE")).toBe("PEPE ×1000");
    expect(coinLabel("flx:GOLD")).toBe("GOLD");
    for (const coin of ["BTC", "kBONK", "xyz:NVDA", "vntl:SPACEX", "@5"]) {
      const ticker = hlTicker(coin);
      expect(ticker?.display).not.toContain(":");
      expect(ticker?.name).not.toContain(":");
    }
  });

  it("builds tickers with a venue chip and a scale", () => {
    expect(hlTicker("xyz:TSLA")).toMatchObject({ market: "builder", venue: "xyz", display: "TSLA", name: "TSLA" });
    expect(hlTicker("kPEPE")).toMatchObject({ market: "perp", scale: 1000, display: "PEPE ×1000", name: "PEPE" });
    expect(hlTicker("BTC")).toMatchObject({ market: "perp", id: "hl:BTC" });
    expect(hlTicker("@107")).toMatchObject({ market: "spot" });
    expect(hlTicker("x y")).toBeNull();
  });
});

describe("tvSymbolFor", () => {
  it("maps core perps to Binance perpetuals", () => {
    expect(tvSymbolFor("BTC")).toMatchObject({ symbol: "BINANCE:BTCUSDT.P", approximate: false });
    expect(tvSymbolFor("HYPE")).toMatchObject({ symbol: "BINANCE:HYPEUSDT.P", approximate: true });
  });

  it("strips k and uses the 1000 contract where Binance has one", () => {
    expect(tvSymbolFor("kPEPE")).toMatchObject({ symbol: "BINANCE:1000PEPEUSDT.P", approximate: false, basis: "derived" });
    expect(tvSymbolFor("kSOMETHING")).toMatchObject({ symbol: "BINANCE:SOMETHINGUSDT.P", approximate: true });
    expect(hlTicker("kPEPE")?.scale).toBe(1000);
  });

  it("maps builder equities through a table", () => {
    expect(tvSymbolFor("xyz:TSLA")).toMatchObject({ symbol: "NASDAQ:TSLA", approximate: false, basis: "table" });
    expect(tvSymbolFor("flx:ORCL").symbol).toBe("NYSE:ORCL");
    expect(tvSymbolFor("xyz:GOLD")).toMatchObject({ symbol: "OANDA:XAUUSD", approximate: true });
  });

  it("falls back to a search for unknown builder markets and spot", () => {
    const unknown = tvSymbolFor("vntl:SPACEX");
    expect(unknown).toMatchObject({ symbol: null, approximate: true, basis: "search" });
    expect(unknown.url).toContain("symbol=SPACEX");
    expect(unknown.url).not.toContain("vntl");
    expect(tvSymbolFor("@107").basis).toBe("search");
  });

  it("prefers the per-ticker override and TradingView tickers keep their own symbol", () => {
    expect(tvSymbolFor({ source: "hyperliquid", symbol: "xyz:TSLA", tvOverride: "bats:tsla" })).toMatchObject({
      symbol: "BATS:TSLA",
      basis: "override",
      approximate: false,
    });
    expect(tvSymbolFor({ source: "tradingview", symbol: "NASDAQ:TSLA" })).toMatchObject({ symbol: "NASDAQ:TSLA", basis: "native" });
    expect(tvSymbolFor({ source: "hyperliquid", symbol: "BTC", tvOverride: "junk" }).basis).toBe("derived");
    expect(tvSymbolFor("BTC").url).toBe("https://www.tradingview.com/chart/?symbol=BINANCE%3ABTCUSDT.P");
  });

  it("carries tvSymbol and approximate on the ticker", () => {
    expect(hlTicker("xyz:TSLA")).toMatchObject({ tvSymbol: "NASDAQ:TSLA", approximate: false });
    expect(hlTicker("vntl:SPACEX")?.tvSymbol).toBeUndefined();
    expect(hlTicker("vntl:SPACEX")?.approximate).toBe(true);
    expect(hlTicker("BTC", "coinbase:btcusd")).toMatchObject({ tvSymbol: "COINBASE:BTCUSD", tvOverride: "COINBASE:BTCUSD" });
  });
});

describe("normalizeTvSymbol", () => {
  it("accepts symbols and TradingView links only", () => {
    expect(normalizeTvSymbol(" nasdaq:tsla ")).toBe("NASDAQ:TSLA");
    expect(normalizeTvSymbol("BINANCE:BTCUSDT.P")).toBe("BINANCE:BTCUSDT.P");
    expect(normalizeTvSymbol("CME_MINI:ES1!")).toBe("CME_MINI:ES1!");
    expect(normalizeTvSymbol("https://www.tradingview.com/chart/?symbol=NASDAQ%3AAAPL")).toBe("NASDAQ:AAPL");
    expect(normalizeTvSymbol("https://www.tradingview.com/symbols/NASDAQ-MSFT/")).toBe("NASDAQ:MSFT");
    expect(normalizeTvSymbol("https://evil.example/chart/?symbol=NASDAQ%3AAAPL")).toBeNull();
    expect(normalizeTvSymbol("TSLA")).toBeNull();
    expect(normalizeTvSymbol("")).toBeNull();
    expect(normalizeTvSymbol("javascript:alert(1)")).toBeNull();
  });

  it("makes link-only tickers", () => {
    expect(tvTicker("nasdaq:tsla")).toMatchObject({
      id: "tv:NASDAQ:TSLA",
      source: "tradingview",
      market: "equity",
      display: "TSLA",
      venue: "NASDAQ",
    });
    expect(tvTicker("FX:EURUSD")?.market).toBe("fx");
    expect(tvTicker("nope")).toBeNull();
  });
});

describe("watchlist operations", () => {
  const items = [hl("BTC"), tv("NASDAQ:TSLA"), hl("xyz:NVDA"), hl("kPEPE"), hl("ETH")];

  it("toggles, adds, removes and moves", () => {
    expect(hlCoinsOf(toggleHl(items, "SOL"))).toEqual(["BTC", "xyz:NVDA", "kPEPE", "ETH", "SOL"]);
    expect(hlCoinsOf(toggleHl(items, "BTC"))).toEqual(["xyz:NVDA", "kPEPE", "ETH"]);
    expect(addTv(items, "nyse:orcl").items.at(-1)).toEqual(tv("NYSE:ORCL"));
    expect(addTv(items, "oops").error).toMatch(/EXCHANGE:SYMBOL/);
    expect(addTv(items, "NASDAQ:TSLA").error).toMatch(/already/);
    expect(removeItem(items, "tv:NASDAQ:TSLA")).toHaveLength(4);
    expect(moveItem(items, "hl:ETH", -2).map((i) => i.symbol)).toEqual(["BTC", "NASDAQ:TSLA", "ETH", "xyz:NVDA", "kPEPE"]);
    expect(moveItem(items, "hl:BTC", -1)).toEqual(items);
    expect(moveItem(items, "hl:missing", 1)).toEqual(items);
  });

  it("sets and clears a TradingView override on Hyperliquid tickers only", () => {
    const set = setOverride(items, "hl:BTC", "coinbase:btcusd").items;
    expect(set[0]).toEqual(hl("BTC", "COINBASE:BTCUSD"));
    expect(setOverride(set, "hl:BTC", "").items[0]).toEqual(hl("BTC"));
    expect(setOverride(items, "hl:BTC", "bad").error).toBeTruthy();
    expect(setOverride(items, "tv:NASDAQ:TSLA", "NYSE:X").items[1]).toEqual(tv("NASDAQ:TSLA"));
  });

  it("drives the menu bar from Hyperliquid tickers in watchlist order, TradingView excluded", () => {
    expect(menuBarCoins(items)).toEqual(["BTC", "xyz:NVDA", "kPEPE", "ETH"]);
    expect(menuBarCoins([tv("NASDAQ:TSLA"), hl("@107"), hl("SOL")])).toEqual(["SOL"]);
    expect(menuBarCoins([...items, hl("SOL"), hl("DOGE")])).toHaveLength(5);
    expect(menuBarCoins([tv("NASDAQ:TSLA")])).toEqual([]);
  });

  it("builds a ticker for every item", () => {
    expect(tickersOf(items).map((t) => t.display)).toEqual(["BTC", "TSLA", "NVDA", "PEPE ×1000", "ETH"]);
  });
});

describe("persistence", () => {
  it("round-trips one watchlist per project", () => {
    const storage = memory();
    const list = { items: [hl("BTC"), tv("NASDAQ:TSLA"), hl("xyz:TSLA", "NASDAQ:TSLA")], menuBar: false };
    expect(saveProjectWatchlist("/work/a", list, storage)).toEqual({ ok: true });
    expect(loadProjectWatchlist("/work/a", [], storage)).toEqual({ status: "ok", watchlist: list, seeded: false });
    expect(loadProjectWatchlist("/work/b", [], storage)).toMatchObject({ status: "ok", seeded: true, watchlist: { items: [] } });
    expect(watchlistKey("/work/a")).not.toBe(watchlistKey("/work/b"));
  });

  it("seeds an empty project from the old global list", () => {
    const seeded = loadProjectWatchlist("/work/a", ["BTC", "xyz:TSLA", "bad name", "BTC"], memory());
    expect(seeded).toMatchObject({ status: "ok", seeded: true });
    if (seeded.status === "ok") expect(seeded.watchlist.items).toEqual([hl("BTC"), hl("xyz:TSLA")]);
  });

  it("drops malformed entries and reports unreadable data without overwriting it", () => {
    expect(cleanItems([hl("BTC"), { source: "hyperliquid", symbol: "bad name" }, { source: "tradingview", symbol: "TSLA" }, null, hl("BTC")])).toEqual([hl("BTC")]);
    const storage = memory();
    storage.setItem(watchlistKey("/work/a"), "{nope");
    expect(loadProjectWatchlist("/work/a", ["BTC"], storage).status).toBe("error");
    storage.setItem(watchlistKey("/work/a"), JSON.stringify({ version: 9, items: [] }));
    expect(loadProjectWatchlist("/work/a", [], storage).status).toBe("error");
    expect(storage.getItem(watchlistKey("/work/a"))).toContain("9");
    expect(saveProjectWatchlist("/x", { items: [], menuBar: true }, null).ok).toBe(false);
  });

  it("caps the list", () => {
    const many = Array.from({ length: 80 }, (_, i) => hl(`C${i}`));
    expect(cleanItems(many)).toHaveLength(50);
  });
});

describe("parseSearchHits", () => {
  // Shape of a real `hl_search` answer (markets-mcp fixtures, synthetic coins).
  const real = JSON.stringify({
    source: "Hyperliquid public info API (api.hyperliquid.xyz), read-only",
    fetchedAt: "2023-11-14T22:30:00.000Z",
    query: "te",
    total: 5,
    results: [
      { coin: "TESTA", market: "perp", base: "TESTA", display: "TESTA", maxLeverage: 20, szDecimals: 3 },
      { coin: "tdex:TSLA", market: "builder", dex: "tdex", base: "TSLA", display: "TSLA", maxLeverage: 10, szDecimals: 2 },
      { coin: "kPEPE", market: "perp", base: "kPEPE", display: "kPEPE", maxLeverage: 10, szDecimals: 0 },
      { coin: "TESTX/USDC", market: "spot", base: "TESTX", quote: "USDC", display: "TESTX/USDC", canonical: true, szDecimals: 2 },
      { coin: "@7", market: "spot", base: "TESTY", quote: "USDC", display: "TESTY/USDC", canonical: false, szDecimals: 3 },
    ],
    universe: { cached: false, ageSeconds: 0, size: 5 },
    fallbackFeeds: [{ base: "DOGE", venues: ["coinbase"], note: "x" }],
  });

  it("reads a real hl_search answer: perps, builders, k markets and both spot name forms", () => {
    const hits = parseSearchHits(real);
    expect(hits?.map((h) => [h.ticker.symbol, h.ticker.market, h.ticker.display, h.price])).toEqual([
      ["TESTA", "perp", "TESTA", null],
      ["tdex:TSLA", "builder", "TSLA", null],
      ["kPEPE", "perp", "PEPE ×1000", null],
      ["TESTX/USDC", "spot", "TESTX/USDC", null],
      ["@7", "spot", "TESTY/USDC", null],
    ]);
    expect(hits?.[1].ticker.venue).toBe("tdex");
  });

  it("skips junk and duplicates; answers without a results list are unreadable", () => {
    const text = JSON.stringify({ results: [{ coin: "xyz:TSLA", market: "builder" }, { coin: "bad name" }, null, { coin: "xyz:TSLA" }] });
    expect(parseSearchHits(text)?.map((h) => h.ticker.display)).toEqual(["TSLA"]);
    expect(parseSearchHits(JSON.stringify({ results: [] }))).toEqual([]);
    expect(parseSearchHits(JSON.stringify({ markets: [{ coin: "BTC" }] }))).toBeNull();
    expect(parseSearchHits("nope")).toBeNull();
    expect(parseSearchHits("{}")).toBeNull();
  });
});

describe("quoteFor", () => {
  it("prefers the live row, falls back to candles, else nothing", () => {
    expect(quoteFor({ price: 100, change24h: 0.02 }, [90, 95])).toEqual({ price: 100, change: 0.02, from: "list" });
    expect(quoteFor({ price: null, change24h: null }, [100, 103])).toMatchObject({ price: 103, from: "candles" });
    expect(quoteFor(null, [100, 110]).change).toBeCloseTo(0.1);
    expect(quoteFor(null, null)).toEqual({ price: null, change: null, from: null });
    expect(quoteFor(null, [5])).toEqual({ price: null, change: null, from: null });
    expect(quoteFor({ price: 1, change24h: null }, null).change).toBeNull();
  });
});
