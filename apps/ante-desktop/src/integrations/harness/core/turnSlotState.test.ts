import { afterEach, describe, expect, it } from "vitest";
import { newSession } from "../../../features/sessions/model/session";
import { sanitizeSessionForPersist } from "../../../features/sessions/data/sessionStore";
import { turnStage } from "../../../features/mobile/model/mobileStage";
import { sessionInfoFrom } from "../../../features/parallel/model/useParallelBridge";
import {
  orchestrationTaskLabel,
  summarizeOrchestration,
} from "../../../features/orchestration/model/orchestrationSummary";
import type { OrchestrationRun } from "../../../features/orchestration/model/orchestration";
import {
  RUNNING_AGENT_LIMITS_DEFAULT,
  loadRunningAgentLimits,
  runningAgentTurnSlotLimits,
  saveRunningAgentLimits,
} from "../../../features/settings/model/settings";
import { appendUser, applyHarnessEvent, stopStreaming } from "./apply";
import type { TurnSlotWait } from "./turnScheduler";

const wait: TurnSlotWait = {
  machine: "local",
  ahead: 2,
  limit: 4,
  scope: "machine",
  running: 4,
};

describe("a session whose turn waits for a slot", () => {
  it("records the wait, clears it on grant and when the turn stops, and never saves it", () => {
    let session = appendUser(newSession("codex", "/tmp"), "hi");
    session = applyHarnessEvent(session, { type: "turn.slot", wait });
    expect(session.slotWait).toEqual(wait);
    expect(sanitizeSessionForPersist(session)).not.toHaveProperty("slotWait");
    expect(applyHarnessEvent(session, { type: "turn.slot" }).slotWait).toBeUndefined();
    expect(stopStreaming(session).slotWait).toBeUndefined();
    // A stray wait after the turn ended is ignored.
    expect(
      applyHarnessEvent(stopStreaming(session), { type: "turn.slot", wait }).slotWait,
    ).toBeUndefined();
  });

  it("is still only starting for the phone, never accepted or running", () => {
    let session = appendUser(newSession("codex", "/tmp"), "hi");
    session = applyHarnessEvent(session, { type: "turn.slot", wait });
    expect(turnStage(session)).toMatchObject({ name: "starting", lastConfirmed: "accepted" });
    expect(session.turnReady).toBe(false);
  });

  it("tells the Parallel controller it waits", () => {
    let session = appendUser(newSession("codex", "/tmp"), "hi");
    session = applyHarnessEvent(session, { type: "turn.slot", wait });
    expect(sessionInfoFrom(session)).toMatchObject({ busy: true, slotWait: wait });
    expect(sessionInfoFrom(stopStreaming(session)).slotWait).toBeUndefined();
  });

  it("labels a Delegate worker as waiting for a slot", () => {
    const worker = applyHarnessEvent(
      { ...appendUser(newSession("codex", "/tmp"), "task"), id: "worker" },
      { type: "turn.slot", wait },
    );
    const run = {
      leadId: "lead",
      status: "active",
      tasks: [
        { sessionId: "worker", title: "Fix", harness: "codex", model: "m", status: "running" },
      ],
    } as unknown as OrchestrationRun;
    const summary = summarizeOrchestration(run, [worker]);
    expect(summary.tasks[0].slotWait).toEqual(wait);
    expect(orchestrationTaskLabel(summary.tasks[0], summary)).toBe("Waiting for a slot");
    const started = summarizeOrchestration(run, [stopStreaming(worker)]);
    expect(orchestrationTaskLabel(started.tasks[0], started)).toBe("Working");
  });
});

describe("running agents setting", () => {
  afterEach(() => localStorage.clear());

  it("defaults to automatic and converts to scheduler limits", () => {
    expect(loadRunningAgentLimits()).toEqual(RUNNING_AGENT_LIMITS_DEFAULT);
    expect(runningAgentTurnSlotLimits(RUNNING_AGENT_LIMITS_DEFAULT)).toEqual({
      overall: null,
      machines: {},
    });
    saveRunningAgentLimits({ overall: 6, machines: { local: 0, "ssh-1": "auto" } });
    expect(loadRunningAgentLimits()).toEqual({
      overall: 6,
      machines: { local: 0, "ssh-1": "auto" },
    });
    expect(runningAgentTurnSlotLimits(loadRunningAgentLimits())).toEqual({
      overall: 6,
      machines: { local: 0 },
    });
  });

  it("ignores values outside the offered range", () => {
    localStorage.setItem(
      "ante-desktop.runningAgentLimits",
      JSON.stringify({ overall: 999, machines: { local: -1, other: 3 } }),
    );
    expect(loadRunningAgentLimits()).toEqual({ overall: "auto", machines: { other: 3 } });
    localStorage.setItem("ante-desktop.runningAgentLimits", "not json");
    expect(loadRunningAgentLimits()).toEqual(RUNNING_AGENT_LIMITS_DEFAULT);
  });
});
