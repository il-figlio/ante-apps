import { describe, expect, it } from "vitest";
import { addWidget, moveWidget, newDashboard, parseDashboard, removeWidget, resizeWidget, sectionsFor, MAX_WIDGETS } from "./dashboards";
import { dashboardsKey, loadDashboards, loadWatchlist, saveDashboards, saveWatchlist, type StorageLike } from "./marketsStore";

function memory(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("watchlist persistence", () => {
  it("round-trips valid coins and drops junk", () => {
    const storage = memory();
    saveWatchlist(["BTC", "BTC", "ETH"], storage);
    expect(loadWatchlist(storage)).toEqual(["BTC", "ETH"]);
    storage.setItem("ante.markets.watchlist.v1", JSON.stringify(["BTC", 5, "bad coin"]));
    expect(loadWatchlist(storage)).toEqual(["BTC"]);
    storage.setItem("ante.markets.watchlist.v1", "{not json");
    expect(loadWatchlist(storage)).toEqual([]);
  });
});

describe("dashboard persistence is scoped to a project", () => {
  it("keeps each project's layouts separate", () => {
    const storage = memory();
    const a = newDashboard("A", "BTC");
    const b = newDashboard("B", "ETH");
    expect(saveDashboards("/work/one", [a], storage)).toEqual({ ok: true });
    expect(saveDashboards("/work/two", [b], storage)).toEqual({ ok: true });
    expect(loadDashboards("/work/one", storage)).toEqual({ status: "ok", dashboards: [a] });
    expect(loadDashboards("/work/two", storage)).toEqual({ status: "ok", dashboards: [b] });
    expect(loadDashboards("/work/three", storage)).toEqual({ status: "ok", dashboards: [] });
    expect(dashboardsKey("/work/one")).not.toBe(dashboardsKey("/work/two"));
  });
  it("stores layouts only, never market numbers", () => {
    const storage = memory();
    saveDashboards("/p", [newDashboard("A")], storage);
    const raw = storage.data.get(dashboardsKey("/p"))!;
    expect(Object.keys(JSON.parse(raw).dashboards[0]).sort()).toEqual(["coin", "id", "interval", "name", "widgets"]);
  });
  it("reports unreadable data as an error and leaves it untouched", () => {
    const key = dashboardsKey("/p");
    const storage = memory({ [key]: "{corrupt" });
    const result = loadDashboards("/p", storage);
    expect(result.status).toBe("error");
    expect(storage.data.get(key)).toBe("{corrupt");
  });
  it("surfaces write failures and missing project/storage", () => {
    const failing: StorageLike = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
    expect(saveDashboards("/p", [], failing)).toMatchObject({ ok: false });
    expect(saveDashboards("", [], memory())).toMatchObject({ ok: false });
    expect(saveDashboards("/p", [], null)).toMatchObject({ ok: false });
    expect(loadDashboards("", memory())).toEqual({ status: "ok", dashboards: [] });
  });
  it("reports a throwing read as an error", () => {
    const failing: StorageLike = { getItem: () => { throw new Error("denied"); }, setItem: () => {} };
    expect(loadDashboards("/p", failing).status).toBe("error");
  });
});

describe("dashboard layouts", () => {
  it("starts with chart, book, trades and stats", () => {
    expect(newDashboard("x").widgets.map((w) => w.kind)).toEqual(["chart", "book", "trades", "stats"]);
  });
  it("adds, moves, resizes and removes widgets, capped", () => {
    let d = newDashboard("x");
    const first = d.widgets[0].id;
    d = moveWidget(d, first, 1);
    expect(d.widgets[1].id).toBe(first);
    expect(moveWidget(d, d.widgets[0].id, -1)).toBe(d);
    d = resizeWidget(d, first);
    expect(d.widgets[1].size).toBe("half");
    d = removeWidget(d, first);
    expect(d.widgets).toHaveLength(3);
    for (let i = 0; i < 20; i++) d = addWidget(d, "chart");
    expect(d.widgets).toHaveLength(MAX_WIDGETS);
  });
  it("requests only the sections the widgets need", () => {
    const d = newDashboard("x");
    expect(sectionsFor(d.widgets).sort()).toEqual(["book", "candles", "funding", "stats", "trades"]);
    expect(sectionsFor(d.widgets.filter((w) => w.kind === "book"))).toEqual(["book"]);
  });
  it("rejects malformed stored dashboards", () => {
    expect(parseDashboard({ id: "a", name: "n", coin: "bad coin", widgets: [] })).toBeNull();
    expect(parseDashboard({ id: "a", name: "n", coin: "BTC", widgets: [{ id: "w", kind: "nope" }] })?.widgets).toEqual([]);
    expect(parseDashboard(null)).toBeNull();
  });
});
