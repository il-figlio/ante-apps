import { normalizeLineBreaks, restoreLineEnding, type LineEnding } from "../editor/editorDoc";
import { readTextFile, writeTextFile, writeTextFileOver } from "../../../platform/tauri/fs";
import { rebasePath } from "../../../shared/lib/paths";
import { moveCount, movedTo, noteEdit, notePathWritten, pathNow } from "./editorDrafts";

/**
 * What the editors write to files. It is kept here and not in an editor, because a write can outlive the editor that
 * began it: a tab goes to another pane, a setting rebuilds the editor, or the tab closes.
 */
type Disk = {
  /** One write at a time, in the order they were asked for. */
  queue: Promise<unknown>;
  /** What the file held when it was last read or written here. `read` changes only with another text from the disk. */
  base: { text: string; read: number };
};

type FileWrite = { key: string; disk: Disk; path: string; since: number; text: string; done: Promise<unknown> };
/** A rename, a move or a deletion of a file or folder that is under way. */
type Move = { from: string; done: Promise<unknown> };

const writes = new Set<FileWrite>();
const working = new Set<Promise<unknown>>();
const listeners = new Set<(write: FileWrite, written: boolean) => void>();
const moves = new Set<Move>();
const inside = (path: string, folder: string) => path === folder || rebasePath(path, folder, `${folder}\0`) !== path;

const isAbout = (write: FileWrite, key: string, path: string) =>
  write.key === key && (write.path === path || movedTo(write.path, path, write.since) !== undefined);

/** This file in this tab. An editor that is built, or shows it again, during a write gets the one that is being written. */
export function diskOf(key: string, path: string): Disk {
  const writing = [...writes].find((write) => isAbout(write, key, path));
  return writing?.disk ?? { queue: Promise.resolve(), base: { text: "", read: 0 } };
}

/**
 * The texts that are on their way to this file. Until they are there nobody knows whether they arrive, so text in the
 * editor is saved only when it is the same as what the file holds and as each of these.
 */
export function textsBeingWritten(key: string, path: string): string[] {
  return [...writes].filter((write) => isAbout(write, key, path)).map((write) => write.text);
}

/** Tells an editor when a write of its file ended, and whether the file now holds that text. */
export function onFileWritten(key: string, path: string, listener: (text: string, written: boolean) => void): () => void {
  const each = (write: FileWrite, written: boolean) => {
    if (isAbout(write, key, path)) listener(write.text, written);
  };
  listeners.add(each);
  return () => {
    listeners.delete(each);
  };
}

/** Work that ends in a write, such as formatting first. */
export function trackFileWork<T>(work: Promise<T>): Promise<T> {
  working.add(work);
  const done = () => void working.delete(work);
  work.then(done, done);
  return work;
}

/**
 * Writes one text. `onlyOver`: not when the file is no longer the one the text belongs to. False when the file does
 * not hold the text afterwards.
 */
export function writeFile(input: {
  key: string;
  disk: Disk;
  path: string;
  text: string;
  lineEnding: LineEnding;
  onlyOver: boolean;
}): Promise<boolean> {
  const { key, disk, onlyOver } = input;
  const text = normalizeLineBreaks(input.text);
  const content = restoreLineEnding(input.text, input.lineEnding);
  const write: FileWrite = { key, disk, path: input.path, since: moveCount(), text, done: Promise.resolve() };
  const { read } = disk.base;
  // Only of this file: one that waits for a slow disk holds up nothing else.
  const moved = [...moves].filter((move) => inside(input.path, move.from)).map((move) => move.done);
  writes.add(write);
  const operation = disk.queue.then(async () => {
    await Promise.all(moved);
    // Renamed while it waited: the text goes to the file, not to its old name.
    const since = moveCount();
    const target = pathNow(write.path, write.since);
    const ours = disk.base.read === read;
    if (!onlyOver) await writeTextFile(target, content);
    // Read inside the queue: a save before this one has changed the file, and that is no conflict.
    else if (!ours || !(await writeTextFileOver(target, content, disk.base.text))) return false;
    // Renamed while it was written: it may have arrived under the old name.
    const now = pathNow(target, since);
    if (now !== target && normalizeLineBreaks(await readTextFile(now)) !== text) return false;
    if (ours && disk.base.read === read) disk.base = { text, read };
    return true;
  });
  const ended = (written: boolean) => {
    writes.delete(write);
    // A question that is open did not know that this text stays unsaved.
    if (written) notePathWritten(key, write.path, write.since, text, textsBeingWritten(key, pathNow(write.path, write.since)).length === 0);
    else noteEdit();
    for (const listener of [...listeners]) listener(write, written);
  };
  // Before anyone who waits for the write: what they look at next is then up to date.
  const settled = operation.then(
    (written) => {
      ended(written);
      return written;
    },
    (error: unknown) => {
      ended(false);
      throw error;
    },
  );
  write.done = settled.catch(() => undefined);
  disk.queue = write.done;
  return trackFileWork(settled);
}

/** Longer than this is asked about, as text that is not saved. */
const WRITE_WAIT_MS = 5_000;

/** Waits for what is being written, so that a file saved just now is not asked about. Never fails. */
export async function fileWritesSettled(limit = WRITE_WAIT_MS): Promise<void> {
  if (working.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, limit)));
  const all = async () => {
    while (working.size > 0) await Promise.allSettled([...working]);
  };
  await Promise.race([all(), late]);
  clearTimeout(timer);
}

/** How long it takes until a person is told what a rename waits for. */
const WAIT_NOTICE_MS = 1_000;

/**
 * Renames, moves or deletes a file or folder. What is being written there arrives first, however long that takes, and
 * what is saved after this waits: nothing lands under the old name. The app takes one lock for writes and renames too
 * (`TEXT_WRITES` in fs.rs), for the other windows. `onWait` is called when it takes long.
 */
export function movingFiles<T>(from: string, move: () => Promise<T>, onWait?: () => void): Promise<T> {
  const earlier = [
    ...[...writes].filter((write) => inside(pathNow(write.path, write.since), from)).map((write) => write.done),
    ...[...moves].filter((other) => inside(other.from, from) || inside(from, other.from)).map((other) => other.done),
  ];
  const run = (async () => {
    const notice = onWait && earlier.length > 0 ? setTimeout(onWait, WAIT_NOTICE_MS) : undefined;
    await Promise.all(earlier);
    clearTimeout(notice);
    return move();
  })();
  const entry: Move = { from, done: run.catch(() => undefined) };
  moves.add(entry);
  void entry.done.then(() => moves.delete(entry));
  return run;
}
