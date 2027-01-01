// Hardened git for every owner-side call the host makes in a repository the agent can write
// (SECURITY.md "Remote host"). The agent user holds rwX on the project tree, so .git/config and
// .git/hooks are agent-controlled. Without these flags `core.fsmonitor`, a hook or `core.sshCommand`
// is code that runs as the owner.
import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams, type ExecFileOptions, type SpawnOptionsWithoutStdio } from "node:child_process";
import { existsSync, lstatSync, type Stats, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, basename, join, resolve as resolvePath, sep } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { isIP } from "node:net";

/** Prepended to every git argv. Order matters: these are global options. */
export const GIT_HARDEN: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "protocol.ext.allow=never",
  "-c", "core.pager=cat",
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "protocol.ssh.allow=always",
  // A submodule has its own .git/modules/<x>/config and .gitattributes, both agent-controlled. Never recurse into one (H2/H4).
  "-c", "submodule.recurse=false",
  "-c", "diff.ignoreSubmodules=all",
  "-c", "status.submoduleSummary=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "push.recurseSubmodules=no",
];

/**
 * The same settings as GIT_CONFIG_COUNT/KEY/VALUE. Unlike `-c` (GIT_CONFIG_PARAMETERS), git keeps these for the
 * helpers it starts, but a local push still clears every repo-affecting variable before it starts the receive side,
 * which is why the destination itself is vetted (assertSafeDestination) and not only configured.
 */
const HARDEN_PAIRS: readonly (readonly [string, string])[] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["protocol.ext.allow", "never"],
  ["protocol.allow", "never"],
  ["protocol.https.allow", "always"],
  ["protocol.ssh.allow", "always"],
  ["submodule.recurse", "false"],
  ["diff.ignoreSubmodules", "all"],
  ["status.submoduleSummary", "false"],
  ["fetch.recurseSubmodules", "false"],
  ["push.recurseSubmodules", "no"],
];

const pairsToEnv = (pairs: readonly (readonly [string, string])[]): Record<string, string> => {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length), GIT_ATTR_NOSYSTEM: "1" };
  pairs.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
};

export const GIT_HARDEN_ENV: Readonly<Record<string, string>> = pairsToEnv(HARDEN_PAIRS);

const KEEP = ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "TERM", "SSH_AUTH_SOCK", "PATH", "SHELL"];
/** The host composes these itself (commitIndex keeps an amended commit's author); a repository file cannot set a process variable. */
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE"];

/** A sanitized environment: no GIT_* (no GIT_SSH_COMMAND, GIT_EXEC_PATH, GIT_DIR, GIT_CONFIG_*), no NODE_OPTIONS, no npm_config_*. */
export function sanitizedEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(base)) if (KEEP.includes(k) || k.startsWith("LC_") || k === "GIT_INDEX_FILE" || IDENTITY_ENV.includes(k)) env[k] = base[k];
  return { ...env, ...extra };
}

export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return sanitizedEnv(base, { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...GIT_HARDEN_ENV });
}

/** Repo-local config keys that execute a program or redirect a transport. The agent can write .git/config. */
const DANGEROUS_KEY = /^(core\.(sshcommand|fsmonitor|hookspath|pager|editor|askpass|gitproxy|worktree|alternaterefscommand)|credential\..*helper|credential\.helper|remote\..*\.(receivepack|uploadpack|proxy|vcs)|include\.path|includeif\..*|filter\..*|diff\.external|(difftool|mergetool)\..*\.(cmd|path)|core\.attributesfile|diff\..*\.(command|textconv)|merge\..*\.driver|gpg\..*|gpg\.program|sequence\.editor|uploadpack\..*|receive\.(procreceive|certnonceseed)|http\..*proxy|http\.proxy|http\.(.*\.)?(sslverify|sslcainfo|sslcapath|sslcert|sslkey|pinnedpubkey|cookiefile)|alias\..*|extensions\.worktreeconfig|ssh\.variant)$/;

/** The standard git-lfs filter, byte for byte. Anything else under filter.lfs.* is agent-written code. */
const LFS_FILTER: Record<string, string> = {
  "filter.lfs.clean": "git-lfs clean -- %f",
  "filter.lfs.smudge": "git-lfs smudge -- %f",
  "filter.lfs.process": "git-lfs filter-process",
  "filter.lfs.required": "true",
};

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;

/**
 * True only for a destination that is a remote host reached over https://, ssh:// or scp-style user@host:path.
 * Local paths, file://, ext::, fd::, http://, git://, transport helpers (`name::addr`) and loopback hosts are refused: a push or
 * fetch to anything local starts a receive-pack/upload-pack in the repository, and git runs that repository's own
 * hooks (pre-receive, ...) without the -c settings, as the owner.
 */
export function isRemoteUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url || url !== raw || url.startsWith("-") || /[\s\0]/.test(url) || url.includes("::")) return false;
  const localHost = (host: string): boolean => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!h || h.startsWith("-") || h === "localhost" || h.endsWith(".localhost") || h === "0" || h === "::" || h === "::1") return true;
    if (/^127\./.test(h) || /^0+(\.0+){3}$/.test(h) || /^(0x)?[0-9a-f]+$/i.test(h) && !isIP(h) && !h.includes(".")) return true; // 127.1, 0x7f000001, 2130706433
    return false;
  };
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
  if (scheme) {
    if (scheme !== "https" && scheme !== "ssh") return false;
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    return !localHost(parsed.hostname);
  }
  if (url.startsWith("/") || url.startsWith(".") || url.startsWith("~") || WINDOWS_DRIVE.test(url)) return false;
  // scp-style: [user@]host:path where the colon comes before any slash.
  const m = /^(?:([^@/:\s]+)@)?([^/:\s]+):(?!\/\/)(.*)$/.exec(url);
  if (!m || m[2].length < 2) return false;
  return !localHost(m[2]);
}

/** Dangerous keys in a list of `key value` config entries; also any url rewrite, and a local or helper remote url. */
export function dangerousConfig(entries: { key: string; value: string }[], urls = true): string[] {
  const out: string[] = [];
  for (const { key, value } of entries) {
    const k = key.toLowerCase();
    if (k in LFS_FILTER) { if (value !== LFS_FILTER[k]) out.push(k); continue; }
    if (k === "core.hookspath") { if (value !== "/dev/null") out.push(k); continue; }
    if (DANGEROUS_KEY.test(k)) out.push(k);
    else if (!urls) continue;
    else if (/^url\..*\.(pushinsteadof|insteadof)$/.test(k)) out.push(k); // a rewrite hides the real destination
    else if (/^remote\..*\.(url|pushurl)$/.test(k) && !isRemoteUrl(value)) out.push(k);
  }
  return out;
}

