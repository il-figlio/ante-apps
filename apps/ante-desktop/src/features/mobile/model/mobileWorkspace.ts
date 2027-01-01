import { PHONE_ANTES, PHONE_ANTE_PREFIX } from "../../../shared/lib/desktopUpgrade";
import { isRetiredHarness } from "../../sessions/model/retiredHarnesses";
import { isAnteCopy } from "../../sessions/model/refusedChats";
import { mobileUsageLimit } from "../../sessions/model/usageLimit";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import {
  gitCommit,
  gitDiffFiles,
  gitDiffIndex,
  gitFileDiff,
  gitPrStatus,
  gitStageAll,
  gitStageFile,
  gitUnstageAll,
  gitUnstageFile,
  notifyGitChanged,
  type FsEntry,
} from "../../../platform/tauri/fs";
import {
  loadProjectFiles,
  rankProjectFiles,
  resolveOpenablePath,
} from "../../files/model/fileIndex";
import { buildUnifiedFile } from "../../source-control/model/unifiedDiff";
import { listWorktrees } from "../../source-control/model/worktrees";
import {
  highlightDiffForMobile,
  highlightForMobile,
  highlightInBackground,
  highlightProgress,
} from "./mobileHighlight";
import {
  isRemoteProjectPath,
  loadRecents,
  loadPinnedProjects,
  sameProjectPath,
} from "../../projects/model/recents";
import { listAntes, anteLook, anteState } from "../../antes/model/ante";
import { afterSubmit } from "./afterSubmit";
import { findActiveAnte, listActiveAntes } from "../../antes/model/anteMeta";
import { ANTE_SESSION_MODE } from "../../antes/model/anteWorkspace";
import {
  TurnGrants,
  phoneCap,
  type PhoneTurnContext,
  type TurnOrigin,
} from "../../antes/model/turnOrigin";
import { phoneBaseContext } from "../../antes/model/phonePaths";
import { anteSpawnedSessions } from "../../antes/model/anteSpawnedSessions";
import { habitRunAnte, habitRunLaunches, isHabitRun } from "../../antes/model/anteHabits";
import { recordedOwners } from "../../antes/model/sessionOwners";
import { chiefAnteId } from "../../antes/model/chiefAnte";
import { anteIdentityFor, loadAnteIdentity } from "../../antes/model/anteIdentity";
import { displayPath, pathKey, projectName } from "../../../shared/lib/paths";
import {
  getSession,
  listSessionsByProject,
  type SessionSummary,
} from "../../sessions/data/sessionStore";
import {
  HARNESSES,
  HARNESS_TITLE,
  DEFAULT_RUNTIME_MODE,
  RUNTIME_MODE_HINT,
  RUNTIME_MODE_LABEL,
  hasPendingApproval,
  newDefaultSession,
  sessionDisplayTitle,
  type HarnessId,
  type AnteSpawnedSession,
  type RuntimeMode,
  type Session,
} from "../../sessions/model/session";
import { launchedSessionState } from "../../antes/model/anteSpawnedSessions";
import {
  isPickerProviderVisible,
  mergeModelSettings,
  modelsFor,
  resolveModel,
} from "../../sessions/model/models";
import { isHarnessAvailable } from "../../../integrations/harness/core/availability";
import { mobileTranscript } from "./mobileTranscript";
import { turnStage } from "./mobileStage";
import { approvalRoute, deviceOfTurn, type ApprovalRoute } from "./phoneToolApprovals";
import {
  CUSTOM_OPTION_ID,
  buildQuestionReply,
  customTextCounts,
  isOtherOption,
  questionIsComplete,
  type UserQuestionPrompt,
  type UserQuestionReply,
} from "../../sessions/model/userQuestion";
import {
  mobileAccountChoice,
  mobileProviderAccounts,
  mobileSessionAccountId,
} from "./mobileProviderAccounts";
import {
  resolveTabGroupColor,
  resolveTabGroupMascot,
  loadTabGroupColors,
  loadTabGroupMascots,
} from "../../workspace/model/tabGroups";

export const mobileProjectId = (path: string) => encodeURIComponent(path);

/** Never offered to, or accepted from, a phone. */
const PHONE_BLOCKED_MODE: RuntimeMode = "full-access";
/**
 * The permission modes a phone may choose: up to auto (owner decision, round 4).
 * Full-access stays on the desktop.
 */
export const PHONE_RUNTIME_MODES: RuntimeMode[] = ["supervised", "auto-accept-edits", "auto"];

/**
 * A session the phone starts in `cwd`, as a new desktop tab would start it:
 * the project's or the last chosen provider and model, and the permission mode
 * of the desktop's active session.
 */
export function mobileNewSession(cwd: string, runtimeMode?: RuntimeMode): Session {
  const session = newDefaultSession(cwd, runtimeMode);
  // A phone never starts, or is offered, a full-access session (the desktop
  // also refuses it in mobile_access.rs).
  return PHONE_RUNTIME_MODES.includes(session.runtimeMode)
    ? session
    : { ...session, runtimeMode: DEFAULT_RUNTIME_MODE };
}

