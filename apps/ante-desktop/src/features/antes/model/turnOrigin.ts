import type { Block, HarnessId, InputOrigin, QueuedMessage, RuntimeMode } from "../../sessions/model/session";

/** Where a turn came from. "phone" is set by the mobile router on the user block. */
export type TurnOrigin = "phone" | "desktop" | "habit";

/**
 * The modes a phone-origin turn may run in: up to `auto` (owner decision, round 4).
 * Full-access, and anything unknown, is above the cap.
 */
export const PHONE_TURN_MODES: readonly RuntimeMode[] = ["supervised", "auto-accept-edits", "auto"];

/** Whether a mode is above what a phone-origin turn may run in (full-access, and anything unknown). */
export function exceedsPhoneMode(mode: unknown): boolean {
  return !PHONE_TURN_MODES.includes(mode as RuntimeMode);
}

const MODE_RANK: Record<string, number> = { supervised: 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };
/** Whether `mode` is above `cap`. An unknown mode, or an unknown cap, counts as above (fails closed). */
export function modeAbove(mode: unknown, cap: unknown): boolean {
  const rank = typeof mode === "string" ? MODE_RANK[mode] : undefined;
  const limit = typeof cap === "string" ? MODE_RANK[cap] : undefined;
  // The cap itself never exceeds what a phone turn may run in.
  if (rank === undefined || limit === undefined || exceedsPhoneMode(cap)) return true;
  return rank > limit;
}

/** What a phone says it showed. Only a missing field is no answer: a value this version does not know is supervised. */
export function asShownMode(value: unknown): RuntimeMode | undefined {
  if (value === undefined) return undefined;
  return exceedsPhoneMode(value) ? "supervised" : (value as RuntimeMode);
}

/** The lower of the two. It never raises a mode. */
export function withinShown(mode: RuntimeMode, shown: RuntimeMode | undefined): RuntimeMode {
  return shown !== undefined && modeAbove(mode, shown) ? shown : mode;
}

/** Where a phone action is judged: the workspace's project folders and whether this is an Ante conversation. */
export type PhoneTurnContext = {
  /** The workspace project list (recents, pinned, Ante projects). */
  projectPaths: readonly string[];
  /** An Ante or chief conversation: cwd is the home folder, never a project. */
  isAnte?: boolean;
  /**
   * The mode the phone showed when the person pressed Send (`shownMode`). A turn never runs above what they saw,
   * whatever has changed since. Missing: an older phone, which does not say.
   */
  shownMode?: RuntimeMode;
  /** The user's home folder: required, since a project equal to or above it never counts. Unknown fails closed. */
  home: string | undefined;
  /**
   * The real path of a path (symlinks resolved, from the desktop's Rust side).
   * Both sides of every comparison go through it; a path it cannot resolve
   * counts as outside every project.
   */
  canonical?: (path: string) => string | undefined;
};

const norm = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");
const hasDotDot = (path: string) => path.split("/").includes("..");

/**
 * Whether `cwd` is a project folder from the list, or inside one. Never true
 * when:
 *  - the home folder is unknown;
 *  - the project is `/`, the home folder, or an ancestor of it;
 *  - either path has a `..` segment;
 *  - either path cannot be resolved to a real path (symlinks resolved on both sides).
 */
export function cwdInsideProject(cwd: string | undefined, ctx: PhoneTurnContext): boolean {
  const resolve = (raw: string): string | undefined => {
    const path = norm(raw);
    if (!path || path === "~" || path.startsWith("~/") || hasDotDot(path)) return undefined;
    const real = ctx.canonical ? ctx.canonical(raw) : path;
    if (real === undefined) return undefined;
    const out = norm(real);
    return out && !hasDotDot(out) ? out : undefined;
  };
  const here = resolve(cwd ?? "");
  const home = ctx.home ? resolve(ctx.home) : undefined;
  if (!here || !home || here === home) return false;
  return ctx.projectPaths.some((raw) => {
    const project = resolve(raw);
    // `/`, home, or an ancestor of home is never a project.
    if (!project || project === home || home.startsWith(`${project}/`)) return false;
    return here === project || here.startsWith(`${project}/`);
  });
}

