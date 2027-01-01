// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { previousPreferences, upgradeProfileKeys } from "../../../shared/lib/desktopUpgrade";

const roster = "ante-desktop:ante-roster";
const workspace = {
  id: "ante-workspace", builtin: true, mascot: "invader", color: "#EA5518", projects: [],
};
const custom = {
  id: "custom", sessionId: "chat-1", name: "River", mascot: "owl", color: "blue", projects: ["/example"],
};
const saved = JSON.stringify([workspace, custom]);

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.resetModules();
});

it.each(["roster", "marker"])("keeps custom agents visible when the %s write runs out of space", async (step) => {
  localStorage.setItem(previousPreferences.roster, saved);
  // Enough room for a workspace seed, but not the full upgrade.
  const room = roster.length + (step === "roster" ? JSON.stringify([workspace]).length : saved.length);
  const write = localStorage.setItem.bind(localStorage);
  const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    const current = localStorage.getItem(roster);
    const used = key !== roster && current !== null ? roster.length + current.length : 0;
    if (used + key.length + value.length > room) throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
  const first = await import("./ante");
  first.ensureWorkspaceAgent();
  const visible = first.listAntes();
  const snapshot = first.antesSnapshot();
  const pending = localStorage.getItem(roster);
  limit.mockRestore();

  vi.resetModules();
  upgradeProfileKeys(localStorage);
  const second = await import("./ante");
  expect(second.listAntes()).toEqual([workspace, custom]);
  expect(visible).toEqual([workspace, custom]);
  expect(snapshot).toContain(saved);
  expect(pending).toBeNull();
  expect(localStorage.getItem(previousPreferences.roster)).toBe(saved);
});

it("keeps an edit made before the retry and preserves the original list", async () => {
  localStorage.setItem(previousPreferences.roster, saved);
  const { findAnte, saveAnteName } = await import("./ante");
  saveAnteName(custom.id, "Updated");
  upgradeProfileKeys(localStorage);
  expect(findAnte(custom.id)).toEqual({ ...custom, name: "Updated" });
  expect(localStorage.getItem(previousPreferences.roster)).toBe(saved);
});

it("respects an empty current list and never revives deleted agents after migration", async () => {
  localStorage.setItem(previousPreferences.roster, saved);
  localStorage.setItem(roster, "[]");
  const { listAntes } = await import("./ante");
  expect(listAntes()).toEqual([]);
  upgradeProfileKeys(localStorage);
  localStorage.removeItem(roster);
  expect(listAntes()).toEqual([]);
});

function constrainRoster() {
  const write = localStorage.setItem.bind(localStorage);
  return vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === roster && value.includes("chat-1"))
      throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
}

it.each(["custom", "older"])("does not let an older Mac import mask pending local agents (%s)", async (id) => {
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  const read = vi.fn(async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([{ ...custom, id, name: "Earlier", sessionId: "other" }])],
  ]);
  localStorage.setItem(previousPreferences.roster, saved);
  const limit = constrainRoster();
  expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
  await migratePreferences(localStorage, read);
  const first = await import("./ante");
  expect(first.listAntes()).toEqual([workspace, custom]);
  first.ensureWorkspaceAgent();
  expect(localStorage.getItem(roster)).toBeNull();
  expect(localStorage.getItem("ante.desktop.legacyPreferences.v2")).toBeNull();
  limit.mockRestore();

  vi.resetModules();
  upgradeProfileKeys(localStorage);
  await (await import("../../../app/model/migratePreferences")).migratePreferences(localStorage, read);
  const second = await import("./ante");
  expect(second.findAnte("custom")).toEqual(custom);
  expect(second.findAnte(id)?.name).toBe(id === custom.id ? custom.name : "Earlier");
  expect(localStorage.getItem(previousPreferences.roster)).toBe(saved);
  expect(read).toHaveBeenCalledTimes(2);
});

