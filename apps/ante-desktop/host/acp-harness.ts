// Generic ACP harness: drives any agent that speaks the Agent Client Protocol
// over stdio as an Ante HostProvider. Ante plugs in through `ante-acp`.
//
// The engine stops a provider after every turn and resumes it next time from
// the bound provider session. Agents without `session/load` (ante-acp 0.2)
// cannot resume, so `stop` between turns only detaches callbacks and keeps
// the agent process warm. An idle reaper and runner exit clean it up.
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  ApprovalDecision,
  HarnessEvent,
  SendTurnInput,
} from "../src/integrations/harness/core/types";
import type {
  RuntimeMode,
  TaskListItemStatus,
} from "../src/features/sessions/model/session";
import { AcpToolInputs } from "../src/integrations/harness/core/approvalRequest";
import type { HostProvider } from "./providers";

export type AcpLaunch = { command: string; args: string[]; env?: NodeJS.ProcessEnv };

export type AcpHarnessOptions = {
  name: string;
  /** Resolve the agent command; called once per agent process. */
  launch: () => Promise<AcpLaunch>;
  /** Map Ante's runtime mode onto one of the agent's advertised mode ids. */
  modeFor?: (mode: RuntimeMode, available: string[]) => string | undefined;
  /** Keep an idle agent process this long after its last turn. */
  idleMs?: number;
};

type Permission = {
  resolve: (outcome: acp.RequestPermissionResponse) => void;
  options: acp.PermissionOption[];
};

type Agent = {
  child: ChildProcess;
  conn: acp.ClientConnection;
  cwd: string;
  acpSessionId: string;
  modes: string[];
  currentMode?: string;
  onEvent?: (event: HarnessEvent) => void;
  turn: boolean;
  textOpen: boolean;
  thoughtOpen: boolean;
  permissions: Map<number, Permission>;
  toolInputs: AcpToolInputs;
  idle?: ReturnType<typeof setTimeout>;
  exited: Promise<void>;
};

/** One ACP `session/update` → Ante harness events (pure; exported for tests). */
export function fromSessionUpdate(update: acp.SessionUpdate): HarnessEvent[] {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text"
        ? [{ type: "message.delta", text: update.content.text }]
        : [];
    case "agent_thought_chunk":
      return update.content.type === "text"
        ? [{ type: "reasoning.delta", text: update.content.text }]
        : [];
    case "tool_call":
      return [
        {
          type: "tool.started",
          callId: update.toolCallId,
          title: update.title,
          ...(update.kind ? { kind: update.kind } : {}),
          ...(update.status ? { status: update.status } : {}),
          ...paths(update.locations),
        },
      ];
    case "tool_call_update": {
      const detail = contentText(update.content);
      return [
        {
          type: "tool.updated",
          callId: update.toolCallId,
          ...(update.title ? { title: update.title } : {}),
          ...(update.kind ? { kind: update.kind } : {}),
          ...(update.status ? { status: update.status } : {}),
          ...(detail ? { detail } : {}),
          ...paths(update.locations),
        },
      ];
    }
    case "plan":
      return [
        {
          type: "tasks.updated",
          authoritative: true,
          items: update.entries.map((entry) => ({
            text: entry.content,
            status: entry.status as TaskListItemStatus,
          })),
        },
      ];
    default:
      return [];
  }
}

function paths(locations?: acp.ToolCallLocation[] | null) {
  const list = (locations ?? []).map((location) => location.path);
  return list.length ? { paths: list } : {};
}

