import { anteForConversation } from "@/features/connection/anteIdentity";
import { refusalCodeOf } from "../connection/linkError";

/**
 * The phone's durable record of commands it has started but not seen resolved.
 *
 * A reply can be lost (a dropped link, the app killed mid-send). Retrying the
 * same input must reuse the command ID the first attempt used, or the desktop
 * cannot recognise the retry. The ID is written to storage BEFORE the command
 * goes out; if that write fails nothing is sent. The desktop owns
 * deduplication; this only keeps the identity. It is not exactly-once delivery.
 *
 * Layout: ONE storage key per paired desktop, `ante.commandIdentity.v2.<host>`,
 * holding `{ v: 2, host, pending, unknown }`. `unknown` holds every unknown-outcome
 * hold by its request ID, so several holds on one target never overwrite each other
 * (records written keyed by target are re-keyed by request ID when read). Each write replaces the whole
 * value in a single `setItemSync` (one SQLite statement), so every transition
 * (begin, settle, pending -> unknown, release, clear) is atomic: an
 * interruption leaves either the old state or the new one, never neither.
 * Unresolved records never expire by time and are never evicted; when the cap
 * is reached, released (user-resolved) unknown records are compacted first,
 * then new work is refused with an actionable error.
 * No prompt or attachment content is stored: only an input digest, the method,
 * the target ID and the host ID.
 */

export const OUTCOME_UNKNOWN_PREFIX = "Outcome unknown";
/** The commands that hold the next send to their target when their outcome is unknown. */
const RECONCILED_METHODS = new Set(["conversation.send", "session.start"]);
/** Commands that are not sends: Dismiss may forget their records after a warning. */
const NON_SEND_METHODS = new Set([
  "session.configure",
  "session.cancel",
  "session.resumeUsage",
  "session.resumeUsageAtReset",
  "session.answerQuestion",
  "session.keepQuestionOpen",
  "session.rename",
  "session.archive",
  "project.gitAction",
]);
/** Unresolved records (pending sends plus unreleased unknown outcomes) per host. */
export const MAX_UNRESOLVED = 128;
export const COMMAND_IDENTITY_PREFIX = "ante.commandIdentity.v2.";
export const commandIdentityKey = (hostId: string) => `${COMMAND_IDENTITY_PREFIX}${hostId}`;
/** Version-1 keys were not per host. Read once for migration, then removed. */
export const LEGACY_PENDING_KEY = "ante.pendingCommands.v1";
export const LEGACY_UNKNOWN_KEY = "ante.unknownCommands.v1";

export const NOT_SAVED =
  "This message was not sent: the phone could not save its ID, so a retry could run it twice. Free some storage on the phone and try again.";
/** Sent again, it would not go under the ID it went out under before: nothing is sent. */
export const NOT_EXACT =
  "Ante can't send it again under its first ID, so it could run twice.";
export const TOO_MANY_UNRESOLVED =
  "Too many unresolved sends; check them first. Open the conversations marked \"Check what happened\", or retry the sends that did not get an answer.";

/** One storage slot. `read` and `write` may throw. */
export type PendingStore = {
  read(): string | null;
  write(value: string): void;
};
export type LegacyStore = { read(key: string): string | null; remove(key: string): void };

export type CommandMethod = string;
export type PendingEntry = {
  /** The command ID the desktop sees. */
  id: string;
  deviceId?: string;
  method: CommandMethod;
  /** Conversation or project the command targets, if any. */
  targetId?: string;
  at: number;
  /** An attempt with this ID had an indeterminate answer (no reply, a dropped link, "outcome
   *  unknown"): a later refusal code no longer settles it (RC2-F1b). */
  uncertain?: true;
};

export class CommandIdentityError extends Error {
  constructor(message: string, readonly reason: "notSaved" | "full" | "unreadable" | "pairingChanged" | "held" | "notRun" | "notExact" | "changeNotMade" | "questionChanged" | "notAgreed" | "notConnected") {
    super(message);
    this.name = "CommandIdentityError";
  }
}

/** A cheap 53-bit hash (cyrb53): the digest stands for the input without storing
 *  it (attachments can be large). A collision only makes the desktop refuse the
 *  ID as "used with different input", which is safe. */
