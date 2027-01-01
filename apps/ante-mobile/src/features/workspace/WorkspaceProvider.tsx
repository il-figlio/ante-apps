import { anteConversationId } from "@/features/connection/anteIdentity";
import {
  closeWatch,
  hasNativeTranscript,
  makeCommandId,
  nextUpdates,
  openWatch,
} from "@/features/connection/nativeLink";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState } from "react-native";
import { requireAiConsent } from "@/features/connection/aiConsent";
import Storage from "expo-sqlite/kv-store";
import { hostWriteSync, leaseFor } from "@/features/connection/hostWrites";
import { readCachedTurns, writeCachedTurns } from "./turnCache";
import {
  useConnection,
  type Catalog,
  type Conversation,
} from "@/features/connection/ConnectionProvider";
import { confirmedWords, observeStage, resolveStage, sendingBound, stageIsFor, stageLabel, isEnding, type Resolved, type Track, type WireStage } from "./executionStage";
import {
  CHECK_BEFORE_SENDING,
  CommandIdentityError,
  MANUAL_CHECK,
  NOT_EXACT,
  checkRefusedStep,
  commandIdentityKey,
  createCommandIdentity,
  reconcilePending,
  isDefinitiveRefusal,
  isOutcomeUnknown,
  nextStep,
  proofOf,
  refusedAttempt,
  refusedNow,
  unknownKey,
  type CommandIdentity,
  type CommandStatus,
  type NextStep,
  type Proof,
  type UnknownCommand,
  runDurable,
} from "./pendingCommands";
import { selectedWorkspace } from "@/features/connection/selection";
import { capChoice, capMode } from "@/features/models/access";
import { askList, listed, listsAsked } from "@/features/connection/listings";
import { afterChanges } from "@/features/models/choiceChanges";
import type { ModelCatalog, ModelChoice, RuntimeMode } from "@/features/models/types";
import { toWire, type Attachment } from "@/features/sessions/attachments";
import { settleKept } from "@/features/sessions/drafts";
import { freeReply, replyCard } from "@/features/sessions/replyLocks";
import type { DisplayedQuestionPrompt, Message, UsageLimitState, Ante, Project, QuestionPrompt, QuestionReply, SessionSummary, Turn, TurnItem } from "./types";
import { hasCapability } from "./capabilities";
import { questionShape } from "./questionShape";
import { hostSupports, wellFormedCatalog } from "./catalog";
import { applyFrames, type WatchFrame } from "./watchUpdates";
import { createWatchStream } from "@/features/connection/hostIdentity";
/**
 * The workspace: what the desktop has and what can be done with it. Changes
 * with the catalog, not with every streamed token, so the drawer and screens
 * reading it stay still while a reply streams.
 */
/** A new session's model and permissions, and where it works if not the
 *  project's checkout: a new worktree off HEAD, or an existing one. */
type StartChoice = Partial<ModelChoice> & { workspaceMode?: "worktree"; worktreePath?: string };

// Both Desktop and the first sandbox omit supportedMethods. Only Desktop
// publishes window availability and its compatibility report together.
function commandMethods(catalog: Catalog) {
  if (catalog.supportedMethods !== undefined) return catalog.supportedMethods;
  if (typeof catalog.desktop?.available === "boolean" && catalog.compat?.protocol === 1) return undefined;
  return ["command.status", "session.start", "conversation.send"];
}


export type SendOptions = {
  continueFromSaved?: boolean;
  /**
   * The access mode the screen showed when Send was tapped, never above auto. The desktop runs the
   * message no higher. Not part of the command's identity: a retry after the mode changed is the
   * same message, under the same ID.
   */
  shownMode?: RuntimeMode;
  /** Hears the command ID the message goes out under. */
  onId?: (id: string) => void;
  /**
   * Sent again after it may have arrived: the ID it went out under then. It goes only under that
   * ID; if the ledger would use another one (or none is known), nothing is sent.
   */
  earlierId?: string | null;
  /** A suggested reply's card (AnteCards.tsx): part of its identity, so only a retry of that card reuses its ID. */
  card?: string;
};
type MutateOptions = {
  onId?: (id: string, retry: boolean, sendingMs: number) => void;
  /** Sent with the command but not part of its identity. */
  unsigned?: object;
  /** Part of its identity but not sent: what tells two commands with the same parameters apart. */
  also?: string;
  earlierId?: string | null;
};

type Workspace = {
  projects: Project[];
  antes: Ante[];
  sessions: SessionSummary[];
  watch: (id: string | null) => void;
  startSession: (
    projectId: string,
    text: string,
    choice?: StartChoice,
    attachments?: Attachment[],
    sent?: { onId?: (id: string) => void; earlierId?: string | null },
  ) => Promise<string>;
  sendMessage: (
    conversationId: string,
    text: string,
    attachments?: Attachment[],
    options?: SendOptions,
  ) => Promise<void>;
  stop?: (conversationId: string) => Promise<void>;
  recoverUsage: (conversationId: string, state: UsageLimitState, automatic?: boolean) => Promise<void>;
  /** Answers, or skips, the question an agent waits on, as the desktop's card does: only while the
   *  showing it was given for (`displayId`) is the one shown. */
  answerQuestion: (
    conversationId: string,
    requestId: number,
    reply: QuestionReply,
    displayId: number,
  ) => Promise<void>;
  /** Stops a timed question skipping itself while it is being answered, as on desktop. */
  keepQuestionOpen: (conversationId: string, requestId: number) => Promise<void>;
  /** A page of a project's sessions, newest first, beyond the recent ones the poll carries. */
  listSessions: (
    projectId: string,
    query: string,
    offset: number,
    filters?: SessionListFilters,
  ) => Promise<SessionPage>;
  /** Keeps a paged-in session known, so its screen has its title and model. */
  rememberSession: (session: SessionSummary) => void;
  loadOlder: (conversationId: string) => Promise<void>;
  /** The model sheet's catalog, for a conversation or else a new session in the project. */
  listModels: (projectId: string, conversationId?: string) => Promise<ModelCatalog>;
  /**
   * Sets a conversation's model and settings, or its permissions, as the desktop's pickers do, under
   * the command ID its change was given (choiceChanges.ts). Not in the command ledger: the change
   * keeps its own ID for its own retry.
   */
  configureSession: (conversationId: string, choice: Partial<ModelChoice>, id: string) => Promise<void>;
  /** A fresh command ID. */
  newCommandId: () => string;
  /** Renames a session as the desktop sidebar does; the new title shows at once. */
  renameSession: (session: SessionSummary, title: string) => Promise<void>;
  /** Every project on the desktop, chosen for this phone or not, as an Ante can work in any. */
  allProjects: Project[];
  /** Whether the host serves a method; true for a host that publishes no list. */
  supports: (method: string) => boolean;
  /** Whether a message sent during a running turn is queued rather than refused. */
  queuesFollowUps: boolean;
  /** Archives a session on the desktop; it leaves every list at once. The phone never deletes. */
  archiveSession: (conversationId: string) => Promise<void>;
  /** A session as the phone last changed it, or null once deleted here. */
  edited: (session: SessionSummary) => SessionSummary | null;
  nativeTranscriptStatus: (id: string, status: NativeTranscriptStatus) => void;
  /** Asks the desktop what became of the command whose outcome it could not tell (`command.status`). */
  checkUnknown: (key: string) => Promise<NextStep>;
  /** Runs a command under the durable command identity (`runDurable`): a retry of the same
   *  input reuses its ID until it settles. For commands with their own transport (git actions). */
  durable: <T>(method: string, params: object, run: (id: string) => Promise<T>) => Promise<T>;
  /** After a check that could not settle it, the user chooses to send again anyway. */
  sendAnyway: (key: string) => void;
  /** Asks the desktop about every unresolved send to it (`command.status`), as on (re)connect. */
  reconcileNow: () => Promise<void>;
  /** The user's "Dismiss" (after DISMISS_WARNING): forgets unresolved non-send records. */
  dismissUnresolved: () => number;
};
/** The open conversations' turns as they stream in; changes with every frame. */
type Live = {
  messages: Record<string, Message[]>;
  turns: Record<string, Turn[]>;
  pending: Record<string, PendingSend>;
  /** Turns paged in before the ones the watch carries. */
  history: Record<string, History>;
  /** Whether the watch's window starts after the conversation's first turn. */
  windowOlder: Record<string, boolean>;
};
/** Whether each conversation works, and why one could not be read. Changes
 *  far less often than the turns, so the screen around a transcript reads
 *  this and leaves the streaming to the transcript. */
