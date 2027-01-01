import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

/**
 * Starting the remote browser: a virtual display, a dedicated Chromium with a persistent profile and NO remote
 * debugging port, and the pinned browse relay on loopback with updates off and the commit gate on. All of it is
 * meant to run as the second OS user `ante-browser` (spec 8.4); without that the UI must say agents on the machine
 * can read this browser.
 */
export type InstalledBrowse = { dir: string; binary: string; extensionDir: string };

export type Manifest = { name: string; commit: string; version: string; patches: { file: string; sha256: string }[]; binarySha256: string; target?: string };

export type Pin = { name: string; commit: string; version: string; patches: { file: string; sha256: string }[] };

/** The installed build must be the pinned one: same upstream commit, same patch hashes, and the recorded binary hash. */
export function verifyInstalled(dir: string, pin: Pin, binaryName = "browse"): InstalledBrowse {
  const manifest = JSON.parse(readFileSync(join(dir, "build-manifest.json"), "utf8")) as Manifest;
  if (manifest.commit !== pin.commit) throw new Error(`Installed ${pin.name} is at ${manifest.commit}, expected the pinned ${pin.commit}`);
  if (manifest.version !== pin.version) throw new Error(`Installed ${pin.name} is version ${manifest.version}, expected ${pin.version}`);
  if (JSON.stringify(manifest.patches) !== JSON.stringify(pin.patches)) throw new Error(`Installed ${pin.name} was built with a different patch series than the pinned one`);
  const binary = join(dir, binaryName);
  if (!existsSync(binary)) throw new Error(`${binary} is missing`);
  const actual = createHash("sha256").update(readFileSync(binary)).digest("hex");
  if (actual !== manifest.binarySha256) throw new Error(`${pin.name} binary does not match the hash recorded when it was built`);
  for (const licence of ["LICENSE", "NOTICE"]) if (!existsSync(join(dir, licence))) throw new Error(`${pin.name} install is missing ${licence}`);
  return { dir, binary, extensionDir: join(dir, "extension") };
}

export function relayEnvironment(options: { stateDir: string; port: number; ownerTokenFile: string }): Record<string, string> {
  return {
    OPENCODE_BROWSER_HOME: options.stateDir,
    OPENCODE_BROWSER_PORT: String(options.port),
    // Updates off: an update channel is a remote code path into a machine that can steer a workstation.
    OPENCODE_BROWSER_UPDATE_CHECK: "0",
    BROWSE_COMMIT_GATE: "1",
    BROWSE_OWNER_TOKEN_FILE: options.ownerTokenFile,
  };
}

