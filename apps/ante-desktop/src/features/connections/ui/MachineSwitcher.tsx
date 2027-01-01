import { useRemoteMachines, useRemoteMachineOnline } from "../model/connections";
import { machineColor, machineStatus, STATUS_LABEL, THIS_MAC, type MachineFilter } from "../model/machines";
import type { RemoteMachine } from "../model/protocol";

function Option({ machine, selected, onPick }: { machine: RemoteMachine; selected: boolean; onPick: () => void }) {
  const online = useRemoteMachineOnline(machine.id);
  const status = machineStatus({ online });
  return (
    <button
      role="option"
      aria-selected={selected}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-content/6 ${selected ? "bg-selection" : ""}`}
      onClick={onPick}
      title={STATUS_LABEL[status]}
    >
      <span aria-hidden className="size-2 rounded-full" style={{ background: machineColor(machine.id), opacity: online ? 1 : 0.35 }} />
      <span className="min-w-0 flex-1 truncate">{machine.name}</span>
      <span className="text-[11px] text-content/45">{STATUS_LABEL[status]}</span>
    </button>
  );
}

/** Top of the project rail: "All machines" (default), "This Mac", then each machine. */
export function MachineSwitcher({ value, onChange }: { value: MachineFilter; onChange: (v: MachineFilter) => void }) {
  const { machines } = useRemoteMachines();
  if (machines.length === 0) return null;
  return (
    <div role="listbox" aria-label="Machine" className="flex flex-col gap-0.5 px-2 py-1">
      <button role="option" aria-selected={value === "all"} className={`rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-content/6 ${value === "all" ? "bg-selection" : ""}`} onClick={() => onChange("all")}>All machines</button>
      <button role="option" aria-selected={value === THIS_MAC} className={`rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-content/6 ${value === THIS_MAC ? "bg-selection" : ""}`} onClick={() => onChange(THIS_MAC)}>This Mac</button>
      {machines.map((m) => <Option key={m.id} machine={m} selected={value === m.id} onPick={() => onChange(m.id)} />)}
    </div>
  );
}
