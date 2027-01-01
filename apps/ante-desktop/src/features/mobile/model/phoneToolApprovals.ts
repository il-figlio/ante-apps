import type { Block, RuntimeMode, Session } from "../../sessions/model/session";
import { redactSecrets } from "../../antes/model/anteMemory";
import { latestDeliveredUser, type TurnOrigin } from "../../antes/model/turnOrigin";
import { startsTurn } from "../../sessions/model/session";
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
export const DESKTOP_ONLY_CONTENT = "The phone cannot show this request in full; decide it on the desktop.";
export const DESKTOP_ONLY_DEVICE = "The phone that started this turn is no longer paired; decide it on the desktop.";

export type ToolWorkflow = "phone-turn" | "phone-turn-desktop" | "delegated-agent";

/** The queue's own limits (`CONTENT_TEXT_MAX`, `CONTENT_ROWS_MAX` in operator.rs), below the phone's
 * 2500 characters a row. A row or label past them is refused or clipped, so nothing may exceed them. */
const ROW_TEXT_MAX = 2_400;
const ROWS_MAX = 8;
/** What a row can say in its label, with room for "(1 of 6)". */
const PLAIN_LABEL = /^[A-Za-z_][\w.-]{0,23}$/;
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

/** The first `max` characters, never half of a surrogate pair (Rust refuses such text). */
function head(text: string, max: number): string {
  const cut = text.slice(0, max);
  return text.length > max && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
const clip = (text: string, max: number) => (text.length > max ? `${head(text, max - 1)}…` : text);

/** The marks `markBlanks` writes are escaped in the text itself, so a mark is always ours. */
const HIDDEN = /(?![\n\t ])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\u2420\u21e5\u23ce]/gu;
/** Backslashes that would read as one of the escapes below, or join one. */
const ESCAPE_LIKE = new RegExp(`\\\\+(?=u[0-9a-fA-F]{4}|u\\{[0-9a-fA-F]+\\}|${HIDDEN.source})`, "gu");

const escapeHidden = (text: string) =>
  text.replace(HIDDEN, (c) => {
    const code = c.codePointAt(0)!.toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });

const spaces = (run: string) => (run.length > 8 ? `[␠×${run.length}]` : "␠".repeat(run.length));
/**
 * Marks the blanks a reader would miss: tabs, spaces at the start of the text or the end of a line,
 * line breaks at either end, and stretches long enough to push what follows out of sight.
 */
const markBlanks = (text: string) =>
  text
    .replace(/\t/g, "⇥")
    // Long runs first: the pattern for line ends would go over each of them again and again.
    .replace(/([^\n ])( {9,})/g, (_, before: string, run: string) => before + spaces(run))
    .replace(/(^|\n)( {41,})/g, (_, start: string, run: string) => start + spaces(run))
    .replace(/^ +| +(?=\n|$)/g, spaces)
    .replace(/\n{4,}|^\n+|\n+$/g, (run) => (run.length > 3 ? `[⏎×${run.length}]\n` : "⏎\n".repeat(run.length)));

/**
 * Writes out every character that would hide or reorder what the owner reads: control characters
 * (except newline and tab), bidi and zero-width marks, blank look-alikes, odd spaces and lone surrogates.
 * Text that already holds such an escape gets its backslashes doubled, so the two never look the same.
 * Blanks that would go unseen are marked: ␠ a space, ⇥ a tab, ⏎ a line break.
 */
export function visible(text: string): string {
  return markBlanks(escapeHidden(text.replace(ESCAPE_LIKE, (slashes) => slashes + slashes)));
}

/** Whether a text would read as another kind of value: `false`, `12`, `{...}`, or a quoted text. */
export function readsAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return text === "undefined";
  }
}

/**
 * One argument's value as the owner reads it. Text stays as it is, unless it would read as another
 * value: a blank, `"false"` or `"12"` is quoted, and text that is itself JSON says that it is text.
 */
