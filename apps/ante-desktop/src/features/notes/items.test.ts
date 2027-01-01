// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asItem,
  filterItems,
  findFolder,
  folderPath,
  folderRows,
  folderSubtreeIds,
  orderBetween,
  reminderFired,
  snoozeUntil,
  sortColumn,
  toLocalInput,
  fromLocalInput,
  type Item,
  type ItemFolder,
} from "./items";
import {
  DEFAULT_NOTES_CONFIG,
  defaultStatusId,
  findPriority,
  findStatus,
  loadNotesConfig,
  resetNotesConfig,
  sanitizeNotesConfig,
  saveNotesConfig,
  uniqueDefId,
} from "./notesConfig";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

const folder = (id: string, name: string, parentId?: string, order = 0): ItemFolder => ({
  id,
  name,
  order,
  ...(parentId ? { parentId } : {}),
});

const base = {
  slug: "s",
  body: "",
  tags: [],
  slugPending: false,
  createdAt: 1,
  updatedAt: 1,
};
const item = (id: string, extra: Partial<Item> = {}): Item =>
  asItem({ id, title: id, ...base, ...extra });

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("items", () => {
  it("reads rows saved before Notes v2 as plain notes", () => {
    const old = item("n1");
    expect(old).toMatchObject({ kind: "note", checklist: [], done: false, order: 0 });
  });

  it("builds a nested tree, hides collapsed children and survives cycles", () => {
    const folders = [folder("b", "B", "a"), folder("a", "A"), folder("c", "C", "b"), folder("z", "Z", "y"), folder("y", "Y", "z")];
    expect(folderRows(folders).map((r) => `${r.depth}:${r.path}`)).toEqual([
      "0:A",
      "1:A/B",
      "2:A/B/C",
    ]);
    expect(folderRows(folders, (id) => id !== "a").map((r) => r.id)).toEqual(["a"]);
    expect([...folderSubtreeIds(folders, "a")].sort()).toEqual(["a", "b", "c"]);
    expect(folderPath(folders, "c")).toBe("A/B/C");
    expect(findFolder(folders, "a/b")?.id).toBe("b");
    expect(findFolder(folders, "c")?.id).toBe("c");
    expect(findFolder(folders, "nope")).toBeUndefined();
  });

  it("filters by kind, folder subtree, unfiled and text", () => {
    const items = [
      item("a", { kind: "ticket", folderId: "f1", title: "Fix inbox" }),
      item("b", { kind: "todo", folderId: "f2" }),
      item("c", { kind: "note", tags: ["work"] }),
    ];
    expect(filterItems(items, { kind: "ticket" }).map((i) => i.id)).toEqual(["a"]);
    expect(filterItems(items, { folderIds: new Set(["f1", "f2"]) }).map((i) => i.id)).toEqual(["a", "b"]);
    expect(filterItems(items, { folderIds: null }).map((i) => i.id)).toEqual(["c"]);
    expect(filterItems(items, { query: "#work" }).map((i) => i.id)).toEqual(["c"]);
    expect(filterItems(items, { query: "INBOX" }).map((i) => i.id)).toEqual(["a"]);
  });

  it("orders a card dropped between others", () => {
    const column = [item("a", { order: 1 }), item("b", { order: 2 }), item("c", { order: 3 })];
    expect(orderBetween(column, "b", "x")).toBe(1.5);
    expect(orderBetween(column, "a", "x")).toBe(0);
    expect(orderBetween(column, null, "x")).toBe(4);
    expect(orderBetween(column, "c", "c")).toBe(3);
    expect(sortColumn([item("b", { order: 2 }), item("a", { order: 1 })]).map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("computes the snooze choices", () => {
    const now = new Date(2026, 10, 11, 14, 30, 0);
    expect(snoozeUntil("10m", now) - now.getTime()).toBe(600_000);
    expect(snoozeUntil("1h", now) - now.getTime()).toBe(3_600_000);
    const tomorrow = new Date(snoozeUntil("tomorrow", now));
    expect([tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()]).toEqual([12, 9, 0]);
    const late = new Date(snoozeUntil("tomorrow", new Date(2026, 10, 11, 23, 59)));
    expect([late.getDate(), late.getHours()]).toEqual([12, 9]);
  });

  it("treats a reminder as fired only once it passed and was delivered", () => {
    expect(reminderFired(item("a", { remindAt: 10, remindedAt: 11 }), 20)).toBe(true);
    expect(reminderFired(item("a", { remindAt: 10 }), 20)).toBe(false);
    expect(reminderFired(item("a", { remindAt: 30, remindedAt: 11 }), 20)).toBe(false);
    expect(reminderFired(item("a", { remindAt: 10, remindedAt: 11, done: true }), 20)).toBe(false);
  });

  it("round-trips datetime-local values", () => {
    const ms = new Date(2026, 10, 12, 9, 5).getTime();
    expect(toLocalInput(ms)).toBe("2026-11-12T09:05");
    expect(fromLocalInput("2026-11-12T09:05")).toBe(ms);
    expect(fromLocalInput("")).toBeUndefined();
    expect(toLocalInput(undefined)).toBe("");
  });
});

describe("notes config", () => {
  it("defaults to Linear-like statuses and priorities", () => {
    expect(DEFAULT_NOTES_CONFIG.statuses.map((s) => s.name)).toEqual(["Backlog", "Todo", "In progress", "Done", "Canceled"]);
    expect(DEFAULT_NOTES_CONFIG.priorities.map((p) => p.name)).toEqual(["Urgent", "High", "Medium", "Low", "None"]);
    expect(defaultStatusId(DEFAULT_NOTES_CONFIG)).toBe("backlog");
    expect(findStatus(DEFAULT_NOTES_CONFIG, "IN PROGRESS")?.id).toBe("in-progress");
    expect(findPriority(DEFAULT_NOTES_CONFIG, "high")?.id).toBe("high");
  });

  it("persists a customization and resets it", () => {
    expect(loadNotesConfig()).toEqual(DEFAULT_NOTES_CONFIG);
    const changed = {
      ...DEFAULT_NOTES_CONFIG,
      statuses: [
        { id: "open", name: "Open", color: "#112233" },
        { id: "shipped", name: "Shipped", color: "#445566", closed: true },
      ],
      fields: { ...DEFAULT_NOTES_CONFIG.fields, todo: ["checklist" as const] },
    };
    const listener = vi.fn();
    window.addEventListener("ante-desktop:notes-config-change", listener);
    saveNotesConfig(changed);
    expect(listener).toHaveBeenCalled();
    expect(loadNotesConfig().statuses.map((s) => s.id)).toEqual(["open", "shipped"]);
    expect(loadNotesConfig().fields.todo).toEqual(["checklist"]);
    expect(loadNotesConfig()).toBe(loadNotesConfig());
    expect(defaultStatusId(loadNotesConfig())).toBe("open");
    resetNotesConfig();
    expect(loadNotesConfig()).toEqual(DEFAULT_NOTES_CONFIG);
  });

  it("repairs bad stored data", () => {
    const fixed = sanitizeNotesConfig({
      statuses: [{ id: "a", name: " A ", color: "red" }, { id: "a", name: "dup" }, { name: "no id" }, null],
      priorities: "nope",
      fields: { ticket: ["status", "bogus"] },
    });
    expect(fixed.statuses).toEqual([{ id: "a", name: "A", color: "#8b8680" }]);
    expect(fixed.priorities).toEqual(DEFAULT_NOTES_CONFIG.priorities);
    expect(fixed.fields.ticket).toEqual(["status"]);
    expect(sanitizeNotesConfig(42)).toEqual(DEFAULT_NOTES_CONFIG);
    expect(uniqueDefId("In Progress!", ["in-progress"])).toBe("in-progress-2");
  });
});
