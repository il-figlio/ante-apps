import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionPreviews,
  recordSessionPreview,
} from "../../preview/model/agentPreviewOutputs";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import {
  deliverFloatingAnteRequest,
  floatingAnteLaunched,
  type FloatingAnteHost,
} from "./floatingAnte";
import { anteDocumentCards } from "./anteDocuments";
import {
  dismissQueuedAnteSessionCompletion,
  fitCompletionOutputs,
  AnteSessionCompletionBatches,
  anteSessionCompletionMessage,
  anteSessionCompletionResult,
  OUTPUTS_MAX_CHARS,
} from "./anteSessionCompletion";
import type { LaunchedSessionView } from "./anteSpawnedSessions";

afterEach(() => clearSessionPreviews());

function child(): Session {
  const session = newSession("codex", "/repo", "codex:test");
  session.id = "app-chat-r1";
  session.worktreeCwd = "/repo-worktrees/deck";
  session.title = "Deck";
  const blocks: Block[] = [
    { id: "old", role: "user", text: "Earlier" },
    {
      id: "old-edit",
      role: "tool",
      text: "",
      tool: { kind: "edit", status: "completed", paths: ["old.ts"] },
    },
    { id: "u", role: "user", text: "Build it", appRequestId: "r1" },
    {
      id: "e",
      role: "tool",
      text: "",
      tool: { kind: "edit", status: "completed", paths: ["a.tsx", "b.css"] },
    },
    {
      id: "a",
      role: "assistant",
      text: "Built ![cover](out/cover.png).",
      artifactCards: [{ id: "artifact-1", kind: "document", title: "Notes" }],
    },
  ];
  session.blocks = blocks;
  return session;
}

const outcome = { status: "completed" as const, text: "" };

describe("completion outputs", () => {
  it("reports this turn's artifacts, absolute files, worktree and preview", () => {
    recordSessionPreview("app-chat-r1", "http://127.0.0.1:5183/");
    const result = anteSessionCompletionResult({
      requestId: "r1",
      sessionId: "app-chat-r1",
      project: "/repo",
      prompt: "Build it",
      outcome,
      session: child(),
    });
    expect(result.outputs).toEqual({
      artifacts: [{ id: "artifact-1", title: "Notes", kind: "document" }],
      files: [
        "/repo-worktrees/deck/out/cover.png",
        "/repo-worktrees/deck/a.tsx",
        "/repo-worktrees/deck/b.css",
      ],
      workCwd: "/repo-worktrees/deck",
      previewUrl: "http://127.0.0.1:5183/",
    });
    const message = anteSessionCompletionMessage({
      requestId: "r1",
      sessionId: "app-chat-r1",
      project: "/repo",
      prompt: "Build it",
      outcome,
      session: child(),
    });
    expect(message.text).toContain("ante://session/<sessionId>");
    expect(message.text).toContain("absolute paths in outputs.files");
  });

  it("leaves outputs out when there are none, and fits large lists", () => {
    const session = newSession("codex", "/repo", "codex:test");
    expect(
      anteSessionCompletionResult({
        requestId: "x",
        sessionId: session.id,
        project: "/repo",
        prompt: "p",
        outcome,
        session,
      }).outputs,
    ).toBeUndefined();
    const big = {
      artifacts: [],
      files: Array.from({ length: 20 }, (_, i) => `/r/${"x".repeat(300)}-${i}`),
      workCwd: "/r",
    };
    const fitted = fitCompletionOutputs(big, OUTPUTS_MAX_CHARS);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(OUTPUTS_MAX_CHARS);
    expect(fitted.files.length + fitted.omittedFiles!).toBe(20);
  });

  it("keeps a batch within its budget and round-trips old and new payloads", async () => {
    const delivered: { text: string; id: string }[] = [];
    const batches = new AnteSessionCompletionBatches((_ante, message) => {
      delivered.push(message as never);
    });
    const big = {
      artifacts: [],
      files: Array.from({ length: 20 }, (_, i) => `/r/${"y".repeat(900)}-${i}`),
      workCwd: "/r",
    };
    const base = {
      project: "/repo",
      title: "T",
      status: "completed" as const,
      originalPrompt: "p".repeat(20_000),
      result: "r".repeat(20_000),
      truncated: false,
    };
    const origin = { anteId: "chat", turn: 1 };
    const first = batches.watch(origin, "a");
    const second = batches.watch(origin, "b");
    first({ ...base, sessionId: "s-a", outputs: big });
    // An older report, saved before outputs existed.
    second({ ...base, sessionId: "s-b" });
    batches.closeInactive(() => false);
    expect(delivered).toHaveLength(1);
    const payload = delivered[0].text.slice(delivered[0].text.indexOf("\n\n") + 2);
    expect(payload.length).toBeLessThanOrEqual(48_000 + 2_000);
    const parsed = JSON.parse(payload);
    expect(parsed.sessions[0].outputs.files.length).toBeLessThan(20);
    expect(parsed.sessions[1].outputs).toBeUndefined();
    // Dismissing one report re-parses both shapes and keeps the other.
    const ante = newSession("codex", "/home", "codex:test");
    ante.queuedMessages = [delivered[0] as never];
    const remaining = dismissQueuedAnteSessionCompletion(ante, "s-b");
    expect(remaining.queuedMessages).toHaveLength(1);
    expect(remaining.queuedMessages![0].text).toContain('"s-a"');
    expect(remaining.queuedMessages![0].text).not.toContain('"s-b"');
  });
});