type Entry = { key: string; value: string };

function parseConfig(text: string): Entry[] {
  return text.split("\0").filter(Boolean).map((e) => {
    const i = e.indexOf("\n");
    return i < 0 ? { key: e, value: "" } : { key: e.slice(0, i), value: e.slice(i + 1) };
  });
}

function configError(entries: Entry[], urls = true, where = "the repository config"): Error | undefined {
  const bad = dangerousConfig(entries, urls);
  return bad.length ? new Error(`Refusing to run git: ${where} sets ${[...new Set(bad)].join(", ")}`) : undefined;
}

const inDir = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
const real = (p: string) => { try { return realpathSync(p); } catch { return resolvePath(p); } };

/** The extra config files git may read besides `--local`: submodules, linked worktrees, config.worktree. */
const MAX_CONFIG_FILES = 2000;
function listConfigFiles(dirs: string[]): { module: string[]; other: string[] } {
  const module: string[] = [];
  const other: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (existsSync(join(dir, "config.worktree"))) other.push(join(dir, "config.worktree"));
    // <gitdir>/worktrees/*/config.worktree (and the linked worktree's own config when it has one)
    try {
      for (const e of readdirSync(join(dir, "worktrees"), { withFileTypes: true })) {
        if (!e.isDirectory() && !e.isSymbolicLink()) continue;
        for (const f of ["config.worktree", "config"]) if (existsSync(join(dir, "worktrees", e.name, f))) other.push(join(dir, "worktrees", e.name, f));
      }
    } catch { /* no linked worktrees */ }
    // <gitdir>/modules/**/config, at any depth. Real directories only: a symlink is not followed.
    const walk = (d: string) => {
      if (module.length > MAX_CONFIG_FILES) return;
      let entries;
      try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "config" || e.name === "config.worktree") module.push(p);
      }
    };
    walk(join(dir, "modules"));
  }
  return { module, other };
}

/** Where git would read config from for this working directory (and the top of its worktree), or null when it is not a repository. */
function parseLocations(out: string, cwd: string): { gitdir: string; common: string; top: string } | null {
  const [g, c, up] = out.split("\n");
  if (!g) return null;
  return { gitdir: real(resolvePath(cwd, g)), common: real(resolvePath(cwd, c || g)), top: real(resolvePath(cwd, up || ".")) };
}

/** A commondir that leaves the git dir is the agent pointing git at a config of its choosing. Only <common>/worktrees/<name> may. */
function commondirError(gitdir: string, common: string): Error | undefined {
  let target: string | undefined;
  try {
    const text = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    target = real(resolvePath(gitdir, text));
  } catch { /* no commondir file */ }
  const outside = (t: string) => !inDir(t, gitdir);
  const linkedWorktree = (t: string) => basename(dirname(gitdir)) === "worktrees" && dirname(dirname(gitdir)) === t;
  if (target !== undefined && outside(target) && !linkedWorktree(target)) return new Error(`Refusing to run git: ${join(gitdir, "commondir")} points outside the git directory (${target.slice(0, 120)})`);
  if (outside(common) && !linkedWorktree(common) && common !== gitdir) return new Error(`Refusing to run git: the common git directory ${common.slice(0, 120)} is outside the git directory`);
  return undefined;
}

const configFileArgs = (file: string) => hardenedGitArgs(["config", "--file", file, "--null", "--list"]);
const GIT_OPTS = { timeout: 10_000, encoding: "utf8" as const };

/** Async: the repo's own config (`--local`, which follows commondir), then everything else git can read from the git dirs. */
export async function assertSafeRepoConfig(cwd: string, options: { urls?: boolean } = {}): Promise<void> {
  const urls = options.urls ?? true;
  let text = "";
  let loc: Locations | null = null;
  try {
    text = (await pExecFile("git", hardenedGitArgs(["config", "--local", "--null", "--list"]), { cwd, ...GIT_OPTS, env: gitEnv() })).stdout;
    loc = parseLocations((await pExecFile("git", hardenedGitArgs(["rev-parse", "--git-dir", "--git-common-dir", "--show-cdup"]), { cwd, ...GIT_OPTS, env: gitEnv() })).stdout, cwd);
  } catch { return; } // not a repository: git itself will fail later
  const err = configError(parseConfig(text), urls);
  if (err) throw err;
  if (!loc) return;
  const cerr = commondirError(loc.gitdir, loc.common);
  if (cerr) throw cerr;
  const { module, other } = listConfigFiles([loc.gitdir, loc.common]);
  const cwdFor = loc.gitdir;
  const files: [string, boolean][] = [...other.map((f): [string, boolean] => [f, false]), [join(loc.common, "config"), false], ...module.map((f): [string, boolean] => [f, true])];
  for (const [file, isModule] of files) {
    let out = "";
    try { out = (await pExecFile("git", configFileArgs(file), { cwd: cwdFor, ...GIT_OPTS, env: gitEnv() })).stdout; } catch { continue; }
    const e = configError(moduleEntries(parseConfig(out), isModule), urls && !isModule, `${file.slice(0, 160)}`);
    if (e) throw e;
  }
  await driveGitlinks(gitlinkGate(loc), async (a, at) => { try { return (await pExecFile("git", hardenedGitArgs(a), { cwd: at, ...GIT_OPTS, env: gitEnv() })).stdout; } catch { return null; } });
}

/** git writes core.worktree into a submodule's config itself; it only redirects the checkout there, not code. */
const moduleEntries = (entries: Entry[], isModule: boolean) => (isModule ? entries.filter((e) => e.key.toLowerCase() !== "core.worktree") : entries);

/** Synchronous twin for execFileSync call sites. */
export function assertSafeRepoConfigSync(cwd: string, urls = false): void {
  const run = (args: string[], at: string) => execFileSync("git", hardenedGitArgs(args), { cwd: at, ...GIT_OPTS, env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] });
  let text = "";
  let loc: Locations | null = null;
  try {
    text = run(["config", "--local", "--null", "--list"], cwd);
    loc = parseLocations(run(["rev-parse", "--git-dir", "--git-common-dir", "--show-cdup"], cwd), cwd);
  } catch { return; }
  const err = configError(parseConfig(text), urls);
  if (err) throw err;
  if (!loc) return;
  const cerr = commondirError(loc.gitdir, loc.common);
  if (cerr) throw cerr;
  const { module, other } = listConfigFiles([loc.gitdir, loc.common]);
  const files: [string, boolean][] = [...other.map((f): [string, boolean] => [f, false]), [join(loc.common, "config"), false], ...module.map((f): [string, boolean] => [f, true])];
  for (const [file, isModule] of files) {
    let out = "";
    try { out = run(["config", "--file", file, "--null", "--list"], loc.gitdir); } catch { continue; }
    const e = configError(moduleEntries(parseConfig(out), isModule), urls && !isModule, file.slice(0, 160));
    if (e) throw e;
  }
  driveGitlinksSync(gitlinkGate(loc), (a, at) => { try { return run(a, at); } catch { return null; } });
}

