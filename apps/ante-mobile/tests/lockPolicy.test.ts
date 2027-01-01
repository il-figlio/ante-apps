import { describe, expect, it } from "vitest";
import { needsUnlock } from "@/features/connection/lockPolicy";

describe("lock timing", () => {
  it("locks only after more than five minutes in the background", () => {
    expect(needsUnlock(null, 1_000_000)).toBe(false);
    expect(needsUnlock(0, 5 * 60_000)).toBe(false);
    expect(needsUnlock(0, 5 * 60_000 + 1)).toBe(true);
    expect(needsUnlock(10_000, 10_000 + 60_000)).toBe(false);
  });
  it("locks on the time iOS counted, even when JS heard late or not at all", () => {
    expect(needsUnlock(null, 1_000_000, 5 * 60_000 + 1)).toBe(true);
    expect(needsUnlock(1_000_000, 1_000_000, 5 * 60_000 + 1)).toBe(true);
    expect(needsUnlock(null, 1_000_000, 5 * 60_000)).toBe(false);
    expect(needsUnlock(1_000_000, 1_000_000, 60_000)).toBe(false);
    // Neither clock can excuse the other.
    expect(needsUnlock(0, 5 * 60_000 + 1, 0)).toBe(true);
  });
  it("locks when the app was in the background and iOS's time is missing or unknown", () => {
    for (const timed of ["none", "unknown", NaN] as const) expect(needsUnlock(1_000_000, 1_000_000, timed)).toBe(true);
    // Only inactive, as Face ID's own prompt causes: locking here would ask for ever.
    for (const timed of ["none", "unknown"] as const) expect(needsUnlock(null, 1_000_000, timed)).toBe(false);
  });
  it("locks when the clock went backwards", () => {
    expect(needsUnlock(10_000, 5_000)).toBe(true);
  });
});
