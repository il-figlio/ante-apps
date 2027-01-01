import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/**
 * Typed client for the desktop side of the operator link
 * (docs/ante/OPERATOR_LINK_CONTRACT.md). The stores live in Rust; this only
 * feeds and reads them. Built in only with `VITE_PHONE_PAIRING=1`: without it
 * the writes that are best effort (attention, audit) do nothing, and the rest
 * fail or return nothing, so no caller needs its own flag check.
 */
export type OperatorOrigin = "phone" | "desktop" | "habit";
export type AttentionKind = "needs-you" | "finished" | "error" | "info" | "approval";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export type AttentionInput = {
  kind: AttentionKind;
  /** Short, no secrets: shown on the phone's lock screen only as "Ante: <kind label>". */
  title: string;
  detail?: string;
  anteId?: string;
  sessionId?: string;
  projectId?: string;
  approvalId?: string;
  /** For the desktop only: Rust never puts it in the feed the phone polls. */
  desktopOnly?: boolean;
};
/** What the owner is shown before deciding; built from the call's structured input. */
export type ApprovalContent = {
  rows: { label: string; text: string }[];
  /** Too large to show whole: the full dialog stays on the desktop. */
  reviewOnDesktop?: boolean;
};
/** The queued call, persisted in Rust with its approval. */
export type ApprovalCall = {
  action: string;
  input: Record<string, unknown>;
  sourceSessionId: string;
  requestId: string;
  /** The mode the phone showed for the calling turn. */
  shownMode?: string;
};
/** `needs-desktop-confirm`: approved while the app was closed; only the desktop's "Run now" re-arms it. */
export type ApprovalRunState = "claimed" | "ok" | "failed" | "interrupted" | "needs-desktop-confirm" | "stale";
/**
 * What a tool approval is bound to (Rust enforces it): the digest of the exact request, the
 * canonical project, the session, the harness request number and the device whose turn asked.
 * `project` never reaches the phone.
 */
export type ApprovalBinding = {
  digest: string;
  project: string;
  sessionId: string;
  parentSessionId?: string;
  requestRef: string;
  deviceId?: string;
};
export type Approval = {
  id: string;
  action: string;
  summary: string;
  anteId: string;
  origin: OperatorOrigin;
  requestedAt: number;
  status: ApprovalStatus;
  phoneMayDecide: boolean;
  content?: ApprovalContent;
  decidedAt?: number;
  decidedBy?: "phone" | "desktop";
  runState?: ApprovalRunState;
  /** `tool`: a harness permission request in a phone-started conversation. */
  workflow?: string;
  binding?: ApprovalBinding;
  expiresAt?: number;
  decidedDevice?: string;
  /** Only from getApproval / claimApproval; never in a list or on the phone. */
  call?: ApprovalCall;
};
export type ApprovalRequest = {
  /** App action name, e.g. "sessions.start". */
  action: string;
  /** A human sentence, no secrets. */
  summary: string;
  anteId: string;
  origin: OperatorOrigin;
  /**
   * Whether the phone may decide it. Rust forces false for full-access, push /
   * PR / sync, delete, run-of-habit and unknown actions, whatever is passed.
   */
  phoneMayDecide: boolean;
  content?: ApprovalContent;
  /** The call to run once approved: persisted, so it survives a restart. */
  call?: ApprovalCall;
  /**
   * The paired device whose phone-origin request raised an app-action approval. When given, only
   * that device may decide it from a phone. Omit for a desktop-originated approval.
   */
  originDeviceId?: string;
  /** `tool` with a `binding`: a tool approval of a phone-started conversation (see phoneToolApprovals.ts). */
  workflow?: string;
  binding?: ApprovalBinding;
};
export type AuditInput = {
  origin: OperatorOrigin;
  anteId?: string;
  action: string;
  outcome: "ok" | "refused" | "queued" | "error";
  /** No message bodies. */
  note?: string;
};

export const APPROVAL_DECIDED_EVENT = "ante-operator-approval-decided";
export const APPROVALS_CHANGED_EVENT = "ante-operator-approvals-changed";

function enabled(): boolean {
  return import.meta.env.VITE_PHONE_PAIRING === "1";
}

/** Puts an item in the feed the phone polls. Resolves to its id, or "" when the link is off. */
export async function raiseAttention(item: AttentionInput): Promise<string> {
  if (!enabled()) return "";
  const { id } = await invoke<{ id: string }>("operator_raise_attention", { item });
  return id;
}

/** Marks an attention item done from the desktop (best effort). */
export async function ackAttention(id: string): Promise<void> {
  if (!enabled() || !id) return;
  await invoke("operator_ack_attention", { id });
}

