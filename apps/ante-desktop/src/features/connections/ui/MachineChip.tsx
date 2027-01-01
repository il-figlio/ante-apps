import type { RemoteMachine } from "../model/protocol";
import { machineColor } from "../model/machines";

/** Shows where something runs: its machine's colour and name (spec 1.7). Used on project chips,
 * terminals, preview tabs and approval cards so the owner always sees where an action will run. */
export function MachineChip({ machine, name }: { machine?: Pick<RemoteMachine, "id" | "name">; name?: string }) {
  const label = machine?.name ?? name ?? "This Mac";
  const colour = machine ? machineColor(machine.id) : undefined;
  return (
    <span
      className="inline-flex max-w-40 items-center gap-1.5 rounded-full bg-content/6 px-2 py-0.5 text-[11px] text-content/70"
      data-machine-chip={machine?.id ?? "this-mac"}
    >
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ background: colour ?? "currentColor", opacity: colour ? 1 : 0.4 }}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}
