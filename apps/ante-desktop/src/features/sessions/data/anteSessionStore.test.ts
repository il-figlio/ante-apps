import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  getSession,
  getAnteTranscriptPage,
  loadWholeChat,
  upsertSession,
  persistFingerprint,
} from "./sessionStore";
import type { Session } from "../model/session";
import {
  anteSessionCompletionMessage,
  anteSessionCompletionResult,
  AnteSessionCompletionBatches,
} from "../../antes/model/anteSessionCompletion";
import { canSteerQueuedHead } from "../model/messageQueue";
import { recordArtifactCard } from "../../artifacts/artifacts";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../antes/model/ante", () => ({
  isAnteSession: (id: string) => id.startsWith("ante"),
}));
const call = vi.mocked(invoke);
let id = 0;

function record(ante = true) {
  return {
    id: `${ante ? "ante" : "normal"}-${++id}`,
    cwd: "/tmp",
    harness: "codex",
    model: "model",
    modelSettings: {},
    runtimeMode: "default",
    title: "Chat",
    createdAt: 1,
    updatedAt: 2,
    blocks: [
      { id: "u", role: "user", text: "Recent question" },
      { id: "a", role: "assistant", text: "Recent answer" },
    ],
    ...(ante ? { anteTranscript: { before: 1000, firstBlockId: "u" } } : {}),
  };
}

beforeEach(() => call.mockReset());
async function load(ante = true): Promise<Session> {
  const stored = record(ante);
  call.mockResolvedValueOnce(stored);
  return (await getSession(stored.id))!;
}
function saved(session: Session) {
  return { ...session, createdAt: 1, updatedAt: 2 };
}

