// Privileged actions (REMOTE_MACHINES_SPEC.md 2.6, lane A2). An agent (a separate OS user) asks
// the host to run a push-class or delete-class command. The host creates an approval holding the
// exact argv, cwd, project, session and origin; the desktop shows it; on approval THE HOST runs the
// stored argv, once, with owner credentials. Phone-origin turns never get a phone-decidable approval.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyArgv, redactArgv, type ActionClass } from "./actions-classifier";
import type { AuditLog } from "./audit";
import { beforeReplacing } from "./kept";

export type ActionOrigin = "desktop" | "phone" | "habit" | "unknown";
export type ActionStatus = "pending" | "approved" | "denied" | "running" | "done" | "failed" | "interrupted" | "expired" | "refused";
export type ActionRecord = {
  id: string;
  argv: string[];
  cwd: string;
  projectId?: string;
  sessionId?: string;
  origin: ActionOrigin;
  class: Exclude<ActionClass, "safe">;
  tool: string;
  summary: string;
  /** The exact argv the host will run (pinned binary and injected flags) and its working folder. */
  exactArgv?: string[];
  notice?: string;
  branch?: string;
  requestedAt: number;
  status: ActionStatus;
  /** Always false: push, deploy and delete are decided on the desktop. */
  phoneMayDecide: false;
  decidedBy?: "desktop";
  exitCode?: number;
  message?: string;
};
export type ActionOutcome =
  | { decision: "allow-direct" }
  | { decision: "denied" | "expired" | "refused"; message: string }
  | { decision: "ran"; code: number; stdout: string; stderr: string };

export type PlanResult =
  | { ok: true; file: string; args: string[]; env: Record<string, string>; display: string[]; cwd: string; notice?: string }
  | { ok: false; reason: string };

export type ActionDeps = {
  directory: string;
  audit: AuditLog;
  /** Runs argv as the owner with owner-gated credentials. Injected for tests. */
  run: (argv: string[], cwd: string, plan?: Extract<PlanResult, { ok: true }>) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** The registered project containing `cwd`, if any. */
  projectOf: (cwd: string) => { id: string; cwd?: string } | null;
  /** H1: resolves argv to the exact command the host will run (pinned binary, hardened flags). A refusal ends the request. */
  plan?: (argv: string[], cwd: string, projectCwd: string) => Promise<PlanResult>;
  branchOf?: (cwd: string) => Promise<string | undefined>;
  now?: () => number;
  /** How long a request waits for a decision. */
  waitMs?: number;
};

type Waiter = (o: ActionOutcome) => void;

