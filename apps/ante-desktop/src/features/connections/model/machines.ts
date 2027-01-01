// Pure model for the multi-machine UX (REMOTE_MACHINES_SPEC.md 1.6, 1.7, 5.1): status, colours,
// rail filtering, cost, bootstrap progress, preview link rewriting and auto-forward policy.
import type {
  HostPort, ForwardView, MachineStatsView, RecipeResult, RecipeRow, RemoteMachine,
} from "./protocol";

export type MachineStatus = "online" | "reconnecting" | "needs-sign-in" | "host-outdated" | "unreachable" | "checking";

/** The five states from spec 1.1, plus "checking" before the first answer. */
export function machineStatus(input: {
  online: boolean | undefined; reconnecting?: boolean; needsPrompt?: boolean; outdated?: boolean;
}): MachineStatus {
  if (input.needsPrompt) return "needs-sign-in";
  if (input.online === undefined) return "checking";
  if (input.online) return input.outdated ? "host-outdated" : "online";
  return input.reconnecting ? "reconnecting" : "unreachable";
}
export const STATUS_LABEL: Record<MachineStatus, string> = {
  online: "Online", reconnecting: "Reconnecting", "needs-sign-in": "Needs sign-in on your Mac",
  "host-outdated": "Host outdated", unreachable: "Unreachable", checking: "Checking",
};

const PALETTE = ["#4f8cff", "#e5783a", "#3fb27f", "#b36be0", "#d6a21d", "#e2587a", "#2bb3c0", "#7d8896"];
/** A stable colour per machine, so every chip, terminal and approval shows where it runs. */
export function machineColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export const THIS_MAC = "this-mac";
/** Rail filter: "all" (default), this Mac, or one machine. */
export type MachineFilter = "all" | typeof THIS_MAC | string;
export function filterByMachine<T extends { machineId?: string }>(items: T[], filter: MachineFilter): T[] {
  if (filter === "all") return items;
  if (filter === THIS_MAC) return items.filter((i) => !i.machineId);
  return items.filter((i) => i.machineId === filter);
}
export const machineName = (machines: RemoteMachine[], id?: string) =>
  id ? (machines.find((m) => m.id === id)?.name ?? "Unknown machine") : "This Mac";