type Locations = { gitdir: string; common: string; top: string };
type Step = { args: string[]; cwd: string };
type Gate = Generator<Step, void, string | null>;

/** The commondir a git dir declares (resolved), or the git dir itself. */
function commonOf(gitdir: string): string {
  try { return real(resolvePath(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim())); } catch { return gitdir; }
}

/** Gitlink list per worktree, keyed by the index file's identity: one `ls-files` only when the index changed. */
const gitlinkCache = new Map<string, { sig: string; links: string[] }>();
const GITLINK_CACHE_MAX = 64;

/** The nested git dir of a gitlinked path, or undefined when nothing is checked out there. A symlinked .git is refused. */
function nestedGitDir(top: string, path: string): string | undefined {
  const at = join(top, path);
  const dotgit = join(at, ".git");
  let st;
  try { st = lstatSync(dotgit); } catch { return undefined; }
  if (st.isSymbolicLink()) throw new Error(`Refusing to run git: the gitlink ${path.slice(0, 120)}/.git is a symlink`);
  if (st.isDirectory()) return real(dotgit);
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotgit, "utf8").slice(0, 4096));
  if (!m) throw new Error(`Refusing to run git: the gitlink ${path.slice(0, 120)}/.git is not a git directory or gitfile`);
  return real(resolvePath(at, m[1]));
}

/**
 * H2: a gitlink (mode 160000) the agent made with `update-index --add --cacheinfo` is a nested repository whose own
 * .git/config (filter.*.clean) and .gitattributes run as the owner on `add -A` and `stash push -u`, and the
 * `.git/modules/**` walk never sees a git dir at <path>/.git. So: every gitlink must be declared in .gitmodules at HEAD, and
 * the git dir at each gitlink's path (a gitfile followed to its target) gets the same config check as the repository.
 * Yields the git calls to make (stdout, or null on failure) so the async and sync gates share one implementation.
 */
