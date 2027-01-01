// Machine-level host methods (REMOTE_MACHINES_SPEC.md 1.3): bootstrap.*, machine.stats, ports.*,
// auth.*, vault.*, actions.*. Each group is a capability the desktop checks before calling.
// The server only dispatches here; every effect goes through injected dependencies.
import { cleanupPrivilegedEnv, planPrivileged, privilegedEnv, trustedResolver } from "./privileged";
import { spawn } from "node:child_process";
import { safeExec, setAgentGitRunner, sudoAgentRunner } from "./safe-git";
import { mkdirSync, writeFileSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { ActionBroker } from "./actions";
import { AuditLog } from "./audit";
import { AuthBroker, ADAPTERS, type ChildHandle } from "./auth/broker";
import { RECIPES, recipe } from "./bootstrap/recipes";
import { defaultRecipeIds, probe, runRecipes, type Exec, type RecipeResult } from "./bootstrap/runner";
import { agentEnvironment, agentSandbox, boxConfigMounts, agentUserScript, agentView, grantedProjects, projectGrantScript, projectRevokeScript, readAgentIdentity, type AgentIdentity } from "./bootstrap/agent-user";
import { listPorts, type PortSys } from "./ports";
import { MachineStatsCollector } from "./stats";
import { Vault } from "./vault";

const execp = safeExec; // git calls get GIT_HARDEN and a sanitized env
export const MACHINE_CAPABILITIES = [
  "bootstrap.recipes", "machine.stats", "ports", "auth.broker", "actions.privileged", "vault",
] as const;

export type MachineServices = {
  directory: string;
  audit: AuditLog;
  vault: Vault;
  actions: ActionBroker;
  auth: AuthBroker;
  asAgent: (argv: string[]) => string[];
  stats: MachineStatsCollector;
  exec: Exec;
  portSys: PortSys;
  agent: AgentIdentity | null;
  bootstrap: { running: boolean; results: RecipeResult[]; startedAt?: number };
  ownerName: string;
  guardSource: string;
  stageDir: string;
  projects: () => { id: string; cwd: string }[];
};

const str = (v: unknown, max = 200) => {
  if (typeof v !== "string" || !v || v.length > max) throw new Error("Invalid parameter");
  return v;
};

export function realExec(): Exec {
  const home = homedir();
  const stageRoot = join(home, ".ante-host", "bootstrap-stage");
  return {
    home,
    arch: process.arch === "arm64" ? "arm64" : "x64",
    platform: process.platform === "darwin" ? "darwin" : "linux",
    async run(argv, opts) {
      try {
        const { stdout, stderr } = await execp(argv[0], argv.slice(1), {
          timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, PATH: `${home}/.local/bin:${process.env.PATH ?? ""}`, ...opts?.env },
        });
        return { code: 0, stdout, stderr };
      } catch (e) {
        const err = e as { code?: number | string; stdout?: string; stderr?: string };
        return { code: typeof err.code === "number" ? err.code : 127, stdout: err.stdout ?? "", stderr: err.stderr ?? String(e) };
      }
    },
    async fetch(url) {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(5 * 60_000) });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      return Buffer.from(await res.arrayBuffer());
    },
    async stage(file, data) {
      mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
      const path = join(stageRoot, file.replace(/[^A-Za-z0-9._-]/g, "_"));
      writeFileSync(path, data, { mode: 0o600 });
      return path;
    },
  };
}

function realChild(argv: string[]): ChildHandle {
  const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const lines: ((l: string) => void)[] = [];
  const feed = (s: NodeJS.ReadableStream) => {
    let buf = "";
    s.setEncoding("utf8");
    s.on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); lines.forEach((cb) => cb(l)); }
      if (buf.length > 4096) buf = "";
    });
  };
  feed(child.stdout); feed(child.stderr);
  return { onLine: (cb) => lines.push(cb), onExit: (cb) => child.on("close", cb), kill: () => child.kill("SIGTERM") };
}

