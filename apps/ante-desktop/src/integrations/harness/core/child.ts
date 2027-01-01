import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  runtimeProviderBinaryPath,
  type ConfigurableBinaryProvider,
} from "../../../features/providers/model/providerBinaryPaths";
import { retiredNotice } from "../../../features/sessions/model/retiredHarnesses";
import { timed } from "./appLog";
import { noteProjectFilesStop, PROJECT_FILES_CHANGED_EVENT, projectFilesReview, resolveProjectFiles } from "./projectFiles";

/** Process I/O is supplied by the desktop or a headless host. Provider
 * protocols never need to know which process owns their children. */
export interface ChildBackend {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
}

let backend: ChildBackend | undefined;

export function configureChildBackend(next: ChildBackend): void {
  if (bridge || users)
    throw new Error("Configure the child backend before starting the bridge");
  backend = next;
}

export function hasHeadlessChildBackend(): boolean {
  return backend !== undefined;
}

/** Provider-owned transcript files are read on the machine running the child. */
export function readHarnessTextFile(path: string): Promise<string> {
  return invoke<string>(backend ? "harness_read_text_file" : "read_text_file", {
    path,
  });
}

/** Copy an attachment to a durable, app-owned file on the machine running the
 * child. A dropped screenshot's own path is deleted by macOS within seconds. */
export function stageHarnessAttachment(input: {
  sessionId: string;
  name: string;
  path?: string;
  data?: string;
}): Promise<string> {
  return invoke<string>(
    backend ? "harness_stage_attachment" : "stage_attachment",
    input,
  );
}

export function prepareAnteCodexStore(
  providerAccountId?: string,
  threadId?: string,
): Promise<{ home: string; hasThread: boolean }> {
  return invoke("codex_ante_store_prepare", { providerAccountId, threadId });
}

export function copyAnteCodexThreads(
  providerAccountId: string | undefined,
  threadId: string,
  paths: string[],
  sqliteHome?: string,
): Promise<void> {
  return invoke("codex_ante_store_copy", {
    providerAccountId,
    threadId,
    paths,
    sqliteHome,
  });
}

/** Copy a native Claude or Codex conversation into another account's home,
 * so that account resumes the same provider session id. */
export function transferProviderSession(
  provider: "claude" | "codex",
  fromAccountId: string | undefined,
  toAccountId: string | undefined,
  providerSessionId: string,
): Promise<void> {
  return invoke("provider_session_transfer", {
    provider,
    fromAccountId,
    toAccountId,
    providerSessionId,
  });
}

export function restoreAnteCodexAgentState(
  providerAccountId: string | undefined,
  threadId: string,
): Promise<void> {
  return invoke("codex_ante_store_restore_agent_state", {
    providerAccountId,
    threadId,
  });
}

function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  // Slow or failed harness commands are logged (the app log's `invoke.slow`).
  return timed(
    "invoke.slow",
    { command },
    () =>
      backend
        ? backend.invoke<T>(command, args)
        : tauriInvoke<T>(command, args),
  );
}

/** For the other core modules: the same process owner as the children. */
export function harnessInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args);
}

function listen<T>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<UnlistenFn> {
  return backend ? backend.listen(event, handler) : tauriListen(event, handler);
}

type LinePayload = { sessionId: string; line: string };
// The desktop batches a frame's stdout lines and SSE events into one event;
// the remote host still sends them one at a time.
type LinesPayload = LinePayload | { sessionId: string; lines: string[] };
type ExitPayload = { sessionId: string; code: number | null; pid?: number };
type SsePayload =
  { sessionId: string; data: string } | { sessionId: string; events: string[] };
type SseEndPayload = { sessionId: string; error?: string | null };

type LineHandler = (line: string) => void;
type ExitHandler = (code: number | null) => void;
type SseHandler = (data: string) => void;
type SseEndHandler = (error?: string) => void;

/** One frame a handler cannot take must not cost the rest of its batch. */
function deliver(handler: (data: string) => void, data: string): void {
  try {
    handler(data);
  } catch (error) {
    console.error("[ante] harness frame dropped", error);
  }
}

