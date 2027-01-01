// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import type { ItemFolder, ItemFolderSave, Note, NoteUpsert } from "../../notes";
import { DEFAULT_NOTES_CONFIG } from "../../notes/notesConfig";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: () => true,
}));

/** An in-memory stand-in for the notes and folders commands. */
function store() {
  const notes = new Map<string, Note>();
  const folders = new Map<string, ItemFolder>();
  let clock = 1_000;
  const apply = (input: NoteUpsert): Note => {
    const before = notes.get(input.id);
    const next: Record<string, unknown> = {
      slug: input.id,
      slugPending: false,
      createdAt: before?.createdAt ?? Date.now(),
      updatedAt: (clock += 1),
      ...before,
    };
    for (const [key, value] of Object.entries(input)) {
      if (value === null) delete next[key];
      else if (value !== undefined) next[key] = value;
    }
    const saved = next as unknown as Note;
    notes.set(saved.id, saved);
    return saved;
  };
  return { notes, folders, apply };
}

function fixture(ante?: { projects: string[] }) {
  const data = store();
  const source = newSession("codex", "/tmp/project", "codex:test");
  source.id = "lead";
  const confirm = vi.fn(async (_ask: { detail?: string }) => "allowed");
  const host = {
    turnOrigin: () => "desktop",
    notes: vi.fn(async () => [...data.notes.values()]),
    note: vi.fn(async (id: string) => data.notes.get(id) ?? null),
    createNote: vi.fn(async (input: NoteUpsert) => data.apply(input)),
    changeNote: vi.fn(async (id: string, change: object) => data.apply({ ...change, id } as NoteUpsert)),
    isAnte: () => !!ante,
    anteOf: ante ? () => ({ id: "ante", projects: ante.projects }) : undefined,
    itemTools: {
      folders: vi.fn(async () => [...data.folders.values()]),
      saveFolder: vi.fn(async (f: ItemFolderSave) => {
        // As the store does: what is left out stays.
        const saved: ItemFolder = { order: 1, ...data.folders.get(f.id), id: f.id, name: f.name ?? data.folders.get(f.id)!.name };
        if (f.parentId !== undefined) saved.parentId = f.parentId ?? undefined;
        if (f.projectPath !== undefined) saved.projectPath = f.projectPath ?? undefined;
        data.folders.set(f.id, saved);
        return saved;
      }),
      deleteItem: vi.fn(async (id: string) => void data.notes.delete(id)),
      config: () => DEFAULT_NOTES_CONFIG,
      agentIds: () => ["ante"],
    },
  } as unknown as AgentAppHost;
  Object.assign(host, { confirm });
  return { source, host, data, confirm };
}

const call = (
  f: ReturnType<typeof fixture>,
  action: string,
  input: Record<string, unknown>,
  requestId = "r1",
) => handleAgentApp(f.source, requestId, action, input, f.host) as Promise<any>;

