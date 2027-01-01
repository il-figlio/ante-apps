import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { HostApprovals, type AuditLog } from "./approvals";

const execFileAsync = promisify(execFile);

/**
 * Sharing a dev server through opentunnel (lane T1).
 *
 * Rules, in the order the code enforces them:
 *   - It is never a control surface. A fixed deny-list refuses the host port, the browse relay, the owner-entry
 *     viewer, SSH, VNC and anything whose listening process looks like one. An approval cannot override it.
 *   - Every share needs a desktop approval, each time. The phone and agents cannot create or approve one.
 *   - Every share is time-boxed and revocable; it ends at expiry, on revoke, on link loss, on app quit.
 *   - There is NO default public tunnel server. The owner configures one (preferably their own, inside the tailnet);
 *     with none configured, sharing is refused. A server outside loopback, tailnet and private ranges is "public"
 *     and needs an explicit opt-in.
 *   - The route name is the only secret in a tunnel URL: it is shown to the desktop and never logged or audited.
 */
export type ServerClass = "loopback" | "tailnet" | "private" | "public";

const RANK: Record<ServerClass, number> = { loopback: 0, tailnet: 1, private: 2, public: 3 };

/** Class of one literal address. Anything unrecognised is public. */
export function classifyAddress(address: string): ServerClass {
  const host = address.replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)?.[1];
  if (mapped) return classifyAddress(mapped);
  if (host === "::1" || /^127\./.test(host)) return "loopback";
  if (/^fd7a:115c:a1e0:/.test(host)) return "tailnet";
  if (isIP(host) === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    if (a === 100 && b >= 64 && b <= 127) return "tailnet";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return "private";
  }
  if (isIP(host) === 6 && /^(f[cd]|fe80)/.test(host)) return "private";
  return "public";
}

/**
 * The server class from the URL alone. A hostname is never trusted by its name: only literal addresses and
 * `localhost` are classified; every other name is "public" until it is resolved (resolveServerClass).
 * `*.ts.net` is not tailnet by name: Tailscale Funnel serves ts.net names on the public internet.
 */
export function classifyServer(api: string): { serverClass: ServerClass; host: string } {
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    throw new Error("The tunnel server must be a URL such as https://tunnel.my-tailnet.ts.net");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The tunnel server must be an http or https URL");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return { serverClass: "loopback", host };
  if (isIP(host)) return { serverClass: classifyAddress(host), host };
  return { serverClass: "public", host };
}

export type Lookup = (host: string) => Promise<string[]>;
const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

/**
 * The class by where the server actually is: the name is resolved and the worst address wins, so a `*.ts.net`
 * Funnel name (public address), a `.local` name that resolves publicly, or a name with mixed answers is "public".
 * A name that does not resolve is "public".
 */
export async function resolveServerClass(api: string, lookup: Lookup = defaultLookup): Promise<{ serverClass: ServerClass; host: string }> {
  const base = classifyServer(api);
  if (base.host === "localhost" || isIP(base.host)) return base;
  try {
    const addresses = await lookup(base.host);
    if (!addresses.length) return base;
    return { host: base.host, serverClass: addresses.map(classifyAddress).reduce((w, c) => (RANK[c] > RANK[w] ? c : w), "loopback" as ServerClass) };
  } catch {
    return base;
  }
}

export function reachDescription(serverClass: ServerClass, basicAuth: boolean): string {
  const who = {
    loopback: "Only programs on this machine",
    tailnet: "Devices on your tailnet",
    private: "Devices on your private network",
    public: "Anyone on the internet",
  }[serverClass];
  return `${who} that have the link. ${basicAuth ? "They also need the password." : "The link is the only protection."}`;
}

export type ShareSettings = { api?: string; allowPublicServer?: boolean; defaultMinutes?: number; maxMinutes?: number };

const processDeny = /(^|[\s/_-])(sshd?|Xvnc|x11vnc|vncserver|websockify|novnc|Xvfb|ante-host|browse|chrom(e|ium)|opentunnel|vault|auth-broker|ssh-agent|gpg-agent)([\s/_.-]|$)/i;