type Status = {
  busy: Record<string, boolean>;
  errors: Record<string, string>;
  /** What each conversation's agent waits on the user to answer. */
  questions: Record<string, DisplayedQuestionPrompt>;
  usageLimits: Record<string, UsageLimitState>;
  /** Sends whose outcome the desktop could not tell, by conversation (or `project:<id>`). */
  unknown: Record<string, UnknownOutcome>;
  replyChecks: Record<string, ReplyCheck>;
  checkReply: (id: string, entry: ReplyCheck) => Promise<void>;
  dismissReply: (id: string, entry: ReplyCheck) => void;
  /** Unresolved sends to this desktop, and whether the last check of them could not reach it. */
  unresolved: Unresolved;
};
/** A local send with no confirmed final reply. Separate from the durable delivery holds. */
type ReplyCheck = {
  requestId: string;
  projectId?: string;
  checking: boolean;
  message?: string;
};
export type Unresolved = { count: number; checking: boolean; unavailable: boolean; refused?: string | null };
export type UnknownOutcome = { command: UnknownCommand; checking: boolean; step: NextStep | null; error: string | null };
export type SessionPage = { sessions: SessionSummary[]; hasMore: boolean };
/** Narrows a page to sessions active since a time, and without some providers.
 *  An older desktop ignores them. */
export type SessionListFilters = { since: number; hiddenHarnesses: string[] };
export const SESSION_PAGE = 30;
/** Earlier turns of a conversation, and whether there are earlier still. */
type History = { turns: Turn[]; older: boolean };
/** Turns a conversation opens on; older ones page in as the reader scrolls up. */
const TAIL = 3;
const OLDER_PAGE = 20;
/** An accepted new session may precede its desktop routing catalog by one poll. */
const STARTUP_GRACE_MS = 5_000;

/** A message sent from here that the desktop has not echoed back yet. */
type PendingSend = { turn: Turn; userCount: number; afterUserId?: string };
export type NativeTranscriptStatus = {
  busy: boolean;
  error: string | null;
  hasTurns: boolean;
  userCount: number;
  pendingId: string | null;
  ready?: boolean;
  lastUserId?: string | null;
  notice?: Extract<TurnItem, { type: "notice" }> | null;
  /** Absent from a native build that predates questions. */
  question?: QuestionPrompt | null;
  usageLimit?: UsageLimitState | null;
  /** Persistent across coalesced snapshots; absent from older native builds. */
  questionGeneration?: number;
};
/** What a conversation's read says, each of which a frame or native status may say later. */
type Field = "turns" | "older" | "busy" | "question" | "usage" | "error";
const READ_FIELDS: readonly Field[] = ["turns", "older", "busy", "question", "usage", "error"];
/** Commands about the question shown: of no more use once it goes. */
const QUESTION_METHODS = ["session.answerQuestion", "session.keepQuestionOpen"];
const STOP_METHODS = ["session.cancel"];
const WorkspaceContext = createContext<Workspace | null>(null);
const LiveContext = createContext<Live | null>(null);
const StatusContext = createContext<Status | null>(null);

