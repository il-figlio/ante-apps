import { useId, useRef, useState } from "react";
import { ChevronDown, Share, X } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import {
  fleetChipLabel,
  fleetCount,
  fleetMinCount,
  setFleetCount,
  switchFleetKind,
  type FleetMode,
} from "../model/fleetMode";
import {
  PARALLEL_MAX,
  parseSwarmItems,
  slotCaption,
  SWARM_CAP_MAX,
  SWARM_MAX,
} from "../model/parallelGroup";
import { MAX_ROUTING_RULES_CHARS } from "../../orchestration/model/modelRouting";
import {
  isTargetOffered,
  resolveCouncil,
  resolveDelegateWorker,
  resolveParallelMembers,
  rosterMemberLabel,
  rosterSummary,
  setRosterRow,
  type Roster,
  type RosterMember,
} from "../model/roster";
import { ModelPicker } from "../../sessions/ui/ModelPicker";
import {
  mergeModelSettings,
  resolveModel,
} from "../../sessions/model/models";
import type { HarnessId } from "../../sessions/model/session";

type Props = {
  value: FleetMode;
  onChange: (mode: FleetMode) => void;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  /** Worktrees require a commit in the selected checkout. */
  parallelDisabledReason?: string;
  side?: "top" | "bottom";
  /** G-10 roster. Without it the popover shows counts only. */
  roster?: Roster;
  onRosterChange?: (roster: Roster) => void;
  /** The composer's own model: the default for every role. */
  composer?: RosterMember;
  project?: string;
  /** Same provider limit as the composer's model picker. */
  allowedHarnesses?: readonly HarnessId[];
};

const KINDS: { kind: FleetMode["kind"]; label: string }[] = [
  { kind: "single", label: "Single" },
  { kind: "parallel", label: "Parallel" },
  { kind: "delegate", label: "Delegate" },
  { kind: "council", label: "Council" },
  { kind: "swarm", label: "Swarm" },
];

const HINT: Record<FleetMode["kind"], string> = {
  single: "One agent in this session.",
  parallel:
    "The same prompt runs in separate worktrees. Compare the results, then keep the best.",
  delegate:
    "A lead plans first, then hands subtasks to workers in their own worktrees.",
  council:
    "The same prompt goes to several models. A synthesizer compares their answers and saves one note.",
  swarm:
    "One agent per item, each in its own worktree. Write the task with {item} where each item goes.",
};

