// Guard shims and the socket the agent user reaches the host through (spec 2.6, layer 2 and 3).
// The shims are ADVISORY: an agent running as the same OS user could call the real binary by path.
// With agents under ante-agent the boundary is the credentials the agent user does not have.
import { chmodSync, chownSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { delimiter, join } from "node:path";
import type { ActionBroker, ActionOrigin } from "../actions";

export const SHIM_TOOLS = ["git", "gh", "vercel", "wrangler", "docker", "npm", "pnpm", "terraform"] as const;
// Cheap prefilter so `git status` never pays for a round trip; the host classifies exactly.
const WORDS = "push|publish|deploy|promote|rollback|alias|delete|remove|rm|unpublish|apply|destroy|create|merge|run|set|put|execute|migrations|api|env|bucket|object|-c|sh|bash|eval";

/** `hostBin` is the command prefix that runs shim-client.mjs, for example `/path/node /usr/local/lib/ante-agent/shim-client.mjs`. */
export function shimScript(tool: string, hostBin: string): string {
  if (!/^[a-z0-9-]+$/.test(tool)) throw new Error("Invalid tool");
  if (!/^[A-Za-z0-9_.\/ -]+$/.test(hostBin)) throw new Error("Invalid client command");
  return `#!/bin/sh
# Ante guard shim for ${tool}. Advisory: the real boundary is credential class (REMOTE_MACHINES_SPEC.md 2.6).
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REAL=$(PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vx "$SELF_DIR" | paste -sd: -) command -v ${tool}) || { echo "${tool}: not found" >&2; exit 127; }
for a in "$@"; do
  case "$a" in
    ${WORDS.split("|").join("|")}|:*|--delete|--prod) NEED=1 ;;
  esac
done
[ "\${NEED:-0}" = 1 ] || exec "$REAL" "$@"
exec ${hostBin} ${tool} "$REAL" -- "$@"
`;
}

export function installShims(dir: string, hostBin: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const t of SHIM_TOOLS) {
    const f = join(dir, t);
    writeFileSync(f, shimScript(t, hostBin), { mode: 0o755 });
    chmodSync(f, 0o755);
  }
  return dir;
}
/** PATH for agent children: shims first. */
export const agentPath = (shimDir: string, path: string) => [shimDir, ...path.split(delimiter).filter((p) => p !== shimDir)].join(delimiter);

type Req = { argv: string[]; cwd: string; sessionId?: string; origin?: ActionOrigin };

const MAX_WAITING = 32;

/** Unix socket 0660 in a directory only the owner and the agent group can enter. */
export function serveActionSocket(broker: ActionBroker, socketPath: string, group?: number): Server {
  if (existsSync(socketPath)) rmSync(socketPath);
  let waiting = 0;
  const server = createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("error", () => conn.destroy());
    let asked = false;
    conn.on("data", async (d: string) => {
      if (asked) return;
      buf += d;
      if (buf.length > 256 * 1024) return conn.destroy();
      const i = buf.indexOf("\n");
      if (i < 0) return;
      asked = true;
      const refuse = (message: string) => conn.end(`${JSON.stringify({ decision: "refused", message })}\n`);
      // Any command of the agent can write here, so nothing it sends may throw out of this handler:
      // an unhandled rejection would end the host and every running turn.
      let req: Req | null;
      try { req = JSON.parse(buf.slice(0, i)); } catch { return refuse("Bad request"); }
      if (!req || typeof req !== "object" || !Array.isArray(req.argv) || !req.argv.every((a) => typeof a === "string") ||
        (req.sessionId !== undefined && typeof req.sessionId !== "string")) return refuse("Bad request");
      if (waiting >= MAX_WAITING) return refuse("Too many requests are waiting");
      waiting++;
      try {
        // A shim cannot attest the turn's origin; the host never trusts one from this channel.
        const outcome = await broker.request({ argv: req.argv, cwd: String(req.cwd ?? ""), sessionId: req.sessionId, origin: "unknown" });
        conn.end(`${JSON.stringify(outcome)}\n`);
      } catch (error) {
        console.error("ante-host: action request failed:", error);
        refuse("The request failed");
      } finally {
        waiting--;
      }
    });
  });
  server.listen(socketPath, () => {
    try {
      if (group !== undefined) chownSync(socketPath, -1, group);
      chmodSync(socketPath, 0o660);
    } catch { /* group is best effort; mode stays owner-only */ }
  });
  return server;
}

export function askHost(socketPath: string, req: Req): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const c = createConnection(socketPath);
    let buf = "";
    c.setEncoding("utf8");
    c.on("connect", () => c.write(`${JSON.stringify(req)}\n`));
    c.on("data", (d: string) => (buf += d));
    c.on("end", () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    c.on("error", reject);
  });
}
