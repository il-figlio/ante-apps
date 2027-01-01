import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

/**
 * Release gate for remote machines (round 12). Remote machines (SSH, Tailscale or LAN hosts, `ante --serve`) are
 * off until H2 is fixed and a real-host Stage all / stash run has passed. Two layers, both default off:
 *
 * 1. `__ANTE_REMOTE_MACHINES__`, a Vite define set only by `VITE_REMOTE_MACHINES=1` (the Rust side is the
 *    `remote-machines` cargo feature). Without it every entry point is hidden and nothing here calls the host.
 * 2. With the build flag, the owner must switch on the experimental setting in Settings > Connections. The choice
 *    is stored by the backend, which refuses every remote command until it is on.
 */
declare const __ANTE_REMOTE_MACHINES__: boolean | undefined;

/** Read at call time so a test can stub the define. */
export const remoteMachinesBuilt = (): boolean =>
  typeof __ANTE_REMOTE_MACHINES__ !== "undefined" && __ANTE_REMOTE_MACHINES__ === true;

export const REMOTE_MACHINES_UNAVAILABLE = "Remote machines are not available in this build.";

const CHANGE = "ante:remote-machines-gate-changed";
let owner: boolean | undefined;

const apply = (value: unknown) => {
  const next = Boolean((value as { enabled?: unknown } | undefined)?.enabled);
  if (next !== owner) {
    owner = next;
    window.dispatchEvent(new Event(CHANGE));
  }
  return next;
};

/** Last known owner setting; false until the backend has answered. Always false without the build flag. */
export const remoteMachinesEnabled = (): boolean => remoteMachinesBuilt() && owner === true;

export async function refreshRemoteMachinesGate(): Promise<boolean> {
  if (!remoteMachinesBuilt()) return false;
  try {
    return apply(await invoke("remote_machines_gate"));
  } catch {
    return apply(undefined);
  }
}

export async function setRemoteMachinesEnabled(enabled: boolean): Promise<boolean> {
  if (!remoteMachinesBuilt()) throw new Error(REMOTE_MACHINES_UNAVAILABLE);
  return apply(await invoke("remote_machines_set_enabled", { enabled }));
}

/** True only in a build with remote machines AND with the owner's experimental setting on. */
export function useRemoteMachinesEnabled(): boolean {
  const built = remoteMachinesBuilt();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!built) return;
    const update = () => setTick((n) => n + 1);
    window.addEventListener(CHANGE, update);
    void refreshRemoteMachinesGate();
    return () => window.removeEventListener(CHANGE, update);
  }, [built]);
  return remoteMachinesEnabled();
}

/** Test seam. */
export const resetRemoteMachinesGate = () => {
  owner = undefined;
};
