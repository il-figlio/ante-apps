import { upgradeStoredFields } from "../../../shared/lib/desktopUpgrade";
import { commandDevice } from "../../mobile/model/phoneToolApprovals";
import { invoke } from "@tauri-apps/api/core";
import { originMigrationCutoff, tagLegacyUserBlocks } from "../model/originMigration";
import { asShownMode } from "../../antes/model/turnOrigin";
import { isAnteSession, listAntes } from "../../antes/model/ante";
import { noteSessionLaunch, UNKNOWN_ANTE } from "../../antes/model/sessionOwners";
import { sanitizeAnteSpawnedSessions } from "../../antes/model/anteSpawnedSessions";
import {
  isWeakToolTitle,
  titleFromToolInput,
} from "../../../integrations/harness/core/preview";
import { codexCommandPresentation } from "../../../integrations/harness/providers/codex/codexProtocol";
import { recoverCursorSubagents } from "../../../integrations/harness/providers/cursor/cursorSubagents";
import { persistableAttachment } from "../model/attachments";
import { unfinishedEdit } from "../model/messageQueue";
import { copyIdOf, copyOfChat, holdsMore, isAnteCopy, refusedChat, refusedInto, setRefused, type RefusedChat, copiedOf, forgetCopied, noteCopied } from "../model/refusedChats";
import { clearSaveFailure, errorText, flushFailedSaves, forgetCopyNote, hasSaveFailure, noteCopy, saveFailed, saveFailures } from "../model/saveHealth";
import { forgetUnsaved, holdUnsaved, noteSaved, savesSettled, trackSaving, unsavedChat, unsavedChats, laterThanAll, orderOf } from "../model/unsavedChats";
import { ARTIFACT_KINDS } from "../../artifacts/artifacts";
import type { ContextUsage } from "../model/contextUsage";
import {
  isRemoteProjectPath,
  normalizeProjectPath,
} from "../../projects/model/recents";
import {
  claudeShellCommands,
  ompActiveAssistantTexts,
  ompSessionInterjections,
} from "../../../platform/tauri/fs";
import {
  backfillOmpInterjections,
  ompStatusSplitTexts,
} from "../model/ompInterjections";
import type {
  AgentRunMeta,
  AgentStep,
  Block,
  BtwMessage,
  BtwThread,
  GeneratedImageMeta,
  HarnessId,
  HandoffMeta,
  HandoffStatus,
  InterjectionMeta,
  LinkedWorkItem,
  RuntimeMode,
  SecondOpinionMeta,
  Session,
  TaskListMeta,
  PlanBlockMeta,
  QueuedMessage,
  MessageQueueStatus,
  TurnModel,
  TurnMetrics,
} from "../model/session";

import { HARNESSES, holdsMessage, RUNTIME_MODES } from "../model/session";

import { restoreOrchestrationProposal } from "../../orchestration/model/orchestrationPlan";

import type { OrchestrationSummary } from "../../orchestration/model/orchestrationSummary";

export type SessionSummary = {
  sidebarHidden?: boolean;
  orchestrationLeadId?: string;
  orchestration?: OrchestrationSummary;
  id: string;
  cwd: string;
  harness: HarnessId;
  model: string;
  runtimeMode: RuntimeMode;
  title: string;
  providerSessionId?: string;
  branch?: string;
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
  repo?: string;
  additions?: number;
  deletions?: number;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  pinned?: boolean;
  draft?: boolean;
  linkedWorkItem?: LinkedWorkItem;
  automationId?: string;
};

type SessionRecord = {
  sidebarHidden?: boolean;
  anteTranscript?: Session["anteTranscript"];
  orchestrationLeadId?: string;
  id: string;
  cwd: string;
  harness: string;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: string;
  title: string;
  providerSessionId?: string | null;
  providerAccountId?: string | null;
  blocks: Block[];
  queuedMessages?: QueuedMessage[];
  queueStatus?: MessageQueueStatus;
  contextUsed?: number | null;
  contextWindow?: number | null;
  branch?: string | null;
  worktreeCwd?: string | null;
  worktreeRemoved?: boolean;
  linkedWorkItem?: LinkedWorkItem | null;
  automationId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Goes up with every write, also one that leaves `updatedAt` as it was. */
  revision?: number;
};

type SessionUpsertPayload = {
  sidebarHidden?: boolean;
  id: string;
  cwd: string;
  harness: string;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: string;
  title: string;
  providerSessionId?: string;
  providerAccountId?: string;
  blocks: Block[];
  queuedMessages?: QueuedMessage[];
  queueStatus?: MessageQueueStatus;
  contextUsed?: number;
  contextWindow?: number;
  branch?: string;
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
  linkedWorkItem?: LinkedWorkItem;
  automationId?: string;
};

/** Only real chats belong in project history — blank tabs stay ephemeral. */
export function shouldPersistSession(session: Session): boolean {
  return (
    !session.ephemeral &&
    !session.inboxAsk &&
    !isRemoteProjectPath(session.cwd) &&
    session.cwd !== "~" &&
    (holdsMessage(session) ||
      (isAnteCopy(session.id) && session.blocks.length > 0) ||
      (isAnteSession(session.id) &&
        (session.blocks.length > 0 || !!session.anteTranscript)))
  );
}

/** Matches Rust `validate_id` — a path here fails the whole upsert. */
export function isPersistableId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

/** Longest request/command ID kept in saved state (the old block limit, kept so
 *  agent-app IDs still persist): the gateway's `{device uuid}:{phone request id}`
 *  is at most 36 + 1 + 128 characters. */
export const MAX_REQUEST_ID_LENGTH = 512;

/**
 * Request/command IDs (`appRequestId`, a queued message's ID) are saved as JSON
 * values and never become path components, so they may carry the `:` the mobile
 * gateway puts between a device and its request ID. Anything used as a file or
 * database path still goes through `isPersistableId` (Rust `validate_id`).
 */
export function isPersistableRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_REQUEST_ID_LENGTH &&
    /^[A-Za-z0-9_:-]+$/.test(value)
  );
}

function persistableMeta(
  session: Session,
  includeQueue = true,
): Omit<SessionUpsertPayload, "blocks"> {
  const linkedWorkItem = sanitizeLinkedWorkItem(session.linkedWorkItem);
  const queuedMessages = includeQueue
    ? sanitizeQueuedMessages(session.queuedMessages)
    : [];
  return {
    id: session.id,
    cwd: normalizeProjectPath(session.cwd),
    harness: session.harness,
    model: session.model,
    modelSettings: session.modelSettings,
    runtimeMode: session.runtimeMode,
    title: session.title,
    ...(session.sidebarHidden === true ? { sidebarHidden: true } : {}),
    ...(queuedMessages.length
      ? {
          queuedMessages,
          queueStatus: session.queueStatus ?? "active",
        }
      : {}),
    ...(session.providerSessionId && isPersistableId(session.providerSessionId)
      ? { providerSessionId: session.providerSessionId }
      : {}),
    ...(session.providerAccountId && isPersistableId(session.providerAccountId)
      ? { providerAccountId: session.providerAccountId }
      : {}),
    ...(session.context ? { contextUsed: session.context.used } : {}),
    ...(session.context?.window
      ? { contextWindow: session.context.window }
      : {}),
    ...(session.branch ? { branch: session.branch } : {}),
    ...(session.worktreeCwd ? { worktreeCwd: session.worktreeCwd } : {}),
    ...(session.worktreeRemoved ? { worktreeRemoved: true } : {}),
    ...(linkedWorkItem ? { linkedWorkItem } : {}),
    ...(session.automationId && isPersistableId(session.automationId)
      ? { automationId: session.automationId }
      : {}),
  };
}

function sanitizeAnteSessionCompletion(
  value: unknown,
): Block["anteSessionCompletion"] {
  if (!value || typeof value !== "object") return undefined;
  const completion = value as NonNullable<Block["anteSessionCompletion"]>;
  if (
    typeof completion.sessionId !== "string" ||
    !isPersistableId(completion.sessionId) ||
    typeof completion.title !== "string" ||
    !["completed", "failed", "cancelled"].includes(completion.status)
  )
    return undefined;
  return {
    sessionId: completion.sessionId,
    title: completion.title,
    status: completion.status,
    ...(typeof completion.sessionCount === "number" &&
    Number.isInteger(completion.sessionCount) &&
    completion.sessionCount > 1
      ? { sessionCount: completion.sessionCount }
      : {}),
  };
}

