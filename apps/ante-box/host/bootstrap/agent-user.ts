// Agents run as a separate OS user (owner decision; spec D3 option ii).
// The owner's home is closed to `ante-agent` entirely (0700, no ACL entry), so no credential
// in it is reachable by path, whenever and however it got there. The agent works only in
// projects the owner granted: each is bind-mounted under MOUNT_ROOT, and every agent process
// runs in a bubblewrap view where the owner's home is an empty tmpfs with those projects
// mounted back at their own paths. Privileged actions go through the host (actions.ts), which
// runs as the owner; it reaches the agent through sockets and staged files in SHARE_ROOT.
import { existsSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export const AGENT_USER = "ante-agent";
/** Granted projects, bind-mounted by root at MOUNT_ROOT/<owner>/<the project's own path>. */
export const MOUNT_ROOT = "/srv/ante-agent";
/** Outside the owner's home: the host's sockets (run/) and staged attachments, readable by the agent group. */
export const SHARE_ROOT = "/var/lib/ante-agent";
const OWNER = /^[a-z_][a-z0-9_-]{0,31}$/;
/**
 * One shared ante-agent separates agents from their owner, not owners from each other. A Box that
 * hosts several people gives each owner its own agent account, so agents differ in uid, home,
 * provider logins, group and ACL entries.
 */
export function boxAgentUser(owner: string): string {
  if (!OWNER.test(owner) || owner.length > 26) throw new Error("Invalid owner user name");
  return `${owner}-agent`;
}

export type AgentIdentity = {
  user: string;
  home: string;
  /** Node and the guard script the agent user can execute (the owner's runtime is not readable by it). */
  node: string;
  guard: string;
  /** Root-owned shims the agent PATH starts with, and the host socket the shims call. */
  shimDir: string;
  socket: string;
  /** Only on an Ante Box, whose installer owns all of these. */
  box?: BoxAgent;
};

export type BoxAgent = {
  /** The Ante this release was tested with, by its full path. */
  ante: string;
  /** ante-box-shell: runs each command without access to Ante's own files. */
  shell: string;
  /** Root-owned settings that stand in for Ante's own and the project's. */
  config: string;
  /** The home commands get. Ante's is the agent's real one, which only Ante may use. */
  work: string;
};

const SAFE = /^[A-Za-z0-9_.\/-]+$/;
export const safePath = (p: string) => SAFE.test(p) && !p.includes("..") && p.startsWith("/");
const q = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** Idempotent sudo script. Shown to the owner; the host never runs it. */
export function agentUserScript(owner: string, ownerHome: string, guardSource: string, stageDir = "", agent = AGENT_USER): string {
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
  if (agent !== AGENT_USER && agent !== boxAgentUser(owner)) throw new Error("Invalid agent user name");
  if (!safePath(ownerHome) || !safePath(guardSource) || (stageDir && !safePath(stageDir))) throw new Error("Invalid path");
  const sudoers = `${owner} ALL=(${agent}) NOPASSWD: ALL`;
  const share = `${SHARE_ROOT}/${owner}`;
  return [
    "set -eu",
    // Every agent process runs in a bubblewrap view; without it nothing may run as the agent.
    `command -v bwrap >/dev/null 2>&1 || { echo 'Install bubblewrap (bwrap) first.' >&2; exit 1; }`,
    // No login shell: an SSH key a command writes into this home must not open a session outside the
    // sandbox. sudo starts bubblewrap directly, so agents need none.
    `id -u ${agent} >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin --user-group ${agent}`,
    `[ "$(getent passwd ${agent} | cut -d: -f7)" = /usr/sbin/nologin ] || usermod --shell /usr/sbin/nologin ${agent}`,
    // Provider logins live in the agent's home. Some distributions create homes readable by others.
    `chmod 700 "$(getent passwd ${agent} | cut -d: -f6)"`,
    `usermod -aG ${agent} ${owner}`,
    // The owner's home is closed to the agent: no traversal, so nothing in it is readable by path.
    `chmod 700 ${q(ownerHome)}`,
    `command -v setfacl >/dev/null 2>&1 && setfacl -x u:${agent} ${q(ownerHome)} 2>/dev/null || true`,
    `install -d -m 0755 -o root -g root ${MOUNT_ROOT} ${SHARE_ROOT}`,
    // A bind mount skips the owner's closed home, so only this owner's agent group may enter its mounts.
    `install -d -m 0750 -o root -g ${agent} ${MOUNT_ROOT}/${owner}`,
    // Owner-written, agent-group-readable; setgid so sockets and files the host makes stay in the group.
    `install -d -m 2750 -o ${owner} -g ${agent} ${share} ${share}/run ${share}/attachments`,
    // A Box owner's agent gets this as its /tmp, and the Host as its TMPDIR, instead of the machine's
    // shared /tmp. Sticky, so neither can remove or replace the other's files.
    ...(agent === AGENT_USER ? [] : [`install -d -m 3770 -o ${owner} -g ${agent} ${share}/tmp`]),
    `install -d -m 0755 -o root -g root /usr/local/lib/ante-agent`,
    `install -m 0644 -o root -g root ${q(guardSource)} /usr/local/lib/ante-agent/provider-guard.mjs`,
    // Shims and their client are root-owned: the agent user can run them but not edit them.
    ...(stageDir ? [`install -d -m 0755 -o root -g root /usr/local/lib/ante-agent/shims`, `cp -f ${q(stageDir)}/shim-client.mjs /usr/local/lib/ante-agent/shim-client.mjs`, `cp -f ${q(stageDir)}/shims/* /usr/local/lib/ante-agent/shims/`, `chown -R root:root /usr/local/lib/ante-agent`, `chmod -R go-w /usr/local/lib/ante-agent`] : []),
    `printf '%s\\n' ${q(sudoers)} > /etc/sudoers.d/${agent}.tmp`,
    `chmod 0440 /etc/sudoers.d/${agent}.tmp`,
    `visudo -cf /etc/sudoers.d/${agent}.tmp && mv /etc/sudoers.d/${agent}.tmp /etc/sudoers.d/${agent} || { rm -f /etc/sudoers.d/${agent}.tmp; exit 1; }`,
  ].join("\n");
}

export type BoxLimits = { memory: string; cpu: string; tasks: number };

/**
 * Sudo setup step that caps one Box owner's Host and every agent it starts. Agents started through
 * `sudo -n` stay in the Host's cgroup, because sudo's non-interactive PAM session registers no new
 * login. A Host run as the owner's user service lives in the owner's user slice; a Host run as a
 * system unit, such as the pilot's ante-box-host.service, is capped on that unit. set-property
 * applies at once to a running unit and persists under /etc/systemd/system.control.
 */
export function boxLimitsScript(host: { owner: string } | { unit: string }, limits: BoxLimits): string {
  if ("owner" in host ? !OWNER.test(host.owner) : !/^[A-Za-z0-9_.@-]{1,200}\.service$/.test(host.unit)) throw new Error("Invalid Box Host");
  if (!/^[1-9][0-9]{0,5}[KMG]$/.test(limits.memory) || !/^[1-9][0-9]{0,4}%$/.test(limits.cpu) || !Number.isInteger(limits.tasks) || limits.tasks < 16)
    throw new Error("Invalid Box limits");
  const caps = `MemoryMax=${limits.memory} MemorySwapMax=0 CPUQuota=${limits.cpu} TasksMax=${limits.tasks}`;
  if ("unit" in host) return ["set -eu", `systemctl set-property ${host.unit} ${caps}`].join("\n");
  return [
    "set -eu",
    `loginctl enable-linger ${host.owner}`,
    `systemctl set-property user-$(id -u ${host.owner}).slice ${caps}`,
  ].join("\n");
}

/** Where root bind-mounts a granted project for this owner. */
export const projectMount = (owner: string, path: string): string => `${MOUNT_ROOT}/${owner}${path}`;

/**
 * Per-project grant, also shown as a sudo command. The agent gets the project through a bind mount
 * (it has no way through the owner's home), persisted in /etc/fstab. The owner gets the same default
 * ACL entry as the agent: worktree git runs as the agent and creates folders under .git (objects/xx,
 * refs/stash) that the owner's commit-tree, update-ref and stash pop must still write into.
 */
export function projectGrantScript(path: string, owner: string, agent = AGENT_USER): string {
  if (!safePath(path) || path === "/") throw new Error("Invalid project path");
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
  if (agent !== AGENT_USER && agent !== boxAgentUser(owner)) throw new Error("Invalid agent user name");
  const mount = projectMount(owner, path);
  const fstab = grantFstabLine(owner, path);
  return [
    "set -eu",
    // Never through a link: the project's own path, or a folder in it that a running agent swaps for
    // one, could lead anywhere, and this runs as root. The first grant is the only walk: later files
    // take the default entries, and by then an agent may be changing the tree.
    `[ -d ${q(path)} ] && [ ! -L ${q(path)} ] || { echo 'The project must be a folder, not a link.' >&2; exit 1; }`,
    `mountpoint -q ${q(mount)} || setfacl -R -P -m u:${agent}:rwX -m d:u:${agent}:rwX -m u:${owner}:rwX -m d:u:${owner}:rwX ${q(path)}`,
    // Once mounted, the mount point is the project itself: creating it again would hand the
    // project's own folder to root and take the agent's and the owner's write access away.
    `mountpoint -q ${q(mount)} || { install -d -m 0755 -o root -g root ${q(mount)} && mount --bind ${q(path)} ${q(mount)}; }`,
    `grep -qxF ${q(fstab)} /etc/fstab || printf '%s\\n' ${q(fstab)} >> /etc/fstab`,
  ].join("\n");
}

/**
 * The fstab line a grant adds. `nofail`: without it systemd makes the bind a hard dependency of
 * local-fs.target, so a project the owner later deletes or renames would drop the machine to an
 * emergency shell at boot. The mount is skipped instead, and the agent simply loses that project.
 */
const grantFstabLine = (owner: string, path: string) =>
  `${path} ${projectMount(owner, path)} none bind,nofail,x-systemd.device-timeout=1s 0 0`;

/**
 * Undoes projectGrantScript, also shown as a sudo command: unmounts the project (lazily, so a
 * running agent cannot hold it; a session already running keeps its view until it ends), drops
 * its fstab line and the agent's ACL entries. The owner's own
 * entries stay; they grant nothing to anyone else. Works on a project that no longer exists.
 */
export function projectRevokeScript(path: string, owner: string, agent = AGENT_USER): string {
  if (!safePath(path) || path === "/") throw new Error("Invalid project path");
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
  if (agent !== AGENT_USER && agent !== boxAgentUser(owner)) throw new Error("Invalid agent user name");
  const mount = projectMount(owner, path);
  return [
    "set -eu",
    `! mountpoint -q ${q(mount)} || umount -l ${q(mount)}`,
    // Matched on the mount point field, not the whole line, so a grant written with other options is
    // still removed. awk failing (unreadable fstab) stops the script before fstab is rewritten.
    `awk -v m=${q(mount)} '$2 != m' /etc/fstab > /etc/fstab.ante-agent.tmp`,
    `cat /etc/fstab.ante-agent.tmp > /etc/fstab`,
    `rm -f /etc/fstab.ante-agent.tmp`,
    `rmdir ${q(mount)} 2>/dev/null || true`,
    `[ ! -d ${q(path)} ] || [ -L ${q(path)} ] || setfacl -R -P -x u:${agent} -x d:u:${agent} ${q(path)}`,
  ].join("\n");
}

/** Mount points in /proc/self/mountinfo are octal-escaped (space, tab, newline, backslash). */
const unescapeMount = (field: string) => field.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));

