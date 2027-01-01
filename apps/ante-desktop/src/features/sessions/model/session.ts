import { dropContextWindow, type ContextUsage } from "./contextUsage";
import type { UserQuestionPrompt } from "./userQuestion";
import type { TurnSlotWait } from "../../../integrations/harness/core/turnScheduler";
import type { HandoffComposerCard } from "./handoff";
import type { InboxComposerCard } from "../../inbox/model/githubTasks";
import type { InboxAskContext } from "../../inbox/model/inboxAsk";
import type { NoteCardMeta, NoteComposerCard } from "../../notes";
import type { OrchestrationProposal } from "../../orchestration/model/orchestrationPlan";
import type { LinkedWorkItemUpdateCard } from "../../inbox/model/linkedWorkItemActivity";
import {
  defaultSessionChoice,
  firstEnabledHarness,
  preferredModelId,
  preferredModelSettings,
  resolveModel,
} from "./models";
import { loadProjectProviderSettings } from "./projectProviders";

export type HarnessId =
  | "claude"
  | "codex"
  | "cursor"
  | "grok"
  | "opencode"
  | "pi"
  | "omp"
  | "fx"
  | "hermes"
  | "antigravity"
  | "devin"
  | "ante";

export const HARNESSES: HarnessId[] = [
  "ante",
  "claude",
  "codex",
  "cursor",
  "grok",
  "opencode",
  "pi",
  "omp",
  "fx",
  "hermes",
  "antigravity",
  "devin",
];

export type BlockRole =
  | "user"
  | "assistant"
  | "image"
  | "reasoning"
  | "tool"
  | "approval"
  | "tasks"
  | "plan"
  | "system"
  | "handoff";

/** A session created by an Ante during this conversation turn. */
export type AnteSpawnedSession = {
  sessionId: string;
  cwd: string;
  title: string;
  harness: HarnessId;
  model: string;
};

export type TaskListItemStatus =
  "pending" | "in_progress" | "completed" | "cancelled";

export type TaskListItem = {
  /** Stable provider identity, when available, for merging status-only updates. */
  id?: string;
  text: string;
  status: TaskListItemStatus;
};

export type TaskListMeta = {
  /** Provider identity for replacing later snapshots of the same list. */
  key?: string;
  /** Provider conversation that produced this list, when the provider scopes task ids to one. */
  providerSessionId?: string;
  explanation?: string;
  items: TaskListItem[];
};

/** One-shot behavior selected in the composer for the next harness turn. */
export type TurnIntent = "default" | "plan" | "build" | "orchestrate";
export type EditedResendRejection = {
  /** The provider removed the old turn, so retry as a normal unsent prompt. */
  providerRewound: boolean;
};
export type ComposerTurnOptions = {
  intent?: TurnIntent;
  resendEdited?: boolean;
  /** Restore an edited prompt when the resend rejects asynchronously. True when the composer has it again. */
  onResendRejected?: (recovery: EditedResendRejection) => boolean | void;
  /** Promote an existing unsent transcript block instead of appending a turn. */
  draftBlockId?: string;
  /** Delegate: worker budget (1-6) chosen on the composer chip. */
  workerBudget?: number;
  /** The composer keeps its draft until launch settles. A string describes a failed run. */
  onParallelLaunch?: (outcome: Promise<string | undefined>) => void;
  /** Parallel: run this prompt as N independent worktree sessions (2-6). */
  parallel?: {
    count: number;
    /** "council" (G-11): members answer, then a synthesizer combines them. */
    kind?: "parallel" | "council" | "swarm";
    /** Swarm: items (count is their number), cap, and whether to check each result. */
    swarm?: { items: string[]; cap: number; check: boolean };
    /** Swarm: run on another machine, from the project's checkout there. */
    placement?: { machineId: string; cwd: string };
    /** Per-instance roster (G-10); absent = every instance uses the composer. */
    members?: ModelTarget[];
    council?: { synthesizer: ModelTarget; worktrees: boolean };
  };
  /** Delegate: default worker model from the roster (G-10); absent = composer. */
  delegateWorker?: ModelTarget;
  /** Delegate: the project's plain-text model routing rules; absent = none. */
  delegateRules?: string;
};

