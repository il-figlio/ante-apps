import type { AuditLog } from "../approvals";
import type { RelayLike } from "./relay-client";

/**
 * The owner-entry state machine on the host.
 *
 *   idle  --begin-->  entry  --done-->  idle
 *                      |  \--hold (viewer closed, link lost, idle)--> held --done/discard--> idle
 *
 * Order matters and is asserted by the tests: the relay is made blind and that is CONFIRMED before an input-capable
 * viewer starts, and the viewer is stopped before the agent gets the page back. Any step that cannot be confirmed
 * leaves the agent shut out (fail closed). Only the desktop may call these; the phone never reaches them.
 */
export type ViewerMode = { viewOnly: boolean };
export type ViewerInfo = { port: number; password: string; viewOnly: boolean };

export interface ViewerLike {
  start(mode: ViewerMode): Promise<ViewerInfo>;
  /** Resolves only once the viewer processes have exited. */
  stop(): Promise<void>;
  readonly running: boolean;
}

export type EntryState = "idle" | "entry" | "held";

export type EntrySnapshot = { state: EntryState; origin?: string; startedAt?: number; viewerRunning: boolean };

export class EntryController {
  private state: EntryState = "idle";
  private origin: string | undefined;
  private startedAt: number | undefined;

  constructor(
    private readonly relay: RelayLike,
    private readonly viewer: ViewerLike,
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
  ) {}

  snapshot(): EntrySnapshot {
    return {
      state: this.state,
      ...(this.origin === undefined ? {} : { origin: this.origin }),
      ...(this.startedAt === undefined ? {} : { startedAt: this.startedAt }),
      viewerRunning: this.viewer.running,
    };
  }

  /** "Open remote browser": watch only. No input reaches the browser and the agent is not interrupted. */
  async openViewOnly(): Promise<ViewerInfo> {
    if (this.state !== "idle") throw new Error("An owner entry is in progress; finish it first");
    if (this.viewer.running) throw new Error("The viewer is already open");
    const info = await this.viewer.start({ viewOnly: true });
    this.audit.record("browser.viewer.opened", { viewOnly: true });
    return info;
  }

  async closeViewOnly(): Promise<void> {
    if (this.state !== "idle") throw new Error("An owner entry is in progress");
    await this.viewer.stop();
    this.audit.record("browser.viewer.closed");
  }

  /** "Enter credentials yourself". Blind first, confirmed, then show. */
  async begin(): Promise<{ viewer: ViewerInfo; origin?: string }> {
    if (this.state !== "idle") throw new Error("An owner entry is already in progress");
    if (this.viewer.running) await this.viewer.stop(); // a view-only viewer ends; the entry viewer replaces it
    const started = await this.relay.begin();
    this.state = "held"; // from here the agent is shut out until the owner decides, whatever fails next
    const confirmed = await this.relay.status();
    if (!started.blind || !confirmed.blind) {
      throw new Error("Could not confirm the agent is blind; the viewer was not started. Choose Hand back or Discard.");
    }
    this.origin = confirmed.origin ?? started.origin;
    this.startedAt = this.now();
    const info = await this.viewer.start({ viewOnly: false });
    this.state = "entry";
    this.audit.record("browser.entry.started", { origin: this.origin });
    return { viewer: info, ...(this.origin === undefined ? {} : { origin: this.origin }) };
  }

  async heartbeat(): Promise<void> {
    if (this.state === "entry") await this.relay.heartbeat();
  }

  /** The viewer closed without Done, the link dropped, or the relay timed out: stay blind. */
  async hold(): Promise<void> {
    if (this.state === "idle") return;
    await this.viewer.stop();
    await this.relay.hold().catch(() => undefined);
    this.state = "held";
    this.audit.record("browser.entry.held", { origin: this.origin });
  }

  /** "Done, hand back": stop the viewer, then let the relay scrub the page and hand it back. */
  async done(): Promise<{ origin?: string; durationMs: number; cleared: number; unreachableFrames: number }> {
    if (this.state === "idle") throw new Error("No owner entry is in progress");
    await this.viewer.stop();
    const result = await this.relay.done();
    const finished = result.finished ?? { origin: this.origin, durationMs: this.startedAt === undefined ? 0 : this.now() - this.startedAt, cleared: 0, unreachableFrames: 0 };
    this.audit.record("browser.entry.ended", { origin: finished.origin, durationMs: finished.durationMs });
    this.audit.record("browser.origin.protected", { origin: finished.origin });
    this.reset();
    return finished;
  }

  /** "Discard and close tab". */
  async discard(): Promise<void> {
    if (this.state === "idle") throw new Error("No owner entry is in progress");
    await this.viewer.stop();
    await this.relay.discard();
    this.audit.record("browser.entry.discarded", { origin: this.origin });
    this.reset();
  }

  /** Reconcile with the relay (poll): idle timeout holds the entry; a restarted relay ends it. */
  async sync(): Promise<void> {
    if (this.state === "idle") return;
    const status = await this.relay.status().catch(() => undefined);
    if (!status) return;
    if (status.phase === "held" && this.state === "entry") {
      await this.viewer.stop();
      this.state = "held";
      this.audit.record("browser.entry.held", { origin: this.origin, reason: "idle" });
    } else if (status.phase === "agent") {
      await this.viewer.stop();
      this.reset();
    }
  }

  private reset() {
    this.state = "idle";
    this.origin = undefined;
    this.startedAt = undefined;
  }
}