/** Pending images need their bytes until delivery; object URLs never survive reloads. */
export function sanitizeQueuedMessages(value: unknown, hydrate = false): QueuedMessage[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const stored = (hydrate ? upgradeStoredFields(entry) : entry) as QueuedMessage;
    // The window went over an open edit. Its text is the person's own, and not one of unknown origin.
    const edited = hydrate && typeof stored.openEdit === "string" ? unfinishedEdit(stored, stored.openEdit) : undefined;
    const message = edited ? { ...edited, verbatim: edited.text === stored.text ? stored.verbatim : false } : stored;
    if (
      !isPersistableRequestId(message.id) ||
      seen.has(message.id) ||
      typeof message.text !== "string"
    )
      return [];
    seen.add(message.id);
    const attachments = Array.isArray(message.attachments)
      ? message.attachments.flatMap((file) => {
          if (
            !file ||
            typeof file.id !== "string" ||
            typeof file.name !== "string" ||
            typeof file.mimeType !== "string" ||
            !["image", "audio", "file"].includes(file.kind) ||
            typeof file.size !== "number" ||
            !Number.isFinite(file.size) ||
            file.size < 0
          )
            return [];
          return [
            {
              ...persistableAttachment(file),
            },
          ];
        })
      : [];
    const noteMeta = sanitizeNoteCard(message.noteCard);
    const completion = sanitizeAnteSessionCompletion(
      message.anteSessionCompletion,
    );
    const noteCard =
      noteMeta && typeof message.noteCard?.body === "string"
        ? { ...noteMeta, body: message.noteCard.body }
        : undefined;
    const handoffCard = sanitizeHandoffCard(message.handoffCard);
    if (
      !message.text.trim() &&
      !attachments.length &&
      !noteCard &&
      !handoffCard
    )
      return [];
    return [
      {
        id: message.id,
        ...(typeof message.blockId === "string" &&
        isPersistableId(message.blockId)
          ? { blockId: message.blockId }
          : {}),
        text: message.text,
        attachments,
        ...(noteCard ? { noteCard } : {}),
        ...(handoffCard ? { handoffCard } : {}),
        ...(completion ? { anteSessionCompletion: completion } : {}),
        ...(message.origin === "phone" || message.origin === "desktop" ? { origin: message.origin } : {}),
        ...(message.origin === "phone" && message.shownMode !== undefined ? { shownMode: asShownMode(message.shownMode) } : {}),
        ...(["default", "plan", "build", "orchestrate"].includes(
          message.intent ?? "",
        )
          ? { intent: message.intent }
          : {}),
        ...(sanitizeDelegate(message.delegate) ? { delegate: sanitizeDelegate(message.delegate) } : {}),
        ...(message.held === true ? { held: true } : {}),
        ...(message.unfinished === true ? { unfinished: true as const } : {}),
        ...(typeof message.openEdit === "string" ? { openEdit: message.openEdit } : {}),
        ...(message.continues === true ? { continues: true as const } : {}),
        ...(typeof message.error === "string" && message.error
          ? { error: message.error }
          : {}),
        // Said either way when saved. Without it the message is from an older version. One from a phone was typed
        // by a person. Of the others nobody can tell whether a person or an agent wrote them: sent as written,
        // so that nothing unseen is added to an agent's words, until the person edits it.
        ...(message.verbatim === true || (hydrate && message.verbatim === undefined && !commandDevice(message.id))
          ? { verbatim: true }
          : hydrate
            ? {}
            : { verbatim: false }),
      },
    ];
  });
}

export function sanitizeLinkedWorkItem(
  value: unknown,
): LinkedWorkItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const item = value as Partial<LinkedWorkItem>;
  const kind = item.kind;
  const repo = typeof item.repo === "string" ? item.repo.trim() : "";
  const number = item.number;
  if (
    (kind !== "issue" && kind !== "pr") ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return undefined;
  }
  return {
    kind,
    repo,
    number,
    url: `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`,
  };
}

export function sanitizeSessionForPersist(
  session: Session,
): SessionUpsertPayload {
  const firstUser = session.blocks.findIndex((block) => block.role === "user");
  return {
    ...persistableMeta(session),
    blocks: session.blocks
      .map((block, index) =>
        sanitizeBlock(
          index === firstUser && session.orchestrationLeadId
            ? { ...block, orchestrationLeadId: session.orchestrationLeadId }
            : block,
        ),
      )
      .filter((block): block is Block => block != null),
  };
}

/**
 * `session_upsert` runs off the main thread, so two writes for the same
 * session could otherwise land in either order and let an older transcript
 * overwrite a newer one. Chain them per session; different sessions still
 * write concurrently.
 */
const sessionWriteQueues = new Map<string, Promise<unknown>>();
const sessionWriteLeadById = new Map<string, string>();
const deletedSessionIds = new Set<string>();

/** Whether this window deleted the chat. */
export const isDeletedChat = (sessionId: string): boolean => deletedSessionIds.has(sessionId);
/** Of these, the ones whose deletion is under way, and may still fail. */
const deletingSessionIds = new Set<string>();
/** Not written, because the chat is being deleted. It counts as unsaved until that has succeeded. */
const SKIPPED = Symbol("skipped");
const deletionOutcome = (id: string) => (deletingSessionIds.has(id) ? SKIPPED : null);