/** Popover footer: concurrency plus which model runs (G-9). */
export function fleetCaption(
  mode: FleetMode,
  roster?: Roster,
  composer?: RosterMember,
  offered: (target: RosterMember) => boolean = isTargetOffered,
): string {
  const count = fleetCount(mode);
  if (mode.kind === "parallel") {
    const models =
      roster?.parallel.vary && composer
        ? `Models: ${rosterSummary(resolveParallelMembers(roster, composer, count, offered))}.`
        : "Each instance uses this composer's model.";
    return `${slotCaption(count)}. ${models}`;
  }
  if (mode.kind === "council") {
    const council =
      roster && composer ? resolveCouncil(roster, composer, count, offered) : null;
    return [
      `${slotCaption(count)}.`,
      council ? `Members: ${rosterSummary(council.members)}.` : "",
      council
        ? `${rosterMemberLabel(council.synthesizer)} synthesizes.`
        : "This composer's model synthesizes.",
      council?.worktrees
        ? "Members work in their own worktrees."
        : "Read-only: members do not edit files.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (mode.kind === "delegate") {
    const worker =
      roster && composer ? resolveDelegateWorker(roster, composer, offered) : null;
    return `The lead runs at most ${count} ${count === 1 ? "worker" : "workers"} at once. ${
      worker
        ? `Workers default to ${rosterMemberLabel(worker)}; the lead may pick another per task.`
        : "Workers use this composer's model."
    }`;
  }
  return "";
}

function RosterRow({
  label,
  value,
  project,
  allowedHarnesses,
  onChange,
}: {
  label: string;
  value: RosterMember;
  project?: string;
  allowedHarnesses?: readonly HarnessId[];
  onChange: (next: RosterMember) => void;
}) {
  return (
    <div
      data-roster-row={label}
      className="flex min-w-0 items-center gap-2 text-[11px] text-content/60"
    >
      <span className="w-16 shrink-0 truncate">{label}</span>
      <div className="min-w-0 flex-1">
        <ModelPicker
          harness={value.harness}
          model={value.model}
          values={value.modelSettings}
          project={project}
          allowedHarnesses={allowedHarnesses}
          side="bottom"
          variant="plain"
          onChange={(harness, model) => {
            const resolved = resolveModel(harness, model);
            onChange({
              harness,
              model: resolved.id,
              modelSettings: mergeModelSettings(resolved, value.modelSettings),
            });
          }}
          onSettingsChange={(modelSettings) =>
            onChange({ ...value, modelSettings })
          }
        />
      </div>
    </div>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
  name,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  name: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-roster-toggle={name}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-2 rounded-md py-0.5 text-left text-[11px] text-content/60 hover:text-content"
    >
      <span>{label}</span>
      <span
        aria-hidden
        className={`relative h-3.5 w-6 shrink-0 rounded-full ${checked ? "bg-content/70" : "bg-content/15"}`}
      >
        <span
          className={`absolute top-0.5 size-2.5 rounded-full bg-background-base transition-[left] ${checked ? "left-3" : "left-0.5"}`}
        />
      </span>
    </button>
  );
}

/** Per-role model rows (G-10) for the selected run mode. */
function RosterSection({
  mode,
  roster,
  composer,
  project,
  allowedHarnesses,
  onRosterChange,
}: {
  mode: FleetMode;
  roster: Roster;
  composer: RosterMember;
  project?: string;
  allowedHarnesses?: readonly HarnessId[];
  onRosterChange: (roster: Roster) => void;
}) {
  const count = fleetCount(mode);
  const offered = (target: RosterMember) =>
    (!!composer &&
      target.harness === composer.harness &&
      target.model === composer.model) ||
    isTargetOffered(target, allowedHarnesses);
  const rowProps = { project, allowedHarnesses };
  if (mode.kind === "parallel") {
    const rows = resolveParallelMembers(roster, composer, count, offered);
    return (
      <div data-roster="parallel" className="flex flex-col gap-1 px-0.5 pt-2">
        <ToggleRow
          name="vary"
          label="Vary models"
          checked={roster.parallel.vary}
          onChange={(vary) =>
            onRosterChange({
              ...roster,
              parallel: {
                vary,
                members: vary ? rows.slice() : roster.parallel.members,
              },
            })
          }
        />
        {roster.parallel.vary
          ? rows.map((row, i) => (
              <RosterRow
                key={i}
                label={`Instance ${i + 1}`}
                value={row}
                {...rowProps}
                onChange={(next) =>
                  onRosterChange({
                    ...roster,
                    parallel: {
                      vary: true,
                      members: setRosterRow(rows, i, composer, next),
                    },
                  })
                }
              />
            ))
          : null}
      </div>
    );
  }
  if (mode.kind === "council") {
    const council = resolveCouncil(roster, composer, count, offered);
    return (
      <div data-roster="council" className="flex flex-col gap-1 px-0.5 pt-2">
        {council.members.map((row, i) => (
          <RosterRow
            key={i}
            label={`Member ${i + 1}`}
            value={row}
            {...rowProps}
            onChange={(next) =>
              onRosterChange({
                ...roster,
                council: {
                  ...roster.council,
                  members: setRosterRow(council.members, i, composer, next),
                },
              })
            }
          />
        ))}
        <RosterRow
          label="Synthesizer"
          value={council.synthesizer}
          {...rowProps}
          onChange={(next) =>
            onRosterChange({
              ...roster,
              council: { ...roster.council, synthesizer: next },
            })
          }
        />
        <ToggleRow
          name="worktrees"
          label="Members work in worktrees (may edit)"
          checked={roster.council.worktrees}
          onChange={(worktrees) =>
            onRosterChange({
              ...roster,
              council: { ...roster.council, worktrees },
            })
          }
        />
      </div>
    );
  }
  if (mode.kind === "delegate") {
    const worker = resolveDelegateWorker(roster, composer, offered);
    return (
      <div data-roster="delegate" className="flex flex-col gap-1 px-0.5 pt-2">
        <ToggleRow
          name="worker"
          label="Choose the workers' model"
          checked={!!roster.delegate.worker}
          onChange={(on) =>
            onRosterChange({
              ...roster,
              delegate: {
                ...roster.delegate,
                worker: on ? (worker ?? { ...composer }) : null,
              },
            })
          }
        />
        {roster.delegate.worker ? (
          <RosterRow
            label="Workers"
            value={worker ?? composer}
            {...rowProps}
            onChange={(next) =>
              onRosterChange({
                ...roster,
                delegate: { ...roster.delegate, worker: next },
              })
            }
          />
        ) : null}
        <label className="flex flex-col gap-1 pt-1 text-[11px] text-content/60">
          <span>Routing rules (optional)</span>
          <textarea
            data-roster-rules
            rows={3}
            maxLength={MAX_ROUTING_RULES_CHARS}
            value={roster.delegate.rules}
            placeholder="Tests and docs: a fast model. Migrations and security: the strongest one."
            onChange={(e) =>
              onRosterChange({
                ...roster,
                delegate: { ...roster.delegate, rules: e.target.value },
              })
            }
            className="w-full resize-y rounded-md border border-content/12 bg-background-base/40 px-2 py-1 text-[11px] leading-4 text-content outline-none placeholder:text-content/30 focus:border-content/30"
          />
          <span className="text-[10px] leading-3 text-content/40">
            The lead follows these when it picks each worker&apos;s model. A model you name
            in your request comes first; the default worker and then your own model fill in.
          </span>
        </label>
      </div>
    );
  }
  return null;
}

const COUNT_LABEL: Record<FleetMode["kind"], string> = {
  single: "",
  parallel: "Instances",
  delegate: "Worker budget",
  council: "Members",
  swarm: "At once",
};

/** Swarm settings: the items, how many run at once and the local check. */
function SwarmSection({
  mode,
  onChange,
}: {
  mode: Extract<FleetMode, { kind: "swarm" }>;
  onChange: (mode: FleetMode) => void;
}) {
  const items = parseSwarmItems(mode.items);
  const typed = mode.items.split("\n").filter((line) => line.trim()).length;
  return (
    <div data-swarm-settings className="flex flex-col gap-2 px-0.5 pt-2">
      <label className="flex flex-col gap-1 text-[11px] text-content/60">
        <span className="flex justify-between">
          <span>Items, one per line</span>
          <span className="tabular-nums">
            {items.length} of {SWARM_MAX}
          </span>
        </span>
        <textarea
          data-swarm-items
          value={mode.items}
          rows={5}
          spellCheck={false}
          placeholder={"login page\nsignup page\nbilling page"}
          onChange={(e) => onChange({ ...mode, items: e.target.value })}
          className="resize-y rounded-md border border-content/15 bg-content/5 px-1.5 py-1 font-mono text-[11px] leading-4 text-content outline-none placeholder:text-content/30 focus:border-content/35"
        />
        {typed > items.length ? (
          <span className="text-content/45">
            {typed - items.length} repeated or over the limit, skipped
          </span>
        ) : null}
      </label>
      <div className="flex items-center justify-between text-[11px] text-content/60">
        <span>At once</span>
        <span className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Fewer at once"
            disabled={mode.cap <= 1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChange({ ...mode, cap: mode.cap - 1 })}
            className="grid size-5 place-items-center rounded-[4px] border border-content/25 hover:bg-content/8 disabled:opacity-30"
          >
            −
          </button>
          <span data-swarm-cap className="w-5 text-center tabular-nums text-content">
            {mode.cap}
          </span>
          <button
            type="button"
            aria-label="More at once"
            disabled={mode.cap >= SWARM_CAP_MAX}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChange({ ...mode, cap: mode.cap + 1 })}
            className="grid size-5 place-items-center rounded-[4px] border border-content/25 hover:bg-content/8 disabled:opacity-30"
          >
            +
          </button>
        </span>
      </div>
      {mode.placement ? (
        <p data-swarm-check-unavailable className="text-[11px] text-content/45">
          Checks run only on this computer for now.
        </p>
      ) : (
        <ToggleRow
          name="swarm-check"
          label="Run .ante/swarm-check on each result"
          checked={mode.check}
          onChange={(check) => onChange({ ...mode, check })}
        />
      )}
      <p data-fleet-caption className="text-[11px] leading-4 text-content/50">
        {items.length
          ? `${Math.min(items.length, mode.cap)} start at once; more wait for a free slot, and none start while memory is under pressure.`
          : "Add at least one item to send."}
      </p>
    </div>
  );
}

