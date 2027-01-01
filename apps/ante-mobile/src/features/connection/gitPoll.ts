/** Pure polling for a long git action (no React Native imports, so it is unit-testable). */
/** Between asks while a git action is still running on the desktop. */
export const GIT_POLL_DELAY_MS = 2000;
/** How long the phone keeps asking before it says so (the action may still finish on the desktop). */
export const GIT_POLL_LIMIT_MS = 10 * 60 * 1000;
export const GIT_STILL_RUNNING =
  "The desktop is still running this git action. It may still finish there; check the desktop before trying again.";

/**
 * Asks again (same command ID) while the desktop answers `{pending: true}`, waiting between asks,
 * and stops after `limitMs` with a truthful error rather than spinning forever (RC-F1).
 */
export async function pollGitAction<T extends { pending?: boolean }>(
  ask: () => Promise<T>,
  { delayMs = GIT_POLL_DELAY_MS, limitMs = GIT_POLL_LIMIT_MS, now = Date.now, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) } = {},
): Promise<T> {
  const deadline = now() + limitMs;
  for (;;) {
    const result = await ask();
    if (!result.pending) return result;
    if (now() + delayMs > deadline) throw new Error(GIT_STILL_RUNNING);
    await sleep(delayMs);
  }
}
