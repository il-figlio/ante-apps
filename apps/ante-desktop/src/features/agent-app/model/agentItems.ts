import { noteBaseOf, noteShown, noteWriteError } from "./noteReads";
import {
  defaultStatusId,
  findFolder,
  findPriority,
  findStatus,
  folderPath,
  itemProject,
  normalizeNoteTags,
  noteTitle,
  type ChecklistEntry,
  type ItemFolder,
  type ItemFolderSave,
  type ItemKind,
  type ItemPatch,
  type Note,
  type NoteUpsert, type NoteBase, type NoteChange,
  type NotesConfig,
} from "../../notes";
import { ITEM_FIELD_LABEL } from "../../notes/notesConfig";
import { pathKey } from "../../../shared/lib/paths";

/** What the host supplies beyond the note commands the items actions reuse. */
export type AgentItemTools = {
  folders(): Promise<ItemFolder[]>;
  saveFolder(folder: ItemFolderSave): Promise<ItemFolder>;
  /** Only while it is the version of `updatedAt`. */
  deleteItem(id: string, updatedAt: number): Promise<void>;
  config(): NotesConfig;
  /** Ante agent ids an item can be assigned to (besides "me"). */
  agentIds(): string[];
  now?(): number;
};

export type ItemsHost = {
  notes(): Promise<Note[]>;
  note(id: string): Promise<Note | null>;
  createNote(note: NoteUpsert): Promise<Note>;
  changeNote(id: string, change: NoteChange, base: NoteBase): Promise<Note>;
  itemTools?: AgentItemTools;
};

/** Project scoping resolved by the caller, like the other app actions. */
export type ItemsScope = {
  sourceId: string;
  sourceCwd: string;
  /** Resolves a named project the caller may use; throws otherwise. */
  resolveProject(named: string): string;
  canAccess(path: string): boolean;
  /** Shows the user the whole call, and throws unless it is allowed. */
  confirm(summary: string): Promise<void>;
  /** Project new items belong to when none is named (a plain session's own). */
  defaultProject?: string;
};

const KINDS: ItemKind[] = ["note", "todo", "ticket"];
const CREATE_FIELDS = [
  "kind", "title", "body", "folder", "tags", "status", "priority", "assignee",
  "project", "remindAt", "dueAt", "checklist", "done", "linkedSessionId",
] as const;
export const ITEM_ACTION_FIELDS = new Map<string, readonly string[]>([
  ["items.list", ["kind", "folder", "status", "project", "query", "limit", "offset", "assignee"]],
  ["items.get", ["id"]],
  ["items.create", CREATE_FIELDS],
  ["items.update", ["id", ...CREATE_FIELDS.filter((f) => f !== "kind"), "kind"]],
  ["items.move", ["id", "folder", "status"]],
  ["items.delete", ["id"]],
  ["items.schema", []],
  ["itemFolders.list", ["project"]],
  ["itemFolders.create", ["name", "parent", "project"]],
  ["itemFolders.rename", ["id", "name"]],
]);

