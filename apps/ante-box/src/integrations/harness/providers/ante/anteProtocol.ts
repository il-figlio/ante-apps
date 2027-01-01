/**
 * Pure helpers for Ante's native JSONL protocol (`ante serve --stdio`).
 *
 * Wire shapes (checked live on Ante 0.3.4; protocol-shape msg.rs), in serde's
 * externally tagged form:
 * - Op envelope `{ id: "op_<ULID-ish>", op }` where `op` is `"Interrupt"`,
 *   `"Shutdown"`, `{ UserInput: string }`, `{ StartSession: SessionRequest }`,
 *   `{ UpdateSession: SessionUpdate }`, `{ ResumeSession: {...} }` or
 *   `{ ApprovalResponse: { turn_id, responses: [{ tool_use_id, decision }] } }`.
 *   Source: crates/protocol-shape/src/msg.rs (`Op`, `SessionRequest`,
 *   `SessionUpdate`, `ToolDecision`, `ReviewDecision`), and the reference Node
 *   driver apps/ante-spotlight/host/src/session-bridge.mjs (`operation()`,
 *   `validateSessionOptions`, the `SessionStart` verification).
 * - Event envelope `{ timestamp, id, event, parent? }` where `event` is e.g.
 *   `{ SessionStart: SessionInfo }`, `{ MessageDelta: string }`,
 *   `{ ToolStart: { id, name, args } }`, `{ ToolEnd: { tool_use_id, tool_name,
 *   status, result_json } }`, `{ TurnPause: { turn_id, reason: { Approval:
 *   { tools, message } } } }`, `{ TurnEnd: { turn_id, status } }` with status
 *   `"Completed"`, `{ Interrupted: {reason} }` or `{ Error: {kind, headline,
 *   details} }` (msg.rs `Evt`, `TurnEndStatus`, `TurnPauseReason`).
 *
 * Nothing here touches processes, so it runs identically in the desktop and
 * the headless host.
 *
 * The op types, op ids, serialization and envelope parsing come from
 * `@antigma/ante-sdk`, Antigma's TypeScript client for this protocol, so a
 * protocol change shows up as a type error here. The mapping to the app's
 * events stays ours. (The webview build stubs the SDK's own Node transports,
 * which are never used here; see `anteSdkBrowserShim` in vite.config.ts.)
 */
import { holdsRoundedNumber } from "../../core/roundedNumber";
import {
  generateOpId,
  parseEnvelope,
  serializeOperation,
  type AnteOperation,
  type ApprovalDecision as AnteApprovalDecision,
  type ProtocolModelSpec,
  type QuestionReply,
  type StartSessionPayload,
} from "@antigma/ante-sdk";
import {
  anteDefaultDescription,
  type AgentModel,
} from "../../../../features/sessions/model/models";
import type {
  AgentStepKind,
  RuntimeMode,
} from "../../../../features/sessions/model/session";
import {
  composeToolTitle,
  extractShellCommand,
  extractToolPreview,
} from "../../core/preview";
import type { ApprovalDecision, HarnessEvent } from "../../core/types";
import { isTaskListToolName, taskListFromToolInput } from "../../../../features/sessions/model/taskList";
import {
  questionPromptTitle,
  questionsFromUnknown,
  selectedAnswerLabels,
  type UserQuestion,
  type UserQuestionReply,
} from "../../../../features/sessions/model/userQuestion";

// ---------------------------------------------------------------------------
// Envelope

/**
 * `ResumeSession` as Ante accepts it. ante-sdk 0.4.2 types only `session_id`
 * and `unattended`; Ante's `Op::ResumeSession` (protocol-shape msg.rs) also
 * takes the tool selection, a credential pin and a permission mode.
 */
export type AnteResumeSession = {
  session_id: string;
  unattended?: boolean;
  tools?: string[];
  include_tools?: string[];
  exclude_tools?: string[];
  credential?: string;
  permission_mode?: AntePermissionMode;
};

/** Every op this app sends: the SDK's union, with the fuller `ResumeSession`. */
export type AnteOp =
  | Exclude<AnteOperation, { ResumeSession: unknown }>
  | { ResumeSession: AnteResumeSession };

/** One newline-free JSON line ready to write to `ante serve --stdio`. */
export function anteOpLine(op: AnteOp, id = generateOpId()): string {
  return serializeOperation(op, id);
}

// ---------------------------------------------------------------------------
// Model ids: `ante:<providerId>~<credentialName>~<modelId>`

export const ANTE_DEFAULT_MODEL_ID = "ante:default";
export const ANTE_AUTO_CREDENTIAL = "auto";

export type AnteModelSelection = {
  providerId: string;
  /** Label-qualified credential name (`anthropic/personal`) or `auto`. */
  credentialName: string;
  modelId: string;
};

export function encodeAnteModelId(selection: AnteModelSelection): string {
  return `ante:${selection.providerId}~${selection.credentialName}~${selection.modelId}`;
}

/** `ante:default` and anything malformed decode to null (use Ante's defaults). */
export function decodeAnteModelId(id: string): AnteModelSelection | null {
  const trimmed = id.trim();
  if (!trimmed.startsWith("ante:") || trimmed.includes("[")) return null;
  const body = trimmed.slice("ante:".length);
  const first = body.indexOf("~");
  if (first <= 0) return null;
  const second = body.indexOf("~", first + 1);
  if (second <= first + 1) return null;
  const providerId = body.slice(0, first);
  const credentialName = body.slice(first + 1, second);
  const modelId = body.slice(second + 1);
  if (!providerId || !credentialName || !modelId) return null;
  return { providerId, credentialName, modelId };
}

const credentialReferences = new Map<string, string>();
let credentialsListed = false;

/** True once `ante auth list` has been parsed in this process. */
export function anteCredentialsListed(): boolean {
  return credentialsListed;
}

/** Remember `name -> kind:name` from the latest `ante auth list` (anteCli). */
export function setAnteCredentialReferences(
  credentials: Array<{ name: string; reference: string }>,
): void {
  credentialReferences.clear();
  credentialsListed = true;
  for (const c of credentials) credentialReferences.set(c.name, c.reference);
}

