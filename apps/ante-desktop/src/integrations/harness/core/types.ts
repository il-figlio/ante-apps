import type {
  ApprovalToolRequest,
  AgentStepKind,
  Attachment,
  InterjectionMeta,
  RuntimeMode,
  TaskListItem,
  ToolPreview,
  TurnIntent,
  TurnMetrics,
} from "../../../features/sessions/model/session";
import type { UserQuestion } from "../../../features/sessions/model/userQuestion";
import type { TurnSlotWait } from "./turnScheduler";

export type HarnessEvent =
  | { type: "session.started" }
  | { type: "session.ended"; code?: number | null }
  | { type: "response.failed"; message: string; approvalId?: number }
  | {
      type: "session.error";
      message: string;
      /** The provider could not resume its saved session (resumeState.ts). */
      resumeMissing?: { savedContext: boolean };
    }
  /**
   * The harness process died mid-turn. `reconnected`: the app already
   * restarted it and re-attached the session; the turn itself is lost and the
   * user is offered Retry (never auto-resent).
   */
  | { type: "turn.interrupted"; message: string; reconnected: boolean }
  | { type: "session.providerBound"; providerSessionId: string }
  | { type: "turn.started"; providerTurnId: string }
  | { type: "turn.ready" }
  /**
   * The turn is waiting for a running-turn slot (turnScheduler.ts) and has
   * not been sent to the provider; without `wait`, it got one (or stopped
   * waiting). Emitted by the registry, never by a provider.
   */
  | { type: "turn.slot"; wait?: TurnSlotWait }
  | {
      type: "session.configChanged";
      model?: string;
      modelSettings?: Record<string, string>;
    }
  | { type: "status"; text: string; key?: string }
  /** The provider refused the turn until its usage window resets (epoch ms). */
  | { type: "usage.limited"; resetsAt?: number }
  /**
   * The agent has yielded but the turn is not over: work it started is still
   * running and will wake it again. Empty once it is back at work.
   */
  | { type: "background.updated"; tasks: string[] }
  | ({ type: "interjection"; text: string } & InterjectionMeta)
  | { type: "message.delta"; text: string }
  | { type: "message.completed" }
  | {
      type: "image.generated";
      itemId: string;
      data: string;
      name: string;
      alt?: string;
    }
  | {
      type: "image.generated";
      itemId: string;
      path: string;
      name: string;
      mimeType: string;
      size: number;
      alt?: string;
    }
  | { type: "reasoning.delta"; text: string }
  | { type: "reasoning.completed" }
  | {
      type: "tool.started";
      agentModel?: string;
      callId: string;
      title: string;
      kind?: string;
      status?: string;
      /** Work the agent left running when it yielded. */
      background?: boolean;
      preview?: ToolPreview;
      /** Every path affected when one structured edit changes multiple files. */
      paths?: string[];
    }
  | {
      type: "tool.updated";
      agentModel?: string;
      callId: string;
      title?: string;
      kind?: string;
      status?: string;
      detail?: string;
      preview?: ToolPreview;
      /** Every path affected when one structured edit changes multiple files. */
      paths?: string[];
    }
  /** Something a subagent did, mirrored onto its parent Agent tool call. */
  | {
      type: "agent.step";
      /** Tool call id of the parent Agent/Task call. */
      callId: string;
      /** Provider step identity; repeats merge onto the same row. */
      stepId: string;
      kind: AgentStepKind;
      text: string;
      /** Tool kind for a "tool" step, so it gets the right icon. */
      toolKind?: string;
      status?: string;
      detail?: string;
      preview?: ToolPreview;
      /** The subagent's own name, when the provider only reveals it here. */
      agentName?: string;
      agentType?: string;
    }
  | {
      type: "approval.requested";
      requestId: number;
      title: string;
      kind?: string;
      callId?: string;
      preview?: ToolPreview;
      /** The call exactly as the harness will run it; `title` and `preview` are shortened. */
      request?: ApprovalToolRequest;
    }
  /** Choice claimed locally; hide the controls, but delivery is not confirmed. */
  | { type: "approval.staged"; requestId: number }
  | {
      type: "approval.resolved";
      requestId: number;
      /** "cancelled" = closed without a confirmed user decision. */
      decision: "allow" | "deny" | "cancelled";
    }
  | {
      type: "question.asked";
      requestId: number;
      title?: string;
      questions: UserQuestion[];
      callId?: string;
      autoResolveAt?: number;
    }
  | {
      type: "question.updated";
      requestId: number;
      autoResolveAt?: number;
    }
  | {
      type: "question.resolved";
      requestId: number;
      decision: "answered" | "skipped" | "cancelled";
    }
  | {
      type: "tasks.updated";
      key?: string;
      explanation?: string;
      /** Merge changed items into the existing list instead of replacing it. */
      merge?: boolean;
      /** This snapshot owns its labels, so a changed item text is a rename. */
      authoritative?: boolean;
      /** Provider conversation that owns these items. */
      providerSessionId?: string;
      items: TaskListItem[];
    }
  | {
      type: "plan";
      text: string;
      /** Merge identity for deltas and the authoritative completed item. */
      key?: string;
      /** Append a stream delta instead of replacing the current snapshot. */
      append?: boolean;
      /** False marks the plan ready for review. */
      streaming?: boolean;
    }
  /** Context-window level after the harness's latest request. */
  | { type: "context"; used?: number; window?: number }
  /** Provider token accounting for the active user turn. */
  | ({ type: "turn.metrics" } & TurnMetrics);

