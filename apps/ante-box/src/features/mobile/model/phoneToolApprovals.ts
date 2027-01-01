import type { Block, RuntimeMode, Session } from "../../sessions/model/session";
import type { TurnOrigin } from "../../antes/model/turnOrigin";
import type { Approval, ApprovalContent, ApprovalRequest } from "./operatorLink";

/**
 * Tool approvals of a conversation the phone started, made decidable from the phone
 * (docs/ante/OPERATOR_LINK_CONTRACT.md, "Tool approvals").
 *
 * A harness asks permission for a tool call and the transcript gets an undecided `approval`
 * block. Until now only the desktop could answer it. Here such a block is queued in the
 * operator approvals store (Rust), bound to the exact request, the project, the session, the
 * device whose turn asked and an expiry, shown on the phone behind Face ID, and carried out
 * only if every binding still holds when the decision arrives.
 *
 * Workflows, each judged on its own:
 *  - `phone-turn`: an ordinary phone-started conversation inside a listed project, whose phone
 *    cap is `auto`. The phone may decide it.
 *  - `phone-turn-desktop`: the same, but the conversation's cap is below `auto` (an Ante or chief
 *    chat, or a folder outside the listed projects). The request is queued so the phone can see
 *    it, and says it needs the desktop. The phone is not given more authority than its cap.
 *  - `delegated-agent`: a worker an orchestrating lead delegated to. It answers to the lead:
 *    its approval is visible in the lead's conversation and decided on the desktop only (the
 *    contract's `respond allow` rule), never on the phone.
 *  Council members and the synthesizer run as desktop-origin turns (a phone cannot start one),
 *  so they never reach this module.
 */
export const TOOL_APPROVAL_ACTION = "session.toolApproval";
export const TOOL_WORKFLOW = "tool";
/** How long the queued approval can be decided (mirrors `TOOL_APPROVAL_TTL_MS` in Rust). */
export const TOOL_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DESKTOP_ONLY_DELEGATED = "A delegated agent's approval can only be allowed on the desktop.";
export const DESKTOP_ONLY_CAP =
  "This conversation runs with supervised access on the phone; its approvals are decided on the desktop.";
export const DESKTOP_ONLY_DEVICE = "The phone that started this turn is no longer paired; decide it on the desktop.";

export type ToolWorkflow = "phone-turn" | "phone-turn-desktop" | "delegated-agent";

const ROW_TEXT_MAX = 1_200;
const SCAN_BLOCKS = 60;

export type ToolApprovalCandidate = {
  /** `${sessionId}:${requestId}`: one queue entry per harness request. */
  key: string;
  sessionId: string;
  requestId: number;
  parentSessionId?: string;
  workflow: ToolWorkflow;
  phoneMayDecide: boolean;
  /** Why the phone may not decide it, when it may not. */
  reason?: string;
  cwd: string;
  deviceId?: string;
  label: string;
  content: ApprovalContent;
  digest: string;
};

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A stable JSON form: object keys sorted, so the digest does not depend on insertion order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}

/**
 * What the request is, as the harness described it: the tool, its title (the command line for a
 * shell call), the target path, the search query, and the whole preview. Everything the owner is
 * shown is derived from this, and the digest covers all of it.
 */
export function toolRequest(block: Block): Record<string, unknown> {
  const preview = block.tool?.preview;
  return {
    kind: block.tool?.kind ?? null,
    title: block.tool?.title ?? block.text ?? "",
    callId: block.tool?.callId ?? null,
    preview: preview
      ? {
          kind: preview.kind,
          title: preview.title ?? null,
          path: preview.path ?? null,
          query: preview.query ?? null,
          lines: (preview.lines ?? []).map((line) => [line.kind, line.text]),
          output: preview.output ?? null,
        }
      : null,
    paths: block.tool?.paths ?? null,
  };
}

/** SHA-256 (hex) of the exact request, the session, the harness request number and the project. */
export async function toolRequestDigest(parts: {
  sessionId: string;
  requestId: number;
  cwd: string;
  block: Block;
}): Promise<string> {
  const text = JSON.stringify(
    canonical({
      v: 1,
      session: parts.sessionId,
      request: parts.requestId,
      cwd: parts.cwd,
      tool: toolRequest(parts.block),
    }),
  );
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The paired device whose turn this is: the device part of the last phone command ID. */
export function deviceOfTurn(blocks: readonly Block[]): string | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role !== "user") continue;
    const id = block.appRequestId;
    const colon = id ? id.indexOf(":") : -1;
    // `{device uuid}:{request id}` (see the command IDs the host builds).
    return colon > 0 && /^[0-9a-f-]{36}$/i.test(id!.slice(0, colon)) ? id!.slice(0, colon) : undefined;
  }
  return undefined;
}

