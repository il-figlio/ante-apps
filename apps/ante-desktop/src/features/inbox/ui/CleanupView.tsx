import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  GitBranch,
  GitMerge,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Trash2,
} from "../../../shared/ui/icons";
import { pathKey, projectName } from "../../../shared/lib/paths";
import {
  createWorktree,
  listWorktrees,
  shortList,
  type RemoveWorktree,
} from "../../source-control/model/worktrees";
import {
  CLEANUP_GROUP_LABELS,
  canFixPr,
  cleanupClosePr,
  cleanupDeleteBranch,
  chooseFixTree,
  cleanupPrepareBranch,
  emptyGroups,
  fixPrompt,
  isBehind,
  isConflicting,
  isFailing,
  stillAsShown,
  type CleanupBranchItem,
  type CleanupData,
  type CleanupGroupId,
  type CleanupPrItem,
  type CleanupWorktreeItem,
} from "../model/cleanup";
import { loadCleanup } from "../model/cleanupLoad";
import { formatRelativeTime } from "../model/githubTasks";

export type CleanupFixRequest = {
  cwd: string;
  worktreePath: string;
  title: string;
  prompt: string;
};

type Props = {
  /** The Inbox's source-tab row, so the user can switch back. */
  header: ReactNode;
  projects: readonly { path: string }[];
  active?: boolean;
  onStartFix?: (request: CleanupFixRequest) => void | Promise<void>;
  /** The app's own way: it also stops for unsaved files that are open, and for terminals. */
  onRemoveWorktree: RemoveWorktree;
};

const GROUP_ORDER: CleanupGroupId[] = [
  "conflicts",
  "failing",
  "stale",
  "branches",
  "worktrees",
];

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function ActionButton({
  label,
  onClick,
  disabled,
  title,
  danger,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={`h-5 rounded px-1.5 text-[11px] leading-none disabled:cursor-default disabled:opacity-40 ${
        danger
          ? "text-red-400/80 hover:bg-red-400/10 hover:text-red-400"
          : "text-content/60 hover:bg-content/10 hover:text-content"
      }`}
    >
      {label}
    </button>
  );
}