/**
 * The projects granted to the agent, as { source: the bind mount, target: the project's own path },
 * from the mounts that exist right now. Only root can add one, so only the owner's grant does.
 */
export function grantedProjects(owner: string, mountinfo?: string): { source: string; target: string }[] {
  if (!OWNER.test(owner)) return [];
  let text = mountinfo;
  if (text === undefined) {
    try { text = readFileSync("/proc/self/mountinfo", "utf8"); } catch { return []; }
  }
  const prefix = `${MOUNT_ROOT}/${owner}/`;
  const out = new Map<string, { source: string; target: string }>();
  for (const line of text.split("\n")) {
    const point = line.split(" ")[4];
    if (!point) continue;
    const source = unescapeMount(point);
    if (!source.startsWith(prefix)) continue;
    const target = source.slice(prefix.length - 1);
    if (safePath(target) && target !== "/") out.set(source, { source, target });
  }
  return [...out.values()].sort((a, b) => a.target.length - b.target.length);
}

/** The host's share folder for this agent identity: the folder that holds its run/ socket folder. */
export const agentShareDir = (identity: AgentIdentity): string => join(identity.socket, "..", "..");

/** The per-owner temporary folder agentUserScript makes for a Box owner, when it exists. */
export function agentTmp(owner: string): string | undefined {
  const path = `${SHARE_ROOT}/${owner}/tmp`;
  return OWNER.test(owner) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : undefined;
}

