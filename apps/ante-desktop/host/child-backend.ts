import { isRetiredHarness, retiredNotice } from "../src/features/sessions/model/retiredHarnesses";
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { ChildBackend } from "../src/integrations/harness/core/child";
import { devinAskEditsConfig } from "../src/integrations/harness/providers/devin/devinProtocol";
import {
  isRemoteProvider,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { providerLaunch, resolveProvider } from "./process";
import { agentShareDir, agentView, wrapForAgent, type AgentIdentity } from "./bootstrap/agent-user";

const exec = promisify(execFile);
const ALLOWED_EXEC_ARGS: readonly (readonly string[])[] = [
  ["--version"],
  ["--list-models"],
  ["models", "--verbose"],
  ["models", "--json"],
  ["models"],
  ["status", "--json"],
  ["agent", "list"],
];
// OpenCode 2.x runs as a background service; other providers' CLIs may give
// these subcommands unrelated meanings, so they stay OpenCode-only.
const OPENCODE_EXEC_ARGS: readonly (readonly string[])[] = [
  ["service", "status"],
  ["service", "start"],
  ["service", "get", "password"],
];
// Devin reads its login location from `auth status`.
const DEVIN_EXEC_ARGS: readonly (readonly string[])[] = [["auth", "status"]];

// Ante's read-only status commands. `auth list --json` and `catalog` carry
// no secrets; login/logout/add go through harness_spawn, never exec.
const ANTE_EXEC_ARGS: readonly (readonly string[])[] = [
  ["catalog"],
  ["auth", "list", "--json"],
  ["usage", "--json"],
];

function execArgsAllowed(provider: RemoteProvider, args: string[]): boolean {
  const matches = (allowed: readonly string[]) =>
    allowed.length === args.length &&
    allowed.every((arg, index) => arg === args[index]);
  return (
    ALLOWED_EXEC_ARGS.some(matches) ||
    (provider === "opencode" && OPENCODE_EXEC_ARGS.some(matches)) ||
    (provider === "devin" && DEVIN_EXEC_ARGS.some(matches)) ||
    (provider === "ante" && ANTE_EXEC_ARGS.some(matches)) ||
    (provider === "grok" &&
      args.length === 4 &&
      args[0] === "--no-auto-update" &&
      args[1] === "sessions" &&
      args[2] === "delete" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args[3]))
  );
}

/** The user config file Devin itself reads. */
function devinUserConfigPath(): string {
  if (process.platform === "win32")
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "devin", "config.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "devin", "config.json");
}

/**
 * Supervised `devin acp` runs with a copy of the user's config plus an ask
 * rule for every write (see devin_config.rs). Named by content so a running
 * child's file is never rewritten.
 */
