import { hasCapability, type Capability } from "@/features/workspace/capabilities";

// The phone side of the operator link (apps/ante-desktop/docs/ante/OPERATOR_LINK_CONTRACT.md).
// Every method needs the phone to reach the desktop over Tailscale.

export type AttentionKind = "needs-you" | "finished" | "error" | "info" | "approval";
export type Origin = "phone" | "desktop" | "habit";

export type ChiefInfo = {
  id: string;
  conversationId: string;
  name: string;
  /**
   * The chief's AnteIdentity exactly as the desktop sent it, or null. It goes
   * straight to `resolveIdentity`, which checks it field by field.
   */
  identity: unknown;
};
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
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
/** What the desktop shows before a decision: the structured fields of the call. */
export type ApprovalContent = {
  rows: { label: string; text: string }[];
  /** Too large to show whole; the full review is on the desktop. */
  reviewOnDesktop: boolean;
};
export type Approval = {
  id: string;
  action: string;
  summary: string;
  anteId: string;
  origin: Origin;
  requestedAt: number;
  status: ApprovalStatus;
  phoneMayDecide: boolean;
  content?: ApprovalContent;
  /** The phone could not take in all of the content, so what it shows is not the whole request. */
  cut?: boolean;
  decidedAt?: number;
  decidedBy?: "phone" | "desktop";
  /** A tool approval: the digest of the exact request the phone is shown, echoed when it decides. */
  digest?: string;
  /** `tool` for a harness permission request in a conversation this phone started. */
  workflow?: string;
  /** When it can no longer be decided, epoch ms on the desktop's clock. */
  expiresAt?: number;
};
export type AuditOutcome = "ok" | "refused" | "queued" | "error";
export type AuditEntry = {
  id: string;
  at: number;
  origin: Origin;
  anteId?: string;
  action: string;
  outcome: AuditOutcome;
  note?: string;
};

export const TAILSCALE_MESSAGE = "Connect over Tailscale to reach your Ante Orchestrator";

/** The desktop refused an operator method because the phone is not on Tailscale. */
export class TailscaleRequiredError extends Error {
  constructor() {
    super(TAILSCALE_MESSAGE);
    this.name = "TailscaleRequiredError";
  }
}

/** Whether a thrown value (or its message) is the desktop's `requires Tailscale` refusal. */
export function isTailscaleError(reason: unknown): boolean {
  if (reason instanceof TailscaleRequiredError) return true;
  const text = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return /requires tailscale/i.test(text);
}

const KINDS: readonly AttentionKind[] = ["needs-you", "finished", "error", "info", "approval"];
const ORIGINS: readonly Origin[] = ["phone", "desktop", "habit"];
const STATUSES: readonly ApprovalStatus[] = ["pending", "approved", "denied", "expired"];
const OUTCOMES: readonly AuditOutcome[] = ["ok", "refused", "queued", "error"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.find((item) => item === value);

export function parseChiefInfo(raw: unknown): ChiefInfo {
  if (!isObject(raw)) throw new Error("Desktop sent an invalid chief");
  const id = str(raw.id);
  const conversationId = str(raw.conversationId);
  if (!id || !conversationId) throw new Error("Desktop sent an invalid chief");
  return {
    id,
    conversationId,
    name: str(raw.name) ?? "Ante",
    identity: isObject(raw.identity) ? raw.identity : null,
  };
}

/** One item, or null when it is malformed; a bad item never hides the good ones. */
export function parseAttentionItem(raw: unknown): AttentionItem | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  const kind = oneOf(KINDS, raw.kind);
  const createdAt = num(raw.createdAt);
  if (!id || !kind || createdAt === undefined) return null;
  return {
    id,
    kind,
    title: str(raw.title) ?? "",
    detail: str(raw.detail),
    anteId: str(raw.anteId),
    sessionId: str(raw.sessionId),
    projectId: str(raw.projectId),
    approvalId: str(raw.approvalId),
    createdAt,
    ackedAt: num(raw.ackedAt),
  };
}

export function parseAttentionList(raw: unknown): { items: AttentionItem[]; now: number; hasMore: boolean } {
  if (!isObject(raw) || !Array.isArray(raw.items)) throw new Error("Desktop sent an invalid attention list");
  const items = raw.items.flatMap((item) => parseAttentionItem(item) ?? []);
  return {
    items: items.sort((a, b) => b.createdAt - a.createdAt),
    now: num(raw.now) ?? Date.now(),
    // More matched than were sent: older items are still on the desktop.
    hasMore: raw.hasMore === true,
  };
}

const MAX_ROWS = 8;
const MAX_LABEL = 40;
const MAX_TEXT = 2500;
/** Whether `parseApprovalContent` leaves anything out. A tool approval must come with content. */
function contentIsCut(raw: unknown, tool: boolean): boolean {
  if (raw === undefined || raw === null) return tool;
  if (!isObject(raw) || !Array.isArray(raw.rows)) return true;
  return (
    raw.rows.length > MAX_ROWS ||
    raw.rows.some(
      (row) =>
        !isObject(row) ||
        typeof row.label !== "string" ||
        typeof row.text !== "string" ||
        row.label.length > MAX_LABEL ||
        row.text.length > MAX_TEXT,
    )
  );
}
export function parseApprovalContent(raw: unknown): ApprovalContent | undefined {
  if (!isObject(raw) || !Array.isArray(raw.rows)) return undefined;
  const rows = raw.rows.flatMap((row) =>
    isObject(row) && typeof row.label === "string" && typeof row.text === "string"
      ? [{ label: row.label.slice(0, MAX_LABEL), text: row.text.slice(0, MAX_TEXT) }]
      : [],
  );
  return { rows: rows.slice(0, MAX_ROWS), reviewOnDesktop: raw.reviewOnDesktop === true };
}

