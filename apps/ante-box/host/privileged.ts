// Turns an agent-supplied argv into the exact command the host runs as the owner (H1).
// argv[0] is never trusted: it must be a bare tool name, and the host resolves the binary itself.
// The result is what the approval shows: the pinned binary, every flag, and the cwd.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { assertSafeDestination, assertSafeRepoConfig, GIT_HARDEN, GIT_HARDEN_ENV, ownerPinArgs, ownerPinEnv, isConfigOrDirOption, isProgramOption, isRecurseSubmodules, sanitizedEnv } from "./safe-git";

/** The registry the vault's NPM_TOKEN belongs to. Publishing anywhere else is refused (H3). */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

export const PRIVILEGED_TOOLS = ["git", "gh", "vercel", "wrangler", "docker", "npm", "pnpm", "yarn", "terraform", "tofu"] as const;
export type PrivilegedPlan =
  | { ok: true; file: string; args: string[]; env: Record<string, string>; display: string[]; cwd: string; notice?: string; /** npm, pnpm or yarn: the pinned registry; the project's rc files are ignored. */ registry?: string }
  | { ok: false; reason: string };

export type PlanDeps = {
  /** Resolves a tool name to an absolute binary the host trusts; null when none. */
  resolve: (tool: string) => string | null;
  /** Throws when the repo's own config is dangerous (git only). */
  checkRepo?: (cwd: string) => Promise<void>;
  /** Throws unless where a git push would go is a remote https/ssh host (H1). */
  checkDestination?: (cwd: string, args: string[]) => Promise<unknown>;
  /** Registry the owner's NPM_TOKEN is for; default registry.npmjs.org. */
  pinnedRegistry?: string;
  /** Reads a project file, or null. */
  readProjectFile?: (path: string) => string | null;
  realpath?: (p: string) => string;
};

const NOTICE: Record<string, string> = {
  npm: "npm publish runs with --ignore-scripts, to the pinned registry shown, with the project's .npmrc ignored; the package contents still come from the project.",
  pnpm: "pnpm publish runs with --ignore-scripts, to the pinned registry shown, with the project's .npmrc ignored; the package contents still come from the project.",
  yarn: "yarn publish runs with scripts disabled, to the pinned registry (YARN_NPM_REGISTRY_SERVER); the package contents still come from the project.",
  wrangler: "wrangler deploys what the project holds; it is refused when wrangler config defines a build command.",
  vercel: "vercel uploads the project folder and runs its build remotely.",
};

const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

const GIT_PLAIN_GLOBALS = new Set(["--no-pager", "--paginate", "-p", "-P", "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);
const GIT_PATH_GLOBALS = ["-C", "--git-dir", "--work-tree"];

function vetGit(args: string[], cwd: string, root: string, rp: (p: string) => string): { ok: true; args: string[] } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const globals: string[] = [];
  let i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const a = args[i];
    if (a === "-c" || (a.startsWith("-c") && a.length > 2 && !a.startsWith("--")) || a.startsWith("--config-env")) return no("git -c / --config-env can run a program: refused");
    if (a === "--exec-path" || a.startsWith("--exec-path=")) return no("git --exec-path replaces git's own helpers: refused");
    if (isProgramOption(a)) return no(`git ${a.split("=")[0]} runs a program: refused`);
    const pathOpt = GIT_PATH_GLOBALS.find((o) => a === o || (o.startsWith("--") && a.startsWith(`${o}=`)));
    if (pathOpt) {
      let value: string | undefined;
      if (a === pathOpt) { value = args[++i]; globals.push(a, value ?? ""); } else { value = a.slice(a.indexOf("=") + 1); globals.push(a); }
      if (value === undefined) return no(`${pathOpt} needs a value`);
      let real: string;
      try { real = rp(resolve(cwd, value)); } catch { return no(`${pathOpt} points at a path that does not exist`); }
      if (!inside(real, root)) return no(`git ${pathOpt} points outside the project: refused`);
      continue;
    }
    if (a === "--namespace") { globals.push(a, args[++i] ?? ""); continue; }
    if (a.startsWith("--namespace=") || GIT_PLAIN_GLOBALS.has(a)) { globals.push(a); continue; }
    return no(`git option ${a} is not allowed before the subcommand`);
  }
  if (args[i] !== "push") return no("Only git push runs on the host");
  const rest = args.slice(i + 1);
  for (const a of rest) {
    if (isProgramOption(a)) return no(`git push ${a.split("=")[0]} runs a program: refused`);
    if (/^(ext|fd)::/.test(a) || /^[^/\s]*:*(ext|fd)::/.test(a)) return no("git push to an ext:: transport runs a program: refused");
    if (isConfigOrDirOption(a)) return no("git push cannot set config or change directory (-c, -C, --config-env): refused");
    if (isRecurseSubmodules(a)) return no("git push --recurse-submodules runs git inside each submodule with the submodule's own config: refused");
  }
  return { ok: true, args: [...globals, "push", ...rest] };
}

