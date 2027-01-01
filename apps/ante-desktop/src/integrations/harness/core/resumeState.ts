/**
 * A provider could not find the saved state it was asked to resume (its
 * transcript or rollout file). This is told apart from a transient failure so
 * the turn fails with a plain explanation instead of a bare "No such file".
 */

/** The notice to show when, with the user's say-so, a new session is started from the saved conversation. */
export const NEW_SESSION_FROM_SAVED_NOTICE =
  "Started a new session with the saved conversation; the provider could not resume the old one.";

const MISSING_STATE = [
  "no such file",
  "os error 2",
  "enoent",
  "no rollout found",
  "no conversation found",
  "session file not found",
];

/** Whether `error` says the provider's saved state for a resume is missing on disk. */
export function isMissingResumeState(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return MISSING_STATE.some((snippet) => message.includes(snippet));
}

export class ResumeStateMissingError extends Error {
  readonly code = "resume-state-missing";
  constructor(
    readonly provider: string,
    /** The provider's own words, kept for the log; never the whole message. */
    readonly detail: string,
    /** The turn ran in the phone sandbox, whose state folder holds no history of its own. */
    readonly phone: boolean,
  ) {
    super(missingResumeMessage({ provider, phone, detail }));
    this.name = "ResumeStateMissingError";
  }
}

/** What went wrong and what is still safe, in plain words. */
export function missingResumeMessage(input: {
  provider: string;
  phone: boolean;
  detail?: string;
  /** Whether the app still holds the conversation to start a new session from. */
  savedContext?: boolean;
}): string {
  const where = input.phone
    ? "A phone turn runs in a private state folder and cannot see the history the desktop's provider account keeps; only a copy made before the turn is available, and it has no record of this session."
    : "The provider's history for this session is not where this turn looks for it (the account or folder it ran under may have changed).";
  const next = input.savedContext
    ? "The conversation saved here is intact. A new session can be started from it; it would be labelled as a new session and never swapped in silently."
    : "Nothing saved here can start a new session from, so continue it on the desktop where it began.";
  const reason = input.detail ? ` (${input.detail.replace(/\s+/g, " ").slice(0, 160)})` : "";
  return `${input.provider} could not resume the old session${reason}. ${where} ${next}`;
}

/** Appends the offer for a session whose saved conversation exists; leaves other errors as they are. */
export function withSavedContextOffer(error: unknown, savedContext: boolean): string {
  if (!(error instanceof ResumeStateMissingError))
    return error instanceof Error ? error.message : String(error);
  return missingResumeMessage({
    provider: error.provider,
    phone: error.phone,
    detail: error.detail,
    savedContext,
  });
}

/** Whether a session holds a conversation (a user message or reply) a new session can start from. */
export function hasSavedConversation(blocks: readonly { role: string; internal?: boolean; draft?: boolean; text?: string }[]): boolean {
  return blocks.some(
    (block) =>
      (block.role === "user" || block.role === "assistant") &&
      !block.internal &&
      !block.draft &&
      !!block.text?.trim(),
  );
}
