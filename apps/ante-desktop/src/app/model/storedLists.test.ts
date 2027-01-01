// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { createAnte } from "../../features/antes/model/ante";
import { loadWatchlist, saveWatchlist } from "../../features/markets/model/marketsStore";
import { loadNotesConfig, saveNotesConfig } from "../../features/notes/notesConfig";
import { loadNavPrefs, saveNavPrefs } from "../../features/plugins/model/navPrefs";
import { loadProjectGroups, saveProjectGroups } from "../../features/projects/model/projectGroups";
import { loadProjectRailOrder, loadRecents, rememberProject, saveProjectRailOrder } from "../../features/projects/model/recents";
import { providerAccounts, saveProviderAccount } from "../../features/providers/model/providerAccounts";
import { loadSessionFolders, saveSessionFolders } from "../../features/sessions/model/sessionFolders";
import { loadFavoriteModels, saveFavoriteModels } from "../../features/sessions/model/models";
import { loadKeybindingOverrides, saveKeybindingOverride } from "../../features/settings/model/settings";

beforeEach(() => localStorage.clear());

const names = () => Array.from({ length: localStorage.length }, (_, n) => localStorage.key(n)!);
const copies = () => names().filter((name) => name.startsWith("ante.kept"));
const kept = (key: string) => localStorage.getItem(`ante.kept:${key}`);
const folder = { id: "f", name: "Mine", sessionIds: ["s"], collapsed: false };

// What a person made, with one entry that this version cannot read, and an ordinary save after it.
const lists: [string, unknown, () => void][] = [
  ["ante-desktop.sessionFolders", { "/a": [folder], "/b": [{ ...folder, sessionIds: "s" }] }, () => saveSessionFolders("/a", loadSessionFolders("/a").map((entry) => ({ ...entry, name: "New" })))],
  ["ante-desktop.projectGroups", [{ id: "g", name: "Mine" }, { id: 7, name: "Other" }], () => void saveProjectGroups(loadProjectGroups())],
  ["ante-desktop:ante-roster", [{ id: "one", mascot: "invader", color: "#fff", projects: [] }, { id: "not ok", name: "Mine" }], () => void createAnte()],
  ["ante-desktop.notesConfig", { statuses: [{ id: "a", name: "A", color: "#000000" }, { id: "b" }] }, () => saveNotesConfig(loadNotesConfig())],
  ["ante-desktop.projectRailOrder", ["/a", { path: "/b" }], () => saveProjectRailOrder(loadProjectRailOrder())],
  ["ante-desktop.recentProjects", [{ path: "/a", openedAt: 1 }, { folder: "/b" }], () => void [loadRecents(), rememberProject("/work/c")]],
  ["ante-desktop.favoriteModels", ["a", { id: "b" }], () => saveFavoriteModels(loadFavoriteModels())],
  ["ante-desktop.keybindingOverrides", { "No such command": { shortcut: "Meta+KeyJ" } }, () => {
    const [command] = Object.keys(loadKeybindingOverrides());
    saveKeybindingOverride(command ?? "Sidebar: Toggle", { disabled: true });
  }],
];

it.each(lists)("%s is kept when an entry of it cannot be read", (key, value, save) => {
  for (const raw of [JSON.stringify(value), '{"half":']) {
    localStorage.clear();
    localStorage.setItem(key, raw);
    save();
    expect(localStorage.getItem(key)).not.toBe(raw);
    expect(kept(key)).toBe(raw);
    save();
    expect(copies()).toHaveLength(1);
  }
});

it("whole lists are not copied", () => {
  saveNavPrefs(loadNavPrefs());
  saveNavPrefs(loadNavPrefs());
  saveWatchlist(["BTC", "ETH"]);
  saveWatchlist(loadWatchlist().slice(1));
  saveProviderAccount({ id: "work", provider: "claude", label: "Work" });
  saveProviderAccount({ id: "home", provider: "claude", label: "Home" });
  expect(providerAccounts("claude").map((entry) => entry.label)).toContain("Work");
  // The named default account last.
  localStorage.setItem("ante-desktop.providerAccounts.v1", JSON.stringify({ claude: [{ id: "work", label: "Work" }, { id: "default", label: "Mine" }] }));
  saveProviderAccount({ id: "home", provider: "claude", label: "Home" });
  saveSessionFolders("/a", [folder]);
  saveSessionFolders("/a", []);
  saveProjectRailOrder(["/a", "/b"]);
  saveProjectRailOrder(["/b"]);
  expect(names().length).toBeGreaterThan(3);
  expect(copies()).toEqual([]);
});
