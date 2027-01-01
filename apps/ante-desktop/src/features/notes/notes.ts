import { invoke } from "@tauri-apps/api/core";
import { fuzzyMatch } from "../../shared/lib/fuzzy";
import type { ProjectFile } from "../../platform/tauri/fs";
import type { RankedFile } from "../files/model/fileIndex";
import { projectName } from "../../shared/lib/paths";
import { looksLikeProject } from "../projects/model/recents";

export const NOTE_MENTION_PREFIX = "note/";
export const NOTE_PATH_PREFIX = "note:";

export type ItemKind = "note" | "todo" | "ticket";

export type ChecklistEntry = { id: string; text: string; done: boolean };

/** Notes v2 fields. Rows saved before they existed read as plain notes. */
export type ItemFields = {
  kind?: ItemKind;
  folderId?: string;
  checklist?: ChecklistEntry[];
  status?: string;
  priority?: string;
  /** "me" or an Ante agent id. */
  assignee?: string;
  projectPath?: string;
  linkedSessionId?: string;
  dueAt?: number;
  remindAt?: number;
  remindedAt?: number;
  done?: boolean;
  order?: number;
};

/** Item fields on a save: a value sets it, null clears it, omitted keeps it. */
export type ItemPatch = {
  kind?: ItemKind;
  folderId?: string | null;
  checklist?: ChecklistEntry[];
  status?: string | null;
  priority?: string | null;
  assignee?: string | null;
  projectPath?: string | null;
  linkedSessionId?: string | null;
  dueAt?: number | null;
  remindAt?: number | null;
  done?: boolean;
  order?: number;
};

export type Note = ItemFields & {
  id: string;
  slug: string;
  title: string;
  body: string;
  tags: string[];
  sourceSessionId?: string;
  sourceCwd?: string;
  /** Slug generated for a note created without a title; replaced once from its first real title. */
  slugPending: boolean;
  createdAt: number;
  updatedAt: number;
};

/** A new note. */
export type NoteUpsert = ItemPatch & {
  id: string;
  title: string;
  body: string;
  tags: string[];
  sourceSessionId?: string;
  sourceCwd?: string;
};

/** The fields of a note that changed, and no others. */
export type NoteChange = ItemPatch & {
  title?: string;
  body?: string;
  tags?: string[];
  /** Omit to keep the saved project directory. */
  sourceCwd?: string;
  /** Replace a pending slug from the title. Set once the title is done being typed; ignored unless the slug is pending. */
  finalizeSlug?: boolean;
};

/** What the changed texts were when the change began. A text that is not named here is not saved. */
export type NoteBase = Partial<Pick<Note, "title" | "body" | "tags" | "checklist">>;

/** Nothing was saved: these texts are no longer the ones the change began from. */
export class NoteConflict extends Error {
  constructor(
    readonly note: Note,
    readonly fields: readonly string[],
  ) {
    super("The note was changed elsewhere since");
  }
}

/** As `ITEM_DELETED` in items.rs. */
const DELETED = "This note was deleted.";
export class NoteGone extends Error {
  constructor() {
    super(DELETED);
  }
}

/** As `NOTE_CHANGED` in notes.rs. */
const CHANGED = "This note changed since you saw it.";
export class NoteChanged extends Error {
  constructor() {
    super(CHANGED);
  }
}

/** Note chip shown in the composer and on the user turn in the thread. */
export type NoteCardMeta = {
  id: string;
  slug: string;
  title: string;
  sourceCwd?: string;
};

/** Composer chip: display fields plus the body injected into the harness prompt. */
export type NoteComposerCard = NoteCardMeta & {
  body: string;
};

export function noteCardMeta(card: NoteComposerCard): NoteCardMeta {
  return {
    id: card.id,
    slug: card.slug,
    title: card.title,
    ...(card.sourceCwd ? { sourceCwd: card.sourceCwd } : {}),
  };
}

export const ADD_NOTE_TO_CHAT_EVENT = "ante-desktop:add-note-to-chat";
export const NOTES_CHANGED_EVENT = "ante-desktop:notes-changed";

const MAX_TITLE = 200;
export const MAX_NOTE_TAGS = 20;
export const MAX_NOTE_TAG_LENGTH = 48;
const MAX_NOTE_PICKER = 8;
const NOTE_SLUG_RE = /(^|\s)@note\/([A-Za-z0-9_-]+)/g;

let cache: Note[] | null = null;
let inflight: Promise<Note[]> | null = null;

