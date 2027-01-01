import { describe, expect, it } from "vitest";
import {
  coinsText,
  menuBarRows,
  parseCoins,
  titleCandidates,
  type MenuBarConfig,
  type MenuBarState,
} from "./menubar";

const config: MenuBarConfig = {
  version: 1,
  enabled: true,
  items: [
    { itemId: "show-app", enabled: true },
    { itemId: "plugin:gone:x", enabled: true },
    { itemId: "new-session", enabled: true },
    { itemId: "markets-ticker", enabled: false },
  ],
  titleItemId: null,
  tickerCoins: ["BTC"],
};
const state: MenuBarState = {
  config,
  platform: "macos",
  available: [
    { id: "show-app", label: "Show", plugin: false, hasValue: false, available: true, note: null },
    { id: "new-session", label: "New", plugin: false, hasValue: false, available: true, note: null },
    { id: "markets-ticker", label: "Ticker", plugin: false, hasValue: true, available: true, note: null },
  ],
};

describe("menu bar model", () => {
  it("lists rows in config order without absent plugin items", () => {
    expect(menuBarRows(state).map((r) => r.itemId)).toEqual(["show-app", "new-session", "markets-ticker"]);
  });

  it("offers only valued, available items as the title", () => {
    expect(titleCandidates(state).map((i) => i.id)).toEqual(["markets-ticker"]);
  });

  it("parses coins: split, dedupe, cap, default", () => {
    expect(parseCoins("btc, ETH  sol,BTC")).toEqual(["btc", "ETH", "sol"]);
    expect(parseCoins("a b c d e f g")).toHaveLength(5);
    expect(parseCoins(" , bad coin!, ")).toEqual(["bad"]);
    expect(parseCoins("")).toEqual(["BTC"]);
    expect(coinsText(["BTC", "ETH"])).toBe("BTC, ETH");
  });
});
