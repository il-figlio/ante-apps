import { clampWorkerBudget } from "../../orchestration/model/orchestrationPlan";
import {
  clampParallelCount,
  clampSwarmCap,
  parseSwarmItems,
  PARALLEL_MIN,
  SWARM_CAP_DEFAULT,
} from "./parallelGroup";

/** Another machine a swarm can run on: its id and the project checkout there. */
export type SwarmPlacement = {
  machineId: string;
  cwd: string;
};

export type FleetMode =
  | { kind: "single" }
  | { kind: "parallel"; count: number }
  | { kind: "delegate"; workers: number }
  /** Council (G-11): N members answer, a synthesizer combines them. */
  | { kind: "council"; count: number }
  /** Swarm: one agent per item, `cap` at once, optionally on another machine. */
  | {
      kind: "swarm";
      cap: number;
      /** Items as typed, one per line (parsed at send). */
      items: string;
      check: boolean;
      placement?: SwarmPlacement;
    };

export const SINGLE_FLEET: FleetMode = { kind: "single" };

export function fleetChipLabel(mode: FleetMode): string {
  switch (mode.kind) {
    case "single":
      return "Single";
    case "parallel":
      return `Parallel ×${clampParallelCount(mode.count)}`;
    case "council":
      return `Council ×${clampParallelCount(mode.count)}`;
    case "swarm": {
      const items = parseSwarmItems(mode.items).length;
      return `Swarm · ${items} ${items === 1 ? "item" : "items"} · ${clampSwarmCap(mode.cap)} at once`;
    }
    case "delegate": {
      const n = clampWorkerBudget(mode.workers);
      return `Delegate · ${n} ${n === 1 ? "worker" : "workers"}`;
    }
  }
}

/** Switch kind while keeping a sensible count (Parallel needs at least 2). */
export function switchFleetKind(
  current: FleetMode,
  kind: FleetMode["kind"],
): FleetMode {
  const carried =
    current.kind === "parallel" || current.kind === "council"
      ? current.count
      : current.kind === "delegate"
        ? current.workers
        : undefined;
  if (kind === "single") return SINGLE_FLEET;
  if (kind === "swarm")
    return current.kind === "swarm"
      ? current
      : { kind, cap: SWARM_CAP_DEFAULT, items: "", check: false };
  if (kind === "parallel" || kind === "council")
    return { kind, count: clampParallelCount(carried ?? 3) };
  return { kind, workers: clampWorkerBudget(carried ?? 2) };
}

export function setFleetCount(mode: FleetMode, n: number): FleetMode {
  if (mode.kind === "parallel" || mode.kind === "council")
    return { kind: mode.kind, count: clampParallelCount(n) };
  if (mode.kind === "delegate")
    return { kind: "delegate", workers: clampWorkerBudget(n) };
  if (mode.kind === "swarm") return { ...mode, cap: clampSwarmCap(n) };
  return mode;
}

export const fleetMinCount = (mode: FleetMode) =>
  mode.kind === "parallel" || mode.kind === "council" ? PARALLEL_MIN : 1;

/** Instances, workers or members, whichever the mode counts. */
export const fleetCount = (mode: FleetMode) =>
  mode.kind === "delegate"
    ? mode.workers
    : mode.kind === "single"
      ? 0
      : mode.kind === "swarm"
        ? mode.cap
        : mode.count;
