import { invoke as invokeTauri } from "@tauri-apps/api/core";
import { invokeGit } from "./gitSettings";
import { open } from "@tauri-apps/plugin-dialog";
import { joinPath, slash } from "../../shared/lib/paths";
import { REMOTE_PATH_PREFIX } from "../../shared/lib/remotePaths";
import type { InterjectionMeta } from "../../features/sessions/model/session";

export { REMOTE_PATH_PREFIX } from "../../shared/lib/remotePaths";

type RemoteCommandRunner = (
  command: string,
  args: Record<string, unknown>,
) => Promise<unknown>;
let remoteRunner: RemoteCommandRunner | undefined;

/** Set once by the connections feature, which knows the connected machines. */
export function setRemoteCommandRunner(runner: RemoteCommandRunner) {
  remoteRunner = runner;
}

const isRemotePath = (value: unknown): boolean =>
  typeof value === "string"
    ? value.startsWith(REMOTE_PATH_PREFIX)
    : Array.isArray(value) && value.some(isRemotePath);
const PATH_ARGS = ["path", "cwd", "parent", "from", "destParent", "paths"];

/** Runs a command on the machine that owns its paths, so the same file and
 * Git UI works for a local project and one on a connected machine. */
/** `attended`: see `invokeGit`. */
export function invokeWorkspace<T>(command: string, args?: Record<string, unknown>, attended = true): Promise<T> {
  const options = args?.options;
  const remoteOptions =
    options && typeof options === "object" && !Array.isArray(options)
      ? isRemotePath((options as Record<string, unknown>).cwd)
      : false;
  if (args && (PATH_ARGS.some((key) => isRemotePath(args[key])) || remoteOptions)) {
    if (!remoteRunner)
      return Promise.reject(
        new Error("Connect this project’s machine to open its files."),
      );
    return remoteRunner(command, args) as Promise<T>;
  }
  return command.startsWith("git_") ? invokeGit<T>(command, args, attended) : invokeTauri<T>(command, args);
}

const invoke = invokeWorkspace;

export type OmpInterjectionAnchor = InterjectionMeta & {
  id: string;
  afterAssistantText: string;
  /** One-based occurrence among assistant messages with exactly this text. */
  afterOccurrence: number;
  /** Direct-concat live representation, with its own exact-text occurrence. */
  afterAssistantTextConcat?: string;
  afterConcatOccurrence?: number;
  text: string;
  /** Full text of a directly following text-only answer, if present. */
  followingAssistantText?: string | null;
  followingAssistantTextConcat?: string | null;
};

export function ompSessionInterjections(
  providerSessionId: string,
): Promise<OmpInterjectionAnchor[]> {
  return invoke<OmpInterjectionAnchor[]>("omp_session_interjections", {
    providerSessionId,
  });
}

/** One active-path assistant message in source order. Its newline and concat
 * representations are alternative forms of the same message, not two messages.
 */
export interface OmpAssistantText {
  text: string;
  concat: string;
}

export function ompActiveAssistantTexts(providerSessionId: string): Promise<OmpAssistantText[]> {
  return invoke<OmpAssistantText[]>("omp_active_assistant_texts", { providerSessionId });
}

export function claudeShellCommands(
  providerSessionId: string,
  providerAccountId: string | undefined,
  toolIds: string[],
): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("claude_shell_commands", {
    providerSessionId,
    providerAccountId,
    toolIds,
  });
}

export type FsEntry = {
  name: string;
  path: string;
  isDir: boolean;
  ignored: boolean;
};

export type ProjectLocation = {
  path: string;
  identity: string;
};

export function resolveProjectLocation(
  path: string,
  identity?: string,
): Promise<ProjectLocation | null> {
  return invoke<ProjectLocation | null>("resolve_project_location", {
    path,
    identity: identity ?? null,
  });
}

export type ExternalEditor = {
  id: string;
  name: string;
};

export function listExternalEditors(): Promise<ExternalEditor[]> {
  return invoke<ExternalEditor[]>("list_external_editors");
}

export function openInExternalEditor(
  editorId: string,
  cwd: string,
): Promise<void> {
  return invoke<void>("open_in_external_editor", { editorId, cwd });
}

