/**
 * Project files that loosen an agent's approvals or start programs (src-tauri/src/project_files.rs).
 * Rust refuses to start an agent over files the owner has not allowed as they are now. Here the refusal
 * becomes a question, and the start is tried again once it is answered. Declining means the agent does
 * not start.
 */
import { storeItem } from "../../../shared/lib/storedChange";
import { setGitQuestion } from "../../../platform/tauri/gitSettings";
import { harnessInvoke } from "./child";

const REFUSAL_PREFIX = "PROJECT_FILES:";
export const PROJECT_FILES_CHANGED_EVENT = "ante-project-files-changed";

export type ProjectFile = {
  path: string;
  digest: string;
  /** A guide in plain words. The file itself is what is allowed. */
  allows: string[];
  added?: string[];
  /** The whole file, when it is short enough to show at once. */
  text?: string;
  /** Without `text`: how many parts it is read in. 0: nothing of it could be read. */
  parts: number;
};
export type ProjectFilePart = { text: string; parts: number };
export type ProjectFilesReview = { cwd: string; files: ProjectFile[] };

/** `later`: nothing waits for it, so it can be put off. */
export type ProjectFilesQuestion = { id: string; review: ProjectFilesReview; later: boolean };

/** `changed`: the files are no longer what was shown; look again. */
type Answer = "allowed" | "denied" | "changed" | "unavailable";
type Entry = ProjectFilesQuestion & { waiting: ((answer: Answer) => void)[] };

const questions = new Map<string, Entry>();
const listeners = new Set<(questions: readonly ProjectFilesQuestion[]) => void>();
/** Sessions with a turn running, and whether someone is there to answer. */
const turns = new Map<string, boolean>();
/** Why a session's agent was stopped, until its turn says so. */
const stopped = new Map<string, string>();

const idOf = (review: ProjectFilesReview) =>
  JSON.stringify(review.files.map((file) => [file.path, file.digest]));

function emit() {
  // What an agent waits for comes first.
  const list = [...questions.values()]
    .map(({ waiting: _waiting, ...question }) => question)
    .sort((a, b) => Number(a.later) - Number(b.later));
  for (const listener of listeners) listener(list);
}

/** The review inside a refused start, if that is why it was refused. */
export function projectFilesReview(error: unknown): ProjectFilesReview | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (!text.startsWith(REFUSAL_PREFIX)) return undefined;
  return JSON.parse(text.slice(REFUSAL_PREFIX.length)) as ProjectFilesReview;
}

function add(review: ProjectFilesReview, waiting?: (answer: Answer) => void) {
  const id = idOf(review);
  const known = questions.get(id);
  if (waiting) known?.waiting.push(waiting);
  if (known) known.later &&= !waiting;
  else questions.set(id, { id, review, later: !waiting, waiting: waiting ? [waiting] : [] });
  emit();
}

/** Puts these on screen without anything waiting for them. */
export function listProjectFiles(reviews: readonly ProjectFilesReview[]): void {
  for (const review of reviews) add(review);
}

function settle(id: string, answer: Answer) {
  const entry = questions.get(id);
  if (!entry) return;
  questions.delete(id);
  emit();
  for (const resolve of entry.waiting) resolve(answer);
}

export async function answerProjectFiles(id: string, allowed: boolean): Promise<void> {
  const entry = questions.get(id);
  if (!entry) return;
  if (!allowed) return settle(id, "denied");
  try {
    await harnessInvoke("project_files_allow", { review: entry.review });
    settle(id, "allowed");
  } catch {
    // Changed while it was read. A waiting start asks again by itself; a listed one is looked up again.
    const again = entry.waiting.length === 0;
    settle(id, "changed");
    if (again) listProjectFiles(await pendingProjectFiles([entry.review.cwd]));
  }
}

/** Asked about as one, like a packages folder: what is read of it is the list of its files. */
export const isFolderOfFiles = (file: ProjectFile) => /^(folder|limit):/.test(file.digest);

/**
 * One part of a file as it is on disk, or of the file that line `entry` of a folder's list stands for.
 * Rejects when it is no longer the one that was shown.
 */
export async function readProjectFile(
  review: ProjectFilesReview,
  file: ProjectFile,
  part: number,
  entry?: number,
): Promise<ProjectFilePart> {
  return harnessInvoke<ProjectFilePart>("project_files_read", {
    review,
    path: file.path,
    digest: file.digest,
    part,
    ...(entry === undefined ? {} : { entry }),
  });
}

/** Puts off everything nothing waits for. */
export function postponeProjectFiles(): void {
  for (const entry of [...questions.values()]) if (entry.later) questions.delete(entry.id);
  emit();
}

