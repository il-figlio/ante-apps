/**
 * ACP surface for the ante-desktop runner (docs/ante/PRD.md).
 *
 * Presents the host engine as an Agent Client Protocol agent over stdio, so
 * any ACP client (T3 Code, Zed, …) gets plain sessions. Ante-specific
 * features ride on ACP's extension points under the `dev.antigma` namespace:
 *
 *   initialize → agentCapabilities._meta["dev.antigma/v1"] advertises them
 *   _dev.antigma/v1/runGroup.create   request: start a Parallel group
 *   _dev.antigma/v1/runGroup.get|list|cancel|archive   persistent groups
 *   _dev.antigma/v1/member.state      notification: member lifecycle
 *
 * A client that does not know the extensions still sees each member as an
 * ordinary session (its session/update notifications carry its sessionId).
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, realpathSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { visible } from "../src/features/mobile/model/phoneToolApprovals";
import { allowLabel, approvalRequestText } from "../src/features/sessions/model/approvalRequest";
import { createHostWorktree } from "./git-worktrees";
import type { EngineObservation, HostEngine } from "./engine";
import type { HarnessEvent } from "../src/integrations/harness/core/types";
import type { RemoteProvider } from "../src/features/connections/model/protocol";
import { DEFAULT_MODEL_ID } from "../src/features/sessions/model/models";
import type { Block, RuntimeMode } from "../src/features/sessions/model/session";
import {
  ACTIVE_STATES,
  RunGroupStore,
  removeMemberWorktrees,
  type MemberState,
  type RunGroup,
} from "./run-groups";

export type { MemberState };

export const ANTIGMA_EXT = "dev.antigma/v1";
export const EXT = {
  runGroupCreate: "_dev.antigma/v1/runGroup.create",
  runGroupGet: "_dev.antigma/v1/runGroup.get",
  runGroupList: "_dev.antigma/v1/runGroup.list",
  runGroupCancel: "_dev.antigma/v1/runGroup.cancel",
  runGroupArchive: "_dev.antigma/v1/runGroup.archive",
  memberState: "_dev.antigma/v1/member.state",
} as const;

type RunGroupMemberInput = {
  harness?: RemoteProvider;
  model?: string;
  runtimeMode?: RuntimeMode;
};
type RunGroupCreateParams = {
  cwd: string;
  prompt: string;
  mode: "parallel";
  members: RunGroupMemberInput[];
  /** Max members running at once; the rest start as `queued`. */
  concurrency?: number;
};

type Options = {
  engine: HostEngine;
  available: RemoteProvider[];
  version: string;
  harness?: RemoteProvider;
  model?: string;
  runtimeMode?: RuntimeMode;
};

const toolKind = (kind?: string): acp.ToolKind => {
  switch (kind) {
    case "read":
    case "edit":
    case "delete":
    case "move":
    case "search":
    case "execute":
    case "think":
    case "fetch":
      return kind;
    case "command":
    case "bash":
    case "shell":
      return "execute";
    case "write":
    case "patch":
      return "edit";
    case "web":
      return "fetch";
    default:
      return "other";
  }
};

const toolStatus = (status?: string): acp.ToolCallStatus => {
  if (!status) return "in_progress";
  if (/fail|error|denied|cancel/i.test(status)) return "failed";
  if (/complete|done|success|finished/i.test(status)) return "completed";
  if (/pending|queued/i.test(status)) return "pending";
  return "in_progress";
};

