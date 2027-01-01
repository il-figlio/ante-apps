import { editsInside } from "../../core/editPaths";
import { SessionStartups, type SessionStartup } from "../../core/sessionStartups";
import { generateOpId, parseEnvelope } from "@antigma/ante-sdk";
import { HarnessInterruptedError, TurnNotReadyError } from "../../core/types";
import { appLog } from "../../core/appLog";
import type { UserQuestionReply } from "../../../../features/sessions/model/userQuestion";
import type {
  ApprovalDecision,
  HarnessEvent,
  HarnessSessionInput,
  SendTurnInput,
  SteerTurnInput,
} from "../../core/types";
import {
  attachmentPath,
  isAttachmentFolder,
  promptText,
} from "../../../../features/sessions/model/attachments";
import type { Attachment } from "../../../../features/sessions/model/session";
import {
  killChild,
  resolveAnteBinary,
  sandboxMismatch,
  spawnChild,
  stageHarnessAttachment,
  unwatchChild,
  watchChild,
  writeChild,
} from "../../core/child";
import { listAnteCredentials } from "./anteCli";
import {
  ANTE_INTERRUPT,
  ANTE_SHUTDOWN,
  AnteEventMapper,
  anteCredentialsListed,
  anteOpLine,
  anteAsks,
  antePermissionMode,
  anteUnaskedMessage,
  antePolicy,
  type AnteMapped,
  anteTargetFor,
  anteUserInput,
  decodeAnteModelId,
  ANTE_AUTO_CREDENTIAL,
  buildResumeSession,
  buildStartSession,
  buildUpdateSession,
  sameAnteTarget,
  verifyAnteMode,
  verifyAnteSession,
  type AnteOp,
  type AnteSessionInfo,
  type AnteTarget,
} from "./anteProtocol";

/**
 * Live Ante harness: one `ante serve --stdio` child per desktop session,
 * speaking Ante's native JSONL protocol (see anteProtocol.ts). Used by the
 * desktop and, through HostChildBackend, by the headless host.
 */

type Waiter = {
  kind: "start" | "update";
  resolve: (info: AnteSessionInfo) => void;
  reject: (error: Error) => void;
};

type Turn = {
  /** The turn_id of the TurnStart that followed our UserInput. */
  turnId?: string;
  /** The queue tried to steer after the input write but before TurnStart. */
  waitingForStart?: boolean;
  pendingResponses: number;
  endReceived?: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  /** When Ante last sent a frame for this turn (ms epoch). */
  lastActivity: number;
};

type Live = {
  cwd: string;
  /** The child was started under the phone sandbox; never shared with a desktop turn. */
  sandbox: boolean;
  /** The latest session input, so a restart can re-attach the same session. */
  input: HarnessSessionInput;
  mapper: AnteEventMapper;
  onEvent: (event: HarnessEvent) => void;
  /** What the running session is pinned to, per its last announcement. */
  target: AnteTarget;
  mode: string;
  /** Started with only the tools Ante asks for. Fixed for as long as the process runs. */
  asksFirst: boolean;
  providerSessionId: string;
  waiter: Waiter | null;
  /** Resolved by the ContextReport answering our post-resume barrier. */
  contextWaiter: { id: string; resolve: () => void } | null;
  /**
   * True from ResumeSession until the ContextReport round-trip completes.
   * Ante replays history (messages, usage, TurnEnd of old turns) in between;
   * none of it may reach the UI or settle a new turn.
   */
  replaying: boolean;
  /**
   * Set when this process announced a session via StartSession (not a
   * resume) and no turn has been sent yet: that turn uses `freshText`.
   */
  startedFresh: boolean;
  turn: Turn | null;
  /** Ante echoes UserInput with the parent operation ID once it accepts a steer. */
  steer?: {
    id: string;
    awaitingStart?: boolean;
    resolve: () => void;
    reject: (error: Error) => void;
  };
  cancelled: boolean;
  closed: boolean;
  turns: Promise<void>;
};

type Resume = { providerSessionId: string; cwd: string };

const START_TIMEOUT_MS = 30_000;
const UPDATE_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 15_000;
const SHUTDOWN_WRITE_MS = 1_000;
/**
 * A turn fails only after this long with no frame from Ante and nothing
 * waiting on the user. Long research turns keep streaming, so a wall-clock
 * cap would kill healthy work (it did, at 30 minutes).
 */
export const TURN_IDLE_TIMEOUT_MS = 20 * 60_000;
const TURN_IDLE_CHECK_MS = 15_000;

/** Restart backoff after an unexpected exit, and how many are allowed per window. */
export const RESTART_DELAYS_MS = [500, 2_000, 5_000];
export const RESTART_WINDOW_MS = 2 * 60_000;
export const RESTART_MAX_PER_WINDOW = 3;

