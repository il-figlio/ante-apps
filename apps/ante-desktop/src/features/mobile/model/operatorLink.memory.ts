/**
 * In-memory operatorLink with the real module's signatures, for tests (vi.mock).
 * Mirrors the Rust store's behaviour that matters to callers.
 */
/**
 * STAND-IN for the operator link (docs/ante/OPERATOR_LINK_CONTRACT.md).
 *
 * Lane D-OP owns the real `operatorLink.ts` at this exact path and replaces
 * this file at merge. This one keeps the contract's types and the exported
 * signatures, in memory only, so the chief lane compiles and tests alone.
 */

export type OperatorOrigin = "phone" | "desktop" | "habit";

export type AttentionKind = "needs-you" | "finished" | "error" | "info" | "approval";

export type AttentionItem = {
  id: string;
  kind: AttentionKind;
  title: string;
  detail?: string;
  anteId?: string;
  sessionId?: string;
  projectId?: string;
  approvalId?: string;
  createdAt: number;
  ackedAt?: number;
};

export type ApprovalContent = { rows: { label: string; text: string }[]; reviewOnDesktop?: boolean };
export type ApprovalCall = {
  action: string;
  input: Record<string, unknown>;
  sourceSessionId: string;
  requestId: string;
};
export type Approval = {
  id: string;
  action: string;
  summary: string;
  anteId: string;
  origin: OperatorOrigin;
  requestedAt: number;
  status: "pending" | "approved" | "denied" | "expired";
  phoneMayDecide: boolean;
  content?: ApprovalContent;
  decidedAt?: number;
  decidedBy?: "phone" | "desktop";
  runState?: "claimed" | "ok" | "failed" | "interrupted" | "needs-desktop-confirm";
  call?: ApprovalCall;
};

export type AuditEntry = {
  id: string;
  at: number;
  origin: OperatorOrigin;
  anteId?: string;
  action: string;
  outcome: "ok" | "refused" | "queued" | "error";
  note?: string;
};

export type AttentionInput = Omit<AttentionItem, "id" | "createdAt" | "ackedAt">;
export type ApprovalInput = Omit<
  Approval,
  "id" | "requestedAt" | "status" | "decidedAt" | "decidedBy" | "runState"
>;
export type AuditInput = Omit<AuditEntry, "id" | "at">;

