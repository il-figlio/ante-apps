import { TAILSCALE_MESSAGE, type OperatorAvailability } from "./operatorClient";

export type EntryMode = "hidden" | "tailscale" | "ready";

/**
 * What the Ante Orchestrator, attention and approvals entries show: nothing when the
 * desktop does not advertise the operator link, the Tailscale prompt when the
 * phone's connection is refused for it, else the entries themselves.
 */
export function entryMode(availability: OperatorAvailability, tailscale: boolean): EntryMode {
  if (!availability.any) return "hidden";
  return tailscale ? "tailscale" : "ready";
}

export { TAILSCALE_MESSAGE };
