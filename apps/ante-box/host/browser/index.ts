import { HostApprovals, AuditLog } from "../approvals";
import { EntryController, type ViewerLike } from "./entry";
import type { PendingCommit, RelayLike } from "./relay-client";

/**
 * The remote browser as the host sees it (capability `browser`). It owns the owner-entry flow and turns the relay's
 * commit-gate requests into approvals the desktop decides. It never touches page content.
 */
export class BrowserManager {
  readonly entry: EntryController;
  private readonly queued = new Set<string>();
  private poller: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly relay: RelayLike,
    viewer: ViewerLike,
    private readonly approvals: HostApprovals,
    readonly audit: AuditLog = approvals.audit,
    now: () => number = Date.now,
  ) {
    this.entry = new EntryController(relay, viewer, audit, now);
  }

  /** Look for commits the relay is holding and raise one approval for each. */
  async pollOnce(): Promise<void> {
    const listing = await this.relay.commitListing();
    for (const commit of listing.pending) {
      if (this.queued.has(commit.id)) continue;
      this.queued.add(commit.id);
      void this.raise(commit);
    }
    await this.entry.sync();
  }

  private async raise(commit: PendingCommit) {
    const { decision } = this.approvals.request({
      kind: "browser.commit",
      title: `Approve a ${commit.category} on ${commit.origin}`,
      detail: {
        category: commit.category,
        method: commit.method,
        origin: commit.origin,
        path: commit.path,
        fields: commit.fieldNames,
        queryNames: commit.queryNames,
      },
    });
    const value = await decision;
    this.audit.record("browser.commit.decided", { origin: commit.origin, category: commit.category, decision: value });
    // A relay that no longer holds the request (it timed out first) answers false; that is fine.
    await this.relay.commitDecide(commit.id, value).catch(() => false);
    this.queued.delete(commit.id);
  }

  startPolling(intervalMs = 1_000) {
    if (this.poller) return;
    this.poller = setInterval(() => void this.pollOnce().catch(() => undefined), intervalMs);
    this.poller.unref?.();
  }

  stopPolling() {
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
  }

  async status() {
    const relay = await this.relay.status().catch(() => undefined);
    return { relayReachable: relay !== undefined, entry: this.entry.snapshot(), blind: relay?.blind ?? false };
  }
}