/** What the owner reads before deciding: the tool, the exact command or target, the folder name. */
export function toolContent(block: Block, cwd: string): ApprovalContent {
  const request = toolRequest(block);
  const preview = block.tool?.preview;
  const rows: { label: string; text: string }[] = [];
  let review = false;
  const row = (label: string, value: unknown, max = ROW_TEXT_MAX) => {
    if (typeof value !== "string" || !value.trim()) return;
    if (value.length > max) review = true;
    rows.push({ label, text: clip(value, max) });
  };
  row("Tool", block.tool?.kind ?? "tool", 80);
  // The command line as the harness stated it, whole: a clipped command is never decided on the phone.
  row("Request", request.title as string);
  row("Path", preview?.path ?? undefined, 400);
  row("Search", preview?.query ?? undefined, 400);
  const edit = (preview?.lines ?? []).filter((line) => line.kind !== "context");
  if (edit.length) {
    const body = edit.map((line) => `${line.kind === "add" ? "+" : "-"} ${line.text}`).join("\n");
    row("Change", body);
  }
  const folder = cwd.replace(/\/+$/, "").split("/").pop();
  row("Project", folder, 200);
  // Only the tool kind and the folder say nothing about what would run: an approval with no
  // request, path, search or change (an empty title) is decided on the desktop.
  const says = rows.some((r) => r.label !== "Tool" && r.label !== "Project");
  if (!says || (preview?.lines?.length ?? 0) > 200) review = true;
  return { rows: rows.slice(0, 8), ...(review ? { reviewOnDesktop: true } : {}) };
}

/** The most recent undecided tool approval in a session, within the recent blocks. */
function pendingBlock(session: Session): Block | undefined {
  const blocks = session.blocks;
  for (let i = blocks.length - 1, seen = 0; i >= 0 && seen < SCAN_BLOCKS; i--, seen++) {
    const block = blocks[i];
    if (block.approval && !block.approval.decided) return block;
  }
  return undefined;
}

export type ApprovalRoute = { route: "phone" | "desktop"; reason?: string };
/** The route value for "decided on the desktop" (a route, never a turn's origin). */
const MAC_ROUTE: ApprovalRoute["route"] = "desktop";

/**
 * Who decides an approval a phone-started session raises, from what is known without the
 * request: the session's lead (a delegated agent), its phone cap, and whether the phone that
 * started it is still paired. The stage on the phone says it before the request even arrives.
 */
export function approvalRoute(facts: {
  delegated: boolean;
  cap: RuntimeMode;
  devicePaired?: boolean;
}): ApprovalRoute {
  if (facts.delegated) return { route: MAC_ROUTE, reason: DESKTOP_ONLY_DELEGATED };
  if (facts.cap !== "auto") return { route: MAC_ROUTE, reason: DESKTOP_ONLY_CAP };
  if (facts.devicePaired === false) return { route: MAC_ROUTE, reason: DESKTOP_ONLY_DEVICE };
  return { route: "phone" };
}

export type CandidateDeps = {
  originOf(session: Session): TurnOrigin;
  /** The most a phone may run this session in (`phoneCap`). */
  capOf(session: Session): RuntimeMode;
  isRemote(session: Session): boolean;
  sessionById(id: string): Session | undefined;
  /** Whether a phone with this id is paired right now, when known (unknown counts as paired). */
  devicePaired?(deviceId: string): boolean;
};

/**
 * The tool approvals a phone-started conversation is waiting on, as queue candidates. Desktop and
 * habit turns, remote (SSH) sessions and sessions with no pending approval yield nothing.
 */
