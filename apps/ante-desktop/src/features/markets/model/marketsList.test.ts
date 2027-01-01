import { describe, expect, it } from "vitest";
import type { MarketRow } from "./marketsFeeds";
import {
  flatRows,
  fundingStrip,
  listRows,
  missingFromFeed,
  moveCursor,
  overviewTiles,
  searchScore,
  showsFunding,
  symmetricAxis,
  tabOrder,
  toggleWatch,
  topMovers,
} from "./marketsList";

// Synthetic fixtures for tests only; never used by the production view.
const BASE = 0.0000125;
const row = (coin: string, over: Partial<MarketRow> = {}): MarketRow => ({
  coin,
  price: 100,
  mark: 100,
  change24h: 0,
  funding: BASE,
  openInterestUsd: 1,
  volume24h: 1000,
  maxLeverage: 10,
  ...over,
});
const rows = [
  row("AAA", { change24h: 0.1, volume24h: 5e6, funding: -0.0004, openInterestUsd: 9e6 }),
  row("BBB", { change24h: -0.2, volume24h: 9e6, funding: 0.0001, openInterestUsd: 5e6 }),
  row("CCC", { change24h: 0.05, volume24h: 100, funding: null }),
  row("DDD", { change24h: null, volume24h: null }),
  row("EEE", { change24h: -0.01, volume24h: 7e6 }),
];
const coins = (list: MarketRow[]) => list.map((r) => r.coin);

describe("tabs", () => {
  it("all ranks by volume with missing volume last, ties by name", () => {
    expect(coins(listRows({ rows, tab: "all" }).ranked)).toEqual(["BBB", "EEE", "AAA", "CCC", "DDD"]);
  });
  it("the Overview tab ranks like All", () => {
    expect(coins(listRows({ rows, tab: "overview" }).ranked)).toEqual(coins(listRows({ rows, tab: "all" }).ranked));
  });
  it("gainers are positive change, biggest first; losers negative, worst first; missing change is neither", () => {
    expect(coins(listRows({ rows, tab: "gainers" }).ranked)).toEqual(["AAA", "CCC"]);
    expect(coins(listRows({ rows, tab: "losers" }).ranked)).toEqual(["BBB", "EEE"]);
  });
  it("funding ranks by distance from the baseline and hides baseline rows", () => {
    const out = coins(listRows({ rows, tab: "funding" }).ranked);
    // AAA is 0.0004125 from the baseline, BBB 0.0000875; EEE and DDD sit at it; CCC has no rate.
    expect(out).toEqual(["AAA", "BBB"]);
  });
  it("watchlist keeps the user's order and ignores coins not in the feed", () => {
    expect(coins(listRows({ rows, tab: "watchlist", watchlist: ["EEE", "ZZZ", "AAA"] }).ranked)).toEqual(["EEE", "AAA"]);
  });
  it("All pins the watchlist as its own section, out of the ranked rows", () => {
    const list = listRows({ rows, tab: "all", watchlist: ["CCC"] });
    expect(coins(list.pinned)).toEqual(["CCC"]);
    expect(coins(list.ranked)).not.toContain("CCC");
    expect(coins(flatRows(list))[0]).toBe("CCC");
  });
  it("gainers/losers/funding pin nothing", () => {
    expect(listRows({ rows, tab: "gainers", watchlist: ["AAA"] }).pinned).toEqual([]);
  });
});

describe("search", () => {
  it("scores exact > prefix > contains > no match, case-insensitive, with an optional $", () => {
    expect(searchScore("BTC", "btc")).toBe(0);
    expect(searchScore("BTC", "$bt")).toBe(1);
    // The shown name counts: kBONK is BONK, xyz:TSLA is TSLA.
    expect(searchScore("kBONK", "bonk")).toBe(0);
    expect(searchScore("kBONK", "bon")).toBe(1);
    expect(searchScore("xyz:TSLA", "tsla")).toBe(0);
    expect(searchScore("xyz:TSLA", "sl")).toBe(2);
    expect(searchScore("ETH", "xyz")).toBe(3);
  });
  it("ranks exact before prefix before contains, then by the tab order", () => {
    const set = [
      row("XHYPE", { volume24h: 9e9 }),
      row("HYPER", { volume24h: 1 }),
      row("HYPE", { volume24h: 2 }),
      row("HYPEB", { volume24h: 5 }),
      row("BTC"),
    ];
    expect(coins(listRows({ rows: set, tab: "all", query: "hype" }).ranked)).toEqual(["HYPE", "HYPEB", "HYPER", "XHYPE"]);
  });
  it("applies within the tab", () => {
    expect(coins(listRows({ rows, tab: "gainers", query: "aa" }).ranked)).toEqual(["AAA"]);
  });
});