/** Map one harness event to ACP session updates (empty when ACP has no peer). */
export function toSessionUpdates(event: HarnessEvent): acp.SessionUpdate[] {
  switch (event.type) {
    case "message.delta":
      return [
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.text },
        },
      ];
    case "reasoning.delta":
      return [
        {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: event.text },
        },
      ];
    case "tool.started":
      return [
        {
          sessionUpdate: "tool_call",
          toolCallId: event.callId,
          title: event.title,
          kind: toolKind(event.kind),
          status: toolStatus(event.status),
          ...(event.paths?.length
            ? { locations: event.paths.map((path) => ({ path })) }
            : {}),
        },
      ];
    case "tool.updated":
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: event.callId,
          ...(event.title ? { title: event.title } : {}),
          ...(event.kind ? { kind: toolKind(event.kind) } : {}),
          ...(event.status ? { status: toolStatus(event.status) } : {}),
          ...(event.detail
            ? {
                content: [
                  {
                    type: "content" as const,
                    content: { type: "text" as const, text: event.detail },
                  },
                ],
              }
            : {}),
        },
      ];
    case "tasks.updated":
      return [
        {
          sessionUpdate: "plan",
          entries: event.items.map((item) => ({
            content: item.text,
            priority: "medium" as const,
            status:
              item.status === "cancelled" ? ("completed" as const) : item.status,
          })),
        },
      ];
    case "session.error":
      return [
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `\n\n_Error: ${event.message}_\n` },
        },
      ];
    default:
      return [];
  }
}

const promptText = (blocks: acp.ContentBlock[]): string =>
  blocks
    .map((block) =>
      block.type === "text"
        ? block.text
        : block.type === "resource_link"
          ? `@${block.uri}`
          : "",
    )
    .filter(Boolean)
    .join("\n");

