// @vitest-environment happy-dom
import { ANTE_PALETTE, defaultIdentity, randomIdentity } from "@ante/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import { ANTE_COLORS } from "./ante";
import {
  ANTE_IDENTITY_CHANGED,
  IDENTITY_FALLBACK_KEY,
  anteIdentityFor,
  loadAnteIdentity,
  clearAnteIdentityCache,
  loadedAnteIdentity,
  parseIdentityFile,
  resetAnteIdentity,
  saveAnteIdentity,
  serializeIdentity,
  subscribeAnteIdentity,
} from "./anteIdentity";

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  invoke.mockReset();
  clearAnteIdentityCache();
});
afterEach(() => vi.unstubAllGlobals());

/** A backend that keeps identity.json like the other agent files. */
function backendWithFile(files: Map<string, string>) {
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "ante_peek_identity") return files.get(`${args.ante}/identity.json`) ?? null;
    if (command === "ante_save") {
      files.set(`${args.ante}/${args.path}`, args.text as string);
      return "h2";
    }
    throw new Error(`unexpected ${command}`);
  });
}

it("keeps every Ante colour valid for a saved identity, behind the brand palette", () => {
  for (const color of ANTE_COLORS) expect([...ANTE_PALETTE]).toContain(color);
  expect(ANTE_PALETTE[0]).toBe("#EA5518");
});

it("gives an Ante with nothing saved the brand orange mascot, whatever its tab colour", async () => {
  backendWithFile(new Map());
  const identity = await loadedAnteIdentity("m1", { color: ANTE_COLORS[2] });
  expect(identity).toEqual(defaultIdentity("m1", { color: ANTE_COLORS[2] }));
  expect(identity.color).toBe("#EA5518");
});

it("reads identity.json only through the side-effect-free peek, never ante_read", async () => {
  backendWithFile(new Map());
  await loadAnteIdentity("legacy-ante");
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["ante_peek_identity"]);
});

it("saves identity.json through the agent file commands and reads it back", async () => {
  const files = new Map<string, string>();
  backendWithFile(files);
  const identity = { ...randomIdentity(() => 0.3), eyes: "heart" as const };
  await saveAnteIdentity("m1", identity);
  expect(files.get("m1/identity.json")).toBe(serializeIdentity(identity));
  expect(stored.has(IDENTITY_FALLBACK_KEY)).toBe(false);

  clearAnteIdentityCache();
  expect(await loadedAnteIdentity("m1")).toEqual(identity);
});

it("refreshes another window's cached look without letting a late read undo the update", async () => {
  const id = "other-window";
  const next = { ...defaultIdentity(id), glasses: "visor" as const };
  const files = new Map<string, string>();
  backendWithFile(files);
  await loadedAnteIdentity(id);
  let finish!: (text: string) => void;
  invoke.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
  const notify = () => window.dispatchEvent(new StorageEvent("storage", { key: ANTE_IDENTITY_CHANGED, newValue: id }));
  notify();
  const slow = loadAnteIdentity(id);
  files.set(`${id}/identity.json`, serializeIdentity(next));
  notify();
  expect(await loadedAnteIdentity(id)).toEqual(next);
  finish(serializeIdentity(defaultIdentity(id)));
  await slow;
  expect(anteIdentityFor(id)).toEqual(next);
});

it("keeps rapid edits in order and reads the last edit if its file write failed", async () => {
  const id = "quick";
  const files = new Map<string, string>();
  backendWithFile(files);
  const initial = defaultIdentity(id);
  const latest = { ...initial, blush: !initial.blush };
  let release!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>((resolve) => {
    release = () => { files.set(`${id}/identity.json`, serializeIdentity(initial)); resolve(); };
  })).mockRejectedValueOnce("write failed");
  const first = saveAnteIdentity(id, initial);
  const last = saveAnteIdentity(id, latest);
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(anteIdentityFor(id)).toEqual(latest);
  release();
  await Promise.all([first, last]);
  clearAnteIdentityCache();
  expect(await loadedAnteIdentity(id)).toEqual(latest);
});

it("falls back to local storage while the backend refuses the file", async () => {
  invoke.mockRejectedValue("Not an agent file: identity.json");
  const identity = { ...defaultIdentity("m2"), glasses: "visor" as const, blush: true };
  await saveAnteIdentity("m2", identity);
  expect(JSON.parse(stored.get(IDENTITY_FALLBACK_KEY)!)).toEqual({ m2: identity });

  clearAnteIdentityCache();
  expect(await loadedAnteIdentity("m2")).toEqual(identity);
});

it("moves a fallback copy into the file once the backend takes it", async () => {
  invoke.mockRejectedValueOnce("nope");
  await saveAnteIdentity("m3", { ...defaultIdentity("m3"), emote: "heart" });
  expect(stored.has(IDENTITY_FALLBACK_KEY)).toBe(true);
  const files = new Map<string, string>();
  backendWithFile(files);
  await saveAnteIdentity("m3", { ...defaultIdentity("m3"), emote: "puff" });
  expect(files.get("m3/identity.json")).toContain('"puff"');
  expect(JSON.parse(stored.get(IDENTITY_FALLBACK_KEY)!)).toEqual({});
});

it("ignores a damaged file and rejects an invalid save", async () => {
  backendWithFile(new Map([["m4/identity.json", "{not json"]]));
  expect(await loadedAnteIdentity("m4")).toEqual(defaultIdentity("m4"));
  expect(parseIdentityFile("{")).toBeUndefined();
  expect(parseIdentityFile(null)).toBeUndefined();
  await expect(
    saveAnteIdentity("m4", { ...defaultIdentity("m4"), color: "red" }),
  ).rejects.toThrow(/Invalid identity/);
});

it("notifies subscribers and returns a stable snapshot until it changes", async () => {
  backendWithFile(new Map());
  const listener = vi.fn();
  const off = subscribeAnteIdentity(listener);
  const first = anteIdentityFor("m5");
  expect(anteIdentityFor("m5")).toBe(first);
  await saveAnteIdentity("m5", { ...first, eyes: "x" });
  expect(listener).toHaveBeenCalled();
  expect(anteIdentityFor("m5").eyes).toBe("x");
  off();
});

it("resets to the default", async () => {
  backendWithFile(new Map());
  await saveAnteIdentity("m6", { ...defaultIdentity("m6"), eyes: "x" });
  const back = await resetAnteIdentity("m6");
  expect(back).toEqual(defaultIdentity("m6"));
  expect(anteIdentityFor("m6")).toEqual(back);
});
