import { beforeEach, describe, expect, it, vi } from "vitest";

// The JS side of the native transcript-cache bridge, with a synthetic native module.
const native = vi.hoisted(() => ({
  module: null as null | Record<string, unknown>,
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native.module }));

const A = "a".repeat(64);
async function bridge(result: unknown, extra: Record<string, unknown> = {}) {
  native.module = {
    nativeTranscriptVersion: 1,
    transcriptCacheVersion: 1,
    transcriptCacheOpen: async () => {},
    transcriptCacheErase: async () => result,
    backgroundFoldersVersion: 1,
    backgroundFoldersErase: async () => result,
    ...extra,
  };
  vi.resetModules();
  return (await import("@/features/connection/nativeLink")).transcriptSnapshots;
}
async function folders(result: unknown, extra: Record<string, unknown> = {}) {
  await bridge(result, extra);
  return (await import("@/features/connection/nativeLink")).backgroundFolders;
}

beforeEach(() => {
  native.module = null;
});

describe("transcriptSnapshots.erase", () => {
  it("passes a verified erase and a real count through", async () => {
    expect(await (await bridge({ erased: true, legacyKept: 2 })).erase(A, [])).toEqual({ erased: true, legacyKept: 2 });
  });

  it("keeps an unknown inventory unknown (missing, non-numeric or invalid count), never zero", async () => {
    for (const result of [{ erased: false }, { erased: true, legacyKept: "2" }, { erased: true, legacyKept: -1 }, { erased: true, legacyKept: 1.5 }, null]) {
      expect((await (await bridge(result)).erase(A, [])).legacyKept).toBeNull();
    }
  });

  it("only a literal true counts as erased", async () => {
    for (const erased of [undefined, "true", 1, null]) {
      expect((await (await bridge({ erased, legacyKept: 0 })).erase(A, [])).erased).toBe(false);
    }
  });

  it("a native transcript build without the cache control cannot claim erasure", async () => {
    const snapshots = await bridge({ erased: true, legacyKept: 0 }, { transcriptCacheVersion: undefined, transcriptCacheErase: undefined });
    await expect(snapshots.erase(A, [])).rejects.toThrow(/cannot erase native transcript snapshots/);
  });
});

describe("backgroundFolders.erase", () => {
  it("passes a confirmed erase and a real count through", async () => {
    expect(await (await folders({ erased: true, legacyKept: 3 })).erase(A)).toEqual({ erased: true, legacyKept: 3 });
  });

  it("an access error (erased:false, no count) stays not erased and unknown", async () => {
    expect(await (await folders({ erased: false })).erase(A)).toEqual({ erased: false, legacyKept: null });
    expect(await (await folders(null)).erase(A)).toEqual({ erased: false, legacyKept: null });
    expect(await (await folders({ erased: "true", legacyKept: "1" })).erase(A)).toEqual({ erased: false, legacyKept: null });
  });

  it("a build without the native check cannot claim erasure", async () => {
    const erase = (await folders({ erased: true, legacyKept: 0 }, { backgroundFoldersVersion: undefined, backgroundFoldersErase: undefined })).erase;
    await expect(erase(A)).rejects.toThrow(/cannot verify that project backgrounds are erased/);
  });
});
