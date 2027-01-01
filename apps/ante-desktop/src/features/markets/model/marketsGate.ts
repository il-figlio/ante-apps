import type { MarketsStatus } from "./marketsBridge";

export type MarketsGate =
  | { state: "checking" }
  | { state: "enabled" }
  | { state: "disabled"; reason: string };

export function gateFromStatus(status: MarketsStatus | null): MarketsGate {
  if (!status) return { state: "checking" };
  return status.configured
    ? { state: "enabled" }
    : { state: "disabled", reason: status.reason || "ante-markets is not configured." };
}

/** Navigation entries appear only once `ante-markets` is known to be configured. */
export const marketsNavigable = (gate: MarketsGate): boolean => gate.state === "enabled";