const lineHandlers = new Map<string, LineHandler>();
const exitHandlers = new Map<string, ExitHandler>();
const lineBuffer = new Map<string, string[]>();
const stderrHandlers = new Map<string, LineHandler>();
const sseHandlers = new Map<string, SseHandler>();
const sseEndHandlers = new Map<string, SseEndHandler>();
const sseBuffer = new Map<string, string[]>();
// Output is broadcast to every window. Only ids this window spawned or opened
// may buffer while unwatched; anything else would be held until the bridge
// is torn down, since nothing here ever watches or unwatches it.
const ownedChildren = new Set<string>();
const ownedSse = new Set<string>();
const livePid = new Map<string, number>();
const pendingExit = new Map<
  string,
  Array<{ code: number | null; pid: number }>
>();

/** True when this exit belongs to the child we currently have spawned. */
export function isCurrentChildExit(
  expectedPid: number | undefined,
  exitedPid: number | undefined,
): boolean {
  if (expectedPid == null || expectedPid <= 0) return false;
  if (exitedPid == null || exitedPid <= 0) return false;
  return exitedPid === expectedPid;
}

const MAX_BUFFERED = 1000;
let bridge: Promise<UnlistenFn[]> | null = null;
let bridgeAttempt: symbol | null = null;
let users = 0;
let teardownTimer: ReturnType<typeof setTimeout> | undefined;

function pushBounded(
  map: Map<string, string[]>,
  sessionId: string,
  item: string,
) {
  const queued = map.get(sessionId) ?? [];
  queued.push(item);
  if (queued.length > MAX_BUFFERED) {
    queued.splice(0, queued.length - MAX_BUFFERED);
  }
  map.set(sessionId, queued);
}

function ensureBridge() {
  if (bridge) return;
  let failed = false;
  const installed: UnlistenFn[] = [];
  const register = (pending: Promise<UnlistenFn>) =>
    pending.then((unlisten) => {
      if (failed) {
        unlisten();
        return () => undefined;
      }
      installed.push(unlisten);
      return unlisten;
    });
  const attempt = Symbol("bridge-installation");
  bridgeAttempt = attempt;
  const installation = Promise.all([
    register(
      listen<LinesPayload>("harness-stdout", (event) => {
        const { payload } = event;
        const { sessionId } = payload;
        const lines = "lines" in payload ? payload.lines : [payload.line];
        for (const line of lines) {
          // A handler may detach mid-batch; later lines follow the old path.
          const handler = lineHandlers.get(sessionId);
          if (handler) deliver(handler, line);
          else if (ownedChildren.has(sessionId)) {
            pushBounded(lineBuffer, sessionId, line);
          }
        }
      }),
    ),
    register(
      listen<{ sessionId: string; message: string }>(PROJECT_FILES_CHANGED_EVENT, ({ payload }) =>
        noteProjectFilesStop(payload.sessionId, payload.message),
      ),
    ),
    register(
      listen<LinePayload>("harness-stderr", (event) => {
        const { sessionId, line } = event.payload;
        stderrHandlers.get(sessionId)?.(line);
      }),
    ),
    register(
      listen<ExitPayload>("harness-exit", (event) => {
        const { sessionId, code, pid } = event.payload;
        const handler = exitHandlers.get(sessionId);
        if (!handler || pid == null || pid <= 0) return;
        const currentPid = livePid.get(sessionId);
        if (isCurrentChildExit(currentPid, pid)) {
          livePid.delete(sessionId);
          handler(code);
          return;
        }
        if (currentPid != null) return;
        const exits = pendingExit.get(sessionId) ?? [];
        exits.push({ code, pid });
        if (exits.length > 8) exits.splice(0, exits.length - 8);
        pendingExit.set(sessionId, exits);
      }),
    ),
    register(
      listen<SsePayload>("harness-sse", (event) => {
        const { payload } = event;
        const { sessionId } = payload;
        const events = "events" in payload ? payload.events : [payload.data];
        for (const data of events) {
          const handler = sseHandlers.get(sessionId);
          if (handler) deliver(handler, data);
          else if (ownedSse.has(sessionId)) {
            pushBounded(sseBuffer, sessionId, data);
          }
        }
      }),
    ),
    register(
      listen<SseEndPayload>("harness-sse-end", (event) => {
        const { sessionId, error } = event.payload;
        sseEndHandlers.get(sessionId)?.(error ?? undefined);
      }),
    ),
  ]).catch((error: unknown) => {
    failed = true;
    installed.splice(0).forEach((unlisten) => unlisten());
    if (bridgeAttempt === attempt) {
      bridge = null;
      bridgeAttempt = null;
    }
    throw error;
  });
  void installation.catch(() => undefined);
  bridge = installation;
}

