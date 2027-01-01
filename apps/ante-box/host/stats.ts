// Machine resource view (REMOTE_MACHINES_SPEC.md 1.6, lane R5). Pure parsers over /proc and df
// output plus a collector with injected readers, so tests use captured fixtures.
export type MachineStats = {
  load: [number, number, number];
  cpuCount: number;
  /** 0-100 between two samples; null on the first sample. */
  cpuPercent: number | null;
  memory: { totalKb: number; availableKb: number; swapTotalKb: number; swapFreeKb: number };
  disks: { mount: string; totalKb: number; usedKb: number; availKb: number; percent: number }[];
  uptimeSeconds: number;
  kernel?: string;
  sessions: { pid: number; cpuPercent: number; rssKb: number; processes: number }[];
  gpu?: string;
  lowDisk: boolean;
  lowMemory: boolean;
  /** ms since the host last served agent or terminal work; null if never. */
  idleMs: number | null;
  sampledAt: number;
};

export const parseLoadavg = (t: string): [number, number, number] => {
  const [a, b, c] = t.trim().split(/\s+/).map(Number);
  return [a || 0, b || 0, c || 0];
};
export function parseMeminfo(t: string) {
  const kb = (k: string) => Number(t.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
  const total = kb("MemTotal");
  return { totalKb: total, availableKb: t.includes("MemAvailable") ? kb("MemAvailable") : kb("MemFree") + kb("Cached"), swapTotalKb: kb("SwapTotal"), swapFreeKb: kb("SwapFree") };
}
/**
 * macOS has no /proc: `sysctl -n hw.memsize` and `vm_stat`. Available is the
 * free, inactive, speculative and purgeable pages, as Activity Monitor counts
 * memory the system can reclaim without swapping.
 */
export function parseVmStat(vmStat: string, memsize: string) {
  const pageSize = Number(vmStat.match(/page size of (\d+) bytes/)?.[1] ?? 0);
  const pages = (k: string) => Number(vmStat.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
  const totalKb = Math.floor(Number(memsize.trim()) / 1024) || 0;
  if (!pageSize || !totalKb) return { totalKb: 0, availableKb: 0, swapTotalKb: 0, swapFreeKb: 0 };
  const free = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
  return { totalKb, availableKb: Math.min(totalKb, Math.floor((free * pageSize) / 1024)), swapTotalKb: 0, swapFreeKb: 0 };
}
/** `cpu  user nice system idle iowait irq softirq steal ...` -> [busy, total] jiffies. */
export function parseCpuStat(t: string): { busy: number; total: number; cpus: number } {
  const first = t.split("\n").find((l) => /^cpu\s/.test(l));
  if (!first) return { busy: 0, total: 0, cpus: 1 };
  const n = first.trim().split(/\s+/).slice(1).map(Number);
  const idle = (n[3] ?? 0) + (n[4] ?? 0);
  const total = n.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
  return { busy: total - idle, total, cpus: Math.max(1, t.split("\n").filter((l) => /^cpu\d+\s/.test(l)).length) };
}
/** `df -Pk` output. */
export function parseDf(t: string) {
  return t.split("\n").slice(1).flatMap((l) => {
    const m = l.trim().match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\/.*)$/);
    return m ? [{ mount: m[6], totalKb: +m[2], usedKb: +m[3], availKb: +m[4], percent: +m[5] }] : [];
  });
}
/** `ps -A -o pid=,ppid=,pcpu=,rss=` rows. */
export function parsePs(t: string) {
  return t.split("\n").flatMap((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)/);
    return m ? [{ pid: +m[1], ppid: +m[2], cpu: +m[3], rssKb: +m[4] }] : [];
  });
}
/** CPU and RSS of each root pid's whole process tree. */
export function treeUsage(rows: ReturnType<typeof parsePs>, roots: number[]) {
  const kids = new Map<number, typeof rows>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  return roots.map((pid) => {
    let cpu = 0, rss = 0, n = 0;
    const seen = new Set<number>();
    const stack = rows.filter((r) => r.pid === pid);
    while (stack.length) {
      const r = stack.pop()!;
      if (seen.has(r.pid)) continue;
      seen.add(r.pid); cpu += r.cpu; rss += r.rssKb; n++;
      stack.push(...(kids.get(r.pid) ?? []));
    }
    return { pid, cpuPercent: Math.round(cpu * 10) / 10, rssKb: rss, processes: n };
  });
}

export type StatsSource = {
  read(path: string): Promise<string>;
  run(argv: string[]): Promise<string>;
  now(): number;
};

export class MachineStatsCollector {
  private prev: { busy: number; total: number } | null = null;
  private cache: { at: number; value: MachineStats } | null = null;
  lastActivityAt: number | null = null;
  constructor(private src: StatsSource, private sessionPids: () => number[] = () => []) {}
  touch() { this.lastActivityAt = this.src.now(); }
  async collect(): Promise<MachineStats> {
    const now = this.src.now();
    // One collection per second however many views ask.
    if (this.cache && now - this.cache.at < 1000) return this.cache.value;
    const [load, mem, stat, up, df, ps, kernel, gpu] = await Promise.all([
      this.src.read("/proc/loadavg").catch(() => ""), this.src.read("/proc/meminfo").catch(() => ""),
      this.src.read("/proc/stat").catch(() => ""), this.src.read("/proc/uptime").catch(() => "0"),
      this.src.run(["df", "-Pk", "/", process.env.HOME ?? "/"]).catch(() => ""),
      this.src.run(["ps", "-A", "-o", "pid=,ppid=,pcpu=,rss="]).catch(() => ""),
      this.src.read("/proc/sys/kernel/osrelease").catch(() => ""),
      this.src.run(["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader"]).catch(() => ""),
    ]);
    const cpu = parseCpuStat(stat);
    let cpuPercent: number | null = null;
    if (this.prev && cpu.total > this.prev.total) cpuPercent = Math.round(((cpu.busy - this.prev.busy) / (cpu.total - this.prev.total)) * 1000) / 10;
    this.prev = { busy: cpu.busy, total: cpu.total };
    const memory = mem
      ? parseMeminfo(mem)
      : parseVmStat(
          await this.src.run(["vm_stat"]).catch(() => ""),
          await this.src.run(["sysctl", "-n", "hw.memsize"]).catch(() => ""),
        );
    const disks = [...new Map(parseDf(df).map((d) => [d.mount, d])).values()];
    const value: MachineStats = {
      load: parseLoadavg(load), cpuCount: cpu.cpus, cpuPercent, memory, disks,
      uptimeSeconds: Math.floor(Number(up.split(" ")[0]) || 0), kernel: kernel.trim() || undefined,
      sessions: treeUsage(parsePs(ps), this.sessionPids()), gpu: gpu.trim() || undefined,
      // Under 10% free, or under 10% of memory available: a banner, never a block.
      lowDisk: disks.some((d) => 100 - d.percent < 10),
      lowMemory: memory.totalKb > 0 && memory.availableKb / memory.totalKb < 0.1,
      idleMs: this.lastActivityAt === null ? null : now - this.lastActivityAt, sampledAt: now,
    };
    this.cache = { at: now, value };
    return value;
  }
}