export function inputDigest(signature: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < signature.length; index++) {
    const code = signature.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}.${signature.length}`;
}

/**
 * Whether the DESKTOP answered that this command did not run (N1). An allow-list: only a refusal
 * code the desktop itself sent (`LinkError` with origin "desktop"; HOST_EXECUTION_CONTRACT.md
 * "Refusal codes") counts. Everything else keeps the command's ID: the link's own failures
 * ("timed out", "connection lost: …", "closed by peer: …"), the phone's "Not confirmed",
 * "Outcome unknown", "still handling", untagged errors and every error from an older desktop,
 * which sends no codes (its records then stay until reconciled or dismissed).
 *
 * A code describes THIS request only. Once an attempt with the ID was indeterminate, a later
 * refusal (busy, no window, access off) says nothing about the first attempt, so the record is
 * settled only by success, a replay or `command.status` (`createCommandIdentity.settleRefused`).
 */
export function isDefinitiveRefusal(reason: unknown): boolean {
  if (reason instanceof CommandIdentityError) return false;
  const code = refusalCodeOf(reason);
  // `unavailable` (access off, not paired, busy, no window) is about THIS attempt only: it never
  // settles a record (RC3-F1). Such a record stays pending until a success, a check, or Dismiss.
  return code !== null && code !== "unavailable";
}

/**
 * Whether the desktop refused THIS attempt before running it: a refusal code, or `unavailable` (busy,
 * no window, access off) on a command's first attempt, which nothing before it could have run.
 */
export const refusedNow = (reason: unknown, firstAttempt: boolean) =>
  isDefinitiveRefusal(reason) || (firstAttempt && !(reason instanceof CommandIdentityError) && refusalCodeOf(reason) === "unavailable");

/**
 * A refusal that settled a command, as the person is told it: a first attempt the desktop could not
 * take (`unavailable`) did not happen, so it reads as not sent rather than not confirmed.
 */
export function refusedAttempt(reason: unknown): unknown {
  if (isDefinitiveRefusal(reason) || refusalCodeOf(reason) !== "unavailable") return reason;
  return new CommandIdentityError(reason instanceof Error ? reason.message : String(reason), "notRun");
}

export const DISMISS_WARNING =
  "Dismiss forgets these commands' IDs. Repeating a command can run it twice. Check Ante Desktop or Ante Box first if you are not sure.";

/** Whether the desktop answered that it cannot say what became of a command. */
export function isOutcomeUnknown(reason: unknown): boolean {
  return reason instanceof Error && reason.message.startsWith(OUTCOME_UNKNOWN_PREFIX);
}


/**
 * Commands the desktop answered "Outcome unknown" for. Clearing the pending ID (above) means a
 * new send is a new command, which the desktop cannot recognise as a repeat: if the first did
 * run, sending again does the work twice. So the unknown command is kept here, the next send to
 * the same conversation is held back, and the user is offered "Check what happened"
 * (`command.status` with the ORIGINAL request ID) before "Send again".
 *
 * Keyed by the conversation, or `project:<id>` for a new session, inside the host's ledger
 * (`createCommandIdentity`). Only IDs and where the command went are kept, never its text.
 */
export const CHECK_BEFORE_SENDING =
  "An earlier message may have arrived. Tap “Check what happened” before sending again.";

export type UnknownCommand = {
  requestId: string;
  deviceId?: string;
  method: "conversation.send" | "session.start";
  conversationId?: string;
  projectId?: string;
  at: number;
  /** The user checked and may send again (or chose to after a check that could not settle it). */
  released?: boolean;
};
/** Where the command's turn stands on the desktop (`commandEvidence` in its mobileCommandStatus.ts). */
export type CommandStage =
  | "received"
  | "queued"
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted"
  | "incomplete";
/** The desktop's answer to `command.status` (`reconcile_report` in its `mobile_access/ledger.rs`). */
export type CommandStatus = {
  requestId: string;
  ledger: "none" | "accepted" | "dispatched" | "unknown" | "completed" | "expired";
  inFlight: boolean;
  /** Absent from an older desktop. */
  stage?: CommandStage | null;
  evidence: {
    found: boolean;
    where: "turn" | "queued" | "session" | null;
    sessionId: string | null;
    busy: boolean;
    latestTurnIsThis: boolean;
    stage?: CommandStage | null;
    executed?: boolean;
  } | null;
  verdict: "ran" | "inProgress" | "failed" | "received" | "notRun" | "noTrace" | "unknown";
};
/** What the phone offers after a check. Only `ran` clears the hold and only `sendAgain` releases it. */
export type NextStep =
  /** It ran and its end was recorded: sending again would do it twice. Nothing to send. */
  | { kind: "ran"; message: string; sessionId: string | null }
  /** It is queued, starting, running or waiting for an approval: check again later. */
  | { kind: "wait"; message: string }
  /** It never reached a window, or its turn's recorded ending was a failure: may send again. */
  | { kind: "sendAgain"; message: string }
  /** The desktop has no trace or cannot tell: the user decides, knowing that. */
  | { kind: "confirm"; message: string }
  /** Only the desktop can settle it (a receipt with no sign it ran, or no check possible from
   *  here). The user may release the hold after looking there. */
  | { kind: "desktop"; message: string };

const CHECK_CONVERSATION = "Check the conversation for results before sending again. Repeating the message could run it twice.";
export const MANUAL_CHECK: NextStep = { kind: "desktop", message: `Delivery status is unavailable. ${CHECK_CONVERSATION}` };

export function nextStep(status: CommandStatus): NextStep {
  const stage = status.stage ?? status.evidence?.stage ?? null;
  const sessionId = status.evidence?.sessionId ?? null;
  switch (status.verdict) {
    case "ran":
      // An older desktop said "ran" for any record of the message, executed or not.
      if (stage !== "completed")
        return { kind: "desktop", message: `It was received. ${CHECK_CONVERSATION}` };
      return { kind: "ran", message: "It finished. No need to send it again.", sessionId };
    case "inProgress":
      switch (stage) {
        case "queued":
          return { kind: "wait", message: "It is queued behind the current turn. No need to send it again." };
        case "starting":
          return { kind: "wait", message: "The agent is starting. Check again in a moment." };
        case "running":
          return { kind: "wait", message: "It is running. Check again in a moment." };
        case "waiting_approval":
          return { kind: "wait", message: "It is waiting for approval." };
        default:
          return { kind: "wait", message: "It is still in progress. Check again in a moment." };
      }
    case "failed":
      return {
        kind: "sendAgain",
        message: stage === "interrupted"
          ? "It was interrupted. Check the conversation for partial results before sending again."
          : "It failed. Check the conversation for partial results before sending again.",
      };
    case "received":
      return {
        kind: "desktop",
        message: stage === "incomplete"
          ? `It started, but there is no record of it finishing. ${CHECK_CONVERSATION}`
          : `It was received, but there is no sign it started running. ${CHECK_CONVERSATION}`,
      };
    case "notRun":
      return { kind: "sendAgain", message: "It never started. You can send it again." };
    case "noTrace":
      return {
        kind: "confirm",
        message: `There is no record of this message. ${CHECK_CONVERSATION}`,
      };
    default:
      return {
        kind: "confirm",
        message: `The outcome is unknown. ${CHECK_CONVERSATION}`,
      };
  }
}

/**
 * What a status answer proves about the send or start: `arrived` once the desktop recorded that it took
 * it, or checked and found it (a send, in its conversation) at any stage: it is there and can't be lost.
 * `notRun` once it never ran and never will under its ID. Else nothing: one only on its way to a
 * window may still be refused there. The one reading of a status answer for the copies kept on the phone.
 */
export type Proof = "arrived" | "notRun";
export function proofOf(status: CommandStatus, conversationId?: string): Proof | null {
  if (status.verdict === "notRun") return reconcileAction(status) === "settle" && !status.inFlight ? "notRun" : null;
  // Found in another conversation: not this send. For an Ante's chat the desktop names the
  // session underneath, having looked only in that chat.
  const { found, sessionId } = status.evidence ?? {};
  if (found && conversationId && anteForConversation(conversationId) === undefined && sessionId && sessionId !== conversationId) return null;
  // A completed record is the desktop's receipt: it accepted the message, whether or not it could look for it.
  return found || (status.ledger === "completed" && !status.inFlight) ? "arrived" : null;
}

/**
 * A check the desktop refused. Over the local network `command.status` is not served
 * (OPERATOR_LINK_CONTRACT.md, "Checking a command over LAN"): the phone points to the desktop and
 * keeps the next send held back until the user has looked there. Null: an ordinary error.
 */
export function checkRefusedStep(reason: unknown, conversationTitle?: string | null): NextStep | null {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (/unsupported phone method|unknown method command\.status|does not support command\.status/i.test(message)) return MANUAL_CHECK;
  if (!/requires tailscale|tailscale_required/i.test(message)) return null;
  const where = conversationTitle ? `"${conversationTitle}"` : "this conversation";
  return {
    kind: "desktop",
    message: `This phone can't check over the local network. Connect via Tailscale or check ${where} on Ante Desktop or Ante Box before sending again.`,
  };
}

