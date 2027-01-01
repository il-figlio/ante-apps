import { describe, expect, it } from "vitest";
import { liveView, updatedLabel, STALE_AFTER_INTERVALS } from "./liveFeed";
import { gateFromStatus, marketsNavigable } from "./marketsGate";

describe("configuration gate", () => {
  it("only navigates once ante-markets is known to be configured", () => {
    expect(marketsNavigable(gateFromStatus(null))).toBe(false);
    expect(marketsNavigable(gateFromStatus({ configured: false, reason: "r" }))).toBe(false);
    expect(marketsNavigable(gateFromStatus({ configured: true, reason: "" }))).toBe(true);
  });
  it("keeps the reason, with a fallback", () => {
    expect(gateFromStatus({ configured: false, reason: "not listed" })).toEqual({ state: "disabled", reason: "not listed" });
    expect(gateFromStatus({ configured: false, reason: "" })).toMatchObject({ state: "disabled" });
  });
});

describe("liveView", () => {
  const ready = { status: "ready", data: [1], fetchedAt: 1_000 } as const;
  it("passes fresh data and non-ready states through", () => {
    expect(liveView(ready, 1_000 + 10_000, 10_000)).toBe(ready);
    const loading = { status: "loading" } as const;
    expect(liveView(loading, 9e9, 10)).toBe(loading);
  });
  it("hides data that stopped refreshing instead of showing it as live", () => {
    const view = liveView(ready, 1_000 + 10_000 * STALE_AFTER_INTERVALS + 1, 10_000);
    expect(view.status).toBe("unavailable");
  });
  it("labels age", () => {
    expect(updatedLabel(1_000, 1_500)).toBe("Updated just now");
    expect(updatedLabel(1_000, 6_000)).toBe("Updated 5s ago");
  });
});
