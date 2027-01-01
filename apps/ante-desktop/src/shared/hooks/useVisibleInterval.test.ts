// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVisibleInterval } from "./useVisibleInterval";

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("startVisibleInterval", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    setHidden(false);
    window.dispatchEvent(new Event("focus"));
    vi.useRealTimers();
  });

  it("ticks on cadence while visible", () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000);
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(3);
    stop();
  });

  it("makes zero calls while hidden and exactly one on return", () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000);
    setHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(fn).not.toHaveBeenCalled();
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    stop();
  });

  it("pauses on blur and resumes on focus", () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000);
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus"));
    expect(fn).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keeps ticking on blur when focus is not required, pauses when hidden", () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000, { requireFocus: false });
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event("focus"));
    expect(fn).toHaveBeenCalledTimes(3);
    setHidden(true);
    vi.advanceTimersByTime(10_000);
    expect(fn).toHaveBeenCalledTimes(3);
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(4);
    stop();
  });

  it("does not resume a stopped interval", () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000);
    stop();
    setHidden(true);
    setHidden(false);
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
  });
});