it("preserves a prior per-project session when both the copy and conversion lack space", async () => {
  const map = JSON.stringify({ "/example": "chat-1" });
  localStorage.setItem(previousPreferences.agents, map);
  const write = localStorage.setItem.bind(localStorage);
  const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (value.includes("chat-1")) throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
  const first = await import("./ante");
  expect(first.anteForSession("chat-1")?.legacyProject).toBe("/example");
  first.ensureWorkspaceAgent();
  expect(first.antesSnapshot()).toContain("chat-1");
  expect(localStorage.getItem(roster)).toBeNull();
  limit.mockRestore();

  vi.resetModules();
  upgradeProfileKeys(localStorage);
  const second = await import("./ante");
  second.ensureWorkspaceAgent();
  expect(second.anteForSession("chat-1")?.legacyProject).toBe("/example");
  expect(localStorage.getItem(previousPreferences.agents)).toBe(map);
  expect(second.listAntes().filter(x => x.sessionId === "chat-1")).toHaveLength(1);
});

it("shows only the converted native roster on quota failure and retries without dropping the error", async () => {
  upgradeProfileKeys(localStorage);
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  const read = vi.fn(async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([workspace, { ...custom, unrelated: "discard" }])],
  ]);
  const limit = constrainRoster();
  await expect(migratePreferences(localStorage, read)).rejects.toThrow("Full");
  const first = await import("./ante");
  expect(first.listAntes()).toEqual([workspace, custom]);
  first.ensureWorkspaceAgent();
  expect(first.antesSnapshot()).not.toContain("discard");
  expect(localStorage.getItem(roster)).toBeNull();
  expect(localStorage.getItem("ante.desktop.legacyPreferences.v2")).toBeNull();
  limit.mockRestore();
  await migratePreferences(localStorage, read);
  expect(read).toHaveBeenCalledTimes(2);
  expect(first.listAntes()).toEqual([workspace, custom]);
  first.removeAnte(custom.id);
  await migratePreferences(localStorage, read);
  expect(first.findAnte(custom.id)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});

it("never treats a non-quota failure as a completed native write", async () => {
  upgradeProfileKeys(localStorage);
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  const read = async (): Promise<[string, string][]> => [[previousPreferences.roster, saved]];
  const limit = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("Unavailable");
  });
  await expect(migratePreferences(localStorage, read)).rejects.toThrow("Unavailable");
  limit.mockRestore();
  expect(localStorage.getItem("ante.desktop.legacyPreferences.v2")).toBeNull();
  expect((await import("./ante")).findAnte("custom")).toBeUndefined();
});

it.each([false, true])("keeps a project map ahead of a smaller Mac import (retry %s)", async (retry) => {
  localStorage.setItem(previousPreferences.agents, JSON.stringify({ "/example": "chat-1" }));
  const read = vi.fn(async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([workspace])],
    ["ante-desktop.colorScheme", "light"],
  ]);
  if (retry) {
    const write = localStorage.setItem.bind(localStorage);
    const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (value.includes("chat-1")) throw new DOMException("Full", "QuotaExceededError");
      write(key, value);
    });
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
    await (await import("../../../app/model/migratePreferences")).migratePreferences(localStorage, read);
    expect((await import("./ante")).anteForSession("chat-1")?.legacyProject).toBe("/example");
    limit.mockRestore();
    vi.resetModules();
  }
  upgradeProfileKeys(localStorage);
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  await migratePreferences(localStorage, read);
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBe("light");
  const ante = await import("./ante");
  ante.ensureWorkspaceAgent();
  expect(ante.anteForSession("chat-1")?.legacyProject).toBe("/example");
  await migratePreferences(localStorage, read);
  expect(localStorage.getItem("ante.desktop.legacyPreferences.v2")).toBe("1");
  expect(ante.listAntes().filter(x => x.sessionId === "chat-1")).toHaveLength(1);
});