/** How a Delegate message was sent, beside its text. Kept with it, so that it can be sent again the same way. */
export type DelegateOptions = Pick<ComposerTurnOptions, "workerBudget" | "delegateWorker" | "delegateRules">;

export type PlanStatus = "streaming" | "ready" | "building" | "built";

export type PlanBlockMeta = {
  /** Provider or turn identity used to merge streamed snapshots. */
  key?: string;
  status: PlanStatus;
  /** Provider-authored plan before any user edits. */
  originalText?: string;
  /** Exact markdown the user approved with Build. */
  approvedText?: string;
  edited?: boolean;
};

export type ModelTarget = {
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
};

export type PlanBuildTarget = ModelTarget;

export type HandoffStatus = "preparing" | "ready";

export type HandoffMeta = {
  from: HarnessId;
  to: HarnessId;
  status: HandoffStatus;
  /** Inject this brief into prompts to `to` until that harness accepts a turn. */
  pending?: boolean;
};

/** One persisted question/answer in a completed turn's side conversation. */
export type BtwMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  /** Rich harness activity for assistant replies, when available. */
  blocks?: Block[];
};

export type BtwThreadStatus = "running" | "ready" | "error";

/** Independent, read-only "by the way" conversation anchored to a turn. */
export type BtwThread = {
  id: string;
  sourceEndBlockId: string;
  createdAt: number;
  updatedAt: number;
  status: BtwThreadStatus;
  messages: BtwMessage[];
  /** Provider that answered this side thread. */
  harness?: HarnessId;
  /** Selected harness model for this side thread; absent means session default. */
  model?: string;
  /** Provider settings selected for this side thread's model. */
  modelSettings?: Record<string, string>;
  /** Provider-specific side-thread id when the text runner supports resume. */
  providerThreadId?: string;
  error?: string;
  /** Live harness blocks for the in-flight reply; not persisted. */
  pendingBlocks?: Block[];
};

/** Compact transcript card for a second-opinion or split-pane handoff turn. */
export type SecondOpinionMeta = {
  from: HarnessId;
  to: HarnessId;
  request?: string;
  files?: number;
  /** Split-pane continue. Default is a second-opinion review. */
  kind?: "handoff";
  /**
   * What a second opinion was asked, which the chat shows only in short. Without the CI context: that is `Block.ciContext`
   * (`secondOpinionPrompt`). Chats saved before 0.17.8 have none.
   */
  prompt?: string;
};

/** A mid-turn interjection the harness asked to surface, e.g. OMP advisor notes. */
export type InterjectionSeverity = "nit" | "concern" | "blocker";

export type InterjectionMeta = {
  customType: string;
  /** Highest severity among this interjection's retained notes, when any is known. */
  severity?: InterjectionSeverity;
};

export type ToolPreviewKind = "read" | "write" | "shell" | "search";

export type ToolPreviewLineKind = "add" | "del" | "context";

export type ToolPreviewLine = {
  number?: number;
  kind: ToolPreviewLineKind;
  text: string;
};

/** A tool call exactly as the harness will run it, never shortened. */
export type ApprovalToolRequest = {
  tool: string;
  args: Record<string, unknown>;
};

export type ToolPreview = {
  kind: ToolPreviewKind;
  title?: string;
  path?: string;
  fileName?: string;
  startLine?: number;
  additions?: number;
  deletions?: number;
  /** Write supplied new contents without the previous file to compare. */
  contentOnly?: boolean;
  query?: string;
  lines?: ToolPreviewLine[];
  output?: string;
};

/** One thing a subagent did, mirrored into the parent transcript. */
export type AgentStepKind = "tool" | "message" | "reasoning";

export type AgentStep = {
  /** Provider step identity, so repeats merge instead of stacking up. */
  id: string;
  kind: AgentStepKind;
  /** Tool label, or the prose the subagent wrote. */
  text: string;
  toolKind?: string;
  status?: string;
  detail?: string;
  /** Large output left in storage on load; see `loadToolDetail`. */
  detailOmitted?: boolean;
  preview?: ToolPreview;
};

/**
 * The inside of a delegated run: what the subagent is called, and the trail it
 * left. Held on the parent Agent tool block so the transcript can open it
 * without a second session.
 */