/** Unresolved sends in a host's ledger; 0 while it cannot be read. */
function countUnresolved(ledger: CommandIdentity | null): number {
  try {
    return ledger?.unresolved() ?? 0;
  } catch {
    return 0;
  }
}
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const connection = useConnection();
  // Everything below reads this one, never the host's entries unchecked.
  const catalog = useMemo(() => wellFormedCatalog(connection.catalog), [connection.catalog]);
  const current = useRef(connection);
  useLayoutEffect(() => {
    current.current = connection;
  }, [connection]);
  const [messages, setMessages] = useState<Record<string, Message[]>>({});
  const [turns, setTurns] = useState<Record<string, Turn[]>>({});
  const turnsRef = useRef(turns);
  useLayoutEffect(() => {
    turnsRef.current = turns;
  }, [turns]);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const busyRef = useRef(busy);
  useLayoutEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const [usageLimits, setUsageLimits] = useState<Record<string, UsageLimitState>>({});
  const showUsageLimit = useCallback((id: string, state: UsageLimitState | null | undefined) => {
    setUsageLimits(previous => state
      ? JSON.stringify(previous[id]) === JSON.stringify(state) ? previous : withValue(previous, id, state)
      : withoutKey(previous, id));
  }, []);
  const usagePending = useRef(new Set<string>());
  const [questions, setQuestions] = useState<Record<string, DisplayedQuestionPrompt>>({});
  // The question each conversation answered here last. A frame sent before
  // the desktop took the answer must not bring its card back.
  const answered = useRef(new Map<string, number>());
  // A token for each question as it appears, so an answer hides only the
  // showing it answered, not a later one that reuses its ID.
  const displayed = useRef(new Map<string, { requestId: number; token: number; generation?: number; shape: string }>());
  const nextToken = useRef(0);
  // Retires a conversation's question commands in the ledger, which is set up further down.
  const questionGone = useRef<(id: string) => void>(() => undefined);
  const showQuestion = useCallback((id: string, question: QuestionPrompt | null | undefined, generation?: number) => {
    const previous = displayed.current.get(id);
    // A different question under the same ID, though no clear or newer generation was seen.
    const shape = question ? questionShape(question) : "";
    const replaced = (generation !== undefined && previous?.generation !== undefined && generation > previous.generation) ||
      (!!question && previous?.requestId === question.requestId && previous.shape !== shape);
    // Cleared (also one first seen after a relaunch) or replaced: an answer, or a keep-open, still pending
    // for it is of no more use, and the same question asked again is answered under a new command ID.
    if (!question || (previous && (previous.requestId !== question.requestId || replaced))) questionGone.current(id);
    // Gone on the desktop too: a later question may reuse the ID.
    if (!question) {
      answered.current.delete(id);
      displayed.current.delete(id);
    } else if (previous?.requestId !== question.requestId || replaced) {
      if (replaced) answered.current.delete(id);
      displayed.current.set(id, { requestId: question.requestId, token: ++nextToken.current, generation, shape });
    } else if (generation !== undefined) {
      // Adopt an unversioned baseline or a recreated transcript's lower counter.
      previous.generation = generation;
    }
    const shown = question && answered.current.get(id) !== question.requestId
      ? { ...question, displayId: displayed.current.get(id)!.token }
      : null;
    setQuestions((previous) =>
      shown
        ? JSON.stringify(previous[id]) === JSON.stringify(shown)
          ? previous
          : withValue(previous, id, shown)
        : withoutKey(previous, id),
    );
  }, []);
  const [pending, setPending] = useState<Record<string, PendingSend>>({});
  const pendingRef = useRef(pending);
  useLayoutEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const tracks = useRef(new Map<string, Track>());
  const [replyChecks, setReplyChecks] = useState<Record<string, ReplyCheck>>({});
  const observe = useCallback((id: string, stage: WireStage) => {
    const track = tracks.current.get(id);
    if (track) {
      const observed = observeStage(track, stage, Date.now());
      if (observed === track) return;
      tracks.current.set(id, observed);
      if ((stage.name === "completed" || stage.name === "outcome_unknown") &&
          (stage.reply === "missing" || stage.reply === "partial")) {
        const { requestId, projectId } = track;
        setReplyChecks(previous => withValue(previous, id, { requestId, projectId, checking: false }));
      }
    }
    if ((stage.name === "completed" && stage.reply === "present") || stage.name === "failed" || stage.name === "interrupted")
      setReplyChecks(previous => stageIsFor(stage, previous[id]?.requestId) ? withoutKey(previous, id) : previous);
  }, []);
  const nativeUserCounts = useRef<Record<string, number>>({});
  const nativeLastUsers = useRef<Record<string, string | null>>({});
  const starting = useRef(new Map<string, number>());
  const [history, setHistory] = useState<Record<string, History>>({});
  const historyRef = useRef(history);
  useLayoutEffect(() => {
    historyRef.current = history;
  }, [history]);
  const [windowOlder, setWindowOlder] = useState<Record<string, boolean>>({});
  const [remembered, setRemembered] = useState<Record<string, SessionSummary>>({});
  // The list (listings.ts) each remembered session is as of.
  const rememberedAt = useRef(new Map<string, number>());
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Renames and deletes made here, until the desktop's catalog catches up. A
  // rename holds only while the desktop still has the title it replaced.
  const [renamed, setRenamed] = useState<Record<string, { title: string; from: string }>>({});
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const [watching, watch] = useState<string | null>(null);
  // Conversations showing turns from the disk cache, until the desktop's arrive.
  // They may be long out of date, so a watch opens on the latest turns rather
  // than carrying on from them.
  const cachedOnly = useRef(new Set<string>());
  const desktop = connection.pairing?.desktop.fingerprint;
  // Each conversation's latest word from the desktop, field by field, numbered as reads are asked
  // for and as frames and native status arrive: a read answered after newer word on a field (a
  // newer read's answer, a frame, the native transcript's status) leaves that field as it is. A
  // frame with only an error, or a read that failed, says nothing of the others.
  const sequence = useRef(0);
  const supplied = useRef(new Map<string, Partial<Record<Field, number>>>());
  const supply = (id: string, fields: readonly Field[], at = ++sequence.current) => {
    const known = supplied.current.get(id) ?? {};
    for (const field of fields) known[field] = Math.max(known[field] ?? 0, at);
    supplied.current.set(id, known);
  };
  const read = useCallback(async (id: string) => {
    const paired = current.current.pairing;
    const asked = ++sequence.current;
    const fresh = (field: Field) => (supplied.current.get(id)?.[field] ?? 0) < asked;
    try {
      const result = await current.current.command<Conversation & { stage?: WireStage }>(
        "conversation.read",
        { conversationId: id },
      );
      if (current.current.pairing !== paired) return;
      const take = new Set(READ_FIELDS.filter(fresh));
      supply(id, [...take], asked);
      if (take.has("turns")) {
        cachedOnly.current.delete(id);
        const received = result.turns ?? turnsFromMessages(result.messages);
        setMessages((previous) => ({ ...previous, [id]: result.messages }));
        setTurns((previous) => ({
          ...previous,
          [id]: keepUnchanged(previous[id], received),
        }));
        setPending((previous) => withoutConfirmedPending(previous, id, received));
        if (countUserItems(received) > 0) starting.current.delete(id);
      }
      if (take.has("turns") && result.stage) observe(id, result.stage);
      if (take.has("busy")) setBusy((previous) => withValue(previous, id, result.busy));
      if (take.has("question")) showQuestion(id, result.question);
      if (take.has("usage")) showUsageLimit(id, result.usageLimit);
      // A read carries the whole conversation.
      if (take.has("older")) setWindowOlder((previous) => withValue(previous, id, false));
      if (take.has("error")) setErrors((previous) => withoutKey(previous, id));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (current.current.pairing !== paired || !fresh("error")) return;
      supply(id, ["error"], asked);
      if (!startupCatalogError(starting.current, id, message))
        setErrors((previous) => withValue(previous, id, message));
    }
  }, [observe, showQuestion, showUsageLimit]);
  // The open conversation streams from the desktop: one watch, whose frames
  // land as the desktop sends them. A desktop that cannot watch, or a dropped
  // link, falls back to reading once a second until a watch opens again.
  useEffect(() => {
    if (!watching || !desktop || hasNativeTranscript) return;
    const id = watching;
    // This watch's cache writes belong to the pairing it started under, including the save on cleanup:
    // refused once that desktop is forgotten or paired again (hostWrites.ts).
    const lease = leaseFor(desktop);
    let disposed = false;
    let watchId: number | null = null;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // What the watch has built so far: frames are changes against it.
    let known: Turn[] = [];
    // The turn a reopened watch was asked to carry on from. If it opens
    // elsewhere, the history paged in before may no longer join up with it.
    let from: string | null = null;
    // Timing for the first frame, to see where opening a conversation spends.
    const opened = Date.now();
    let firstFrame = true;
    // Order and host identity of the open watch: a gap or another desktop
    // process ends it, and the next one opens on a fresh snapshot.
    let stream = createWatchStream();
    const apply = (frames: WatchFrame[]) => {
      if (!stream.accept(frames)) return false;
      const applied = applyFrames(known, frames);
      if (!applied) return false;
      supply(id, [
        "error",
        ...(frames.some((frame) => !frame.error && frame.order) ? ["turns" as const] : []),
        ...(applied.busy !== undefined ? ["busy" as const] : []),
        ...(applied.usageLimit !== undefined ? ["usage" as const] : []),
        ...(applied.questions.length ? ["question" as const] : []),
        ...(applied.older !== undefined ? ["older" as const] : []),
      ]);
      if (__DEV__ && firstFrame) {
        firstFrame = false;
        console.log(`[mobile] ${id}: first frame after ${Date.now() - opened}ms`);
      }
      if (from && applied.turns.length > 0) {
        if (applied.turns[0].id !== from)
          setHistory((previous) => withoutKey(previous, id));
        from = null;
      }
      cachedOnly.current.delete(id);
      if (applied.turns !== known) {
        known = applied.turns;
        setTurns((previous) => ({ ...previous, [id]: applied.turns }));
      }
      setPending((previous) => withoutConfirmedPending(previous, id, applied.turns));
      if (countUserItems(applied.turns) > 0) starting.current.delete(id);
      if (applied.stage) observe(id, applied.stage);
      if (applied.busy !== undefined) setBusy((previous) => withValue(previous, id, applied.busy!));
      if (applied.usageLimit !== undefined) showUsageLimit(id, applied.usageLimit);
      for (const question of applied.questions) showQuestion(id, question);
      if (applied.older !== undefined)
        setWindowOlder((previous) => withValue(previous, id, applied.older!));
      const error = applied.error && !startupCatalogError(starting.current, id, applied.error)
        ? applied.error
        : undefined;
      setErrors((previous) =>
        error ? withValue(previous, id, error) : withoutKey(previous, id),
      );
      return true;
    };
    const run = async () => {
      // Opened before, on an earlier run of the app: show its last turns
      // while the watch opens.
      if (!turnsRef.current[id]) {
        const cached = await readCachedTurns(desktop, id);
        if (disposed) return;
        if (cached && !turnsRef.current[id]) {
          cachedOnly.current.add(id);
          turnsRef.current = { ...turnsRef.current, [id]: cached };
          setTurns((previous) => (previous[id] ? previous : { ...previous, [id]: cached }));
        }
      }
      while (!disposed) {
        const pairing = current.current.pairing;
        if (AppState.currentState !== "active" || !pairing) {
          await pause(500);
          continue;
        }
        try {
          // Open on the latest turns, or on from the first one already here so
          // the history paged in before still joins up.
          known = turnsRef.current[id] ?? [];
          // Carry on from the first turn already here, so a conversation opened
          // before comes back as it was rather than cut to the latest turns.
          from = cachedOnly.current.has(id) ? null : (known[0]?.id ?? null);
          watchId = await openWatch(pairing, "conversation.watch", {
            conversationId: id,
            tail: TAIL,
            incremental: true,
            ...(from ? { from } : {}),
          });
          if (disposed) break;
          stream = createWatchStream();
          if (__DEV__) console.log(`[mobile] ${id}: watch open after ${Date.now() - opened}ms`);
          // The first frame brings every turn; keep the ones that did not change.
          known = turnsRef.current[id] ?? [];
          while (!disposed && AppState.currentState === "active") {
            const frames = await nextUpdates<WatchFrame>(watchId, 10_000);
            if (disposed || current.current.pairing !== pairing) break;
            if (frames.length && !apply(frames)) break;
          }
        } catch {
          if (disposed) break;
          await read(id);
          await pause((starting.current.get(id) ?? 0) > Date.now() ? 200 : 1000);
        }
        if (watchId !== null) void closeWatch(watchId);
        watchId = null;
      }
    };
    void run();
    // Kept for next time once the reader leaves it, or the app goes to the background.
    const save = () => {
      const turns = turnsRef.current[id];
      if (turns) void writeCachedTurns(desktop, id, turns, TAIL, lease);
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") save();
    });
    return () => {
      disposed = true;
      subscription.remove();
      save();
      if (watchId !== null) void closeWatch(watchId);
    };
  }, [watching, desktop, read, showQuestion, showUsageLimit, observe]);
  // Command IDs for sends not yet resolved, and sends the desktop answered "Outcome unknown" for,
  // in one durable ledger per paired desktop. The ID is written before the send, so a retry after
  // an app restart still carries the ID the desktop saw; an unknown outcome holds back the next
  // send to the same conversation until "Check what happened".
  const hostId = connection.pairing?.desktop.fingerprint ?? null;
  const hostPairing = connection.pairing;
  const identity = useMemo(
    () => {
      if (!hostId) return null;
      // One ledger per pairing: once the desktop is forgotten or paired again its writes are refused
      // (and the send that needed them reports the ID as not saved).
      const lease = leaseFor(hostId);
      return createCommandIdentity(
        {
          read: () => Storage.getItemSync(commandIdentityKey(hostId)),
          write: (value) => {
            if (!hostWriteSync(lease, () => Storage.setItemSync(commandIdentityKey(hostId), value)))
              throw new Error("This desktop was forgotten");
          },
        },
        hostId,
        makeCommandId,
        Date.now,
        { read: (key) => Storage.getItemSync(key), remove: (key) => Storage.removeItemSync(key) },
        hostPairing?.desktop.deviceId,
      );
    },
    // A new pairing object (even of the same desktop) gets a new ledger and lease.
    [hostId, hostPairing],
  );
  const identityRef = useRef(identity);
  useLayoutEffect(() => {
    identityRef.current = identity;
    tracks.current.clear();
  }, [identity]);
  // What an earlier run left unresolved for THIS desktop is shown again (and still holds back
  // the next send). Re-read when the paired desktop changes (state adjusted during render).
  const storedUnknown = (ledger: typeof identity): Record<string, UnknownOutcome> => {
    let stored: Record<string, UnknownCommand> = {};
    try {
      stored = ledger?.all() ?? {};
    } catch {
      // Unreadable now: the next send reports it and sends nothing.
    }
    return Object.fromEntries(
      Object.entries(stored).map(([key, command]) => [key, { command, checking: false, step: null, error: null }]),
    );
  };
  const [unknown, setUnknown] = useState<Record<string, UnknownOutcome>>(() => storedUnknown(identity));
  const [unresolved, setUnresolved] = useState<Unresolved>(() => ({ count: countUnresolved(identity), checking: false, unavailable: false }));
  const [unknownFor, setUnknownFor] = useState(identity);
  if (unknownFor !== identity) {
    setUnknownFor(identity);
    setReplyChecks({});
    setUnknown(storedUnknown(identity));
    setUnresolved({ count: countUnresolved(identity), checking: false, unavailable: false });
  }
  const syncUnknown = useCallback((key: string, patch?: Partial<UnknownOutcome>) => {
    const command = identityRef.current?.get(key);
    setUnresolved((previous) => ({ ...previous, count: countUnresolved(identityRef.current) }));
    setUnknown((previous) => {
      if (!command) return withoutKey(previous, key);
      const current = previous[key] ?? { command, checking: false, step: null, error: null };
      return { ...previous, [key]: { ...current, ...patch, command } };
    });
  }, []);
  const retireCommands = useCallback((id: string, methods: readonly string[]) => {
    try {
      identityRef.current?.retire(id, methods);
    } catch {
      // Unreadable now: nothing could be sent under it either.
    }
    setUnresolved((previous) => {
      const count = countUnresolved(identityRef.current);
      return previous.count === count ? previous : { ...previous, count };
    });
  }, []);
  useLayoutEffect(() => {
    questionGone.current = (id) => retireCommands(id, QUESTION_METHODS);
  }, [retireCommands]);
  const { command, refresh, aiConsent } = connection;
  // For naming the conversation when only the desktop can settle a check.
  const catalogRef = useRef(catalog);
  useEffect(() => {
    catalogRef.current = catalog;
  }, [catalog]);
  // Requests the native link has not answered yet, by ID. The phone may stop waiting for one
  // first; until the link is done with it the host must not be asked what became of it.
  const inFlight = useRef(new Map<string, number>());
  // How many tries went out under each command ID, in this run of the app.
  const tries = useRef(new Map<string, number>());
  /**
   * Asks the desktop what became of a command: every status check goes through here. A never-ran
   * answer speaks of the tries before it was asked: once another try under the ID has started since,
   * finished or not, it says nothing of that one, and reads as still on its way.
   */
  const askStatus = useCallback(async (params: { requestId: string; method: string; conversationId?: string; projectId?: string }) => {
    const before = tries.current.get(params.requestId) ?? 0;
    const status = await command<CommandStatus>("command.status", params);
    return status.verdict === "notRun" && (tries.current.get(params.requestId) ?? 0) !== before
      ? { ...status, verdict: "inProgress" as const, inFlight: true }
      : status;
  }, [command]);
  const dismissReply = useCallback((id: string, entry: ReplyCheck) => {
    setReplyChecks(previous => previous[id] === entry ? withoutKey(previous, id) : previous);
  }, []);
  // Check an accepted turn by the original local ID only. This is read-only:
  // a completed command cannot establish that its answer reached the phone.
  const checkReply = useCallback(async (id: string, entry: ReplyCheck) => {
    const { requestId, projectId } = entry;
    const method = projectId === undefined ? "conversation.send" : "session.start";
    const allowed = commandMethods(catalogRef.current);
    const checking = { ...entry, checking: true };
    const update = (message: string) => setReplyChecks(previous =>
      previous[id] === checking ? withValue(previous, id, { ...entry, checking: false, message }) : previous);
    if (entry.checking || !identity || identityRef.current !== identity) return;
    setReplyChecks(previous => previous[id] === entry ? withValue(previous, id, checking) : previous);
    if (inFlight.current.has(requestId)) return update("Still sending. Check again shortly.");
    if (allowed && (!allowed.includes("command.status") || !allowed.includes(method)))
      return update(MANUAL_CHECK.message);
    try {
      const status = await boundedSend(askStatus({
        requestId, method, ...(projectId === undefined ? { conversationId: id } : { projectId }),
      }), 10_000);
      if (identityRef.current !== identity) return;
      if (status.requestId !== requestId || (status.evidence?.found && !proofOf(status, id)))
        return update("Couldn’t match this request. Check again.");
      // A contrary never-started verdict cannot safely invite another send after acceptance.
      const step = nextStep(status);
      if (status.ledger === "expired" || status.inFlight)
        update("No confirmed ending yet. Check again later.");
      else if (step.kind === "ran") update("Work finished. Check the conversation for the reply.");
      else if (step.kind === "sendAgain") update("Check for partial results before sending again.");
      else update(step.message);
      if (!hasNativeTranscript) void read(id);
      void refresh();
    } catch (reason) {
      update(checkRefusedStep(reason)?.message ?? "Couldn’t check. Try again when connected.");
    }
  }, [askStatus, identity, read, refresh]);
  const mutate = useCallback(async <T,>(
    method: string,
    params: object,
    { onId, unsigned, also, earlierId }: MutateOptions = {},
  ): Promise<T> => {
    requireAiConsent(aiConsent, method, params);
    const signature = commandSignature(method, params, also);
    const where = params as { conversationId?: string; projectId?: string };
    const reconciled = method === "conversation.send" || method === "session.start";
    const key = reconciled ? unknownKey(method === "session.start" ? { projectId: where.projectId } : where) : null;
    // A send after an unknown outcome waits until the user has checked what happened.
    const ledger = identityRef.current;
    if (!ledger) throw new Error("Pair with a desktop before sending.");
    const targetId = method === "session.start" ? where.projectId : where.conversationId;
    if (key && ledger.holdLegacyRetry(signature, method, targetId)) syncUnknown(key);
    if (key && ledger.blocks(key)) throw new CommandIdentityError(CHECK_BEFORE_SENDING, "held");
    const known = ledger.pendingId(signature);
    // What may have arrived goes again only under its own ID: under another, it could run twice.
    if (earlierId !== undefined && (!earlierId || known !== earlierId)) throw new CommandIdentityError(NOT_EXACT, "notExact");
    const retry = known !== undefined;
    // Durable before anything goes out: a CommandIdentityError here means nothing was sent.
    const id = ledger.begin(signature, { method, targetId });
    // A UTF-16 length: text outside ASCII is up to three bytes each. Attachments are base64.
    const sendingMs = sendingBound(signature.length + 2 * ((params as { text?: string }).text?.length ?? 0));
    try {
      onId?.(id, retry, sendingMs);
    } catch (reason) {
      // The sender could not keep the ID, so nothing goes out, and a new ID has nothing to wait for.
      if (!retry) ledger.settle(signature, id);
      throw reason;
    }
    // Until the screen stops waiting for its reply.
    let waiting = true;
    try {
      const exchange = command<T>(method, unsigned ? { ...params, ...unsigned } : params, id);
      tries.current.set(id, (tries.current.get(id) ?? 0) + 1);
      inFlight.current.set(id, (inFlight.current.get(id) ?? 0) + 1);
      const answered = () => {
        const left = (inFlight.current.get(id) ?? 1) - 1;
        if (left > 0) inFlight.current.set(id, left);
        else inFlight.current.delete(id);
      };
      // The exchange's own success settles the command, for the pairing it went out under only. A
      // message's also once the screen stopped waiting for it; another command's then keeps its ID, so
      // one tapped again (a second Stop) is not run anew.
      const succeeded = () => {
        if (ledger !== identityRef.current || (!reconciled && !waiting)) return;
        if (reconciled) proven(ledger.hostId, id, "arrived", where.conversationId, method === "session.start" ? where.projectId : undefined);
        ledger.settle(signature, id);
        // This send's success says nothing about an earlier command on the same target: only
        // holds the user already released are dropped. An unreleased one (an unknown outcome
        // that arrived while this send was in flight) stays until it is checked or released.
        if (key && ledger.get(key)) {
          ledger.clearReleased(key);
          syncUnknown(key);
        } else setUnresolved((previous) => {
          const count = countUnresolved(ledger);
          return previous.count === count ? previous : { ...previous, count };
        });
      };
      // Before boundedSend's own handlers, so a failed exchange is no longer in flight when they run,
      // and a confirmed one is settled before its sender hears of it.
      void Promise.resolve(exchange).then(() => {
        answered();
        succeeded();
      }, (reason: unknown) => {
        answered();
        // Refused after the screen stopped waiting. It covers this try only: with no other under the ID,
        // the message was not sent.
        if (waiting || !reconciled || retry || tries.current.get(id) !== 1 || ledger !== identityRef.current || !refusedNow(reason, true)) return;
        proven(ledger.hostId, id, "notRun", where.conversationId, method === "session.start" ? where.projectId : undefined);
        ledger.settle(signature, id);
        setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
      });
      return await boundedSend(exchange, sendingMs);
    } catch (reason) {
      waiting = false;
      // Refused on the phone: this try never went out. A new ID has nothing to wait for. A retry's keeps its record
      // as it is, since an earlier try may have arrived.
      if (reason instanceof CommandIdentityError) {
        if (!retry) {
          ledger.settle(signature, id);
          setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
        }
        throw reason;
      }
      // A definitive answer from the desktop (it refused the command, or it failed) settles the
      // record: nothing is left in doubt, and an unresolved record would otherwise stay forever
      // (RC-F3). A hold is never made from one.
      if (ledger.settleRefused(signature, id, reason)) {
        setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
        throw refusedAttempt(reason);
      }
      if (reconciled && isDefinitiveRefusal(reason)) {
        // The refusal covers this retry only, not the earlier uncertain attempt.
        throw new Error("The retry was refused. The original message may have arrived.", { cause: reason });
      }
      // No definite answer for this attempt: a later refusal must not settle the ID (RC2-F1b).
      if (!isDefinitiveRefusal(reason)) ledger.markIndeterminate(signature, id);
      // Any other failure keeps the ID for a user retry after a lost reply; the
      // desktop deduplicates it. When the desktop says it cannot tell what became
      // of the request, the next send is a new command, which the desktop cannot
      // recognise as a repeat: the old ID is kept as an unknown command, and the
      // next send waits for a check of it.
      if (isOutcomeUnknown(reason)) {
        if (key) {
          // Pending -> unknown in one write: an interruption keeps one record or the other.
          ledger.markUnknown(signature, {
            requestId: id,
            method: method as UnknownCommand["method"],
            ...(method === "session.start" ? { projectId: where.projectId } : { conversationId: where.conversationId }),
          });
          syncUnknown(key, { checking: false, step: null, error: null });
        }
        // A non-send command (cancel, resume, answer, rename, archive, configure) keeps its
        // pending ID: not all of them are safe to repeat under a fresh ID (a second cancel can
        // stop a later turn), so a retry reuses the ID and the desktop deduplicates it.
      }
      throw reason;
    }
  }, [command, syncUnknown, aiConsent]);
  const durable = useCallback(async <T,>(method: string, params: object, run: (id: string) => Promise<T>): Promise<T> => {
    requireAiConsent(aiConsent, method, params);
    const ledger = identityRef.current;
    if (!ledger) throw new Error("Pair with a desktop before sending.");
    try {
      return await runDurable(ledger, method, params, run, (params as { projectId?: string }).projectId);
    } finally {
      setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
    }
  }, [aiConsent]);
  const checkUnknown = useCallback(async (key: string): Promise<NextStep> => {
    const ledger = identityRef.current;
    const entry = ledger?.get(key);
    if (!ledger || !entry) return { kind: "sendAgain", message: "Nothing to check." };
    const methods = commandMethods(catalogRef.current);
    if (entry.deviceId !== ledger.deviceId || (methods && (!methods.includes("command.status") || !methods.includes(entry.method)))) {
      syncUnknown(key, { checking: false, error: null, step: MANUAL_CHECK });
      return MANUAL_CHECK;
    }
    syncUnknown(key, { checking: true, error: null });
    try {
      // The ORIGINAL request ID: the desktop looks it up in its ledger and the conversation.
      const status = await askStatus({
        requestId: entry.requestId,
        method: entry.method,
        ...(entry.conversationId ? { conversationId: entry.conversationId } : { projectId: entry.projectId }),
      });
      if (identityRef.current !== ledger) return MANUAL_CHECK;
      if (status.requestId !== entry.requestId) throw new Error("The status was for a different request. Check again.");
      const step = nextStep(status);
      const proof = proofOf(status, entry.conversationId);
      if (proof) proven(ledger.hostId, entry.requestId, proof, entry.conversationId, entry.projectId);
      // The answer is about THIS request ID only: another hold on the target is untouched.
      if (step.kind === "sendAgain") ledger.release(key, entry.requestId);
      if (step.kind === "ran") {
        ledger.clear(key, entry.requestId);
        if (entry.conversationId) void read(entry.conversationId).catch(() => undefined);
        void refresh();
      }
      // Another hold on the same target (an older or newer unknown command) is shown next,
      // fresh: this answer was about a different request ID.
      const next = ledger.get(key);
      const other = !!next && next.requestId !== entry.requestId;
      syncUnknown(key, other ? { checking: false, step: null, error: null } : { checking: false, step });
      // A cleared entry leaves the map: keep the answer on screen under the same key.
      if (step.kind === "ran" && !other)
        setUnknown((previous) => ({ ...previous, [key]: { command: entry, checking: false, step, error: null } }));
      return step;
    } catch (reason) {
      // Over LAN the check is not served: point to the desktop, keep the send held back.
      if (identityRef.current !== ledger) return MANUAL_CHECK;
      const title = entry.conversationId
        ? catalogRef.current.sessions.find((item) => item.id === entry.conversationId)?.title
        : null;
      const refused = checkRefusedStep(reason, title);
      if (refused) {
        syncUnknown(key, { checking: false, step: refused });
        return refused;
      }
      const error = reason instanceof Error ? reason.message : String(reason);
      syncUnknown(key, { checking: false, error });
      throw reason;
    }
  }, [askStatus, read, refresh, syncUnknown]);
  // Every unresolved send to this desktop is asked about when the phone (re)connects, so an
  // abandoned send neither strands its ID nor fills the ledger.
  const reconciling = useRef(false);
  const reconcileNow = useCallback(async () => {
    const ledger = identityRef.current;
    if (!ledger || reconciling.current) return;
    reconciling.current = true;
    setUnresolved((previous) => ({ ...previous, checking: true }));
    let unavailable = false;
    let refused: string | null = null;
    try {
      const report = await reconcilePending(ledger, askStatus,
        undefined, commandMethods(catalogRef.current), (id) => inFlight.current.has(id),
        (sent, proof) => proven(ledger.hostId, sent.id, proof, sent.conversationId, sent.projectId));
      unavailable = report.unavailable;
      refused = report.refused?.message ?? null;
    } catch (reason) {
      unavailable = true;
      refused = checkRefusedStep(reason)?.message ?? null;
    } finally {
      reconciling.current = false;
    }
    if (identityRef.current !== ledger) return;
    // Drop resolved holds, but preserve a manual check's result until acknowledged.
    const stored = ledger.all();
    setUnknown((previous) => {
      const next = { ...previous };
      for (const [key, prior] of Object.entries(previous)) {
        if (!stored[key] && prior.step?.kind !== "ran") delete next[key];
      }
      for (const [key, entry] of Object.entries(stored))
        if (next[key]?.command.requestId !== entry.requestId) next[key] = { command: entry, checking: false, step: null, error: null };
      return next;
    });
    setUnresolved({ count: countUnresolved(ledger), checking: false, unavailable, refused });
  }, [askStatus]);
  const { connected } = connection;
  useEffect(() => {
    if (connected && identity) void reconcileNow();
  }, [connected, identity, reconcileNow]);
  /** The user's explicit "Dismiss" (after DISMISS_WARNING): forgets unresolved non-send records. */
  const dismissUnresolved = useCallback(() => {
    const ledger = identityRef.current;
    if (!ledger) return 0;
    const dismissed = ledger.dismissNonSends();
    setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
    return dismissed;
  }, []);
  const sendAnyway = useCallback((key: string) => {
    identityRef.current?.release(key);
    syncUnknown(key, { checking: false, step: null, error: null });
  }, [syncUnknown]);
  const { offlineSince } = connection;
  /** Shows where a tracked message stands: in its pending turn while that is
   *  on screen, else as the conversation's error line. */
  const showStage = useCallback((conversationId: string, resolved: Resolved) => {
    const shown = resolved.failure
      ? [{ type: "notice" as const, id: `stage:${conversationId}`, text: resolved.failure.message, error: true }]
      : isEnding(resolved.name)
        ? []
        : [{ type: "header" as const, id: `stage:${conversationId}`, live: true, label: stageLabel(resolved.name), entries: [] }];
    setPending((previous) => {
      const sent = previous[conversationId];
      if (!sent) return previous;
      const [user] = sent.turn.items;
      const items = [user, ...shown];
      const same = items.length === sent.turn.items.length && items.every((item, i) => JSON.stringify(item) === JSON.stringify(sent.turn.items[i]));
      return same ? previous : { ...previous, [conversationId]: { ...sent, turn: { ...sent.turn, items } } };
    });
    if (resolved.failure) setErrors((previous) => (pendingRef.current[conversationId] ? previous : withValue(previous, conversationId, resolved.failure!.message)));
  }, []);
  const evaluate = useCallback(() => {
    const now = Date.now();
    for (const [conversationId, track] of tracks.current) {
      // The newest one: a send that waited for its reply still holds this function from before the last poll.
      const item = catalogItem(catalogRef.current, conversationId);
      // Not listed yet, the transcript says whether it works; a new session's busy is only assumed.
      const working = item
        ? ("busy" in item && !!item.busy) || ("status" in item && item.status === "working")
        : !!busyRef.current[conversationId] && !starting.current.has(conversationId);
      // No stage for this conversation: an older desktop, or a host that reports one only while a
      // turn runs. Once the transcript has the message there is nothing left to confirm against.
      // A second's grace, as a quick reply can beat the echo to the screen.
      if (!item?.stage && !pendingRef.current[conversationId] && now - track.sentAt >= 1000 &&
          (!track.desktop || (item && !working))) {
        tracks.current.delete(conversationId);
        continue;
      }
      // Working on something else: this message waits its turn, and its bound starts after that.
      const current = working && !track.desktop ? { ...track, heldUntil: now } : track;
      if (current !== track) tracks.current.set(conversationId, current);
      const resolved = resolveStage(current, now, offlineSince);
      showStage(conversationId, resolved);
      if (isEnding(resolved.name) || resolved.failure) tracks.current.delete(conversationId);
    }
  }, [offlineSince, showStage]);
  // Re-check the bounds each second while a message is followed, and when the
  // app returns to the foreground (timers do not run while it is suspended).
  useEffect(() => {
    const timer = setInterval(() => {
      if (tracks.current.size > 0) evaluate();
    }, 1000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") evaluate();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [evaluate]);
  // The desktop's own word on the turn arrives with the catalog poll.
  useEffect(() => {
    for (const id of new Set([...tracks.current.keys(), ...Object.keys(replyChecks)])) {
      const stage = catalogItem(catalog, id)?.stage;
      if (stage) observe(id, stage);
    }
    if (tracks.current.size > 0) evaluate();
  }, [catalog, evaluate, observe, replyChecks]);
  const startSession = useCallback(
    async (projectId: string, text: string, choice?: StartChoice, attachments: Attachment[] = [], sent?: { onId?: (id: string) => void; earlierId?: string | null }) => {
      const at = Date.now();
      let requestId = "";
      const result = await mutate<{ sessionId: string }>("session.start", {
        projectId,
        text,
        ...(attachments.length ? { attachments: toWire(attachments) } : {}),
        ...capChoice(choice),
      }, {
        onId: (id) => {
          requestId = id;
          sent?.onId?.(id);
        },
        ...(sent && "earlierId" in sent ? { earlierId: sent.earlierId } : {}),
      });
      tracks.current.set(result.sessionId, { requestId, projectId, sentAt: at, acceptedAt: Date.now() });
      setReplyChecks(previous => withoutKey(previous, result.sessionId));
      // The new route can show its first prompt immediately, before a watch's
      // first frame arrives. Keep it separate from turns so its local ID is
      // never used as a desktop watch cursor, and retire it only on confirmation.
      const id = `pending:${at}`;
      starting.current.set(result.sessionId, Date.now() + STARTUP_GRACE_MS);
      setErrors((previous) => withoutKey(previous, result.sessionId));
      setPending((previous) => ({
        ...previous,
        [result.sessionId]: {
          turn: { id, items: [userItem(id, text, at, attachments)] },
          userCount: 0,
        },
      }));
      setBusy((previous) => withValue(previous, result.sessionId, true));
      // Catalog refresh updates the sidebar; it must not delay opening the chat.
      void refresh();
      return result.sessionId;
    },
    [mutate, refresh],
  );
  // How many of the user's messages a conversation's transcript has now.
  const userCountOf = useCallback((conversationId: string) => hasNativeTranscript
    ? (nativeUserCounts.current[conversationId] ?? 0)
    : countUserItems(turnsRef.current[conversationId]), []);
  // The message shows at once, as its own turn, until the desktop's transcript
  // has one more user message than when it was sent.
  const sendMessage = useCallback(async (
    conversationId: string,
    text: string,
    attachments: Attachment[] = [],
    options: SendOptions = {},
  ) => {
    let at = Date.now();
    let id = `pending:${at}`;
    let userCount = 0;
    const showEcho = () => setPending((previous) => ({
      ...previous,
      [conversationId]: {
        turn: {
          id,
          items: [
            userItem(id, text, at, attachments),
            // Until the desktop confirms the turn is running this says so:
            // Sending, then Accepted, then (from its transcript) Starting
            // runtime. "Thinking…" and "Working" wait for Running.
            { type: "header" as const, id: `stage:${conversationId}`, live: true, label: stageLabel("sending"), entries: [] },
          ],
        },
        userCount,
        ...(hasNativeTranscript && nativeLastUsers.current[conversationId]
          ? { afterUserId: nativeLastUsers.current[conversationId]! } : {}),
      },
    }));
    let track: Track | undefined;
    const ledger = identityRef.current;
    let sentId: string | undefined;
    const params = {
      conversationId,
      text,
      ...(attachments.length ? { attachments: toWire(attachments) } : {}),
      ...(options.continueFromSaved ? { continueFromSaved: true } : {}),
    };
    const also = options.card !== undefined ? replyCard(conversationId, options.card) : undefined;
    // Only to a host that says it reads it: others count it as part of the message, and refuse a retry
    // after the mode changed.
    const features = catalogRef.current.compat?.features;
    const shownMode = Array.isArray(features) && features.includes("shownMode") ? capMode(options.shownMode) : undefined;
    try {
      // A model or permissions change made here before it goes first, and one made after it goes
      // after it: it runs as the screen showed. Refused or unconfirmed, nothing is sent.
      await afterChanges(current.current.pairing?.desktop.fingerprint, conversationId, async () => {
        at = Date.now();
        id = `pending:${at}`;
        userCount = userCountOf(conversationId);
        await mutate("conversation.send", params, {
          onId: (requestId, retry, sendingMs) => {
            sentId = requestId;
            options.onId?.(requestId);
            // A replay may already be in the transcript. Waiting for another user
            // row would leave a phantom turn and eventually report a false timeout.
            if (retry) return;
            setReplyChecks(previous => withoutKey(previous, conversationId));
            showEcho();
            track = { requestId, sentAt: at, sendingMs };
            tracks.current.set(conversationId, track);
          },
          ...(shownMode ? { unsigned: { shownMode } } : {}),
          ...(also !== undefined ? { also } : {}),
          ...("earlierId" in options ? { earlierId: options.earlierId } : {}),
        });
      });
      // The catalog may have replaced the entry while the message was on its way.
      const sent = tracks.current.get(conversationId);
      if (sent && sent.requestId === track?.requestId) {
        tracks.current.set(conversationId, { ...sent, acceptedAt: Date.now() });
        evaluate();
      }
    } catch (reason) {
      if (track && tracks.current.get(conversationId)?.requestId === track.requestId) tracks.current.delete(conversationId);
      setPending((previous) => previous[conversationId]?.turn.id === id ? withoutKey(previous, conversationId) : previous);
      // A lost acknowledgment isn't a failed turn. Check the original ID once,
      // without resending or inferring delivery from matching transcript text.
      const methods = commandMethods(catalogRef.current);
      if (!sentId || !ledger || ledger !== identityRef.current || inFlight.current.has(sentId) || isOutcomeUnknown(reason) ||
          isDefinitiveRefusal(reason) || reason instanceof CommandIdentityError ||
          (methods && (!methods.includes("command.status") || !methods.includes("conversation.send")))) throw reason;
      const status = await boundedSend(askStatus({
        requestId: sentId, method: "conversation.send", conversationId,
      }), 3000).catch(() => null);
      if (ledger !== identityRef.current || status?.requestId !== sentId) throw reason;
      const proof = proofOf(status, conversationId);
      if (!proof) throw reason;
      proven(ledger.hostId, sentId, proof, conversationId);
      // Either way its ID is done with: an identical message from now on is a new one.
      ledger.settle(commandSignature("conversation.send", params, also), sentId);
      setUnresolved((previous) => ({ ...previous, count: countUnresolved(ledger) }));
      if (proof === "notRun") {
        // The host says this ID never ran, and a Box now refuses it: a retry needs a new one.
        const cause = reason instanceof Error && reason.cause instanceof Error ? reason.cause : reason;
        throw new CommandIdentityError(
          `Your message was not sent, and nothing ran. You can send it again. (${cause instanceof Error ? cause.message : String(cause)})`,
          "notRun",
        );
      }
    }
    if (hasNativeTranscript) return; // The native watch retires the local echo.
    await read(conversationId);
    // The read has the message; the watch may have brought it already.
    setPending((previous) =>
      previous[conversationId]?.turn.id === id ? withoutKey(previous, conversationId) : previous,
    );
  }, [mutate, read, evaluate, askStatus, userCountOf]);
  // Pages in the turns before the earliest one here.
  const loadingOlder = useRef(new Set<string>());
  const loadOlder = useCallback(
    async (conversationId: string) => {
      if (loadingOlder.current.has(conversationId)) return;
      const before = (
        historyRef.current[conversationId]?.turns[0] ?? turnsRef.current[conversationId]?.[0]
      )?.id;
      if (!before) return;
      loadingOlder.current.add(conversationId);
      try {
        const page = await command<History>("conversation.older", {
          conversationId,
          before,
          limit: OLDER_PAGE,
        });
        setHistory((previous) => ({
          ...previous,
          [conversationId]: {
            turns: [...page.turns, ...(previous[conversationId]?.turns ?? [])],
            older: page.older,
          },
        }));
      } finally {
        loadingOlder.current.delete(conversationId);
      }
    },
    [command],
  );
  const listModels = useCallback(
    (projectId: string, conversationId?: string) =>
      command<ModelCatalog>("models.list", {
        projectId,
        ...(conversationId ? { conversationId } : {}),
      }),
    [command],
  );
  const configureSession = useCallback(
    async (conversationId: string, choice: Partial<ModelChoice>, id: string) => {
      // Its last try is still on the link: sent again now, that one could land after a newer change.
      if (inFlight.current.has(id)) throw new Error("The change is still on its way to the desktop.");
      const params = { conversationId, ...capChoice(choice) };
      const exchange = command<unknown>("session.configure", params, id);
      inFlight.current.set(id, (inFlight.current.get(id) ?? 0) + 1);
      const answered = () => {
        const left = (inFlight.current.get(id) ?? 1) - 1;
        if (left > 0) inFlight.current.set(id, left);
        else inFlight.current.delete(id);
      };
      void Promise.resolve(exchange).then(answered, answered);
      await boundedSend(exchange, sendingBound(JSON.stringify(params).length));
    },
    [command],
  );
  const stop = useCallback(
    async (conversationId: string) => {
      // Each tap is a new command. Under the ID of one that got no answer the desktop would only repeat
      // what it said then, and the turn that runs now would go on.
      retireCommands(conversationId, STOP_METHODS);
      await mutate("session.cancel", { conversationId });
      if (!hasNativeTranscript) await read(conversationId);
    },
    [mutate, read, retireCommands],
  );
  const recoverUsage = useCallback(async (conversationId: string, state: UsageLimitState, automatic?: boolean) => {
    if (usagePending.current.has(conversationId)) return;
    usagePending.current.add(conversationId);
    try {
      const resume = () => mutate(automatic === undefined ? "session.resumeUsage" : "session.resumeUsageAtReset", {
        conversationId, token: state.token, ...(automatic === undefined ? {} : { enabled: automatic }),
      });
      // Resuming starts a turn: a model or permissions change made here goes first, not a message on its way.
      if (automatic !== false) await afterChanges(current.current.pairing?.desktop.fingerprint, conversationId, resume, { onlyChanges: true });
      else await resume();
    } finally {
      usagePending.current.delete(conversationId);
      // Refresh after errors too, so a stale card can be retried with current state.
      if (!hasNativeTranscript) void read(conversationId);
    }
  }, [mutate, read]);

  // What the question shown asks, for the desktop to compare: its request IDs start again with an agent.
  const asked = useCallback((shape: string | undefined) => {
    const features = catalogRef.current.compat?.features;
    return shape && Array.isArray(features) && features.includes("askedQuestion") ? { asked: shape } : {};
  }, []);
  const answerQuestion = useCallback(
    async (conversationId: string, requestId: number, reply: QuestionReply, displayId: number) => {
      // The answer is for the showing its form was given: another question may have taken its place.
      const changed = () => displayed.current.get(conversationId)?.token !== displayId;
      const refuse = () => new CommandIdentityError("The question changed before your answer was sent, so nothing was sent. Answer the new one.", "questionChanged");
      const shown = displayed.current.get(conversationId);
      if (!shown || changed() || shown.requestId !== requestId) throw refuse();
      // The answer lets the turn go on: a model or permissions change made here goes first, not a message on its way.
      await afterChanges(current.current.pairing?.desktop.fingerprint, conversationId, () => {
        if (changed()) throw refuse();
        // Another question under the same IDs is another answer, under another command ID: by what it
        // asks, and for one worded the same, because the record went when the phone saw it go (`showQuestion`).
        return mutate("session.answerQuestion", { conversationId, requestId, reply, ...asked(shown.shape) }, { also: shown.shape });
      }, { onlyChanges: true });
      // Only while it still shows: the desktop's clear may have come first.
      if (changed()) return;
      answered.current.set(conversationId, requestId);
      setQuestions((previous) =>
        previous[conversationId]?.requestId === requestId
          ? withoutKey(previous, conversationId)
          : previous,
      );
    },
    [mutate, asked],
  );
  const keepQuestionOpen = useCallback(
    async (conversationId: string, requestId: number) => {
      const shape = displayed.current.get(conversationId)?.shape;
      await mutate("session.keepQuestionOpen", { conversationId, requestId, ...asked(shape) }, { also: shape });
    },
    [mutate, asked],
  );
  const renameSession = useCallback(
    async (session: SessionSummary, title: string) => {
      await mutate("session.rename", { conversationId: session.id, title });
      setRenamed((previous) => ({ ...previous, [session.id]: { title, from: session.title } }));
      void refresh();
    },
    [mutate, refresh],
  );
  const removeSession = useCallback(
    async (conversationId: string) => {
      setDeleted((previous) => new Set(previous).add(conversationId));
      try {
        await mutate("session.archive", { conversationId });
      } catch (reason) {
        setDeleted((previous) => {
          const next = new Set(previous);
          next.delete(conversationId);
          return next;
        });
        throw reason;
      }
      void refresh();
    },
    [mutate, refresh],
  );
  const archiveSession = useCallback(
    (conversationId: string) => removeSession(conversationId),
    [removeSession],
  );
  const listSessions = useCallback(
    async (projectId: string, query: string, offset: number, filters?: SessionListFilters) => {
      const paired = current.current.pairing;
      const list = askList();
      const page = await command<SessionPage>("sessions.list", {
        projectId,
        query,
        offset,
        limit: SESSION_PAGE,
        ...filters,
      });
      // The only word on a remembered session that the poll no longer carries.
      const polled = new Set(catalogRef.current.sessions.map((session) => session.id));
      const older = page.sessions.filter((session) =>
        !polled.has(session.id) && (rememberedAt.current.get(session.id) ?? Infinity) < list);
      if (older.length && current.current.pairing === paired) {
        for (const session of older) rememberedAt.current.set(session.id, list);
        setRemembered((previous) => ({ ...previous, ...Object.fromEntries(older.map((session) => [session.id, session])) }));
        listed(list, older.map((session) => session.id));
      }
      return page;
    },
    [command],
  );
  const { selection } = connection;
  // The sessions the workspace already lists, read as a session is opened.
  const listedRef = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    listedRef.current = new Set([
      ...selectedWorkspace(catalog, selection).sessions.map((session) => session.id),
      ...Object.keys(remembered),
    ]);
  }, [catalog, selection, remembered]);
  // Only a session the workspace doesn't list yet (one paged in) changes it:
  // opening a listed one must not re-render every screen as it is pushed.
  const rememberSession = useCallback((session: SessionSummary) => {
    if (listedRef.current.has(session.id)) return;
    rememberedAt.current.set(session.id, listsAsked());
    setRemembered((previous) => ({ ...previous, [session.id]: session }));
  }, []);
  const nativeTranscriptStatus = useCallback((id: string, status: NativeTranscriptStatus) => {
    nativeUserCounts.current[id] = status.userCount;
    nativeLastUsers.current[id] = status.lastUserId ?? null;
    if (status.ready === false && !status.error) return;
    const error = status.error && !startupCatalogError(starting.current, id, status.error)
      ? status.error : null;
    setErrors((previous) => error ? withValue(previous, id, error) : withoutKey(previous, id));
    supply(id, status.ready === false ? ["error"] : ["error", "busy", "question", "usage"]);
    if (status.ready === false) return;
    setBusy((previous) => withValue(previous, id, status.busy));
    showQuestion(id, status.question, status.questionGeneration);
    showUsageLimit(id, status.usageLimit);
    if (status.userCount > 0) starting.current.delete(id);
    if (!status.pendingId) {
      setPending((previous) => {
        const sent = previous[id];
        const confirmed = sent?.afterUserId
          ? !!status.lastUserId && status.lastUserId !== sent.afterUserId
          : !!sent && status.userCount > sent.userCount;
        return confirmed ? withoutKey(previous, id) : previous;
      });
    }
  }, [showQuestion, showUsageLimit]);
  const workspace = useMemo<Workspace>(() => {
    const selected = selectedWorkspace(catalog, selection);
    const known = new Set(selected.sessions.map((session) => session.id));
    const edited = (session: SessionSummary) =>
      deleted.has(session.id)
        ? null
        : renamed[session.id]?.from === session.title
          ? { ...session, title: renamed[session.id].title }
          : session;
    return {
      projects: selected.projects,
      allProjects: catalog.projects,
      antes: selected.antes,
      sessions: [
        ...selected.sessions,
        ...Object.values(remembered).filter((session) => !known.has(session.id)),
      ].flatMap((session) => edited(session) ?? []),
      watch,
      startSession,
      sendMessage,
      stop: commandMethods(catalog)?.includes("session.cancel") === false ? undefined : stop,
      answerQuestion,
      keepQuestionOpen,
      recoverUsage,
      listSessions,
      rememberSession,
      loadOlder,
      listModels,
      configureSession,
      newCommandId: makeCommandId,
      renameSession,
      archiveSession,
      supports: (method) => hostSupports(catalog, method),
      queuesFollowUps: catalog.supportedMethods === undefined || hasCapability(catalog, "queue"),
      edited,
      nativeTranscriptStatus,
      checkUnknown,
      sendAnyway,
      reconcileNow,
      dismissUnresolved,
      durable,
    };
  }, [
    durable,
    checkUnknown,
    sendAnyway,
    reconcileNow,
    dismissUnresolved,
    renamed,
    deleted,
    catalog,
    selection,
    remembered,
    startSession,
    sendMessage,
    stop,
    answerQuestion,
    keepQuestionOpen,
    recoverUsage,
    listSessions,
    rememberSession,
    loadOlder,
    listModels,
    configureSession,
    renameSession,
    archiveSession,
    nativeTranscriptStatus,
  ]);
  const live = useMemo<Live>(
    () => ({ messages, turns, pending, history, windowOlder }),
    [messages, turns, pending, history, windowOlder],
  );
  const status = useMemo<Status>(
    () => ({ busy, errors, questions, usageLimits, unknown, unresolved, replyChecks, checkReply, dismissReply }),
    [busy, errors, questions, usageLimits, unknown, unresolved, replyChecks, checkReply, dismissReply],
  );
  return (
    <WorkspaceContext value={workspace}>
      <StatusContext value={status}>
        <LiveContext value={live}>{children}</LiveContext>
      </StatusContext>
    </WorkspaceContext>
  );
}
export function useWorkspace() {
  const workspace = use(WorkspaceContext);
  if (!workspace)
    throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return workspace;
}
/** The open conversations as they stream in. Re-renders with every frame. */
function useLive() {
  const live = use(LiveContext);
  if (!live) throw new Error("useLive must be used inside WorkspaceProvider");
  return live;
}
/**
 * Watches a conversation while mounted, and says whether it works and why it
 * could not be read. Re-renders only when those change, not as turns stream
 * in: read the turns with useConversationTurns, in the transcript itself.
 * The watch opens only once `watching`, say once a pushed screen is moving.
 */