/** Test seam: replaces the backoff sleep. */
let sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export function setAnteRestartSleep(next: ((ms: number) => Promise<void>) | null) {
  sleep =
    next ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

const liveByThread = new Map<string, Live>();
// Native kill is keyed by session id, so a replacement must wait for the old kill.
const stoppingByThread = new Map<string, Promise<void>>();
/** An automatic restart in progress; a new turn waits for it instead of racing it. */
type Recovery = {
  cancelled: boolean;
  /** The last failed restart attempt's message, for the give-up notice. */
  lastError?: string;
  done: Promise<Live | null>;
};
const recoveringByThread = new Map<string, Recovery>();
/** When each thread's harness last restarted unexpectedly (ms epoch). */
const restartHistory = new Map<string, number[]>();
/** Threads whose harness died; the next successful start announces a reconnect. */
const diedThreads = new Set<string>();
const resumeByThread = new Map<string, Resume>();
const startups = new SessionStartups();

const STDERR_AUTH =
  /(?:not authenticated|authentication (?:required|failed)|unauthorized|expired|revoked|sign in)/i;

function write(live: Live, op: AnteOp, opId?: string): Promise<void> {
  const { sessionId } = live.input;
  if (live.closed || liveByThread.get(sessionId) !== live) {
    return Promise.reject(new Error("Ante session stopped"));
  }
  const message = "Ante stdin write timed out";
  return withTimeout(
    writeChild(sessionId, anteOpLine(op, opId)),
    WRITE_TIMEOUT_MS,
    message,
    () => {
      // Delivery is unknown. Do not queue Shutdown behind a wedged pipe or
      // let a delayed timeout kill a replacement process.
      if (liveByThread.get(sessionId) === live) {
        void teardownAnteSession(sessionId, new Error(message));
      }
    },
  );
}

function planning(input: { intent?: string }): boolean {
  return input.intent === "plan";
}

/**
 * A pinned account needs its real `kind:name` reference. Resolve it from
 * `ante auth list` once; only if listing fails does the oauth guess stand.
 */
async function ensureCredentialReferences(model: string): Promise<void> {
  if (anteCredentialsListed()) return;
  const decoded = decodeAnteModelId(model);
  if (!decoded || decoded.credentialName === ANTE_AUTO_CREDENTIAL) return;
  try {
    await listAnteCredentials();
  } catch (error) {
    console.debug("[ante] ante auth list failed; guessing oauth", error);
  }
}

export async function sendAnteTurn(input: SendTurnInput): Promise<void> {
  const live = await startups.run(input.sessionId, async (startup) => {
    await ensureCredentialReferences(input.model);
    return ensureLive(input, startup);
  });
  if (!live) return;
  attach(live, input);

  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      await applyConfig(live, input);
      if (live.cancelled) return;
      // The first turn of a session Ante started (rather than resumed) gets
      // the context a fresh session needs, when the caller planned for one.
      const prompt =
        live.startedFresh && input.freshText !== undefined
          ? input.freshText
          : input.text;
      live.startedFresh = false;
      const staged = await stageAnteImages(input.sessionId, input.attachments);
      if (live.cancelled) return;
      const text = turnText(prompt, input.attachments, staged);
      if (!text) return;
      const done = new Promise<void>((resolve, reject) => {
        live.turn = { resolve, reject, lastActivity: Date.now(), pendingResponses: 0 };
      });
      // Observe stdout and the input write concurrently: either can fail first.
      const delivered = write(live, anteUserInput(text)).then(() => {
        if (!live.closed && !live.cancelled) input.onAccepted?.();
      });
      const completed = Promise.all([delivered, done]).then(() => undefined);
      await withIdleTimeout(live, completed, () => abortTimedOutTurn(live)).finally(() => {
        live.steer?.reject(new Error("The turn ended before Ante confirmed the follow-up."));
        live.turn = null;
      });
    });

  try {
    await live.turns;
  } catch (error) {
    if (liveByThread.get(input.sessionId) === live && live.closed) {
      liveByThread.delete(input.sessionId);
    }
    throw error;
  }
}

/** Turn timeout: stop the running Ante turn and refuse its pending approvals. */
function abortTimedOutTurn(live: Live): void {
  const { events, ops } = live.mapper.denyAll();
  for (const event of events) live.onEvent(event);
  void (async () => {
    for (const op of ops) await write(live, op).catch(() => undefined);
    await write(live, ANTE_INTERRUPT).catch(() => undefined);
  })();
}