function contentText(content?: acp.ToolCallContent[] | null): string {
  return (content ?? [])
    .map((item) => {
      if (item.type === "content" && item.content.type === "text")
        return item.content.text;
      if (item.type === "diff") return `${item.path}: edited`;
      if (item.type === "terminal") return `terminal ${item.terminalId}`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Pick the agent option that matches an allow/deny decision. Allow never picks a standing rule. */
export function pickPermissionOption(
  options: acp.PermissionOption[],
  decision: ApprovalDecision,
): string | undefined {
  const order: acp.PermissionOptionKind[] =
    decision === "allow"
      ? ["allow_once"]
      : ["reject_once", "reject_always"];
  for (const kind of order) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) return option.optionId;
  }
  return undefined;
}

export function createAcpHarness(options: AcpHarnessOptions): HostProvider & {
  closeAll(): Promise<void>;
} {
  const agents = new Map<string, Agent>();
  const idleMs = options.idleMs ?? 15 * 60_000;
  let nextRequest = 1;
  process.once("exit", () => {
    for (const agent of agents.values()) agent.child.kill();
  });

  const emit = (agent: Agent, event: HarnessEvent) => agent.onEvent?.(event);

  const closeText = (agent: Agent) => {
    if (agent.textOpen) emit(agent, { type: "message.completed" });
    if (agent.thoughtOpen) emit(agent, { type: "reasoning.completed" });
    agent.textOpen = agent.thoughtOpen = false;
  };

  const kill = async (id: string) => {
    const agent = agents.get(id);
    if (!agent) return;
    agents.delete(id);
    clearTimeout(agent.idle);
    for (const [, permission] of agent.permissions)
      permission.resolve({ outcome: { outcome: "cancelled" } });
    agent.permissions.clear();
    agent.conn.close();
    agent.child.kill();
    await Promise.race([agent.exited, delay(2_000)]);
    if (agent.child.exitCode === null) agent.child.kill("SIGKILL");
  };

  const start = async (id: string, cwd: string): Promise<Agent> => {
    const launch = await options.launch();
    const child = spawn(launch.command, launch.args, {
      cwd,
      env: launch.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_000);
    });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    await spawned;

    let agent: Agent | undefined;
    const conn = acp
      .client({ name: "ante-runner" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        if (!agent?.onEvent) return { outcome: { outcome: "cancelled" as const } };
        const requestId = nextRequest++;
        const current = agent;
        const request = current.toolInputs.request(params, { changed: () => { if (current.permissions.has(requestId)) provider.approve(id, requestId, "deny"); } });
        return new Promise<acp.RequestPermissionResponse>((resolve) => {
          current.permissions.set(requestId, { resolve, options: params.options });
          closeText(current);
          emit(current, {
            type: "approval.requested",
            requestId,
            title: params.toolCall.title ?? "Permission requested",
            ...(params.toolCall.kind ? { kind: params.toolCall.kind } : {}),
            callId: params.toolCall.toolCallId,
            ...(request ? { request } : {}),
          });
        });
      })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (!agent || params.sessionId !== agent.acpSessionId) return;
        agent.toolInputs.observe(params);
        const update = params.update;
        if (update.sessionUpdate !== "agent_message_chunk" && agent.textOpen) {
          emit(agent, { type: "message.completed" });
          agent.textOpen = false;
        }
        if (update.sessionUpdate !== "agent_thought_chunk" && agent.thoughtOpen) {
          emit(agent, { type: "reasoning.completed" });
          agent.thoughtOpen = false;
        }
        if (update.sessionUpdate === "current_mode_update")
          agent.currentMode = update.currentModeId;
        for (const event of fromSessionUpdate(update)) {
          if (event.type === "message.delta") agent.textOpen = true;
          if (event.type === "reasoning.delta") agent.thoughtOpen = true;
          emit(agent, event);
        }
      })
      .connect(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin!),
          Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
        ),
      );

    try {
      const init = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "ante-runner", version: "0" },
      });
      if (init.protocolVersion !== acp.PROTOCOL_VERSION)
        throw new Error(`${options.name} speaks ACP v${init.protocolVersion}`);
      const created = await conn.agent.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      });
      agent = {
        child,
        conn,
        cwd,
        acpSessionId: created.sessionId,
        modes: created.modes?.availableModes.map((mode) => mode.id) ?? [],
        currentMode: created.modes?.currentModeId,
        turn: false,
        textOpen: false,
        thoughtOpen: false,
        permissions: new Map(),
        toolInputs: new AcpToolInputs(),
        exited,
      };
    } catch (error) {
      conn.close();
      child.kill();
      const tail = stderr.trim().split("\n").slice(-3).join(" | ");
      throw new Error(
        `${options.name} failed to start: ${error instanceof Error ? error.message : String(error)}${tail ? ` (${tail})` : ""}`,
      );
    }
    const ready = agent;
    void exited.then(() => {
      if (agents.get(id) === ready) agents.delete(id);
      clearTimeout(ready.idle);
      for (const [, permission] of ready.permissions)
        permission.resolve({ outcome: { outcome: "cancelled" } });
    });
    agents.set(id, ready);
    return ready;
  };

  const provider: HostProvider & { closeAll(): Promise<void> } = {
    async send(input: SendTurnInput) {
      let agent = agents.get(input.sessionId);
      if (agent && (agent.cwd !== input.cwd || agent.turn)) {
        await kill(input.sessionId);
        agent = undefined;
      }
      const fresh = !agent;
      agent ??= await start(input.sessionId, input.cwd);
      clearTimeout(agent.idle);
      agent.onEvent = input.onEvent;
      agent.turn = true;
      try {
        if (fresh)
          input.onEvent({
            type: "session.providerBound",
            providerSessionId: agent.acpSessionId,
          });
        const mode = options.modeFor?.(input.runtimeMode, agent.modes);
        if (mode && mode !== agent.currentMode) {
          await agent.conn.agent.request(acp.methods.agent.session.setMode, {
            sessionId: agent.acpSessionId,
            modeId: mode,
          });
          agent.currentMode = mode;
        }
        const prompt: acp.ContentBlock[] = [{ type: "text", text: input.text }];
        for (const file of input.attachments ?? []) {
          if (file.data && file.mimeType.startsWith("image/"))
            prompt.push({ type: "image", data: file.data, mimeType: file.mimeType });
          else if (file.path)
            prompt.push({
              type: "resource_link",
              uri: `file://${file.path}`,
              name: file.name,
              mimeType: file.mimeType,
            });
        }
        const exited = agent.exited.then(() => {
          throw new Error(`${options.name} exited during the turn`);
        });
        const result = agent.conn.agent.request(acp.methods.agent.session.prompt, {
          sessionId: agent.acpSessionId,
          prompt,
        });
        input.onAccepted?.();
        const response = await Promise.race([result, exited]);
        closeText(agent);
        if (response.stopReason === "refusal")
          input.onEvent({ type: "session.error", message: `${options.name} refused the turn` });
      } finally {
        agent.turn = false;
      }
    },
    async cancel(id) {
      const agent = agents.get(id);
      if (!agent) return;
      for (const [, permission] of agent.permissions)
        permission.resolve({ outcome: { outcome: "cancelled" } });
      agent.permissions.clear();
      await agent.conn.agent.notify(acp.methods.agent.session.cancel, {
        sessionId: agent.acpSessionId,
      });
    },
    async stop(id) {
      const agent = agents.get(id);
      if (!agent) return;
      if (agent.turn) return kill(id);
      agent.onEvent = undefined;
      clearTimeout(agent.idle);
      agent.idle = setTimeout(() => void kill(id), idleMs);
      agent.idle.unref?.();
    },
    bind() {
      // Identity only: the warm process already holds the conversation.
    },
    approve(id, request, decision) {
      const agent = agents.get(id);
      const permission = agent?.permissions.get(request);
      if (!agent || !permission) throw new Error("No pending approval");
      agent.permissions.delete(request);
      const optionId = pickPermissionOption(permission.options, decision);
      permission.resolve(
        optionId
          ? { outcome: { outcome: "selected", optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
      emit(agent, { type: "approval.resolved", requestId: request, decision });
    },
    answer() {
      throw new Error(`${options.name} does not support questions`);
    },
    async closeAll() {
      await Promise.all([...agents.keys()].map(kill));
    },
  };
  return provider;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());
}

/** Ante's modes: strict asks, auto asks only when dangerous, yolo never asks. */
export function anteModeFor(mode: RuntimeMode, available: string[]): string | undefined {
  const wanted =
    mode === "supervised" ? "strict" : mode === "full-access" ? "yolo" : "auto";
  return available.includes(wanted) ? wanted : undefined;
}