export function unknownKey(command: Pick<UnknownCommand, "conversationId" | "projectId">): string {
  return command.conversationId ?? `project:${command.projectId ?? ""}`;
}

type State = { v: 2; host: string; pending: Record<string, PendingEntry>; unknown: Record<string, UnknownCommand> };

const isPending = (entry: unknown): entry is PendingEntry =>
  !!entry && typeof (entry as PendingEntry).id === "string" && typeof (entry as PendingEntry).at === "number";
const isUnknown = (entry: unknown): entry is UnknownCommand =>
  !!entry && typeof (entry as UnknownCommand).requestId === "string" && typeof (entry as UnknownCommand).at === "number";

function parse(raw: string | null, host: string): State {
  const state: State = { v: 2, host, pending: {}, unknown: {} };
  if (!raw) return state;
  let parsed: Partial<State>;
  try {
    parsed = JSON.parse(raw) as Partial<State>;
  } catch {
    // Corrupt beyond reading: nothing in it can be recovered either way.
    return state;
  }
  // A record written for another desktop never applies here.
  if (parsed?.host !== host) return state;
  for (const [key, entry] of Object.entries(parsed.pending ?? {})) if (isPending(entry)) state.pending[key] = entry;
  // Keyed by request ID. An older layout keyed holds by target; re-keying keeps every one.
  for (const entry of Object.values(parsed.unknown ?? {})) if (isUnknown(entry)) state.unknown[entry.requestId] = entry;
  return state;
}

