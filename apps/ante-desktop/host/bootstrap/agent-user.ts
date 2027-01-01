// Agents run as a separate OS user (owner decision; spec D3 option ii).
// The owner's home is closed to `ante-agent` entirely (0700, no ACL entry), so no credential
// in it is reachable by path, whenever and however it got there. The agent works only in
// projects the owner granted: each is bind-mounted under MOUNT_ROOT, and every agent process
// runs in a bubblewrap view where the owner's home is an empty tmpfs with those projects
// mounted back at their own paths. Privileged actions go through the host (actions.ts), which
// runs as the owner; it reaches the agent through sockets and staged files in SHARE_ROOT.
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export const AGENT_USER = "ante-agent";
/** Granted projects, bind-mounted by root at MOUNT_ROOT/<owner>/<the project's own path>. */
export const MOUNT_ROOT = "/srv/ante-agent";
/** Outside the owner's home: the host's sockets (run/) and staged attachments, readable by the agent group. */
export const SHARE_ROOT = "/var/lib/ante-agent";
const OWNER = /^[a-z_][a-z0-9_-]{0,31}$/;

export type AgentIdentity = {
  user: string;
  home: string;
  /** Node and the guard script the agent user can execute (the owner's runtime is not readable by it). */
  node: string;
  guard: string;
  /** Root-owned shims the agent PATH starts with, and the host socket the shims call. */
  shimDir: string;
  socket: string;
};