/** This app's version for the catalog (the phone's What's new tab); looked up once, absent if Tauri cannot say. */
let desktopVersionPromise: Promise<string | undefined> | null = null;
export function desktopVersion(): Promise<string | undefined> {
  desktopVersionPromise ??= getVersion().then((v) => v || undefined, () => undefined);
  return desktopVersionPromise;
}

export async function mobileCatalog(
  live: readonly Session[],
  runtimeMode?: RuntimeMode,
  turns: {
    grants?: TurnGrants;
    isRemote?: (cwd: string) => boolean;
  } = {},
) {
  const grants = turns.grants ?? new TurnGrants();
  const remote = (session: Session) => turns.isRemote?.(session.cwd) === true;
  const roster = listActiveAntes();
  const paths = [
    ...new Set([
      ...loadRecents().map((project) => project.path),
      ...loadPinnedProjects(),
      ...roster.flatMap((ante) => ante.projects),
    ]),
  ].filter((path) => path && path !== "~");
  // What a phone may run each session in (`phoneCap`): the same check a phone turn of its own is held to.
  const phoneCtx: PhoneTurnContext = { ...phoneBaseContext(), projectPaths: paths };
  const capOf = (session: { cwd: string; worktreeCwd?: string; worktreeRemoved?: boolean; workspaceMode?: string }, isAnte = false) =>
    phoneCap(session, { ...phoneCtx, isAnte });
  // Who decides an approval this session raises (the stage carries it to the phone).
  const routeOf = (session: Session, cap: RuntimeMode): ApprovalRoute =>
    approvalRoute({ delegated: !!session.orchestrationLeadId, cap });
  // The Ante each session belongs to: its own conversation (archived Antes too), the sessions it
  // started, and its habit runs and what they started. Rust gates on this, never on the id.
  const everyAnte = listAntes();
  const anteSessions = new Map<string, Session | null | undefined>(
    await Promise.all(
      everyAnte.map(async (ante) => [
        ante.id,
        live.find((session) => session.id === ante.sessionId) ??
          (ante.sessionId ? await getSession(ante.sessionId).catch(() => undefined) : undefined),
      ] as const),
    ),
  );
  const owners = sessionOwners(everyAnte, anteSessions, live);
  const colors = loadTabGroupColors();
  const mascots = loadTabGroupMascots();
  const projects = paths.map((path) => {
    const defaults = mobileNewSession(path, runtimeMode);
    return {
      id: mobileProjectId(path),
      path,
      name: projectName(path),
      machine: "Desktop",
      branch: "",
      color: resolveTabGroupColor(path, colors),
      mascot: resolveTabGroupMascot(path, mascots),
      additions: 0,
      deletions: 0,
      defaultHarness: defaults.harness,
      defaultModel: defaults.model,
      defaultModelName: resolveModel(defaults.harness, defaults.model).name,
      defaultRuntimeMode: defaults.runtimeMode,
      ...(turns.isRemote?.(path) ? { remote: true } : {}),
    };
  });
  const summaries = (
    await Promise.all(
      paths.map((path) => listSessionsByProject(path).catch(() => [])),
    )
  ).flat();
  // Only the latest turns of an Ante's conversation are loaded; the record covers what they no longer show.
  for (const [id, ante] of await recordedOwners([...summaries, ...live].map((session) => session.id)))
    if (!owners.has(id)) owners.set(id, ante);
  const leads = delegatingLeads(live);
  const sessions = new Map<string, ReturnType<typeof mobileSummary>>();
  for (const summary of summaries) {
    if (
      !summary.archived &&
      !summary.sidebarHidden &&
      !summary.orchestrationLeadId
    )
      sessions.set(summary.id, mobileSummary(summary, capOf(summary, isAnteCopy(summary.id)), turns.isRemote?.(summary.cwd) === true, owners.get(summary.id)));
  }
  for (const session of live) {
    if (
      session.inboxAsk ||
      session.orchestrationLeadId ||
      session.sidebarHidden ||
      roster.some((ante) => ante.sessionId === session.id)
    )
      continue;
    if (paths.some((path) => sameProjectPath(path, session.cwd)))
      sessions.set(session.id, {
        id: session.id,
        projectId: mobileProjectId(session.cwd),
        title: sessionDisplayTitle(session.title, session.harness),
        harness: session.harness,
        model: session.model,
        modelName: resolveModel(session.harness, session.model).name,
        branch: session.worktreeRemoved ? "" : (session.branch ?? ""),
        ...mobileSessionWorktree(session),
        runtimeMode: session.runtimeMode,
        // The account it runs under (an ID; the phone names it from `models.list`).
        ...accountField(session),
        // A lead whose workers' approvals only the desktop decides (Rust routes them there).
        ...(leads.has(session.id) ? { delegates: true } : {}),
        ...mobileTurn(grants, session, capOf(session, isAnteCopy(session.id))),
        ...mobileStageField(session, routeOf(session, capOf(session, isAnteCopy(session.id)))),
        ...(remote(session) ? { remote: true } : {}),
        ...(owners.has(session.id) ? { anteId: owners.get(session.id) } : {}),
        updatedAt:
          [...session.blocks].reverse().find((block) => block.startedAt)
            ?.startedAt ?? 0,
        // What it waits on the user for, so the phone can notify of it.
        ...(hasPendingApproval(session.blocks)
          ? { waiting: "approval" as const }
          : session.pendingQuestion
            ? { waiting: "question" as const }
            : {}),
        live: true,
      });
  }
  // Default names disambiguate matching looks across the entire roster, including archived Antes.
  await Promise.all(everyAnte.map((ante) => loadAnteIdentity(ante.id)));
  const antes = roster.map(
    (ante) => {
      const session = anteSessions.get(ante.id);
      const messages = session ? mobileMessages(session) : [];
      const last = messages[messages.length - 1];
      const lastActiveAt = session
        ? ([...session.blocks].reverse().find((block) => block.startedAt)
            ?.startedAt ?? 0)
        : 0;
      const identity = anteIdentityFor(ante.id, { color: ante.color });
      return {
        id: ante.id,
        name: anteLook(ante).name,
        mascot: ante.mascot,
        color: identity.color,
        identity,
        projectIds: ante.projects.map(mobileProjectId),
        unread: 0,
        status: session ? anteState(session).status : "idle",
        live: live.some((current) => current.id === ante.sessionId),
        sessionId: ante.sessionId,
        // The Ante has no mode of its own: its conversation's session does
        // (the Permissions picker sets that). Antes are kept out of `sessions`,
        // so the desktop's hard limit reads it here. An Ante with no session yet
        // gets one created in ANTE_SESSION_MODE, which is what is published (not
        // the default for plain sessions). A phone turn runs clamped either way.
        runtimeMode: session?.runtimeMode ?? ANTE_SESSION_MODE,
        // An Ante's conversation is always judged as home, never a project: supervised for a phone.
        ...(session
          ? { ...mobileTurn(grants, session, capOf(session, true)), ...mobileStageField(session, routeOf(session, capOf(session, true))) }
          : {
              turnOrigin: "desktop" as TurnOrigin,
              turnMode: ANTE_SESSION_MODE,
              busy: false,
              phoneCap: capOf({ cwd: "~" }, true),
            }),
        ...(session && remote(session) ? { remote: true } : {}),
        harness: session?.harness,
        model: session?.model,
        lastMessage: last?.text ?? "",
        lastActiveAt,
      };
    },
  );
  const version = await desktopVersion();
  return {
    projects,
    // The running app's version, so the phone's Settings > What's new can say what its desktop runs. Absent
    // from an older desktop, and the phone then says the desktop has not shared it.
    ...(version ? { desktopVersion: version } : {}),
    [PHONE_ANTES]: antes,
    // The Ante the phone chats with as the operator; see OPERATOR_LINK_CONTRACT.md.
    chiefAnteId: chiefAnteId(),
    sessions: [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt),
  };
}
/**
 * What the phone's desktop-side gate reads about a session's turn, from the
 * turn's grant and never from the transcript: whether it is running, whose it
 * is, and the mode it actually runs in; and `phoneCap`, the most a phone may
 * run this session in (supervised for an Ante or chief chat and outside the
 * listed projects, else auto). A queued phone bubble is not the running turn's
 * input. Rust refuses a send into a running turn above `phoneCap`, an answer
 * to a turn above it or one the phone does not own, and a configure that
 * raises the mode above it; a missing `phoneCap` fails closed.
 */