export function subscribeProjectFiles(
  listener: (questions: readonly ProjectFilesQuestion[]) => void,
): () => void {
  listeners.add(listener);
  emit();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) for (const id of [...questions.keys()]) settle(id, "unavailable");
  };
}

/** Marks a running turn; `attended` is false when nobody at this Mac would see a question. */
export function noteProjectFilesTurn(sessionId: string, attended: boolean): () => void {
  turns.set(sessionId, attended);
  stopped.delete(sessionId);
  return () => {
    turns.delete(sessionId);
    stopped.delete(sessionId);
  };
}

const folder = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/** Returns when the start may be tried again; throws when it may not. */
export async function resolveProjectFiles(sessionId: string, review: ProjectFilesReview): Promise<void> {
  const name = `“${folder(review.cwd)}”`;
  const attended = turns.get(sessionId);
  if (attended === undefined)
    // A model list or a title: not worth a question, and the next message asks it.
    throw new Error(`${name} has agent settings you have not allowed yet. Send a message there to decide.`);
  if (!attended) {
    add(review);
    throw new Error(
      `The agent did not start. ${name} has settings that let agents run commands or start programs, and nobody has allowed them yet. Ante Desktop is asking on this Mac; after you allow them, run this again.`,
    );
  }
  const answer = listeners.size
    ? await new Promise<Answer>((resolve) => add(review, resolve))
    : "unavailable";
  if (answer === "denied")
    throw new Error(
      `The agent did not start, because you did not allow the agent settings in ${name}. Send the message again to look at them once more, or remove them from the project.`,
    );
  if (answer === "unavailable")
    throw new Error(`The agent did not start: Ante Desktop could not ask about the agent settings in ${name}.`);
}

/** Settings of the repository, not files that an agent reads. */
export const isGitSettings = (file: ProjectFile) => file.digest.startsWith("git:");
/** Only remotes that are a folder on this Mac (`ADDRESSES` in git_settings.rs). */
export const isGitAddress = (file: ProjectFile) => file.digest.startsWith("git:address:");
/** The same, when nothing in them is known to start a program (`NO_PROGRAM` in git_settings.rs). */
export const isUnusualGitSettings = (file: ProjectFile) => file.digest.startsWith("git:unusual:");

setGitQuestion(async (refusal, attended) => {
  const review = projectFilesReview(refusal);
  if (!review) return;
  const name = `“${folder(review.cwd)}”`;
  if (!attended) {
    add(review);
    throw new Error(
      `Nothing was done. Nobody has allowed the Git settings in ${name} yet. Ante Desktop is asking on this Mac; after you allow them, run this again.`,
    );
  }
  const answer = listeners.size ? await new Promise<Answer>((resolve) => add(review, resolve)) : "unavailable";
  if (answer === "denied")
    throw new Error(`Nothing was done, because you did not allow the Git settings in ${name}. Try again to look at them once more.`);
  if (answer === "unavailable") throw new Error(`Nothing was done: Ante Desktop could not ask about the Git settings in ${name}.`);
});

export function noteProjectFilesStop(sessionId: string, message: string): void {
  if (turns.has(sessionId)) stopped.set(sessionId, message);
}

/** Why the agent of this session was stopped, if its project files changed. */
export function projectFilesStop(sessionId: string): string | undefined {
  return stopped.get(sessionId);
}

export async function pendingProjectFiles(cwds: string[]): Promise<ProjectFilesReview[]> {
  return (await harnessInvoke<ProjectFilesReview[] | null>("project_files_pending", { cwds })) ?? [];
}

const LISTED_KEY = "ante.projectFiles.listed";

/**
 * After an update, projects and habits that ran before may be refused. Each is put on screen once, so
 * a habit does not go on failing unseen. Contents that were listed before are not listed again.
 */
export async function listProjectFilesOnce(cwds: string[]): Promise<void> {
  const folders = [...new Set(cwds.filter((cwd) => cwd && cwd !== "~"))];
  if (!folders.length) return;
  let listed: string[] = [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LISTED_KEY) ?? "[]");
    if (Array.isArray(saved)) listed = saved.filter((id): id is string => typeof id === "string");
  } catch {
    // Unreadable: list them again.
  }
  const reviews = (await pendingProjectFiles(folders)).filter((review) => !listed.includes(idOf(review)));
  if (!reviews.length) return;
  listProjectFiles(reviews);
  storeItem(LISTED_KEY, JSON.stringify([...listed, ...reviews.map(idOf)].slice(-500)));
}

/** Test seam. */
export function resetProjectFiles(): void {
  questions.clear();
  listeners.clear();
  turns.clear();
  stopped.clear();
}