export async function toolApprovalCandidate(
  session: Session,
  deps: CandidateDeps,
): Promise<ToolApprovalCandidate | undefined> {
  if (!session.busy || session.inboxAsk || deps.isRemote(session)) return undefined;
  const block = pendingBlock(session);
  if (!block?.approval) return undefined;
  const lead = session.orchestrationLeadId ? deps.sessionById(session.orchestrationLeadId) : undefined;
  const origin = deps.originOf(session);
  // A worker is the phone's when its task carries the phone origin; its lead's turn says so too.
  const phone = origin === "phone" || (!!lead && deps.originOf(lead) === "phone");
  if (!phone) return undefined;
  const cwd = session.worktreeCwd && !session.worktreeRemoved ? session.worktreeCwd : (session.cwd ?? "");
  const requestId = block.approval.requestId;
  const deviceId = deviceOfTurn(session.blocks) ?? (lead ? deviceOfTurn(lead.blocks) : undefined);
  const decided = approvalRoute({
    delegated: !!lead,
    cap: deps.capOf(session),
    devicePaired: deviceId && deps.devicePaired ? deps.devicePaired(deviceId) : undefined,
  });
  const reason = decided.reason;
  const workflow: ToolWorkflow = lead ? "delegated-agent" : deps.capOf(session) !== "auto" ? "phone-turn-desktop" : "phone-turn";
  const content = toolContent(block, cwd);
  return {
    key: `${session.id}:${requestId}`,
    sessionId: session.id,
    requestId,
    ...(lead ? { parentSessionId: lead.id } : {}),
    workflow,
    phoneMayDecide: !reason && !content.reviewOnDesktop,
    ...(reason ? { reason } : {}),
    cwd,
    ...(deviceId ? { deviceId } : {}),
    label: clip(String(toolRequest(block).title || "a tool call"), 200),
    content,
    digest: await toolRequestDigest({ sessionId: session.id, requestId, cwd, block }),
  };
}

export function outcomeText(
  kind: "approved" | "denied" | "expired" | "not-applied" | "queued-desktop",
  candidate: Pick<ToolApprovalCandidate, "label">,
  detail?: string,
): string {
  const what = `“${candidate.label}”`;
  switch (kind) {
    case "approved":
      return `Approved on the phone: ${what}`;
    case "denied":
      return `Denied on the phone: ${what}`;
    case "expired":
      return `The phone approval for ${what} expired. Decide it here.`;
    case "not-applied":
      return `The phone's decision for ${what} was not applied${detail ? `: ${detail}` : ""}. It is still waiting here.`;
    case "queued-desktop":
      return `${what} needs approval on the desktop${detail ? `: ${detail}` : ""}`;
  }
}

export type ToolApprovalApi = {
  requestApproval(request: ApprovalRequest): Promise<{ id: string }>;
  getApproval(id: string): Promise<Approval | undefined>;
  claimApproval(
    id: string,
    live?: { digest: string; project: string; sessionId: string },
  ): Promise<Approval | undefined>;
  finishApproval(id: string, outcome: "ok" | "failed", note?: string): Promise<void>;
  withdrawApproval(id: string): Promise<void>;
};

export type ToolApprovalHost = CandidateDeps & {
  sessions(): readonly Session[];
  /** Answers the harness's own request. */
  respond(session: Session, requestId: number, decision: "allow" | "deny"): void;
  /** A visible block in a conversation. */
  post(sessionId: string, text: string): void;
  anteIdOf(session: Session): string;
  api: ToolApprovalApi;
  now?(): number;
};

type Entry = { approvalId: string; digest: string; at: number; label: string; sessionId: string; parentSessionId?: string };

/**
 * The queue's web side. `sync` queues new tool approvals and closes the ones the conversation
 * settled itself; `decided` carries out a decision, but only after Rust confirms (claim) that
 * the request, project, session, device and expiry still match what the conversation holds now.
 */
export class PhoneToolApprovals {
  private entries = new Map<string, Entry>();
  private busy = new Set<string>();
  private handled = new Set<string>();
  constructor(private host: ToolApprovalHost) {}

  private now() {
    return this.host.now?.() ?? Date.now();
  }
  private tell(entry: Pick<Entry, "sessionId" | "parentSessionId">, text: string) {
    this.host.post(entry.sessionId, text);
    if (entry.parentSessionId) this.host.post(entry.parentSessionId, text);
  }
  /** Queued approvals that are still waiting on the phone, for tests and the stage. */
  queued(): string[] {
    return [...this.entries.keys()];
  }

