/**
 * Saves that failed and are not on disk yet. Each keeps its own retry, so a
 * full disk costs nothing once there is room again, and the window can say so
 * once instead of on every attempt.
 */
export const SAVE_RETRY_MS = 15_000;

const failures = new Map<string, { error: string; retry: () => void | Promise<void> }>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let shown: string | null = null;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function changed(): void {
  const next = [...failures.values()].pop()?.error ?? null;
  if (failures.size === 0 && timer !== null) {
    clearTimeout(timer);
    timer = null;
  } else if (failures.size > 0 && timer === null) {
    timer = setTimeout(retryFailedSaves, SAVE_RETRY_MS);
  }
  if (next === shown) return;
  shown = next;
  for (const listener of [...listeners]) listener();
}

export function saveFailed(key: string, error: unknown, retry: () => void | Promise<void>): void {
  failures.set(key, { error: errorText(error), retry });
  changed();
}

/** Saved, or deleted: either way there is nothing left to retry. */
export function clearSaveFailure(key: string): void {
  if (failures.delete(key)) changed();
}

export function hasSaveFailure(key: string): boolean {
  return failures.has(key);
}

export function retryFailedSaves(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  for (const { retry } of [...failures.values()]) void retry();
  changed();
}

/**
 * Before the window goes: tries once more what is held here only, such as a chat that left the window
 * after its last save failed. Rejects when some of it still is not on disk. `skip`: saved by the caller.
 */
export async function flushFailedSaves(skip: (key: string) => boolean = () => false): Promise<void> {
  const due = [...failures].filter(([key]) => !skip(key));
  await Promise.all(due.map(async ([, { retry }]) => retry()));
  const left = due.map(([key]) => failures.get(key)).find((failure) => failure);
  if (left) throw new Error(left.error);
}

/** Runs `save`, which must read the current state: it runs again after a failure. */
export async function trackedSave(key: string, save: () => Promise<unknown>): Promise<void> {
  try {
    await save();
    clearSaveFailure(key);
  } catch (error) {
    saveFailed(key, error, () => trackedSave(key, save));
  }
}

/** Why the newest unsaved change is not on disk, or null when all is saved. */
export function saveFailure(): string | null {
  return shown;
}

/** Every reason, so that whoever is asked before the window goes sees which chats it is about. */
export function saveFailures(): string | null {
  return failures.size > 0 ? [...new Set([...failures.values()].map(({ error }) => error))].join("\n") : null;
}

export function onSaveFailureChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let copyNote: { copyId: string; title: string } | null = null;

/** What this window had of the chat `title` was saved as a chat of its own. Said until it is put away. */
export function noteCopy(copyId: string, title: string): void {
  copyNote = { copyId, title };
  for (const listener of [...listeners]) listener();
}

/** The copy was discarded, so there is nothing to open. */
export function forgetCopyNote(copyId: string): void {
  if (copyNote?.copyId === copyId) dismissCopy();
}

export function savedCopy(): { copyId: string; title: string } | null {
  return copyNote;
}

export function dismissCopy(): void {
  copyNote = null;
  for (const listener of [...listeners]) listener();
}

export const STREAM_CHECKPOINT_MS = 20_000;

/**
 * A visible chat is otherwise saved only when its turn ends, so a crash would
 * lose the whole reply. Saves running chats on a timer.
 */
export function startStreamCheckpoints<T extends { busy?: boolean }>(
  sessions: () => readonly T[],
  save: (session: T) => void,
): () => void {
  const interval = setInterval(() => {
    for (const session of sessions()) if (session.busy) save(session);
  }, STREAM_CHECKPOINT_MS);
  return () => clearInterval(interval);
}
