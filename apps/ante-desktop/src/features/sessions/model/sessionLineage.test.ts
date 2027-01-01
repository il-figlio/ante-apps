import { afterEach, describe, expect, it } from "vitest";
import {
  clearSessionPreviews,
  recordSessionPreview,
} from "../../preview/model/agentPreviewOutputs";
import type { Block } from "./session";
import {
  launcherOf,
  replyFileReferences,
  SESSION_OUTPUT_FILES_MAX,
  sessionOutputs,
} from "./sessionLineage";

afterEach(() => clearSessionPreviews());

const antes = [{ id: "ante-1", sessionId: "chat-a1-b2", name: "Ante" }];

describe("launcherOf", () => {
  it("finds an Ante by the longest prefix, with hyphenated ids", () => {
    // Both "chat" and "chat-a1-b2" are prefixes; the Ante's chat is longer.
    const ids = new Set(["chat"]);
    expect(launcherOf("app-chat-a1-b2-req-1", ids, antes)).toEqual({
      kind: "ante",
      sessionId: "chat-a1-b2",
      anteId: "ante-1",
      name: "Ante",
    });
  });

  it("finds a launching session, including one started by a started session", () => {
    const ids = ["lead-x", "app-lead-x-r1"];
    expect(launcherOf("app-lead-x-r1", ids, [])).toEqual({
      kind: "session",
      sessionId: "lead-x",
    });
    expect(launcherOf("app-app-lead-x-r1-r2", ids, [])).toEqual({
      kind: "session",
      sessionId: "app-lead-x-r1",
    });
  });

  it("names a Delegate lead and nothing for others", () => {
    expect(launcherOf("worker-1", ["lead"], [], "lead")).toEqual({
      kind: "lead",
      sessionId: "lead",
    });
    // The lead is gone, the caller is unknown, or it is a plain session.
    expect(launcherOf("worker-1", [], [], "lead")).toBeUndefined();
    expect(launcherOf("app-gone-req", ["other"], antes)).toBeUndefined();
    expect(launcherOf("plain", ["plain"], antes)).toBeUndefined();
    expect(launcherOf("app-", ["app"], [])).toBeUndefined();
  });
});

function edit(id: string, path: string): Block {
  return {
    id,
    role: "tool",
    text: "",
    tool: { kind: "edit", status: "completed", paths: [path] },
  };
}

describe("sessionOutputs", () => {
  const worktree = "/repo-worktrees/deck";
  const base = { id: "app-chat-r1", cwd: "/repo", worktreeCwd: worktree };

  it("resolves edits and the last reply's links against the worktree", () => {
    const blocks: Block[] = [
      { id: "u", role: "user", text: "Build the deck" },
      edit("e1", "slides/deck/index.tsx"),
      edit("e2", "/abs/notes.md"),
      {
        id: "f",
        role: "tool",
        text: "",
        tool: { kind: "edit", status: "failed", paths: ["failed.ts"] },
      },
      {
        id: "a",
        role: "assistant",
        text: "Done. ![cover](out/cover.png) and [page](out/index.html), see `slides/deck/index.tsx` and https://example.com.",
        artifactCards: [{ id: "artifact-1", kind: "document", title: "Plan" }],
      },
    ];
    const outputs = sessionOutputs({ ...base, blocks });
    expect(outputs.workCwd).toBe(worktree);
    expect(outputs.artifacts.map((card) => card.id)).toEqual(["artifact-1"]);
    expect(outputs.files).toEqual([
      { path: `${worktree}/out/cover.png`, kind: "image" },
      { path: `${worktree}/out/index.html`, kind: "html" },
      { path: `${worktree}/slides/deck/index.tsx`, kind: "other" },
      { path: "/abs/notes.md", kind: "other" },
    ]);
    expect(outputs.files.every((file) => file.path.startsWith("/"))).toBe(true);
    // Memoized per blocks array.
    expect(sessionOutputs({ ...base, blocks })).toBe(outputs);
  });

  it("caps files and adds the recorded preview", () => {
    const blocks = Array.from({ length: 30 }, (_, index) =>
      edit(`e${index}`, `file-${index}.ts`),
    );
    const outputs = sessionOutputs({ ...base, blocks });
    expect(outputs.files).toHaveLength(SESSION_OUTPUT_FILES_MAX);
    expect(outputs.files[0].path).toBe(`${worktree}/file-29.ts`);
    expect(outputs.preview).toBeUndefined();
    recordSessionPreview(base.id, "http://127.0.0.1:5183/", 7);
    const withPreview = sessionOutputs({ ...base, blocks });
    expect(withPreview.preview).toEqual({ url: "http://127.0.0.1:5183/", at: 7 });
    expect(withPreview.files).toBe(outputs.files);
  });

  it("finds file references only in links and path-like code spans", () => {
    expect(
      replyFileReferences(
        "[a](./a.md) ![b](<b c.png>) `npm test` `src/x.ts` `v1.2` [web](https://x.y)",
      ),
    ).toEqual(["./a.md", "https://x.y", "src/x.ts"]);
  });
});