const norm = (u: string) => u.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "").toLowerCase();
const REFUSED_NPMRC_KEYS = /^(_auth|_authtoken|_password|username|ca|cafile|cert|key|certfile|keyfile|strict-ssl|proxy|https-proxy|http-proxy|noproxy|replace-registry-host|script-shell|node-options|onload-script|prefix|globalconfig|userconfig|git)$/i;

/** Why a project .npmrc (agent-writable) must not be honoured by an owner-run publish, or undefined. */
export function vetNpmrc(text: string, pinned: string): string | undefined {
  const pinnedUrl = new URL(pinned);
  const pinnedAuthPrefix = `//${pinnedUrl.host}${pinnedUrl.pathname}`.replace(/\/+$/, "").toLowerCase();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (/(^|:)registry$/i.test(key)) {
      if (norm(value) !== norm(pinned)) return `the project .npmrc sets ${key} to something other than the pinned registry ${pinned}`;
      continue;
    }
    const scoped = /^(\/\/[^:]*\/?):?(.*)$/.exec(key);
    if (key.startsWith("//") && scoped) {
      const host = scoped[1].replace(/\/+$/, "").toLowerCase();
      const what = key.slice(key.lastIndexOf(":") + 1);
      if (/^(_authtoken|_auth|_password|username|certfile|keyfile|cafile)$/i.test(what)) {
        if (host !== pinnedAuthPrefix) return `the project .npmrc sets a credential for ${host.slice(2)}, not the pinned registry`;
        if (!/^\$\{NPM_TOKEN\}$/.test(value)) return "the project .npmrc sets its own credential for the registry";
      }
      continue;
    }
    if (REFUSED_NPMRC_KEYS.test(key)) return `the project .npmrc sets ${key}, which can redirect credentials or code`;
  }
  return undefined;
}

const REFUSED_YARNRC = /^\s*"?(npmAuthToken|npmAuthIdent|npmScopes|npmRegistries|httpProxy|httpsProxy|caFilePath|enableStrictSsl|yarnPath|yarn-path|plugins|unsafeHttpWhitelist|--[a-z.]*:?_?auth[a-z]*|_auth[a-z]*)"?\s*[:\s]/mi;

/** Same for .yarnrc and .yarnrc.yml. */
export function vetYarnrc(text: string, pinned: string): string | undefined {
  const bad = REFUSED_YARNRC.exec(text);
  if (bad) return `the project yarn config sets ${bad[1]}, which can redirect credentials or code`;
  for (const m of text.matchAll(/^\s*"?(npmRegistryServer|npmPublishRegistry|registry|--[a-z.]*registry)"?\s*[:\s]\s*(.+?)\s*$/gim)) {
    if (norm(m[2]) !== norm(pinned)) return `the project yarn config sets ${m[1]} to something other than the pinned registry ${pinned}`;
  }
  return undefined;
}

/** Project rc files and package.json publishConfig between the working folder and the project root. */
export function vetProjectRegistryConfig(realCwd: string, realRoot: string, pinned: string, read: (p: string) => string | null): string | undefined {
  const dirs: string[] = [];
  for (let d = realCwd; ; d = dirname(d)) {
    dirs.push(d);
    if (d === realRoot || dirname(d) === d) break;
  }
  for (const d of dirs) {
    const npmrc = read(join(d, ".npmrc"));
    const bad = npmrc ? vetNpmrc(npmrc, pinned) : undefined;
    if (bad) return bad;
    for (const n of [".yarnrc", ".yarnrc.yml"]) {
      const t = read(join(d, n));
      const y = t ? vetYarnrc(t, pinned) : undefined;
      if (y) return y;
    }
    const pkg = read(join(d, "package.json"));
    if (pkg) {
      try {
        const publish = (JSON.parse(pkg) as { publishConfig?: Record<string, unknown> }).publishConfig ?? {};
        for (const [k, v] of Object.entries(publish)) if (/registry$/i.test(k) && norm(String(v)) !== norm(pinned)) return `package.json publishConfig.${k} is not the pinned registry ${pinned}`;
      } catch { /* an unreadable package.json fails the publish itself */ }
    }
  }
  return undefined;
}

