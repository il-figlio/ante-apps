import { describe, expect, it } from "vitest";
import {
  activeIndicators,
  clampParam,
  defaultIndicatorSettings,
  indicatorLabel,
  indicatorsKey,
  loadIndicatorSettings,
  parseIndicatorSettings,
  saveIndicatorSettings,
  updateIndicator,
} from "./indicatorSettings";

const memory = () => {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};

describe("parseIndicatorSettings", () => {
  it("returns the defaults for anything that is not an object", () => {
    for (const raw of [null, undefined, 3, "x", [], true]) expect(parseIndicatorSettings(raw)).toEqual(defaultIndicatorSettings());
  });
  it("starts with every indicator off", () => {
    expect(activeIndicators(defaultIndicatorSettings())).toEqual([]);
  });
  it("clamps and rounds parameters, ignoring junk", () => {
    const s = parseIndicatorSettings({
      sma: { on: true, n: 9999 },
      ema: { on: "yes", n: "20" },
      bollinger: { on: true, n: 20.6, k: 99 },
      rsi: { on: true, n: 1 },
      turtle: { on: true, system: 7 },
      grid: { on: true, levels: 1000, spacing: "weird" },
    });
    expect(s.sma).toEqual({ on: true, n: 400 });
    expect(s.ema).toEqual({ on: false, n: 50 });
    expect(s.bollinger).toEqual({ on: true, n: 21, k: 5 });
    expect(s.rsi).toEqual({ on: true, n: 2 });
    expect(s.turtle).toEqual({ on: true, system: 1 });
    expect(s.grid).toMatchObject({ on: true, levels: 60, spacing: "arithmetic", low: null, high: null });
  });
  it("keeps MACD fast below slow", () => {
    expect(parseIndicatorSettings({ macd: { on: true, fast: 30, slow: 10, signal: 5 } }).macd).toEqual({ on: true, fast: 12, slow: 26, signal: 5 });
    expect(parseIndicatorSettings({ macd: { fast: 5, slow: 20, signal: 4 } }).macd).toMatchObject({ fast: 5, slow: 20, signal: 4 });
  });
  it("drops a grid range that is not low < high, or not positive", () => {
    expect(parseIndicatorSettings({ grid: { low: 10, high: 5 } }).grid).toMatchObject({ low: null, high: null });
    expect(parseIndicatorSettings({ grid: { low: -1, high: 5 } }).grid).toMatchObject({ low: null, high: 5 });
    expect(parseIndicatorSettings({ grid: { low: 5, high: 10 } }).grid).toMatchObject({ low: 5, high: 10 });
  });
  it("clampParam rejects non-finite values", () => {
    expect(clampParam(NaN, 7, 1, 9)).toBe(7);
    expect(clampParam(Infinity, 7, 1, 9)).toBe(7);
    expect(clampParam(2.345, 7, 1, 9, false)).toBe(2.35);
  });
});

describe("updateIndicator and labels", () => {
  it("validates through the parser", () => {
    const s = updateIndicator(defaultIndicatorSettings(), "sma", { on: true, n: -4 });
    expect(s.sma).toEqual({ on: true, n: 2 });
    expect(activeIndicators(s)).toEqual(["sma"]);
  });
  it("labels carry the parameters", () => {
    const s = defaultIndicatorSettings();
    expect(indicatorLabel("sma", s)).toBe("SMA 20");
    expect(indicatorLabel("macd", s)).toBe("MACD 12,26,9");
    expect(indicatorLabel("bollinger", s)).toBe("BB 20, 2");
  });
});

describe("storage", () => {
  it("is keyed by project and round-trips", () => {
    const storage = memory();
    const s = updateIndicator(defaultIndicatorSettings(), "rsi", { on: true, n: 21 });
    expect(saveIndicatorSettings("/Users/a/one", s, storage)).toBe(true);
    expect(loadIndicatorSettings("/Users/a/one", storage).rsi).toEqual({ on: true, n: 21 });
    expect(loadIndicatorSettings("/Users/a/two", storage)).toEqual(defaultIndicatorSettings());
    expect(indicatorsKey("/Users/a/one")).not.toBe(indicatorsKey("/Users/a/two"));
    expect(indicatorsKey("")).toMatch(/:default$/);
  });
  it("survives corrupt, hostile or missing storage", () => {
    const storage = memory();
    storage.setItem(indicatorsKey("/p"), "{not json");
    expect(loadIndicatorSettings("/p", storage)).toEqual(defaultIndicatorSettings());
    storage.setItem(indicatorsKey("/p"), JSON.stringify({ sma: { on: true, n: "__proto__" } }));
    expect(loadIndicatorSettings("/p", storage).sma).toEqual({ on: true, n: 20 });
    expect(loadIndicatorSettings("/p", null)).toEqual(defaultIndicatorSettings());
    expect(saveIndicatorSettings("/p", defaultIndicatorSettings(), null)).toBe(false);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
    expect(loadIndicatorSettings("/p", throwing)).toEqual(defaultIndicatorSettings());
    expect(saveIndicatorSettings("/p", defaultIndicatorSettings(), throwing)).toBe(false);
  });
});
