import { describe, expect, it } from "vitest";
import { loadOriginMigrationCutoff, originMigrationCutoff, setOriginMigrationCutoffForTest, tagLegacyUserBlocks } from "./originMigration";
import { turnOriginOf } from "../../antes/model/turnOrigin";
import type { Block } from "./session";

const block = (extra: Partial<Block>): Block => ({ id: "b", role: "user", text: "x", ...extra }) as Block;

describe("upgrade migration: legacy untagged blocks are the owner's (before pairing)", () => {
  it("reads the cutoff Rust stamped once, and never makes one of its own (WebView storage is not involved)", async () => {
    setOriginMigrationCutoffForTest(0);
    expect(originMigrationCutoff()).toBe(0);
    expect(await loadOriginMigrationCutoff(async () => 1_000)).toBe(1_000);
    expect(originMigrationCutoff()).toBe(1_000);
    // Clearing site data changes nothing: there is no storage read at all, and a later read returns what Rust says.
    expect(await loadOriginMigrationCutoff(async () => 1_000)).toBe(1_000);
  });
  it("fails closed: an error, 0 or junk from Rust means no cutoff, so nothing untagged is promoted to desktop", async () => {
    for (const read of [async () => { throw new Error("no ipc"); }, async () => 0, async () => Number.NaN, async () => -5]) {
      expect(await loadOriginMigrationCutoff(read)).toBe(0);
      const session = { blocks: [block({ startedAt: 1 })], updatedAt: 1 };
      expect(tagLegacyUserBlocks(session, originMigrationCutoff())).toBe(session);
    }
  });
  it("tags untagged user blocks older than the cutoff as desktop, so an old session is not clamped", () => {
    const old = { blocks: [block({ id: "a", startedAt: 500 }), block({ id: "b", role: "assistant" as never }), block({ id: "c", sentAt: 900 })], updatedAt: 900 };
    expect(turnOriginOf(old.blocks)).toBe("phone"); // fails closed before the migration
    const migrated = tagLegacyUserBlocks(old, 1_000);
    expect(migrated.blocks.filter((b) => b.role === "user").every((b) => b.origin === "desktop")).toBe(true);
    expect(migrated.blocks[1].origin).toBeUndefined();
    expect(turnOriginOf(migrated.blocks)).toBe("desktop");
  });
  it("never retags a tagged block, an internal one, or anything at or after the cutoff", () => {
    const session = {
      blocks: [
        block({ id: "p", origin: "phone", startedAt: 1 }),
        block({ id: "i", internal: true, startedAt: 1 }),
        block({ id: "n", startedAt: 1_000 }),
        block({ id: "m", startedAt: 2_000 }),
      ],
    };
    const migrated = tagLegacyUserBlocks(session, 1_000);
    expect(migrated.blocks.map((b) => b.origin)).toEqual(["phone", undefined, undefined, undefined]);
  });
  it("is idempotent and returns the same object when nothing changes", () => {
    const session = { blocks: [block({ origin: "desktop", startedAt: 1 })] };
    expect(tagLegacyUserBlocks(session, 1_000)).toBe(session);
    const once = tagLegacyUserBlocks({ blocks: [block({ startedAt: 1 })] }, 1_000);
    expect(tagLegacyUserBlocks(once, 1_000)).toBe(once);
  });
  it("uses the session's update time for a block with no time of its own, and leaves a wholly untimed one untagged", () => {
    const migrated = tagLegacyUserBlocks({ blocks: [block({})], updatedAt: 10 }, 1_000);
    expect(migrated.blocks[0].origin).toBe("desktop");
    expect(tagLegacyUserBlocks({ blocks: [block({})] }, 1_000).blocks[0].origin).toBeUndefined();
    expect(tagLegacyUserBlocks({ blocks: [block({})], updatedAt: 5_000 }, 1_000).blocks[0].origin).toBeUndefined();
  });
});