export function parseApproval(raw: unknown): Approval | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  const requestedAt = num(raw.requestedAt);
  const status = oneOf(STATUSES, raw.status);
  if (!id || requestedAt === undefined || !status) return null;
  return {
    id,
    action: str(raw.action) ?? "",
    summary: str(raw.summary) ?? "",
    anteId: str(raw.anteId) ?? "",
    origin: oneOf(ORIGINS, raw.origin) ?? "desktop",
    requestedAt,
    status,
    // Anything but an explicit true is a decision for the Mac.
    phoneMayDecide: raw.phoneMayDecide === true,
    content: parseApprovalContent(raw.content),
    cut: contentIsCut(raw.content, raw.workflow === "tool" || raw.action === "session.toolApproval") || undefined,
    decidedAt: num(raw.decidedAt),
    decidedBy: raw.decidedBy === "phone" || raw.decidedBy === "desktop" ? raw.decidedBy : undefined,
    workflow: str(raw.workflow),
    digest: isObject(raw.binding) ? str(raw.binding.digest) : undefined,
    expiresAt: num(raw.expiresAt),
  };
}

export function parseApprovalList(raw: unknown): Approval[] {
  if (!isObject(raw) || !Array.isArray(raw.items)) throw new Error("Desktop sent an invalid approvals list");
  return raw.items.flatMap((item) => parseApproval(item) ?? []).sort((a, b) => b.requestedAt - a.requestedAt);
}

export function parseAuditList(raw: unknown): AuditEntry[] {
  if (!isObject(raw) || !Array.isArray(raw.items)) throw new Error("Desktop sent an invalid activity list");
  return raw.items
    .flatMap((item): AuditEntry[] => {
      if (!isObject(item)) return [];
      const id = str(item.id);
      const at = num(item.at);
      const outcome = oneOf(OUTCOMES, item.outcome);
      if (!id || at === undefined || !outcome) return [];
      return [
        {
          id,
          at,
          outcome,
          origin: oneOf(ORIGINS, item.origin) ?? "desktop",
          anteId: str(item.anteId),
          action: str(item.action) ?? "",
          note: str(item.note),
        },
      ];
    })
    .sort((a, b) => b.at - a.at);
}

export type Command = <T>(method: string, params?: object) => Promise<T>;

async function call<T>(command: Command, method: string, params: object, parse: (raw: unknown) => T): Promise<T> {
  let raw: unknown;
  try {
    raw = await command<unknown>(method, params);
  } catch (reason) {
    if (isTailscaleError(reason)) throw new TailscaleRequiredError();
    throw reason;
  }
  // A reply that is itself `{ error }` is the same refusal.
  if (isObject(raw) && typeof raw.error === "string") {
    if (isTailscaleError(raw.error)) throw new TailscaleRequiredError();
    throw new Error(raw.error);
  }
  return parse(raw);
}

/** A typed client over the phone's existing request path (`ConnectionProvider.command`). */
export function createOperatorClient(command: Command) {
  return {
    chiefInfo: () => call(command, "chief.info", {}, parseChiefInfo),
    attentionList: (since?: number) =>
      call(command, "attention.list", since === undefined ? {} : { since }, parseAttentionList),
    attentionAck: (id: string) => call(command, "attention.ack", { id }, () => undefined),
    approvalsList: (status: "pending" | "all" = "pending") =>
      call(command, "approvals.list", { status }, parseApprovalList),
    // A decision names the request it answers: `digest` is the one the desktop sent with the approval.
    approvalsDecide: (id: string, decision: "approve" | "deny", digest?: string) =>
      call(command, "approvals.decide", { id, decision, ...(digest ? { digest } : {}) }, () => undefined),
    auditList: (since?: number) => call(command, "audit.list", since === undefined ? {} : { since }, parseAuditList),
  };
}
export type OperatorClient = ReturnType<typeof createOperatorClient>;

// Each operator method is only sent to a desktop that advertises its capability.
export const canChief = (catalog: object | null | undefined) => hasCapability(catalog, "chief");
export const canAttention = (catalog: object | null | undefined) => hasCapability(catalog, "attention");
export const canApprovals = (catalog: object | null | undefined) => hasCapability(catalog, "operatorApprovals");

export type OperatorAvailability = { chief: boolean; attention: boolean; approvals: boolean; any: boolean };
export function operatorAvailability(catalog: object | null | undefined): OperatorAvailability {
  const chief = canChief(catalog);
  const attention = canAttention(catalog);
  const approvals = canApprovals(catalog);
  return { chief, attention, approvals, any: chief || attention || approvals };
}
export type { Capability };