export type ProjectFile = {
  name: string;
  path: string;
  relative: string;
  isDir?: boolean;
};

export function listDir(path: string): Promise<FsEntry[]> {
  return invoke<FsEntry[]>("list_dir", { path });
}

export type DiscoveredSkill = {
  name: string;
  description: string;
  path: string;
  scope: "project" | "user" | "builtin";
  source:
    | "agents"
    | "ante"
    | "claude"
    | "cursor"
    | "codex"
    | "opencode"
    | "pi"
    | "omp"
    | "fx"
    | "grok"
    | "hermes"
    | "antigravity"
    | "devin"
    | "plugin"
    | "ante-desktop";
};

export function listSkills(
  cwd: string,
  disabledPaths?: readonly string[] | null,
): Promise<DiscoveredSkill[]> {
  return invoke<DiscoveredSkill[]>("list_skills", {
    cwd,
    disabledPaths: disabledPaths ?? null,
  });
}

export function listProjectFiles(cwd: string): Promise<ProjectFile[]> {
  return invoke<ProjectFile[]>("list_project_files", { cwd });
}

export type GitDiffStats = {
  files: number;
  additions: number;
  deletions: number;
};

export function gitDiffStats(cwd: string): Promise<GitDiffStats> {
  return readGit<GitDiffStats>("git_diff_stats", cwd);
}

export type GitChangedFile = {
  path: string;
  relative: string;
  status: "modified" | "added" | "deleted" | "untracked" | string;
  additions: number;
  deletions: number;
  staged: boolean;
  unstaged: boolean;
};

export type GitDiffIndex = {
  branch: string | null;
  head: string | null;
  files: GitChangedFile[];
  additions: number;
  deletions: number;
  remote: string | null;
  upstream: string | null;
  defaultBranch: string | null;
  ahead: number;
  behind: number;
  aheadOfDefault: number;
  headPushed: boolean;
};

const pendingGitReads = new Map<string, Promise<unknown>>();
let gitReadEpoch = 0;

/** Share concurrent reads, and never resolve with a pre-mutation snapshot. */
function readGit<T>(command: string, cwd: string): Promise<T> {
  const key = `${command}\0${cwd}`;
  const pending = pendingGitReads.get(key);
  if (pending) return pending as Promise<T>;
  const epoch = gitReadEpoch;
  const request = invoke<T>(command, { cwd })
    .then(
      (result) => (epoch === gitReadEpoch ? result : readGit<T>(command, cwd)),
      (error) => {
        if (epoch !== gitReadEpoch) return readGit<T>(command, cwd);
        throw error;
      },
    )
    .finally(() => {
      if (pendingGitReads.get(key) === request) pendingGitReads.delete(key);
    });
  pendingGitReads.set(key, request);
  return request;
}

export function gitDiffIndex(cwd: string): Promise<GitDiffIndex> {
  return readGit<GitDiffIndex>("git_diff_index", cwd);
}

/** File list and counts only, for diff content views that do not need sync data. */
export function gitDiffFiles(cwd: string): Promise<GitDiffIndex> {
  return readGit<GitDiffIndex>("git_diff_files", cwd);
}

export type GitFileDiff = {
  path: string;
  relative: string;
  status: string;
  original: string;
  current: string;
  binary: boolean;
  tooLarge: boolean;
  /** The file is a symbolic link now, and `current` the path in it. */
  link?: boolean;
};

export type GitFileDiffKind = "staged" | "unstaged";

export function gitFileDiff(
  cwd: string,
  relative: string,
  kind: GitFileDiffKind = "unstaged",
): Promise<GitFileDiff> {
  return invoke<GitFileDiff>("git_file_diff", {
    cwd,
    relative,
    staged: kind === "staged",
  });
}

export type GitHistoryRef = {
  name: string;
  kind: "local" | "remote" | "tag" | string;
};

export type GitHistoryCommit = {
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  timestamp: number;
  subject: string;
  refs: GitHistoryRef[];
  head: boolean;
};

export type GitHistory = {
  head: string | null;
  commits: GitHistoryCommit[];
};

export function gitHistory(cwd: string, limit = 200): Promise<GitHistory> {
  return invoke<GitHistory>("git_history", { cwd, limit });
}

