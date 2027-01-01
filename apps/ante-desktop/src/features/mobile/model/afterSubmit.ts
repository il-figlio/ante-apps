/**
 * A failure that came after a phone command's work was submitted (the turn started, the message
 * queued): the work may run, so the host must answer "outcome unknown" and keep the command's
 * ledger entry, never forget its ID (RC2-F1c). The window reply carries `afterSubmit: true`.
 */
export class AfterSubmitError extends Error {
  readonly afterSubmit = true;
  constructor(message: string) {
    super(message);
    this.name = "AfterSubmitError";
  }
}

export function isAfterSubmit(error: unknown): boolean {
  return error instanceof AfterSubmitError;
}

/** Runs a step that follows the submit; its failure becomes an `AfterSubmitError`. */
export async function afterSubmit<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof AfterSubmitError) throw error;
    throw new AfterSubmitError(error instanceof Error ? error.message : String(error));
  }
}

/** The window's reply to the host for a failed phone request. */
export function failureReply(error: unknown): { ok: false; error: string; afterSubmit?: true } {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...(isAfterSubmit(error) ? { afterSubmit: true as const } : {}),
  };
}
