import { submittedUsers, turnOutcome, type ReplyState, type TurnInput } from "./turnOutcome";

/**
 * The execution stage of a conversation's latest turn, read from what the
 * desktop can observe, never from a button press or a connection state.
 *
 *  - starting: the turn is recorded and in flight, but the provider has neither
 *    accepted it nor produced output (the runtime is spawning or attaching).
 *  - running: the provider accepted the turn (`turn.ready`) or output exists.
 *  - waiting_approval: running, and blocked on an approval or a question.
 *  - completed / failed / interrupted: the turn ended; `interrupted` includes a
 *    harness that died mid-turn and a Stop.
 *  - outcome_unknown: idle without execution evidence or without a recorded
 *    ending (the desktop restarted mid-turn, for one).
 *
 * Wire: an optional `stage` object on catalog session/Ante items and on watch
 * frames. A phone that predates it ignores it (no phone validates item keys).
 */
export type ExecutionStage =
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted"
  | "outcome_unknown";

export type ConfirmedStage = "accepted" | "running" | "waiting_approval";

export type MobileStage = {
  name: ExecutionStage;
  /** For phone turns only. Independent of work completion. */
  reply?: ReplyState;
  /** When this stage began, epoch ms on the desktop's clock. */
  at: number;
  /** The user block this stage is about; the request ID the phone sent ends it. */
  turnId?: string;
  requestId?: string;
  /** The turn's submission time. */
  startedAt?: number;
  /** When Running was first confirmed: the work timer starts here, not at submission. */
  runningAt?: number;
  /** The last stage confirmed before this one (what an end or a loss still stands on). */
  lastConfirmed: ConfirmedStage;
  /** Only while waiting for an approval: who decides it (`desktop` carries the reason). */
  approval?: { route: "phone" | "desktop"; reason?: string };
};

/**
 * Where the latest turn stands. Null for a session with no turn at all. Every
 * field is a recorded fact (a block's own timestamp, the provider's accept
 * time), so the result is identical between polls until something happens.
 */
export function turnStage(
  session: TurnInput,
  options?: { box?: boolean },
): MobileStage | null {
  const submitted = submittedUsers(session);
  let index = session.blocks.length - 1;
  while (index >= 0 && !submitted(session.blocks[index])) index--;
  if (index < 0) return null;
  const user = session.blocks[index];
  const { stage, executed, firstOutputAt, approval, duration, reply } = turnOutcome(session, index, submitted);
  const startedAt = user.startedAt;
  const confirmedAt = [session.turnReady ? session.turnReadyAt : undefined, firstOutputAt]
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b)[0];
  const running = executed;
  const base = {
    turnId: user.id,
    ...(user.appRequestId ? { requestId: user.appRequestId } : {}),
    ...(startedAt != null ? { startedAt } : {}),
    ...(running && confirmedAt != null ? { runningAt: confirmedAt } : {}),
  };
  const stamp = startedAt ?? 0;
  if (stage === "waiting_approval")
    return { ...base, name: stage, at: approval?.startedAt ?? confirmedAt ?? stamp, lastConfirmed: "running" };
  if (stage === "running")
    return { ...base, name: stage, at: confirmedAt ?? stamp, lastConfirmed: "running" };
  if (stage === "starting")
    return { ...base, name: stage, at: stamp, lastConfirmed: "accepted" };

  const lastConfirmed = running ? "running" : "accepted";
  if (stage === "interrupted" || stage === "failed")
    return { ...base, name: stage, at: stamp, lastConfirmed };
  // Box stores the phone command ID without the Desktop origin tag.
  // This option controls presentation only and never grants authority.
  const phone = user.origin === "phone" || (options?.box && user.appRequestId);
  return {
    ...base,
    name: stage === "completed" ? "completed" : "outcome_unknown",
    ...(phone ? { reply } : {}),
    at: stage === "completed" ? stamp + (duration ?? 0) : stamp,
    lastConfirmed,
  };
}

/** What a frame compares to decide whether the stage changed. */
export function stageKey(stage: MobileStage | null | undefined): string {
  return JSON.stringify(stage ?? null);
}

/** What a stage reads as on the desktop's own transcript headers and on older phones. */
export function stageLabel(name: ExecutionStage): string {
  switch (name) {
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