it("reads a prior project and its profile even if there is no room for another copy", async () => {
  localStorage.setItem("ante-desktop:project-agents", JSON.stringify({ "/example": "chat-1" }));
  localStorage.setItem("ante-desktop:project-agent-profiles",
    JSON.stringify({ "/example": { name: "River", claim: "claimed" } }));
  const write = localStorage.setItem.bind(localStorage);
  const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (value.includes("chat-1") || value.includes("River"))
      throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  const first = await import("./ante");
  first.ensureWorkspaceAgent();
  expect(first.anteForSession("chat-1")?.name).toBe("River");
  expect(localStorage.getItem(roster)).toBeNull();
  expect(localStorage.getItem("ante-desktop:project-agents")).toContain("chat-1");
  limit.mockRestore();
  vi.resetModules();
  const second = await import("./ante");
  second.ensureWorkspaceAgent();
  expect(second.anteForSession("chat-1")?.name).toBe("River");
  expect(localStorage.getItem("ante-desktop:project-agents")).toBeNull();
  expect(localStorage.getItem("ante-desktop:project-agent-profiles")).toBeNull();
});

it.each(["remove", "rename"])("keeps the user choice after an interrupted Mac import (%s)", async action => {
  upgradeProfileKeys(localStorage);
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  const read = async (): Promise<[string, string][]> => [
    [previousPreferences.roster, saved],
    ["ante-desktop.colorScheme", "dark"],
  ];
  const limit = constrainRoster();
  await expect(migratePreferences(localStorage, read)).rejects.toThrow("Full");
  const first = await import("./ante");
  expect(first.findAnte("custom")?.name).toBe("River");
  limit.mockRestore();
  if (action === "remove") first.removeAnte("custom");
  else first.saveAnteName("custom", "Rain");
  vi.resetModules();
  const second = await import("../../../app/model/migratePreferences");
  await second.migratePreferences(localStorage, read);
  expect((await import("./ante")).findAnte("custom")?.name).toBe(action === "remove" ? undefined : "Rain");
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBe("dark");
  expect(localStorage.getItem("ante.desktop.legacyPreferences.v2")).toBe("1");
  expect(localStorage.getItem("ante.desktop.removedDuringImport.v1")).toBeNull();
});

it("leaves no removal record after an unsuccessful rename", async () => {
  upgradeProfileKeys(localStorage);
  const { migratePreferences } = await import("../../../app/model/migratePreferences");
  const read = async (): Promise<[string, string][]> => [[previousPreferences.roster, saved]];
  const limit = constrainRoster();
  await expect(migratePreferences(localStorage, read)).rejects.toThrow("Full");
  const ante = await import("./ante");
  ante.saveAnteName("custom", "Too large to persist");
  expect(localStorage.getItem("ante.desktop.removedDuringImport.v1")).toBeNull();
  expect(ante.findAnte("custom")?.name).toBe("River");
  limit.mockRestore();
  await migratePreferences(localStorage, read);
  expect(ante.findAnte("custom")?.name).toBe("River");
});

const removals = "ante.desktop.removedDuringImport.v1";
const nativeKey = "ante.desktop.legacyPreferences.v2";
const importModule = () => import("../../../app/model/migratePreferences");

it.each(["rename", "remove", "twice"])("retries unseen agents separately from a local edit (%s)", async (action) => {
  const second = { ...custom, id: "second", name: "Storm", sessionId: "chat-2" };
  const other = { ...custom, id: "other", name: "Reed", sessionId: "chat-3" };
  const read = async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([custom, second, other])],
  ];
  localStorage.setItem(roster, JSON.stringify([workspace, custom, second]));
  const limit = constrainRoster();
  await expect((await importModule()).migratePreferences(localStorage, read)).rejects.toThrow("Full");
  const ante = await import("./ante");
  expect(ante.findAnte(other.id)).toBeUndefined();
  limit.mockRestore();
  if (action === "rename") ante.saveAnteName(custom.id, "Rain");
  else ante.removeAnte(custom.id);
  if (action === "twice") ante.removeAnte(second.id);
  expect(JSON.parse(localStorage.getItem(removals) ?? "[]")).toEqual(
    action === "rename" ? [] : action === "twice" ? [custom.id, second.id] : [custom.id],
  );
  vi.resetModules();
  await (await importModule()).migratePreferences(localStorage, read);
  const retry = await import("./ante");
  expect(retry.findAnte(custom.id)?.name).toBe(action === "rename" ? "Rain" : undefined);
  expect(retry.findAnte(second.id)?.name).toBe(action === "twice" ? undefined : second.name);
  expect(retry.findAnte(other.id)?.name).toBe(other.name);
  expect(localStorage.getItem(removals)).toBeNull();
  expect(localStorage.getItem(nativeKey)).toBe("1");
});

