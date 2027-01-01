import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cooldownLabel,
  evaluateCooldown,
  isUpdateSuppressed,
  remindAboutUpdateAt,
  skipUpdateVersion,
} from "./harnessUpdatePolicy";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");

describe("evaluateCooldown", () => {
  it("is eligible with no policy or unknown release date", () => {
    expect(evaluateCooldown(undefined, NOW)).toEqual({ state: "eligible" });
    expect(evaluateCooldown({ cooldownDays: null }, NOW).state).toBe(
      "eligible",
    );
    expect(evaluateCooldown({ cooldownDays: 3 }, NOW).state).toBe("eligible");
    expect(
      evaluateCooldown({ cooldownDays: 3, publishedAt: "nope" }, NOW).state,
    ).toBe("eligible");
  });

  it("counts whole days left, rounding up", () => {
    const published = new Date(NOW - 1.5 * DAY).toISOString();
    expect(
      evaluateCooldown({ cooldownDays: 3, publishedAt: published }, NOW),
    ).toMatchObject({ state: "cooling", daysLeft: 2 });
    const fresh = new Date(NOW - 1000).toISOString();
    expect(
      evaluateCooldown({ cooldownDays: 3, publishedAt: fresh }, NOW),
    ).toMatchObject({ state: "cooling", daysLeft: 3 });
  });

  it("becomes eligible once the delay has passed", () => {
    const old = new Date(NOW - 3 * DAY).toISOString();
    expect(
      evaluateCooldown({ cooldownDays: 3, publishedAt: old }, NOW).state,
    ).toBe("eligible");
  });

  it("words the label", () => {
    expect(cooldownLabel(1)).toBe("Available in 1 day · install delay policy");
    expect(cooldownLabel(2)).toBe("Available in 2 days · install delay policy");
  });
});

describe("persisted update decisions", () => {
  beforeEach(() => localStorage.clear());

  it("skips one exact version and prompts again for a newer one", () => {
    skipUpdateVersion("codex", "0.167.1");
    expect(isUpdateSuppressed("codex", "0.167.1", NOW)).toBe(true);
    expect(isUpdateSuppressed("codex", "0.167.2", NOW)).toBe(false);
    expect(isUpdateSuppressed("claude", "0.167.1", NOW)).toBe(false);
  });

  it("reminds again after the deadline", () => {
    remindAboutUpdateAt("codex", "0.167.1", NOW + DAY);
    expect(isUpdateSuppressed("codex", "0.167.1", NOW)).toBe(true);
    expect(isUpdateSuppressed("codex", "0.167.1", NOW + DAY + 1)).toBe(false);
  });

  it("never lets a reminder weaken a skip", () => {
    skipUpdateVersion("codex", "0.167.1");
    remindAboutUpdateAt("codex", "0.167.1", NOW + 1);
    expect(isUpdateSuppressed("codex", "0.167.1", NOW + DAY)).toBe(true);
  });

  it("tolerates corrupt storage", () => {
    localStorage.setItem("ante-desktop.harnessUpdateDecisions.v1", "{oops");
    expect(isUpdateSuppressed("codex", "1.0.0", NOW)).toBe(false);
    skipUpdateVersion("codex", "1.0.0");
    expect(isUpdateSuppressed("codex", "1.0.0", NOW)).toBe(true);
  });
});
