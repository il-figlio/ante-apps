import { invoke } from "@tauri-apps/api/core";
import {
  NOTES_CHANGED_EVENT,
  type ChecklistEntry,
  type ItemKind,
  type Note,
} from "./notes";

/** An item as the UI uses it: every v2 field has a value. */
export type Item = Note & {
  kind: ItemKind;
  checklist: ChecklistEntry[];
  done: boolean;
  order: number;
};

export function asItem(note: Note): Item {
  return {
    ...note,
    kind: note.kind ?? "note",
    checklist: note.checklist ?? [],
    done: note.done ?? false,
    order: note.order ?? 0,
  };
}

export const ITEM_KIND_LABEL: Record<ItemKind, string> = {
  note: "Note",
  todo: "To-do",
  ticket: "Ticket",
};

/** The project an item belongs to: its own, else where it was saved from. */
export function itemProject(item: Note): string | undefined {
  return item.projectPath ?? item.sourceCwd;
}

export function checklistProgress(item: Note): {
  done: number;
  total: number;
} {
  const list = item.checklist ?? [];
  return { done: list.filter((entry) => entry.done).length, total: list.length };
}

// ---- Folders ----------------------------------------------------------------

export type ItemFolder = {
  id: string;
  name: string;
  parentId?: string;
  projectPath?: string;
  order: number;
};

/** Of a folder that exists, whatever is left out stays as it is. */
export type ItemFolderSave = {
  id: string;
  name?: string;
  /** A change of a folder that was there: refused when it was deleted meanwhile. */
  existing?: boolean;
  parentId?: string | null;
  projectPath?: string | null;
  order?: number;
};

export async function loadItemFolders(): Promise<ItemFolder[]> {
  try {
    return await invoke<ItemFolder[]>("item_folders_list");
  } catch {
    return [];
  }
}

export async function saveItemFolder(folder: ItemFolderSave): Promise<ItemFolder> {
  const saved = await invoke<ItemFolder>("item_folders_save", { folder });
  notifyItemsChanged();
  return saved;
}

/** Items and sub-folders move to the deleted folder's parent. */
export async function deleteItemFolder(id: string): Promise<void> {
  await invoke("item_folders_delete", { id });
  notifyItemsChanged();
}

export function notifyItemsChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
}

export type FolderNode = ItemFolder & { depth: number; path: string };

/** Depth-first rows for a tree view; cycles and orphans surface at the root. */
export function folderRows(
  folders: readonly ItemFolder[],
  isExpanded: (id: string) => boolean = () => true,
): FolderNode[] {
  const ids = new Set(folders.map((folder) => folder.id));
  const children = new Map<string | undefined, ItemFolder[]>();
  for (const folder of folders) {
    const parent =
      folder.parentId && ids.has(folder.parentId) ? folder.parentId : undefined;
    const list = children.get(parent) ?? [];
    list.push(folder);
    children.set(parent, list);
  }
  const rows: FolderNode[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | undefined, depth: number, base: string) => {
    const list = [...(children.get(parent) ?? [])].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    );
    for (const folder of list) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      const path = base ? `${base}/${folder.name}` : folder.name;
      rows.push({ ...folder, depth, path });
      if (isExpanded(folder.id)) walk(folder.id, depth + 1, path);
      else markSubtree(folder.id);
    }
  };
  const markSubtree = (id: string) => {
    for (const child of children.get(id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      markSubtree(child.id);
    }
  };
  walk(undefined, 0, "");
  return rows;
}

/** The folder and everything under it. */
export function folderSubtreeIds(
  folders: readonly ItemFolder[],
  id: string,
): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parentId && out.has(folder.parentId) && !out.has(folder.id)) {
        out.add(folder.id);
        grew = true;
      }
    }
  }
  return out;
}

export function folderPath(
  folders: readonly ItemFolder[],
  id: string | undefined,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let cursor = id;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const folder = folders.find((entry) => entry.id === cursor);
    if (!folder) break;
    parts.unshift(folder.name);
    cursor = folder.parentId;
  }
  return parts.join("/");
}

/** Resolves an id, a name or a "Parent/Child" path. */
export function findFolder(
  folders: readonly ItemFolder[],
  value: string,
): ItemFolder | undefined {
  const needle = value.trim();
  const byId = folders.find((folder) => folder.id === needle);
  if (byId) return byId;
  const lower = needle.toLowerCase();
  const byPath = folders.filter(
    (folder) => folderPath(folders, folder.id).toLowerCase() === lower,
  );
  if (byPath.length === 1) return byPath[0];
  const byName = folders.filter((folder) => folder.name.toLowerCase() === lower);
  return byName.length === 1 ? byName[0] : undefined;
}

// ---- Filtering and ordering ---------------------------------------------------

export type ItemFilter = {
  kind?: ItemKind;
  /** undefined: all folders; null: items outside any folder. */
  folderIds?: ReadonlySet<string> | null;
  query?: string;
};

export function filterItems(items: readonly Item[], filter: ItemFilter): Item[] {
  const needle = filter.query?.trim().toLowerCase() ?? "";
  return items.filter((item) => {
    if (filter.kind && item.kind !== filter.kind) return false;
    if (filter.folderIds === null && item.folderId) return false;
    if (filter.folderIds && !(item.folderId && filter.folderIds.has(item.folderId)))
      return false;
    if (!needle) return true;
    return (
      item.title.toLowerCase().includes(needle) ||
      item.body.toLowerCase().includes(needle) ||
      item.slug.toLowerCase().includes(needle) ||
      item.tags.some((tag) => tag.includes(needle.replace(/^#/, "")))
    );
  });
}

/** Position for an item dropped before `beforeId` in an ordered column. */
export function orderBetween(
  column: readonly Item[],
  beforeId: string | null,
  movingId: string,
): number {
  const rest = column.filter((item) => item.id !== movingId);
  const index = beforeId ? rest.findIndex((item) => item.id === beforeId) : -1;
  if (index < 0) return (rest[rest.length - 1]?.order ?? 0) + 1;
  const next = rest[index]!.order;
  const prev = index > 0 ? rest[index - 1]!.order : next - 2;
  return (prev + next) / 2;
}

export function sortColumn(items: readonly Item[]): Item[] {
  return [...items].sort(
    (a, b) => a.order - b.order || b.updatedAt - a.updatedAt,
  );
}

// ---- Reminders ----------------------------------------------------------------

export type SnoozeChoice = "10m" | "1h" | "tomorrow";

export const SNOOZE_LABEL: Record<SnoozeChoice, string> = {
  "10m": "10 min",
  "1h": "1 hour",
  tomorrow: "Tomorrow 9:00",
};

export function snoozeUntil(choice: SnoozeChoice, now = new Date()): number {
  if (choice === "10m") return now.getTime() + 10 * 60_000;
  if (choice === "1h") return now.getTime() + 60 * 60_000;
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next.getTime();
}

/** A reminder that already fired and is waiting for the user. */
export function reminderFired(item: Note, now = Date.now()): boolean {
  return (
    item.remindAt !== undefined &&
    item.remindedAt !== undefined &&
    item.remindAt <= now &&
    !item.done
  );
}

/** Value for <input type="datetime-local"> in local time. */
export function toLocalInput(ms: number | undefined): string {
  if (ms === undefined) return "";
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromLocalInput(value: string): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}
