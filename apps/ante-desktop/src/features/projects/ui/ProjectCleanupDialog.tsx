import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Loader } from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import { prettyCwd } from "../../../shared/lib/paths";
import { IGNORED_FILES_GO, shortList, type Worktree } from "../../source-control/model/worktrees";
import { loadRecents, sameProjectPath } from "../model/recents";
import { projectSessionCount, type ProjectSessionsChoice } from "../model/projectData";
import {
  branchDeletable,
  branchSelectedByDefault,
  branchSummary,
  removableWorktree,
  riskyCleanupCount,
  runProjectCleanup,
  scanProjectCleanup,
  worktreeKeepReason,
  worktreeSelectedByDefault,
  worktreeTickable,
  type CleanupBranch,
  type CleanupOutcome,
  type CleanupSelection,
  type ProjectCleanupScan,
} from "../model/projectCleanup";

type Props = {
  name: string;
  path: string;
  /** Other open projects' paths; their worktrees are never ticked by default. */
  otherProjectPaths?: readonly string[];
  onCancel: () => void;
  /** Called once the chosen git cleanup is done and the project may be removed. */
  /**
   * The window may still ask about unsaved files, and runs `cleanUp` only after that. False when the project stays.
   */
  onConfirm: (sessions: ProjectSessionsChoice, cleanUp?: () => Promise<boolean>) => unknown;
};

type Phase = "review" | "risk" | "running" | "failed";

/**
 * Removing a project is a cleanup, not just a delete: it lists the project's
 * worktrees and local branches and removes only what is safe by default
 * (clean worktrees, fully merged branches). Dirty worktrees and unmerged
 * branches stay unticked, and anything forced needs its own tick and a second
 * confirmation. Only local git state is touched; no remote is contacted.
 */