const own = (input: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(input, key);

function str(value: unknown, name: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} must be a non-empty string under ${max} characters`);
  return value.trim();
}

/** A string, or null to clear. */
function strOrNull(value: unknown, name: string, max = 512): string | null {
  return value === null ? null : str(value, name, max);
}

function body(value: unknown): string {
  if (typeof value !== "string" || value.length > 240_000)
    throw new Error("body must be a string under 240000 characters");
  return value.replace(/\r\n?/g, "\n");
}

function tags(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    value.some((tag) => typeof tag !== "string" || tag.length > 48)
  )
    throw new Error(
      "tags must be an array of at most 20 strings under 48 characters each",
    );
  return normalizeNoteTags(value as string[]);
}

/** Epoch milliseconds, or an ISO 8601 string (give it an offset), or null. */
function when(value: unknown, name: string): number | null {
  if (value === null) return null;
  const ms =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error(
      `${name} must be epoch milliseconds or an ISO 8601 date-time such as 2026-11-12T09:00:00-05:00`,
    );
  return Math.round(ms);
}

function checklist(value: unknown, previous: ChecklistEntry[] = []): ChecklistEntry[] {
  if (!Array.isArray(value) || value.length > 200)
    throw new Error("checklist must be an array of at most 200 entries");
  return value.map((entry, index) => {
    if (typeof entry === "string")
      return { id: `c${index + 1}-${Date.now().toString(36)}`, text: str(entry, "checklist text", 1000), done: false };
    if (!entry || typeof entry !== "object")
      throw new Error("checklist entries are strings or {text, done?, id?}");
    const row = entry as Record<string, unknown>;
    const text = str(row.text, "checklist text", 1000);
    if (row.done !== undefined && typeof row.done !== "boolean")
      throw new Error("checklist done must be a boolean");
    const id =
      typeof row.id === "string" && row.id
        ? row.id
        : (previous.find((p) => p.text === text)?.id ??
          `c${index + 1}-${Date.now().toString(36)}`);
    return { id, text, done: row.done === true };
  });
}

function kindOf(value: unknown): ItemKind {
  if (!KINDS.includes(value as ItemKind))
    throw new Error("kind must be note, todo or ticket");
  return value as ItemKind;
}

function projectPatch(scope: ItemsScope, value: unknown): string | null {
  if (value === null) return null;
  return scope.resolveProject(str(value, "project", 4096));
}

function visible(scope: ItemsScope, item: Note): boolean {
  const project = itemProject(item);
  return !project || scope.canAccess(project);
}

function summarize(item: Note, folders: ItemFolder[], config: NotesConfig) {
  const list = item.checklist ?? [];
  return {
    id: item.id,
    kind: item.kind ?? "note",
    title: item.title,
    preview: item.body.trim().replace(/\s+/g, " ").slice(0, 200),
    tags: item.tags,
    folder: item.folderId ? folderPath(folders, item.folderId) || item.folderId : null,
    folderId: item.folderId ?? null,
    status: item.status ?? null,
    statusName: config.statuses.find((s) => s.id === item.status)?.name ?? null,
    priority: item.priority ?? null,
    priorityName: config.priorities.find((p) => p.id === item.priority)?.name ?? null,
    assignee: item.assignee ?? null,
    projectPath: itemProject(item) ?? null,
    dueAt: item.dueAt ?? null,
    remindAt: item.remindAt ?? null,
    done: item.done ?? false,
    checklist: { done: list.filter((e) => e.done).length, total: list.length },
    updatedAt: item.updatedAt,
  };
}

function full(item: Note, folders: ItemFolder[], config: NotesConfig) {
  return {
    ...item,
    kind: item.kind ?? "note",
    checklist: item.checklist ?? [],
    done: item.done ?? false,
    folder: item.folderId ? folderPath(folders, item.folderId) || null : null,
    statusName: config.statuses.find((s) => s.id === item.status)?.name ?? null,
    priorityName: config.priorities.find((p) => p.id === item.priority)?.name ?? null,
  };
}

function tools(host: ItemsHost): AgentItemTools {
  if (!host.itemTools) throw new Error("Items are unavailable in this app");
  return host.itemTools;
}

function resolveFolder(folders: ItemFolder[], value: unknown): string | null {
  if (value === null || value === "root") return null;
  const name = str(value, "folder", 400);
  const found = findFolder(folders, name);
  if (!found)
    throw new Error(
      `Folder not found. Run itemFolders.list. Known: ${folders.map((f) => folderPath(folders, f.id)).join(", ") || "none"}`,
    );
  return found.id;
}

function resolveStatus(config: NotesConfig, value: unknown): string | null {
  if (value === null) return null;
  const found = findStatus(config, str(value, "status", 64));
  if (!found)
    throw new Error(`Unknown status. Use one of: ${config.statuses.map((s) => s.name).join(", ")}`);
  return found.id;
}

function resolvePriority(config: NotesConfig, value: unknown): string | null {
  if (value === null) return null;
  const found = findPriority(config, str(value, "priority", 64));
  if (!found)
    throw new Error(`Unknown priority. Use one of: ${config.priorities.map((p) => p.name).join(", ")}`);
  return found.id;
}

function resolveAssignee(t: AgentItemTools, value: unknown): string | null {
  if (value === null) return null;
  const id = str(value, "assignee", 128);
  if (id === "me") return id;
  if (!t.agentIds().includes(id))
    throw new Error(`assignee must be "me" or an Ante agent id: ${t.agentIds().join(", ") || "none"}`);
  return id;
}

/** Fields shared by create and update, validated into a patch. */
function patchFrom(
  input: Record<string, unknown>,
  scope: ItemsScope,
  t: AgentItemTools,
  folders: ItemFolder[],
  previous?: Note,
): ItemPatch {
  const config = t.config();
  const patch: ItemPatch = {};
  if (own(input, "kind")) patch.kind = kindOf(input.kind);
  if (own(input, "folder")) patch.folderId = resolveFolder(folders, input.folder);
  if (own(input, "status")) patch.status = resolveStatus(config, input.status);
  if (own(input, "priority")) patch.priority = resolvePriority(config, input.priority);
  if (own(input, "assignee")) patch.assignee = resolveAssignee(t, input.assignee);
  if (own(input, "project")) patch.projectPath = projectPatch(scope, input.project);
  if (own(input, "remindAt")) patch.remindAt = when(input.remindAt, "remindAt");
  if (own(input, "dueAt")) patch.dueAt = when(input.dueAt, "dueAt");
  if (own(input, "checklist"))
    patch.checklist = checklist(input.checklist, previous?.checklist);
  if (own(input, "done")) {
    if (typeof input.done !== "boolean") throw new Error("done must be a boolean");
    patch.done = input.done;
  }
  if (own(input, "linkedSessionId"))
    patch.linkedSessionId = strOrNull(input.linkedSessionId, "linkedSessionId", 128);
  return patch;
}

export async function handleItemsAction(
  action: string,
  requestId: string,
  input: Record<string, unknown>,
  host: ItemsHost,
  scope: ItemsScope,
): Promise<unknown> {
  const t = tools(host);
  const config = t.config();
  /** Folders of projects the caller cannot use do not exist for it. */
  const scopedFolders = async () =>
    (await t.folders()).filter(
      (f) => !f.projectPath || scope.canAccess(f.projectPath),
    );
  const idOf = () => {
    const id = str(input.id, "id", 256);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid item ID");
    return id;
  };
  const load = async (id: string) => {
    const item = await host.note(id);
    if (!item || !visible(scope, item)) throw new Error("Item was not found");
    return item;
  };
  const write = async (current: Note, change: NoteChange) => {
    const base = noteBaseOf(scope.sourceId, current, change);
    try {
      const saved = await host.changeNote(current.id, change, base);
      // What it wrote it knows. The rest may have changed unseen.
      noteShown(scope.sourceId, saved, Object.keys(base) as (keyof NoteBase)[]);
      return saved;
    } catch (error) {
      throw noteWriteError(error);
    }
  };
  const validRequest = () => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      throw new Error("Invalid request ID");
  };

  switch (action) {
    case "items.schema":
      return {
        kinds: KINDS,
        statuses: config.statuses.map((s, order) => ({ id: s.id, name: s.name, color: s.color, order, closed: !!s.closed })),
        priorities: config.priorities.map((p, order) => ({ id: p.id, name: p.name, color: p.color ?? null, order })),
        defaultStatus: defaultStatusId(config) ?? null,
        fields: Object.fromEntries(
          KINDS.map((kind) => [kind, config.fields[kind].map((f) => ({ field: f, label: ITEM_FIELD_LABEL[f] }))]),
        ),
        assignees: ["me", ...t.agentIds()],
      };
    case "itemFolders.list": {
      const named = input.project === undefined ? undefined : scope.resolveProject(str(input.project, "project", 4096));
      const folders = (await scopedFolders()).filter(
        (f) => (!named || !f.projectPath || pathKey(f.projectPath) === pathKey(named)),
      );
      return {
        folders: folders.map((f) => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId ?? null,
          projectPath: f.projectPath ?? null,
          path: folderPath(folders, f.id),
        })),
      };
    }
    case "itemFolders.create": {
      validRequest();
      const folders = await scopedFolders();
      const id = `appf-${scope.sourceId}-${requestId}`;
      const existing = folders.find((f) => f.id === id);
      const name = str(input.name, "name", 100);
      if (existing) {
        if (existing.name !== name) throw new Error("Request ID was already used for another folder");
        return existing;
      }
      const parentId = input.parent === undefined ? null : resolveFolder(folders, input.parent);
      const project = input.project === undefined ? scope.defaultProject ?? null : projectPatch(scope, input.project);
      return t.saveFolder({ id, name, parentId, projectPath: project });
    }
    case "itemFolders.rename": {
      const id = str(input.id, "id", 256);
      const folders = await scopedFolders();
      const found = folders.find((f) => f.id === id);
      if (!found || (found.projectPath && !scope.canAccess(found.projectPath)))
        throw new Error("Folder was not found");
      return t.saveFolder({
        id,
        name: str(input.name, "name", 100),
        existing: true,
      });
    }
    case "items.list": {
      const limit = input.limit ?? 30;
      const offset = input.offset ?? 0;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100)
        throw new Error("limit must be an integer from 1 to 100");
      if (!Number.isInteger(offset) || (offset as number) < 0)
        throw new Error("offset must be a non-negative integer");
      const folders = await scopedFolders();
      const kind = input.kind === undefined ? undefined : kindOf(input.kind);
      const status = input.status === undefined ? undefined : resolveStatus(config, input.status);
      const folderId = input.folder === undefined ? undefined : resolveFolder(folders, input.folder);
      const project = input.project === undefined ? undefined : scope.resolveProject(str(input.project, "project", 4096));
      const assignee = input.assignee === undefined ? undefined : str(input.assignee, "assignee", 128);
      const query = input.query === undefined ? "" : str(input.query, "query", 200).toLowerCase();
      // Without a project, a plain session sees its own project's items plus
      // project-less ones; an Ante agent sees all of its projects'.
      const rows = (await host.notes()).filter((item) => {
        if (!visible(scope, item)) return false;
        if (kind && (item.kind ?? "note") !== kind) return false;
        if (status !== undefined && item.status !== status) return false;
        if (folderId !== undefined && (item.folderId ?? null) !== folderId) return false;
        if (project) {
          const p = itemProject(item);
          if (!p || pathKey(p) !== pathKey(project)) return false;
        }
        if (assignee && item.assignee !== assignee) return false;
        if (query && !`${item.title}\n${item.body}\n${item.tags.join(" ")}`.toLowerCase().includes(query)) return false;
        return true;
      });
      for (const item of rows.slice(offset as number, (offset as number) + (limit as number))) noteShown(scope.sourceId, item, ["title", "tags"]);
      return {
        total: rows.length,
        offset,
        items: rows
          .slice(offset as number, (offset as number) + (limit as number))
          .map((item) => summarize(item, folders, config)),
      };
    }
    case "items.get": {
      const item = await load(idOf());
      noteShown(scope.sourceId, item);
      return full(item, await scopedFolders(), config);
    }
    case "items.create": {
      validRequest();
      const kind = kindOf(input.kind);
      const title = str(input.title, "title", 200);
      const text = input.body === undefined ? "" : body(input.body);
      const folders = await scopedFolders();
      const createdId = `app-${scope.sourceId}-${requestId}`;
      const existing = await host.note(createdId);
      const patch = patchFrom(input, scope, t, folders);
      const noteTags = input.tags === undefined ? [] : tags(input.tags);
      if (existing) {
        if (existing.title !== title || (existing.kind ?? "note") !== kind || existing.body !== text)
          throw new Error("Request ID was already used for another item");
        noteShown(scope.sourceId, existing);
        return full(existing, folders, config);
      }
      const project = patch.projectPath === undefined ? scope.defaultProject : patch.projectPath ?? undefined;
      const saved = await host.createNote({
        id: createdId,
        title: title || noteTitle(text),
        body: text,
        tags: noteTags,
        sourceSessionId: scope.sourceId,
        ...(project ? { sourceCwd: project } : {}),
        ...patch,
        kind,
        ...(project ? { projectPath: project } : {}),
        ...(kind === "ticket" && patch.status === undefined && defaultStatusId(config)
          ? { status: defaultStatusId(config)! }
          : {}),
      });
      noteShown(scope.sourceId, saved);
      return full(saved, folders, config);
    }
    case "items.update": {
      const current = await load(idOf());
      const folders = await scopedFolders();
      const patch = patchFrom(input, scope, t, folders, current);
      const change: NoteChange = {
        ...(own(input, "title") ? { title: str(input.title, "title", 200) } : {}),
        ...(own(input, "body") ? { body: body(input.body) } : {}),
        ...(own(input, "tags") ? { tags: tags(input.tags) } : {}),
        ...patch,
      };
      if (Object.keys(change).length === 0) throw new Error("Supply at least one field to update");
      const saved = await write(current, change);
      return full(saved, folders, config);
    }
    case "items.move": {
      const hasFolder = own(input, "folder");
      const hasStatus = own(input, "status");
      if (hasFolder === hasStatus) throw new Error('Supply exactly one of "folder" or "status"');
      const current = await load(idOf());
      const folders = await scopedFolders();
      const patch: ItemPatch = hasFolder
        ? { folderId: resolveFolder(folders, input.folder) }
        : { status: resolveStatus(config, input.status) };
      const saved = await write(current, patch);
      return full(saved, folders, config);
    }
    case "items.delete": {
      const current = await load(idOf());
      // Skip asking only for an item this session just made and nobody has
      // changed since; anything edited after creation needs the user's say.
      const recent =
        current.id.startsWith(`app-${scope.sourceId}-`) &&
        (t.now?.() ?? Date.now()) - current.createdAt < 5 * 60_000 &&
        // The create itself stamps updatedAt a few ms after createdAt.
        current.updatedAt - current.createdAt <= 2_000;
      if (!recent) {
        await scope.confirm(`Delete the item “${current.title}”.`);
        const now = await load(current.id);
        if (now.updatedAt !== current.updatedAt || now.body !== current.body || now.title !== current.title)
          throw new Error("The item changed while the user was being asked. Look at it again and retry.");
      }
      await t.deleteItem(current.id, current.updatedAt);
      return { id: current.id, deleted: true };
    }
  }
  throw new Error(`Unknown app action: ${action}`);
}