async function devinAskEditsArgs(): Promise<string[]> {
  let user: string | null = null;
  try {
    user = await readFile(devinUserConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = devinAskEditsConfig(user);
  const dir = join(homedir(), ".ante-host", "devin");
  const hash = createHash("sha256").update(config).digest("hex").slice(0, 16);
  const file = join(dir, `supervised-${hash}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, config, { mode: 0o600, flag: "wx" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  return ["--config", file];
}

function loopbackUrl(value: unknown): string {
  const url = new URL(String(value));
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error("OpenCode HTTP is limited to localhost");
  return url.href;
}

/** Native process implementation for the headless execution proof. */
export class HostChildBackend implements ChildBackend {
  private events = new EventEmitter();
  private children = new Map<string, ChildProcessWithoutNullStreams>();
  private streams = new Map<string, AbortController>();
  private closing = false;
  private agentIdentity: AgentIdentity | null = null;
  private watch: Promise<string> | null = null;
  private watchServer: Server | null = null;
  private watchers = new Set<Socket>();
  setAgentIdentity(identity: AgentIdentity | null): void {
    this.agentIdentity = identity;
  }

  /**
   * The socket an agent's provider guard connects to, so it stops when the host goes away. sudo closes
   * every inherited descriptor above stderr (and that default stays), so the guard cannot get the
   * host's pipe on fd 3; it opens this connection itself, and its end-of-file means the same thing.
   */
  private guardWatch(identity: AgentIdentity): Promise<string> {
    this.watch ??= (async () => {
      const path = join(dirname(identity.socket), "guard.sock");
      await rm(path, { force: true });
      const server = createServer((socket) => {
        this.watchers.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => this.watchers.delete(socket));
        socket.resume();
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, resolve);
      });
      // Group ante-agent from the setgid run folder; the agent connects, others cannot.
      await chmod(path, 0o660);
      this.watchServer = server;
      return path;
    })().catch((error) => {
      this.watch = null;
      throw error;
    });
    return this.watch;
  }

  constructor(
    private readonly binaries: Partial<Record<RemoteProvider, string>> = {},
  ) {
    this.events.setMaxListeners(0);
  }

  async resolve(provider: RemoteProvider): Promise<string> {
    if (isRetiredHarness(provider)) throw new Error(retiredNotice(provider));
    if (this.binaries[provider]) return this.binaries[provider]!;
    return resolveProvider(provider);
  }

  async listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<() => void> {
    this.events.on(event, handler);
    return () => {
      this.events.off(event, handler);
    };
  }

  private emit(event: string, payload: unknown): void {
    this.events.emit(event, { payload });
  }

  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const id = String(args.sessionId ?? "");
    if (command.startsWith("harness_resolve_")) {
      const provider = command.slice("harness_resolve_".length);
      if (!isRemoteProvider(provider))
        throw new Error(`Unsupported provider: ${provider}`);
      return {
        path: await this.resolve(provider),
        ...(provider === "antigravity"
          ? { args: process.platform === "linux" ? ["--uid="] : [] }
          : {}),
      } as T;
    }
    switch (command) {
      case "harness_exec": {
        const provider = args.binaryProvider;
        if (!isRemoteProvider(provider))
          throw new Error("Unsupported headless catalog command");
        const commandPath = await this.resolve(provider);
        if (
          args.command !== commandPath ||
          !Array.isArray(args.args) ||
          !args.args.every((arg) => typeof arg === "string") ||
          !execArgsAllowed(provider, args.args as string[])
        )
          throw new Error("Unsupported headless catalog command");
        const launch = await providerLaunch(commandPath, args.args as string[]);
        const { stdout } = await exec(launch.command, launch.args, {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        });
        return stdout as T;
      }
      case "harness_free_port": {
        const server = createServer();
        try {
          return await new Promise<T>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string")
                reject(new Error("Could not reserve a local port"));
              else resolve(address.port as T);
            });
          });
        } finally {
          server.close();
        }
      }
      case "harness_http": {
        const url = loopbackUrl(args.url);
        const response = await fetch(url, {
          method: String(args.method),
          headers: args.headers as Record<string, string> | undefined,
          body: args.body as string | undefined,
          redirect: "error",
          signal: AbortSignal.timeout(
            typeof args.timeoutMs === "number"
              ? Math.max(1, args.timeoutMs)
              : 30_000,
          ),
        });
        return { status: response.status, body: await response.text() } as T;
      }
      case "harness_sse_open": {
        const url = loopbackUrl(args.url);
        this.stopStream(id);
        const controller = new AbortController();
        this.streams.set(id, controller);
        void this.readStream(
          id,
          url,
          args.headers as Record<string, string> | undefined,
          controller,
        );
        return undefined as T;
      }
      case "harness_sse_close":
        this.stopStream(id);
        return undefined as T;
      case "harness_read_text_file": {
        const path = String(args.path ?? "");
        const info = await stat(path);
        if (!info.isFile() || info.size > 8 * 1024 * 1024)
          throw new Error("File is not a readable text file of at most 8 MiB");
        const bytes = await readFile(path);
        if (bytes.includes(0))
          throw new Error("Binary file is not readable as text");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes) as T;
      }
      case "harness_stage_attachment": {
        // The host runs the agent, so the staged copy must live on this machine.
        const clean = (value: unknown) =>
          basename(String(value ?? "")).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+|[.-]+$/g, "");
        // An agent user cannot reach the owner's home: its copies go to the shared folder, readable by its group.
        const shared = this.agentIdentity ? join(agentShareDir(this.agentIdentity), "attachments") : null;
        const root = shared ?? join(homedir(), ".ante-desktop", "attachments");
        const dir = join(root, clean(args.sessionId) || "session");
        await mkdir(dir, { recursive: true, mode: shared ? 0o750 : 0o700 });
        if (!shared) await chmod(root, 0o700).catch(() => undefined);
        await chmod(dir, shared ? 0o2750 : 0o700).catch(() => undefined);
        let bytes: Buffer | undefined;
        const source = typeof args.path === "string" ? args.path.trim() : "";
        if (source) {
          try {
            if ((await stat(source)).isFile()) bytes = await readFile(source);
          } catch {
            // Gone (macOS removes dropped screenshots); fall back to the data.
          }
        }
        if (!bytes && typeof args.data === "string")
          bytes = Buffer.from(args.data, "base64");
        if (!bytes || bytes.length > 20 * 1024 * 1024)
          throw new Error("The attached file is unavailable or too large. Attach it again.");
        const destination = join(dir, `${randomUUID()}-${clean(args.name) || "attachment"}`);
        await writeFile(destination, bytes, { mode: shared ? 0o640 : 0o600, flag: "wx" });
        return destination as T;
      }
      case "harness_spawn":
        return (await this.start(id, args)) as T;
      case "harness_write": {
        const child = this.children.get(id);
        if (!child || child.stdin.destroyed)
          throw new Error("Provider process is not running");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Provider stdin write timed out")),
            15_000,
          );
          child.stdin.write(`${String(args.line)}\n`, (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
        });
        return undefined as T;
      }
      case "harness_kill":
        await this.kill(id);
        return undefined as T;
      case "harness_kill_all":
        await this.close();
        return undefined as T;
      default:
        throw new Error(`Unsupported headless process operation: ${command}`);
    }
  }

  private stopStream(id: string): void {
    this.streams.get(id)?.abort();
    this.streams.delete(id);
  }

  private async readStream(
    id: string,
    url: string,
    headers: Record<string, string> | undefined,
    controller: AbortController,
  ): Promise<void> {
    let error: string | undefined;
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream", ...headers },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(
          `OpenCode event stream returned HTTP ${response.status}`,
        );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: string[] = [];
      let dataLength = 0;
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024)
          throw new Error("OpenCode event stream frame is too large");
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (!line) {
            if (data.length)
              this.emit("harness-sse", {
                sessionId: id,
                data: data.join("\n"),
              });
            data = [];
            dataLength = 0;
          } else if (line.startsWith("data:")) {
            const piece = line.slice(5).replace(/^ /, "");
            dataLength += piece.length;
            if (dataLength > 8 * 1024 * 1024)
              throw new Error("OpenCode event stream frame is too large");
            data.push(piece);
          }
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      if (this.streams.get(id) === controller) this.streams.delete(id);
      this.emit("harness-sse-end", { sessionId: id, error });
    }
  }

  private async start(
    id: string,
    args: Record<string, unknown>,
  ): Promise<number> {
    if (this.closing) throw new Error("Host is stopping");
    // Before anything else: the agents that Ante no longer runs, whoever asks.
    const retired = args.binaryProvider;
    if (isRemoteProvider(retired) && isRetiredHarness(retired)) throw new Error(retiredNotice(retired));
    await this.kill(id);
    if (this.closing) throw new Error("Host is stopping");
    const account = args.account as { id?: string } | undefined;
    if (account?.id && account.id !== "default")
      throw new Error(
        "Named provider accounts are not supported by this host yet",
      );
    let commandArgs = args.args as string[];
    if (args.devinAskEdits) {
      if (
        args.binaryProvider !== "devin" ||
        commandArgs.length !== 1 ||
        commandArgs[0] !== "acp"
      )
        throw new Error("Edit approvals are only supported for `devin acp`");
      // `--config` is a global option, so it precedes the subcommand.
      commandArgs = [...(await devinAskEditsArgs()), ...commandArgs];
    }
    const launch = await providerLaunch(String(args.command), commandArgs);
    if (this.closing) throw new Error("Host is stopping");
    // With a separate agent OS user configured, the agent runs as that user with an allow-listed
    // environment: the owner's credentials and the host's environment never reach it.
    const view = this.agentIdentity ? agentView() : null;
    // The agent sees only shared projects: refuse plainly instead of starting it in an empty folder.
    if (view && !view.granted.some((g) => String(args.cwd) === g.target || String(args.cwd).startsWith(`${g.target}/`)))
      throw new Error("This project is not shared with agents on this machine yet. Finish its one-time setup first.");
    const agent = this.agentIdentity && view
      ? wrapForAgent(this.agentIdentity, launch, String(args.cwd), {
          ...view,
          watch: await this.guardWatch(this.agentIdentity),
        })
      : null;
    const child = spawn(
      agent ? agent.command : process.execPath,
      agent
        ? agent.args
        : [
            fileURLToPath(new URL("./provider-guard.mjs", import.meta.url)),
            launch.command,
            ...launch.args,
          ],
      {
        cwd: agent ? undefined : String(args.cwd),
        // fd 3 is the guard's watchdog when it runs as the owner; an agent's guard connects to guardWatch instead.
        stdio: agent ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: agent ? { PATH: process.env.PATH ?? "/usr/bin:/bin" } : { ...process.env, ANTE_DESKTOP_HOST: "1" },
      },
    );
    this.children.set(id, child);
    child.stdin.on("error", () => {
      /* write callbacks report failures */
    });
    this.lines(child, id, "stdout");
    this.lines(child, id, "stderr");
    child.on("close", (code) => {
      if (this.children.get(id) === child) this.children.delete(id);
      this.emit("harness-exit", { sessionId: id, code, pid: child.pid });
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return child.pid!;
  }

  private lines(
    child: ChildProcessWithoutNullStreams,
    id: string,
    stream: "stdout" | "stderr",
  ): void {
    let buffer = "";
    child[stream].setEncoding("utf8");
    child[stream].on("data", (data: string) => {
      buffer += data;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.length > 8 * 1024 * 1024) {
          void this.kill(id);
          return;
        }
        this.emit(`harness-${stream}`, { sessionId: id, line });
      }
      if (buffer.length > 8 * 1024 * 1024) {
        buffer = "";
        void this.kill(id);
      }
    });
    child[stream].on("end", () => {
      if (buffer)
        this.emit(`harness-${stream}`, { sessionId: id, line: buffer });
    });
  }

  private signal(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    try {
      if (process.platform === "win32") child.kill(signal);
      else if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* already exited */
    }
  }

  async kill(id: string): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    if (process.platform === "win32") {
      // Kill descendants while the leader still exists. Closing stdin first
      // can let the leader exit, making its remaining children untraceable.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          await exec(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 10_000 },
          );
        } catch {
          child.kill();
        }
      }
      child.stdin.destroy();
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return;
    }
    child.stdin.destroy();
    this.signal(child, "SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal(child, "SIGKILL");
        resolve();
        // The guard needs a full second to escalate against the provider's
        // separate process group before we may kill the guard itself.
      }, 3_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of this.streams.keys()) this.stopStream(id);
    await Promise.all([...this.children.keys()].map((id) => this.kill(id)));
    for (const socket of this.watchers) socket.destroy();
    this.watchServer?.close();
  }
}
