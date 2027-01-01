import { invoke } from "@tauri-apps/api/core";

/**
 * Settings in a project's own `.git` can make Git start programs or write elsewhere. Rust (git_settings.rs) refuses what a person does with
 * Git until they allowed these; a look goes on without them. Here the refusal becomes a question, and what was refused is
 * done once more after a Yes.
 */
const REFUSAL = "PROJECT_FILES:";

/** Everything that Rust may refuse for this. Nothing else asks: a list that loads by itself must not open a dialog. */
export const GIT_ACTIONS: ReadonlySet<string> = new Set([
  "git_stage_contents", "git_stage_file", "git_stage_all", "git_unstage_file", "git_unstage_all", "git_discard_versions",
  "git_discard_file", "git_commit", "git_staged_context", "git_push", "git_pull", "git_sync", "git_pr_create",
  "git_github_pr_diff", "git_checkout", "git_create_branch", "git_stash",
  "git_worktree_create", "git_orchestration_worktree_create", "git_worktree_rename_branch", "git_worktree_check_remove",
  "git_worktree_remove", "git_orchestration_worktree_remove", "git_orchestration_branch_remove",
  "cleanup_delete_branch", "cleanup_prepare_branch", "project_cleanup_delete_branch", "sandbox_push_project",
  "session_checkpoint_apply", "session_checkpoint_undo",
]);

/** Resolves when it may be tried again; rejects with what to tell the person. */
type Question = (refusal: string, attended: boolean) => Promise<void>;
let question: Question | undefined;

/** Set once by the part that shows the question (projectFiles.ts). */
export function setGitQuestion(ask: Question) {
  question = ask;
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `error`, without the settings themselves when it is a refusal. */
export function readableGitError(error: unknown): unknown {
  const said = text(error);
  const at = said.indexOf(REFUSAL);
  if (at < 0) return error;
  return new Error(`${said.slice(0, at)}This project has Git settings that nobody has allowed yet. Open Changes to look at them.`);
}

/** `attended`: false when nobody pressed for this now, as for an automation or a worker. It stops then, and the question waits. */
export async function invokeGit<T>(command: string, args?: Record<string, unknown>, attended = true): Promise<T> {
  // Twice: once for what is there, and once more when it changed between the Yes and the second try.
  for (let asked = 0; ; asked++) {
    try {
      return await invoke<T>(command, args);
    } catch (error) {
      if (!text(error).startsWith(REFUSAL) || !GIT_ACTIONS.has(command) || !question || asked === 2) throw readableGitError(error);
      await question(text(error), attended);
    }
  }
}

/** What has not been allowed yet for this project, as the refusal that the question is made from. */
export const pendingGitSettings = (cwd: string) => invoke<string | null>("git_settings_pending", { cwd });

/** Asks about it without anything waiting to be done. */
export async function reviewGitSettings(refusal: string): Promise<void> {
  await question?.(refusal, true);
}