/** Ports that are control surfaces, whatever listens there. `reserved` carries this machine's live ports. */
export function denyReason(port: number, reserved: readonly number[] = []): string | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "That is not a valid port";
  if (port < 1024) return "Ports below 1024 are not dev servers";
  if (reserved.includes(port)) return "That port belongs to Ante (the host, the browser relay or the viewer)";
  if (port === 3774) return "That is the Ante host port";
  if (port >= 19988 && port <= 19997) return "That is the browser relay";
  if (port === 22 || port === 2222) return "That is an SSH port";
  if (port >= 5900 && port <= 5999) return "That is a VNC port";
  if (port === 6080 || port === 6081) return "That is the remote browser viewer";
  return undefined;
}

export function denyProcess(name: string | undefined): string | undefined {
  if (!name) return "Nothing is listening on that port, so there is no dev server to share";
  return processDeny.test(name) ? `The process listening there (${name}) is a control surface` : undefined;
}

export type Share = {
  id: string;
  port: number;
  process?: string;
  startedAt: number;
  expiresAt: number;
  /** Shown to the desktop only. Never logged. */
  url: string;
  serverClass: ServerClass;
  reach: string;
  basicAuth: boolean;
  /** Present only until the desktop claims it once (claimCredentials). */
  credentials?: { user: string; password: string };
  status: "live" | "ended";
  endedReason?: "expired" | "revoked" | "target-changed" | "project-closed" | "link-lost" | "app-quit" | "teardown-failed";
};

export type RunResult = { code: number; stdout: string; stderr: string };
export type Runner = (args: string[], env: Record<string, string>) => Promise<RunResult>;
export type ProcessInfo = { pid: number; command: string };

export type ProxyHandle = { port: number; close: () => Promise<void> };
export type ProxyFactory = (target: number, credentials: { user: string; password: string }) => Promise<ProxyHandle>;

function equalSecret(expected: string, actual: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(actual).digest();
  return timingSafeEqual(a, b);
}

function authorized(header: string | undefined, credentials: { user: string; password: string }): boolean {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "");
  if (!match) return false;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const split = decoded.indexOf(":");
  if (split < 0) return false;
  const user = decoded.slice(0, split);
  const password = decoded.slice(split + 1);
  // Both are compared; the result does not depend on which one was wrong.
  const userOk = equalSecret(credentials.user, user);
  const passOk = equalSecret(credentials.password, password);
  return userOk && passOk;
}

/**
 * HTTP basic authentication in front of a dev server, on its own loopback listener. The target cannot tell a
 * tunnelled request from a local one, so without this anyone with the link reaches the server.
 */
export const startBasicAuthProxy: ProxyFactory = async (target, credentials) => {
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    if (!authorized(request.headers.authorization, credentials)) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="Shared dev server"', "content-type": "text/plain" }).end("Authentication required");
      return;
    }
    const headers = { ...request.headers };
    delete headers.authorization;
    const upstream = httpRequest({ host: "127.0.0.1", port: target, method: request.method, path: request.url, headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
      response.end("The shared server did not answer");
    });
    request.pipe(upstream);
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!authorized(request.headers.authorization, credentials)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="Shared dev server"\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = netConnect(target, "127.0.0.1", () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        if (request.rawHeaders[i]!.toLowerCase() !== "authorization") lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
};

export const defaultRunner = (binary: string): Runner => (args, env) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    // Creating a tunnel can wait for a certificate for a few minutes.
    const timer = setTimeout(() => child.kill("SIGKILL"), 6 * 60_000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: error.message });
    });
  });

/** The process listening on a loopback port, or undefined. */
export async function lsofListener(port: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fc"], { timeout: 5_000 });
    return /^c(.+)$/m.exec(stdout)?.[1];
  } catch {
    return undefined;
  }
}

export const OTHER_USER = "a process run by another user";