export function useConversation(id: string | null, watching = true) {
  const { watch } = useWorkspace();
  const status = use(StatusContext);
  if (!status) throw new Error("useConversation must be used inside WorkspaceProvider");
  useEffect(() => {
    if (!watching) return;
    watch(id);
    return () => watch(null);
  }, [id, watch, watching]);
  return {
    busy: id ? !!status.busy[id] : false,
    error: id ? (status.errors[id] ?? null) : null,
    question: id ? (status.questions[id] ?? null) : null,
    usageLimit: id ? (status.usageLimits[id] ?? null) : null,
  };
}
/**
 * A send whose outcome the desktop could not tell, for a conversation id or `project:<id>`:
 * the notice offers "Check what happened" first, and "Send again" only after the check.
 */
export function useUnknownOutcome(key: string | null) {
  const { checkUnknown, sendAnyway, reconcileNow, dismissUnresolved } = useWorkspace();
  const status = use(StatusContext);
  if (!status) throw new Error("useUnknownOutcome must be used inside WorkspaceProvider");
  const outcome = key ? (status.unknown[key] ?? null) : null;
  const reply = key && !outcome ? status.replyChecks[key] : undefined;
  return {
    outcome,
    reply: reply && key ? {
      checking: reply.checking, message: reply.message,
      check: () => status.checkReply(key, reply),
      dismiss: () => status.dismissReply(key, reply),
    } : null,
    unresolved: status.unresolved,
    checkAll: useCallback(() => reconcileNow(), [reconcileNow]),
    dismiss: dismissUnresolved,
    check: useCallback(() => (key ? checkUnknown(key).then(() => undefined, () => undefined) : Promise.resolve()), [key, checkUnknown]),
    sendAnyway: useCallback(() => key && sendAnyway(key), [key, sendAnyway]),
  };
}
/** A conversation's turns as they stream in. Re-renders with every frame. */
export function useConversationTurns(id: string | null) {
  const { loadOlder } = useWorkspace();
  const { messages, turns, pending, history, windowOlder } = useLive();
  const current = id ? turns[id] : undefined;
  const earlier = id ? history[id] : undefined;
  const sent = id ? pending[id] : undefined;
  // Stable while nothing changes, so the list's rows keep their identity.
  const merged = useMemo(
    () => withPending(withHistory(earlier?.turns, current ?? []), sent),
    [earlier, current, sent],
  );
  const hasOlder = id ? (earlier ? earlier.older : !!windowOlder[id]) : false;
  return {
    messages: id ? (messages[id] ?? []) : [],
    turns: id ? merged : [],
    hasOlder,
    loadOlder: useCallback(() => (id ? loadOlder(id) : Promise.resolve()), [id, loadOlder]),
  };
}
/** Local sends only. Streamed turns are owned by the native view. */
export function useNativeTranscript(id: string) {
  const { pending } = useLive();
  const { nativeTranscriptStatus } = useWorkspace();
  return {
    pending: pending[id] ?? null,
    onStatus: useCallback((status: NativeTranscriptStatus) => nativeTranscriptStatus(id, status), [id, nativeTranscriptStatus]),
  };
}
export { anteConversationId };

