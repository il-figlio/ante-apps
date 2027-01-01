import { useEffect, useMemo, useState } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { projectName } from "../../../shared/lib/paths";
import {
  clearInboxCache,
  githubRepositories,
} from "../../inbox/model/githubTasks";
import {
  addInboxRepo,
  isInboxRepoEnabled,
  loadInboxRepoSettings,
  removeInboxRepo,
  saveInboxRepoSettings,
  setInboxRepoEnabled,
  subscribeInboxRepoSettings,
  type InboxRepoSettings,
} from "../../inbox/model/inboxRepos";
import {
  collectRailProjects,
  type RecentProject,
} from "../../projects/model/recents";

type Detected = { repo: string; projects: string[] };

/**
 * Settings › Inbox › Repositories: each project's `origin` repo with an
 * on/off switch, plus repos added by hand. The Inbox reads only these.
 */
export function InboxRepositories({
  cwd,
  recents,
}: {
  cwd: string;
  recents?: RecentProject[];
}) {
  const [settings, setSettings] = useState<InboxRepoSettings>(
    loadInboxRepoSettings,
  );
  useEffect(
    () =>
      subscribeInboxRepoSettings(() => setSettings(loadInboxRepoSettings())),
    [],
  );
  const [detected, setDetected] = useState<Detected[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const paths = useMemo(
    () => [...collectRailProjects(recents ?? [], cwd).values()].map((p) => p.path),
    [recents, cwd],
  );
  const pathsKey = paths.join("\n");

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled(paths.map((path) => githubRepositories(path))).then(
      (results) => {
        if (cancelled) return;
        const byRepo = new Map<string, Detected>();
        results.forEach((result, index) => {
          if (result.status !== "fulfilled") return;
          for (const repo of result.value) {
            const key = repo.toLowerCase();
            const entry = byRepo.get(key) ?? { repo, projects: [] };
            entry.projects.push(projectName(paths[index]!));
            byRepo.set(key, entry);
          }
        });
        setDetected([...byRepo.values()]);
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathsKey]);

  const commit = (
    change: (stored: InboxRepoSettings) => InboxRepoSettings,
  ) => {
    const next = change(loadInboxRepoSettings());
    const saved = saveInboxRepoSettings(next);
    setSettings(loadInboxRepoSettings());
    clearInboxCache();
    return saved;
  };

  const onAdd = () => {
    const result = addInboxRepo(
      loadInboxRepoSettings(),
      draft,
      (detected ?? []).map((item) => item.repo),
    );
    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (!commit(() => result.settings)) {
      setError("Could not save the list, so nothing was added.");
      return;
    }
    setError(null);
    setDraft("");
  };

  return (
    <>
      <div className="border-b border-content/5 px-4 py-3.5">
        <div className="text-[13px] font-medium text-content">Detected</div>
        <p className="mt-1 text-[12px] leading-relaxed text-content/45">
          Each project's origin repository. A fork's parent is not watched
          unless you add it below.
        </p>
        <div className="-mx-2 mt-2 flex flex-col gap-0.5">
          {detected === null ? (
            <p className="px-2 py-1 text-[12px] text-content/40">Detecting…</p>
          ) : detected.length === 0 ? (
            <p className="px-2 py-1 text-[12px] text-content/40">
              No GitHub origin found in your projects.
            </p>
          ) : (
            detected.map((item) => {
              const on = isInboxRepoEnabled(settings, item.repo);
              return (
                <div
                  key={item.repo}
                  className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-content"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {item.repo}
                    <span className="ml-1.5 text-content/40">
                      {item.projects.join(", ")}
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-label={`Watch ${item.repo}`}
                    aria-checked={on}
                    onClick={() =>
                      commit((stored) =>
                        setInboxRepoEnabled(stored, item.repo, !on),
                      )
                    }
                    className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                      on ? "bg-accent" : "bg-content/20"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 size-4 rounded-full bg-white transition-[left] ${
                        on ? "left-4.5" : "left-0.5"
                      }`}
                    />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
      <div className="px-4 py-3.5">
        <div className="text-[13px] font-medium text-content">Added</div>
        {settings.added.length > 0 ? (
          <div className="-mx-2 mt-2 flex flex-col gap-0.5">
            {settings.added.map((repo) => (
              <div
                key={repo}
                className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-content"
              >
                <span className="min-w-0 flex-1 truncate">{repo}</span>
                <SecondaryButton
                  aria-label={`Remove ${repo}`}
                  onClick={() =>
                    commit((stored) => removeInboxRepo(stored, repo))
                  }
                >
                  Remove
                </SecondaryButton>
              </div>
            ))}
          </div>
        ) : null}
        <div className="mt-2 flex max-w-full flex-wrap items-center gap-2">
          <label className="flex h-7 w-60 max-w-full shrink-0 items-center rounded-md border border-content/10 px-2 focus-within:border-content/20">
            <input
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") onAdd();
              }}
              placeholder="owner/name"
              aria-label="Repository to add"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content/35"
            />
          </label>
          <SecondaryButton onClick={onAdd} disabled={!draft.trim()}>
            Add repository
          </SecondaryButton>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-[12px] text-red-400/90">
            {error}
          </p>
        ) : null}
      </div>
    </>
  );
}
