import { describe, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import {
  deliverFloatingAnteRequest,
  floatingAnteSession,
  type FloatingAnteHost,
} from "./floatingAnte";

const session = newSession("codex", "/tmp", "default", "auto");
function host(): FloatingAnteHost {
  return {
    open: vi.fn().mockResolvedValue(session),
    currentSession: vi.fn(() => session),
    submit: vi.fn().mockReturnValue(true),
    stop: vi.fn(),
    approval: vi.fn(),
    question: vi.fn(),
    questionInteraction: vi.fn(),
    reveal: vi.fn().mockResolvedValue(undefined),
    openFile: vi.fn(),
    resume: vi.fn(),
    resumeQueue: vi.fn(),
    retryInterrupted: vi.fn(),
    continueFromSaved: vi.fn(),
  };
}

describe("floating Ante delivery", () => {
  it("only resumes the reviewed queue in its original order after acceptance", async () => {
    const runtime = host();
    const queuedMessages = ["a", "b"].map(id => ({ id, text: id, attachments: [] }));
    runtime.currentSession = () => ({ ...session, queueStatus: "paused", queuedMessages });
    const request = { id: 1, anteId: "ante", action: { kind: "resumeQueue" as const, sessionId: session.id, messageIds: ["a", "b"] } };
    await expect(deliverFloatingAnteRequest(request, runtime, async () => {
      queuedMessages.reverse();
      return true;
    })).rejects.toThrow("queue changed");
    expect(runtime.resumeQueue).not.toHaveBeenCalled();
    queuedMessages.reverse();
    await deliverFloatingAnteRequest(request, runtime, async () => true);
    expect(runtime.resumeQueue).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(runtime.open).not.toHaveBeenCalled();
  });
  it.each(["retryInterrupted", "continueFromSaved"] as const)("routes %s independently of usage limits", async (kind) => {
    const runtime = host();
    await deliverFloatingAnteRequest({ id: 1, anteId: "ante", action: { kind } }, runtime, async () => true);
    expect(runtime[kind]).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(runtime.resume).not.toHaveBeenCalled();
  });
  it("asks the workspace to add an Ante for the chat that requested it", async () => {
    const runtime = host();
    runtime.create = vi.fn().mockResolvedValue(undefined);
    await deliverFloatingAnteRequest(
      { id: 1, anteId: "ante", action: { kind: "create" } },
      runtime,
      async () => true,
    );
    expect(runtime.create).toHaveBeenCalledWith("ante");
  });
  it("opens the selected document in the main Ante conversation", async () => {
    const runtime = host();
    runtime.openArtifact = vi.fn();
    await deliverFloatingAnteRequest(
      {
        id: 1,
        anteId: "ante",
        action: { kind: "openArtifact", id: "doc-report" },
      },
      runtime,
      async () => true,
    );
    expect(runtime.openArtifact).toHaveBeenCalledWith("ante", "doc-report");
  });
  it("uses the existing session for chat and approvals", async () => {
    const runtime = host();
    const accept = vi.fn().mockResolvedValue(true);
    await deliverFloatingAnteRequest(
      {
        id: 1,
        anteId: "ante",
        action: { kind: "submit", text: "hello", attachments: [] },
      },
      runtime,
      accept,
    );
    expect(runtime.open).toHaveBeenCalledWith("ante");
    expect(runtime.submit).toHaveBeenCalledExactlyOnceWith(
      session.id,
      "hello",
      [],
    );
    await deliverFloatingAnteRequest(
      {
        id: 2,
        anteId: "ante",
        action: { kind: "approval", requestId: 7, decision: "deny" },
      },
      runtime,
      accept,
    );
    expect(runtime.approval).toHaveBeenCalledWith(session.id, 7, "deny");
  });

  it("does not deliver a request that expired while its Ante was loading", async () => {
    const runtime = host();
    await deliverFloatingAnteRequest(
      {
        id: 1,
        anteId: "ante",
        action: { kind: "submit", text: "hello", attachments: [] },
      },
      runtime,
      async () => false,
    );
    expect(runtime.submit).not.toHaveBeenCalled();
  });

  it("reports rejection so the floating composer can retain the draft", async () => {
    const runtime = host();
    vi.mocked(runtime.submit).mockReturnValue(false);
    await expect(
      deliverFloatingAnteRequest(
        {
          id: 1,
          anteId: "ante",
          action: { kind: "submit", text: "hello", attachments: [] },
        },
        runtime,
        async () => true,
      ),
    ).rejects.toThrow("could not be sent");
  });

  it("transfers attachment bytes instead of another webview's blob URL", () => {
    const file = {
      id: "image",
      name: "pasted.png",
      kind: "image" as const,
      mimeType: "image/png",
      size: 3,
      data: "YWJj",
      previewUrl: "blob:main-only",
    };
    const original = {
      ...session,
      blocks: [
        {
          id: "message",
          role: "user" as const,
          text: "look",
          attachments: [file],
        },
      ],
    };
    const transferred = floatingAnteSession(original);
    expect(transferred.blocks[0].attachments?.[0]).toMatchObject({
      data: "YWJj",
      name: "pasted.png",
    });
    expect(transferred.blocks[0].attachments?.[0].previewUrl).toBeUndefined();
    expect(original.blocks[0].attachments[0].previewUrl).toBe("blob:main-only");
  });
});
