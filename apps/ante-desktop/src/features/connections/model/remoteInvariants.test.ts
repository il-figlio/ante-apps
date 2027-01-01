// Phone-origin invariants 7 and 8, extended to remote machines (REMOTE_MACHINES_SPEC.md 4.2, G1).
//   7. a credential: starting, cancelling or revoking an auth flow, reading or writing the vault,
//      changing a credential's class (and deciding a privileged action);
//   8. a machine: adding, removing, reconnecting, bootstrapping, a terminal, a port forward.
// The rule is structural: no phone route, no chief catalog action and no mobile web handler can name
// any of these. Source scans fail when a new route appears without being thought about, like the other
// generated gate checks. A reviewer who really adds one must edit this file visibly.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILT_IN_CATALOG } from "../../agent-app/model/agentAppCatalog";

const read = (p: string) => readFileSync(p, "utf8");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
const code = (p: string) => /\.(ts|tsx|rs)$/.test(p) && !/\.test\.|\.memory\./.test(p);

/** Strips Rust `#[cfg(test)] mod tests { ... }` (to the end of file) so test fixtures are not scanned. */
const withoutRustTests = (s: string) => s.split("#[cfg(test)]")[0];

const MACHINE_METHODS = [...read("src-tauri/src/remote.rs").matchAll(/^\s*\("([a-zA-Z.]+)",\s*"[a-zA-Z.]+"\),$/gm)].map((m) => m[1]);
const OWNER_ONLY_COMMANDS = [
  "pty_spawn_remote", "remote_forward_open", "remote_forward_close", "remote_forward_list",
  "remote_ssh_begin", "remote_ssh_reconnect", "remote_ssh_answer", "remote_ssh_cancel", "remote_ssh_poll",
  "remote_connect", "remote_disconnect", "remote_request", "remote_machines",
  "sandbox_status", "sandbox_set_exe_token", "sandbox_create", "sandbox_connect", "sandbox_push_project",
  "swarm_check_run", "swarm_check_approve",
];
const ROUTER_RUST = ["src-tauri/src/mobile_access.rs", "src-tauri/src/mobile_access/operator.rs", "src-tauri/src/mobile_router.rs"];
const MOBILE_WEB = [...walk("src/features/mobile"), ...walk("src/features/agent-app")].filter(code);
const GROUPS = /^(bootstrap|machine|ports|auth|vault|actions|terminal|machines)\./;

describe("invariant 7 and 8 on the Rust router", () => {
  it("found the machine method table", () => {
    expect(MACHINE_METHODS.length).toBeGreaterThanOrEqual(19);
    expect(MACHINE_METHODS).toContain("actions.decide");
    expect(MACHINE_METHODS).toContain("auth.begin");
  });
  for (const file of ROUTER_RUST) {
    it(`${file} names no machine, credential, terminal or forward route`, () => {
      const src = withoutRustTests(read(file));
      for (const m of MACHINE_METHODS) expect(src, `${m} in ${file}`).not.toContain(`"${m}"`);
      for (const c of OWNER_ONLY_COMMANDS) expect(src, `${c} in ${file}`).not.toMatch(new RegExp(`\\b${c}\\b`));
      // Whatever the allow-list holds, none of it is in a machine-level group.
      const literals = [...src.matchAll(/"([a-z][A-Za-z]+\.[A-Za-z.]+)"/g)].map((m) => m[1]);
      expect(literals.filter((l) => GROUPS.test(l)), file).toEqual([]);
    });
  }
  it("the phone method table in the operator link has no row for any machine method", () => {
    const table = read("src-tauri/src/mobile_access.rs");
    for (const m of MACHINE_METHODS) expect(table.includes(`p("${m}"`) || table.includes(`read("${m}")`), m).toBe(false);
  });
});

describe("invariant 7 and 8 on the web side of the phone", () => {
  it("no mobile or chief module imports the remote machine client or names an owner-only command", () => {
    expect(MOBILE_WEB.length).toBeGreaterThan(5);
    for (const file of MOBILE_WEB) {
      const src = read(file);
      expect(src, file).not.toMatch(/\/(connections\/(model\/(connections|machineQueries|sandboxes)|ui\/(MachinePanel|RemoteSession))|parallel\/model\/(remoteSwarm|useParallelBridge))\b/);
      for (const c of OWNER_ONLY_COMMANDS) expect(src, `${c} in ${file}`).not.toMatch(new RegExp(`["'\`]${c}["'\`]`));
      for (const m of MACHINE_METHODS) expect(src, `${m} in ${file}`).not.toContain(`"${m}"`);
    }
  });
  it("the chief's catalog offers no action in a machine, credential, terminal or forward group", () => {
    const names = BUILT_IN_CATALOG.map((a) => a.name);
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => GROUPS.test(n) || /machine|vault|credential|terminal|forward|tunnel/i.test(n))).toEqual([]);
  });
});

describe("invariant 7 on the host: agents and unknown origins never decide or sign in", () => {
  it("the host's decide path accepts only the desktop (see host/actions.test.ts) and never trusts a socket-claimed origin", () => {
    const shims = read("host/shims/shims.ts");
    expect(shims).toContain('origin: "unknown"');
    const actions = read("host/actions.ts");
    expect(actions).toContain('decidedBy !== "desktop"');
    expect(actions).toContain("phoneMayDecide: false");
  });
  it("the agent child environment never carries the host's environment or a vendor token", () => {
    const backend = read("host/child-backend.ts");
    expect(backend).toContain("wrapForAgent(this.agentIdentity");
    const agent = read("host/bootstrap/agent-user.ts");
    expect(agent).toContain('"-i"');
    for (const t of ["GH_TOKEN", "VERCEL_TOKEN", "CLOUDFLARE_API_TOKEN", "NPM_TOKEN", "DOCKER_PASSWORD"]) expect(agent).not.toContain(t);
  });
});

describe("remote sessions stay refused for phone input (S1 stays in place)", () => {
  it("Rust still refuses phone input to a remote session or project", () => {
    const rs = read("src-tauri/src/mobile_access.rs");
    expect(rs).toContain("This remote session can only be used from the desktop");
    expect((rs.match(/item\["remote"\] == json!\(true\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
  it("the phone catalog marks remote projects and sessions", () => {
    const ws = read("src/features/mobile/model/mobileWorkspace.ts");
    expect((ws.match(/remote: true/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});
