import { invokeGit } from "../../../platform/tauri/gitSettings";

export const STALE_PR_DAYS = 14;

export type CleanupPr = {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  mergeable: string;
  mergeStateStatus: string;
  updatedAt: string;
  author: string;
  checks: "passing" | "failing" | "pending" | "none";
  failingChecks: string[];
};

export type CleanupBranch = { name: string; sha: string };

export type CleanupLocal = {
  defaultBranch: string;
  mergedBranches: CleanupBranch[];
  goneBranches: CleanupBranch[];
};

export type CleanupWorktreeInfo = {
  path: string;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  missing: boolean;
  dirty: boolean | null;
  unpushed: number | null;
  /** Lost with it, and not seen by Git as changes: see `Worktree`. */
  ignored?: string[];
  submodules?: string[];
  unseen?: string[];
  sessionIds: string[];
};

export type CleanupPrItem = CleanupPr & { repo: string; projectPath: string };
export type CleanupBranchItem = {
  projectPath: string;
  name: string;
  defaultBranch: string;
};
export type CleanupWorktreeItem = {
  projectPath: string;
  path: string;
  branch: string;
  reason: "merged" | "gone";
  sessionCount: number;
  /** Files Git ignores and no build makes again. The question names them. */
  ignored: string[];
};

export type CleanupGroups = {
  conflicts: CleanupPrItem[];
  failing: CleanupPrItem[];
  stale: CleanupPrItem[];
  branches: CleanupBranchItem[];
  worktrees: CleanupWorktreeItem[];
};

export type CleanupGroupId = keyof CleanupGroups;

export const CLEANUP_GROUP_LABELS: Record<CleanupGroupId, string> = {
  conflicts: "Conflicts",
  failing: "Failing checks",
  stale: "Stale PRs",
  branches: "Merged branches",
  worktrees: "Leftover worktrees",
};

export function isConflicting(pr: CleanupPr): boolean {
  return pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
}

export function isFailing(pr: CleanupPr): boolean {
  return pr.checks === "failing";
}

export function isBehind(pr: CleanupPr): boolean {
  return pr.mergeStateStatus === "BEHIND";
}

export function isStalePr(
  pr: Pick<CleanupPr, "updatedAt">,
  now = Date.now(),
): boolean {
  const updated = Date.parse(pr.updatedAt);
  if (Number.isNaN(updated)) return false;
  return now - updated >= STALE_PR_DAYS * 86_400_000;
}

/**
 * Each PR lands in one group, by priority: conflicts, failing checks, stale.
 * Healthy, recently updated PRs are not listed.
 */
export function groupPrs(
  prs: readonly CleanupPrItem[],
  now = Date.now(),
): Pick<CleanupGroups, "conflicts" | "failing" | "stale"> {
  const groups = {
    conflicts: [] as CleanupPrItem[],
    failing: [] as CleanupPrItem[],
    stale: [] as CleanupPrItem[],
  };
  for (const pr of prs) {
    if (isConflicting(pr)) groups.conflicts.push(pr);
    else if (isFailing(pr)) groups.failing.push(pr);
    else if (isStalePr(pr, now)) groups.stale.push(pr);
  }
  const oldestFirst = (a: CleanupPr, b: CleanupPr) =>
    Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
  for (const list of Object.values(groups)) list.sort(oldestFirst);
  return groups;
}

/**
 * Clean worktrees whose branch is merged or whose upstream is gone. The main
 * checkout, dirty, locked, missing and unscanned worktrees are never listed,
 * and neither is a worktree with commits that exist on no remote.
 */
export function leftoverWorktrees(
  projectPath: string,
  worktrees: readonly CleanupWorktreeInfo[],
  local: Pick<CleanupLocal, "mergedBranches" | "goneBranches">,
): CleanupWorktreeItem[] {
  const merged = new Set(local.mergedBranches.map((b) => b.name));
  const gone = new Set(local.goneBranches.map((b) => b.name));
  const items: CleanupWorktreeItem[] = [];
  for (const tree of worktrees) {
    if (!canRemoveWorktree(tree)) continue;
    const branch = tree.branch!;
    const reason = merged.has(branch)
      ? "merged"
      : gone.has(branch)
        ? "gone"
        : null;
    if (!reason) continue;
    items.push({
      projectPath,
      path: tree.path,
      branch,
      reason,
      sessionCount: tree.sessionIds.length,
      ignored: tree.ignored ?? [],
    });
  }
  return items;
}