describe("items.* app actions", () => {
  beforeEach(() => localStorage.clear());

  it("reports the schema with Linear-like defaults", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    const schema = await call(f, "items.schema", {});
    expect(schema.statuses.map((s: any) => s.name)).toEqual([
      "Backlog",
      "Todo",
      "In progress",
      "Done",
      "Canceled",
    ]);
    expect(schema.priorities.map((p: any) => p.name)).toEqual([
      "Urgent",
      "High",
      "Medium",
      "Low",
      "None",
    ]);
    expect(schema.defaultStatus).toBe("backlog");
    expect(schema.assignees).toEqual(["me", "ante"]);
    expect(schema.fields.ticket.map((x: any) => x.field)).toContain("status");
  });

  it("creates a ticket with names resolved, a default status and idempotent retries", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    const folder = await call(f, "itemFolders.create", { name: "Work" }, "f1");
    const input = {
      kind: "ticket",
      title: "Fix the inbox",
      folder: "work",
      priority: "high",
      assignee: "me",
      remindAt: "2026-11-12T09:00:00-05:00",
      checklist: ["Reproduce", { text: "Fix", done: true }],
      project: "/tmp/project",
    };
    const made = await call(f, "items.create", input, "t1");
    expect(made).toMatchObject({
      id: "app-lead-t1",
      kind: "ticket",
      title: "Fix the inbox",
      folderId: folder.id,
      folder: "Work",
      status: "backlog",
      statusName: "Backlog",
      priority: "high",
      assignee: "me",
      projectPath: "/tmp/project",
      remindAt: Date.parse("2026-11-12T09:00:00-05:00"),
    });
    expect(made.checklist.map((c: any) => [c.text, c.done])).toEqual([
      ["Reproduce", false],
      ["Fix", true],
    ]);
    expect(await call(f, "items.create", input, "t1")).toEqual(made);
    expect(f.host.createNote).toHaveBeenCalledTimes(1);
    await expect(
      call(f, "items.create", { ...input, title: "Other" }, "t1"),
    ).rejects.toThrow("Request ID was already used");
  });

  it("validates kinds, names, assignees and times", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    const base = { kind: "ticket", title: "T" };
    await expect(call(f, "items.create", { ...base, kind: "epic" })).rejects.toThrow("kind must be");
    await expect(call(f, "items.create", { ...base, status: "Nope" })).rejects.toThrow("Unknown status");
    await expect(call(f, "items.create", { ...base, priority: "Nope" })).rejects.toThrow("Unknown priority");
    await expect(call(f, "items.create", { ...base, assignee: "bob" })).rejects.toThrow("assignee must be");
    await expect(call(f, "items.create", { ...base, remindAt: "soon" })).rejects.toThrow("remindAt must be");
    await expect(call(f, "items.create", { ...base, folder: "Missing" })).rejects.toThrow("Folder not found");
    await expect(call(f, "items.create", { ...base, bogus: 1 })).rejects.toThrow("Unknown items.create fields: bogus");
    await expect(call(f, "items.create", { kind: "note" })).rejects.toThrow("title must be");
    await expect(call(f, "items.create", { ...base, project: "/elsewhere" })).rejects.toThrow("Not one of your projects");
    expect(f.host.createNote).not.toHaveBeenCalled();
  });

  it("lists with filters, gets, updates, clears fields and moves", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    await call(f, "items.create", { kind: "ticket", title: "A", status: "todo" }, "a");
    await call(f, "items.create", { kind: "todo", title: "B", body: "buy milk" }, "b");
    await call(f, "items.create", { kind: "note", title: "C" }, "c");
    expect((await call(f, "items.list", {})).total).toBe(3);
    const tickets = await call(f, "items.list", { kind: "ticket", status: "Todo" });
    expect(tickets.items.map((i: any) => i.title)).toEqual(["A"]);
    expect((await call(f, "items.list", { query: "MILK" })).items[0].title).toBe("B");
    expect((await call(f, "items.list", { limit: 1 })).items).toHaveLength(1);
    await expect(call(f, "items.list", { limit: 0 })).rejects.toThrow("limit");

    const updated = await call(f, "items.update", {
      id: "app-lead-a",
      status: "In progress",
      priority: "urgent",
      dueAt: 5000,
    });
    expect(updated).toMatchObject({ status: "in-progress", priority: "urgent", dueAt: 5000, title: "A" });
    const cleared = await call(f, "items.update", { id: "app-lead-a", priority: null, dueAt: null });
    expect(cleared.priority).toBeUndefined();
    expect(cleared.dueAt).toBeUndefined();
    await expect(call(f, "items.update", { id: "app-lead-a" })).rejects.toThrow("at least one field");

    const moved = await call(f, "items.move", { id: "app-lead-a", status: "done" });
    expect(moved.status).toBe("done");
    await call(f, "itemFolders.create", { name: "Later" }, "fl");
    const filed = await call(f, "items.move", { id: "app-lead-a", folder: "Later" });
    expect(filed.folder).toBe("Later");
    const root = await call(f, "items.move", { id: "app-lead-a", folder: null });
    expect(root.folderId).toBeUndefined();
    await expect(call(f, "items.move", { id: "app-lead-a" })).rejects.toThrow("exactly one");
    await expect(call(f, "items.move", { id: "app-lead-a", status: "done", folder: "x" })).rejects.toThrow("exactly one");
    expect((await call(f, "items.get", { id: "app-lead-b" })).body).toBe("buy milk");
    await expect(call(f, "items.get", { id: "missing" })).rejects.toThrow("not found");
  });

  it("renames and nests item folders", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    const parent = await call(f, "itemFolders.create", { name: "Work" }, "p");
    const child = await call(f, "itemFolders.create", { name: "Inbox", parent: "Work" }, "c");
    expect(child.parentId).toBe(parent.id);
    await call(f, "itemFolders.rename", { id: child.id, name: "Triage" });
    const listed = await call(f, "itemFolders.list", {});
    expect(listed.folders.map((x: any) => x.path)).toEqual(["Work", "Work/Triage"]);
    expect(await call(f, "itemFolders.create", { name: "Work" }, "p")).toEqual(parent);
    await expect(call(f, "itemFolders.rename", { id: "nope", name: "x" })).rejects.toThrow("not found");
  });

  it("asks before deleting, except an item this agent just created", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    await call(f, "items.create", { kind: "note", title: "Mine" }, "m");
    await call(f, "items.delete", { id: "app-lead-m" });
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.data.notes.has("app-lead-m")).toBe(false);

    f.data.apply({ id: "old", title: "Old", body: "", tags: [] });
    await call(f, "items.delete", { id: "old" });
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.data.notes.has("old")).toBe(false);
    // The store compares it with the version that the user was shown.
    expect(f.host.itemTools!.deleteItem).toHaveBeenLastCalledWith("old", expect.any(Number));

    f.data.apply({ id: "keep", title: "Keep", body: "", tags: [] });
    f.confirm.mockResolvedValueOnce("denied");
    await expect(call(f, "items.delete", { id: "keep" })).rejects.toThrow("declined");
    expect(f.data.notes.has("keep")).toBe(true);
  });

  it("scopes plain sessions to their own project and project-less items", async () => {
    const f = fixture();
    const made = await call(f, "items.create", { kind: "todo", title: "Here" }, "h");
    expect(made.projectPath).toBe("/tmp/project");
    f.data.apply({ id: "far", title: "Far", body: "", tags: [], projectPath: "/other/repo" });
    f.data.apply({ id: "free", title: "Free", body: "", tags: [] });
    const listed = await call(f, "items.list", {});
    expect(listed.items.map((i: any) => i.title).sort()).toEqual(["Free", "Here"]);
    await expect(call(f, "items.get", { id: "far" })).rejects.toThrow("not found");
    await expect(call(f, "items.update", { id: "far", title: "x" })).rejects.toThrow("not found");
    await expect(call(f, "items.delete", { id: "far" })).rejects.toThrow("not found");
    await expect(call(f, "items.create", { kind: "note", title: "x", project: "/other/repo" })).rejects.toThrow("Not this session's project");
  });

  it("keeps notes.list to plain notes", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    await call(f, "items.create", { kind: "note", title: "Plain" }, "n");
    await call(f, "items.create", { kind: "ticket", title: "Ticket" }, "t");
    const listed = await call(f, "notes.list", {});
    expect(listed.notes.map((n: any) => n.title)).toEqual(["Plain"]);
  });

  it("asks before deleting an item the user edited after the agent made it", async () => {
    const f = fixture({ projects: ["/tmp/project"] });
    await call(f, "items.create", { kind: "note", title: "Mine" }, "e");
    const made = f.data.notes.get("app-lead-e")!;
    made.updatedAt = made.createdAt + 60_000;
    await call(f, "items.delete", { id: "app-lead-e" });
    expect(f.confirm).toHaveBeenCalledTimes(1);
  });

  it("does not file into, list or nest under another project's folders", async () => {
    const f = fixture();
    f.data.folders.set("fa", { id: "fa", name: "Inbox", order: 1, projectPath: "/other/repo" });
    f.data.folders.set("fb", { id: "fb", name: "Mine", order: 2, projectPath: "/tmp/project" });
    f.data.folders.set("fc", { id: "fc", name: "Shared", order: 3 });
    const listed = await call(f, "itemFolders.list", {});
    expect(listed.folders.map((x: any) => x.name).sort()).toEqual(["Mine", "Shared"]);
    await expect(call(f, "items.create", { kind: "todo", title: "x", folder: "Inbox" }, "f1")).rejects.toThrow(/Folder not found.*Mine/);
    await expect(call(f, "items.create", { kind: "todo", title: "x", folder: "Inbox" }, "f1")).rejects.not.toThrow(/Inbox/);
    await expect(call(f, "itemFolders.create", { name: "Sub", parent: "Inbox" }, "f2")).rejects.toThrow("Folder not found");
    const ok = await call(f, "items.create", { kind: "todo", title: "y", folder: "Mine" }, "f3");
    expect(ok.folderId).toBe("fb");
  });

  it("clears an item's project with project: null", async () => {
    const f = fixture();
    const made = await call(f, "items.create", { kind: "todo", title: "T" }, "c");
    await call(f, "items.update", { id: made.id, project: null });
    expect(f.host.changeNote).toHaveBeenLastCalledWith(made.id, expect.objectContaining({ projectPath: null }), {});
  });

  it("gives the workspace agent every project the app passes it", async () => {
    const f = fixture({ projects: ["/tmp/project", "/other/repo"] });
    f.data.apply({ id: "far", title: "Far", body: "", tags: [], projectPath: "/other/repo" });
    const listed = await call(f, "items.list", {});
    expect(listed.items.map((i: any) => i.title)).toContain("Far");
    const made = await call(f, "items.create", { kind: "todo", title: "There", project: "repo" }, "w");
    expect(made.projectPath).toBe("/other/repo");
  });

  it("applies the project scope to notes.*", async () => {
    const f = fixture();
    f.data.apply({ id: "far", title: "Far", body: "secret", tags: [], projectPath: "/other/repo" });
    f.data.apply({ id: "farnote", title: "FarNote", body: "x", tags: [], sourceCwd: "/other/repo" });
    f.data.apply({ id: "free", title: "Free", body: "ok", tags: [] });
    const listed = await call(f, "notes.list", {});
    expect(listed.notes.map((n: any) => n.title)).toEqual(["Free"]);
    await expect(call(f, "notes.read", { id: "far" })).rejects.toThrow("not found");
    await expect(call(f, "notes.read", { id: "farnote" })).rejects.toThrow("not found");
    await expect(call(f, "notes.write", { id: "far", body: "overwritten" })).rejects.toThrow("not found");
    expect(f.data.notes.get("far")!.body).toBe("secret");
    expect((await call(f, "notes.read", { id: "free" })).title).toBe("Free");
  });

  it("fails clearly when the app provides no item tools", async () => {
    const f = fixture();
    delete (f.host as { itemTools?: unknown }).itemTools;
    await expect(call(f, "items.schema", {})).rejects.toThrow("unavailable");
  });
});
