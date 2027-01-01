import { resumeLost } from "../../core/resumeLost";
import { acpEditDecision } from "../../core/editPaths";
import { SessionStartups, type SessionStartup } from "../../core/sessionStartups";
import { nativeModelId } from "../../../../features/sessions/model/models";
import { AcpSubagents } from "../../core/acpSubagents";
import { AcpToolInputs } from "../../core/approvalRequest";
import type { RuntimeMode } from "../../../../features/sessions/model/session";
import { AcpClient, type AcpHandlers } from "../../core/acp";
import {
  killChild,
  resolveGrokBinary,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import { mayContinueGrok, noteGrokAccess } from "./grokAccess";
import {
  AUTH_HELP,
  GROK_ASK_FIRST,
  askQuestionResponse,
  askQuestionsFromAcp,
  asRecord,
  contextWindowFromSetup,
  currentModelId,
  eventsFromAcpUpdate,
  grokAuthError,
  grokAuthMethodId,
  grokEffort,
  grokPromptBlocks,
  grokSessionMeta,
  grokSessionNewParams,
  grokSpawnArgs,
  permissionOptionId,
  permissionRequestFromAcp,
  pickAutoOption,
  planFromExitPlan,
  sessionIdFromResult,
} from "./grokProtocol";
import type {
  ApprovalDecision,
  CompactContextInput,
  HarnessEvent,
  HarnessSessionInput,
  SendTurnInput,
  SteerTurnInput,
} from "../../core/types";
import { questionPromptTitle, type UserQuestionReply } from "../../../../features/sessions/model/userQuestion";

type PendingQuestion = {
  event: Extract<HarnessEvent, { type: "question.asked" }>;
  resolve: (reply: UserQuestionReply) => void;
};

type Live = {
  subagents: AcpSubagents;
  acp: AcpClient;
  acpSessionId: string;
  cwd: string;
  modelId: string;
  contextWindow?: number;
  muteUpdates: boolean;
  cancelled: boolean;
  fullAccess: boolean;
  /** Grok decides by itself what is safe. Set when the session is opened, so a change needs another process. */
  auto: boolean;
  planning: boolean;
  /** A new session that has not been sent what came before, if anything did. */
  unaware: boolean;
  /** Makes this the chat's session. Until then a failure leaves the chat with its last one, so the note is sent again. */
  bind: () => void;
  runtimeMode: RuntimeMode;
  onEvent: (event: HarnessEvent) => void;
  approvals: Map<number, (decision: ApprovalDecision) => void>;
  toolInputs: AcpToolInputs;
  questions: Map<number, PendingQuestion>;
  /** The one question on screen; the app shows a single question at a time. */
  visibleQuestionId: number | null;
  turns: Promise<void>;
};

type Resume = {
  acpSessionId: string;
  cwd: string;
};

const INIT_TIMEOUT_MS = 12_000;
const AUTH_TIMEOUT_MS = 15_000;
const SESSION_TIMEOUT_MS = 45_000;
const CONTROL_TIMEOUT_MS = 15_000;
/** A prompt fails after this long without a frame, however long it runs. */
const PROMPT_IDLE_TIMEOUT_MS = 30 * 60_000;

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
};

const liveByThread = new Map<string, Live>();
const resumeByThread = new Map<string, Resume>();
const startups = new SessionStartups();

/**
 * Live Grok Build adapter. Spawns `grok agent stdio` and talks ACP.
 * Grok accepts ACP image blocks despite advertising image: false.
 */
export async function sendGrokTurn(input: SendTurnInput): Promise<void> {
  const live = await startups.run(input.sessionId, (startup) =>
    ensureLive(input, startup),
  );
  if (!live) return;

  live.onEvent = input.onEvent;
  live.runtimeMode = input.runtimeMode;
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      try {
        await applyModelSelection(live, input);
        if (live.cancelled) return;
        await prompt(live, input);
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      }
    });
  try {
    await live.turns;
  } catch (error) {
    if (liveByThread.get(input.sessionId) === live) {
      await teardown(input.sessionId);
    }
    throw error;
  }
}