/** Qualified reference for a credential name; OAuth when never listed. */
export function resolveAnteReference(name: string): string {
  if (/^secret:(anthropic|openai)(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/.test(name)) return name;
  return credentialReferences.get(name) ?? `oauth:${name}`;
}

/** What the session needs pinned, resolved from a model id and its settings. */
export type AnteTarget = {
  provider?: string;
  model?: string;
  /** Qualified reference such as `oauth:anthropic/personal`; absent for `auto`. */
  credential?: string;
  effort?: AnteEffort;
};

export const ANTE_EFFORTS = ["min", "low", "medium", "high", "xhigh", "max"] as const;
export type AnteEffort = (typeof ANTE_EFFORTS)[number];

function asEffort(value: string | undefined): AnteEffort | undefined {
  const v = value?.trim().toLowerCase();
  const alias = v === "extra-high" ? "xhigh" : v;
  return ANTE_EFFORTS.find((e) => e === alias);
}

/**
 * `resolveReference` turns a credential name into its `kind:name` reference
 * (from `ante auth list`); the default assumes OAuth, the only kind the
 * pinned-account flow uses today.
 */
export function anteTargetFor(
  modelId: string,
  settings?: Record<string, string>,
  resolveReference: (name: string) => string = resolveAnteReference,
): AnteTarget {
  const effort = asEffort(settings?.effort);
  const decoded = decodeAnteModelId(modelId);
  if (!decoded) return effort ? { effort } : {};
  return {
    provider: decoded.providerId,
    model: decoded.modelId,
    ...(decoded.credentialName !== ANTE_AUTO_CREDENTIAL
      ? { credential: resolveReference(decoded.credentialName) }
      : {}),
    ...(effort ? { effort } : {}),
  };
}

export function sameAnteTarget(a: AnteTarget, b: AnteTarget): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.credential === b.credential &&
    a.effort === b.effort
  );
}

// ---------------------------------------------------------------------------
// Permission modes

export type AntePermissionMode = "strict" | "auto" | "yolo";

/**
 * Supervised and auto-accept-edits both run Ante in `strict`; accepting edits
 * is then decided client-side (`antePolicy`), because Ante's `auto` would also
 * run shell commands unprompted. Plan turns stay strict and deny writes.
 */
export function antePermissionMode(
  runtimeMode: RuntimeMode,
  planning = false,
): AntePermissionMode {
  if (planning) return "strict";
  if (runtimeMode === "auto") return "auto";
  if (runtimeMode === "full-access") return "yolo";
  return "strict";
}

export type AntePolicy = "ask" | "allow" | "deny";

/** Client-side answer to an Ante approval pause for one tool call. */
export function antePolicy(
  runtimeMode: RuntimeMode,
  planning: boolean,
  toolName: string,
): AntePolicy {
  const kind = anteToolKind(toolName);
  const readOnly = kind === "read" || kind === "search";
  if (planning) return readOnly ? "allow" : "deny";
  if (runtimeMode === "auto-accept-edits" && kind === "edit") return "allow";
  return "ask";
}

// ---------------------------------------------------------------------------
// Ops

export type AnteStartInput = {
  cwd: string;
  mode: AntePermissionMode;
  target: AnteTarget;
  boxTitle?: string;
  appendSystemPrompt?: string;
  /** No human to answer: AskUser is excluded so the turn cannot block on it. */
  unattended?: boolean;
};

/**
 * Tools Ante ships switched off. TodoWrite is the one that makes its plan
 * visible, so every session turns it on (`include_tools`, honored by both
 * StartSession and ResumeSession; checked live on 0.3.4).
 */
export const ANTE_INCLUDE_TOOLS = ["TodoWrite"];

/** Tools withheld from unattended sessions (nobody can answer them). */
export const ANTE_UNATTENDED_EXCLUDE_TOOLS = ["AskUser"];

const excludeFor = (unattended?: boolean) =>
  unattended ? { exclude_tools: ANTE_UNATTENDED_EXCLUDE_TOOLS } : {};

/**
 * `StartSession`. Unset fields resolve to Ante's settings defaults, so an
 * `ante:default` selection simply omits provider/model/credential.
 *
 * AskUser stays enabled: the turn pauses with `TurnPause { reason: { Question } }`
 * and `QuestionResponse` (see `buildQuestionResponse`) answers it.
 *
 * `append_system_prompt` is the one place Ante takes standing rules. It is
 * honored at StartSession only: ResumeSession accepts the field but keeps the
 * prompt the session was started with (checked live on 0.3.4; Ante's own
 * config guide: "Resume keeps the saved system instructions ... start a new
 * session to change instructions"), and no op updates it mid-session. So the
 * caller re-sends it whenever it starts a session rather than resumes one, and
 * a changed brief can only ride the user turn.
 */
export function buildStartSession(input: AnteStartInput): { StartSession: StartSessionPayload } {
  const { target } = input;
  return {
    StartSession: {
      ...(target.provider ? { provider: target.provider } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.credential ? { credential: target.credential } : {}),
      ...(target.effort ? { effort: target.effort } : {}),
      cwd: input.cwd,
      permission_mode: input.mode,
      ...(input.boxTitle ? { title: input.boxTitle, short_prompt: true } : {}),
      include_tools: ANTE_INCLUDE_TOOLS,
      ...excludeFor(input.unattended),
      unattended: false,
      ...(input.appendSystemPrompt?.trim()
        ? { append_system_prompt: input.appendSystemPrompt }
        : {}),
    },
  };
}

export function buildResumeSession(
  sessionId: string,
  credential?: string,
  unattended?: boolean,
): { ResumeSession: AnteResumeSession } {
  return {
    ResumeSession: {
      session_id: sessionId,
      unattended: false,
      include_tools: ANTE_INCLUDE_TOOLS,
      ...excludeFor(unattended),
      ...(credential ? { credential } : {}),
    },
  };
}

/**
 * `UpdateSession` takes `model` as a ModelSpec object (`{ id, effort }`), not
 * a string, and `id` is required: an effort alone cannot be sent, so `model`
 * is omitted when the model id is unknown. Refused by Ante mid-turn, so only
 * send between turns.
 */