export type AgentRunMeta = {
  /** What the subagent is called, e.g. "Correctness review". */
  name: string;
  /** Provider agent type, e.g. "code-reviewer". */
  agentType?: string;
  /** Model reported for the child, which may differ from its parent. */
  model?: string;
  steps: AgentStep[];
};

export type AttachmentKind = "image" | "audio" | "file";

export type GeneratedImageMeta = {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  alt?: string;
};

export type Attachment = {
  /** Live transcript only; deliberately excluded from persisted attachments. */
  copyFromPath?: boolean;
  id: string;
  name: string;
  mimeType: string;
  kind: AttachmentKind;
  size: number;
  /** Absolute path when the file lives on disk. */
  path?: string;
  /** Base64 payload for vision images (and pasted blobs) sent to the harness. */
  data?: string;
  /** Object URL for in-session thumbnails. Not persisted. */
  previewUrl?: string;
};

export type AnteSessionCompletion = {
  sessionId: string;
  title: string;
  status: "completed" | "failed" | "cancelled";
  /** A single report covering several sessions launched in one Ante turn. */
  sessionCount?: number;
};

export type QueuedMessage = {
  id: string;
  /** User bubble already shown optimistically in an Ante's conversation. */
  blockId?: string;
  text: string;
  attachments: Attachment[];
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  intent?: TurnIntent;
  delegate?: DelegateOptions;
  /**
   * Where the message came from. A phone message queued on a busy session is
   * still phone-origin when it is delivered; a completion report carries the
   * origin of the turn that launched the session it reports on.
   */
  origin?: InputOrigin;
  /** A phone message: the mode the phone showed when it was sent. Its turn runs no higher, however late. */
  shownMode?: RuntimeMode;
  /** An app notification that must wait for an idle Ante, never steer its work. */
  anteSessionCompletion?: AnteSessionCompletion;
  /** Delivery failed; the message remains available to retry or edit. */
  error?: string;
  /** An agent wrote it: delivered as it is, however late. See `preparePrompt`. */
  verbatim?: boolean;
  /** The app's own "Continue" (`Block.continues`). A chat has one at a time. */
  continues?: true;
  /** The turn it was for was over before it was delivered. It waits for the person; the rest of the queue goes on without it. */
  held?: boolean;
  /** Its text was still being edited when the pane went. The queue waits until the person has seen it. */
  unfinished?: true;
  /** What stood in its edit field when the window was last saved. `text` is what it was, until the edit is saved. */
  openEdit?: string;
};

export type MessageQueueStatus = "active" | "paused" | "resuming";

/**
 * Why the queue is paused: the user pressed Stop, a turn failed, or the
 * harness process died mid-turn (restarted or not). Nothing resumes a queue
 * on its own: a "harness" pause ends with Retry of the interrupted prompt or
 * the Resume button. Cleared whenever the queue leaves "paused".
 */
export type QueuePauseReason = "interrupted" | "error" | "harness" | "editing";

/** The provider stopped the last turn at a usage limit. */
/** Where a user input was submitted: a paired phone, or the owner at a desktop UI action. */
export type InputOrigin = "phone" | "desktop";

export type UsageLimit = {
  /** Epoch ms when the provider's window resets, once known. */
  resetsAt?: number;
  /** Send a continue turn once the window resets. */
  resumeAtReset?: boolean;
  /** The phone asked for the resume: the continue turn is phone-origin. */
  resumeOrigin?: "phone";
  /** Authenticated router command that armed this reset, never phone-supplied params. */
  resumeCommandId?: string;
};

/** Provider/model provenance captured when a user turn is submitted. */
export type TurnModel = {
  harness: HarnessId;
  id: string;
  name: string;
};

/** Provider-reported token accounting for one user turn. */
export type TurnMetrics = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Provider-normalized share of input served from cache, as a percentage. */
  cacheHitPercent?: number;
};

