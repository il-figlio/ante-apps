import { beforeEach, describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({
  gitCommit: vi.fn(),
  gitStageAll: vi.fn(),
  gitUnstageAll: vi.fn(),
  gitStageFile: vi.fn(),
  gitUnstageFile: vi.fn(),
}));
vi.mock("../../../platform/tauri/fs", async (original) => ({
  ...(await original<typeof import("../../../platform/tauri/fs")>()),
  ...git,
  notifyGitChanged: vi.fn(),
}));

import { failureReply } from "./afterSubmit";
import { mobileProjectGitAction, mobileProjectId, mobileProjectPaths } from "./mobileWorkspace";

const CWD = "/fixture/project";
vi.mock("../../antes/model/ante", async (original) => ({
  ...(await original<typeof import("../../antes/model/ante")>()),
  listAntes: () => [{ id: "a", mascot: "m", color: "c", projects: [CWD, "remote://host/project"] }],
}));

describe("RC4-F1: git actions wrap only what follows the point of no return", () => {
  const id = () => {
    expect(mobileProjectPaths()).toContain(CWD);
    return mobileProjectId(CWD);
  };
  beforeEach(() => {
    for (const fn of Object.values(git)) fn.mockReset();
  });

  it("rejects an unregistered remote project before Git runs", async () => {
    const remote = "remote://host/project";
    expect(mobileProjectPaths()).toContain(remote);
    await expect(mobileProjectGitAction(mobileProjectId(remote), undefined, { action: "commit", message: "Fix" })).rejects.toThrow(/Remote projects/);
    expect(git.gitCommit).not.toHaveBeenCalled();
  });

  it("nothing to commit is git's own coded failure, not an after-submit one", async () => {
    git.gitCommit.mockRejectedValue(new Error("nothing to commit, working tree clean"));
    const error = await mobileProjectGitAction(id(), undefined, { action: "commit", message: "Fix" }).catch((e: unknown) => e);
    expect(failureReply(error)).toEqual({ ok: false, error: "nothing to commit, working tree clean" });
  });
  it("single-step stage, unstage, stageAll and unstageAll failures stay coded", async () => {
    git.gitStageFile.mockRejectedValue(new Error("pathspec did not match"));
    git.gitUnstageFile.mockRejectedValue(new Error("pathspec did not match"));
    git.gitStageAll.mockRejectedValue(new Error("index.lock exists"));
    git.gitUnstageAll.mockRejectedValue(new Error("index.lock exists"));
    for (const params of [
      { action: "stage", paths: ["a.txt"] },
      { action: "unstage", paths: ["a.txt"] },
      { action: "stageAll" },
      { action: "unstageAll" },
    ]) {
      const error = await mobileProjectGitAction(id(), undefined, params).catch((e: unknown) => e);
      expect(failureReply(error), JSON.stringify(params)).not.toHaveProperty("afterSubmit");
    }
  });
  it("a multi-path stage that fails on the first path stays coded", async () => {
    git.gitStageFile.mockRejectedValue(new Error("bad path"));
    const error = await mobileProjectGitAction(id(), undefined, { action: "stage", paths: ["a", "b"] }).catch((e: unknown) => e);
    expect(failureReply(error)).toEqual({ ok: false, error: "bad path" });
    expect(git.gitStageFile).toHaveBeenCalledTimes(1);
  });
  it("a multi-path stage that fails after the first path is after-submit", async () => {
    git.gitStageFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("index.lock exists"));
    const error = await mobileProjectGitAction(id(), undefined, { action: "stage", paths: ["a", "b", "c"] }).catch((e: unknown) => e);
    expect(failureReply(error)).toEqual({ ok: false, error: "index.lock exists", afterSubmit: true });
    expect(git.gitStageFile).toHaveBeenCalledTimes(2);
  });
});