/**
 * Queues an approval (and, in Rust, raises its `approval` attention item and
 * audits it as queued). Throws when the link is off: the caller must not act.
 */
export async function requestApproval(request: ApprovalRequest): Promise<{ id: string }> {
  if (!enabled()) throw new Error("The operator link is not available in this build");
  const { id } = await invoke<{ id: string }>("operator_request_approval", { request });
  return { id };
}

/**
 * Resolves a pending approval. `by: "phone"` is held to the same rules as the
 * phone's own call; the desktop can decide anything pending. Rejects when the
 * approval is gone, no longer pending, or not the decider's to decide.
 */
export async function resolveApproval(
  id: string,
  decision: "approve" | "deny",
  by: "phone" | "desktop",
): Promise<Approval> {
  if (!enabled()) throw new Error("The operator link is not available in this build");
  return invoke<Approval>("operator_resolve_approval", { id, decision, by });
}

/** One approval, with its stored call, as Rust holds it now. Never trust an event's payload instead. */
export async function getApproval(id: string): Promise<Approval | undefined> {
  if (!enabled()) return undefined;
  return (await invoke<Approval | null>("operator_get_approval", { id })) ?? undefined;
}

/**
 * Claims an approved call to run: succeeds once per approval, only while it is
 * approved and unrun, so a repeated event cannot run it twice.
 */
export async function claimApproval(
  id: string,
  /** For a bound (tool) approval: what the conversation holds now. Rust refuses the claim unless it matches. */
  live?: { digest: string; project: string; sessionId: string },
): Promise<Approval | undefined> {
  if (!enabled()) return undefined;
  return invoke<Approval>("operator_claim_approval", { id, live: live ?? null });
}

/** The conversation settled a tool approval itself: close it so it cannot be decided later. */
export async function withdrawApproval(id: string): Promise<void> {
  if (!enabled()) return;
  await invoke("operator_withdraw_approval", { id });
}

/** Records how a claimed call ended, and drops its stored input. */
export async function finishApproval(id: string, outcome: "ok" | "failed", note?: string): Promise<void> {
  if (!enabled()) return;
  await invoke("operator_finish_approval", { id, outcome, note });
}

/**
 * When a window opens. Rust does it for everything once per run of the app, and after that only for what the same
 * window had before a reload: marks calls approved while the app was closed `needs-desktop-confirm`
 * and returns their ids. Nothing is run from this: they appear on the desktop's
 * Approvals list with a "Run now" button (confirmApprovalRun). Calls that were
 * mid-run when the app quit are marked interrupted, not re-run.
 */
export async function recoverApprovals(): Promise<string[]> {
  if (!enabled()) return [];
  return invoke<string[]>("operator_recover_approvals");
}

/**
 * The desktop's "Run now" for a call approved while the app was closed: re-arms
 * it and announces it, so it is claimed and run once like any approved call.
 */
export async function confirmApprovalRun(id: string): Promise<Approval> {
  if (!enabled()) throw new Error("The operator link is not available in this build");
  return invoke<Approval>("operator_confirm_run_approval", { id });
}

/** Appends to the audit log. Best effort: does nothing when the link is off. */
export async function appendAudit(entry: AuditInput): Promise<void> {
  if (!enabled()) return;
  await invoke("operator_append_audit", { entry });
}

/** Pending approvals, newest first; `all` includes decided and expired ones; `confirm` the approved calls waiting for "Run now". */
export async function listApprovals(status: "pending" | "all" | "confirm" = "pending"): Promise<Approval[]> {
  if (!enabled()) return [];
  const { items } = await invoke<{ items: Approval[] }>("operator_list_approvals", { status });
  return items;
}

/**
 * Calls back when an approval is decided, by the phone or the desktop, so the
 * chief can carry on (or stop). Returns the unsubscribe.
 */
export function onApprovalDecided(callback: (approval: Approval) => void): () => void {
  if (!enabled()) return () => {};
  let disposed = false;
  const listening: Promise<UnlistenFn> = listen<Approval>(APPROVAL_DECIDED_EVENT, ({ payload }) => {
    if (!disposed) callback(payload);
  });
  return () => {
    disposed = true;
    void listening.then((unlisten) => unlisten());
  };
}

/** Calls back whenever the approvals queue changes (for the desktop list). */
export function onApprovalsChanged(callback: () => void): () => void {
  if (!enabled()) return () => {};
  let disposed = false;
  const listening: Promise<UnlistenFn> = listen(APPROVALS_CHANGED_EVENT, () => {
    if (!disposed) callback();
  });
  return () => {
    disposed = true;
    void listening.then((unlisten) => unlisten());
  };
}
