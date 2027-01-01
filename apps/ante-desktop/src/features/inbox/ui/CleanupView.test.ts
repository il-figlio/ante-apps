// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";

const mocks = vi.hoisted(() => ({ ask: vi.fn(async (_text: string) => true), list: vi.fn(), direct: vi.fn(), load: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: mocks.ask }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../model/cleanupLoad", () => ({ loadCleanup: mocks.load }));
vi.mock("../../source-control/model/worktrees", async (original) => ({
  ...(await original<object>()),
  listWorktrees: mocks.list,
  removeWorktree: mocks.direct,
}));

import { emptyGroups } from "../model/cleanup";
import { CleanupView } from "./CleanupView";

const tree = { path: "/wt/a", branch: "feat/a", head: "1", isMain: false, locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, ignored: [".env"], sessionIds: [] };

afterEach(() => {
  cleanupMounted();
  vi.clearAllMocks();
});

async function remove(now: object, chats = 0) {
  mocks.load.mockResolvedValue({ groups: { ...emptyGroups(), worktrees: [{ projectPath: "/p", path: "/wt/a", branch: "feat/a", reason: "merged", sessionCount: chats, ignored: [".env"] }] }, errors: [] });
  mocks.list.mockResolvedValue({ worktrees: [{ ...tree, ...now }], defaultRoot: "/wt" });
  const onRemoveWorktree = vi.fn(async () => undefined);
  mount(createElement(CleanupView, { header: null, projects: [{ path: "/p" }], onRemoveWorktree }));
  await act(async () => {});
  const button = Array.from(document.body.querySelectorAll("button")).find((one) => /remove/i.test(one.textContent ?? ""))!;
  await act(async () => button.click());
  await act(async () => {});
  return onRemoveWorktree;
}

it("removes a leftover worktree in the app's own way, and names what goes with it", async () => {
  const onRemoveWorktree = await remove({});
  expect(mocks.ask.mock.calls[0][0]).toContain(".env");
  expect(onRemoveWorktree).toHaveBeenCalledWith("/p", "/wt/a", false, true);
  expect(mocks.direct).not.toHaveBeenCalled();
});

it.each([[0, null], [1, "A chat uses it. The chat stays"], [2, "2 chats use it. They stay"]] as const)("says when %i chats use it", async (chats, said) => {
  await remove({}, chats);
  const text = mocks.ask.mock.calls[0][0];
  if (said) expect(text).toContain(said);
  else expect(text).not.toContain("use");
});

it.each([{ unseen: ["results.ipynb"] }, { dirty: true }, { ignored: [".env", "data.db"] }])("keeps one that holds more than was shown: %o", async (now) => {
  const onRemoveWorktree = await remove(now);
  expect(onRemoveWorktree).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("nothing was deleted");
});
