import { invoke } from "@tauri-apps/api/core";

/** Mirrors `SetupEvent` in src-tauri/src/workspace_files.rs. */
export type SetupEvent = {
  worktree: string;
  project: string;
  status:
    | "started"
    | "succeeded"
    | "failed"
    | "timeout"
    | "skipped"
    | "needs-approval";
  message: string;
  logPath: string;
  /** needs-approval: the script, its SHA-256 and its whole text. */
  scriptPath?: string;
  scriptHash?: string;
  preview?: string;
};

export type SetupNotice = SetupEvent;

/** One notice per worktree: a later event replaces the earlier one. */
export function applySetupEvent(
  notices: SetupNotice[],
  event: SetupEvent,
): SetupNotice[] {
  return [...notices.filter((n) => n.worktree !== event.worktree), event];
}

/**
 * "Review and run": approves the project's `.ante/worktree-setup` at the hash
 * the user reviewed and runs it for this worktree. Rust refuses if the script
 * changed since the notice was shown.
 */
export function approveSetupScript(notice: SetupNotice): Promise<void> {
  if (notice.status !== "needs-approval" || !notice.scriptHash)
    return Promise.reject(new Error("Nothing to approve"));
  return invoke<void>("worktree_setup_approve", {
    project: notice.project,
    worktree: notice.worktree,
    hash: notice.scriptHash,
  });
}