it.each([true, false])("keeps removals when another setting fails before or after the list (%s)", async (first) => {
  const read = async (): Promise<[string, string][]> => {
    const pairs: [string, string][] = [
      [previousPreferences.roster, saved],
      ["ante-desktop.colorScheme", "dark"],
    ];
    return first ? pairs.reverse() : pairs;
  };
  localStorage.setItem(roster, saved);
  const write = localStorage.setItem.bind(localStorage);
  const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === "ante-desktop.colorScheme") throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  await expect((await importModule()).migratePreferences(localStorage, read)).rejects.toThrow("Full");
  (await import("./ante")).removeAnte("custom");
  limit.mockRestore();
  vi.resetModules();
  await (await importModule()).migratePreferences(localStorage, read);
  expect((await import("./ante")).findAnte("custom")).toBeUndefined();
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBe("dark");
  expect(localStorage.getItem(removals)).toBeNull();
});

it.each(["keep", "remove", "different"])("avoids a second copy of a converted project session (%s)", async (action) => {
  localStorage.setItem(previousPreferences.agents, JSON.stringify({ "/example": custom.sessionId }));
  upgradeProfileKeys(localStorage);
  const source = action === "different" ? { ...custom, sessionId: "chat-2" } : custom;
  const read = async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([source])],
  ];
  await (await importModule()).migratePreferences(localStorage, read);
  const ante = await import("./ante");
  const converted = ante.anteForSession(custom.sessionId);
  expect(converted?.legacyProject).toBe("/example");
  if (action === "remove") ante.removeAnte(converted!.id);
  vi.resetModules();
  await (await importModule()).migratePreferences(localStorage, read);
  const retry = await import("./ante");
  const matching = retry.listAntes().filter((item) => item.sessionId === custom.sessionId);
  expect(matching).toHaveLength(action === "remove" ? 0 : 1);
  expect(retry.findAnte(custom.id)?.sessionId).toBe(action === "different" ? "chat-2" : undefined);
  expect(localStorage.getItem(removals)).toBeNull();
});

it.each([true, false])("rolls back only the failed removal and preserves the warning (prior %s)", async (prior) => {
  const second = { ...custom, id: "second", sessionId: "chat-2" };
  const read = async (): Promise<[string, string][]> => [
    [previousPreferences.roster, JSON.stringify([workspace, custom, second])],
  ];
  const limit = constrainRoster();
  await expect((await importModule()).migratePreferences(localStorage, read)).rejects.toThrow("Full");
  limit.mockRestore();
  const ante = await import("./ante");
  if (prior) ante.removeAnte("second");
  const before = localStorage.getItem(removals);
  const write = localStorage.setItem.bind(localStorage);
  const fail = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === roster) throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  ante.removeAnte(custom.id);
  expect(localStorage.getItem(removals)).toBe(before);
  expect((await import("../../../shared/lib/storedChange")).storageFailing()).toBe(true);
  expect(ante.findAnte(custom.id)?.name).toBe("River");
  fail.mockRestore();
  vi.resetModules();
  await (await importModule()).migratePreferences(localStorage, read);
  const retry = await import("./ante");
  expect(retry.findAnte(custom.id)?.name).toBe("River");
  expect(!!retry.findAnte("second")).toBe(!prior);
  expect(localStorage.getItem(removals)).toBeNull();
});

