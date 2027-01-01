import { isRetiredHarness, retiredNotice } from "../../sessions/model/retiredHarnesses";
import { noteBaseOf, noteShown, noteWriteError } from "./noteReads";
import { isHarnessAvailable } from "../../../integrations/harness/core/availability";
import { handlePreviewAction } from "../../preview/model/agentPreview";
import { sessionOutputs } from "../../sessions/model/sessionLineage";
import { looksLikeProject } from "../../projects/model/recents";
import {
  mergeModelSettings,
  modelEffortSetting,
  modelRegistryHints,
  modelsFor,
  preferredModelId,
  resolveModel,
} from "../../sessions/model/models";
import {
  HARNESSES,
  RUNTIME_MODE_HINT,
  RUNTIME_MODE_LABEL,
  RUNTIME_MODES,
  type HarnessId,
  type Session,
  type RuntimeMode,
} from "../../sessions/model/session";
import {
  addSessionToFolder,
  createFolderWithSessions,
  loadSessionFolders,
  placeSessionInFolder,
  saveSessionFolders,
  setFolderCustomColor,
} from "../../sessions/model/sessionFolders";
import {
  normalizeNoteTags,
  noteTitle,
  itemProject,
  type Note,
  type NoteUpsert, type NoteBase, type NoteChange,
} from "../../notes";
import { handleItemsAction, ITEM_ACTION_FIELDS, type AgentItemTools } from "./agentItems";
import { appCatalog, catalogSources, prepareAppCatalog } from "./agentAppCatalog";
import { DESKTOP_SOURCE } from "./desktopSource";
import {
  handleMarketsAction,
  MARKETS_ACTION_FIELDS,
  type AppToolsHost,
} from "./agentMarkets";
import { handleWebAction, WEB_ACTION_FIELDS } from "./agentWeb";
import { BROWSE_ACTION_FIELDS, handleBrowseAction } from "./agentBrowse";
import {
  AUTOMATION_ACTION_FIELDS,
  handleAutomationsAction,
} from "./agentAutomations";
import {
  CONFIRM_DETAIL_MAX,
  agentAppConfirmationRefusal,
  agentAppDetailTooLong,
  agentAppUnattendedRefusal,
  requestAgentAppConfirmation,
  type AgentAppConfirmAsk,
  type AgentAppConfirmOutcome,
} from "./agentAppConfirm";

import {
  CHIEF_FIELDS,
  CHIEF_ONLY_REFUSAL,
  approvalContent,
  approvalDetail,
  auditAction,
  handleChiefAction,
  isChiefAction,
  isChiefSession,
  phoneStartInput,
  phoneVerdict,
  requireSameHabit,
  queuePhoneApproval,
  sameContent,
  type ApprovalDeps,
  type ApprovedRun,
} from "./agentChief";
import type { AntesHost } from "../../antes/model/chiefAnte";
import { chiefMemoryNamespace } from "../../antes/model/chiefAnte";
import { shownModeOf, type TurnOrigin } from "../../antes/model/turnOrigin";

export { registerCatalogSource } from "./agentAppCatalog";
import {
  ARTIFACT_KINDS,
  type Artifact,
  type ArtifactCard,
  type ArtifactKind,
  type ArtifactUpsert,
} from "../../artifacts/artifacts";
import type { QuickLaunch } from "../../quick-composer/model/quickComposer";
import type { Worktree, Worktrees } from "../../source-control/model/worktrees";
import { pathKey, projectName } from "../../../shared/lib/paths";
import type { SplitDir } from "../../workspace/model/layout";
import { consumeOperatorCommand } from "../../sessions/model/operatorCommand";
import { sessionConversationPage, type SessionReadOptions } from "./sessionConversation";
import {
  CARD_FIELDS,
  parseCard,
  type AnteCard,
} from "../../antes/model/anteCards";
import {
  HABITS_MAX,
  checkHabitsNow,
  habitRunningSince,
  habitSchedule,
  habitScheduleLabel,
  newHabit,
  nextHabitRunAt,
  type Habit,
} from "../../antes/model/anteHabits";
import {
  memoryWithinBudget,
  AnteFileConflict,
  type AgentFilePath,
  type AnteFiles,
} from "../../antes/model/anteFiles";
import {
  addMemoryEntry,
  archiveMemoryEntries,
  fitMemoryBudget,
  memoryDate,
  memoryEntry,
  removeMemoryEntry,
  searchMemory,
  sinceDate,
  supersedeMemoryEntry,
  topicName,
} from "../../antes/model/anteMemory";

export type AppSessionListing = {
  id: string;
  title: string;
  harness: HarnessId;
  model: string;
  busy: boolean;
  hasDraft: boolean;
  archived: boolean;
};

export type AppSessionPlacement = {
  direction: SplitDir;
  besideSessionId: string;
};

export type AgentAppHost = {
  /**
   * Set by `handleAgentApp` while it carries out a call that a phone turn made, with the mode the phone showed for that
   * turn: of the turn that asked, also when the call runs later, after an approval.
   */
  phoneCall?: { shownMode?: RuntimeMode };
  start(
    launch: QuickLaunch,
    id: string,
    placement?: AppSessionPlacement,
    notifyAnteId?: string,
  ): Promise<void>;
  sessions(cwd: string): Promise<AppSessionListing[]>;
  session(id: string): Promise<Session | null>;
  readConversation?(session: Session, options: SessionReadOptions): Promise<ReturnType<typeof sessionConversationPage>>;
  send(
    id: string,
    prompt: string,
    requestId: string,
    notifyAnteId?: string,
  ): Promise<{ alreadySubmitted: boolean }>;
  draft(
    id: string,
    prompt: string,
    requestId: string,
  ): Promise<{ alreadySaved: boolean; draft: boolean }>;
  stop(id: string): Promise<void>;
  remove(id: string, mode: "archive" | "delete"): Promise<void>;
  worktrees(cwd: string): Promise<Worktrees>;
  createWorktree(
    cwd: string,
    branch: string,
    base: string,
    existing: boolean,
  ): Promise<Worktree>;
  notes(): Promise<Note[]>;
  note(id: string): Promise<Note | null>;
  createNote(note: NoteUpsert): Promise<Note>;
  changeNote(id: string, change: NoteChange, base: NoteBase): Promise<Note>;
  /** Folders, schema and confirmation for the items.* actions. */
  itemTools?: AgentItemTools;
  /** Opening views and launching automation runs (markets.*, views.*, automations.*). */
  appTools?: AppToolsHost;
  artifacts?(): Promise<Artifact[]>;
  artifact?(id: string): Promise<Artifact | null>;
  saveArtifact?(artifact: ArtifactUpsert): Promise<Artifact>;
  postArtifact?(sourceSessionId: string, card: ArtifactCard): void | Promise<void>;
  /** Whether the session is an Ante's own conversation, which owns memory. */
  isAnte(sessionId: string): boolean;
  /**
   * The Ante a session works for: its own conversation or one of its habit
   * runs. Its projects are the ones it may name with "project".
   */
  anteOf?(sessionId: string): {
    id: string;
    projects: readonly string[];
    showStartedSessionsInSidebar?: boolean;
    /** Files the sessions it starts into a folder named after it. */
    folder?: { name: string; color: string };
  } | undefined;
  /** A hidden run of one of an Ante's habits: it may remember, not schedule. */
  isHabitRun?(sessionId: string): boolean;
  /** Puts a card in the Ante's chat, or holds it for a habit run's report. */
  postCard?(sourceSessionId: string, card: AnteCard): void;
  habits?: {
    load(anteId: string): Promise<Habit[]>;
    update<T>(
      anteId: string,
      change: (habits: Habit[]) => { habits: Habit[]; result: T },
    ): Promise<T>;
  };
  agentFiles(anteId: string): Promise<AnteFiles>;
  readAgentFile(
    anteId: string,
    path: AgentFilePath,
  ): Promise<{ text: string | null; hash: string }>;
  /** Throws `AnteFileConflict` when the file moved past `hash`. */
  writeAgentFile(
    anteId: string,
    path: AgentFilePath,
    text: string,
    hash: string,
  ): Promise<string>;
  /**
   * Where the session's current turn came from, as granted at submit
   * (TurnGrants). "phone" turns are clamped (agentChief.phoneVerdict). Required:
   * a host that cannot say is refused, never treated as the desktop (G11).
   */
  turnOrigin(sessionId: string): TurnOrigin;
  /** The workspace project list (recents, pinned, Ante projects): the folders a phone turn may start sessions in. */
  projectPaths?(): readonly string[];
  /** Resolve the real paths a phone check compares (symlinks); the cache the checks read is filled from here. */
  primePaths?(paths: readonly string[]): Promise<void>;
  /** The chief Ante's id; only its conversation and habit runs may call antes.*, chief.memory.* and attention.raise. */
  chiefAnteId?(): string | undefined;
  /** Roster operations behind antes.*. */
  antes?: AntesHost;
  /** The clock entries are dated by; tests pin it. */
  now?(): Date;
  /**
   * What a session may do. "output": a session an agent with app access
   * started, which may only show and publish what it made (J-D4). Absent or
   * "full": every action its grant allows.
   */
  accessScope?(sessionId: string): AgentAppAccessScope;
  /**
   * Whether the session is the one the user is looking at. False leaves the
   * preview pane alone and keeps the page as the session's output (J-D5).
   */
  isForeground?(sessionId: string): boolean;
  /**
   * Asks the user to allow a persistent or cross-project action (see
   * `agentAppConfirm`). Defaults to the in-app confirmation dialog.
   */
  confirm?(ask: AgentAppConfirmAsk): Promise<AgentAppConfirmOutcome>;
};