/** This host's owner and the projects granted right now, read fresh so a new grant applies without a restart. */
export function agentView(identity?: AgentIdentity): { owner: string; ownerHome: string; granted: { source: string; target: string }[]; tmp?: string } {
  const owner = userInfo().username;
  const tmp = agentTmp(owner);
  if (identity && identity.user !== AGENT_USER && !tmp) throw new Error("Private Box temporary directory unavailable");
  return { owner, ownerHome: homedir(), granted: grantedProjects(owner), tmp };
}

// A bind mount can outlive the checkout that was at its target path.
export function boxProjectGranted(cwd: string, grants = agentView().granted): boolean {
  if (grants.length !== 1 || grants[0].target !== cwd) return false;
  try {
    const mount = lstatSync(grants[0].source, { bigint: true });
    const checkout = lstatSync(cwd, { bigint: true });
    return checkout.isDirectory() && checkout.dev === mount.dev && checkout.ino === mount.ino;
  } catch {
    return false;
  }
}

/**
 * argv that runs what follows in the agent's view: the whole filesystem as the agent user sees it,
 * except the owner's home, which is an empty tmpfs holding only the granted projects at their own
 * paths. Paths therefore mean the same thing on both sides (cwd, attachments, diffs, worktree links).
 */
export function agentSandbox(ownerHome: string, granted: readonly { source: string; target: string }[], cwd: string, tmp?: string, mounts: readonly string[] = []): string[] {
  if (!safePath(ownerHome) || !safePath(cwd) || (tmp !== undefined && !safePath(tmp))) throw new Error("Agent working directory must be an absolute plain path");
  return [
    // --dev: device nodes on the bound root cannot be opened from bwrap's user namespace (git needs /dev/null).
    "bwrap", "--die-with-parent", "--bind", "/", "/", "--dev", "/dev",
    // Other owners' agents share the machine's /tmp; a Box owner's agent gets its own.
    ...(tmp ? ["--bind", tmp, "/tmp"] : []),
    "--tmpfs", ownerHome,
    ...granted.flatMap((g) => ["--bind", g.source, g.target]),
    ...mounts,
    "--chdir", cwd, "--",
  ];
}