export function gitCommitFiles(
  cwd: string,
  sha: string,
): Promise<GitChangedFile[]> {
  return invoke<GitChangedFile[]>("git_commit_files", { cwd, sha });
}

export function gitCommitFileDiff(
  cwd: string,
  sha: string,
  relative: string,
): Promise<GitFileDiff> {
  return invoke<GitFileDiff>("git_commit_file_diff", { cwd, sha, relative });
}

export function gitStageContents(
  cwd: string,
  relative: string,
  contents: string,
  /** The staged text it was made from: refused when that is another one by now. */
  shown: string,
): Promise<void> {
  return invoke<void>("git_stage_contents", { cwd, relative, contents, shown });
}

export function gitStageFile(cwd: string, relative: string, attended = true): Promise<void> {
  return invoke<void>("git_stage_file", { cwd, relative }, attended);
}

export function gitUnstageFile(cwd: string, relative: string, attended = true): Promise<void> {
  return invoke<void>("git_unstage_file", { cwd, relative }, attended);
}

/** What a file held when a question about discarding it was about to be asked, or why it cannot be discarded. */
export type DiscardVersion = { relative: string; version: string | null; problem: string | null };

export function gitDiscardVersions(cwd: string, relatives: string[]): Promise<DiscardVersion[]> {
  return invoke<DiscardVersion[]>("git_discard_versions", { cwd, relatives });
}

/** Discards the file only while it still is that version. Otherwise it is kept, and the answer says why. */
export function gitDiscardFile(cwd: string, relative: string, version: string): Promise<string | null> {
  return invoke<string | null>("git_discard_file", { cwd, relative, version });
}

export function gitStageAll(cwd: string, attended = true): Promise<void> {
  return invoke<void>("git_stage_all", { cwd }, attended);
}

export function gitUnstageAll(cwd: string, attended = true): Promise<void> {
  return invoke<void>("git_unstage_all", { cwd }, attended);
}

export type GitFileLocation = { root: string; relative: string };

/** Each path's repository root and repo-relative path, or null outside git. */
export function gitLocateFiles(
  paths: string[],
): Promise<(GitFileLocation | null)[]> {
  return invoke<(GitFileLocation | null)[]>("git_locate_files", { paths });
}

/** Commit the index, or only `paths` (staging them first) when given. */
export function gitCommit(
  cwd: string,
  message: string,
  amend = false,
  paths?: string[],
  /** For an amend: the commit that was shown. It is refused when HEAD is another one by now. */
  head?: string | null,
  attended = true,
): Promise<void> {
  return invoke<void>("git_commit", {
    cwd, message, amend, ...(amend ? { head: head ?? null } : {}), ...(paths === undefined ? {} : { paths }),
  }, attended);
}

export function gitHeadMessage(cwd: string): Promise<string> {
  return invoke<string>("git_head_message", { cwd });
}

export type GitStagedContext = {
  branch: string | null;
  summary: string;
  patch: string;
};

export function gitStagedContext(cwd: string, paths?: readonly string[]): Promise<GitStagedContext> {
  return invoke<GitStagedContext>("git_staged_context", {
    cwd, ...(paths === undefined ? {} : { paths }),
  });
}

/** `branch`: the one that is shown. When another one is checked out by now, nothing is sent. A remote host does not compare it yet. */
export function gitPush(cwd: string, branch?: string | null): Promise<void> {
  return invoke<void>("git_push", { cwd, ...(branch ? { branch } : {}) });
}

export function gitPull(cwd: string): Promise<void> {
  return invoke<void>("git_pull", { cwd });
}

export function gitSync(cwd: string, branch?: string | null): Promise<void> {
  return invoke<void>("git_sync", { cwd, ...(branch ? { branch } : {}) });
}

export type GitRangeContext = {
  base: string;
  head: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
};

export function gitRangeContext(cwd: string): Promise<GitRangeContext> {
  return invoke<GitRangeContext>("git_range_context", { cwd });
}

export type GitPr = {
  number: number;
  title: string;
  url: string;
  state: string;
};

export function gitPrStatus(cwd: string): Promise<GitPr | null> {
  return invoke<GitPr | null>("git_pr_status", { cwd });
}

export function gitPrCreate(
  cwd: string,
  title: string,
  body: string,
  base: string,
  head: string,
): Promise<string> {
  return invoke<string>("git_pr_create", { cwd, title, body, base, head });
}