export async function compactGrokContext(
  input: CompactContextInput,
): Promise<void> {
  const live = await startups.run(input.sessionId, async (startup) => {
    const running = liveByThread.get(input.sessionId);
    // One that was opened with more access than the chat has now is not used again.
    const over = running && ((running.fullAccess && input.runtimeMode !== "full-access") || (running.auto && input.runtimeMode === "supervised"));
    return running?.cwd === input.cwd && !over ? running : ensureLive(input, startup, true);
  });
  if (!live) return;

  live.onEvent = input.onEvent;
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      try {
        await live.acp.requestUntilIdle(
          "_x.ai/compact_conversation",
          { sessionId: live.acpSessionId },
          PROMPT_IDLE_TIMEOUT_MS,
          () => live.approvals.size > 0 || live.questions.size > 0,
        );
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      }
    });
  await live.turns;
}

export async function steerGrokTurn(_input: SteerTurnInput): Promise<void> {
  throw new Error("Grok Build does not support steering an in-flight turn");
}

export function respondGrokApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
) {
  liveByThread.get(sessionId)?.approvals.get(requestId)?.(decision);
}

export function respondGrokQuestion(
  sessionId: string,
  requestId: number,
  reply: UserQuestionReply,
) {
  liveByThread.get(sessionId)?.questions.get(requestId)?.resolve(reply);
}

export async function cancelGrokTurn(sessionId: string): Promise<void> {
  startups.stop(sessionId);
  const live = liveByThread.get(sessionId);
  if (!live) return;
  live.cancelled = true;
  live.muteUpdates = true;
  for (const [, resolve] of live.approvals) resolve("deny");
  live.approvals.clear();
  for (const [, pending] of live.questions)
    pending.resolve({ kind: "skipped" });
  live.questions.clear();
  await live.acp
    .notify("session/cancel", { sessionId: live.acpSessionId })
    .catch(() => undefined);
  live.acp.rejectPending(new Error("cancelled"));
}

export async function stopGrokSession(sessionId: string): Promise<void> {
  startups.stop(sessionId);
  await teardown(sessionId);
}

/** Ends the child without stopping the start-up that asked for it. */
async function teardown(sessionId: string): Promise<void> {
  const live = liveByThread.get(sessionId);
  liveByThread.delete(sessionId);
  if (live) {
    live.muteUpdates = true;
    for (const [, resolve] of live.approvals) resolve("deny");
    live.approvals.clear();
    for (const [, pending] of live.questions)
    pending.resolve({ kind: "skipped" });
    live.questions.clear();
  }
  live?.acp.close();
  unwatchChild(sessionId);
  await killChild(sessionId).catch(() => undefined);
}

export async function forgetGrokSession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  await stopGrokSession(sessionId);
}

export function bindGrokSession(
  threadId: string,
  acpSessionId: string,
  cwd: string,
): void {
  const sessionId = acpSessionId.trim();
  if (!threadId || !sessionId || !cwd.trim()) return;
  resumeByThread.set(threadId, { acpSessionId: sessionId, cwd });
}