function* gitlinkGate(loc: Locations): Gate {
  let links: string[] | undefined;
  let sig = "";
  const key = `${loc.top}\0${loc.gitdir}`;
  try { const st = statSync(join(loc.gitdir, "index")); sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`; } catch { /* no index yet */ }
  const hit = sig ? gitlinkCache.get(key) : undefined;
  if (hit && hit.sig === sig) links = hit.links;
  else {
    const out = yield { args: ["ls-files", "-s", "-z", "--full-name"], cwd: loc.top };
    if (out === null) return; // not a worktree
    links = out.split("\0").filter((e) => e.startsWith("160000 ")).map((e) => e.slice(e.indexOf("\t") + 1));
    if (sig) { if (gitlinkCache.size >= GITLINK_CACHE_MAX) gitlinkCache.clear(); gitlinkCache.set(key, { sig, links }); }
  }
  if (!links.length) return;
  const blob = yield { args: ["config", "--blob", "HEAD:.gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"], cwd: loc.top };
  const declared = new Set((blob === null ? [] : parseConfig(blob)).map((e) => e.value.replace(/\/+$/, "")));
  for (const path of links) {
    if (!declared.has(path)) throw new Error(`Refusing to run git: ${path.slice(0, 120)} is a gitlink that .gitmodules does not declare at HEAD`);
  }
  for (const path of links) {
    const gitdir = nestedGitDir(loc.top, path);
    if (!gitdir) continue;
    const common = commonOf(gitdir);
    const cerr = commondirError(gitdir, common);
    if (cerr) throw cerr;
    const { module, other } = listConfigFiles([...new Set([gitdir, common])]);
    for (const file of [...other, join(common, "config"), ...module]) {
      const out = yield { args: ["config", "--file", file, "--null", "--list"], cwd: gitdir };
      if (out === null) continue;
      const e = configError(moduleEntries(parseConfig(out), true), false, `the submodule ${path.slice(0, 60)}: ${file.slice(0, 160)}`);
      if (e) throw e;
    }
  }
}

async function driveGitlinks(gen: Gate, run: (args: string[], cwd: string) => Promise<string | null>): Promise<void> {
  let r = gen.next();
  while (!r.done) r = gen.next(await run(r.value.args, r.value.cwd));
}

function driveGitlinksSync(gen: Gate, run: (args: string[], cwd: string) => string | null): void {
  let r = gen.next();
  while (!r.done) r = gen.next(run(r.value.args, r.value.cwd));
}

const NETWORK_SUBCOMMANDS = new Set(["push", "pull", "fetch", "ls-remote"]);
const OPTIONS_WITH_VALUE = new Set(["-o", "--push-option", "--refmap", "-j", "--jobs", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--negotiation-tip", "--server-option", "--recurse-submodules-default", "-X", "-s", "--strategy", "--strategy-option", "--upload-pack"]);

/**
 * A commit, a fetch and a push of the owner write refs, logs and objects in a git folder that the agent can write: through a link there, or
 * into a second name of the same file, they would write a file of the owner, with a commit message or branch names of the server in it. Looked at right
 * before; an agent that puts a link there in between is not stopped by this (SECURITY.md, before Remote Machines is turned on).
 */
async function refuseLinkedStore(cwd: string, sub: string): Promise<void> {
  const refuse = (path: string, what: string) => new Error(`${sub === "commit" ? "Nothing was committed" : `Refusing to run git ${sub}`}: ${path} ${what}, and Git would write where it leads. Remove it, then try again.`);
  const look = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  // `depth`: how far down Git makes files of its own there. Finished objects are only read.
  const check = async (path: string, depth: number, appended: boolean): Promise<void> => {
    const stats = await look(path);
    if (!stats) return;
    if (stats.isSymbolicLink()) throw refuse(path, "is a link");
    if (appended && stats.isFile() && stats.nlink > 1) throw refuse(path, "has a second name");
    if (!stats.isDirectory() || depth <= 0) return;
    for (const name of await readdir(path)) await check(join(path, name), depth - 1, appended);
  };
  const said = await gitOut(cwd, ["rev-parse", "--git-dir", "--git-common-dir"]);
  if (said === null) return; // not a repository: git says so itself
  const dirs = said.replace(/\n$/, "").split("\n");
  if (dirs.length !== 2) throw new Error(`Refusing to run git ${sub}: the path of this repository has a line break in it`);
  for (const dir of new Set(dirs.map((d) => resolvePath(cwd, d)))) {
    await check(join(dir, "logs"), Infinity, true);
    await check(join(dir, "FETCH_HEAD"), 0, true);
    for (const name of ["refs", "reftable"]) await check(join(dir, name), Infinity, false);
    for (const name of ["HEAD", "packed-refs", "shallow"]) await check(join(dir, name), 0, false);
    await check(join(dir, "objects"), 1, false);
    await check(join(dir, "objects", "info"), 2, false);
  }
}

/** The git subcommand, its args after it, and the directory the command runs in (-C). */
export function splitGitArgs(args: readonly string[], cwd: string): { sub: string | undefined; rest: string[]; dir: string } {
  let dir = cwd;
  let i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const a = args[i];
    if (a === "-C") dir = resolvePath(dir, args[++i] ?? ".");
    else if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--exec-path" || a === "--config-env") i++;
  }
  return { sub: args[i], rest: args.slice(i + 1), dir };
}

/** The destination argument of push/pull/fetch/ls-remote: --repo=<x>, or the first non-option argument. */
function destinationArg(rest: readonly string[]): { explicit: string | undefined; all: boolean } {
  let explicit: string | undefined;
  let all = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") { explicit ??= rest[i + 1]; break; }
    if (a === "--all" || a === "--multiple") all = true;
    if (a.startsWith("--repo=")) { explicit = a.slice(7); continue; }
    if (a === "--repo") { explicit = rest[++i]; continue; }
    if (a.startsWith("-")) { if (OPTIONS_WITH_VALUE.has(a)) i++; continue; }
    explicit ??= a;
    if (explicit !== undefined) break;
  }
  return { explicit, all };
}

const gitOut = async (cwd: string, args: string[]): Promise<string | null> => {
  try { return (await pExecFile("git", hardenedGitArgs(args), { cwd, timeout: 10_000, encoding: "utf8", env: gitEnv() })).stdout; } catch { return null; }
};

/**
 * Resolves every URL a network command would use (insteadOf and pushInsteadOf applied by git itself) and throws unless
 * each one is a remote https://, ssh:// or scp-style host.
 */
export async function assertSafeDestination(cwd: string, args: readonly string[]): Promise<{ remotes: string[]; urls: string[] }> {
  const { sub, rest, dir } = splitGitArgs(args, cwd);
  const names = new Set<string>();
  if (!sub || !NETWORK_SUBCOMMANDS.has(sub)) return { remotes: [], urls: [] };
  const push = sub === "push";
  const { explicit, all } = destinationArg(rest);
  const urls: string[] = [];
  const resolveRemote = async (name: string): Promise<boolean> => {
    const out = await gitOut(dir, push ? ["remote", "get-url", "--push", "--all", name] : ["remote", "get-url", "--all", name]);
    if (out === null) return false;
    names.add(name);
    urls.push(...out.split("\n").filter(Boolean));
    return true;
  };
  if (all) {
    const names = (await gitOut(dir, ["remote"]))?.split("\n").filter(Boolean) ?? [];
    for (const n of names) await resolveRemote(n);
  } else if (explicit !== undefined) {
    if (!(!/[/:]/.test(explicit) && (await resolveRemote(explicit)))) {
      // Not a configured remote name: git treats it as a URL or path, after applying insteadOf rewrites.
      const out = await gitOut(dir, ["ls-remote", "--get-url", "--", explicit]);
      urls.push(...(out === null ? [explicit] : out.split("\n").filter(Boolean)));
      urls.push(explicit);
      names.add(explicit); // git looks up a section named by the url, too
    }
  } else {
    const branch = (await gitOut(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim();
    const cfg = async (key: string) => (await gitOut(dir, ["config", "--get", key]))?.trim() || undefined;
    const remote = (push ? (branch ? await cfg(`branch.${branch}.pushRemote`) : undefined) ?? (await cfg("remote.pushDefault")) : undefined) ?? (branch ? await cfg(`branch.${branch}.remote`) : undefined) ?? "origin";
    if (!(await resolveRemote(remote))) throw new Error(`Refusing to run git ${sub}: cannot resolve where it would go`);
  }
  if (!urls.length) throw new Error(`Refusing to run git ${sub}: cannot resolve where it would go`);
  const bad = urls.find((u) => !isRemoteUrl(u));
  if (bad !== undefined) throw new Error(`Refusing to run git ${sub}: the destination "${bad.slice(0, 120)}" is not a remote https:// or ssh:// host (a local push runs the repository's own hooks as you)`);
  return { remotes: [...names], urls };
}

/**
 * The one gate in front of every owner-side git call: repository config first, then the destination of a network command.
 * It is a first line only. Every program-running key is also forced for the owner's run (ownerPins), so a config swapped in after
 * this check cannot choose a program; what stays racy is only the destination (url rewrites), which safeExec checks again afterwards.
 */
export async function gateGit(cwd: string, args: readonly string[]): Promise<{ remotes: string[]; urls: string[] }> {
  const none = { remotes: [], urls: [] };
  const { sub, dir, rest } = splitGitArgs(args, cwd);
  // H2: a worktree command that runs as ante-agent has no owner credential to protect; vetting it would only be the racy
  // read-then-run check the structural fix replaces.
  if (routeGit(args, cwd) === "agent") return none;
  if (sub === "commit") throw new Error("Refusing to run git commit as the owner: owner commits are built with write-tree, commit-tree and update-ref (commitIndex), never the porcelain");
  if (sub && NETWORK_SUBCOMMANDS.has(sub)) {
    const why = refusedNetworkOption(rest);
    if (why) throw new Error(`Refusing to run git ${sub}: ${why}`);
  }
  // Local-path remote urls and url rewrites only matter to a command that goes to a remote; a repository that has one
  // still works for status, diff and commit. The destination check below covers the commands that use it.
  await assertSafeRepoConfig(dir, { urls: !!sub && NETWORK_SUBCOMMANDS.has(sub) });
  const dest = await assertSafeDestination(cwd, args);
  if (sub && sub !== "ls-remote" && NETWORK_SUBCOMMANDS.has(sub)) await refuseLinkedStore(dir, sub);
  return dest;
}

const pExecFile = promisify(execFile);

/** True when `a` is `--<full>` or one of git's unambiguous long-option abbreviations of it (min `--` + 1 char), with or without `=value`. */
export const isLongOption = (a: string, ...full: string[]): boolean => {
  const name = a.split("=")[0];
  return name.length >= 3 && name.startsWith("--") && full.some((f) => `--${f}`.startsWith(name));
};

/** `--recurse-submodules` in any form, including git's unambiguous abbreviations and `=on-demand|check|only|yes`. */
export const isRecurseSubmodules = (a: string): boolean => isLongOption(a, "recurse-submodules") && a.split("=")[0].length >= 5;

/** `--receive-pack`, `--upload-pack` and `--exec` (an alias of receive-pack), abbreviated or not, `--opt=val` or `--opt val`: each runs a program. */
export const isProgramOption = (a: string): boolean => isLongOption(a, "receive-pack", "upload-pack", "exec");

/** Anything after the subcommand that sets config or changes directory: -c, -C, --config-env (and abbreviations). */
export const isConfigOrDirOption = (a: string): boolean => /^-[cC]/.test(a) || isLongOption(a, "config-env", "config");

/** Why a network command's own options (after the subcommand) are refused, or undefined. */
export function refusedNetworkOption(rest: readonly string[]): string | undefined {
  for (const a of rest) {
    if (a === "--") break;
    if (isRecurseSubmodules(a)) return `--recurse-submodules (${a.split("=")[0]}) runs git inside each submodule with that submodule's own config`;
    if (isProgramOption(a)) return `${a.split("=")[0]} runs a program`;
    if (isConfigOrDirOption(a)) return `${a.split("=")[0]} sets config or changes the directory`;
  }
  return undefined;
}

/** The full argv for a hardened git call. status and diff also get --ignore-submodules=all, after the subcommand. */
export const hardenedGitArgs = (args: readonly string[]): string[] => {
  const { sub, rest } = splitGitArgs(args, ".");
  if (sub !== "status" && sub !== "diff") return [...GIT_HARDEN, ...args];
  const at = args.length - rest.length - 1;
  if (args.some((a) => a.startsWith("--ignore-submodules"))) return [...GIT_HARDEN, ...args];
  return [...GIT_HARDEN, ...args.slice(0, at + 1), "--ignore-submodules=all", ...args.slice(at + 1)];
};

// ---- H2: program-running config is pinned for every owner command ----------------------------------------------------
//
// The agent can write the main .git/config, so any read after gateGit can see a different file. Instead of trusting the check, each
// key that can start a program, pick a credential or choose a signing key is forced on the command line (-c, and GIT_CONFIG_* for
// the helpers git starts). Command-line config is read after every file, so a repository value cannot win. The value is the owner's
// own trusted config (system + global, read once here) or an inert constant. Keys that git matches by pattern cannot be forced
// (url.*.insteadOf, remote.*.url, merge.*.driver, filter.*, diff.*.textconv): for those, owner commands never read the worktree
// (commit is write-tree + commit-tree + update-ref; pull is fetch + an agent-run merge --ff-only), `protocol.allow=never`
// keeps a rewritten url from reaching anything local, and the destination is checked again after a network command.

const trustedCache = new Map<string, string[]>();
function trustedValues(key: string, scopes: readonly string[] = ["--system", "--global"]): string[] {
  const out: string[] = [];
  for (const scope of scopes) {
    try {
      const text = execFileSync("git", hardenedGitArgs(["config", scope, "--null", "--get-all", key]), { timeout: 10_000, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], cwd: tmpdir() });
      out.push(...text.split("\0").filter((v) => v !== ""));
    } catch { /* unset, or no such file */ }
  }
  return out;
}

