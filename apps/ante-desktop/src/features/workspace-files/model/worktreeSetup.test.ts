import { describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  applySetupEvent,
  approveSetupScript,
  type SetupEvent,
} from "./worktreeSetup";

const ev = (status: SetupEvent["status"], worktree = "/w"): SetupEvent => ({
  worktree,
  project: "/p",
  status,
  message: status,
  logPath: "/log",
});

describe("applySetupEvent", () => {
  it("replaces the notice for the same worktree", () => {
    const a = applySetupEvent([], ev("started"));
    const b = applySetupEvent(a, ev("failed"));
    expect(b).toHaveLength(1);
    expect(b[0].status).toBe("failed");
  });
  it("keeps other worktrees", () => {
    const a = applySetupEvent([ev("started", "/a")], ev("started", "/b"));
    expect(a.map((n) => n.worktree)).toEqual(["/a", "/b"]);
  });
});

describe("approveSetupScript", () => {
  it("sends the reviewed hash for that project and worktree", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await approveSetupScript({
      ...ev("needs-approval"),
      scriptPath: "/p/.ante/worktree-setup",
      scriptHash: "abc",
      preview: "#!/bin/sh",
    });
    expect(invoke).toHaveBeenCalledWith("worktree_setup_approve", {
      project: "/p",
      worktree: "/w",
      hash: "abc",
    });
  });
  it("refuses notices that are not awaiting approval", async () => {
    invoke.mockClear();
    await expect(approveSetupScript(ev("failed"))).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
