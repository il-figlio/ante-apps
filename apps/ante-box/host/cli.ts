import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  configureChildBackend,
  acquireHarnessBridge,
} from "../src/integrations/harness/core/child";
import { HostChildBackend } from "./child-backend";
import { HostStore } from "./store";
import { acquireHostOwner } from "./owner";
import { HostEngine } from "./engine";
import { hostProviders } from "./providers";
import { closeAllAnteSessions } from "../src/integrations/harness/providers/ante/ante";
import { createHostServer } from "./server";
import { createMachineServices } from "./machine";
import { installShims, serveActionSocket } from "./shims/shims";
import { setAgentAttachmentDir } from "./attachments";
import { agentShareDir, agentView, boxProjectGranted } from "./bootstrap/agent-user";
import { copyFileSync, mkdirSync as mkdirSyncFs, chmodSync as chmodSyncFs } from "node:fs";
import { createHostServices } from "./services";
import {
  connectAcpSocket,
  createAcpRunner,
  listenAcpSocket,
  serveAcpStdio,
} from "./acp";
import type { RuntimeMode } from "../src/features/sessions/model/session";
import {
  REMOTE_PROVIDERS,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { connectionInfo, installService, uninstallService } from "./service";
import { version } from "../package.json";
import { protectWindowsDirectory } from "./windows";

process.umask(0o077);
// npm-based providers can launch Node subprocesses without a separate Node
// installation. Keep the packaged runtime first in the host's own PATH.
process.env.PATH = [dirname(process.execPath), process.env.PATH ?? ""].join(
  delimiter,
);
const args = process.argv.slice(2);
const command = args[0] ?? "help";
// ACP speaks JSON-RPC on stdout; everything else must go to stderr.
if (command === "acp") console.log = console.error;
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  if (!args[i + 1] || args[i + 1].startsWith("--"))
    throw new Error(`Missing --${name} value`);
  return args[i + 1];
};
const directory = resolve(
  option(
    "data-dir",
    join(homedir(), command === "acp" ? ".ante-runner" : ".ante-host"),
  ),
);
const port = Number(option("port", "3774"));
const statePath = join(directory, "running.json");
type Running = { pid: number; port: number; secret: string };
const readRunning = (): Running | undefined => {
  if (!existsSync(statePath)) return;
  return JSON.parse(readFileSync(statePath, "utf8")) as Running;
};
const lifecycle = async (state: Running, action: "status" | "stop") => {
  const response = await fetch(`http://127.0.0.1:${state.port}/lifecycle`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Could not verify the running host");
};

/**
 * Stdio ↔ shared-runner bridge for clients that can only spawn a command
 * (T3 Code, Zed). Starts the runner detached when none is listening.
 */
async function attachAcpShim(): Promise<void> {
  const socketPath = join(directory, "acp.sock");
  let socket = await connectAcpSocket(socketPath).catch(() => undefined);
  if (!socket) {
    const log = openSync(join(directory, "runner.log"), "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        "acp",
        "--listen",
        "--data-dir",
        directory,
        "--idle-exit",
        option("idle-exit", "30"),
      ],
      { detached: true, windowsHide: true, stdio: ["ignore", log, log], env: process.env },
    );
    child.unref();
    closeSync(log);
    for (let i = 0; i < 150 && !socket; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      socket = await connectAcpSocket(socketPath).catch(() => undefined);
    }
    if (!socket)
      throw new Error(`The runner did not start. See ${join(directory, "runner.log")}`);
  }
  const attached = socket;
  process.stdin.pipe(attached);
  attached.pipe(process.stdout);
  await new Promise<void>((resolve) => {
    attached.once("close", () => resolve());
    process.stdin.once("end", () => attached.end());
  });
  process.exit(0);
}