/** What the cap reads about a session. */
export type PhoneModeSession = {
  runtimeMode: RuntimeMode;
  cwd?: string;
  /** The worktree the turn runs in, when it has one: that folder is judged, not the project's. */
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
  /** A worktree that is made on the first send: where the turn will run is not known yet. */
  workspaceMode?: string;
  harness?: HarnessId;
};

/** Creating a working copy happens on the desktop before the harness sandbox starts. */
export function draftWorktreeAction(
  session: Pick<PhoneModeSession, "worktreeCwd" | "workspaceMode">,
  origin: InputOrigin,
): "none" | "create" | "refuse" {
  if (session.worktreeCwd || session.workspaceMode !== "worktree") return "none";
  return origin === "desktop" ? "create" : "refuse";
}

/**
 * The folder the turn runs in: the session's worktree when it has one, else its cwd. A worktree
 * still to be created has no folder to judge, so it counts as outside every project.
 */
function turnCwd(session: PhoneModeSession): string | undefined {
  if (session.worktreeCwd && !session.worktreeRemoved) return session.worktreeCwd;
  if (session.workspaceMode === "worktree") return undefined;
  return session.cwd;
}

/**
 * The most a phone may run a session in, wherever its mode is set: `auto` when the folder the
 * turn runs in is inside a listed project, else supervised (Ante and chief chats too). It is
 * published as `phoneCap`; steering into a running turn, answering its question and raising the
 * session's standing mode are all judged against it, here and in Rust.
 */
export function phoneCap(session: Omit<PhoneModeSession, "runtimeMode">, ctx: PhoneTurnContext): RuntimeMode {
  return phoneTurnMode({ ...session, runtimeMode: "auto" }, ctx);
}

/**
 * The most a phone-origin turn may run in for this session. Supervised when the
 * cwd is not inside a project folder from the workspace list (real paths, never
 * home, `/` or an ancestor), for Ante and chief conversations (cwd = home), and
 * for an unknown mode. Otherwise the session's mode, with full-access clamped
 * down to `auto`.
 */
export function phoneTurnMode(
  session: PhoneModeSession,
  ctx: PhoneTurnContext,
): RuntimeMode {
  const mode = withinShown(session.runtimeMode, ctx.shownMode);
  if (mode === "supervised") return "supervised";
  if (ctx.isAnte || !cwdInsideProject(turnCwd(session), ctx)) return "supervised";
  if (mode === "full-access") return "auto";
  return exceedsPhoneMode(mode) ? "supervised" : mode;
}

/**
 * The mode a turn runs in. A desktop turn keeps the session's mode; a
 * phone-origin turn runs at phoneTurnMode.
 */
export function turnRuntimeMode(
  session: PhoneModeSession,
  origin: TurnOrigin | undefined,
  ctx: PhoneTurnContext,
): RuntimeMode {
  return origin === "phone" ? phoneTurnMode(session, ctx) : session.runtimeMode;
}

/** What a session's turn is right now: busy or not, whose it is, and the mode it actually runs in. */
export type TurnState = {
  busy: boolean;
  origin: TurnOrigin;
  mode: RuntimeMode;
  /** The running turn's harness process is under the phone sandbox. Unknown counts as not. */
  sandboxed?: boolean;
};

/**
 * Whether a phone message may be steered into the turn running now. An idle
 * session starts its own clamped phone turn. A running turn is judged by its
 * grant (its mode as it actually runs, never the session's current setting,
 * which a configure may have changed since) against `cap`, the session's
 * `phoneCap`: the mode a phone turn of its own would run in there. A desktop
 * `auto` turn in the chief's chat, or outside the listed projects, is above a
 * supervised cap, so the phone's message waits for a turn of its own. A missing
 * cap fails closed.
 */