function teardownBridge() {
  const pending = bridge;
  bridge = null;
  bridgeAttempt = null;
  lineHandlers.clear();
  exitHandlers.clear();
  lineBuffer.clear();
  stderrHandlers.clear();
  sseHandlers.clear();
  sseEndHandlers.clear();
  sseBuffer.clear();
  ownedChildren.clear();
  ownedSse.clear();
  livePid.clear();
  pendingExit.clear();
  void pending?.then((fns) => fns.forEach((fn) => fn())).catch(() => undefined);
}

export function startHarnessBridge(): () => void {
  users += 1;
  if (teardownTimer) {
    clearTimeout(teardownTimer);
    teardownTimer = undefined;
  }
  ensureBridge();
  return () => {
    users -= 1;
    if (users > 0) return;
    users = 0;
    teardownTimer = setTimeout(() => {
      teardownTimer = undefined;
      if (users === 0) teardownBridge();
    }, 0);
  };
}

export async function acquireHarnessBridge(): Promise<() => void> {
  const release = startHarnessBridge();
  const installation = bridge;
  try {
    await installation;
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    users = 0;
    if (teardownTimer) {
      clearTimeout(teardownTimer);
      teardownTimer = undefined;
    }
    teardownBridge();
  });
}

export function watchChild(
  sessionId: string,
  onLine: LineHandler,
  onExit: ExitHandler,
  onStderr?: LineHandler,
) {
  const queued = lineBuffer.get(sessionId);
  lineBuffer.delete(sessionId);
  lineHandlers.set(sessionId, onLine);
  exitHandlers.set(sessionId, onExit);
  if (onStderr) stderrHandlers.set(sessionId, onStderr);
  queued?.forEach((line) => deliver(onLine, line));
}

export function unwatchChild(sessionId: string) {
  lineHandlers.delete(sessionId);
  exitHandlers.delete(sessionId);
  lineBuffer.delete(sessionId);
  ownedChildren.delete(sessionId);
  stderrHandlers.delete(sessionId);
  pendingExit.delete(sessionId);
}

export function watchSse(
  sessionId: string,
  onData: SseHandler,
  onEnd?: SseEndHandler,
) {
  const queued = sseBuffer.get(sessionId);
  sseBuffer.delete(sessionId);
  sseHandlers.set(sessionId, onData);
  if (onEnd) sseEndHandlers.set(sessionId, onEnd);
  queued?.forEach((data) => deliver(onData, data));
}

export function unwatchSse(sessionId: string) {
  sseHandlers.delete(sessionId);
  sseEndHandlers.delete(sessionId);
  sseBuffer.delete(sessionId);
  ownedSse.delete(sessionId);
}

/**
 * Asks about a project's own agent settings before an agent is given that folder without being started
 * in it: a shared service, a helper conversation, an agent that takes its folder as an argument.
 * `spawnChild` does the same for the folder it starts in. Throws when the agent may not have the folder.
 * A headless host does not check project files.
 */
export async function ensureProjectFiles(
  sessionId: string,
  provider: ConfigurableBinaryProvider,
  cwd: string,
): Promise<void> {
  if (backend !== undefined) return;
  await askingAboutProjectFiles(sessionId, () =>
    invoke<void>("project_files_check", { provider, cwd }),
  );
}

async function askingAboutProjectFiles<T>(sessionId: string, start: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await start();
    } catch (error) {
      const review = projectFilesReview(error);
      if (!review) throw error;
      // Asks the owner. Returns only when they allowed it, or it changed and must be asked again.
      await resolveProjectFiles(sessionId, review);
    }
  }
}

