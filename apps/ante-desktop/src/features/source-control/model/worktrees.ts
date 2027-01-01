import { stripBranchPrefix } from "../../../shared/lib/desktopUpgrade";
import { invokeGit } from "../../../platform/tauri/gitSettings";
import { unsavedChats } from "../../sessions/model/unsavedChats";
import { appendReadyHandoff, buildDeterministicHandoff } from "../../sessions/model/handoff";
import {
  invokeWorkspace,
  notifyGitChanged,
  resolveProjectLocation,
} from "../../../platform/tauri/fs";
import { isFilesystemTab, type FilePaneTab } from "../../workspace/model/layout";
import { isEqualOrInside, parentPath, pathKey } from "../../../shared/lib/paths";
import { isBlankSession } from "../../projects/model/projectReturn";
import { newSession, sessionWorkCwd, type Session } from "../../sessions/model/session";

export type Worktree = {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  missing: boolean;
  dirty: boolean | null;
  /** Files that changed or are new, a new folder as one. */
  changed?: string[];
  unpushed: number | null;
  /** Ignored files and folders that no build makes again, such as `.env`. */
  ignored?: string[];
  /** Submodules with files in them, whose changes Git was not asked about. */
  submodules?: string[];
  /** Files that Git calls unchanged, because a filter hides a part of them, such as the results in a notebook. */
  unseen?: string[];
  sessionIds: string[];
};
export type Worktrees = { worktrees: Worktree[]; defaultRoot: string };

/** Git calls a worktree clean with these in it, and deletes them. */
export const IGNORED_FILES_GO =
  "Files Git ignores, such as .env or a local database, are deleted with it.";

export const shortList = (names: readonly string[]) =>
  names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");

/** Why a worker's result is not brought back when Git lists no worktree for the worker or for the lead. */
export function notIntegrated(trees: readonly Worktree[], leadCwd: string, workerCwd: string): string {
  const worker = trees.find((tree) => pathKey(tree.path) === pathKey(workerCwd));
  if (!worker) return `Git no longer lists the worker's worktree ${workerCwd}, so its result was not brought back. If that folder is still there, its files were not touched.`;
  const place = `The work is in ${worker.path}${worker.branch ? `, on the branch ${worker.branch}` : ""}.`;
  return trees.some((tree) => isEqualOrInside(leadCwd, tree.path))
    ? `This project is a folder inside its repository, and Ante Desktop cannot bring a worker's result back into such a project yet. ${place}`
    : `Git no longer lists the lead's folder ${leadCwd}, so the worker's result was not brought back. ${place}`;
}

/** Whether deleting it now would lose something that `shown` does not say. */
export function worktreeHoldsMore(shown: Worktree, now: Worktree): boolean {
  const more = (before: readonly string[] = [], after: readonly string[] = []) => after.some((name) => !before.includes(name));
  return (
    (now.dirty !== shown.dirty && now.dirty !== false) ||
    now.branch !== shown.branch ||
    more(shown.changed, now.changed) ||
    more(shown.ignored, now.ignored) ||
    more(shown.unseen, now.unseen) ||
    more(shown.submodules, now.submodules)
  );
}

export const listWorktrees = (cwd: string) =>
  invokeWorkspace<Worktrees>("git_worktrees", { cwd });

/** Right before it is removed: an error when it holds more than the person was shown. */
export async function refuseIfItHoldsMore(cwd: string, shown: Worktree): Promise<void> {
  const now = (await listWorktrees(cwd)).worktrees.find((tree) => pathKey(tree.path) === pathKey(shown.path));
  if (now && worktreeHoldsMore(shown, now)) throw new Error("It changed after you were asked. Look at it again before you delete it.");
}

export async function createWorktree(
  cwd: string,
  branch: string,
  base: string,
  existing: boolean,
  /** False when nobody is there to answer a question about the project's Git settings. */
  attended = true,
) {
  const tree = await invokeGit<Worktree>("git_worktree_create", {
    cwd,
    branch,
    base,
    existing,
  }, attended);
  notifyGitChanged();
  return tree;
}

export async function createOrchestrationWorktree(
  cwd: string,
  branch: string,
) {
  const tree = await invokeGit<Worktree>("git_orchestration_worktree_create", {
    cwd,
    branch,
  }, false);
  notifyGitChanged();
  return tree;
}

export async function renameWorktreeBranch(
  cwd: string,
  path: string,
  branch: string,
) {
  const tree = await invokeGit<Worktree>("git_worktree_rename_branch", {
    cwd,
    path,
    branch,
  });
  notifyGitChanged();
  return tree;
}

export function temporaryWorktreeBranchName(
  id: string = crypto.randomUUID(),
): string {
  const token = id
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toLowerCase();
  return `ante/${token || Date.now().toString(36)}`;
}

export function orchestrationWorktreeBranchName(id: string): string {
  const token = id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toLowerCase();
  return `ante/orch-${token || Date.now().toString(36)}`;
}

export function namedWorktreeBranch(fragment: string): string | null {
  const clean = stripBranchPrefix(fragment.trim())
    .replace(/^\/+|\/+$/g, "");
  return clean ? `ante/${clean}` : null;
}

export async function removeWorktree(
  cwd: string,
  path: string,
  force = false,
  keepSessions = false,
  /** Nobody was asked about ignored files: with some that only it has, it stays, and the error names them. */
  keepIgnored = false,
) {
  const result = await invokeGit<{ sessionIds: string[]; projectCwd: string }>(
    "git_worktree_remove",
    { cwd, path, force, keepSessions, ...(keepIgnored ? { keepIgnored } : {}) },
    !keepIgnored,
  );
  notifyGitChanged();
  return result;
}