/** The catalog's session or Ante behind a conversation. */
function catalogItem(catalog: Catalog, conversationId: string) {
  return [...catalog.sessions, ...catalog.antes].find((entry) =>
    entry.id === conversationId ||
    ("sessionId" in entry && entry.sessionId === conversationId) ||
    conversationId === anteConversationId(entry.id));
}

function countUserItems(turns: Turn[] | undefined) {
  let count = 0;
  for (const turn of turns ?? []) {
    for (const item of turn.items) if (item.type === "user") count++;
  }
  return count;
}

/** Paged-in history ahead of the watched turns, without any turn twice. */
function withHistory(earlier: Turn[] | undefined, turns: Turn[]): Turn[] {
  if (!earlier?.length) return turns;
  const watched = new Set(turns.map((turn) => turn.id));
  return [...earlier.filter((turn) => !watched.has(turn.id)), ...turns];
}

function withPending(turns: Turn[], send: PendingSend | undefined): Turn[] {
  return send && countUserItems(turns) <= send.userCount ? [...turns, send.turn] : turns;
}

function withoutConfirmedPending(
  pending: Record<string, PendingSend>,
  id: string,
  turns: Turn[],
): Record<string, PendingSend> {
  const sent = pending[id];
  return sent && countUserItems(turns) > sent.userCount ? withoutKey(pending, id) : pending;
}

