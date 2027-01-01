import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Host-level approvals for actions that do not belong to one agent session: a commit in the remote browser, and
 * sharing a dev server through a tunnel. Each is push-class: it waits for the owner's decision on the desktop, never
 * the phone (`phoneMayDecide` is always false and `decide` refuses any other origin), expires on its own, and is
 * audited without content.
 */
export type ApprovalKind = "browser.commit" | "tunnel.share";
export type ApprovalDecision = "allow" | "deny";

export type HostApproval = {
  id: string;
  kind: ApprovalKind;
  title: string;
  /** Names and labels only. Never values. */
  detail: Record<string, string | number | boolean | string[]>;
  phoneMayDecide: false;
  requestedAt: number;
  expiresAt: number;
};

export type AuditEvent = { at: number; event: string } & Record<string, string | number | boolean | string[] | undefined>;

export class AuditLog {
  constructor(private readonly path?: string, private readonly now: () => number = Date.now) {}
  readonly events: AuditEvent[] = [];
  record(event: string, fields: Record<string, string | number | boolean | string[] | undefined> = {}) {
    const entry: AuditEvent = { at: this.now(), event, ...fields };
    this.events.push(entry);
    if (this.events.length > 500) this.events.shift();
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // Auditing must not break the action it describes; the in-memory copy remains.
    }
  }
}

type Waiting = {
  approval: HostApproval;
  settle: (decision: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class HostApprovals {
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    readonly audit: AuditLog = new AuditLog(),
    private readonly now: () => number = Date.now,
    private readonly defaultTimeoutMs = 120_000,
  ) {}

  /** Resolves with the owner's decision; "deny" on expiry. */
  request(spec: Pick<HostApproval, "kind" | "title" | "detail">, timeoutMs = this.defaultTimeoutMs): { id: string; decision: Promise<ApprovalDecision> } {
    const id = randomUUID();
    const requestedAt = this.now();
    const approval: HostApproval = { id, ...spec, phoneMayDecide: false, requestedAt, expiresAt: requestedAt + timeoutMs };
    this.audit.record("approval.requested", { id, kind: spec.kind });
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const settle = (value: ApprovalDecision) => {
        const entry = this.waiting.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.waiting.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.audit.record("approval.expired", { id, kind: spec.kind });
        settle("deny");
      }, timeoutMs);
      timer.unref?.();
      this.waiting.set(id, { approval, settle, timer });
    });
    return { id, decision };
  }

  list(): HostApproval[] {
    return [...this.waiting.values()].map((entry) => entry.approval);
  }

  /** Only the desktop decides. A phone-origin or unknown caller is refused. */
  decide(id: string, decision: ApprovalDecision, origin: unknown = "desktop"): boolean {
    if (origin !== "desktop") throw new Error("This approval can only be decided on the desktop");
    const entry = this.waiting.get(id);
    if (!entry) return false;
    this.audit.record("approval.decided", { id, kind: entry.approval.kind, decision });
    entry.settle(decision);
    return true;
  }

  /** Deny everything still waiting (shutdown, link loss). */
  denyAll() {
    for (const entry of [...this.waiting.values()]) entry.settle("deny");
  }
}