async function ensureLive(
  input: HarnessSessionInput,
  startup: SessionStartup,
  /** Only the session there is will do: a new one has nothing to compact. */
  continuing = false,
): Promise<Live> {
  const wantPlanning = input.intent === "plan";
  // A plan runs in Grok's plan mode, whatever the chat's mode is.
  const openMode = wantPlanning ? "supervised" : input.runtimeMode;
  const wantFullAccess = openMode === "full-access";
  const wantAuto = openMode === "auto";
  const existing = liveByThread.get(input.sessionId);
  if (
    existing &&
    existing.cwd === input.cwd &&
    existing.fullAccess === wantFullAccess &&
    existing.auto === wantAuto &&
    existing.planning === wantPlanning
  ) {
    existing.onEvent = input.onEvent;
    existing.runtimeMode = input.runtimeMode;
    return existing;
  }
  const resume = resumeByThread.get(input.sessionId);
  const accessKept = resume != null && !mayContinueGrok(resume.acpSessionId, openMode);
  if (accessKept && continuing)
    throw new Error("Grok Build starts a new session with your next message, because the access of this chat changed. There is nothing to compact.");
  if (existing) {
    await teardown(input.sessionId);
  }

  const canLoad = resume != null && resume.cwd === input.cwd && !accessKept;
  if (resume && resume.cwd !== input.cwd) {
    resumeByThread.delete(input.sessionId);
  }

  const { path } = await resolveGrokBinary();
  startup.throwIfStopped();
  const handlers: AcpHandlers = {};
  const acp = new AcpClient(input.sessionId, handlers);
  // Fails whatever start-up request is in flight at once.
  startup.onStop(() => acp.close(new Error("Grok Build session stopped")));
  const liveRef: { current: Live | null } = { current: null };
  const muteGate = { current: false };

  handlers.onNotification = (method, params) => {
    if (muteGate.current) return;
    const live = liveRef.current;
    if (!live || live.muteUpdates) return;
    handleNotification(live, method, params);
  };
  handlers.onRequest = (id, method, params) => {
    const live = liveRef.current;
    if (!live) {
      void acp
        .respondError(id, {
          code: -32601,
          message: `Method not found: ${method}`,
        })
        .catch(() => undefined);
      return;
    }
    void handleRequest(live, id, method, params);
  };

  const emit = (event: HarnessEvent) => {
    (liveRef.current?.onEvent ?? input.onEvent)(event);
  };

  watchChild(
    input.sessionId,
    (line) => acp.pushLine(line),
    (code) => {
      acp.close(new Error("Grok Build exited"));
      liveByThread.delete(input.sessionId);
      emit({ type: "session.ended", code });
    },
    (line) => {
      console.debug("[ante] grok stderr", line);
      if (/not authenticated|Authentication required|XAI_API_KEY/i.test(line)) {
        // A log line, not the turn's outcome: a real failure rejects the request.
        emit({
          type: "status",
          key: "harness-auth",
          text: `${line.trim()}\n\n${AUTH_HELP}`,
        });
      }
    },
  );

  await spawnChild(
    input.sessionId,
    path,
    grokSpawnArgs({
      model: input.model,
      effort: grokEffort(input.modelSettings),
      fullAccess: wantFullAccess,
      plan: wantPlanning,
    }),
    input.cwd,
    undefined,
    "grok",
  );

  try {
    let init: unknown;
    try {
      init = await acp.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: CLIENT_CAPABILITIES,
          clientInfo: { name: "ante-desktop", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );
    } catch (error) {
      throw grokAuthError(error);
    }

    const methodId = grokAuthMethodId(init);
    if (methodId) {
      await acp
        .request(
          "authenticate",
          { methodId, _meta: { headless: true } },
          AUTH_TIMEOUT_MS,
        )
        .catch((error: unknown) => {
          console.debug("[ante] grok authenticate", error);
        });
    }

    let setup: unknown;
    let acpSessionId: string | undefined;
    let didLoad = false;

    if (canLoad && resume) {
      noteGrokAccess(resume.acpSessionId, openMode);
      try {
        setup = await acp.request(
          "session/resume",
          { sessionId: resume.acpSessionId, ...grokSessionMeta(openMode) },
          SESSION_TIMEOUT_MS,
        );
        acpSessionId = sessionIdFromResult(setup) ?? resume.acpSessionId;
        didLoad = true;
      } catch {
        muteGate.current = true;
        try {
          setup = await acp.request(
            "session/load",
            {
              sessionId: resume.acpSessionId,
              cwd: input.cwd,
              mcpServers: [],
              ...grokSessionMeta(openMode),
            },
            SESSION_TIMEOUT_MS,
          );
          acpSessionId = sessionIdFromResult(setup) ?? resume.acpSessionId;
          didLoad = true;
        } catch (error) {
          resumeLost("Grok Build", error, input.onEvent);
          setup = undefined;
          acpSessionId = undefined;
          didLoad = false;
        } finally {
          muteGate.current = false;
        }
      }
    }

    if (accessKept)
      input.onEvent({
        type: "status",
        text: `Grok Build starts a new session, so that it keeps no access this chat had before.${"freshText" in input ? " It gets a note of the conversation so far." : ""}`,
      });
    if (!acpSessionId) {
      try {
        setup = await acp.request(
          "session/new",
          grokSessionNewParams(input.cwd, openMode),
          SESSION_TIMEOUT_MS,
        );
      } catch (error) {
        throw grokAuthError(error);
      }
      acpSessionId = sessionIdFromResult(setup);
    }
    if (!acpSessionId)
      throw new Error("Grok Build did not return a session id");
    noteGrokAccess(acpSessionId, openMode);
    // The person's own Grok settings can open a session in Auto. Before the first prompt. When it cannot be sent, the turn fails and nothing runs.
    if (!wantPlanning && !wantFullAccess && !wantAuto) await acp.notify(GROK_ASK_FIRST.method, GROK_ASK_FIRST.params);

    const boundId = acpSessionId;
    let bound = false;
    const live: Live = {
      unaware: !didLoad,
      bind: () => {
        live.unaware = false;
        if (bound) return;
        bound = true;
        resumeByThread.set(input.sessionId, { acpSessionId: boundId, cwd: input.cwd });
        live.onEvent({ type: "session.providerBound", providerSessionId: boundId });
      },
      subagents: new AcpSubagents(),
      acp,
      acpSessionId,
      cwd: input.cwd,
      modelId: currentModelId(setup) ?? nativeModelId(input.model),
      contextWindow:
        contextWindowFromSetup(setup) ?? contextWindowFromSetup(init),
      muteUpdates: didLoad,
      cancelled: false,
      fullAccess: wantFullAccess,
      auto: wantAuto,
      planning: wantPlanning,
      runtimeMode: input.runtimeMode,
      onEvent: input.onEvent,
      approvals: new Map(),
      toolInputs: new AcpToolInputs(),
      questions: new Map(),
      visibleQuestionId: null,
      turns: Promise.resolve(),
    };
    liveRef.current = live;
    liveByThread.set(input.sessionId, live);
    if (didLoad || !resume) live.bind();
    live.onEvent({ type: "session.started" });
    return live;
  } catch (error) {
    acp.close(error instanceof Error ? error : new Error(String(error)));
    await teardown(input.sessionId);
    throw error;
  }
}