export function phoneMaySteerInto(
  turn: TurnState,
  cap?: RuntimeMode,
  /** "Sandbox phone turns" is on: a phone message may only ride a turn that is itself sandboxed. */
  sandboxRequired = false,
): boolean {
  if (!turn.busy) return true;
  if (sandboxRequired && turn.sandboxed !== true) return false;
  return !modeAbove(turn.mode, cap);
}

/**
 * Whether a phone may answer, or keep open, the question a running turn waits
 * on: only a turn the phone's authority covers: its mode at most `cap` (the
 * session's `phoneCap`) and its origin phone, as granted (a desktop turn's
 * question is the desktop's to answer). Never a full-access session's, and a
 * missing cap fails closed.
 */
export function phoneMayAnswerQuestion(turn: TurnState, cap?: RuntimeMode): boolean {
  return turn.origin === "phone" && !modeAbove(turn.mode, cap);
}

/**
 * Whether a configure may set the standing mode: lowering, or keeping, is fine; raising it
 * above `cap` (or to anything above auto) is the desktop's.
 */
export function phoneMayConfigureMode(requested: RuntimeMode, current: RuntimeMode, cap?: RuntimeMode): boolean {
  // Never full-access, whatever the session has now.
  if (exceedsPhoneMode(requested)) return false;
  // Keeping or lowering the mode is fine; a raise must stay within the cap (a missing cap fails closed).
  return !modeAbove(requested, current) || !modeAbove(requested, cap);
}

/**
 * The origin one rule gives both the mode clamp and the action clamp (N2),
 * failing closed: a submission is the owner's ("desktop") only when a desktop
 * UI action tagged it so. A phone tag is phone; anything else (untagged, an
 * internal report, an unknown path) is treated as phone.
 */
export function effectiveTurnOrigin(
  tagged: InputOrigin | undefined,
  _blocksAfterAppend?: readonly Pick<Block, "role" | "origin" | "internal">[] | undefined,
): InputOrigin {
  return tagged === "desktop" ? "desktop" : "phone";
}

type BlockRef = Pick<Block, "role" | "origin" | "internal" | "shownMode" | "draft"> & { id?: string };
/** A queued bubble: a message that waits for its turn and is not part of the running one. */
type QueuedRef = { id: string; blockId?: string };

/** A habit run's own turn is the habit's. A turn that phone input started or joined is the phone's there too. */
const inHabitRun = (origin: TurnOrigin, isHabitRun: boolean): TurnOrigin =>
  isHabitRun && origin !== "phone" ? "habit" : origin;

/**
 * The origin of the session's latest user input, read from the transcript:
 * "habit" for a hidden habit run's own prompt; "desktop" only when the latest user block
 * carries an explicit desktop tag; anything else (a phone tag, no tag, an
 * internal block, no user block at all) is "phone". Only a desktop UI action
 * can say "desktop", and a missing tag never widens a turn. Bubbles still in
 * the queue are skipped: a queued phone message is not the running turn's
 * input. This is display and the fallback for a session with no grant; a
 * running turn's authority is its TurnGrants entry, and an authority decision
 * never calls this (submitPaths.lint.test.ts).
 */
export function turnOriginOf(
  blocks: readonly BlockRef[] | undefined,
  isHabitRun = false,
  queued?: readonly QueuedRef[],
): TurnOrigin {
  return inHabitRun(effectiveTurnOrigin(latestDeliveredUser(blocks, queued)?.origin), isHabitRun);
}

/** Pending bubbles and saved drafts are visible but do not identify the active turn or its device. */
export function latestDeliveredUser<T extends BlockRef>(
  blocks: readonly T[] | undefined,
  queued?: readonly QueuedRef[],
): T | undefined {
  const waiting = new Set((queued ?? []).flatMap((message) => [message.id, message.blockId].filter(Boolean) as string[]));
  for (let i = (blocks?.length ?? 0) - 1; i >= 0; i--) {
    const block = blocks![i];
    if (block.role !== "user" || block.draft || (block.id && waiting.has(block.id))) continue;
    return block;
  }
  return undefined;
}

/**
 * The mode the phone showed for the input the session's latest turn was made of. What goes on from it (a resume, a
 * retry, the work it hands to others) stays within it as well.
 */
