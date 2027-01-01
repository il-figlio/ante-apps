// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../../platform/tauri/mainWindow", () => ({ isMainWindow: () => true }));

import { parallelController, type ParallelHost } from "./parallelController";
import { useParallelBridge } from "./useParallelBridge";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("asks that a worktree with ignored files of its own is kept when the others are removed", async () => {
  const [asked, removed]: [string[], unknown[][]] = [[], []];
  const bind = vi.spyOn(parallelController, "bind");
  vi.spyOn(parallelController, "hydrate").mockResolvedValue(undefined as never);
  function Bridge() {
    useParallelBridge({
      sessions: [], sessionsRef: { current: [] }, setSessions: () => {}, submit: () => true,
      stop: () => {}, archive: async (id) => (asked.push(id), id !== "no"), refreshHistory: () => {},
      removeWorktree: async (...args) => {
        removed.push(args);
        await invoke("git_worktree_remove");
      },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Bridge)));
  const host = bind.mock.calls[0][0] as ParallelHost;

  invoke.mockClear();
  await host.removeCleanWorktree("/p", "/p-tree");
  expect(invoke.mock.calls).toEqual([
    ["git_worktree_check_remove", { cwd: "/p", path: "/p-tree", force: false }],
    ["git_worktree_remove"],
  ]);
  // In the app's own way, which looks for open files that are not saved. App hands that on.
  expect(removed).toEqual([["/p", "/p-tree", false, true, true]]);
  const app = readFileSync("src/app/App.tsx", "utf8");
  expect(app).toMatch(/useParallelBridge\(\{[\s\S]{0,700}?removeWorktree: onRemoveWorktree,\n/);
  expect(app).toContain("await removeWorktree(cwd, path, force, keepSessions, keepIgnored)");
  // After a No the rest is not asked about, and none of it counts as archived.
  expect(await host.archive(["yes", "no", "later"])).toEqual(["no", "later"]);
  expect(asked).toEqual(["yes", "no"]);
  // It stays when the app refuses, and the reason comes through.
  invoke.mockImplementation(async (command) => {
    if (command === "git_worktree_remove") throw new Error("The worktree /p-tree was kept.");
    return null;
  });
  await expect(host.removeCleanWorktree("/p", "/p-tree")).rejects.toThrow("was kept");
  await act(async () => root.unmount());
});
