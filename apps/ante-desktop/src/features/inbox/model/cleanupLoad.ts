import {
  githubRepositories,
  groupProjectsByRepo,
  uniqueInboxProjects,
} from "./githubTasks";
import {
  cleanupLocal,
  cleanupOpenPrs,
  emptyGroups,
  groupPrs,
  leftoverWorktrees,
  mergedBranchItems,
  type CleanupData,
  type CleanupPrItem,
} from "./cleanup";
import { inboxReposToFetch, loadInboxRepoSettings } from "./inboxRepos";
import { listWorktrees } from "../../source-control/model/worktrees";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Scans the same watched repositories the inbox uses (detected and
 * switched on, plus those added in Settings › Inbox) plus each project's local branches and worktrees.
 * Read-only.
 */
export async function loadCleanup(
  projects: readonly { path: string }[],
  now = Date.now(),
): Promise<CleanupData> {
  const unique = uniqueInboxProjects(projects);
  const errors: string[] = [];
  const groups = emptyGroups();

  const discovery = await Promise.allSettled(
    unique.map((project) => githubRepositories(project.path)),
  );
  // Same list as the inbox fetch: detected repos that are switched on plus
  // the ones added in Settings › Inbox (those run from the first project).
  const repoSettings = loadInboxRepoSettings();
  const detected = discovery.flatMap((result, index) =>
    result.status === "fulfilled"
      ? inboxReposToFetch(result.value, { disabled: repoSettings.disabled, added: [] }).map(
          (repo) => ({ path: unique[index]!.path, repo }),
        )
      : [],
  );
  const resolved = [
    ...detected,
    ...(unique[0]
      ? repoSettings.added.map((repo) => ({ path: unique[0]!.path, repo }))
      : []),
  ];
  const repos = groupProjectsByRepo(resolved);

  const [prResults, localResults] = await Promise.all([
    Promise.allSettled(
      repos.map(async (project) =>
        (await cleanupOpenPrs(project.path, project.repo)).map(
          (pr): CleanupPrItem => ({
            ...pr,
            repo: project.repo,
            projectPath: project.path,
          }),
        ),
      ),
    ),
    Promise.allSettled(
      unique.map(async (project) => {
        const [local, trees] = await Promise.all([
          cleanupLocal(project.path),
          listWorktrees(project.path),
        ]);
        return { project, local, trees: trees.worktrees };
      }),
    ),
  ]);

  const prs: CleanupPrItem[] = [];
  for (const result of prResults) {
    if (result.status === "fulfilled") prs.push(...result.value);
    else errors.push(message(result.reason));
  }
  Object.assign(groups, groupPrs(prs, now));

  for (const result of localResults) {
    if (result.status === "rejected") {
      errors.push(message(result.reason));
      continue;
    }
    const { project, local, trees } = result.value;
    groups.branches.push(...mergedBranchItems(project.path, local, trees));
    groups.worktrees.push(...leftoverWorktrees(project.path, trees, local));
  }
  return { groups, errors: [...new Set(errors)] };
}
