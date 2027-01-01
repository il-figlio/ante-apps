// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

const openPrs = vi.fn(async (_cwd: string, _repo: string) => []);

vi.mock("./githubTasks", async () => {
  const actual = await vi.importActual<typeof import("./githubTasks")>("./githubTasks");
  return { ...actual, githubRepositories: vi.fn(async () => ["o/on", "o/off"]) };
});
vi.mock("./cleanup", async () => {
  const actual = await vi.importActual<typeof import("./cleanup")>("./cleanup");
  return {
    ...actual,
    cleanupOpenPrs: (cwd: string, repo: string) => openPrs(cwd, repo),
    cleanupLocal: vi.fn(async () => ({
      defaultBranch: "main",
      mergedBranches: [],
      goneBranches: [],
    })),
  };
});
vi.mock("../../source-control/model/worktrees", () => ({
  listWorktrees: vi.fn(async () => ({ worktrees: [] })),
}));

import { loadCleanup } from "./cleanupLoad";

describe("loadCleanup repo list", () => {
  beforeEach(() => {
    openPrs.mockClear();
    localStorage.setItem(
      "ante-desktop.inboxRepos",
      JSON.stringify({ disabled: ["o/off"], added: ["x/added"] }),
    );
  });

  it("skips switched-off repos and includes added ones", async () => {
    await loadCleanup([{ path: "/p" }]);
    const repos = openPrs.mock.calls.map((call) => call[1]).sort();
    expect(repos).toEqual(["o/on", "x/added"]);
  });
});