export function ProjectCleanupDialog({
  name,
  path,
  otherProjectPaths,
  onCancel,
  onConfirm,
}: Props) {
  const others = useMemo(
    () =>
      otherProjectPaths ??
      loadRecents()
        .map((item) => item.path)
        .filter((item) => !sameProjectPath(item, path)),
    [otherProjectPaths, path],
  );
  const [scan, setScan] = useState<ProjectCleanupScan | null>(null);
  const [sessionCount, setSessionCount] = useState<number | null>(null);
  const [sessions, setSessions] = useState<ProjectSessionsChoice>("archive");
  const [worktrees, setWorktrees] = useState<Set<string>>(new Set());
  const [branches, setBranches] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<Phase>("review");
  const [outcomes, setOutcomes] = useState<CleanupOutcome[]>([]);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void scanProjectCleanup(path).then((result) => {
      if (cancelled) return;
      setScan(result);
      setWorktrees(
        new Set(
          (result.worktrees ?? [])
            .filter((tree) => worktreeSelectedByDefault(tree, path, others))
            .map((tree) => tree.path),
        ),
      );
      setBranches(
        new Set(
          (result.branches?.branches ?? [])
            .filter(branchSelectedByDefault)
            .map((branch) => branch.name),
        ),
      );
    });
    void projectSessionCount(path).then((count) => {
      if (!cancelled) setSessionCount(count);
    });
    return () => {
      cancelled = true;
    };
  }, [path, others]);

  const allTrees = scan?.worktrees ?? [];
  const removableTrees = allTrees.filter((tree) => removableWorktree(tree, path));
  const branchRows = scan?.branches?.branches ?? [];

  // Worktrees that stay keep their branch checked out, so those branches can't go.
  const keptPaths = useMemo(
    () =>
      allTrees
        .filter((tree) => !worktrees.has(tree.path) ||
            !worktreeTickable(tree) ||
            !removableWorktree(tree, path),
        )
        .map((tree) => tree.path),
    [allTrees, worktrees, path],
  );

  const selection: CleanupSelection = useMemo(
    () => ({
      worktrees: removableTrees
        .filter((tree) => worktrees.has(tree.path) && worktreeTickable(tree))
        .map((tree) => ({
          path: tree.path,
          branch: tree.branch,
          force: tree.dirty !== false,
          shown: tree,
        })),
      branches: branchRows
        .filter(
          (branch) =>
            branches.has(branch.name) && branchDeletable(branch, keptPaths),
        )
        .map((branch) => ({ name: branch.name, force: !branch.merged, tip: branch.tip })),
    }),
    [removableTrees, branchRows, worktrees, branches, keptPaths],
  );
  const risky = riskyCleanupCount(selection);
  const busy = phase === "running";
  const loading = scan === null;

  const toggle = (
    set: Set<string>,
    update: (next: Set<string>) => void,
    key: string,
  ) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    update(next);
  };

  const run = async (withCleanUp = true) => {
    setPhase("running");
    setProblem(null);
    let failed = !withCleanUp;
    const cleanUp = async () => {
      const results =
        selection.worktrees.length + selection.branches.length > 0
          ? await runProjectCleanup(path, selection)
          : [];
      setOutcomes(results);
      failed = results.some((result) => !result.ok);
      return !failed;
    };
    try {
      if ((await (withCleanUp ? onConfirm(sessions, cleanUp) : onConfirm(sessions))) !== false) return;
    } catch (error) {
      setProblem(`The project was not removed. ${error instanceof Error ? error.message : String(error)}`);
    }
    setPhase(failed ? "failed" : "review");
  };

  const onRemove = () => {
    if (busy) return;
    if (risky > 0 && phase !== "risk") {
      setPhase("risk");
      return;
    }
    void run();
  };

  return (
    <Modal
      title="Remove project"
      description={`${name} · ${prettyCwd(path)}`}
      size="md"
      fitViewport
      onClose={busy ? () => undefined : onCancel}
    >
      <div className="flex flex-col gap-5 p-4">
        <p className="text-[12px] leading-snug text-content/55">
          The folder on disk stays put and opening it again brings the project
          back. Review what to clean up first. Nothing is pushed and no remote
          is touched.
        </p>

        {loading ? (
          <p className="flex items-center gap-2 text-[12px] text-content/45">
            <Loader className="size-3.5 animate-spin" aria-hidden />
            Checking worktrees and branches…
          </p>
        ) : null}

        {!loading && scan.worktrees === null && scan.branches === null ? (
          <p className="text-[12px] text-content/45">
            Not a git repository, so there are no worktrees or branches to clean
            up.
          </p>
        ) : null}

        {removableTrees.length > 0 ? (
          <Section
            title="Worktrees"
            note={`Clean worktrees with nothing unpushed are removed by default. ${IGNORED_FILES_GO} Conversations that ran in them are kept.`}
          >
            {removableTrees.map((tree) => (
              <WorktreeRow
                key={tree.path}
                tree={tree}
                checked={worktrees.has(tree.path) && worktreeTickable(tree)}
                disabled={busy || !worktreeTickable(tree)}
                reason={worktreeKeepReason(tree, others)}
                onToggle={() => toggle(worktrees, setWorktrees, tree.path)}
              />
            ))}
          </Section>
        ) : null}

        {branchRows.length > 0 ? (
          <Section
            title="Local branches"
            note={`Merged branches are deleted with git branch -d. Unmerged ones stay unless you tick them.${
              scan?.branches?.defaultBranch
                ? ` Merged means into ${scan.branches.defaultBranch}.`
                : ""
            }`}
          >
            {branchRows.map((branch) => (
              <BranchRow
                key={branch.name}
                branch={branch}
                deletable={branchDeletable(branch, keptPaths)}
                checked={
                  branches.has(branch.name) && branchDeletable(branch, keptPaths)
                }
                disabled={busy}
                onToggle={() => toggle(branches, setBranches, branch.name)}
              />
            ))}
          </Section>
        ) : null}

        <Section
          title="Conversations"
          note={
            sessionCount == null
              ? undefined
              : sessionCount === 0
                ? "This project has no saved conversations."
                : `${sessionCount} saved conversation${sessionCount === 1 ? "" : "s"}.`
          }
        >
          <ChoiceRow
            name="sessions"
            checked={sessions === "archive"}
            disabled={busy}
            onSelect={() => setSessions("archive")}
            label="Archive conversations"
            detail="Moves them to Settings › Archive, where they can be restored or deleted."
          />
          <ChoiceRow
            name="sessions"
            checked={sessions === "keep"}
            disabled={busy}
            onSelect={() => setSessions("keep")}
            label="Keep conversations as they are"
            detail="Leaves them in history and search; the project leaves the sidebar."
          />
        </Section>

        <Section title="Project data">
          <p className="px-2 py-1 text-[12px] leading-snug text-content/55">
            The project's logo, background, group, provider and sidebar
            settings are removed from this app.
          </p>
        </Section>

        {phase === "risk" ? (
          <p
            role="alert"
            className="rounded-md border border-red-400/30 bg-red-400/10 px-3 py-2 text-[12px] leading-snug text-red-300"
          >
            {risky === 1
              ? "1 ticked row discards uncommitted changes or deletes unmerged work."
              : `${risky} ticked rows discard uncommitted changes or delete unmerged work.`}{" "}
            This cannot be undone.
          </p>
        ) : null}

        {phase === "failed" ? (
          <div role="alert" className="flex flex-col gap-1 text-[12px]">
            <p className="text-red-300">
              Some cleanup did not finish. The project is still here.
            </p>
            {outcomes.map((outcome) => (
              <p
                key={`${outcome.kind}:${outcome.label}`}
                className={outcome.ok ? "text-content/45" : "text-red-300/90"}
              >
                {outcome.ok ? "Done" : "Failed"} · {outcome.kind} {outcome.label}
                {outcome.error ? `: ${outcome.error}` : ""}
              </p>
            ))}
          </div>
        ) : null}

        {problem ? (
          <p role="alert" className="break-words text-[12px] text-red-300">
            {problem}
          </p>
        ) : null}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={phase === "risk" ? () => setPhase("review") : onCancel}
            disabled={busy}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content disabled:opacity-40"
          >
            {phase === "risk" ? "Back" : "Cancel"}
          </button>
          <button
            type="button"
            onClick={phase === "failed" ? () => void run(false) : onRemove}
            disabled={busy || loading}
            className="flex items-center gap-1.5 rounded-md bg-red-500/20 px-3 py-1.5 text-[12px] font-medium text-red-300 hover:bg-red-500/30 disabled:opacity-40"
          >
            {busy ? <Loader className="size-3.5 animate-spin" aria-hidden /> : null}
            {phase === "failed"
              ? "Remove project anyway"
              : phase === "risk"
                ? "Discard and remove"
                : "Remove project"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-[13px] font-medium text-content">{title}</h3>
      {note ? (
        <p className="text-[11px] leading-snug text-content/45">{note}</p>
      ) : null}
      <div className="-mx-2 mt-1 flex max-h-56 flex-col gap-0.5 overflow-y-auto">
        {children}
      </div>
    </section>
  );
}