describe("launched outputs in the agent's views", () => {
  it("lists launched sessions' artifacts in Documents with their source", () => {
    const own: Block[] = [
      {
        id: "a",
        role: "assistant",
        text: "",
        artifactCards: [{ id: "mine", kind: "document", title: "Mine" }],
      },
    ];
    const views = new Map<string, LaunchedSessionView>([
      [
        "app-chat-r1",
        {
          state: "done",
          title: "Deck",
          outputs: {
            artifacts: [
              { id: "mine", kind: "document", title: "Mine" },
              { id: "theirs", kind: "html", title: "Theirs" },
            ],
            files: [],
            workCwd: "/repo",
          },
        },
      ],
    ]);
    expect(anteDocumentCards(own, views)).toEqual([
      { id: "mine", kind: "document", title: "Mine" },
      {
        id: "theirs",
        kind: "html",
        title: "Theirs",
        source: { sessionId: "app-chat-r1", title: "Deck" },
      },
    ]);
  });

  it("gives the floating chat status and outputs for each launch", () => {
    const ante = newSession("codex", "/home", "codex:test");
    ante.id = "chat";
    ante.blocks = [
      {
        id: "u",
        role: "user",
        text: "Build a deck",
        anteSpawnedSessions: [
          {
            sessionId: "app-chat-r1",
            cwd: "/repo",
            title: "Build a deck",
            harness: "codex",
            model: "codex:test",
          },
          {
            sessionId: "app-chat-r2",
            cwd: "/repo",
            title: "Closed one",
            harness: "codex",
            model: "codex:test",
          },
        ],
      },
    ];
    const launched = floatingAnteLaunched(ante, [child()])!;
    expect(launched["app-chat-r1"].state).toBe("done");
    expect(launched["app-chat-r1"].outputs?.artifacts[0].id).toBe("artifact-1");
    expect(launched["app-chat-r2"]).toEqual({ state: "done", title: "Closed one" });
    expect(floatingAnteLaunched(newSession("codex", "/x", "codex:test"), [])).toBeUndefined();
  });

  it("delivers openSession to the host, with preview, and validates the id", async () => {
    const session = newSession("codex", "/tmp", "codex:test");
    const host: FloatingAnteHost = {
      open: vi.fn().mockResolvedValue(session),
      submit: vi.fn(),
      stop: vi.fn(),
      approval: vi.fn(),
      question: vi.fn(),
      questionInteraction: vi.fn(),
      reveal: vi.fn(),
      openFile: vi.fn(),
      resume: vi.fn(),
      openSession: vi.fn(),
    };
    const send = (action: never) =>
      deliverFloatingAnteRequest({ id: 1, anteId: "ante", action }, host, async () => true);
    await send({ kind: "openSession", sessionId: "app-chat-r1" } as never);
    expect(host.openSession).toHaveBeenCalledWith("ante", "app-chat-r1", undefined);
    await send({ kind: "openSession", sessionId: "app-chat-r1", preview: true } as never);
    expect(host.openSession).toHaveBeenLastCalledWith("ante", "app-chat-r1", {
      preview: true,
    });
    await expect(
      send({ kind: "openSession", sessionId: "../x" } as never),
    ).rejects.toThrow("Unknown session.");
    delete host.openSession;
    await expect(
      send({ kind: "openSession", sessionId: "app-chat-r1" } as never),
    ).rejects.toThrow();
  });
});
