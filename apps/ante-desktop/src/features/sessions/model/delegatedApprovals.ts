import type { ApprovalToolRequest, Session } from "./session";

/** A delegated worker's undecided tool approval, shown in its lead's conversation. */
export type DelegatedApproval = {
  workerId: string;
  workerTitle: string;
  requestId: number;
  label: string;
  /** The whole call; the label is one shortened line. */
  request?: ApprovalToolRequest;
};

const LABEL_MAX = 160;

/**
 * Undecided approvals of the workers `leadId` delegated to, oldest first, so the
 * lead's conversation can decide them without opening each worker. The decision
 * goes to the worker's own harness request (the same `onApproval` the worker's
 * transcript uses); nothing is decided on the lead's behalf. A phone never gets
 * these: a delegated agent's `respond allow` stays desktop-only.
 */
export function delegatedApprovals(
  leadId: string,
  sessions: readonly Session[],
): DelegatedApproval[] {
  const out: DelegatedApproval[] = [];
  for (const worker of sessions) {
    if (worker.orchestrationLeadId !== leadId || worker.id === leadId) continue;
    if (worker.worktreeRemoved) continue;
    for (const block of worker.blocks) {
      if (!block.approval || block.approval.decided) continue;
      const raw = (block.tool?.title || block.text || "Tool call").replace(/\s+/g, " ").trim();
      out.push({
        workerId: worker.id,
        workerTitle: worker.title || "Delegated agent",
        requestId: block.approval.requestId,
        label: raw.length > LABEL_MAX ? `${raw.slice(0, LABEL_MAX - 1)}…` : raw,
        ...(block.approval.request ? { request: block.approval.request } : {}),
      });
    }
  }
  return out;
}