/** The catalog item's `stage`, when the session has a turn. The catalog is
 *  polled and compared for change, so nothing in a stage ticks. */
export function mobileStageField(session: Session, route?: ApprovalRoute) {
  const stage = turnStage(session);
  if (!stage) return {};
  // Waiting for an approval says who decides it, so the phone can say "on the desktop" and why.
  return { stage: stage.name === "waiting_approval" && route && !session.pendingQuestion ? { ...stage, approval: route } : stage };
}
export function mobileTurn(grants: TurnGrants, session: Session, cap: RuntimeMode) {
  const turn = grants.turnOf(session);
  // For Rust alone, which compares it with the phone that asks and passes it to none.
  const device = turn.busy && turn.origin === "phone" ? deviceOfTurn(session) : undefined;
  return { turnOrigin: turn.origin, turnMode: turn.mode, busy: turn.busy, phoneCap: cap, ...(device ? { turnDevice: device } : {}) };
}

/**
 * The Ante each session belongs to, by session id: an Ante's own conversation
 * (archived ones too), every session its conversation launched (read from the
 * launch cards of the turns that are loaded), the habit runs in flight and
 * what they launched. `recordedOwners` has the launches these no longer show.
 */
export function sessionOwners(
  antes: readonly { id: string; sessionId?: string }[],
  sessions: ReadonlyMap<string, Session | null | undefined>,
  live: readonly Session[],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const ante of antes) {
    if (ante.sessionId) owners.set(ante.sessionId, ante.id);
    const session = sessions.get(ante.id);
    if (session) for (const launch of anteSpawnedSessions(session.blocks)) owners.set(launch.sessionId, ante.id);
  }
  for (const session of live) {
    const ante = isHabitRun(session.id) ? habitRunAnte(session.id) : undefined;
    if (!ante) continue;
    owners.set(session.id, ante);
    for (const launch of habitRunLaunches(session.id)) owners.set(launch.sessionId, ante);
  }
  return owners;
}
/** Sessions that have delegated work to an orchestration worker that is still open. */
export function delegatingLeads(live: readonly { orchestrationLeadId?: string }[]): Set<string> {
  return new Set(live.flatMap((session) => (session.orchestrationLeadId ? [session.orchestrationLeadId] : [])));
}
function accountField(session: Session) {
  const id = mobileSessionAccountId(session);
  return id ? { providerAccountId: id } : {};
}
/** The worktree a session works in, so the phone shows its changes and files
 *  rather than the checkout's; none once the worktree is gone. */
