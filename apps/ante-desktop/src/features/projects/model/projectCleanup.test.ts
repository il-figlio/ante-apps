import { describe, expect, it, vi } from "vitest";
import type { Worktree } from "../../source-control/model/worktrees";
import {
  branchDeletable,
  branchSelectedByDefault,
  branchSummary,
  removableWorktree,
  riskyCleanupCount,
  runProjectCleanup,
  worktreeKeepReason,
  worktreeSelectedByDefault,
  worktreeTickable,
  type CleanupBranch,
} from "./projectCleanup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const PROJECT = "/work/app";

function tree(over: Partial<Worktree>): Worktree {
  return {
    path: "/work/app-worktrees/a",
    branch: "ante/a",
    head: "abc",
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

function branch(over: Partial<CleanupBranch>): CleanupBranch {
  return {
    name: "feat",
    merged: false,
    isDefault: false,
    isCurrent: false,
    upstream: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    aheadOfDefault: 0,
    checkedOutAt: null,
    ...over,
  };
}

describe("worktree safety defaults", () => {
  it("does not tick unpushed, detached, other-project or agent worktrees", () => {
    expect(worktreeSelectedByDefault(tree({ unpushed: 1 }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ unpushed: null }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ branch: null }), PROJECT)).toBe(false);
    expect(worktreeTickable(tree({ branch: null }))).toBe(false);
    expect(worktreeKeepReason(tree({ branch: null }))).toContain("detached");
    expect(
      worktreeSelectedByDefault(tree({}), PROJECT, ["/work/app-worktrees/a"]),
    ).toBe(false);
    expect(
      worktreeSelectedByDefault(tree({ branch: "ante/0123abcd-2" }), PROJECT),
    ).toBe(false);
    expect(worktreeSelectedByDefault(tree({ branch: "ante/orch-x1" }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ branch: "feature/x" }), PROJECT)).toBe(true);
  });
});

describe("worktree defaults", () => {
  it("selects clean worktrees and leaves dirty or unknown ones unticked", () => {
    expect(worktreeSelectedByDefault(tree({}), PROJECT)).toBe(true);
    expect(worktreeSelectedByDefault(tree({ dirty: true }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ dirty: null }), PROJECT)).toBe(false);
    // Clean for git, and `git worktree remove` deletes these without a word.
    expect(worktreeSelectedByDefault(tree({ ignored: [".env"] }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ submodules: ["lib"] }), PROJECT)).toBe(false);
    expect(worktreeSelectedByDefault(tree({ ignored: [], submodules: [] }), PROJECT)).toBe(true);
  });

  it("never offers the main copy, the project folder, locked or missing trees", () => {
    expect(removableWorktree(tree({ isMain: true, path: PROJECT }), PROJECT)).toBe(false);
    expect(removableWorktree(tree({ path: PROJECT }), PROJECT)).toBe(false);
    // The project is a folder in the worktree.
    expect(removableWorktree(tree({ path: PROJECT }), `${PROJECT}/packages/web`)).toBe(false);
    expect(removableWorktree(tree({ path: PROJECT }), `${PROJECT}-two`)).toBe(true);
    expect(removableWorktree(tree({ locked: true }), PROJECT)).toBe(false);
    expect(removableWorktree(tree({ missing: true }), PROJECT)).toBe(false);
    expect(removableWorktree(tree({ dirty: true }), PROJECT)).toBe(true);
  });
});

