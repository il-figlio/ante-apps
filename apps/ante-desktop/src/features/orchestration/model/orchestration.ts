import { previousAssignment } from "../../../shared/lib/desktopUpgrade";
import { isRetiredHarness, retiredNotice } from "../../sessions/model/retiredHarnesses";
import {
  chooseDelegatedModel,
  runRoutingPromptLines,
  type RunRouting,
} from "./modelRouting";
import { invoke } from "@tauri-apps/api/core";
import { HARNESSES, type ApprovalToolRequest, type HarnessId, type RuntimeMode, type Session } from "../../sessions/model/session";
import { pathKey } from "../../../shared/lib/paths";
import { modelRegistryHints } from "../../sessions/model/models";
import { withSessionClaim } from "../../sessions/model/windowSessions";
import {
  canAskHarnessQuestions,
  canSteerHarness,
} from "../../../integrations/harness/core/registry";
import type { ApprovalDecision, HarnessEvent } from "../../../integrations/harness/core/types";
import { pendingApprovalForSession } from "../../notifications/model/approvalToast";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import {
  MAX_ORCHESTRATION_WORKERS,
  MIN_ORCHESTRATION_WORKERS,
  validateOrchestrationSettings,
  validateProposedTasks,
  type OrchestrationChoice,
  type OrchestrationProposal,
} from "./orchestrationPlan";
import {
  normalizeOrchestrationRun,
  orchestrationCheckoutCwd,
  orchestrationWorkspace,
  workspaceIdentity,
  type OrchestrationDispatch,
  type OrchestrationRun,
  type OrchestrationTask,
  type OrchestrationWorkspace,
} from "./orchestrationState";
import {
  VIEW_DISPATCH_ERROR_MAX_CHARS,
  WORKER_SILENCE_CHECK_MS,
  WORKER_SILENCE_MS,
  boundHeadTail,
  boundTaskViews,
  buildLeadReport,
  checkWorkerSilence,
  deliveredByRead,
  isSettledStatus,
  noteWorkerActivity,
  reportWakesLead,
  startWorkerWatch,
  type LeadReportItem,
  type WorkerWatch,
} from "./leadReports";

/**
 * Reports that land within this window of the first one wake the lead as one
 * turn. Settling goes through a save round-trip, so workers finishing "at the
 * same time" rarely share a single task tick.
 */
export const LEAD_REPORT_COALESCE_MS = 250;
export {
  orchestrationCheckoutCwd,
  orchestrationProjectCwd,
  orchestrationWorkspace,
  workspaceIdentity,
} from "./orchestrationState";
export type {
  DispatchStage,
  DispatchState,
  OrchestrationDispatch,
  OrchestrationRun,
  OrchestrationTask,
  OrchestrationWorkspace,
  TaskStatus,
  WorkspacePolicy,
} from "./orchestrationState";
/** Control actions refused while the lead's turn is phone-origin. */
export const PHONE_LEAD_REFUSED: ReadonlySet<string> = new Set([
  "message",
  "retry",
  "steer",
  "review",
  "finish",
  "answer",
  "cancel",
]);
/** A worker gets a Git checkout of its own, and creating one is the desktop's alone. */
export const PHONE_DELEGATE_REFUSED =
  "This worker needs its own Git checkout, and only the desktop can create one. Delegate the task from the desktop.";
export type ControlOutcome = {
  status: "completed" | "failed" | "cancelled";
  text: string;
  error?: string;
};
export type WorkerPreparation = {
  scratchDir?: string;
  workspace: OrchestrationWorkspace;
};
export type OrchestrationHost = {
  session(id: string): Session | undefined;
  sessions(): Session[];
  choices(): { harness: HarnessId; models: { id: string; name: string }[] }[];
  createWorker(
    run: OrchestrationRun,
    task: OrchestrationTask,
  ): Promise<WorkerPreparation>;
  integrateWorker(
    run: OrchestrationRun,
    task: OrchestrationTask,
  ): Promise<{ files: string[]; alreadyApplied: number }>;
  /** Returns false when unreviewed changes require the worktree to be kept. */
  cleanupWorker(
    run: OrchestrationRun,
    task: OrchestrationTask,
    onlyIfUnchanged: boolean,
  ): Promise<boolean>;
  submit(
    id: string,
    text: string,
    done: (outcome: ControlOutcome) => void,
  ): void;
  stop(id: string): Promise<void>;
  /** Where the lead's current turn came from; "phone" turns may not widen anything (N4). */
  turnOrigin?(id: string): "phone" | "desktop" | "habit";
  /** The mode the phone showed for that turn. */
  shownMode?(id: string): RuntimeMode | undefined;
  /** Redirect a worker mid-turn, without discarding what it has already done. */
  steer(id: string, text: string): Promise<void>;
  /** Answer on a worker's behalf; the lead, not the user, decides. */
  respondApproval(
    id: string,
    requestId: number,
    decision: ApprovalDecision,
  ): void;
  answerQuestion(id: string, requestId: number, reply: UserQuestionReply): void;
};
type Storage = {
  save(run: OrchestrationRun): Promise<void>;
  load(id: string): Promise<OrchestrationRun | null>;
  enable(id: string, cwd: string): Promise<string>;
  disable(id: string): Promise<void>;
  scopes(cwd: string, files: string[]): Promise<string[]>;
  resolvePath(path: string): Promise<string>;
};
const storage: Storage = {
  save: (run) =>
    invoke("control_save", { leadId: run.leadId, state: JSON.stringify(run) }),
  load: async (id) => {
    const raw = await invoke<string | null>("control_load", { leadId: id });
    if (!raw) return null;
    const run = JSON.parse(raw) as OrchestrationRun;
    if (
      (run.version !== 1 && run.version !== 2) ||
      run.leadId !== id ||
      !Array.isArray(run.tasks)
    )
      throw new Error("Unsupported orchestration history");
    return normalizeOrchestrationRun(run);
  },
  enable: (sessionId, cwd) => invoke("control_enable", { sessionId, cwd }),
  disable: (sessionId) => invoke("control_disable", { sessionId }),
  scopes: (cwd, files) => invoke("control_scopes", { cwd, files }),
  resolvePath: (path) => invoke("control_write_path", { path }),
};

/**
 * One comparison form for scopes returned by Rust and paths reported by a
 * harness. Windows canonicalize uses the extended `\\?\D:\...` form while
 * providers usually report `D:\...`; both must describe the same location.
 */