export type ApprovalDecision = "allow" | "deny";

/** The turn is connecting or has just ended; retain the follow-up for later. */
export class TurnNotReadyError extends Error {}

/**
 * The harness process exited while a turn was in flight. The app has already
 * tried to restart it (`reconnected` says whether that worked); the turn is
 * lost and must be retried by the user.
 */
export class HarnessInterruptedError extends Error {
  readonly reconnected: boolean;
  constructor(message: string, reconnected: boolean) {
    super(message);
    this.name = "HarnessInterruptedError";
    this.reconnected = reconnected;
  }
}

export function isHarnessInterrupted(
  error: unknown,
): error is HarnessInterruptedError {
  return (
    error instanceof HarnessInterruptedError ||
    (error instanceof Error && error.name === "HarnessInterruptedError")
  );
}

export type HarnessSessionInput = {
  sessionId: string;
  cwd: string;
  model: string;
  modelSettings?: Record<string, string>;
  providerAccountId?: string;
  runtimeMode: RuntimeMode;
  /** Keep provider context in memory; Ante Desktop owns the saved transcript. */
  ephemeral?: boolean;
  /** Persist Codex context in Ante Desktop's private Ante store. */
  codexStore?: "ante";
  intent?: TurnIntent;
  /**
   * This session drives Ante Desktop's control CLI, which reaches the app over
   * loopback. Sandboxes deny network by default, so a lead that cannot open
   * that socket cannot supervise its agents at all.
   */
  controlsAgents?: boolean;
  /** Grants this normal turn access to Ante Desktop's scoped app CLI. */
  appAccess?: boolean;
  /**
   * Phone-origin turn with "Sandbox phone turns" on: the harness process runs
   * under the macOS sandbox (Rust `phone_sandbox`). A live child started the
   * other way is restarted, so a desktop turn never runs in the phone's sandbox
   * and a phone turn never rides an unsandboxed child.
   */
  sandbox?: boolean;
  /**
   * Fixed standing rules (identity, app CLI brief, workspace-agent rules) for
   * harnesses that take a system prompt. Ante sends it with StartSession;
   * others ignore it and keep receiving the rules in the user turn.
   */
  appendSystemPrompt?: string;
  /**
   * No human is watching (automation run, Parallel member): harnesses should
   * not offer tools that block on a user answer, e.g. Ante's AskUser.
   */
  unattended?: boolean;
  /**
   * Nobody at this Mac would see a question (a habit run, which may still use every tool). A project's
   * own agent settings that nobody allowed then refuse the start instead of waiting (projectFiles.ts).
   */
  nobodyPresent?: boolean;
  onEvent: (event: HarnessEvent) => void;
};

export type SendTurnInput = HarnessSessionInput & {
  text: string;
  /**
   * Sent instead of `text` when the provider meant to continue a saved session
   * but had to start a fresh one for this turn (Ante: resume refused or no
   * resume record; Grok: also when the chat's access was lowered). It carries the app context `text` left out because the
   * old session already had it. Providers that cannot tell ignore it.
   */
  freshText?: string;
  attachments?: Attachment[];
  /** Called once the provider has accepted the user turn. */
  onAccepted?: () => void;
};

export type CompactContextInput = HarnessSessionInput;

export type SteerTurnInput = {
  sessionId: string;
  cwd: string;
  model: string;
  modelSettings?: Record<string, string>;
  text: string;
  attachments?: Attachment[];
  /**
   * Whether the turn it was written for still runs. Asked right before delivery: preparing it takes a while, and
   * the next turn may have other permissions or be about something else.
   */
  isCurrentTurn: () => boolean;
};

export type RewindLastTurnInput = CompactContextInput & {
  /** Provider turn boundary for the visible user message, when known. */
  providerTurnId?: string;
  /** When set, Cursor may resend via session/edit_prompt in one RPC. */
  text?: string;
  attachments?: Attachment[];
};

export type RewindLastTurnResult = {
  /** True when the harness already ran the replacement turn. */
  submitted: boolean;
};