/** The owner's GLOBAL boolean (never the repository's, which the agent writes). */
export function ownerGlobalBool(key: string): boolean {
  const k = `bool:${key}`;
  let v = trustedCache.get(k);
  if (!v) {
    try { v = [execFileSync("git", hardenedGitArgs(["config", "--global", "--type=bool", "--get", key]), { timeout: 10_000, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], cwd: tmpdir() }).trim()]; } catch { v = ["false"]; }
    trustedCache.set(k, v);
  }
  return v[0] === "true";
}

const SYSTEM_CA = ["/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"];

let pinsCache: [string, string][] | null = null;
export function resetOwnerPinsCache(): void { pinsCache = null; trustedCache.clear(); resetOwnerIdentityCache(); }

/** Every program-running or credential-choosing key an owner command must not take from the repository. */
export function ownerPins(): readonly [string, string][] {
  if (pinsCache) return pinsCache;
  const last = (key: string, dflt: string): string => { const v = trustedValues(key); return v.length ? v[v.length - 1] : dflt; };
  const all = (key: string): string[] => trustedValues(key);
  const id = ownerIdentity();
  const gpg = last("gpg.program", "gpg");
  const pairs: [string, string][] = [
    ["core.sshCommand", last("core.sshcommand", "ssh")],
    ["ssh.variant", last("ssh.variant", "auto")],
    ["core.askPass", last("core.askpass", "")],
    ["core.editor", last("core.editor", "true")],
    ["sequence.editor", last("sequence.editor", "true")],
    ["core.gitProxy", ""],
    ["gpg.program", gpg],
    ["gpg.openpgp.program", last("gpg.openpgp.program", gpg)], // the same variable as gpg.program: the later entry wins, so it must agree
    ["gpg.x509.program", last("gpg.x509.program", "gpgsm")],
    ["gpg.ssh.program", last("gpg.ssh.program", "ssh-keygen")],
    ["gpg.ssh.defaultKeyCommand", last("gpg.ssh.defaultkeycommand", "false")],
    ["gpg.format", last("gpg.format", "openpgp")],
    ["user.signingKey", last("user.signingkey", "")],
    ["user.name", id.name],
    ["user.email", id.email],
    ["http.proxy", last("http.proxy", "")],
    ["http.sslVerify", last("http.sslverify", "true")],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["protocol.file.allow", "never"],
    ["protocol.git.allow", "never"],
    ["protocol.http.allow", "never"],
    ["protocol.fd.allow", "never"],
    ["credential.helper", ""], // an empty value resets the helper list git has built so far, including the repository's
    ...all("credential.helper").map((h): [string, string] => ["credential.helper", h]),
  ];
  const ca = last("http.sslcainfo", SYSTEM_CA.find((f) => existsSync(f)) ?? "");
  if (ca) pairs.push(["http.sslCAInfo", ca]);
  const capath = last("http.sslcapath", "");
  if (capath) pairs.push(["http.sslCAPath", capath]);
  const ext = trustedValues("diff.external");
  if (ext.length) pairs.push(["diff.external", ext[ext.length - 1]]); // an empty value would break every diff, so it is only pinned when the owner sets one
  return (pinsCache = pairs);
}

