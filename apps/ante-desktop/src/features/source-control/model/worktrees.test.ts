import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { newFileTab, newTerminalFile } from "../../workspace/model/layout";
import { newSession, sessionWorkCwd } from "../../sessions/model/session";
import {
  notIntegrated,
  refuseIfItHoldsMore,
  sessionInWorktree,
  moveWithSession,
  sessionMovedAlong,
  detachSessionWorktree,
  assertWorktreeFilesClosed,
  worktreeDeletedExternally,
  worktreeSessionIds,
  type Worktree,
} from "./worktrees";

const dirs = vi.hoisted(() => new Set<string>());
const listed = vi.hoisted(() => ({ now: [] as unknown[] }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: { path: string }) =>
    command === "git_worktrees" ? { worktrees: listed.now, defaultRoot: "" } : dirs.has(args.path) ? { path: args.path, identity: "dir" } : null,
}));

const tree: Worktree = {
  path: "/repo-worktrees/feature",
  branch: "feature",
  head: "abc",
  isMain: false,
  locked: false,
  prunable: false,
  missing: false,
  dirty: false,
  unpushed: 0,
  sessionIds: [],
};

describe("worktree deletion preflight", () => {
  it("blocks open files and terminals, including nested working folders", () => {
    for (const file of [
      newFileTab(`${tree.path}/file.ts`, tree.path),
      newFileTab(`${tree.path}/file.ts`, "/repo"),
      newTerminalFile(tree.path),
      newTerminalFile(`${tree.path}/src`),
    ]) {
      expect(() => assertWorktreeFilesClosed(tree.path, [file])).toThrow(
        "Close the files and terminals",
      );
    }
  });

  it("allows unrelated files and similarly named sibling worktrees", () => {
    expect(() =>
      assertWorktreeFilesClosed(tree.path, [
        newFileTab("/repo/file.ts", "/repo"),
        newTerminalFile(`${tree.path}-other`),
      ]),
    ).not.toThrow();
  });
});