export type Block = {
  id: string;
  role: BlockRole;
  text: string;
  image?: GeneratedImageMeta;
  attachments?: Attachment[];
  streaming?: boolean;
  /** Epoch ms when this user turn started. */
  startedAt?: number;
  /** How long the agent worked on this user turn, in ms. */
  durationMs?: number;
  /** Epoch ms when this message joined a turn that was already running. */
  sentAt?: number;
  /** Stable model label for this turn. Present on newly created user blocks. */
  turnModel?: TurnModel;
  /** Provider turn boundary used to replace this user message, when known. */
  providerTurnId?: string;
  /** User turn saved to the session but not submitted to the harness yet. */
  draft?: boolean;
  /** The agent had taken this turn, and it ended before it was finished (`cutShort.ts`). */
  cutShort?: true;
  /** The app's own "Continue" for the turn before, not words the person typed. */
  continues?: true;
  /** An agent wrote this user turn, so Retry sends it as it is. See `preparePrompt`. */
  verbatim?: boolean;
  /** This user turn activated Ante Desktop app access for its thread. */
  operatorAccess?: boolean;
  /**
   * Who submitted this user turn. Only "desktop" (the owner at a desktop UI
   * action) carries the owner's full authority; "phone", and a block with no
   * tag at all, are clamped (fail closed).
   */
  origin?: InputOrigin;
  /** The mode the phone showed when this was sent (`turnOrigin.ts`). */
  shownMode?: RuntimeMode;
  /** The mode this user turn was sent in. What goes on with it or sends it again keeps it (`turnIntent.ts`). */
  intent?: TurnIntent;
  /** The approved plan this user turn builds. */
  planBlockId?: string;
  /** Stable CLI request that submitted this turn, for safe retries. */
  appRequestId?: string;
  /** Provider-reported token metrics for this user turn, when available. */
  turnMetrics?: TurnMetrics;
  tool?: {
    callId?: string;
    title?: string;
    kind?: string;
    status?: string;
    detail?: string;
    /** Large output left in storage on load; see `loadToolDetail`. */
    detailOmitted?: boolean;
    preview?: ToolPreview;
    /** Every file in a multi-file edit, retained for checkpoint recovery. */
    paths?: string[];
    /** Left running by the agent when it yielded; the turn waits on it. */
    background?: boolean;
  };
  approval?: {
    requestId: number;
    decided?: "allow" | "deny" | "cancelled";
    /** Changes only when a failed write makes the same request actionable again. */
    retry?: number;
    /** The undecided call in full; the block's title and preview are shortened.
     * Missing when the harness did not say. Dropped once decided. */
    request?: ApprovalToolRequest;
  };
  /** Inner activity of a delegated run. Present on Agent/Task tool blocks. */
  agentRun?: AgentRunMeta;
  taskList?: TaskListMeta;
  plan?: PlanBlockMeta;
  orchestration?: OrchestrationProposal;
  /** Parent conversation for an internal orchestration worker. */
  orchestrationLeadId?: string;
  /**
   * A turn the app wrote on the user's behalf to keep an orchestration moving.
   * The harness needs it; the transcript hides it, so a run reads as one
   * conversation rather than the user narrating their own agents.
   */
  internal?: boolean;
  /** Hidden app prompt that starts a separate completion report in an Ante chat. */
  anteSessionCompletion?: AnteSessionCompletion;
  /** Accepted session launches, kept on the originating user turn. */
  anteSpawnedSessions?: AnteSpawnedSession[];
  handoff?: HandoffMeta;
  secondOpinion?: SecondOpinionMeta;
  /** Independent read-only side conversations anchored to this user turn. */
  btwThreads?: BtwThread[];
  /** With the note's text as it was sent, so Retry sends the same. Chats saved before 0.17.8 have none. */
  noteCard?: NoteCardMeta & { body?: string };
  /** Of a Delegate message; absent in chats saved before 0.17.8. */
  delegate?: DelegateOptions;
  /** The handoff as it was sent, also for Retry. */
  handoffCard?: HandoffComposerCard;
  /** Saved artifacts attached to this turn; their bodies live outside chat. */
  artifactCards?: import("../../artifacts/artifacts").ArtifactCard[];
  /** Exact CI repair instructions and evidence supplied with this user turn. */
  ciContext?: string;
  /** Mid-turn interjection chrome; system blocks only. Body lives in text. */
  interjection?: InterjectionMeta;
  /**
   * A system row the reader must not miss — an error or an interruption —
   * rather than turn chrome like a status ping. Never folds into the trail.
   */
  notice?: "error" | "interrupt";
  /**
   * The harness died during this turn (system blocks only). The transcript
   * offers Retry; `reconnected` says whether it is already back. Saved only
   * for a message that the app quit before the agent had it.
   */
  interrupted?: { reconnected: boolean };
  /**
   * The provider could not resume its old session. With `savedContext`, the
   * conversation saved here can seed a new session (continueFromSaved.ts);
   * cleared once that offer was taken.
   */
  resumeMissing?: { savedContext: boolean };
  statusKey?: string;
  /** Posted to an Ante's chat by one of its habits, outside any turn. */
  anteHabit?: { id: string; name: string; at: number };
  /** A card an Ante put in its chat; see `features/antes/model/anteCards`. */
  anteCard?: import("../../antes/model/anteCards").AnteCard;
  /**
   * The emoji an Ante answered this user message with. Drawn from its reply
   * when the chat renders; see `features/antes/model/anteReaction`.
   */
  anteReaction?: string;
};