/** Guard for removing a worktree: clean only, never forced. */
export function canRemoveWorktree(tree: CleanupWorktreeInfo): boolean {
  return (
    !tree.isMain &&
    !tree.missing &&
    !tree.locked &&
    !tree.prunable &&
    tree.branch !== null &&
    tree.dirty === false &&
    !tree.unseen?.length &&
    !tree.submodules?.length &&
    (tree.unpushed ?? 0) === 0
  );
}

/** Looked at right before it is removed: whether it is still what the person was asked about. */
export function stillAsShown(
  item: CleanupWorktreeItem,
  tree: CleanupWorktreeInfo | undefined,
): boolean {
  return (
    !!tree &&
    canRemoveWorktree(tree) &&
    tree.branch === item.branch &&
    (tree.ignored ?? []).every((name) => item.ignored.includes(name))
  );
}

/** Merged local branches that no worktree has checked out. */
export function mergedBranchItems(
  projectPath: string,
  local: CleanupLocal,
  worktrees: readonly CleanupWorktreeInfo[],
): CleanupBranchItem[] {
  const checkedOut = new Set(
    worktrees.map((tree) => tree.branch).filter((b): b is string => !!b),
  );
  return local.mergedBranches
    .filter((branch) => !checkedOut.has(branch.name))
    .map((branch) => ({
      projectPath,
      name: branch.name,
      defaultBranch: local.defaultBranch,
    }));
}

/** Guard for "Fix with Ante agent": same-repo PRs that are conflicting or failing. */
export function canFixPr(pr: CleanupPr): boolean {
  return !pr.isCrossRepository && (isConflicting(pr) || isFailing(pr));
}

export function fixPrompt(pr: CleanupPr): string {
  const problems: string[] = [];
  if (isConflicting(pr)) {
    problems.push(
      `Resolve the merge conflicts between this branch (${pr.headRefName}) and the base branch (${pr.baseRefName}). Fetch origin, then merge or rebase origin/${pr.baseRefName} into the branch and resolve each conflict, keeping the intent of both sides.`,
    );
  }
  if (isFailing(pr)) {
    const names = pr.failingChecks.length
      ? ` Failing checks: ${pr.failingChecks.join(", ")}.`
      : "";
    problems.push(
      `Fix the failing CI checks.${names} Reproduce the failures locally and fix the cause.`,
    );
  }
  return [
    `Pull request #${pr.number}: ${pr.title}`,
    pr.url,
    "",
    ...problems,
    "",
    "Then run the project's tests and commit the result locally.",
    "Do NOT push, force-push, or open or modify the pull request. I will review and push myself.",
  ].join("\n");
}

export type CleanupData = {
  groups: CleanupGroups;
  errors: string[];
};

export function emptyGroups(): CleanupGroups {
  return { conflicts: [], failing: [], stale: [], branches: [], worktrees: [] };
}

export const cleanupOpenPrs = (cwd: string, repo: string) =>
  invokeGit<CleanupPr[]>("cleanup_open_prs", { cwd, repo });
export const cleanupClosePr = (cwd: string, repo: string, number: number) =>
  invokeGit<void>("cleanup_close_pr", { cwd, repo, number });
export const cleanupLocal = (cwd: string) =>
  invokeGit<CleanupLocal>("cleanup_local", { cwd });
export const cleanupDeleteBranch = (cwd: string, branch: string) =>
  invokeGit<void>("cleanup_delete_branch", { cwd, branch });
export const cleanupPrepareBranch = (
  cwd: string,
  branch: string,
  expectedSha?: string,
) =>
  invokeGit<boolean>("cleanup_prepare_branch", {
    cwd,
    branch,
    expectedSha: expectedSha || null,
  });

export type FixTreeChoice =
  | { kind: "reuse"; path: string }
  | { kind: "create" }
  | { kind: "error"; message: string };

/**
 * Where "Fix with Ante agent" may run. The main checkout is never used; a
 * branch checked out there is an error, one checked out in another worktree
 * is reused, otherwise a new worktree is created.
 */
export function chooseFixTree(
  branch: string,
  trees: readonly { path: string; branch: string | null; isMain: boolean; missing: boolean }[],
): FixTreeChoice {
  const holders = trees.filter((tree) => tree.branch === branch && !tree.missing);
  if (holders.some((tree) => tree.isMain)) {
    return {
      kind: "error",
      message: `${branch} is checked out in the main checkout. Switch it to another branch first; the fix runs in its own worktree.`,
    };
  }
  const other = holders[0];
  return other ? { kind: "reuse", path: other.path } : { kind: "create" };
}