export function readAgentIdentity(directory: string, owner = userInfo().username): AgentIdentity | null {
  const file = join(directory, "agent-user.json");
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    const own = v?.user !== AGENT_USER;
    if ((own && v?.user !== boxAgentUser(owner)) || ![v.home, v.node, v.guard, v.shimDir, v.socket].every((p) => typeof p === "string" && safePath(p))) return null;
    // The socket sits in the shared run folder the setup script makes, never in the owner's home,
    // which the agent cannot enter: SHARE_ROOT/<owner>/run/actions.sock.
    if (!/^\/var\/lib\/ante-agent\/[a-z_][a-z0-9_-]{0,31}\/run\/actions\.sock$/.test(v.socket)) return null;
    if (own && v.socket !== `${SHARE_ROOT}/${owner}/run/actions.sock`) return null;
    if (v.box !== undefined && (!own || ![v.box?.ante, v.box?.shell, v.box?.config, v.box?.work].every((p) => typeof p === "string" && safePath(p)))) return null;
    return v as AgentIdentity;
  } catch {
    return null;
  }
}

/** Ante reads these from its home, or from the project; both are writable by an agent. */
const ANTE_FILES = ["settings.json", "mcp.json", "hooks.json", "catalog.json", "offline.json", "AGENTS.md"];
const ANTE_FOLDERS = ["skills", "agents"];

/**
 * An empty /run: the machine's services listen there, and an agent has no business with any of
 * them. Only the file that names the DNS servers comes back, where /etc/resolv.conf points into it.
 */
export function hiddenServices(resolver?: string): string[] {
  let file = resolver;
  try { file ??= realpathSync("/etc/resolv.conf"); } catch { /* none: names are not looked up */ }
  return ["--tmpfs", "/run", ...(file?.startsWith("/run/") && safePath(file) ? ["--ro-bind", file, file] : [])];
}

/**
 * Mounts that fix Ante's settings on a Box. A project's .ante/settings.json can allow every command
 * and its .mcp.json starts programs, both without asking (seen on Ante 0.4.5), so Ante sees neither.
 * It also reads both from every folder above the project. Only root can write to those, but for the
 * owner's home: there Ante has an empty folder of its own, so that one is fixed as well.
 * A mount point cannot be moved or replaced from inside any sandbox that has it.
 */