// An upgraded profile may have two sources and two independent completion markers.
it.each(["empty", "preferences", "agents"])(
  "keeps a removal and a rename across two failed copies and a Mac read of %s",
  async (mac) => {
    const kept = { ...custom, id: "kept", sessionId: "chat-2", name: "Brook" };
    const unseen = { ...custom, id: "other", sessionId: "chat-3", name: "Cloud" };
    const full = JSON.stringify([workspace, custom, kept]);
    localStorage.setItem(previousPreferences.roster, full);
    const read = async (): Promise<[string, string][]> => {
      if (mac === "empty") return [];
      if (mac === "preferences") return [["ante-desktop.colorScheme", "dark"]];
      return [[previousPreferences.roster, JSON.stringify([custom, kept, unseen])]];
    };
    const limit = constrainRoster();
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
    const first = await import("./ante");
    first.removeAnte(custom.id);
    first.saveAnteName(kept.id, "Moss");
    expect(first.findAnte(custom.id)).toBeUndefined();
    expect(first.findAnte(kept.id)?.name).toBe("Moss");
    limit.mockRestore();
    await (await importModule()).migratePreferences(localStorage, read);
    expect(JSON.parse(localStorage.getItem(removals)!)).toEqual([custom.id]);

    vi.resetModules();
    const write = localStorage.setItem.bind(localStorage);
    const next = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key === "ante-desktop.profileKeys.v1") throw new DOMException("Full", "QuotaExceededError");
      write(key, value);
    });
    const upgrade = await import("../../../shared/lib/desktopUpgrade");
    expect(() => upgrade.upgradeProfileKeys(localStorage)).toThrow("Full");
    await (await importModule()).migratePreferences(localStorage, read);
    const second = await import("./ante");
    expect(second.findAnte(custom.id)).toBeUndefined();
    expect(second.findAnte(kept.id)?.name).toBe("Moss");
    expect(JSON.parse(localStorage.getItem(removals)!)).toEqual([custom.id]);
    next.mockRestore();

    for (let boot = 0; boot < 2; boot++) {
      vi.resetModules();
      (await import("../../../shared/lib/desktopUpgrade")).upgradeProfileKeys(localStorage);
      await (await importModule()).migratePreferences(localStorage, read);
      const after = await import("./ante");
      after.ensureWorkspaceAgent();
      expect(after.findAnte(custom.id)).toBeUndefined();
      expect(after.findAnte(kept.id)?.name).toBe("Moss");
      expect(after.listAntes().filter((agent) => agent.sessionId === kept.sessionId)).toHaveLength(1);
      expect(after.listAntes().filter((agent) => agent.sessionId === unseen.sessionId)).toHaveLength(
        mac === "agents" ? 1 : 0,
      );
      expect(localStorage.getItem(previousPreferences.roster)).toBe(full);
      expect(localStorage.getItem(removals)).toBeNull();
    }
  },
);

it("preserves a list emptied before the first local copy even if the marker write fails", async () => {
  localStorage.setItem(previousPreferences.roster, saved);
  localStorage.setItem(roster, "[]");
  const write = localStorage.setItem.bind(localStorage);
  const limit = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === "ante-desktop.profileKeys.v1") throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  expect(() => upgradeProfileKeys(localStorage)).toThrow("Full");
  limit.mockRestore();
  const ante = await import("./ante");
  expect(ante.findAnte(custom.id)).toBeUndefined();
  ante.ensureWorkspaceAgent();
  vi.resetModules();
  (await import("../../../shared/lib/desktopUpgrade")).upgradeProfileKeys(localStorage);
  expect((await import("./ante")).findAnte(custom.id)).toBeUndefined();
  expect(localStorage.getItem(previousPreferences.roster)).toBe(saved);
});

it("keeps the visible roster while a damaged removal record blocks a retry", async () => {
  const kept = { ...custom, id: "kept", sessionId: "chat-2", name: "Brook" };
  const current = JSON.stringify([workspace, kept]);
  localStorage.setItem(previousPreferences.roster, saved);
  localStorage.setItem(roster, current);
  localStorage.setItem(removals, "broken");
  expect(() => upgradeProfileKeys(localStorage)).toThrow();
  const after = await import("./ante");
  after.ensureWorkspaceAgent();
  expect(after.findAnte(kept.id)?.name).toBe(kept.name);
  expect(after.findAnte(custom.id)).toBeUndefined();
  expect(localStorage.getItem(roster)).toBe(current);
  expect(localStorage.getItem(previousPreferences.roster)).toBe(saved);
  expect(localStorage.getItem(removals)).toBe("broken");
  expect(localStorage.getItem("ante-desktop.profileKeys.v1")).toBeNull();
});