describe("working-copy context", () => {
  it("lets an empty session select a worktree and return to main in place", () => {
    const session = {
      ...newSession("codex", "/repo"),
      providerSessionId: "old-provider",
      context: { used: 12 },
      composerSeed: "An unsent draft",
      blocks: [{ id: "s", role: "status" as const, text: "Ready" }],
    };
    const selected = sessionInWorktree(session, tree);
    expect(selected.cwd).toBe("/repo");
    expect(selected.id).toBe(session.id);
    expect(selected.blocks).toBe(session.blocks);
    expect(selected.composerSeed).toBe("An unsent draft");
    expect(sessionWorkCwd(selected)).toBe(tree.path);
    expect(selected.providerSessionId).toBeUndefined();
    expect(selected.context).toBeUndefined();
    const main = sessionInWorktree(selected, {
      ...tree,
      path: "/repo",
      branch: "main",
      isMain: true,
    });
    expect(main.worktreeCwd).toBeUndefined();
    expect(main.id).toBe(session.id);
    expect(sessionWorkCwd(main)).toBe("/repo");
  });

  it("starts a separate session on main without changing the worktree conversation", () => {
    const source = {
      ...newSession("codex", "/repo"),
      worktreeCwd: tree.path,
      branch: tree.branch!,
      providerSessionId: "existing-agent-thread",
      providerAccountId: "work-account",
      context: { used: 12 },
      title: "Build feature",
      blocks: [{ id: "u", role: "user" as const, text: "Build feature" }],
      composerSeed: "Keep this draft here",
    };
    const before = structuredClone(source);
    const selected = sessionInWorktree(source, {
      ...tree,
      path: "/repo",
      branch: "main",
      isMain: true,
    });
    expect(source).toEqual(before);
    expect(selected.id).not.toBe(source.id);
    expect(selected.cwd).toBe(source.cwd);
    expect(selected.worktreeCwd).toBeUndefined();
    expect(sessionWorkCwd(selected)).toBe("/repo");
    expect(selected.branch).toBe("main");
    expect(selected.blocks).toEqual([]);
    expect(selected.providerSessionId).toBeUndefined();
    expect(selected.context).toBeUndefined();
    expect(selected.composerSeed).toBeUndefined();
    expect(selected.title).not.toBe(source.title);
    expect(selected.harness).toBe(source.harness);
    expect(selected.model).toBe(source.model);
    expect(selected.modelSettings).toEqual(source.modelSettings);
    expect(selected.runtimeMode).toBe(source.runtimeMode);
    expect(selected.providerAccountId).toBe(source.providerAccountId);
  });

  it("binds a session after the first user message even without a provider thread", () => {
    const source = {
      ...newSession("codex", "/repo"),
      // Attachment-only messages count too.
      blocks: [{ id: "u", role: "user" as const, text: "" }],
    };
    const selected = sessionInWorktree(source, tree);
    expect(selected.id).not.toBe(source.id);
    expect(selected.blocks).toEqual([]);
    expect(sessionWorkCwd(selected)).toBe(tree.path);
    expect(sessionWorkCwd(source)).toBe("/repo");
    expect(source.blocks).toHaveLength(1);
  });

  it("opens a new session when selecting another linked worktree", () => {
    const source = {
      ...newSession("codex", "/repo"),
      worktreeCwd: tree.path,
      blocks: [{ id: "u", role: "user" as const, text: "Build feature" }],
    };
    const other = { ...tree, path: "/repo-worktrees/other", branch: "other" };
    const selected = sessionInWorktree(source, other);
    expect(selected.id).not.toBe(source.id);
    expect(selected.cwd).toBe("/repo");
    expect(selected.worktreeCwd).toBe(other.path);
    expect(source.worktreeCwd).toBe(tree.path);
  });

  it("leaves the current working copy and provider context unchanged when reselected", () => {
    const source = {
      ...newSession("codex", "/repo"),
      worktreeCwd: tree.path,
      providerSessionId: "existing-agent-thread",
      context: { used: 12 },
      blocks: [{ id: "u", role: "user" as const, text: "Build feature" }],
    };
    expect(sessionInWorktree(source, tree)).toBe(source);
  });

  it("counts shared, archived, and unsaved sessions without double counting", () => {
    const saved = { ...tree, sessionIds: ["saved", "archived", "moved"] };
    const sessions = [
      { ...newSession("codex", "/repo"), id: "saved", worktreeCwd: tree.path },
      { ...newSession("codex", "/repo"), id: "blank", worktreeCwd: tree.path },
      { ...newSession("codex", "/repo"), id: "moved" },
      { ...newSession("codex", tree.path), id: "opened-as-project" },
    ];
    expect(worktreeSessionIds(saved, sessions).sort()).toEqual([
      "archived",
      "blank",
      "opened-as-project",
      "saved",
    ]);
  });
});

describe("sessions kept after worktree deletion", () => {
  const source = {
    ...newSession("codex", "/repo"),
    worktreeCwd: tree.path,
    branch: "feature",
    providerSessionId: "old-agent-thread",
    title: "Build feature",
    blocks: [{ id: "u", role: "user" as const, text: "Build feature" }],
  };

  it("keeps the transcript and clears the selected branch and provider", () => {
    const kept = detachSessionWorktree(source, "/repo", tree.path);
    expect(kept.id).toBe(source.id);
    expect(kept.blocks).toBe(source.blocks);
    expect(kept.title).toBe(source.title);
    expect(kept.worktreeRemoved).toBe(true);
    expect(kept.branch).toBeUndefined();
    expect(kept.providerSessionId).toBeUndefined();
    expect(
      worktreeSessionIds({ ...tree, sessionIds: [source.id] }, [kept]),
    ).toEqual([]);
  });

  it("moves a directly opened worktree's project identity to the surviving repository", () => {
    const direct = {
      ...source,
      cwd: `${tree.path}/src`,
      worktreeCwd: undefined,
    };
    const kept = detachSessionWorktree(direct, "/repo", tree.path);
    expect(kept.cwd).toBe("/repo");
    expect(kept.worktreeCwd).toBe(`${tree.path}/src`);
  });

  it.each(["/repo", tree.path, "/repo-worktrees/other"])(
    "continues the same conversation in %s",
    (path) => {
      const kept = detachSessionWorktree(source, "/repo", tree.path);
      const selected = sessionInWorktree(kept, { ...tree, path });
      expect(selected.id).toBe(source.id);
      expect(selected.title).toBe(source.title);
      expect(selected.blocks[0]).toEqual(source.blocks[0]);
      expect(selected.blocks.at(-1)?.handoff?.pending).toBe(true);
      expect(selected.blocks.at(-1)?.text).toContain("Build feature");
      expect(sessionWorkCwd(selected)).toBe(path);
      expect(selected.worktreeRemoved).toBeUndefined();
      expect(selected.providerSessionId).toBeUndefined();
    },
  );
});

