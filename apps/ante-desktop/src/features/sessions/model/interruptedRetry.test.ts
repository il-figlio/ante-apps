import { describe, expect, it } from "vitest";
import { applyHarnessEvent, appendUser } from "../../../integrations/harness/core/apply";
import { continueFromSaved } from "./continueFromSaved";
import { markTurnInterrupted } from "./inFlight";
import { interruptedRetryPrompt, turnToRetry, withInterruptedRetryApplied } from "./interruptedRetry";
import { newSession, type Session } from "./session";
import { enqueueAnteMessage } from "../../antes/model/anteMessaging";

describe("interruptedRetryPrompt", () => {
  it("retries the delivered prompt ahead of bubbles queued before and after interruption", () => {
    const pending = enqueueAnteMessage(appendUser(newSession("ante", "/w"), "Original"),
      { id: "a", text: "Follow-up", attachments: [] });
    const paused = enqueueAnteMessage(applyHarnessEvent(pending,
      { type: "turn.interrupted", message: "Lost connection", reconnected: false }),
      { id: "b", text: "Hello?", attachments: [] });
    expect(interruptedRetryPrompt(paused)?.text).toBe("Original");
    const retrying = enqueueAnteMessage(withInterruptedRetryApplied(paused),
      { id: "c", text: "Another", attachments: [] });
    expect(retrying.queueStatus).toBe("resuming");
    expect(retrying.queuedMessages?.map((m) => m.text)).toEqual(["Follow-up", "Hello?", "Another"]);
  });
  it("returns the last prompt once an interruption follows it", () => {
    const session = applyHarnessEvent(
      { ...appendUser(newSession("ante", "/w"), "Summarize the repo"), busy: true },
      { type: "turn.interrupted", message: "Reconnected.", reconnected: true },
    );
    expect(interruptedRetryPrompt(session)).toEqual({
      noticeId: session.blocks.at(-1)!.id,
      text: "Summarize the repo",
      attachments: [],
      intent: "default",
    });
  });

  it("offers nothing for a message of the app's own, and never the finished request before it", () => {
    const answered: Session = { ...appendUser(newSession("claude", "/w"), "Finished long ago"), busy: false };
    const done = { ...answered, blocks: [...answered.blocks, { id: "a", role: "assistant" as const, text: "Done." }] };
    const report = appendUser(done, "Report on finished work", []);
    const cut = {
      ...report,
      busy: true,
      blocks: report.blocks.map((block, index) => (index === report.blocks.length - 1 ? { ...block, internal: true as const } : block)),
    } as Session;
    for (const session of [markTurnInterrupted(cut), applyHarnessEvent(cut, { type: "turn.interrupted", message: "x", reconnected: true })]) {
      expect(turnToRetry(session)).toBeUndefined();
      expect(interruptedRetryPrompt(session)).toBeUndefined();
    }
    expect(continueFromSaved(applyHarnessEvent(cut, { type: "session.error", message: "x", resumeMissing: { savedContext: true } }))?.retry?.text).not.toBe(
      "Finished long ago",
    );
  });

  it("is undefined when nothing was interrupted, or a newer turn started", () => {
    const plain = appendUser(newSession("ante", "/w"), "Hello");
    expect(interruptedRetryPrompt(plain)).toBeUndefined();
    const interrupted = applyHarnessEvent(
      { ...appendUser(newSession("ante", "/w"), "Old"), busy: true },
      { type: "turn.interrupted", message: "x", reconnected: true },
    );
    expect(interruptedRetryPrompt(appendUser(interrupted, "Newer"))).toBeUndefined();
  });
});

describe("withInterruptedRetryApplied", () => {
  const interrupted = () =>
    applyHarnessEvent(
      {
        ...appendUser(newSession("ante", "/w"), "Summarize the repo"),
        busy: true,
        queuedMessages: [{ id: "q", text: "Next", attachments: [] }],
        queueStatus: "active",
      },
      { type: "turn.interrupted", message: "Reconnected.", reconnected: true },
    );

  it("drops the notice and lets the harness-paused queue resume after the retry", () => {
    const paused = interrupted();
    expect(paused.queueStatus).toBe("paused");
    const retried = withInterruptedRetryApplied(paused);
    expect(interruptedRetryPrompt(retried)).toBeUndefined();
    expect(retried.queueStatus).toBe("resuming");
    expect(retried.queuedMessages).toHaveLength(1);
  });

  it("leaves a queue paused for another reason alone", () => {
    const retried = withInterruptedRetryApplied({
      ...interrupted(),
      queuePauseReason: "error",
    });
    expect(retried.queueStatus).toBe("paused");
  });
});
