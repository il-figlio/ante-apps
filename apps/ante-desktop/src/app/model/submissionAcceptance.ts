import type { ProjectLocationSync } from "../../features/projects/model/projectLocation";
import { ProjectNotFoundError } from "../../features/projects/model/projectLocationError";

/**
 * Resolves when the user turn is accepted, not when the agent finishes. Never test it without awaiting it: a
 * promise counts as true.
 */
export type SubmissionAcceptance = boolean | Promise<boolean>;

export async function submitAfterProjectSync(options: {
  cwd: string;
  sync: Promise<ProjectLocationSync | null>;
  applyLocationChange: (from: string, to: string) => Promise<void>;
  submit: () => SubmissionAcceptance;
  onError: (error: unknown) => void;
  /**
   * Called with the caught error's message when the sync, the location change
   * or the second pass throws. A second pass that returns false reports its
   * own reason.
   */
  onRejected?: (reason: string) => void;
}): Promise<boolean> {
  try {
    const location = await options.sync;
    if (!location) {
      throw new ProjectNotFoundError(options.cwd);
    }
    if (location.moved) {
      await options.applyLocationChange(options.cwd, location.path);
    }
    return await options.submit();
  } catch (error: unknown) {
    options.onError(error);
    options.onRejected?.(
      error instanceof Error && error.message
        ? error.message
        : "The project folder could not be opened.",
    );
    // Preserve permanent failures for callers that decide whether to retry.
    if (error instanceof ProjectNotFoundError) throw error;
    return false;
  }
}