function enqueueSessionWrite<T>(
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = sessionWriteQueues.get(sessionId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionWriteQueues.set(sessionId, tail);
  void tail.then(() => {
    if (sessionWriteQueues.get(sessionId) === tail) {
      sessionWriteQueues.delete(sessionId);
      sessionWriteLeadById.delete(sessionId);
    }
  });
  return run;
}

/** Rust's words when another window has the chat, or changed it since (`window_owner.rs`, `chat_writers.rs`). */
const refusedByStore = (error: unknown) => errorText(error).includes("in another window");
/**
 * What the store answered when this window last read, saved or deleted each chat. It is sent with the next save,
 * which is refused when another window saved or deleted the chat since. So it goes with the copy this window has:
 * reading a chat for something else, such as a phone, does not change it (`readSession`).
 */
const knownWrites = new Map<string, number>();
function noteWrites(sessionId: string, answer: unknown): void {
  const writes = typeof answer === "number" ? answer : (answer as { writes?: number } | null)?.writes;
  if (typeof writes === "number") knownWrites.set(sessionId, writes);
}
/** The same for the copies of refused chats, and only from writing them: this window never has what else is in one. */
const copyWrites = new Map<string, number>();
let isOpen: (sessionId: string) => boolean = () => false;
/** `open`: whether this window has the chat in memory (`windowSessions.ts`, which needs this module). */
export function tellOpenChats(open: (sessionId: string) => boolean): void {
  isOpen = open;
}
function noteCopyWrites(copyId: string, answer: unknown): void {
  const writes = (answer as { writes?: number } | null)?.writes;
  if (typeof writes === "number") copyWrites.set(copyId, writes);
}
/** How many writes of each chat this window has begun. */
const ownWrites = new Map<string, number>();
/** What each chat was like in the last write this window asked for; null when that write failed. */
const lastWrites = new Map<string, string | null>();

/**
 * Whether the last write asked for, done or still under way, holds something else than `fingerprint`. The chat
 * may have gone back to how it was saved before, and must then be written again after that write.
 */
export function otherWriteSince(sessionId: string, fingerprint: string): boolean {
  return lastWrites.has(sessionId) && lastWrites.get(sessionId) !== fingerprint;
}

/** A save of this chat is on its way, so whoever reads it now misses the end. */
export function isWritingSession(sessionId: string): boolean {
  return sessionWriteQueues.has(sessionId);
}

/** Another window has the chat: what this window still holds of it is saved as a copy, not over theirs. */
export function refuseSaves(sessionId: string): void {
  if (!refusedChat(sessionId)) setRefused(sessionId, { copyId: newCopyId(sessionId, wasAnte(sessionId)) });
}

/** Copies of an Ante's conversation of which it is not recorded yet whose they are. They are not saved before. */
const ownerDue = new Map<string, { from: string; ante: string }>();

function newCopyId(id: string, ofAnte: boolean): string {
  const copyId = copyIdOf(id, ofAnte);
  if (ofAnte) ownerDue.set(copyId, { from: id, ante: listAntes().find((ante) => ante.sessionId === id)?.id ?? UNKNOWN_ANTE });
  return copyId;
}

async function recordOwner(id: string): Promise<void> {
  const due = ownerDue.get(id);
  if (!due) return;
  await noteSessionLaunch(id, due.from, due.ante);
  ownerDue.delete(id);
}

/** An Ante's conversation, also one it does not have any more. */
const wasAnte = (id: string) => isAnteSession(id) || anteSavedBlocks.has(id) || !!unsavedChat(id)?.anteTranscript || isAnteCopy(id);

/** This window's copy of the chat is not the one that is saved. */
export function isSaveRefused(sessionId: string): boolean {
  return !!refusedChat(sessionId);
}

/** The copy is opened, changed or deleted by itself: what this window still has of the chat goes into another one. */
export function leaveCopy(copyId: string): void {
  for (const id of refusedInto(copyId)) setRefused(id, { copyId: newCopyId(id, isAnteCopy(copyId)) });
  copyWrites.delete(copyId);
}

/** How new what a save has is: when the chat was first like this and, for the same chat, when the save was asked for. */
type Age = { order: number; asked: number };
let lastAsked = 0;
const ageOf = (order: number): Age => ({ order, asked: ++lastAsked });
const older = (one: Age, other: Age) => one.order < other.order || (one.order === other.order && one.asked < other.asked);
/** The newest of each chat that was put into a copy, had nothing for one, or was discarded. Nothing older is put into one. */
const copiedUpTo = new Map<string, Age>();
function noteCopiedUpTo(id: string, age: Age): void {
  const before = copiedUpTo.get(id);
  if (!before || older(before, age)) copiedUpTo.set(id, age);
}

/** The saved messages before `first`, or undefined when not all of them can be read. */
async function readEarlier(sessionId: string, first: number): Promise<Block[] | undefined> {
  const pages: Block[][] = [];
  try {
    for (let before: number | null = first; before !== null; ) {
      const page: AnteTranscriptPage = await getAnteTranscriptPage(sessionId, { before });
      // Deleted meanwhile, or no way to get further.
      if (page.blocks.length === 0 || (page.before !== null && page.before >= before)) return undefined;
      pages.unshift(page.blocks);
      before = page.before;
    }
  } catch {
    return undefined;
  }
  return pages.flat();
}

/** A copy that starts with `earlier`. What this window has of a message wins, and none is there twice. */
function joinEarlier(session: Session, earlier: readonly Block[]): Session {
  const seen = new Set(session.blocks.map((block) => block.id));
  const added = earlier.filter((block) => !seen.has(block.id) && seen.add(block.id));
  return {
    ...session,
    blocks: [...added, ...session.blocks],
    anteTranscript: { ...session.anteTranscript, before: null } as Session["anteTranscript"],
  };
}

/**
 * The chat with the older messages that are not in memory, read anew. The given one stays as it is, and is
 * returned when they cannot all be read; its `anteTranscript.before` then still says that some are missing.
 */
export async function loadWholeChat(session: Session): Promise<Session> {
  const first = session.anteTranscript?.before;
  const earlier = first == null ? undefined : await readEarlier(session.id, first);
  return earlier ? joinEarlier(session, earlier) : session;
}

const earlierBlocks = new Map<string, { before: number; blocks: Block[] }>();
/** An Ante's conversation with the messages that were not loaded here. They are read from the saved one, once. */
async function withEarlier(session: Session): Promise<Session> {
  const first = session.anteTranscript?.before;
  if (first == null) return session;
  let earlier = earlierBlocks.get(session.id);
  if (earlier?.before !== first) {
    const blocks = await readEarlier(session.id, first);
    // The copy says what is missing.
    if (!blocks) return session;
    earlier = { before: first, blocks };
    earlierBlocks.set(session.id, earlier);
  }
  return joinEarlier(session, earlier.blocks);
}

/** Saves what this window has of a chat that another window has: as a chat of its own, and only if it has more. */
async function saveCopy(session: Session, asked: RefusedChat, age: Age): Promise<Written> {
  if (deletedSessionIds.has(session.id)) return deletionOutcome(session.id);
  // Only once the newer one succeeded: until then this is better than nothing.
  const upTo = copiedUpTo.get(session.id);
  if (upTo && older(age, upTo)) return null;
  // The chat may have been opened anew since this was asked for.
  const { copyId, copyTitle } = refusedChat(session.id) ?? asked;
  // As they would be read again, like what they are compared with.
  const queuedMessages = sanitizeQueuedMessages(sanitizeQueuedMessages(session.queuedMessages), true);
  const mine = { ...session, blocks: sanitizeSessionForPersist(session).blocks, queuedMessages };
  if (copyTitle === undefined) {
    // One that cannot be read may lack anything.
    const saved = await readRecord(session.id).then((record) => (record ? recordToSession(record) : null), () => undefined);
    if (saved !== undefined && !holdsMore(mine, saved)) {
      noteCopiedUpTo(session.id, age);
      return null;
    }
    // The copy before this one was opened, or deleted by the user, and has it all.
    const before = copiedOf(session.id);
    if (before && !holdsMore(mine, before)) {
      noteCopiedUpTo(session.id, age);
      return null;
    }
  }
  const copy = copyOfChat(await withEarlier(session), copyId);
  let summary: Written;
  try {
    summary = await writeSession(copy, undefined, true);
  } catch (error) {
    // Another window has opened the copy, or deleted it.
    if (refusedByStore(error)) leaveCopy(copyId);
    throw error;
  }
  if (summary && summary !== SKIPPED) noteCopiedUpTo(session.id, age);
  if (summary && summary !== SKIPPED && refusedChat(session.id)) noteCopied(session.id, mine);
  if (summary && summary !== SKIPPED && copyTitle === undefined && refusedChat(session.id)?.copyId === copyId) {
    setRefused(session.id, { copyId, copyTitle: copy.title });
    noteCopy(copyId, session.title);
  }
  return summary;
}

/**
 * This window opens the chat anew: from now on it has the saved one, and saves it. What it still held of its own
 * is saved as a copy first or, when that fails, kept as the unsaved chat that the copy is.
 */
export async function releaseRefused(sessionId: string): Promise<void> {
  const held = unsavedChat(sessionId);
  if (refusedChat(sessionId) && held) {
    const kept = await saveChat(held).then(() => true, () => false);
    const chat = refusedChat(sessionId);
    if (!kept && chat) {
      const copy = copyOfChat(unsavedChat(sessionId) ?? held, chat.copyId);
      forgetUnsaved(sessionId);
      void saveChat(copy).catch(() => undefined);
    }
  }
  setRefused(sessionId, undefined);
  earlierBlocks.delete(sessionId);
}

/** When another window has the chat, or has saved or deleted it since, it is this window's copy that is saved. */
export async function upsertSession(session: Session): Promise<SessionSummary | null> {
  const written = await write(session, orderOf(session));
  return written === SKIPPED ? null : written;
}

async function write(session: Session, order: number): Promise<Written> {
  const age = ageOf(order);
  // By itself, not by the chat it is of (`saveCopy`).
  leaveCopy(session.id);
  try {
    const fingerprint = persistFingerprint(session);
    // Only what this write carries is on disk after it. The chat may change meanwhile, and change back.
    const held = unsavedChat(session.id);
    const carried = held && persistFingerprint(held) === fingerprint ? held : undefined;
    lastWrites.set(session.id, fingerprint);
    let summary: Written = null;
    let direct = !refusedChat(session.id);
    if (direct)
      try {
        summary = await writeSession(session);
      } catch (error) {
        if (!refusedByStore(error)) throw error;
        refuseSaves(session.id);
        direct = false;
      }
    // In order with the other writes of this chat, so an older copy does not replace a newer one.
    const refused = refusedChat(session.id);
    if (!direct && refused) summary = await enqueueSessionWrite(session.id, () => saveCopy(session, refused, age));
    if (summary === SKIPPED) lastWrites.set(session.id, null);
    else if (carried) noteSaved(carried);
    return summary;
  } catch (error) {
    lastWrites.set(session.id, null);
    throw error;
  }
}

/**
 * Saves a chat and keeps its newest copy at hand until that succeeds (`unsavedChats`). `payload`: what is written
 * in its place, such as the same chat marked as interrupted. A failure is shown, and tried again by itself.
 */
export function saveChat(session: Session, payload: Session = session): Promise<SessionSummary | null> {
  holdUnsaved(session);
  return trackSaving(
    session,
    write(payload, orderOf(session)).then(
      (summary) => {
        if (summary === SKIPPED) return null;
        noteSaved(session);
        return summary;
      },
      (error: unknown) => {
        // Deleted or discarded meanwhile: then nothing of it is tried again.
        if (unsavedChat(session.id)) saveFailed(session.id, error, () => saveHeld(session.id));
        throw error;
      },
    ),
  );
}

/** Saves what is still held of a chat. */
export async function saveHeld(id: string): Promise<void> {
  const held = unsavedChat(id);
  if (held) await saveChat(held).catch(() => undefined);
  else clearSaveFailure(id);
}

/**
 * Before the window goes: waits for the writes under way, tries once more what is left, and looks again. Rejects
 * when a chat, the tabs or the running turns are still not on disk. `open`: chats the caller has just written,
 * whose newest change may be a word of a reply that is still coming.
 */
export async function settleSaves(open: ReadonlySet<string> = new Set()): Promise<void> {
  await savesSettled();
  await flushSessionWrites();
  const closed = unsavedChats().filter(({ id }) => !open.has(id) && !hasSaveFailure(id));
  await Promise.all(closed.map(({ id }) => saveHeld(id)));
  await flushFailedSaves().catch(() => undefined);
  await savesSettled();
  const left = saveFailures();
  if (left !== null) throw new Error(left);
}

/** Null: there is nothing to save, or the chat was deleted. */
type Written = SessionSummary | null | typeof SKIPPED;

async function writeSession(
  session: Session,
  /** Refused when anything about the saved conversation was written after this revision. */
  ifRevision?: number,
  /** Of a refused chat. */
  asCopy = false,
): Promise<Written> {
  if (!shouldPersistSession(session)) return null;
  if (deletedSessionIds.has(session.id)) return deletionOutcome(session.id);
  const ante = !!session.anteTranscript || isAnteSession(session.id);
  const snapshot = ante
    ? session.blocks.filter((block) => antePersistedBlock(block) !== null)
    : session.blocks;
  // Ante writes sanitize only the changed suffix inside the serialized queue.
  const payload = ante
    ? persistableMeta(session)
    : sanitizeSessionForPersist(session);
  if (session.orchestrationLeadId) {
    sessionWriteLeadById.set(session.id, session.orchestrationLeadId);
  } else {
    sessionWriteLeadById.delete(session.id);
  }
  const summary = await enqueueSessionWrite(session.id, async () => {
    if (deletedSessionIds.has(session.id)) return deletionOutcome(session.id);
    await recordOwner(session.id);
    const known = (asCopy ? copyWrites : knownWrites).get(session.id);
    const wrote = (answer: SessionSummary) => {
      if (asCopy) noteCopyWrites(session.id, answer);
      else noteWrites(session.id, answer);
    };
    ownWrites.set(session.id, (ownWrites.get(session.id) ?? 0) + 1);
    if (ante) {
      const previous = anteSavedBlocks.get(session.id);
      let same = 0;
      if (previous) {
        while (
          same < previous.length &&
          same < snapshot.length &&
          previous[same] === snapshot[same]
        )
          same++;
      }
      const changed =
        !previous || same !== previous.length || same !== snapshot.length;
      const summary = await invoke<SessionSummary>("ante_session_upsert", {
        session: {
          ...payload,
          blocks: changed
            ? snapshot.slice(same).map((block) => antePersistedBlock(block)!)
            : [],
        },
        afterBlockId: same > 0 ? snapshot[same - 1].id : null,
        fromBlockId:
          same === 0
            ? previous !== undefined
              ? (previous[0]?.id ?? null)
              : (session.anteTranscript?.firstBlockId ?? null)
            : null,
        blocksChanged: changed,
        appendOnly: previous?.length === 0,
        known,
        ...(ifRevision === undefined ? {} : { ifRevision }),
      });
      anteSavedBlocks.set(session.id, snapshot);
      wrote(summary);
      return summary;
    }
    const summary = await invoke<SessionSummary>("session_upsert", {
      session: {
        ...payload,
        blocks: (payload as SessionUpsertPayload).blocks.map((block) =>
          block.orchestrationLeadId &&
          deletedSessionIds.has(block.orchestrationLeadId)
            ? { ...block, orchestrationLeadId: undefined }
            : block,
        ),
      },
      known,
      ...(ifRevision === undefined ? {} : { ifRevision }),
    });
    wrote(summary);
    return summary;
  });
  return summary && summary !== SKIPPED ? normalizeSummary(summary) : summary;
}

/**
 * Blocks are replaced, never mutated in place, so identity stands in for
 * content. Serializing the session here instead meant a full deep copy and a
 * `JSON.stringify` of the whole transcript — megabytes on a long chat — on the
 * main thread every time a save was considered. Header fields go through
 * `persistableMeta` so a new persisted column cannot be forgotten here.
 */
const blockTokens = new WeakMap<Block, number>();
const queuedMessageTokens = new WeakMap<QueuedMessage, number>();
let lastBlockToken = 0;
let lastQueuedMessageToken = 0;

function blockToken(block: Block): number {
  const seen = blockTokens.get(block);
  if (seen !== undefined) return seen;
  const token = ++lastBlockToken;
  blockTokens.set(block, token);
  return token;
}

export function persistFingerprint(session: Session): string {
  // Pasted image bytes can be megabytes. Like transcript blocks, queue rows
  // are immutable, so their identity detects edits without serializing bytes.
  const queue = (session.queuedMessages ?? []).map((message) => {
    let token = queuedMessageTokens.get(message);
    if (token === undefined) {
      token = ++lastQueuedMessageToken;
      queuedMessageTokens.set(message, token);
    }
    return token;
  });
  return `${JSON.stringify(persistableMeta(session, false))}|${queue.length ? (session.queueStatus ?? "active") : ""}:${queue.join(",")}|${session.orchestrationLeadId ?? ""}|${session.blocks
    .map(blockToken)
    .join(",")}`;
}

export async function listSessionsByProject(
  cwd: string,
): Promise<SessionSummary[]> {
  if (!cwd || cwd === "~") return [];
  const rows = await invoke<SessionSummary[]>("session_list_by_project", {
    cwd: normalizeProjectPath(cwd),
  });
  return rows.map(normalizeSummary);
}

export function rebaseProjectSessions(
  fromCwd: string,
  toCwd: string,
): Promise<void> {
  return invoke<void>("session_rebase_project", {
    fromCwd: normalizeProjectPath(fromCwd),
    toCwd: normalizeProjectPath(toCwd),
  });
}

export async function listLinkedSessions(): Promise<SessionSummary[]> {
  const rows = await invoke<SessionSummary[]>("session_list_linked");
  return rows.map(normalizeSummary);
}

export type SessionSearchHit = {
  kind: "conversation" | "message";
  sessionId: string;
  cwd: string;
  harness: string;
  title: string;
  updatedAt: number;
  blockId?: string;
  role?: string;
  preview: string;
};

export type SessionSearchResult = {
  hits: SessionSearchHit[];
  truncated: boolean;
};

export async function searchSessions(options: {
  query: string;
  searchOwner: string;
  cwd?: string;
  includeArchived?: boolean;
}): Promise<SessionSearchResult> {
  const query = options.query.trim();
  if (!query) return { hits: [], truncated: false };
  const result = await invoke<SessionSearchResult>("session_search", {
    options: {
      query,
      searchOwner: options.searchOwner,
      ...(options.cwd && options.cwd !== "~"
        ? { cwd: normalizeProjectPath(options.cwd) }
        : {}),
      ...(options.includeArchived ? { includeArchived: true } : {}),
    },
  });
  return {
    hits: Array.isArray(result?.hits) ? result.hits : [],
    truncated: !!result?.truncated,
  };
}

export function cancelSessionSearch(searchOwner: string): Promise<void> {
  return invoke<void>("cancel_session_search", { searchOwner });
}

const anteSavedBlocks = new Map<string, Block[]>();
const anteBlockPayloads = new WeakMap<Block, Block | null>();
function antePersistedBlock(block: Block): Block | null {
  if (anteBlockPayloads.has(block)) return anteBlockPayloads.get(block)!;
  const payload = sanitizeBlock(block);
  anteBlockPayloads.set(block, payload);
  return payload;
}

export const ANTE_PAGE_TURNS = 10;
export type AnteTranscriptPage = {
  blocks: Block[];
  before: number | null;
  hasNewer: boolean;
};

export async function getAnteTranscriptPage(
  sessionId: string,
  options: {
    before?: number;
    beforeBlockId?: string;
    aroundBlockId?: string;
  } = {},
): Promise<AnteTranscriptPage> {
  const page = await invoke<AnteTranscriptPage>("ante_session_page", {
    sessionId,
    before: options.before ?? null,
    beforeBlockId: options.beforeBlockId ?? null,
    aroundBlockId: options.aroundBlockId ?? null,
  });
  return {
    ...page,
    blocks: page.blocks
      .map((block) => sanitizeBlock(block, { hydrate: true }))
      .filter((block): block is Block => !!block),
  };
}

export function findAnteTranscript(
  sessionId: string,
  query: string,
): Promise<string[]> {
  return invoke("ante_session_find", { sessionId, query });
}

export async function getSession(sessionId: string): Promise<Session | null> {
  const session = await readSession(sessionId);
  // One not saved yet has no revision to hold a repair to, and its own save is still to come.
  return session ? repairSession(session, { persist: !unsavedChat(sessionId) }) : null;
}

const readRecord = (sessionId: string) =>
  invoke<SessionRecord | null>(isAnteSession(sessionId) ? "ante_session_get" : "session_get", { sessionId });

/** Read the saved conversation without waiting for optional provider-log repairs. */
export async function readSession(sessionId: string): Promise<Session | null> {
  // Newer than the disk. Not when another window has the chat: what that one saves counts.
  const held = isSaveRefused(sessionId) ? undefined : unsavedChat(sessionId);
  if (held) {
    if (!held.busy) return held;
    // As it would come from the disk, where no turn is running.
    return { ...held, busy: false, turnReady: undefined };
  }
  const record = await readRecord(sessionId);
  if (!record) return null;
  // What this window has of the chat stays as old as it is when somebody else asks for the chat.
  if (!isOpen(sessionId) && !isSaveRefused(sessionId) && !unsavedChat(sessionId)) noteWrites(sessionId, record);
  // Sessions saved before turn origin existed are the owner's: tagged once, at upgrade.
  const session = tagLegacyUserBlocks(recordToSession(record), originMigrationCutoff());
  if (session.anteTranscript) anteSavedBlocks.set(sessionId, session.blocks);
  if (record.revision !== undefined) readRevision.set(session, record.revision);
  if (typeof (record as { writes?: number }).writes === "number") readWrites.set(session, record);
  return session;
}

const readWrites = new WeakMap<Session, unknown>();
/** This copy is kept to be opened. A newer one may have been read since, and its count is not this one's. */
export function keptAsRead(session: Session): void {
  noteWrites(session.id, readWrites.get(session));
}

/**
 * The revision of the copy that was read: a repair of it may not replace anything newer. Not the time it
 * was saved, which stays the same when only its title, model, provider or place changes.
 */
const readRevision = new WeakMap<Session, number>();

/** Fetched output stays off its block, so saves never ship it back. */
const TOOL_DETAIL_CACHE_CHARS = 2_000_000;
const toolDetailCache = new Map<string, string | null>();
let toolDetailCacheChars = 0;

/**
 * Output a loaded transcript omitted (`detailOmitted`), read when its row is
 * expanded. `stepId` names a step inside the block's subagent run.
 */
export async function loadToolDetail(
  sessionId: string,
  blockId: string,
  stepId?: string,
): Promise<string | null> {
  const key = `${sessionId}\0${blockId}\0${stepId ?? ""}`;
  const cached = toolDetailCache.get(key);
  if (cached !== undefined) {
    toolDetailCache.delete(key);
    toolDetailCache.set(key, cached);
    return cached;
  }
  const detail = await invoke<string | null>("session_tool_detail", {
    sessionId,
    blockId,
    stepId: stepId ?? null,
  });
  toolDetailCache.set(key, detail);
  toolDetailCacheChars += detail?.length ?? 0;
  for (const [oldest, value] of toolDetailCache) {
    if (toolDetailCacheChars <= TOOL_DETAIL_CACHE_CHARS) break;
    if (oldest === key) break;
    toolDetailCache.delete(oldest);
    toolDetailCacheChars -= value?.length ?? 0;
  }
  return detail;
}

/** A progressive caller publishes the repair against current state before persisting. */
export async function repairSession(
  source: Session,
  { persist = true }: { persist?: boolean } = {},
): Promise<Session> {
  const session = { ...source };
  const save = () => writeSession(session, readRevision.get(source));
  if (session.harness === "claude" && session.providerSessionId) {
    const toolIds = shellPlaceholderIds(session.blocks);
    if (toolIds.length) {
      try {
        const commands = await claudeShellCommands(
          session.providerSessionId,
          session.providerAccountId,
          toolIds,
        );
        const blocks = backfillClaudeShellCommands(session.blocks, commands);
        if (blocks !== session.blocks) {
          session.blocks = blocks;
          if (persist) await save();
        }
      } catch {
        // A missing or unreadable Claude transcript must not block the session.
      }
    }
  }
  if (session.harness === "codex") {
    // Relabel from the command already saved on the row. Codex sends it with
    // the item and `shellCommandPreview` stores it as the preview title, so
    // this needs no disk read at all.
    const blocks = backfillCodexShellCommands(session.blocks);
    if (blocks !== session.blocks) {
      session.blocks = blocks;
      // A failed write must not cost the reader the session. The repair stays
      // in memory and the next load retries it.
      if (persist) await save().catch(() => undefined);
    }
  }
  if (session.harness !== "omp" || !session.providerSessionId) {
    return recoverCursorSubagents(session);
  }
  try {
    const anchors = await ompSessionInterjections(session.providerSessionId);
    // Missing source order must not prevent the existing anchored repair.
    const source = ompStatusSplitTexts(session.blocks).length
      ? await ompActiveAssistantTexts(session.providerSessionId).catch(() => [])
      : [];
    const blocks = backfillOmpInterjections(session.blocks, anchors, source);
    if (blocks !== session.blocks) {
      session.blocks = blocks;
      // Persist before exposing the restored session to a new live turn.
      // Re-reading the source on later loads allows partial repairs to retry;
      // deterministic IDs ensure already repaired transcripts are not written.
      if (persist) await save();
    }
  } catch {
    // Source logs may be absent/unreadable. Even a failed write must not stop
    // restore; the recovered in-memory boundaries can still be displayed.
  }
  return session;
}

/** Never let a delayed repair replace a newer stream, edit, or provider binding. */
export function applySessionRepair(
  current: Session,
  source: Session,
  repaired: Session,
): Session {
  if (
    current.id !== source.id ||
    current.blocks !== source.blocks ||
    current.harness !== source.harness ||
    current.providerSessionId !== source.providerSessionId ||
    current.providerAccountId !== source.providerAccountId ||
    repaired.blocks === source.blocks
  )
    return current;
  return { ...current, blocks: repaired.blocks };
}

export function backfillClaudeShellCommands(
  blocks: Block[],
  commands: Record<string, string>,
): Block[] {
  let changed = false;
  const repaired = blocks.map((block) => {
    const callId = block.tool?.callId;
    const value = callId ? commands[callId] : undefined;
    const command = typeof value === "string" ? value.trim() : undefined;
    if (
      block.role !== "tool" ||
      block.tool?.kind !== "execute" ||
      block.text.trim() !== "Shell" ||
      !command
    ) {
      return block;
    }
    changed = true;
    const title = titleFromToolInput("Bash", "execute", { command });
    return {
      ...block,
      text: title,
      tool: { ...block.tool, title },
    };
  });
  return changed ? repaired : blocks;
}

/** Exec rows that were saved without their command, keyed by their tool call. */
function shellPlaceholderIds(blocks: Block[]): string[] {
  return blocks.flatMap((block) =>
    block.role === "tool" &&
    block.tool?.kind === "execute" &&
    block.text.trim() === "Shell" &&
    block.tool.callId
      ? [block.tool.callId]
      : [],
  );
}

/**
 * Relabel exec rows that were saved without their command.
 *
 * The command is already on the row: Codex sends it with the item, and
 * `shellCommandPreview` stores it as the preview title. Reading it back from
 * there keeps whatever Codex chose to show the user — including anything it
 * redacted — and never re-reads a secret off disk into the transcript store. A
 * row saved without a usable preview has no command left to recover, so it keeps
 * its placeholder label.
 */
export function backfillCodexShellCommands(blocks: Block[]): Block[] {
  let changed = false;
  const repaired = blocks.map((block) => {
    if (
      block.role !== "tool" ||
      block.tool?.kind !== "execute" ||
      block.text.trim() !== "Shell"
    ) {
      return block;
    }
    const saved = block.tool.preview?.title?.trim();
    if (!saved || isWeakToolTitle(saved)) return block;
    changed = true;
    const { title, preview } = codexCommandPresentation({}, saved);
    return {
      ...block,
      text: title,
      tool: {
        ...block.tool,
        title,
        ...(preview ? { preview } : {}),
      },
    };
  });
  return changed ? repaired : blocks;
}

/** What the store says of a deletion: `cwd` when it left the chat alone, because it is in that folder now. */
type DeletedChat = {
  writes: number;
  cwd?: string | null;
  /** Its title: it was left alone, because another window saved it since this one last knew it. */
  changed?: string | null;
};

/** The chat was not deleted. Asked for again, it is, unless it was changed once more. */
export class ChangedSinceError extends Error {
  constructor(readonly title: string) {
    super(`“${title || "Untitled"}” was changed in another window. Delete it again to remove it with what is new in it`);
  }
}
/**
 * The `writes` of chats that were left alone for that. Not `knownWrites`: agreeing to a deletion must not let an
 * old copy be saved over the chat.
 */
const deletionTold = new Map<string, number>();

/**
 * `folder`: deleted with this project, so not when another window has moved it out of there. `asks`: the caller asks
 * about a changed chat and calls `saveHeld` when it stays. Saving before the answer would leave a copy of what goes.
 */
export async function deleteSession(
  sessionId: string,
  imagePaths: string[] = [],
  folder?: string,
  asks = false,
): Promise<void> {
  leaveCopy(sessionId);
  deletedSessionIds.add(sessionId);
  deletingSessionIds.add(sessionId);
  try {
    // A lead with workers still has writes in flight. Finish those before
    // the deletion transaction strips their ownership metadata.
    const pendingWrites = [...sessionWriteQueues.entries()]
      .filter(
        ([queuedSessionId]) =>
          queuedSessionId === sessionId ||
          sessionWriteLeadById.get(queuedSessionId) === sessionId,
      )
      .map(([, pending]) => pending);
    if (pendingWrites.length > 0) await Promise.all(pendingWrites);
    const deleted = await enqueueSessionWrite(sessionId, () =>
      invoke<DeletedChat>("session_delete", {
        sessionId,
        imagePaths,
        only: { ...(folder === undefined ? {} : { folder }), seen: Math.max(knownWrites.get(sessionId) ?? 0, deletionTold.get(sessionId) ?? 0) },
      }),
    );
    if (typeof deleted?.changed === "string") {
      deletionTold.set(sessionId, deleted.writes);
      throw new ChangedSinceError(deleted.changed);
    }
    if (deleted?.cwd) {
      deletingSessionIds.delete(sessionId);
      deletedSessionIds.delete(sessionId);
      const held = unsavedChat(sessionId);
      if (held) await saveChat({ ...held, cwd: deleted.cwd }).catch(() => undefined);
      return;
    }
    deletingSessionIds.delete(sessionId);
    deletionTold.delete(sessionId);
    noteWrites(sessionId, deleted);
    anteSavedBlocks.delete(sessionId);
    forgetUnsaved(sessionId);
    setRefused(sessionId, undefined);
    const tombstone = setTimeout(
      () => deletedSessionIds.delete(sessionId),
      60_000,
    );
    if (typeof tombstone === "object") tombstone.unref();
  } catch (error) {
    deletingSessionIds.delete(sessionId);
    deletedSessionIds.delete(sessionId);
    // It is still there, and so is what was not written meanwhile.
    if (!(asks && error instanceof ChangedSinceError)) void saveHeld(sessionId);
    throw error;
  }
}

/**
 * Deletes several chats, each also when it is not saved yet or its save is under way. Tries all of them, then
 * rejects with how many are left and why.
 */
export async function deleteChats(ids: Iterable<string>, folder?: string): Promise<void> {
  await allOf(ids, "deleted", (id) => deleteSession(id, imagesOf(unsavedChat(id)), folder));
}

/** Pictures of a copy that may not be on disk. Those of the saved one are found there. */
export function imagesOf(session: Session | undefined): string[] {
  return session?.blocks.flatMap((block) => (block.role === "image" && block.image ? [block.image.path] : [])) ?? [];
}

/** Archives several chats, like `deleteChats`. */
export async function archiveChats(ids: Iterable<string>, folder?: string): Promise<void> {
  await allOf(ids, "archived", (id) => archiveChat(id, folder));
}

/** Archives a chat, and first saves what is not on disk of it: without a record there is nothing to archive. */
export async function archiveChat(id: string, folder?: string): Promise<void> {
  const held = isSaveRefused(id) ? undefined : unsavedChat(id);
  if (held) await saveChat(held);
  await setSessionArchived(id, true, folder);
}

async function allOf(ids: Iterable<string>, done: string, act: (id: string) => Promise<void>): Promise<void> {
  const all = [...new Set(ids)];
  const errors: unknown[] = [];
  for (const id of all) await act(id).catch((error: unknown) => errors.push(error));
  if (errors.length === 0) return;
  const changed = errors.flatMap((error) => (error instanceof ChangedSinceError ? [`“${error.title || "Untitled"}”`] : []));
  const names = [...changed.slice(0, 5), ...(changed.length > 5 ? [`${changed.length - 5} more`] : [])].join(", ");
  const other = errors.find((error) => !(error instanceof ChangedSinceError));
  const why = [
    changed.length ? `${names} changed in another window. Try again to delete ${changed.length === 1 ? "it" : "them"} too` : "",
    other === undefined ? "" : errorText(other),
  ];
  throw new Error(`${errors.length} of ${all.length} conversations could not be ${done}: ${why.filter(Boolean).join(". ")}`);
}

const discardKey = (id: string) => `draft ${id}`;
/**
 * Removes the record of a chat that held only a draft. The chat itself stays open, empty, and can be saved again.
 * The discard wins over every earlier save of it. If it fails, it is shown and tried again. The store refuses that
 * once anybody has written the chat since, or another window has it open, and then the discard is over.
 * Of a refused chat it is the copy that goes. Gives the id of the record that is gone, or will be once it succeeds.
 */
export async function discardDraftSessionRecord(sessionId: string): Promise<string | null> {
  forgetUnsaved(sessionId);
  // A save from before may still be refused, and would then put the draft into a copy.
  noteCopiedUpTo(sessionId, ageOf(laterThanAll()));
  let target: string | undefined;
  let gone = true;
  let known: number | undefined;
  let written: number | undefined;
  const remove = async (): Promise<void> => {
    try {
      await enqueueSessionWrite(sessionId, async () => {
        // As it is once the saves before the discard are through.
        target ??= refusedChat(sessionId)?.copyId ?? sessionId;
        const copy = target !== sessionId;
        const own = ownWrites.get(target) ?? 0;
        if (copy && own === 0) return void (gone = false);
        known ??= (copy ? copyWrites : knownWrites).get(target) ?? 0;
        written ??= own;
        // Nothing written here since: a write the store has and this window does not know of is of the draft.
        const only = { known, ownBefore: own === written };
        const deleted = await invoke<DeletedChat>("session_delete", { sessionId: target, imagePaths: [], only });
        anteSavedBlocks.delete(target);
        if (!copy) return noteWrites(sessionId, deleted);
        // What is written here next goes into a copy of its own.
        leaveCopy(target);
        forgetCopied(sessionId);
        forgetCopyNote(target);
      });
      clearSaveFailure(discardKey(sessionId));
    } catch (error) {
      if (refusedByStore(error)) {
        gone = false;
        clearSaveFailure(discardKey(sessionId));
      } else saveFailed(discardKey(sessionId), error, remove);
    }
  };
  await remove();
  return gone ? (target ?? sessionId) : null;
}

/** Renames a chat that is not open. What is unsaved of it here is saved with the title; otherwise only the title is written. */
export async function renameClosedChat(sessionId: string, title: string): Promise<void> {
  await changeClosedChat(sessionId, { title }, () => invoke<void>("session_set_title", { sessionId, title }));
}

/** Lists a hidden chat that is not open in the sidebar again. */
export async function showClosedChat(sessionId: string): Promise<void> {
  await changeClosedChat(sessionId, { sidebarHidden: undefined }, () => invoke<void>("session_show_in_sidebar", { sessionId }));
}

async function changeClosedChat(id: string, change: Partial<Session>, write: () => Promise<void>): Promise<void> {
  leaveCopy(id);
  const held = isSaveRefused(id) ? undefined : unsavedChat(id);
  if (held) {
    const changed = { ...held, ...change };
    await saveChat(changed).catch((error: unknown) => {
      // It is said not to be changed, so the next save must not change it after all.
      if (unsavedChat(id) === changed) holdUnsaved({ ...held });
      throw error;
    });
  }
  else await enqueueSessionWrite(id, write);
}

export async function setSessionArchived(
  sessionId: string,
  archived: boolean,
  /** With this project: not when it is in another one by now. */
  folder?: string,
): Promise<void> {
  await enqueueSessionWrite(sessionId, () =>
    invoke<unknown>("session_set_archived", { sessionId, archived, ...(folder === undefined ? {} : { folder }) }),
  );
}

export async function setSessionPinned(
  sessionId: string,
  pinned: boolean,
): Promise<void> {
  await invoke<void>("session_set_pinned", { sessionId, pinned });
}

export async function setSessionLinkedWorkItem(
  sessionId: string,
  value: LinkedWorkItem | undefined,
): Promise<void> {
  const linkedWorkItem = sanitizeLinkedWorkItem(value);
  await enqueueSessionWrite(sessionId, () =>
    invoke<void>("session_set_linked_work_item", {
      sessionId,
      linkedWorkItem: linkedWorkItem ?? null,
    }),
  );
}

/** Drain pending saves before a worktree removal changes stored session context. */
export async function flushSessionWrites(): Promise<void> {
  await Promise.all([...sessionWriteQueues.values()]);
}

/**
 * `session_set_in_flight` runs off the main thread, so two replaces could
 * otherwise land in either order and restore a stale busy snapshot.
 */
let inFlightWrite: Promise<unknown> = Promise.resolve();

/** The saved workspace could not be read: what this window has is not to replace it. */
let workspaceUnread = false;

export function holdWorkspaceSaves(): void {
  workspaceUnread = true;
}

export async function replaceInFlightSessions(
  refs: { sessionId: string; cwd: string }[],
): Promise<void> {
  if (workspaceUnread) return;
  const run = inFlightWrite
    .catch(() => undefined)
    .then(() =>
      invoke("session_set_in_flight", {
        sessions: refs.map((ref) => ({
          sessionId: ref.sessionId,
          cwd: normalizeProjectPath(ref.cwd),
        })),
      }),
    );
  inFlightWrite = run;
  await run;
}

export type BootRecords = {
  /** Opened beside a live window: it adopts nothing from the last run. */
  fresh: boolean;
  /** Saved workspaces to reopen, the main one first. */
  snapshots: unknown[];
  /** Turns the last run left unfinished. */
  inFlight: { sessionId: string; cwd: string }[];
  /** Saved windows that are damaged. A copy of each is kept. */
  damaged?: number;
};

/** Read-only, so a reload during boot cannot lose the only copy. */
export async function loadBootRecords(): Promise<BootRecords> {
  const records = await invoke<BootRecords | null>("workspace_boot");
  return {
    fresh: records?.fresh === true,
    snapshots: Array.isArray(records?.snapshots) ? records.snapshots : [],
    inFlight: Array.isArray(records?.inFlight) ? records.inFlight : [],
    damaged: Number(records?.damaged) || 0,
  };
}

export const keepDamagedSnapshot = (snapshot: unknown) => invoke<void>("workspace_keep_damaged", { snapshot });

/** Destructive: the first window to boot after a quit owns these chats. */
export async function takeInFlightSessions(): Promise<
  { sessionId: string; cwd: string }[]
> {
  const rows = await invoke<{ sessionId: string; cwd: string }[]>(
    "session_take_in_flight",
  );
  return Array.isArray(rows) ? rows : [];
}

/**
 * `workspace_set_snapshot` runs off the main thread, so two saves could
 * otherwise finish out of order and keep an older layout.
 */
let workspaceWrite: Promise<unknown> = Promise.resolve();

export async function saveWorkspaceSnapshot(snapshot: unknown): Promise<void> {
  if (workspaceUnread) return;
  const run = workspaceWrite
    .catch(() => undefined)
    .then(() => invoke("workspace_set_snapshot", { snapshot }));
  workspaceWrite = run;
  await run;
}

function sanitizeBlock(
  block: Block,
  options?: { hydrate?: boolean },
): Block | null {
  if (options?.hydrate) block = upgradeStoredFields(block);
  const next: Block = {
    id: block.id,
    role: block.role,
    text: block.text,
  };
  if (block.attachments?.length) {
    next.attachments = block.attachments.map(persistableAttachment);
  }
  const image = sanitizeGeneratedImage(block.image);
  if (block.role === "image" && !image) return null;
  if (image) next.image = image;
  if (block.startedAt != null) next.startedAt = block.startedAt;
  if (block.durationMs != null) next.durationMs = block.durationMs;
  if (
    (block.role === "assistant" || block.role === "approval") &&
    typeof block.anteHabit?.id === "string" &&
    block.anteHabit.id.trim() &&
    typeof block.anteHabit.name === "string" &&
    block.anteHabit.name.trim() &&
    typeof block.anteHabit.at === "number" &&
    Number.isFinite(block.anteHabit.at)
  ) {
    next.anteHabit = {
      id: block.anteHabit.id,
      name: block.anteHabit.name,
      at: block.anteHabit.at,
    };
  }
  if (block.role === "user" && typeof block.sentAt === "number")
    next.sentAt = block.sentAt;
  const turnModel = sanitizeTurnModel(block.turnModel);
  if (block.role === "user" && turnModel) next.turnModel = turnModel;
  if (block.role === "user" && block.draft) next.draft = true;
  if (block.role === "user" && block.operatorAccess) next.operatorAccess = true;
  if (block.role === "user" && block.cutShort === true) next.cutShort = true;
  if (block.role === "user" && block.continues === true) next.continues = true;
  // An app request came from an agent or from a phone, whose IDs name the device. One saved without the mark
  // is from an older version: an agent's, unless it came from a phone. What is typed here has no request ID.
  if (block.role === "user") {
    const request = isPersistableRequestId(block.appRequestId);
    if (block.verbatim === true || (request && options?.hydrate && block.verbatim === undefined && !commandDevice(block.appRequestId))) next.verbatim = true;
    else if (request) next.verbatim = false;
  }
  if (
    block.role === "user" &&
    ["default", "plan", "build", "orchestrate"].includes(block.intent ?? "")
  )
    next.intent = block.intent;
  if (block.role === "user" && isPersistableId(block.planBlockId ?? "")) next.planBlockId = block.planBlockId;
  const delegate = block.role === "user" ? sanitizeDelegate(block.delegate) : undefined;
  if (delegate) next.delegate = delegate;
  const handoffCard = block.role === "user" ? sanitizeHandoffCard(block.handoffCard) : undefined;
  if (handoffCard) next.handoffCard = handoffCard;
  if (
    block.role === "user" &&
    isPersistableRequestId(block.appRequestId)
  )
    next.appRequestId = block.appRequestId;
  if (block.role === "user" && (block.origin === "phone" || block.origin === "desktop")) next.origin = block.origin;
  if (next.origin === "phone" && block.shownMode !== undefined) next.shownMode = asShownMode(block.shownMode);
  if (
    block.role === "user" &&
    typeof block.providerTurnId === "string" &&
    isPersistableId(block.providerTurnId)
  )
    next.providerTurnId = block.providerTurnId;
  if (
    block.role === "user" &&
    typeof block.orchestrationLeadId === "string" &&
    isPersistableId(block.orchestrationLeadId)
  )
    next.orchestrationLeadId = block.orchestrationLeadId;
  // Without this the transcript would show the app's orchestration turns as
  // the user's own after a reload.
  if (block.role === "user" && block.internal) next.internal = true;
  const completion = sanitizeAnteSessionCompletion(block.anteSessionCompletion);
  if (block.role === "user" && block.internal && completion)
    next.anteSessionCompletion = completion;
  const spawned = sanitizeAnteSpawnedSessions(block.anteSpawnedSessions);
  if (block.role === "user" && spawned.length)
    next.anteSpawnedSessions = spawned;
  const turnMetrics = sanitizeTurnMetrics(block.turnMetrics);
  if (block.role === "user" && turnMetrics) next.turnMetrics = turnMetrics;
  if (block.tool) next.tool = block.tool;
  if (block.approval?.decided) {
    next.approval = {
      requestId: block.approval.requestId,
      decided: block.approval.decided,
    };
  } else if (block.approval && !block.approval.decided) {
    // Drop stale live approval prompts; request ids don't survive restarts.
    if (block.role === "approval") return null;
  }
  const agentRun = sanitizeAgentRun(block.agentRun);
  if (agentRun) next.agentRun = agentRun;
  const taskList = sanitizeTaskList(block.taskList);
  if (taskList) next.taskList = taskList;
  else if (block.role === "tasks") return null;
  const plan = sanitizePlan(block.plan, block.text);
  if (block.orchestration)
    next.orchestration = restoreOrchestrationProposal(block.orchestration);
  if (plan) next.plan = plan;
  else if (block.role === "plan") {
    next.plan = { status: "ready", originalText: block.text };
  }
  const handoff = sanitizeHandoff(block.handoff);
  if (handoff) next.handoff = handoff;
  else if (block.role === "handoff") return null;
  const secondOpinion = sanitizeSecondOpinion(block.secondOpinion);
  if (secondOpinion) next.secondOpinion = secondOpinion;
  if (block.role === "user") {
    const btwThreads = sanitizeBtwThreads(
      block.btwThreads,
      options?.hydrate === true,
    );
    if (btwThreads) next.btwThreads = btwThreads;
  }
  const noteCard = sanitizeNoteCard(block.noteCard);
  if (noteCard) next.noteCard = { ...noteCard, ...(typeof block.noteCard?.body === "string" ? { body: block.noteCard.body } : {}) };
  if (Array.isArray(block.artifactCards)) {
    const cards = block.artifactCards.flatMap((card) => {
      if (
        !card ||
        !ARTIFACT_KINDS.includes(card.kind) ||
        typeof card.id !== "string" ||
        !isPersistableId(card.id) ||
        typeof card.title !== "string" ||
        !card.title.trim()
      )
        return [];
      return [
        {
          id: card.id,
          kind: card.kind,
          title: card.title.slice(0, 200),
          ...(typeof card.summary === "string" && card.summary.trim()
            ? { summary: card.summary.slice(0, 280) }
            : {}),
        },
      ];
    });
    if (cards.length) next.artifactCards = cards;
  }
  if (
    block.role === "user" &&
    typeof block.ciContext === "string" &&
    block.ciContext
  ) {
    next.ciContext = block.ciContext;
  }
  // Interjection chrome survives restarts only on system blocks; a malformed
  // payload keeps the ordinary system row rather than losing its body.
  if (block.role === "system") {
    const interjection = sanitizeInterjection(block.interjection);
    if (interjection) next.interjection = interjection;
    if (block.notice === "error" || block.notice === "interrupt") {
      next.notice = block.notice;
    }
    // Any other is about an agent of the run before.
    if (block.notice === "interrupt" && block.interrupted) next.interrupted = { reconnected: true };
  }
  return next;
}

function sanitizeNestedId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id.length > 256 || /[\u0000-\u001f]/.test(id)) return undefined;
  return id;
}
function sanitizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const safeKey = sanitizeNestedId(key);
    const safeValue = sanitizeNestedId(raw);
    if (safeKey && safeValue) next[safeKey] = safeValue;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function sanitizeTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function sanitizeBtwMessage(value: unknown, hydrate: boolean): BtwMessage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const id = sanitizeNestedId(record.id);
  const text = typeof record.text === "string" ? record.text : undefined;
  const createdAt = sanitizeTimestamp(record.createdAt);
  const role =
    record.role === "user" || record.role === "assistant"
      ? record.role
      : undefined;
  if (!id || text == null || createdAt == null || !role) return undefined;
  const blocks = Array.isArray(record.blocks)
    ? record.blocks.flatMap((block) => {
        const next = sanitizeBlock(block as Block, { hydrate });
        return next ? [next] : [];
      })
    : [];
  return {
    id,
    role,
    text,
    createdAt,
    ...(blocks.length > 0 ? { blocks } : {}),
  };
}