describe("Ante database pagination and writes", () => {
  it("keeps document and visual references on the source turn after saving and reopening", async () => {
    let session = await load();
    const card = {
      id: "artifact-report",
      kind: "document" as const,
      title: "PR review",
      summary: "Merge queue",
    };
    const visual = {
      id: "artifact-chart",
      kind: "html" as const,
      title: "Build times",
    };
    const before = persistFingerprint(session);
    session = recordArtifactCard(session, session.blocks[0].id, card);
    session = recordArtifactCard(session, session.blocks[0].id, visual);
    expect(persistFingerprint(session)).not.toBe(before);
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    const payload = (call.mock.calls.at(-1)![1] as { session: Session }).session;
    expect(payload.blocks[0].artifactCards).toEqual([card, visual]);
    call.mockResolvedValueOnce(saved(payload));
    const restored = (await getSession(session.id))!;
    expect(restored.blocks[0].artifactCards).toEqual([card, visual]);
  });
  it("preserves all results and the session count in a combined report across queue and transcript saves", async () => {
    const session = await load();
    const batches = new AnteSessionCompletionBatches((_, message) => {
      session.queuedMessages = [message];
    });
    for (const id of ["first", "second"]) {
      batches.watch(
        { anteId: session.id, turn: 1 },
        id,
      )(
        anteSessionCompletionResult({
          requestId: id,
          sessionId: id,
          project: "/tmp",
          prompt: `Check ${id}`,
          outcome: { status: "completed", text: `Finished ${id}` },
        }),
      );
    }
    batches.closeInactive(() => false);
    const notification = session.queuedMessages![0];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    const payload = (call.mock.calls.at(-1)![1] as { session: Session })
      .session;
    expect(payload.queuedMessages?.[0]).toEqual({ ...notification, verbatim: false });
    call.mockResolvedValueOnce({ ...payload, createdAt: 1, updatedAt: 2 });
    const restored = (await getSession(session.id))!;
    expect(
      restored.queuedMessages?.[0].anteSessionCompletion?.sessionCount,
    ).toBe(2);
    expect(restored.queuedMessages?.[0].text).toContain("Finished first");
    expect(restored.queuedMessages?.[0].text).toContain("Finished second");
    restored.blocks.push({
      id: "delivery",
      role: "user",
      text: notification.text,
      internal: true,
      appRequestId: notification.id,
      anteSessionCompletion: notification.anteSessionCompletion,
    });
    call.mockResolvedValueOnce(saved(restored));
    await upsertSession(restored);
    const delivered = (
      call.mock.calls.at(-1)![1] as { session: Session }
    ).session.blocks.at(-1)!;
    expect(delivered.anteSessionCompletion?.sessionCount).toBe(2);
  });

  it("keeps completion notifications idle-only across persistence and reload", async () => {
    const session = await load();
    const notification = anteSessionCompletionMessage({
      sessionId: "worker",
      requestId: "app-ante-monitor",
      project: "/tmp",
      prompt: "Review",
      outcome: { status: "completed", text: "Review done" },
    });
    session.queuedMessages = [notification];
    session.queueStatus = "active";
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    const payload = (
      call.mock.calls.at(-1)![1] as { session: Record<string, unknown> }
    ).session;
    expect(payload.queuedMessages).toEqual([{ ...notification, verbatim: false }]);
    call.mockResolvedValueOnce({
      ...record(),
      ...payload,
      createdAt: 1,
      updatedAt: 2,
    });
    const restored = (await getSession(session.id))!;
    expect(restored.queuedMessages?.[0]).toEqual(notification);
    expect(
      canSteerQueuedHead({
        ...restored,
        busy: true,
        turnReady: true,
        queueStatus: "active",
      }),
    ).toBe(false);
    restored.blocks = [
      ...restored.blocks,
      {
        id: "delivered",
        role: "user",
        text: notification.text,
        internal: true,
        appRequestId: notification.id,
        anteSessionCompletion: notification.anteSessionCompletion,
      },
    ];
    call.mockResolvedValueOnce(saved(restored));
    await upsertSession(restored);
    const delivered = (
      call.mock.calls.at(-1)![1] as { session: Session }
    ).session.blocks.at(-1)!;
    expect(delivered).toMatchObject({
      internal: true,
      appRequestId: notification.id,
      anteSessionCompletion: notification.anteSessionCompletion,
    });
  });

  it("persists queued messages and attachment bytes, then recovers them paused in order", async () => {
    const session = await load();
    const original = persistFingerprint(session);
    const noteCard = {
      id: "note",
      slug: "todo",
      title: "Todo",
      body: "Do this",
    };
    session.queuedMessages = [
      {
        id: "waiting-first",
        blockId: "optimistic-first",
        text: "First",
        attachments: [],
        noteCard,
      },
      {
        id: "waiting-second",
        text: "",
        attachments: [
          {
            id: "image",
            name: "Paste.png",
            mimeType: "image/png",
            kind: "image",
            size: 12,
            data: "image-bytes",
            previewUrl: "blob:temporary",
          },
        ],
        error: "Connection lost",
      },
    ];
    session.queueStatus = "active";
    expect(persistFingerprint(session)).not.toBe(original);
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    const payload = (
      call.mock.calls.at(-1)![1] as { session: Record<string, unknown> }
    ).session;
    expect(payload.queuedMessages).toEqual([
      { ...session.queuedMessages[0], verbatim: false },
      {
        ...session.queuedMessages[1],
        verbatim: false,
        attachments: [expect.objectContaining({ data: "image-bytes" })],
      },
    ]);
    expect(
      (payload.queuedMessages as typeof session.queuedMessages)[1]
        .attachments[0].previewUrl,
    ).toBeUndefined();
    call.mockResolvedValueOnce({
      ...record(),
      ...payload,
      createdAt: 1,
      updatedAt: 2,
    });
    const restored = (await getSession(session.id))!;
    expect(restored.queueStatus).toBe("paused");
    expect(restored.busy).toBe(false);
    expect(restored.queuedMessages?.map((message) => message.id)).toEqual([
      "waiting-first",
      "waiting-second",
    ]);
    expect(restored.queuedMessages?.[0].noteCard).toEqual(noteCard);
    expect(restored.queuedMessages?.[0].blockId).toBe("optimistic-first");
    expect(restored.queuedMessages?.[1].attachments[0].data).toBe(
      "image-bytes",
    );
    expect(restored.queuedMessages?.[1].error).toBe("Connection lost");
    restored.queuedMessages = [];
    call.mockResolvedValueOnce(saved(restored));
    await upsertSession(restored);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        session: expect.not.objectContaining({
          queuedMessages: expect.anything(),
        }),
      }),
    );
  });
  it("keeps habit identity and posting time through saves, reloads and older pages", async () => {
    const anteHabit = { id: "habit", name: "Morning check", at: 1_000 };
    const report = {
      id: "report",
      role: "assistant" as const,
      text: "CI failed.",
      anteHabit,
    };
    const stored = { ...record(), blocks: [report] };
    call.mockResolvedValueOnce(stored);
    const session = (await getSession(stored.id))!;
    expect(session.blocks[0].anteHabit).toEqual(anteHabit);

    session.blocks = [...session.blocks, { ...report, id: "next-report" }];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        session: expect.objectContaining({
          blocks: [expect.objectContaining({ id: "next-report", anteHabit })],
        }),
      }),
    );

    call.mockResolvedValueOnce({
      blocks: [report],
      before: null,
      hasNewer: true,
    });
    const page = await getAnteTranscriptPage(session.id, { before: 1_000 });
    expect(page.blocks[0].anteHabit).toEqual(anteHabit);
  });

  it("preserves an Ante after removing its only loaded draft and appends to the saved tail", async () => {
    const session = await load();
    session.blocks = [];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        fromBlockId: "u",
        appendOnly: false,
        session: expect.objectContaining({ blocks: [] }),
      }),
    );
    session.blocks = [{ id: "new", role: "user", text: "Fresh message" }];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({ fromBlockId: null, appendOnly: true }),
    );
  });

  it("uses the Ante command and requests older pages by cursor", async () => {
    const session = await load();
    expect(call).toHaveBeenCalledWith("ante_session_get", {
      sessionId: session.id,
    });
    expect(session.anteTranscript?.before).toBe(1000);
    call.mockResolvedValueOnce({ blocks: [], before: 980, hasNewer: true });
    await getAnteTranscriptPage(session.id, { before: 1000 });
    expect(call).toHaveBeenLastCalledWith("ante_session_page", {
      sessionId: session.id,
      before: 1000,
      beforeBlockId: null,
      aroundBlockId: null,
    });
  });

  it("adds every older page to a copy, where what is in memory wins", async () => {
    const session = await load();
    session.blocks = [
      session.blocks[0],
      { ...session.blocks[1], text: "Newer, not saved yet" },
      { id: "new", role: "user", text: "Just typed" },
    ];
    const before = structuredClone(session);
    call.mockReset();
    call
      .mockResolvedValueOnce({
        blocks: [
          { id: "c", role: "user", text: "Third" },
          { id: "a", role: "assistant", text: "Recent answer" },
        ],
        before: 500,
        hasNewer: true,
      })
      .mockResolvedValueOnce({
        blocks: [
          { id: "b", role: "user", text: "Second" },
          { id: "c", role: "user", text: "Third" },
        ],
        before: null,
        hasNewer: true,
      });
    const whole = await loadWholeChat(session);
    expect(whole.blocks.map((block) => block.text)).toEqual([
      "Second",
      "Third",
      "Recent question",
      "Newer, not saved yet",
      "Just typed",
    ]);
    expect(whole.anteTranscript?.before).toBeNull();
    expect(session).toEqual(before);
    expect(call.mock.calls.map(([command, args]) => [command, (args as { before: number }).before])).toEqual([
      ["ante_session_page", 1000],
      ["ante_session_page", 500],
    ]);
  });

  it.each([
    ["cannot be read", () => call.mockRejectedValueOnce(new Error("locked"))],
    ["leads nowhere", () => call.mockResolvedValueOnce({ blocks: [{ id: "c", role: "user", text: "x" }], before: 1000, hasNewer: true })],
  ])("leaves a chat as it is when an older page %s", async (_, answer) => {
    const session = await load();
    answer();
    expect(await loadWholeChat(session)).toBe(session);
  });

  it("reads nothing for a chat that is all in memory", async () => {
    const session = await load(false);
    call.mockReset();
    expect(await loadWholeChat(session)).toBe(session);
    expect(call).not.toHaveBeenCalled();
  });

  it("writes only appended or edited blocks and anchors the partial window", async () => {
    const session = await load();
    session.blocks = [
      ...session.blocks,
      { id: "next", role: "user", text: "Next" },
    ];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        afterBlockId: "a",
        fromBlockId: null,
        blocksChanged: true,
        session: expect.objectContaining({
          blocks: [expect.objectContaining({ id: "next" })],
        }),
      }),
    );
    session.blocks = [
      { ...session.blocks[0], text: "Edited" },
      ...session.blocks.slice(1),
    ];
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        afterBlockId: null,
        fromBlockId: "u",
        blocksChanged: true,
      }),
    );
  });

  it("serializes overlapping saves against the last successful suffix", async () => {
    const session = await load();
    const first = {
      ...session,
      blocks: [
        ...session.blocks,
        { id: "one", role: "user" as const, text: "One" },
      ],
    };
    const second = {
      ...first,
      blocks: [
        ...first.blocks,
        { id: "two", role: "assistant" as const, text: "Two" },
      ],
    };
    call.mockResolvedValue(saved(second));
    await Promise.all([upsertSession(first), upsertSession(second)]);
    expect(
      call.mock.calls
        .slice(1)
        .map(([, args]) => (args as { afterBlockId: string }).afterBlockId),
    ).toEqual(["a", "one"]);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        session: expect.objectContaining({
          blocks: [expect.objectContaining({ id: "two" })],
        }),
      }),
    );
  });

  it("retries failed writes and persists rewinds and metadata without losing history", async () => {
    const session = await load();
    session.blocks = session.blocks.slice(0, 1);
    call.mockRejectedValueOnce(new Error("Disk busy"));
    await expect(upsertSession(session)).rejects.toThrow("Disk busy");
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        afterBlockId: "u",
        blocksChanged: true,
        session: expect.objectContaining({ blocks: [] }),
      }),
    );
    session.title = "Renamed";
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "ante_session_upsert",
      expect.objectContaining({
        blocksChanged: false,
        session: expect.objectContaining({ title: "Renamed", blocks: [] }),
      }),
    );
  });

  it("keeps normal session loading and complete saves unchanged", async () => {
    const session = await load(false);
    expect(call).toHaveBeenCalledWith("session_get", { sessionId: session.id });
    call.mockResolvedValueOnce(saved(session));
    await upsertSession(session);
    expect(call).toHaveBeenLastCalledWith(
      "session_upsert",
      expect.objectContaining({
        session: expect.objectContaining({
          blocks: [
            expect.objectContaining({ id: "u" }),
            expect.objectContaining({ id: "a" }),
          ],
        }),
      }),
    );
  });
});