export function peekNotes(): Note[] | null {
  return cache;
}

export function invalidateNotes() {
  cache = null;
}

export async function loadNotes(refresh = false): Promise<Note[]> {
  if (!refresh && cache) return cache;
  if (!refresh && inflight) return inflight;

  const promise = invoke<Note[]>("notes_list")
    .then((notes) => {
      cache = notes;
      return notes;
    })
    .catch(() => {
      if (!cache) cache = [];
      return cache;
    })
    .finally(() => {
      if (inflight === promise) inflight = null;
    });
  inflight = promise;
  return promise;
}

export async function getNote(id: string): Promise<Note | null> {
  const note = await invoke<Note | null>("notes_get", { id });
  return note;
}

/** Makes a note. One that is there already keeps its texts. */
async function addNote(note: NoteUpsert): Promise<Note> {
  const saved = await invoke<Note>("notes_upsert", { note });
  cache = null;
  return saved;
}

/** Makes a note under an ID that the caller chose, such as the one of an agent's request. */
export const createNoteWithId = addNote;

/**
 * The only way to change a note. It says what each changed text was, and the app saves nothing when someone else
 * changed one of them since: `NoteConflict` has the note as it is now.
 */
export async function changeNote(id: string, change: NoteChange, base: NoteBase): Promise<Note> {
  let answer: Note & { conflicts?: string[] };
  try {
    answer = await invoke("notes_upsert", { note: { id, ...change }, base });
  } catch (error) {
    throw error === DELETED ? new NoteGone() : error;
  }
  cache = null;
  const { conflicts, ...note } = answer;
  if (conflicts?.length) throw new NoteConflict(note, conflicts);
  return note;
}

/** Deletes the version that was shown. Throws `NoteChanged` when there is another one by now. */
export async function deleteNote(id: string, updatedAt: number): Promise<void> {
  cache = null;
  try {
    await invoke("notes_delete", { id, updatedAt });
  } catch (error) {
    throw error === CHANGED ? new NoteChanged() : error;
  }
  cache = null;
}

export async function createNote(
  input: {
    title?: string;
    body?: string;
    tags?: string[];
    sourceSessionId?: string;
    sourceCwd?: string;
  } & ItemPatch,
): Promise<Note> {
  const { title: _title, body: _body, tags: _tags, sourceSessionId: _s, sourceCwd: _c, ...patch } = input;
  const body = (input.body ?? "").replace(/\r\n?/g, "\n");
  return addNote({
    id: crypto.randomUUID(),
    title: (input.title ?? noteTitle(body)).slice(0, MAX_TITLE),
    body,
    tags: normalizeNoteTags(input.tags ?? []),
    ...(input.sourceSessionId
      ? { sourceSessionId: input.sourceSessionId }
      : {}),
    ...(input.sourceCwd ? { sourceCwd: input.sourceCwd } : {}),
    ...patch,
  });
}

/** Canonical, case-insensitive tags for storage and filtering. */
export function normalizeNoteTags(tags: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const input of tags) {
    const tag = input
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, "-")
      .toLowerCase()
      .slice(0, MAX_NOTE_TAG_LENGTH)
      .replace(/-+$/g, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    normalized.push(tag);
    if (normalized.length === MAX_NOTE_TAGS) break;
  }
  return normalized;
}

export function isNoteMentionPath(path: string): boolean {
  return path.startsWith(NOTE_PATH_PREFIX);
}

export function noteMentionLabel(note: Note): string {
  return `${NOTE_MENTION_PREFIX}${note.slug}`;
}

export function notesAsProjectFiles(notes: Note[]): ProjectFile[] {
  return notes.map((note) => ({
    name: note.title,
    path: `${NOTE_PATH_PREFIX}${note.id}`,
    relative: noteMentionLabel(note),
  }));
}