function mobileSessionWorktree(session: {
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
}) {
  return session.worktreeCwd && !session.worktreeRemoved
    ? { worktreePath: session.worktreeCwd }
    : {};
}
function mobileSummary(session: SessionSummary, cap: RuntimeMode, remote: boolean, anteId?: string) {
  return {
    id: session.id,
    projectId: mobileProjectId(session.cwd),
    title: sessionDisplayTitle(session.title, session.harness),
    harness: session.harness,
    model: session.model,
    modelName: resolveModel(session.harness, session.model).name,
    branch: session.branch ?? "",
    ...mobileSessionWorktree(session),
    runtimeMode: session.runtimeMode,
    // Not running: no turn, so nothing of the desktop's to join.
    turnOrigin: "desktop" as TurnOrigin,
    turnMode: session.runtimeMode,
    phoneCap: cap,
    // A session that is not open still belongs to its remote project and its Ante: Rust refuses on these.
    ...(remote ? { remote: true } : {}),
    ...(anteId ? { anteId } : {}),
    updatedAt: session.updatedAt,
    busy: false,
    live: false,
  };
}
export function mobileMessages(session: Session) {
  return session.blocks
    .filter(
      (block) =>
        (block.role === "user" || block.role === "assistant") &&
        !block.internal &&
        !block.draft,
    )
    .slice(-200)
    .map((block) => ({ id: block.id, role: block.role, text: block.text }));
}
/**
 * A session an Ante started, as its card shows it. One the desktop no longer
 * has open cannot be running, so it reads as done, as on the desktop.
 */
function mobileLaunch(launch: AnteSpawnedSession, live: readonly Session[]) {
  const session = live.find((entry) => entry.id === launch.sessionId);
  return {
    id: launch.sessionId,
    projectId: mobileProjectId(launch.cwd),
    project: projectName(launch.cwd),
    title: sessionDisplayTitle(session?.title ?? launch.title, launch.harness),
    harness: launch.harness,
    state: session ? launchedSessionState(session) : ("done" as const),
  };
}
/**
 * A conversation as the phone shows it. A session the desktop does not have
 * open is read from disk once into `saved` and reused from there: it cannot
 * change until it opens, and then the live copy wins.
 */
export async function mobileConversation(
  id: string,
  live: readonly Session[],
  saved?: Map<string, Session>,
  range?: (turnIds: string[]) => [number, number],
) {
  const ante = id.startsWith(PHONE_ANTE_PREFIX)
    ? findActiveAnte(id.slice(PHONE_ANTE_PREFIX.length))
    : undefined;
  if (id.startsWith(PHONE_ANTE_PREFIX) && !ante)
    throw new Error("Ante agent is no longer available");
  const sessionId = ante ? ante.sessionId : id;
  const session = sessionId
    ? (live.find((session) => session.id === sessionId) ??
      (await readSaved(sessionId, saved)))
    : undefined;
  const stage = session ? turnStage(session) : null;
  return {
    id,
    messages: session ? mobileMessages(session) : [],
    turns: session
      ? mobileTranscript(session, {
          busy: !!session.busy,
          stage,
          ante: ante ? { name: anteLook(ante).name } : undefined,
          pendingQuestion: !!session.pendingQuestion,
          backgroundTasks: session.backgroundTasks,
          ...(ante
            ? { launch: (launch: AnteSpawnedSession) => mobileLaunch(launch, live) }
            : {}),
          range,
        })
      : [],
    busy: !!session?.busy,
    // Optional: a phone that predates it ignores it.
    ...(stage ? { stage } : {}),
    usageLimit: session ? mobileUsageLimit(session) : null,
    // What the agent asks, for the phone to answer as the desktop's card does.
    question: session?.pendingQuestion
      ? publishedQuestion(session.pendingQuestion)
      : null,
  };
}

