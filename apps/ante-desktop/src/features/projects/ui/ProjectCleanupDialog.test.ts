// @vitest-environment happy-dom

import { invoke } from "@tauri-apps/api/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectCleanupDialog } from "./ProjectCleanupDialog";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => path,
}));

const PROJECT = "/work/app";

const trees = [
  { path: PROJECT, branch: "main", head: "a", isMain: true, locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, sessionIds: [] },
  { path: "/work/app-wt/clean", branch: "ante/clean", head: "b", isMain: false, locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, sessionIds: [] },
  { path: "/work/app-wt/dirty", branch: "ante/dirty", head: "c", isMain: false, locked: false, prunable: false, missing: false, dirty: true, unpushed: 2, sessionIds: [] },
];

const branch = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  tip: `tip-of-${name}`,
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
});

let root: Root;
let container: HTMLDivElement;
let calls: [string, unknown][];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = [];
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((async (command: string, args: unknown) => {
    calls.push([command, args]);
    if (command === "git_worktrees") return { worktrees: trees, defaultRoot: "/work/app-wt" };
    if (command === "project_cleanup_branches") {
      return {
        defaultBranch: "main",
        branches: [
          branch("main", { merged: true, isDefault: true, isCurrent: true }),
          branch("done", { merged: true, upstream: "origin/done" }),
          branch("wip", { aheadOfDefault: 2 }),
          branch("ante/clean", { merged: true, checkedOutAt: "/work/app-wt/clean" }),
          branch("ante/dirty", { checkedOutAt: "/work/app-wt/dirty" }),
        ],
      };
    }
    if (command === "session_list_by_project") return [{ id: "s1" }];
    return undefined;
  }) as never);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const boxes = () =>
  Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
const box = (label: string) => boxes().find((b) => b.getAttribute("aria-label") === label)!;
const button = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent === text,
  )!;

/** The window: asks about unsaved files, then lets the dialog clean up. */
const removes = () => vi.fn(async (_sessions: string, cleanUp?: () => Promise<boolean>) => (cleanUp ? await cleanUp() : true));

async function open(onConfirm: ReturnType<typeof vi.fn> = removes()) {
  await act(async () => {
    root.render(
      createElement(ProjectCleanupDialog, {
        name: "app",
        path: PROJECT,
        onCancel: vi.fn(),
        onConfirm,
      }),
    );
  });
  await act(async () => {});
  return onConfirm;
}

