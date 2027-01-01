import type { LineEnding } from "../editor/editorDoc";
import { rebasePath } from "../../../shared/lib/paths";

/**
 * Text typed in an editor and not saved, while that editor is rebuilt: its file was renamed, its tab went to
 * another pane, or a setting changed. Without this the new editor would start from the disk.
 */
export type EditorDraft = {
  /** The file it belongs to: a tab that shows another file by now does not get it. */
  path: string;
  text: string;
  /** What the file held when the typing began; the text counts as unsaved against it. */
  saved: string;
  anchor: number;
  /** How far the list of moves was when its editor began to show `path`. */
  since: number;
  lineEnding: LineEnding;
};

const drafts = new Map<string, EditorDraft>();

export function parkDraft(key: string, draft: EditorDraft): void {
  drafts.set(key, draft);
}

export function parkedDraft(key: string, path: string): EditorDraft | undefined {
  const draft = drafts.get(key);
  if (!draft || draft.path === path) return draft;
  const since = movedTo(draft.path, path, draft.since);
  return since === undefined ? undefined : { ...draft, path, since };
}

/** Hands the draft over, and forgets it only then: one for another file waits for its own editor. */
export function takeDraft(key: string, path: string): EditorDraft | undefined {
  const draft = parkedDraft(key, path);
  if (draft) drafts.delete(key);
  return draft;
}

export function dropDraft(key: string): void {
  drafts.delete(key);
}

/** A save ended after the editor that began it was gone: the parked text is now compared with that. */
export function notePathWritten(key: string, path: string, since: number, saved: string, last: boolean): void {
  const draft = drafts.get(key);
  if (!draft || (draft.path !== path && movedTo(path, draft.path, since) === undefined)) return;
  if (last && draft.text === saved) {
    drafts.delete(key);
    outsideTabs.delete(key);
  } else drafts.set(key, { ...draft, saved });
}

/** Drops what was parked for tabs that are closed or saved. */
export function keepDraftsOf(unsaved: ReadonlySet<string>): void {
  for (const key of drafts.keys()) if (!unsaved.has(key) && !outsideTabs.has(key)) drafts.delete(key);
}

let edits = 0;

/** Something was typed in an editor. Text read from the disk is not. */
export function noteEdit(): void {
  edits += 1;
}

/** Tells whether there was an edit since a question about unsaved files: agreeing to it did not cover that one. */
export const editCount = (): number => edits;

/** Editors that are in no tab, such as a file opened from an Ante's changes, with text not saved. */
const outsideTabs = new Set<string>();

export function noteUnsavedOutsideTabs(key: string, unsaved: boolean): void {
  if (unsaved) outsideTabs.add(key);
  else outsideTabs.delete(key);
}

/** For the question before quitting or reloading. */
export function unsavedOutsideTabs(): number {
  return outsideTabs.size;
}

const MAX_MOVES = 1000;
const moves: { from: string; to: string }[] = [];
let forgotten = 0;

/** How many moves there have been. */
export const moveCount = (): number => forgotten + moves.length;

/** A file or folder now has another name. Called before the tabs get their new paths. */
export function noteFileMoved(from: string, to: string): void {
  moves.push({ from, to });
  if (moves.length > MAX_MOVES) {
    moves.shift();
    forgotten += 1;
  }
}

/** What a file that was `path` when there had been `since` moves is called now. */
export function pathNow(path: string, since: number): string {
  return moves.slice(Math.max(since - forgotten, 0)).reduce((at, move) => rebasePath(at, move.from, move.to), path);
}

/**
 * Whether the file that was `from` when there had been `since` moves is now, or was on its way, `to`: follows
 * every move after that in order. Gives the count to go on from, or undefined when `to` is another file.
 */
export function movedTo(from: string, to: string, since: number): number | undefined {
  let at = from;
  for (let n = Math.max(since - forgotten, 0); n < moves.length; n += 1) {
    const next = rebasePath(at, moves[n].from, moves[n].to);
    if (next === at) continue;
    at = next;
    if (at === to) return forgotten + n + 1;
  }
  return undefined;
}