export function createMachineServices(opts: {
  directory: string;
  projects: () => { id: string; cwd: string }[];
  sessionPids?: () => number[];
  guardSource: string;
}): MachineServices {
  const { directory } = opts;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const audit = new AuditLog(directory);
  const vault = new Vault(directory);
  const exec = realExec();
  const agent = readAgentIdentity(directory);
  const shell = async (argv: string[]) => (await execp(argv[0], argv.slice(1), { timeout: 10_000 }).catch(() => ({ stdout: "" }))).stdout;
  const stats = new MachineStatsCollector({ read: (p) => readFile(p, "utf8"), run: shell, now: Date.now }, opts.sessionPids);
  const inside = (cwd: string) => opts.projects().find((p) => cwd === p.cwd || cwd.startsWith(`${p.cwd}/`)) ?? null;
  const actions = new ActionBroker({
    directory, audit, projectOf: inside,
    branchOf: async (cwd) => (await shell(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"])).trim() || undefined,
    plan: (argv, cwd, projectCwd) => planPrivileged(argv, cwd, projectCwd, { resolve: trustedResolver({ projectRoots: () => opts.projects().map((p) => p.cwd), agentHome: agent?.home }) }),
    run: (_argv, _cwd, plan) => {
      // The host runs only the pinned binary it resolved itself (never the agent's argv[0]), with a sanitized
      // env, owner-gated vault credentials, and no shims on PATH. No plan means no run.
      if (!plan) return Promise.resolve({ code: 126, stdout: "", stderr: "No resolved command" });
      return new Promise((resolve) => {
        const env = privilegedEnv(plan, vault.ownerGatedEnv());
        const c = spawn(plan.file, plan.args, { cwd: plan.cwd, env });
        c.once("close", () => cleanupPrivilegedEnv(env));
        let stdout = "", stderr = "";
        c.stdout.on("data", (d) => (stdout = (stdout + d).slice(-256 * 1024)));
        c.stderr.on("data", (d) => (stderr = (stderr + d).slice(-256 * 1024)));
        c.on("error", (e) => resolve({ code: 127, stdout, stderr: String(e) }));
        c.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
    },
  });
  // H2: worktree-only git runs as ante-agent, in the same view of the granted projects as its sessions.
  setAgentGitRunner(agent ? sudoAgentRunner(agent, (cwd) => { const v = agentView(agent); return agentSandbox(v.ownerHome, v.granted, cwd, v.tmp); }) : null);
  // Provider logins run as the agent in the same sandbox as its sessions, from its own home: one shape of "run as the agent".
  const asAgent = (argv: string[]) => {
    if (!agent) return argv;
    const v = agentView(agent);
    if (agent.box) {
      // Ante's own commands (sign-in, accounts, models), with the same fixed settings as a turn.
      const [program, ...args] = argv;
      // A sign-in says its process number first, so that kill can end a cancelled one (host/auth/box-login.ts).
      const run =
        program === "/usr/bin/kill" && /^\d+$/.test(args.join(" ")) ? [program]
        : program !== "/usr/local/bin/ante" ? undefined
        : args[0] === "auth" && args[1] === "login" ? ["/bin/sh", "-c", 'echo "ante-box-pid $$" >&2; exec "$0" "$@"', agent.box.ante]
        : [agent.box.ante];
      if (!run) throw new Error("A Box runs Ante only");
      const env = Object.entries(agentEnvironment(agent)).map(([k, value]) => `${k}=${value}`);
      return ["sudo", "-n", "-u", agent.user, "-H", "--", ...agentSandbox(v.ownerHome, v.granted, agent.home, v.tmp, boxConfigMounts(agent, v.granted, v.ownerHome)), "env", "-i", ...env, ...run, ...args];
    }
    return ["sudo", "-n", "-u", agent.user, "-H", "--", ...agentSandbox(v.ownerHome, v.granted, agent.home, v.tmp), "env", "-i", `HOME=${agent.home}`, `PATH=${agent.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`, ...argv];
  };
  const wrap = (argv: string[], runAs: "owner" | "agent") => (runAs === "agent" ? asAgent(argv) : argv);
  const auth = new AuthBroker({
    audit,
    spawn: (argv, o) => realChild(wrap(argv, o.runAs)),
    run: async (argv, o) => { const r = await exec.run(wrap(argv, o.runAs)); return { code: r.code, stdout: r.stdout }; },
    which: async (cli) => ((await exec.run(["sh", "-c", `command -v ${cli}`])).stdout.trim() || null),
    asAgent,
  });
  const portSys: PortSys = {
    platform: process.platform === "darwin" ? "darwin" : "linux",
    run: shell,
    cwdOf: async (pid) => { try { return process.platform === "linux" ? readlinkSync(`/proc/${pid}/cwd`) : (await shell(["lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn"])).split("\n").find((l) => l[0] === "n")?.slice(1); } catch { return undefined; } },
    sessionPids: opts.sessionPids ?? (() => []),
    parentOf: async (pid) => { const n = Number((await shell(["ps", "-o", "ppid=", "-p", String(pid)])).trim()); return n > 1 ? n : undefined; },
    projects: opts.projects,
  };
  return {
    directory, audit, vault, actions, auth, stats, exec, portSys, agent, asAgent,
    bootstrap: { running: false, results: [] },
    ownerName: userInfo().username, guardSource: opts.guardSource, stageDir: join(directory, "agent-stage"),
    projects: opts.projects,
  };
}

/** Recipe list with live probe results; nothing changes on the machine. */
async function recipeStates(s: MachineServices) {
  return Promise.all(RECIPES.map(async (r) => ({
    id: r.id, title: r.title, needsSudo: r.needsSudo, default: r.default, runAs: r.runAs ?? "owner",
    requiresAnteLinux: r.requiresAnteLinux === true,
    state: r.requiresAnteLinux ? "requires-ante-linux" : !r.platforms.includes(s.exec.platform) ? "unsupported-platform"
      : (await probe(r, s.exec)) ? "already-installed" : "missing",
  })));
}

export async function handleMachineMethod(
  s: MachineServices,
  method: string,
  p: Record<string, unknown>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  const done = (result: unknown) => ({ handled: true as const, result });
  const touchable = method.startsWith("actions.") || method.startsWith("auth.");
  if (touchable) s.stats.touch();
  switch (method) {
    case "bootstrap.recipes":
      return done({ recipes: await recipeStates(s), agentUser: s.agent ? "configured" : "not-configured", running: s.bootstrap.running });
    case "bootstrap.plan": {
      const ids = Array.isArray(p.ids) ? p.ids.map((i) => str(i, 40)) : defaultRecipeIds();
      for (const id of ids) if (!recipe(id)) throw new Error(`Unknown recipe: ${id}`);
      return done({ ids, agentUserScript: ids.includes("agent-user") ? agentUserScript(s.ownerName, homedir(), s.guardSource, s.stageDir) : undefined });
    }
    case "bootstrap.run": {
      if (s.bootstrap.running) throw new Error("A bootstrap run is already in progress");
      const ids = Array.isArray(p.ids) ? p.ids.map((i) => str(i, 40)) : defaultRecipeIds();
      const confirmed = Array.isArray(p.confirmed) ? p.confirmed.map((i) => str(i, 40)) : [];
      s.bootstrap = { running: true, results: [], startedAt: Date.now() };
      s.audit.write({ event: "bootstrap.run", ids });
      // Progress is read with bootstrap.status; the call itself returns at once.
      void runRecipes(ids, s.exec, {
        confirmed, agentUserScript: agentUserScript(s.ownerName, homedir(), s.guardSource, s.stageDir),
        onProgress: (r) => { s.bootstrap.results.push(r); s.audit.write({ event: "bootstrap.step", id: r.id, state: r.state }); },
      }).catch((e) => s.bootstrap.results.push({ id: "bootstrap", state: "failed", message: String(e?.message ?? e).slice(0, 300) }))
        .finally(() => { s.bootstrap.running = false; });
      return done({ started: true });
    }
    case "bootstrap.projects": {
      // Which projects the agent user may work in, and the sudo commands that grant or revoke one.
      // Read-only: the host never runs them; granted is read from the bind mounts that exist.
      if (!s.agent) return done({ agentUser: "not-configured", projects: [] });
      const agent = s.agent.user;
      const granted = new Set(grantedProjects(s.ownerName).map((g) => g.target));
      return done({
        agentUser: "configured",
        projects: s.projects().map((p) => {
          try {
            return { id: p.id, path: p.cwd, granted: granted.has(p.cwd), grantScript: projectGrantScript(p.cwd, s.ownerName, agent), revokeScript: projectRevokeScript(p.cwd, s.ownerName, agent) };
          } catch {
            return { id: p.id, path: p.cwd, granted: granted.has(p.cwd), unsupported: "The path has characters a grant cannot use (only letters, digits, . _ - and /)." };
          }
        }),
      });
    }
    case "bootstrap.status":
      return done({ running: s.bootstrap.running, results: s.bootstrap.results, startedAt: s.bootstrap.startedAt });
    case "machine.stats":
      return done({ ...(await s.stats.collect()), hostname: hostname() });
    case "ports.list":
      return done(await listPorts(s.portSys));
    case "auth.providers":
      return done(await s.auth.providers());
    case "auth.status":
      return done(await s.auth.status(str(p.provider, 30)));
    case "auth.statusAll":
      return done(await Promise.all(ADAPTERS.map((a) => s.auth.status(a.provider))));
    case "auth.begin":
      return done(await s.auth.begin(str(p.provider, 30)));
    case "auth.poll":
      return done(s.auth.poll(str(p.flowId, 64)));
    case "auth.cancel":
      return done(s.auth.cancel(str(p.flowId, 64)));
    case "auth.revoke":
      return done(await s.auth.revoke(str(p.provider, 30)));
    case "auth.revokeAll": {
      const out = await s.auth.revokeAll();
      return done({ providers: out, vaultCleared: s.vault.clear() });
    }
    case "vault.list":
      return done({ entries: s.vault.list(), expiring: s.vault.expiring() });
    case "vault.put": {
      // "Use a token from this Mac": per credential, with the machine name typed back (spec 2.4).
      const source = p.source === "this-mac" ? "this-mac" : "entered";
      if (source === "this-mac" && p.confirmMachine !== hostname()) throw new Error("Type the machine name to confirm copying a token from this Mac");
      const cls = p.class === "agent-readable" ? "agent-readable" : "owner-gated";
      const e = s.vault.put({ name: str(p.name, 64), provider: str(p.provider, 30), class: cls, scopes: typeof p.scopes === "string" ? p.scopes.slice(0, 200) : undefined, expiresAt: Number.isFinite(p.expiresAt) ? Number(p.expiresAt) : undefined, source }, str(p.value, 8192));
      s.audit.write({ event: "vault.put", name: e.name, provider: e.provider, class: e.class, source });
      return done(e);
    }
    case "vault.delete":
      s.audit.write({ event: "vault.delete", name: String(p.name ?? "") });
      return done({ deleted: s.vault.delete(str(p.name, 64)) });
    case "actions.list":
      return done(s.actions.list(typeof p.status === "string" ? (p.status as never) : undefined));
    case "actions.decide":
      // The desktop is the only decider; the host records that, and a phone can never reach this method.
      return done(await s.actions.decide(str(p.id, 64), p.decision === "approve" ? "approve" : "deny", "desktop"));
    default:
      return { handled: false };
  }
}