const attention: AttentionItem[] = [];
const approvals: Approval[] = [];
const audit: AuditEntry[] = [];
const listeners = new Set<(approval: Approval) => void>();
let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++counter}`;

export async function raiseAttention(input: AttentionInput): Promise<string> {
  const item: AttentionItem = { ...input, id: nextId("att"), createdAt: Date.now() };
  attention.unshift(item);
  return item.id;
}

/** The words that make an action the desktop's alone, as the Rust store forces them. */
const DESKTOP_ONLY = /(^|[^A-Za-z0-9])(delete|remove|push|sync|pr|habits\.(run|add|update)|automations\.(run|setEnabled)|worktrees\.create|soul\.update|antes\.create)([^A-Za-z0-9]|$)|delete|remove|push|sync|openPr|createPr|pullRequest|fullAccess/i;

export async function requestApproval(input: ApprovalInput): Promise<Approval> {
  const approval: Approval = {
    ...input,
    phoneMayDecide:
      input.phoneMayDecide && !DESKTOP_ONLY.test(input.action) && !input.content?.reviewOnDesktop,
    id: nextId("apr"),
    requestedAt: Date.now(),
    status: "pending",
  };
  approvals.unshift(approval);
  // Like the Rust store: a request raises its own `approval` attention item.
  attention.unshift({
    id: nextId("att"),
    kind: "approval",
    title: input.phoneMayDecide ? "Approval needed" : "Approval needed on the desktop",
    detail: input.summary,
    anteId: input.anteId,
    approvalId: approval.id,
    createdAt: Date.now(),
  });
  return approval;
}

/** Decides a pending approval once. Returns it, or undefined if unknown or already decided. */
export async function resolveApproval(
  id: string,
  decision: "approve" | "deny",
  by: "phone" | "desktop",
): Promise<Approval> {
  const approval = approvals.find((entry) => entry.id === id);
  if (!approval || approval.status !== "pending") throw new Error("approval is not pending");
  if (by === "phone" && (!approval.phoneMayDecide || approval.content?.reviewOnDesktop))
    throw new Error("decide this on the desktop");
  approval.status = decision === "approve" ? "approved" : "denied";
  approval.decidedAt = Date.now();
  approval.decidedBy = by;
  for (const listener of [...listeners]) listener(approval);
  return approval;
}

export async function getApproval(id: string): Promise<Approval | undefined> {
  const found = approvals.find((entry) => entry.id === id);
  return found && { ...found };
}

export async function claimApproval(id: string): Promise<Approval | undefined> {
  const found = approvals.find((entry) => entry.id === id);
  if (!found || found.status !== "approved" || !found.call || found.runState) throw new Error("nothing to claim");
  found.runState = "claimed";
  return { ...found };
}

export async function finishApproval(id: string, outcome: "ok" | "failed"): Promise<void> {
  const found = approvals.find((entry) => entry.id === id);
  if (found) {
    found.runState = outcome;
    delete found.call;
    // As the Rust store does: the outcome of a run is an action in the audit log.
    audit.unshift({
      id: nextId("aud"),
      at: Date.now(),
      origin: found.origin,
      anteId: found.anteId,
      action: found.action,
      outcome: outcome === "ok" ? "ok" : "error",
    });
  }
}

/** As Rust's recover(): approved calls found at launch are never run, they wait for the desktop. */
export async function recoverApprovals(): Promise<string[]> {
  const waiting = approvals.filter((entry) => entry.status === "approved" && entry.call && !entry.runState);
  for (const entry of waiting) entry.runState = "needs-desktop-confirm";
  return waiting.map((entry) => entry.id);
}

/** The desktop's "Run now": re-arms the call and announces it, as the Rust command does. */
export async function confirmApprovalRun(id: string): Promise<Approval> {
  const found = approvals.find((entry) => entry.id === id);
  if (!found || found.status !== "approved" || !found.call || found.runState !== "needs-desktop-confirm")
    throw new Error("nothing is waiting for a desktop confirmation");
  delete found.runState;
  for (const listener of [...listeners]) listener(found);
  return found;
}

export async function appendAudit(input: AuditInput): Promise<void> {
  const entry: AuditEntry = { ...input, id: nextId("aud"), at: Date.now() };
  audit.unshift(entry);
}

export async function listApprovals(status: "pending" | "all" | "confirm" = "pending"): Promise<Approval[]> {
  if (status === "confirm") return approvals.filter((entry) => entry.runState === "needs-desktop-confirm");
  return approvals.filter((entry) => status === "all" || entry.status === "pending");
}

/** Called after an approval is approved or denied. Returns an unsubscribe. */
export function onApprovalDecided(listener: (approval: Approval) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test helpers; not part of the contract. */
/** Delivers an event as the Rust side would, with whatever payload the test chooses. */
export function __standInEmit(approval: Approval) {
  for (const listener of [...listeners]) listener(approval);
}
/** Forgets every listener, as a restart does (the queued approvals stay). */
export function __standInRestart() {
  listeners.clear();
}
export function __standInLists() {
  return { attention, approvals, audit };
}
export function __standInReset() {
  attention.length = 0;
  approvals.length = 0;
  audit.length = 0;
  listeners.clear();
}

/** As Rust's withdraw(): a pending approval the conversation settled itself lapses. */
export async function withdrawApproval(id: string): Promise<void> {
  const found = approvals.find((entry) => entry.id === id);
  if (found && found.status === "pending") {
    found.status = "expired";
    delete found.call;
  }
}