export async function planPrivileged(argv: string[], cwd: string, projectRoot: string, deps: PlanDeps): Promise<PrivilegedPlan> {
  const no = (reason: string): PrivilegedPlan => ({ ok: false, reason });
  const rp = deps.realpath ?? realpathSync;
  const tool = argv[0];
  if (!tool || tool.includes("/") || tool.includes("\\") || isAbsolute(tool)) return no("The command must name the tool itself, not a path");
  if (!(PRIVILEGED_TOOLS as readonly string[]).includes(tool)) return no(`${tool} is not a tool the host runs`);
  let realCwd: string, realRoot: string;
  try { realCwd = rp(cwd); realRoot = rp(projectRoot); } catch { return no("The working folder does not exist"); }
  if (!inside(realCwd, realRoot)) return no("The working folder is outside the project");
  const file = deps.resolve(tool);
  if (!file || !isAbsolute(file)) return no(`${tool} is not installed in a trusted location on this machine`);
  let args = argv.slice(1);
  let env: Record<string, string> = {};
  let injected: string[] = [];
  let registry: string | undefined;
  const pinned = deps.pinnedRegistry ?? DEFAULT_REGISTRY;
  const read = deps.readProjectFile ?? ((p: string) => { try { return existsSync(p) && statSync(p).size < 1_000_000 ? readFileSync(p, "utf8") : null; } catch { return null; } });
  if (tool === "git") {
    const v = vetGit(args, realCwd, realRoot, rp);
    if (!v.ok) return no(v.reason);
    try { await (deps.checkRepo ?? assertSafeRepoConfig)(realCwd); } catch (e) { return no(e instanceof Error ? e.message : "Unsafe repository config"); }
    let remotes: string[] = [];
    try { remotes = ((await (deps.checkDestination ?? assertSafeDestination)(realCwd, v.args)) as { remotes?: string[] } | undefined)?.remotes ?? []; } catch (e) { return no(e instanceof Error ? e.message : "Unsafe git destination"); }
    // H2: the push runs as the owner with credentials, so every program-running key is forced; the config read above can be swapped after the check.
    injected = [...GIT_HARDEN, ...ownerPinArgs()];
    args = [...injected, ...v.args];
    env = { GIT_TERMINAL_PROMPT: "0", ...GIT_HARDEN_ENV, ...ownerPinEnv(remotes) };
  } else if (tool === "npm" || tool === "pnpm") {
    const sub = args.filter((a) => !a.startsWith("-"))[0];
    if (sub !== "publish" && sub !== "unpublish") return no(`${tool} ${sub ?? ""} runs project scripts: refused`);
    if (args.includes("--ignore-scripts=false") || args.includes("--no-ignore-scripts")) return no("Scripts cannot be turned back on");
    if (args.some((a) => /^--(script-shell|node-options|userconfig|globalconfig|prefix|registry|cafile|ca|proxy|https-proxy|strict-ssl)(=|$)/.test(a) || /^--@[^=]*:registry(=|$)/.test(a))) return no(`${tool}: that option can redirect code or credentials: refused`);
    const bad = vetProjectRegistryConfig(realCwd, realRoot, pinned, read);
    if (bad) return no(`${tool} publish refused: ${bad}`);
    if (!args.includes("--ignore-scripts")) args = [...args, "--ignore-scripts"];
    args = [...args, `--registry=${pinned}`];
    registry = pinned;
    env = { npm_config_ignore_scripts: "true", npm_config_registry: pinned };
  } else if (tool === "yarn") {
    const s = args.filter((a) => !a.startsWith("-"));
    if (!(s[0] === "npm" && (s[1] === "publish" || s[1] === "unpublish"))) return no("yarn runs project scripts: only yarn npm publish is allowed");
    const bad = vetProjectRegistryConfig(realCwd, realRoot, pinned, read);
    if (bad) return no(`yarn publish refused: ${bad}`);
    registry = pinned;
    env = { YARN_ENABLE_SCRIPTS: "false", YARN_NPM_REGISTRY_SERVER: pinned, YARN_NPM_PUBLISH_REGISTRY: pinned };
  } else if (tool === "wrangler") {
    for (const n of ["wrangler.toml", "wrangler.json", "wrangler.jsonc"]) {
      const t = read(join(realCwd, n));
      if (t && (/^\s*\[build\]/m.test(t) || /"build"\s*:\s*\{/.test(t))) return no(`${n} defines a build command, which would run project code as you: refused`);
    }
    if (args.some((a) => /^(-c|--config|--env-file)(=|$)/.test(a))) return no("wrangler: a custom config path is refused");
  } else if (tool === "terraform" || tool === "tofu") {
    return no(`${tool} apply and destroy run local-exec, external data sources and provider binaries from agent-written files as you: run it yourself`);
  } else if (tool === "vercel") {
    if (args.some((a) => /^--(build-env|local-config|prebuilt)(=|$)/.test(a)) ) return no("vercel: that option runs or trusts local build output: refused");
  }
  const display = [file, ...args];
  return { ok: true, file, args, env, display, cwd: realCwd, notice: NOTICE[tool], registry };
}

/** Trusted binary directories: system dirs and the owner's PATH, minus anything inside the agent's home or a project. */
export function trustedResolver(opts: { path?: string; projectRoots: () => string[]; agentHome?: string; isTrusted?: (file: string) => boolean }): (tool: string) => string | null {
  const dirs = [...(opts.path ?? process.env.PATH ?? "").split(delimiter), "/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  const trusted = opts.isTrusted ?? defaultTrusted;
  return (tool) => {
    for (const d of dirs) {
      if (!d || !isAbsolute(d) || d.includes("ante-agent")) continue;
      if (opts.agentHome && inside(d, opts.agentHome)) continue;
      let file: string;
      try { file = realpathSync(join(d, tool)); } catch { continue; }
      if (opts.projectRoots().some((r) => { try { return inside(file, realpathSync(r)); } catch { return false; } })) continue;
      if (opts.agentHome && inside(file, opts.agentHome)) continue;
      if (!trusted(file)) continue;
      return file;
    }
    return null;
  };
}

function defaultTrusted(file: string): boolean {
  try {
    const st = statSync(file);
    if (!st.isFile() || (st.mode & 0o111) === 0) return false;
    if (st.mode & 0o022) return false; // group/world writable
    return st.uid === 0 || st.uid === process.getuid?.();
  } catch { return false; }
}

/**
 * Owner-controlled npm config for one publish: a userconfig that names only the pinned registry and refers to the token
 * as ${NPM_TOKEN} (so no secret is written to disk), plus an empty globalconfig. The directory is random, 0700.
 */
export function writeOwnerNpmrc(registry: string, parent = tmpdir()): { dir: string; userconfig: string; globalconfig: string } {
  const dir = mkdtempSync(join(parent, "ante-npm-"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const url = new URL(registry);
  const userconfig = join(dir, "userconfig");
  const globalconfig = join(dir, "globalconfig");
  writeFileSync(userconfig, `registry=${registry}\n//${url.host}${url.pathname}:_authToken=\${NPM_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(globalconfig, "", { mode: 0o600 });
  return { dir, userconfig, globalconfig };
}

/** Removes the temp config written by privilegedEnv, if any. */
export function cleanupPrivilegedEnv(env: NodeJS.ProcessEnv): void {
  const file = env.npm_config_userconfig;
  if (file && /ante-npm-[^/]+\/userconfig$/.test(file)) rmSync(dirname(file), { recursive: true, force: true });
}

/** Environment for the real run: sanitized, no shims, plus the plan's own and the vault's tokens. */
export function privilegedEnv(plan: Extract<PrivilegedPlan, { ok: true }>, vaultEnv: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const path = (base.PATH ?? "").split(delimiter).filter((p) => !p.includes("ante-agent")).join(delimiter);
  const env: NodeJS.ProcessEnv = { ...sanitizedEnv({ ...base, PATH: path }), ...plan.env, ...vaultEnv };
  if (plan.registry && /(^|\/)(npm|pnpm)$/.test(plan.file)) {
    const rc = writeOwnerNpmrc(plan.registry);
    env.npm_config_userconfig = rc.userconfig;
    env.npm_config_globalconfig = rc.globalconfig;
  }
  if (plan.registry && /(^|\/)yarn$/.test(plan.file) && vaultEnv.NPM_TOKEN) env.YARN_NPM_AUTH_TOKEN = vaultEnv.NPM_TOKEN;
  return env;
}
