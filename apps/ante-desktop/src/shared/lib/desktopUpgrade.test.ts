// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import compatibility from "./desktopCompatibility.json";
import { migratePreferences } from "../../app/model/migratePreferences";
import {
  OLD_COMPLETION_PREFIX,
  PHONE_ANTE_PREFIX,
  previousAgentBranch,
  previousFields,
  stripBranchPrefix,
  previousPreferences as previous,
  upgradePreference,
  upgradeProfileKeys,
  upgradeStoredFields,
} from "./desktopUpgrade";
import { isAnteCompletionPrompt } from "../../features/sessions/model/transcriptActivity";

const roster = "ante-desktop:ante-roster";
const open = "ante-desktop:open-ante";
const agents = JSON.stringify([{ id: "alpha", name: "Alpha" }]);

beforeEach(() => localStorage.clear());

it("migrates installed profiles once without overwriting newer choices or changing rollback data", () => {
  localStorage.setItem(previous.roster, agents);
  localStorage.setItem(previous.open, "alpha");
  localStorage.setItem(open, "beta");
  localStorage.setItem("unrelated", previous.roster);
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(roster)).toBe(agents);
  expect(localStorage.getItem(open)).toBe("beta");
  expect(localStorage.getItem(previous.roster)).toBe(agents);
  expect(localStorage.getItem("unrelated")).toBe(previous.roster);
  localStorage.removeItem(roster);
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(roster)).toBeNull();
});

it("retries after interrupted writes", () => {
  localStorage.setItem(previous.roster, agents);
  const fault = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("Quota exceeded");
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Quota exceeded");
  } finally {
    fault.mockRestore();
  }
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(roster)).toBe(agents);
});

it.each([2, 3])("rolls back its own partial copies when write %i fails, including the marker", (failAt) => {
  const marker = "ante-desktop.profileKeys.v1";
  const enabled = "ante-desktop.antesEnabled";
  localStorage.setItem(previous.roster, agents);
  localStorage.setItem(previous.open, "alpha");
  localStorage.setItem(previous.enabled, "true");
  localStorage.setItem(enabled, "false");
  localStorage.setItem("unrelated", "keep");
  const write = localStorage.setItem.bind(localStorage);
  let count = 0;
  const fault = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (++count === failAt) throw new Error("Quota exceeded");
    write(key, value);
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Quota exceeded");
  } finally {
    fault.mockRestore();
  }
  expect(localStorage.getItem(marker)).toBeNull();
  expect(localStorage.getItem(roster)).toBeNull();
  expect(localStorage.getItem(open)).toBeNull();
  expect(localStorage.getItem(enabled)).toBe("false");
  expect(localStorage.getItem(previous.roster)).toBe(agents);
  expect(localStorage.getItem(previous.open)).toBe("alpha");
  expect(localStorage.getItem("unrelated")).toBe("keep");
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(roster)).toBe(agents);
  expect(localStorage.getItem(open)).toBe("alpha");
  // Saved before the failure or during a session on defaults: nobody can tell, so the saved settings count.
  expect(localStorage.getItem(enabled)).toBe("true");
  expect(localStorage.getItem(marker)).toBe("1");
});

/** One start with room for `room` more characters. */
function failedStart(room: number) {
  const size = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).reduce((sum, key) => sum + key.length + localStorage.getItem(key)!.length, 0);
  const limit = size() + room;
  const write = localStorage.setItem.bind(localStorage);
  const fault = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    const old = localStorage.getItem(key);
    if (size() - (old === null ? 0 : key.length + old.length) + key.length + value.length > limit)
      throw new Error("Quota exceeded");
    write(key, value);
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Quota exceeded");
  } finally {
    fault.mockRestore();
  }
}

const seed = { id: "ante-workspace", mascot: "invader", color: "#EA5518", projects: [], builtin: true };
it.each([
  ["an empty list", [], ["alpha"]],
  ["the seeded list", [seed], ["ante-workspace", "alpha"]],
  ["a new Ante", [{ id: "gamma", mascot: "x", color: "y", projects: [] }], ["gamma", "alpha"]],
])("brings the saved Antes back after a failed start that saved %s", (_name, saved, ids) => {
  localStorage.setItem(previous.roster, agents);
  localStorage.setItem(previous.open, "alpha");
  const prefix = Object.keys(compatibility.preferencePrefixes).find((key) => key.endsWith("."))!;
  localStorage.setItem(prefix + "themeHue", "9".repeat(900));
  failedStart(300);
  localStorage.setItem(roster, JSON.stringify(saved));
  localStorage.setItem(open, "ante-workspace");
  // Still no room at the next start: what the session saved stays until the copy works.
  failedStart(300);
  expect(localStorage.getItem(open)).toBe("ante-workspace");
  expect(JSON.parse(localStorage.getItem(roster)!)).toEqual(saved);
  upgradeProfileKeys(localStorage);
  const list = JSON.parse(localStorage.getItem(roster)!) as { id: string }[];
  expect(list.map((ante) => ante.id)).toEqual(ids);
  expect(localStorage.getItem(open)).toBe("alpha");
  expect(localStorage.getItem("ante-desktop.profileKeys.failed")).toBeNull();
  expect(localStorage.getItem(previous.roster)).toBe(agents);
});

