import { describe, expect, it } from "vitest";
import { applyHarnessEvent, appendUser } from "../../../integrations/harness/core/apply";
import { NEW_SESSION_FROM_SAVED_NOTICE } from "../../../integrations/harness/core/resumeState";
import {
  CONTINUE_FROM_SAVED_LABEL,
  canContinueFromSaved,
  continueFromSaved,
} from "./continueFromSaved";
import { pendingHandoff } from "./handoff";
import { newSession, type Session } from "./session";
import { mobileTranscript } from "../../mobile/model/mobileTranscript";

/** A synthetic conversation whose provider then failed to resume. */
function failedResume(savedContext = true): Session {
  let session: Session = {
    ...appendUser(newSession("codex", "/w"), "Plan the parser"),
    providerSessionId: "thread-old",
  };
  session = {
    ...session,
    blocks: [...session.blocks, { id: "a1", role: "assistant", text: "Here is a plan." }],
  };
  session = { ...appendUser(session, "Now write it"), busy: true };
  return applyHarnessEvent(session, {
    type: "session.error",
    message: "Codex could not resume the old session.",
    resumeMissing: { savedContext },
  });
}

describe("continueFromSaved", () => {
  it("is labelled exactly as the contract says", () => {
    expect(CONTINUE_FROM_SAVED_LABEL).toBe(
      "Continue in a new session with the saved conversation",
    );
  });

  it("is offered only after a failed resume with a saved conversation", () => {
    expect(canContinueFromSaved(failedResume())).toBe(true);
    expect(canContinueFromSaved(failedResume(false))).toBe(false);
    expect(canContinueFromSaved(appendUser(newSession("codex", "/w"), "hi"))).toBe(false);
    // A newer turn makes the old offer stale.
    expect(canContinueFromSaved(appendUser(failedResume(), "later"))).toBe(false);
  });

  it("sends the last prompt again when it was only an attachment", () => {
    const file = { id: "f", name: "a.pdf", mimeType: "application/pdf", kind: "file" as const, size: 1, path: "/a.pdf" };
    const failed = applyHarnessEvent(
      { ...appendUser(newSession("codex", "/w"), "", [file]), busy: true },
      { type: "session.error", message: "x", resumeMissing: { savedContext: true } },
    );
    expect(continueFromSaved(failed)?.retry).toMatchObject({ text: "", attachments: [{ path: "/a.pdf" }] });
  });

  it("starts a new provider session seeded with the saved conversation and says so", () => {
    const result = continueFromSaved(failedResume())!;
    expect(result.session.providerSessionId).toBeUndefined();
    const handoff = pendingHandoff(result.session);
    expect(handoff?.text).toContain("Plan the parser");
    expect(result.session.blocks.at(-1)).toMatchObject({
      role: "system",
      text: NEW_SESSION_FROM_SAVED_NOTICE,
    });
    expect(NEW_SESSION_FROM_SAVED_NOTICE).toMatch(/new session/);
    expect(result.retry).toEqual({ text: "Now write it", attachments: [], intent: "default" });
    // Taken once: the offer is gone.
    expect(canContinueFromSaved(result.session)).toBe(false);
    expect(continueFromSaved(result.session)).toBeUndefined();
  });

  it("does nothing without a saved conversation", () => {
    expect(continueFromSaved(failedResume(false))).toBeUndefined();
  });

  it("reaches the phone as an offer on the error notice", () => {
    const transcript = mobileTranscript(failedResume(), { busy: false });
    const items = JSON.stringify(transcript);
    expect(items).toContain('"continueFromSaved":true');
  });
});
