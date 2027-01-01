import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ store: new Map<string, string>(), version: "0.2.0" as string | undefined }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => mocks.store.get(key) ?? null,
    setItem: async (key: string, value: string) => void mocks.store.set(key, value),
  },
}));
vi.mock("expo-constants", () => ({
  default: { get expoConfig() { return mocks.version ? { version: mocks.version } : null; } },
}));

import {
  appVersion,
  compareVersions,
  desktopVersionOf,
  markVersionSeen,
  releaseFor,
  resetSeenForTests,
  shouldShowNewBadge,
  useWhatsNewBadge,
} from "@/features/whatsNew/whatsNew";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  mocks.store.clear();
  mocks.version = "0.2.0";
  resetSeenForTests();
});

describe("the new badge", () => {
  it("shows when the running version is newer than the last one viewed", () => {
    expect(shouldShowNewBadge("0.2.0", "0.1.0")).toBe(true);
    expect(shouldShowNewBadge("0.10.0", "0.9.0")).toBe(true); // numeric, not string, order
    expect(shouldShowNewBadge("1.0.0", "1.0.0-beta.1")).toBe(true);
  });
  it("hides once viewed, and after a downgrade", () => {
    expect(shouldShowNewBadge("0.2.0", "0.2.0")).toBe(false);
    expect(shouldShowNewBadge("0.1.0", "0.2.0")).toBe(false);
  });
  it("shows on a first launch that never viewed, and never for an unknown running version", () => {
    expect(shouldShowNewBadge("0.1.0", null)).toBe(true);
    expect(shouldShowNewBadge(null, "0.1.0")).toBe(false);
    expect(shouldShowNewBadge(undefined, undefined)).toBe(false);
  });
  it("reads the app version from the Expo config", () => {
    expect(appVersion()).toBe("0.2.0");
    mocks.version = undefined;
    expect(appVersion()).toBeNull();
  });
  it("is driven by what the phone stored, and clears when the version is marked seen", async () => {
    mocks.store.set("whatsNew.seenVersion", "0.1.0");
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useWhatsNewBadge().show);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    expect(seen.at(-1)).toBe(true);
    await act(async () => markVersionSeen("0.2.0"));
    expect(seen.at(-1)).toBe(false);
    expect(mocks.store.get("whatsNew.seenVersion")).toBe("0.2.0");
    act(() => root.unmount());
  });
});

describe("what the paired desktop runs", () => {
  it("reads the version from the catalog and treats anything else as not shared", () => {
    expect(desktopVersionOf({ desktopVersion: "0.17.0" })).toBe("0.17.0");
    expect(desktopVersionOf({ desktopVersion: " 0.17.0 " })).toBe("0.17.0");
    expect(desktopVersionOf({})).toBeNull();
    expect(desktopVersionOf({ desktopVersion: "" })).toBeNull();
    expect(desktopVersionOf({ desktopVersion: 17 })).toBeNull();
    expect(desktopVersionOf(null)).toBeNull();
  });
  it("finds a release by version, never an upstream one", () => {
    const rel = (version: string, upstream: boolean) => ({ version, date: null, unreleased: false, upstream, intro: "", sections: [] });
    const changelog = { releases: [rel("0.3.0", false), rel("0.2.0", true)] };
    expect(releaseFor(changelog, "0.3.0")?.version).toBe("0.3.0");
    expect(releaseFor(changelog, "0.2.0")).toBeNull();
    expect(releaseFor(changelog, null)).toBeNull();
  });
  it("compares versions numerically", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("0.1.0-rc.1", "0.1.0")).toBe(-1);
  });
});