export type GitBranchInfo = {
  name: string;
  current: boolean;
  remote: string | null;
};

export type GitBranches = {
  current: string | null;
  detached: boolean;
  branches: GitBranchInfo[];
};

export function gitBranches(cwd: string): Promise<GitBranches> {
  return invoke<GitBranches>("git_branches", { cwd });
}

export function gitCheckout(
  cwd: string,
  name: string,
  remote?: string | null,
): Promise<string> {
  return invoke<string>("git_checkout", { cwd, name, remote: remote ?? null });
}

export function gitCreateBranch(cwd: string, name: string): Promise<string> {
  return invoke<string>("git_create_branch", { cwd, name });
}

export function gitStash(cwd: string, message?: string): Promise<void> {
  return invoke<void>("git_stash", { cwd, message: message ?? null });
}

/** Git refused a checkout because the working tree would be overwritten. */
export function isCheckoutBlockedByChanges(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("would be overwritten") ||
    text.includes("commit your changes or stash") ||
    text.includes("please move or remove them before")
  );
}

const GIT_CHANGED = "ante-git-changed";

/** Tell git UIs (diff pane, branch picker) to reload after a local git mutation. */
export function notifyGitChanged({ invalidatePending = true } = {}) {
  // Publishing an already-read index is not a mutation. All actual mutations
  // invalidate both new readers and original callers still awaiting old data.
  if (invalidatePending) {
    gitReadEpoch++;
    pendingGitReads.clear();
  }
  window.dispatchEvent(new Event(GIT_CHANGED));
}

export function subscribeGitChanged(listener: () => void): () => void {
  window.addEventListener(GIT_CHANGED, listener);
  return () => window.removeEventListener(GIT_CHANGED, listener);
}

export function createPath(
  parent: string,
  name: string,
  isDir: boolean,
): Promise<string> {
  return invoke<string>("create_path", { parent, name, isDir }).then(slash);
}

export function renamePath(path: string, name: string): Promise<string> {
  return invoke<string>("rename_path", { path, name }).then(slash);
}

/** How the error of `delete_path` starts when the file is still there because it could not go into the Trash. */
export const NOT_TRASHED = "Not moved to the Trash";

/** Into the Trash, unless `permanently`. */
export function deletePath(path: string, permanently = false): Promise<void> {
  return invoke<void>("delete_path", { path, permanently });
}

export function copyPath(from: string, destParent: string): Promise<string> {
  return invoke<string>("copy_path", { from, destParent }).then(slash);
}

export function movePath(from: string, destParent: string): Promise<string> {
  return invoke<string>("move_path", { from, destParent }).then(slash);
}

/**
 * Paths for files copied in a file manager, on macOS, Linux and Windows.
 * Rejects when the clipboard cannot be read; an empty list means it holds no
 * files.
 */
export function clipboardFilePaths(): Promise<string[]> {
  return invoke<string[]>("clipboard_file_paths").then((paths) =>
    paths.map(slash),
  );
}

/** Put the original file on the macOS clipboard, preserving its name and type. */
export function copyFileToClipboard(path: string): Promise<void> {
  return invoke<void>("copy_file_to_clipboard", { path });
}

export function revealPath(path: string): Promise<void> {
  return invoke<void>("reveal_path", { path });
}

export function openPathWithDefaultApp(path: string): Promise<void> {
  return invoke<void>("open_path_with_default_app", { path });
}

export function homeDir(): Promise<string> {
  return invoke<string>("home_dir");
}

/** The real paths (symlinks resolved) of these paths; null for one that does not resolve. */
export function canonicalPaths(paths: string[]): Promise<Record<string, string | null>> {
  return invoke<Record<string, string | null>>("canonical_paths", { paths });
}

/**
 * Folders chosen from the system picker. Multi-select is on, so several
 * projects can be opened in one pass; the dialog still returns a bare string
 * when only one was taken.
 */
export async function pickFolders(title = "Open projects"): Promise<string[]> {
  const selected = await open({
    directory: true,
    multiple: true,
    title,
  });
  if (Array.isArray(selected)) {
    return selected.filter((path) => !!path).map(slash);
  }
  return typeof selected === "string" && selected ? [slash(selected)] : [];
}

