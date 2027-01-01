import { useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Cloud,
  Computer,
  Internet,
  Plus,
  Share,
  Terminal,
} from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import { isRemoteProjectPath } from "../../projects/model/recents";
import {
  OPEN_CONNECTIONS_EVENT,
  useRemoteMachineOnline,
  useRemoteMachines,
} from "../model/connections";
import type { RemoteMachine } from "../model/protocol";
import { useRemoteMachinesEnabled } from "../model/remoteGate";
import {
  parseRemotePath,
  remoteProjectFor,
  remoteProjectsOn,
} from "../model/remoteProjects";
import { AddRemoteProjectDialog } from "./AddRemoteProjectDialog";

export type MachineTarget =
  | { kind: "local"; cwd: string }
  | { kind: "remote"; machineId: string; cwd: string };

const row =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] enabled:hover:bg-selection focus-visible:bg-selection disabled:text-content/65";

export function machineIcon(machine: RemoteMachine) {
  return machine.sandboxProvider ? Cloud : machine.ssh ? Terminal : Internet;
}

function RemoteRow({
  machine,
  selected,
  onChoose,
}: {
  machine: RemoteMachine;
  selected: boolean;
  onChoose: (project?: string) => void;
}) {
  const online = useRemoteMachineOnline(machine.id);
  const Icon = machineIcon(machine);
  const projects = remoteProjectsOn(machine.environmentId);
  const project = projects.length === 1 ? projects[0] : undefined;
  const label =
    machine.sandboxProvider === "exe"
      ? "exe.dev"
      : machine.ssh
        ? "SSH"
        : "Host URL";
  return (
    <button
      type="button"
      className={row}
      disabled={!online}
      aria-pressed={selected}
      title={project?.cwd ?? machine.name}
      onClick={() => onChoose(project?.key)}
    >
      <Icon className="size-4 shrink-0 text-content/65" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{machine.name}</span>
        <span className="block truncate text-[11px] text-content/70">
          {label}
          {project && ` · ${project.cwd}`}
        </span>
      </span>
      {!online && (
        <span className="text-[11px]">
          {online === false ? "Offline" : "Checking…"}
        </span>
      )}
      {selected && <Check className="size-3.5 shrink-0" />}
    </button>
  );
}

export function MachinePicker({
  cwd,
  localCwd,
  onPick,
  onStartSwarm,
  disabled,
}: {
  cwd: string;
  localCwd?: string;
  onPick: (target: MachineTarget) => void;
  /** Remote Single drafts can return to a local swarm composer without losing placement. */
  onStartSwarm?: (target: Extract<MachineTarget, { kind: "remote" }>) => void;
  disabled?: boolean;
}) {
  const enabled = useRemoteMachinesEnabled();
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState<RemoteMachine>();
  const remote = isRemoteProjectPath(cwd);
  const { machines, loaded } = useRemoteMachines();
  const environment = parseRemotePath(cwd)?.environmentId;
  const current = remote
    ? machines.find((m) => m.environmentId === environment)
    : undefined;
  const online = useRemoteMachineOnline(
    open && onStartSwarm ? current?.id : undefined,
  );
  if (!enabled) return null;
  const Icon = current ? machineIcon(current) : remote ? Internet : Computer;
  const name = remote
    ? (current?.name ?? (loaded ? "Unknown machine" : "Connecting…"))
    : "This Mac";
  return (
    <div ref={anchor} className="relative">
      <button
        type="button"
        aria-label={`Run on: ${name}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Run on ${name}`}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen(!open)}
        className="flex h-6.5 max-w-40 items-center gap-1 rounded-md bg-selection px-1.5 text-[11px] hover:bg-selection-hover disabled:opacity-50"
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{name}</span>
        <ChevronDown
          className={`size-3 shrink-0 text-content/50 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && !disabled && (
        <Popover
          anchor={anchor}
          side="top"
          width={264}
          role="dialog"
          aria-label="Run on"
          autoFocus
          tabIndex={-1}
          onDismiss={() => setOpen(false)}
          className="bg-background-base p-1 text-content"
        >
          <div className="px-2 py-1 text-[11px] font-medium text-content/70">
            Run on
          </div>
          <div className="max-h-64 overflow-y-auto">
            <button
              type="button"
              className={row}
              aria-pressed={!remote}
              onClick={() => {
                setOpen(false);
                if (remote) onPick({ kind: "local", cwd: localCwd ?? "~" });
              }}
            >
              <Computer className="size-4 text-content/65" />
              <span className="flex-1">This Mac</span>
              {!remote && <Check className="size-3.5" />}
            </button>
            {machines.map((machine) => (
              <RemoteRow
                key={machine.id}
                machine={machine}
                selected={current?.id === machine.id}
                onChoose={(key) => {
                  setOpen(false);
                  if (key === cwd) return;
                  if (key)
                    onPick({ kind: "remote", machineId: machine.id, cwd: key });
                  else setBrowse(machine);
                }}
              />
            ))}
          </div>
          <div className="mt-1 border-t border-stroke pt-1">
            {current && onStartSwarm && remoteProjectFor(cwd) && (
              <button
                type="button"
                className={row}
                disabled={!online}
                onClick={() => {
                  setOpen(false);
                  onStartSwarm({ kind: "remote", machineId: current.id, cwd });
                }}
              >
                <Share className="size-4" />
                Compose swarm here
              </button>
            )}
            <button
              type="button"
              className={row}
              onClick={() => {
                setOpen(false);
                window.dispatchEvent(new Event(OPEN_CONNECTIONS_EVENT));
              }}
            >
              <Plus className="size-4" />
              Add machine…
            </button>
          </div>
        </Popover>
      )}
      {browse && !disabled && (
        <AddRemoteProjectDialog
          pinnedMachine={browse}
          onCancel={() => setBrowse(undefined)}
          onOpen={(key) => {
            setBrowse(undefined);
            if (key !== cwd)
              onPick({ kind: "remote", machineId: browse.id, cwd: key });
          }}
        />
      )}
    </div>
  );
}