/**
 * What the phone's model sheet offers: each provider the desktop's model
 * picker shows, its models with their settings (effort, fast mode and the
 * rest come as each model's own settings), the permission modes, and what a
 * conversation, or a new session in a project, would run with now.
 */
export async function mobileModels(
  params: { projectId?: string; conversationId?: string },
  live: readonly Session[],
  saved?: Map<string, Session>,
  runtimeMode?: RuntimeMode,
) {
  const harnesses = HARNESSES.filter(
    (id) => isHarnessAvailable(id) && isPickerProviderVisible(id),
  );
  let current: Session | undefined;
  if (params.conversationId) {
    const ante = params.conversationId.startsWith(PHONE_ANTE_PREFIX)
      ? findActiveAnte(params.conversationId.slice(PHONE_ANTE_PREFIX.length))
      : undefined;
    const sessionId = ante ? ante.sessionId : params.conversationId;
    current = sessionId
      ? (live.find((session) => session.id === sessionId) ??
        (await readSaved(sessionId, saved)) ??
        undefined)
      : undefined;
  }
  if (!current) {
    const path = mobileProjectPaths().find(
      (path) => mobileProjectId(path) === params.projectId,
    );
    if (!path) throw new Error("Project is no longer available");
    current = mobileNewSession(path, runtimeMode);
  }
  const model = resolveModel(current.harness, current.model);
  return {
    harnesses: harnesses.map((id) => ({ id, label: HARNESS_TITLE[id] })),
    models: harnesses.flatMap((harness) =>
      modelsFor(harness).map((entry) => ({
        id: entry.id,
        harness: entry.harness,
        name: entry.name,
        provider: entry.provider?.name,
        settings: entry.settings ?? [],
        ...(entry.summary ? { summary: entry.summary } : {}),
      })),
    ),
    runtimeModes: PHONE_RUNTIME_MODES.map((id) => ({
      id,
      label: RUNTIME_MODE_LABEL[id],
      hint: RUNTIME_MODE_HINT[id],
    })),
    ...mobileProviderAccounts(current.cwd),
    current: {
      harness: current.harness,
      model: model.id,
      modelSettings: mergeModelSettings(model, current.modelSettings),
      runtimeMode: current.runtimeMode,
      providerAccountId: mobileSessionAccountId(current),
    },
  };
}

/** A model sheet choice from the phone, keeping only what is well formed. */
export function mobileChoice(params: Record<string, unknown>): {
  harness?: HarnessId;
  model?: string;
  modelSettings?: Record<string, string>;
  runtimeMode?: RuntimeMode;
} {
  const harness = HARNESSES.find((id) => id === params.harness && !isRetiredHarness(id));
  const model =
    typeof params.model === "string" && params.model.length <= 256
      ? params.model
      : undefined;
  const raw = params.modelSettings;
  const modelSettings =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? Object.fromEntries(
          Object.entries(raw).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string" && entry[1].length <= 64,
          ),
        )
      : undefined;
  const runtimeMode = PHONE_RUNTIME_MODES.find((mode) => mode === params.runtimeMode);
  return {
    ...(harness && model ? { harness, model } : {}),
    ...(modelSettings ? { modelSettings } : {}),
    ...(runtimeMode ? { runtimeMode } : {}),
  };
}

/** The most a typed answer may have. The phone's card has the same limit. */
const MAX_ANSWER = 10_000;
const NOT_USED = "This answer could not be used, and nothing was answered. Look at the question again.";

/**
 * The phone's answers to a question, rebuilt as the desktop's card builds them. All of it or nothing: when one answer
 * cannot be taken the reply is refused, since the agent would go on with the rest as if that were everything. A question
 * may be left out, but only an explicit skip skips them all.
 */
export function mobileQuestionReply(
  value: unknown,
  prompt: UserQuestionPrompt,
): UserQuestionReply {
  const record = (field: unknown) =>
    field && typeof field === "object" && !Array.isArray(field)
      ? (field as Record<string, unknown>)
      : undefined;
  const reply = record(value);
  if (reply?.kind === "skipped") return { kind: "skipped" };
  if (reply?.kind !== "answered") throw new Error("Choose an answer or skip the question");
  const answers = record(reply.answers ?? {});
  const custom = record(reply.custom ?? {});
  const asked = new Set(prompt.questions.map((question) => question.id));
  if (!answers || !custom || [...Object.keys(answers), ...Object.keys(custom)].some((id) => !asked.has(id)))
    throw new Error(NOT_USED);
  for (const question of prompt.questions) {
    const selected = answers[question.id] ?? [];
    const text = custom[question.id] ?? "";
    const takesText = question.allowCustom || question.options.some(isOtherOption);
    if (
      !Array.isArray(selected) ||
      typeof text !== "string" ||
      (text.trim() && !takesText) ||
      !selected.every(
        (id) =>
          (id === CUSTOM_OPTION_ID && question.allowCustom) ||
          question.options.some((option) => option.id === id),
      )
    )
      throw new Error(NOT_USED);
    if (customTextCounts(question, selected) && text.trim().length > MAX_ANSWER)
      throw new Error("An answer can have up to 10,000 characters. Nothing was answered: shorten it, then send.");
    if (selected.length && !questionIsComplete(question, answers as Record<string, string[]>, custom as Record<string, string>))
      throw new Error(NOT_USED);
  }
  const rebuilt = buildQuestionReply(prompt.questions, answers as Record<string, string[]>, custom as Record<string, string>);
  if (rebuilt.kind !== "answered") throw new Error("Choose an answer or skip the question");
  return rebuilt;
}