export async function removeOrchestrationWorktree(
  cwd: string,
  path: string,
) {
  const result = await invokeGit<{ sessionIds: string[]; projectCwd: string }>(
    "git_orchestration_worktree_remove",
    { cwd, path },
    false,
  );
  notifyGitChanged();
  return result;
}

export async function removeOrchestrationBranch(
  cwd: string,
  branch: string,
) {
  await invokeGit<void>("git_orchestration_branch_remove", { cwd, branch }, false);
  notifyGitChanged();
}

/** Read-only preflight; final removal must still recheck for new blockers. */
export const checkWorktreeRemoval: RemoveWorktree = (cwd, path, force) =>
  invokeGit("git_worktree_check_remove", { cwd, path, force });

/** Removed outside the app. A missing parent is more likely an unmounted volume. */
export async function worktreeDeletedExternally(path: string) {
  const [tree, parent] = await Promise.all([
    resolveProjectLocation(path),
    resolveProjectLocation(parentPath(path)),
  ]);
  return !tree && !!parent;
}

export function assertWorktreeFilesClosed(
  path: string,
  files: readonly FilePaneTab[],
) {
  if (
    files.some(
      (file) =>
        isEqualOrInside(file.cwd, path) ||
        (isFilesystemTab(file) && isEqualOrInside(file.path, path)),
    )
  ) {
    throw new Error(
      "Close the files and terminals open in this worktree first.",
    );
  }
}

export function worktreeSessionIds(
  tree: Worktree,
  sessions: readonly Pick<
    Session,
    "id" | "cwd" | "worktreeCwd" | "worktreeRemoved"
  >[],
) {
  const ids = new Set(tree.sessionIds);
  // A closed chat that is not saved yet is not in the tree's list. What is open comes last, and counts.
  for (const session of [...unsavedChats(), ...sessions]) {
    // Live sessions override their last saved context.
    ids.delete(session.id);
    if (
      !session.worktreeRemoved &&
      isEqualOrInside(session.worktreeCwd || session.cwd, tree.path)
    )
      ids.add(session.id);
  }
  return [...ids];
}

export const NO_BRANCH_LABEL = "No branch selected";

/** Keep the transcript and project identity while requiring a new working copy. */
export function detachSessionWorktree<T extends { cwd: string; worktreeCwd?: string }>(
  session: T,
  projectCwd: string,
  path: string,
) {
  return {
    ...session,
    cwd: isEqualOrInside(session.cwd, path) ? projectCwd : session.cwd,
    worktreeCwd: session.worktreeCwd || session.cwd,
    worktreeRemoved: true,
    branch: undefined,
    providerSessionId: undefined,
    context: undefined,
    pendingSwitch: undefined,
    pendingQuestion: undefined,
    busy: false,
    queueStatus: "paused" as const,
  };
}

/** Existing working copies stay bound; removed ones can be replaced in place. */
export function sessionInWorktree(session: Session, tree: Worktree): Session {
  if (
    !session.worktreeRemoved &&
    pathKey(sessionWorkCwd(session)) === pathKey(tree.path)
  )
    return session;
  const target =
    session.worktreeRemoved && !isBlankSession(session)
      ? appendReadyHandoff(
          session,
          session.harness,
          session.harness,
          `The previous working copy was deleted. Continue this conversation in ${tree.path}. Recheck the files before making changes.\n\n${buildDeterministicHandoff(session)}`,
        )
      : isBlankSession(session)
        ? session
        : {
            ...newSession(
              session.harness,
              session.cwd,
              session.model,
              session.runtimeMode,
              session.modelSettings,
            ),
            providerAccountId: session.providerAccountId,
          };
  return inTree(target, session.cwd, tree);
}

/** The same chat in the other working copy, with what was put in it since the move began. */
export function sessionMovedAlong(session: Session, tree: Worktree): Session {
  return session.worktreeRemoved ? sessionInWorktree(session, tree) : inTree(session, session.cwd, tree);
}

function inTree(target: Session, cwd: string, tree: Worktree): Session {
  return {
    ...target,
    worktreeRemoved: undefined,
    worktreeCwd:
      pathKey(tree.path) === pathKey(cwd) ? undefined : tree.path,
    branch: tree.branch ?? undefined,
    providerSessionId: undefined,
    context: undefined,
    pendingSwitch: undefined,
  };
}

export type RemoveWorktree = (
  cwd: string,
  path: string,
  force: boolean,
  keepSessions?: boolean,
  /** Kept, too, when files that Git ignores are only there. */
  keepIgnored?: boolean,
) => Promise<void | { sessionIds: string[]; projectCwd: string }>;

/**
 * Saves a chat for its new worktree until what is saved is the chat as it is: a draft, a queued message or another
 * model chosen meanwhile moves along. Undefined when `live` has it no longer.
 */
export async function moveWithSession(
  live: () => Session | undefined,
  tree: Worktree,
  save: (session: Session) => Promise<unknown>,
): Promise<Session | undefined> {
  for (let session = live(); session; ) {
    const moved = sessionMovedAlong(session, tree);
    await save(moved);
    const now = live();
    if (now === session) return moved;
    session = now;
  }
  return undefined;
}