/* ---- cost and idleness (spec 1.6, decision D9: an owner-entered rate, no cloud API) ---- */
export function estimateCost(hourlyRate: number, uptimeSeconds: number): number {
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0 || !Number.isFinite(uptimeSeconds) || uptimeSeconds < 0) return 0;
  return Math.round(hourlyRate * (uptimeSeconds / 3600) * 100) / 100;
}
export const IDLE_AFTER_MS = 30 * 60_000;
export function idleBadge(idleMs: number | null, afterMs = IDLE_AFTER_MS): string | null {
  if (idleMs === null || idleMs < afterMs) return null;
  const h = Math.floor(idleMs / 3_600_000);
  return h >= 1 ? `Idle for ${h} h` : `Idle for ${Math.floor(idleMs / 60_000)} min`;
}
export const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} GB` : `${Math.round(n / 1024)} MB`);
export function statsLines(s: MachineStatsView) {
  const used = s.memory.totalKb - s.memory.availableKb;
  const home = s.disks.find((d) => d.mount === "/") ?? s.disks[0];
  return {
    cpu: s.cpuPercent === null ? "—" : `${s.cpuPercent}% of ${s.cpuCount} cores`,
    memory: `${kb(used)} of ${kb(s.memory.totalKb)}`,
    disk: home ? `${kb(home.availKb)} free (${home.percent}% used)` : "—",
    banner: s.lowDisk ? "Disk space is low on this machine" : s.lowMemory ? "Memory is running low on this machine" : null,
  };
}

/* ---- bootstrap progress (spec 5.1) ---- */
export function setupSummary(rows: RecipeRow[], results: RecipeResult[], running: boolean): string | null {
  if (!running) return null;
  const done = results.filter((r) => ["done", "already-installed", "failed", "skipped", "needs-sudo", "blocked-unpinned", "requires-ante-linux", "needs-confirmation"].includes(r.state)).length;
  return `Setting up ${Math.min(done + 1, rows.length)} of ${rows.length}`;
}
export function recipeLabel(row: RecipeRow, result?: RecipeResult): { text: string; tone: "ok" | "work" | "warn" | "bad" | "idle" } {
  const state = result?.state ?? row.state;
  switch (state) {
    case "already-installed": return { text: "Already installed", tone: "ok" };
    case "done": return { text: "Done", tone: "ok" };
    case "installing": case "checking": return { text: state === "checking" ? "Checking" : "Installing", tone: "work" };
    case "failed": return { text: result?.message ? `Failed: ${result.message}` : "Failed", tone: "bad" };
    case "needs-sudo": return { text: "Needs administrator: run the commands shown", tone: "warn" };
    case "needs-confirmation": return { text: "Needs your confirmation", tone: "warn" };
    case "blocked-unpinned": return { text: "Not available in this build (no pinned download)", tone: "warn" };
    case "requires-ante-linux": return { text: "Requires ante for Linux", tone: "warn" };
    case "unsupported-platform": return { text: "Not supported on this machine", tone: "idle" };
    case "skipped": return { text: result?.message ?? "Skipped", tone: "idle" };
    case "missing": return { text: "Not installed", tone: "idle" };
    default: return { text: "Waiting", tone: "idle" };
  }
}
/** Rows grouped as the dialog shows them: sudo items together under "Needs administrator". */
export const groupRecipes = (rows: RecipeRow[]) => ({
  user: rows.filter((r) => !r.needsSudo && !r.requiresAnteLinux),
  admin: rows.filter((r) => r.needsSudo),
  unavailable: rows.filter((r) => r.requiresAnteLinux),
});

/* ---- ports and previews (spec 1.4) ---- */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
/**
 * A loopback link from a remote session goes through the machine's port mapping, never against the
 * Mac's own localhost. Without a mapping it is not loaded: the pane offers "Forward port N".
 */
export function rewriteRemoteLoopbackLink(
  href: string,
  machineId: string,
  forwards: ForwardView[],
): { kind: "open"; url: string } | { kind: "needs-forward"; remotePort: number } | { kind: "not-loopback" } {
  let url: URL;
  try { url = new URL(href); } catch { return { kind: "not-loopback" }; }
  if (!/^https?:$/.test(url.protocol) || !LOOPBACK.has(url.hostname)) return { kind: "not-loopback" };
  const remotePort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const hit = forwards.find((f) => f.machineId === machineId && f.remotePort === remotePort);
  if (!hit) return { kind: "needs-forward", remotePort };
  // The forward's own host (<machine>.localhost), so its cookies are not the Mac's localhost cookies.
  let host = "localhost";
  try { host = new URL(hit.url).hostname; } catch { /* keep localhost */ }
  url.hostname = host;
  url.port = String(hit.localPort);
  return { kind: "open", url: url.toString() };
}
/** Auto-forward only ports a session's process tree opened, in the open project, not yet forwarded. */
export function autoForwardCandidates(ports: HostPort[], projectId: string | undefined, forwarded: ForwardView[], machineId: string): HostPort[] {
  const have = new Set(forwarded.filter((f) => f.machineId === machineId).map((f) => f.remotePort));
  return ports.filter((p) => p.fromSession && p.projectId !== undefined && p.projectId === projectId && p.port >= 1024 && !have.has(p.port));
}
/** The address bar shows which localhost this is. */
export const previewChip = (machineName: string, localPort: number) => `${machineName} · localhost:${localPort}`;

/* ---- phone read-only machine list (spec 5.2) ---- */
export type PhoneMachine = { id: string; name: string; status: MachineStatus; colour: string; cpuPercent: number | null; memoryPercent: number | null; idle: string | null; sessions: number };
/** Names, status and a stats line only: no endpoint, SSH target, token or credential field. */
export function phoneMachineRow(m: RemoteMachine, status: MachineStatus, stats: MachineStatsView | undefined, sessions: number): PhoneMachine {
  return {
    id: m.id, name: m.name, status, colour: machineColor(m.id), sessions,
    cpuPercent: stats?.cpuPercent ?? null,
    memoryPercent: stats && stats.memory.totalKb ? Math.round(((stats.memory.totalKb - stats.memory.availableKb) / stats.memory.totalKb) * 100) : null,
    idle: idleBadge(stats?.idleMs ?? null),
  };
}
