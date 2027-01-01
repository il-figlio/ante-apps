/**
 * How long to wait before asking the host about a conversation again. A
 * hidden chat is asked less often, but while it works a new approval or
 * question must still show in the sidebar within about two seconds.
 */
export function remotePollDelay(state: {
  /** Requests failed in a row. */
  failed: number;
  busy: boolean;
  needsInput: boolean;
  visible: boolean;
}): number {
  if (state.failed)
    return Math.min(10_000, 750 * 2 ** Math.min(state.failed, 4));
  if (state.visible) return state.busy ? 750 : 3_000;
  // Already flagged as waiting; what is left to notice is the answer.
  if (state.needsInput) return 5_000;
  return state.busy ? 2_000 : 10_000;
}
