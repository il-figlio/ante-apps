/**
 * Saves a council's synthesis as a project note through the notes-as-files
 * path (Milestone E): a project item in the `council` folder is written by
 * `item_files.rs` to `<project>/.ante/notes/council/<slug of title>.md`, and
 * the title starts with the date, so the file is `<date>-<slug>.md`.
 */
import { pathKey } from "../../../shared/lib/paths";
import { changeNote, createNote, getNote, NoteConflict, NoteGone, NOTES_CHANGED_EVENT, type Note } from "../../notes/notes";
import { loadItemFolders, saveItemFolder, type ItemFolder } from "../../notes/items";
import { COUNCIL_FOLDER, COUNCIL_TAG } from "./council";
import type { ParallelGroup } from "./parallelGroup";

/** The project's top-level `council` folder, if it exists. */
export function findCouncilFolder(
  folders: readonly ItemFolder[],
  project: string,
): ItemFolder | undefined {
  return folders.find(
    (folder) =>
      !folder.parentId &&
      folder.name.toLowerCase() === COUNCIL_FOLDER &&
      !!folder.projectPath &&
      pathKey(folder.projectPath) === pathKey(project),
  );
}

export async function saveCouncilNote(
  group: ParallelGroup,
  note: { title: string; markdown: string },
): Promise<{ id: string; version: number }> {
  const project = group.projectCwd;
  let folder = findCouncilFolder(await loadItemFolders(), project);
  folder ??= await saveItemFolder({
    id: crypto.randomUUID(),
    name: COUNCIL_FOLDER,
    parentId: null,
    projectPath: project,
  });
  const fields = {
    title: note.title,
    body: note.markdown,
    tags: [COUNCIL_TAG],
    sourceCwd: project,
    kind: "note" as const,
    projectPath: project,
    folderId: folder.id,
  };
  const saved = (await rewritten(group, fields)) ?? (await createNote(fields));
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
  return { id: saved.id, version: saved.updatedAt };
}

/** A retried synthesis rewrites the council's note in place, unless somebody changed it: then it gets a new one. */
async function rewritten(group: ParallelGroup, fields: { title: string; body: string }): Promise<Note | null> {
  const { noteId, noteVersion } = group.council ?? {};
  const now = noteId ? await getNote(noteId) : null;
  if (!now || now.updatedAt !== noteVersion) return null;
  try {
    return await changeNote(now.id, { title: fields.title, body: fields.body }, { title: now.title, body: now.body });
  } catch (error) {
    if (error instanceof NoteConflict || error instanceof NoteGone) return null;
    throw error;
  }
}