export class ActionBroker {
  private records = new Map<string, ActionRecord>();
  private waiters = new Map<string, Waiter>();
  private file: string;
  constructor(private deps: ActionDeps) {
    this.file = join(deps.directory, "actions.json");
    if (existsSync(this.file)) {
      try {
        for (const r of JSON.parse(readFileSync(this.file, "utf8")) as ActionRecord[]) {
          // After a restart nothing is waiting for an answer: never run an old approval, never repeat a half-run one.
          if (r.status === "running") r.status = "interrupted";
          else if (r.status === "pending" || r.status === "approved") r.status = "expired";
          this.records.set(r.id, r);
        }
        this.save();
      } catch { /* start empty */ }
    }
  }
  private now() { return (this.deps.now ?? Date.now)(); }
  private save() {
    beforeReplacing(this.file, Array.isArray);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.records.values()].slice(-200)), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
  list(status?: ActionStatus): ActionRecord[] {
    return [...this.records.values()].filter((r) => !status || r.status === status).map((r) => ({ ...r, argv: redactArgv(r.argv), exactArgv: r.exactArgv ? redactArgv(r.exactArgv) : undefined }));
  }

  /** Entry point for the shim. Resolves when the action ran, was denied, or timed out. */
  async request(input: { argv: string[]; cwd: string; sessionId?: string; origin?: ActionOrigin }): Promise<ActionOutcome> {
    if (!Array.isArray(input.argv) || !input.argv.length || input.argv.some((a) => typeof a !== "string") || input.argv.length > 200)
      return { decision: "refused", message: "Invalid command" };
    const c = classifyArgv(input.argv);
    if (c.class === "safe") return { decision: "allow-direct" };
    const project = this.deps.projectOf(input.cwd);
    if (!project) {
      this.deps.audit.write({ event: "action.refused", tool: c.tool, reason: "outside-project" });
      return { decision: "refused", message: "Privileged actions only run inside a registered project" };
    }
    let planned: PlanResult | undefined;
    if (this.deps.plan) {
      planned = await this.deps.plan(input.argv, input.cwd, project.cwd ?? input.cwd);
      if (!planned.ok) {
        this.deps.audit.write({ event: "action.refused", tool: c.tool, reason: "plan" });
        return { decision: "refused", message: planned.reason };
      }
    }
    const record: ActionRecord = {
      exactArgv: planned?.ok ? planned.display : undefined, notice: planned?.ok ? planned.notice : undefined,
      id: randomUUID(), argv: input.argv, cwd: input.cwd, projectId: project.id, sessionId: input.sessionId,
      origin: input.origin ?? "unknown", class: c.class, tool: c.tool, summary: c.summary,
      branch: await this.deps.branchOf?.(input.cwd), requestedAt: this.now(), status: "pending", phoneMayDecide: false,
    };
    this.records.set(record.id, record);
    this.save();
    this.deps.audit.write({ event: "action.requested", id: record.id, tool: c.tool, class: c.class, origin: record.origin, project: project.id });
    return new Promise<ActionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (record.status === "pending") {
          record.status = "expired"; this.save();
          this.deps.audit.write({ event: "action.expired", id: record.id });
          this.waiters.delete(record.id);
          resolve({ decision: "expired", message: "No approval before the request expired" });
        }
      }, this.deps.waitMs ?? 10 * 60_000);
      this.waiters.set(record.id, (o) => { clearTimeout(timer); resolve(o); });
    });
  }

  /** Only the desktop decides. A phone, habit or unknown decider is refused. */
  async decide(id: string, decision: "approve" | "deny", decidedBy: string): Promise<ActionRecord> {
    const record = this.records.get(id);
    if (!record) throw new Error("Unknown action");
    if (decidedBy !== "desktop") {
      this.deps.audit.write({ event: "action.decide-refused", id, decidedBy });
      throw new Error("This action can only be approved on the desktop");
    }
    if (record.status !== "pending") throw new Error("This action was already decided");
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    record.decidedBy = "desktop";
    if (decision === "deny") {
      record.status = "denied"; this.save();
      this.deps.audit.write({ event: "action.denied", id });
      waiter?.({ decision: "denied", message: "The owner denied this action" });
      return record;
    }
    // Hard limits are re-checked at run time, as the operator link does.
    const reclass = classifyArgv(record.argv);
    const project = this.deps.projectOf(record.cwd);
    const branch = await this.deps.branchOf?.(record.cwd);
    let plan: PlanResult | undefined;
    if (this.deps.plan && project) plan = await this.deps.plan(record.argv, record.cwd, project.cwd ?? record.cwd);
    const planBad = plan ? !plan.ok || (record.exactArgv !== undefined && plan.display.join("\0") !== record.exactArgv.join("\0")) : false;
    const unsafe = planBad || reclass.class === "safe" || !project || project.id !== record.projectId || (record.branch !== undefined && branch !== record.branch);
    if (unsafe) {
      record.status = "refused"; record.message = "The project or branch changed since the request";
      this.save();
      this.deps.audit.write({ event: "action.refused", id, reason: "changed" });
      waiter?.({ decision: "refused", message: record.message });
      return record;
    }
    record.status = "running"; this.save();
    this.deps.audit.write({ event: "action.running", id, tool: record.tool });
    try {
      const out = await this.deps.run(record.argv, record.cwd, plan?.ok ? plan : undefined);
      record.status = out.code === 0 ? "done" : "failed"; record.exitCode = out.code;
      waiter?.({ decision: "ran", ...out });
    } catch (e) {
      record.status = "failed"; record.message = e instanceof Error ? e.message : "failed";
      waiter?.({ decision: "ran", code: 1, stdout: "", stderr: record.message });
    }
    this.save();
    this.deps.audit.write({ event: "action.finished", id, status: record.status });
    return record;
  }
}