export const ownerPinArgs = (): string[] => ownerPins().flatMap(([k, v]) => (k.includes("=") ? [] : ["-c", `${k}=${v}`]));

/** The same pins as GIT_CONFIG_*, with the hardening pairs, plus the program keys of the remotes (or urls) the command talks to. */
export function ownerPinEnv(remotes: readonly string[] = []): Record<string, string> {
  const perRemote: [string, string][] = remotes.flatMap((n): [string, string][] => [
    [`remote.${n}.receivepack`, "git-receive-pack"], [`remote.${n}.uploadpack`, "git-upload-pack"], [`remote.${n}.proxy`, ""],
  ]);
  return pairsToEnv([...HARDEN_PAIRS, ...ownerPins(), ...perRemote]);
}

// ---- H2: worktree-only commands run as ante-agent --------------------------------------------------------------------
//
// `git add -A`, `stash -u`, `status`, `diff`, `checkout`... read the worktree, and with a gitlinked nested repository
// they read that repository's own config and .gitattributes (filter.*.clean, textconv), which ante-agent writes
// and can flip with rename() between any vet and the git that follows. A read-then-run check cannot win that race.
// These commands need no owner credential, so they run as ante-agent: whatever the filter does, it does as the user
// that already owns the files. The owner never runs a filter; the owner runs only push, pull, fetch and commit of
// what is already staged (refusedOwnerCommitOption), none of which filters worktree files.

/** Subcommands that only touch the worktree, the index and the object store, and so need no owner credential. */
export const AGENT_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status", "diff", "diff-files", "diff-index", "diff-tree", "add", "stash", "ls-files", "checkout", "checkout-index", "switch", "restore",
  "reset", "clean", "log", "show", "blame", "grep", "apply", "rm", "mv", "hash-object",
  // A fast-forward writes the worktree (smudge filters) and takes merge.*.driver from config: never as the owner. The owner never merges.
  "merge",
]);

export type GitRoute = "agent" | "owner";

/** Which user a git invocation runs as, when an agent runner is configured. */
export function routeGit(args: readonly string[], cwd: string): GitRoute {
  if (!agentRunner) return "owner";
  const { sub } = splitGitArgs(args, cwd);
  return sub && AGENT_GIT_SUBCOMMANDS.has(sub) ? "agent" : "owner";
}

/** How to become ante-agent. `prefix` is the argv that precedes the command (sudo -n -u ante-agent ...). */
export type AgentGitRunner = {
  prefix: readonly string[];
  home: string;
  path: string;
  /** Extra variables for the agent's git, after the scrub. */
  env?: Readonly<Record<string, string>>;
  /** argv between the prefix and `env -i` that puts the agent's git in its view of `cwd` (bootstrap/agent-user.ts agentSandbox). */
  sandbox?: (cwd: string) => string[];
};

let agentRunner: AgentGitRunner | null = null;

/** Injected once by the host (machine.ts) when the agent user exists. Null: owner-only, gated as before. */
export function setAgentGitRunner(runner: AgentGitRunner | null): void { agentRunner = runner; }
export const getAgentGitRunner = (): AgentGitRunner | null => agentRunner;

/** The only PATH the agent's git gets, and the only place the agent's git binary is looked up. Nothing in it is writable by the agent. */
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
let systemGitCache: string | undefined;

/** Absolute path of git, found owner-side in SYSTEM_PATH (skipping a file or folder that is group or world writable). */
export function systemGit(): string {
  if (systemGitCache) return systemGitCache;
  for (const d of SYSTEM_PATH.split(":")) {
    try {
      const file = realpathSync(join(d, "git"));
      const st = statSync(file);
      if (st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o022) === 0 && (statSync(dirname(file)).mode & 0o022) === 0) return (systemGitCache = file);
    } catch { /* not here */ }
  }
  return (systemGitCache = "git");
}

/** `sudo -n -u <user> -H --`, which the sudoers rule from bootstrap/agent-user.ts already allows. */
export const sudoAgentRunner = (agent: { user: string; home: string }, sandbox?: (cwd: string) => string[]): AgentGitRunner => ({
  prefix: ["sudo", "-n", "-u", agent.user, "-H", "--"],
  home: agent.home,
  path: SYSTEM_PATH, // R11-F5: never the agent's own ~/.local/bin; the agent could plant a git there
  ...(sandbox ? { sandbox } : {}),
});

const FALLBACK_IDENTITY = { name: "Ante Agent", email: "ante-agent@localhost" };
let identityCache: { name: string; email: string } | null = null;

/** The owner's user.name / user.email from global config only (never the repo's, which the agent writes), read once, hardened. */
export function ownerIdentity(): { name: string; email: string } {
  if (identityCache) return identityCache;
  const get = (key: string): string => {
    try {
      return execFileSync("git", hardenedGitArgs(["config", "--global", "--get", key]), { timeout: 10_000, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], cwd: tmpdir() }).trim();
    } catch { return ""; }
  };
  const name = get("user.name");
  const email = get("user.email");
  identityCache = { name: name || FALLBACK_IDENTITY.name, email: email || FALLBACK_IDENTITY.email };
  return identityCache;
}
export function resetOwnerIdentityCache(): void { identityCache = null; }

/** The agent's whole environment. Nothing of the owner's (no vault env, no SSH_AUTH_SOCK, no GIT_INDEX_FILE) is passed on; only the owner's git identity, so stash and other commit-writing commands work. */
export function agentGitEnv(r: AgentGitRunner): Record<string, string> {
  const id = ownerIdentity();
  return {
    HOME: r.home, PATH: SYSTEM_PATH, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...GIT_HARDEN_ENV,
    GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email,
    ...(r.env ?? {}),
  };
}

type Spawnable = { file: string; args: string[]; env: NodeJS.ProcessEnv };

/**
 * The process to start for a git call. Agent route: the runner's prefix, then `env -i <agent env> git <hardened argv>`. The
 * process that starts it (sudo) gets only a minimal PATH, and the child gets no inherited environment at all. `safe.directory`
 * is set because the repository belongs to the owner while git runs as ante-agent.
 */