  async sync(): Promise<void> {
    const live = new Set<string>();
    for (const session of this.host.sessions()) {
      const candidate = await toolApprovalCandidate(session, this.host).catch(() => undefined);
      if (!candidate) continue;
      live.add(candidate.key);
      const known = this.entries.get(candidate.key);
      if (known && known.digest === candidate.digest) continue;
      if (this.busy.has(candidate.key)) continue;
      this.busy.add(candidate.key);
      try {
        // The request changed under the same number: the old approval can no longer apply.
        if (known) await this.host.api.withdrawApproval(known.approvalId).catch(() => undefined);
        const { id } = await this.host.api.requestApproval({
          action: TOOL_APPROVAL_ACTION,
          summary: clip(`${candidate.label}`, 400),
          anteId: this.host.anteIdOf(session),
          origin: "phone",
          phoneMayDecide: candidate.phoneMayDecide,
          content: candidate.content,
          call: {
            action: TOOL_APPROVAL_ACTION,
            input: { workflow: candidate.workflow },
            sourceSessionId: candidate.sessionId,
            requestId: String(candidate.requestId),
          },
          workflow: TOOL_WORKFLOW,
          binding: {
            digest: candidate.digest,
            project: candidate.cwd,
            sessionId: candidate.sessionId,
            ...(candidate.parentSessionId ? { parentSessionId: candidate.parentSessionId } : {}),
            requestRef: String(candidate.requestId),
            ...(candidate.deviceId ? { deviceId: candidate.deviceId } : {}),
          },
        });
        this.entries.set(candidate.key, {
          approvalId: id,
          digest: candidate.digest,
          at: this.now(),
          label: candidate.label,
          sessionId: candidate.sessionId,
          ...(candidate.parentSessionId ? { parentSessionId: candidate.parentSessionId } : {}),
        });
        if (!candidate.phoneMayDecide)
          this.tell(candidate, outcomeText("queued-desktop", candidate, candidate.reason));
      } catch {
        // Not available (link off, build without pairing): the desktop's own prompt stays.
      } finally {
        this.busy.delete(candidate.key);
      }
    }
    // A request the conversation settled itself (answered on the desktop, turn ended).
    for (const [key, entry] of [...this.entries]) {
      if (live.has(key) || this.busy.has(key)) continue;
      this.entries.delete(key);
      if (this.handled.has(entry.approvalId)) continue;
      await this.host.api.withdrawApproval(entry.approvalId).catch(() => undefined);
    }
  }

  /** Approvals that lapsed unanswered are said so in the conversation, once. */
  async sweep(): Promise<void> {
    for (const [key, entry] of [...this.entries]) {
      if (this.now() - entry.at <= TOOL_APPROVAL_TTL_MS) continue;
      const read = await this.host.api.getApproval(entry.approvalId).catch(() => undefined);
      if (read && read.status !== "pending") {
        this.entries.delete(key);
        if (read.status === "expired") this.tell(entry, outcomeText("expired", entry));
      }
    }
  }

  /** An approval was decided (by the phone or the desktop). Only trusts what Rust now holds. */
  async decided(id: string): Promise<void> {
    const entry = [...this.entries.entries()].find(([, e]) => e.approvalId === id);
    if (!entry || this.handled.has(id)) return;
    const [key, known] = entry;
    const read = await this.host.api.getApproval(id).catch(() => undefined);
    if (!read || (read.status !== "approved" && read.status !== "denied")) return;
    this.handled.add(id);
    this.entries.delete(key);
    const session = this.host.sessionById(known.sessionId);
    const candidate = session ? await toolApprovalCandidate(session, this.host).catch(() => undefined) : undefined;
    const live =
      candidate && candidate.key === key
        ? { digest: candidate.digest, project: candidate.cwd, sessionId: candidate.sessionId }
        : undefined;
    let claimed: Approval | undefined;
    try {
      claimed = await this.host.api.claimApproval(id, live);
    } catch (error) {
      this.tell(known, outcomeText("not-applied", known, String((error as Error)?.message ?? error)));
      return;
    }
    if (!claimed || !session) return;
    const decision = claimed.status === "approved" ? "allow" : "deny";
    try {
      this.host.respond(session, Number(claimed.call?.requestId ?? candidate?.requestId), decision);
      await this.host.api.finishApproval(id, "ok", decision).catch(() => undefined);
      const by = claimed.decidedBy === "phone" ? "on the phone" : "on the desktop";
      this.tell(
        known,
        decision === "allow"
          ? outcomeText("approved", known).replace("on the phone", by)
          : outcomeText("denied", known).replace("on the phone", by),
      );
    } catch (error) {
      await this.host.api.finishApproval(id, "failed", String((error as Error)?.message ?? error).slice(0, 300)).catch(() => undefined);
    }
  }
}
