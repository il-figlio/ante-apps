import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ViewerInfo, ViewerLike, ViewerMode } from "./entry";

/**
 * The viewer: a VNC server on the browser's virtual display plus a web client, both bound to loopback only, started
 * for an entry (or a view-only watch) and stopped after it. The desktop reaches it through the SSH forward. It is
 * never routed through a tunnel and never bound to a tailnet or public address.
 */
export type ViewerConfig = {
  /** The display Xvfb picked, or a function returning it (it is only known after Xvfb starts). Never a fixed number. */
  display: string | (() => string | undefined);
  /** Directory of the noVNC web client. */
  webRoot: string;
  vncBinary?: string;
  websockifyBinary?: string;
  /** The display's authority file (0600, owner only). The viewer refuses to start without it. */
  xauthority?: string;
};

export type SpawnFn = (command: string, args: string[]) => ChildProcess;

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export function resolveDisplay(config: ViewerConfig): string {
  const display = typeof config.display === "function" ? config.display() : config.display;
  if (!display) throw new Error("The remote browser display is not running");
  return display;
}

/** Arguments are built in one place so a test can assert nothing listens beyond 127.0.0.1. */
export function viewerCommands(config: ViewerConfig, ports: { vnc: number; web: number }, passwordFile: string, mode: ViewerMode) {
  return {
    vnc: {
      command: config.vncBinary ?? "x11vnc",
      args: ["-display", resolveDisplay(config), ...(config.xauthority ? ["-auth", config.xauthority] : []), "-localhost", "-listen", "127.0.0.1", "-rfbport", String(ports.vnc), "-passwdfile", passwordFile, "-noxdamage", "-forever", ...(mode.viewOnly ? ["-viewonly"] : []), "-quiet"],
    },
    web: {
      command: config.websockifyBinary ?? "websockify",
      args: ["--web", config.webRoot, `127.0.0.1:${ports.web}`, `127.0.0.1:${ports.vnc}`],
    },
  };
}

export class ProcessViewer implements ViewerLike {
  private processes: ChildProcess[] = [];
  private directory: string | undefined;

  constructor(private readonly config: ViewerConfig, private readonly spawn: SpawnFn = (command, args) => nodeSpawn(command, args, { stdio: "ignore", env: { ...process.env, ...(config.xauthority ? { XAUTHORITY: config.xauthority } : {}) } })) {}

  get running() {
    return this.processes.some((child) => child.exitCode === null && child.signalCode === null);
  }

  async start(mode: ViewerMode): Promise<ViewerInfo> {
    if (this.running) throw new Error("The viewer is already running");
    if (!this.config.xauthority) throw new Error("The viewer needs the display's authority file");
    resolveDisplay(this.config); // throws when Xvfb has not reported a verified display: there is no fallback number
    const ports = { vnc: await freeLoopbackPort(), web: await freeLoopbackPort() };
    const password = randomBytes(9).toString("base64url");
    this.directory = mkdtempSync(join(tmpdir(), "ante-viewer-"));
    const passwordFile = join(this.directory, "vncpass");
    // x11vnc -passwdfile reads the first line as the password; the file is 0600 and removed on stop.
    writeFileSync(passwordFile, password, { mode: 0o600 });
    const commands = viewerCommands(this.config, ports, passwordFile, mode);
    this.processes = [this.spawn(commands.vnc.command, commands.vnc.args), this.spawn(commands.web.command, commands.web.args)];
    for (const child of this.processes) child.once("error", () => void this.stop());
    return { port: ports.web, password, viewOnly: mode.viewOnly };
  }

  async stop(): Promise<void> {
    const alive = this.processes.filter((child) => child.exitCode === null && child.signalCode === null);
    await Promise.all(
      alive.map(
        (child) =>
          new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.kill("SIGTERM");
            setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            }, 2_000).unref?.();
          }),
      ),
    );
    this.processes = [];
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
