import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyUnseenDelta, loadUnseenFinished } from "./unseenFinishedStore";

const KEY = "ante-desktop.unseenFinished";
const KEPT = `ante.kept:${KEY}`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000 * DAY;

const saved = () => JSON.parse(localStorage.getItem(KEY) ?? "null");

/** Stored texts, with every write counted; `full` makes writes fail. */
let disk: { texts: Map<string, string>; writes: number; full: boolean };

function newDisk() {
  disk = { texts: new Map(), writes: 0, full: false };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => disk.texts.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (disk.full) throw new Error("full");
      disk.writes += 1;
      disk.texts.set(key, value);
    },
    removeItem: (key: string) => disk.texts.delete(key),
  });
}

beforeEach(newDisk);
afterEach(() => vi.unstubAllGlobals());

it("merges each change into what is stored at that moment", () => {
  applyUnseenDelta(["a"], [], NOW);
  applyUnseenDelta(["b"], [], NOW + 1);
  applyUnseenDelta([], ["a"], NOW + 2);
  expect(saved()).toEqual([{ id: "b", at: NOW + 1 }]);
  expect(loadUnseenFinished(NOW + 2)).toEqual(new Set(["b"]));
});

it("does not write when nothing changes", () => {
  applyUnseenDelta(["a"], [], NOW);
  applyUnseenDelta([], ["b"], NOW);
  applyUnseenDelta([], [], NOW);
  expect(disk.writes).toBe(1);
});

it("forgets a chat after 14 days, without keeping a copy of the list", () => {
  applyUnseenDelta(["old"], [], NOW);
  applyUnseenDelta(["new"], [], NOW + 10 * DAY);
  expect(loadUnseenFinished(NOW + 13 * DAY)).toEqual(new Set(["old", "new"]));
  expect(loadUnseenFinished(NOW + 14 * DAY)).toEqual(new Set(["new"]));
  applyUnseenDelta(["third"], [], NOW + 14 * DAY);
  expect(saved().map((entry: { id: string }) => entry.id)).toEqual(["new", "third"]);
  expect(localStorage.getItem(KEPT)).toBeNull();
});

it("keeps the newest 200", () => {
  for (let n = 0; n < 203; n += 1) applyUnseenDelta([`s${n}`], [], NOW + n);
  const ids = loadUnseenFinished(NOW + 300);
  expect(ids.size).toBe(200);
  expect(ids.has("s2")).toBe(false);
  expect(ids.has("s3")).toBe(true);
  expect(ids.has("s202")).toBe(true);
});

it("reads a text it cannot use as nothing and keeps it", () => {
  for (const text of ['[{"id":"a"', '{"a":1}']) {
    newDisk();
    localStorage.setItem(KEY, text);
    expect(loadUnseenFinished(NOW)).toEqual(new Set());
    // Looking at a chat has nothing to remove, so it leaves the text alone.
    applyUnseenDelta([], ["a"], NOW);
    expect(localStorage.getItem(KEY)).toBe(text);
    applyUnseenDelta(["b"], [], NOW);
    expect(loadUnseenFinished(NOW)).toEqual(new Set(["b"]));
    expect(localStorage.getItem(KEPT)).toBe(text);
  }
});

it("uses the good entries of a list and keeps the text with the others", () => {
  const text = JSON.stringify([{ id: "a", at: NOW }, { id: 7, at: NOW }, "b", null]);
  localStorage.setItem(KEY, text);
  expect(loadUnseenFinished(NOW)).toEqual(new Set(["a"]));
  applyUnseenDelta(["c"], [], NOW);
  expect(loadUnseenFinished(NOW)).toEqual(new Set(["a", "c"]));
  expect(localStorage.getItem(KEPT)).toBe(text);
});

it("says whether it was saved", () => {
  expect(applyUnseenDelta(["a"], [], NOW)).toBe(true);
  disk.full = true;
  expect(applyUnseenDelta(["b"], [], NOW)).toBe(false);
});
