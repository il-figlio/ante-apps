import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ store: new Map<string, string>(), failWrites: false, slowAsync: false }));
vi.mock("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  AuthenticationType: { FINGERPRINT: 1, FACIAL_RECOGNITION: 2, IRIS: 3 },
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => mocks.store.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      // As the installed kv-store's setItem: it opens its database first, so it lands later.
      if (mocks.slowAsync) await new Promise((resolve) => setTimeout(resolve, 0));
      if (mocks.failWrites) throw new Error("synthetic: storage full");
      mocks.store.set(key, value);
    },
    setItemSync: (key: string, value: string) => {
      if (mocks.failWrites) throw new Error("synthetic: storage full");
      mocks.store.set(key, value);
    },
  },
}));

import {
  classifyAuthError,
  isAppLockEnabled,
  lockMethod,
  lockMethodLabel,
  lockResultMessage,
  resolveAppLockDefault,
} from "@/features/settings/appLock";

beforeEach(() => {
  mocks.store.clear();
  mocks.failWrites = false;
  mocks.slowAsync = false;
});

it("is opt-in: a fresh install, never paired, starts with the lock off", () => {
  expect(resolveAppLockDefault(null, false)).toBe(false);
});

it("migration: an install that was paired keeps the lock it had implicitly", () => {
  expect(resolveAppLockDefault(null, true)).toBe(true);
});

it("an explicit choice always wins over the migration", () => {
  expect(resolveAppLockDefault("false", true)).toBe(false);
  expect(resolveAppLockDefault("true", false)).toBe(true);
});

it("the legacy decision is written back so unpairing later cannot flip it", async () => {
  // A cold module: load() reads storage once.
  vi.resetModules();
  mocks.store.set("ante.mobile.pairing", "{}");
  const fresh = await import("@/features/settings/appLock");
  expect(fresh.isAppLockEnabled()).toBe(true);
  await Promise.resolve();
  expect(mocks.store.get("appLock.enabled")).toBe("true");
  expect(typeof isAppLockEnabled).toBe("function");
});

it("the first launch's written-back setting can't overwrite a choice made right after", async () => {
  vi.resetModules();
  mocks.slowAsync = true;
  mocks.store.set("ante.mobile.pairing", "{}");
  const fresh = await import("@/features/settings/appLock");
  expect(fresh.isAppLockEnabled()).toBe(true);
  fresh.setAppLockEnabled(false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(mocks.store.get("appLock.enabled")).toBe("false");
  vi.resetModules();
  expect((await import("@/features/settings/appLock")).isAppLockEnabled()).toBe(false);
});

it("a first launch that can't write the setting back still decides it from the pairing", async () => {
  vi.resetModules();
  mocks.failWrites = true;
  const fresh = await import("@/features/settings/appLock");
  expect(fresh.isAppLockEnabled()).toBe(false);
});

it("a failed save keeps the old setting in memory, in both directions", async () => {
  for (const [before, next] of [["false", true], ["true", false]] as const) {
    vi.resetModules();
    mocks.store.set("appLock.enabled", before);
    const fresh = await import("@/features/settings/appLock");
    expect(fresh.isAppLockEnabled()).toBe(before === "true");
    mocks.failWrites = true;
    expect(() => fresh.setAppLockEnabled(next)).toThrow("synthetic: storage full");
    await Promise.resolve();
    expect(fresh.isAppLockEnabled()).toBe(before === "true");
    expect(mocks.store.get("appLock.enabled")).toBe(before);
    mocks.failWrites = false;
    fresh.setAppLockEnabled(next);
    expect(fresh.isAppLockEnabled()).toBe(next);
    expect(mocks.store.get("appLock.enabled")).toBe(String(next));
  }
});

it("names Face ID, Touch ID or the passcode from the enrolled level and hardware", () => {
  expect(lockMethod([2], 3)).toBe("face");
  expect(lockMethod([1], 3)).toBe("fingerprint");
  expect(lockMethod([2], 1)).toBe("passcode"); // Face ID hardware, nothing enrolled, passcode only
  expect(lockMethod([], 1)).toBe("passcode");
  expect(lockMethod([2], 0)).toBe("none");
  expect(lockMethod([1, 2], 3)).toBe("face");
  expect(lockMethodLabel("face", "ios")).toBe("Face ID");
  expect(lockMethodLabel("fingerprint", "ios")).toBe("Touch ID");
  expect(lockMethodLabel("passcode", "ios")).toBe("your passcode");
  expect(lockMethodLabel("face", "android")).toBe("face unlock");
  expect(lockMethodLabel("none", "ios")).toBe("");
});

it("classifies cancellation, lockout and unavailability apart from a plain failure", () => {
  expect(classifyAuthError("user_cancel")).toBe("cancelled");
  expect(classifyAuthError("system_cancel")).toBe("cancelled");
  expect(classifyAuthError("lockout")).toBe("lockout");
  expect(classifyAuthError("not_enrolled")).toBe("unavailable");
  expect(classifyAuthError("authentication_failed")).toBe("failed");
  expect(classifyAuthError("")).toBe("failed");
  expect(lockResultMessage("cancelled")).toMatch(/cancelled/);
  expect(lockResultMessage("lockout")).toMatch(/passcode/);
});