async function applyModelSelection(
  live: Live,
  input: HarnessSessionInput,
): Promise<void> {
  const base = nativeModelId(input.model);
  if (base && base !== live.modelId) {
    await live.acp
      .request(
        "session/set_model",
        { sessionId: live.acpSessionId, modelId: base },
        CONTROL_TIMEOUT_MS,
      )
      .then(() => {
        live.modelId = base;
      })
      .catch((error: unknown) => {
        ignoreUnsupportedControl("set_model", error);
      });
  }

  const effort = grokEffort(input.modelSettings);
  if (!effort) return;
  await live.acp
    .request(
      "session/set_mode",
      { sessionId: live.acpSessionId, modeId: effort },
      CONTROL_TIMEOUT_MS,
    )
    .catch((error: unknown) => {
      ignoreUnsupportedControl("set_mode", error);
    });
}

async function prompt(live: Live, input: SendTurnInput): Promise<void> {
  try {
    const text = live.unaware && input.freshText !== undefined ? input.freshText : input.text;
    const blocks = grokPromptBlocks(text, input.attachments);
    if (blocks.length === 0) return;
    await live.acp.requestUntilIdle(
      "session/prompt",
      {
        sessionId: live.acpSessionId,
        prompt: blocks,
      },
      PROMPT_IDLE_TIMEOUT_MS,
      () => live.approvals.size > 0 || live.questions.size > 0,
    );
    if (live.cancelled) return;
    live.bind();
    live.onEvent({ type: "message.completed" });
    live.onEvent({ type: "reasoning.completed" });
  } catch (error) {
    if (live.cancelled) return;
    const detail = error instanceof Error ? error.message : String(error);
    live.onEvent({
      type: "session.error",
      message: /auth|login|credential|api key|XAI_API_KEY/i.test(detail)
        ? `${detail.trim()}\n\n${AUTH_HELP}`
        : detail,
    });
    throw error;
  }
}

function ignoreUnsupportedControl(method: string, error: unknown): void {
  console.debug(`[ante] grok ${method} failed`, error);
  const detail = error instanceof Error ? error.message : String(error);
  if (/timed out|not running|exited|closed|pipe/i.test(detail)) throw error;
}

function handleNotification(live: Live, method: string, params: unknown) {
  const updateParams =
    method === "session/update"
      ? params
      : method === "_x.ai/session_notification" ||
          method === "x.ai/session_notification"
        ? unwrapSessionNotification(params)
        : null;
  if (!updateParams) return;
  live.toolInputs.observe(updateParams);
  for (const event of live.subagents.route(updateParams, eventsFromAcpUpdate(updateParams))) {
    // It has read the message, and the note with it.
    if (/^(message|reasoning|tool)\./.test(event.type)) live.bind();
    if (
      event.type === "context" &&
      event.window == null &&
      live.contextWindow
    ) {
      live.onEvent({ ...event, window: live.contextWindow });
    } else {
      live.onEvent(event);
    }
  }
}