export function shownModeOf(session: {
  blocks?: readonly BlockRef[];
  queuedMessages?: readonly QueuedRef[];
}): RuntimeMode | undefined {
  const latest = latestDeliveredUser(session.blocks, session.queuedMessages);
  return latest?.origin === "phone" ? asShownMode(latest.shownMode) : undefined;
}

/**
 * The limit a submission carries: its own, the one its queued message kept while it waited, or, when it only goes on
 * with what was there (`followsUp` is not set), the one of the turn before.
 */
export function submitShownMode(
  session: {
    blocks?: readonly BlockRef[];
    queuedMessages?: readonly (QueuedRef & Pick<QueuedMessage, "shownMode" | "continues">)[];
  },
  options?: { shownMode?: RuntimeMode; queuedMessageId?: string; followsUp?: boolean },
): RuntimeMode | undefined {
  if (options?.shownMode !== undefined) return asShownMode(options.shownMode);
  if (options?.queuedMessageId) {
    const row = session.queuedMessages?.find((message) => message.id === options.queuedMessageId);
    // A Continue saved without one still goes on with the turn before.
    if (row?.shownMode !== undefined || !row?.continues) return asShownMode(row?.shownMode);
    return shownModeOf(session);
  }
  return options?.followsUp ? undefined : shownModeOf(session);
}

/** The lowest of what was shown. Undefined only when nothing was. */
export function lowestShown(...modes: (RuntimeMode | undefined)[]): RuntimeMode | undefined {
  return modes.reduce<RuntimeMode | undefined>((low, mode) => (mode === undefined ? low : withinShown(mode, low)), undefined);
}

/**
 * The limit of "Continue in a new session with the saved conversation". A message of its own has the mode shown for it.
 * Without one the failed turn is sent again, and that also stays within the mode shown for that turn.
 */
export function savedShownMode(
  session: Parameters<typeof shownModeOf>[0],
  shownMode: RuntimeMode | undefined,
  ownMessage: boolean,
): RuntimeMode | undefined {
  const before = shownModeOf(session);
  return ownMessage ? (shownMode ?? before) : lowestShown(shownMode, before);
}

/** What input may do: whose it is, and the mode the phone showed for it. The two always go together. */
export type InputAuthority = { origin: InputOrigin; shownMode?: RuntimeMode };

const authorityOf = (origin: InputOrigin, shownMode: RuntimeMode | undefined): InputAuthority =>
  origin === "phone" && shownMode ? { origin, shownMode } : { origin };

/**
 * The authority one submission has, now. Every message that is kept to be sent later is made with this, so it still has
 * it then, whatever the chat did meanwhile.
 */
export function submissionAuthority(
  session: Parameters<typeof submitShownMode>[0] & Parameters<typeof submissionOrigin>[0],
  options?: { origin?: InputOrigin; shownMode?: RuntimeMode; queuedMessageId?: string; followsUp?: boolean },
): InputAuthority {
  return authorityOf(submissionOrigin(session, options), submitShownMode(session, options));
}

/** The authority of a turn after input joined it: `origin` is the lower of both (`TurnGrants.steer`), and so is the mode. */
export function steeredAuthority(
  session: Parameters<typeof shownModeOf>[0],
  origin: TurnOrigin,
  shownMode?: RuntimeMode,
): InputAuthority {
  return authorityOf(origin === "phone" ? "phone" : "desktop", lowestShown(shownMode, shownModeOf(session)));
}

/**
 * The authority of a worker's turn. A task that a phone turn delegated stays the phone's, at the mode shown for that
 * turn, whatever the lead does now. Any other has that of the lead's turn.
 */
export function workerAuthority(
  tasks: readonly { sessionId: string; phoneOrigin?: boolean; shownMode?: RuntimeMode }[],
  workerId: string,
  lead: Parameters<typeof shownModeOf>[0] | undefined,
  leadOrigin: TurnOrigin,
): InputAuthority {
  const delegated = tasks.filter((task) => task.sessionId === workerId && task.phoneOrigin);
  if (!delegated.length && leadOrigin !== "phone") return { origin: "desktop" };
  const now = lead && shownModeOf(lead);
  return authorityOf(
    "phone",
    lowestShown(...delegated.map((task) => asShownMode(task.shownMode) ?? now), leadOrigin === "phone" ? now : undefined),
  );
}