/** The holds on one target (`unknownKey`), oldest first. */
const holdsOn = (state: State, key: string): UnknownCommand[] =>
  Object.values(state.unknown)
    .filter((entry) => unknownKey(entry) === key)
    .sort((a, b) => a.at - b.at);

/** The hold a target shows: its oldest unreleased one (it must be checked first), else the
 *  newest released one (kept for display). */
const shownHold = (state: State, key: string): UnknownCommand | undefined => {
  const holds = holdsOn(state, key);
  return holds.find((entry) => !entry.released) ?? holds.filter((entry) => entry.released).at(-1);
};

const unresolved = (state: State) =>
  Object.keys(state.pending).length + Object.values(state.unknown).filter((entry) => !entry.released).length;

/**
 * The command identity ledger for ONE paired desktop (`hostId`, the pairing
 * fingerprint). Records for another host are never read, matched or blocked on.
 */
export function createCommandIdentity(
  store: PendingStore,
  hostId: string,
  makeId: () => string,
  now: () => number = Date.now,
  legacy?: LegacyStore,
  deviceId?: string,
) {
  let state: State | null = null;
  const write = (next: State) => store.write(JSON.stringify(next));
  /** Throws if storage cannot be read: an unread ledger cannot vouch for an ID. */
  const load = (): State => {
    if (state) return state;
    let raw: string | null;
    try {
      raw = store.read();
    } catch {
      throw new CommandIdentityError(NOT_SAVED, "unreadable");
    }
    const loaded = parse(raw, hostId);
    // A record from storage was begun by an earlier run of the app, which may have been killed
    // after the send went out: its outcome is uncertain. No refusal code settles it; only a
    // success, a replay or `command.status` (M1).
    if (legacy) migrate(loaded, legacy);
    // The desktop deduplicates by enrollment as well as request ID. A new
    // enrollment cannot safely replay or check an older enrollment's work.
    for (const [digest, entry] of Object.entries(loaded.pending)) {
      entry.uncertain = true;
      if (entry.deviceId === deviceId) continue;
      const command = barrierFor(entry);
      if (!command) continue;
      loaded.unknown[entry.id] = { ...command, at: entry.at };
      delete loaded.pending[digest];
    }
    state = loaded;
    return state;
  };
  /** Version-1 records had no host. They are adopted by the desktop paired now
   *  (the only one v1 could talk to), written here first, then the old keys removed. */
  const migrate = (target: State, old: LegacyStore) => {
    try {
      const pending = JSON.parse(old.read(LEGACY_PENDING_KEY) ?? "{}") as Record<string, { id?: unknown; at?: unknown }>;
      const unknown = JSON.parse(old.read(LEGACY_UNKNOWN_KEY) ?? "{}") as Record<string, unknown>;
      let moved = false;
      for (const [key, entry] of Object.entries(pending))
        if (isPending({ ...entry, method: "" }) && !target.pending[key]) {
          target.pending[key] = { id: entry.id as string, method: "", at: entry.at as number };
          moved = true;
        }
      for (const [key, entry] of Object.entries(unknown))
        if (isUnknown(entry) && !target.unknown[key]) {
          target.unknown[key] = entry;
          moved = true;
        }
      if (moved) write(target);
      old.remove(LEGACY_PENDING_KEY);
      old.remove(LEGACY_UNKNOWN_KEY);
    } catch {
      // Left for the next start: the old keys are only removed after the new write.
    }
  };
  /** Best-effort persist for transitions that only resolve or move work. Memory
   *  is applied first; on failure the disk keeps the previous whole state (still
   *  safe: an older pending ID is reused, or an older barrier is shown again). */
  const commit = () => {
    try {
      write(load());
    } catch {
      // The single-key write either happened or did not.
    }
  };
  return {
    hostId,
    deviceId,
    // V1 stored only an input digest. An exact retry is the first time we
    // can recover its target and require a manual check there.
    holdLegacyRetry(signature: string, method: string, targetId?: string) {
      const current = load();
      const digest = inputDigest(signature);
      const entry = current.pending[digest];
      if (!entry || entry.deviceId === deviceId) return false;
      const command = barrierFor({ ...entry, method, targetId });
      if (!command) return false;
      current.unknown[entry.id] = { ...command, at: entry.at };
      delete current.pending[digest];
      commit();
      return true;
    },
    /** The ID an identical input would go out under now, if one is pending. */
    pendingId: (signature: string): string | undefined => load().pending[inputDigest(signature)]?.id,
    /**
     * The ID for this input: the stored one from an earlier attempt, else a new
     * one that is durably written before this returns. Throws
     * `CommandIdentityError` (and changes nothing) when it cannot be saved or
     * when too much work is unresolved. Never send without a returned ID.
     */
    begin(signature: string, meta: { method: CommandMethod; targetId?: string }): string {
      const current = load();
      const key = inputDigest(signature);
      const existing = current.pending[key];
      if (existing) {
        if (existing.deviceId !== deviceId) {
          // A matching v1 digest is the first opportunity to identify a
          // non-send. Only known non-sends may be explicitly dismissed.
          if (!existing.method && NON_SEND_METHODS.has(meta.method)) {
            existing.method = meta.method;
            commit();
          }
          throw new CommandIdentityError(
            "This action may have run before you paired again. Check the original desktop, then dismiss the unresolved command before retrying.",
            "pairingChanged",
          );
        }
        // A retry: an earlier attempt with this ID went to the link and was not settled, so it
        // may have run (RC3-F1). Persisted, so a kill now keeps the flag.
        if (!existing.uncertain) {
          existing.uncertain = true;
          commit();
        }
        return existing.id;
      }
      const next: State = { ...current, pending: { ...current.pending }, unknown: { ...current.unknown } };
      if (Object.keys(next.pending).length + Object.keys(next.unknown).length >= MAX_UNRESOLVED) {
        // Storage is full: compact settled records (released unknown outcomes the user already
        // resolved). This keeps the whole ledger at most MAX_UNRESOLVED records.
        for (const [k, entry] of Object.entries(next.unknown)) if (entry.released) delete next.unknown[k];
      }
      if (unresolved(next) >= MAX_UNRESOLVED) throw new CommandIdentityError(TOO_MANY_UNRESOLVED, "full");
      const entry: PendingEntry = { id: makeId(), deviceId, method: meta.method, at: now() };
      if (meta.targetId !== undefined) entry.targetId = meta.targetId;
      next.pending[key] = entry;
      try {
        write(next);
      } catch {
        // Memory is untouched, so the next attempt must persist again.
        throw new CommandIdentityError(NOT_SAVED, "notSaved");
      }
      state = next;
      return entry.id;
    },
    /** The command was answered: a later identical message is a new command. */
    settle(signature: string, id: string) {
      const current = load();
      const key = inputDigest(signature);
      if (current.pending[key]?.id !== id) return;
      delete current.pending[key];
      commit();
    },
    /** An attempt had no definite answer: from now on only success, a replay or a check settles
     *  the record, never a refusal of a later attempt (RC2-F1b). */
    markIndeterminate(signature: string, id: string) {
      const entry = load().pending[inputDigest(signature)];
      if (entry?.id !== id || entry.uncertain) return;
      entry.uncertain = true;
      commit();
    },
    /** Settles the record on a desktop refusal code, or `unavailable` on a first attempt, unless an
     *  earlier attempt was indeterminate. Returns whether it settled. */
    settleRefused(signature: string, id: string, reason: unknown): boolean {
      const current = load();
      const key = inputDigest(signature);
      if (current.pending[key]?.id !== id || current.pending[key].uncertain) return false;
      if (!refusedNow(reason, true)) return false;
      delete current.pending[key];
      commit();
      return true;
    },
    /**
     * The desktop could not say what became of the command. Moves its identity
     * from pending to an unknown-outcome hold for its target in ONE write. A hold
     * already on the target is kept beside it (holds are keyed by request ID), so
     * no command ID is ever lost. The move keeps the unresolved count; were the
     * pending record missing, released holds are compacted first, and the hold is
     * still kept (`begin` then refuses new work until the user checks).
     */
    markUnknown(signature: string, command: Omit<UnknownCommand, "at" | "released">) {
      const current = load();
      const digest = inputDigest(signature);
      if (current.pending[digest] && current.pending[digest].id !== command.requestId) return;
      if (!current.pending[digest] && Object.keys(current.pending).length + Object.keys(current.unknown).length >= MAX_UNRESOLVED)
        for (const [k, entry] of Object.entries(current.unknown)) if (entry.released) delete current.unknown[k];
      delete current.pending[digest];
      const previous = current.unknown[command.requestId];
      current.unknown[command.requestId] = { ...command, deviceId, at: previous?.at ?? now() };
      commit();
    },
    /** The hold each target shows (`shownHold`), by target key. */
    all: (): Record<string, UnknownCommand> => {
      const current = load();
      const keys = new Set(Object.values(current.unknown).map((entry) => unknownKey(entry)));
      return Object.fromEntries([...keys].map((key) => [key, { ...shownHold(current, key)! }]));
    },
    /** The hold this target shows: its oldest unreleased one, else the newest released one. */
    get: (key: string): UnknownCommand | undefined => {
      const entry = shownHold(load(), key);
      return entry ? { ...entry } : undefined;
    },
    /** Every hold on this target, oldest first. Copies. */
    holds: (key: string): UnknownCommand[] => holdsOn(load(), key).map((entry) => ({ ...entry })),
    /** Is a send to this target held back until the user checks? True while ANY hold on it is unreleased. */
    blocks(key: string) {
      return holdsOn(load(), key).some((entry) => !entry.released);
    },
    /**
     * The user checked (or chose to send anyway): the hold lifts, the record is kept for
     * display. Only the hold named by `requestId` (default: the one the target shows); any
     * other unreleased hold on the target still holds sends back.
     */
    release(key: string, requestId?: string) {
      const current = load();
      const entry = requestId ? current.unknown[requestId] : shownHold(current, key);
      if (entry && unknownKey(entry) === key && !entry.released) {
        entry.released = true;
        commit();
      }
    },
    /** Resolved by proof about THIS command (a check said it ran): removes the hold named by
     *  `requestId` (default: the one the target shows), never another on the same target. */
    clear(key: string, requestId?: string) {
      const current = load();
      const entry = requestId ? current.unknown[requestId] : shownHold(current, key);
      if (!entry || unknownKey(entry) !== key) return;
      delete current.unknown[entry.requestId];
      commit();
    },
    /** A later send to this target went through: drops the holds the user already released
     *  (display only). An unreleased hold is about another command and stays. */
    clearReleased(key: string) {
      const current = load();
      const released = holdsOn(current, key).filter((entry) => entry.released);
      if (!released.length) return;
      for (const entry of released) delete current.unknown[entry.requestId];
      commit();
    },
    /** What these commands to `targetId` were about is gone: their pending records are of no more use,
     *  and the same input later is a new command. */
    retire(targetId: string, methods: readonly string[]) {
      const current = load();
      const keys = Object.entries(current.pending)
        .filter(([, entry]) => entry.targetId === targetId && methods.includes(entry.method))
        .map(([key]) => key);
      for (const key of keys) delete current.pending[key];
      if (keys.length) commit();
    },
    /** Pending records, by input digest, for reconciliation. Copies. */
    pendingEntries: (): [string, PendingEntry][] => Object.entries(load().pending).map(([key, entry]) => [key, { ...entry }]),
    /**
     * Identical input can have a new ID by the time a status check returns.
     * "unknown" moves it to a hold of its own on its target, beside any hold already
     * there (no hold is ever overwritten; the unresolved count does not change).
     */
    resolvePending(digest: string, id: string, action: ReconcileAction): boolean {
      const current = load();
      const entry = current.pending[digest];
      if (entry?.id !== id || action === "keep") return false;
      if (action === "unknown") {
        const command = barrierFor(entry);
        if (!command) return false;
        current.unknown[command.requestId] = { ...command, at: current.unknown[command.requestId]?.at ?? now() };
      }
      delete current.pending[digest];
      commit();
      return true;
    },
    /**
     * The user's explicit choice (after `DISMISS_WARNING`): forgets every pending record that is
     * not a send (rename, archive, configure, cancel, answer, resume). Sends keep their records
     * and holds: those are settled by a check. Returns how many were dismissed.
     */
    dismissNonSends(): number {
      const current = load();
      // Only methods known not to be sends: a record whose method is unknown (a migrated v1
      // record has none) may be a send, and keeps its record.
      const keys = Object.entries(current.pending).filter(([, entry]) => NON_SEND_METHODS.has(entry.method)).map(([key]) => key);
      for (const key of keys) delete current.pending[key];
      if (keys.length) commit();
      return keys.length;
    },
    size: () => Object.keys(load().pending).length,
    unresolved: () => unresolved(load()),
  };
}
export type CommandIdentity = ReturnType<typeof createCommandIdentity>;