export function shownValue(value: unknown, compact = false): { text: string; note?: "text" } {
  const json = () => markBlanks(escapeHidden(JSON.stringify(value, null, compact ? undefined : 2) ?? "undefined"));
  if (typeof value !== "string" || !value.trim()) return { text: json() };
  if (!readsAsJson(value)) return { text: visible(value) };
  return /^\s*[[{]/.test(value) ? { text: visible(value), note: "text" } : { text: json() };
}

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
 * What the request is, for the digest: the call exactly as the harness will run it. The title and
 * preview are shortened for the transcript, so they stand in only when the harness gave no call,
 * and then the phone cannot decide it.
 */
export function toolRequest(block: Block): Record<string, unknown> {
  const callId = block.tool?.callId ?? null;
  const request = block.approval?.request;
  if (request) return { callId, tool: request.tool, args: request.args };
  return {
    callId,
    unstated: true,
    kind: block.tool?.kind ?? null,
    title: block.tool?.title ?? block.text ?? "",
    path: block.tool?.preview?.path ?? null,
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
      v: 2,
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

/** The paired phone an ID came from: the gateway puts the device before the phone's own request ID. */
export function commandDevice(id?: string): string | undefined {
  return id?.match(/^([0-9a-f-]{36}):/i)?.[1];
}

/** After queue validation, restore the router's command ID on the delivered block.
 * Do not turn local queue UUIDs into app requests or change busy-turn admission. */
export function submissionRequestCards(
  origin: "phone" | "desktop",
  options?: { appRequestId?: string; queuedMessageId?: string; verbatim?: boolean; continues?: true },
): { appRequestId?: string; verbatim?: boolean; continues?: true } {
  const queued = options?.queuedMessageId;
  const id = options?.appRequestId ?? (origin === "phone" && commandDevice(queued) ? queued : undefined);
  return {
    ...(id ? { appRequestId: id } : {}),
    ...(options?.verbatim ? { verbatim: true } : {}),
    ...(options?.continues ? { continues: true } : {}),
  };
}

/**
 * The paired device whose turn this is: the one whose command started it. A follow-up sent while it
 * runs, from another phone or the desktop, does not take the turn over.
 */
export function deviceOfTurn(session: Pick<Session, "blocks" | "queuedMessages">): string | undefined {
  const blocks = session.blocks.filter((block) => block.role === "user" && startsTurn(block));
  return commandDevice(latestDeliveredUser(blocks, session.queuedMessages)?.appRequestId);
}

type Row = ApprovalContent["rows"][number];

/** One value, over as many rows as it needs. */
function rowsOf(label: string, value: unknown): Row[] {
  const { text: whole, note } = shownValue(value);
  const name = note ? `${label} (${note})` : label;
  const parts: string[] = [];
  for (let rest = whole; rest; rest = rest.slice(parts[parts.length - 1].length))
    parts.push(head(rest, ROW_TEXT_MAX));
  return parts.map((text, i) => ({
    label: parts.length > 1 ? `${name} (${i + 1} of ${parts.length})` : name,
    text,
  }));
}

/**
 * What the owner reads before deciding: the tool, every argument whole, the folder name. It comes
 * from the call itself, never from the transcript's title or preview. A call the harness did not
 * state, or one that does not fit in the phone's rows (a long file edit included), is decided on
 * the desktop; the phone then shows only its start.
 */
export function toolContent(block: Block, cwd: string): ApprovalContent {
  const request = block.approval?.request;
  const project = rowsOf("Project", cwd.replace(/\/+$/, "").split("/").pop() || "/")[0];
  if (!request) return { rows: [project], reviewOnDesktop: true };
  const [tool, ...toolRest] = rowsOf("Tool", request.tool);
  const args = Object.entries(request.args).filter(([, value]) => value !== undefined);
  const room = ROWS_MAX - 2;
  let rows = args.flatMap(([name, value]) => rowsOf(name, value));
  // An argument's name comes from the agent too: it may not pose as another row or lose its end.
  const plain = args.every(([name]) => PLAIN_LABEL.test(name) && !/^(tool|project|arguments)$/i.test(name));
  if (args.length && (!plain || rows.length > room)) {
    const together = rowsOf("Arguments", request.args);
    if (!plain || together.length <= room) rows = together;
  }
  const review = !request.tool.trim() || toolRest.length > 0 || rows.length > room;
  return {
    rows: [tool, ...rows.slice(0, room), project],
    ...(review ? { reviewOnDesktop: true } : {}),
  };
}

/** `NAME=value` with nothing in the value that could carry it on into the next word. */
const PLAIN_ASSIGNMENT = /^\w+=[\w.,:/@%+=~-]*$/;
const PLAIN_PROGRAM = /^[\w./@+~-]+$/;

/**
 * The program a command starts with, when that is a plain word. After a quote, an expansion, a
 * redirection or the like, the next word may be part of a value, so then no program is named.
 */
function programOf(command: string): string | undefined {
  // Only the blanks a shell splits at: `\s` would also split a value at a no-break space.
  const word = command.split(/[ \t\n]+/).find((part) => part && !PLAIN_ASSIGNMENT.test(part));
  if (!word || !PLAIN_PROGRAM.test(word)) return undefined;
  return word.split("/").pop()?.match(/^[a-z][\w.+-]{0,23}$/i)?.[0];
}

/**
 * One line naming the call, for the queue's summary and the conversation. It outlives the decision
 * and every paired phone can list it, and any argument may hold a secret. So it names only the tool
 * and the program or file; the request itself is in the content, which is dropped once decided.
 */
export function approvalLabel(block: Block): string {
  const request = block.approval?.request;
  const kind = request?.tool.trim() || block.tool?.kind?.trim();
  const tool = clip(visible(kind || "a tool call").replace(/\s+/g, " "), 60);
  const said = (names: string[]) =>
    names.map((name) => request?.args[name]).find((value): value is string => typeof value === "string" && !!value.trim());
  const command = said(["command"]);
  const about = command
    ? programOf(command)
    : said(["file_path", "filePath", "path"])?.split("/").pop()?.match(/^[\w][\w.-]{0,59}$/)?.[0];
  return about ? `${tool}: ${redactSecrets(about)}` : tool;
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
  const deviceId = deviceOfTurn(session) ?? (lead ? deviceOfTurn(lead) : undefined);
  const decided = approvalRoute({
    delegated: !!lead,
    cap: deps.capOf(session),
    devicePaired: deviceId && deps.devicePaired ? deps.devicePaired(deviceId) : undefined,
  });
  const workflow: ToolWorkflow = lead ? "delegated-agent" : deps.capOf(session) !== "auto" ? "phone-turn-desktop" : "phone-turn";
  const content = toolContent(block, cwd);
  const reason = decided.reason ?? (content.reviewOnDesktop ? DESKTOP_ONLY_CONTENT : undefined);
  return {
    key: `${session.id}:${requestId}`,
    sessionId: session.id,
    requestId,
    ...(lead ? { parentSessionId: lead.id } : {}),
    workflow,
    phoneMayDecide: !reason,
    ...(reason ? { reason } : {}),
    cwd,
    ...(deviceId ? { deviceId } : {}),
    label: approvalLabel(block),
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
  // Ante sends all choices together. A claimed phone item is not a delivery
  // receipt. Match the transcript row, not a request number a later turn can reuse.
  private awaitingDelivery = new Map<string, { entry: Entry; decision: "allow" | "deny"; text: string; retry?: number }>();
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

  private settleDeliveries(): void {
    for (const [blockId, { entry, decision, text, retry }] of this.awaitingDelivery) {
      const session = this.host.sessionById(entry.sessionId);
      const block = session?.blocks.find((b) => b.id === blockId);
      const result = block?.approval?.decided;
      // Staging and restoration can arrive in the same render. A stale snapshot
      // still shows the original prompt, but a restored one needs a fresh choice.
      const restored = block?.approval && block.approval.retry !== retry;
      if (session?.busy && block && !result && !restored) continue;
      this.awaitingDelivery.delete(blockId);
      const delivered = !restored && result === decision;
      void this.host.api.finishApproval(
        entry.approvalId,
        delivered ? "ok" : "failed",
        delivered ? decision : restored ? "Response not sent. Review the new request." : "Ante did not confirm the response",
      ).catch(() => undefined);
      if (delivered) this.tell(entry, text);
    }
  }

  async sync(): Promise<void> {
    this.settleDeliveries();
    const live = new Set<string>();
    for (const session of this.host.sessions()) {
      const candidate = await toolApprovalCandidate(session, this.host).catch(() => undefined);
      if (!candidate) continue;
      const block = pendingBlock(session);
      if (block && this.awaitingDelivery.has(block.id)) continue;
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
    // The regular sync stops when the last active session finishes.
    this.settleDeliveries();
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
    if (this.entries.get(key) !== known || this.handled.has(id) || !read || (read.status !== "approved" && read.status !== "denied")) return;
    this.handled.add(id);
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
    } finally {
      if (this.entries.get(key) === known) this.entries.delete(key);
    }
    if (!claimed || !session) return;
    const decision = claimed.status === "approved" ? "allow" : "deny";
    try {
      const by = claimed.decidedBy === "phone" ? "on the phone" : "on the desktop";
      const text = outcomeText(decision === "allow" ? "approved" : "denied", known)
        .replace("on the phone", by);
      const requestId = Number(claimed.call?.requestId ?? candidate?.requestId);
      const block = pendingBlock(session);
      const current = this.host.sessionById(known.sessionId);
      if (!current?.busy || current.worktreeRemoved || current.harness !== session.harness ||
          !block || block.approval?.requestId !== requestId || pendingBlock(current) !== block)
        throw new Error("Approval no longer pending");
      this.host.respond(current, requestId, decision);
      if (session.harness === "ante") {
        this.awaitingDelivery.set(block.id, { entry: known, decision, text, retry: block.approval.retry });
        return;
      }
      await this.host.api.finishApproval(id, "ok", decision).catch(() => undefined);
      this.tell(known, text);
    } catch (error) {
      await this.host.api.finishApproval(id, "failed", String((error as Error)?.message ?? error).slice(0, 300)).catch(() => undefined);
    }
  }
}