export function buildUpdateSession(input: {
  target?: AnteTarget;
  mode?: AntePermissionMode;
}): AnteOp {
  const { target, mode } = input;
  const model: ProtocolModelSpec | undefined = target?.model
    ? { id: target.model, ...(target.effort ? { effort: target.effort } : {}) }
    : undefined;
  return {
    UpdateSession: {
      ...(target?.provider ? { provider: target.provider } : {}),
      ...(target?.credential ? { credential: target.credential } : {}),
      ...(model ? { model } : {}),
      ...(mode ? { permission_mode: mode } : {}),
    },
  };
}

export const anteUserInput = (text: string): AnteOp => ({ UserInput: text });
export const ANTE_INTERRUPT: AnteOp = "Interrupt";
export const ANTE_SHUTDOWN: AnteOp = "Shutdown";

export function buildApprovalResponse(
  turnId: string,
  responses: Array<{ toolUseId: string; decision: ApprovalDecision }>,
): AnteOp {
  const decision = (d: ApprovalDecision): AnteApprovalDecision => (d === "allow" ? "Accept" : "Deny");
  return {
    ApprovalResponse: {
      turn_id: turnId,
      responses: responses.map((r) => ({
        tool_use_id: r.toolUseId,
        decision: decision(r.decision),
      })),
    },
  };
}

/**
 * `QuestionResponse` answers a `TurnPause { reason: { Question } }`. The reply
 * is `Answered` (one `{ selected: [labels] }` per question, in order; a typed
 * answer is just another label) or `Dismissed`. Live 0.3.4: Ante folds them
 * into the AskUser result text the model reads.
 */
export function buildQuestionResponse(
  turnId: string,
  toolUseId: string,
  questions: UserQuestion[],
  reply: UserQuestionReply | "dismissed",
): AnteOp {
  const answer: QuestionReply =
    reply === "dismissed" || reply.kind === "skipped"
      ? "Dismissed"
      : {
          Answered: questions.map((question) => ({
            selected: selectedAnswerLabels(question, reply),
          })),
        };
  return {
    QuestionResponse: {
      turn_id: turnId,
      tool_use_id: toolUseId,
      reply: answer,
    },
  };
}

// ---------------------------------------------------------------------------
// Session announcement

export type AnteSessionInfo = {
  sessionId: string;
  cwd?: string;
  permissionMode?: string;
  providerId?: string;
  providerName?: string;
  /** Echoed credential reference, e.g. `oauth:anthropic/personal`. */
  credential?: string;
  modelId?: string;
  modelName?: string;
  effort?: string;
};

export function anteSessionInfo(value: unknown): AnteSessionInfo | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const sessionId = str(rec.session_id);
  if (!sessionId) return null;
  const provider = asRecord(rec.provider);
  const model = asRecord(rec.model);
  return {
    sessionId,
    cwd: str(rec.cwd),
    permissionMode: str(rec.permission_mode),
    providerId: str(provider?.id),
    providerName: str(provider?.display_name),
    credential: str(provider?.credential),
    modelId: str(model?.id),
    modelName: str(model?.display_name),
    effort: str(model?.effort),
  };
}

export const ANTE_ACCOUNT_UNCONFIRMED =
  "Ante did not confirm the selected account. Update Ante or choose another account.";

/**
 * Compare an announced session (`SessionStart` or `SessionUpdated`) with what
 * was requested. Mirrors session-bridge.mjs: a requested credential must be
 * echoed back exactly; the provider and model must match when pinned.
 */
