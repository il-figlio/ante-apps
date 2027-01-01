import { dropItem, readInPart, storeItem } from "../../shared/lib/storedChange";
import type { ItemKind } from "./notes";

/** Workspace customization for Notes: statuses, priorities, visible fields. */

export type StatusDef = {
  id: string;
  name: string;
  color: string;
  /** Finished states (Done, Canceled): tickets here count as closed. */
  closed?: boolean;
};

export type PriorityDef = { id: string; name: string; color?: string };

export const ITEM_FIELDS = [
  "tags",
  "folder",
  "status",
  "priority",
  "assignee",
  "project",
  "due",
  "reminder",
  "checklist",
  "linkedSession",
] as const;
export type ItemField = (typeof ITEM_FIELDS)[number];

export const ITEM_FIELD_LABEL: Record<ItemField, string> = {
  tags: "Tags",
  folder: "Folder",
  status: "Status",
  priority: "Priority",
  assignee: "Assignee",
  project: "Project",
  due: "Due date",
  reminder: "Reminder",
  checklist: "Checklist",
  linkedSession: "Linked session",
};

export type NotesConfig = {
  /** Board column order. */
  statuses: StatusDef[];
  /** Highest first. */
  priorities: PriorityDef[];
  fields: Record<ItemKind, ItemField[]>;
};

export const DEFAULT_NOTES_CONFIG: NotesConfig = {
  statuses: [
    { id: "backlog", name: "Backlog", color: "#8b8680" },
    { id: "todo", name: "Todo", color: "#5b8def" },
    { id: "in-progress", name: "In progress", color: "#d4a929" },
    { id: "done", name: "Done", color: "#4caf7d", closed: true },
    { id: "canceled", name: "Canceled", color: "#c25b5b", closed: true },
  ],
  priorities: [
    { id: "urgent", name: "Urgent", color: "#e5534b" },
    { id: "high", name: "High", color: "#e08a3c" },
    { id: "medium", name: "Medium", color: "#d4a929" },
    { id: "low", name: "Low", color: "#5b8def" },
    { id: "none", name: "None" },
  ],
  fields: {
    note: ["tags", "folder", "project", "reminder", "linkedSession"],
    todo: ["tags", "folder", "project", "due", "reminder", "checklist"],
    ticket: [
      "tags",
      "folder",
      "status",
      "priority",
      "assignee",
      "project",
      "due",
      "reminder",
      "checklist",
      "linkedSession",
    ],
  },
};

const KEY = "ante-desktop.notesConfig";
export const NOTES_CONFIG_CHANGE_EVENT = "ante-desktop:notes-config-change";
const KINDS: ItemKind[] = ["note", "todo", "ticket"];
const MAX_DEFS = 24;

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** A unique id for a new status or priority named `name`. */
export function uniqueDefId(name: string, taken: readonly string[]): string {
  const base = slug(name) || "item";
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}

function isColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/** Repairs anything read from storage or a caller; never throws. */
export function sanitizeNotesConfig(raw: unknown): NotesConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const defaults = DEFAULT_NOTES_CONFIG;
  const seen = new Set<string>();
  const statuses: StatusDef[] = [];
  if (Array.isArray(input.statuses)) {
    for (const entry of input.statuses.slice(0, MAX_DEFS)) {
      const row = entry as Partial<StatusDef> | null;
      const name = typeof row?.name === "string" ? row.name.trim().slice(0, 40) : "";
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      if (!name || !id || seen.has(id) || id.length > 64) continue;
      seen.add(id);
      statuses.push({
        id,
        name,
        color: isColor(row?.color) ? row.color : "#8b8680",
        ...(row?.closed ? { closed: true } : {}),
      });
    }
  }
  const prioritySeen = new Set<string>();
  const priorities: PriorityDef[] = [];
  if (Array.isArray(input.priorities)) {
    for (const entry of input.priorities.slice(0, MAX_DEFS)) {
      const row = entry as Partial<PriorityDef> | null;
      const name = typeof row?.name === "string" ? row.name.trim().slice(0, 40) : "";
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      if (!name || !id || prioritySeen.has(id) || id.length > 64) continue;
      prioritySeen.add(id);
      priorities.push({
        id,
        name,
        ...(isColor(row?.color) ? { color: row.color } : {}),
      });
    }
  }
  const fields = { ...defaults.fields };
  const rawFields = input.fields as Record<string, unknown> | undefined;
  for (const kind of KINDS) {
    const list = rawFields?.[kind];
    if (Array.isArray(list)) {
      fields[kind] = ITEM_FIELDS.filter((field) => list.includes(field));
    }
  }
  return {
    statuses: statuses.length ? statuses : defaults.statuses,
    priorities: priorities.length ? priorities : defaults.priorities,
    fields,
  };
}

let snapshotKey: string | null | undefined;
let snapshot: NotesConfig = DEFAULT_NOTES_CONFIG;

/** The saved config. The same object is returned until storage changes. */
export function loadNotesConfig(): NotesConfig {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null;
  }
  if (snapshotKey === undefined || raw !== snapshotKey) {
    snapshotKey = raw;
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      snapshot = readInPart(KEY, parsed, sanitizeNotesConfig(parsed));
    } catch {
      snapshot = DEFAULT_NOTES_CONFIG;
    }
  }
  return snapshot;
}

export function saveNotesConfig(config: NotesConfig) {
  try {
    storeItem(KEY, JSON.stringify(sanitizeNotesConfig(config)));
  } catch {
    // Storage can be unavailable; the change still applies this session.
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NOTES_CONFIG_CHANGE_EVENT));
}

export function resetNotesConfig() {
  try {
    dropItem(KEY);
  } catch {
    // ignore
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NOTES_CONFIG_CHANGE_EVENT));
}

export function subscribeNotesConfig(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) onChange();
  };
  window.addEventListener(NOTES_CONFIG_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(NOTES_CONFIG_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** The status a new ticket starts in: the first one that is not closed. */
export function defaultStatusId(config: NotesConfig): string | undefined {
  return (config.statuses.find((s) => !s.closed) ?? config.statuses[0])?.id;
}

/** Matches an id or a name, case-insensitively. */
export function findStatus(
  config: NotesConfig,
  value: string,
): StatusDef | undefined {
  const needle = value.trim().toLowerCase();
  return config.statuses.find(
    (s) => s.id.toLowerCase() === needle || s.name.toLowerCase() === needle,
  );
}

export function findPriority(
  config: NotesConfig,
  value: string,
): PriorityDef | undefined {
  const needle = value.trim().toLowerCase();
  return config.priorities.find(
    (p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle,
  );
}

export function fieldVisible(
  config: NotesConfig,
  kind: ItemKind,
  field: ItemField,
): boolean {
  return config.fields[kind].includes(field);
}