function sanitizeBtwThreads(
  value: unknown,
  hydrate: boolean,
): BtwThread[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const threads = value.flatMap((entry): BtwThread[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }
    const record = entry as Record<string, unknown>;
    const id = sanitizeNestedId(record.id);
    const sourceEndBlockId = sanitizeNestedId(record.sourceEndBlockId);
    const createdAt = sanitizeTimestamp(record.createdAt);
    const updatedAt = sanitizeTimestamp(record.updatedAt);
    const status =
      record.status === "running" ||
      record.status === "ready" ||
      record.status === "error"
        ? record.status
        : undefined;
    const messages = Array.isArray(record.messages)
      ? record.messages.flatMap((message) => {
          const next = sanitizeBtwMessage(message, hydrate);
          return next ? [next] : [];
        })
      : [];
    if (
      !id ||
      !sourceEndBlockId ||
      createdAt == null ||
      updatedAt == null ||
      !status ||
      messages.length === 0
    ) {
      return [];
    }
    const error = typeof record.error === "string" ? record.error.trim() : "";
    const model = typeof record.model === "string" ? record.model.trim() : "";
    const harness =
      typeof record.harness === "string" &&
      record.harness.trim() &&
      HARNESSES.includes(record.harness as HarnessId)
        ? (record.harness as HarnessId)
        : undefined;
    const modelSettings = sanitizeStringRecord(record.modelSettings);
    const providerThreadId = sanitizeNestedId(record.providerThreadId);
    const interrupted = hydrate && status === "running";
    return [
      {
        id,
        sourceEndBlockId,
        createdAt,
        updatedAt,
        status: interrupted ? "error" : status,
        messages,
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
        ...(modelSettings ? { modelSettings } : {}),
        ...(providerThreadId ? { providerThreadId } : {}),
        ...(interrupted
          ? {
              error:
                error ||
                "This by-the-way request was interrupted before reload.",
            }
          : error
            ? { error }
            : {}),
      },
    ];
  });
  return threads.length > 0 ? threads : undefined;
}

