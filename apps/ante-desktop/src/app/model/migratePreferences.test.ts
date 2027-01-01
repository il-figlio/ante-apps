// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { migratePreferences } from "./migratePreferences";
import {
  ensureWorkspaceAgent,
  listAntes,
  loadOpenAnte,
} from "../../features/antes/model/ante";
import { listActiveAntes } from "../../features/antes/model/anteMeta";
import { loadAnteProviderDefaults } from "../../features/settings/model/anteProviderDefaults";
import {
  loadProjectGroupAssignments,
  loadProjectGroups,
} from "../../features/projects/model/projectGroups";
import { loadProjectSidebarTab } from "../../features/settings/model/projectSidebarTab";

beforeEach(() => localStorage.clear());

it("repairs an already migrated roster once without replaying unrelated preferences", async () => {
  localStorage.setItem("ante.desktop.legacyPreferences.v1", "1");
  localStorage.setItem("ante-desktop:ante-roster", '[{"id":"ante-workspace"},{"id":"a","sessionId":"new"}]');
  localStorage.setItem("ante:ante-meta", '{"a":{"archived":false}}');
  const key = "ante-desktop.anteProviderDefaults.v1";
  const current = { provider: "ante", model: "new" };
  const previous = { provider: "codex", model: "old" };
  localStorage.setItem(key, JSON.stringify({ antes: { a: current } }));
  const read = vi.fn(async (): Promise<[string, string][]> => [
    ["ante-desktop:ante-roster", JSON.stringify([
      { id: "ante-workspace", sessionId: "main" }, { id: "a", sessionId: "old" },
      { id: "b", sessionId: "chat-b", approvals: true }, { id: "../bad" },
    ])],
    ["ante:ante-meta", '{"a":{"archived":true},"b":{"archived":true,"unknown":true}}'],
    ["ante-desktop:open-ante", "a"],
    [key, JSON.stringify({ chief: previous, antes: { a: previous, b: previous }, extra: true })],
    ["ante-desktop.colorScheme", "light"],
  ]);
  await migratePreferences(localStorage, read);
  expect(JSON.parse(localStorage.getItem("ante-desktop:ante-roster")!)).toEqual([
    { id: "ante-workspace", sessionId: "main" }, { id: "a", sessionId: "new" }, { id: "b", sessionId: "chat-b" },
  ]);
  expect(JSON.parse(localStorage.getItem("ante:ante-meta")!)).toEqual({ a: { archived: false }, b: { archived: true } });
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ chief: previous, antes: { a: current, b: previous } });
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBeNull();
  expect(localStorage.getItem("ante-desktop:open-ante")).toBe("a");
  localStorage.removeItem("ante-desktop:open-ante");
  await migratePreferences(localStorage, read);
  expect(read).toHaveBeenCalledOnce();
});

it("preserves newer archives and reopens while restoring unrelated groups and tabs", async () => {
  localStorage.setItem("ante-desktop.projectGroups", '[{"id":"a","name":"New"}]');
  localStorage.setItem("ante-desktop.projectSidebarTabs.v1", '{"/a":"changes"}');
  localStorage.setItem("ante-desktop.archivedProjects", '[{"path":"/closed"}]');
  localStorage.setItem("ante-desktop.recentProjects", '[{"path":"/open"}]');
  await migratePreferences(localStorage, async () => [
    ["ante-desktop.projectGroupAssignments", '{"/b":"b"}'],
    [
      "ante-desktop.projectGroups",
      '[{"id":"a","name":"Old"},{"id":"b","name":"Other"}]',
    ],
    ["ante-desktop.projectSidebarTabs.v1", '{"/a":"sessions","/b":"files"}'],
    ["ante-desktop.archivedProjects", '[{"path":"/open/"},{"path":"/other"}]'],
    ["ante-desktop.recentProjects", '[{"path":"/closed"},{"path":"/b"}]'],
    ["ante-desktop.projectRailPinned", '["/closed","/b"]'],
  ]);
  expect(loadProjectGroups().map((g) => g.name)).toEqual(["New", "Other"]);
  expect(loadProjectGroupAssignments()).toEqual({ "/b": "b" });
  expect(loadProjectSidebarTab("/a")).toBe("changes");
  expect(loadProjectSidebarTab("/b")).toBe("files");
  expect(localStorage.getItem("ante-desktop.archivedProjects")).toBe(
    '[{"path":"/closed"},{"path":"/other"}]',
  );
  expect(localStorage.getItem("ante-desktop.recentProjects")).toBe(
    '[{"path":"/open"},{"path":"/b"}]',
  );
  expect(localStorage.getItem("ante-desktop.projectRailPinned")).toBe('["/b"]');
});