export function gitSpawnable(args: readonly string[], cwd: string, callerEnv: NodeJS.ProcessEnv | undefined, remotes: readonly string[] = []): Spawnable {
  const hardened = hardenedGitArgs(args);
  const runner = routeGit(args, cwd) === "agent" ? agentRunner : null;
  if (!runner) return { file: "git", args: [...ownerPinArgs(), ...hardened], env: { ...gitEnv(callerEnv ?? process.env), ...ownerPinEnv(remotes) } };
  const envPairs = Object.entries(agentGitEnv(runner)).map(([k, v]) => `${k}=${v}`);
  const argv = [...runner.prefix, ...(runner.sandbox?.(resolvePath(cwd)) ?? []), "env", "-i", ...envPairs, systemGit(), "-c", "safe.directory=*", ...hardened];
  return { file: argv[0], args: argv.slice(1), env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } };
}

/**
 * Commit as the owner (it signs with the owner's key) may commit only what is already staged. `-a`, `-i`, `-o`, `-p` and
 * pathspecs make git read and filter worktree files. Anything not on the allowlist is refused (git also accepts
 * abbreviations such as `--al`, so long options are matched exactly).
 */
export function refusedOwnerCommitOption(rest: readonly string[]): string | undefined {
  const LONG = new Set(["amend", "no-edit", "allow-empty", "allow-empty-message", "no-verify", "signoff", "no-signoff", "quiet", "no-status", "gpg-sign", "no-gpg-sign", "reset-author"]);
  const LONG_VALUE = new Set(["message", "author", "date", "cleanup", "gpg-sign"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") return "pathspecs make git read and filter worktree files";
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = a.slice(2, eq < 0 ? undefined : eq);
      if (LONG_VALUE.has(name) && name !== "gpg-sign") { if (eq < 0) i++; continue; }
      if (LONG.has(name)) continue;
      return `${a.split("=")[0]} is not allowed (only what is already staged is committed)`;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (c === "m") { if (j === a.length - 1) i++; break; }
        if (c === "S") break; // -S<keyid> takes the rest
        if ("nsq".includes(c)) continue;
        return `-${c} is not allowed (only what is already staged is committed)`;
      }
      continue;
    }
    return "pathspecs make git read and filter worktree files";
  }
  return undefined;
}

/**
 * Drop-in for promisify(execFile): when the file is `git` it routes the call (agent or owner), gates owner calls (gateGit),
 * adds GIT_HARDEN and a scrubbed env. Other files pass through unchanged.
 */
export const safeExec = (async (file: string, args: readonly string[], options: ExecFileOptions = {}) => {
  if (file !== "git") return pExecFile(file, args, options);
  const cwd = String(options.cwd ?? process.cwd());
  const dest = await gateGit(cwd, args);
  const s = gitSpawnable(args, cwd, options.env ?? process.env, dest.remotes);
  const result = await pExecFile(s.file, s.args, { ...options, env: s.env });
  // The destination is the one thing a pin cannot force (url rewrites match by pattern): check it again once git is done, so a
  // config swapped in during the command is reported instead of passing silently.
  if (dest.urls.length) await assertSafeDestination(cwd, args).catch((e) => { throw new Error(`The repository config changed while git ran: ${e instanceof Error ? e.message : String(e)}`); });
  return result;
}) as typeof pExecFile;

export function safeExecFileSync(file: string, args: readonly string[], options: Record<string, unknown> = {}) {
  if (file !== "git") return execFileSync(file, args, options as never);
  const cwd = String(options.cwd ?? process.cwd());
  const dir = splitGitArgs(args, cwd).dir;
  if (routeGit(args, cwd) === "owner") assertSafeRepoConfigSync(dir);
  const s = gitSpawnable(args, cwd, options.env as NodeJS.ProcessEnv | undefined);
  return execFileSync(s.file, s.args, { ...options, env: s.env } as never);
}

/**
 * Spawn with GIT_HARDEN and the scrubbed env, as the agent where routed. It cannot gate (sync): callers `await gateGit(cwd, args)` first.
 * stdio is always piped, so the streams are typed non-null.
 */
export function safeSpawn(file: string, args: readonly string[], options: SpawnOptionsWithoutStdio = {}, remotes: readonly string[] = []): ChildProcessWithoutNullStreams {
  if (file !== "git") return spawn(file, args, options);
  const s = gitSpawnable(args, String(options.cwd ?? process.cwd()), options.env, remotes);
  return spawn(s.file, s.args, { ...options, env: s.env });
}

// ---- H2: owner commit and pull, without a porcelain command ----------------------------------------------------------------
//
// Porcelain `git commit` refreshes the index first, and that re-hashes a stat-dirty file through its clean filter from
// .git/config. `commit-tree` and `update-ref` read no worktree file. `write-tree` reads the index, but it also WRITES it back (the
// cache-tree), and writing an index re-hashes every racily-clean entry (modified in the same timestamp tick as the index) through
// its clean filter: verified with git 2.54, `write-tree` on the repository's own index ran filter.*.clean. So the owner never
// runs write-tree on the repository's index. It builds a private index from `ls-files -s` (an agent-route read) with
// `update-index --index-info`: those entries carry no stat data, so none is racy and the write touches no worktree file.
// Hooks do not run (commit-tree has none, and core.hooksPath is /dev/null anyway); the UI says so.

const stripMessage = (message: string): string => message.split(/\r?\n/).filter((l) => !l.startsWith("#")).map((l) => l.trimEnd()).join("\n").replace(/^\n+|\n+$/g, "").replace(/\n{3,}/g, "\n\n");

/** `git <args>` with stdin, through the same gate and routing as safeExec. */
export async function safeExecInput(args: readonly string[], options: { cwd: string; input: string; env?: NodeJS.ProcessEnv; timeout?: number }): Promise<string> {
  const dest = await gateGit(options.cwd, args);
  const s = gitSpawnable(args, options.cwd, options.env ?? process.env, dest.remotes);
  return new Promise((resolve, reject) => {
    const child = spawn(s.file, s.args, { cwd: options.cwd, env: s.env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), options.timeout ?? 30_000);
    child.stdout!.on("data", (c: Buffer) => out.push(c));
    child.stderr!.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(Buffer.concat(err).toString("utf8").trim() || `git exited with ${code}`)); });
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(options.input);
  });
}