/**
 * Runs a command under its durable identity: the ID is saved before `run` sees it, reused by a
 * retry of the same input until the command settles, and settled only by success or a desktop
 * refusal code on an attempt with no indeterminate one before it. Any other failure keeps the ID
 * and marks the record indeterminate (N3: a git action retried after an error reuses its ID).
 */
export async function runDurable<T>(
  ledger: CommandIdentity,
  method: string,
  params: object,
  run: (id: string) => Promise<T>,
  targetId?: string,
): Promise<T> {
  const signature = JSON.stringify([method, params]);
  const id = ledger.begin(signature, { method, ...(targetId !== undefined ? { targetId } : {}) });
  try {
    const result = await run(id);
    ledger.settle(signature, id);
    return result;
  } catch (reason) {
    if (ledger.settleRefused(signature, id, reason)) throw refusedAttempt(reason);
    if (!isDefinitiveRefusal(reason)) ledger.markIndeterminate(signature, id);
    throw reason;
  }
}

/** What reconciliation does with a pending record. */
export type ReconcileAction = "settle" | "unknown" | "keep";

/**
 * THE single mapping from a `command.status` answer to what happens to a pending
 * record. It agrees with `nextStep` (the same answer, checked by hand) and never
 * settles on anything short of proof:
 * - `ran` with stage `completed` (`nextStep` "ran") -> settle;
 * - `notRun` or `failed` (`nextStep` "sendAgain": the ID is released) -> settle;
 * - `inProgress`, any stage (`nextStep` "wait") -> keep, ask again later;
 * - `received`, an `incomplete` stage, an `expired` ledger, `noTrace`, `unknown`,
 *   an older desktop's `ran` without a stage, or anything unrecognised
 *   (`nextStep` "desktop" or "confirm") -> unknown: a barrier the user must clear.
 */