export function rankNoteFiles(
  notes: Note[],
  query: string,
  limit = MAX_NOTE_PICKER,
): RankedFile[] {
  const needle = query.replace(/\/+$/, "").trim().toLowerCase();
  if (!needle) {
    return [...notes]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((note) => ({
        ...notesAsProjectFiles([note])[0]!,
        score: 0,
        positions: [],
      }));
  }

  const scored: { note: Note; score: number; positions: number[] }[] = [];
  for (const note of notes) {
    const titleHit = fuzzyMatch(needle, note.title);
    const slugHit = titleHit ? null : fuzzyMatch(needle, note.slug);
    const tagHit =
      titleHit || slugHit
        ? null
        : note.tags
            .map((tag) => fuzzyMatch(needle.replace(/^#/, ""), tag))
            .find(Boolean);
    const hit = titleHit ?? slugHit ?? tagHit;
    if (!hit) continue;
    scored.push({
      note,
      score: titleHit ? hit.score + 400 : tagHit ? hit.score + 200 : hit.score,
      positions: titleHit ? hit.positions : [],
    });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.note.updatedAt - a.note.updatedAt;
  });
  return scored.slice(0, limit).map((row) => ({
    ...notesAsProjectFiles([row.note])[0]!,
    score: row.score,
    positions: row.positions,
  }));
}

/** First markdown heading, or the first non-empty prose line. */
export function noteTitle(text: string): string {
  const heading = text.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  if (heading) {
    const title = unwrapMarkdown(heading[1]).slice(0, MAX_TITLE);
    if (title) return title;
  }
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---") continue;
    const title = unwrapMarkdown(trimmed).slice(0, MAX_TITLE);
    if (title) return title;
  }
  return "Untitled";
}

/** Folder name for a note saved from a session, or null when there is no project. */
export function noteSourceProject(cwd?: string): string | null {
  if (!cwd || !looksLikeProject(cwd)) return null;
  const name = projectName(cwd);
  return name || null;
}

export function notePreview(text: string, title: string): string {
  const parts: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || /^\s{0,3}#{1,6}\s+/.test(line)) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---") continue;
    const next = unwrapMarkdown(trimmed.replace(/^[-*+]\s+/, ""));
    if (!next || next === title) continue;
    parts.push(next);
    if (parts.join(" ").length >= 120) break;
  }
  const preview = parts.join(" ");
  if (!preview) return "";
  return preview.length > 120 ? `${preview.slice(0, 119)}…` : preview;
}

export function appendNoteReference(
  draft: string,
  title: string,
  body: string,
): string {
  const content = body.replace(/\r\n?/g, "\n").trim();
  if (!content) return draft;
  const heading = title.trim() || "Untitled";
  const block = `Note: ${heading}\n\n${content}`;
  const separator =
    draft.length === 0
      ? ""
      : draft.endsWith("\n\n")
        ? ""
        : draft.endsWith("\n")
          ? "\n"
          : "\n\n";
  return `${draft}${separator}${block}\n\n`;
}

export function noteSlugsInText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  NOTE_SLUG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NOTE_SLUG_RE.exec(text))) {
    const slug = match[2];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    found.push(slug);
  }
  return found;
}

export function injectNotePrompt(text: string, notes: Note[]): string {
  if (notes.length === 0) return text;
  const blocks = notes.map((note) => {
    const heading = note.title.trim() || "Untitled";
    return [`Referenced note "${heading}":`, "", note.body.trim()].join("\n");
  });
  return [text.trimEnd(), "", "---", ...blocks].join("\n");
}

export async function applyNotesToTurn(text: string): Promise<string> {
  const slugs = noteSlugsInText(text);
  if (slugs.length === 0) return text;
  const notes = await loadNotes();
  const picked: Note[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    const note = notes.find((item) => item.slug === slug);
    if (!note || seen.has(note.id)) continue;
    seen.add(note.id);
    picked.push(note);
  }
  if (picked.length === 0) return text;
  return injectNotePrompt(text, picked);
}

export function noteComposerCard(note: Note): NoteComposerCard {
  return {
    id: note.id,
    slug: note.slug,
    title: note.title,
    body: note.body,
    ...(note.sourceCwd ? { sourceCwd: note.sourceCwd } : {}),
  };
}

export function requestAddNoteToChat(note: Note) {
  if (typeof window === "undefined") return;
  if (!note.body.replace(/\r\n?/g, "\n").trim()) return;
  window.dispatchEvent(
    new CustomEvent<NoteComposerCard>(ADD_NOTE_TO_CHAT_EVENT, {
      detail: noteComposerCard(note),
    }),
  );
}

export function composeNoteMessage(
  card: NoteComposerCard | undefined,
  text: string,
): string {
  if (!card) return text.trim();
  const lead = text.trim() || "Use this note.";
  return injectNotePrompt(lead, [
    {
      id: card.id,
      slug: card.slug,
      title: card.title,
      body: card.body,
      tags: [],
      slugPending: false,
      createdAt: 0,
      updatedAt: 0,
    },
  ]);
}

function unwrapMarkdown(value: string): string {
  return value
    .replace(/!\[[^\]]*]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .trim();
}
