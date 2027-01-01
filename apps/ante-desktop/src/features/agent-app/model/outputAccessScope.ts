import type { AgentAppAccessScope } from "./agentApp";

/** What the agent-app host knows about a session when it asks for its scope. */
export type AccessScopeFacts = {
  sessionId: string;
  /** False when the session is not in memory. */
  known: boolean;
  isAnte: boolean;
  isHabitRun: boolean;
  /** The thread enabled app access with /operator. */
  operatorThread: boolean;
  /** Policy "always" for an Ante-harness session: full access, as before J. */
  alwaysAnte: boolean;
  /** Recorded when the current turn's grant was decided (output access). */
  turnScope?: AgentAppAccessScope;
  /** Live lookup: the launcher still exists and had app access. */
  launcherHasAccess: () => boolean;
};

/** Sessions started through the app CLI are named `app-<caller>-<request>`. */
export function isLaunchedSessionId(id: string): boolean {
  return id.startsWith("app-");
}

/**
 * The scope of an app call (J-D4). Fails closed: a turn granted output access
 * stays output for as long as that grant lives, even when its launcher has
 * gone since, and a launched session that is not itself an agent, habit run
 * or /operator thread is output-only whether or not its launcher is found.
 */
export function decideAccessScope(facts: AccessScopeFacts): AgentAppAccessScope {
  if (facts.turnScope === "output") return "output";
  if (facts.isAnte || facts.isHabitRun) return "full";
  const launched = isLaunchedSessionId(facts.sessionId);
  if (!facts.known) return launched ? "output" : "full";
  if (facts.operatorThread || facts.alwaysAnte) return "full";
  if (launched) return "output";
  return facts.launcherHasAccess() ? "output" : "full";
}
