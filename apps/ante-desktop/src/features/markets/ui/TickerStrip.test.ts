// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hlTicker, tvTicker, type Ticker, type WatchItem } from "../model/tickers";
import { TickerStrip } from "./TickerStrip";
import { WatchlistRail } from "./WatchlistRail";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (node: ReturnType<typeof createElement>) => act(async () => root.render(node));
const tickers = (): Ticker[] => [hlTicker("BTC"), hlTicker("xyz:TSLA"), hlTicker("kPEPE"), tvTicker("NASDAQ:NVDA")].flatMap((t) => t ?? []);
const rows = [
  { coin: "BTC", price: 74_000, change24h: 0.01, mark: null, funding: null, openInterestUsd: null, volume24h: null, maxLeverage: 40, oracle: null, openInterest: null },
];

it("the strip shows prices, hides builder prefixes, and keeps TradingView tickers link-only", async () => {
  const onOpen = vi.fn();
  const onOpenUrl = vi.fn();
  await render(
    createElement(TickerStrip, {
      tickers: tickers(),
      rows,
      spark: (coin: string) => (coin === "xyz:TSLA" ? [380, 390] : null),
      selected: null,
      onOpen,
      onOpenUrl,
      railOpen: false,
      onToggleRail: () => {},
    }),
  );
  const text = container.textContent ?? "";
  expect(text).not.toContain("xyz:");
  expect(text).toContain("TSLA");
  expect(container.querySelector("[data-venue-chip]")?.textContent).toBe("xyz");
  expect(text).toContain("×1000");
  // BTC from the list, TSLA from the hourly closes (not in the list).
  expect(container.querySelector('[data-ticker="hl:BTC"] [data-ticker-price]')?.textContent).toBe("74,000");
  expect(container.querySelector('[data-ticker="hl:xyz:TSLA"] [data-ticker-price]')?.textContent).toBe("390.00");
  await act(async () => (container.querySelector('[data-ticker="hl:BTC"]') as HTMLElement).click());
  expect(onOpen).toHaveBeenCalledWith("BTC");
  // The TradingView ticker opens a link and never opens a detail.
  await act(async () => (container.querySelector('[data-ticker="tv:NASDAQ:NVDA"]') as HTMLElement).click());
  expect(onOpenUrl).toHaveBeenCalledWith("https://www.tradingview.com/chart/?symbol=NASDAQ%3ANVDA");
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("the rail reorders, flags approximate links and lists the menu bar coins without TradingView", async () => {
  const items: WatchItem[] = [
    { source: "hyperliquid", symbol: "BTC" },
    { source: "tradingview", symbol: "NASDAQ:NVDA" },
    { source: "hyperliquid", symbol: "vntl:SPACEX" },
    { source: "hyperliquid", symbol: "kPEPE" },
  ];
  const onItems = vi.fn();
  const onMenuBar = vi.fn();
  await render(
    createElement(WatchlistRail, { items, menuBar: true, problem: null, onItems, onMenuBar, onOpen: () => {}, onOpenUrl: () => {} }),
  );
  const text = container.textContent ?? "";
  expect(text).not.toContain("vntl:");
  expect(text).toContain("SPACEX");
  // vntl:SPACEX has no TradingView listing in the table, so its link is a search and approximate.
  expect(container.querySelector('[data-watch-item="hl:vntl:SPACEX"] [data-approximate]')).toBeTruthy();
  expect(container.querySelector('[data-watch-item="hl:BTC"] [data-approximate]')).toBeNull();
  // Only Hyperliquid tickers are in the menu bar.
  expect(container.querySelector('[data-watch-item="tv:NASDAQ:NVDA"]')?.textContent).not.toContain("menu bar");
  expect(container.querySelector('[data-watch-item="hl:BTC"]')?.textContent).toContain("menu bar");
  await act(async () => (container.querySelector('[aria-label="Move PEPE ×1000 up"]') as HTMLElement).click());
  expect(onItems.mock.calls[0][0](items)).toEqual([items[0], items[1], items[3], items[2]]);
  await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLElement).click());
  expect(onMenuBar).toHaveBeenCalledWith(false);
});
