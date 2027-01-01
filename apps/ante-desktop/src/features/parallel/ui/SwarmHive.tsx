import { useState } from "react";
import { ChevronRight, X } from "../../../shared/ui/icons";
import { parallelController } from "../model/parallelController";
import {
  clampSwarmCap,
  firstLine,
  isActive,
  memberMachine,
  memberStateLabel,
  SWARM_CAP_MAX,
  swarmTally,
  type ParallelGroup,
  type ParallelMember,
  type SwarmHold,
} from "../model/parallelGroup";
import { useParallelAwaiting } from "../model/useParallelGroups";
import { visible } from "../../mobile/model/phoneToolApprovals";
import {
  SWARM_SAFE_FILL,
  saveSwarmColorBlind,
  useSwarmColorBlind,
  type SwarmTileKind,
} from "../model/swarmPalette";

/** Which of the legend's kinds a tile is; a failed check counts as failed. */
function tileKind(member: ParallelMember): SwarmTileKind {
  if (member.check?.state === "failed") return "failed";
  switch (member.state) {
    case "queued":
      return "queued";
    case "starting":
    case "working":
      return "running";
    case "waiting":
      return "waiting";
    case "silent":
      return "stalled";
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
}

/** Tile fill by member state; a failed check turns a finished tile red. */
function tileClass(member: ParallelMember): string {
  if (member.check?.state === "failed") return "bg-red-500/70 dark:bg-red-400/70";
  switch (member.state) {
    case "queued":
      return "border border-content/25 bg-transparent";
    case "starting":
    case "working":
      return "animate-pulse bg-sky-500/70 dark:bg-sky-400/70";
    case "waiting":
      return "border border-amber-500/60 bg-amber-500/15";
    case "silent":
      return "bg-amber-500/70 dark:bg-amber-400/70";
    case "done":
      return member.check?.state === "running"
        ? "animate-pulse bg-emerald-500/40"
        : "bg-emerald-500/75 dark:bg-emerald-400/75";
    case "failed":
      return "bg-red-500/70 dark:bg-red-400/70";
    case "stopped":
      return "bg-content/20";
  }
}

const LEGEND: [SwarmTileKind, string][] = [
  ["queued", "border border-content/35"],
  ["running", "bg-sky-500/70"],
  ["done", "bg-emerald-500/75"],
  ["failed", "bg-red-500/70"],
  ["stalled", "bg-amber-500/70"],
];

/** A colour-blind swatch or tile: the safe fill, outlined when it has none. */
function safeStyle(kind: SwarmTileKind) {
  return kind === "queued" ? undefined : { backgroundColor: SWARM_SAFE_FILL[kind] };
}

const HOLD_LINE: Record<SwarmHold, string> = {
  held: "On hold: running agents finish, no new ones start",
  memory: "Waiting: the machine is under memory pressure",
  cap: "Rest wait for a free slot",
};

function checkLine(member: ParallelMember): string | undefined {
  switch (member.check?.state) {
    case "passed":
      return "Check passed";
    case "failed":
      return "Check failed";
    case "running":
      return "Checking…";
    case "skipped":
      return `Check skipped${member.check.output ? `: ${member.check.output}` : ""}`;
    case "needs-approval":
      return "Check waits for you to approve .ante/swarm-check";
    default:
      return undefined;
  }
}

function Tile({
  member,
  selected,
  awaiting,
  safe,
  onSelect,
}: {
  member: ParallelMember;
  selected: boolean;
  awaiting: boolean;
  /** Colour-blind mode: fills that stay distinct with colour blindness. */
  safe: boolean;
  onSelect: () => void;
}) {
  const check = member.check?.state;
  const kind = tileKind(member);
  return (
    <button
      type="button"
      data-swarm-tile={member.n}
      data-state={member.state}
      data-check={check}
      data-awaiting-input={awaiting ? "true" : undefined}
      aria-pressed={selected}
      aria-label={`${member.item ?? member.n}: ${memberStateLabel(member)}`}
      title={[member.item, memberStateLabel(member), checkLine(member)].filter(Boolean).join(" · ")}
      onClick={onSelect}
      data-kind={kind}
      style={safe ? safeStyle(kind) : undefined}
      className={`relative size-5 rounded-[5px] ${
        safe
          ? `${kind === "queued" ? "border border-content/35" : ""} ${kind === "running" ? "animate-pulse" : ""}`
          : tileClass(member)
      } ${selected ? "ring-2 ring-content/70 ring-offset-1 ring-offset-background-base" : ""} ${
        awaiting ? `outline outline-2 outline-fuchsia-500 ${safe ? "outline-dashed" : ""}` : ""
      }`}
    >
      {check === "passed" || check === "failed" || check === "needs-approval" ? (
        <span
          aria-hidden
          data-check-mark={check}
          className={`absolute -right-0.5 -top-0.5 size-1.5 rounded-full ring-1 ring-background-base ${
            safe
              ? check === "needs-approval"
                ? "border border-content bg-background-base"
                : "bg-content"
              : check === "passed"
                ? "bg-emerald-300"
                : check === "failed"
                  ? "bg-red-300"
                  : "bg-amber-300"
          }`}
        />
      ) : null}
    </button>
  );
}

/**
 * A swarm in the sidebar: one tile per item that fills as its agent runs,
 * finishes and passes or fails its check, with the controls to steer it
 * while it runs (how many at once, Hold, Cancel).
 */
export function SwarmHive({
  group,
  onOpenSession,
}: {
  group: ParallelGroup;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(group.status === "running" || group.status === "choosing");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const awaiting = useParallelAwaiting();
  const safe = useSwarmColorBlind();
  const swarm = group.swarm;
  if (!swarm) return null;
  const tally = swarmTally(group);
  const live = group.status === "running";
  // Dismissing would drop the only record of a stop its machine has not confirmed.
  const stopping = !live && group.members.some((member) => member.stopPending);
  const cap = clampSwarmCap(swarm.cap);
  const selected = group.members.find((m) => m.sessionId === selectedId);
  const remote = selected ? !!memberMachine(group, selected) : false;
  const approval = group.members.find((m) => m.check?.state === "needs-approval");
  const summary = [
    `${tally.done}/${group.members.length} done`,
    tally.running ? `${tally.running} running` : "",
    tally.failed ? `${tally.failed} failed` : "",
    swarm.check ? `${tally.passed} passed` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li data-parallel-group={group.id} data-swarm data-status={group.status} className="mb-1 rounded-md bg-content/5">
      <div className="flex items-start gap-1 px-1.5 py-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-start gap-1.5 text-left"
        >
          <ChevronRight
            className={`mt-[3px] size-3 shrink-0 text-content/50 transition-transform ${open ? "rotate-90" : ""}`}
            strokeWidth={1.75}
          />
          <span className="min-w-0 flex-1" title={`Swarm: ${firstLine(swarm.template, 200)}\n${summary}`}>
            {/* The count stays visible however narrow the pane: only the task truncates. */}
            <span className="flex min-w-0 items-baseline gap-1 text-[13px] font-semibold text-content">
              <span className="min-w-0 truncate">
                Swarm: {firstLine(swarm.template.replace(/\{item\}/g, "‹item›"), 50) || "Swarm"}
              </span>
              <span data-swarm-count className="shrink-0 tabular-nums text-content/55">
                ×{group.members.length}
              </span>
            </span>
            <span data-swarm-summary className="block text-[11px] leading-snug text-content/50">
              {group.status === "cancelled" ? `Cancelled · ${summary}` : summary}
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-label={live ? "Cancel swarm" : "Dismiss swarm"}
          title={
            live
              ? "Cancel: stops running agents and marks queued ones stopped"
              : stopping
                ? "Waiting for its machine to confirm the stop"
                : "Dismiss: every agent's session and branch stays"
          }
          disabled={stopping}
          onClick={() =>
            void (live ? parallelController.cancel(group.id) : parallelController.dismiss(group.id))
          }
          className="grid size-5 shrink-0 place-items-center rounded-md text-content/55 hover:bg-content/10 hover:text-content disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <X className="size-3" strokeWidth={1.75} />
        </button>
      </div>
      {open ? (
        <div className="px-2 pb-2">
          <div data-swarm-hive className="flex flex-wrap gap-1">
            {group.members.map((member) => (
              <Tile
                key={member.sessionId}
                member={member}
                selected={member.sessionId === selectedId}
                awaiting={awaiting.has(member.sessionId)}
                safe={safe}
                onSelect={() => setSelectedId(member.sessionId === selectedId ? null : member.sessionId)}
              />
            ))}
          </div>
          {/* Wraps instead of clipping when the pane is narrow. */}
          <div data-swarm-legend className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-content/45">
            {LEGEND.map(([label, swatch]) => (
              <span key={label} aria-hidden className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                <span
                  style={safe ? safeStyle(label) : undefined}
                  className={`size-2 rounded-[2px] ${safe ? (label === "queued" ? "border border-content/35" : "") : swatch}`}
                />
                {label}
              </span>
            ))}
            <button
              type="button"
              aria-pressed={safe}
              data-swarm-color-blind
              title={safe ? "Colour-blind colours are on" : "Use colours that stay distinct with colour blindness"}
              onClick={() => saveSwarmColorBlind(!safe)}
              className={`ml-auto shrink-0 rounded-[4px] px-1 leading-4 ${
                safe ? "bg-content/15 text-content" : "hover:bg-content/10 hover:text-content"
              }`}
            >
              Colour-blind
            </button>
          </div>
          {live ? (
            <div className="mt-2 flex items-center gap-1.5 text-[11px] text-content/60">
              <span>At once</span>
              <button
                type="button"
                aria-label="Fewer at once"
                disabled={cap <= 1}
                onClick={() => parallelController.setSwarmCap(group.id, cap - 1)}
                className="grid size-5 place-items-center rounded-[4px] border border-content/25 hover:bg-content/8 disabled:opacity-30"
              >
                −
              </button>
              <span data-swarm-cap className="w-4 text-center tabular-nums text-content">
                {cap}
              </span>
              <button
                type="button"
                aria-label="More at once"
                disabled={cap >= SWARM_CAP_MAX}
                onClick={() => parallelController.setSwarmCap(group.id, cap + 1)}
                className="grid size-5 place-items-center rounded-[4px] border border-content/25 hover:bg-content/8 disabled:opacity-30"
              >
                +
              </button>
              <button
                type="button"
                aria-pressed={swarm.held}
                data-swarm-hold
                onClick={() => parallelController.setSwarmHeld(group.id, !swarm.held)}
                className={`ml-auto h-5 rounded-[4px] px-2 ${
                  swarm.held
                    ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                    : "border border-content/25 hover:bg-content/8"
                }`}
              >
                {swarm.held ? "Resume" : "Hold"}
              </button>
            </div>
          ) : null}
          {live && swarm.hold && tally.queued ? (
            <p data-swarm-hold-reason className="pt-1 text-[11px] text-content/45">
              {HOLD_LINE[swarm.hold]}
            </p>
          ) : null}
          {approval?.check?.hash ? (
            <div data-swarm-check-approval className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-1.5 text-[11px] text-content/70">
              <div className="font-medium text-content">Approve this project's check?</div>
              <div className="text-content/55">
                .ante/swarm-check runs in each finished agent's worktree. It runs only after you approve this exact script.
              </div>
              <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-content/5 p-1 font-mono text-[10px] text-content/60">
                {visible(approval.check.preview ?? "")}
              </pre>
              <button
                type="button"
                data-swarm-check-approve
                onClick={() => void parallelController.approveSwarmCheck(group.id, approval.check!.hash!)}
                className="mt-1 h-5 rounded-[4px] border border-content/25 px-2 hover:bg-content/8"
              >
                Approve and run
              </button>
            </div>
          ) : null}
          {selected ? (
            <div data-swarm-detail className="mt-2 rounded-md bg-content/5 p-1.5 text-[11px] text-content/65">
              <div className="truncate font-medium text-content">{selected.item}</div>
              <div className="truncate">
                {memberStateLabel(selected)}
                {selected.diff ? ` · +${selected.diff.additions} −${selected.diff.deletions}` : ""}
                {selected.summary ? ` · ${selected.summary}` : ""}
              </div>
              {selected.error ? <div className="truncate text-red-600 dark:text-red-400">{selected.error}</div> : null}
              {checkLine(selected) ? <div>{checkLine(selected)}</div> : null}
              {selected.check?.output && selected.check.state === "failed" ? (
                <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-content/55">
                  {selected.check.output}
                </pre>
              ) : null}
              <div className="mt-1 flex gap-1.5">
                {remote ? (
                  <span className="text-content/45">Runs on another machine; open it in that machine's project</span>
                ) : selected.state !== "queued" ? (
                  <button
                    type="button"
                    onClick={() => onOpenSession(selected.sessionId)}
                    className="h-5 rounded-[4px] border border-content/25 px-2 hover:bg-content/8"
                  >
                    Open
                  </button>
                ) : null}
                {live && isActive(selected.state) ? (
                  <button
                    type="button"
                    onClick={() => void parallelController.stopMember(group.id, selected.sessionId)}
                    className="h-5 rounded-[4px] border border-content/25 px-2 hover:bg-content/8"
                  >
                    Stop
                  </button>
                ) : null}
                {!remote && swarm.check && selected.state === "done" && selected.check?.state === "skipped" ? (
                  <button
                    type="button"
                    data-swarm-check-rerun
                    onClick={() => void parallelController.rerunSwarmCheck(group.id, selected.sessionId)}
                    className="h-5 rounded-[4px] border border-content/25 px-2 hover:bg-content/8"
                  >
                    Run check
                  </button>
                ) : null}
                {selected.state === "silent" && live ? (
                  <button
                    type="button"
                    onClick={() => void parallelController.retryMember(group.id, selected.sessionId)}
                    className="h-5 rounded-[4px] border border-content/25 px-2 hover:bg-content/8"
                  >
                    Retry
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