export function reconcileAction(status: Pick<CommandStatus, "verdict" | "ledger" | "inFlight" | "stage" | "evidence">, method?: string): ReconcileAction {
  // A non-send (rename, archive, configure, cancel, answer, resume) has no turn to find: the
  // desktop's ledger recording its result is the proof it finished (RC-F3).
  if (method && !RECONCILED_METHODS.has(method) && status.ledger === "completed") return "settle";
  const stage = status.stage ?? status.evidence?.stage ?? null;
  if (status.ledger === "expired" || stage === "incomplete") return "unknown";
  switch (status.verdict as string) {
    case "ran":
      return stage === "completed" ? "settle" : "unknown";
    case "notRun":
    case "failed":
      return "settle";
    case "inProgress":
      return "keep";
    default:
      return "unknown";
  }
}

function barrierFor(entry: PendingEntry): Omit<UnknownCommand, "at" | "released"> | null {
  if (!entry.targetId || !RECONCILED_METHODS.has(entry.method)) return null;
  return entry.method === "session.start"
    ? { requestId: entry.id, deviceId: entry.deviceId, method: "session.start", projectId: entry.targetId }
    : { requestId: entry.id, deviceId: entry.deviceId, method: "conversation.send", conversationId: entry.targetId };
}

export const RECONCILE_BATCH = 8;
export type ReconcileReport = {
  asked: number; settled: number; barriers: number; kept: number; unavailable: boolean;
  /** The desktop refused the check (over LAN, `tailscale_required`): records untouched; show this. */
  refused?: NextStep;
};