function sanitizeGeneratedImage(
  value: unknown,
): GeneratedImageMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const path = typeof record.path === "string" ? record.path.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const mimeType =
    typeof record.mimeType === "string" ? record.mimeType.trim() : "";
  const size = record.size;
  if (
    !path ||
    !name ||
    !mimeType.startsWith("image/") ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    return undefined;
  }
  const alt = typeof record.alt === "string" ? record.alt.trim() : "";
  return {
    path,
    name,
    mimeType,
    size,
    ...(alt ? { alt } : {}),
  };
}

function sanitizeTurnMetrics(value: unknown): TurnMetrics | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const number = (key: keyof TurnMetrics): number | undefined => {
    const candidate = rec[key];
    return typeof candidate === "number" &&
      Number.isFinite(candidate) &&
      candidate >= 0
      ? candidate
      : undefined;
  };
  const metrics: TurnMetrics = {
    ...(number("inputTokens") != null
      ? { inputTokens: number("inputTokens") }
      : {}),
    ...(number("outputTokens") != null
      ? { outputTokens: number("outputTokens") }
      : {}),
    ...(number("cacheReadTokens") != null
      ? { cacheReadTokens: number("cacheReadTokens") }
      : {}),
    ...(number("cacheWriteTokens") != null
      ? { cacheWriteTokens: number("cacheWriteTokens") }
      : {}),
    ...(number("cacheHitPercent") != null
      ? { cacheHitPercent: number("cacheHitPercent") }
      : {}),
  };
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function sanitizeTurnModel(value: unknown): TurnModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const harness = record.harness;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (
    typeof harness !== "string" ||
    !HARNESSES.includes(harness as HarnessId) ||
    !id ||
    !name
  ) {
    return undefined;
  }
  return { harness: harness as HarnessId, id, name };
}

