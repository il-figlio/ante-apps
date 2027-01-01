// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { BRAND_COLORS, defaultIdentity } from "@ante/identity";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string) => (command === "ante_peek_identity" ? null : "h") }));

import { anteLook, defaultAnteName, findAnte } from "./ante";
import { clearAnteIdentityCache, saveAnteIdentity } from "./anteIdentity";
import { lookName } from "./anteName";

const plain = { ...defaultIdentity("x"), eyes: "open" as const, glasses: "none" as const, blush: false };

beforeEach(() => {
  localStorage.clear();
  clearAnteIdentityCache();
});

const roster = (antes: Record<string, unknown>[]) =>
  localStorage.setItem("ante-desktop:ante-roster", JSON.stringify(antes));

it("names a look after its most distinctive trait", () => {
  expect(lookName(plain)).toBe("AnteClassic");
  expect(lookName({ ...plain, glasses: "shades", eyes: "heart" })).toBe("AnteShades");
  expect(lookName({ ...plain, eyes: "wink", blush: true })).toBe("AnteWink");
  expect(lookName({ ...plain, blush: true })).toBe("AnteBlush");
  expect(lookName({ ...plain, color: BRAND_COLORS.accentInk })).toBe("AnteRust");
});

it("names an unnamed Ante after its look and follows a new look", async () => {
  roster([{ id: "a", mascot: "robot", color: "#3b82f6", projects: [] }]);
  await saveAnteIdentity("a", { ...plain, glasses: "visor" });
  expect(anteLook(findAnte("a")!).name).toBe("AnteVisor");
  await saveAnteIdentity("a", { ...plain, eyes: "heart" });
  expect(anteLook(findAnte("a")!).name).toBe("AnteHeart");
});

it("keeps every typed name, and drops only the creature default of the Ante's own mascot", async () => {
  roster([
    { id: "a", mascot: "robot", name: "AnteRad", color: "#3b82f6", projects: [] },
    // A creature name on another mascot was typed, so it stands.
    { id: "b", mascot: "robot", name: "AnteCrab", color: "#3b82f6", projects: [] },
    // The old default for this Ante's own mascot was never chosen.
    { id: "c", mascot: "crab", name: "AnteCrab", color: "#3b82f6", projects: [] },
    { id: "d", mascot: "mushroom", name: "AnteShroom", color: "#3b82f6", projects: [] },
  ]);
  await saveAnteIdentity("a", { ...plain, glasses: "shades" });
  await saveAnteIdentity("b", { ...plain, glasses: "shades" });
  await saveAnteIdentity("c", { ...plain, glasses: "visor" });
  await saveAnteIdentity("d", { ...plain, glasses: "round" });
  expect(["a", "b", "c", "d"].map((id) => anteLook(findAnte(id)!).name)).toEqual([
    "AnteRad",
    "AnteCrab",
    "AnteVisor",
    "AnteSpecs",
  ]);
});

const names = (ids: string[]) => ids.map((id) => anteLook(findAnte(id)!).name);
const wink = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  mascot: "cat",
  color: "#3b82f6",
  projects: [],
  ...extra,
});

async function winks(ids: string[]) {
  for (const id of ids) await saveAnteIdentity(id, { ...plain, eyes: "wink" });
}

it("tells apart Antes with the same look by numbers that rail order never changes", async () => {
  const ids = ["a1", "b2", "c3", "d4"];
  roster(ids.map((id) => wink(id)));
  await winks(ids);
  const before = names(ids);
  expect(new Set(before).size).toBe(4);
  for (const name of before) expect(name).toMatch(/^AnteWink \d+$/);

  roster([...ids].reverse().map((id) => wink(id)));
  clearAnteIdentityCache();
  await winks(ids);
  expect(names(ids)).toEqual(before);
});

it("keeps the others' numbers when an Ante joins, leaves or is named", async () => {
  roster(["a1", "b2", "c3"].map((id) => wink(id)));
  await winks(["a1", "b2", "c3", "e5"]);
  const [a, b, c] = names(["a1", "b2", "c3"]);

  roster(["a1", "b2", "c3", "e5"].map((id) => wink(id)));
  expect(names(["a1", "b2", "c3"])).toEqual([a, b, c]);

  roster(["a1", "c3", "e5"].map((id) => wink(id)));
  expect(names(["a1", "c3"])).toEqual([a, c]);

  roster([wink("a1"), wink("b2", { name: "Atlas" }), wink("c3"), wink("e5")]);
  expect(names(["a1", "b2", "c3"])).toEqual([a, "Atlas", c]);
});

it("never gives an automatic name someone chose for another Ante", async () => {
  roster([wink("a1"), wink("b2")]);
  await winks(["a1", "b2"]);
  const [a, b] = names(["a1", "b2"]);

  // A peer takes a's number by name: a moves to another, b keeps its own.
  roster([wink("a1"), wink("b2"), wink("p9", { name: a.toLowerCase() })]);
  const [a2, b2] = names(["a1", "b2"]);
  expect(a2).not.toBe(a);
  expect(a2).toMatch(/^AnteWink \d+$/);
  expect(b2).toBe(b);

  // Alone with its look, an Ante still steps aside for a typed bare name.
  roster([wink("a1"), wink("p9", { name: "AnteWink" })]);
  expect(names(["a1", "p9"])).toEqual([expect.stringMatching(/^AnteWink \d+$/), "AnteWink"]);
});

it("uses the bare look name when no other Ante shares it", async () => {
  roster([wink("a1"), wink("b2", { name: "Atlas" })]);
  await winks(["a1", "b2"]);
  expect(names(["a1", "b2"])).toEqual(["AnteWink", "Atlas"]);
  expect(defaultAnteName(findAnte("a1")!)).not.toBe("Ante");
});