/** Steer has no target ID on the wire. Never write into a replacement turn. */
export async function steerAnteTurn(input: SteerTurnInput): Promise<void> {
  const live = liveByThread.get(input.sessionId);
  const turn = live?.turn;
  if (!live || !turn) throw new TurnNotReadyError("No active Ante turn");
  const checkCurrent = () => {
    if (
      liveByThread.get(input.sessionId) !== live || live.turn !== turn ||
      live.closed || live.cancelled || live.replaying || turn.endReceived ||
      !input.isCurrentTurn()
    ) throw new TurnNotReadyError("That Ante turn has ended");
    if (live.steer) throw new TurnNotReadyError("Another follow-up is being sent");
  };
  checkCurrent();
  if (!turn.turnId) {
    turn.waitingForStart = true;
    throw new TurnNotReadyError("Ante has not started the turn yet");
  }
  const staged = input.attachments?.length
    ? await stageAnteImages(input.sessionId, input.attachments)
    : [];
  const text = turnText(input.text, input.attachments, staged);
  checkCurrent();
  if (!text.trim()) throw new Error("Add a message or attachment to steer Ante.");
  const id = generateOpId();
  const accepted = new Promise<void>((resolve, reject) => {
    live.steer = { id, resolve, reject };
  });
  try {
    // A successful stdin write alone does not establish delivery. Once written,
    // an uncertain result must never be re-sent automatically.
    await withTimeout(
      Promise.all([accepted, write(live, { Steer: text }, id)]),
      WRITE_TIMEOUT_MS,
      "Ante did not confirm the follow-up.",
    );
  } finally {
    if (live.steer?.id === id) {
      if (live.steer.awaitingStart && live.turn === turn) {
        live.turn = null;
        turn.resolve();
      }
      live.steer = undefined;
    }
  }
}

export function respondAnteApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
): void {
  const live = liveByThread.get(sessionId);
  if (!live?.turn || live.cancelled) return;
  const { staged, events, op, restore } = live.mapper.decide(requestId, decision);
  if (staged) live.onEvent({ type: "approval.staged", requestId });
  if (op) void writeResponse(live, op, events, restore, requestId);
}

/** The user's answer to an AskUser pause goes back as `QuestionResponse`. */
export function respondAnteQuestion(
  sessionId: string,
  requestId: number,
  reply: UserQuestionReply,
): void {
  const live = liveByThread.get(sessionId);
  if (!live?.turn || live.cancelled) return;
  const { events, op, restore } = live.mapper.answer(requestId, reply);
  if (op) void writeResponse(live, op, events, restore);
}

export async function cancelAnteTurn(sessionId: string): Promise<void> {
  startups.stop(sessionId);
  const live = liveByThread.get(sessionId);
  if (!live) {
    // Mid-restart: Stop cancels the pending recovery. It must not leave a
    // flag behind that would swallow the user's next turn.
    const recovering = recoveringByThread.get(sessionId);
    if (recovering) recovering.cancelled = true;
    return;
  }
  live.cancelled = true;
  const { events, ops } = live.mapper.denyAll();
  for (const event of events) live.onEvent(event);
  for (const op of ops) await write(live, op).catch(() => undefined);
  await write(live, ANTE_INTERRUPT).catch(() => undefined);
  // Ante answers an interrupt with TurnEnd, which settles send(). Keep the
  // turn open until then so a stale TurnEnd cannot end the next turn early;
  // the timer only guards against an Ante that never answers.
  const turn = live.turn;
  if (turn) {
    setTimeout(() => {
      if (live.turn === turn) {
        live.turn = null;
        turn.resolve();
      }
    }, 5_000);
  }
}

export async function stopAnteSession(sessionId: string): Promise<void> {
  startups.stop(sessionId);
  const recovering = recoveringByThread.get(sessionId);
  if (recovering) recovering.cancelled = true;
  diedThreads.delete(sessionId);
  await teardownAnteSession(sessionId);
}

/** Kills the child and settles whatever waited on it, without ending an automatic restart. */
function teardownAnteSession(sessionId: string, failure?: Error): Promise<void> {
  const stopping = stoppingByThread.get(sessionId);
  if (stopping) return stopping;
  const stopped = terminateChild(sessionId, failure).finally(() => {
    stoppingByThread.delete(sessionId);
  });
  stoppingByThread.set(sessionId, stopped);
  return stopped;
}

async function terminateChild(sessionId: string, failure?: Error): Promise<void> {
  const live = liveByThread.get(sessionId);
  liveByThread.delete(sessionId);
  if (live) {
    live.cancelled = true;
    live.closed = true;
    if (failure) live.turn?.reject(failure);
    else live.turn?.resolve();
    live.turn = null;
    live.waiter?.reject(failure ?? new Error("Ante session stopped"));
    live.waiter = null;
  }
  unwatchChild(sessionId);
  if (live && !failure) {
    try {
      await withTimeout(
        writeChild(sessionId, anteOpLine(ANTE_SHUTDOWN)),
        SHUTDOWN_WRITE_MS,
        "Ante shutdown write timed out",
      );
    } catch {
      // Shutdown is best effort. Always reach the native kill below.
    }
  }
  await killChild(sessionId).catch(() => undefined);
}

export async function forgetAnteSession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  restartHistory.delete(sessionId);
  await stopAnteSession(sessionId);
}

export function bindAnteSession(
  threadId: string,
  providerSessionId: string,
  cwd: string,
): void {
  const id = providerSessionId.trim();
  if (!threadId || !id || !cwd.trim()) return;
  resumeByThread.set(threadId, { providerSessionId: id, cwd });
}

