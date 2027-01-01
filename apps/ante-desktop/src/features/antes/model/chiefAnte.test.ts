// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ANTE_PALETTE, defaultIdentity } from "@ante/identity";
import { modelCatalog } from "../../sessions/model/models";
import { loadAnteProviderDefaults } from "../../settings/model/anteProviderDefaults";
import { clearAnteIdentityCache, anteIdentityFor } from "./anteIdentity";
import { createAnte, findAnte, listAntes } from "./ante";
import { findActiveAnte, isAnteArchived, listActiveAntes } from "./anteMeta";
import { chiefAnteId, createAntesHost, providerChoiceFrom } from "./chiefAnte";

vi.mock("./anteFiles", async (original) => ({
  ...(await original<typeof import("./anteFiles")>()),
  readAgentFile: vi.fn(async () => ({ text: null, hash: "" })),
  writeAgentFile: vi.fn(async () => "h"),
  loadAnteFiles: vi.fn(async () => ({ soul: "", soulHash: "", memory: "" })),
}));

const host = () => createAntesHost({ session: async () => undefined, writeSoul: async () => {} });

beforeEach(() => {
  localStorage.clear();
  clearAnteIdentityCache();
});

describe("antes.* writes take effect (M3)", () => {
  it("saves identity through the validating identity save, and rejects a bad one without changing anything", async () => {
    const ante = createAnte();
    const good = { ...defaultIdentity(ante.id), color: ANTE_PALETTE[1] };
    await host().update(ante.id, { identity: good });
    expect(anteIdentityFor(ante.id).color).toBe(ANTE_PALETTE[1]);
    await expect(host().update(ante.id, { name: "Renamed", identity: { ...good, eyes: "nope" } })).rejects.toThrow(/Invalid identity/);
    // Validated before anything applied: the name did not change either.
    expect(findAnte(ante.id)?.name).not.toBe("Renamed");
    expect(anteIdentityFor(ante.id).color).toBe(ANTE_PALETTE[1]);
    // A refused create leaves no Ante behind.
    const before = listAntes().length;
    await expect(host().create({ name: "x", soul: "s", identity: { version: 99 } })).rejects.toThrow(/Invalid identity/);
    expect(listAntes()).toHaveLength(before);
  });

  it("maps providerDefaults onto the provider defaults store, and refuses what it cannot honour", async () => {
    const ante = createAnte();
    const entry = modelCatalog().find((item) => item.models.length > 0)!;
    const model = typeof entry.models[0] === "string" ? entry.models[0] : (entry.models[0] as { id: string }).id;
    const summary = await host().update(ante.id, { providerDefaults: { provider: entry.id, model } });
    expect(loadAnteProviderDefaults().antes?.[ante.id]).toEqual({ provider: entry.id, model });
    expect(summary?.providerDefaults).toEqual({ provider: entry.id, model });
    expect(host().list().find((a) => a.id === ante.id)?.providerDefaults).toEqual({ provider: entry.id, model });
    await expect(host().update(ante.id, { providerDefaults: { provider: "nonesuch", model: "x" } })).rejects.toThrow(/Unknown provider/);
    await expect(host().update(ante.id, { providerDefaults: { provider: entry.id, model, runtimeMode: "auto" } })).rejects.toThrow(/permission modes/);
    expect(() => providerChoiceFrom("x")).toThrow();
    // null clears it.
    await host().update(ante.id, { providerDefaults: null });
    expect(loadAnteProviderDefaults().antes?.[ante.id]).toBeUndefined();
  });

  it("archived leaves the roster and the phone's view, but nothing is deleted", async () => {
    const ante = createAnte();
    expect(listActiveAntes().some((a) => a.id === ante.id)).toBe(true);
    host().archive(ante.id);
    expect(isAnteArchived(ante.id)).toBe(true);
    expect(listActiveAntes().some((a) => a.id === ante.id)).toBe(false);
    expect(findActiveAnte(ante.id)).toBeUndefined();
    expect(findAnte(ante.id)).toBeDefined();
    expect(host().list().find((a) => a.id === ante.id)?.archived).toBe(true);
    // An archived chief falls back to the built-in agent.
    localStorage.setItem("ante:chief-ante-id", ante.id);
    expect(chiefAnteId()).not.toBe(ante.id);
  });
});
