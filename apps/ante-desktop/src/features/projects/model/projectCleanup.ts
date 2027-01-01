import { previousAgentBranch } from "../../../shared/lib/desktopUpgrade";
import { invokeGit } from "../../../platform/tauri/gitSettings";
import { isEqualOrInside } from "../../../shared/lib/paths";
import { sameProjectPath } from "./recents";
import {
  listWorktrees,
  removeWorktree,
  worktreeHoldsMore,
  type Worktree,
} from "../../source-control/model/worktrees";
import { notifyGitChanged } from "../../../platform/tauri/fs";

/** One local branch, as `project_cleanup_branches` reports it. */
export type CleanupBranch = {
  name: string;
  /** The commit it points at. */
  tip: string;
  /** Fully merged into the default branch, so `git branch -d` accepts it. */
  merged: boolean;
  isDefault: boolean;
  isCurrent: boolean;
  upstream: string | null;
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  aheadOfDefault: number;
  checkedOutAt: string | null;
};

export type BranchCleanup = {
  defaultBranch: string | null;
  branches: CleanupBranch[];
};

export type ProjectCleanupScan = {
  /** Null when the folder is not a git repository. */
  worktrees: Worktree[] | null;
  branches: BranchCleanup | null;
};

/** Read-only look at what removing the project could clean up. */
export async function scanProjectCleanup(
  cwd: string,
): Promise<ProjectCleanupScan> {
  const [trees, branches] = await Promise.all([
    listWorktrees(cwd).then(
      (result) => result.worktrees,
      () => null,
    ),
    invokeGit<BranchCleanup>("project_cleanup_branches", { cwd }).catch(
      () => null,
    ),
  ]);
  return { worktrees: trees, branches };
}

/** A worktree the dialog can offer to remove. The main copy never is, nor one that holds the project's own folder. */
export function removableWorktree(tree: Worktree, projectPath: string): boolean {
  return (
    !tree.isMain &&
    !tree.locked &&
    !tree.missing &&
    !isEqualOrInside(projectPath, tree.path)
  );
}

/** Parallel branches are `ante/<8 hex>-<n>`; orchestration ones `ante/orch-*`. */
const AGENT_BRANCH = /^ante\/(?:[0-9a-f]{8}-\d+|orch-.+)$/;

/** Detached HEAD: `removal_target` always refuses these, so they are never ticked. */
export function worktreeTickable(tree: Worktree): boolean {
  return tree.branch !== null;
}

/**
 * Why a worktree is shown but not ticked by default (or not tickable at all),
 * or null when it is an ordinary candidate.
 */
export function worktreeKeepReason(
  tree: Worktree,
  otherProjectPaths: readonly string[] = [],
): string | null {
  if (tree.branch === null) return "detached — remove manually";
  if (otherProjectPaths.some((path) => isEqualOrInside(path, tree.path))) {
    return "open as another project";
  }
  if (AGENT_BRANCH.test(tree.branch) || previousAgentBranch(tree.branch)) {
    return "may belong to a Parallel or Delegate run";
  }
  return null;
}

/**
 * Only clean worktrees with nothing unpushed and no ignored files that would be lost, on a branch, that are not
 * another open project or an agent run's worktree are ticked by default.
 */
export function worktreeSelectedByDefault(
  tree: Worktree,
  projectPath: string,
  otherProjectPaths: readonly string[] = [],
): boolean {
  return (
    removableWorktree(tree, projectPath) &&
    tree.dirty === false &&
    tree.unpushed === 0 &&
    !tree.ignored?.length &&
    !tree.submodules?.length &&
    !tree.unseen?.length &&
    tree.branch !== null &&
    worktreeKeepReason(tree, otherProjectPaths) === null
  );
}

/**
 * Whether a branch row can be ticked. The default and current branches are
 * never offered, and a branch checked out in a worktree that stays can not
 * be deleted (git refuses).
 */
export function branchDeletable(
  branch: CleanupBranch,
  keptWorktreePaths: readonly string[],
): boolean {
  if (branch.isDefault || branch.isCurrent) return false;
  if (branch.checkedOutAt == null) return true;
  return !keptWorktreePaths.some((path) =>
    sameProjectPath(path, branch.checkedOutAt!),
  );
}