/** The question as every phone path gets it: a read, the live updates and what an answer is compared with. */
function publishedQuestion(prompt: UserQuestionPrompt): UserQuestionPrompt {
  return {
    requestId: prompt.requestId,
    title: prompt.title,
    questions: prompt.questions,
    autoResolveAt: prompt.autoResolveAt,
  };
}

/** What a question asks and offers, as one string. The phone makes the same one (its `questionShape.ts`): change both. */
export function questionShape(prompt: Pick<UserQuestionPrompt, "title" | "questions">): string {
  return JSON.stringify([
    prompt.title ?? null,
    prompt.questions.map((question) => [
      question.id,
      question.header ?? null,
      question.prompt,
      question.multiSelect,
      question.allowCustom,
      question.options.map((option) => [option.id, option.label, option.description ?? null]),
    ]),
  ]);
}

/**
 * Whether the phone answers the question that waits now. `asked` is what it showed; request IDs start again with the
 * agent. Missing: an older phone, which does not say.
 */
export function questionIsAsShown(asked: unknown, prompt: UserQuestionPrompt): boolean {
  if (asked === undefined) return true;
  // As it is after the way to the phone.
  return asked === questionShape(JSON.parse(JSON.stringify(publishedQuestion(prompt))) as UserQuestionPrompt);
}

/** A new session from the phone, set to the model sheet's choice if it made one. */
export function applyMobileChoice(
  session: Session,
  params: Record<string, unknown>,
): Session {
  const choice = mobileChoice(params);
  const model = choice.harness
    ? resolveModel(choice.harness, choice.model)
    : resolveModel(session.harness, session.model);
  return {
    ...session,
    harness: model.harness,
    model: model.id,
    providerAccountId: mobileAccountChoice(model.harness, session.cwd, params),
    modelSettings: mergeModelSettings(
      model,
      choice.modelSettings ?? session.modelSettings,
    ),
    runtimeMode: choice.runtimeMode ?? session.runtimeMode,
  };
}

/** The other working copies a phone can start a session in, as the desktop
 *  composer's workspace picker lists them. */
export async function mobileProjectWorktrees(projectId: string) {
  const cwd = mobileProjectPaths().find((path) => mobileProjectId(path) === projectId);
  if (!cwd) throw new Error("Project is no longer available");
  if (isRemoteProjectPath(cwd)) throw new Error("Remote projects require the desktop");
  const { worktrees } = await listWorktrees(cwd);
  return {
    worktrees: worktrees
      .filter((tree) => !tree.isMain && !tree.missing)
      .map((tree) => ({ path: tree.path, name: tree.branch ?? projectName(tree.path) })),
  };
}

/**
 * Where a phone's new session works: a new worktree off HEAD, made on the
 * first send as automations do, or one of the project's existing worktrees,
 * checked against its list rather than trusted. Else the project's checkout.
 */
export async function mobileWorkspaceChoice(
  cwd: string,
  params: Record<string, unknown>,
): Promise<Partial<Session>> {
  // A new worktree is created on disk: the desktop's alone, as `worktrees.create` is (Rust refuses it first).
  if (params.workspaceMode === "worktree")
    throw new Error("Starting in a new worktree can only be done on the desktop");
  if (typeof params.worktreePath !== "string") return {};
  const tree = await mobileWorktree(cwd, params.worktreePath);
  return { worktreeCwd: tree.path, branch: tree.branch ?? undefined };
}

/** One of the project's other worktrees, by a path the phone named. */
async function mobileWorktree(cwd: string, path: string) {
  const wanted = pathKey(path);
  const tree = (await listWorktrees(cwd)).worktrees.find(
    (tree) => !tree.isMain && !tree.missing && pathKey(tree.path) === wanted,
  );
  if (!tree) throw new Error("That worktree is no longer available");
  // Git only repeats what is written down. A turn can have put a link or another folder there since.
  return { ...tree, path: await invoke<string>("mobile_worktree", { project: cwd, worktree: tree.path }) };
}

export function mobileProjectPaths() {
  return [
    ...loadRecents().map((project) => project.path),
    ...loadPinnedProjects(),
    ...listAntes().flatMap((ante) => ante.projects),
  ];
}

