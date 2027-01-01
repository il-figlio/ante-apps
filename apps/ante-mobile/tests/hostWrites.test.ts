import { beforeEach, describe, expect, it, vi } from "vitest";

// Synthetic desktops and values only.
const A = "a".repeat(64);
const B = "b".repeat(64);

const mocks = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  /** When set, the next getItem of this key waits for `release`. */
  holdRead: null as null | { key: string; entered: () => void; until: Promise<void> },
  /** setItem of this key waits for `until`; setItem of a key in `failSet` rejects. */
  holdSet: null as null | { key: string; entered: () => void; until: Promise<void> },
  failSet: new Set<string>(),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (name: string) => {
      const hold = mocks.holdRead;
      if (hold && hold.key === name) {
        mocks.holdRead = null;
        hold.entered();
        await hold.until;
      }
      return mocks.kv.get(name) ?? null;
    },
    getItemSync: (name: string) => mocks.kv.get(name) ?? null,
    setItem: async (name: string, value: string) => {
      if (mocks.failSet.has(name)) throw new Error("synthetic: SQLite failure on this write");
      const hold = mocks.holdSet;
      if (hold && hold.key === name) {
        mocks.holdSet = null;
        hold.entered();
        await hold.until;
      }
      mocks.kv.set(name, value);
    },
    removeItem: async (name: string) => void mocks.kv.delete(name),
  },
}));

import { anteSeenKey, lastPlaceKey, turnsIndexKey, turnsKey } from "@/features/connection/hostKeys";
import {
  closeHost,
  hostWrite,
  hostWriteSync,
  leaseFor,
  onHostClosed,
  openHost,
  resetHostLeasesForTests,
} from "@/features/connection/hostWrites";
import { markAnteSeen } from "@/features/workspace/anteSeen";
import { rememberPlace } from "@/features/workspace/lastPlace";
import { writeCachedTurns } from "@/features/workspace/turnCache";
import type { Ante, Turn } from "@/features/workspace/types";

const turns = [{ id: "turn-1", role: "assistant", text: "CANARY" }] as unknown as Turn[];
const ante = (id: string, lastMessage: string) => ({ id, lastMessage, lastActiveAt: "t" }) as unknown as Ante;

beforeEach(() => {
  resetHostLeasesForTests();
  mocks.kv.clear();
  mocks.holdRead = null;
  mocks.holdSet = null;
  mocks.failSet.clear();
});

function hold(key: string) {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const until = new Promise<void>((resolve) => (release = resolve));
  mocks.holdRead = { key, entered, until };
  return { started, release };
}

describe("write leases", () => {
  it("closeHost waits for running writes, refuses new and old ones, and leaves other desktops alone", async () => {
    const a = leaseFor(A);
    const b = leaseFor(B);
    let release!: () => void;
    const running = hostWrite(a, () => new Promise<void>((resolve) => (release = resolve)));
    let closed = false;
    const closing = closeHost(A).then(() => (closed = true));
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(hostWrite(a, () => "late")).toBeNull();
    expect(leaseFor(A)).toBeNull();
    expect(hostWriteSync(a, () => {})).toBe(false);
    expect(await hostWrite(b, () => "B")).toBe("B");
    release();
    await running;
    await closing;
    expect(closed).toBe(true);
  });

  it("a new pairing of the same desktop gets a new epoch; leases of the old one stay dead", async () => {
    const old = leaseFor(A);
    await closeHost(A);
    const fresh = openHost(A);
    expect(hostWrite(old, () => "old")).toBeNull();
    expect(await hostWrite(fresh, () => "new")).toBe("new");
    // Even without a close in between, re-pairing invalidates the previous lease.
    const again = openHost(A);
    expect(hostWrite(fresh, () => "stale")).toBeNull();
    expect(await hostWrite(again, () => "ok")).toBe("ok");
  });

  it("tells listeners when a desktop closes", async () => {
    const seen: string[] = [];
    const stop = onHostClosed((host) => seen.push(host));
    await closeHost(A);
    stop();
    await closeHost(B);
    expect(seen).toEqual([A]);
  });
});