/** Whether this message started a turn, rather than joining one that was already running. */
export function startsTurn(block: Pick<Block, "sentAt" | "startedAt">): boolean {
  return block.sentAt == null || block.startedAt != null;
}

export type RuntimeMode =
  "supervised" | "auto-accept-edits" | "auto" | "full-access";

/** One GitHub issue or pull request associated with a coding session. */
export type LinkedWorkItem = {
  kind: "issue" | "pr";
  repo: string;
  number: number;
  url: string;
};

export const RUNTIME_MODES: RuntimeMode[] = [
  "supervised",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export const DEFAULT_RUNTIME_MODE: RuntimeMode = "supervised";

export const RUNTIME_MODE_LABEL: Record<RuntimeMode, string> = {
  supervised: "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

export const RUNTIME_MODE_SUMMARY: Record<RuntimeMode, string> = {
  supervised: "Ask before edits and most commands.",
  "auto-accept-edits": "Allow edits. Ask before most other actions.",
  auto: "Run most actions without asking.",
  "full-access": "Skip prompts for commands, edits and supported tools outside Plan mode.",
};

export const RUNTIME_MODE_HINT: Record<RuntimeMode, string> = {
  supervised:
    "Ask before commands and file changes. Some agents run trusted commands without asking. Subagents can have separate permissions without another prompt.",
  "auto-accept-edits":
    "Approve edits automatically. Some agents also run sandboxed commands without asking. Subagents can have separate permissions without another prompt.",
  auto:
    "Run most actions without asking. Some agents use an AI reviewer. Ante can run subagents and connected tools without asking.",
  "full-access":
    "Outside Plan mode, allow commands, edits and supported MCP actions without asking.",
};

export type WorkspaceMode = "current" | "worktree";

export type Session = {
  /** Saved and accessible by id, but omitted from the normal session sidebar. */
  sidebarHidden?: boolean;
  /** Receipt for an acknowledged floating-composer handoff. */
  quickLaunchAccepted?: boolean;
  /** Internal worker: displayed in its lead's panel rather than a workspace tab. */
  orchestrationLeadId?: string;
  /** Temporary Inbox conversation: shares the runtime, never saved as a session. */
  inboxAsk?: InboxAskContext;
  id: string;
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
  title: string;
  /** Project / working directory for this session. */
  cwd: string;
  blocks: Block[];
  /** Ante-only database window. Older blocks are fetched separately by the viewer. */
  anteTranscript?: { before: number | null; firstBlockId: string | null };
  /** True while a harness turn is in flight. */
  busy?: boolean;
  /** The provider has accepted this turn and can take live follow-ups. */
  turnReady?: boolean;
  /** Epoch ms when the provider accepted the live turn (`turnReady`). In-memory only. */
  turnReadyAt?: number;
  /**
   * The turn is recorded but waits for a running-turn slot (the app-wide
   * limit, turnScheduler.ts); it has not reached the provider. In-memory only.
   */
  slotWait?: TurnSlotWait;
  /**
   * What the live turn is waiting on after the agent yielded with work still
   * running in the background. In-memory only.
   */
  backgroundTasks?: string[];
  /** Follow-ups retained until they have been delivered. */
  queuedMessages?: QueuedMessage[];
  /** Paused after user stops current turn; resuming waits for continued turn. */
  queueStatus?: MessageQueueStatus;
  /** Why `queueStatus` is "paused". In-memory only. */
  queuePauseReason?: QueuePauseReason;
  /** Prevent auto-dispatch while this queued row is being edited. In-memory only. */
  editingQueuedMessageId?: string;
  /** Pending delivery locks this row against edits and deletion. Not persisted. */
  sendingQueuedMessageId?: string;
  /** Last turn hit a provider usage limit; cleared by the next send. In-memory only. */
  usageLimit?: UsageLimit;
  /**
   * Lives only in memory: never saved, never listed with the project's chats.
   * An Ante's habit runs are, and disappear when the run ends.
   */
  ephemeral?: boolean;
  /** Provider-side conversation id (Cursor ACP session id). */
  providerSessionId?: string;
  /** Named local credential profile used by Claude or Codex. */
  providerAccountId?: string;
  /** Context-window level reported by the harness. Absent until it reports. */
  context?: ContextUsage;
  /**
   * Composer switched providers, but the previous child is still live.
   * Handoff runs on the next send, not on picker change.
   */
  pendingSwitch?: PendingHarnessSwitch;
  /** Last known branch in the session's working copy. */
  branch?: string;
  /** Selected working copy; cwd remains the project identity. */
  worktreeCwd?: string;
  /** Blank-composer choice; consumed when the first turn starts. */
  workspaceMode?: WorkspaceMode;
  /** Base ref for a worktree that will be created on first send. */
  worktreeBase?: string;
  /** Internal guard while the first turn creates its selected worktree. */
  worktreePreparing?: boolean;
  /** Select a working copy before continuing after the previous one was deleted. */
  worktreeRemoved?: boolean;
  /** One-shot composer text when opening a session from Inbox. */
  composerSeed?: string;
  /** Inbox issue/PR chip shown above the composer. In-memory, one-shot. */
  inboxCard?: InboxComposerCard;
  /** GitHub issue or pull request shown on the persisted session card. */
  linkedWorkItem?: LinkedWorkItem;
  /** Automation that created or last launched this session. */
  automationId?: string;
  /** New linked-item activity shown above the composer. In-memory, one-shot. */
  linkedWorkItemUpdateCard?: LinkedWorkItemUpdateCard;
  /** Note chip shown above the composer. In-memory, one-shot. */
  noteCard?: NoteComposerCard;
  /** Handoff chip shown above the composer. In-memory, one-shot. */
  handoffCard?: HandoffComposerCard;
  /**
   * Live clarifying questions from AskUserQuestion / ask_question / etc.
   * In-memory; request ids do not survive restarts.
   */
  pendingQuestion?: UserQuestionPrompt;
};

export type PendingHarnessSwitch = {
  from: HarnessId;
  fromModel: string;
  fromSettings: Record<string, string>;
  fromProviderSessionId?: string;
  fromProviderAccountId?: string;
  /** The outgoing provider is exhausted; build the recap from the transcript. */
  skipOutgoingRecap?: boolean;
};

export const HARNESS_LABEL: Record<HarnessId, string> = {
  claude: "claude",
  codex: "codex",
  cursor: "cursor",
  grok: "grok",
  opencode: "opencode",
  pi: "pi",
  omp: "omp",
  fx: "fx",
  hermes: "hermes",
  antigravity: "antigravity",
  devin: "devin",
  ante: "ante",
};

export const HARNESS_TITLE: Record<HarnessId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok Build",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "omp",
  fx: "fx",
  hermes: "Hermes Agent",
  antigravity: "Antigravity",
  devin: "Devin",
  ante: "Ante",
};

/** fx ACP rejects attachment prompt blocks. */
export function harnessSupportsAttachments(id: HarnessId): boolean {
  return id !== "fx";
}

export function newSession(
  harness: HarnessId = "ante",
  cwd = "~",
  model?: string,
  runtimeMode: RuntimeMode = DEFAULT_RUNTIME_MODE,
  modelSettings?: Record<string, string>,
): Session {
  const resolved = resolveModel(harness, model ?? preferredModelId(harness));
  return {
    id: crypto.randomUUID(),
    harness,
    model: resolved.id,
    modelSettings: preferredModelSettings(resolved, modelSettings),
    runtimeMode,
    title: HARNESS_LABEL[harness],
    cwd,
    blocks: [],
  };
}

/** New conversation using the Providers defaults. */
export function newDefaultSession(
  cwd = "~",
  runtimeMode: RuntimeMode = DEFAULT_RUNTIME_MODE,
): Session {
  const choice = defaultSessionChoice(cwd);
  return newSession(choice.harness, cwd, choice.model, runtimeMode);
}

/**
 * Provider and model a seeded session should use in `cwd`. The project's own
 * default provider and model win over the seed; when the project has neither,
 * the seed's provider and model are carried. A provider the project hides is
 * swapped for its first enabled one.
 */
function projectSessionChoice(
  seed: Pick<Session, "harness" | "model"> | undefined,
  cwd: string,
): { harness: HarnessId; model?: string } {
  const project = loadProjectProviderSettings(cwd);
  const seedHarness = seed?.harness ?? "ante";
  const harness = firstEnabledHarness(
    cwd,
    project.defaultHarness ?? seedHarness,
  );
  const model =
    project.models?.[harness] ??
    (project.defaultHarness === harness ? project.defaultModel : undefined) ??
    (project.defaultHarness == null && harness === seedHarness
      ? seed?.model
      : undefined);
  return { harness, model };
}

/**
 * New conversation for a project. The project's default provider and model win
 * over the seed's; a provider the project has hidden is swapped for its first
 * enabled one.
 */
export function newSessionForProject(
  seed: Session | undefined,
  cwd: string,
): Session {
  const { harness, model } = projectSessionChoice(seed, cwd);
  const carriesSeed =
    model != null && model === seed?.model && harness === seed?.harness;
  return newSession(
    harness,
    cwd,
    model,
    seed?.runtimeMode,
    carriesSeed ? seed?.modelSettings : undefined,
  );
}

/**
 * Retarget an existing session (typically a blank one) to a project, adopting
 * that project's provider defaults while keeping its id, blocks and composer
 * seed.
 */
export function retargetSessionToProject(
  session: Session,
  cwd: string,
): Session {
  const { harness, model } = projectSessionChoice(session, cwd);
  const resolved = resolveModel(harness, model ?? preferredModelId(harness));
  const carriesSeed =
    model != null && model === session.model && harness === session.harness;
  return {
    ...session,
    cwd,
    harness,
    model: resolved.id,
    modelSettings: preferredModelSettings(
      resolved,
      carriesSeed ? session.modelSettings : undefined,
    ),
    title: HARNESS_LABEL[harness],
    ...(harness === session.harness
      ? {}
      : { providerSessionId: undefined, providerAccountId: undefined }),
    // The account was chosen for the old project. The new project reads its
    // own stored choice, so a stamp carried over would show the wrong account.
    ...(cwd === session.cwd ? {} : { providerAccountId: undefined }),
    ...(resolved.id === session.model
      ? {}
      : { context: dropContextWindow(session.context) }),
  };
}

/** New conversation carrying another session's harness, model and settings. */
export function newSessionLike(
  seed: Session | undefined,
  cwd: string,
): Session {
  return newSession(
    seed?.harness ?? "claude",
    cwd,
    seed?.model,
    seed?.runtimeMode,
    seed?.modelSettings,
  );
}

const FILLER_LINE =
  /^(?:hi|hello|hey|yo|thanks|thank you|ok|okay|yes|no|go|go on|go ahead|continue|proceed|please|start|test|testing)\b[\s.!?,]*$/i;
const GREETING_LEAD = /^(?:hi|hello|hey|yo)\b[\s,.!:-]+/i;
const POLITE_LEAD =
  /^(?:please|pls|kindly|can you|could you|would you|will you|i(?:'d| would) like you to|i want you to|i need you to|i need to|help me(?: to)?|let's|lets)\b[\s,]+/i;

/**
 * What a prompt is about, as one short line: the first line that says something. Code fences, markdown markers,
 * greetings and bare filler ("hi", "continue") are skipped, a leading "please can you" is dropped, and a long line is
 * cut at a word. Empty when the prompt says nothing a title could use.
 */
export function promptHeadline(prompt: string, max = 72): string {
  const text = prompt.replace(/```[\s\S]*?(?:```|$)/g, " ");
  for (const raw of text.split(/\r?\n/)) {
    let line = raw
      .replace(/^\s*(?:[#>*+-]+|\d+[.)])\s*/, "")
      .replace(/[`*_]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    line = line.replace(GREETING_LEAD, "");
    for (let i = 0; i < 2; i += 1) line = line.replace(POLITE_LEAD, "");
    line = line.trim();
    if (!line || FILLER_LINE.test(line)) continue;
    line = line.charAt(0).toUpperCase() + line.slice(1);
    if (line.length <= max) return line;
    const cut = line.slice(0, max - 1);
    const space = cut.lastIndexOf(" ");
    return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }
  return "";
}

/** A prompt's headline for the tab strip, with the harness prefix. */
export function titleFromPrompt(
  prompt: string,
  harness: HarnessId,
  attachments: Attachment[] = [],
): string {
  const line = promptHeadline(prompt);
  const fromFiles =
    !line && attachments.length > 0
      ? attachments
          .map((file) => file.name)
          .filter(Boolean)
          .slice(0, 3)
          .join(", ")
      : "";
  const seed = line || fromFiles;
  if (!seed) return HARNESS_LABEL[harness];
  const max = 72;
  const short = seed.length > max ? `${seed.slice(0, max - 1)}…` : seed;
  return formatSessionTitle(harness, short);
}

export function formatSessionTitle(harness: HarnessId, title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return HARNESS_LABEL[harness];
  return `${HARNESS_LABEL[harness]} · ${trimmed}`;
}

/** True when the stored title is still a placeholder the LLM may replace. */
export function canReplaceSessionTitle(
  current: string,
  harness: HarnessId,
  seed: string,
): boolean {
  return (
    current === seed ||
    current === HARNESS_LABEL[harness] ||
    current === HARNESS_TITLE[harness]
  );
}

export function hasPendingApproval(blocks: Block[]): boolean {
  return blocks.some((block) => block.approval && !block.approval.decided);
}

export function sessionNeedsInput(session: Session): boolean {
  return (
    !session.worktreeRemoved &&
    (hasPendingApproval(session.blocks) || session.pendingQuestion != null)
  );
}

/** The single unsent user turn held by a session, when present. */
export function sessionDraftBlock(
  session: Pick<Session, "blocks">,
): Block | undefined {
  return session.blocks.find((block) => block.role === "user" && block.draft);
}

/** Remove one saved draft without disturbing the conversation before it. */
export function removeSessionDraft(
  session: Session,
  draftBlockId: string,
): Session | undefined {
  const draft = session.blocks.find(
    (block) =>
      block.id === draftBlockId && block.role === "user" && block.draft,
  );
  if (!draft) return undefined;
  const blocks = session.blocks.filter((block) => block.id !== draftBlockId);
  const draftTitle = titleFromPrompt(
    draft.text,
    session.harness,
    draft.attachments,
  );
  return {
    ...session,
    blocks,
    title:
      blocks.length === 0 && session.title === draftTitle
        ? HARNESS_LABEL[session.harness]
        : session.title,
  };
}

/**
 * Whether the chat holds something of its user: a message, or one that waits in its queue. Everything that keeps,
 * lists, reuses or clears a chat asks this. `holds_message` in `session_store.rs` is the same for the saved one.
 */
export function holdsMessage(session: Pick<Session, "blocks" | "queuedMessages">): boolean {
  return !!session.queuedMessages?.length || session.blocks.some((block) => block.role === "user");
}

/** Title without the harness prefix stored for the tab strip. */
export function sessionDisplayTitle(title: string, harness: HarnessId): string {
  const prefix = `${HARNESS_LABEL[harness]} · `;
  if (title.startsWith(prefix)) return title.slice(prefix.length);
  if (title === HARNESS_LABEL[harness] || title === HARNESS_TITLE[harness]) {
    return "New session";
  }
  return title;
}

/** Working copy the agent and session git UIs should use. */
export function sessionWorkCwd(session: {
  cwd: string;
  worktreeCwd?: string;
}): string {
  return session.worktreeCwd || session.cwd;
}