async function main() {
  if (command === "--version") {
    console.log(version);
    return;
  }
  if (command === "help" || command === "--help") {
    console.log(`Ante Host (experimental; Node 24+; Windows/Linux/macOS)
  serve                 Run in foreground on 127.0.0.1
  acp                   ACP on stdio, attached to the shared runner
                        (starts one on <data-dir>/acp.sock if needed)
  acp --listen          Run the shared runner on <data-dir>/acp.sock
                        [--idle-exit <minutes>] (0 = never; default 0)
  acp --direct          In-process runner for this one stdio client
                        env: ANTE_RUNNER_HARNESS, ANTE_RUNNER_MODEL,
                        ANTE_RUNNER_MODE (default supervised)
  start                 Run detached from this terminal
  service install       Install/start the persistent user service
  service uninstall     Stop the host and remove its service; keeps data
  connection-info       Print the running host's port (JSON)
  status                Check the running host
  stop                  Stop the host and interrupt its running turns
  pair --name <device>  Issue a device credential (shown once)
  devices               List paired devices
  revoke <device-id>    Revoke a device credential
Options: --data-dir <directory> --port <port> (default 3774)
Connect another computer using an SSH forward to the loopback port.`);
    return;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid port");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") await protectWindowsDirectory(directory);
  else chmodSync(directory, 0o700);
  const acpListen = command === "acp" && args.includes("--listen");
  const acpDirect = command === "acp" && args.includes("--direct");
  if (command === "acp" && !acpListen && !acpDirect) {
    await attachAcpShim();
    return;
  }
  if (command === "connection-info") {
    console.log(JSON.stringify(await connectionInfo(directory)));
    return;
  }
  if (command === "service" && args[1] === "uninstall") {
    const notes = await uninstallService();
    // Also stops a manually started host, or one the service manager left.
    const state = readRunning();
    if (state) {
      await lifecycle(state, "stop").catch(() => undefined);
      for (let i = 0; i < 200 && existsSync(statePath); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.log(
      [
        existsSync(statePath)
          ? "The host service was removed, but the host is still running. Run stop, or end its process."
          : "The host is stopped and will not start automatically.",
        `Sessions, logs and device credentials are kept in ${directory}. Delete that directory only if you want to erase them.`,
        ...notes,
      ].join("\n"),
    );
    return;
  }
  if (command === "service") {
    if (args[1] !== "install")
      throw new Error("Use: service install, or service uninstall");
    console.log(
      JSON.stringify(
        await installService({
          directory,
          port,
          executable: process.execPath,
          entry: fileURLToPath(import.meta.url),
        }),
      ),
    );
    return;
  }
  if (command === "status" || command === "stop") {
    const state = readRunning();
    if (!state) {
      console.log("Host is stopped");
      return;
    }
    await lifecycle(state, command);
    console.log(
      command === "stop"
        ? "Host is stopping"
        : `Host is running (PID ${state.pid}, port ${state.port})`,
    );
    return;
  }
  if (command === "start") {
    const log = openSync(join(directory, "host.log"), "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        "serve",
        "--data-dir",
        directory,
        "--port",
        String(port),
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: process.env,
      },
    );
    child.unref();
    closeSync(log);
    for (let i = 0; i < (process.platform === "win32" ? 150 : 50); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const state = readRunning();
      if (state && state.pid === child.pid) {
        console.log(
          `Host started on 127.0.0.1:${state.port}. It will continue after this terminal closes.`,
        );
        return;
      }
    }
    throw new Error(`Host did not start. See ${join(directory, "host.log")}`);
  }
  const boxProject = process.env.ANTE_BOX_PROJECT;
  // A Box that has worked had a database. A new one would pass for a Box without conversations.
  if (boxProject && process.env.ANTE_BOX_HEALTHY && existsSync(process.env.ANTE_BOX_HEALTHY) && !existsSync(join(directory, "host.db")))
    throw new Error("This Box's conversations are missing, so it does not start. Copy /home/boxowner and /var/lib/ante-box/backups to a safe place first. Then run ante-box uninstall --delete-data and install again. After that you can restore a file that ante-box backup made earlier.");
  const store = new HostStore(join(directory, "host.db"));
  const boxMarker = join(directory, "box-project");
  if (command === "serve" || command === "acp") {
    const configured = existsSync(boxMarker);
    if (configured || boxProject !== undefined) {
      if (command !== "serve" || !boxProject || (configured && readFileSync(boxMarker, "utf8") !== boxProject)) {
        store.close();
        throw new Error("This Box requires serve with its original ANTE_BOX_PROJECT");
      }
    }
  }
  if (command === "pair") {
    const device = store.issueDevice(option("name", "Desktop"));
    console.log(
      JSON.stringify(
        { ...device, environmentId: store.environmentId },
        null,
        args.includes("--json") ? undefined : 2,
      ),
    );
    store.close();
    return;
  }
  if (command === "devices") {
    console.log(
      JSON.stringify(
        store.db.prepare("SELECT id, name FROM devices").all(),
        null,
        2,
      ),
    );
    store.close();
    return;
  }
  if (command === "revoke") {
    if (!args[1] || args[1].startsWith("--"))
      throw new Error("Provide a device ID to revoke");
    const revoked = store.revokeDevice(args[1]);
    store.close();
    if (!revoked) throw new Error("Device not found");
    console.log("Device revoked");
    return;
  }
  if (command === "acp") {
    const releaseOwner = await acquireHostOwner(directory);
    const backend = new HostChildBackend();
    try {
      configureChildBackend(backend);
      const release = await acquireHarnessBridge();
      const available: RemoteProvider[] = [];
      for (const provider of REMOTE_PROVIDERS) {
        try {
          await backend.resolve(provider);
          available.push(provider);
        } catch {
          /* not installed */
        }
      }
      const engine = new HostEngine(store, hostProviders);
      console.error(`ante-runner acp: providers ${available.join(", ") || "none"}`);
      const harness = process.env.ANTE_RUNNER_HARNESS as RemoteProvider | undefined;
      const mode = process.env.ANTE_RUNNER_MODE as RuntimeMode | undefined;
      const runnerOptions = {
        engine,
        available,
        version,
        ...(harness ? { harness } : {}),
        ...(process.env.ANTE_RUNNER_MODEL
          ? { model: process.env.ANTE_RUNNER_MODEL }
          : {}),
        ...(mode ? { runtimeMode: mode } : {}),
      };
      if (acpDirect) await serveAcpStdio(runnerOptions);
      else {
        const runner = createAcpRunner(runnerOptions);
        const socketPath = join(directory, "acp.sock");
        const server = await listenAcpSocket(runner, socketPath);
        console.error(`ante-runner: listening on ${socketPath} (pid ${process.pid})`);
        const idleMinutes = Number(option("idle-exit", "0"));
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
          if (idleMinutes > 0) {
            let idleSince = Date.now();
            setInterval(() => {
              if (runner.connections > 0 || runner.activeTurns > 0)
                idleSince = Date.now();
              else if (Date.now() - idleSince >= idleMinutes * 60_000) resolve();
            }, 5_000).unref();
          }
        });
        console.error("ante-runner: shutting down");
        server.close();
        runner.close();
        rmSync(socketPath, { force: true });
      }
      await engine.close();
      await closeAllAnteSessions();
      release();
    } finally {
      await backend.close();
      store.close();
      releaseOwner();
    }
    return;
  }
  if (command !== "serve") {
    store.close();
    throw new Error("Unknown command; run with --help");
  }
  const releaseOwner = await acquireHostOwner(directory);
  // An Ante Box runs the Ante inside its release folder, never one found on PATH.
  const backend = new HostChildBackend(process.env.ANTE_BOX_ANTE ? { ante: process.env.ANTE_BOX_ANTE } : {});
  let box: import("node:net").Server | undefined;
  let cleanup = () => {
    rmSync(statePath, { force: true });
    store.close();
    releaseOwner();
  };
  try {
    configureChildBackend(backend);
    const release = await acquireHarnessBridge();
    const available: RemoteProvider[] = [];
    for (const provider of REMOTE_PROVIDERS) {
      try {
        await backend.resolve(provider);
        available.push(provider);
      } catch {
        /* report via descriptor */
      }
    }
    const engine = new HostEngine(store, hostProviders);
    const secret = randomBytes(32).toString("base64url");
    let stopping = false;
    let stop: () => Promise<void>;
    // A separate local administrative credential cannot be used as a paired
    // client credential, and is never sent to the desktop.
    const here = dirname(fileURLToPath(import.meta.url));
    const machine = createMachineServices({
      directory,
      projects: () => store.projects(),
      guardSource: join(here, "provider-guard.mjs"),
    });
    // Agent-side files are staged for the owner's sudo setup script; the host never installs them system-wide.
    try {
      mkdirSyncFs(join(machine.stageDir, "shims"), { recursive: true, mode: 0o755 });
      installShims(join(machine.stageDir, "shims"), "/usr/bin/env node /usr/local/lib/ante-agent/shim-client.mjs");
      copyFileSync(join(here, "shims", "shim-client.mjs"), join(machine.stageDir, "shim-client.mjs"));
    } catch { /* staging is only needed for agent-user setup */ }
    const runDir = join(directory, "run");
    mkdirSyncFs(runDir, { recursive: true, mode: 0o710 });
    chmodSyncFs(runDir, 0o710);
    backend.setAgentIdentity(machine.agent, boxProject);
    // A Box owner's Host keeps its temporary files in the folder its agent gets as /tmp, away from other owners.
    const ownerTmp = machine.agent ? agentView(machine.agent).tmp : undefined;
    // On an Ante Box, whose service has a private /tmp, that would put them where the agent can write.
    if (ownerTmp && !machine.agent?.box) process.env.TMPDIR = ownerTmp;
    // With an agent user, its sockets and files live in the shared folder outside the owner's home.
    setAgentAttachmentDir(machine.agent ? join(agentShareDir(machine.agent), "attachments") : null);
    if (boxProject) {
      if (!existsSync(boxMarker)) writeFileSync(boxMarker, boxProject, { mode: 0o600, flag: "wx" });
      // Keep the database at 0700 even when a separate listener needs socket access.
      const socket = process.env.ANTE_BOX_HOST_SOCKET ?? join(directory, "box.sock");
      box = await (await import("./box-link")).listenBox(engine, boxProject, socket, boxProjectGranted,
        process.env.ANTE_BOX_MOBILE_LOGIN === "1" && machine.agent ? machine.asAgent : undefined);
    }
    // Nobody could approve an action on a Box, and its commands should not reach the Host at all.
    const actionSocket = boxProject ? undefined : serveActionSocket(machine.actions, machine.agent?.socket ?? join(runDir, "actions.sock"));
    const remote = createHostServices({ directory, hostPort: port, remoteBrowser: args.includes("--remote-browser") });
    for (const reason of remote.reasons) console.error(`ante-host: ${reason}`);
    const server = createHostServer(engine, available, (request, response) => {
      if (
        request.method !== "POST" ||
        request.headers.origin ||
        request.headers.authorization !== `Bearer ${secret}`
      ) {
        response.writeHead(403).end();
        return;
      }
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
        if (body.length > 128) request.destroy();
      });
      request.on("end", () => {
        try {
          const action = JSON.parse(body).action;
          if (action !== "status" && action !== "stop") {
            response.writeHead(400).end();
            return;
          }
          response.end("{}");
          if (action === "stop") void stop();
        } catch {
          response.writeHead(400).end();
        }
      });
    }, machine, remote.services);
    stop = async () => {
      if (stopping) return;
      stopping = true;
      // Shares end with the host: a tunnel never outlives the process that approved it.
      await remote.close();
      server.close();
      server.closeAllConnections();
      actionSocket?.close();
      box?.close();
      await engine.close();
      await backend.close();
      release();
      cleanup();
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    // Renamed into place: a launcher polling for it must never read half of it.
    writeFileSync(
      `${statePath}.new`,
      JSON.stringify({ pid: process.pid, port, secret }),
      { mode: 0o600 },
    );
    renameSync(`${statePath}.new`, statePath);
    process.once("SIGTERM", () => {
      void stop();
    });
    process.once("SIGINT", () => {
      void stop();
    });
    console.log(
      `Ante Host ${store.environmentId} listening on 127.0.0.1:${port}`,
    );
    console.log(
      `Providers: ${available.join(", ") || "none found; install and authenticate a supported provider on this host"}`,
    );
    cleanup = () => {
      rmSync(statePath, { force: true });
      store.close();
      releaseOwner();
    };
  } catch (error) {
    box?.close();
    await backend.close();
    cleanup();
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