it("does not mark an absent source complete", async () => {
  await migratePreferences(localStorage, async () => []);
  await migratePreferences(localStorage, async () => [
    ["ante-desktop.uiScale", "1.1"],
  ]);
  expect(localStorage.getItem("ante-desktop.uiScale")).toBe("1.1");
});

it("restores a fresh profile only once, even after a preference is deleted", async () => {
  const read = vi.fn(async (): Promise<[string, string][]> => [
    ["ante-desktop.colorScheme", "light"],
  ]);
  await migratePreferences(localStorage, read);
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBe("light");
  localStorage.removeItem("ante-desktop.colorScheme");
  await migratePreferences(localStorage, read);
  expect(read).toHaveBeenCalledOnce();
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBeNull();
});

it("merges missing projects without replacing newer settings, timestamps or rail order", async () => {
  localStorage.setItem("ante-desktop.colorScheme", "dark");
  localStorage.setItem(
    "ante-desktop.recentProjects",
    '[{"path":"/a","openedAt":9}]',
  );
  localStorage.setItem("ante-desktop.projectRailOrder", '["/c","/a"]');
  localStorage.setItem("ante-desktop.sessionFolders", '{"/a":["new"]}');
  await migratePreferences(localStorage, async () => [
    ["ante-desktop.colorScheme", "light"],
    [
      "ante-desktop.recentProjects",
      '[{"path":"/a","openedAt":1},{"path":"/b","openedAt":2}]',
    ],
    ["ante-desktop.projectRailOrder", '["/a","/b","/b"]'],
    ["ante-desktop.sessionFolders", '{"/a":["old"],"/b":[]}'],
    ["ante-desktop.notesEnabled", "1"],
  ]);
  expect(localStorage.getItem("ante-desktop.colorScheme")).toBe("dark");
  expect(localStorage.getItem("ante-desktop.notesEnabled")).toBe("1");
  expect(localStorage.getItem("ante-desktop.recentProjects")).toBe(
    '[{"path":"/a","openedAt":9},{"path":"/b","openedAt":2}]',
  );
  expect(localStorage.getItem("ante-desktop.projectRailOrder")).toBe(
    '["/c","/a","/b"]',
  );
  expect(JSON.parse(localStorage.getItem("ante-desktop.sessionFolders")!)).toEqual({
    "/a": ["new"],
    "/b": [],
  });
});

it("retries a failed read and leaves unknown current formats alone", async () => {
  localStorage.setItem("ante-desktop.projectRailPinned", "unknown");
  await expect(
    migratePreferences(localStorage, async () => {
      throw Error("busy");
    }),
  ).rejects.toThrow("busy");
  await migratePreferences(localStorage, async () => [
    ["ante-desktop.projectRailPinned", '["/a"]'],
    ["ante-desktop.uiScale", "1.2"],
  ]);
  expect(localStorage.getItem("ante-desktop.projectRailPinned")).toBe("unknown");
  expect(localStorage.getItem("ante-desktop.uiScale")).toBe("1.2");
});

