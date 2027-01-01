import { onHostClosed } from "@/features/connection/hostWrites";

/** Answers given to a question that is not sent yet, and the question shown. */
export type QuestionProgress = {
  step: number;
  answers: Record<string, string[]>;
  custom: Record<string, string>;
};

/**
 * Unfinished answers, per desktop and conversation, so leaving the screen
 * loses nothing. Only the question they were given for gets them back.
 * Held in memory only: they outlive the screen, not the app. Forgetting the
 * desktop erases them.
 */
const kept = new Map<string, { identity: string; progress: QuestionProgress }>();
const keyOf = (host: string, conversationId: string) => `${host}\n${conversationId}`;
onHostClosed((host) => {
  for (const key of kept.keys()) if (key.startsWith(`${host}\n`)) kept.delete(key);
});

export function readProgress(host: string | undefined, conversationId: string, identity: string) {
  if (!host) return null;
  const entry = kept.get(keyOf(host, conversationId));
  return entry?.identity === identity ? entry.progress : null;
}

export function keepProgress(
  host: string | undefined,
  conversationId: string,
  identity: string,
  progress: QuestionProgress,
) {
  if (host) kept.set(keyOf(host, conversationId), { identity, progress });
}

/** Once the answers are sent; a newer question's are left alone. */
export function clearProgress(host: string | undefined, conversationId: string, identity: string) {
  if (!host) return;
  const key = keyOf(host, conversationId);
  if (kept.get(key)?.identity === identity) kept.delete(key);
}