function startupCatalogError(starting: Map<string, number>, id: string, message: string) {
  return (starting.get(id) ?? 0) > Date.now() &&
    message === "This workspace item is no longer available";
}

/** The record with `key` set, or the same record when it already was. */
/** The message as shown until the desktop's transcript has it. */
function userItem(id: string, text: string, at: number, attachments: Attachment[]): TurnItem {
  return {
    type: "user",
    id,
    text,
    at,
    ...(attachments.length ? { attachments: attachments.length } : {}),
  };
}

/**
 * What the desktop said became of the send or start under `id`, told to every copy of it on the
 * phone as it arrives, before its ledger record goes: a successful reply, a status check, each
 * reconcile answer. `arrived` drops the copies, so nothing sends it again; `notRun` makes them
 * not sent, free to go under a new ID, and frees a suggested reply's card.
 */
function proven(host: string, id: string, proof: Proof, conversationId?: string, projectId?: string) {
  const draft = conversationId ?? (projectId !== undefined ? `project:${projectId}` : null);
  if (draft) settleKept(host, draft, id, proof);
  if (proof === "notRun") freeReply(host, id);
}

/** What a command's ledger record is kept by: its method and parameters, and what tells it apart (`also`). */
function commandSignature(method: string, params: object, also?: string) {
  return JSON.stringify(also === undefined ? [method, params] : [method, params, also]);
}