const roster = "ante-desktop:ante-roster";
const meta = "ante:ante-meta";
const open = "ante-desktop:open-ante";
const defaults = "ante-desktop.anteProviderDefaults.v1";
const chief = {
  id: "ante-workspace",
  builtin: true,
  sessionId: "first",
  mascot: "owl",
  color: "orange",
  projects: ["/example"],
};
const agent = {
  id: "a",
  name: "Café",
  mascot: "robot",
  color: "blue",
  projects: [],
  useSidebarFolders: true,
};
const pick = { provider: "example", model: "" };
const newer = { provider: "other", model: "model-2" };

async function readAgents(): Promise<[string, string][]> {
  return [
    [open, chief.id],
    [meta, JSON.stringify({ a: { archived: true, approval: true } })],
    [roster, JSON.stringify([{ ...agent, token: "ignored" }, chief, agent])],
    [
      defaults,
      JSON.stringify({
        global: { ...pick, apiKey: "ignored" },
        chief: pick,
        antes: { a: pick, [chief.id]: pick },
        command: "ignored",
      }),
    ],
    ["ante-desktop.providerAccounts.v1", "ignored"],
    ["ante:approvals", "ignored"],
    ["ante-desktop.colorScheme", "dark"],
    ["ante-desktop.recentProjects", '[{"path":"/removed"}]'],
  ];
}

it.each([false, true])(
  "restores agent state once, excluding credentials and approvals (v1: %s)",
  async (marked) => {
    if (marked) {
      localStorage.setItem("ante.desktop.legacyPreferences.v1", "1");
      ensureWorkspaceAgent();
      await migratePreferences(localStorage, async () => []);
    }
    const read = vi.fn(readAgents);
    await migratePreferences(localStorage, read);
    expect(JSON.parse(localStorage.getItem(roster)!)).toEqual([agent, chief]);
    expect(listActiveAntes()).toEqual([chief]);
    expect(JSON.parse(localStorage.getItem(meta)!)).toEqual({
      a: { archived: true },
    });
    expect(loadOpenAnte()).toBe(chief.id);
    expect(JSON.parse(localStorage.getItem(defaults)!)).toEqual({
      global: pick,
      chief: pick,
      antes: { a: pick, [chief.id]: pick },
    });
    expect(localStorage.getItem("ante-desktop.providerAccounts.v1")).toBeNull();
    expect(localStorage.getItem("ante:approvals")).toBeNull();
    expect(localStorage.getItem("ante-desktop.colorScheme")).toBe(
      marked ? null : "dark",
    );
    expect(localStorage.getItem("ante-desktop.recentProjects")).toBe(
      marked ? null : '[{"path":"/removed"}]',
    );
    for (const key of [roster, meta, open, defaults])
      localStorage.removeItem(key);
    await migratePreferences(localStorage, read);
    expect(read).toHaveBeenCalledOnce();
    for (const key of [roster, meta, open, defaults])
      expect(localStorage.getItem(key)).toBeNull();
  },
);

it("keeps newer sessions, order, reopen decisions and per-agent overrides during repair", async () => {
  localStorage.setItem("ante.desktop.legacyPreferences.v1", "1");
  const current = { ...ensureWorkspaceAgent(), sessionId: "new" };
  const other = { ...agent, id: "other" };
  localStorage.setItem(roster, JSON.stringify([other, current]));
  localStorage.setItem(meta, JSON.stringify({ a: { archived: false } }));
  localStorage.setItem(open, other.id);
  localStorage.setItem(
    defaults,
    JSON.stringify({ global: newer, antes: { a: newer } }),
  );
  await migratePreferences(localStorage, readAgents);
  expect(listAntes()).toEqual([other, current, agent]);
  expect(listActiveAntes()).toEqual(listAntes());
  expect(loadOpenAnte()).toBe(other.id);
  expect(loadAnteProviderDefaults()).toEqual({
    global: newer,
    chief: pick,
    antes: { a: newer, [chief.id]: pick },
  });
});