export async function spawnChild(
  sessionId: string,
  command: string,
  args: string[],
  cwd: string,
  account?: { provider: "claude" | "codex"; id: string },
  binaryProvider?: ConfigurableBinaryProvider,
  codexStore?: "ante",
  /** `devin acp` only: start with an approval rule for every edit. */
  devinAskEdits?: boolean,
  /** Phone-origin turn: start the child under the phone sandbox, or fail. */
  sandbox?: boolean,
): Promise<void> {
  livePid.delete(sessionId);
  pendingExit.delete(sessionId);
  ownedChildren.add(sessionId);
  noteSandboxClaim(sessionId, sandbox === true);
  const binaryPath = binaryProvider
    ? runtimeProviderBinaryPath(binaryProvider)
    : undefined;
  const start = () =>
    invoke<number>("harness_spawn", {
      sessionId,
      command,
      args,
      cwd,
      account,
      binaryProvider,
      binaryPath,
      ...(codexStore ? { codexStore } : {}),
      ...(devinAskEdits ? { devinAskEdits } : {}),
      ...(sandbox ? { sandbox: true } : {}),
    });
  const pid = await askingAboutProjectFiles(sessionId, start);
  if (typeof pid !== "number" || pid <= 0) return;
  livePid.set(sessionId, pid);
  const exits = pendingExit.get(sessionId);
  pendingExit.delete(sessionId);
  const exited = exits?.find((event) => event.pid === pid);
  if (!exited) return;
  livePid.delete(sessionId);
  exitHandlers.get(sessionId)?.(exited.code);
}

// The origin claim of each live child's turn (round 10, R9-F3): a phone-origin claim travels with every
// write so Rust can refuse one that would ride an unsandboxed process while the setting is on.
const sandboxClaims = new Set<string>();

export function noteSandboxClaim(sessionId: string, claim: boolean): void {
  if (claim) sandboxClaims.add(sessionId);
  else sandboxClaims.delete(sessionId);
}

/**
 * True when a phone-origin turn would reuse a live process that was started unsandboxed while the
 * stored "Sandbox phone turns" setting is on (the owner turned it on after the process started).
 * The adapter then restarts the process instead of reusing it. Rust decides; an unreadable answer
 * counts as a mismatch. A headless host has no phone sandbox.
 */
export async function sandboxMismatch(
  sessionId: string,
  claim: boolean,
): Promise<boolean> {
  if (!claim || backend !== undefined) return false;
  try {
    return (
      (await invoke<boolean>("harness_sandbox_mismatch", { sessionId, claim })) !==
      false
    );
  } catch {
    return true;
  }
}

/**
 * True when Rust started this session's live process under the phone sandbox. The phone-origin claim
 * does not say so: with "Sandbox phone turns" off the process runs without it. Only a clear yes counts,
 * so an adapter never drops its own sandbox for one that is not there. A headless host has none.
 */
export async function childSandboxed(sessionId: string): Promise<boolean> {
  if (backend !== undefined) return false;
  try {
    return (await invoke<boolean | null>("harness_is_sandboxed", { sessionId })) === true;
  } catch {
    return false;
  }
}

export function writeChild(sessionId: string, line: string): Promise<void> {
  return invoke(
    "harness_write",
    sandboxClaims.has(sessionId)
      ? { sessionId, line, claim: true }
      : { sessionId, line },
  );
}

export function killChild(sessionId: string): Promise<void> {
  sandboxClaims.delete(sessionId);
  livePid.delete(sessionId);
  pendingExit.delete(sessionId);
  unwatchChild(sessionId);
  return invoke("harness_kill", { sessionId });
}

export function killAllChildren(): Promise<void> {
  lineHandlers.clear();
  exitHandlers.clear();
  lineBuffer.clear();
  stderrHandlers.clear();
  sseHandlers.clear();
  sseEndHandlers.clear();
  sseBuffer.clear();
  ownedChildren.clear();
  ownedSse.clear();
  livePid.clear();
  pendingExit.clear();
  return invoke("harness_kill_all");
}

type ResolvedHarnessBinary = { path: string; args?: string[] };

