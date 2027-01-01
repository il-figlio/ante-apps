import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("../../../platform/tauri/fs", () => ({
  invokeWorkspace: vi.fn(),
  notifyGitChanged: vi.fn(),
  resolveProjectLocation: vi.fn(),
}));

import { createWorktree } from "../../source-control/model/worktrees";
import { parallelBranchName } from "./parallelGroup";

describe("parallel worktree creation", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async (_cmd: string, args: { branch: string }) => ({
      path: `/wt/${args.branch}`,
      branch: args.branch,
    }));
  });
  it("calls git_worktree_create from HEAD for a new branch", async () => {
    const branch = parallelBranchName("abcdef12-0000", 3);
    const tree = await createWorktree("/repo", branch, "HEAD", false);
    expect(invoke).toHaveBeenCalledWith("git_worktree_create", {
      cwd: "/repo",
      branch: "ante/abcdef12-3",
      base: "HEAD",
      existing: false,
    });
    expect(tree.branch).toBe("ante/abcdef12-3");
  });
});