function sanitizeInterjection(
  value: Block["interjection"],
): InterjectionMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const customType =
    typeof record.customType === "string" ? record.customType.trim() : "";
  if (!customType) return undefined;
  const severity = record.severity;
  return {
    customType,
    ...(severity === "nit" || severity === "concern" || severity === "blocker"
      ? { severity }
      : {}),
  };
}

function sanitizePlan(value: unknown, text: string): PlanBlockMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const status = record.status;
  if (
    status !== "streaming" &&
    status !== "ready" &&
    status !== "building" &&
    status !== "built"
  ) {
    return null;
  }
  const key = typeof record.key === "string" ? record.key.trim() : "";
  const originalText =
    typeof record.originalText === "string" ? record.originalText : text;
  const approvedText =
    typeof record.approvedText === "string" ? record.approvedText : "";
  return {
    ...(key ? { key } : {}),
    // A restarted app cannot still be executing this approval.
    status: status === "streaming" || status === "building" ? "ready" : status,
    ...(originalText ? { originalText } : {}),
    ...(approvedText ? { approvedText } : {}),
    ...(record.edited === true ? { edited: true } : {}),
  };
}

/**
 * How much of a delegated run's trail a saved session keeps. Reopening a
 * session is for reading what the subagent concluded, not for replaying every
 * call it made, and a long run would otherwise dominate the snapshot.
 */