async function resolveHarnessBinary(
  provider: ConfigurableBinaryProvider,
  binaryPath?: string | null,
): Promise<ResolvedHarnessBinary> {
  const configuredPath =
    binaryPath === undefined
      ? runtimeProviderBinaryPath(provider)
      : binaryPath?.trim();
  if (configuredPath) {
    return invoke("harness_resolve_configured", {
      provider,
      binaryPath: configuredPath,
    });
  }
  const command: Partial<Record<ConfigurableBinaryProvider, string>> = {
    claude: "harness_resolve_claude",
    codex: "harness_resolve_codex",
    cursor: "harness_resolve_cursor",
    grok: "harness_resolve_grok",
    opencode: "harness_resolve_opencode",
    hermes: "harness_resolve_hermes",
    antigravity: "harness_resolve_antigravity",
    devin: "harness_resolve_devin",
    ante: "harness_resolve_ante",
  };
  const resolve = command[provider];
  // Only the retired ones have none.
  if (!resolve) throw new Error(retiredNotice(provider));
  return invoke(resolve);
}

export function resolveCursorBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("cursor", binaryPath);
}

export function resolveCodexBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("codex", binaryPath);
}

export function resolveOpenCodeBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("opencode", binaryPath);
}

export function resolveClaudeBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("claude", binaryPath);
}

export function resolveGrokBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("grok", binaryPath);
}

export function resolveHermesBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("hermes", binaryPath);
}

export function resolveAnteBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("ante", binaryPath);
}

export function resolveDevinBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("devin", binaryPath);
}

export function resolveAntigravityBinary(
  binaryPath?: string | null,
): Promise<{ path: string; args: string[] }> {
  return resolveHarnessBinary("antigravity", binaryPath) as Promise<{
    path: string;
    args: string[];
  }>;
}

export function freeHarnessPort(): Promise<number> {
  return invoke("harness_free_port");
}

export function harnessHttp(input: {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; body: string }> {
  return invoke("harness_http", input);
}

export function openHarnessSse(
  sessionId: string,
  url: string,
  headers?: Record<string, string>,
): Promise<void> {
  ownedSse.add(sessionId);
  return invoke("harness_sse_open", { sessionId, url, headers });
}

export function closeHarnessSse(sessionId: string): Promise<void> {
  unwatchSse(sessionId);
  return invoke("harness_sse_close", { sessionId });
}

export type HarnessBinaryInspection = {
  path: string;
  version?: string;
  error?: string;
};

export function inspectHarnessBinary(
  provider: ConfigurableBinaryProvider,
  binaryPath?: string | null,
): Promise<HarnessBinaryInspection> {
  return resolveHarnessBinary(provider, binaryPath).then(async (resolved) => {
    if (provider === "antigravity") {
      return { path: resolved.path, version: "ACP server" };
    }
    try {
      const version = (
        await execChild(
          resolved.path,
          ["--version"],
          undefined,
          provider,
          binaryPath,
        )
      ).trim();
      return /\d+\.\d+\.\d+/.test(version)
        ? { path: resolved.path, version }
        : { path: resolved.path, error: "CLI returned no valid version." };
    } catch (error) {
      return {
        path: resolved.path,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/** Runs the CLI's own self-update against the binary Ante Desktop uses. */
export async function updateHarnessCli(
  provider: ConfigurableBinaryProvider,
): Promise<void> {
  const resolved = await resolveHarnessBinary(provider);
  await invoke("harness_update", {
    command: resolved.path,
    binaryProvider: provider,
    binaryPath: runtimeProviderBinaryPath(provider),
  });
}

export function execChild(
  command: string,
  args: string[],
  cwd?: string,
  binaryProvider?: ConfigurableBinaryProvider,
  binaryPathOverride?: string | null,
): Promise<string> {
  const binaryPath =
    binaryPathOverride === undefined && binaryProvider
      ? runtimeProviderBinaryPath(binaryProvider)
      : binaryPathOverride;
  // Belongs to no turn, so files that wait for the owner end in a sentence, not in a question.
  return askingAboutProjectFiles("", () =>
    invoke<string>("harness_exec", {
      command,
      args,
      cwd,
      binaryProvider,
      binaryPath,
    }),
  );
}
