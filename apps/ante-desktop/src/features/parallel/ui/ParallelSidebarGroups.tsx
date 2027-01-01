import { isOwnAnswer, isOwnDenial } from "../../../shared/lib/oneAnswer";
import { Fragment, useState } from "react";
import { pathKey } from "../../../shared/lib/paths";
import { Check, ChevronRight, X } from "../../../shared/ui/icons";
import { approvalFitsCard } from "../../sessions/model/approvalRequest";
import { ApprovalRequest } from "../../sessions/ui/ApprovalRequest";
import { parallelController } from "../model/parallelController";
import {
  groupSummaryLine,
  firstLine,
  isCouncil,
  isSwarm,
  memberStateLabel,
  memberTarget,
  slotCaption,
  type ParallelGroup,
  type ParallelMember,
} from "../model/parallelGroup";
import { rosterMemberLabel } from "../model/roster";
import { SwarmHive } from "./SwarmHive";
import { answeredMembers, councilMissingDisclosure } from "../model/council";
import { useParallelAwaiting, useParallelGroups } from "../model/useParallelGroups";
import { WorkingTreeDiffSurface } from "../../source-control/ui/workingTreeDiffSurface";
import {
  SLOT_WAIT_TITLE,
  slotWaitDetail,
} from "../../../integrations/harness/core/turnScheduler";

type Props = {
  /** Project the sidebar is showing. */
  cwd: string;
  onOpenSession: (sessionId: string) => void;
};

const GLYPH: Record<ParallelMember["state"], string> = {
  queued: "○",
  starting: "◐",
  waiting: "○",
  working: "◐",
  silent: "!",
  done: "●",
  failed: "●",
  stopped: "◌",
};

function DiffStat({ member }: { member: ParallelMember }) {
  if (!member.diff) return <span className="text-content/35">—</span>;
  return (
    <span className="tabular-nums">
      <span className="text-emerald-600 dark:text-emerald-400">
        +{member.diff.additions}
      </span>{" "}
      <span className="text-red-600 dark:text-red-400">
        −{member.diff.deletions}
      </span>
    </span>
  );
}

