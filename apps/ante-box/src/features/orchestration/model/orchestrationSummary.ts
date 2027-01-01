import type { OrchestrationRun, TaskStatus } from "./orchestration";
import type { ModelSource } from "./modelRouting";
import { sessionNeedsInput, type HarnessId, type Session } from "../../sessions/model/session";
import {
  SLOT_WAIT_TITLE,
  type TurnSlotWait,
} from "../../../integrations/harness/core/turnScheduler";

/** Small history projection; never includes prompts, results or credentials. */
export type OrchestrationSummary = {
  status: OrchestrationRun["status"];
  live?: boolean;
  tasks: {
    sessionId: string;
    title: string;
    harness: HarnessId;
    model: string;
    status: TaskStatus;
    /** Where the worker's model came from (modelRouting.ts). */
    decidedBy?: ModelSource;
    needsInput?: boolean;
    /**
     * Running for the run's worker budget, but waiting for an app-wide
     * running-turn slot (live only; never saved).
     */
    slotWait?: TurnSlotWait;
    /**
     * Running, but no harness activity for the silence window (live only;
     * never saved). Its lead was told; the worker was not stopped.
     */
    silent?: boolean;
  }[];
};

export function summarizeOrchestration(
  run: OrchestrationRun,
  sessions: readonly Session[],
): OrchestrationSummary {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return {
    status: run.status,
    live: true,
    tasks: run.tasks.map(({ sessionId, title, harness, model, status, decidedBy }) => {
      const session = byId.get(sessionId);
      return {
        sessionId,
        title,
        harness,
        model,
        status,
        ...(decidedBy ? { decidedBy } : {}),
        needsInput: !!session && sessionNeedsInput(session),
        ...(status === "running" && session?.slotWait
          ? { slotWait: session.slotWait }
          : {}),
      };
    }),
  };
}

export function orchestrationTaskLabel(
  task: OrchestrationSummary["tasks"][number],
  summary: OrchestrationSummary,
): string {
  if (task.needsInput) return "Needs input";
  if (
    !summary.live &&
    ["running", "cancelling", "queued"].includes(task.status)
  )
    return "Saved";
  if (summary.status === "paused" && task.status === "queued") return "Paused";
  if (summary.live && task.status === "running" && task.slotWait)
    return SLOT_WAIT_TITLE;
  if (summary.live && task.status === "running" && task.silent) return "Silent";
  return {
    queued: "Queued",
    running: "Working",
    cancelling: "Stopping",
    completed: "Done",
    failed: "Failed",
    blocked: "Needs review",
    interrupted: "Interrupted",
    cancelled: "Cancelled",
  }[task.status];
}