function unwrapSessionNotification(params: unknown): unknown {
  const rec = asRecord(params);
  if (!rec) return params;
  if (rec.update != null || rec.sessionUpdate != null) return rec;
  const nested = asRecord(rec.notification) ?? asRecord(rec.payload);
  return nested ?? rec;
}

async function handleRequest(
  live: Live,
  id: number,
  method: string,
  params: unknown,
) {
  if (method === "session/request_permission") {
    await handlePermission(live, id, params);
    return;
  }
  if (
    method === "_x.ai/ask_user_question" ||
    method === "x.ai/ask_user_question"
  ) {
    await handleAskQuestion(live, id, params);
    return;
  }
  if (method === "_x.ai/exit_plan_mode" || method === "x.ai/exit_plan_mode") {
    const plan = planFromExitPlan(params);
    if (plan) live.onEvent({ type: "plan", text: plan });
    await live.acp
      // End the provider-owned plan turn without approving implementation.
      // Ante Desktop's separate Build turn is the only approval boundary.
      .respond(id, { outcome: "abandoned" })
      .catch(() => undefined);
    return;
  }
  await live.acp
    .respondError(id, {
      code: -32601,
      message: `Method not found: ${method}`,
    })
    .catch(() => undefined);
}

async function handlePermission(live: Live, id: number, params: unknown) {
  const request = permissionRequestFromAcp(params);
  if (request.callId) {
    live.onEvent({
      type: "tool.updated",
      callId: request.callId,
      title: request.title,
      kind: request.kind,
      preview: request.preview,
    });
  }

  if (live.planning) {
    const readOnly = request.kind === "read" || request.kind === "search";
    const optionId = permissionOptionId(
      readOnly ? "allow" : "deny",
      request.optionIds,
    );
    await live.acp.respond(id, {
      outcome: { outcome: "selected", optionId },
    });
    return;
  }

  const auto = pickAutoOption(
    live.runtimeMode,
    request.kind,
    request.optionIds,
  );
  const editing = live.runtimeMode === "auto-accept-edits" && request.kind?.toLowerCase() === "edit";
  const answer = !auto ? null : editing ? await acpEditDecision(live, id, params) : "allow";
  if (answer) {
    await live.acp.respond(id, {
      outcome: { outcome: "selected", optionId: permissionOptionId(answer, request.optionIds) },
    });
    return;
  }

  live.onEvent({
    type: "approval.requested",
    requestId: id,
    title: request.title,
    kind: request.kind,
    callId: request.callId,
    preview: request.preview,
    request: live.toolInputs.request(params, { kind: request.kind, changed: () => live.approvals.get(id)?.("deny") }),
  });

  const decision = await new Promise<ApprovalDecision>((resolve) => {
    live.approvals.set(id, resolve);
  });
  live.approvals.delete(id);
  live.onEvent({ type: "approval.resolved", requestId: id, decision });

  await live.acp.respond(id, {
    outcome: {
      outcome: "selected",
      optionId: permissionOptionId(decision, request.optionIds),
    },
  });
}

/** Questions can arrive together; show the next once the one on screen is answered. */
function showNextQuestion(live: Live): void {
  if (live.muteUpdates || live.cancelled) return;
  if (
    live.visibleQuestionId !== null &&
    live.questions.has(live.visibleQuestionId)
  )
    return;
  const next = live.questions.entries().next().value;
  live.visibleQuestionId = next?.[0] ?? null;
  if (next) live.onEvent(next[1].event);
}

async function handleAskQuestion(live: Live, id: number, params: unknown) {
  const questions = askQuestionsFromAcp(params);
  const reply = await new Promise<UserQuestionReply>((resolve) => {
    live.questions.set(id, {
      resolve,
      event: {
        type: "question.asked",
        requestId: id,
        title: questionPromptTitle(questions),
        questions,
      },
    });
    showNextQuestion(live);
  });
  live.questions.delete(id);
  live.onEvent({
    type: "question.resolved",
    requestId: id,
    decision: reply.kind,
  });
  showNextQuestion(live);

  await live.acp
    .respond(id, askQuestionResponse(reply, questions))
    .catch(() => undefined);
}