/** Only fully merged branches are deleted by default. */
export function branchSelectedByDefault(branch: CleanupBranch): boolean {
  return branch.merged && !branch.isDefault && !branch.isCurrent;
}

/** One-line state for a branch row: "merged", "not merged", upstream, ahead/behind. */
export function branchSummary(branch: CleanupBranch): string {
  const parts = [branch.merged ? "merged" : "not merged"];
  if (branch.upstream) {
    parts.push(branch.upstreamGone ? `${branch.upstream} (gone)` : branch.upstream);
    if (branch.ahead > 0) parts.push(`${branch.ahead} ahead`);
    if (branch.behind > 0) parts.push(`${branch.behind} behind`);
  } else {
    parts.push("no upstream");
    if (!branch.merged && branch.aheadOfDefault > 0) {
      parts.push(
        `${branch.aheadOfDefault} commit${branch.aheadOfDefault === 1 ? "" : "s"} only here`,
      );
    }
  }
  return parts.join(" · ");
}

export type CleanupSelection = {
  /** Worktrees to remove. `force` discards uncommitted changes. */
  worktrees: {
    path: string;
    branch: string | null;
    force: boolean;
    /** As the person saw it. */
    shown?: Worktree;
  }[];
  /** Local branches to delete. `force` is `git branch -D`. */
  branches: { name: string; force: boolean; tip: string }[];
};

/** Rows that need the second, explicit confirmation. */
export function riskyCleanupCount(selection: CleanupSelection): number {
  return (
    selection.worktrees.filter((tree) => tree.force).length +
    selection.branches.filter((branch) => branch.force).length
  );
}

export type CleanupOutcome = {
  kind: "worktree" | "branch";
  label: string;
  ok: boolean;
  error?: string;
};

type CleanupOps = {
  /** The worktrees as they are now. */
  look?: (cwd: string) => Promise<readonly Worktree[]>;
  removeWorktree: (
    cwd: string,
    path: string,
    force: boolean,
  ) => Promise<unknown>;
  /** Forced only while the branch is still at `tip`. */
  deleteBranch: (cwd: string, branch: string, force: boolean, tip: string) => Promise<void>;
};

const defaultOps: CleanupOps = {
  look: async (cwd) => (await listWorktrees(cwd)).worktrees,
  // Conversations that ran in the worktree stay, attached to the project.
  removeWorktree: (cwd, path, force) => removeWorktree(cwd, path, force, true),
  deleteBranch: async (cwd, branch, force, tip) => {
    await invokeGit<void>("project_cleanup_delete_branch", {
      cwd,
      branch,
      force,
      tip,
    });
    notifyGitChanged();
  },
};

/**
 * Remove the selected worktrees, then delete the selected branches (a branch
 * can only go once its worktree is gone). Local only: no remote is contacted.
 * One failure does not stop the rest.
 */
export async function runProjectCleanup(
  cwd: string,
  selection: CleanupSelection,
  ops: CleanupOps = defaultOps,
): Promise<CleanupOutcome[]> {
  const outcomes: CleanupOutcome[] = [];
  const failed = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  for (const tree of selection.worktrees) {
    const label = tree.branch ?? tree.path;
    try {
      const { shown } = tree;
      if (shown && ops.look) {
        const now = (await ops.look(cwd)).find((entry) => sameProjectPath(entry.path, tree.path));
        if (now && worktreeHoldsMore(shown, now))
          throw new Error("It changed since the list was made, so it was kept. Look at it again.");
      }
      await ops.removeWorktree(cwd, tree.path, tree.force);
      outcomes.push({ kind: "worktree", label, ok: true });
    } catch (error) {
      outcomes.push({ kind: "worktree", label, ok: false, error: failed(error) });
    }
  }
  for (const branch of selection.branches) {
    try {
      await ops.deleteBranch(cwd, branch.name, branch.force, branch.tip);
      outcomes.push({ kind: "branch", label: branch.name, ok: true });
    } catch (error) {
      outcomes.push({
        kind: "branch",
        label: branch.name,
        ok: false,
        error: failed(error),
      });
    }
  }
  return outcomes;
}
