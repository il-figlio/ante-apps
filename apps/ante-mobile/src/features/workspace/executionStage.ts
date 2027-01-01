/**
 * What the phone may say about a message it sent, from what has been observed.
 *
 * Pairing, a live connection and the desktop accepting a request are not proof
 * that the work runs. Each stage here is confirmed by one named thing:
 *
 *   sending           the phone sent it; nothing has answered yet
 *   accepted          the desktop's reply: recorded durably before it was handed to a window
 *   starting          the desktop's catalog/watch `stage`: the turn is in flight, runtime not confirmed
 *   running           the desktop's `stage`: the provider accepted the turn or output exists
 *   waiting_approval  the desktop's `stage`
 *   completed | failed | interrupted | outcome_unknown   the desktop's `stage`
 *
 * "Thinking…" or "Working" is only ever shown for `running`. Every stage that
 * is not an ending has a bound; past it the phone says so, naming the last
 * stage it confirmed. A desktop that predates `stage` sends none, and the
 * phone then never gets past `accepted`: it shows that, and the bound applies.
 */

export type StageName =
  | "sending"
  | "accepted"
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted"
  | "outcome_unknown";

/** Ending the work and capturing a reply are independent. Older hosts omit this field. */
export type ReplyState = "missing" | "partial" | "present";

export type WireStage = {
  reply?: ReplyState;
  name: StageName | string;
  at?: number;
  turnId?: string;
  requestId?: string;
  startedAt?: number;
  runningAt?: number;
  lastConfirmed?: string;
  /** While waiting for an approval: who decides it. */
  approval?: { route: "phone" | "desktop"; reason?: string };
};

export const ENDINGS: readonly StageName[] = ["completed", "failed", "interrupted", "outcome_unknown"];
export const isEnding = (name: StageName) => ENDINGS.includes(name);

/** How long each stage may last before it is reported as not confirmed. */
export const BOUNDS_MS = {
  /** Over the desktop gateway's own 25 s reply wait. */
  sending: 35_000,
  /** The desktop recorded it; a window should start the turn well within this. */
  accepted: 45_000,
  /** Spawning or attaching a provider runtime. */
  starting: 90_000,
  /** Out of contact with the desktop while it was running or waiting. */
  lostContact: 60_000,
} as const;

/** What the native link allows an exchange (`exchange_timeout` in mobile-link's transport.rs). */
const UPLOAD_BYTES_PER_SECOND = 256 * 1024;
const MAX_UPLOAD_MS = 120_000;
/** Over the native bound: opening a connection first, and the reply crossing the bridge. */
const LINK_MARGIN_MS = 10_000;

/** How long a send of `bytes` may go unanswered. Never under the link's own bound for it, so the phone
 *  does not give up on a request that is still uploading. */
export function sendingBound(bytes: number): number {
  return BOUNDS_MS.sending + Math.min(Math.floor(bytes / UPLOAD_BYTES_PER_SECOND) * 1000, MAX_UPLOAD_MS) + LINK_MARGIN_MS;
}

export type Track = {
  /** The phone's own command ID (the desktop prefixes its device ID). */
  requestId: string;
  sentAt: number;
  /** Only for session.start, which is checked against the original project. */
  projectId?: string;
  /** How long sending may take, from the size of the message (`sendingBound`). */
  sendingMs?: number;
  /** When the conversation was last seen working on another request: this one waits behind it. */
  heldUntil?: number;
  /** When the desktop's reply said it had recorded the request. */
  acceptedAt?: number;
  /** The newest stage the desktop reported for this turn, and when it was received. */
  desktop?: { stage: WireStage; at: number };
};

export type Resolved = {
  name: StageName;
  reply?: ReplyState;
  /** When the phone entered this stage, on its own clock. */
  since: number;
  /** The last stage actually confirmed, for a failure to name. */
  lastConfirmed: StageName | "none";
  /** Set when a bound passed or contact was lost: what to show instead of the stage. */
  failure?: { name: "outcome_unknown" | "failed"; message: string };
};

const KNOWN: readonly StageName[] = [
  "sending",
  "accepted",
  "starting",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "interrupted",
  "outcome_unknown",
];
const known = (name: string): name is StageName => (KNOWN as readonly string[]).includes(name);

/** Whether the desktop's stage is about the turn this phone sent. */
export function stageIsFor(stage: WireStage | undefined, requestId: string): boolean {
  return !!requestId && typeof stage?.requestId === "string" && (stage.requestId === requestId || stage.requestId.endsWith(`:${requestId}`));
}

/** A poll of the same state must not restart its deadline. Use phone time
 * for bounds, even if the host clock differs or its snapshot was rebuilt. */
