import { registerPendingSave } from "../../../shared/lib/pendingSaves";
import { AnteFileConflict, saveAnteFile, type AnteFile } from "./anteFiles";

/**
 * One of an Ante's files while a person edits it. It lives here and not in the field, so that text whose save is
 * slow, fails or meets a newer version is still there when the page is opened again.
 */
export type AnteFileDraft = Readonly<{
  text: string;
  /** What is known to be in the file, and the hash a save over it must name. */
  base: { value: string; hash: string };
  /** The newest hash the page was given. Only one it has not seen yet can replace a clean text. */
  seen: string;
  conflict: boolean;
  error?: string;
}>;

type Entry = { draft: AnteFileDraft; saving?: Promise<void>; again: boolean };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const keyOf = (anteId: string, file: AnteFile) => `${anteId}:${file}`;

export function subscribeAnteFileDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function put(entry: Entry, change: Partial<AnteFileDraft>): void {
  entry.draft = { ...entry.draft, ...change };
  for (const listener of [...listeners]) listener();
}

const unsaved = ({ draft }: Entry) => draft.text !== draft.base.value;

export function anteFileDraft(anteId: string, file: AnteFile): AnteFileDraft | undefined {
  return entries.get(keyOf(anteId, file))?.draft;
}

/** The page shows this version. It replaces a text without changes; one with changes keeps the version it began from. */
export function showAnteFile(anteId: string, file: AnteFile, value: string, hash: string): void {
  const key = keyOf(anteId, file);
  const entry = entries.get(key);
  if (!entry) {
    entries.set(key, { draft: { text: value, base: { value, hash }, seen: hash, conflict: false }, again: false });
    for (const listener of [...listeners]) listener();
    return;
  }
  if (entry.draft.seen === hash || entry.saving || unsaved(entry)) return;
  put(entry, { text: value, base: { value, hash }, seen: hash, conflict: false, error: undefined });
}

export function writeAnteFileDraft(anteId: string, file: AnteFile, text: string): void {
  const entry = entries.get(keyOf(anteId, file));
  if (entry) put(entry, { text });
}

/** Drops the person's text for the version the page shows. */
export function takeTheirs(anteId: string, file: AnteFile, value: string, hash: string): void {
  const entry = entries.get(keyOf(anteId, file));
  if (entry) put(entry, { text: value, base: { value, hash }, seen: hash, conflict: false, error: undefined });
}

/**
 * Saves what is written now. One save runs at a time: a change made during it, also one back to the old text, is
 * saved after it. `shown` is the hash of the version the page shows. With `overwrite` the text goes over that version,
 * and not over a newer one, which nobody has been told of. Never fails; the draft says how it went.
 */
export function saveAnteFileDraft(
  anteId: string,
  file: AnteFile,
  { shown, overwrite = false }: { shown?: string; overwrite?: false } | { shown: string; overwrite: true } = {},
): Promise<void> {
  const entry = entries.get(keyOf(anteId, file));
  if (!entry) return Promise.resolve();
  if (entry.saving) {
    entry.again = true;
    return entry.saving;
  }
  if (!unsaved(entry)) {
    // Undone by hand, so there is nothing left to disagree or fail about.
    if (entry.draft.conflict || entry.draft.error) put(entry, { conflict: false, error: undefined });
    return Promise.resolve();
  }
  const run = async () => {
    let over = overwrite;
    do {
      entry.again = false;
      const text = entry.draft.text;
      try {
        const hash = await saveAnteFile(anteId, file, text, over ? shown : entry.draft.base.hash);
        over = false;
        put(entry, { base: { value: text, hash }, seen: shown ?? entry.draft.seen, conflict: false, error: undefined });
      } catch (error) {
        put(
          entry,
          error instanceof AnteFileConflict
            ? { conflict: true, error: undefined }
            : { error: error instanceof Error ? error.message : String(error) },
        );
        return;
      }
    } while (entry.again && unsaved(entry));
  };
  entry.saving = run().finally(() => {
    entry.saving = undefined;
    entry.again = false;
  });
  return entry.saving;
}

/** The page closes: saves what is written, and forgets the draft unless that did not work. */
export async function closeAnteFile(anteId: string, file: AnteFile): Promise<void> {
  const key = keyOf(anteId, file);
  const entry = entries.get(key);
  if (!entry) return;
  await saveAnteFileDraft(anteId, file);
  if (!unsaved(entry) && !entry.saving && entries.get(key) === entry && !shownNow.has(key)) entries.delete(key);
}

/** The pages that are open, by file. */
const shownNow = new Map<string, number>();

export function openAnteFile(anteId: string, file: AnteFile): () => void {
  const key = keyOf(anteId, file);
  shownNow.set(key, (shownNow.get(key) ?? 0) + 1);
  return () => {
    const left = (shownNow.get(key) ?? 1) - 1;
    if (left > 0) shownNow.set(key, left);
    else shownNow.delete(key);
    void closeAnteFile(anteId, file);
  };
}

// Quitting and reloading wait for these too, and ask when one cannot be saved.
registerPendingSave({
  flush: async () => {
    for (const [key, entry] of [...entries]) {
      if (!unsaved(entry) && !entry.saving) continue;
      const at = key.lastIndexOf(":");
      await saveAnteFileDraft(key.slice(0, at), key.slice(at + 1) as AnteFile);
      if (unsaved(entry)) throw new Error(entry.draft.error ?? "an Ante's file changed while you were editing it");
    }
  },
  unsaved: () =>
    [...entries].flatMap(([key, entry]) => (unsaved(entry) ? [{ what: "an Ante's file", text: `${key} ${entry.draft.text}` }] : [])),
});
