// Headless auth broker (REMOTE_MACHINES_SPEC.md 2.1-2.5, lane A1). It runs the vendor's own CLI
// login on the remote and relays only a verification URL and a user code. The token is minted on
// the remote and never crosses the desktop. The broker never implements OAuth itself.
import { chmodSync, existsSync, statSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { verificationUrlAllowed } from "../../src/features/connections/model/authUrls";
import type { AuditLog } from "../audit";

export type AuthAdapter = {
  provider: string;
  title: string;
  cli: string;
  /** "device": brokered flow. "terminal": the vendor CLI has no known headless flow; use the sign-in terminal. */
  mode: "device" | "terminal";
  begin: string[];
  /** Exit 0 means signed in. */
  statusArgv: string[];
  revoke: string[];
  /** Run as the agent OS user (model-provider CLIs) rather than the owner. */
  runAs: "owner" | "agent";
  /** Files and directories (relative to home) the CLI stores credentials in. */
  storage: string[];
  vendorRevokeUrl: string;
  /** Needs a loopback callback if no device flow (wrangler --browser=false). */
  callbackPort?: number;
};

export const ADAPTERS: AuthAdapter[] = [
  { provider: "github", title: "GitHub", cli: "gh", mode: "device", runAs: "owner",
    begin: ["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"],
    statusArgv: ["gh", "auth", "status"], revoke: ["gh", "auth", "logout", "--hostname", "github.com"],
    storage: [".config/gh"], vendorRevokeUrl: "https://github.com/settings/applications" },
  { provider: "vercel", title: "Vercel", cli: "vercel", mode: "device", runAs: "owner",
    begin: ["vercel", "login"], statusArgv: ["vercel", "whoami"], revoke: ["vercel", "logout"],
    storage: [".local/share/com.vercel.cli", ".config/com.vercel.cli"], vendorRevokeUrl: "https://vercel.com/account/tokens" },
  { provider: "cloudflare", title: "Cloudflare", cli: "wrangler", mode: "device", runAs: "owner",
    begin: ["wrangler", "login", "--device"], statusArgv: ["wrangler", "whoami"], revoke: ["wrangler", "logout"],
    storage: [".config/.wrangler", ".wrangler"], vendorRevokeUrl: "https://dash.cloudflare.com/profile/api-tokens", callbackPort: 8976 },
  { provider: "docker", title: "Docker Hub", cli: "docker", mode: "device", runAs: "owner",
    begin: ["docker", "login"], statusArgv: ["docker", "system", "info"], revoke: ["docker", "logout"],
    storage: [".docker"], vendorRevokeUrl: "https://app.docker.com/settings/personal-access-tokens" },
  { provider: "npm", title: "npm", cli: "npm", mode: "terminal", runAs: "owner",
    begin: ["npm", "login", "--auth-type=web"], statusArgv: ["npm", "whoami"], revoke: ["npm", "logout"],
    storage: [".npmrc"], vendorRevokeUrl: "https://www.npmjs.com/settings/~/tokens" },
  { provider: "ante", title: "Ante models", cli: "ante", mode: "terminal", runAs: "agent",
    begin: ["ante", "auth"], statusArgv: ["ante", "auth", "list", "--json"], revoke: [],
    storage: [".ante"], vendorRevokeUrl: "" },
  { provider: "claude", title: "Claude", cli: "claude", mode: "terminal", runAs: "agent",
    begin: ["claude", "login"], statusArgv: ["claude", "--version"], revoke: ["claude", "logout"],
    storage: [".claude"], vendorRevokeUrl: "https://claude.ai/settings" },
  { provider: "codex", title: "Codex", cli: "codex", mode: "terminal", runAs: "agent",
    begin: ["codex", "login"], statusArgv: ["codex", "--version"], revoke: ["codex", "logout"],
    storage: [".codex"], vendorRevokeUrl: "https://chatgpt.com/" },
];
export const adapter = (p: string) => ADAPTERS.find((a) => a.provider === p);

const TOKEN_SHAPES = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|Bearer\s+[A-Za-z0-9._-]{20,})/g;
/** Nothing token-like survives into logs or flow transcripts. */
export const scrub = (text: string) => text.replace(TOKEN_SHAPES, "<token>");