export async function pickFiles(title = "Attach files"): Promise<string[] | null> {
  const selected = await open({
    multiple: true,
    directory: false,
    title,
  });
  if (Array.isArray(selected)) {
    const paths = selected
      .filter((path): path is string => Boolean(path))
      .map(slash);
    return paths.length > 0 ? paths : null;
  }
  if (typeof selected === "string" && selected) return [slash(selected)];
  return null;
}

export function cloneRepo(url: string, parent: string): Promise<string> {
  return invoke<string>("clone_repo", { url, parent }).then(slash);
}

export function readFilePreview(
  path: string,
  maxLines = 6,
  startLine?: number,
): Promise<string[]> {
  return invoke<string[]>("read_file_preview", {
    path,
    maxLines,
    startLine,
  });
}

export type FileMtime = {
  path: string;
  mtimeMs: number | null;
};

export function statFiles(paths: string[]): Promise<FileMtime[]> {
  if (paths.length === 0) return Promise.resolve([]);
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const machine = path.startsWith(REMOTE_PATH_PREFIX)
      ? path.slice(REMOTE_PATH_PREFIX.length).split("/", 1)[0]
      : "";
    const group = groups.get(machine) ?? [];
    group.push(path);
    groups.set(machine, group);
  }
  return Promise.all(
    [...groups.values()].map((group) => invoke<FileMtime[]>("stat_files", { paths: group })),
  ).then((results) => {
    const byPath = new Map(results.flat().map((entry) => [entry.path, entry]));
    return paths.map((path) => byPath.get(path) ?? { path, mtimeMs: null });
  });
}

/** Refused where the file is not in `root`, also through a link. */
export function readTextFileInside(root: string, relative: string): Promise<string> {
  return invoke<string>("mobile_read_text_file", { root, relative });
}

export function readTextFile(path: string): Promise<string> {
  return invoke<string>("read_text_file", { path });
}

/** Raw bytes for media previews. Arrives as an ArrayBuffer, not base64. */
export async function readBinaryFile(path: string): Promise<Uint8Array> {
  const buffer = await invoke<ArrayBuffer | string>("read_binary_file", {
    path,
  });
  // A connected machine sends the bytes as base64 inside its JSON reply.
  return typeof buffer === "string"
    ? Uint8Array.from(atob(buffer), (char) => char.charCodeAt(0))
    : new Uint8Array(buffer);
}

/**
 * Bytes of an image a project's Markdown document shows. `path` is relative to
 * `root`, and the file is read only if it resolves inside `root`, symlinks
 * included. A connected machine already keeps every read inside its projects.
 */
export function readProjectImage(root: string, path: string): Promise<Uint8Array> {
  if (root.startsWith(REMOTE_PATH_PREFIX))
    return readBinaryFile(joinPath(root, path));
  return invokeTauri<ArrayBuffer>("read_project_image", { root, path }).then(
    (buffer) => new Uint8Array(buffer),
  );
}

export type GeneratedImageAsset = {
  path: string;
  mimeType: string;
  size: number;
};

export function saveGeneratedImage(input: {
  data: string;
  name: string;
}): Promise<GeneratedImageAsset> {
  return invoke<GeneratedImageAsset>("save_generated_image", input);
}

export function deleteGeneratedImages(paths: string[]): Promise<void> {
  return invoke<void>("delete_generated_images", { paths });
}

/** Whether every path leads into `root`, links followed, and not to its `.git` or to files that agents follow. */
export function pathsInside(root: string, paths: string[]): Promise<boolean> {
  return invoke<boolean>("paths_inside", { root, paths });
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  await invoke("write_text_file", { path, content });
}

/**
 * Writes only while the file still holds `expected`, whatever its line endings. False when it does not. The
 * comparison comes right before the write, which another program can still slip in between.
 */
export async function writeTextFileOver(path: string, content: string, expected: string): Promise<boolean> {
  return (await invoke<boolean | null>("write_text_file", { path, content, expected })) !== false;
}

/** Last path segment, or `/` for the filesystem root. */
export function basename(path: string): string {
  const trimmed = slash(path).replace(/\/+$/, "") || "/";
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed;
  const parts = trimmed.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}
