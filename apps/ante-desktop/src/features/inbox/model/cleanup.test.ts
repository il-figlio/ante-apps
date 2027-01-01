import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  canFixPr,
  canRemoveWorktree,
  fixPrompt,
  groupPrs,
  isStalePr,
  leftoverWorktrees,
  mergedBranchItems,
  stillAsShown,
  type CleanupPrItem,
  type CleanupWorktreeInfo,
  chooseFixTree,
} from "./cleanup";

const NOW = Date.parse("2026-11-11T00:00:00Z");

function pr(over: Partial<CleanupPrItem>): CleanupPrItem {
  return {
    number: 1,
    title: "t",
    url: "https://github.com/o/r/pull/1",
    headRefName: "feat/x",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    isDraft: false,
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-11-10T00:00:00Z",
    author: "a",
    checks: "passing",
    failingChecks: [],
    repo: "o/r",
    projectPath: "/p",
    ...over,
  };
}

function tree(over: Partial<CleanupWorktreeInfo>): CleanupWorktreeInfo {
  return {
    path: "/wt/a",
    branch: "feat/a",
    isMain: false,
    locked: false,
    prunable: false,
    missing: false,
    dirty: false,
    unpushed: 0,
    sessionIds: [],
    ...over,
  };
}

describe("groupPrs", () => {
  it("assigns each PR to one group by priority and skips healthy PRs", () => {
    const groups = groupPrs(
      [
        pr({ number: 1, mergeable: "CONFLICTING", checks: "failing" }),
        pr({ number: 2, checks: "failing" }),
        pr({ number: 3, updatedAt: "2026-10-01T00:00:00Z" }),
        pr({ number: 4 }),
        pr({ number: 5, mergeStateStatus: "DIRTY" }),
      ],
      NOW,
    );
    expect(groups.conflicts.map((p) => p.number).sort()).toEqual([1, 5]);
    expect(groups.failing.map((p) => p.number)).toEqual([2]);
    expect(groups.stale.map((p) => p.number)).toEqual([3]);
  });

  it("flags stale at exactly 14 days and ignores bad dates", () => {
    expect(isStalePr({ updatedAt: "2026-10-28T00:00:00Z" }, NOW)).toBe(true);
    expect(isStalePr({ updatedAt: "2026-10-29T00:00:00Z" }, NOW)).toBe(false);
    expect(isStalePr({ updatedAt: "" }, NOW)).toBe(false);
  });
});

describe("fix guards and prompt", () => {
  it("only offers fix for same-repo conflicting or failing PRs", () => {
    expect(canFixPr(pr({ mergeable: "CONFLICTING" }))).toBe(true);
    expect(canFixPr(pr({ checks: "failing" }))).toBe(true);
    expect(canFixPr(pr({}))).toBe(false);
    expect(
      canFixPr(pr({ mergeable: "CONFLICTING", isCrossRepository: true })),
    ).toBe(false);
  });

  it("tells the agent to commit locally and never push", () => {
    const text = fixPrompt(
      pr({ mergeable: "CONFLICTING", checks: "failing", failingChecks: ["build"] }),
    );
    expect(text).toContain("origin/main");
    expect(text).toContain("build");
    expect(text).toMatch(/commit/i);
    expect(text).toMatch(/Do NOT push/);
  });
});

describe("worktree guards", () => {
  it("never removes dirty, main, locked, missing or unpushed worktrees", () => {
    expect(canRemoveWorktree(tree({}))).toBe(true);
    expect(canRemoveWorktree(tree({ dirty: true }))).toBe(false);
    expect(canRemoveWorktree(tree({ dirty: null }))).toBe(false);
    expect(canRemoveWorktree(tree({ isMain: true }))).toBe(false);
    expect(canRemoveWorktree(tree({ locked: true }))).toBe(false);
    expect(canRemoveWorktree(tree({ missing: true }))).toBe(false);
    expect(canRemoveWorktree(tree({ unpushed: 2 }))).toBe(false);
    expect(canRemoveWorktree(tree({ branch: null }))).toBe(false);
    expect(canRemoveWorktree(tree({ unseen: ["results.ipynb"] }))).toBe(false);
    expect(canRemoveWorktree(tree({ submodules: ["lib"] }))).toBe(false);
  });

  it("looks again: only the worktree that was shown is removed", () => {
    const local = { mergedBranches: [{ name: "feat/a", sha: "1" }], goneBranches: [] };
    const [item] = leftoverWorktrees("/p", [tree({ ignored: [".env"] })], local);
    expect(item.ignored).toEqual([".env"]);
    expect(stillAsShown(item, tree({ ignored: [".env"] }))).toBe(true);
    expect(stillAsShown(item, tree({}))).toBe(true);
    for (const now of [undefined, tree({ ignored: [".env", "data.db"] }), tree({ unseen: ["x"] }), tree({ dirty: true }), tree({ branch: "other" })])
      expect(stillAsShown(item, now)).toBe(false);
  });

  it("lists clean worktrees whose branch is merged or gone", () => {
    const local = {
      mergedBranches: [{ name: "feat/a", sha: "1" }],
      goneBranches: [{ name: "feat/b", sha: "2" }],
    };
    const items = leftoverWorktrees(
      "/p",
      [
        tree({}),
        tree({ path: "/wt/b", branch: "feat/b", sessionIds: ["s"] }),
        tree({ path: "/wt/c", branch: "feat/c" }),
        tree({ path: "/wt/d", branch: "feat/a", dirty: true }),
      ],
      local,
    );
    expect(items.map((i) => [i.path, i.reason, i.sessionCount])).toEqual([
      ["/wt/a", "merged", 0],
      ["/wt/b", "gone", 1],
    ]);
  });

  it("hides merged branches that a worktree has checked out", () => {
    const items = mergedBranchItems(
      "/p",
      {
        defaultBranch: "main",
        mergedBranches: [
          { name: "a", sha: "1" },
          { name: "b", sha: "2" },
        ],
        goneBranches: [],
      },
      [tree({ branch: "b" })],
    );
    expect(items.map((i) => i.name)).toEqual(["a"]);
  });
});

describe("chooseFixTree", () => {
  const tree = (path: string, branch: string | null, isMain = false) => ({
    path,
    branch,
    isMain,
    missing: false,
  });
  it("never uses the main checkout", () => {
    const choice = chooseFixTree("feat/x", [tree("/p", "feat/x", true)]);
    expect(choice.kind).toBe("error");
  });
  it("reuses another worktree or creates one", () => {
    expect(chooseFixTree("feat/x", [tree("/p", "main", true), tree("/w", "feat/x")])).toEqual({
      kind: "reuse",
      path: "/w",
    });
    expect(chooseFixTree("feat/x", [tree("/p", "main", true)])).toEqual({ kind: "create" });
  });
});
