import type { ApprovalDecision } from "../../../integrations/harness/core/types";
import type { DelegatedApproval } from "../model/delegatedApprovals";
import { isOwnAnswer, isOwnDenial } from "../../../shared/lib/oneAnswer";
import { allowLabel } from "../model/approvalRequest";
import { ApprovalRequest } from "./ApprovalRequest";

/** A lead's delegated workers waiting on an approval, decided here on the desktop. */
export function DelegatedApprovals({
  approvals,
  onApproval,
}: {
  approvals: DelegatedApproval[];
  onApproval: (sessionId: string, requestId: number, decision: ApprovalDecision) => void;
}) {
  if (approvals.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Delegated agents waiting for approval"
      data-delegated-approvals
      className="mx-3 mb-2 flex flex-col gap-1 rounded-lg border border-content/10 px-3 py-2 text-sm"
    >
      {approvals.map((item) => (
        <div
          key={`${item.workerId}:${item.requestId}`}
          className="flex items-start gap-2"
        >
          <div className="min-w-0 flex-1 text-content/70">
            <span className="block truncate">
              <span className="text-content">{item.workerTitle}</span> asks: {item.label}
            </span>
            <ApprovalRequest request={item.request} />
          </div>
          <button
            type="button"
            onClick={(event) => isOwnDenial(event) && onApproval(item.workerId, item.requestId, "deny")}
            className="shrink-0 rounded px-1.5 py-0.5 text-content/70 hover:bg-content/8"
          >
            Deny
          </button>
          <button
            type="button"
            onClick={(event) => isOwnAnswer(event) && onApproval(item.workerId, item.requestId, "allow")}
            className="shrink-0 rounded px-1.5 py-0.5 text-content hover:bg-content/8"
          >
            {allowLabel(item.request)}
          </button>
        </div>
      ))}
    </div>
  );
}