const ORIGIN_RANK: Record<TurnOrigin, number> = { phone: 0, desktop: 1, habit: 1 };
/** The lower authority of two origins (a steer into a running turn). */
export function lowestOrigin(a: TurnOrigin, b: TurnOrigin): TurnOrigin {
  return ORIGIN_RANK[b] < ORIGIN_RANK[a] ? b : a;
}

type GrantSession = {
  id: string;
  busy?: boolean;
  runtimeMode: RuntimeMode;
  blocks?: readonly BlockRef[];
  queuedMessages?: readonly QueuedRef[];
};

/**
 * The authority each running turn was granted at submit time (G4): its origin
 * and the mode it actually runs in. App calls, the catalog the phone is
 * served, steering and answering all read this, never the latest block. A
 * steer takes the lowest origin of the running turn and the steer (the mode
 * is the harness's, fixed for the turn); the turn's end clears the grant. A
 * session with no grant falls back to its transcript for origin and to its
 * own mode, failing closed.
 */
export class TurnGrants {
  private grants = new Map<string, { origin: TurnOrigin; mode: RuntimeMode; sandboxed: boolean }>();
  /**
   * A new turn starts with the origin its submission carried, the mode it runs in, and whether
   * its harness process runs under the phone sandbox.
   */
  begin(sessionId: string, origin: TurnOrigin, effectiveMode: RuntimeMode, sandboxed = false): void {
    this.grants.set(sessionId, { origin, mode: effectiveMode, sandboxed });
  }
  /** A steer into the running turn: the lowest origin of the two; the mode stays the turn's. Returns the resulting origin. */
  steer(sessionId: string, origin: TurnOrigin): TurnOrigin {
    const running = this.grants.get(sessionId);
    const next = running ? lowestOrigin(running.origin, origin) : origin;
    if (running) running.origin = next;
    return next;
  }
  /** The turn ended. */
  end(sessionId: string): void {
    this.grants.delete(sessionId);
  }
  has(sessionId: string): boolean {
    return this.grants.has(sessionId);
  }
  /** The origin for app-call clamps: the grant, else the transcript. */
  originOf(
    sessionId: string,
    blocks: readonly BlockRef[] | undefined,
    isHabitRun = false,
    queued?: readonly QueuedRef[],
  ): TurnOrigin {
    return inHabitRun(this.grants.get(sessionId)?.origin ?? turnOriginOf(blocks, false, queued), isHabitRun);
  }
  /** The state of the session's turn: busy, its origin, and the mode it actually runs in. */
  turnOf(session: GrantSession, isHabitRun = false): TurnState {
    const grant = this.grants.get(session.id);
    return {
      busy: !!session.busy,
      origin: inHabitRun(grant?.origin ?? turnOriginOf(session.blocks, false, session.queuedMessages), isHabitRun),
      // No grant: the turn's mode is unknown here, so the session's own setting is the best bound.
      mode: grant?.mode ?? session.runtimeMode,
      sandboxed: grant?.sandboxed === true,
    };
  }
}

/**
 * The origin a continuation carries (usage-limit resume, auto-continue at
 * launch, queue resume): phone when the phone triggered it, the session's
 * grant is phone (a desktop steer into a phone turn leaves it phone), or the
 * stopped turn was not explicitly the desktop's. A continuation never widens
 * what the phone started (N3).
 */
export function resumeOrigin(
  session:
    | (Partial<Pick<GrantSession, "id" | "blocks" | "queuedMessages">> & { usageLimit?: { resumeOrigin?: "phone" } })
    | undefined,
  phoneTriggered = false,
  grants?: TurnGrants,
): InputOrigin {
  if (phoneTriggered || session?.usageLimit?.resumeOrigin === "phone") return "phone";
  if (!session) return "phone";
  const origin = grants ? grants.originOf(session.id ?? "", session.blocks, false, session.queuedMessages) : turnOriginOf(session.blocks, false, session.queuedMessages);
  return origin === "desktop" ? "desktop" : "phone";
}