function RowShell({
  checked,
  disabled,
  onToggle,
  label,
  meta,
  tone,
  title,
}: {
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  label: string;
  meta: string;
  tone?: "warn";
  title?: string;
}) {
  return (
    <label
      title={title}
      className={`flex items-start gap-2 rounded-md px-2 py-1 text-[12px] hover:bg-content/5 ${
        disabled ? "opacity-50" : "cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onToggle}
        aria-label={label}
        className="mt-0.5 shrink-0"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-content">{label}</span>
        <span
          className={`block truncate text-[11px] ${
            tone === "warn" ? "text-amber-300/80" : "text-content/45"
          }`}
        >
          {meta}
        </span>
      </span>
    </label>
  );
}

function WorktreeRow({
  tree,
  checked,
  disabled,
  reason,
  onToggle,
}: {
  tree: Worktree;
  checked: boolean;
  disabled: boolean;
  reason: string | null;
  onToggle: () => void;
}) {
  const state =
    tree.dirty === true
      ? `uncommitted changes${tree.changed?.length ? `: ${shortList(tree.changed)}` : ""}`
      : tree.dirty === false
        ? "clean"
        : "status unknown";
  const unpushed =
    tree.unpushed != null && tree.unpushed > 0
      ? ` · ${tree.unpushed} commit${tree.unpushed === 1 ? "" : "s"} not on a remote`
      : "";
  const lost = [
    ...(tree.ignored?.length ? [`ignored files: ${shortList(tree.ignored)}`] : []),
    ...(tree.unseen?.length ? [`changes Git does not see: ${shortList(tree.unseen)}`] : []),
    ...(tree.submodules?.length ? [`submodules not checked: ${shortList(tree.submodules)}`] : []),
  ];
  return (
    <RowShell
      checked={checked}
      disabled={disabled}
      onToggle={onToggle}
      label={tree.branch ?? "(detached)"}
      meta={`${reason ? `${reason} · ` : ""}${[state, ...lost].join(" · ")}${unpushed} · ${prettyCwd(tree.path)}${
        checked && tree.dirty !== false ? " · will discard changes" : ""
      }`}
      tone={tree.dirty !== false || lost.length ? "warn" : undefined}
      title={[tree.path, ...lost].join("\n")}
    />
  );
}

function BranchRow({
  branch,
  deletable,
  checked,
  disabled,
  onToggle,
}: {
  branch: CleanupBranch;
  deletable: boolean;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const reason = branch.isDefault
    ? "default branch, kept"
    : branch.isCurrent
      ? "checked out, kept"
      : !deletable
        ? "checked out in a worktree that stays"
        : null;
  return (
    <RowShell
      checked={checked}
      disabled={disabled || !deletable}
      onToggle={onToggle}
      label={branch.name}
      meta={`${reason ? `${reason} · ` : ""}${branchSummary(branch)}${
        checked && !branch.merged ? " · will force delete" : ""
      }`}
      tone={!branch.merged && deletable ? "warn" : undefined}
    />
  );
}

function ChoiceRow({
  name,
  checked,
  disabled,
  onSelect,
  label,
  detail,
}: {
  name: string;
  checked: boolean;
  disabled: boolean;
  onSelect: () => void;
  label: string;
  detail: string;
}) {
  return (
    <label
      className={`flex items-start gap-2 rounded-md px-2 py-1 text-[12px] hover:bg-content/5 ${
        disabled ? "opacity-50" : "cursor-pointer"
      }`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
        className="mt-0.5 shrink-0"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-content">{label}</span>
        <span className="block text-[11px] text-content/45">{detail}</span>
      </span>
    </label>
  );
}