export function verifyAnteSession(
  info: AnteSessionInfo,
  target: AnteTarget,
): string | null {
  if (
    (target.provider && info.providerId !== target.provider) ||
    (target.model && info.modelId !== target.model)
  ) {
    return "Ante did not confirm the selected provider and model.";
  }
  if (target.credential && info.credential !== target.credential) {
    return ANTE_ACCOUNT_UNCONFIRMED;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Events -> HarnessEvent

export type AnteTurnEnd =
  | { status: "completed" }
  | { status: "interrupted" }
  | { status: "error"; message: string; kind?: string };

export type AnteMapped = {
  events: HarnessEvent[];
  sessionStart?: AnteSessionInfo;
  sessionUpdated?: AnteSessionInfo;
  turnEnd?: AnteTurnEnd;
  /** A top-level `Error` event (a refused op, a failed start). */
  error?: string;
  /** Approvals that policy settled; send this op once to answer them. */
  autoResponse?: AnteOp;
};

type PendingBatch = {
  turnId: string;
  tools: Array<{ id: string; name: string }>;
  decisions: Map<string, ApprovalDecision>;
  /** Every request shown for this pause, answered or not. */
  asked: number[];
};

type ToolMeta = { name: string; kind: string; title: string };

const MAX_DETAIL = 8_000;

export type AnteMapperOptions = {
  /** Policy for a tool Ante paused on; defaults to asking the user. */
  policy?: (toolName: string) => AntePolicy;
  /** Working directory, for relative-path display in titles. */
  cwd?: string;
};

/**
 * Stateful event translator for one Ante session. Approval pauses carry a
 * batch of tool calls; each gets its own numeric `requestId` for the desktop's
 * approval UI and the batch is answered with one `ApprovalResponse` once every
 * call is decided (`decide`).
 */
export class AnteEventMapper {
  private tools = new Map<string, ToolMeta>();
  private batches: PendingBatch[] = [];
  private requests = new Map<number, { batch: PendingBatch; toolUseId: string }>();
  private nextRequestId = 1;
  private textOpen = false;
  private thinkingOpen = false;
  private sawTextDelta = false;
  /** Reasoning streamed as ThinkingDelta: the item still open, then finished ones. */
  private thinkingText = "";
  private streamedThinking: string[] = [];
  /** AskUser pauses waiting for the user, by the UI's request id. */
  private questions = new Map<
    number,
    { turnId: string; toolUseId: string; questions: UserQuestion[] }
  >();
  /** TodoWrite calls: shown as the task list, not as tool rows. */
  private hiddenTools = new Set<string>();
  /** The newest step of each running sub-agent, so the next one can close it. */
  private agentSteps = new Map<
    string,
    { stepId: string; kind: AgentStepKind; text: string; toolKind?: string }
  >();
  private agentNarration = new Map<string, string>();
  private tokens = { input: 0, output: 0, cacheRead: 0 };
  private extensionsShown = "";
  policy: (toolName: string) => AntePolicy;
  cwd?: string;

  constructor(options: AnteMapperOptions = {}) {
    this.policy = options.policy ?? (() => "ask");
    this.cwd = options.cwd;
  }

  /** Parse one stdout line; null when it is not an event frame. */
  parse(line: string): Record<string, unknown> | null {
    // Unit events arrive as bare strings; none of them needs mapping.
    return asRecord(parseEnvelope(line)?.event) ?? null;
  }

  map(event: Record<string, unknown>): AnteMapped {
    const out: AnteMapped = { events: [] };
    const [name, payload] = Object.entries(event)[0] ?? [];
    switch (name) {
      case "SessionStart": {
        const info = anteSessionInfo(payload);
        if (info) out.sessionStart = info;
        return out;
      }
      case "SessionUpdated": {
        const info = anteSessionInfo(payload);
        if (info) out.sessionUpdated = info;
        return out;
      }
      case "Error":
        out.error = typeof payload === "string" ? payload : "Ante reported an error.";
        return out;
      case "TurnStart": {
        this.resetTurn();
        this.tokens = { input: 0, output: 0, cacheRead: 0 };
        const turnId = str(asRecord(payload)?.turn_id);
        if (turnId) out.events.push({ type: "turn.started", providerTurnId: turnId });
        return out;
      }
      case "MessageDelta": {
        if (typeof payload !== "string" || !payload) return out;
        this.closeThinking(out.events);
        this.sawTextDelta = true;
        this.textOpen = true;
        out.events.push({ type: "message.delta", text: payload });
        return out;
      }
      case "AgentMessage": {
        this.closeThinking(out.events);
        // Ante follows its deltas with the whole message; keep only one copy.
        if (!this.sawTextDelta && typeof payload === "string" && payload) {
          out.events.push({ type: "message.delta", text: payload });
        } else if (!this.textOpen) {
          return out;
        }
        out.events.push({ type: "message.completed" });
        this.textOpen = false;
        this.sawTextDelta = false;
        return out;
      }
      case "ThinkingDelta": {
        if (typeof payload !== "string" || !payload) return out;
        this.thinkingOpen = true;
        this.thinkingText += payload;
        out.events.push({ type: "reasoning.delta", text: payload });
        return out;
      }
      case "Thinking": {
        // Ante sends `Thinking` as the finished record of a reasoning item, and
        // it can land well after the item streamed as ThinkingDelta (behind the
        // answer's own deltas and AgentMessage). It is a duplicate of what was
        // streamed, so match it to that item instead of emitting it again.
        const text = typeof payload === "string" ? payload.trim() : "";
        const streamed = this.streamedThinking.findIndex((item) =>
          sameThinking(item, text),
        );
        if (streamed >= 0) {
          this.streamedThinking.splice(streamed, 1);
          return out;
        }
        if (this.thinkingOpen) {
          out.events.push({ type: "reasoning.completed" });
          this.thinkingOpen = false;
          this.thinkingText = "";
          return out;
        }
        if (text) {
          out.events.push({ type: "reasoning.delta", text: payload as string });
          out.events.push({ type: "reasoning.completed" });
        }
        return out;
      }
      case "ToolStart": {
        this.closeText(out.events);
        this.closeThinking(out.events);
        const use = asRecord(payload);
        const toolName = str(use?.name);
        const todoId = str(use?.id);
        if (toolName && todoId && isTaskListToolName(toolName)) {
          // Ante's TodoWrite always sends the whole list.
          const items = taskListFromToolInput(toolName, use?.args);
          this.hiddenTools.add(todoId);
          if (items) out.events.push({ type: "tasks.updated", authoritative: true, items });
          return out;
        }
        const started = this.toolStarted(payload);
        if (started) out.events.push(started);
        return out;
      }
      case "ToolUpdate": {
        const rec = asRecord(payload);
        const callId = str(rec?.tool_use_id);
        const message = str(rec?.message);
        if (!callId || !message || this.hiddenTools.has(callId)) return out;
        if (this.tools.get(callId)?.kind === "agent") {
          // A sub-agent's progress rides on its parent Agent call.
          this.agentProgress(callId, num(rec?.seq), message, out.events);
          return out;
        }
        out.events.push({
          type: "tool.updated",
          callId,
          status: "in_progress",
          detail: cap(message),
        });
        return out;
      }
      case "ToolEnd": {
        const end = asRecord(payload);
        const callId = str(end?.tool_use_id);
        if (callId && this.hiddenTools.delete(callId)) return out;
        const meta = callId ? this.tools.get(callId) : undefined;
        const ended = this.toolEnded(payload);
        if (ended) out.events.push(ended);
        if (callId && meta?.kind === "agent") {
          this.agentFinished(callId, end, out.events);
        }
        return out;
      }
      case "TurnPause": {
        this.closeText(out.events);
        this.closeThinking(out.events);
        this.paused(payload, out);
        return out;
      }
      case "TurnEnd": {
        this.closeText(out.events);
        this.closeThinking(out.events);
        for (const request of [...this.requests.keys()]) {
          out.events.push({ type: "approval.resolved", requestId: request, decision: "cancelled" });
        }
        this.requests.clear();
        this.batches = [];
        for (const request of [...this.questions.keys()]) {
          out.events.push({ type: "question.resolved", requestId: request, decision: "cancelled" });
        }
        this.questions.clear();
        this.agentSteps.clear();
        this.agentNarration.clear();
        out.turnEnd = turnEndOf(asRecord(payload)?.status);
        if (out.turnEnd.status === "error" && isUsageLimit(out.turnEnd)) {
          // Report the limit before the turn settles so queued follow-ups hold.
          out.events.push({ type: "usage.limited" });
        }
        return out;
      }
      case "ExtensionRefreshed": {
        const text = mcpSummary(asRecord(payload)?.mcp_servers);
        if (text && text !== this.extensionsShown) {
          this.extensionsShown = text;
          out.events.push({ type: "status", key: "ante.mcp", text });
        }
        return out;
      }
      case "UsageUpdate": {
        const usage = asRecord(asRecord(payload)?.usage);
        if (usage) this.addUsage(usage, out.events);
        const context = asRecord(asRecord(payload)?.context);
        const used = num(context?.used_tokens);
        const window = num(context?.limit_tokens);
        if (used != null || window != null) {
          out.events.push({
            type: "context",
            ...(used != null ? { used } : {}),
            ...(window != null ? { window } : {}),
          });
        }
        return out;
      }
      default:
        return out;
    }
  }

  /**
   * Record the user's answer for one approval request. Returns the single
   * `ApprovalResponse` op once the whole batch is decided.
   */
  decide(
    requestId: number,
    decision: ApprovalDecision,
  ): { events: HarnessEvent[]; op?: AnteOp } {
    const entry = this.requests.get(requestId);
    if (!entry) return { events: [] };
    this.requests.delete(requestId);
    const { batch, toolUseId } = entry;
    batch.decisions.set(toolUseId, decision);
    const events: HarnessEvent[] = [{ type: "approval.resolved", requestId, decision }];
    if (batch.decisions.size < batch.tools.length) return { events };
    this.batches = this.batches.filter((b) => b !== batch);
    return { events, op: this.responseFor(batch) };
  }

  /** Record the user's reply to an AskUser pause and build the op that returns it. */
  answer(
    requestId: number,
    reply: UserQuestionReply,
  ): { events: HarnessEvent[]; op?: AnteOp } {
    const entry = this.questions.get(requestId);
    if (!entry) return { events: [] };
    this.questions.delete(requestId);
    return {
      events: [
        {
          type: "question.resolved",
          requestId,
          decision: reply.kind === "answered" ? "answered" : "skipped",
        },
      ],
      op: buildQuestionResponse(entry.turnId, entry.toolUseId, entry.questions, reply),
    };
  }

  /** True while the turn is paused on the user: an open approval or question. */
  awaitingUser(): boolean {
    return this.questions.size > 0 || this.requests.size > 0;
  }

  /** Deny every open approval and dismiss every open question (cancel, stop). */
  denyAll(): { events: HarnessEvent[]; ops: AnteOp[] } {
    const events: HarnessEvent[] = [];
    const ops: AnteOp[] = [];
    for (const [requestId, entry] of [...this.questions]) {
      this.questions.delete(requestId);
      events.push({ type: "question.resolved", requestId, decision: "cancelled" });
      ops.push(
        buildQuestionResponse(entry.turnId, entry.toolUseId, entry.questions, "dismissed"),
      );
    }
    for (const requestId of [...this.requests.keys()]) {
      const result = this.decide(requestId, "deny");
      events.push(...result.events);
      if (result.op) ops.push(result.op);
    }
    return { events, ops };
  }

  /**
   * A new pause names a call that is still being decided. Its arguments may have changed, and the
   * answer would name only its id, so everything asked and staged with it is dropped, unanswered.
   */
  private supersede(ids: Set<string>, events: HarnessEvent[]): void {
    const old = this.batches.filter((batch) => batch.tools.some((tool) => ids.has(tool.id)));
    if (!old.length) return;
    this.batches = this.batches.filter((batch) => !old.includes(batch));
    for (const requestId of old.flatMap((batch) => batch.asked)) {
      this.requests.delete(requestId);
      // Also one that was answered: its answer was never sent.
      events.push({ type: "approval.resolved", requestId, decision: "cancelled" });
    }
  }

  private responseFor(batch: PendingBatch): AnteOp {
    return buildApprovalResponse(
      batch.turnId,
      batch.tools.map((tool) => ({
        toolUseId: tool.id,
        decision: batch.decisions.get(tool.id) ?? "deny",
      })),
    );
  }

  /** Fold one request's usage into the turn's running totals. */
  private addUsage(usage: Record<string, unknown>, events: HarnessEvent[]): void {
    this.tokens.input += num(usage.input_tokens) ?? 0;
    this.tokens.output += num(usage.output_tokens) ?? 0;
    this.tokens.cacheRead += num(usage.cache_read_tokens) ?? 0;
    const { input, output, cacheRead } = this.tokens;
    if (input + output === 0) return;
    events.push({
      type: "turn.metrics",
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      ...(input > 0
        ? { cacheHitPercent: Math.min(100, Math.round((cacheRead / input) * 100)) }
        : {}),
    });
  }

  /** `ToolUpdate` on an Agent call: `Read(path="...")` is a step, prose is narration. */
  private agentProgress(
    callId: string,
    seq: number | undefined,
    message: string,
    events: HarnessEvent[],
  ): void {
    this.closeAgentStep(callId, events);
    const stepId = `${callId}:${seq ?? this.agentNarration.size}`;
    const call = TOOL_PROGRESS.exec(message.trim());
    if (call) {
      const toolKind = anteToolKind(call[1]);
      const text = progressLabel(call[1], call[2]);
      this.agentSteps.set(callId, { stepId, kind: "tool", text, toolKind });
      events.push({
        type: "agent.step",
        callId,
        stepId,
        kind: "tool",
        text,
        toolKind,
        status: "in_progress",
      });
      return;
    }
    this.agentNarration.set(callId, message.trim());
    events.push({ type: "agent.step", callId, stepId, kind: "message", text: cap(message) });
  }

  private closeAgentStep(callId: string, events: HarnessEvent[]): void {
    const open = this.agentSteps.get(callId);
    if (!open) return;
    this.agentSteps.delete(callId);
    events.push({
      type: "agent.step",
      callId,
      stepId: open.stepId,
      kind: open.kind,
      text: open.text,
      ...(open.toolKind ? { toolKind: open.toolKind } : {}),
      status: "completed",
    });
  }

  /** The Agent call returned: close its last step and keep its report as the final step. */
  private agentFinished(
    callId: string,
    end: Record<string, unknown> | null,
    events: HarnessEvent[],
  ): void {
    this.closeAgentStep(callId, events);
    const report = str(asRecord(end?.result_json)?.report)?.trim();
    const narrated = this.agentNarration.get(callId);
    this.agentNarration.delete(callId);
    if (report && report !== narrated) {
      events.push({
        type: "agent.step",
        callId,
        stepId: `${callId}:report`,
        kind: "message",
        text: cap(report),
      });
    }
  }

  private resetTurn(): void {
    this.thinkingText = "";
    this.streamedThinking = [];
    this.textOpen = false;
    this.thinkingOpen = false;
    this.sawTextDelta = false;
  }

  private closeText(events: HarnessEvent[]): void {
    if (!this.textOpen) return;
    events.push({ type: "message.completed" });
    this.textOpen = false;
    this.sawTextDelta = false;
  }

  private closeThinking(events: HarnessEvent[]): void {
    if (!this.thinkingOpen) return;
    const finished = this.thinkingText.trim();
    if (finished) this.streamedThinking.push(finished);
    this.thinkingText = "";
    events.push({ type: "reasoning.completed" });
    this.thinkingOpen = false;
  }

  private describe(use: Record<string, unknown>): {
    meta: ToolMeta;
    preview: ReturnType<typeof extractToolPreview>;
    paths?: string[];
  } {
    const name = str(use.name) ?? "tool";
    const args = asRecord(use.args) ?? {};
    const kind = anteToolKind(name);
    const preview = extractToolPreview(
      { title: name, kind, rawInput: args },
      {},
    );
    const path = str(args.file_path) ?? str(args.path) ?? preview?.path;
    const title =
      composeToolTitle({
        kind,
        title: name,
        path,
        query: str(args.pattern) ?? str(args.query) ?? preview?.query,
        command: extractShellCommand(args),
        previewKind: preview?.kind,
        cwd: this.cwd,
      }) || name;
    return {
      meta: { name, kind, title },
      preview,
      paths: kind === "edit" && path ? [path] : undefined,
    };
  }

  private toolStarted(payload: unknown): HarnessEvent | null {
    const use = asRecord(payload);
    const callId = str(use?.id);
    if (!use || !callId) return null;
    const { meta, preview, paths } = this.describe(use);
    this.tools.set(callId, meta);
    return {
      type: "tool.started",
      callId,
      title: meta.title,
      kind: meta.kind,
      status: "in_progress",
      ...(preview ? { preview } : {}),
      ...(paths ? { paths } : {}),
    };
  }

  private toolEnded(payload: unknown): HarnessEvent | null {
    const end = asRecord(payload);
    const callId = str(end?.tool_use_id);
    if (!end || !callId) return null;
    const meta = this.tools.get(callId);
    this.tools.delete(callId);
    const status = str(end.status);
    const mapped =
      status === "Completed"
        ? "completed"
        : status === "Cancelled"
          ? "cancelled"
          : "failed";
    // An Agent's report becomes its own step, not the parent row's detail.
    const detail =
      meta?.kind === "agent" && str(asRecord(end.result_json)?.report)
        ? undefined
        : resultDetail(end.result_json);
    return {
      type: "tool.updated",
      callId,
      status: mapped,
      ...(meta ? { title: meta.title, kind: meta.kind } : {}),
      ...(status === "Denied"
        ? { detail: detail ? `Denied: ${detail}` : "Denied" }
        : detail
          ? { detail }
          : {}),
    };
  }

  private asked(
    turnId: string,
    pause: Record<string, unknown>,
    out: AnteMapped,
  ): void {
    const toolUseId = str(pause.tool_use_id);
    if (!toolUseId) return;
    // The pause spells `multi_select`; the shared question model reads `multiSelect`.
    const raw = Array.isArray(pause.questions) ? pause.questions : [];
    const questions = questionsFromUnknown({
      questions: raw.map((item) => {
        const rec = asRecord(item);
        return rec ? { ...rec, multiSelect: rec.multi_select === true } : item;
      }),
    });
    if (questions.length === 0) {
      // Nothing the UI can show: dismiss it so the turn does not hang.
      out.autoResponse = buildQuestionResponse(turnId, toolUseId, [], "dismissed");
      return;
    }
    const requestId = this.nextRequestId++;
    this.questions.set(requestId, { turnId, toolUseId, questions });
    out.events.push({
      type: "question.asked",
      requestId,
      title: questionPromptTitle(questions),
      questions,
      callId: toolUseId,
    });
  }

  private paused(payload: unknown, out: AnteMapped): void {
    const pause = asRecord(payload);
    const question = asRecord(asRecord(pause?.reason)?.Question);
    const questionTurn = str(pause?.turn_id);
    if (question && questionTurn) {
      this.asked(questionTurn, question, out);
      return;
    }
    const approval = asRecord(asRecord(pause?.reason)?.Approval);
    const turnId = str(pause?.turn_id);
    if (!approval || !turnId || !Array.isArray(approval.tools)) return;
    const tools = approval.tools
      .map((tool) => asRecord(tool))
      .filter((tool): tool is Record<string, unknown> => !!tool && !!str(tool.id));
    if (tools.length === 0) return;
    const batch: PendingBatch = {
      turnId,
      tools: tools.map((tool) => ({ id: str(tool.id)!, name: str(tool.name) ?? "tool" })),
      decisions: new Map(),
      asked: [],
    };
    const ids = new Set(batch.tools.map((tool) => tool.id));
    this.supersede(ids, out.events);
    if (ids.size < batch.tools.length) {
      // Two calls under one id cannot be answered apart, so neither may run.
      batch.tools = [...ids].map((id) => ({ id, name: "tool" }));
      out.autoResponse = this.responseFor(batch);
      return;
    }
    const asked: Array<{ requestId: number; tool: Record<string, unknown> }> = [];
    for (const tool of tools) {
      const id = str(tool.id)!;
      const verdict = this.policy(str(tool.name) ?? "tool");
      if (verdict === "ask") {
        const requestId = this.nextRequestId++;
        this.requests.set(requestId, { batch, toolUseId: id });
        batch.asked.push(requestId);
        asked.push({ requestId, tool });
      } else {
        batch.decisions.set(id, verdict === "allow" ? "allow" : "deny");
      }
    }
    if (asked.length === 0) {
      out.autoResponse = this.responseFor(batch);
      return;
    }
    this.batches.push(batch);
    for (const { requestId, tool } of asked) {
      const { meta, preview } = this.describe(tool);
      this.tools.set(str(tool.id)!, meta);
      out.events.push({
        type: "approval.requested",
        requestId,
        title: meta.title,
        kind: meta.kind,
        callId: str(tool.id),
        ...(preview ? { preview } : {}),
        // No arguments in the event is not the same as a call without any.
        ...(str(tool.name) && asRecord(tool.args) && !holdsRoundedNumber(tool.args)
          ? { request: { tool: str(tool.name)!, args: asRecord(tool.args)! } }
          : {}),
      });
    }
  }
}

/** Tool kinds the desktop transcript understands (read/edit/execute/…). */
export function anteToolKind(name: string): string {
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (["read", "viewimage", "ls", "listdir"].includes(key)) return "read";
  if (["write", "edit", "multiedit", "notebookedit", "applypatch"].includes(key)) return "edit";
  if (["bash", "shell", "execute"].includes(key)) return "execute";
  if (["grep", "glob", "websearch", "search"].includes(key)) return "search";
  if (["webfetch", "fetch"].includes(key)) return "fetch";
  if (["agent", "task", "subagent"].includes(key)) return "agent";
  return "other";
}

/** `Read(file_path="...", limit=2000)`: Ante's one-line progress for a sub-agent's tool call. */
const TOOL_PROGRESS = /^([A-Za-z_][\w.:-]*)\((.*)\)$/s;

function progressLabel(name: string, args: string): string {
  for (const key of ["file_path", "command", "pattern", "query", "url", "path", "description"]) {
    const match = new RegExp(`(?:^|[\\s,(])${key}="((?:[^"\\\\]|\\\\.)*)"`).exec(args);
    const value = match?.[1]?.replace(/\\(.)/g, "$1").trim();
    if (value) return `${name} ${value.length > 120 ? `${value.slice(0, 117)}...` : value}`;
  }
  return name;
}

/** `ExtensionRefreshed.mcp_servers` as one status line; empty while servers are still warming up. */
function mcpSummary(servers: unknown): string {
  if (!Array.isArray(servers)) return "";
  const rows = servers.flatMap((server) => {
    const rec = asRecord(server);
    const name = str(rec?.name);
    if (!name) return [];
    const tools = Array.isArray(rec?.tools) ? rec.tools.length : 0;
    return [`${name} (${tools} ${tools === 1 ? "tool" : "tools"})`];
  });
  return rows.length ? `MCP servers: ${rows.join(", ")}` : "";
}

/** A turn that ended on the provider's rate or usage limit. */
function isUsageLimit(end: { message: string; kind?: string }): boolean {
  return /rate.?limit|usage.?limit|quota|too many requests/i.test(
    `${end.kind ?? ""} ${end.message}`,
  );
}

/** Whether a `Thinking` record is the reasoning item that streamed as deltas. */
function sameThinking(streamed: string, record: string): boolean {
  return !!record && (streamed === record || streamed.includes(record) || record.includes(streamed));
}

function turnEndOf(status: unknown): AnteTurnEnd {
  if (status === "Completed" || status == null) return { status: "completed" };
  const rec = asRecord(status);
  if (rec && "Interrupted" in rec) return { status: "interrupted" };
  const error = asRecord(rec?.Error);
  if (error) {
    const headline = str(error.headline) ?? "Ante turn failed";
    const details = Array.isArray(error.details)
      ? error.details.filter((d): d is string => typeof d === "string" && d.trim() !== "")
      : [];
    const kind = str(error.kind);
    const message = [headline, ...details].join("\n");
    return {
      status: "error",
      message:
        kind === "oauth"
          ? `${message}\n\nThe provider sign-in is missing, expired or revoked. Sign in again from Settings > Ante.`
          : message,
      ...(kind ? { kind } : {}),
    };
  }
  return { status: "completed" };
}

function resultDetail(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return cap(value) || undefined;
  const rec = asRecord(value);
  if (rec) {
    for (const key of ["output", "stdout", "content", "text", "message", "error"]) {
      const field = rec[key];
      if (typeof field === "string" && field.trim()) return cap(field);
    }
  }
  try {
    return cap(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Catalog

export type AnteCredential = {
  reference: string;
  kind: string;
  /** Label-qualified name without the kind prefix, e.g. `anthropic/personal`. */
  name: string;
  /** The provider family before the `/`, e.g. `anthropic`. */
  provider: string;
  label?: string;
  state: string;
  usedBy: string[];
};

export type AnteCatalogModel = {
  id: string;
  displayName?: string;
  effort?: string;
  supportedEfforts?: string[];
  contextLimit?: number;
  supportVision?: boolean;
};

export type AnteCatalogProvider = {
  id: string;
  displayName: string;
  /** Raw pool entries the provider tries in order (`oauth:…`, `env:…`). */
  credentialPool: string[];
  models: AnteCatalogModel[];
};

/** `ante auth list --json` -> credentials; unknown shapes yield []. */
export function parseAnteCredentials(stdout: string): AnteCredential[] {
  const json = parseJson(stdout);
  const list = asRecord(json)?.credentials;
  if (!Array.isArray(list)) return [];
  const out: AnteCredential[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const reference = str(rec?.reference);
    if (!rec || !reference) continue;
    const colon = reference.indexOf(":");
    const kind = str(rec.kind) ?? (colon > 0 ? reference.slice(0, colon) : "oauth");
    const name = str(rec.name) ?? (colon > 0 ? reference.slice(colon + 1) : reference);
    const slash = name.indexOf("/");
    out.push({
      reference,
      kind,
      name,
      provider: slash > 0 ? name.slice(0, slash) : name,
      ...(slash > 0 ? { label: name.slice(slash + 1) } : {}),
      state: str(rec.state) ?? "unknown",
      usedBy: Array.isArray(rec.used_by)
        ? rec.used_by.filter((v): v is string => typeof v === "string")
        : [],
    });
  }
  return out;
}

/** `ante catalog` -> providers that list preferred models. */
export function parseAnteCatalog(stdout: string): AnteCatalogProvider[] {
  const json = parseJson(stdout);
  const list = asRecord(json)?.providers;
  if (!Array.isArray(list)) return [];
  const out: AnteCatalogProvider[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const id = str(rec?.id);
    if (!rec || !id) continue;
    const pool = rec.credential;
    const models: AnteCatalogModel[] = [];
    if (Array.isArray(rec.preferred_models)) {
      for (const m of rec.preferred_models) {
        const model = asRecord(m);
        const modelId = str(model?.id);
        if (!model || !modelId) continue;
        const efforts = Array.isArray(model.supported_efforts)
          ? model.supported_efforts.filter((e): e is string => typeof e === "string")
          : undefined;
        models.push({
          id: modelId,
          displayName: str(model.display_name),
          effort: str(model.effort),
          ...(efforts && efforts.length ? { supportedEfforts: efforts } : {}),
          contextLimit: num(model.context_limit),
          supportVision:
            typeof model.support_vision === "boolean" ? model.support_vision : undefined,
        });
      }
    }
    out.push({
      id,
      displayName: str(rec.display_name) ?? id,
      credentialPool: Array.isArray(pool)
        ? pool.filter((v): v is string => typeof v === "string")
        : typeof pool === "string"
          ? [pool]
          : [],
      models,
    });
  }
  return out;
}

const EFFORT_LABELS: Record<string, string> = {
  min: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const ANTE_PROVIDER_ORDER = ["anthropic-subscription", "openai-subscription"];

/** True when `ante auth list` reports a credential Ante can use right now. */
export function isUsableCredentialState(state: string): boolean {
  return state === "valid" || state === "saved";
}

/**
 * Picker-friendly provider name from the catalog: "Anthropic Subscription"
 * becomes "Anthropic", "OpenAI Response API" becomes "OpenAI API". When two
 * providers would then read the same, the subscription one keeps its suffix.
 */
export function anteProviderDisplayName(
  provider: { id: string; displayName: string },
  all: Array<{ id: string; displayName: string }> = [],
): string {
  const short = (name: string) =>
    name
      .replace(/\s+Subscription$/i, "")
      .replace(/\s+Response API$/i, " API")
      .trim() || name;
  const mine = short(provider.displayName);
  const clash = all.some(
    (other) => other.id !== provider.id && short(other.displayName) === mine,
  );
  if (!clash) return mine;
  return /subscription$/i.test(provider.displayName)
    ? `${mine} (subscription)`
    : provider.displayName;
}

/** Heading for one account: `Anthropic · personal`, or just `OpenAI`. */
export function anteAccountHeading(
  providerDisplay: string,
  credentialName: string,
): string {
  const slash = credentialName.indexOf("/");
  const label = slash > 0 ? credentialName.slice(slash + 1) : "";
  return label ? `${providerDisplay} · ${label}` : providerDisplay;
}

/**
 * Picker entries: `ante:default` first, then, for every catalog provider and
 * each VALID credential that provider's pool uses (`used_by`), that provider's
 * preferred models. Entries are grouped per account (`Anthropic · personal`).
 * Nothing is listed for expired credentials, credentials no provider uses, or
 * providers with no credential: those are offered as sign-in actions instead.
 * `env:` and `secret:` pool entries are not knowable from here, so a provider
 * only appears through a credential `ante auth list` itself reports.
 */
export function buildAnteModels(
  providers: AnteCatalogProvider[],
  credentials: AnteCredential[],
): AgentModel[] {
  const models: AgentModel[] = [
    {
      id: ANTE_DEFAULT_MODEL_ID,
      harness: "ante",
      name: "Ante default",
      nativeId: "",
      description: anteDefaultDescription(),
    },
  ];
  const seen = new Set<string>([ANTE_DEFAULT_MODEL_ID]);
  const usableFor = (provider: AnteCatalogProvider) =>
    credentials.filter(
      (c) => c.usedBy.includes(provider.id) && isUsableCredentialState(c.state),
    );
  // Only connected providers can clash in a heading ("Anthropic" the API
  // provider is irrelevant while only the subscription has a credential).
  const connected = providers.filter(
    (p) => p.models.length > 0 && usableFor(p).length > 0,
  );
  // The big subscriptions first, the rest (gateways) in catalog order.
  const rank = (id: string) =>
    ANTE_PROVIDER_ORDER.includes(id) ? ANTE_PROVIDER_ORDER.indexOf(id) : 99;
  const ordered = [...providers].sort((a, b) => rank(a.id) - rank(b.id));
  for (const provider of ordered) {
    if (provider.models.length === 0) continue;
    const display = anteProviderDisplayName(provider, connected);
    const usable = usableFor(provider);
    for (const credential of usable) {
      const heading = anteAccountHeading(display, credential.name);
      for (const model of provider.models) {
        const id = encodeAnteModelId({
          providerId: provider.id,
          credentialName: credential.name,
          modelId: model.id,
        });
        if (seen.has(id)) continue;
        seen.add(id);
        const efforts = model.supportedEfforts;
        models.push({
          id,
          harness: "ante",
          name: model.displayName ?? model.id,
          nativeId: model.id,
          provider: {
            id: `${provider.id}~${credential.name}`,
            name: heading,
          },
          ...(model.contextLimit ? { contextWindow: model.contextLimit } : {}),
          ...(efforts && efforts.length > 0
            ? {
                settings: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    kind: "select" as const,
                    value:
                      model.effort && efforts.includes(model.effort)
                        ? model.effort
                        : efforts[Math.floor(efforts.length / 2)],
                    options: efforts.map((value) => ({
                      value,
                      label: EFFORT_LABELS[value] ?? value,
                    })),
                  },
                ],
              }
            : {}),
        });
      }
    }
  }
  return models;
}

// ---------------------------------------------------------------------------
// Small utilities

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cap(value: string): string {
  const text = value.trim();
  return text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL)}\n…`;
}