/** Extracts a verification URL and a user code from one output line. */
export function parsePrompt(line: string): { url?: string; code?: string; callbackPort?: number } {
  const out: { url?: string; code?: string; callbackPort?: number } = {};
  const url = line.match(/https:\/\/[^\s"'<>)]+/);
  if (url) out.url = url[0].replace(/[.,;]+$/, "");
  const code = line.match(/(?:code|Code|CODE)[^A-Z0-9\n]{0,24}([A-Z0-9]{3,6}-[A-Z0-9]{3,6})\b/) ?? line.match(/^\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*$/);
  if (code) out.code = code[1];
  const port = line.match(/localhost:(\d{2,5})/);
  if (port) out.callbackPort = Number(port[1]);
  return out;
}

export type FlowState = "starting" | "waiting" | "done" | "failed" | "cancelled" | "expired" | "use-terminal";
export type Flow = {
  id: string; provider: string; state: FlowState; startedAt: number; expiresAt: number;
  verificationUri?: string; userCode?: string; callbackPort?: number; message?: string;
  /** False when the URL is off the provider's list: shown as text with a warning, not openable. */
  uriAllowed?: boolean;
  /** For use-terminal. */
  terminalCommand?: string[];
};

export type ChildHandle = {
  onLine(cb: (line: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
};
export type BrokerDeps = {
  spawn: (argv: string[], opts: { runAs: "owner" | "agent" }) => ChildHandle;
  run: (argv: string[], opts: { runAs: "owner" | "agent" }) => Promise<{ code: number; stdout: string }>;
  which: (cli: string) => Promise<string | null>;
  audit: AuditLog;
  home?: string;
  now?: () => number;
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => { clear(): void };
  /** Wraps an argv so it runs as the agent user, for the sign-in terminal. */
  asAgent?: (argv: string[]) => string[];
};

export class AuthBroker {
  private flows = new Map<string, { flow: Flow; child?: ChildHandle; timer?: { clear(): void } }>();
  constructor(private deps: BrokerDeps) {}
  private now() { return (this.deps.now ?? Date.now)(); }
  private home() { return this.deps.home ?? homedir(); }

  async providers() {
    return Promise.all(ADAPTERS.map(async (a) => ({ provider: a.provider, title: a.title, mode: a.mode, runAs: a.runAs, installed: !!(await this.deps.which(a.cli)) })));
  }

  /** Never returns a token: signed in or not, where it is stored, and the file mode. */
  async status(provider: string) {
    const a = adapter(provider);
    if (!a) throw new Error("Unknown provider");
    const installed = !!(await this.deps.which(a.cli));
    const signedIn = installed && (await this.deps.run(a.statusArgv, { runAs: a.runAs }).then((r) => r.code === 0, () => false));
    const storage = this.inspectStorage(a);
    return { provider, installed, signedIn, storage, vendorRevokeUrl: a.vendorRevokeUrl, runAs: a.runAs };
  }

  /** Where credentials sit and whether it is a file or a keyring; fixes loose modes on files and directories. */
  inspectStorage(a: AuthAdapter) {
    const found: { path: string; mode: number; fixed: boolean }[] = [];
    const visit = (path: string, dir: boolean) => {
      const want = dir ? 0o700 : 0o600;
      const mode = statSync(path).mode & 0o777;
      let fixed = false;
      if (mode & 0o077) { chmodSync(path, want); fixed = true; }
      found.push({ path, mode: fixed ? want : mode, fixed });
    };
    if (a.runAs === "agent") return { kind: "agent-home" as const, files: found };
    for (const rel of a.storage) {
      const p = join(this.home(), rel);
      if (!existsSync(p)) continue;
      const isDir = statSync(p).isDirectory();
      visit(p, isDir);
      if (isDir) for (const e of readdirSync(p, { withFileTypes: true })) if (e.isFile()) visit(join(p, e.name), false);
    }
    return { kind: found.length ? ("file" as const) : ("none" as const), files: found };
  }

  async begin(provider: string): Promise<Flow> {
    const a = adapter(provider);
    if (!a) throw new Error("Unknown provider");
    if (!(await this.deps.which(a.cli))) throw new Error(`${a.cli} is not installed on this machine`);
    const base: Flow = { id: randomUUID(), provider, state: "starting", startedAt: this.now(), expiresAt: this.now() + (this.deps.timeoutMs ?? 5 * 60_000) };
    this.deps.audit.write({ event: "auth.begin", provider });
    if (a.mode === "terminal") {
      const argv = a.runAs === "agent" && this.deps.asAgent ? this.deps.asAgent(a.begin) : a.begin;
      const flow = { ...base, state: "use-terminal" as const, terminalCommand: argv, message: "Finish sign-in in a terminal on this machine" };
      this.flows.set(flow.id, { flow });
      return flow;
    }
    const entry: { flow: Flow; child?: ChildHandle; timer?: { clear(): void } } = { flow: base };
    this.flows.set(base.id, entry);
    const child = this.deps.spawn(a.begin, { runAs: a.runAs });
    entry.child = child;
    child.onLine((raw) => {
      const p = parsePrompt(scrub(raw));
      const f = entry.flow;
      if (p.url) { f.verificationUri = p.url; f.uriAllowed = verificationUrlAllowed(provider, p.url); }
      if (p.code) f.userCode = p.code;
      if (p.callbackPort) f.callbackPort = p.callbackPort;
      if ((f.verificationUri || f.userCode) && f.state === "starting") f.state = "waiting";
    });
    child.onExit(async (code) => {
      entry.timer?.clear();
      const f = entry.flow;
      if (f.state === "cancelled" || f.state === "expired") return;
      const ok = code === 0 && (await this.deps.run(a.statusArgv, { runAs: a.runAs }).then((r) => r.code === 0, () => false));
      f.state = ok ? "done" : "failed";
      f.message = ok ? undefined : "Sign-in did not complete";
      // User codes are dropped when a flow ends.
      delete f.userCode; delete f.verificationUri;
      if (ok && a.runAs === "owner") this.inspectStorage(a);
      this.deps.audit.write({ event: ok ? "auth.completed" : "auth.failed", provider });
    });
    const setTimer = this.deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); return { clear: () => clearTimeout(t) }; });
    entry.timer = setTimer(() => {
      if (entry.flow.state === "starting" || entry.flow.state === "waiting") {
        entry.flow.state = "expired"; delete entry.flow.userCode; delete entry.flow.verificationUri;
        entry.child?.kill();
        this.deps.audit.write({ event: "auth.expired", provider });
      }
    }, this.deps.timeoutMs ?? 5 * 60_000);
    return entry.flow;
  }

  poll(id: string): Flow {
    const e = this.flows.get(id);
    if (!e) throw new Error("Unknown sign-in flow");
    return { ...e.flow };
  }
  cancel(id: string): Flow {
    const e = this.flows.get(id);
    if (!e) throw new Error("Unknown sign-in flow");
    if (e.flow.state === "starting" || e.flow.state === "waiting") {
      e.flow.state = "cancelled"; delete e.flow.userCode; delete e.flow.verificationUri;
      e.timer?.clear(); e.child?.kill();
      this.deps.audit.write({ event: "auth.cancelled", provider: e.flow.provider });
    }
    return { ...e.flow };
  }
  /** Runs the CLI's logout. Local logout does not always revoke server-side, so the vendor page is returned. */
  async revoke(provider: string) {
    const a = adapter(provider);
    if (!a) throw new Error("Unknown provider");
    if (!a.revoke.length) return { provider, loggedOut: false, useTerminal: true, vendorRevokeUrl: a.vendorRevokeUrl };
    const res = await this.deps.run(a.revoke, { runAs: a.runAs }).catch(() => ({ code: 1, stdout: "" }));
    this.deps.audit.write({ event: "auth.revoked", provider, ok: res.code === 0 });
    return { provider, loggedOut: res.code === 0, vendorRevokeUrl: a.vendorRevokeUrl };
  }
  async revokeAll() {
    const out = [];
    for (const a of ADAPTERS) if (await this.deps.which(a.cli)) out.push(await this.revoke(a.provider));
    return out;
  }
}