describe("stable order", () => {
  it("keeps captured positions when the ranking changes on refresh; new rows go last", () => {
    const order = tabOrder(rows, "all");
    const refreshed = [...rows.map((r) => (r.coin === "CCC" ? { ...r, volume24h: 1e12 } : r)), row("NEW", { volume24h: 1e13 })];
    expect(coins(listRows({ rows: refreshed, tab: "all", order }).ranked)).toEqual(["BBB", "EEE", "AAA", "CCC", "DDD", "NEW"]);
    expect(coins(listRows({ rows: refreshed, tab: "all" }).ranked)[0]).toBe("NEW");
  });
  it("does not depend on the server's order", () => {
    expect([...tabOrder([...rows].reverse(), "all")]).toEqual([...tabOrder(rows, "all")]);
  });
});

describe("cursor", () => {
  it("starts at the first or last row and clamps at the ends", () => {
    expect(moveCursor(rows, null, 1)).toBe("AAA");
    expect(moveCursor(rows, null, -1)).toBe("EEE");
    expect(moveCursor(rows, "AAA", -1)).toBe("AAA");
    expect(moveCursor(rows, "AAA", 1)).toBe("BBB");
    expect(moveCursor(rows, "EEE", 1)).toBe("EEE");
    expect(moveCursor([], "AAA", 1)).toBeNull();
  });
});

describe("watchlist", () => {
  it("toggles in and out", () => {
    expect(toggleWatch(["A"], "B")).toEqual(["A", "B"]);
    expect(toggleWatch(["A", "B"], "A")).toEqual(["B"]);
  });
  it("flags watched coins the live feed did not return", () => {
    expect(missingFromFeed(["AAA", "ZZZ"], rows)).toEqual(["ZZZ"]);
  });
});

describe("row funding", () => {
  it("shows APR only off the 0.00125%/h baseline", () => {
    expect(showsFunding(row("X", { funding: BASE }))).toBe(false);
    expect(showsFunding(row("X", { funding: BASE + 0.000005 }))).toBe(false);
    expect(showsFunding(row("X", { funding: BASE + 0.00001 }))).toBe(true);
    expect(showsFunding(row("X", { funding: -0.000001 }))).toBe(true);
    expect(showsFunding(row("X", { funding: null }))).toBe(false);
  });
});

describe("overview", () => {
  it("tiles: open interest, volume, perps up of N, crowded longs of N", () => {
    const tiles = overviewTiles(rows);
    expect(tiles.map((t) => t.id)).toEqual(["oi", "volume", "breadth", "crowded"]);
    expect(tiles[0].value).toBe("$14.00M");
    expect(tiles[2]).toMatchObject({ value: "2", denominator: "/4", detail: "2 down", tab: "gainers" });
    expect(tiles[2].tone).toBeUndefined();
    // BBB at 0.0001/h is 87.6% APR: crowded; AAA is negative.
    expect(tiles[3]).toMatchObject({ value: "1", denominator: "/4", tone: "warn", tab: "funding" });
    expect(tiles[3].detail).toContain("1 negative");
  });
  it("funding strip counts baseline perps without drawing them, unless watched", () => {
    const strip = fundingStrip(rows, ["EEE"]);
    expect(strip.total).toBe(4);
    expect(strip.atBaseline).toBe(2);
    const drawn = strip.rows.flatMap((r) => r.points.map((p) => p.coin));
    expect(drawn).toContain("EEE");
    expect(drawn).not.toContain("DDD");
    expect(strip.ticks).toContain(50);
    // AAA's -350% APR is clamped to the axis edge.
    expect(strip.min).toBe(-100);
    expect(strip.clipped).toBe(true);
  });
  it("top movers need real volume: gainers first then losers", () => {
    expect(coins(topMovers(rows))).toEqual(["AAA", "EEE", "BBB"]);
  });
  it("symmetric axis rounds up to 1, 2, 5 × 10ⁿ", () => {
    expect(symmetricAxis([3.2, -1])).toBe(5);
    expect(symmetricAxis([12])).toBe(20);
    expect(symmetricAxis([0.2])).toBe(1);
  });
});