it("does not count as done when another window took a value back", () => {
  localStorage.setItem(previous.open, "alpha");
  localStorage.setItem(open, "alpha");
  const write = localStorage.setItem.bind(localStorage);
  const other = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === "ante-desktop.profileKeys.v1") localStorage.removeItem(open);
    write(key, value);
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("changed while");
  } finally {
    other.mockRestore();
  }
  expect(localStorage.getItem("ante-desktop.profileKeys.v1")).toBeNull();
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(open)).toBe("alpha");
});

it("takes nothing back once another window has finished", () => {
  localStorage.setItem(previous.open, "alpha");
  localStorage.setItem(previous.roster, agents);
  const write = localStorage.setItem.bind(localStorage);
  let count = 0;
  const fault = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (++count === 2) {
      write(roster, agents);
      write(open, "alpha");
      write("ante-desktop.profileKeys.v1", "1");
      throw new Error("Quota exceeded");
    }
    write(key, value);
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Quota exceeded");
  } finally {
    fault.mockRestore();
  }
  expect([localStorage.getItem(roster), localStorage.getItem(open)]).toEqual([agents, "alpha"]);
});

it("keeps a concurrent update when it cannot commit the migration marker", () => {
  localStorage.setItem(previous.open, "alpha");
  const write = localStorage.setItem.bind(localStorage);
  const fault = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === "ante-desktop.profileKeys.v1") {
      write(open, "newer");
      throw new Error("Quota exceeded");
    }
    write(key, value);
  });
  try {
    expect(() => upgradeProfileKeys(localStorage)).toThrow("Quota exceeded");
  } finally {
    fault.mockRestore();
  }
  expect(localStorage.getItem(open)).toBe("newer");
  // That window ran without the saved settings too.
  upgradeProfileKeys(localStorage);
  expect(localStorage.getItem(open)).toBe("alpha");
});

it("translates shortcut and background identifiers at the top level only", () => {
  const photo = { path: "/example/file", label: previous.toggle };
  const input = { [PHONE_ANTE_PREFIX + "alpha"]: photo, "/example": photo };
  const [, images] = upgradePreference(previous.backgrounds, JSON.stringify(input));
  expect(JSON.parse(images)).toEqual({ "ante:alpha": photo, "/example": photo });
  const choice = { shortcut: "Cmd+I" };
  const [, keys] = upgradePreference(
    previous.keybindings,
    JSON.stringify({ [previous.toggle]: { disabled: true }, "App: Toggle Ante": choice }),
  );
  expect(JSON.parse(keys)).toEqual({ "App: Toggle Ante": choice });
  expect(upgradePreference(previous.backgrounds, "broken")).toEqual([
    "ante-desktop:project-chat-backgrounds",
    "broken",
  ]);
});

it("normalizes native import keys before repairing the saved roster", async () => {
  localStorage.setItem("ante.desktop.legacyPreferences.v1", "1");
  await migratePreferences(localStorage, async () => [
    [previous.roster, agents],
    [previous.open, "alpha"],
  ]);
  expect(JSON.parse(localStorage.getItem(roster)!)).toEqual(JSON.parse(agents));
  expect(localStorage.getItem(open)).toBe("alpha");
});

it("preserves old branch protections and strips previous worktree prefixes", () => {
  for (const prefix of compatibility.branchPrefixes) {
    expect(stripBranchPrefix(prefix + "/work")).toBe("work");
    expect(stripBranchPrefix(prefix + "-other/work")).toBe(prefix + "-other/work");
  }
  expect(previousAgentBranch(compatibility.orchestrationPrefix + "run")).toBe(true);
  expect(previousAgentBranch(compatibility.orchestrationPrefix)).toBe(false);
});

it("keeps explicit choices, user text and arbitrary nested data unchanged", () => {
  const tool = { [previousFields.operatorAccess]: true };
  const text = previousFields.anteSessionCompletion;
  const saved = { ...tool, operatorAccess: false, tool, text };
  expect(upgradeStoredFields(saved)).toEqual({ operatorAccess: false, tool, text });
  expect(saved[previousFields.operatorAccess]).toBe(true);
  const current = { operatorAccess: true };
  expect(upgradeStoredFields(current)).toBe(current);
});

it("recognizes saved completion receipts that predate the completion field", () => {
  const appRequestId = OLD_COMPLETION_PREFIX + "request";
  expect(isAnteCompletionPrompt({
    id: "one", role: "user", text: "", internal: true, appRequestId,
  })).toBe(true);
  expect(isAnteCompletionPrompt({
    id: "two", role: "user", text: "", appRequestId,
  })).toBe(false);
});
