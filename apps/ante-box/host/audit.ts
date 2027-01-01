// Host audit log (REMOTE_MACHINES_SPEC.md 4.3): JSON lines, 0600, rotated by size.
// Method names and outcomes only; never prompt bodies, tokens, codes or secret values.
import { appendFileSync, chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export type AuditEvent = { event: string; [k: string]: unknown };
const MAX = 1024 * 1024;

export class AuditLog {
  constructor(private directory: string, private now: () => number = Date.now) {}
  get file() { return join(this.directory, "audit.log"); }
  write(event: AuditEvent): void {
    try {
      if (existsSync(this.file) && statSync(this.file).size > MAX) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, `${JSON.stringify({ at: this.now(), ...event })}\n`, { mode: 0o600 });
      chmodSync(this.file, 0o600);
    } catch {
      /* auditing must never break the action it describes */
    }
  }
}