/** Composer chip for the run mode. Color is reserved for data; this is neutral. */
export function FleetChip({
  value,
  onChange,
  onClose,
  onOpenChange,
  parallelDisabledReason,
  side = "top",
  roster,
  onRosterChange,
  composer,
  project,
  allowedHarnesses,
}: Props) {
  const [open, setOpen] = useState(false);
  const problemId = useId();
  const clearable = value.kind === "parallel" || value.kind === "council" || value.kind === "swarm";
  const name = KINDS.find(entry => entry.kind === value.kind)?.label;
  // A blank local chat has a machine switch callback even when remote is off.
  // Only a Swarm already placed on another host may skip local worktrees.
  const placedSwarm = value.kind === "swarm" && !!value.placement;
  const root = useRef<HTMLDivElement>(null);
  const count = fleetCount(value);
  const offered = (target: RosterMember) =>
    (!!composer &&
      target.harness === composer.harness &&
      target.model === composer.model) ||
    isTargetOffered(target, allowedHarnesses);
  const min = fleetMinCount(value);
  const dismiss = (restore: boolean) => {
    setOpen(false);
    onOpenChange?.(false);
    if (restore) onClose?.();
  };

  return (
    <div ref={root} className="relative flex min-w-0 max-w-full items-center rounded-md bg-selection">
      <button
        type="button"
        data-fleet-chip
        title={`Run mode: ${fleetChipLabel(value)}`}
        aria-label={`Run mode: ${fleetChipLabel(value)}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (open) return dismiss(true);
          setOpen(true);
          onOpenChange?.(true);
        }}
        className={`flex h-6.5 min-w-0 max-w-52 items-center gap-1 rounded-md px-1.5 ${
          open
            ? "bg-selection text-content"
            : "bg-selection text-content hover:bg-selection-hover"
        }`}
      >
        <Share className="size-3.5 shrink-0" strokeWidth={1.75} />
        <span className="min-w-0 truncate text-[11px]">
          {fleetChipLabel(value)}
        </span>
        <ChevronDown
          className={`size-3 shrink-0 text-content/50 ${open ? "rotate-180" : ""}`}
          strokeWidth={1.75}
        />
      </button>
      {clearable ? (
        <button
          type="button"
          title="Switch to Single"
          aria-label={`Turn off ${name} mode`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onChange({ kind: "single" });
            dismiss(true);
          }}
          className="grid size-6 shrink-0 place-items-center rounded-md text-content/65 hover:bg-selection-hover hover:text-content"
        >
          <X className="size-3" />
        </button>
      ) : null}
      {open ? (
        <Popover
          anchor={root}
          side={side}
          width={roster && composer ? 320 : 288}
          autoFocus
          ignore="[data-model-picker]"
          onDismiss={(reason) => dismiss(reason === "escape")}
          role="dialog"
          aria-label="Run mode"
          data-fleet-popover
          tabIndex={-1}
          className="p-2"
        >
          <div
            role="radiogroup"
            aria-label="Run mode"
            className="flex flex-wrap items-center gap-0.5 rounded-md bg-content/5 p-0.5"
          >
            {KINDS.map(({ kind, label }) => {
              const disabled = !!parallelDisabledReason &&
                (kind === "parallel" || (kind === "swarm" && !placedSwarm));
              return (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={value.kind === kind}
                  disabled={disabled}
                  aria-describedby={disabled ? problemId : undefined}
                  title={disabled ? parallelDisabledReason : undefined}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onChange(switchFleetKind(value, kind))}
                  className={`h-6 flex-1 rounded-[5px] text-[11px] ${
                    value.kind === kind
                      ? "bg-selection-hover font-medium text-content"
                      : "text-content/55 hover:bg-content/8 hover:text-content disabled:opacity-40 disabled:hover:bg-transparent"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {parallelDisabledReason ? (
            <p id={problemId} className="px-0.5 pt-2 text-[11px] leading-4 text-content/70">
              {parallelDisabledReason}
              {placedSwarm ? " This Swarm runs on a connected machine." : ""}
            </p>
          ) : null}
          <p className="px-0.5 pt-2 text-[11px] leading-4 text-content/50">
            {HINT[value.kind]}
          </p>
          {value.kind === "swarm" ? (
            <SwarmSection mode={value} onChange={onChange} />
          ) : value.kind !== "single" ? (
            <div className="px-0.5 pt-2">
              <div className="flex items-center justify-between text-[11px] text-content/60">
                <span>{COUNT_LABEL[value.kind]}</span>
                <span className="tabular-nums">
                  {count} of {PARALLEL_MAX}
                </span>
              </div>
              <div
                role="radiogroup"
                aria-label={COUNT_LABEL[value.kind]}
                className="mt-1.5 flex gap-1"
              >
                {Array.from({ length: PARALLEL_MAX }, (_, i) => i + 1).map(
                  (n) => {
                    const disabled = n < min;
                    const filled = n <= count;
                    return (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={n === count}
                        aria-label={`${n}`}
                        disabled={disabled}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onChange(setFleetCount(value, n))}
                        className={`h-5 flex-1 rounded-[4px] border border-content/35 text-[10px] tabular-nums ${
                          filled
                            ? "bg-content/70 text-background-base"
                            : "bg-transparent text-content/45 hover:bg-content/8"
                        } ${disabled ? "opacity-30" : ""}`}
                      >
                        {n}
                      </button>
                    );
                  },
                )}
              </div>
              <p
                className="pt-1.5 text-[11px] leading-4 text-content/50"
                data-fleet-caption
              >
                {fleetCaption(value, roster, composer, offered)}
              </p>
              {roster && composer && onRosterChange ? (
                <RosterSection
                  mode={value}
                  roster={roster}
                  composer={composer}
                  project={project}
                  allowedHarnesses={allowedHarnesses}
                  onRosterChange={onRosterChange}
                />
              ) : null}
            </div>
          ) : null}
        </Popover>
      ) : null}
    </div>
  );
}