/**
 * Asks the desktop (`command.status`) about each pending record of this host, in
 * batches of `batch`, and applies `reconcileAction`. Only IDs, the method and the
 * target are sent; no input. Records that cannot be asked about (no target or
 * method, e.g. migrated v1 records) stay pending. Recheck held sends by original
 * ID too. Stop when a whole batch fails, retaining all unconfirmed records.
 */
export async function reconcilePending(
  ledger: CommandIdentity,
  ask: (params: { requestId: string; method: string; conversationId?: string; projectId?: string }) => Promise<CommandStatus>,
  batch: number = RECONCILE_BATCH,
  supportedMethods?: readonly string[],
  /** Requests still on their way: asking about one makes a Box retire its ID and refuse the upload. */
  inFlight: (id: string) => boolean = () => false,
  /** Told what each answer proves about a send or start, as it arrives and before its record goes. */
  onProof: (command: { id: string; conversationId?: string; projectId?: string }, proof: Proof) => void = () => {},
): Promise<ReconcileReport> {
  const report: ReconcileReport = { asked: 0, settled: 0, barriers: 0, kept: 0, unavailable: false };
  const held = Object.keys(ledger.all()).flatMap(key => ledger.holds(key)
    .filter(entry => !entry.released && entry.deviceId === ledger.deviceId)
    .map(entry => ({ digest: null, id: entry.requestId, method: entry.method, targetId: entry.conversationId ?? entry.projectId!, key })));
  const pending = ledger.pendingEntries().filter(([, entry]) => entry.deviceId === ledger.deviceId && entry.method && entry.targetId)
    .map(([digest, entry]) => ({ digest, ...entry }));
  // The sandbox's status endpoint covers only starts and sends. Legacy Desktop
  // does not supply a method list and also tracks non-send commands.
  const supported = [...held, ...pending].filter(({ method }) => !supportedMethods ||
    (supportedMethods.includes("command.status") && supportedMethods.includes(method) && RECONCILED_METHODS.has(method)));
  const askable = supported.filter(({ id }) => !inFlight(id));
  if (!supported.length && (held.length || pending.length)) {
    report.unavailable = true;
    report.refused = MANUAL_CHECK;
  }
  for (let start = 0; start < askable.length; start += batch) {
    const slice = askable.slice(start, start + batch);
    // Each answer is applied as it arrives, not when its batch is done. A host may know the outcome
    // of a send but not a cancel in the same batch.
    const answers = await Promise.allSettled(slice.map(async (entry) => {
      // Sent again while an earlier batch was asked about.
      if (inFlight(entry.id)) {
        report.kept++;
        return;
      }
      const value = await ask({
        requestId: entry.id,
        method: entry.method,
        ...(entry.method === "session.start" ? { projectId: entry.targetId } : { conversationId: entry.targetId }),
      }).catch((reason: unknown) => {
        report.unavailable = true;
        report.refused ??= checkRefusedStep(reason) ?? undefined;
        throw reason;
      });
      apply(entry, value);
    }));
    if (answers.every(answer => answer.status === "rejected")) break;
  }
  return report;

  function apply(entry: (typeof askable)[number], value: CommandStatus) {
    report.asked++;
    // Another try went out under the ID since it was asked about: the answer says nothing of that one.
    if (value.requestId !== entry.id || inFlight(entry.id)) {
      report.kept++;
      return;
    }
    const action = reconcileAction(value, entry.method);
    const sent = RECONCILED_METHODS.has(entry.method);
    const proof = sent ? proofOf(value, entry.method === "conversation.send" ? entry.targetId : undefined) : null;
    if (proof) onProof({ id: entry.id, ...(entry.method === "session.start" ? { projectId: entry.targetId } : { conversationId: entry.targetId }) }, proof);
    // It is on the desktop, still running: its ID is done with, and an identical message is a new one.
    if (proof === "arrived" && action === "keep" && entry.digest !== null) {
      if (ledger.resolvePending(entry.digest, entry.id, "settle")) report.settled++;
      else report.kept++;
      return;
    }
    // A send's record is the trace of the copy kept on the phone: it goes only with proof about it.
    if (sent && action === "settle" && !proof) {
      report.kept++;
      return;
    }
    if (entry.digest === null) {
      if (action === "settle") {
        ledger.clear(entry.key, entry.id);
        report.settled++;
      } else report.kept++;
      return;
    }
    // A non-send command (rename, archive, configure...) has no barrier to hold. Its record
    // stays pending (`resolvePending` keeps it) rather than being settled on no proof: the
    // same ID is reused on retry, so the desktop deduplicates it, and the user sees it in the
    // unresolved count.
    if (!ledger.resolvePending(entry.digest, entry.id, action)) report.kept++;
    else if (action === "settle") report.settled++;
    else report.barriers++;
  }
}