describe("worktrees removed outside the app", () => {
  it("detects a deleted worktree only while its parent folder remains", async () => {
    dirs.clear();
    dirs.add("/repo-worktrees");
    dirs.add(tree.path);
    expect(await worktreeDeletedExternally(tree.path)).toBe(false);
    dirs.delete(tree.path);
    expect(await worktreeDeletedExternally(tree.path)).toBe(true);
    // An unmounted volume takes the parent with it; keep the session bound.
    dirs.delete("/repo-worktrees");
    expect(await worktreeDeletedExternally(tree.path)).toBe(false);
  });
});

it("a worktree that holds more than was shown is kept when its chat is deleted", async () => {
  const shown = { ...tree, ignored: [".env"] };
  for (const same of [shown, tree]) {
    listed.now = [same];
    await refuseIfItHoldsMore("/repo", shown);
  }
  for (const more of [{ dirty: true }, { changed: ["a.txt"] }, { unseen: ["a.ipynb"] }, { ignored: [".env", "data.db"] }]) {
    listed.now = [{ ...shown, ...more }];
    await expect(refuseIfItHoldsMore("/repo", shown), JSON.stringify(more)).rejects.toThrow("Look at it again");
  }
  // The app asks for it right before it removes the worktree.
  const app = readFileSync("src/app/App.tsx", "utf8");
  expect(app).toMatch(/refuseIfItHoldsMore\(seed\.cwd, deleteWorktreeShown\);\s+await onRemoveWorktree\(seed\.cwd, deleteWorktreePath, false\)/);
});

it("a chat that gets a draft while it moves to another working copy takes the draft along", () => {
  const chat = { ...newSession("claude", "/repo"), blocks: [{ id: "d", role: "user" as const, text: "draft", draft: true }] };
  const tree = { path: "/repo-two", branch: "two" } as Parameters<typeof sessionMovedAlong>[1];
  expect(sessionMovedAlong(chat, tree)).toMatchObject({ id: chat.id, blocks: chat.blocks, worktreeCwd: "/repo-two", branch: "two" });
  // What is asked for from the start is a new chat there.
  expect(sessionInWorktree({ ...chat, blocks: [{ id: "u", role: "user", text: "sent" }] }, tree).id).not.toBe(chat.id);
});

it("a chat that replaces its deleted working copy keeps the queue, model and mode chosen while it is saved", async () => {
  const old = {
    ...newSession("claude", "/repo", "claude:old", "supervised"),
    worktreeRemoved: true,
    blocks: [{ id: "u", role: "user" as const, text: "sent" }],
    queuedMessages: [{ id: "q", text: "old", attachments: [] }],
  };
  let live = old as typeof old | undefined;
  const saved: unknown[] = [];
  const next = await moveWithSession(() => live, tree, async (session) => {
    saved.push(session.queuedMessages?.[0]?.text);
    if (saved.length === 1) live = { ...old, model: "claude:new", runtimeMode: "full-access", queuedMessages: [{ id: "q", text: "new", attachments: [] }] };
  });
  expect(saved).toEqual(["old", "new"]);
  expect(next).toMatchObject({ id: old.id, model: "claude:new", runtimeMode: "full-access", queuedMessages: [{ text: "new" }], worktreeCwd: tree.path, worktreeRemoved: undefined });
  // Closed or called off meanwhile: nothing is put back.
  expect(await moveWithSession(() => live, tree, async () => { live = undefined; })).toBeUndefined();
});

it("says truly why a worker's result was not brought back, and where it is", () => {
  const lead = { ...tree, path: "/repo", branch: "main", isMain: true };
  const worker = { ...tree, path: "/trees/worker", branch: "ante/orch-1" };
  const place = "The work is in /trees/worker, on the branch ante/orch-1.";
  const inside = notIntegrated([lead, worker], "/repo/app", worker.path);
  expect(inside).toContain("a folder inside its repository");
  expect(inside).toContain(place);
  expect(notIntegrated([worker], "/repo", worker.path)).toContain(`no longer lists the lead's folder /repo, so the worker's result was not brought back. ${place}`);
  expect(notIntegrated([lead], "/repo", worker.path)).toContain("no longer lists the worker's worktree /trees/worker");
});
