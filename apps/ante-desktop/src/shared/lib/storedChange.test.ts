import { expect, it, vi } from "vitest";
import { dropItem, readInPart, storageFailing, storeItem, subscribeStorageFailing } from "./storedChange";

it("a write that fails throws and is told until one works", () => {
  const told = vi.fn();
  const off = subscribeStorageFailing(told);
  const full = vi.fn(() => {
    throw new Error("full");
  });
  vi.stubGlobal("localStorage", { setItem: full });
  expect(() => storeItem("k", "v")).toThrow("full");
  expect(storageFailing()).toBe(true);
  full.mockImplementation((() => undefined) as never);
  storeItem("k", "v");
  expect(storageFailing()).toBe(false);
  expect(told).toHaveBeenCalledTimes(2);
  off();
  vi.unstubAllGlobals();
});

function memory(full = false) {
  const held = new Map<string, string>();
  const storage = {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full && key.startsWith("ante.kept")) throw new Error("full");
      held.set(key, value);
    },
    removeItem: (key: string) => held.delete(key),
  };
  vi.stubGlobal("localStorage", storage);
  return held;
}

it("keeps a text that cannot be read before the next one takes its place", () => {
  const held = memory();
  for (const [old, next] of [['{"half":', "{}"], ["[1]", '{"a":1}'], ['{"a":1}', "[]"], ["7", "[]"]]) {
    held.clear();
    held.set("k", old);
    storeItem("k", next);
    expect([...held]).toEqual([["k", next], ["ante.kept:k", old]]);
  }
  // Anything else is replaced without a copy.
  for (const [old, next] of [['{"a":1}', "{}"], ["[1,2]", "[]"], ["dark", "light"], ["null", "[]"], ["", "[]"]]) {
    held.clear();
    held.set("k", old);
    storeItem("k", next);
    expect([...held]).toEqual([["k", next]]);
  }
  held.set("k", "{");
  dropItem("k");
  expect(held.has("k")).toBe(false);
  expect(held.get("ante.kept:k")).toBe("{");
  vi.unstubAllGlobals();
});

it("keeps a text that a reader used in part, and the earlier ones", () => {
  const held = memory();
  const read = () => {
    const parsed = JSON.parse(held.get("k")!) as { id?: string; tags?: unknown[] }[];
    return readInPart("k", parsed, parsed.filter((entry) => entry.id).map((entry) => ({ on: true, tags: [], ...entry })));
  };
  held.set("k", '[{"id":"a","tags":["x"]}]');
  storeItem("k", JSON.stringify(read().slice(1)));
  expect(held.size).toBe(1);
  for (const n of [1, 2]) {
    held.set("k", `[{"id":"a"},{"mine":${n}}]`);
    read();
    storeItem("k", "[]");
  }
  expect(held.get("ante.kept:k")).toContain('"mine":1');
  expect(held.get("ante.kept2:k")).toContain('"mine":2');
  held.set("k", '[{"id":"a"},{"mine":1}]');
  read();
  storeItem("k", "[]");
  expect(held.size).toBe(3);
  vi.unstubAllGlobals();
});

it("replaces nothing when the old text cannot be kept", () => {
  const held = memory(true);
  held.set("k", "{");
  expect(() => storeItem("k", "{}")).toThrow("full");
  expect(() => dropItem("k")).toThrow("full");
  expect(held.get("k")).toBe("{");
  expect(storageFailing()).toBe(true);
  storeItem("other", "1");
  vi.unstubAllGlobals();
});