const PERSISTED_AGENT_STEPS = 100;

function sanitizeAgentRun(value: unknown): AgentRunMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.steps)) return null;
  const steps = record.steps.flatMap((entry): AgentStep[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    const kind = row.kind;
    if (
      !id ||
      (kind !== "tool" && kind !== "message" && kind !== "reasoning")
    ) {
      return [];
    }
    const text = typeof row.text === "string" ? row.text : "";
    return [
      {
        id,
        kind,
        text,
        ...(typeof row.toolKind === "string" ? { toolKind: row.toolKind } : {}),
        ...(typeof row.status === "string" ? { status: row.status } : {}),
        ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
        ...(row.detailOmitted === true && typeof row.detail !== "string"
          ? { detailOmitted: true }
          : {}),
        ...(row.preview && typeof row.preview === "object"
          ? { preview: row.preview as AgentStep["preview"] }
          : {}),
      },
    ];
  });
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name && steps.length === 0) return null;
  return {
    name: name || "Subagent",
    ...(typeof record.model === "string" && record.model.trim()
      ? { model: record.model.trim() }
      : {}),
    ...(typeof record.agentType === "string" && record.agentType.trim()
      ? { agentType: record.agentType.trim() }
      : {}),
    steps: steps.slice(-PERSISTED_AGENT_STEPS),
  };
}