export function observeStage(track: Track, stage: WireStage, now: number): Track {
  if (!stageIsFor(stage, track.requestId) || !known(stage.name)) return track;
  const last = track.desktop;
  if (last && known(last.stage.name) && isEnding(last.stage.name) && !isEnding(stage.name))
    return track;
  if (last && (last.stage.name === "running" || last.stage.name === "waiting_approval") &&
      stage.name === "starting") return track;
  const at = last?.stage.name === stage.name ? last.at : now;
  return { ...track, desktop: { stage, at } };
}

/** The words for a stage while it is in progress or just ended. */
export function stageLabel(name: StageName): string {
  switch (name) {
    case "sending":
      return "Sending…";
    case "accepted":
      return "Accepted by the desktop…";
    case "starting":
      return "Starting runtime…";
    case "running":
      return "Working…";
    case "waiting_approval":
      return "Waiting for approval…";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
    case "outcome_unknown":
      return "Outcome unknown";
  }
}

/** What a stage proves, for a message that has to name the last confirmed one. */
export function confirmedWords(name: StageName | "none"): string {
  switch (name) {
    case "none":
      return "nothing yet (it was only sent from this phone)";
    case "sending":
      return "nothing yet (it was only sent from this phone)";
    case "accepted":
      return "Accepted and recorded by the desktop";
    case "starting":
      return "Starting runtime";
    case "running":
      return "Running";
    case "waiting_approval":
      return "Waiting for approval";
    default:
      return stageLabel(name);
  }
}

function seconds(ms: number) {
  return `${Math.round(ms / 1000)} s`;
}

/**
 * Where a tracked message stands, and whether a bound has passed.
 * `offlineSince` is when contact with the desktop was lost, if it is lost.
 */
export function resolveStage(track: Track, now: number, offlineSince: number | null = null): Resolved {
  const reported = track.desktop && stageIsFor(track.desktop.stage, track.requestId) ? track.desktop : undefined;
  const reportedName = reported && known(reported.stage.name) ? (reported.stage.name as StageName) : undefined;
  let name: StageName;
  let since: number;
  if (reported && reportedName) {
    name = reportedName;
    since = reported.at;
  } else if (track.acceptedAt != null) {
    name = "accepted";
    since = track.acceptedAt;
  } else {
    name = "sending";
    since = track.sentAt;
  }
  // The last stage that was really confirmed: an ending's own report says what
  // it stood on; otherwise the stage itself (for sending, nothing).
  const stood = reported?.stage.lastConfirmed;
  const lastConfirmed: StageName | "none" = isEnding(name) && stood && known(stood) ? stood : name === "sending" ? "none" : name;
  const reply = reported?.stage.reply;
  const base: Resolved = { name, since, lastConfirmed };
  if ((name === "completed" || name === "outcome_unknown") &&
      (reply === "missing" || reply === "partial" || reply === "present")) base.reply = reply;
  if (isEnding(name)) return base;

  const bound = name === "sending" ? (track.sendingMs ?? BOUNDS_MS.sending) : name === "accepted" ? BOUNDS_MS.accepted : name === "starting" ? BOUNDS_MS.starting : null;
  const from = name === "accepted" ? Math.max(since, track.heldUntil ?? 0) : since;
  if (bound != null && now - from > bound) {
    const stuck =
      name === "sending"
        ? `The desktop did not confirm this message within ${seconds(bound)}.`
        : name === "accepted"
          ? `No start confirmed within ${seconds(bound)}.`
          : `The runtime did not confirm a start within ${seconds(bound)}.`;
    return {
      ...base,
      failure: {
        name: "outcome_unknown",
        message: `${stuck} Last confirmed: ${confirmedWords(lastConfirmed)}. Check the conversation before sending again.`,
      },
    };
  }
  if ((name === "running" || name === "waiting_approval" || name === "starting" || name === "accepted") && offlineSince != null && now - offlineSince > BOUNDS_MS.lostContact) {
    return {
      ...base,
      failure: {
        name: "outcome_unknown",
        message: `Lost contact with the desktop ${seconds(now - offlineSince)} ago. Last confirmed: ${confirmedWords(lastConfirmed)}. Whether it kept running is unknown; it may have stopped if the desktop went to sleep.`,
      },
    };
  }
  return base;
}

/**
 * What the phone's list rows say of a session or Ante the desktop reports busy.
 * "Working" only for a confirmed Running. A desktop with no `stage` says
 * nothing it cannot back, so "Active".
 */
export function busyWords(stage: WireStage | undefined | null): string {
  if (!stage) return "Active";
  switch (stage.name) {
    case "starting":
      return "Starting";
    case "running":
      return "Working";
    case "waiting_approval":
      return "Needs attention";
    default:
      return "Active";
  }
}