/**
 * The origin a submission carries: the one the router tagged it with, or the
 * one a queued message kept while it waited. A phone message queued on a busy
 * session is still phone-origin when the queue drains, is steered in, or is
 * sent now.
 */
export function submitOrigin(
  session: { queuedMessages?: readonly Pick<QueuedMessage, "id" | "origin">[] },
  options?: { origin?: InputOrigin; queuedMessageId?: string },
): InputOrigin | undefined {
  if (options?.origin) return options.origin;
  if (!options?.queuedMessageId) return undefined;
  return session.queuedMessages?.find((message) => message.id === options.queuedMessageId)?.origin;
}

/**
 * The harnesses that honour the runtime mode, so a phone turn's cap holds. fx, pi
 * and omp ignore it (they behave like full-access); cursor, grok, hermes,
 * antigravity, devin and opencode have no verified contract. The owner accepts
 * ante's auto behaviour. The phone may not start, configure or send to a session
 * on any other harness (phoneMode.contract.test.ts, and the Rust constant).
 */
export const PHONE_SAFE_HARNESSES: readonly HarnessId[] = ["claude", "codex", "ante"];
export function phoneSafeHarness(harness: unknown): boolean {
  return PHONE_SAFE_HARNESSES.includes(harness as HarnessId);
}

/** What a replayed approval says about itself, as far as origin goes. */
export type ApprovedRunOrigin = { origin?: string; desktopOnly?: boolean; decidedBy?: string; contentShown?: boolean; shownMode?: RuntimeMode };

/**
 * The origins of an app `sessions.start` / `sessions.send`:
 *  - `launch`: what the started session's own first turn carries (authority, mode);
 *  - `report`: what its completion report to the chief carries.
 * A call replays with the origin stored with its approval, whoever decided it (G3); a live call
 * with the origin its running turn was granted (G4). The one exception is a desktop-only
 * `sessions.start` the desktop itself approved with its content shown: only the start gets the
 * owner's authority (`launch` = desktop, at the approved mode). Its report stays what the request was,
 * phone, so one approval of one start never becomes a desktop-authority chief turn nobody typed (R4-F2).
 * `shownMode` is what the phone showed for the calling turn. It limits both wherever they are the phone's.
 */
export function launchOrigins(input: {
  action: string;
  approved?: ApprovedRunOrigin;
  grantOrigin: TurnOrigin;
  shownMode?: RuntimeMode;
}): { launch: InputOrigin; report: InputOrigin; shownMode?: RuntimeMode } {
  const { approved } = input;
  const requested: InputOrigin = approved
    ? approved.origin !== "phone" && approved.origin !== undefined
      ? "desktop"
      : "phone"
    : input.grantOrigin === "phone"
      ? "phone"
      : "desktop";
  const desktopApprovedStart =
    input.action === "sessions.start" &&
    approved?.desktopOnly === true &&
    approved.decidedBy === "desktop" &&
    approved.contentShown === true;
  const shownMode = requested === "phone" ? asShownMode((approved ?? input).shownMode) : undefined;
  return { launch: desktopApprovedStart ? "desktop" : requested, report: requested, ...(shownMode ? { shownMode } : {}) };
}

/**
 * The origin one submission carries, failing closed for every session, a habit run's included:
 * "desktop" only when the submission (or the queued message it drains) was tagged so. The owner's
 * own habit run is tagged by its launcher (useAnteHabits `run`); input into a habit run session
 * from anywhere else (untagged, a phone tag) is phone (Opus F4).
 */
export function submissionOrigin(
  session: { queuedMessages?: readonly Pick<QueuedMessage, "id" | "origin">[] },
  options?: { origin?: InputOrigin; queuedMessageId?: string },
): InputOrigin {
  return effectiveTurnOrigin(submitOrigin(session, options));
}
