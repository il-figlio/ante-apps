import { describe, expect, it } from "vitest";
import {
  hasSavedConversation,
  isMissingResumeState,
  missingResumeMessage,
  NEW_SESSION_FROM_SAVED_NOTICE,
  ResumeStateMissingError,
  withSavedContextOffer,
} from "./resumeState";
import { isRecoverableThreadResumeError } from "../providers/codex/codexProtocol";

describe("missing resume state", () => {
  const raw = new Error("Failed to resume session: No such file or directory (os error 2)");

  it("recognises the provider's missing-file failure, and not unrelated ones", () => {
    expect(isMissingResumeState(raw)).toBe(true);
    expect(isMissingResumeState(new Error("no rollout found for thread id x"))).toBe(true);
    expect(isMissingResumeState(new Error("rate limited"))).toBe(false);
    // The old classifier let this one through as a bare error; it must still not start a silent new thread.
    expect(isRecoverableThreadResumeError(raw)).toBe(false);
  });

  it("explains a phone-sandbox failure and offers a new session only when saved context exists", () => {
    const error = new ResumeStateMissingError("Codex", raw.message, true);
    expect(error.message).toContain("private state folder");
    expect(error.message).not.toContain("A new session can be started");
    expect(withSavedContextOffer(error, true)).toContain("A new session can be started from it");
    const without = withSavedContextOffer(error, false);
    expect(without).toContain("Nothing saved here");
    expect(without).not.toContain("labelled");
  });

  it("leaves other errors untouched and labels a new session explicitly", () => {
    expect(withSavedContextOffer(new Error("boom"), true)).toBe("boom");
    expect(NEW_SESSION_FROM_SAVED_NOTICE).toBe(
      "Started a new session with the saved conversation; the provider could not resume the old one.",
    );
    expect(missingResumeMessage({ provider: "Claude", phone: false })).toContain("account or folder");
  });

  it("counts only real conversation as saved context", () => {
    expect(hasSavedConversation([])).toBe(false);
    expect(hasSavedConversation([{ role: "user", text: "  " }, { role: "assistant", internal: true, text: "x" }])).toBe(false);
    expect(hasSavedConversation([{ role: "user", text: "hello" }])).toBe(true);
  });
});