/** Stop every live Ante child (host shutdown). */
export async function closeAllAnteSessions(): Promise<void> {
  const ids = new Set([...liveByThread.keys(), ...recoveringByThread.keys(), ...stoppingByThread.keys()]);
  await Promise.all([...ids].map((id) => stopAnteSession(id)));
}

function attach(live: Live, input: HarnessSessionInput): void {
  live.onEvent = input.onEvent;
  live.input = input;
  const plan = planning(input);
  live.mapper.policy = (tool) => antePolicy(input.runtimeMode, plan, tool);
}

function isImageAttachment(file: Attachment): boolean {
  return file.kind === "image" || file.mimeType.toLowerCase().startsWith("image/");
}

/**
 * Ante's JSONL `UserInput` is a plain string (the op rejects any structured
 * content), so images reach the model as files its own tools open. Copy each
 * one into app-owned storage first: a pasted image has no file, and a dropped
 * screenshot's path lives under macOS TemporaryItems, which is deleted within
 * seconds. Returns the durable path for every image, in attachment order.
 */
export async function stageAnteImages(
  sessionId: string,
  attachments?: Attachment[],
): Promise<string[]> {
  const staged: string[] = [];
  for (const file of attachments ?? []) {
    if (!isImageAttachment(file) || isAttachmentFolder(file)) continue;
    try {
      staged.push(
        await stageHarnessAttachment({
          sessionId,
          name: file.name,
          path: file.path,
          data: file.data,
        }),
      );
    } catch (error) {
      // The original path is the best remaining reference; with neither a
      // file nor data, fail loudly instead of sending a turn without the image.
      if (!file.path) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot attach ${JSON.stringify(file.name)}: ${reason}`);
      }
      staged.push(attachmentPath(file));
    }
  }
  return staged;
}

/** Plain-text turn: the prompt, then each attachment as a path to open. */
export function turnText(
  text: string,
  attachments?: Attachment[],
  stagedImages: string[] = [],
): string {
  const base = promptText(text, attachments);
  const files = (attachments ?? [])
    .filter((file) => file.path && !isImageAttachment(file))
    .map((file) => `- ${attachmentPath(file)}`);
  const parts = [base];
  if (stagedImages.length > 0) {
    parts.push(
      `Attached images. Look at each one with the view_image tool (or Read) before answering; these are saved copies, so the paths stay valid:\n${stagedImages
        .map((path) => `- ${path}`)
        .join("\n")}`,
    );
  }
  if (files.length > 0) parts.push(`Attached files:\n${files.join("\n")}`);
  return parts.join("\n\n");
}

function targetOf(input: HarnessSessionInput): AnteTarget {
  return anteTargetFor(input.model, input.modelSettings);
}

/** Whether this turn has only the tools Ante asks for. `sandbox` is set for every turn from the phone. */
function asksFirst(input: HarnessSessionInput): boolean {
  return input.sandbox === true || anteAsks(antePermissionMode(input.runtimeMode, planning(input)));
}

/** Ante cannot change a running session's tools. */
function hasRightTools(live: Live, input: HarnessSessionInput): boolean {
  return live.asksFirst === asksFirst(input);
}

async function ensureLive(
  input: HarnessSessionInput,
  startup: SessionStartup,
): Promise<Live> {
  // An automatic restart is already bringing this session back: share it.
  const recovering = recoveringByThread.get(input.sessionId);
  if (recovering) {
    const recovered = await recovering.done.catch(() => null);
    if (
      recovered &&
      !recovered.closed &&
      !(await sandboxMismatch(input.sessionId, input.sandbox === true)) &&
      recovered.cwd === input.cwd &&
      recovered.sandbox === (input.sandbox === true) &&
      hasRightTools(recovered, input)
    ) {
      attach(recovered, input);
      return recovered;
    }
  }
  startup.throwIfStopped();
  return ensureLiveInner(input, startup);
}

async function ensureLiveInner(
  input: HarnessSessionInput,
  startup?: SessionStartup,
): Promise<Live> {
  const stopping = stoppingByThread.get(input.sessionId);
  if (stopping) await stopping;
  const existing = liveByThread.get(input.sessionId);
  const unsandboxedForPhone = existing
    ? await sandboxMismatch(input.sessionId, input.sandbox === true)
    : false;
  if (
    existing &&
    !unsandboxedForPhone &&
    !existing.closed &&
    existing.cwd === input.cwd &&
    existing.sandbox === (input.sandbox === true) &&
    hasRightTools(existing, input)
  ) {
    attach(existing, input);
    return existing;
  }
  if (existing) {
    // Only the tools differ: the same conversation goes on in a new process,
    // which also ends whatever a sub-agent of the old one was still doing.
    const sameSession =
      !unsandboxedForPhone &&
      existing.cwd === input.cwd &&
      existing.sandbox === (input.sandbox === true);
    if (!sameSession) resumeByThread.delete(input.sessionId);
    await teardownAnteSession(input.sessionId);
  }

  const resume = resumeByThread.get(input.sessionId);
  if (resume && resume.cwd !== input.cwd) resumeByThread.delete(input.sessionId);
  const canResume = resume != null && resume.cwd === input.cwd;

  const { path } = await resolveAnteBinary();
  startup?.throwIfStopped();
  const target = targetOf(input);
  const mode = antePermissionMode(input.runtimeMode, planning(input));
  const mapper = new AnteEventMapper({ cwd: input.cwd });
  mapper.asksFirst = asksFirst(input);
  const live: Live = {
    cwd: input.cwd,
    sandbox: input.sandbox === true,
    input,
    mapper,
    onEvent: input.onEvent,
    target,
    mode,
    asksFirst: asksFirst(input),
    providerSessionId: "",
    waiter: null,
    contextWaiter: null,
    replaying: false,
    startedFresh: false,
    turn: null,
    cancelled: false,
    closed: false,
    turns: Promise.resolve(),
  };
  attach(live, input);
  liveByThread.set(input.sessionId, live);

  watchChild(
    input.sessionId,
    (line) => onLine(live, line),
    (code) => onChildExit(input.sessionId, live, code),
    (line) => {
      console.debug("[ante] ante stderr", line);
      if (STDERR_AUTH.test(line) && !/\b(?:debug|info)\b/i.test(line)) {
        // A log line, not the turn's outcome: Ante may refresh the credential
        // and carry on. A real failure arrives as an Error or a failed TurnEnd.
        live.onEvent({ type: "status", key: "harness-auth", text: line.trim() });
      }
    },
  );

  try {
    await spawnChild(
      input.sessionId,
      path,
      ["serve", "--stdio"],
      input.cwd,
      undefined,
      "ante",
      undefined,
      undefined,
      input.sandbox === true,
    );
    if (live.closed) {
      // Stopped while spawning: that kill may have run before the child existed.
      await killChild(input.sessionId).catch(() => undefined);
      throw new Error("Ante session stopped");
    }

    let info: AnteSessionInfo | null = null;
    if (canResume && resume) {
      try {
        live.replaying = true;
        info = await awaitAnnouncement(
          live,
          "start",
          buildResumeSession(
            resume.providerSessionId,
            mode,
            target.credential,
            input.unattended,
            input.sandbox === true,
          ),
          START_TIMEOUT_MS,
        );
        await awaitContextBarrier(live, START_TIMEOUT_MS);
        live.replaying = false;
      } catch (error) {
        live.replaying = false;
        if (live.closed) throw error;
        info = null;
        console.debug("[ante] ante resume failed", error);
        resumeByThread.delete(input.sessionId);
        live.onEvent({
          type: "status",
          text: "Could not restore the previous Ante session; starting fresh.",
        });
      }
    }
    if (!info) {
      info = await awaitAnnouncement(
        live,
        "start",
        // Rules ride the system prompt of every session this starts, including
        // the fresh one that replaces a resume that failed.
        buildStartSession({
          cwd: input.cwd,
          mode,
          target,
          appendSystemPrompt: input.appendSystemPrompt,
          unattended: input.unattended,
          phone: input.sandbox === true,
        }),
        START_TIMEOUT_MS,
      );
      live.startedFresh = true;
    } else {
      live.mode = info.permissionMode ?? mode;
    }

    live.providerSessionId = info.sessionId;
    live.mode = info.permissionMode ?? mode;
    console.debug("[ante] ante SessionStart", {
      session: info.sessionId,
      provider: info.providerId,
      credential: info.credential,
      model: info.modelId,
    });
    const refusal = verifyAnteSession(
      info,
      resume && canResume && info.sessionId === resume.providerSessionId
        ? {}
        : target,
    );
    if (refusal) throw new Error(refusal);
    // A resumed session starts from its snapshot, so re-pin whatever differs.
    live.target = {
      provider: info.providerId,
      model: info.modelId,
      credential: info.credential,
      effort: target.effort,
    };
    resumeByThread.set(input.sessionId, {
      providerSessionId: info.sessionId,
      cwd: input.cwd,
    });
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: info.sessionId,
    });
    live.onEvent({ type: "session.started" });
    if (diedThreads.delete(input.sessionId)) {
      appLog("harness.reconnected", {
        session: input.sessionId,
        provider: "ante",
        resumed: !live.startedFresh,
      });
    }
    return live;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    live.onEvent({ type: "session.error", message });
    if (liveByThread.get(input.sessionId) === live) await teardownAnteSession(input.sessionId);
    throw error instanceof Error ? error : new Error(message);
  }
}

/** How many unexpected restarts this thread has used inside the window. */
function restartsInWindow(sessionId: string, now: number): number {
  const recent = (restartHistory.get(sessionId) ?? []).filter(
    (at) => now - at < RESTART_WINDOW_MS,
  );
  restartHistory.set(sessionId, recent);
  return recent.length;
}

/**
 * `ante serve` exited on its own (a user stop unwatches the child first, so
 * this never runs for those). Mid-turn: restart it with backoff, re-attach the
 * session the way a launch resumes it, and fail the turn as interrupted so the
 * user can Retry. Idle: nothing is lost; the next turn resumes lazily.
 */
function onChildExit(sessionId: string, live: Live, code: number | null): void {
  const error = new Error("Ante exited");
  const wasClosed = live.closed;
  live.closed = true;
  // Only a start/resume announcement (or its replay) means "still starting".
  // An update waiter or a pending reply belongs to a session that already
  // announced itself, so a crash then is a mid-turn crash and recovers.
  const startingUp =
    live.waiter?.kind === "start" || live.replaying || !live.providerSessionId;
  live.waiter?.reject(error);
  live.waiter = null;
  const turn = live.turn;
  live.turn = null;
  if (liveByThread.get(sessionId) === live) liveByThread.delete(sessionId);
  live.onEvent({ type: "session.ended", code });
  if (wasClosed || startingUp) {
    // Stopped on purpose, or died before it announced a session: the start
    // path owns the error.
    turn?.reject(error);
    return;
  }
  diedThreads.add(sessionId);
  if (!turn) {
    appLog("harness.restart", {
      session: sessionId,
      provider: "ante",
      code: code ?? undefined,
      mode: "lazy",
    });
    return;
  }
  const recovery: Recovery = {
    cancelled: false,
    done: Promise.resolve<Live | null>(null),
  };
  recovery.done = recoverAfterExit(sessionId, live, code, recovery).then(
    (revived) => {
      if (recoveringByThread.get(sessionId) === recovery) {
        recoveringByThread.delete(sessionId);
      }
      // Whatever the outcome, "Reconnecting…" is over.
      live.onEvent({
        type: "status",
        text: "",
        key: "harness-reconnect",
      });
      turn.reject(
        new HarnessInterruptedError(
          revived
            ? "This turn was interrupted: Ante stopped and was restarted, and the work did not resume. Retry to send it again."
            : `Ante could not be restarted${
                recovery.lastError ? `: ${recovery.lastError}` : "."
              }`,
          revived !== null,
        ),
      );
      return revived;
    },
  );
  recoveringByThread.set(sessionId, recovery);
}

async function recoverAfterExit(
  sessionId: string,
  dead: Live,
  code: number | null,
  recovery: Recovery,
): Promise<Live | null> {
  dead.onEvent({
    type: "status",
    text: "Ante stopped unexpectedly. Restarting it; this turn is interrupted.",
    key: "harness-reconnect",
  });
  for (;;) {
    const now = Date.now();
    const used = restartsInWindow(sessionId, now);
    if (used >= RESTART_MAX_PER_WINDOW) {
      appLog("harness.restart_exhausted", {
        session: sessionId,
        provider: "ante",
        code: code ?? undefined,
        restarts: used,
      });
      return null;
    }
    const attempt = used + 1;
    const delay =
      RESTART_DELAYS_MS[Math.min(used, RESTART_DELAYS_MS.length - 1)] ?? 0;
    appLog("harness.restart", {
      session: sessionId,
      provider: "ante",
      code: code ?? undefined,
      attempt,
      delay_ms: delay,
      mode: "eager",
    });
    restartHistory.set(sessionId, [
      ...(restartHistory.get(sessionId) ?? []),
      now,
    ]);
    await sleep(delay);
    if (recovery.cancelled) return null;
    let quiet = true;
    try {
      const revived = await ensureLiveForRecovery(dead, (event) => {
        // Failed attempts retry silently; only the final outcome is shown.
        if (quiet && event.type === "session.error") return;
        dead.input.onEvent(event);
      });
      quiet = false;
      if (recovery.cancelled) {
        await stopAnteSession(sessionId).catch(() => undefined);
        return null;
      }
      return revived;
    } catch (error) {
      quiet = false;
      const reason = error instanceof Error ? error.message : String(error);
      recovery.lastError = reason;
      appLog("harness.restart_failed", {
        session: sessionId,
        provider: "ante",
        attempt,
        error: reason,
      });
      if (recovery.cancelled) return null;
    }
  }
}

/** Starts a fresh `ante serve` for the dead session's input, resuming its provider session. */
function ensureLiveForRecovery(
  dead: Live,
  onEvent: (event: HarnessEvent) => void,
): Promise<Live> {
  const input: HarnessSessionInput = { ...dead.input, onEvent };
  return ensureLiveInner(input).then((live) => {
    // The caller's own handler takes over again for later events.
    live.onEvent = dead.input.onEvent;
    live.input = dead.input;
    return live;
  });
}

/**
 * After ResumeSession, Ante replays history and then answers ContextReport;
 * everything before that answer is replay (same barrier the relay uses).
 */
function awaitContextBarrier(
  live: Live,
  timeoutMs: number,
): Promise<void> {
  const id = generateOpId();
  const answered = new Promise<void>((resolve) => {
    live.contextWaiter = { id, resolve };
  });
  return write(live, "ContextReport", id)
    .then(() =>
      withTimeout(answered, timeoutMs, "Ante did not finish restoring the session"),
    )
    .finally(() => {
      live.contextWaiter = null;
    });
}

/** Send an op that Ante answers with SessionStart/SessionUpdated (or Error). */
function awaitAnnouncement(
  live: Live,
  kind: "start" | "update",
  op: AnteOp,
  timeoutMs: number,
): Promise<AnteSessionInfo> {
  const announced = new Promise<AnteSessionInfo>((resolve, reject) => {
    live.waiter = { kind, resolve, reject };
  });
  return withTimeout(
    Promise.all([write(live, op), announced]).then(([, info]) => info),
    timeoutMs,
    kind === "start"
      ? "Ante did not announce the session in time"
      : "Ante did not confirm the update in time",
  ).finally(() => {
    live.waiter = null;
  });
}

/** Between turns: carry a changed model, account, effort or mode into the session. */
async function applyConfig(live: Live, input: HarnessSessionInput): Promise<void> {
  const wanted = targetOf(input);
  const mode = antePermissionMode(input.runtimeMode, planning(input));
  const modelChanged =
    wanted.provider !== undefined &&
    !sameAnteTarget(
      { ...wanted, effort: undefined },
      { ...live.target, effort: undefined },
    );
  const effortChanged =
    wanted.effort !== undefined && wanted.effort !== live.target.effort;
  const modeChanged = mode !== live.mode;
  if (!modelChanged && !effortChanged && !modeChanged) return;
  const info = await awaitAnnouncement(
    live,
    "update",
    buildUpdateSession({
      ...(modelChanged || effortChanged
        ? {
            target: modelChanged
              ? wanted
              : { effort: wanted.effort, model: live.target.model },
          }
        : {}),
      ...(modeChanged ? { mode } : {}),
    }),
    UPDATE_TIMEOUT_MS,
  ).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    live.onEvent({ type: "session.error", message });
    throw error instanceof Error ? error : new Error(message);
  });
  // Every turn passes here, so a looser mode that a start or a resume announced was asked to change just now.
  live.mode = info.permissionMode ?? mode;
  const refusal = (modelChanged ? verifyAnteSession(info, wanted) : null) ?? verifyAnteMode(info, mode);
  if (refusal) {
    live.onEvent({ type: "session.error", message: refusal });
    throw new Error(refusal);
  }
  live.target = {
    provider: info.providerId ?? live.target.provider,
    model: info.modelId ?? live.target.model,
    credential: info.credential ?? live.target.credential,
    effort: wanted.effort ?? live.target.effort,
  };
}

function onLine(live: Live, line: string): void {
  const envelope = parseEnvelope(line);
  if (!envelope || typeof envelope.event === "string") return;
  const event = envelope.event;
  if (live.turn) live.turn.lastActivity = Date.now();
  const name = Object.keys(event)[0];
  if (live.replaying) {
    if (name === "ContextReport") {
      // History includes the reports from previous resumes, too.
      const waiter = live.contextWaiter;
      if (waiter && envelope.parent === waiter.id) {
        live.contextWaiter = null;
        live.replaying = false;
        waiter.resolve();
      }
      return;
    }
    // Only the resume announcement and a refusal matter while replaying.
    if (name !== "SessionStart" && name !== "Error") return;
  }
  // Mapping a TurnEnd also clears open approvals and questions. A delayed
  // end from an earlier turn must not dismiss the current request.
  if (name === "TurnEnd" && live.turn) {
    const endId = (event.TurnEnd as { turn_id?: unknown } | null)?.turn_id;
    if (!live.turn.turnId || endId !== live.turn.turnId) return;
  }
  const mapped = live.mapper.map(event);
  if (!live.cancelled || live.waiter) {
    for (const item of mapped.events) live.onEvent(item);
  }
  if (mapped.unasked) {
    // Should be impossible: the session was started without such tools.
    const message = anteUnaskedMessage(mapped.unasked);
    const id = idOf(live);
    failTurn(live, message);
    if (id) void stopAnteSession(id);
    return;
  }
  if (mapped.autoResponse) {
    void writeResponse(live, mapped.autoResponse, []);
  }
  if (!live.cancelled) for (const check of mapped.checks ?? []) void checkEdit(live, check);
  const waiter = live.waiter;
  if (mapped.sessionStart && waiter?.kind === "start") {
    live.waiter = null;
    waiter.resolve(mapped.sessionStart);
  }
  if (mapped.sessionUpdated && waiter?.kind === "update") {
    live.waiter = null;
    waiter.resolve(mapped.sessionUpdated);
  }
  if (mapped.error) {
    if (waiter) {
      live.waiter = null;
      waiter.reject(new Error(mapped.error));
    } else if (live.turn) {
      // Like Spotlight: an Error mid-turn is fatal for the session. Stop the
      // process so no orphaned Ante turn keeps running.
      failTurn(live, mapped.error);
      const id = idOf(live);
      if (id) void stopAnteSession(id);
    } else {
      live.onEvent({ type: "session.error", message: mapped.error });
    }
  }
  const steer = live.steer && envelope.parent === live.steer.id && !live.cancelled
    ? live.steer
    : undefined;
  if (steer && name === "UserInput" && !steer.awaitingStart) {
    live.steer = undefined;
    steer.resolve();
  }
  if (name === "TurnStart" && live.turn && (!live.turn.turnId || steer?.awaitingStart)) {
    const id = (event.TurnStart as { turn_id?: unknown } | null)?.turn_id;
    if (typeof id === "string" && id) {
      live.turn.turnId = id;
      if (live.turn.waitingForStart && !live.cancelled) live.onEvent({ type: "turn.ready" });
      live.turn.waitingForStart = false;
      if (steer?.awaitingStart) {
        live.steer = undefined;
        steer.resolve();
      }
    }
  }
  if (mapped.turnEnd) {
    const turn = live.turn;
    if (!turn) return;
    if (mapped.turnEnd.status === "error") {
      failTurn(live, mapped.turnEnd.message);
    } else if (live.steer && !live.cancelled && mapped.turnEnd.status === "completed") {
      // If TurnEnd crossed the Steer in flight, Ante 0.5.0 starts another turn
      // for that operation. Keep tracking it, without submitting a second input.
      live.steer.awaitingStart = true;
    } else if (turn.pendingResponses) {
      // Child stdout can reach us before the stdin write promise settles.
      turn.endReceived = true;
    } else {
      live.turn = null;
      turn.resolve();
    }
  }
}

/** In Auto-accept edits: an edit in the project is allowed without a word, any other is asked about. */
async function checkEdit(live: Live, { paths, event }: NonNullable<AnteMapped["checks"]>[number]): Promise<void> {
  const inside = await editsInside(live.cwd, paths);
  // Stopped, ended or asked anew while the paths were looked at.
  if (!live.turn || live.cancelled || !live.mapper.isOpen(event.requestId)) return;
  if (!inside) return live.onEvent(event);
  const { events, op, restore } = live.mapper.decide(event.requestId, "allow");
  // The answer did not reach Ante: now it is for the user, who has not seen it yet.
  const reopen = restore && (() => [...(restore() ?? []), event]);
  if (op) await writeResponse(live, op, events, reopen, event.requestId);
}

function failTurn(live: Live, message: string): void {
  const turn = live.turn;
  live.turn = null;
  live.onEvent({ type: "session.error", message });
  turn?.reject(new Error(message));
}

function idOf(live: Live): string | null {
  for (const [id, candidate] of liveByThread) {
    if (candidate === live) return id;
  }
  return null;
}

async function writeResponse(
  live: Live, op: AnteOp, events: HarnessEvent[], restore?: () => HarnessEvent[] | void, approvalId?: number,
): Promise<void> {
  const id = idOf(live);
  const turn = live.turn;
  if (!id || !turn) return;
  turn.pendingResponses++;
  try {
    await write(live, op);
  } catch (error) {
    if (live.turn !== turn || liveByThread.get(id) !== live) return;
    turn.pendingResponses--;
    const reason = error instanceof Error ? error.message : String(error);
    if (restore && !turn.endReceived && !live.cancelled && !live.closed && !/broken pipe|EPIPE/i.test(reason)) {
      for (const event of restore() ?? []) live.onEvent(event);
      live.onEvent({
        type: "response.failed", approvalId,
        message: "Ante couldn’t send your response. Answer the request again or stop the turn.",
      });
      return;
    }
    const kind = typeof op === "object" && "ApprovalResponse" in op ? "approval" : "question";
    failTurn(live, `Failed to send Ante ${kind} response: ${reason}`);
    void stopAnteSession(id);
    return;
  }
  if (live.turn !== turn || liveByThread.get(id) !== live) return;
  for (const event of events) live.onEvent(event);
  turn.pendingResponses--;
  if (turn.endReceived && !turn.pendingResponses) {
    live.turn = null;
    turn.resolve();
  }
}

/**
 * Settles with `done`, or rejects once the running turn has been silent for
 * TURN_IDLE_TIMEOUT_MS. Time spent waiting on an approval or question does
 * not count.
 */
function withIdleTimeout(
  live: Live,
  done: Promise<void>,
  onTimeout: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      const turn = live.turn;
      if (!turn) return;
      const now = Date.now();
      if (live.mapper.awaitingUser()) {
        turn.lastActivity = now;
        return;
      }
      if (now - turn.lastActivity < TURN_IDLE_TIMEOUT_MS) return;
      clearInterval(timer);
      onTimeout();
      const minutes = Math.round(TURN_IDLE_TIMEOUT_MS / 60_000);
      reject(new Error(`Ante turn timed out: no activity for ${minutes} minutes`));
    }, TURN_IDLE_CHECK_MS);
    done.then(
      () => {
        clearInterval(timer);
        resolve();
      },
      (error) => {
        clearInterval(timer);
        reject(error);
      },
    );
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