/** True when the loopback port accepts a connection. */
export function probeLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function lsofIdentity(port: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { timeout: 5_000 });
    const pid = /^p(\d+)$/m.exec(stdout)?.[1];
    const name = /^c(.+)$/m.exec(stdout)?.[1];
    return pid ? `${pid}:${name ?? ""}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Linux: who owns the loopback listener, from /proc/net/tcp{,6} (readable by every user, unlike another user's
 * /proc/<pid>/fd). The row gives the socket's uid and inode, so a swap by `ante-agent` shows even though lsof run as
 * the owner cannot see that user's sockets (T2). Returns "uid:<uid>/inode:<inode>", or undefined when this is not
 * Linux or nothing listens.
 */
export function parseProcNetTcp(tables: string[], port: number): string | undefined {
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      if (f.length < 10 || f[3] !== "0A") continue;
      const local = f[1].slice(f[1].lastIndexOf(":") + 1).toUpperCase();
      if (local === hexPort) return `uid:${f[7]}/inode:${f[9]}`;
    }
  }
  return undefined;
}

export async function procListenerIdentity(port: number, read: (path: string) => string = (p) => readFileSync(p, "utf8")): Promise<string | undefined> {
  const tables: string[] = [];
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try { tables.push(read(path)); } catch { /* not Linux, or not readable */ }
  }
  return tables.length ? parseProcNetTcp(tables, port) : undefined;
}

/** lsof (the owner's own processes) joined with /proc/net/tcp (everyone's sockets, by uid and inode). */
export async function listenerIdentity(port: number): Promise<string | undefined> {
  const [lsof, proc] = await Promise.all([lsofIdentity(port), procListenerIdentity(port)]);
  return lsof || proc ? `${lsof ?? ""}|${proc ?? ""}` : undefined;
}

export async function psProcesses(): Promise<ProcessInfo[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,args="], { timeout: 5_000 });
    return stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match ? [{ pid: Number(match[1]), command: match[2]! }] : [];
    });
  } catch {
    return [];
  }
}

export type ShareManagerOptions = {
  stateDir: string;
  approvals: HostApprovals;
  audit: AuditLog;
  settings: () => ShareSettings;
  run: Runner;
  /** Ports that are Ante's own right now (host, relay, viewer). */
  reserved: () => number[];
  listener?: (port: number) => Promise<string | undefined>;
  /** A stable identity (pid and name) of the listener, to notice a swap during a live share. */
  identity?: (port: number) => Promise<string | undefined>;
  /** True when something accepts connections on the loopback port (sees listeners of other users, which lsof cannot). */
  probe?: (port: number) => Promise<boolean>;
  lookup?: Lookup;
  processes?: () => Promise<ProcessInfo[]>;
  proxy?: ProxyFactory;
  now?: () => number;
};

type Live = { identity?: string; share: Share; profile: string; env: Record<string, string>; proxy?: ProxyHandle; timer: ReturnType<typeof setTimeout> };

export class ShareManager {
  private readonly live = new Map<string, Live>();
  private readonly ended: Share[] = [];
  private readonly flagged = new Set<number>();

  constructor(private readonly options: ShareManagerOptions) {}

  private get now() {
    return this.options.now ?? Date.now;
  }

  /**
   * Ask to share a local port. Returns at once with the approval to decide; the share starts when the desktop
   * allows it. `origin` must be "desktop": the phone and agents cannot create a share.
   */
  async request(input: { port: number; minutes?: number; basicAuth?: boolean; origin?: unknown }): Promise<{ approvalId: string }> {
    if (input.origin !== "desktop") throw new Error("Only the desktop can share a dev server");
    const settings = this.options.settings();
    if (!settings.api) throw new Error("No tunnel server is configured for this machine. Set one in Settings first; Ante uses no public server by default.");
    const { serverClass, host } = await resolveServerClass(settings.api, this.options.lookup);
    if (serverClass === "public" && !settings.allowPublicServer) {
      throw new Error("The configured tunnel server is on the public internet. Allow public servers for this machine first, or point it at a server inside your tailnet.");
    }
    const minutes = Math.min(Math.max(Math.trunc(input.minutes ?? settings.defaultMinutes ?? 60), 1), settings.maxMinutes ?? 480);
    const basicAuth = input.basicAuth !== false;
    const process = await this.checkTarget(input.port);
    const { id: approvalId, decision } = this.options.approvals.request({
      kind: "tunnel.share",
      title: `Share port ${input.port} through a tunnel`,
      detail: {
        port: input.port,
        process: process ?? "unknown",
        minutes,
        server: host,
        reach: reachDescription(serverClass, basicAuth),
        warning: basicAuth ? "A password is required to visit the link." : "Anyone with the link can reach this server; the link is the only protection.",
      },
    });
    this.options.audit.record("tunnel.share.requested", { port: input.port, minutes, serverClass });
    void decision.then(async (value) => {
      if (value !== "allow") return this.options.audit.record("tunnel.share.refused", { port: input.port });
      try {
        await this.start({ port: input.port, minutes, basicAuth, serverClass, api: settings.api! });
      } catch (error) {
        this.options.audit.record("tunnel.share.failed", { port: input.port, reason: error instanceof Error ? error.message.slice(0, 120) : "error" });
      }
    });
    return { approvalId };
  }

  /** The deny-list, on the port and on the listening process. Runs before the approval and again after it. */
  private async checkTarget(port: number): Promise<string> {
    const portReason = denyReason(port, this.options.reserved());
    if (portReason) throw new Error(portReason);
    let name = await (this.options.listener ?? lsofListener)(port);
    // lsof run as the owner cannot see another user's sockets (the agent's dev server). A listener that answers on
    // loopback but cannot be named is reported as another user's process: it still needs the desktop approval.
    if (!name && (await (this.options.probe ?? probeLoopback)(port))) name = OTHER_USER;
    const processReason = denyProcess(name);
    if (processReason) throw new Error(processReason);
    return name!;
  }

  private async start(input: { port: number; minutes: number; basicAuth: boolean; serverClass: ServerClass; api: string }): Promise<Share> {
    const process = await this.checkTarget(input.port);
    const id = randomBytes(4).toString("hex");
    const profile = `ante-${id}`;
    const root = join(this.options.stateDir, "s", id);
    for (const sub of ["config", "data", "state", "run", "home"]) mkdirSync(join(root, sub), { recursive: true, mode: 0o700 });
    const env = {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_RUNTIME_DIR: join(root, "run"),
      OPENTUNNEL_API: input.api,
    };
    let proxy: ProxyHandle | undefined;
    let credentials: Share["credentials"];
    let target = input.port;
    if (input.basicAuth) {
      credentials = { user: "ante", password: randomBytes(12).toString("base64url") };
      proxy = await (this.options.proxy ?? startBasicAuthProxy)(input.port, credentials);
      target = proxy.port;
    }
    const result = await this.options.run(["--profile", profile, "route", "add", String(target)], env);
    const url = /https:\/\/\S+|http:\/\/\S+/.exec(result.stdout)?.[0];
    if (result.code !== 0 || !url) {
      await proxy?.close();
      await this.options.run(["--profile", profile, "down"], env).catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
      throw new Error("The tunnel did not start");
    }
    const startedAt = this.now();
    const expiresAt = startedAt + input.minutes * 60_000;
    const share: Share = {
      id, port: input.port, ...(process ? { process } : {}), startedAt, expiresAt, url,
      serverClass: input.serverClass, reach: reachDescription(input.serverClass, input.basicAuth), basicAuth: input.basicAuth,
      ...(credentials ? { credentials } : {}), status: "live",
    };
    const timer = setTimeout(() => void this.end(id, "expired"), input.minutes * 60_000);
    timer.unref?.();
    const identity = await (this.options.identity ?? listenerIdentity)(input.port).catch(() => undefined);
    this.watch();
    this.live.set(id, { ...(identity ? { identity } : {}), share, profile, env, ...(proxy ? { proxy } : {}), timer });
    // The route name is the only secret in the URL: audit the share, never the link.
    this.options.audit.record("tunnel.share.started", { id, port: input.port, expiresAt, serverClass: input.serverClass });
    return share;
  }

  /** Live shares, with credentials removed (they are handed out once, with the response that created the share). */
  list(): Share[] {
    this.sweep();
    return [...this.live.values()].map(({ share }) => withoutCredentials(share));
  }

  /** The basic-auth password of a share, handed out once to the desktop that asks; later calls get nothing. */
  claimCredentials(id: string): { user: string; password: string } | undefined {
    const entry = this.live.get(id);
    const credentials = entry?.share.credentials;
    if (entry) delete entry.share.credentials;
    return credentials;
  }

  recentlyEnded(): Share[] {
    return this.ended.map(withoutCredentials);
  }

  /**
   * T2: the deny-list is applied again while a share is live. A share ends when its port becomes a control
   * surface, stops being a dev server, or another process takes the port. Run it on an interval with watch().
   */
  async recheck(): Promise<string[]> {
    const ended: string[] = [];
    for (const [id, entry] of [...this.live]) {
      let changed = false;
      try {
        await this.checkTarget(entry.share.port);
        const now = await (this.options.identity ?? listenerIdentity)(entry.share.port).catch(() => undefined);
        // A listener we could name at the start and can no longer name has been replaced or hidden: end the share.
        if (entry.identity && now !== entry.identity) changed = true;
      } catch {
        changed = true;
      }
      if (changed) {
        await this.end(id, "target-changed");
        ended.push(id);
      }
    }
    return ended;
  }

  private watcher: ReturnType<typeof setInterval> | undefined;
  watch(intervalMs = 15_000) {
    if (this.watcher) return;
    this.watcher = setInterval(() => void this.recheck(), intervalMs);
    this.watcher.unref?.();
  }
  unwatch() {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = undefined;
  }

  /** Expiry by clock as well as by timer, so a suspended machine cannot keep a share past its time. */
  sweep() {
    for (const { share } of this.live.values()) if (this.now() >= share.expiresAt) void this.end(share.id, "expired");
  }

  async revoke(id: string): Promise<boolean> {
    return this.end(id, "revoked");
  }

  /** Project close, link loss and app quit end shares through here. */
  async stopAll(reason: "project-closed" | "link-lost" | "app-quit") {
    await Promise.all([...this.live.keys()].map((id) => this.end(id, reason)));
  }

  private async end(id: string, reason: NonNullable<Share["endedReason"]>): Promise<boolean> {
    const entry = this.live.get(id);
    if (!entry) return false;
    this.live.delete(id);
    clearTimeout(entry.timer);
    if (!this.live.size) this.unwatch();
    let failed = false;
    for (const args of [["--profile", entry.profile, "down"], ["--profile", entry.profile, "delete", "--yes"]]) {
      const result = await this.options.run(args, entry.env).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (result.code !== 0) failed = true;
    }
    await entry.proxy?.close();
    if (!failed) rmSync(join(this.options.stateDir, "s", id), { recursive: true, force: true });
    const endedReason = failed ? "teardown-failed" : reason;
    this.ended.unshift({ ...withoutCredentials(entry.share), url: "", status: "ended", endedReason });
    this.ended.length = Math.min(this.ended.length, 20);
    this.options.audit.record("tunnel.share.ended", { id, reason: endedReason, port: entry.share.port });
    return true;
  }

  /** Tunnel clients running on this machine that the host did not start. Flagged once each. */
  async foreignTunnels(): Promise<ProcessInfo[]> {
    const ours = new Set([...this.live.values()].map((entry) => entry.profile));
    const found = (await (this.options.processes ?? psProcesses)()).filter((process) => {
      if (!/(^|[\s/])opentunnel(\s|$)/.test(process.command)) return false;
      const profile = /--profile\s+(\S+)/.exec(process.command)?.[1];
      return !(profile && ours.has(profile));
    });
    for (const process of found) {
      if (this.flagged.has(process.pid)) continue;
      this.flagged.add(process.pid);
      this.options.audit.record("tunnel.foreign.detected", { pid: process.pid });
    }
    return found;
  }
}

function withoutCredentials(share: Share): Share {
  const { credentials: _credentials, ...rest } = share;
  return rest;
}