/**
 * Commits what an index holds: write-tree, commit-tree, update-ref HEAD. Returns the new commit.
 * With `indexFile` (a private index the caller built) that index is committed; without, the repository's own index is snapshotted
 * into a private one first (see above), and an unmerged path is refused.
 * Signs (`commit-tree -S`) only when the owner's GLOBAL commit.gpgSign is true; the key and program come from ownerPins.
 */
export async function commitIndex(root: string, message: string, opts: { amend?: boolean; indexFile?: string; shown?: string } = {}): Promise<string> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const tmp = opts.indexFile ? undefined : await mkdtemp(join(tmpdir(), "ante-commit-"));
  const indexFile = opts.indexFile ?? join(tmp!, "index");
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}, useIndex = true): Promise<string> =>
    String((await safeExec("git", args, { cwd: root, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(useIndex ? { GIT_INDEX_FILE: indexFile } : {}), ...env } })).stdout);
  try {
    const msg = stripMessage(message);
    if (!msg) throw new Error("Enter a commit message");
    if ((await run(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {}, false).catch(() => "")).trim()) throw new Error("A merge is in progress: finish it outside Ante");
    const head = (await run(["rev-parse", "--verify", "-q", "HEAD"], {}, false).catch(() => "")).trim();
    if (!opts.indexFile) {
      const entries = await run(["ls-files", "-s", "-z"], {}, false); // the agent reads the real index; nothing here writes it
      const unmerged = entries.split("\0").filter((e) => e && !/^\d{6} [0-9a-f]+ 0\t/.test(e)).map((e) => e.slice(e.indexOf("\t") + 1));
      if (unmerged.length) throw new Error(`Resolve the merge conflicts first: ${[...new Set(unmerged)].slice(0, 5).join(", ")}`);
      await safeExecInput(["update-index", "--add", "-z", "--index-info"], { cwd: root, input: entries, env: { ...process.env, GIT_INDEX_FILE: indexFile } });
    }
    let parents = head ? [head] : [];
    const authorEnv: NodeJS.ProcessEnv = {};
    if (opts.amend) {
      if (!head) throw new Error("Nothing to amend");
      // A Desktop from before this check names none.
      if (opts.shown !== undefined && opts.shown !== head) throw new Error("The last commit is no longer the one that was shown. Look at it and choose Amend again.");
      parents = (await run(["rev-list", "--parents", "-n", "1", "HEAD"], {}, false)).trim().split(" ").slice(1);
      const author = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/m.exec((await run(["cat-file", "commit", "HEAD"], {}, false)).split("\n\n")[0]);
      if (author) Object.assign(authorEnv, { GIT_AUTHOR_NAME: author[1], GIT_AUTHOR_EMAIL: author[2], GIT_AUTHOR_DATE: author[3] });
    }
    // Before the first object, and again before the branch moves.
    await refuseLinkedStore(root, "commit");
    let tree: string;
    try { tree = (await run(["write-tree"])).trim(); } catch (e) { throw new Error(`Cannot commit: the index has unresolved conflicts or is unreadable (${String(e instanceof Error ? e.message : e).split("\n")[0].slice(0, 160)})`); }
    if (!opts.amend && head && (await run(["rev-parse", `${head}^{tree}`], {}, false)).trim() === tree) throw new Error("Nothing to commit");
    const sign = ownerGlobalBool("commit.gpgsign");
    await refuseLinkedStore(root, "commit");
    const commit = (await run(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), ...(sign ? ["-S"] : []), "-m", msg], authorEnv, false)).trim();
    await run(["update-ref", "-m", `commit${opts.amend ? " (amend)" : ""}: ${msg.split("\n")[0].slice(0, 200)}`, "HEAD", commit, head], {}, false);
    return commit;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * pull --ff-only as two steps: an owner `fetch` (network, credentials, pinned config) and `merge --ff-only @{upstream}`, which routes to
 * ante-agent, so the checkout's smudge filters and merge drivers never run as the owner.
 */
export async function ownerPull(root: string): Promise<void> {
  const opts = pullOptions(root);
  // Nobody reads FETCH_HEAD here, and it is the one file that a fetch writes in place.
  await safeExec("git", ["fetch", "--no-write-fetch-head"], opts);
  await checkIncoming(root);
  await safeExec("git", ["merge", "--ff-only", "@{upstream}"], opts);
}

const pullOptions = (root: string) => ({ cwd: root, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" as const, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

/** Refuses what was fetched when it would write over a file that git does not have. */
export async function checkIncoming(root: string): Promise<void> {
  const opts = pullOptions(root);
  const taken = await inTheWay(root, async (args, cwd = root) => String((await safeExec("git", args, { ...opts, cwd })).stdout));
  if (taken.length) {
    const more = taken.length > 5 ? ` and ${taken.length - 5} more` : "";
    throw new Error(
      `The incoming commits bring their own ${taken.slice(0, 5).join(", ")}${more}, and what is there now is not in Git, so nothing was merged. Move or rename yours first, then pull again.`,
    );
  }
}

/** As `in_the_way` in fs.rs, for a fast-forward: git writes over an ignored file without a word. */
async function inTheWay(root: string, git: (args: string[], cwd?: string) => Promise<string>): Promise<string[]> {
  const list = async (args: string[], cwd?: string) => (await git(args, cwd)).split("\0").filter(Boolean);
  const diff = (filter: string) =>
    list(["diff", "--no-relative", "--no-renames", "--no-ext-diff", "--name-only", filter, "-z", "HEAD", "@{upstream}"]);
  const top = join(root, (await git(["rev-parse", "--show-cdup"])).trim());
  const look = (name: string) =>
    lstat(join(top, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
  const found = new Map<string, Stats>();
  for (const name of await diff("--diff-filter=A")) {
    const parts = name.split("/");
    for (let count = 1; count <= parts.length; count++) {
      const part = parts.slice(0, count).join("/");
      const stats = await look(part);
      if (!stats) break;
      if (stats.isDirectory() && count < parts.length) continue;
      found.set(part, stats);
      break;
    }
  }
  if (!found.size) return [];
  const gone = await Promise.all((await diff("--diff-filter=D")).map(look));
  const taken: string[] = [];
  for (const [name, stats] of found) {
    const listed = await list(["--literal-pathspecs", "ls-files", "-z", ...(stats.isDirectory() ? ["--others"] : []), "--", name], top);
    // Tracked under another spelling, which the incoming side changes.
    const ours = () => gone.some((other) => other?.dev === stats.dev && other.ino === stats.ino);
    if (stats.isDirectory() ? listed.length : !listed.length && !ours()) taken.push(name);
  }
  return taken;
}