/**
 * Any process an agent turn starts holds the app token, so actions that
 * outlive the session (soul, memory, habits, automations) or reach another
 * project need the user's in-app confirmation. Throws unless allowed.
 */
async function confirmAction(
  source: Session,
  host: AgentAppHost,
  action: string,
  input: Record<string, unknown>,
  /** One plain sentence above the call. What counts is the call itself, which is always shown whole. */
  summary: string,
): Promise<void> {
  // Nobody watches a habit run: refuse now rather than leave a dialog up.
  if (host.isHabitRun?.(source.id))
    throw new Error(agentAppUnattendedRefusal(action, summary));
  // Input, what it changes as that is now, and what will hold after it: the same as on the Approvals list.
  const whole = () => approvalDetail(source, action, input, host, APPROVAL_DEPS);
  const detail = await whole();
  if (detail.length > CONFIRM_DETAIL_MAX)
    throw new Error(agentAppDetailTooLong(action, detail.length));
  const ask = host.confirm ?? ((request: AgentAppConfirmAsk) => requestAgentAppConfirmation(request));
  const outcome = await ask({
    sessionId: source.id,
    ...(source.title ? { sessionTitle: source.title } : {}),
    action,
    summary,
    detail,
  });
  if (outcome !== "allowed")
    throw new Error(agentAppConfirmationRefusal(action, outcome));
  if ((await whole()) !== detail)
    throw new Error(`${action} did not run: what it would change was changed while the user was being asked. Look at it again and retry.`);
}

/**
 * Whether `cwd` is outside every project the caller may work in: its own
 * project, or any of its Ante agent's projects. Only those need the user.
 */
export function outsideAgentAppProjects(
  source: Session,
  cwd: string,
  host: Pick<AgentAppHost, "anteOf">,
): boolean {
  return !canAccessAgentAppProject(source, cwd, host.anteOf?.(source.id)?.projects);
}

/**
 * The lines a soul.update changes, with unchanged lines above and below
 * folded, so the dialog shows every change without the whole file.
 */
export function soulChangeDetail(current: string, next: string): string {
  const before = current.split("\n");
  const after = next.split("\n");
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  if (head === before.length && head === after.length) return "(no change)";
  const removed = before.slice(head, before.length - tail).map((line) => `- ${line}`);
  const added = after.slice(head, after.length - tail).map((line) => `+ ${line}`);
  return [
    ...(head ? [`(${head} unchanged line${head === 1 ? "" : "s"} above)`] : []),
    ...removed,
    ...added,
    ...(tail ? [`(${tail} unchanged line${tail === 1 ? "" : "s"} below)`] : []),
  ].join("\n");
}

export type AgentAppAccessScope = "full" | "output";

/** All a launched session with output access may call (J-D4). */
export const OUTPUT_SCOPE_ACTIONS: ReadonlySet<string> = new Set([
  "app.catalog",
  "preview.open",
  "preview.state",
  "preview.screenshot",
  "preview.console",
  "artifacts.list",
  "artifacts.read",
  "artifacts.write",
  "plugins.openPanel",
  "sessions.outputs",
]);

export function outputScopeRefusal(action: string): string {
  return `${action} is not available to this session: a session started by an Ante agent may only show and publish what it made (app.catalog, preview.open/state/screenshot/console, artifacts.list/read/write, plugins.openPanel, sessions.outputs). Report back in your reply and let the agent that started you do the rest.`;
}

export const FIELDS = new Map<string, readonly string[]>([
  ["app.catalog", []],
  ["models.list", []],
  ["sessions.list", ["project"]],
  ["sessions.read", ["sessionId", "before", "limit", "maxChars", "project"]],
  ["sessions.outputs", ["sessionId", "project"]],
  ["sessions.send", ["sessionId", "prompt", "project", "notifyOnComplete"]],
  ["sessions.draft", ["sessionId", "prompt", "project"]],
  ["sessions.stop", ["sessionId", "project"]],
  ["sessions.archive", ["sessionId", "project"]],
  ["sessions.delete", ["sessionId", "project"]],
  [
    "sessions.start",
    [
      "prompt",
      "draft",
      "harness",
      "model",
      "modelSettings",
      "effort",
      "runtimeMode",
      "reveal",
      "workspaceMode",
      "worktreeBase",
      "worktreeCwd",
      "placement",
      "besideSessionId",
      "project",
      "notifyOnComplete",
    ],
  ],
  ["worktrees.list", ["project"]],
  ["worktrees.create", ["branch", "base", "existing", "project"]],
  ["folders.list", ["project"]],
  ["folders.move", ["sessionId", "folderId", "newFolderName", "project"]],
  ["notes.list", ["limit", "offset"]],
  ["notes.read", ["id"]],
  ["notes.write", ["id", "title", "body", "tags"]],
  ...ITEM_ACTION_FIELDS,
  ...MARKETS_ACTION_FIELDS,
  ...WEB_ACTION_FIELDS,
  ...BROWSE_ACTION_FIELDS,
  ...AUTOMATION_ACTION_FIELDS,
  ["artifacts.list", ["kind", "limit", "offset"]],
  ["artifacts.read", ["id"]],
  ["artifacts.write", ["id", "kind", "title", "body", "summary"]],
  ["soul.read", []],
  ["soul.update", ["text", "expectedHash"]],
  ["memory.read", ["topic"]],
  ["memory.search", ["query", "since"]],
  ["memory.add", ["fact", "topic", "until"]],
  ["memory.replace", ["find", "fact", "topic", "until"]],
  ["memory.remove", ["find", "topic"]],
  ["chief.memory.read", ["topic"]],
  ["chief.memory.search", ["query", "since"]],
  ["chief.memory.add", ["fact", "topic", "until"]],
  ["chief.memory.replace", ["find", "fact", "topic", "until"]],
  ["chief.memory.remove", ["find", "topic"]],
  ...CHIEF_FIELDS,
  ["habits.list", []],
  ["habits.add", ["name", "instructions", "schedule"]],
  ["habits.update", ["id", "name", "instructions", "schedule", "enabled"]],
  ["habits.run", ["id"]],
  ["habits.remove", ["id"]],
  ["chat.card", [...CARD_FIELDS]],
  ["preview.open", ["url"]],
  ["preview.state", []],
  ["preview.screenshot", ["path"]],
  ["preview.console", ["since", "limit"]],
]);

