import { describe, expect, it } from "vitest";
import { applyHarnessEvent } from "../../../integrations/harness/core/apply";
import { canDispatchQueuedHead } from "../../sessions/model/messageQueue";
import { mobileUsageLimit, usageLimitResumeDue } from "../../sessions/model/usageLimit";
import { CONTINUE_PROMPT } from "../../sessions/model/inFlight";
import {
  pendingComposerSwitch,
  planComposerSwitch,
  shouldAskOutgoingAgent,
} from "../../sessions/model/handoff";
import { newSession, type Session } from "../../sessions/model/session";
import {
  resumeAnteUsageLimit,
  switchAnteUsageLimitAccount,
} from "./anteUsageLimit";

function limited(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/tmp/project"),
    providerSessionId: "old-thread",
    providerAccountId: "default",
    blocks: [
      { id: "request", role: "user", text: "Fix the tests" },
      {
        id: "edit",
        role: "tool",
        text: "",
        tool: { kind: "edit", title: "Edit tests.ts" },
      },
    ],
    busy: false,
    usageLimit: { resetsAt: 1000, resumeAtReset: true },
    ...patch,
  };
}

describe("Ante usage recovery", () => {
  it("keeps the scheduling device, but a new manual phone request takes precedence", () => {
    const scheduled = "11111111-1111-4111-8111-111111111111:reset";
    const manual = "22222222-2222-4222-8222-222222222222:resume";
    const original = limited({ usageLimit: { resumeOrigin: "phone", resumeCommandId: scheduled, resumeAtReset: true } });
    expect(resumeAnteUsageLimit(original).queuedMessages?.[0]).toMatchObject({ id: scheduled, origin: "phone" });
    expect(resumeAnteUsageLimit(original, true, manual).queuedMessages?.[0]).toMatchObject({ id: manual, origin: "phone" });
    expect(resumeAnteUsageLimit(limited(), true, manual).queuedMessages?.[0]).toMatchObject({ id: manual, origin: "phone" });
  });

  it("continues the stopped work once when there are no queued messages", () => {
    const original = limited();
    const resumed = resumeAnteUsageLimit(original);
    expect(resumed.usageLimit).toBeUndefined();
    expect(resumed.queuedMessages).toHaveLength(1);
    expect(resumed.queuedMessages?.[0].text).toBe(CONTINUE_PROMPT);
    expect(resumed.blocks.slice(0, 2)).toEqual(original.blocks);
    expect(canDispatchQueuedHead(resumed)).toBe(true);
    expect(resumeAnteUsageLimit(resumed)).toBe(resumed);
  });

  it("keeps a stopped desktop outbox paused for manual and previously scheduled phone recovery", () => {
    const queuedMessages = [{ id: "desktop", text: "Check", attachments: [], origin: "desktop" as const }];
    const stopped = limited({ queuedMessages, queueStatus: "paused" });
    expect(resumeAnteUsageLimit(stopped, true, "phone:manual")).toBe(stopped);
    const armed = limited({ queuedMessages, queueStatus: "paused", usageLimit: {
      resetsAt: 1000, resumeAtReset: true, resumeOrigin: "phone", resumeCommandId: "private-router-id",
    } });
    expect(usageLimitResumeDue(armed, 100000)).toBe(false);
    expect(resumeAnteUsageLimit(armed)).toBe(armed);
    expect(mobileUsageLimit(armed, 0)?.canAutoResume).toBe(false);
    expect(mobileUsageLimit(armed, 100000)?.canResume).toBe(false);
    expect(mobileUsageLimit(armed)?.token).not.toContain("private-router-id");
    expect(resumeAnteUsageLimit(stopped).queueStatus).toBe("active");
  });

  it("lets the desktop release the outbox of a turn the phone started or scheduled", () => {
    const queuedMessages = [{ id: "later", text: "Then this", attachments: [], origin: "phone" as const }];
    // The stopped turn was the phone's: the guard is about who asks now, not whose turn it was.
    const stopped = limited({ queuedMessages, queueStatus: "paused" });
    expect(resumeAnteUsageLimit(stopped, true)).toBe(stopped);
    const resumed = resumeAnteUsageLimit(stopped, true, undefined, true);
    expect(resumed.usageLimit).toBeUndefined();
    expect(resumed.queueStatus).toBe("active");
    // Released messages keep the authority they were queued with.
    expect(resumed.queuedMessages).toMatchObject([{ id: "later", origin: "phone" }]);
    const armed = limited({ queuedMessages, usageLimit: { resetsAt: 1000, resumeAtReset: true, resumeOrigin: "phone" } });
    expect(resumeAnteUsageLimit(armed, true, undefined, true).usageLimit).toBeUndefined();
    const switched = switchAnteUsageLimitAccount(stopped, "other", true, true, true);
    expect(switched.providerAccountId).toBe("other");
    expect(switched.usageLimit).toBeUndefined();
  });

  it("a phone's model change holds the owner's queue and continues only as the phone", () => {
    const desk = { blocks: [{ id: "request", role: "user" as const, text: "Go", origin: "desktop" as const }] };
    const stopped = limited({ ...desk, queueStatus: "paused",
      queuedMessages: [{ id: "later", text: "Then this", attachments: [], origin: "desktop" as const }] });
    expect(resumeAnteUsageLimit(stopped, true, undefined, false)).toBe(stopped);
    expect(resumeAnteUsageLimit(limited(desk), true, undefined, false).queuedMessages)
      .toMatchObject([{ text: CONTINUE_PROMPT, origin: "phone" }]);
  });

  it("a desktop resume of a phone turn still continues with the phone's authority", () => {
    const resumed = resumeAnteUsageLimit(limited(), true, undefined, true);
    expect(resumed.queuedMessages?.[0]).toMatchObject({ text: CONTINUE_PROMPT, origin: "phone" });
  });

  it("resumes the existing outbox without adding a duplicate continuation", () => {
    const attachments = [
      {
        id: "file",
        name: "tests.ts",
        kind: "file" as const,
        path: "/tmp/tests.ts",
        size: 10,
        mimeType: "text/plain",
      },
    ];
    const original = limited({
      queueStatus: "paused",
      queuedMessages: [
        {
          id: "first",
          blockId: "first",
          text: "Check this file",
          attachments,
          error: "Quota exceeded",
        },
        { id: "second", text: "Then run tests", attachments: [] },
      ],
    });
    const resumed = resumeAnteUsageLimit(original);
    expect(resumed.blocks).toBe(original.blocks);
    expect(resumed.queuedMessages?.map((message) => message.id)).toEqual([
      "first",
      "second",
    ]);
    expect(resumed.queuedMessages?.[0].attachments).toBe(attachments);
    expect(resumed.queuedMessages?.[0].error).toBeUndefined();
    expect(canDispatchQueuedHead(resumed)).toBe(true);
  });

  it("keeps busy or ordinary conversations unchanged", () => {
    const busy = limited({ busy: true });
    const ordinary = limited({ usageLimit: undefined });
    expect(resumeAnteUsageLimit(busy)).toBe(busy);
    expect(resumeAnteUsageLimit(ordinary)).toBe(ordinary);
  });

  it("switches providers with a transcript recap instead of contacting the exhausted provider", () => {
    const original = limited();
    const plan = planComposerSwitch(original, "codex");
    expect(plan.kind).toBe("arm");
    if (plan.kind !== "arm") throw new Error("Expected a handoff");
    const resumed = resumeAnteUsageLimit({
      ...original,
      harness: "codex",
      providerAccountId: undefined,
      providerSessionId: undefined,
      pendingSwitch: plan.pending,
    });
    expect(pendingComposerSwitch(resumed)?.from).toBe("claude");
    expect(shouldAskOutgoingAgent(resumed)).toBe(false);
    expect(canDispatchQueuedHead(resumed)).toBe(true);
  });

  it("uses a fresh account-owned thread while preserving the conversation", () => {
    const original = limited();
    const resumed = switchAnteUsageLimitAccount(original, "account-work");
    expect(resumed.providerAccountId).toBe("account-work");
    expect(resumed.providerSessionId).toBeUndefined();
    expect(resumed.blocks.slice(0, 2)).toEqual(original.blocks);
    expect(pendingComposerSwitch(resumed)).toMatchObject({
      from: "claude",
      fromProviderSessionId: "old-thread",
      fromProviderAccountId: "default",
      skipOutgoingRecap: true,
    });
    expect(shouldAskOutgoingAgent(resumed)).toBe(false);
    expect(canDispatchQueuedHead(resumed)).toBe(true);
    expect(switchAnteUsageLimitAccount(original, "default")).toBe(original);
    const legacy = limited({ providerAccountId: undefined });
    expect(switchAnteUsageLimitAccount(legacy, "default")).toBe(legacy);
  });

  it("resumes the same provider session when its transcript was carried over", () => {
    const original = limited();
    const resumed = switchAnteUsageLimitAccount(original, "account-work", true);
    expect(resumed.providerAccountId).toBe("account-work");
    expect(resumed.providerSessionId).toBe("old-thread");
    expect(pendingComposerSwitch(resumed)).toBeNull();
    expect(resumed.usageLimit).toBeUndefined();
    expect(resumed.queuedMessages?.[0].text).toBe(CONTINUE_PROMPT);
  });

  it("shows recovery again if the replacement account also runs out", () => {
    const resumed = resumeAnteUsageLimit(limited());
    const stopped = applyHarnessEvent(resumed, {
      type: "session.error",
      message: "Quota exceeded",
    });
    expect(stopped.usageLimit).toEqual({});
    expect(stopped.queueStatus).toBe("paused");
    expect(canDispatchQueuedHead(stopped)).toBe(false);
  });
});