export function boxConfigMounts(identity: AgentIdentity, granted: readonly { target: string }[], ownerHome?: string): string[] {
  const box = identity.box;
  if (!box) return [];
  return [
    ...hiddenServices(),
    ...[...ANTE_FILES, ...ANTE_FOLDERS].flatMap((name) => ["--ro-bind", `${box.config}/${name}`, `${identity.home}/.ante/${name}`]),
    ...[...(ownerHome ? [{ target: ownerHome }] : []), ...granted].flatMap(({ target }) => [
      "--ro-bind", `${box.config}/skills`, `${target}/.ante`,
      "--ro-bind", `${box.config}/mcp.json`, `${target}/.mcp.json`,
    ]),
  ];
}

/**
 * For a turn on a Box: whatever it started ends with it, also what a command put in the background.
 * Not for a sign-in: that is ended by its process number, which counts only where it was given.
 * can_isolate and in_agent_view in box-lib.sh and ante-box-check try the same.
 */
const OWN_PROCESSES = ["--unshare-pid", "--proc", "/proc"];

/** Why the project cannot take the mounts above, if so: a link would let them land elsewhere. */
export function boxProjectProblem(source: string): string | undefined {
  const at = (name: string) => lstatSync(join(source, name), { throwIfNoEntry: false });
  const settings = at(".ante"), servers = at(".mcp.json");
  if (settings && !settings.isDirectory()) return "The project has a .ante that is not a folder. Remove it, then try again.";
  if (servers && !servers.isFile()) return "The project has a .mcp.json that is not a file. Remove it, then try again.";
}

/** Environment an agent child gets: an allow-list, never the host's own environment. */
export function agentEnvironment(identity: AgentIdentity, cwd = ""): Record<string, string> {
  if (identity.box)
    return {
      HOME: identity.home,
      USER: identity.user,
      LOGNAME: identity.user,
      // No folder an agent can write to, so none of its files can stand in for a program.
      PATH: "/usr/local/bin:/usr/bin:/bin",
      ANTE_BASH: `${identity.box.shell} --project ${cwd || identity.box.work} --home ${identity.box.work} --`,
      ANTE_DISABLE_UPDATE: "1",
      LANG: "C.UTF-8",
      ANTE_DESKTOP_HOST: "1",
    };
  return {
    HOME: identity.home,
    USER: identity.user,
    LOGNAME: identity.user,
    PATH: `${identity.shimDir}:${identity.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    ANTE_ACTION_SOCKET: identity.socket,
    LANG: "C.UTF-8",
    ANTE_DESKTOP_HOST: "1",
  };
}

/** argv that runs `command args` as the agent user in `cwd`, in its sandbox. `-n` means it never prompts. */
export function wrapForAgent(
  identity: AgentIdentity,
  launch: { command: string; args: string[] },
  cwd: string,
  view: { ownerHome: string; granted: readonly { source: string; target: string }[]; watch?: string; tmp?: string } = { ownerHome: "/nonexistent", granted: [] },
): { command: string; args: string[] } {
  if (!safePath(cwd)) throw new Error("Agent working directory must be an absolute plain path");
  if (view.watch !== undefined && !safePath(view.watch)) throw new Error("Invalid guard watch socket");
  if (identity.box && !/(^|\/)ante$/.test(launch.command)) throw new Error("A Box runs Ante only");
  const env = Object.entries({ ...agentEnvironment(identity, cwd), ...(view.watch ? { ANTE_GUARD_WATCH: view.watch } : {}) }).map(([k, v]) => `${k}=${v}`);
  // Provider binaries resolve on the agent's own PATH: the owner's copies live in a home it cannot read.
  const command = identity.box ? identity.box.ante : launch.command.includes("/") ? launch.command.split("/").pop()! : launch.command;
  return {
    command: "sudo",
    args: [
      // sudo's own --chdir needs a sudoers CWD rule; the sandbox changes directory instead.
      "-n", "-u", identity.user, "-H", "--",
      ...agentSandbox(view.ownerHome, view.granted, cwd, view.tmp, [...(identity.box ? OWN_PROCESSES : []), ...boxConfigMounts(identity, view.granted, view.ownerHome)]),
      "env", "-i", ...env,
      identity.node, identity.guard, command, ...launch.args,
    ],
  };
}