const SAFE = /^[A-Za-z0-9_.\/-]+$/;
export const safePath = (p: string) => SAFE.test(p) && !p.includes("..") && p.startsWith("/");
const q = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** Idempotent sudo script. Shown to the owner; the host never runs it. */
export function agentUserScript(owner: string, ownerHome: string, guardSource: string, stageDir = ""): string {
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
  if (!safePath(ownerHome) || !safePath(guardSource) || (stageDir && !safePath(stageDir))) throw new Error("Invalid path");
  const sudoers = `${owner} ALL=(${AGENT_USER}) NOPASSWD: ALL`;
  const share = `${SHARE_ROOT}/${owner}`;
  return [
    "set -eu",
    // Every agent process runs in a bubblewrap view; without it nothing may run as the agent.
    `command -v bwrap >/dev/null 2>&1 || { echo 'Install bubblewrap (bwrap) first.' >&2; exit 1; }`,
    `id -u ${AGENT_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --user-group ${AGENT_USER}`,
    `usermod -aG ${AGENT_USER} ${owner}`,
    // The owner's home is closed to the agent: no traversal, so nothing in it is readable by path.
    `chmod 700 ${q(ownerHome)}`,
    `command -v setfacl >/dev/null 2>&1 && setfacl -x u:${AGENT_USER} ${q(ownerHome)} 2>/dev/null || true`,
    `install -d -m 0755 -o root -g root ${MOUNT_ROOT} ${MOUNT_ROOT}/${owner} ${SHARE_ROOT}`,
    // Owner-written, agent-group-readable; setgid so sockets and files the host makes stay in the group.
    `install -d -m 2750 -o ${owner} -g ${AGENT_USER} ${share} ${share}/run ${share}/attachments`,
    `install -d -m 0755 -o root -g root /usr/local/lib/ante-agent`,
    `install -m 0644 -o root -g root ${q(guardSource)} /usr/local/lib/ante-agent/provider-guard.mjs`,
    // Shims and their client are root-owned: the agent user can run them but not edit them.
    ...(stageDir ? [`install -d -m 0755 -o root -g root /usr/local/lib/ante-agent/shims`, `cp -f ${q(stageDir)}/shim-client.mjs /usr/local/lib/ante-agent/shim-client.mjs`, `cp -f ${q(stageDir)}/shims/* /usr/local/lib/ante-agent/shims/`, `chown -R root:root /usr/local/lib/ante-agent`, `chmod -R go-w /usr/local/lib/ante-agent`] : []),
    `printf '%s\\n' ${q(sudoers)} > /etc/sudoers.d/ante-agent.tmp`,
    `chmod 0440 /etc/sudoers.d/ante-agent.tmp`,
    `visudo -cf /etc/sudoers.d/ante-agent.tmp && mv /etc/sudoers.d/ante-agent.tmp /etc/sudoers.d/ante-agent || { rm -f /etc/sudoers.d/ante-agent.tmp; exit 1; }`,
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
export function projectGrantScript(path: string, owner: string): string {
  if (!safePath(path) || path === "/") throw new Error("Invalid project path");
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
  const mount = projectMount(owner, path);
  const fstab = grantFstabLine(owner, path);
  return [
    "set -eu",
    `setfacl -R -m u:${AGENT_USER}:rwX -m d:u:${AGENT_USER}:rwX -m u:${owner}:rwX -m d:u:${owner}:rwX ${q(path)}`,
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
export function projectRevokeScript(path: string, owner: string): string {
  if (!safePath(path) || path === "/") throw new Error("Invalid project path");
  if (!OWNER.test(owner)) throw new Error("Invalid owner user name");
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
    `[ ! -e ${q(path)} ] || setfacl -R -x u:${AGENT_USER} -x d:u:${AGENT_USER} ${q(path)}`,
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

/** This host's owner and the projects granted right now, read fresh so a new grant applies without a restart. */
export function agentView(): { owner: string; ownerHome: string; granted: { source: string; target: string }[] } {
  const owner = userInfo().username;
  return { owner, ownerHome: homedir(), granted: grantedProjects(owner) };
}

/**
 * argv that runs what follows in the agent's view: the whole filesystem as the agent user sees it,
 * except the owner's home, which is an empty tmpfs holding only the granted projects at their own
 * paths. Paths therefore mean the same thing on both sides (cwd, attachments, diffs, worktree links).
 */
export function agentSandbox(ownerHome: string, granted: readonly { source: string; target: string }[], cwd: string): string[] {
  if (!safePath(ownerHome) || !safePath(cwd)) throw new Error("Agent working directory must be an absolute plain path");
  return [
    // --dev: device nodes on the bound root cannot be opened from bwrap's user namespace (git needs /dev/null).
    "bwrap", "--die-with-parent", "--bind", "/", "/", "--dev", "/dev", "--tmpfs", ownerHome,
    ...granted.flatMap((g) => ["--bind", g.source, g.target]),
    "--chdir", cwd, "--",
  ];
}

export function readAgentIdentity(directory: string): AgentIdentity | null {
  const file = join(directory, "agent-user.json");
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    if (v?.user !== AGENT_USER || ![v.home, v.node, v.guard, v.shimDir, v.socket].every((p) => typeof p === "string" && safePath(p))) return null;
    // The socket sits in the shared run folder the setup script makes, never in the owner's home,
    // which the agent cannot enter: SHARE_ROOT/<owner>/run/actions.sock.
    if (!/^\/var\/lib\/ante-agent\/[a-z_][a-z0-9_-]{0,31}\/run\/actions\.sock$/.test(v.socket)) return null;
    return v as AgentIdentity;
  } catch {
    return null;
  }
}

/** Environment an agent child gets: an allow-list, never the host's own environment. */
export function agentEnvironment(identity: AgentIdentity): Record<string, string> {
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
  view: { ownerHome: string; granted: readonly { source: string; target: string }[]; watch?: string } = { ownerHome: "/nonexistent", granted: [] },
): { command: string; args: string[] } {
  if (!safePath(cwd)) throw new Error("Agent working directory must be an absolute plain path");
  if (view.watch !== undefined && !safePath(view.watch)) throw new Error("Invalid guard watch socket");
  const env = Object.entries({ ...agentEnvironment(identity), ...(view.watch ? { ANTE_GUARD_WATCH: view.watch } : {}) }).map(([k, v]) => `${k}=${v}`);
  // Provider binaries resolve on the agent's own PATH: the owner's copies live in a home it cannot read.
  const command = launch.command.includes("/") ? launch.command.split("/").pop()! : launch.command;
  return {
    command: "sudo",
    args: [
      // sudo's own --chdir needs a sudoers CWD rule; the sandbox changes directory instead.
      "-n", "-u", identity.user, "-H", "--",
      ...agentSandbox(view.ownerHome, view.granted, cwd),
      "env", "-i", ...env,
      identity.node, identity.guard, command, ...launch.args,
    ],
  };
}