export function chromiumArgs(options: { profileDir: string; extensionDir: string }): string[] {
  const args = [
    `--user-data-dir=${options.profileDir}`,
    `--disable-extensions-except=${options.extensionDir}`,
    `--load-extension=${options.extensionDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--disable-background-networking",
    "--disable-component-update",
  ];
  if (args.some((arg) => arg.startsWith("--remote-debugging"))) throw new Error("A remote debugging port must never be opened");
  return args;
}

/**
 * An X authority file (the binary Xauthority format) holding one MIT-MAGIC-COOKIE-1 for `:<display>`. Xvfb reads it with
 * -auth; the browser and the viewer get it as XAUTHORITY. Without it any local user, the agent included, can open the
 * display through /tmp/.X11-unix and read keystrokes or screenshots while the owner types a credential.
 */
export function xauthorityBytes(host: string, displayNumber: string, cookie: Buffer): Buffer {
  const field = (b: Buffer) => Buffer.concat([Buffer.from([b.length >> 8, b.length & 0xff]), b]);
  return Buffer.concat([
    Buffer.from([0x01, 0x00]), // FamilyLocal
    field(Buffer.from(host)),
    field(Buffer.from(displayNumber)),
    field(Buffer.from("MIT-MAGIC-COOKIE-1")),
    field(cookie),
  ]);
}

export const displayNumber = (display: string) => display.replace(/^.*:/, "").replace(/\..*$/, "");

/** Writes an owner-only (0600) authority file atomically (temp file, then rename). Returns the path. */
export function writeXauthority(path: string, display: string, host = hostname(), cookie: Buffer = randomBytes(16)): string {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, xauthorityBytes(host, displayNumber(display), cookie), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

/** The fd Xvfb reports its chosen display number on (the child's stdio[3]). */
export const DISPLAY_FD = 3;

/**
 * Xvfb command line (B1): no display number is given, `-displayfd` makes Xvfb pick a free one and report it, so the
 * host never assumes `:99` is free (the agent could have claimed it). Authenticated, no TCP. The unix socket stays,
 * and the cookie is enforced on it.
 */
export function xvfbArgs(xauthority: string, displayFd = DISPLAY_FD): string[] {
  return ["-displayfd", String(displayFd), "-screen", "0", "1440x900x24", "-auth", xauthority, "-nolisten", "tcp"];
}

export const X11_SOCKET_DIR = "/tmp/.X11-unix";

export type RemoteBrowserGate = { enabled: true } | { enabled: false; reason: string };

/**
 * Release gate for the remote browser (round 9). B1's Xvfb/display fix has never run on a real Linux host, so the
 * capability is off unless the host was started with `--remote-browser` or ANTE_REMOTE_BROWSER_VERIFIED=1 AND runs on
 * Linux. Lifted by default only after the Linux run checklist in REMOTE_HOST_CONTRACT.md passes.
 */
export function remoteBrowserGate(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; flag?: boolean } = {}): RemoteBrowserGate {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!options.flag && env.ANTE_REMOTE_BROWSER_VERIFIED !== "1") {
    return { enabled: false, reason: "the remote browser is gated off until B1 is verified on real Linux; start the host with --remote-browser (or ANTE_REMOTE_BROWSER_VERIFIED=1) to opt in" };
  }
  if (platform !== "linux") return { enabled: false, reason: `the remote browser runs only on Linux (this host is ${platform}); the opt-in is ignored` };
  return { enabled: true };
}

export type DisplayChecks = {
  /** lstat of the socket path (never follows a symlink), or undefined when absent. */
  lstat: (path: string) => { isSocket(): boolean; uid: number } | undefined;
  /** lstat of the socket directory itself (never follows a symlink), or undefined when absent. */
  lstatDir: (path: string) => { isDirectory(): boolean; isSymbolicLink(): boolean; uid: number; mode: number } | undefined;
  /** The host user's uid. */
  uid: number;
  /** Whether the process owns the socket; undefined when this platform cannot tell. */
  socketOwnedBy: (path: string, pid: number) => boolean | undefined;
  dir: string;
};

/** Linux: /proc/net/unix gives the socket's inode, and /proc/<pid>/fd must hold that inode. */
export function procSocketOwnedBy(path: string, pid: number): boolean | undefined {
  let table: string;
  try { table = readFileSync("/proc/net/unix", "utf8"); } catch { return undefined; }
  const inodes = new Set<string>();
  for (const line of table.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 8 && f[f.length - 1] === path) inodes.add(f[6]);
  }
  if (!inodes.size) return false;
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      const link = (() => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return ""; } })();
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m && inodes.has(m[1])) return true;
    }
  } catch { return false; }
  return false;
}

export const defaultDisplayChecks = (): DisplayChecks => ({
  lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  lstatDir: (path) => lstatSync(path, { throwIfNoEntry: false }),
  uid: process.getuid?.() ?? -1,
  socketOwnedBy: procSocketOwnedBy,
  dir: X11_SOCKET_DIR,
});

/** Throws unless /tmp/.X11-unix/X<n> is a real socket owned by the host user and the Xvfb process we started owns it. */
export function verifyDisplay(n: number, pid: number | undefined, checks: DisplayChecks): void {
  const path = `${checks.dir}/X${n}`;
  // An agent-made /tmp/.X11-unix (or one it can unlink from) lets it replace the owner's socket file.
  const dir = checks.lstatDir(checks.dir);
  if (!dir) throw new Error(`${checks.dir} does not exist`);
  if (dir.isSymbolicLink() || !dir.isDirectory()) throw new Error(`${checks.dir} is not a real directory; refusing to use display :${n}`);
  if (dir.uid !== 0 && dir.uid !== checks.uid) throw new Error(`${checks.dir} is owned by another user (uid ${dir.uid}); refusing to use display :${n}`);
  if ((dir.mode & 0o1000) === 0) throw new Error(`${checks.dir} lacks the sticky bit; refusing to use display :${n}`);
  const st = checks.lstat(path);
  if (!st) throw new Error(`Display :${n} has no socket at ${path}`);
  if (!st.isSocket()) throw new Error(`${path} is not a socket`);
  if (st.uid !== checks.uid) throw new Error(`${path} is owned by another user (uid ${st.uid}); refusing to use display :${n}`);
  if (pid === undefined) throw new Error("The Xvfb process has no pid");
  if (checks.socketOwnedBy(path, pid) === false) throw new Error(`${path} is not held by the Xvfb process we started (pid ${pid}); refusing to use display :${n}`);
}

/** Reads the display number Xvfb writes to its -displayfd pipe (one decimal number and a newline). */
export function readDisplayNumber(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const stream = (child.stdio as unknown as (Readable | null | undefined)[] | undefined)?.[DISPLAY_FD];
    if (!stream) return reject(new Error("Xvfb has no display pipe"));
    let text = "";
    const done = (fn: () => void) => { clearTimeout(timer); stream.off("data", onData); child.off("exit", onExit); child.off("error", onError); fn(); };
    const onData = (chunk: Buffer | string) => {
      text += String(chunk);
      const m = /^(\d{1,5})\n/.exec(text);
      if (m) done(() => resolve(Number(m[1])));
      else if (text.length > 16 || /[^\d\n]/.test(text)) done(() => reject(new Error("Xvfb reported something that is not a display number")));
    };
    const onExit = () => done(() => reject(new Error("Xvfb exited before it reported a display")));
    const onError = (e: Error) => done(() => reject(e));
    const timer = setTimeout(() => done(() => reject(new Error("Xvfb did not report a display in time"))), timeoutMs);
    stream.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

export type Spawn = (command: string, args: string[], env: Record<string, string>, options?: { displayFd?: boolean }) => ChildProcess;
const defaultSpawn: Spawn = (command, args, env, options) =>
  nodeSpawn(command, args, { stdio: options?.displayFd ? ["ignore", "ignore", "ignore", "pipe"] : "ignore", env: { ...process.env, ...env } });

export class BrowserProcesses {
  private children: { name: string; child: ChildProcess }[] = [];
  private starting = false;
  /** The authority file of the running display; the viewer is given the same path. */
  xauthority: string | undefined;
  /** The display Xvfb picked (":<n>"), set once it is verified. There is no fixed or fallback display. */
  display: string | undefined;

  constructor(
    private readonly config: {
      browse: InstalledBrowse;
      chromium: string;
      stateDir: string;
      profileDir: string;
      port: number;
      ownerTokenFile: string;
      xvfb?: string;
      displayTimeoutMs?: number;
      /** Defaults to remoteBrowserGate() on this process: off unless explicitly opted in on Linux. */
      gate?: RemoteBrowserGate;
    },
    private readonly spawn: Spawn = defaultSpawn,
    private readonly checks: DisplayChecks = defaultDisplayChecks(),
  ) {}

  get running() {
    return this.children.length > 0 && this.children.every(({ child }) => child.exitCode === null && child.signalCode === null);
  }

  async start() {
    const gate = this.config.gate ?? remoteBrowserGate();
    if (!gate.enabled) throw new Error(`Remote browser refused: ${gate.reason}`);
    if (this.children.length || this.starting) throw new Error("The remote browser is already running");
    this.starting = true;
    try {
      const { config } = this;
      mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(config.profileDir, { recursive: true, mode: 0o700 });
      const cookie = randomBytes(16);
      const file = join(config.stateDir, "Xauthority");
      // The display number is not known yet: the server ignores it, and clients match an empty one as a wildcard.
      this.xauthority = writeXauthority(file, ":", undefined, cookie);
      const xvfb = this.spawn(config.xvfb ?? "Xvfb", xvfbArgs(this.xauthority), { XAUTHORITY: this.xauthority }, { displayFd: true });
      this.children = [{ name: "display", child: xvfb }];
      const n = await readDisplayNumber(xvfb, config.displayTimeoutMs ?? 10_000);
      verifyDisplay(n, xvfb.pid, this.checks);
      this.display = `:${n}`;
      writeXauthority(file, this.display, undefined, cookie);
      const env = { DISPLAY: this.display, XAUTHORITY: this.xauthority };
      this.children.push(
        { name: "relay", child: this.spawn(config.browse.binary, ["serve"], relayEnvironment({ stateDir: config.stateDir, port: config.port, ownerTokenFile: config.ownerTokenFile })) },
        { name: "chromium", child: this.spawn(config.chromium, chromiumArgs({ profileDir: config.profileDir, extensionDir: config.browse.extensionDir }), env) },
      );
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async stop() {
    await Promise.all(
      this.children.map(
        ({ child }) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("exit", () => resolve());
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 3_000).unref?.();
          }),
      ),
    );
    this.children = [];
    if (this.xauthority) rmSync(this.xauthority, { force: true });
    this.xauthority = undefined;
    this.display = undefined;
  }
}