describe("production writers under Forget", () => {
  it("transcript cache: a write held mid-way is drained before the close completes, then refused for good", async () => {
    const lease = leaseFor(A);
    const { started, release } = hold(turnsIndexKey(A));
    const writing = writeCachedTurns(A, "conv", turns, 3, lease);
    await started;
    let closed = false;
    const closing = closeHost(A).then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(closed).toBe(false);
    release();
    await writing;
    await closing;
    // The drained write landed before the close finished, so an erase after it removes it.
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(true);
    mocks.kv.clear();
    // Anything later under the same (old) lease, e.g. a watch's save on cleanup, writes nothing.
    await writeCachedTurns(A, "conv", turns, 3, lease);
    expect(mocks.kv.size).toBe(0);
    // B's cache keeps working.
    await writeCachedTurns(B, "conv", turns, 3, leaseFor(B));
    expect(mocks.kv.has(turnsKey(B, "conv"))).toBe(true);
  });

  it("transcript cache: a failing sibling write does not release the fence while another child is still writing", async () => {
    const lease = leaseFor(A);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    mocks.holdSet = { key: turnsKey(A, "conv"), entered, until: new Promise<void>((resolve) => (release = resolve)) };
    mocks.failSet.add(turnsIndexKey(A)); // the sibling index write rejects at once
    const writing = writeCachedTurns(A, "conv", turns, 3, lease);
    await started;
    let closed = false;
    const closing = closeHost(A).then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(false); // still waiting for the held transcript write
    release();
    await writing; // a cache failure is swallowed by the writer, as before
    await closing;
    expect(closed).toBe(true);
    // The held child landed before the close finished, so the erase that follows the close removes it;
    // afterwards nothing under the old lease or a new pairing's lease from before can bring it back.
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(true);
    mocks.kv.clear();
    const fresh = openHost(A);
    await writeCachedTurns(A, "conv", turns, 3, lease);
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(false);
    mocks.failSet.clear();
    await writeCachedTurns(A, "conv", turns, 3, fresh);
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(true);
  });

  it("transcript cache: an old pairing's write after re-enrolling the same desktop is refused", async () => {
    const old = leaseFor(A);
    await closeHost(A);
    const fresh = openHost(A);
    await writeCachedTurns(A, "conv", turns, 3, old);
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(false);
    await writeCachedTurns(A, "conv", turns, 3, fresh);
    expect(mocks.kv.has(turnsKey(A, "conv"))).toBe(true);
  });

  it("last place: refused while closed, and not skipped as 'already written' after re-pairing", async () => {
    rememberPlace(A, { kind: "project", id: "p" });
    await Promise.resolve();
    expect(mocks.kv.get(lastPlaceKey(A))).toContain('"p"');
    mocks.kv.clear();
    await closeHost(A);
    rememberPlace(A, { kind: "project", id: "q" });
    await Promise.resolve();
    expect(mocks.kv.has(lastPlaceKey(A))).toBe(false);
    openHost(A);
    rememberPlace(A, { kind: "project", id: "p" });
    await Promise.resolve();
    expect(mocks.kv.get(lastPlaceKey(A))).toContain('"p"');
  });

  it("seen marks: a forgotten desktop's in-memory marks are dropped, so no later save restores them", async () => {
    markAnteSeen(A, ante("m1", "hello"));
    await Promise.resolve();
    expect(JSON.parse(mocks.kv.get(anteSeenKey(A))!)).toHaveProperty("m1");
    await closeHost(A);
    mocks.kv.delete(anteSeenKey(A)); // the erase
    markAnteSeen(A, ante("m2", "later")); // a late UI callback
    await Promise.resolve();
    expect(mocks.kv.has(anteSeenKey(A))).toBe(false);
    openHost(A);
    markAnteSeen(A, ante("m3", "new pairing"));
    await Promise.resolve();
    expect(Object.keys(JSON.parse(mocks.kv.get(anteSeenKey(A))!))).toEqual(["m3"]);
  });
});
