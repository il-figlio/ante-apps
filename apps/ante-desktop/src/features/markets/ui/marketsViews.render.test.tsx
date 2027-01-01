// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { AlertsTab } from "./AlertsTab";
import { StrategiesTab } from "./StrategiesTab";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

const bridge = vi.hoisted(() => ({
  listStrategies: vi.fn(),
  getStrategy: vi.fn(),
  loadSignals: vi.fn(),
  runSimulation: vi.fn(),
  saveStrategy: vi.fn(),
}));
vi.mock("../model/marketsBridge", () => bridge);

/** Any `<dex>:<ASSET>` in rendered text is a leaked builder prefix (`xyz:TSLA`, `flx:GOLD`). */
const DEX_PREFIX = /(^|[^A-Za-z0-9])[a-z][a-z0-9]{0,15}:[A-Z0-9@]/;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const rule = (id: string, kind: string, coin: string) => ({
  id, kind, coin, threshold: 5, enabled: true, armed: true, lastFiredAt: null, lastCheckedAt: null, lastError: null,
});

beforeEach(() => {
  invoke.mockReset();
  Object.values(bridge).forEach((fn) => fn.mockReset());
});
afterEach(cleanupMounted);

describe("markets views never render a builder-dex prefix", () => {
  it("AlertsTab: every rule kind on builder and dex markets", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "markets_alerts_load") {
        return {
          schemaVersion: 1,
          rules: [
            rule("a", "priceAbove", "xyz:TSLA"),
            rule("b", "priceBelow", "flx:GOLD"),
            rule("c", "change24h", "xyz:NVDA"),
            rule("d", "funding", "xyz:XYZ100"),
            { ...rule("e", "liqDistance", "xyz:TSLA"), address: "0x" + "a".repeat(40) },
            rule("f", "priceAbove", "kPEPE"),
          ],
        };
      }
      throw new Error(`unexpected ${command}`);
    });
    const m = mount(createElement(AlertsTab, {}));
    await flush();
    expect(m.text()).toContain("TSLA above 5");
    expect(m.text()).toContain("GOLD below 5");
    expect(m.text()).toContain("PEPE ×1000 above 5");
    expect(m.text()).not.toMatch(DEX_PREFIX);
    // Accessible names are rendered strings too.
    const labels = Array.from(m.container.querySelectorAll("[aria-label],[title]"))
      .map((el) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`)
      .join(" ");
    expect(labels).not.toMatch(DEX_PREFIX);
  });

  it("StrategiesTab: saved list, signals and warnings with prefixed text from the data layer", async () => {
    bridge.listStrategies.mockResolvedValue([
      { id: "s1", name: "Tesla grid", market: "xyz:TSLA", updatedAt: null },
    ]);
    bridge.getStrategy.mockResolvedValue({
      id: "s1",
      name: "Tesla grid",
      notes: "",
      params: { market: "BTC", rangePct: 10, levels: 10, spacing: "arithmetic", allocationPct: 50, lossLimitPct: 10, participationPct: 5, queueAheadPct: 100 },
    });
    bridge.loadSignals.mockResolvedValue({
      coin: "BTC",
      fetchedAt: 0,
      status: "signals",
      levels: [1, 2],
      candles: [],
      tiles: [{ label: "Mark vs xyz:TSLA", value: "flx:GOLD +1%" }],
      warnings: ["Thin book on xyz:TSLA"],
    });
    const m = mount(createElement(StrategiesTab, { onAskAgent: vi.fn() }));
    await flush();
    expect(m.text()).toContain("Tesla grid");
    expect(m.text()).not.toMatch(DEX_PREFIX);
    m.click("button[aria-current]");
    await flush();
    const run = Array.from(m.container.querySelectorAll("button")).find((b) => /signals/i.test(b.textContent ?? ""));
    expect(run).toBeTruthy();
    await act(async () => run!.click());
    await flush();
    expect(m.text()).toContain("Thin book on TSLA");
    expect(m.text()).not.toMatch(DEX_PREFIX);
  });
});