async function readSaved(sessionId: string, saved?: Map<string, Session>) {
  const cached = saved?.get(sessionId);
  if (cached) return cached;
  const started = performance.now();
  const session = await getSession(sessionId);
  console.info(
    `[mobile] read ${sessionId} from disk: ${Math.round(performance.now() - started)}ms, ` +
      `${session?.blocks.length ?? 0} blocks`,
  );
  if (session) saved?.set(sessionId, session);
  return session;
}

/** The project's checkout, or one of its worktrees when the phone names it. */
async function mobileRoot(projectId: string, worktreePath?: string) {
  return (await mobileRoots(projectId, worktreePath)).root;
}

/** With the two that a read takes, so that it checks the worktree itself. */
async function mobileRoots(projectId: string, worktreePath?: string) {
  const cwd = mobileProjectPaths().find((path) => mobileProjectId(path) === projectId);
  if (!cwd) throw new Error("Project is no longer available");
  if (isRemoteProjectPath(cwd)) throw new Error("Remote projects require the desktop");
  const root = worktreePath ? (await mobileWorktree(cwd, worktreePath)).path : cwd;
  if (isRemoteProjectPath(root)) throw new Error("Remote projects require the desktop");
  return { root, place: { root: cwd, worktree: worktreePath ? root : undefined } };
}

/** One folder of a working copy, by its path relative to the root. */
export async function mobileProjectFiles(
  projectId: string,
  relative: string,
  worktreePath?: string,
) {
  const { place } = await mobileRoots(projectId, worktreePath);
  const entries = await invoke<FsEntry[]>("mobile_list_dir", { ...place, relative });
  return {
    entries: entries.map((entry) => ({
      name: entry.name,
      isDir: entry.isDir,
      ignored: entry.ignored,
    })),
  };
}

/** Files whose paths match a phone's search, best first, from the same index
 *  and ranking as the desktop's quick open. */
export async function mobileProjectSearch(
  projectId: string,
  query: string,
  worktreePath?: string,
) {
  const root = await mobileRoot(projectId, worktreePath);
  if (!query.trim()) return { results: [] };
  // Files only: a folder has nothing for the phone to open.
  const files = (await loadProjectFiles(root)).filter((file) => !file.isDir);
  return {
    results: rankProjectFiles(files, query, [], 50).map((file) => ({
      path: file.relative,
      name: file.name,
    })),
  };
}

/** Enough of a file to read on a phone, at most this many characters: tens of
 *  thousands of lines, well inside a reply's 8MB. Its colours, being larger,
 *  come separately a chunk at a time. */
const MOBILE_FILE_CHARS = 1024 * 1024;

/** One text file of a working copy, by its path relative to the root or as a
 *  transcript names it, with the path it was found at and its syntax colours
 *  when the desktop can highlight it. A large file comes
 *  plain with a background highlight's ID, for the phone to collect its
 *  colours from `mobileFileHighlight` as they are ready. */
export async function mobileProjectFile(
  projectId: string,
  relative: string,
  worktreePath?: string,
) {
  const { root, place } = await mobileRoots(projectId, worktreePath);
  let path = relative;
  let full: string;
  try {
    full = await invoke<string>("mobile_read_text_file", { ...place, relative });
  } catch (error) {
    // A file named in a transcript may be shortened (`Composer.tsx`) or carry
    // a line (`app.ts:12`); find it as the desktop's transcript links do.
    const resolved = await resolveOpenablePath(root, relative).catch(() => undefined);
    if (!resolved || resolved === relative) throw error;
    full = await invoke<string>("mobile_read_text_file", { ...place, relative: resolved });
    path = displayPath(resolved, root);
  }
  const text = full.slice(0, MOBILE_FILE_CHARS);
  const highlighted = await highlightForMobile(path, text);
  const highlightJob = highlighted ? undefined : highlightInBackground(path, text);
  return {
    path,
    text,
    truncated: full.length > MOBILE_FILE_CHARS,
    ...(highlighted ? { highlighted } : {}),
    ...(highlightJob ? { highlightJob } : {}),
  };
}

/** The colours a background highlight has finished, from line `from` on. */
export function mobileFileHighlight(job: string, from: number) {
  return highlightProgress(job, Math.max(0, from));
}

/** The uncommitted changes in the project's checkout, or in one of its
 *  worktrees when the phone names it. */