export function orchestrationPathKey(value: string): string {
  let slashed = value.replace(/\\/g, "/");
  if (/^\/\/\?\/unc\//i.test(slashed)) slashed = `//${slashed.slice(8)}`;
  else if (/^\/\/\?\/[a-z]:\//i.test(slashed)) slashed = slashed.slice(4);

  const prefix = slashed.startsWith("//")
    ? "//"
    : /^[A-Za-z]:\//.test(slashed)
      ? slashed.slice(0, 3)
      : slashed.startsWith("/")
        ? "/"
        : "";
  const parts: string[] = [];
  for (const part of slashed.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return pathKey(`${prefix}${parts.join("/")}` || ".");
}

const scopeContains = (scope: string, path: string) =>
  path === scope || path.startsWith(scope.endsWith("/") ? scope : `${scope}/`);

export function scopesOverlap(a: string[], b: string[]): boolean {
  return a.some((left) => {
    const leftKey = orchestrationPathKey(left);
    return b.some((right) => {
      const rightKey = orchestrationPathKey(right);
      return (
        scopeContains(leftKey, rightKey) || scopeContains(rightKey, leftKey)
      );
    });
  });
}
const activeTask = (task: OrchestrationTask) =>
  task.status === "running" || task.status === "cancelling";
export const sameCheckout = (a: string, b: string) =>
  pathKey(a.replace(/\\/g, "/")) === pathKey(b.replace(/\\/g, "/"));
/** Like a stored result (20,000 characters), but start and end. */
const STORED_ERROR_MAX_CHARS = 20_000;
/** One settled outcome of one task, as a view showed it. */
const viewedKey = (leadId: string, task: OrchestrationTask) =>
  `${leadId}:${task.id}:${task.lastDispatchId ?? ""}:${task.status}`;
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const recoveryTurn = (reason: string) =>
  `Continue the existing assignment from its retained worker checkout. The previous turn was stopped because the orchestration run was interrupted: ${reason}\n\nInspect the current files and prior conversation before acting. Preserve completed work, do not repeat destructive or external operations, remain inside the assigned write scope, run the remaining focused checks, and report what was already done versus what you completed now.`;

const ASSIGNMENT_BLOCK =
  /(?:\r?\n[ \t]*)*<ante_assignment\b[^>]*>[\s\S]*?<\/ante_assignment>/gi;

/** Prompt the worker receives, including the envelope the transcript hides. */
export function workerTurnPrompt(
  prompt: string,
  files: string[],
  scratchDir?: string,
): string {
  const scratch = scratchDir
    ? ` Temporary helpers and test output may be written in your private scratch directory: ${JSON.stringify(scratchDir)}. TMPDIR, TMP and TEMP point there. Use this directory for scratch files; do not write elsewhere outside the project. Deliver final changes in your assigned project files.`
    : "";
  return `${prompt}\n\n<ante_assignment>\nYou are a worker managed by an Ante Desktop lead. Work only in the checkout selected for this run. The workspace, scope and Git rules in this assignment envelope override any contradictory wording in the task text above. Your assigned write scope is: ${files.join(", ")}.${scratch} Read other files as needed, but do not edit outside your scope. If another file or shared operation is needed, report the blocker and stop so the lead can expand or create a new assignment. Do not spawn agents, create worktrees, switch branches, stage, commit, push, install dependencies or run broad formatters/generators. A task owning '.' may run explicitly requested project-wide validation or generation, but Git finalization remains the lead's responsibility after integration. Other workers may be working concurrently in separate checkouts; do not rely on their work until the lead has accepted it. Report focused checks, changed files, remaining issues and a concise final result.\n</ante_assignment>`;
}

/** Task text a person should see: the assignment envelope stays in the send. */
export function visibleUserPrompt(text: string): string {
  return text.replace(ASSIGNMENT_BLOCK, "").replace(previousAssignment, "").trimEnd();
}

function text(value: unknown, label: string, max = 30_000): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Invalid ${label}: provide a non-empty string`);
  if (value.length > max)
    throw new Error(`Invalid ${label}: keep it under ${max} characters`);
  return value.trim();
}
function strings(value: unknown, label: string, max = 64): string[] {
  if (!Array.isArray(value))
    throw new Error(`Invalid ${label}: provide an array of strings`);
  if (value.length > max)
    throw new Error(`Invalid ${label}: at most ${max} entries`);
  return [...new Set(value.map((item) => text(item, label, 512)))];
}
/**
 * A mistyped field must fail loudly rather than silently change the task. A
 * Map, so an action named after an Object member is still just unknown.
 */
const FIELDS = new Map<string, string[]>([
  ["list", []],
  [
    "delegate",
    ["title", "harness", "model", "prompt", "files", "dependsOn", "decidedBy", "decisionNote"],
  ],
  ["get", ["taskId"]],
  ["message", ["taskId", "text"]],
  ["retry", ["taskId", "text", "files"]],
  ["cancel", ["taskId"]],
  ["wait", ["timeoutSeconds"]],
  ["review", ["taskId"]],
  ["finish", []],
  ["steer", ["taskId", "text"]],
  ["respond", ["taskId", "requestId", "decision"]],
  ["answer", ["taskId", "requestId", "answers", "skip"]],
]);
function checkFields(action: string, input: Record<string, unknown>) {
  const allowed = FIELDS.get(action);
  if (!allowed)
    throw new Error(
      `Unknown action "${action}". Use one of: ${[...FIELDS.keys()].join(", ")}. Run the control CLI with --help.`,
    );
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new Error(
      `Unknown ${action} field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. ${allowed.length ? `${action} accepts: ${allowed.join(", ")}.` : `${action} takes no input.`}`,
    );
}
/**
 * Quote the executable for the shell the lead runs in, and only when needed.
 * The path is absolute, so a leading slash means a POSIX shell — where a
 * backslash escapes rather than separates, and so is never safe bare.
 */
export function shellPath(path: string): string {
  if (path.startsWith("/"))
    return /^[A-Za-z0-9._/:-]+$/.test(path)
      ? path
      : `'${path.replace(/'/g, `'\\''`)}'`;
  return /[\s"]/.test(path) ? `"${path.replace(/"/g, "")}"` : path;
}
/** Map the lead's chosen option IDs onto the worker's own question shape. */
function questionAnswers(
  value: unknown,
  questions: { id: string; options: { id: string }[] }[] = [],
): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      'answers must be an object of questionId -> [optionId], or pass {"skip":true}',
    );
  const answers: Record<string, string[]> = {};
  for (const [id, chosen] of Object.entries(value)) {
    const question = questions.find((entry) => entry.id === id);
    if (!question)
      throw new Error(
        `Unknown question "${id}". Ask for: ${listed(questions.map((entry) => entry.id)) || "none"}.`,
      );
    const ids = strings(chosen, `answers.${id}`, 16);
    const unknown = ids.filter(
      (option) => !question.options.some((entry) => entry.id === option),
    );
    if (unknown.length)
      throw new Error(
        `Unknown option${unknown.length > 1 ? "s" : ""} for "${id}": ${listed(unknown)}. Choose from: ${listed(question.options.map((entry) => entry.id))}.`,
      );
    answers[id] = ids;
  }
  if (!Object.keys(answers).length)
    throw new Error('Answer at least one question, or pass {"skip":true}');
  return answers;
}
const listed = (values: string[], max = 12) =>
  values.length > max
    ? `${values.slice(0, max).join(", ")} (+${values.length - max} more)`
    : values.join(", ");

/** What a lead can be shown of a worker's call without flooding its context on every poll. */
const LEAD_REQUEST_MAX = 16_000;
function leadApprovalRequest(request: ApprovalToolRequest | undefined) {
  if (!request) return { requestNotShown: "The worker's agent did not state the full call. Ask the user before allowing it." };
  return JSON.stringify(request).length > LEAD_REQUEST_MAX
    ? { requestNotShown: "The full call is too long to show here. Ask the user to review it in the worker's conversation before allowing it." }
    : { request };
}

export class Orchestrator {
  private runs: OrchestrationRun[] = [];
  private listeners = new Set<() => void>();
  private loaded = new Set<string>();
  private deleted = new Set<string>();
  private persisted = new Map<string, OrchestrationRun>();
  private saves = Promise.resolve();
  private actions = Promise.resolve();
  private pumping = false;
  private starting = new Set<string>();
  private pumpAgain = false;
  private waking = new Set<string>();
  private blocked = new Map<string, string>();
  private announced = new Map<string, Set<string>>();
  /** Harness activity per running dispatch (in memory; a restart interrupts workers anyway). */
  private watches = new Map<string, WorkerWatch>();
  /**
   * Silence news the lead has not seen yet, per lead and task. A silent worker
   * that recovers before the lead heard about it simply drops its note.
   */
  private notes = new Map<
    string,
    Map<string, { kind: "silent" | "recovered"; silentForMs: number }>
  >();
  private silenceTimer: ReturnType<typeof setInterval> | null = null;
  /** Owed results a `list`/`wait` reply already showed, possibly trimmed. */
  private viewed = new Set<string>();
  /** Async write checks are isolated per dispatch, including retries. */
  private writeChecks = new Map<string, Set<Promise<void>>>();
  private inflight = new Map<
    string,
    { signature: string; promise: Promise<unknown> }
  >();
  private host: OrchestrationHost | null = null;
  constructor(private readonly store: Storage = storage) {}
  bind(host: OrchestrationHost) {
    this.host = host;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.runs;
  run(id: string) {
    return this.runs.find((run) => run.leadId === id);
  }
  forSession(id: string) {
    return this.runs.find(
      (run) =>
        run.leadId === id || run.tasks.some((task) => task.sessionId === id),
    );
  }
  resumeBlocker(leadId: string, checkoutCwd?: string): Session | undefined {
    const lead = this.host?.session(leadId);
    if (!lead) return undefined;
    const cwd =
      checkoutCwd ??
      (this.run(leadId)
        ? orchestrationCheckoutCwd(this.run(leadId)!)
        : (lead.worktreeCwd ?? lead.cwd));
    return this.host
      ?.sessions()
      .find(
        (session) =>
          session.id !== leadId &&
          session.busy &&
          sameCheckout(session.worktreeCwd ?? session.cwd, cwd),
      );
  }
  resumeLeadBusy(leadId: string): boolean {
    return !!this.host?.session(leadId)?.busy;
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }
  private async commit(run: OrchestrationRun) {
    run = normalizeOrchestrationRun(run);
    this.runs = [
      ...this.runs.filter((entry) => entry.leadId !== run.leadId),
      run,
    ];
    this.emit();
    this.syncSilenceTimer();
    const saved = this.saves
      .catch(() => undefined)
      .then(async () => {
        await this.store.save(run);
        this.persisted.set(run.leadId, run);
      });
    this.saves = saved;
    try {
      await saved;
    } catch (error) {
      const current = this.run(run.leadId)!;
      const running = current.tasks.filter(activeTask);
      this.runs = this.runs.map((entry) =>
        entry.leadId === run.leadId
          ? {
              ...entry,
              status: "paused",
              error: `Could not save run: ${messageOf(error)}`,
              tasks: entry.tasks.map((task) =>
                activeTask(task) ? { ...task, status: "cancelling" } : task,
              ),
            }
          : entry,
      );
      this.emit();
      // Keep the checkout reserved until processes have stopped, even if the
      // database is unavailable. Resume sends a recovery turn into the same
      // retained checkout instead of pretending the interrupted turn finished.
      await Promise.allSettled(
        [run.leadId, ...running.map((task) => task.sessionId)].map(
          async (id) => {
            await this.host?.stop(id);
            const latest = this.run(run.leadId)!;
            const stoppedTask = latest.tasks.find(
              (task) => task.sessionId === id && activeTask(task),
            );
            this.runs = this.runs.map((entry) =>
              entry.leadId === run.leadId
                ? {
                    ...latest,
                    tasks: latest.tasks.map((task) =>
                      task.sessionId === id && activeTask(task)
                        ? {
                            ...task,
                            status: "interrupted",
                            accepted: false,
                            delivered: true,
                            activeDispatchId: undefined,
                            ...(task.activeDispatchId
                              ? { lastDispatchId: task.activeDispatchId }
                              : {}),
                            error:
                              "Stopped because run history could not be saved. Resume will continue from the retained worker checkout.",
                            recoveryPrompt: recoveryTurn(
                              "run history could not be saved",
                            ),
                          }
                        : task,
                    ),
                    dispatches: (latest.dispatches ?? []).map((dispatch) =>
                      dispatch.id === stoppedTask?.activeDispatchId
                        ? {
                            ...dispatch,
                            state: "interrupted",
                            stage: "settled",
                            updatedAt: Date.now(),
                            error:
                              "Stopped because run history could not be saved.",
                          }
                        : dispatch,
                    ),
                  }
                : entry,
            );
            this.emit();
          },
        ),
      );
      throw error;
    }
  }
  private async patchTask(
    leadId: string,
    id: string,
    patch: Partial<OrchestrationTask>,
  ) {
    const run = this.run(leadId);
    if (run)
      await this.commit({
        ...run,
        tasks: run.tasks.map((task) =>
          task.id === id ? { ...task, ...patch } : task,
        ),
      });
  }
  private async patchDispatch(
    leadId: string,
    dispatchId: string,
    patch: Partial<OrchestrationDispatch>,
  ) {
    const run = this.run(leadId);
    if (run)
      await this.commit({
        ...run,
        dispatches: (run.dispatches ?? []).map((dispatch) =>
          dispatch.id === dispatchId
            ? { ...dispatch, ...patch, updatedAt: Date.now() }
            : dispatch,
        ),
      });
  }
  private async cleanupUnchangedWorker(
    leadId: string,
    taskId: string,
  ): Promise<boolean> {
    const run = this.run(leadId);
    const task = run?.tasks.find((entry) => entry.id === taskId);
    if (!run || !task || task.workspacePolicy === "shared" || !task.workspace)
      return true;
    try {
      const cleaned = await this.host?.cleanupWorker(run, task, true);
      if (!cleaned) return false;
      const current = this.run(leadId);
      if (!current) return false;
      await this.commit({
        ...current,
        tasks: current.tasks.map((entry) =>
          entry.id === taskId ? { ...entry, workspace: undefined } : entry,
        ),
        dispatches: (current.dispatches ?? []).map((dispatch) =>
          dispatch.id === task.lastDispatchId
            ? {
                ...dispatch,
                stage: "cleaned",
                cleanupError: undefined,
                updatedAt: Date.now(),
              }
            : dispatch,
        ),
      });
      return true;
    } catch (error) {
      if (task.lastDispatchId)
        await this.patchDispatch(leadId, task.lastDispatchId, {
          cleanupError: messageOf(error),
        });
      return false;
    }
  }
  async hydrate(id: string) {
    if (this.loaded.has(id) || this.run(id)) return;
    this.loaded.add(id);
    try {
      const loaded = await this.store.load(id);
      if (!loaded || this.run(id) || this.deleted.has(id)) return;
      const run = normalizeOrchestrationRun(loaded);
      if (run.status === "active" || run.tasks.some(activeTask)) {
        await Promise.all(
          [
            id,
            ...run.tasks.filter(activeTask).map((task) => task.sessionId),
          ].map((sessionId) => this.host?.stop(sessionId)),
        );
        await this.store.disable(id);
      }
      const interrupted = new Set(
        run.tasks
          .filter(activeTask)
          .map((task) => task.activeDispatchId)
          .filter((dispatchId): dispatchId is string => !!dispatchId),
      );
      await this.commit({
        ...run,
        status: run.status === "active" ? "paused" : run.status,
        tasks: run.tasks.map((task) =>
          activeTask(task)
            ? {
                ...task,
                status: "interrupted",
                activeDispatchId: undefined,
                ...(task.activeDispatchId
                  ? { lastDispatchId: task.activeDispatchId }
                  : {}),
                accepted: false,
                error:
                  "Interrupted while Ante Desktop was not running. Resume will continue from the retained worker checkout.",
                recoveryPrompt: recoveryTurn(
                  "Ante Desktop stopped while the worker was running",
                ),
                delivered: true,
              }
            : { ...task, delivered: task.accepted || task.status === "queued" },
        ),
        dispatches: (run.dispatches ?? []).map((dispatch) =>
          interrupted.has(dispatch.id)
            ? {
                ...dispatch,
                state: "interrupted",
                stage: "settled",
                updatedAt: Date.now(),
                error: "Interrupted while Ante Desktop was not running.",
              }
            : dispatch,
        ),
        error:
          run.status === "active"
            ? "Run interrupted while Ante Desktop was not running. Worker checkouts were retained; Resume will continue them."
            : run.error,
        lastPauseReason:
          run.status === "active"
            ? "Ante Desktop stopped while the orchestration run was active."
            : run.lastPauseReason,
      });
    } catch (error) {
      this.loaded.delete(id);
      throw error;
    }
  }
  async start(
    leadId: string,
    allowedHarnesses: HarnessId[],
    maxWorkers: number,
    approved?: {
      proposalId: string;
      allowedModels: OrchestrationChoice[];
      tasks: OrchestrationTask[];
      routing?: RunRouting;
    },
  ) {
    if (this.starting.has(leadId))
      throw new Error("The run is already starting");
    this.starting.add(leadId);
    try {
      await this.startRun(leadId, allowedHarnesses, maxWorkers, approved);
    } finally {
      this.starting.delete(leadId);
    }
  }
  async startApproved(
    leadId: string,
    proposalId: string,
    proposal: OrchestrationProposal,
  ) {
    if (proposal.status !== "ready")
      throw new Error("Review a completed proposal before starting");
    const settings = validateOrchestrationSettings(proposal.settings);
    const planned = validateProposedTasks(
      proposal.tasks,
      settings,
      proposal.checkoutCwd ?? proposal.cwd,
    );
    const lead = this.host?.session(leadId);
    if (
      !lead ||
      !sameCheckout(lead.cwd, proposal.cwd) ||
      !sameCheckout(
        lead.worktreeCwd ?? lead.cwd,
        proposal.checkoutCwd ?? proposal.cwd,
      )
    )
      throw new Error("Return to the proposal's checkout before starting");
    const available = this.host!.choices();
    const allowedModels = settings.choices.filter((choice) =>
      available.some(
        (entry) =>
          entry.harness === choice.harness &&
          entry.models.some((model) => model.id === choice.model),
      ),
    );
    if (
      planned.some(
        (task) =>
          !allowedModels.some(
            (choice) =>
              choice.harness === task.harness && choice.model === task.model,
          ),
      )
    )
      throw new Error(
        "An assigned model is no longer available. Change that assignment before starting.",
      );
    const ids = new Map(planned.map((task) => [task.id, crypto.randomUUID()]));
    const tasks: OrchestrationTask[] = await Promise.all(
      planned.map(async (task) => ({
        ...task,
        id: ids.get(task.id)!,
        assignmentId: task.id,
        sessionId: crypto.randomUUID(),
        scopes: await this.store.scopes(
          lead.worktreeCwd ?? lead.cwd,
          task.files,
        ),
        dependsOn: task.dependsOn.map((id) => ids.get(id)!),
        status: "queued",
        accepted: false,
        delivered: true,
        result: "",
        workspacePolicy: "isolated-child",
      })),
    );
    const currentLead = this.host?.session(leadId);
    if (
      !currentLead ||
      !sameCheckout(
        currentLead.worktreeCwd ?? currentLead.cwd,
        proposal.checkoutCwd ?? proposal.cwd,
      )
    )
      throw new Error("Return to the proposal's checkout before starting");
    await this.start(
      leadId,
      [...new Set(allowedModels.map((choice) => choice.harness))],
      settings.maxWorkers,
      {
        proposalId,
        allowedModels,
        tasks,
        routing: {
          request: proposal.request,
          ...(settings.routingRules ? { rules: settings.routingRules } : {}),
          ...(settings.defaultWorker ? { defaultWorker: settings.defaultWorker } : {}),
          ...(settings.composer ? { composer: settings.composer } : {}),
        },
      },
    );
    this.host!.submit(
      leadId,
      `The user confirmed the orchestration card, including any edits. The app has already queued the exact assignments below; do not delegate duplicates. Supervise them through the control CLI, review their changes, request corrections when needed, and finish the original request.\n\nOriginal request:\n${proposal.request}\n\nApproved assignments:\n${JSON.stringify(tasks.map(({ id, title, prompt, harness, model, modelSettings, files, dependsOn }) => ({ taskId: id, title, prompt, harness, model, modelSettings, files, dependsOn })))}`,
      (outcome) => {
        if (outcome.status !== "completed")
          void this.pause(
            leadId,
            outcome.error ??
              "The lead was interrupted. Its agents were stopped; review and resume the run.",
          ).catch(console.error);
      },
    );
  }
  private async startRun(
    leadId: string,
    allowedHarnesses: HarnessId[],
    maxWorkers: number,
    approved?: {
      proposalId: string;
      allowedModels: OrchestrationChoice[];
      tasks: OrchestrationTask[];
      routing?: RunRouting;
    },
  ) {
    const lead = this.host?.session(leadId);
    if (!lead) throw new Error("The orchestration lead is unavailable");
    if (lead.busy)
      throw new Error(
        this.run(leadId)?.status === "paused"
          ? "Wait for the lead's interrupted turn to finish before resuming orchestration"
          : "Wait for the lead's current turn to finish",
      );
    const workspace = workspaceIdentity(
      lead.cwd,
      lead.worktreeCwd ?? lead.cwd,
      lead.branch,
    );
    if (
      !Number.isInteger(maxWorkers) ||
      maxWorkers < MIN_ORCHESTRATION_WORKERS ||
      maxWorkers > MAX_ORCHESTRATION_WORKERS
    )
      throw new Error(
        `Choose ${MIN_ORCHESTRATION_WORKERS} to ${MAX_ORCHESTRATION_WORKERS} workers`,
      );
    const available = this.host!.choices().map((choice) => choice.harness);
    if (
      !allowedHarnesses.length ||
      allowedHarnesses.some((id) => !available.includes(id))
    )
      throw new Error("Choose installed worker harnesses");
    const previous = this.run(leadId);
    if (
      previous?.status === "active" ||
      (approved && previous?.status === "paused")
    )
      throw new Error("Stop the current run before starting another proposal");
    if (previous?.tasks.some(activeTask))
      throw new Error(
        previous.status === "paused"
          ? "Wait for interrupted agents to stop before resuming orchestration"
          : "Stop active workers before changing the run",
      );
    if (
      previous?.status === "paused" &&
      !sameCheckout(orchestrationCheckoutCwd(previous), workspace.checkoutCwd)
    )
      throw new Error(
        "Return the lead to its original checkout before resuming orchestration",
      );
    const blocker = this.resumeBlocker(leadId, workspace.checkoutCwd);
    if (blocker) {
      const label = blocker.title.trim() || blocker.id;
      throw new Error(
        `"${label}" is still running in this checkout. Stop it before ${
          previous?.status === "paused"
            ? "resuming orchestration"
            : "starting orchestration"
        }.`,
      );
    }
    const [canonicalRoot] = await this.store.scopes(workspace.checkoutCwd, [
      ".",
    ]);
    const cli = await this.store.enable(leadId, workspace.checkoutCwd);
    const resumedTasks =
      previous?.status === "paused"
        ? previous.tasks.map((task) =>
            task.status === "interrupted"
              ? {
                  ...task,
                  status: "queued" as const,
                  error: undefined,
                  delivered: true,
                  accepted: false,
                  activeDispatchId: undefined,
                  recoveryPrompt:
                    task.recoveryPrompt ??
                    recoveryTurn(
                      previous.error ??
                        previous.lastPauseReason ??
                        "the run was paused",
                    ),
                }
              : task,
          )
        : [];
    try {
      await this.host!.stop(leadId); // Refresh the child environment before its next turn.
      await this.commit({
        version: 2,
        leadId,
        cwd: lead.cwd,
        workspace,
        canonicalRoot,
        cli,
        status: "active",
        allowedHarnesses: [...new Set(allowedHarnesses)],
        allowedModels:
          approved?.allowedModels ??
          (previous?.status === "paused" ? previous.allowedModels : undefined),
        proposalId:
          approved?.proposalId ??
          (previous?.status === "paused" ? previous.proposalId : undefined),
        routing:
          approved?.routing ??
          (previous?.status === "paused" ? previous.routing : undefined),
        maxWorkers,
        tasks:
          approved?.tasks ??
          (previous?.status === "paused" ? resumedTasks : []),
        dispatches:
          previous?.status === "paused" ? (previous.dispatches ?? []) : [],
        continuations: 0,
        requests: previous?.status === "paused" ? previous.requests : {},
        lastPauseReason:
          previous?.status === "paused"
            ? (previous.error ?? previous.lastPauseReason)
            : undefined,
      });
    } catch (error) {
      await this.store.disable(leadId);
      throw error;
    }
    void this.pump();
    this.sync();
  }
  submissionError(id: string, managed = false): string | null {
    if (managed) return null;
    const session = this.host?.session(id);
    if (!session) return null;
    const own = this.forSession(id);
    if (
      own &&
      own.leadId !== id &&
      (own.status === "active" || own.tasks.some(activeTask))
    )
      return "This worker is managed by the orchestrator. Send instructions through its lead or stop the run first.";
    const other = this.runs.find(
      (run) =>
        (run.status === "active" || run.tasks.some(activeTask)) &&
        run.leadId !== id &&
        sameCheckout(
          orchestrationCheckoutCwd(run),
          session.worktreeCwd ?? session.cwd,
        ),
    );
    if (other)
      return "This checkout has an active orchestrator. Stop that run before starting independent work.";
    if (own?.status === "paused")
      return "Resume or stop orchestration before sending the lead another turn.";
    if (
      own?.status === "active" &&
      !sameCheckout(
        orchestrationCheckoutCwd(own),
        session.worktreeCwd ?? session.cwd,
      )
    )
      return "Return the lead to its original project or stop orchestration first.";
    return null;
  }
  prompt(id: string, prompt: string): string {
    const run = this.run(id);
    if (!run || run.status !== "active") return prompt;
    const cli = `${shellPath(run.cli)} control`;
    // Only promise what the run's workers can do: a harness that cannot take
    // guidance mid-turn or pause on a question never sees those instructions.
    const steerable = run.allowedHarnesses.some((harness) => canSteerHarness(harness));
    const askable = run.allowedHarnesses.some((harness) =>
      canAskHarnessQuestions(harness),
    );
    const needsInput = askable
      ? "When one needs an approval or answers a question, list, get and wait report it as needsInput on that task, and you decide with respond or answer"
      : "When one needs an approval, list, get and wait report it as needsInput on that task, and you decide with respond";
    const routingLines = runRoutingPromptLines(run.routing);
    const routing = routingLines.length ? `\n${routingLines.join("\n")}` : "";
    const steering = steerable
      ? "Steer a running agent with steer to correct its course without losing its work; use message only once it has stopped."
      : "A running agent cannot take guidance mid-turn: wait for it to stop, then use message to correct its course.";
    const phoneTurn =
      this.host?.turnOrigin?.(id) === "phone"
        ? `\nThis turn came from the phone, so delegate is unavailable. ${PHONE_DELEGATE_REFUSED}`
        : "";
    return `${prompt}\n\n<ante_orchestration>\nYou are the lead of a local Ante Desktop run. Coordinate the user's task using ${cli}. Run \`${cli} --help\` before your first command; it documents every action, its exact JSON fields and the retry rule. Credentials are already in your environment; never print them.\nEach call prints one JSON line and exits non-zero unless "ok" is true; read the "error" text, it says what to do next. Unknown JSON fields are rejected rather than ignored, so fix the field name instead of guessing. If a call fails before reaching Ante Desktop, retry it with the "requestId" from that response so the work is never queued twice.\nUse list to discover allowed harness/model IDs. Delegate bounded tasks with project-relative files (directories reserve their descendants), self-contained prompts and dependsOn task IDs. Use the checkout selected for this run. You may read and plan; leave project file edits to workers. Never start workers outside this CLI. Workers with overlapping files are queued. For project-wide validation, generators or broad formatting, assign a separate task with files ["."] and wait for other workers to finish. Workers must never commit, push, switch branches or write outside the selected checkout. If the user requested those final operations, review and integrate every worker, call finish, then perform the explicitly authorized finalization yourself from the lead checkout.\nAgents never prompt the user. ${needsInput}; it stays stopped until you do. Judge the request against the task you assigned, and put it to the user in this conversation only when the call is genuinely theirs.\n${steering} Read results with get or wait; completed means a turn finished, not that the work passed review. Review the actual changes, message a worker for fixes, and use review to accept each completed task. A scope-blocked worker is isolated to that task: use message if it should stay within its existing scope, retry with corrected project-relative files if the assignment was too narrow, or cancel it if no longer needed. Never expand scope merely to excuse an unexpected write. Call finish only when required work and combined validation are complete. You receive worker results automatically when idle, together in one message; use bounded wait calls while supervising. A result you have read in full with get, list or wait is not sent again. list and wait trim long results (resultTruncated, resultChars); get returns one task in full. A worker with no activity for ${Math.round(WORKER_SILENCE_MS / 60_000)} minutes is reported as silent (silentForMs); it keeps running until you steer or cancel it. If the run is paused, list/get/wait remain readable and explain the reason. Stop polling, report that reason, and ask the user to click Resume; Resume automatically continues interrupted workers from their retained checkouts. Do not expose credentials, create worktrees, switch branches or silently escalate worker permissions.${routing}${phoneTurn}\n</ante_orchestration>`;
  }
  async handle(
    leadId: string,
    requestId: string,
    action: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    checkFields(action, input);
    const signature = JSON.stringify({ action, input });
    const key = `${leadId}:${requestId}`;
    const receipts = this.persisted.get(leadId)?.requests;
    const previous =
      receipts &&
      Object.prototype.hasOwnProperty.call(receipts, requestId) &&
      typeof receipts[requestId]?.signature === "string"
        ? receipts[requestId]
        : undefined;
    if (previous) {
      if (previous.signature !== signature)
        throw new Error("Request ID was already used with different input");
      return previous.result;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      if (pending.signature !== signature)
        throw new Error("Request ID was already used with different input");
      return pending.promise;
    }
    if (action === "wait") return this.wait(leadId, input);
    // Calls wait for each other: one made in a phone turn stays the phone's, whatever turn runs by then.
    const askedFromPhone = this.host?.turnOrigin?.(leadId) === "phone";
    const result = this.actions
      .catch(() => undefined)
      .then(async () => {
        const run = this.run(leadId);
        if (!run)
          throw new Error("No orchestration run was found for this lead");
        if (run.status !== "active" && !["list", "get"].includes(action))
          throw new Error(this.inactiveReason(run));
        if (
          !["list", "get"].includes(action) &&
          Object.keys(run.requests).length >= 512
        )
          throw new Error(
            "Run command limit reached. Stop the run and start another after reviewing the files.",
          );
        return this.execute(run, action, input, requestId, signature, askedFromPhone);
      });
    this.actions = result.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.set(key, { signature, promise: result });
    try {
      return await result;
    } finally {
      this.inflight.delete(key);
      void this.pump();
    }
  }
  private view(run: OrchestrationRun) {
    const bounded = boundTaskViews(run.tasks);
    const view = {
      ...run,
      cli: undefined,
      requests: undefined,
      recovery: run.status === "active" ? undefined : this.inactiveReason(run),
      tasks: run.tasks.map((task) => ({
        ...task,
        prompt: undefined,
        scopes: undefined,
        ...bounded.fields.get(task.id),
        waitingFor: this.waitingFor(run, task),
        needsInput: this.pendingInput(task),
        silentForMs: this.silentForMs(task.sessionId),
      })),
      // A dispatch's result repeats its task's; get returns the task in full.
      dispatches: run.dispatches?.map((dispatch) => ({
        ...dispatch,
        result: undefined,
        resultChars: dispatch.result?.length,
        error:
          dispatch.error === undefined
            ? undefined
            : boundHeadTail(dispatch.error, VIEW_DISPATCH_ERROR_MAX_CHARS).text,
      })),
    };
    return { view, full: bounded.full };
  }
  /**
   * A `list` or `wait` reply: bounded, and it tells the lead what it shows.
   * Settled tasks shown with their whole result and error stop being owed a
   * report; one whose result was trimmed stays owed. Every task's current
   * silence is in the reply, so pending silence news is spent too.
   */
  private async readView(leadId: string) {
    const run = this.run(leadId)!;
    const { view, full } = this.view(run);
    for (const task of run.tasks)
      if (!task.delivered && isSettledStatus(task.status))
        this.viewed.add(viewedKey(leadId, task));
    await this.markRead(leadId, deliveredByRead(run.tasks, full), true);
    return view;
  }
  /** Record that the lead has now read these settled tasks (and silence news). */
  private async markRead(
    leadId: string,
    taskIds: readonly string[],
    clearNotes: boolean | readonly string[],
  ) {
    const notes = this.notes.get(leadId);
    if (notes?.size) {
      if (clearNotes === true) notes.clear();
      else if (clearNotes) for (const id of clearNotes) notes.delete(id);
    }
    const current = this.run(leadId);
    const owed = (task: OrchestrationTask) =>
      taskIds.includes(task.id) &&
      !task.delivered &&
      isSettledStatus(task.status);
    if (!current || !current.tasks.some(owed)) return;
    // Saving can fail; commit already pauses the run then. The read itself
    // still answers.
    await this.commit({
      ...current,
      tasks: current.tasks.map((task) =>
        owed(task) ? { ...task, delivered: true } : task,
      ),
    }).catch(() => undefined);
  }
  /** How long a running worker has been silent, once it was flagged. */
  silentForMs(sessionId: string): number | undefined {
    const task = this.forSession(sessionId)?.tasks.find(
      (entry) => entry.sessionId === sessionId && entry.status === "running",
    );
    const watch = task?.activeDispatchId
      ? this.watches.get(task.activeDispatchId)
      : undefined;
    return watch?.silent
      ? Math.max(0, Date.now() - watch.lastActivityAt)
      : undefined;
  }
  private inactiveReason(run: OrchestrationRun): string {
    return run.status === "paused"
      ? `This run is paused. ${run.error ?? "Work was interrupted."} list, get and wait remain available for inspection. Do not retry mutations or keep polling: explain the pause and ask the user to click Resume in Ante Desktop. Resume will continue interrupted tasks from their retained worker checkouts; policy-blocked tasks remain stopped for an explicit retry or cancellation.`
      : `This run is ${run.status}. Inspect results with list or get; do not keep retrying commands for this run.`;
  }
  /**
   * What a worker is blocked on. Workers have no user-facing prompt: the lead
   * answers for them, and escalates to the user in its own conversation when
   * it does not want to decide alone.
   */
  pendingInput(task: OrchestrationTask) {
    const worker = this.host?.session(task.sessionId);
    const pending = worker && pendingApprovalForSession(worker);
    if (!pending) return undefined;
    return {
      kind: pending.kind,
      requestId: pending.requestId,
      label: pending.label,
      detail:
        pending.kind === "approval"
          ? (pending.block?.tool?.detail?.trim() ?? pending.block?.text)
          : undefined,
      // The lead decides on the call itself; label and detail are shortened.
      ...(pending.kind === "approval" ? leadApprovalRequest(pending.block?.approval?.request) : {}),
      questions: worker?.pendingQuestion?.questions,
    };
  }
  waitingFor(
    run: OrchestrationRun,
    task: OrchestrationTask,
  ): string | undefined {
    if (task.status !== "queued") return undefined;
    const dependency = run.tasks.find(
      (entry) => task.dependsOn.includes(entry.id) && !entry.accepted,
    );
    if (dependency) return `Waiting for review: ${dependency.title}`;
    const owner = run.tasks.find(
      (entry) => activeTask(entry) && scopesOverlap(entry.scopes, task.scopes),
    );
    if (owner) return `Waiting for files: ${owner.title}`;
    return "Waiting for a worker slot";
  }
  private async execute(
    run: OrchestrationRun,
    action: string,
    input: Record<string, unknown>,
    requestId: string,
    signature: string,
    askedFromPhone: boolean,
  ): Promise<unknown> {
    // Persist the mutation and its retry receipt together, before dispatch.
    const record = async (next: OrchestrationRun, result: unknown) => {
      await this.commit({
        ...next,
        requests: { ...next.requests, [requestId]: { signature, result } },
      });
      return result;
    };
    const changeTask = (
      id: string,
      patch: Partial<OrchestrationTask>,
      result: unknown,
    ) => {
      const current = this.run(run.leadId)!;
      return record(
        {
          ...current,
          tasks: current.tasks.map((entry) =>
            entry.id === id ? { ...entry, ...patch } : entry,
          ),
        },
        result,
      );
    };
    // While the lead's turn is phone-origin the run is the phone's to watch,
    // not to widen: it starts no worker in a checkout of its own, nothing
    // already running is redirected or integrated, and a worker's approval
    // is never allowed from here (N4).
    const phoneLead =
      askedFromPhone || this.host?.turnOrigin?.(run.leadId) === "phone";
    const shownMode = phoneLead ? this.host?.shownMode?.(run.leadId) : undefined;
    if (phoneLead && PHONE_LEAD_REFUSED.has(action))
      throw new Error(
        `${action} is not available while this turn came from the phone. Do it on the desktop.`,
      );
    if (phoneLead && action === "delegate")
      throw new Error(PHONE_DELEGATE_REFUSED);
    if (phoneLead && action === "respond" && input.decision !== "deny")
      throw new Error(
        "A worker's approval can only be allowed on the desktop while this turn came from the phone. Deny it, or ask the user to approve it on the desktop.",
      );
    const task = () => {
      const id = text(input.taskId, "taskId", 128);
      const found = this.run(run.leadId)!.tasks.find(
        (entry) => entry.id === id,
      );
      if (!found)
        throw new Error(
          "Task does not belong to this run. Use a taskId returned by delegate or list.",
        );
      return found;
    };
    switch (action) {
      case "list":
        return {
          run: await this.readView(run.leadId),
          ...(phoneLead ? { delegateUnavailable: PHONE_DELEGATE_REFUSED } : {}),
          harnesses: this.host!.choices()
            .filter(
              (choice) =>
                !phoneLead && run.allowedHarnesses.includes(choice.harness),
            )
            .map((choice) => ({
              ...choice,
              models: choice.models
                .filter(
                  (model) =>
                    !run.allowedModels ||
                    run.allowedModels.some(
                      (allowed) =>
                        allowed.harness === choice.harness &&
                        allowed.model === model.id,
                    ),
                )
                .map((model) => ({ ...model, ...modelRegistryHints(model.id) })),
            })),
        };
      case "get": {
        // The fields list reports, plus this task's own prompt. The stored
        // result and error are returned whole, so the lead has now read them.
        const target = task();
        const reply = {
          ...target,
          runStatus: run.status,
          recovery:
            run.status === "active" ? undefined : this.inactiveReason(run),
          scopes: undefined,
          waitingFor: this.waitingFor(this.run(run.leadId)!, target),
          needsInput: this.pendingInput(target),
          silentForMs: this.silentForMs(target.sessionId),
        };
        await this.markRead(run.leadId, [target.id], [target.id]);
        return reply;
      }
      case "delegate": {
        if (run.tasks.length >= 40)
          throw new Error("This run has reached its 40-task limit");
        const requestedHarness =
          input.harness == null
            ? undefined
            : (text(input.harness, "harness") as HarnessId);
        if (
          requestedHarness &&
          (!HARNESSES.includes(requestedHarness) ||
            !run.allowedHarnesses.includes(requestedHarness))
        )
          throw new Error(
            `Harness "${requestedHarness}" is not allowed in this run. Allowed: ${listed(run.allowedHarnesses)}.`,
          );
        if (
          requestedHarness &&
          !this.host!.choices().some((entry) => entry.harness === requestedHarness)
        )
          throw new Error("Worker harness is unavailable");
        // Every model this run may assign, across its harnesses.
        const permitted = this.host!.choices()
          .filter((entry) => run.allowedHarnesses.includes(entry.harness))
          .flatMap((entry) =>
            entry.models
              .filter(
                (model) =>
                  !run.allowedModels ||
                  run.allowedModels.some(
                    (allowed) =>
                      allowed.harness === entry.harness &&
                      allowed.model === model.id,
                  ),
              )
              .map((model) => ({
                harness: entry.harness,
                model: model.id,
                name: model.name,
              })),
          );
        // Same routing as the approved card: the lead's model is checked and
        // labelled; an omitted one comes from the default worker, then the
        // lead's own model (modelRouting.ts).
        const chosen = chooseDelegatedModel({
          harness: requestedHarness,
          model:
            input.model == null ? undefined : text(input.model, "model", 256),
          decidedBy: input.decidedBy,
          decisionNote: input.decisionNote,
          permitted,
          routing: run.routing,
        });
        if (!chosen.ok) throw new Error(chosen.error);
        const harness = chosen.harness as HarnessId;
        const model = chosen.model;
        const title = text(input.title, "title", 160);
        const prompt = text(input.prompt, "prompt");
        const files = strings(input.files, "files");
        if (!files.length)
          throw new Error(
            "Declare at least one file/directory scope in files, or '.' for exclusive checkout access",
          );
        const dependsOn = strings(input.dependsOn ?? [], "dependsOn", 40);
        const missing = dependsOn.filter(
          (id) =>
            !run.tasks.some(
              (item) => item.id === id && item.status !== "cancelled",
            ),
        );
        if (missing.length)
          throw new Error(
            `dependsOn must hold taskIds from this run; unknown or cancelled: ${listed(missing)}.`,
          );
        const scopes = await this.store.scopes(
          orchestrationCheckoutCwd(run),
          files,
        );
        // Phone input may have joined the lead's turn while the scopes were looked up.
        if (this.host?.turnOrigin?.(run.leadId) === "phone")
          throw new Error(PHONE_DELEGATE_REFUSED);
        const created: OrchestrationTask = {
          id: crypto.randomUUID(),
          sessionId: crypto.randomUUID(),
          title,
          prompt,
          files,
          scopes,
          dependsOn,
          harness,
          model,
          ...(chosen.modelSettings ? { modelSettings: chosen.modelSettings } : {}),
          decidedBy: chosen.decidedBy,
          ...(chosen.decisionNote ? { decisionNote: chosen.decisionNote } : {}),
          status: "queued",
          accepted: false,
          result: "",
          delivered: true,
          workspacePolicy: "isolated-child",
          ...(phoneLead ? { phoneOrigin: true, ...(shownMode ? { shownMode } : {}) } : {}),
        };
        return record(
          {
            ...this.run(run.leadId)!,
            tasks: [...this.run(run.leadId)!.tasks, created],
          },
          {
            taskId: created.id,
            sessionId: created.sessionId,
            status: "queued",
            harness,
            model,
            decidedBy: chosen.decidedBy,
            ...(chosen.decisionNote ? { decisionNote: chosen.decisionNote } : {}),
          },
        );
      }
      case "message": {
        const target = task();
        if (activeTask(target) || target.status === "queued")
          throw new Error(
            `Wait for this worker or cancel it before sending a new turn; ${target.title} is ${target.status}.`,
          );
        if (
          run.tasks.some(
            (entry) =>
              entry.dependsOn.includes(target.id) &&
              entry.status !== "queued" &&
              entry.status !== "cancelled",
          )
        )
          throw new Error(
            "A dependent task has already started; create a separate correction task after it finishes",
          );
        return changeTask(
          target.id,
          {
            prompt: text(input.text, "text"),
            status: "queued",
            accepted: false,
            result: "",
            error: undefined,
            recoveryPrompt: undefined,
            delivered: true,
            activeDispatchId: undefined,
            acceptedDispatchId: undefined,
          },
          { taskId: target.id, status: "queued" },
        );
      }
      case "retry": {
        const target = task();
        if (activeTask(target) || target.status === "queued")
          throw new Error(
            `Wait for this worker or cancel it before retrying; ${target.title} is ${target.status}.`,
          );
        if (
          run.tasks.some(
            (entry) =>
              entry.dependsOn.includes(target.id) &&
              entry.status !== "queued" &&
              entry.status !== "cancelled",
          )
        )
          throw new Error(
            "A dependent task has already started; create a separate correction task after it finishes",
          );
        const files = strings(input.files, "files");
        if (!files.length)
          throw new Error(
            "Declare at least one corrected project-relative file/directory scope, or '.' for the whole checkout",
          );
        const current = this.run(run.leadId)!;
        const scopes = await this.store.scopes(
          orchestrationCheckoutCwd(current),
          files,
        );
        return changeTask(
          target.id,
          {
            prompt: text(input.text, "text"),
            files,
            scopes,
            writeScopes: undefined,
            status: "queued",
            accepted: false,
            result: "",
            error: undefined,
            recoveryPrompt: undefined,
            delivered: true,
            activeDispatchId: undefined,
            acceptedDispatchId: undefined,
          },
          { taskId: target.id, status: "queued", files },
        );
      }
      case "steer": {
        const target = task();
        if (target.status !== "running")
          throw new Error(
            `Only a running agent can be steered; ${target.title} is ${target.status}. ${
              target.status === "queued"
                ? "It has not started yet, so edit it with message instead."
                : "Send it a fresh turn with message."
            }`,
          );
        const guidance = text(input.text, "text");
        await this.host!.steer(target.sessionId, guidance);
        return record(this.run(run.leadId)!, {
          taskId: target.id,
          steered: true,
        });
      }
      case "cancel": {
        const target = task();
        await this.cancelTask(run.leadId, target.id);
        // The lead cancelled it: its reply is the news, so no report follows.
        const current = this.run(run.leadId)!;
        return record(
          {
            ...current,
            tasks: current.tasks.map((entry) =>
              entry.id === target.id && entry.status === "cancelled"
                ? { ...entry, delivered: true }
                : entry,
            ),
          },
          { cancelled: true },
        );
      }
      case "respond": {
        const target = task();
        const pending = this.pendingInput(target);
        if (pending?.kind !== "approval")
          throw new Error(
            `${target.title} is not waiting on an approval. Read needsInput from list or wait before responding.`,
          );
        if (input.requestId !== pending.requestId)
          throw new Error(
            `Stale requestId. ${target.title} is waiting on ${pending.requestId}.`,
          );
        const decision = text(input.decision, "decision", 16);
        if (decision !== "allow" && decision !== "deny")
          throw new Error('decision must be "allow" or "deny"');
        // Nobody allows a call they could not see: the user can, in the worker's conversation.
        if (decision === "allow" && "requestNotShown" in pending)
          throw new Error(pending.requestNotShown);
        this.host!.respondApproval(
          target.sessionId,
          pending.requestId,
          decision,
        );
        return record(this.run(run.leadId)!, {
          taskId: target.id,
          decision,
        });
      }
      case "answer": {
        const target = task();
        const pending = this.pendingInput(target);
        if (pending?.kind !== "question")
          throw new Error(
            `${target.title} is not waiting on a question. Read needsInput from list or wait before answering.`,
          );
        if (input.requestId !== pending.requestId)
          throw new Error(
            `Stale requestId. ${target.title} is waiting on ${pending.requestId}.`,
          );
        const reply: UserQuestionReply =
          input.skip === true
            ? { kind: "skipped" }
            : {
                kind: "answered",
                answers: questionAnswers(input.answers, pending.questions),
              };
        this.host!.answerQuestion(target.sessionId, pending.requestId, reply);
        return record(this.run(run.leadId)!, {
          taskId: target.id,
          answered: reply.kind === "answered",
        });
      }
      case "review": {
        let target = task();
        if (target.status !== "completed")
          throw new Error(
            `Only a completed result can be accepted; ${target.title} is ${target.status}. ${
              ["failed", "blocked", "interrupted"].includes(target.status)
                ? "Send it another turn with message, retry it with corrected scope when necessary, or drop it with cancel."
                : "Wait for it to finish, or cancel it."
            }`,
          );
        const dispatchId = target.lastDispatchId;
        if (!dispatchId)
          throw new Error("This task has no completed dispatch to review");
        const isolated = target.workspacePolicy !== "shared";
        if (!target.accepted) {
          if (isolated) {
            if (!target.workspace)
              throw new Error(
                "This worker's isolated checkout is unavailable. Its changes were not accepted.",
              );
            await this.patchDispatch(run.leadId, dispatchId, {
              stage: "integration_started",
              cleanupError: undefined,
            });
            await this.host!.integrateWorker(this.run(run.leadId)!, target);
          }
          const current = this.run(run.leadId)!;
          await this.commit({
            ...current,
            tasks: current.tasks.map((entry) =>
              entry.id === target.id
                ? {
                    ...entry,
                    accepted: true,
                    acceptedDispatchId: dispatchId,
                  }
                : entry,
            ),
            dispatches: (current.dispatches ?? []).map((dispatch) =>
              dispatch.id === dispatchId
                ? {
                    ...dispatch,
                    stage: isolated ? "integrated" : dispatch.stage,
                    updatedAt: Date.now(),
                  }
                : dispatch,
            ),
          });
          target = this.run(run.leadId)!.tasks.find(
            (entry) => entry.id === target.id,
          )!;
        }

        let cleaned = !isolated;
        let cleanupError: string | undefined;
        if (isolated) {
          try {
            cleaned = await this.host!.cleanupWorker(
              this.run(run.leadId)!,
              target,
              false,
            );
          } catch (error) {
            cleanupError = messageOf(error);
          }
          const current = this.run(run.leadId)!;
          await this.commit({
            ...current,
            tasks: current.tasks.map((entry) =>
              entry.id === target.id && cleaned
                ? { ...entry, workspace: undefined }
                : entry,
            ),
            dispatches: (current.dispatches ?? []).map((dispatch) =>
              dispatch.id === dispatchId
                ? {
                    ...dispatch,
                    ...(cleaned ? { stage: "cleaned" as const } : {}),
                    cleanupError,
                    updatedAt: Date.now(),
                  }
                : dispatch,
            ),
          });
        }
        // Accepting a result is reading it: no report repeats it afterwards.
        const reviewed = this.run(run.leadId)!;
        return record(
          {
            ...reviewed,
            tasks: reviewed.tasks.map((entry) =>
              entry.id === target.id ? { ...entry, delivered: true } : entry,
            ),
          },
          {
            accepted: true,
            integrated: isolated,
            cleaned,
            ...(cleanupError ? { cleanupError } : {}),
          },
        );
      }
      case "finish": {
        const outstanding = this.run(run.leadId)!.tasks.filter(
          (entry) => entry.status !== "cancelled" && !entry.accepted,
        );
        if (outstanding.length)
          throw new Error(
            `Review all remaining tasks before finishing. Outstanding: ${listed(
              outstanding.map((entry) => `${entry.title} (${entry.status})`),
            )}. Accept a completed task with review, correct a failed or blocked task with message/retry, or drop it with cancel.`,
          );
        const cleanupPending: string[] = [];
        for (const retained of this.run(run.leadId)!.tasks.filter(
          (entry) => entry.workspacePolicy !== "shared" && entry.workspace,
        )) {
          if (!retained.accepted) {
            const cleaned = await this.cleanupUnchangedWorker(
              run.leadId,
              retained.id,
            );
            if (!cleaned) cleanupPending.push(retained.workspace!.checkoutCwd);
            continue;
          }
          const dispatchId = retained.acceptedDispatchId;
          const dispatch = this.run(run.leadId)!.dispatches?.find(
            (entry) => entry.id === dispatchId,
          );
          if (dispatch?.stage === "cleaned") continue;
          try {
            const cleaned = await this.host!.cleanupWorker(
              this.run(run.leadId)!,
              retained,
              false,
            );
            if (cleaned) {
              const current = this.run(run.leadId)!;
              await this.commit({
                ...current,
                tasks: current.tasks.map((entry) =>
                  entry.id === retained.id
                    ? { ...entry, workspace: undefined }
                    : entry,
                ),
                dispatches: (current.dispatches ?? []).map((entry) =>
                  entry.id === dispatchId
                    ? {
                        ...entry,
                        stage: "cleaned",
                        cleanupError: undefined,
                        updatedAt: Date.now(),
                      }
                    : entry,
                ),
              });
            } else cleanupPending.push(retained.workspace!.checkoutCwd);
          } catch (error) {
            cleanupPending.push(retained.workspace!.checkoutCwd);
            if (dispatchId)
              await this.patchDispatch(run.leadId, dispatchId, {
                cleanupError: messageOf(error),
              });
          }
        }
        const result = await record(
          { ...this.run(run.leadId)!, status: "finished" },
          {
            finished: true,
            ...(cleanupPending.length ? { cleanupPending } : {}),
          },
        );
        await this.store.disable(run.leadId);
        return result;
      }
      default:
        throw new Error("Unknown action. Run control --help.");
    }
  }
  private async wait(leadId: string, input: Record<string, unknown>) {
    const run = this.run(leadId);
    if (!run) throw new Error("No orchestration run was found for this lead");
    const seconds = input.timeoutSeconds ?? 20;
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      seconds > 25
    )
      throw new Error("timeoutSeconds must be 0 to 25");
    // A worker blocking on the lead changes no run state, so watch for that
    // separately; otherwise the lead sleeps while an agent waits on it.
    const blocked = this.blocked.get(leadId);
    const notes = this.noteKey(leadId);
    // Input that arrived before `wait` is already actionable, and so is a
    // result or silence the lead has not seen. Only long-poll while every
    // running worker can still make progress without the lead.
    if (
      run.status === "active" &&
      this.blockedKeys(run).length === 0 &&
      !this.owesLead(run) &&
      (run.tasks.some(activeTask) ||
        run.tasks.some((task) => task.status === "queued"))
    ) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        };
        const unsubscribe = this.subscribe(() => {
          if (
            this.run(leadId) !== run ||
            this.blocked.get(leadId) !== blocked ||
            this.noteKey(leadId) !== notes
          )
            finish();
        });
        const timer = setTimeout(finish, seconds * 1000);
      });
    }
    return this.readView(leadId);
  }
  /**
   * Settled results or silence news the lead has not seen at all. A result a
   * view showed trimmed is still owed a report, but it does not cut every
   * later `wait` short.
   */
  private owesLead(run: OrchestrationRun): boolean {
    return (
      run.tasks.some(
        (task) =>
          !task.delivered &&
          isSettledStatus(task.status) &&
          !this.viewed.has(viewedKey(run.leadId, task)),
      ) ||
      [...(this.notes.get(run.leadId)?.values() ?? [])].some(
        (note) => note.kind === "silent",
      )
    );
  }
  private noteKey(leadId: string): string {
    return JSON.stringify([...(this.notes.get(leadId)?.entries() ?? [])]);
  }
  private async pump() {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    if (!this.host) return;
    this.pumping = true;
    try {
      for (const initial of this.runs) {
        const initialRun = this.run(initial.leadId);
        if (!initialRun || initialRun.status !== "active") continue;
        for (const initialTask of initialRun.tasks) {
          const run = this.run(initial.leadId);
          if (
            !run ||
            run.status !== "active" ||
            run.tasks.filter(activeTask).length >= run.maxWorkers
          )
            break;
          const task = run.tasks.find((entry) => entry.id === initialTask.id);
          if (
            !task ||
            task.status !== "queued" ||
            task.dependsOn.some(
              (id) => !run.tasks.find((entry) => entry.id === id)?.accepted,
            )
          )
            continue;
          if (
            run.tasks.some(
              (entry) =>
                activeTask(entry) && scopesOverlap(entry.scopes, task.scopes),
            )
          )
            continue;
          if (!this.host.session(run.leadId)) {
            await this.stopRun(run.leadId);
            break;
          }
          const dispatchId = crypto.randomUUID();
          const now = Date.now();
          const dispatch: OrchestrationDispatch = {
            id: dispatchId,
            taskId: task.id,
            sessionId: task.sessionId,
            workspace: orchestrationWorkspace(run),
            state: "starting",
            stage: "accepted",
            startedAt: now,
            updatedAt: now,
          };
          // Persist authority before any external worker/resource operation.
          await this.commit({
            ...run,
            tasks: run.tasks.map((entry) =>
              entry.id === task.id
                ? {
                    ...entry,
                    status: "running",
                    activeDispatchId: dispatchId,
                    acceptedDispatchId: undefined,
                  }
                : entry,
            ),
            dispatches: [...(run.dispatches ?? []), dispatch],
          });
          this.writeChecks.set(dispatchId, new Set());
          try {
            if (
              !this.host
                .choices()
                .some(
                  (choice) =>
                    choice.harness === task.harness &&
                    choice.models.some((model) => model.id === task.model),
                )
            )
              throw new Error(
                `${isRetiredHarness(task.harness) ? retiredNotice(task.harness) : "The assigned harness/model is no longer available."} Review this task before retrying.`,
              );
            // Saved by a version that let a phone turn delegate. A checkout that is there already may be used again.
            if (
              task.phoneOrigin &&
              task.workspacePolicy !== "shared" &&
              !task.workspace
            )
              throw new Error(PHONE_DELEGATE_REFUSED);
            const activeRun = this.run(run.leadId)!;
            const activeTask = activeRun.tasks.find(
              (entry) => entry.id === task.id,
            )!;
            // A saved worker is loaded and opened again by its id.
            const host = this.host;
            const prepared = await withSessionClaim(activeTask.sessionId, () =>
              host.createWorker(activeRun, activeTask),
            );
            if (!prepared)
              throw new Error("This worker's chat is open in another window. Close it there first.");
            if (
              this.run(run.leadId)?.status !== "active" ||
              this.run(run.leadId)?.tasks.find((entry) => entry.id === task.id)
                ?.status !== "running"
            )
              continue;
            const writeScopes = await this.store.scopes(
              prepared.workspace.checkoutCwd,
              task.files,
            );
            // Read the run after the await: the lead may have delegated or
            // changed tasks meanwhile, and a stale copy would erase that.
            const preparedRun = this.run(run.leadId)!;
            await this.commit({
              ...preparedRun,
              tasks: preparedRun.tasks.map((entry) =>
                entry.id === task.id
                  ? {
                      ...entry,
                      workspace: prepared.workspace,
                      scratchDir: prepared.scratchDir,
                      writeScopes,
                    }
                  : entry,
              ),
              dispatches: (preparedRun.dispatches ?? []).map((entry) =>
                entry.id === dispatchId
                  ? {
                      ...entry,
                      workspace: prepared.workspace,
                      stage: "session_prepared",
                      updatedAt: Date.now(),
                    }
                  : entry,
              ),
            });
            if (
              this.run(run.leadId)?.status !== "active" ||
              this.run(run.leadId)?.tasks.find((entry) => entry.id === task.id)
                ?.status !== "running"
            )
              continue;
            const prompt = workerTurnPrompt(
              task.recoveryPrompt ?? task.prompt,
              task.files,
              prepared.scratchDir,
            );
            // The silence clock starts with the turn; every event resets it.
            this.watches.set(dispatchId, startWorkerWatch(Date.now()));
            this.host.submit(task.sessionId, prompt, (outcome) => {
              void this.settle(run.leadId, task.id, outcome, dispatchId).catch(
                console.error,
              );
            });
            if (
              this.run(run.leadId)?.tasks.find((entry) => entry.id === task.id)
                ?.activeDispatchId === dispatchId
            )
              await this.patchDispatch(run.leadId, dispatchId, {
                state: "running",
                stage: "turn_submitted",
              });
          } catch (error) {
            await this.settle(
              run.leadId,
              task.id,
              {
                status: "failed",
                text: "",
                error: messageOf(error),
              },
              dispatchId,
            );
          }
        }
      }
    } catch (error) {
      console.error("Orchestration dispatch failed", error);
    } finally {
      this.pumping = false;
      if (this.pumpAgain) {
        this.pumpAgain = false;
        void this.pump();
      }
    }
  }
  private async settle(
    leadId: string,
    taskId: string,
    outcome: ControlOutcome,
    dispatchId: string,
  ) {
    let task = this.run(leadId)?.tasks.find((entry) => entry.id === taskId);
    if (!task || task.activeDispatchId !== dispatchId) return;
    if (task?.status === "cancelling") {
      if (outcome.text)
        await this.patchTask(leadId, taskId, {
          result: outcome.text.slice(-20_000),
        });
      return;
    }
    if (task.status !== "running") return;
    // A fast final response must not make an unchecked write reviewable.
    await Promise.all(this.writeChecks.get(dispatchId) ?? []);
    task = this.run(leadId)?.tasks.find((entry) => entry.id === taskId);
    if (
      !task ||
      task.status !== "running" ||
      task.activeDispatchId !== dispatchId
    )
      return;
    this.writeChecks.delete(dispatchId);
    this.forgetWatch(leadId, taskId, dispatchId);
    // A provider can fail with a page of output; keep its start and end.
    const error =
      outcome.error === undefined
        ? undefined
        : boundHeadTail(outcome.error, STORED_ERROR_MAX_CHARS).text;
    const run = this.run(leadId)!;
    await this.commit({
      ...run,
      tasks: run.tasks.map((entry) =>
        entry.id === taskId
          ? {
              ...entry,
              status: outcome.status,
              result: outcome.text.slice(-20_000),
              error,
              recoveryPrompt: undefined,
              delivered: false,
              accepted: false,
              activeDispatchId: undefined,
              lastDispatchId: dispatchId,
            }
          : entry,
      ),
      dispatches: (run.dispatches ?? []).map((dispatch) =>
        dispatch.id === dispatchId
          ? {
              ...dispatch,
              state: outcome.status,
              stage: "settled",
              updatedAt: Date.now(),
              result: outcome.text.slice(-20_000),
              error,
            }
          : dispatch,
      ),
    });
    if (outcome.status === "failed")
      await this.cleanupUnchangedWorker(leadId, taskId);
    void this.pump();
    this.sync();
  }
  async cancelTask(leadId: string, taskId: string) {
    const task = this.run(leadId)?.tasks.find((entry) => entry.id === taskId);
    if (!task || task.status === "cancelled") return;
    const dispatchId = task.activeDispatchId;
    if (activeTask(task)) {
      await this.patchTask(leadId, taskId, {
        status: "cancelling",
      });
      await this.host!.stop(task.sessionId);
    }
    const run = this.run(leadId);
    if (!run) return;
    await this.commit({
      ...run,
      tasks: run.tasks.map((entry) =>
        entry.id === taskId
          ? {
              ...entry,
              status: "cancelled",
              accepted: false,
              delivered: false,
              activeDispatchId: undefined,
              recoveryPrompt: undefined,
              ...(dispatchId ? { lastDispatchId: dispatchId } : {}),
            }
          : entry,
      ),
      dispatches: (run.dispatches ?? []).map((dispatch) =>
        dispatch.id === dispatchId
          ? {
              ...dispatch,
              state: "cancelled",
              stage: "settled",
              updatedAt: Date.now(),
            }
          : dispatch,
      ),
    });
    if (dispatchId) this.writeChecks.delete(dispatchId);
    this.forgetWatch(leadId, taskId, dispatchId);
    await this.cleanupUnchangedWorker(leadId, taskId);
    void this.pump();
  }
  private async interruptTask(leadId: string, taskId: string, reason: string) {
    const task = this.run(leadId)?.tasks.find((entry) => entry.id === taskId);
    if (!task || task.status !== "running") return;
    const dispatchId = task.activeDispatchId;
    await this.patchTask(leadId, taskId, {
      status: "cancelling",
      error: reason,
    });
    await this.host!.stop(task.sessionId);
    const run = this.run(leadId);
    if (!run) return;
    await this.commit({
      ...run,
      tasks: run.tasks.map((entry) =>
        entry.id === taskId
          ? {
              ...entry,
              status: "interrupted",
              accepted: false,
              delivered: true,
              activeDispatchId: undefined,
              error: reason,
              recoveryPrompt: recoveryTurn(reason),
              ...(dispatchId ? { lastDispatchId: dispatchId } : {}),
            }
          : entry,
      ),
      dispatches: (run.dispatches ?? []).map((dispatch) =>
        dispatch.id === dispatchId
          ? {
              ...dispatch,
              state: "interrupted",
              stage: "settled",
              updatedAt: Date.now(),
              error: reason,
            }
          : dispatch,
      ),
    });
    if (dispatchId) this.writeChecks.delete(dispatchId);
    this.forgetWatch(leadId, taskId, dispatchId);
  }
  private async blockTask(leadId: string, taskId: string, reason: string) {
    const task = this.run(leadId)?.tasks.find((entry) => entry.id === taskId);
    if (!task || task.status !== "running") return;
    const dispatchId = task.activeDispatchId;
    await this.patchTask(leadId, taskId, {
      status: "cancelling",
      error: reason,
    });
    await this.host!.stop(task.sessionId);
    const run = this.run(leadId);
    if (!run) return;
    await this.commit({
      ...run,
      tasks: run.tasks.map((entry) =>
        entry.id === taskId
          ? {
              ...entry,
              status: "blocked",
              accepted: false,
              delivered: false,
              activeDispatchId: undefined,
              error: reason,
              recoveryPrompt: undefined,
              ...(dispatchId ? { lastDispatchId: dispatchId } : {}),
            }
          : entry,
      ),
      dispatches: (run.dispatches ?? []).map((dispatch) =>
        dispatch.id === dispatchId
          ? {
              ...dispatch,
              state: "blocked",
              stage: "settled",
              updatedAt: Date.now(),
              error: reason,
            }
          : dispatch,
      ),
    });
    if (dispatchId) this.writeChecks.delete(dispatchId);
    this.forgetWatch(leadId, taskId, dispatchId);
    void this.pump();
    this.sync();
  }
  /**
   * A paused run has no supervisor, so its agents stop with it. Leaving them
   * editing with nobody reviewing is how a run quietly diverges from what the
   * user approved. Their worktrees are retained. Queued work is left alone: `pump`
   * will not dispatch while paused, so it resumes intact.
   */
  private async pause(
    leadId: string,
    error: string,
    patch?: (run: OrchestrationRun) => OrchestrationRun,
  ) {
    const run = this.run(leadId);
    if (!run || run.status !== "active") return;
    await this.commit({
      ...(patch ? patch(run) : run),
      status: "paused",
      error,
      lastPauseReason: error,
    });
    // Serialize state transitions: parallel commits here can resurrect an
    // already-stopped worker from an older snapshot.
    for (const task of this.run(leadId)!.tasks.filter(
      (entry) => entry.status === "running",
    ))
      await this.interruptTask(leadId, task.id, error);
  }
  async stopRun(leadId: string) {
    const run = this.run(leadId);
    if (!run) return;
    let saveError: unknown;
    await this.commit({ ...run, status: "stopped" }).catch((error: unknown) => {
      saveError = error;
    });
    await Promise.all(
      [
        leadId,
        ...run.tasks.filter(activeTask).map((task) => task.sessionId),
      ].map((id) => this.host?.stop(id)),
    );
    const latest = this.run(leadId)!;
    const stopped: OrchestrationRun = {
      ...latest,
      status: "stopped",
      tasks: latest.tasks.map((task) =>
        activeTask(task) || task.status === "queued"
          ? {
              ...task,
              status: "cancelled",
              accepted: false,
              delivered: true,
              activeDispatchId: undefined,
              ...(task.activeDispatchId
                ? { lastDispatchId: task.activeDispatchId }
                : {}),
            }
          : task,
      ),
      dispatches: (latest.dispatches ?? []).map((dispatch) =>
        latest.tasks.some(
          (task) => task.activeDispatchId === dispatch.id && activeTask(task),
        )
          ? {
              ...dispatch,
              state: "cancelled",
              stage: "settled",
              updatedAt: Date.now(),
            }
          : dispatch,
      ),
    };
    for (const task of latest.tasks) {
      if (task.activeDispatchId) {
        this.writeChecks.delete(task.activeDispatchId);
        this.watches.delete(task.activeDispatchId);
      }
    }
    this.notes.delete(leadId);
    await this.commit(stopped).catch((error: unknown) => {
      saveError = error;
    });
    if (!saveError) {
      for (const task of stopped.tasks.filter((entry) => !entry.accepted))
        await this.cleanupUnchangedWorker(leadId, task.id);
    }
    const afterCleanup = this.run(leadId) ?? stopped;
    this.runs = this.runs.map((entry) =>
      entry.leadId === leadId
        ? {
            ...afterCleanup,
            error: saveError
              ? `Run stopped; could not save history: ${messageOf(saveError)}`
              : afterCleanup.error,
          }
        : entry,
    );
    this.emit();
    await this.store.disable(leadId);
  }
  stopForSession(id: string): Promise<void> | null {
    const run = this.forSession(id);
    if (
      !run ||
      (run.status !== "active" &&
        run.status !== "paused" &&
        !run.tasks.some(activeTask))
    )
      return null;
    if (run.leadId === id) return this.stopRun(id);
    const task = run.tasks.find((entry) => entry.sessionId === id)!;
    return this.cancelTask(run.leadId, task.id);
  }
  /** Drain control writes before the database removes a lead or one of its workers. */
  deleteSession(id: string, remove: () => Promise<void>): Promise<void> {
    const result = this.actions
      .catch(() => undefined)
      .then(async () => {
        const run = this.forSession(id);
        if (
          run &&
          (run.status === "active" ||
            run.status === "paused" ||
            run.tasks.some(activeTask))
        ) {
          await this.stopRun(run.leadId);
        }
        await this.saves.catch(() => undefined);
        await remove();
        this.deleted.add(id);
        if (!run) return;
        this.runs = this.runs.filter((entry) => entry.leadId !== run.leadId);
        this.persisted.delete(run.leadId);
        this.blocked.delete(run.leadId);
        this.announced.delete(run.leadId);
        this.notes.delete(run.leadId);
        for (const key of this.viewed)
          if (key.startsWith(`${run.leadId}:`)) this.viewed.delete(key);
        this.emit();
        if (run.leadId !== id) {
          // Read the transaction's pruned graph; never save the pre-delete snapshot.
          const updated = await this.store.load(run.leadId).catch((error) => {
            console.error(
              "Could not reload orchestration after deletion",
              error,
            );
            this.loaded.delete(run.leadId);
            return null;
          });
          if (updated) {
            const normalized = normalizeOrchestrationRun(updated);
            this.runs = [...this.runs, normalized];
            this.persisted.set(run.leadId, normalized);
            this.emit();
          }
        }
      });
    this.actions = result.catch(() => undefined);
    return result;
  }
  /** `${taskId}:${requestId}` for every worker currently blocked on the lead. */
  private blockedKeys(run: OrchestrationRun): string[] {
    return run.tasks.flatMap((task) => {
      const pending = this.pendingInput(task);
      return pending ? [`${task.id}:${pending.requestId}`] : [];
    });
  }
  sync() {
    for (const run of this.runs) {
      if (run.status !== "active") continue;
      // A blocked worker changes no run state, so `wait` needs telling.
      const keys = this.blockedKeys(run).join(",");
      if (this.blocked.get(run.leadId) !== keys) {
        this.blocked.set(run.leadId, keys);
        this.emit();
      }
    }
    for (const run of this.runs) {
      if (run.status !== "active" || this.waking.has(run.leadId)) continue;
      const lead = this.host?.session(run.leadId);
      if (!lead || lead.busy || lead.queuedMessages?.length) continue;
      const announced = this.announced.get(run.leadId) ?? new Set<string>();
      const results = run.tasks.filter(
        (task) => !task.delivered && isSettledStatus(task.status),
      );
      const blocked = this.blockedKeys(run).filter(
        (key) => !announced.has(key),
      );
      const silent = [...(this.notes.get(run.leadId)?.values() ?? [])].some(
        (note) => note.kind === "silent",
      );
      if (!results.length && !blocked.length && !silent) continue;
      this.waking.add(run.leadId);
      // Let session state settle before checking idle, and let reports that
      // land together go out as one turn; never interrupt user input.
      setTimeout(() => {
        void (async () => {
          try {
            await this.report(run.leadId);
          } catch (error) {
            console.error("Orchestration continuation failed", error);
          } finally {
            this.waking.delete(run.leadId);
          }
        })();
      }, LEAD_REPORT_COALESCE_MS);
    }
  }
  /**
   * Wake an idle lead with ONE continuation turn holding everything it has
   * not been told: settled results, agents blocked on it, and silence news.
   */
  private async report(leadId: string) {
    const current = this.run(leadId);
    const session = this.host?.session(leadId);
    if (
      !current ||
      current.status !== "active" ||
      !session ||
      session.busy ||
      session.queuedMessages?.length
    )
      return;
    const results = current.tasks.filter(
      (task) => !task.delivered && isSettledStatus(task.status),
    );
    const seen = this.announced.get(leadId) ?? new Set<string>();
    const waiting = current.tasks.flatMap((task) => {
      const pending = this.pendingInput(task);
      const key = pending && `${task.id}:${pending.requestId}`;
      return key && !seen.has(key) ? [{ task, pending, key }] : [];
    });
    // Silence news only for workers still running; a settled one is covered
    // by its result.
    const notes = this.notes.get(leadId) ?? new Map();
    const news = current.tasks.flatMap((task) => {
      const note = notes.get(task.id);
      return note && task.status === "running" ? [{ task, note }] : [];
    });
    const items: LeadReportItem[] = [
      ...results.map(
        (task): LeadReportItem => ({
          kind: "settled",
          taskId: task.id,
          title: task.title,
          status: task.status as Extract<LeadReportItem, { kind: "settled" }>["status"],
          result: task.result,
          ...(task.error ? { error: task.error } : {}),
        }),
      ),
      ...waiting.map(
        ({ task, pending }): LeadReportItem => ({
          kind: "needsInput",
          taskId: task.id,
          title: task.title,
          request: {
            kind: pending.kind === "approval" ? "approval" : "question",
            requestId: pending.requestId,
            label: pending.label,
            ...(pending.detail ? { detail: pending.detail } : {}),
            ...(pending.questions ? { questions: pending.questions } : {}),
          },
        }),
      ),
      ...news.map(
        ({ task, note }): LeadReportItem => ({
          kind: note.kind,
          taskId: task.id,
          title: task.title,
          silentForMs: note.silentForMs,
        }),
      ),
    ];
    if (!reportWakesLead(items)) return;
    if (current.continuations >= 20) {
      await this.pause(
        leadId,
        "Automatic continuation limit reached. Its agents were stopped; review and resume the run.",
      );
      return;
    }
    const report = buildLeadReport(items, {
      pauseNote: current.lastPauseReason,
    });
    const notified = new Set(report.notified);
    await this.commit({
      ...current,
      continuations: current.continuations + 1,
      lastPauseReason: undefined,
      tasks: current.tasks.map((task) =>
        notified.has(task.id) ? { ...task, delivered: true } : task,
      ),
    });
    this.announced.set(
      leadId,
      new Set([...seen, ...waiting.map((entry) => entry.key)]),
    );
    notes.clear();
    this.host!.submit(leadId, report.text, (outcome) => {
      if (outcome.status !== "completed") {
        void this.pause(
          leadId,
          outcome.error ??
            "Lead continuation was interrupted. Its agents were stopped; review and resume.",
          (latest) => ({
            ...latest,
            tasks: latest.tasks.map((task) =>
              notified.has(task.id) ? { ...task, delivered: false } : task,
            ),
          }),
        ).catch(console.error);
      } else this.sync();
    });
  }
  /** Start or stop the silence watchdog with the workers it watches. */
  private syncSilenceTimer() {
    const watching = this.runs.some(
      (run) =>
        run.status === "active" &&
        run.tasks.some((task) => task.status === "running"),
    );
    if (watching && !this.silenceTimer) {
      this.silenceTimer = setInterval(
        () => this.checkSilence(),
        WORKER_SILENCE_CHECK_MS,
      );
      (this.silenceTimer as { unref?: () => void }).unref?.();
    } else if (!watching && this.silenceTimer) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }
  }
  /**
   * Silence watchdog: a running worker whose harness has sent nothing for
   * WORKER_SILENCE_MS is reported to its lead once. It keeps running; the
   * lead decides. Runs on a timer while workers run; callable directly.
   */
  checkSilence(now = Date.now()) {
    const live = new Set<string>();
    let changed = false;
    for (const run of this.runs) {
      if (run.status !== "active") continue;
      const entries = run.tasks.flatMap((task) => {
        const key = task.activeDispatchId;
        if (task.status !== "running" || !key) return [];
        live.add(key);
        const watch = this.watches.get(key);
        if (!watch) {
          // Never observed (e.g. dispatched before this build): start now.
          this.watches.set(key, startWorkerWatch(now));
          return [];
        }
        // Waiting on the lead or for a turn slot is not being stuck.
        const held =
          !!this.pendingInput(task) ||
          !!this.host?.session(task.sessionId)?.slotWait;
        return [{ key, watch, held, task }];
      });
      const checked = checkWorkerSilence(entries, now, WORKER_SILENCE_MS);
      for (const [key, watch] of checked.watches) this.watches.set(key, watch);
      for (const { key, silentForMs } of checked.newlySilent) {
        const task = entries.find((entry) => entry.key === key)!.task;
        this.noteFor(run.leadId).set(task.id, { kind: "silent", silentForMs });
        changed = true;
      }
    }
    for (const key of [...this.watches.keys()])
      if (!live.has(key)) this.watches.delete(key);
    if (changed) {
      this.touch();
      this.sync();
    }
    this.syncSilenceTimer();
  }
  private noteFor(leadId: string) {
    let notes = this.notes.get(leadId);
    if (!notes) {
      notes = new Map();
      this.notes.set(leadId, notes);
    }
    return notes;
  }
  private forgetWatch(leadId: string, taskId: string, dispatchId?: string) {
    if (dispatchId) this.watches.delete(dispatchId);
    this.notes.get(leadId)?.delete(taskId);
  }
  /** Publish in-memory state (silence) that no saved run reflects. */
  private touch() {
    this.runs = [...this.runs];
    this.emit();
  }
  /** Any harness event from a running worker is activity. */
  private noteActivity(id: string) {
    const run = this.forSession(id);
    if (!run || run.leadId === id || run.status !== "active") return;
    const task = run.tasks.find(
      (entry) => entry.sessionId === id && entry.status === "running",
    );
    const key = task?.activeDispatchId;
    if (!task || !key) return;
    const { watch, recoveredAfterMs } = noteWorkerActivity(
      this.watches.get(key),
      Date.now(),
    );
    this.watches.set(key, watch);
    if (recoveredAfterMs === undefined) return;
    const notes = this.noteFor(run.leadId);
    // Not told yet: nothing to take back. Told: say it is moving again.
    if (notes.get(task.id)?.kind === "silent") notes.delete(task.id);
    else notes.set(task.id, { kind: "recovered", silentForMs: recoveredAfterMs });
    this.touch();
  }
  observe(id: string, event: HarnessEvent) {
    this.noteActivity(id);
    if (event.type !== "tool.started" && event.type !== "tool.updated") return;
    const run = this.forSession(id);
    const task = run?.tasks.find(
      (entry) => entry.sessionId === id && entry.status === "running",
    );
    if (
      !run ||
      run.status !== "active" ||
      !task ||
      event.preview?.kind !== "write" ||
      ["failed", "error", "cancelled"].includes(event.status ?? "")
    )
      return;
    const paths =
      event.paths ?? (event.preview.path ? [event.preview.path] : []);
    const dispatchId = task.activeDispatchId;
    if (!dispatchId) return;
    const stillRunning = () =>
      this.run(run.leadId)?.status === "active" &&
      this.run(run.leadId)?.tasks.some(
        (entry) =>
          entry.id === task.id &&
          entry.status === "running" &&
          entry.activeDispatchId === dispatchId,
      );
    const checks = this.writeChecks.get(dispatchId);
    const check = (async () => {
      for (const path of paths) {
        const absolute = /^(?:[\\/]|[a-z]:[\\/])/i.test(path)
          ? path
          : `${task.workspace?.checkoutCwd ?? orchestrationCheckoutCwd(run)}/${path}`;
        let resolved: string;
        try {
          resolved = await this.store.resolvePath(absolute);
        } catch (error) {
          if (stillRunning())
            await this.blockTask(
              run.leadId,
              task.id,
              `Could not verify ${task.title}'s reported write to ${path}: ${messageOf(error)}. Only this worker was stopped and its checkout was retained. Inspect the path, then retry it with an explicit project-relative scope or cancel it.`,
            );
          return;
        }
        if (!stillRunning()) return;
        const normalized = orchestrationPathKey(resolved);
        if (
          [
            ...(task.writeScopes ?? task.scopes),
            ...(task.scratchDir ? [task.scratchDir] : []),
          ].some((scope) =>
            scopeContains(orchestrationPathKey(scope), normalized),
          )
        )
          continue;
        await this.blockTask(
          run.leadId,
          task.id,
          `${task.title} reported a write outside its assignment: ${path}. Only this worker was stopped and its checkout was retained; other independent work continues. Inspect the reported path. Retry with corrected project-relative files only if the write is genuinely required, otherwise send a correction within the existing scope or cancel the task.`,
        );
        return;
      }
    })().catch(console.error);
    checks?.add(check);
    void check.finally(() => checks?.delete(check));
  }
}

export const orchestrator = new Orchestrator();