function Chip({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
        warn ? "bg-red-400/10 text-red-400" : "bg-content/10 text-content/60"
      }`}
    >
      {children}
    </span>
  );
}

function Row({
  icon,
  title,
  meta,
  chips,
  actions,
  onOpen,
}: {
  icon: ReactNode;
  title: string;
  meta: string;
  chips?: ReactNode;
  actions: ReactNode;
  onOpen?: () => void;
}) {
  return (
    <li className="flex flex-col rounded-md border border-transparent px-2.5 py-2 text-content/80 hover:bg-content/5 hover:text-content">
      <span className="flex min-w-0 items-center gap-1.5">
        {icon}
        <button
          type="button"
          title={title}
          disabled={!onOpen}
          onClick={onOpen}
          className="min-w-0 flex-1 truncate text-left text-[13px] font-medium disabled:cursor-default"
        >
          {title}
        </button>
      </span>
      <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-content/50">
        <span className="min-w-0 truncate">{meta}</span>
        {chips}
      </span>
      <span className="mt-1 flex items-center gap-1">{actions}</span>
    </li>
  );
}

export function CleanupView({ header, projects, active = true, onStartFix, onRemoveWorktree }: Props) {
  const [data, setData] = useState<CleanupData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const seq = useRef(0);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const refresh = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const next = await loadCleanup(projectsRef.current);
      if (id === seq.current) setData(next);
    } catch (error) {
      if (id === seq.current)
        setData({ groups: emptyGroups(), errors: [errorText(error)] });
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setActionError(null);
    try {
      await action();
      await refresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const fix = (pr: CleanupPrItem) =>
    run(`fix:${pr.repo}#${pr.number}`, async () => {
      if (!canFixPr(pr) || !onStartFix) return;
      const cwd = pr.projectPath;
      const choice = chooseFixTree(
        pr.headRefName,
        (await listWorktrees(cwd)).worktrees,
      );
      if (choice.kind === "error") throw new Error(choice.message);
      let worktreePath: string;
      if (choice.kind === "reuse") {
        worktreePath = choice.path;
      } else {
        await cleanupPrepareBranch(cwd, pr.headRefName, pr.headRefOid);
        worktreePath = (await createWorktree(cwd, pr.headRefName, "", true)).path;
      }
      await onStartFix({
        cwd,
        worktreePath,
        title: `Fix #${pr.number}: ${pr.title}`,
        prompt: fixPrompt(pr),
      });
    });

  const closePr = async (pr: CleanupPrItem) => {
    const ok = await ask(
      `Close #${pr.number} "${pr.title}" in ${pr.repo}? The branch is kept.`,
      { title: "Close pull request", kind: "warning" },
    );
    if (ok)
      await run(`close:${pr.repo}#${pr.number}`, () =>
        cleanupClosePr(pr.projectPath, pr.repo, pr.number),
      );
  };

  const deleteBranch = async (item: CleanupBranchItem) => {
    const ok = await ask(
      `Delete local branch "${item.name}"? It is fully merged into ${item.defaultBranch}; only a safe delete is attempted.`,
      { title: "Delete merged branch", kind: "warning" },
    );
    if (ok)
      await run(`branch:${item.projectPath}:${item.name}`, () =>
        cleanupDeleteBranch(item.projectPath, item.name),
      );
  };

  const removeTree = async (item: CleanupWorktreeItem) => {
    const ok = await ask(
      `Remove the clean worktree for "${item.branch}" (${item.path})? Its branch is ${item.reason === "merged" ? "merged" : "gone from the remote"}. ${item.ignored.length ? `Deleted with it, and Git has no copy: ${shortList(item.ignored)}.` : "Files Git ignores are deleted with it."}${item.sessionCount ? ` ${item.sessionCount === 1 ? "A chat uses it. The chat stays" : `${item.sessionCount} chats use it. They stay`}, but a reply that is running there stops.` : ""}`,
      { title: "Remove worktree", kind: "warning" },
    );
    if (ok)
      await run(`tree:${item.path}`, async () => {
        const { worktrees } = await listWorktrees(item.projectPath);
        const now = worktrees.find((tree) => pathKey(tree.path) === pathKey(item.path));
        if (!stillAsShown(item, now)) {
          await refresh();
          throw new Error("This worktree changed since the list was made, so nothing was deleted. Look at it again.");
        }
        // Never forced: with changes in it, it stays.
        await onRemoveWorktree(item.projectPath, item.path, false, true);
      });
  };

  const groups = data?.groups ?? emptyGroups();
  const total = GROUP_ORDER.reduce((n, id) => n + groups[id].length, 0);

  const prRow = (pr: CleanupPrItem, fixable: boolean) => (
    <Row
      key={`${pr.repo}#${pr.number}`}
      icon={
        <GitPullRequest
          className="size-3 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
      }
      title={`#${pr.number} ${pr.title}`}
      meta={`${pr.repo} · ${pr.headRefName} · ${formatRelativeTime(pr.updatedAt)}`}
      onOpen={() => void openUrl(pr.url)}
      chips={
        <>
          {isConflicting(pr) ? <Chip warn>Conflicts</Chip> : null}
          {isBehind(pr) ? <Chip>Behind</Chip> : null}
          {isFailing(pr) ? (
            <Chip warn>
              Failing{pr.failingChecks.length ? ` ${pr.failingChecks.length}` : ""}
            </Chip>
          ) : null}
          {pr.isDraft ? <Chip>Draft</Chip> : null}
        </>
      }
      actions={
        <>
          {fixable ? (
            <ActionButton
              label="Fix with Ante agent"
              title={
                canFixPr(pr)
                  ? "Open a worktree on this branch and start an Ante session. Nothing is pushed."
                  : "Pull requests from forks cannot be fixed from here"
              }
              disabled={!canFixPr(pr) || !onStartFix || busy !== null}
              onClick={() => void fix(pr)}
            />
          ) : null}
          <ActionButton
            label="Close PR"
            danger
            disabled={busy !== null}
            onClick={() => void closePr(pr)}
          />
        </>
      }
    />
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center border-b border-stroke">
        <div className="min-w-0 flex-1">{header}</div>
        <button
          type="button"
          aria-label="Refresh cleanup"
          title="Refresh"
          onClick={() => void refresh()}
          className="mr-2 grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content"
        >
          {loading ? (
            <LoaderCircle className="size-3.5 animate-spin" strokeWidth={1.75} />
          ) : (
            <RefreshCw className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
      </div>
      {actionError ? (
        <p role="alert" className="px-3 py-2 text-xs text-red-400">
          {actionError}
        </p>
      ) : null}
      {data?.errors.map((error) => (
        <p key={error} className="px-3 py-1 text-[11px] text-content/50">
          {error}
        </p>
      ))}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-none">
        {loading && !data ? (
          <div className="flex justify-center py-10 text-content/40">
            <LoaderCircle className="size-4 animate-spin" strokeWidth={1.75} />
          </div>
        ) : total === 0 ? (
          <p className="px-3 py-2 text-[12px] text-content/50">
            Nothing to clean up
          </p>
        ) : (
          GROUP_ORDER.map((id) =>
            groups[id].length === 0 ? null : (
              <section key={id} aria-label={CLEANUP_GROUP_LABELS[id]}>
                <h3 className="px-3 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-content/45">
                  {CLEANUP_GROUP_LABELS[id]}
                  <span className="ml-1.5 tabular-nums">{groups[id].length}</span>
                </h3>
                <ul className="flex flex-col gap-0.5 px-1.5">
                  {id === "branches"
                    ? groups.branches.map((item) => (
                        <Row
                          key={`${item.projectPath}:${item.name}`}
                          icon={
                            <GitMerge
                              className="size-3 shrink-0 text-content/45"
                              strokeWidth={1.75}
                            />
                          }
                          title={item.name}
                          meta={`${projectName(item.projectPath)} · merged into ${item.defaultBranch}`}
                          actions={
                            <ActionButton
                              label="Delete branch"
                              danger
                              disabled={busy !== null}
                              onClick={() => void deleteBranch(item)}
                            />
                          }
                        />
                      ))
                    : id === "worktrees"
                      ? groups.worktrees.map((item) => (
                          <Row
                            key={item.path}
                            icon={
                              <GitBranch
                                className="size-3 shrink-0 text-content/45"
                                strokeWidth={1.75}
                              />
                            }
                            title={item.branch}
                            meta={`${projectName(item.projectPath)} · ${item.path}`}
                            chips={
                              <>
                                <Chip>{item.reason === "merged" ? "Merged" : "Gone"}</Chip>
                                <Chip>Clean</Chip>
                              </>
                            }
                            actions={
                              <ActionButton
                                label="Remove worktree"
                                danger
                                disabled={busy !== null}
                                onClick={() => void removeTree(item)}
                              />
                            }
                          />
                        ))
                      : groups[id].map((pr) => prRow(pr, id !== "stale"))}
                </ul>
              </section>
            ),
          )
        )}
      </div>
    </div>
  );
}

export { Trash2 as CleanupIcon };
