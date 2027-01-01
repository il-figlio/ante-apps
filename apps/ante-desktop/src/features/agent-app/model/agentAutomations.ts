import {
  automationScheduleLabel,
  createManualAutomationRun,
  listAutomations,
  setAutomationEnabled,
  type Automation,
} from "../../automations/model/automations";
import type { AppToolsHost } from "./agentMarkets";

export const AUTOMATION_ACTION_FIELDS = new Map<string, readonly string[]>([
  ["automations.list", []],
  ["automations.run", ["id"]],
  ["automations.setEnabled", ["id", "enabled"]],
]);

export type AutomationsScope = {
  /** Whether the caller may see automations of this project. */
  canAccess(cwd: string): boolean;
  host: { appTools?: AppToolsHost };
  /** Automation that created or launched the calling session, if any. */
  callerAutomationId?: string;
  /**
   * Asks the user before a change that outlives the session (throws when
   * refused). Absent: refused, since nobody could confirm.
   */
  confirm?(summary: string): Promise<void>;
};

const summary = (automation: Automation) => ({
  id: automation.id,
  name: automation.name,
  enabled: automation.enabled,
  schedule: automationScheduleLabel(automation),
  project: automation.cwd,
  nextRunAt: automation.nextRunAt,
  lastRunAt: automation.lastRunAt ?? null,
  lastRunStatus: automation.lastRunStatus ?? null,
  lastRunError: automation.lastRunError ?? null,
});

async function scoped(scope: AutomationsScope, id: unknown): Promise<Automation> {
  if (typeof id !== "string" || !id.trim() || id.length > 256)
    throw new Error("id must be a non-empty string");
  const found = (await listAutomations()).find(
    (automation) => automation.id === id && scope.canAccess(automation.cwd),
  );
  if (!found) throw new Error("Automation was not found");
  return found;
}

export async function handleAutomationsAction(
  action: string,
  input: Record<string, unknown>,
  scope: AutomationsScope,
): Promise<unknown> {
  switch (action) {
    case "automations.list": {
      const all = (await listAutomations()).filter((a) => scope.canAccess(a.cwd));
      return { total: all.length, automations: all.map(summary) };
    }
    case "automations.setEnabled": {
      if (typeof input.enabled !== "boolean")
        throw new Error("enabled must be a boolean");
      const automation = await scoped(scope, input.id);
      if (!scope.confirm)
        throw new Error("automations.setEnabled needs the user's confirmation, which is not available here");
      await scope.confirm(
        `${input.enabled ? "Resume" : "Pause"} the automation “${automation.name}”.`,
      );
      // As it is now: the copy from before the question would undo a change to it.
      const saved = await setAutomationEnabled(await scoped(scope, input.id), input.enabled);
      return summary(saved);
    }
    case "automations.run": {
      const automation = await scoped(scope, input.id);
      // Same rule as the quick-action menus: paused automations do not run.
      if (!automation.enabled)
        throw new Error(
          `“${automation.name}” is paused. Resume it with automations.setEnabled before running it.`,
        );
      // An automation's own session starting that automation again would loop.
      if (scope.callerAutomationId && scope.callerAutomationId === automation.id)
        throw new Error(
          `“${automation.name}” cannot run itself from one of its own sessions.`,
        );
      const launch = scope.host.appTools?.launchAutomation;
      if (!launch) throw new Error("Running automations is not available here");
      const run = await createManualAutomationRun(automation.id);
      await launch(automation, run);
      return { started: true, id: automation.id, name: automation.name, runId: run.id };
    }
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}
