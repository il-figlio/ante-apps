import type { Block, Session, RuntimeMode } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import type { AgentModel } from "../../sessions/model/models";
import type { LinkedWorkItem } from "../../sessions/model/session";

export const HOST_PROTOCOL_VERSION = 1;
export const REMOTE_PROVIDERS = [
  "codex",
  "claude",
  "cursor",
  "grok",
  "opencode",
  "pi",
  "omp",
  "fx",
  "hermes",
  "antigravity",
  "devin",
  "ante",
] as const;
export type RemoteProvider = (typeof REMOTE_PROVIDERS)[number];
export type HostDescriptor = {
  protocolVersion: number;
  environmentId: string;
  name: string;
  providers: RemoteProvider[];
  capabilities: string[];
  platform?: "win32" | "darwin" | "linux";
};
export type HostProject = { id: string; cwd: string; name: string };
export type HostDirectory = {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
};
export type HostModelCatalog = {
  models: Partial<Record<RemoteProvider, AgentModel[]>>;
  errors: Partial<Record<RemoteProvider, string>>;
};
export type HostWorktree = {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  missing: boolean;
};
export type HostSession = {
  session: Session;
  projectId: string;
  revision: number;
  runId?: string;
  status: "idle" | "running" | "interrupted";
  /** Missing from snapshots written before creation time was stored. */
  createdAt?: number;
  updatedAt: number;
  archived?: boolean;
  pinned?: boolean;
  /** Temporary branch created by the composer for automatic first-turn naming. */
  autoWorktreeBranch?: string;
  /** Host-only: the revision at which each block last changed. */
  blockRevisions?: Record<string, number>;
};
export type HostSessionSummary = Omit<
  HostSession,
  "session" | "blockRevisions"
> & {
  id: string;
  title: string;
  harness: RemoteProvider;
  cwd?: string;
  model?: string;
  runtimeMode?: RuntimeMode;
  providerSessionId?: string | null;
  createdAt?: number;
  linkedWorkItem?: LinkedWorkItem;
  needsInput?: boolean;
  branch?: string;
  worktreeCwd?: string;
  repo?: string;
  draft?: boolean;
};

export type RemoteAttachment = {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "audio" | "file";
  size: number;
};

/** `sessions.sync` sends only the blocks that changed after the client's
 * revision, so a long transcript is not re-downloaded on every poll. */
export type SessionSync =
  | { kind: "unchanged"; revision: number }
  | { kind: "snapshot"; value: HostSession }
  | {
      kind: "delta";
      base: number;
      value: Omit<HostSession, "session" | "blockRevisions"> & {
        session: Omit<Session, "blocks">;
      };
      blockIds: string[];
      blocks: Block[];
    };

/** A sync too large for one response. Its serialized JSON is read in bounded
 * pieces with `sessions.syncChunk`, so every piece describes one revision. */
export type SessionSyncTransfer = {
  kind: "chunked";
  transfer: string;
  /** UTF-16 length of the serialized `SessionSync`. */
  length: number;
};
export type SessionSyncChunk = { data: string };
export type SessionSyncResponse = SessionSync | SessionSyncTransfer;

/** Throws when the delta does not apply to `known`; request a snapshot then. */
export function applySessionSync(
  known: HostSession | undefined,
  sync: SessionSync,
): HostSession {
  if (sync.kind === "snapshot") return sync.value;
  if (
    !known ||
    known.revision !== (sync.kind === "delta" ? sync.base : sync.revision)
  )
    throw new Error("Session sync base does not match");
  if (sync.kind === "unchanged") return known;
  const blocks = new Map(
    known.session.blocks.map((block) => [block.id, block]),
  );
  for (const block of sync.blocks) blocks.set(block.id, block);
  return {
    ...sync.value,
    session: {
      ...sync.value.session,
      blocks: sync.blockIds.map((id) => {
        const block = blocks.get(id);
        if (!block) throw new Error("Session sync is missing a block");
        return block;
      }),
    },
  };
}
export type HostCommand =
  | {
      type: "create";
      commandId: string;
      projectId: string;
      worktreeCwd?: string;
      autoWorktreeBranch?: string;
      harness: RemoteProvider;
      model: string;
      modelSettings?: Record<string, string>;
      runtimeMode: RuntimeMode;
    }
  | {
      type: "configure";
      commandId: string;
      sessionId: string;
      model: string;
      modelSettings: Record<string, string>;
      runtimeMode: RuntimeMode;
    }
  | { type: "compact"; commandId: string; sessionId: string }
  | {
      type: "send";
      commandId: string;
      sessionId: string;
      text: string;
      attachments?: RemoteAttachment[];
      intent?: "default" | "plan" | "build";
      draftBlockId?: string;
      planBlockId?: string;
    }
  | {
      type: "draft";
      commandId: string;
      sessionId: string;
      text: string;
      attachments?: RemoteAttachment[];
    }
  | {
      type: "removeDraft";
      commandId: string;
      sessionId: string;
      draftBlockId: string;
    }
  | { type: "cancel"; commandId: string; sessionId: string; runId: string }
  | {
      type: "approve";
      commandId: string;
      sessionId: string;
      runId: string;
      requestId: number;
      decision: "allow" | "deny";
    }
  | {
      type: "answer";
      commandId: string;
      sessionId: string;
      runId: string;
      requestId: number;
      reply: UserQuestionReply;
    };