describe("ProjectCleanupDialog", () => {
  it("says why the project was not removed, and can be tried again", async () => {
    const onConfirm = vi.fn(async () => {
      throw new Error("2 of 3 conversations could not be archived");
    });
    await open(onConfirm);
    const alert = () => [...document.querySelectorAll('[role="alert"]')].map((item) => item.textContent).join();
    for (let times = 1; times <= 2; times++) {
      await act(async () => button("Remove project").click());
      expect(onConfirm).toHaveBeenCalledTimes(times);
      expect(alert()).toContain("The project was not removed. 2 of 3 conversations could not be archived");
      expect(button("Remove project").disabled).toBe(false);
    }
  });

  it("keeps a worktree that got more after the list was made", async () => {
    await open();
    const now = trees.map((tree) => (tree.branch === "ante/clean" ? { ...tree, unseen: ["results.ipynb"] } : tree));
    const before = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((async (command: string, args: never) =>
      command === "git_worktrees" ? { worktrees: now, defaultRoot: "/work/app-wt" } : before(command, args)) as never);
    calls = [];
    await act(async () => button("Remove project").click());
    await act(async () => {});
    expect(calls.filter(([command]) => command === "git_worktree_remove")).toEqual([]);
    expect(document.body.textContent).toContain("so it was kept");
  });

  it("lists worktrees, branches and sessions with safe defaults", async () => {
    await open();
    expect(box("ante/clean").checked).toBe(true);
    expect(box("ante/dirty").checked).toBe(false);
    expect(document.body.textContent).toContain("uncommitted changes");
    expect(box("done").checked).toBe(true);
    expect(box("wip").checked).toBe(false);
    expect(box("main").disabled).toBe(true);
    expect(box("main").checked).toBe(false);
    expect(document.body.textContent).toContain("1 saved conversation.");
    const archive = document.querySelector<HTMLInputElement>('input[type="radio"]')!;
    expect(archive.checked).toBe(true);
  });

  it("names the ignored files and submodules that would go, and does not tick those worktrees", async () => {
    const clean = trees[1];
    const more = [
      { ...clean, path: "/work/app-wt/env", branch: "ante/env", ignored: [".env", "data/local.sqlite"] },
      { ...clean, path: "/work/app-wt/sub", branch: "ante/sub", submodules: ["lib"] },
    ];
    trees.push(...more);
    try {
      await open();
      expect([box("ante/clean").checked, box("ante/env").checked, box("ante/sub").checked]).toEqual([true, false, false]);
      expect(document.body.textContent).toContain("ignored files: .env, data/local.sqlite");
      expect(document.body.textContent).toContain("submodules not checked: lib");
      expect(document.body.textContent).toContain("Files Git ignores, such as .env or a local database, are deleted with it.");
    } finally {
      trees.splice(-more.length);
    }
  });

  it("does not tick other projects, unpushed or detached worktrees", async () => {
    trees.push(
      { path: "/work/other", branch: "feat/o", head: "d", isMain: false, locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, sessionIds: [] },
      { path: "/work/unp", branch: "feat/u", head: "e", isMain: false, locked: false, prunable: false, missing: false, dirty: false, unpushed: 3, sessionIds: [] },
      { path: "/work/det", branch: null, head: "f", isMain: false, locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, sessionIds: [] },
    );
    try {
      await act(async () => {
        root.render(
          createElement(ProjectCleanupDialog, {
            name: "app",
            path: PROJECT,
            otherProjectPaths: ["/work/other"],
            onCancel: vi.fn(),
            onConfirm: vi.fn(),
          }),
        );
      });
      await act(async () => {});
      expect(box("ante/clean").checked).toBe(true);
      expect(box("feat/o").checked).toBe(false);
      expect(box("feat/u").checked).toBe(false);
      expect(box("(detached)").checked).toBe(false);
      expect(box("(detached)").disabled).toBe(true);
      expect(document.body.textContent).toContain("detached — remove manually");
      expect(document.body.textContent).toContain("open as another project");
    } finally {
      trees.length = 3;
    }
  });

  it("removes only the defaults with git branch -d semantics and no force", async () => {
    const onConfirm = await open();
    await act(async () => button("Remove project").click());
    await act(async () => {});
    const removed = calls.filter(([c]) => c === "git_worktree_remove").map(([, a]) => a);
    expect(removed).toEqual([
      { cwd: PROJECT, path: "/work/app-wt/clean", force: false, keepSessions: true },
    ]);
    const deleted = calls
      .filter(([c]) => c === "project_cleanup_delete_branch")
      .map(([, a]) => a);
    expect(deleted).toEqual([
      { cwd: PROJECT, branch: "done", force: false, tip: "tip-of-done" },
      { cwd: PROJECT, branch: "ante/clean", force: false, tip: "tip-of-ante/clean" },
    ]);
    expect(onConfirm).toHaveBeenCalledWith("archive", expect.any(Function));
  });

  it("asks twice before forcing a dirty worktree or an unmerged branch", async () => {
    const onConfirm = await open();
    await act(async () => box("ante/dirty").click());
    await act(async () => box("wip").click());
    await act(async () => button("Remove project").click());
    expect(document.body.textContent).toContain("cannot be undone");
    expect(calls.some(([c]) => c === "git_worktree_remove")).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => button("Discard and remove").click());
    await act(async () => {});
    const forced = calls
      .filter(([c]) => c === "git_worktree_remove")
      .map(([, a]) => (a as { path: string; force: boolean }))
      .map((a) => [a.path, a.force]);
    expect(forced).toContainEqual(["/work/app-wt/dirty", true]);
    expect(
      calls.filter(([c]) => c === "project_cleanup_delete_branch").map(([, a]) => a),
    ).toContainEqual({ cwd: PROJECT, branch: "wip", force: true, tip: "tip-of-wip" });
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("keeps the project when cleanup fails and offers to remove it anyway", async () => {
    vi.mocked(invoke).mockImplementation((async (command: string, args: unknown) => {
      calls.push([command, args]);
      if (command === "git_worktrees") return { worktrees: trees, defaultRoot: "" };
      if (command === "project_cleanup_branches") return { defaultBranch: "main", branches: [] };
      if (command === "git_worktree_remove") throw new Error("Close the terminals first.");
      return [];
    }) as never);
    const onConfirm = await open();
    await act(async () => button("Remove project").click());
    await act(async () => {});
    expect(await onConfirm.mock.results[0].value).toBe(false);
    expect(document.body.textContent).toContain("Close the terminals first.");
    await act(async () => button("Remove project anyway").click());
    expect(onConfirm).toHaveBeenLastCalledWith("archive");
  });

  it("removes nothing when the question about unsaved files is answered with Cancel", async () => {
    await open(vi.fn(async () => false));
    await act(async () => button("Remove project").click());
    await act(async () => {});
    expect(calls.some(([c]) => c === "git_worktree_remove" || c === "project_cleanup_delete_branch")).toBe(false);
    // And it can be tried again.
    expect(button("Remove project").disabled).toBe(false);
  });

  it("passes the keep choice through", async () => {
    const onConfirm = await open();
    const keep = document.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!;
    await act(async () => keep.click());
    await act(async () => button("Remove project").click());
    await act(async () => {});
    expect(onConfirm).toHaveBeenCalledWith("keep", expect.any(Function));
  });
});
