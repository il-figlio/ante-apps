// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleMarketsAction } from "../../agent-app/model/agentMarkets";
import { indicatorsKey, loadIndicatorSettings, saveIndicatorSettings, updateIndicator } from "../model/indicatorSettings";
import { newDashboard } from "../model/dashboards";
import { dashboardsKey, loadDashboards } from "../model/marketsStore";
import { loadProjectWatchlist, saveProjectWatchlist } from "../model/tickers";
import { MarketsView } from "./MarketsView";

const invoke = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isMaximized: async () => false, onResized: async () => () => {} }),
}));

// Synthetic fixtures: they exist only in this test file.
const FETCHED = new Date().toISOString();
const marketsAnswer = (markets: unknown[]) => JSON.stringify({ fetchedAt: FETCHED, markets });
const MARKETS = [
  { coin: "AAA", price: 10, change24h: 0.1, funding: 0.0001, volume24h: 9e6, openInterestUsd: 4e6, maxLeverage: 20 },
  { coin: "BBB", price: 5, change24h: -0.2, funding: 0.0000125, volume24h: 5e6, openInterestUsd: 2e6, maxLeverage: 10 },
];
const detailAnswer = (coin: string) =>
  JSON.stringify({
    fetchedAt: FETCHED,
    coin,
    stats: { coin, price: 10, change24h: 0.1 },
    candles: { interval: "1h", candles: [{ t: 1, o: 1, h: 2, l: 1, c: 2 }, { t: 2, o: 2, h: 3, l: 2, c: 3 }] },
    book: { status: "unavailable", error: "book feed down" },
    trades: [{ side: "buy", px: 10, sz: 1, time: 1 }],
    funding: { hours: 1, settlements: [], latestRate: 0.0001, meanRate: 0.0001, regime: "baseline" },
  });

type Handler = (tool: string, args: Record<string, unknown>) => string | Error;
function bridge(configured: boolean, handler: Handler = () => new Error("unexpected tool")) {
  invoke.mockImplementation(async (command: string, payload?: { tool: string; arguments: Record<string, unknown> }) => {
    if (command === "markets_status") return { configured, reason: configured ? "" : "ante-markets is not listed" };
    if (command === "markets_call") {
      const out = handler(payload!.tool, payload!.arguments);
      if (out instanceof Error) throw out.message;
      return out;
    }
    throw new Error(`unexpected command ${command}`);
  });
}

let container: HTMLDivElement;
let root: Root;
const onAskAgent = vi.fn();

async function mount(cwd = "/work/one") {
  await act(async () => {
    root.render(createElement(MarketsView, { tabbed: true, cwd, onClose: () => {}, onAskAgent }));
  });
  await flush();
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const text = () => container.textContent ?? "";
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await flush();
};
const byText = (selector: string, label: string) =>
  Array.from(container.querySelectorAll(selector)).find((el) => el.textContent?.trim() === label);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  invoke.mockReset();
  onAskAgent.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows an explicit not-configured state and makes no market call", async () => {
  bridge(false);
  await mount();
  expect(text()).toContain("ante-markets is not listed");
  expect(container.querySelector('[role="tablist"]')).toBeNull();
  expect(invoke.mock.calls.some(([command]) => command === "markets_call")).toBe(false);
});

const rowCoins = () => Array.from(container.querySelectorAll('table[aria-label="Markets"] tr[data-coin]'), (r) => r.getAttribute("data-coin"));
const tab = (label: string) =>
  Array.from(container.querySelectorAll('[role="tab"]')).find((el) => el.textContent?.trim().startsWith(label));