export type CommandReceipt = {
  commandId: string;
  sessionId: string;
  revision: number;
};

/** Credentials never leave the desktop's native connection store. */
export type RemoteMachine = {
  id: string;
  name: string;
  endpoint: string;
  environmentId: string;
  sandboxProvider?: string;
  ssh?: { target: string; port?: number | null; remotePort: number } | null;
};

export type SshSetup = {
  id: string;
  message: string;
  prompt?: { id: string; message: string; confirm: boolean } | null;
  done: boolean;
  error?: string | null;
  machine?: RemoteMachine | null;
};

export function isRemoteProvider(value: unknown): value is RemoteProvider {
  return (
    typeof value === "string" &&
    REMOTE_PROVIDERS.some((provider) => provider === value)
  );
}

export function requireHostDescriptor(value: HostDescriptor): HostDescriptor {
  if (
    value?.protocolVersion !== HOST_PROTOCOL_VERSION ||
    typeof value.environmentId !== "string" ||
    !value.environmentId ||
    !Array.isArray(value.providers) ||
    !value.providers.every(isRemoteProvider)
  ) {
    throw new Error("This machine is running an incompatible Ante Host");
  }
  return value;
}

/* ---- Machine-level host methods (docs/ante/REMOTE_HOST_CONTRACT.md) ----
 * Each group is a capability advertised by `environment.describe`; the desktop calls a method
 * only when the host advertises it, and no phone method maps to any of them. Still protocol 1. */
export const MACHINE_CAPABILITIES = [
  "bootstrap.recipes",
  "machine.stats",
  "ports",
  "auth.broker",
  "actions.privileged",
  "vault",
] as const;
export type MachineCapability = (typeof MACHINE_CAPABILITIES)[number];

export type RecipeRowState =
  | "waiting" | "checking" | "already-installed" | "installing" | "done" | "failed" | "needs-sudo"
  | "needs-confirmation" | "blocked-unpinned" | "requires-ante-linux" | "unsupported-platform"
  | "skipped" | "missing";
/** A project on the machine and whether the agent user may work in it (bootstrap.projects). */
export type AgentProjectRow = {
  id: string; path: string; granted: boolean;
  grantScript?: string; revokeScript?: string; unsupported?: string;
};
export type AgentProjects = { agentUser: "configured" | "not-configured"; projects: AgentProjectRow[] };
export type RecipeRow = {
  id: string; title: string; needsSudo: boolean; default: boolean; runAs: "owner" | "agent";
  requiresAnteLinux: boolean; state: RecipeRowState;
};
export type RecipeResult = { id: string; state: RecipeRowState; message?: string; commands?: string[] };
export type BootstrapStatus = { running: boolean; results: RecipeResult[]; startedAt?: number };

export type MachineStatsView = {
  load: [number, number, number]; cpuCount: number; cpuPercent: number | null;
  memory: { totalKb: number; availableKb: number; swapTotalKb: number; swapFreeKb: number };
  disks: { mount: string; totalKb: number; usedKb: number; availKb: number; percent: number }[];
  uptimeSeconds: number; kernel?: string; hostname?: string; gpu?: string;
  sessions: { pid: number; cpuPercent: number; rssKb: number; processes: number }[];
  lowDisk: boolean; lowMemory: boolean; idleMs: number | null; sampledAt: number;
};

export type HostPort = {
  port: number; address: string; pid: number | null; command: string; cwd?: string;
  projectId?: string; fromSession: boolean; loopbackOnly: boolean;
};

export type AuthFlowState = "starting" | "waiting" | "done" | "failed" | "cancelled" | "expired" | "use-terminal";
export type AuthFlowView = {
  id: string; provider: string; state: AuthFlowState; expiresAt: number;
  verificationUri?: string; userCode?: string; callbackPort?: number; message?: string;
  uriAllowed?: boolean; terminalCommand?: string[];
};
export type AuthStatusView = {
  provider: string; installed: boolean; signedIn: boolean; vendorRevokeUrl: string; runAs: "owner" | "agent";
  storage: { kind: "file" | "none" | "agent-home"; files: { path: string; mode: number; fixed: boolean }[] };
};
export type AuthProviderView = { provider: string; title: string; mode: "device" | "terminal"; runAs: "owner" | "agent"; installed: boolean };

export type ActionOriginView = "desktop" | "phone" | "habit" | "unknown";
export type PrivilegedActionView = {
  id: string; argv: string[]; cwd: string; projectId?: string; sessionId?: string;
  origin: ActionOriginView; class: "push" | "delete"; tool: string; summary: string;
  branch?: string; requestedAt: number;
  status: "pending" | "approved" | "denied" | "running" | "done" | "failed" | "interrupted" | "expired" | "refused";
  phoneMayDecide: false; exitCode?: number; message?: string;
};
export type VaultEntryView = {
  name: string; provider: string; class: "agent-readable" | "owner-gated"; scopes?: string;
  createdAt: number; expiresAt?: number; source: "entered" | "this-mac" | "device-flow";
};
export type ForwardView = { machineId: string; remotePort: number; localPort: number; url: string };