function fields(action: string, input: Record<string, unknown>) {
  const allowed = FIELDS.get(action);
  if (!allowed) throw new Error(`Unknown app action: ${action}`);
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new Error(`Unknown ${action} fields: ${unknown.join(", ")}`);
}

function requiredString(value: unknown, name: string, max = 30_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(
      `${name} must be a non-empty string under ${max} characters`,
    );
  return value.trim();
}

function agentPrompt(value: unknown): string {
  const prompt = requiredString(value, "prompt", 240_000);
  if (consumeOperatorCommand(prompt).matched)
    throw new Error("App calls cannot enable /operator in another session");
  return prompt;
}

function completionRecipient(
  source: Session,
  input: Record<string, unknown>,
  host: AgentAppHost,
  defaultForAnte = false,
): string | undefined {
  const requested = input.notifyOnComplete;
  if (requested !== undefined && typeof requested !== "boolean")
    throw new Error("notifyOnComplete must be a boolean");
  const isAnte = host.isAnte(source.id);
  if (!(requested ?? (defaultForAnte && isAnte && !input.draft)))
    return undefined;
  if (!isAnte)
    throw new Error(
      "Completion notifications are only available in an Ante agent's chat",
    );
  if (input.draft === true)
    throw new Error("An unsent draft cannot send a completion notification");
  return source.id;
}

function optionalString(
  value: unknown,
  name: string,
  max = 512,
): string | undefined {
  return value === undefined ? undefined : requiredString(value, name, max);
}

function noteBody(value: unknown): string {
  if (typeof value !== "string" || value.length > 240_000)
    throw new Error("body must be a string under 240000 characters");
  return value.replace(/\r\n?/g, "\n");
}

function noteTags(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    value.some((tag) => typeof tag !== "string" || tag.length > 48)
  )
    throw new Error(
      "tags must be an array of at most 20 strings under 48 characters each",
    );
  return normalizeNoteTags(value as string[]);
}

/**
 * The project an action works in. A session works in its own; an Ante works on
 * several, so it names one with "project" (its path or name), and may leave it
 * out when it has one project or is in one of its own.
 */
function requireProject(
  source: Session,
  input: Record<string, unknown>,
  host: AgentAppHost,
): string {
  const ante = host.anteOf?.(source.id);
  const named = optionalString(input.project, "project", 4096);
  if (!ante) {
    if (named) throw new Error("project is only for an Ante agent");
    if (!looksLikeProject(source.cwd))
      throw new Error("Choose a project folder in this session first");
    return source.cwd;
  }
  const choices = () =>
    ante.projects.length
      ? ante.projects.map((path) => `${projectName(path)} (${path})`).join(", ")
      : "none yet; the user adds them from your details panel";
  if (named) {
    const byPath = ante.projects.find(
      (path) => pathKey(path) === pathKey(named),
    );
    const byName = ante.projects.filter(
      (path) => projectName(path) === named,
    );
    const match = byPath ?? (byName.length === 1 ? byName[0] : undefined);
    if (!match) throw new Error(`Not one of your projects. Yours: ${choices()}`);
    return match;
  }
  const own = ante.projects.find(
    (path) => pathKey(path) === pathKey(source.cwd),
  );
  if (own) return own;
  if (ante.projects.length === 1) return ante.projects[0];
  throw new Error(`Pass "project" to choose one. Yours: ${choices()}`);
}

/** An Ante's chat lives outside its projects; project access follows its roster. */
export function canAccessAgentAppProject(
  source: Session,
  cwd: string,
  anteProjects?: readonly string[],
): boolean {
  return (anteProjects ?? [source.cwd]).some(
    (project) => pathKey(project) === pathKey(cwd),
  );
}

/** Notes follow the same project scope as items.*: out of scope reads as missing. */
function noteInScope(source: Session, note: Note, host: AgentAppHost): boolean {
  const project = itemProject(note);
  return (
    !project ||
    canAccessAgentAppProject(source, project, host.anteOf?.(source.id)?.projects)
  );
}

/**
 * The session to act on, routed by its recorded project: the one it is stored
 * under, not the caller's selected project (which moves as the user switches
 * views). The caller must still be allowed in that project (its own, or an
 * Ante agent's roster); a session outside it reads as missing, so a project
 * is never widened. An explicit `project` that disagrees with the recorded one
 * is refused with the owning project named, never silently followed.
 */
