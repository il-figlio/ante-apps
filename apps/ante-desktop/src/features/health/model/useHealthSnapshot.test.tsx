// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { MIN_POLL_MS, useHealthSnapshot } from "./useHealthSnapshot";
import type { HealthSnapshot } from "./healthModel";

const snap: HealthSnapshot = {
  at: 1,
  services: [],
  markets: { pausedForSecs: null, strikes: 0 },
  watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: null },
};

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

function Probe({ fetch, ms }: { fetch: () => Promise<HealthSnapshot>; ms?: number }) {
  useHealthSnapshot(fetch, ms);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});
afterEach(() => {
  cleanupMounted();
  vi.useRealTimers();
});

describe("useHealthSnapshot polling", () => {
  it("fetches once on mount and never faster than 5 s", async () => {
    const fetch = vi.fn(async () => snap);
    const m = mount(<Probe fetch={fetch} ms={100} />);
    await m.act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(MIN_POLL_MS - 1);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("makes no calls while hidden and refreshes once on return", async () => {
    const fetch = vi.fn(async () => snap);
    const m = mount(<Probe fetch={fetch} />);
    await m.act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
    await m.act(async () => setHidden(true));
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await m.act(async () => setHidden(false));
    expect(fetch).toHaveBeenCalledTimes(2);
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not poll at all when mounted hidden, and stops on unmount", async () => {
    setHidden(true);
    const fetch = vi.fn(async () => snap);
    const m = mount(<Probe fetch={fetch} />);
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetch).not.toHaveBeenCalled();
    await m.act(async () => setHidden(false));
    expect(fetch).toHaveBeenCalledTimes(1);
    m.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
