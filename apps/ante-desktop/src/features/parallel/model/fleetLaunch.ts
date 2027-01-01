import { gitBranches, type GitBranches } from "../../../platform/tauri/fs";
import type { FleetMode } from "./fleetMode";

/** Mirror the root used by ParallelController.start. A placed Swarm checks its own host. */
export function needsLocalWorktrees(mode: FleetMode, councilEdits: boolean): boolean {
  return mode.kind === "parallel" ||
    (mode.kind === "swarm" && !mode.placement) ||
    (mode.kind === "council" && councilEdits);
}

const missingGit = "Open a Git project with a commit to use worktrees.";
const missingHead = "Make a first commit on this branch to use worktrees.";

/** A checkout can have a named branch before its first commit. Detached HEAD is valid. */
export function worktreeProblem(branches: GitBranches | null): string | undefined {
  if (!branches || !Array.isArray(branches.branches)) return missingGit;
  if (branches.detached || branches.branches.some(branch =>
    branch.current || (!branch.remote && branch.name === branches.current),
  )) return;
  return missingHead;
}

/** Refresh at Send as a checkout can change while the composer is open. */
export async function checkFleetProject(cwd: string): Promise<string | undefined> {
  if (!cwd || cwd === "~") return missingGit;
  try {
    return worktreeProblem(await gitBranches(cwd));
  } catch {
    return missingGit;
  }
}

/** Keep partial-creation notices. A retry can otherwise leave unexpected worktrees behind. */
export function fleetLaunchFailure(name: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const made = message.match(/\(\d+ of \d+ (?:worktrees|sessions) were created[^)]*\)$/)?.[0];
  const reason = /not a git repository/i.test(message) ? missingGit
    : /(?:invalid reference|bad revision|unknown revision|ambiguous argument).*HEAD/i.test(message) ? missingHead
      : undefined;
  if (reason) return made ? `${reason} ${made}` : reason;
  return `Could not start the ${name}. ${message}`;
}