const key = async (target: Element | null, init: KeyboardEventInit) => {
  expect(target).toBeTruthy();
  await act(async () => {
    target!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
  await flush();
};
const marketsBridge = (extra: Handler = () => new Error("unexpected")) =>
  bridge(true, (tool, args) => {
    if (tool === "hl_markets") return marketsAnswer(MARKETS);
    if (tool === "hl_market") return detailAnswer(String(args.coin));
    return extra(tool, args);
  });

it("lists live markets in tabs and opens a tabbed detail with per-feed unavailable states", async () => {
  marketsBridge();
  await mount();
  expect(rowCoins()).toEqual(["AAA", "BBB"]);
  // Sentence-case headers, Spotlight row layout: leverage, change pill, funding APR off baseline only.
  expect(text()).toContain("Open interest");
  expect(container.querySelector("thead")?.className ?? "").not.toContain("uppercase");
  const aaa = container.querySelector('tr[data-coin="AAA"]')!;
  expect(aaa.textContent).toContain("20×");
  expect(aaa.textContent).toContain("+10.00%");
  expect(aaa.querySelector("[data-funding-apr]")?.textContent).toBe("+88%");
  expect(aaa.querySelector("[data-funding-apr]")?.getAttribute("title")).toContain("%/h");
  expect(container.querySelector('tr[data-coin="BBB"] [data-funding-apr]')).toBeNull();

  await click(tab("Losers"));
  expect(rowCoins()).toEqual(["BBB"]);

  await click(tab("All"));
  await click(container.querySelector('button[aria-label="Open AAA"]'));
  expect(container.querySelector('[data-markets-detail="AAA"]')).toBeTruthy();
  expect(Array.from(container.querySelectorAll('[role="tablist"][aria-label="Market detail"] [role="tab"]'), (t) => t.textContent)).toEqual([
    "Overview", "Chart", "Book", "Trades", "Funding",
  ]);
  expect(container.querySelectorAll("[data-tile]").length).toBe(8);

  await click(tab("Book"));
  expect(text()).toContain("book feed down");
  await click(tab("Chart"));
  expect(container.querySelector("canvas[data-chart-canvas]")).toBeTruthy();
  expect(text()).toContain("Open in TradingView");
  await click(tab("Trades"));
  expect(container.querySelector('table[aria-label="Recent trades"]')).toBeTruthy();
  expect(container.querySelector('table[aria-label="Flow by minute"]')).toBeTruthy();
  await click(tab("Funding"));
  expect(text()).toContain("APR");
  await click(container.querySelector('button[aria-label="Back to markets"]'));
  expect(container.querySelector('[data-markets-detail]')).toBeNull();
});

it("asks each tab for only the sections it shows; the chart asks for 300 candles", async () => {
  marketsBridge();
  await mount();
  await click(container.querySelector('button[aria-label="Open AAA"]'));
  await click(tab("Chart"));
  const detailCalls = invoke.mock.calls
    .filter(([command, payload]) => command === "markets_call" && payload.tool === "hl_market" && payload.arguments.coin === "AAA")
    .map(([, payload]) => payload.arguments);
  expect(detailCalls.some((a) => a.candleCount === 300 && String(a.sections) === "stats,candles")).toBe(true);
  expect(detailCalls.some((a) => (a.sections as string[]).includes("book") && a.candleCount === 24)).toBe(true);
});

it("shows the market overview: four tiles, the funding strip and top movers", async () => {
  marketsBridge();
  await mount();
  await click(tab("Overview"));
  expect(Array.from(container.querySelectorAll("[data-overview-tile]"), (t) => t.getAttribute("data-overview-tile"))).toEqual([
    "oi", "volume", "breadth", "crowded",
  ]);
  expect(text()).toContain("Funding across perps");
  expect(container.querySelector('[data-mover="AAA"]')).toBeTruthy();
  await click(container.querySelector('[data-overview-tile="crowded"]'));
  expect(tab("Funding")?.getAttribute("aria-selected")).toBe("true");
  expect(rowCoins()).toEqual(["AAA"]);
});

it("shows unavailable, with no numbers, when the live list fails", async () => {
  bridge(true, () => new Error(JSON.stringify({ status: "unavailable", error: "Hyperliquid is unreachable." })));
  await mount();
  expect(text()).toContain("Hyperliquid is unreachable.");
  expect(container.querySelector('table[aria-label="Markets"]')).toBeNull();
});

it("watchlist stars persist, pin a section on All and badge the tab", async () => {
  bridge(true, (tool) => (tool === "hl_markets" ? marketsAnswer(MARKETS) : new Error("x")));
  await mount();
  await click(container.querySelector('button[aria-label="Add BBB to watchlist"]'));
  expect(container.querySelector('tbody[data-section="watchlist"] tr[data-coin="BBB"]')).toBeTruthy();
  expect(container.querySelector("[data-watch-count]")?.textContent).toBe("1");
  await click(tab("Watchlist"));
  expect(rowCoins()).toEqual(["BBB"]);
  expect(localStorage.getItem("ante.markets.watchlist.v1")).toBe('["BBB"]');
});

it("is usable from the keyboard: search, move, open, switch tabs, watch, go back", async () => {
  marketsBridge();
  await mount();
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search markets"]')!;
  const root = container.querySelector("[data-markets-keys]")!;
  await key(root, { key: "/" });
  expect(document.activeElement).toBe(search);
  await key(search, { key: "ArrowRight" });
  expect(tab("Watchlist")?.getAttribute("aria-selected")).toBe("true");
  await key(search, { key: "Tab", shiftKey: true });
  expect(tab("All")?.getAttribute("aria-selected")).toBe("true");
  await key(search, { key: "ArrowDown" });
  expect(container.querySelector('tr[data-coin="AAA"]')?.getAttribute("aria-selected")).toBe("true");
  await key(document.activeElement, { key: "j" });
  expect(container.querySelector('tr[data-coin="BBB"]')?.getAttribute("aria-selected")).toBe("true");
  await key(document.activeElement, { key: "w" });
  expect(localStorage.getItem("ante.markets.watchlist.v1")).toBe('["BBB"]');
  await key(document.activeElement, { key: "Enter" });
  expect(container.querySelector('[data-markets-detail="BBB"]')).toBeTruthy();
  await key(document.activeElement, { key: "Tab" });
  expect(tab("Chart")?.getAttribute("aria-selected")).toBe("true");
  // On the Chart tab, ←/→ move the crosshair and 1–6 pick the interval.
  expect(container.querySelector("[data-chart-readout]")?.textContent).toContain("C 3.00");
  await key(document.activeElement, { key: "ArrowLeft" });
  expect(container.querySelector("[data-chart-readout]")?.textContent).toContain("C 2.00");
  expect(tab("Chart")?.getAttribute("aria-selected")).toBe("true");
  await key(document.activeElement, { key: "Escape" });
  expect(container.querySelector("[data-markets-detail]")).toBeTruthy();
  await key(document.activeElement, { key: "2" });
  expect(container.querySelector('[aria-label="Candle interval"] [aria-pressed="true"]')?.textContent).toBe("5m");
  await key(container.querySelector("[data-markets-detail]"), { key: "Escape" });
  expect(container.querySelector("[data-markets-detail]")).toBeNull();
});

it("offers the eight row actions on right-click and runs them", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  marketsBridge((tool) => new Error(`unexpected ${tool}`));
  invoke.mockImplementation(async (command: string, payload?: { tool: string; arguments: Record<string, unknown> }) => {
    if (command === "markets_status") return { configured: true, reason: "" };
    if (command === "menubar_change") return { platform: "macos", available: [], config: {} };
    if (command === "markets_call") {
      if (payload!.tool === "hl_markets") return marketsAnswer(MARKETS);
      if (payload!.tool === "hl_market") return detailAnswer(String(payload!.arguments.coin));
    }
    throw new Error(`unexpected ${command}`);
  });
  await mount();
  const menuItems = () => Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]'), (el) => el.textContent ?? "");
  const pick = async (label: string) => {
    const item = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find((el) => el.textContent?.startsWith(label));
    await click(item);
  };
  const openMenu = async () => {
    await act(async () => {
      container.querySelector('tr[data-coin="AAA"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    });
    await flush();
  };
  await openMenu();
  const labels = menuItems();
  expect(labels).toHaveLength(8);
  for (const label of ["Open details", "Add to watchlist", "Add alert…", "Set as menu bar ticker", "Copy price", "Copy coin", "Open on Hyperliquid", "Ask agent about this market"]) {
    expect(labels.some((l) => l.startsWith(label))).toBe(true);
  }
  await pick("Copy coin");
  expect(writeText).toHaveBeenLastCalledWith("AAA");
  await openMenu();
  await pick("Copy price");
  expect(writeText).toHaveBeenLastCalledWith("10");
  await openMenu();
  await pick("Set as menu bar ticker");
  expect(invoke).toHaveBeenCalledWith("menubar_change", { change: { kind: "tickerCoin", coin: "AAA" } });
  await openMenu();
  await pick("Ask agent about this market");
  expect(onAskAgent).toHaveBeenCalledTimes(1);
  expect(onAskAgent.mock.calls[0][0]).toContain("AAA");
  await openMenu();
  await pick("Add alert…");
  expect(tab("Alerts")?.getAttribute("aria-selected")).toBe("true");
});

it("draws row sparklines from in-memory closes and never stores them", async () => {
  marketsBridge();
  await mount();
  await flush();
  expect(container.querySelector('tr[data-coin="AAA"] svg[data-sparkline]')).toBeTruthy();
  const sparkCalls = invoke.mock.calls.filter(([command, payload]) => command === "markets_call" && String(payload.arguments.sections) === "candles");
  expect(sparkCalls.length).toBeGreaterThan(0);
  expect(sparkCalls.every(([, payload]) => payload.arguments.candleCount === 24 && payload.arguments.interval === "1h")).toBe(true);
  expect(Object.keys(localStorage).length === 0 || localStorage.getItem("ante.markets.sparks") === null).toBe(true);
});

it("asks the agent with strategy context without calling any tool beyond the listing", async () => {
  bridge(true, (tool) => (tool === "strategy_list" ? JSON.stringify({ strategies: [] }) : tool === "hl_markets" ? marketsAnswer([]) : new Error("unexpected " + tool)));
  await mount();
  await click(byText('[role="tab"]', "Strategies"));
  const name = container.querySelector<HTMLInputElement>('input[aria-label="Strategy name"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(name, "Range test");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const calls = invoke.mock.calls.length;
  await click(byText("button", "Ask agent to refine"));
  expect(onAskAgent).toHaveBeenCalledTimes(1);
  const prompt = onAskAgent.mock.calls[0][0] as string;
  expect(prompt).toContain('"Range test"');
  expect(prompt).toContain("BTC");
  // Opening the chat is a draft: nothing was saved, simulated or sent through the bridge.
  expect(invoke.mock.calls.length).toBe(calls);
});

it("saves dashboards per project and keeps them apart", async () => {
  bridge(true, (tool, args) => (tool === "hl_market" ? detailAnswer(String(args.coin)) : tool === "hl_markets" ? marketsAnswer([]) : new Error("x")));
  await mount("/work/one");
  await click(byText('[role="tab"]', "Dashboards"));
  await click(byText("button", "New dashboard"));
  expect(container.querySelector('input[aria-label="Dashboard name"]')).toBeTruthy();
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount("/work/two");
  await click(byText('[role="tab"]', "Dashboards"));
  expect(container.querySelector('input[aria-label="Dashboard name"]')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount("/work/one");
  await click(byText('[role="tab"]', "Dashboards"));
  expect(container.querySelector('input[aria-label="Dashboard name"]')).toBeTruthy();
});

/** What another window leaves behind: the stored value, and the browser's event once it arrives. */
const heardFromElsewhere = (key: string) => act(async () => void window.dispatchEvent(new StorageEvent("storage", { key })));

const watched = () => {
  const loaded = loadProjectWatchlist("/work/one");
  return loaded.status === "ok" ? loaded.watchlist.items.map((item) => item.symbol) : null;
};
const star = (coin: string, action: "Add" | "Remove") =>
  container.querySelector(`tr[data-coin="${coin}"] button[aria-label="${action} ${coin} ${action === "Add" ? "to" : "from"} watchlist"]`);

it("keeps what an agent did to the watchlist while Markets was open", async () => {
  bridge(true, (tool) => (tool === "hl_markets" ? marketsAnswer(MARKETS) : new Error("unexpected " + tool)));
  await mount();
  const agent = (action: string, coin: string) =>
    act(async () => void (await handleMarketsAction(action, { coin }, {}, { cwd: "/work/one" })));
  await agent("markets.watchlist.add", "AAA");
  // The open view shows it.
  expect(star("AAA", "Remove")).toBeTruthy();
  await click(star("BBB", "Add"));
  expect(watched()).toEqual(["AAA", "BBB"]);
  await agent("markets.watchlist.remove", "AAA");
  expect(star("AAA", "Add")).toBeTruthy();
  await click(star("BBB", "Remove"));
  expect(watched()).toEqual([]);
});

it("changes only the clicked ticker when another window's change has not been announced yet", async () => {
  bridge(true, (tool) => (tool === "hl_markets" ? marketsAnswer(MARKETS) : new Error("unexpected " + tool)));
  await mount();
  await click(star("AAA", "Add"));
  const items = (symbols: string[]) => symbols.map((symbol) => ({ source: "hyperliquid" as const, symbol }));
  const silently = (symbols: string[]) => {
    const quiet = vi.spyOn(window, "dispatchEvent").mockReturnValue(true);
    saveProjectWatchlist("/work/one", { items: items(symbols), menuBar: false });
    quiet.mockRestore();
  };
  silently(["CCC"]);
  // Unstarring what is already gone does not add it again.
  await click(star("AAA", "Remove"));
  expect(watched()).toEqual(["CCC"]);
  expect(loadProjectWatchlist("/work/one")).toMatchObject({ watchlist: { menuBar: false } });
});

it("keeps dashboards another window made, renamed or deleted", async () => {
  bridge(true, (tool, args) => (tool === "hl_market" ? detailAnswer(String(args.coin)) : tool === "hl_markets" ? marketsAnswer([]) : new Error("x")));
  await mount();
  await click(byText('[role="tab"]', "Dashboards"));
  await click(byText("button", "New dashboard"));
  const stored = () => {
    const loaded = loadDashboards("/work/one");
    return loaded.status === "ok" ? loaded.dashboards : [];
  };
  const [mine] = stored();
  // Written elsewhere; this window has not heard of it yet.
  localStorage.setItem(dashboardsKey("/work/one"), JSON.stringify({ version: 1, dashboards: [{ ...mine, name: "Renamed" }, { ...newDashboard("Theirs", "ETH") }] }));
  await click(container.querySelector('[aria-label="Remove Chart"]') ?? container.querySelector('[aria-label^="Remove "]'));
  expect(stored().map((d) => d.name)).toEqual(["Renamed", "Theirs"]);
  expect(stored()[0].widgets).toHaveLength(mine.widgets.length - 1);
  // A half-typed name survives news from elsewhere.
  const name = container.querySelector<HTMLInputElement>('input[aria-label="Dashboard name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Half ty");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  localStorage.setItem(dashboardsKey("/work/one"), JSON.stringify({ version: 1, dashboards: [...stored(), newDashboard("Third", "ETH")] }));
  await heardFromElsewhere(dashboardsKey("/work/one"));
  expect(byText("button", "Third")).toBeTruthy();
  expect(name.value).toBe("Half ty");
  // Deleted elsewhere: a change here does not bring it back.
  localStorage.setItem(dashboardsKey("/work/one"), JSON.stringify({ version: 1, dashboards: stored().slice(1) }));
  await click(container.querySelector('[aria-label^="Remove "]'));
  expect(stored().map((d) => d.name)).toEqual(["Theirs", "Third"]);
});

it("changes one chart indicator and keeps the others as another window set them", async () => {
  marketsBridge();
  await mount();
  await key(container.querySelector("[data-markets-keys]"), { key: "j" });
  await key(document.activeElement, { key: "Enter" });
  await click(tab("Chart"));
  await click(container.querySelector("[data-indicator-menu]"));
  const other = updateIndicator(loadIndicatorSettings("/work/one"), "rsi", { on: true, n: 21 });
  localStorage.setItem(indicatorsKey("/work/one"), JSON.stringify(other));
  const row = (id: string) => document.querySelector(`[data-indicator-row="${id}"] [role="switch"]`)!;
  const before = row("ema").getAttribute("aria-checked") === "true";
  await click(row("ema"));
  expect(loadIndicatorSettings("/work/one")).toEqual(updateIndicator(other, "ema", { on: !before }));
  await act(async () => void saveIndicatorSettings("/work/one", updateIndicator(other, "vwap", { on: true })));
  expect(row("vwap").getAttribute("aria-checked")).toBe("true");
  expect(row("rsi").getAttribute("aria-checked")).toBe("true");
});

it("asks before a dashboard is deleted", async () => {
  bridge(true, (tool, args) => (tool === "hl_market" ? detailAnswer(String(args.coin)) : tool === "hl_markets" ? marketsAnswer([]) : new Error("x")));
  await mount();
  await click(byText('[role="tab"]', "Dashboards"));
  await click(byText("button", "New dashboard"));
  const count = () => {
    const loaded = loadDashboards("/work/one");
    return loaded.status === "ok" ? loaded.dashboards.length : -1;
  };
  ask.mockResolvedValueOnce(false);
  await click(container.querySelector('[aria-label="Delete dashboard"]'));
  expect(count()).toBe(1);
  await click(container.querySelector('[aria-label="Delete dashboard"]'));
  expect(count()).toBe(0);
});

it("asks before saved dashboards that cannot be read are discarded", async () => {
  bridge(true, () => marketsAnswer([]));
  localStorage.setItem(dashboardsKey("/work/one"), "{ not json");
  await mount();
  await click(byText('[role="tab"]', "Dashboards"));
  const discard = () => click(byText("button", "Discard saved dashboards for this project"));
  ask.mockResolvedValueOnce(false);
  await discard();
  expect(localStorage.getItem(dashboardsKey("/work/one"))).toBe("{ not json");
  await discard();
  expect(loadDashboards("/work/one")).toMatchObject({ status: "ok", dashboards: [] });
});