/** Replay one stored transcript block as ACP session updates (session/load). */
export function blockToUpdates(block: Block): acp.SessionUpdate[] {
  const text = (sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk") =>
    block.text ? [{ sessionUpdate, content: { type: "text" as const, text: block.text } }] : [];
  switch (block.role) {
    case "user":
      return text("user_message_chunk");
    case "assistant":
      return text("agent_message_chunk");
    case "reasoning":
      return text("agent_thought_chunk");
    case "tool": {
      const callId = block.tool?.callId ?? block.id;
      return [
        ...toSessionUpdates({
          type: "tool.started",
          callId,
          title: block.tool?.title ?? block.text ?? "Tool",
          kind: block.tool?.kind,
          status: block.tool?.status ?? "completed",
          paths: block.tool?.paths,
        }),
        ...(block.tool?.detail
          ? toSessionUpdates({ type: "tool.updated", callId, detail: block.tool.detail })
          : []),
      ];
    }
    default:
      return [];
  }
}

type Conn = {
  client: acp.AgentContext;
  sessions: Set<string>;
  groups: Set<string>;
  closed: boolean;
};

type PendingApproval = {
  sessionId: string;
  runId: string;
  event: Extract<HarnessEvent, { type: "approval.requested" }>;
  offeredTo?: Conn;
};

type Settled = Extract<EngineObservation, { kind: "settled" }>;

export type AcpRunner = {
  /** Serve one ACP client on this stream; resolves when it disconnects. */
  connect(stream: acp.Stream): Promise<void>;
  /** Clients attached right now. */
  readonly connections: number;
  /** Turns the runner is driving right now. */
  readonly activeTurns: number;
  close(): void;
};

/**
 * The shared runner: one engine, many ACP clients. Session output is
 * broadcast to every client attached to that session. An approval goes to
 * exactly one attached client (the one that sent the prompt, while it is
 * connected); with nobody attached it waits and is offered to the next
 * client that loads the session. Turns and run groups belong to the runner,
 * not to a connection, so they survive client disconnects.
 */
export function createAcpRunner(options: Options): AcpRunner {
  const { engine } = options;
  const defaultHarness: RemoteProvider | undefined =
    options.harness ??
    (options.available.includes("claude") ? "claude" : options.available[0]);
  const defaultMode: RuntimeMode = options.runtimeMode ?? "supervised";
  const groups = new RunGroupStore(engine.store.db);
  const recovered = groups.recover();
  if (recovered) console.error(`ante-runner: settled ${recovered} run group(s) left by a previous runner`);

  const conns = new Set<Conn>();
  const owners = new Map<string, Conn>();
  const approvals = new Map<string, PendingApproval>();
  const waiters = new Map<string, (settled: Settled) => void>();
  const activeMembers = new Map<string, { groupId: string; memberId: string; working: boolean }>();
  const schedulers = new Map<string, { cancelled: boolean }>();

  const command = (body: Record<string, unknown>) =>
    engine.command({ commandId: randomUUID(), ...body });
  const live = (conn: Conn) => !conn.closed;
  const attached = (sessionId: string) =>
    [...conns].filter((conn) => live(conn) && conn.sessions.has(sessionId));
  const notify = (conn: Conn, method: string, params: unknown) =>
    void conn.client.notify(method, params).catch(() => {});

  // ── approvals ──────────────────────────────────────────────────────────
  const approvalKey = (sessionId: string, requestId: number) => `${sessionId}:${requestId}`;

  function decide(key: string, decision: "allow" | "deny") {
    const pending = approvals.get(key);
    if (!pending) return;
    approvals.delete(key);
    try {
      command({
        type: "approve",
        sessionId: pending.sessionId,
        runId: pending.runId,
        requestId: pending.event.requestId,
        decision,
      });
    } catch {
      /* the turn already settled */
    }
  }

  function offer(key: string) {
    const pending = approvals.get(key);
    if (!pending || (pending.offeredTo && live(pending.offeredTo))) return;
    const candidates = attached(pending.sessionId);
    const owner = owners.get(pending.sessionId);
    const target = owner && candidates.includes(owner) ? owner : candidates[0];
    pending.offeredTo = target;
    if (!target) return; // waits for the next client that attaches
    const { event, sessionId } = pending;
    target.client
      .request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: event.callId ?? `approval-${event.requestId}`,
          title: event.title,
          kind: toolKind(event.kind),
          // The title alone may not say everything that would run.
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: event.request
                  ? `${visible(event.request.tool)}\n${approvalRequestText(event.request)}`
                  : "The agent did not say in full what this would do.",
              },
            },
          ],
          ...(event.request ? { rawInput: event.request.args } : {}),
        },
        options: [
          { optionId: "allow", name: allowLabel(event.request), kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      })
      .then(
        (response) =>
          decide(
            key,
            response.outcome.outcome === "selected" && response.outcome.optionId === "allow"
              ? "allow"
              : "deny",
          ),
        () => {
          if (approvals.get(key) !== pending || pending.offeredTo !== target) return;
          // The client went away without answering: offer it to someone else.
          if (!live(target)) {
            pending.offeredTo = undefined;
            offer(key);
          } else decide(key, "deny");
        },
      );
  }

  function attach(conn: Conn, sessionId: string) {
    conn.sessions.add(sessionId);
    for (const [key, pending] of approvals)
      if (pending.sessionId === sessionId) offer(key);
  }

  // ── engine fan-out ─────────────────────────────────────────────────────
  const unobserve = engine.observe((observation) => {
    if (observation.kind === "settled") {
      waiters.get(observation.runId)?.(observation);
      waiters.delete(observation.runId);
      return;
    }
    const { sessionId, runId, event } = observation;
    for (const update of toSessionUpdates(event))
      for (const conn of attached(sessionId))
        notify(conn, acp.methods.client.session.update, { sessionId, update });

    const member = activeMembers.get(sessionId);
    if (member) {
      if (!member.working && event.type !== "status") {
        member.working = true;
        setMemberState(member.groupId, member.memberId, "working");
      }
      if (event.type === "approval.requested")
        setMemberState(member.groupId, member.memberId, "needs-you");
      if (event.type === "approval.resolved")
        setMemberState(member.groupId, member.memberId, "working");
    }

    if (event.type === "approval.requested") {
      const key = approvalKey(sessionId, event.requestId);
      approvals.set(key, { sessionId, runId, event });
      offer(key);
    }
    if (event.type === "approval.resolved")
      approvals.delete(approvalKey(sessionId, event.requestId));
    if (event.type === "question.asked")
      // ACP elicitation is unstable; decline rather than hang the turn.
      queueMicrotask(() => {
        try {
          command({ type: "answer", sessionId, runId, requestId: event.requestId, decision: "skipped" });
        } catch {
          /* settled */
        }
      });
  });

  // ── sessions and turns ─────────────────────────────────────────────────
  async function createSession(
    cwd: string,
    member: RunGroupMemberInput = {},
    worktreeCwd?: string,
  ): Promise<{ sessionId: string; harness: RemoteProvider; model: string }> {
    const project = await engine.openProject(cwd);
    const harness = member.harness ?? defaultHarness;
    if (!harness || !options.available.includes(harness))
      throw new Error(`${harness ?? "No provider"} is not available on this runner`);
    const model =
      member.model ??
      (harness === options.harness ? options.model : undefined) ??
      DEFAULT_MODEL_ID[harness];
    if (!model)
      throw new Error(`Set a model for ${harness} (ANTE_RUNNER_MODEL or a model in _meta)`);
    const { sessionId } = command({
      type: "create",
      projectId: project.id,
      harness,
      model,
      runtimeMode: member.runtimeMode ?? defaultMode,
      ...(worktreeCwd ? { worktreeCwd } : {}),
    });
    return { sessionId, harness, model };
  }

  /** Send one turn; resolves when the engine settles it, whoever is attached. */
  function runTurn(
    sessionId: string,
    text: string,
  ): Promise<{ stopReason: acp.StopReason; error?: string }> {
    return new Promise((resolve, reject) => {
      try {
        command({ type: "send", sessionId, text });
        const runId = engine.store.session(sessionId).runId;
        if (!runId) throw new Error("The runner did not start a turn");
        waiters.set(runId, (settled) =>
          resolve({
            stopReason: settled.cancelled ? "cancelled" : "end_turn",
            error: settled.error,
          }),
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  function cancelSession(sessionId: string) {
    const runId = engine.store.session(sessionId).runId;
    if (!runId) return;
    try {
      command({ type: "cancel", sessionId, runId });
    } catch {
      /* already settled */
    }
  }

  // ── run groups ─────────────────────────────────────────────────────────
  function setMemberState(groupId: string, memberId: string, state: MemberState, error?: string) {
    const group = groups.get(groupId);
    const member = group?.members.find((candidate) => candidate.memberId === memberId);
    if (!group || !member || member.state === state) return;
    groups.put({
      ...group,
      members: group.members.map((candidate) =>
        candidate === member
          ? { ...candidate, state, ...(error ? { error } : {}) }
          : candidate,
      ),
    });
    for (const conn of conns)
      if (live(conn) && conn.groups.has(groupId))
        notify(conn, EXT.memberState, {
          groupId,
          memberId,
          state,
          sessionId: member.sessionId,
          ...(error ? { error } : {}),
        });
  }

  function schedule(group: RunGroup) {
    const control = { cancelled: false };
    schedulers.set(group.groupId, control);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= group.members.length) return;
        const member = groups.get(group.groupId)?.members[index];
        if (!member || control.cancelled || member.state !== "queued") continue;
        activeMembers.set(member.sessionId, {
          groupId: group.groupId,
          memberId: member.memberId,
          working: false,
        });
        setMemberState(group.groupId, member.memberId, "starting");
        try {
          const result = await runTurn(member.sessionId, group.prompt);
          setMemberState(
            group.groupId,
            member.memberId,
            result.stopReason === "cancelled" ? "stopped" : result.error ? "failed" : "done",
            result.error,
          );
        } catch (error) {
          setMemberState(
            group.groupId,
            member.memberId,
            "failed",
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          activeMembers.delete(member.sessionId);
        }
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(group.concurrency, group.members.length) }, worker),
    ).finally(() => schedulers.delete(group.groupId));
  }

  function requireGroup(groupId: unknown): RunGroup {
    const group = typeof groupId === "string" ? groups.get(groupId) : undefined;
    if (!group) throw acp.RequestError.invalidParams(undefined, "Unknown run group");
    return group;
  }

  function watchGroup(conn: Conn, group: RunGroup) {
    conn.groups.add(group.groupId);
    for (const member of group.members) attach(conn, member.sessionId);
  }

  // ── per-connection ACP surface ─────────────────────────────────────────
  function buildApp(conn: Conn) {
    const app = acp.agent({ name: "ante-runner" });

    app.onRequest(acp.methods.agent.initialize, ({ params }) => ({
      protocolVersion: Math.min(params.protocolVersion, acp.PROTOCOL_VERSION),
      agentInfo: { name: "ante-runner", title: "Ante runner", version: options.version },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {},
        sessionCapabilities: { list: {} },
        _meta: {
          [ANTIGMA_EXT]: {
            version: 1,
            methods: Object.values(EXT).filter((method) => method !== EXT.memberState),
            notifications: [EXT.memberState],
            modes: ["parallel"],
            providers: options.available,
            sessionMeta: ["harness", "model", "runtimeMode"],
          },
        },
      },
      authMethods: [],
    }));

    app.onRequest(acp.methods.agent.authenticate, () => ({}));

    app.onRequest(acp.methods.agent.session.new, async ({ params }) => {
      const meta = (params._meta?.[ANTIGMA_EXT] ?? {}) as RunGroupMemberInput;
      const { sessionId } = await createSession(params.cwd, meta);
      attach(conn, sessionId);
      return { sessionId };
    });

    app.onRequest(acp.methods.agent.session.list, ({ params }) => {
      const cwd = params.cwd ? canonical(params.cwd) : undefined;
      const sessions = engine.store
        .sessions()
        .filter((value) => !value.archived && (!cwd || canonical(value.session.cwd) === cwd))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200);
      return {
        sessions: sessions.map((value) => ({
          sessionId: value.session.id,
          cwd: value.session.cwd,
          title: value.session.title,
          updatedAt: new Date(value.updatedAt).toISOString(),
          _meta: {
            [ANTIGMA_EXT]: {
              harness: value.session.harness,
              model: value.session.model,
              status: value.status,
            },
          },
        })),
      };
    });

    app.onRequest(acp.methods.agent.session.load, async ({ params }) => {
      let value;
      try {
        value = engine.store.session(params.sessionId);
      } catch {
        throw acp.RequestError.resourceNotFound(params.sessionId);
      }
      for (const block of value.session.blocks)
        for (const update of blockToUpdates(block))
          await conn.client
            .notify(acp.methods.client.session.update, { sessionId: params.sessionId, update })
            .catch(() => {});
      attach(conn, params.sessionId);
      return {};
    });

    app.onRequest(acp.methods.agent.session.prompt, async ({ params }) => {
      const text = promptText(params.prompt);
      if (!text.trim()) throw new Error("Send a text prompt");
      owners.set(params.sessionId, conn);
      attach(conn, params.sessionId);
      const { stopReason } = await runTurn(params.sessionId, text);
      return { stopReason };
    });

    app.onNotification(acp.methods.agent.session.cancel, ({ params }) =>
      cancelSession(params.sessionId),
    );

    app.onRequest<RunGroupCreateParams, unknown>(
      EXT.runGroupCreate,
      (raw) => {
        const value = raw as Partial<RunGroupCreateParams> | undefined;
        if (
          !value ||
          typeof value.cwd !== "string" ||
          typeof value.prompt !== "string" ||
          value.mode !== "parallel" ||
          !Array.isArray(value.members) ||
          value.members.length < 1 ||
          value.members.length > 6
        )
          throw new Error("Invalid runGroup.create params");
        return value as RunGroupCreateParams;
      },
      async ({ params }) => {
        const groupId = randomUUID();
        const members: RunGroup["members"] = [];
        for (let index = 0; index < params.members.length; index++) {
          const branch = `ante/${groupId.slice(0, 8)}-${index + 1}`;
          const tree = await createHostWorktree(params.cwd, branch, "HEAD", false);
          const created = await createSession(params.cwd, params.members[index], tree.path);
          members.push({
            memberId: `m${index + 1}`,
            sessionId: created.sessionId,
            harness: created.harness,
            model: created.model,
            worktree: tree.path,
            branch,
            state: "queued",
          });
        }
        const now = Date.now();
        const group = groups.put({
          groupId,
          cwd: canonical(params.cwd),
          prompt: params.prompt,
          mode: "parallel",
          concurrency: Math.max(1, Math.min(params.concurrency ?? 3, 6)),
          createdAt: now,
          updatedAt: now,
          archived: false,
          members,
        });
        watchGroup(conn, group);
        for (const member of members)
          notify(conn, EXT.memberState, {
            groupId,
            memberId: member.memberId,
            state: "queued",
            sessionId: member.sessionId,
          });
        schedule(group);
        return group;
      },
    );

    app.onRequest<{ groupId: string; subscribe?: boolean }, unknown>(
      EXT.runGroupGet,
      (raw) => raw as { groupId: string; subscribe?: boolean },
      ({ params }) => {
        const group = requireGroup(params?.groupId);
        if (params.subscribe !== false) watchGroup(conn, group);
        return group;
      },
    );

    app.onRequest<{ cwd?: string; includeArchived?: boolean }, unknown>(
      EXT.runGroupList,
      (raw) => (raw ?? {}) as { cwd?: string; includeArchived?: boolean },
      ({ params }) => ({
        groups: groups.list({ ...params, ...(params.cwd ? { cwd: canonical(params.cwd) } : {}) }),
      }),
    );

    app.onRequest<{ groupId: string }, unknown>(
      EXT.runGroupCancel,
      (raw) => raw as { groupId: string },
      ({ params }) => {
        const group = requireGroup(params?.groupId);
        const control = schedulers.get(group.groupId);
        if (control) control.cancelled = true;
        for (const member of group.members) {
          if (member.state === "queued")
            setMemberState(group.groupId, member.memberId, "stopped", "Cancelled before it started");
          else if (ACTIVE_STATES.has(member.state)) cancelSession(member.sessionId);
        }
        return groups.get(group.groupId);
      },
    );

    app.onRequest<{ groupId: string; keep?: string[]; discard?: boolean }, unknown>(
      EXT.runGroupArchive,
      (raw) => raw as { groupId: string; keep?: string[]; discard?: boolean },
      async ({ params }) => {
        const group = requireGroup(params?.groupId);
        if (group.members.some((member) => ACTIVE_STATES.has(member.state)))
          throw acp.RequestError.invalidRequest(undefined, "Cancel or finish the group before archiving it");
        const worktrees = await removeMemberWorktrees(group, {
          keep: params.keep,
          discard: params.discard === true,
        });
        const removed = new Set(
          worktrees.filter((tree) => tree.outcome === "removed").map((tree) => tree.memberId),
        );
        const saved = groups.put({
          ...group,
          archived: true,
          members: group.members.map((member) =>
            removed.has(member.memberId) ? { ...member, removed: true } : member,
          ),
        });
        return { group: saved, worktrees };
      },
    );

    return app;
  }

  return {
    async connect(stream) {
      const conn: Conn = {
        client: undefined as unknown as acp.AgentContext,
        sessions: new Set(),
        groups: new Set(),
        closed: false,
      };
      const connection = buildApp(conn).connect(stream);
      conn.client = connection.client;
      conns.add(conn);
      try {
        await connection.closed;
      } finally {
        conn.closed = true;
        conns.delete(conn);
        for (const [sessionId, owner] of owners) if (owner === conn) owners.delete(sessionId);
        for (const [key, pending] of approvals)
          if (pending.offeredTo === conn) {
            pending.offeredTo = undefined;
            offer(key);
          }
      }
    },
    get connections() {
      return conns.size;
    },
    get activeTurns() {
      return waiters.size;
    },
    close() {
      unobserve();
    },
  };
}

/** Compare paths the way the engine stores them (macOS /var → /private/var). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const stdioStream = () =>
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );

const socketStream = (socket: Socket) =>
  acp.ndJsonStream(
    Writable.toWeb(socket) as WritableStream<Uint8Array>,
    Readable.toWeb(socket) as ReadableStream<Uint8Array>,
  );

/** Serve one ACP client over this process's stdio (in-process runner). */
export async function serveAcpStdio(options: Options): Promise<void> {
  const runner = createAcpRunner(options);
  try {
    await runner.connect(stdioStream());
  } finally {
    runner.close();
  }
}

/** Serve any number of ACP clients on a Unix socket (owner-only). */
export async function listenAcpSocket(runner: AcpRunner, path: string): Promise<Server> {
  if (existsSync(path)) {
    // Owner lock guarantees no other runner here; a leftover socket is stale.
    unlinkSync(path);
  }
  const server = createServer((socket) => {
    void runner.connect(socketStream(socket)).finally(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  chmodSync(path, 0o600);
  return server;
}

/** Connect to a runner socket; rejects if nothing is listening. */
export function connectAcpSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}