/** A timeout alone says nothing about whether a command ran. */
function boundedSend<T>(send: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `Not confirmed: the desktop did not answer within ${Math.round(ms / 1000)} s. Last confirmed: ${confirmedWords("none")}. Check the conversation before sending again.`,
          ),
        ),
      ms,
    );
    send.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

function withValue<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  return record[key] === value ? record : { ...record, [key]: value };
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _, ...rest } = record;
  return rest;
}

/**
 * The poll sends the whole transcript every second. Keeping the turns that did
 * not change lets memoized rows skip re-rendering their markdown.
 */
function keepUnchanged(previous: Turn[] | undefined, next: Turn[]): Turn[] {
  if (!previous) return next;
  const known = new Map(previous.map((turn) => [turn.id, turn]));
  const merged = next.map((turn) => {
    const before = known.get(turn.id);
    return before && JSON.stringify(before) === JSON.stringify(turn) ? before : turn;
  });
  return merged.length === previous.length && merged.every((turn, i) => turn === previous[i])
    ? previous
    : merged;
}

/** Plain turns for a desktop that only sends messages. */
function turnsFromMessages(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  for (const message of messages) {
    const item =
      message.role === "user"
        ? { type: "user" as const, id: message.id, text: message.text }
        : { type: "text" as const, id: message.id, text: message.text };
    const current = turns.at(-1);
    if (!current || message.role === "user") turns.push({ id: message.id, items: [item] });
    else current.items.push(item);
  }
  return turns;
}
