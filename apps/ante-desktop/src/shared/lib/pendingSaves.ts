export type PendingSave = {
  /** Saves now, and rejects when it cannot. */
  flush: () => Promise<unknown>;
  /**
   * What the person wrote that is not saved at this moment. Quitting asks about each `text` that no question has
   * covered yet, so this has to name all of it, and say in `text` where it belongs. `what` is said in that question.
   */
  unsaved: () => { what: string; text: string }[];
};

/**
 * Editors that save after a pause register here, so quitting or closing the
 * window can wait for what was typed last.
 */
const pending = new Set<PendingSave>();

export function registerPendingSave(save: PendingSave): () => void {
  pending.add(save);
  return () => {
    pending.delete(save);
  };
}

/** Everything that is not saved now, by its text. */
export function unsavedTexts(): Map<string, string> {
  return new Map([...pending].flatMap((save) => save.unsaved().map(({ what, text }) => [text, what] as const)));
}

/** Runs every flush, even after one fails, then reports the first failure. */
export async function flushPendingSaves(): Promise<void> {
  const results = await Promise.allSettled([...pending].map(async ({ flush }) => flush()));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}
