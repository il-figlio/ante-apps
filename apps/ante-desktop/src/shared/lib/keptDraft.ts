import { useCallback, useSyncExternalStore } from "react";

/**
 * What a person wrote in a form and did not save or send yet, kept while the app runs. A form's own state is gone
 * when its view closes, which takes only a click on something else.
 */
const kept = new Map<string, unknown>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function keptDraft<T>(key: string): T | undefined {
  return kept.get(key) as T | undefined;
}

/** Everything kept under keys that begin so. */
export function keptDraftsUnder<T>(prefix: string): [key: string, value: T][] {
  return [...kept].filter(([key]) => key.startsWith(prefix)) as [string, T][];
}

const hasText = (value: unknown): boolean =>
  typeof value === "string" ? !!value.trim() : !!value && typeof value === "object" && Object.values(value).some(hasText);
/** Kept only while it differs from what is saved. */
const isThere = (value: unknown): boolean => value !== null && value !== undefined && value !== false;
/** Only these of its fields are written by hand. */
const textIn =
  (...fields: string[]) =>
  (value: unknown): boolean =>
    fields.some((field) => hasText((value as Record<string, unknown> | null)?.[field]));

/**
 * The forms whose text took work to write and that only this window has: a whole key, or how it begins with a colon at its end,
 * and what counts as written there. What a name or a choice would bring back in a moment is not among them, and side questions
 * and edits of waiting messages are counted with their chat (`unsentDrafts`). keptDraft.lint.test.ts wants every key here or
 * in its list with a reason.
 */
export const FORMS: Record<string, (value: unknown) => boolean> = {
  "inbox-comment:": hasText,
  "diff-comment:": hasText,
  "automation:": isThere,
  "market-alert": isThere,
  "strategy:": isThere,
  "habit:": textIn("name", "instructions"),
  "commit:": hasText,
  "switch-commit:": hasText,
  "ante-commit:": hasText,
  "debt:": hasText,
  "debt-resolution:": hasText,
  "mcp-server-config": hasText,
  "voice-dictionary": isThere,
  "question:": textIn("answers", "custom"),
};

/** Every form with something in it that was neither saved nor sent: its key, and what is in it. */
export function writtenForms(): [key: string, content: string][] {
  const forms = Object.entries(FORMS);
  return [...kept]
    .filter(([key, value]) => forms.some(([form, isWritten]) => (form.endsWith(":") ? key.startsWith(form) : key === form) && isWritten(value)))
    .map(([key, value]) => [key, JSON.stringify(value)]);
}

/** `undefined` forgets it. */
export function keepDraft<T>(key: string, value: T | undefined): void {
  if (value === undefined) kept.delete(key);
  else kept.set(key, value);
  for (const listener of [...listeners]) listener();
}

/**
 * Like `useState`, under a key that outlives the view. `empty` is what there is when nothing was written: a constant,
 * not a new object each time. The setter belongs to its key, also when it is called after the view has closed. Pass it
 * a function to clear only what was really sent.
 */
export function useKeptDraft<T>(key: string, empty: T): [T, (next: T | ((current: T) => T)) => void] {
  const read = () => keptDraft<T>(key) ?? empty;
  const value = useSyncExternalStore(subscribe, read, read);
  const set = useCallback(
    (next: T | ((current: T) => T)) => {
      const current = keptDraft<T>(key) ?? empty;
      const value = typeof next === "function" ? (next as (current: T) => T)(current) : next;
      keepDraft(key, Object.is(value, empty) ? undefined : value);
    },
    [key, empty],
  );
  return [value, set];
}