export async function mobileProjectChanges(projectId: string, worktreePath?: string) {
  const path = await mobileRoot(projectId, worktreePath);
  const index = await gitDiffFiles(path);
  let budget = 1_000_000;
  const files = [];
  for (const file of index.files) {
    let lines: (ReturnType<typeof buildUnifiedFile>["lines"][number] & {
      runs?: [string, number][];
    })[] = [];
    let palette: string[] | undefined;
    if (budget > 0 && files.length < 30) {
      const diff = await gitFileDiff(
        path,
        file.relative,
        file.unstaged ? "unstaged" : "staged",
      ).catch(() => null);
      if (
        diff &&
        !diff.binary &&
        !diff.tooLarge &&
        diff.original.length + diff.current.length <= budget
      ) {
        budget -= diff.original.length + diff.current.length;
        lines = buildUnifiedFile(diff.original, diff.current).lines;
        // Its syntax colours too; the diff is still worth sending without them.
        const highlighted = await highlightDiffForMobile(
          file.relative,
          diff.original,
          diff.current,
          lines,
        );
        if (highlighted) ({ lines, palette } = highlighted);
      }
    }
    files.push({
      relative: file.relative,
      status: ["added", "deleted", "untracked"].includes(file.status)
        ? file.status
        : "modified",
      additions: file.additions,
      deletions: file.deletions,
      staged: file.staged,
      unstaged: file.unstaged,
      lines,
      ...(palette ? { palette } : {}),
    });
  }
  // Echoes the worktree, so the phone can tell these changes are the ones it asked for.
  return { branch: index.branch ?? "", files, ...(worktreePath ? { worktreePath } : {}) };
}

/** What the phone's commit sheet needs to offer what the desktop's Changes
 *  panel would: whether there is a remote, how the branch stands against it
 *  and the default branch, and its open pull request. */
export async function mobileProjectGit(projectId: string, worktreePath?: string) {
  const cwd = await mobileRoot(projectId, worktreePath);
  const [index, pr] = await Promise.all([
    gitDiffIndex(cwd),
    gitPrStatus(cwd).catch(() => null),
  ]);
  return {
    branch: index.branch ?? "",
    files: index.files.length,
    remote: Boolean(index.remote),
    upstream: Boolean(index.upstream),
    defaultBranch: index.defaultBranch ?? "",
    ahead: index.ahead,
    behind: index.behind,
    aheadOfDefault: index.aheadOfDefault,
    // The phone hides the button.
    canGenerate: false,
    pr: pr?.state === "open" ? { number: pr.number, url: pr.url } : null,
  };
}

const PHONE_COMMIT_MESSAGE = "Type the commit message here, or generate one on the desktop";
const DESKTOP_GIT = "Pushing, pull requests and syncing can only be done on the desktop";

/**
 * A Changes page action from the phone, as the desktop's Changes panel runs
 * it: staging, and committing what is staged. Push, pull request and sync are
 * the desktop's alone: Rust refuses them first and this refuses them again.
 */
export async function mobileProjectGitAction(
  projectId: string,
  worktreePath: string | undefined,
  params: Record<string, unknown>,
): Promise<{ message?: string; url?: string }> {
  const cwd = await mobileRoot(projectId, worktreePath);
  const paths = Array.isArray(params.paths)
    ? params.paths.filter((path): path is string => typeof path === "string")
    : [];
  // `false` below: whoever pressed is at the phone, so a question about the project's Git settings waits on the Mac.
  try {
    switch (params.action) {
      case "stage":
      case "unstage": {
        const run = params.action === "stage" ? gitStageFile : gitUnstageFile;
        // A single git call that fails changed nothing, so its own error stays a coded `failed`
        // (RC4-F1). Once the first path is staged, a later failure follows part of the change (M2):
        // only the steps after it are wrapped.
        const [first, ...rest] = paths;
        if (first !== undefined) await run(cwd, first, false);
        if (rest.length > 0)
          await afterSubmit(async () => {
            for (const path of rest) await run(cwd, path, false);
          });
        return {};
      }
      case "stageAll":
        await gitStageAll(cwd, false);
        return {};
      case "unstageAll":
        await gitUnstageAll(cwd, false);
        return {};
      case "generate":
        // Rust refuses it first. The text of a phone, or of what its turns wrote, goes to no helper outside the sandbox.
        throw new Error(PHONE_COMMIT_MESSAGE);
      case "commit": {
        // Push and pull requests leave the machine: desktop-only (Rust refuses them first; this is the backstop).
        if (params.push !== undefined && params.push !== false) throw new Error(DESKTOP_GIT);
        if (params.createPr !== undefined && params.createPr !== false) throw new Error(DESKTOP_GIT);
        const message = typeof params.message === "string" ? params.message : "";
        // One git call: its failure (nothing to commit, a hook, a lock) did not commit, so it stays coded (RC4-F1).
        await gitCommit(cwd, message, false, undefined, undefined, false);
        return {};
      }
      case "sync":
      case "pr":
        throw new Error(DESKTOP_GIT);
      default:
        throw new Error("Unsupported git action");
    }
  } finally {
    notifyGitChanged();
  }
}

/**
 * Whether a phone may send to, or resume, this session. Full access is the
 * desktop's alone (MOBILE_PLAN 2.4); checked on the session as it is at the
 * moment of sending, since the published catalog can lag by a few seconds.
 */
export function phoneMaySteer(session: { runtimeMode?: string } | undefined): boolean {
  return session?.runtimeMode?.trim().toLowerCase() !== PHONE_BLOCKED_MODE;
}
