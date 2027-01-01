// Standalone client run by the agent user's shims: node shim-client.mjs <tool> <real> -- args...
// Asks the host (over a unix socket) whether a push-class or delete-class command may run.
// Installed root-owned by the sudo setup script; the agent user cannot edit it.
import { createConnection } from "node:net";
import { spawnSync } from "node:child_process";

const [tool, real, , ...args] = process.argv.slice(2);
const socket = process.env.ANTE_ACTION_SOCKET;
const direct = () => {
  const r = spawnSync(real, args, { stdio: "inherit" });
  process.exit(r.status ?? 1);
};
if (!socket) {
  console.error(`${tool}: privileged actions need the Ante host (ANTE_ACTION_SOCKET is not set)`);
  process.exit(126);
}
const conn = createConnection(socket);
let buf = "";
conn.setEncoding("utf8");
conn.on("connect", () => {
  console.error(`Ante: waiting for the owner to approve "${tool} ${args[0] ?? ""}" on the desktop...`);
  conn.write(`${JSON.stringify({ argv: [tool, ...args], cwd: process.cwd() })}\n`);
});
conn.on("data", (d) => (buf += d));
conn.on("error", (e) => { console.error(`${tool}: cannot reach the Ante host: ${e.message}`); process.exit(126); });
conn.on("end", () => {
  let o;
  try { o = JSON.parse(buf); } catch { console.error("Ante: bad reply from host"); process.exit(126); }
  if (o.decision === "allow-direct") return direct();
  if (o.decision === "ran") {
    process.stdout.write(o.stdout ?? "");
    process.stderr.write(o.stderr ?? "");
    process.exit(o.code ?? 1);
  }
  console.error(`Ante: ${o.message ?? "not approved"}`);
  process.exit(1);
});