function MemberRow({
  group,
  member,
  onOpen,
}: {
  group: ParallelGroup;
  member: ParallelMember;
  onOpen: () => void;
}) {
  const modelLabel = rosterMemberLabel(memberTarget(group, member));
  const awaiting = useParallelAwaiting().has(member.sessionId);
  return (
    <button
      type="button"
      data-parallel-member={member.sessionId}
      data-state={member.state}
      data-awaiting-input={awaiting ? "true" : undefined}
      onClick={onOpen}
      title={
        awaiting
          ? "Needs your input: click to open this session and answer"
          : member.state === "queued"
          ? "Queued · starts when a slot frees"
          : member.state === "waiting"
          ? memberStateLabel(member)
          : (member.error ?? (member.branch || modelLabel))
      }
      className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] text-content/80 hover:bg-content/6"
    >
      <span aria-hidden className="w-3 shrink-0 self-start text-content/55">
        {GLYPH[member.state]}
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate ${member.branch ? "font-mono" : ""}`}>
          {member.branch || `Member ${member.n}`}
        </span>
        <span
          data-parallel-member-model
          className="block truncate text-[10px] text-content/45"
        >
          {modelLabel}
        </span>
        {member.state === "waiting" && member.slotWait ? (
          <span
            data-parallel-member-slot
            className="block truncate text-[10px] text-content/45"
          >
            {slotWaitDetail(member.slotWait)}
          </span>
        ) : null}
        {member.error && (member.state === "failed" || member.state === "stopped") ? (
          <span
            data-parallel-member-error
            className="block truncate text-[10px] text-red-600 dark:text-red-400"
          >
            {member.error}
          </span>
        ) : null}
      </span>
      <span
        className={
          awaiting
            ? "shrink-0 font-medium text-amber-600 dark:text-amber-400"
            : member.state === "failed"
              ? "shrink-0 text-red-600 dark:text-red-400"
              : "shrink-0 text-content/55"
        }
      >
        {awaiting
          ? "Needs your input"
          : member.state === "waiting"
            ? SLOT_WAIT_TITLE
            : memberStateLabel(member)}
      </span>
      {member.diff ? <DiffStat member={member} /> : null}
    </button>
  );
}

/**
 * A member (or the synthesizer) waits on a human (I-1e): Approve / Deny for a
 * tool approval, Open for anything else (a question) or to read first.
 */
function AwaitingActions({
  sessionId,
  onOpen,
}: {
  sessionId: string;
  onOpen: () => void;
}) {
  const awaiting = useParallelAwaiting().has(sessionId);
  if (!awaiting) return null;
  const approval = parallelController.canRespondApproval(sessionId);
  // Approve only beside the whole request; Open shows a longer one.
  const request = parallelController.pendingRequest(sessionId);
  const whole = approvalFitsCard(request);
  return (
    <div data-parallel-awaiting={sessionId}>
      {whole ? <ApprovalRequest request={request} card className="px-1.5 pl-6" /> : null}
      <div
        className="mb-0.5 flex items-center gap-1 px-1.5 pb-1 pl-6 text-[11px] text-content/55"
      >
        <span className="min-w-0 flex-1 truncate text-amber-600 dark:text-amber-400">
          {approval ? "Wants to run a tool" : "Asked a question"}
        </span>
        {approval ? (
          <>
            {whole ? (
              <button
                type="button"
                onClick={(event) => {
                  if (!isOwnAnswer(event)) return;
                  if (!parallelController.respondApproval(sessionId, "allow", request)) onOpen();
                }}
                className="h-5.5 shrink-0 rounded-md bg-selection px-2 text-content hover:bg-selection-hover"
              >
                Approve
              </button>
            ) : null}
            <button
              type="button"
              onClick={(event) => isOwnDenial(event) && parallelController.respondApproval(sessionId, "deny")}
              className="h-5.5 shrink-0 rounded-md px-2 text-content/80 hover:bg-content/8"
            >
              Deny
            </button>
          </>
        ) : null}
        <button
          type="button"
          onClick={onOpen}
          className="h-5.5 shrink-0 rounded-md px-2 text-content/80 hover:bg-content/8"
        >
          Open
        </button>
      </div>
    </div>
  );
}

/** Went silent: no harness events for the idle window. Retry or Stop. */
function SilentActions({
  group,
  member,
}: {
  group: ParallelGroup;
  member: ParallelMember;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-parallel-silent={member.sessionId}
      className="mb-0.5 flex items-center gap-1 px-1.5 pb-1 pl-6 text-[11px] text-content/55"
    >
      <span className="min-w-0 flex-1 truncate">
        {member.error ?? "No recent activity"}
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run(() => parallelController.retryMember(group.id, member.sessionId))
        }
        className="h-5.5 shrink-0 rounded-md bg-selection px-2 text-content hover:bg-selection-hover disabled:opacity-50"
      >
        Retry
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run(() => parallelController.stopMember(group.id, member.sessionId))
        }
        className="h-5.5 shrink-0 rounded-md px-2 text-content/80 hover:bg-content/8 disabled:opacity-50"
      >
        Stop
      </button>
    </div>
  );
}

function MemberDiff({ member }: { member: ParallelMember }) {
  return (
    <div
      data-parallel-diff={member.sessionId}
      className="mt-1 h-80 overflow-hidden rounded-md border border-stroke bg-background-base"
    >
      <WorkingTreeDiffSurface cwd={member.worktreePath} readOnly />
    </div>
  );
}

function ChooseCard({
  group,
  onOpenSession,
}: {
  group: ParallelGroup;
  onOpenSession: (id: string) => void;
}) {
  const [removeTrees, setRemoveTrees] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [diffOpen, setDiffOpen] = useState<string | null>(null);
  const keep = async (sessionId: string) => {
    setBusy(true);
    try {
      const result = await parallelController.keep(group.id, sessionId, {
        removeWorktrees: removeTrees,
      });
      if (result.skipped.length)
        setNotice(
          `${result.skipped.length} worktree${result.skipped.length === 1 ? "" : "s"} kept (not clean, in use, or with ignored files that only they have).`,
        );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-parallel-choose
      role="group"
      aria-label="Choose a result"
      className="mt-1 rounded-md border border-stroke p-1.5"
    >
      <div className="px-0.5 pb-1 text-[11px] font-medium text-content/70">
        Choose one to keep
      </div>
      <ul className="flex flex-col gap-1">
        {group.members.map((member) => (
          <li
            key={member.sessionId}
            data-parallel-choice={member.sessionId}
            className="rounded-md bg-content/4 p-1.5"
          >
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="min-w-0 flex-1 truncate font-mono text-content/80">
                {member.branch}
              </span>
              <span className="max-w-[45%] shrink truncate text-content/45">
                {rosterMemberLabel(memberTarget(group, member), { harness: false })}
              </span>
              <DiffStat member={member} />
            </div>
            <p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-content/55">
              {member.summary ||
                (member.state === "done"
                  ? "No summary"
                  : (member.error ?? memberStateLabel(member)))}
            </p>
            <div className="mt-1 flex items-center gap-1">
              <button
                type="button"
                onClick={() => onOpenSession(member.sessionId)}
                className="h-5.5 rounded-md px-2 text-[11px] text-content/80 hover:bg-content/8"
              >
                Review
              </button>
              <button
                type="button"
                aria-expanded={diffOpen === member.sessionId}
                onClick={() =>
                  setDiffOpen(diffOpen === member.sessionId ? null : member.sessionId)
                }
                className="h-5.5 rounded-md px-2 text-[11px] text-content/80 hover:bg-content/8"
              >
                {diffOpen === member.sessionId ? "Hide diff" : "Diff"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void keep(member.sessionId)}
                className="flex h-5.5 items-center gap-1 rounded-md bg-selection px-2 text-[11px] text-content hover:bg-selection-hover disabled:opacity-50"
              >
                <Check className="size-3" strokeWidth={1.75} />
                Keep
              </button>
            </div>
            {diffOpen === member.sessionId ? <MemberDiff member={member} /> : null}
          </li>
        ))}
      </ul>
      <label className="mt-1.5 flex items-start gap-1.5 px-0.5 text-[11px] leading-4 text-content/55">
        <input
          type="checkbox"
          checked={removeTrees}
          onChange={(event) => setRemoveTrees(event.target.checked)}
          className="mt-0.5"
        />
        <span>
          Also remove the other worktrees (clean ones only). Branches are always
          kept. Files Git ignores, such as .env or a local database, are deleted
          with them.
        </span>
      </label>
      {notice ? (
        <p className="px-0.5 pt-1 text-[11px] text-content/55">{notice}</p>
      ) : null}
    </div>
  );
}

function Group({
  group,
  onOpenSession,
}: {
  group: ParallelGroup;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(
    group.status === "running" ||
      group.status === "choosing" ||
      group.status === "synthesizing" ||
      group.status === "synthesized",
  );
  const [archivedOpen, setArchivedOpen] = useState(false);
  const council = isCouncil(group);
  const title = `${council ? "Council: " : ""}${firstLine(group.prompt, 60) || (council ? "Council" : "Parallel run")}`;
  const live = group.status === "running" || group.status === "synthesizing";
  const readOnly = council && group.council && !group.council.worktrees;
  const accessNote = readOnly
    ? "Members and synthesis are read-only, even if the parent chat has Full access. Some tools can be denied without a prompt."
    : council && group.status === "synthesizing"
      ? "Synthesis is read-only, even when members have their own worktrees."
      : undefined;
  const kept = group.members.find((m) => m.sessionId === group.keptSessionId);
  const alternatives = group.members.filter(
    (m) => group.archivedSessionIds?.includes(m.sessionId),
  );
  const queued = group.members.filter((m) => m.state === "queued").length;
  return (
    <li
      data-parallel-group={group.id}
      data-status={group.status}
      className="mb-1 rounded-md bg-content/5"
    >
      <div className="flex items-center gap-1 px-1.5 py-1.5">
        <button
          type="button"
          aria-expanded={open}
          title={accessNote}
          aria-description={accessNote}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronRight
            className={`size-3 shrink-0 text-content/50 transition-transform ${open ? "rotate-90" : ""}`}
            strokeWidth={1.75}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-semibold text-content">
              {title} ×{group.members.length}
            </span>
            <span className="block truncate text-[11px] text-content/50">
              {live && accessNote ? "Read-only · " : null}
              {group.status === "choosing"
                ? "Ready to choose"
                : group.status === "kept"
                  ? "Kept 1 · branches retained"
                  : group.status === "cancelled"
                    ? "Cancelled"
                    : group.status === "synthesizing"
                      ? "Synthesizing"
                      : group.status === "synthesized"
                        ? councilStatusLine(group)
                        : groupSummaryLine(group)}
            </span>
          </span>
        </button>
        {live ? (
          <button
            type="button"
            aria-label={council ? "Cancel council" : "Cancel parallel run"}
            title="Cancel: stops running members and marks queued ones stopped"
            onClick={() => void parallelController.cancel(group.id)}
            className="grid size-5 shrink-0 place-items-center rounded-md text-content/55 hover:bg-content/10 hover:text-content"
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        ) : group.status !== "choosing" ? (
          <button
            type="button"
            aria-label="Dismiss group"
            title={council ? "Hide this run; its member and synthesis threads stay nested under it" : "Dismiss the group; sessions and branches stay"}
            onClick={() => void parallelController.dismiss(group.id)}
            className="grid size-5 shrink-0 place-items-center rounded-md text-content/55 hover:bg-content/10 hover:text-content"
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="px-1 pb-1.5">
          {group.status === "kept" ? (
            <>
              {kept ? (
                <MemberRow
                  group={group}
                  member={kept}
                  onOpen={() => onOpenSession(kept.sessionId)}
                />
              ) : null}
              {alternatives.length ? (
                <div data-parallel-archived>
                  <button
                    type="button"
                    aria-expanded={archivedOpen}
                    onClick={() => setArchivedOpen(!archivedOpen)}
                    className="flex w-full items-center gap-1 px-1.5 py-1 text-left text-[11px] text-content/55 hover:text-content"
                  >
                    <ChevronRight
                      className={`size-3 transition-transform ${archivedOpen ? "rotate-90" : ""}`}
                      strokeWidth={1.75}
                    />
                    {alternatives.length}{" "}
                    {alternatives.length === 1
                      ? "alternative archived"
                      : "alternatives archived"}
                  </button>
                  {archivedOpen ? (
                    <ul className="px-1.5 pb-1 text-[11px] text-content/55">
                      {alternatives.map((m) => (
                        <li key={m.sessionId} className="truncate font-mono">
                          {m.branch}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : group.status === "choosing" ? (
            <ChooseCard group={group} onOpenSession={onOpenSession} />
          ) : council &&
            (group.status === "synthesizing" ||
              group.status === "synthesized") ? (
            <>
              <SynthesisCard group={group} onOpenSession={onOpenSession} />
              {group.members.map((member) => (
                <MemberRow
                  key={member.sessionId}
                  group={group}
                  member={member}
                  onOpen={() => onOpenSession(member.sessionId)}
                />
              ))}
            </>
          ) : (
            <>
              {group.members.map((member) => (
                <Fragment key={member.sessionId}>
                  <MemberRow
                    group={group}
                    member={member}
                    onOpen={() => onOpenSession(member.sessionId)}
                  />
                  {group.status === "running" ? (
                    <AwaitingActions
                      sessionId={member.sessionId}
                      onOpen={() => onOpenSession(member.sessionId)}
                    />
                  ) : null}
                  {member.state === "silent" && group.status === "running" ? (
                    <SilentActions group={group} member={member} />
                  ) : null}
                </Fragment>
              ))}
              {group.status === "running" && queued ? (
                <p className="px-1.5 pt-0.5 text-[11px] text-content/45">
                  {queued} queued · starts when a slot frees (
                  {slotCaption(group.members.length)})
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </li>
  );
}

function councilStatusLine(group: ParallelGroup): string {
  const synthesis = group.council?.synthesis;
  const answered = answeredMembers(group).length;
  const of = `${answered} of ${group.members.length} answered`;
  if (synthesis?.state === "done") return `Synthesis ready · ${of}`;
  if (group.council?.skipped) return `No synthesis · ${of}`;
  return `Synthesis ${synthesis?.state === "stopped" ? "stopped" : "failed"} · ${of}`;
}

/** Council result: the synthesis row, its first line and the saved note. */
function SynthesisCard({
  group,
  onOpenSession,
}: {
  group: ParallelGroup;
  onOpenSession: (id: string) => void;
}) {
  const council = group.council;
  const synthesis = council?.synthesis;
  const awaitingIds = useParallelAwaiting();
  const [retrying, setRetrying] = useState(false);
  if (!council) return null;
  const label = rosterMemberLabel(council.synthesizer);
  const missing = councilMissingDisclosure(group, rosterMemberLabel);
  const awaiting = awaitingIds.has(synthesis?.sessionId ?? "");
  const canRetry = parallelController.canRetrySynthesis(group.id);
  const retry = async () => {
    setRetrying(true);
    try {
      await parallelController.retrySynthesis(group.id);
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div
      data-council-synthesis={group.id}
      data-state={synthesis?.state ?? (council.skipped ? "skipped" : "queued")}
      data-awaiting-input={awaiting ? "true" : undefined}
      className="mb-1 rounded-md border border-stroke p-1.5"
    >
      <div className="flex items-center gap-1.5 text-[11px]">
        <span className="min-w-0 flex-1 truncate font-medium text-content/80">
          Synthesis
        </span>
        {awaiting ? (
          <span className="shrink-0 font-medium text-amber-600 dark:text-amber-400">
            Needs your input
          </span>
        ) : null}
        <span className="max-w-[60%] truncate text-content/45">{label}</span>
      </div>
      <p className="mt-0.5 line-clamp-3 text-[11px] leading-4 text-content/55">
        {synthesis?.answer
          ? firstLine(synthesis.answer, 240)
          : council.skipped
            ? council.skipped
            : synthesis && synthesis.state !== "done"
              ? (synthesis.error ?? memberStateLabel(synthesis))
              : "Waiting for members"}
      </p>
      {missing.length ? (
        <ul
          data-council-missing
          className="mt-1 list-disc pl-4 text-[11px] leading-4 text-amber-700 dark:text-amber-400"
        >
          {missing.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-1 flex items-center gap-1">
        {synthesis ? (
          <button
            type="button"
            onClick={() => onOpenSession(synthesis.sessionId)}
            className="h-5.5 rounded-md px-2 text-[11px] text-content/80 hover:bg-content/8"
          >
            {awaiting ? "Answer in synthesis" : "Open synthesis"}
          </button>
        ) : null}
        {canRetry ? (
          <button
            type="button"
            data-council-retry-synthesis
            disabled={retrying}
            onClick={() => void retry()}
            className="h-5.5 rounded-md bg-selection px-2 text-[11px] text-content hover:bg-selection-hover disabled:opacity-50"
          >
            Retry synthesis
          </button>
        ) : null}
        {group.status === "synthesized" ? (
          <span
            data-council-note
            title={council.noteError}
            className="min-w-0 flex-1 truncate text-right text-[11px] text-content/45"
          >
            {council.noteId
              ? `Saved to .ante/notes/council`
              : council.noteError
                ? "Note not saved"
                : "Saving note…"}
          </span>
        ) : null}
      </div>
      {synthesis && group.status === "synthesizing" ? (
        <AwaitingActions
          sessionId={synthesis.sessionId}
          onOpen={() => onOpenSession(synthesis.sessionId)}
        />
      ) : null}
      <div
        data-council-transcripts
        className="mt-1 flex flex-wrap items-center gap-x-1 text-[11px] text-content/45"
      >
        <span>Transcripts:</span>
        {group.members.map((member) => (
          <button
            key={member.sessionId}
            type="button"
            title={rosterMemberLabel(memberTarget(group, member))}
            onClick={() => onOpenSession(member.sessionId)}
            className="rounded px-1 text-content/70 underline-offset-2 hover:bg-content/8 hover:underline"
          >
            Member {member.n}
          </button>
        ))}
      </div>
    </div>
  );
}

function useProjectGroups(cwd: string) {
  return useParallelGroups().filter(
    (group) =>
      group.status !== "dismissed" &&
      pathKey(group.projectCwd) === pathKey(cwd),
  );
}

/** Only sessions reachable from a live Council card in this project's sidebar. */
export function useSidebarCouncilIds(cwd: string): ReadonlySet<string> {
  const groups = useProjectGroups(cwd);
  const ids = new Set<string>();
  if (!cwd || cwd === "~") return ids;
  for (const group of groups) {
    if (!isCouncil(group) || group.dismissed) continue;
    if (group.status !== "running" && group.status !== "synthesizing") continue;
    for (const member of group.members) ids.add(member.sessionId);
    const synthesis = group.council?.synthesis;
    if (group.status === "synthesizing" && synthesis) ids.add(synthesis.sessionId);
  }
  return ids;
}

/** One collapsible row per Parallel group, with the Choose card inline. */
export function ParallelSidebarGroups({ cwd, onOpenSession }: Props) {
  const here = useProjectGroups(cwd);
  const mine = here.filter((group) => !group.dismissed);
  const tucked = here.filter((group) => group.dismissed);
  if (!here.length) return null;
  return (
    <ul data-parallel-groups aria-label="Parallel runs" className="p-1.5 pb-0">
      {mine.map((group) => (
        isSwarm(group) ? (
          <SwarmHive key={group.id} group={group} onOpenSession={onOpenSession} />
        ) : (
          <Group key={group.id} group={group} onOpenSession={onOpenSession} />
        )
      ))}
      {tucked.length ? (
        <li data-parallel-dismissed className="px-1.5 pb-1 text-[11px] text-content/50">
          {tucked.map((group) => (
            <div key={group.id} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate">
                Council: {firstLine(group.prompt, 40) || "Council"} (hidden)
              </span>
              <button
                type="button"
                onClick={() => parallelController.restore(group.id)}
                className="rounded px-1 text-content/70 hover:bg-content/8"
              >
                Show
              </button>
            </div>
          ))}
        </li>
      ) : null}
    </ul>
  );
}
