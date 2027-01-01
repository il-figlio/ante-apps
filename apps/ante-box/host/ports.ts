// Listening-port discovery (REMOTE_MACHINES_SPEC.md 1.4, lane R3): the host user's own TCP
// listeners with pid, command and working directory, marked when they belong to a project.
export type ListeningPort = {
  port: number; address: string; pid: number | null; command: string; cwd?: string;
  /** Lies under a registered project root. */
  projectId?: string;
  /** Descends from a session or terminal process (auto-forward candidate). */
  fromSession: boolean;
  /** Bound to loopback only; a wildcard bind is still forwardable from the host's loopback. */
  loopbackOnly: boolean;
};

/** `ss -H -ltnp` rows. */
export function parseSs(text: string) {
  return text.split("\n").flatMap((line) => {
    const m = line.match(/^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+(?:\s+users:\(\("([^"]*)",pid=(\d+))?/);
    return m ? [{ address: m[1].replace(/^\[|\]$/g, ""), port: +m[2], command: m[3] ?? "", pid: m[4] ? +m[4] : null }] : [];
  });
}
/** `lsof -nP -iTCP -sTCP:LISTEN -F pcn` field output (macOS). */
export function parseLsof(text: string) {
  const out: { address: string; port: number; command: string; pid: number | null }[] = [];
  let pid: number | null = null, command = "";
  for (const l of text.split("\n")) {
    if (l[0] === "p") pid = +l.slice(1);
    else if (l[0] === "c") command = l.slice(1);
    else if (l[0] === "n") {
      const m = l.slice(1).match(/^(.*):(\d+)$/);
      if (m) out.push({ address: m[1].replace(/^\[|\]$/g, "").replace(/^\*$/, "0.0.0.0"), port: +m[2], command, pid });
    }
  }
  return out;
}

export type PortSys = {
  platform: "linux" | "darwin";
  run(argv: string[]): Promise<string>;
  cwdOf(pid: number): Promise<string | undefined>;
  /** Pids of session and terminal processes; ancestors are checked through `parentOf`. */
  sessionPids(): number[];
  parentOf(pid: number): Promise<number | undefined>;
  projects(): { id: string; cwd: string }[];
};

const isLoopback = (a: string) => a === "127.0.0.1" || a === "::1" || a.startsWith("127.");
const inside = (cwd: string, root: string) => cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`);

export async function listPorts(sys: PortSys): Promise<ListeningPort[]> {
  const raw = sys.platform === "linux"
    ? parseSs(await sys.run(["ss", "-H", "-ltnp"]).catch(() => ""))
    : parseLsof(await sys.run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]).catch(() => ""));
  const roots = new Set(sys.sessionPids());
  const seen = new Set<string>();
  const out: ListeningPort[] = [];
  for (const r of raw) {
    // The host's own control port is never offered for forwarding.
    const key = `${r.port}`;
    if (seen.has(key) || r.pid === null) continue; // a pid we cannot see is not this user's
    seen.add(key);
    const cwd = await sys.cwdOf(r.pid).catch(() => undefined);
    let from = false;
    for (let p: number | undefined = r.pid, hops = 0; p && hops < 32 && !from; hops++, p = await sys.parentOf(p).catch(() => undefined)) from = roots.has(p);
    out.push({
      port: r.port, address: r.address, pid: r.pid, command: r.command, cwd,
      projectId: cwd ? sys.projects().find((p) => inside(cwd, p.cwd))?.id : undefined,
      fromSession: from, loopbackOnly: isLoopback(r.address),
    });
  }
  return out.sort((a, b) => a.port - b.port);
}