describe("branch defaults", () => {
  it("selects only merged branches, never the default or current one", () => {
    expect(branchSelectedByDefault(branch({ merged: true }))).toBe(true);
    expect(branchSelectedByDefault(branch({ merged: false }))).toBe(false);
    expect(branchSelectedByDefault(branch({ merged: true, isDefault: true }))).toBe(false);
    expect(branchSelectedByDefault(branch({ merged: true, isCurrent: true }))).toBe(false);
  });

  it("blocks default, current, and branches held by a worktree that stays", () => {
    expect(branchDeletable(branch({}), [])).toBe(true);
    expect(branchDeletable(branch({ isDefault: true }), [])).toBe(false);
    expect(branchDeletable(branch({ isCurrent: true }), [])).toBe(false);
    const held = branch({ checkedOutAt: "/work/app-worktrees/a" });
    expect(branchDeletable(held, ["/work/app-worktrees/a"])).toBe(false);
    expect(branchDeletable(held, [])).toBe(true);
  });

  it("summarises merge, upstream and ahead/behind state", () => {
    expect(branchSummary(branch({ merged: true }))).toBe("merged · no upstream");
    expect(
      branchSummary(branch({ upstream: "origin/feat", ahead: 2, behind: 1 })),
    ).toBe("not merged · origin/feat · 2 ahead · 1 behind");
    expect(
      branchSummary(branch({ merged: true, upstream: "origin/x", upstreamGone: true })),
    ).toBe("merged · origin/x (gone)");
    expect(branchSummary(branch({ aheadOfDefault: 3 }))).toBe(
      "not merged · no upstream · 3 commits only here",
    );
  });
});

describe("runProjectCleanup", () => {
  it("removes worktrees first, then branches, passing force only where asked", async () => {
    const calls: string[] = [];
    const ops = {
      removeWorktree: vi.fn(async (_cwd: string, path: string, force: boolean) => {
        calls.push(`wt:${path}:${force}`);
      }),
      deleteBranch: vi.fn(async (_cwd: string, name: string, force: boolean) => {
        calls.push(`br:${name}:${force}`);
      }),
    };
    const outcomes = await runProjectCleanup(
      PROJECT,
      {
        worktrees: [
          { path: "/t/a", branch: "a", force: false },
          { path: "/t/b", branch: "b", force: true },
        ],
        branches: [
          { name: "merged", force: false, tip: "1" },
          { name: "wip", force: true, tip: "2" },
        ],
      },
      ops,
    );
    expect(calls).toEqual([
      "wt:/t/a:false",
      "wt:/t/b:true",
      "br:merged:false",
      "br:wip:true",
    ]);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
  });

  it("looks again and keeps a worktree that holds more than was shown", async () => {
    const shown = tree({ path: "/t/a" });
    for (const now of [{ ignored: [".env"] }, { unseen: ["a.ipynb"] }, { dirty: true }, {}] as Partial<Worktree>[]) {
      const removeWorktree = vi.fn(async () => undefined);
      const [outcome] = await runProjectCleanup(
        PROJECT,
        { worktrees: [{ path: "/t/a", branch: "ante/a", force: false, shown }], branches: [] },
        { look: async () => [{ ...shown, ...now }], removeWorktree, deleteBranch: vi.fn() },
      );
      const same = !Object.keys(now).length;
      expect([outcome.ok, removeWorktree.mock.calls.length], JSON.stringify(now)).toEqual([same, same ? 1 : 0]);
    }
  });

  it("keeps going after a failure and reports it", async () => {
    const ops = {
      removeWorktree: vi.fn(async () => {
        throw new Error("This worktree has uncommitted or untracked changes.");
      }),
      deleteBranch: vi.fn(async () => undefined),
    };
    const outcomes = await runProjectCleanup(
      PROJECT,
      {
        worktrees: [{ path: "/t/a", branch: "a", force: false }],
        branches: [{ name: "merged", force: false, tip: "1" }],
      },
      ops,
    );
    expect(outcomes).toEqual([
      {
        kind: "worktree",
        label: "a",
        ok: false,
        error: "This worktree has uncommitted or untracked changes.",
      },
      { kind: "branch", label: "merged", ok: true },
    ]);
  });

  it("counts the rows that need the extra confirmation", () => {
    expect(
      riskyCleanupCount({
        worktrees: [
          { path: "/t/a", branch: "a", force: false },
          { path: "/t/b", branch: "b", force: true },
        ],
        branches: [{ name: "wip", force: true, tip: "2" }],
      }),
    ).toBe(2);
  });
});