function sanitizeTaskList(value: unknown): TaskListMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.items)) return null;
  const items = record.items.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const text = typeof row.text === "string" ? row.text.trim() : "";
    const status = row.status;
    if (
      !text ||
      (status !== "pending" &&
        status !== "in_progress" &&
        status !== "completed" &&
        status !== "cancelled")
    ) {
      return [];
    }
    const id =
      typeof row.id === "string"
        ? row.id.trim()
        : typeof row.id === "number" && Number.isFinite(row.id)
          ? String(row.id)
          : "";
    return [
      { ...(id ? { id } : {}), text, status },
    ] satisfies TaskListMeta["items"];
  });
  if (items.length === 0) return null;
  const key = typeof record.key === "string" ? record.key.trim() : "";
  const providerSessionId =
    typeof record.providerSessionId === "string"
      ? record.providerSessionId.trim()
      : "";
  const explanation =
    typeof record.explanation === "string" ? record.explanation.trim() : "";
  return {
    ...(key ? { key } : {}),
    ...(providerSessionId ? { providerSessionId } : {}),
    ...(explanation ? { explanation } : {}),
    items,
  };
}

function normalizeSummary(summary: SessionSummary): SessionSummary {
  const linkedWorkItem = sanitizeLinkedWorkItem(summary.linkedWorkItem);
  return {
    ...summary,
    harness: asHarness(summary.harness),
    runtimeMode: asRuntimeMode(summary.runtimeMode),
    ...(summary.providerSessionId
      ? { providerSessionId: summary.providerSessionId }
      : {}),
    ...(summary.branch ? { branch: summary.branch } : {}),
    ...(summary.repo ? { repo: summary.repo } : {}),
    additions: summary.additions ?? 0,
    deletions: summary.deletions ?? 0,
    archived: summary.archived || undefined,
    pinned: summary.pinned || undefined,
    draft: summary.draft || undefined,
    sidebarHidden: summary.sidebarHidden === true || undefined,
    linkedWorkItem,
    ...(typeof summary.automationId === "string" &&
    isPersistableId(summary.automationId)
      ? { automationId: summary.automationId }
      : {}),
  };
}

function recordToSession(record: SessionRecord): Session {
  record = upgradeStoredFields(record);
  const blocks = Array.isArray(record.blocks)
    ? record.blocks
        .map((block) => sanitizeBlock(block, { hydrate: true }))
        .filter((block): block is Block => block != null)
    : [];
  const linkedWorkItem = sanitizeLinkedWorkItem(record.linkedWorkItem);
  const queuedMessages = sanitizeQueuedMessages(record.queuedMessages, true);
  return {
    id: record.id,
    sidebarHidden: record.sidebarHidden === true || undefined,
    cwd: record.cwd,
    harness: asHarness(record.harness),
    model: record.model,
    modelSettings:
      record.modelSettings && typeof record.modelSettings === "object"
        ? record.modelSettings
        : {},
    runtimeMode: asRuntimeMode(record.runtimeMode),
    title: record.title,
    blocks,
    // A restart interrupted the active turn. Let the user resume pending work.
    ...(queuedMessages.length
      ? { queuedMessages, queueStatus: "paused" as const }
      : {}),
    ...(record.anteTranscript ? { anteTranscript: record.anteTranscript } : {}),
    busy: false,
    orchestrationLeadId:
      record.orchestrationLeadId ??
      blocks.find(
        (block) =>
          block.orchestrationLeadId && block.orchestrationLeadId !== record.id,
      )?.orchestrationLeadId,
    ...(record.providerSessionId
      ? { providerSessionId: record.providerSessionId }
      : {}),
    ...(record.providerAccountId
      ? { providerAccountId: record.providerAccountId }
      : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.worktreeCwd ? { worktreeCwd: record.worktreeCwd } : {}),
    ...(record.worktreeRemoved ? { worktreeRemoved: true } : {}),
    ...(linkedWorkItem ? { linkedWorkItem } : {}),
    ...(record.automationId && isPersistableId(record.automationId)
      ? { automationId: record.automationId }
      : {}),
    ...(contextFromRecord(record) ?? {}),
  };
}

/**
 * Last known reading from a stored session. The harness re-reports on the next
 * turn, so this only has to survive until then.
 */
function contextFromRecord(
  record: SessionRecord,
): { context: ContextUsage } | undefined {
  const used = record.contextUsed;
  if (typeof used !== "number" || !Number.isFinite(used) || used <= 0) {
    return undefined;
  }
  const window = record.contextWindow;
  return {
    context:
      typeof window === "number" && Number.isFinite(window) && window > 0
        ? { used, window }
        : { used },
  };
}

function asHarness(value: string): HarnessId {
  return (HARNESSES as string[]).includes(value)
    ? (value as HarnessId)
    : "cursor";
}

const HANDOFF_STATUSES: HandoffStatus[] = ["preparing", "ready"];

function sanitizeHandoff(value: Block["handoff"]): HandoffMeta | undefined {
  if (!value) return undefined;
  if (!(HARNESSES as string[]).includes(value.from)) return undefined;
  if (!(HARNESSES as string[]).includes(value.to)) return undefined;
  if (!HANDOFF_STATUSES.includes(value.status)) return undefined;
  const interrupted = value.status === "preparing";
  return {
    from: value.from,
    to: value.to,
    status: "ready",
    pending: interrupted || !!value.pending,
  };
}

function sanitizeSecondOpinion(
  value: Block["secondOpinion"],
): SecondOpinionMeta | undefined {
  if (!value) return undefined;
  if (!(HARNESSES as string[]).includes(value.from)) return undefined;
  if (!(HARNESSES as string[]).includes(value.to)) return undefined;
  const request =
    typeof value.request === "string" ? value.request.trim().slice(0, 240) : "";
  const files =
    typeof value.files === "number" && Number.isFinite(value.files)
      ? Math.max(0, Math.round(value.files))
      : 0;
  return {
    from: value.from,
    to: value.to,
    ...(request ? { request } : {}),
    ...(files > 0 ? { files } : {}),
    ...(value.kind === "handoff" ? { kind: "handoff" as const } : {}),
    ...(typeof value.prompt === "string" && value.prompt ? { prompt: value.prompt } : {}),
  };
}

function sanitizeDelegate(value: Block["delegate"]): Block["delegate"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { workerBudget, delegateWorker: worker, delegateRules } = value;
  return {
    ...(typeof workerBudget === "number" && Number.isFinite(workerBudget) ? { workerBudget } : {}),
    ...(worker && HARNESSES.includes(worker.harness) && typeof worker.model === "string" && worker.model
      ? { delegateWorker: { harness: worker.harness, model: worker.model, modelSettings: sanitizeStringRecord(worker.modelSettings) ?? {} } }
      : {}),
    ...(typeof delegateRules === "string" && delegateRules ? { delegateRules } : {}),
  };
}

function sanitizeHandoffCard(card: Block["handoffCard"]): Block["handoffCard"] {
  return card && typeof card.brief === "string" && HARNESSES.includes(card.from) && HARNESSES.includes(card.to) ? card : undefined;
}

function sanitizeNoteCard(value: Block["noteCard"]): Block["noteCard"] {
  if (!value || typeof value !== "object") return undefined;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!id) return undefined;
  const slug = typeof value.slug === "string" ? value.slug.trim() : "";
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const sourceCwd =
    typeof value.sourceCwd === "string" ? value.sourceCwd.trim() : "";
  return {
    id,
    slug,
    title,
    ...(sourceCwd ? { sourceCwd } : {}),
  };
}

function asRuntimeMode(value: string): RuntimeMode {
  return (RUNTIME_MODES as string[]).includes(value)
    ? (value as RuntimeMode)
    : "supervised";
}
