import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { saveCouncilNote } from "./councilNote";
import type { ParallelGroup } from "./parallelGroup";

type Stored = { id: string; title: string; body: string; updatedAt: number };
let notes: Stored[];
beforeEach(() => {
  notes = [];
  invoke.mockReset().mockImplementation(async (command: string, args: { id?: string; note?: Stored; folder?: object }) => {
    if (command === "item_folders_list") return [{ id: "f", name: "council", projectPath: "/w", order: 0 }];
    if (command === "notes_get") return notes.find((note) => note.id === args.id) ?? null;
    if (command === "notes_upsert") {
      const old = notes.find((note) => note.id === args.note!.id);
      const saved = { ...old, ...args.note!, updatedAt: (old?.updatedAt ?? 0) + 1 };
      notes = [...notes.filter((note) => note !== old), saved];
      return saved;
    }
    throw new Error(command);
  });
});
const group = (council: object) => ({ projectCwd: "/w", council }) as unknown as ParallelGroup;

it("a synthesis that is run again rewrites its own note, and never one that a person changed", async () => {
  const first = await saveCouncilNote(group({}), { title: "T", markdown: "one" });
  const second = await saveCouncilNote(group({ noteId: first.id, noteVersion: first.version }), { title: "T", markdown: "two" });
  expect(second.id).toBe(first.id);
  expect(notes).toMatchObject([{ body: "two" }]);
  notes = [{ ...notes[0], body: "two, and what I think", updatedAt: 9 }];
  const third = await saveCouncilNote(group({ noteId: second.id, noteVersion: second.version }), { title: "T", markdown: "three" });
  expect(third.id).not.toBe(first.id);
  expect(notes.map((note) => note.body)).toEqual(["two, and what I think", "three"]);
  // Deleted meanwhile: it does not come back under its old name.
  notes = [];
  expect((await saveCouncilNote(group({ noteId: third.id, noteVersion: third.version }), { title: "T", markdown: "four" })).id).not.toBe(third.id);
});