async function projectSession(
  source: Session,
  id: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<Session> {
  const missing = "Session was not found in this project";
  const named = optionalString(input.project, "project", 4096);
  // Validates `project` as before: a stranger's project is refused outright.
  const requested = named ? requireProject(source, input, host) : undefined;
  const target = await host.session(id);
  if (!target) throw new Error(missing);
  if (requested) {
    // `requested` is already one of the caller's projects, so matching it is the access check.
    if (pathKey(requested) !== pathKey(target.cwd))
      throw new Error(
        `${missing}; it belongs to ${projectName(target.cwd)} (${target.cwd}). Pass that project, or omit project.`,
      );
  } else if (
    !canAccessAgentAppProject(source, target.cwd, host.anteOf?.(source.id)?.projects)
  )
    throw new Error(missing);
  if (!(await host.sessions(target.cwd)).some((session) => session.id === id))
    throw new Error(missing);
  return target;
}

/** Two short body paragraphs, with a hard cap independent of Markdown length. */
export function notePreview(body: string): string {
  return body
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("\n\n")
    .slice(0, 400);
}

/**
 * Puts a session an Ante started into the sidebar folder named after it,
 * making that folder in its color the first time.
 */
function fileInAnteFolder(
  cwd: string,
  sessionId: string,
  folder: { name: string; color: string },
): void {
  const folders = loadSessionFolders(cwd);
  const own = folders.find((entry) => entry.name === folder.name);
  if (own) {
    saveSessionFolders(cwd, addSessionToFolder(folders, own.id, sessionId));
    return;
  }
  const created = createFolderWithSessions(folders, [sessionId], folder.name);
  saveSessionFolders(
    cwd,
    setFolderCustomColor(created.folders, created.id, folder.color),
  );
}

function startLaunch(
  source: Session,
  input: Record<string, unknown>,
  host: AgentAppHost,
): QuickLaunch {
  // Left out, a field has a default; null would be read as one here and shown as another.
  for (const [key, value] of Object.entries(input))
    if (value === null) throw new Error(`${key} cannot be null; leave it out for the default`);
  const cwd = requireProject(source, input, host);
  const prompt = agentPrompt(input.prompt);
  const draft = input.draft ?? false;
  if (typeof draft !== "boolean") throw new Error("draft must be a boolean");
  const harness = input.harness ?? source.harness;
  if (!HARNESSES.includes(harness as HarnessId))
    throw new Error("Unknown harness; run models.list for available providers");
  const chosenHarness = harness as HarnessId;
  if (isRetiredHarness(chosenHarness)) throw new Error(`${retiredNotice(chosenHarness)} Run models.list for the others.`);
  if (!isHarnessAvailable(chosenHarness))
    throw new Error(`${chosenHarness} is not available in Ante Desktop`);
  const requestedModel = optionalString(input.model, "model");
  const model = requestedModel
    ? modelsFor(chosenHarness).find((entry) => entry.id === requestedModel)
    : resolveModel(
        chosenHarness,
        chosenHarness === source.harness
          ? source.model
          : preferredModelId(chosenHarness),
      );
  if (!model || model.harness !== chosenHarness)
    throw new Error("Unknown model; run models.list for exact model IDs");
  const rawSettings = input.modelSettings;
  if (
    rawSettings !== undefined &&
    (!rawSettings ||
      typeof rawSettings !== "object" ||
      Array.isArray(rawSettings))
  )
    throw new Error(
      "modelSettings must be an object of setting IDs and values",
    );
  const requestedSettings = {
    ...((rawSettings ?? {}) as Record<string, unknown>),
  };
  if (input.effort !== undefined) {
    const effort = modelEffortSetting(model);
    if (!effort)
      throw new Error(`${model.id} does not expose an effort setting`);
    requestedSettings[effort.id] = requiredString(input.effort, "effort", 128);
  }
  for (const [key, value] of Object.entries(requestedSettings)) {
    const setting = model.settings?.find((entry) => entry.id === key);
    if (
      !setting ||
      typeof value !== "string" ||
      !setting.options.some((option) => option.value === value)
    )
      throw new Error(
        `Invalid model setting ${key}; run models.list for allowed values`,
      );
  }
  const runtimeMode = input.runtimeMode ?? source.runtimeMode;
  if (!RUNTIME_MODES.includes(runtimeMode as Session["runtimeMode"]))
    throw new Error(`runtimeMode must be one of: ${RUNTIME_MODES.join(", ")}`);
  const reveal = input.reveal ?? false;
  if (typeof reveal !== "boolean") throw new Error("reveal must be a boolean");
  const workspaceMode = input.workspaceMode ?? "current";
  if (workspaceMode !== "current" && workspaceMode !== "worktree")
    throw new Error("workspaceMode must be current or worktree");
  const worktreeBase = optionalString(input.worktreeBase, "worktreeBase");
  if (worktreeBase && workspaceMode !== "worktree")
    throw new Error("worktreeBase requires workspaceMode worktree");
  const worktreeCwd = optionalString(input.worktreeCwd, "worktreeCwd");
  if (worktreeCwd && workspaceMode !== "current")
    throw new Error("worktreeCwd requires workspaceMode current");
  const startingAnte = host.anteOf?.(source.id);
  const currentWorktree =
    worktreeCwd ||
    (pathKey(cwd) === pathKey(source.cwd) ? source.worktreeCwd : undefined);
  return {
    cwd,
    prompt,
    // Sent as written: what a person approves or reads is all the new session gets.
    verbatim: true,
    // Only an Ante's own preference hides what it starts. A regular session
    // with /operator has no Ante, and its launches belong in the sidebar.
    ...(startingAnte && startingAnte.showStartedSessionsInSidebar !== true
      ? { sidebarHidden: true }
      : {}),
    ...(draft ? { draft: true } : {}),
    harness: chosenHarness,
    model: model.id,
    modelSettings: mergeModelSettings(model, {
      ...(chosenHarness === source.harness && model.id === source.model
        ? source.modelSettings
        : {}),
      ...(requestedSettings as Record<string, string>),
    }),
    runtimeMode: runtimeMode as Session["runtimeMode"],
    // An Ante delegates work without navigating the user out of their chat.
    reveal: host.isAnte(source.id) ? false : reveal,
    workspaceMode,
    ...(workspaceMode === "current" && currentWorktree
      ? { worktreeCwd: currentWorktree }
      : {}),
    ...(worktreeBase ? { worktreeBase } : {}),
  };
}

function memoryPath(topic: unknown): AgentFilePath {
  return topic === undefined
    ? "MEMORY.md"
    : `memory/${topicName(requiredString(topic, "topic", 80))}.md`;
}

async function handleSoul(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<unknown> {
  const anteId = host.isAnte(source.id)
    ? host.anteOf?.(source.id)?.id
    : undefined;
  if (!anteId)
    throw new Error("Only an Ante agent's own conversation can manage its soul");
  if (action === "soul.read") {
    const files = await host.agentFiles(anteId);
    return { file: "SOUL.md", text: files.soul, hash: files.soulHash };
  }
  if (typeof input.text !== "string" || input.text.length > 240_000)
    throw new Error("text must be a string under 240000 characters");
  const expectedHash = requiredString(input.expectedHash, "expectedHash", 128);
  await confirmAction(
    source,
    host,
    action,
    input,
    `Replace this agent's SOUL.md (its standing instructions) with ${input.text.length} characters of new text.`,
  );
  try {
    const hash = await host.writeAgentFile(
      anteId,
      "SOUL.md",
      input.text,
      expectedHash,
    );
    return { file: "SOUL.md", updated: true, hash };
  } catch (error) {
    if (error instanceof AnteFileConflict)
      throw new Error(
        "SOUL.md changed since you read it. Run soul.read and reapply the user's requested changes to the current text before calling soul.update again.",
      );
    throw error;
  }
}

/**
 * Read, change and write one memory file over the version it read, again
 * from the top when the user saved the same file in between.
 */
async function editAgentFile<T>(
  host: AgentAppHost,
  anteId: string,
  path: AgentFilePath,
  edit: (text: string) => { text: string; result: T },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const current = await host.readAgentFile(anteId, path);
    const fallback =
      current.text == null && path !== "MEMORY.md"
        ? `# ${path.slice("memory/".length, -".md".length)}\n\n`
        : "";
    const next = edit(current.text ?? fallback);
    try {
      if (next.text !== (current.text ?? ""))
        await host.writeAgentFile(anteId, path, next.text, current.hash);
      return next.result;
    } catch (error) {
      if (!(error instanceof AnteFileConflict) || attempt >= 2)
        throw error;
    }
  }
}

/** The entry that `find` means, before the user is asked about it. Undefined: there is none, or more than one. */
async function memoryEntryNow(
  host: AgentAppHost,
  anteId: string,
  path: AgentFilePath,
  find: string,
): Promise<string | undefined> {
  const { text } = await host.readAgentFile(anteId, path);
  try {
    return removeMemoryEntry(text ?? "", find).removed;
  } catch {
    return undefined;
  }
}

/** Only the approved entry is changed, not one that has the same words in it by now. */
function requireSameEntry(action: string, approved: string | undefined, text: string, find: string): void {
  if (removeMemoryEntry(text, find).removed !== approved)
    throw new Error(`${action} did not run: the entry with that text is no longer the one that was approved. Read memory again and retry.`);
}

/**
 * Keeps MEMORY.md within what loads. The archive is written first, so a line
 * is never out of one file without already being in the other. If the user
 * saved MEMORY.md in between, the trim waits for the next write.
 */
async function keepMemoryInBudget(
  host: AgentAppHost,
  anteId: string,
  keep: string,
  date: string,
): Promise<string[]> {
  const memory = await host.readAgentFile(anteId, "MEMORY.md");
  const fitted = fitMemoryBudget(memory.text ?? "", keep, date);
  if (!fitted.moved.length) return [];
  await editAgentFile(host, anteId, "memory/archive.md", (archive) => ({
    text: archiveMemoryEntries(archive, fitted.moved, date),
    result: undefined,
  }));
  try {
    await host.writeAgentFile(anteId, "MEMORY.md", fitted.text, memory.hash);
  } catch (error) {
    if (!(error instanceof AnteFileConflict)) throw error;
    return [];
  }
  return fitted.moved;
}

async function handleMemory(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<unknown> {
  const chiefMemory = action.startsWith("chief.memory.");
  const ownId = host.anteOf?.(source.id)?.id;
  if (!ownId) throw new Error("Memory belongs to the Ante agent's conversation");
  // The chief's memory is its own folder, never the Ante's or the workspace's.
  const anteId = chiefMemory ? chiefMemoryNamespace(ownId) : ownId;
  const called = action;
  if (chiefMemory) action = action.slice("chief.".length);
  const path = memoryPath(input.topic);
  const date = memoryDate(host.now?.() ?? new Date());
  const until = optionalString(input.until, "until", 10);
  const report = async (result: Record<string, unknown>, keep?: string) => {
    const moved =
      path === "MEMORY.md" && keep
        ? await keepMemoryInBudget(host, anteId, keep, date)
        : [];
    return {
      file: path,
      ...result,
      ...(moved.length
        ? { movedToArchive: moved.length, moved: moved.slice(0, 5) }
        : {}),
    };
  };
  switch (action) {
    case "memory.search": {
      const query =
        input.query === undefined
          ? ""
          : requiredString(input.query, "query", 500);
      const since =
        input.since === undefined
          ? undefined
          : sinceDate(
              requiredString(input.since, "since", 20),
              host.now?.() ?? new Date(),
            );
      const files = await host.agentFiles(anteId);
      const paths: AgentFilePath[] = [
        "MEMORY.md",
        ...files.topics.map((topic) => `memory/${topic}.md` as const),
        "memory/archive.md",
      ];
      const texts = await Promise.all(
        paths.map(async (file) => ({
          file,
          text:
            file === "MEMORY.md"
              ? files.memory
              : ((await host.readAgentFile(anteId, file)).text ?? ""),
        })),
      );
      const hits = searchMemory(texts, query, { since });
      return hits.length
        ? { hits }
        : { hits, note: "Nothing in memory matches. It may never have been saved." };
    }
    case "memory.read": {
      if (path !== "MEMORY.md") {
        const topic = await host.readAgentFile(anteId, path);
        if (topic.text == null) throw new Error("No such memory topic");
        return { file: path, text: topic.text };
      }
      const files = await host.agentFiles(anteId);
      const budget = memoryWithinBudget(files.memory);
      return {
        file: path,
        text: files.memory,
        lines: budget.lines,
        notLoaded: budget.droppedLines,
        topics: files.topics,
      };
    }
    case "memory.add": {
      const entry = memoryEntry(requiredString(input.fact, "fact"), date, until);
      await confirmAction(source, host, called, input, `Remember a fact in ${path}.`);
      const added = await editAgentFile(host, anteId, path, (text) => {
        const next = addMemoryEntry(text, entry);
        return { text: next.text, result: next.added };
      });
      return added
        ? report({ added: entry }, entry)
        : { file: path, alreadyRemembered: true };
    }
    case "memory.replace": {
      const find = requiredString(input.find, "find", 2000);
      const entry = memoryEntry(requiredString(input.fact, "fact"), date, until);
      const approved = await memoryEntryNow(host, anteId, path, find);
      await confirmAction(
        source,
        host,
        called,
        input,
        `Replace a remembered fact in ${path}.`,
      );
      await editAgentFile(host, anteId, path, (text) => {
        requireSameEntry(called, approved, text, find);
        return {
          text: supersedeMemoryEntry(text, find, entry, date),
          result: undefined,
        };
      });
      return report({ superseded: find, added: entry }, entry);
    }
    case "memory.remove": {
      const find = requiredString(input.find, "find", 2000);
      const approved = await memoryEntryNow(host, anteId, path, find);
      await confirmAction(source, host, called, input, `Forget a fact in ${path}.`);
      const removed = await editAgentFile(host, anteId, path, (text) => {
        requireSameEntry(called, approved, text, find);
        const next = removeMemoryEntry(text, find);
        return { text: next.text, result: next.removed };
      });
      return { file: path, removed };
    }
  }
  throw new Error(`Unknown app action: ${action}`);
}

function habitView(habit: Habit) {
  return {
    id: habit.id,
    name: habit.name,
    instructions: habit.instructions,
    schedule: habitScheduleLabel(habit.schedule),
    enabled: habit.enabled,
    nextRun: habit.enabled ? new Date(habit.nextRunAt).toLocaleString() : null,
    ...(habitRunningSince(habit.id) != null ? { running: true } : {}),
    ...(habit.lastRunAt
      ? {
          lastRun: new Date(habit.lastRunAt).toLocaleString(),
          lastOutcome: habit.lastOutcome,
          ...(habit.lastError ? { lastError: habit.lastError } : {}),
        }
      : {}),
  };
}

async function handleHabits(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<unknown> {
  const habits = host.habits;
  // A habit's own run cannot schedule more runs.
  const anteId = host.isAnte(source.id)
    ? host.anteOf?.(source.id)?.id
    : undefined;
  if (!habits || !anteId)
    throw new Error("Only an Ante agent's own conversation can manage its habits");
  const now = host.now?.() ?? new Date();
  const find = (list: Habit[]) => {
    const id = requiredString(input.id, "id", 128);
    const habit = list.find((entry) => entry.id === id);
    if (!habit) throw new Error("No habit with that id; run habits.list");
    return habit;
  };
  switch (action) {
    case "habits.list":
      return { habits: (await habits.load(anteId)).map(habitView) };
    case "habits.add": {
      const name = requiredString(input.name, "name", 80);
      const instructions = requiredString(input.instructions, "instructions", 4_000);
      const schedule = habitSchedule(input.schedule);
      await confirmAction(
        source,
        host,
        action,
        input,
        `Add the habit “${name}” (${habitScheduleLabel(schedule)}), which runs on its own.`,
      );
      const habit = await habits.update(anteId, (list) => {
        if (list.length >= HABITS_MAX)
          throw new Error(`An Ante agent can have at most ${HABITS_MAX} habits`);
        const created = newHabit(
          { name, instructions, schedule },
          now.getTime(),
        );
        return { habits: [...list, created], result: created };
      });
      return { habit: habitView(habit) };
    }
    case "habits.update": {
      const patch = {
        ...(input.name === undefined
          ? {}
          : { name: requiredString(input.name, "name", 80) }),
        ...(input.instructions === undefined
          ? {}
          : {
              instructions: requiredString(
                input.instructions,
                "instructions",
                4_000,
              ),
            }),
        ...(input.schedule === undefined
          ? {}
          : { schedule: habitSchedule(input.schedule) }),
      };
      if (input.enabled !== undefined && typeof input.enabled !== "boolean")
        throw new Error("enabled must be true or false");
      const target = find(await habits.load(anteId));
      await confirmAction(
        source,
        host,
        action,
        input,
        input.enabled === false && !patch.name && !patch.instructions && !patch.schedule
          ? `Pause the habit “${target.name}”.`
          : `Change the habit “${target.name}”, which runs on its own.`,
      );
      const habit = await habits.update(anteId, (list) => {
        const current = find(list);
        requireSameHabit(target, current);
        const next: Habit = {
          ...current,
          ...patch,
          ...(input.enabled === undefined
            ? {}
            : { enabled: input.enabled as boolean }),
        };
        // A new schedule, or turning it back on, counts from now.
        if (patch.schedule || (next.enabled && !current.enabled))
          next.nextRunAt = nextHabitRunAt(next.schedule, now.getTime());
        return {
          habits: list.map((entry) => (entry.id === next.id ? next : entry)),
          result: next,
        };
      });
      return { habit: habitView(habit) };
    }
    case "habits.run": {
      const running = habitRunningSince(requiredString(input.id, "id", 128));
      if (running != null)
        throw new Error(
          `That habit is already running (started ${new Date(running).toLocaleTimeString()}); its result will be posted here when it ends`,
        );
      const target = find(await habits.load(anteId));
      await confirmAction(source, host, action, input, `Run the habit “${target.name}” now.`);
      const habit = await habits.update(anteId, (list) => {
        const current = find(list);
        requireSameHabit(target, current);
        const next = { ...current, runRequested: true };
        return {
          habits: list.map((entry) => (entry.id === next.id ? next : entry)),
          result: next,
        };
      });
      checkHabitsNow();
      return {
        habit: habitView(habit),
        note: "It starts now, on its own. Whatever it finds is posted to this chat, or nothing if there is nothing to say.",
      };
    }
    case "habits.remove": {
      const target = find(await habits.load(anteId));
      await confirmAction(source, host, action, input, `Delete the habit “${target.name}”.`);
      const removed = await habits.update(anteId, (list) => {
        const habit = find(list);
        requireSameHabit(target, habit);
        return {
          habits: list.filter((entry) => entry.id !== habit.id),
          result: habit,
        };
      });
      return { removed: removed.name };
    }
  }
  throw new Error(`Unknown app action: ${action}`);
}

function artifactKind(value: unknown): ArtifactKind {
  if (value === undefined) return "document";
  if (ARTIFACT_KINDS.includes(value as ArtifactKind))
    return value as ArtifactKind;
  throw new Error('Unsupported artifact kind; use "document" or "html"');
}

async function handleArtifacts(
  source: Session,
  requestId: string,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<unknown> {
  if (
    !(
      host.isAnte(source.id) ||
      host.isHabitRun?.(source.id) ||
      host.accessScope?.(source.id) === "output"
    )
  )
    throw new Error("Only an Ante agent can create or read artifacts");
  if (!host.artifact) throw new Error("Artifacts are unavailable");
  // Output access (J-D4) reaches only the artifacts this session created.
  const ownOnly = host.accessScope?.(source.id) === "output";
  const notOwn = (artifact: Artifact) =>
    ownOnly && artifact.sourceSessionId !== source.id;
  const notOwnError = () =>
    new Error(
      "This session may only read or update artifacts it created (output access).",
    );
  if (action === "artifacts.list") {
    if (!host.artifacts) throw new Error("Artifacts are unavailable");
    const kind =
      input.kind === undefined ? undefined : artifactKind(input.kind);
    const limit = input.limit ?? 30;
    const offset = input.offset ?? 0;
    if (
      !Number.isInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > 100
    )
      throw new Error("limit must be an integer from 1 to 100");
    if (!Number.isInteger(offset) || (offset as number) < 0)
      throw new Error("offset must be a non-negative integer");
    const artifacts = (await host.artifacts()).filter(
      (artifact) =>
        (kind === undefined || artifact.kind === kind) && !notOwn(artifact),
    );
    return {
      total: artifacts.length,
      offset,
      artifacts: artifacts
        .slice(offset as number, (offset as number) + (limit as number))
        .map(({ id, kind, title, updatedAt }) => ({
          id,
          kind,
          title,
          updatedAt,
        })),
    };
  }
  if (action === "artifacts.read") {
    const artifact = await host.artifact(requiredString(input.id, "id", 256));
    if (!artifact) throw new Error("Artifact was not found");
    if (notOwn(artifact)) throw notOwnError();
    return artifact;
  }
  if (!host.saveArtifact || !host.postArtifact)
    throw new Error("Artifacts are unavailable");
  const kind = artifactKind(input.kind);
  const id = optionalString(input.id, "id", 256);
  if (id && !/^[A-Za-z0-9_-]+$/.test(id))
    throw new Error("Invalid artifact ID");
  const title =
    input.title === undefined
      ? undefined
      : requiredString(input.title, "title", 200);
  const body = input.body === undefined ? undefined : noteBody(input.body);
  const summary =
    input.summary === undefined
      ? undefined
      : requiredString(input.summary, "summary", 280);
  let artifact: Artifact;
  if (id) {
    if (title === undefined && body === undefined)
      throw new Error("Supply title or body to update an artifact");
    const current = await host.artifact(id);
    if (!current) throw new Error("Artifact was not found");
    if (notOwn(current)) throw notOwnError();
    if (current.kind !== kind)
      throw new Error("An artifact's kind cannot be changed");
    artifact = await host.saveArtifact({
      id,
      kind,
      title: title ?? current.title,
      body: body ?? current.body,
    });
  } else {
    if (body === undefined)
      throw new Error("body is required to create an artifact");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      throw new Error("Invalid request ID");
    const createdId = `artifact-${source.id}-${requestId}`;
    const existing = await host.artifact(createdId);
    if (
      existing &&
      (existing.kind !== kind ||
        existing.title !== (title ?? noteTitle(body)) ||
        existing.body !== body)
    )
      throw new Error("Request ID was already used for another artifact");
    artifact =
      existing ??
      (await host.saveArtifact({
        id: createdId,
        kind,
        title: title ?? noteTitle(body),
        body,
        sourceSessionId: source.id,
        ...(looksLikeProject(source.cwd) ? { sourceCwd: source.cwd } : {}),
      }));
  }
  const card: ArtifactCard = {
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    ...(summary ? { summary } : {}),
  };
  await host.postArtifact(source.id, card);
  return { ...card, saved: true, attached: true };
}

/** How the approval content works out what a call would really use. */
const APPROVAL_DEPS: ApprovalDeps = { soulChangeDetail, startLaunch, requireProject };

/**
 * What an approved, queued phone-origin call runs as. The decision soft-gates
 * only: the hard checks re-run in `handleAgentApp` first. The approval stands
 * in for the confirm dialog only when its whole content was shown on the
 * Approvals list, and is still what the call would act on. Otherwise the
 * desktop is asked here, with everything, whether or not the action has a
 * dialog of its own.
 */
async function approvedHost(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  approved: ApprovedRun,
): Promise<AgentAppHost> {
  if (!approved.contentShown)
    await confirmAction(
      source,
      host,
      action,
      input,
      "This was asked for from the phone, and the Approvals list could not show all of it. This is everything it would use:",
    );
  else if (!sameContent(approved.content, await approvalContent(source, action, input, host, APPROVAL_DEPS)))
    throw new Error(`${action} was approved, but what it would act on changed since. Ask again.`);
  return { ...host, confirm: async () => "allowed" };
}

export async function handleAgentApp(
  source: Session,
  requestId: string,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  /** Set only by `armApprovalReplay`, from an approval re-read out of Rust. */
  approved?: ApprovedRun,
): Promise<unknown> {
  // A host that cannot say where a turn came from is refused, not trusted (G11).
  if (typeof host.turnOrigin !== "function")
    throw new Error("This host cannot say where a turn came from; app actions are refused.");
  // Before anything dispatches, plugin commands included.
  if (
    host.accessScope?.(source.id) === "output" &&
    !OUTPUT_SCOPE_ACTIONS.has(action)
  )
    throw new Error(outputScopeRefusal(action));
  const chiefAction = isChiefAction(action);
  if (chiefAction && !isChiefSession(source, host)) {
    auditAction(source, host, action, "refused", "not the chief");
    throw new Error(CHIEF_ONLY_REFUSAL(action));
  }
  const live = host.turnOrigin(source.id);
  if (approved ? approved.origin === "phone" : live !== "desktop" && live !== "habit")
    host = { ...host, phoneCall: { shownMode: approved ? approved.shownMode : shownModeOf(source) } };
  let runHost = host;
  if (approved) {
    // An approval skips the soft gate only. The hard limits run again against
    // the state as it is now (target mode, existence): a phone approval cannot
    // carry a call past a limit it did not cross when it was queued.
    const verdict = await phoneVerdict(source, action, input, host);
    if (!verdict.allow) {
      if (verdict.refuse) throw new Error(verdict.summary);
      if (!verdict.phoneMayDecide && !approved.desktopOnly)
        throw new Error(
          `${action} was approved, but things changed since: ${verdict.summary} Ask again.`,
        );
    }
    // A desktop-only call is carried out only on a desktop decision (G3).
    if (approved.desktopOnly && approved.decidedBy !== "desktop")
      throw new Error(`${action} can only be approved on the desktop.`);
    // A phone-origin start can request an uncapped mode even inside the caller's projects.
    if (action === "sessions.start" && approved.desktopOnly && approved.origin !== "desktop" && approved.contentShown !== true)
      throw new Error("The full start request was not shown. Start it directly on the desktop instead.");
    runHost = await approvedHost(source, action, input, host, approved);
  } else if (host.phoneCall) {
    // A turn that came from the phone is default-deny: only reads, the
    // explicit allow-list and capped starts run; the rest waits for an
    // approval (OPERATOR_LINK_CONTRACT.md).
    if (FIELDS.has(action)) fields(action, input);
    if (action === "sessions.start" && input.runtimeMode === null)
      throw new Error("runtimeMode cannot be null; leave it out for the default");
    if (action === "sessions.start") input = phoneStartInput(source, input, host);
    const verdict = await phoneVerdict(source, action, input, host);
    if (!verdict.allow) {
      if (verdict.refuse) {
        auditAction(source, host, action, "refused", "phone-origin refusal");
        throw new Error(verdict.summary);
      }
      return queuePhoneApproval(source, requestId, action, input, verdict, host, APPROVAL_DEPS);
    }
  }
  if (!chiefAction) return runAgentApp(source, requestId, action, input, runHost);
  try {
    const result = await runAgentApp(source, requestId, action, input, runHost);
    auditAction(source, host, action, "ok");
    return result;
  } catch (error) {
    auditAction(
      source,
      host,
      action,
      /needs the user's confirmation/.test(String((error as Error)?.message))
        ? "refused"
        : "error",
    );
    throw error;
  }
}

async function runAgentApp(
  source: Session,
  requestId: string,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<unknown> {
  if (action === "app.catalog") {
    fields("app.catalog", input);
    // The caller's project, not whichever project the window shows.
    const context = { cwd: source.cwd || null };
    await prepareAppCatalog(context);
    return { actions: appCatalog(context), desktopSource: DESKTOP_SOURCE };
  }
  if (!FIELDS.has(action)) {
    // Not a built-in: a catalog source (plugin commands) may own it.
    for (const catalogSource of catalogSources()) {
      const handled = catalogSource.call?.(action, input, {
        sessionId: source.id,
        cwd: source.cwd,
        requestId,
        foreground: host.isForeground?.(source.id),
      });
      if (handled !== undefined) return handled;
    }
  }
  fields(action, input);
  if (MARKETS_ACTION_FIELDS.has(action))
    return handleMarketsAction(action, input, host, { cwd: source.cwd });
  if (WEB_ACTION_FIELDS.has(action)) return handleWebAction(action, input);
  if (BROWSE_ACTION_FIELDS.has(action)) return handleBrowseAction(action, input, source.id);
  if (AUTOMATION_ACTION_FIELDS.has(action)) {
    const ante = host.anteOf?.(source.id);
    return handleAutomationsAction(action, input, {
      host,
      callerAutomationId: source.automationId,
      canAccess: (cwd) => canAccessAgentAppProject(source, cwd, ante?.projects),
      confirm: (summary) => confirmAction(source, host, action, input, summary),
    });
  }
  if (action.startsWith("preview."))
    return handlePreviewAction(action, input, source.cwd, undefined, {
      sessionId: source.id,
      foreground: host.isForeground?.(source.id),
    });
  if (action.startsWith("artifacts."))
    return handleArtifacts(source, requestId, action, input, host);
  if (action.startsWith("soul."))
    return handleSoul(source, action, input, host);
  if (action.startsWith("memory.") || action.startsWith("chief.memory."))
    return handleMemory(source, action, input, host);
  if (isChiefAction(action))
    return handleChiefAction(source, action, input, host, {
      confirm: (summary) => confirmAction(source, host, action, input, summary),
    });
  if (action.startsWith("habits."))
    return handleHabits(source, action, input, host);
  if (action === "chat.card") {
    if (
      !host.postCard ||
      !(host.isAnte(source.id) || host.isHabitRun?.(source.id))
    )
      throw new Error("Only an Ante agent can put cards in its chat");
    const card = parseCard(input);
    host.postCard(source.id, card);
    return {
      posted: card.type,
      note: host.isAnte(source.id)
        ? "It shows in the chat where you are in your reply."
        : "It goes out with your report, after its text; if you stay quiet, it is dropped.",
    };
  }
  switch (action) {
    case "models.list":
      return {
        runtimeModes: RUNTIME_MODES.map((id) => ({
          id,
          label: RUNTIME_MODE_LABEL[id],
          description: RUNTIME_MODE_HINT[id],
        })),
        harnesses: HARNESSES.filter((id) => !isRetiredHarness(id)).map((harness) => ({
          id: harness,
          available: isHarnessAvailable(harness),
          models: modelsFor(harness).map((model) => ({
            id: model.id,
            name: model.name,
            settings: model.settings ?? [],
            ...modelRegistryHints(model),
          })),
        })),
      };
    case "sessions.list": {
      const cwd = requireProject(source, input, host);
      // Each row names its project, so a later read or send can use it.
      return {
        cwd,
        sessions: (await host.sessions(cwd)).map((session) => ({ ...session, project: cwd })),
      };
    }
    case "sessions.read": {
      const id = requiredString(input.sessionId, "sessionId", 256);
      const target = id === source.id && host.isAnte?.(id)
        ? source : await projectSession(source, id, input, host);
      const options = {
        before: optionalString(input.before, "before", 256),
        limit: input.limit as number | undefined,
        maxChars: input.maxChars as number | undefined,
      };
      return host.readConversation ? host.readConversation(target, options) : sessionConversationPage(target, options);
    }
    case "sessions.outputs": {
      const id = requiredString(input.sessionId, "sessionId", 256);
      // Its own outputs need no project lookup; another's follow sessions.read.
      const target =
        id === source.id && input.project === undefined
          ? source
          : await projectSession(source, id, input, host);
      const outputs = sessionOutputs(target);
      return {
        sessionId: target.id,
        title: target.title,
        workCwd: outputs.workCwd,
        artifacts: outputs.artifacts.map(({ id, kind, title }) => ({
          id,
          kind,
          title,
        })),
        files: outputs.files,
        ...(outputs.preview ? { preview: outputs.preview } : {}),
        link: `ante://session/${encodeURIComponent(target.id)}`,
      };
    }
    case "sessions.send": {
      const id = requiredString(input.sessionId, "sessionId", 256);
      const prompt = agentPrompt(input.prompt);
      const notifyAnteId = completionRecipient(source, input, host);
      if (id === source.id)
        throw new Error(
          "Use the current conversation to continue this session",
        );
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
        throw new Error("Invalid request ID");
      const target = await projectSession(source, id, input, host);
      if (outsideAgentAppProjects(source, target.cwd, host))
        await confirmAction(
          source,
          host,
          action,
          input,
          `Send a prompt to “${target.title || id}” in ${projectName(target.cwd)}, outside this agent's projects.`,
        );
      const result = await host.send(
        id,
        prompt,
        `app-${source.id}-${requestId}`,
        ...(notifyAnteId ? [notifyAnteId] : []),
      );
      return {
        sessionId: id,
        submitted: true,
        ...result,
        ...(notifyAnteId ? { notifyOnComplete: true } : {}),
      };
    }
    case "sessions.draft": {
      const id = requiredString(input.sessionId, "sessionId", 256);
      const prompt = agentPrompt(input.prompt);
      if (id === source.id)
        throw new Error("Use the composer to save a draft in this session");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
        throw new Error("Invalid request ID");
      await projectSession(source, id, input, host);
      const result = await host.draft(
        id,
        prompt,
        `app-${source.id}-${requestId}`,
      );
      return { sessionId: id, saved: true, ...result };
    }
    case "sessions.stop":
    case "sessions.archive":
    case "sessions.delete": {
      const id = requiredString(input.sessionId, "sessionId", 256);
      if (id === source.id)
        throw new Error("Cannot stop, archive or delete the calling session");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
        throw new Error("Invalid request ID");
      const target = await projectSession(source, id, input, host);
      if (
        target.orchestrationLeadId ||
        host.isAnte(id) ||
        host.isHabitRun?.(id)
      )
        throw new Error("Only regular project sessions can be managed here");
      if (outsideAgentAppProjects(source, target.cwd, host))
        await confirmAction(
          source,
          host,
          action,
          input,
          `${action === "sessions.stop" ? "Stop" : action === "sessions.archive" ? "Archive" : "Delete"} “${target.title || id}” in ${projectName(target.cwd)}, outside this agent's projects.`,
        );
      if (action === "sessions.stop") {
        await host.stop(id);
        return { sessionId: id, stopped: true };
      }
      const mode = action === "sessions.archive" ? "archive" : "delete";
      await host.remove(id, mode);
      return {
        sessionId: id,
        [mode === "archive" ? "archived" : "deleted"]: true,
      };
    }
    case "sessions.start": {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
        throw new Error(
          "request ID must use letters, digits, underscores or hyphens",
        );
      const launch = startLaunch(source, input, host);
      const notifyAnteId = completionRecipient(source, input, host, true);
      if (input.worktreeCwd !== undefined) {
        const chosen = (await host.worktrees(launch.cwd)).worktrees.find(
          (tree) =>
            !tree.missing &&
            pathKey(tree.path) === pathKey(launch.worktreeCwd!),
        );
        if (!chosen)
          throw new Error(
            "Worktree is unavailable in this project; run worktrees.list",
          );
        launch.worktreeCwd =
          pathKey(chosen.path) === pathKey(launch.cwd)
            ? undefined
            : chosen.path;
      }
      if (outsideAgentAppProjects(source, launch.cwd, host))
        await confirmAction(
          source,
          host,
          action,
          input,
          `Start a ${launch.harness} session in ${projectName(launch.cwd)} (${launch.cwd}), outside this agent's projects, in ${launch.runtimeMode} mode.`,
        );
      const placement = input.placement ?? "tab";
      if (placement !== "tab" && placement !== "right" && placement !== "down")
        throw new Error("placement must be tab, right or down");
      if (input.besideSessionId !== undefined && placement === "tab")
        throw new Error("besideSessionId requires placement right or down");
      const besideSessionId =
        placement === "tab"
          ? undefined
          : (optionalString(input.besideSessionId, "besideSessionId", 256) ??
            source.id);
      const id = `app-${source.id}-${requestId}`;
      if (besideSessionId)
        await host.start(
          launch,
          id,
          { direction: placement as SplitDir, besideSessionId },
          ...(notifyAnteId ? [notifyAnteId] : []),
        );
      else if (notifyAnteId) await host.start(launch, id, undefined, notifyAnteId);
      else await host.start(launch, id);
      const folder = host.anteOf?.(source.id)?.folder;
      if (folder && !launch.sidebarHidden)
        fileInAnteFolder(launch.cwd, id, folder);
      return {
        id,
        cwd: launch.cwd,
        harness: launch.harness,
        model: launch.model,
        submitted: !launch.draft,
        draft: !!launch.draft,
        ...(notifyAnteId ? { notifyOnComplete: true } : {}),
      };
    }
    case "worktrees.list":
      return host.worktrees(requireProject(source, input, host));
    case "worktrees.create": {
      const cwd = requireProject(source, input, host);
      const branch = requiredString(input.branch, "branch", 400);
      const existing = input.existing ?? false;
      if (typeof existing !== "boolean")
        throw new Error("existing must be a boolean");
      const base = optionalString(input.base, "base", 400);
      if (existing && base)
        throw new Error("base cannot be set for an existing branch");
      return host.createWorktree(cwd, branch, base ?? "HEAD", existing);
    }
    case "folders.list": {
      const cwd = requireProject(source, input, host);
      return {
        cwd,
        folders: loadSessionFolders(cwd).map(({ id, name, sessionIds }) => ({
          id,
          name,
          sessionIds,
        })),
      };
    }
    case "folders.move": {
      const cwd = requireProject(source, input, host);
      const sessionId = requiredString(input.sessionId, "sessionId", 256);
      const folderId = optionalString(input.folderId, "folderId", 256);
      const newFolderName = optionalString(
        input.newFolderName,
        "newFolderName",
        100,
      );
      if (!!folderId === !!newFolderName)
        throw new Error("Supply exactly one of folderId or newFolderName");
      if (
        !(await host.sessions(cwd)).some((session) => session.id === sessionId)
      )
        throw new Error("Session was not found in this project");
      const folders = loadSessionFolders(cwd);
      if (folderId && !folders.some((folder) => folder.id === folderId))
        throw new Error("Folder was not found in this project");
      const next = placeSessionInFolder(
        folders,
        sessionId,
        folderId
          ? { kind: "existing", folderId }
          : { kind: "new", name: newFolderName! },
      );
      saveSessionFolders(cwd, next);
      const folder = next.find((entry) => entry.sessionIds.includes(sessionId));
      return { sessionId, folderId: folder?.id, folderName: folder?.name };
    }
    case "items.list":
    case "items.get":
    case "items.create":
    case "items.update":
    case "items.move":
    case "items.delete":
    case "items.schema":
    case "itemFolders.list":
    case "itemFolders.create":
    case "itemFolders.rename": {
      const ante = host.anteOf?.(source.id);
      return handleItemsAction(action, requestId, input, host, {
        sourceId: source.id,
        sourceCwd: source.cwd,
        confirm: (summary) => confirmAction(source, host, action, input, summary),
        canAccess: (path) =>
          canAccessAgentAppProject(source, path, ante?.projects),
        resolveProject: (named) => {
          if (ante) return requireProject(source, { project: named }, host);
          if (
            pathKey(named) === pathKey(source.cwd) ||
            projectName(source.cwd) === named
          )
            return source.cwd;
          throw new Error("Not this session's project");
        },
        defaultProject:
          !ante && looksLikeProject(source.cwd) ? source.cwd : undefined,
      });
    }
    case "notes.list": {
      const limit = input.limit ?? 30;
      const offset = input.offset ?? 0;
      if (
        !Number.isInteger(limit) ||
        (limit as number) < 1 ||
        (limit as number) > 100
      )
        throw new Error("limit must be an integer from 1 to 100");
      if (!Number.isInteger(offset) || (offset as number) < 0)
        throw new Error("offset must be a non-negative integer");
      // notes.* is the kind:"note" view of items; use items.* for the rest.
      const notes = (await host.notes()).filter(
        (note) => (note.kind ?? "note") === "note" &&
          noteInScope(source, note, host),
      );
      for (const note of notes.slice(offset as number, (offset as number) + (limit as number))) noteShown(source.id, note, ["title", "tags"]);
      return {
        total: notes.length,
        offset,
        notes: notes
          .slice(offset as number, (offset as number) + (limit as number))
          .map((note) => ({
            id: note.id,
            title: note.title,
            preview: notePreview(note.body),
            tags: note.tags,
            sourceCwd: note.sourceCwd,
          })),
      };
    }
    case "notes.read": {
      const id = requiredString(input.id, "id", 256);
      const note = await host.note(id);
      if (!note || !noteInScope(source, note, host))
        throw new Error("Note was not found");
      noteShown(source.id, note);
      return note;
    }
    case "notes.write": {
      const id = optionalString(input.id, "id", 256);
      if (id && !/^[A-Za-z0-9_-]+$/.test(id))
        throw new Error("Invalid note ID");
      const title =
        input.title === undefined
          ? undefined
          : requiredString(input.title, "title", 200);
      const body = input.body === undefined ? undefined : noteBody(input.body);
      const tags = input.tags === undefined ? undefined : noteTags(input.tags);
      if (id) {
        if (title === undefined && body === undefined && tags === undefined)
          throw new Error("Supply title, body or tags to update a note");
        const current = await host.note(id);
        if (!current || !noteInScope(source, current, host))
          throw new Error("Note was not found");
        const change = {
          ...(title === undefined ? {} : { title }),
          ...(body === undefined ? {} : { body }),
          ...(tags === undefined ? {} : { tags }),
        };
        const base = noteBaseOf(source.id, current, change);
        try {
          const saved = await host.changeNote(id, change, base);
          noteShown(source.id, saved, Object.keys(base) as (keyof NoteBase)[]);
          return saved;
        } catch (error) {
          throw noteWriteError(error);
        }
      }
      if (body === undefined)
        throw new Error("body is required to create a note");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
        throw new Error("Invalid request ID");
      const createdId = `app-${source.id}-${requestId}`;
      const existing = await host.note(createdId);
      if (existing) {
        if (
          existing.title !== (title ?? noteTitle(body)) ||
          existing.body !== body ||
          JSON.stringify(existing.tags) !== JSON.stringify(tags ?? [])
        )
          throw new Error("Request ID was already used for another note");
        noteShown(source.id, existing);
        return existing;
      }
      const made = await host.createNote({
        id: createdId,
        title: title ?? noteTitle(body),
        body,
        tags: tags ?? [],
        sourceSessionId: source.id,
        ...(looksLikeProject(source.cwd) ? { sourceCwd: source.cwd } : {}),
      });
      noteShown(source.id, made);
      return made;
    }
  }
}
