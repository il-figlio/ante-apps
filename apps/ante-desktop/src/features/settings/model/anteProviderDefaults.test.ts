import { beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_MODEL_CHOICE,
  loadAnteProviderDefaults,
  resolveModelDefaults,
  saveAnteDefault,
  saveChiefDefault,
  saveGlobalDefault,
  type AnteProviderDefaults,
} from "./anteProviderDefaults";

const catalog = [
  { id: "ante", models: [{ id: "ante:default" }] },
  { id: "claude", models: [{ id: "claude:sonnet-5" }, { id: "claude:opus-5" }] },
  { id: "codex", models: [] },
];
const g = { provider: "claude", model: "claude:sonnet-5" };
const c = { provider: "claude", model: "claude:opus-5" };
const a = { provider: "codex", model: "gpt" };
const settings: AnteProviderDefaults = { global: g, chief: c, antes: { m1: a } };

describe("resolveModelDefaults", () => {
  it("falls back to the built-in default when nothing is set", () => {
    expect(resolveModelDefaults({ settings: {}, catalog })).toEqual(
      BUILTIN_MODEL_CHOICE,
    );
  });
  it("prefers per-Ante, then chief, then global", () => {
    expect(resolveModelDefaults({ anteId: "m1", isChief: true, settings, catalog })).toEqual(a);
    expect(resolveModelDefaults({ anteId: "x", isChief: true, settings, catalog })).toEqual(c);
    expect(resolveModelDefaults({ anteId: "x", settings, catalog })).toEqual(g);
    expect(resolveModelDefaults({ settings, catalog })).toEqual(g);
  });
  it("ignores chief for non-chief Antes", () => {
    expect(
      resolveModelDefaults({ anteId: "x", settings: { chief: c }, catalog }),
    ).toEqual(BUILTIN_MODEL_CHOICE);
  });
  it("skips stale choices", () => {
    const stale = { antes: { m1: { provider: "gone", model: "x" } }, global: { provider: "claude", model: "nope" } };
    expect(resolveModelDefaults({ anteId: "m1", settings: stale, catalog })).toEqual(
      BUILTIN_MODEL_CHOICE,
    );
  });
  it("honours a custom built-in", () => {
    const builtin = { provider: "claude", model: "claude:opus-5" };
    expect(resolveModelDefaults({ settings: {}, catalog, builtin })).toEqual(builtin);
  });
});

describe("persistence", () => {
  beforeEach(() => localStorage.clear());
  it("round-trips global, chief and per-Ante", () => {
    saveGlobalDefault(g);
    saveChiefDefault(c);
    saveAnteDefault("m1", a);
    expect(loadAnteProviderDefaults()).toEqual(settings);
  });
  it("clears a choice with undefined", () => {
    saveGlobalDefault(g);
    saveAnteDefault("m1", a);
    saveGlobalDefault(undefined);
    saveAnteDefault("m1", undefined);
    expect(loadAnteProviderDefaults()).toEqual({});
  });
  it("tolerates corrupt storage", () => {
    localStorage.setItem("ante-desktop.anteProviderDefaults.v1", "{oops");
    expect(loadAnteProviderDefaults()).toEqual({});
    localStorage.setItem(
      "ante-desktop.anteProviderDefaults.v1",
      JSON.stringify({ global: 3, antes: { a: { provider: 1 } } }),
    );
    expect(loadAnteProviderDefaults()).toEqual({});
  });
});
