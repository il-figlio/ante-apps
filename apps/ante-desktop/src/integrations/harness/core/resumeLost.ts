import type { HarnessEvent } from "./types";

/**
 * The agent did not give the earlier conversation back. Without an answer it may still have it: then the turn fails, its
 * ID is kept and sending again tries once more. Otherwise a new one starts, and the chat says so, since the agent knows
 * nothing of what is above.
 */
export function resumeLost(agent: string, error: unknown, emit: (event: HarnessEvent) => void): void {
  const why = error instanceof Error ? error.message : String(error);
  if (/timed out/i.test(why))
    throw new Error(`${agent} did not answer in time when it was asked for the previous conversation. Send again to retry.`);
  emit({ type: "status", text: `${agent} could not restore the previous conversation — starting a new session.` });
}
