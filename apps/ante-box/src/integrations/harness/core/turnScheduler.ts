/**
 * App-wide limit on running agent turns (the turn scheduler's policy). Pure:
 * no IO, no timers, no React, so it can be tested on its own and carried to
 * another TypeScript host unchanged.
 *
 * Model: every turn that would start asks for a slot with a ticket. A ticket
 * runs at once when its machine and the overall limit both have room and no
 * earlier ticket on its machine is waiting; otherwise it waits in a FIFO line
 * per machine. A machine's limit is its processor count unless overridden; 0
 * holds every new turn. Raising a limit admits waiters at once; lowering one
 * never stops a running turn, it only keeps new ones waiting.
 *
 * In the desktop app the authority is the Rust ledger (`turn_slots.rs`),
 * because several windows submit turns and they must share one count; it
 * implements this same policy and both are checked against
 * `turnSlotScenarios.json`. This module is the in-process authority when no
 * Rust backend exists (tests, a browser build) and holds the client helpers
 * (labels, exemption rules).
 */

/** The machine key for every turn that runs on this computer. */
export const LOCAL_MACHINE = "local";
/** Largest explicit limit offered in Settings. */
export const TURN_SLOT_SETTING_MAX = 64;
/** Largest limit the ledger accepts at all. */
export const TURN_SLOT_LIMIT_MAX = 1024;

export type TurnSlotLimits = {
  /** Cap across every machine; null leaves only the per-machine limits. */
  overall: number | null;
  /** Explicit per-machine limits; an unlisted machine runs one turn per processor. */
  machines: Record<string, number>;
};

export const DEFAULT_TURN_SLOT_LIMITS: TurnSlotLimits = {
  overall: null,
  machines: {},
};

/** Why a waiting turn has not started. */
export type TurnSlotWait = {
  machine: string;
  /** Waiting turns ahead of this one behind the same limit. */
  ahead: number;
  /** The limit holding it back; 0 means new turns are held. */
  limit: number;
  /** Whose limit: this machine's, or the one across all machines. */
  scope: "machine" | "overall";
  /** Turns already running against that limit. */
  running: number;
};

export type TurnSlotStatus = "running" | TurnSlotWait;

/** The whole ledger, as the Rust authority publishes it to every window. */
export type TurnSlotSnapshot = {
  /** Increases with every change; an older snapshot is stale. */
  version: number;
  limits: TurnSlotLimits;
  /** Known processor counts by machine (the "auto" limit). */
  capacity: Record<string, number>;
  running: { ticket: string; machine: string }[];
  waiting: ({ ticket: string } & TurnSlotWait)[];
};

type Ticket = {
  id: string;
  machine: string;
  owner: string;
  seq: number;
  running: boolean;
};

function clampLimit(value: number): number {
  return Math.min(TURN_SLOT_LIMIT_MAX, Math.max(0, Math.trunc(value)));
}

/** Drop anything that is not a whole, finite limit. */
export function sanitizeTurnSlotLimits(raw: unknown): TurnSlotLimits {
  const value = (raw ?? {}) as { overall?: unknown; machines?: unknown };
  const overall =
    typeof value.overall === "number" && Number.isFinite(value.overall)
      ? clampLimit(value.overall)
      : null;
  const machines: Record<string, number> = {};
  if (value.machines && typeof value.machines === "object") {
    for (const [key, limit] of Object.entries(value.machines)) {
      if (key && typeof limit === "number" && Number.isFinite(limit))
        machines[key] = clampLimit(limit);
    }
  }
  return { overall, machines };
}

/** The automatic limit: one running turn per processor, at least one. */
export function automaticTurnSlotLimit(processors: number | undefined): number {
  return processors && Number.isFinite(processors) && processors >= 1
    ? clampLimit(processors)
    : 1;
}

export class TurnSlotLedger {
  private tickets = new Map<string, Ticket>();
  private seq = 0;
  private version = 0;
  private limits: TurnSlotLimits = DEFAULT_TURN_SLOT_LIMITS;
  private capacity = new Map<string, number>();

  constructor(
    capacity: Record<string, number> = {},
    limits: TurnSlotLimits = DEFAULT_TURN_SLOT_LIMITS,
  ) {
    for (const [machine, processors] of Object.entries(capacity))
      this.capacity.set(machine, automaticTurnSlotLimit(processors));
    this.limits = sanitizeTurnSlotLimits(limits);
  }

  /** The limit that applies to a machine now. */
  limitFor(machine: string): number {
    const explicit = this.limits.machines[machine];
    return explicit ?? this.capacity.get(machine) ?? 1;
  }

  /** Record a machine's processor count; returns the tickets that started. */
  setCapacity(machine: string, processors: number): string[] {
    this.capacity.set(machine, automaticTurnSlotLimit(processors));
    return this.changed(this.admit());
  }

  /** Replace the limits; returns the tickets that started. Running ones stay. */
  setLimits(limits: TurnSlotLimits): string[] {
    this.limits = sanitizeTurnSlotLimits(limits);
    return this.changed(this.admit());
  }

  /**
   * Ask for a slot. Asking again with the same ticket is harmless and reports
   * where it stands.
   */
  acquire(id: string, machine: string, owner: string): TurnSlotStatus {
    if (!this.tickets.has(id)) {
      this.seq += 1;
      this.tickets.set(id, {
        id,
        machine,
        owner,
        seq: this.seq,
        running: false,
      });
      this.admit();
      this.version += 1;
    }
    return this.status(id)!;
  }

  /** A turn ended, failed or was cancelled while waiting; returns tickets that started. */
  release(id: string): string[] {
    if (!this.tickets.delete(id)) return [];
    return this.changed(this.admit());
  }

  /** A window (or other owner) went away: every ticket it held is released. */
  releaseOwner(owner: string): string[] {
    let removed = false;
    for (const ticket of [...this.tickets.values()])
      if (ticket.owner === owner) removed = this.tickets.delete(ticket.id) || removed;
    return removed ? this.changed(this.admit()) : [];
  }

  /**
   * A machine is gone (disconnected, removed). Its waiting turns will never
   * start (`dropped`), its running ones no longer count (`released`), and
   * the freed overall room may start turns elsewhere (`granted`).
   */
  forgetMachine(machine: string): {
    dropped: string[];
    released: string[];
    granted: string[];
  } {
    const dropped: string[] = [];
    const released: string[] = [];
    for (const ticket of [...this.tickets.values()]) {
      if (ticket.machine !== machine) continue;
      (ticket.running ? released : dropped).push(ticket.id);
      this.tickets.delete(ticket.id);
    }
    const hadCapacity = this.capacity.delete(machine);
    if (!dropped.length && !released.length && !hadCapacity)
      return { dropped, released, granted: [] };
    return { dropped, released, granted: this.changed(this.admit()) };
  }

  status(id: string): TurnSlotStatus | undefined {
    const ticket = this.tickets.get(id);
    if (!ticket) return undefined;
    return ticket.running ? "running" : this.waitOf(ticket);
  }

  snapshot(): TurnSlotSnapshot {
    const ordered = [...this.tickets.values()].sort((a, b) => a.seq - b.seq);
    return {
      version: this.version,
      limits: {
        overall: this.limits.overall,
        machines: { ...this.limits.machines },
      },
      capacity: Object.fromEntries(this.capacity),
      running: ordered
        .filter((ticket) => ticket.running)
        .map(({ id, machine }) => ({ ticket: id, machine })),
      waiting: ordered
        .filter((ticket) => !ticket.running)
        .map((ticket) => ({ ticket: ticket.id, ...this.waitOf(ticket) })),
    };
  }

  private changed(granted: string[]): string[] {
    this.version += 1;
    return granted;
  }

  private runningOn(machine: string): number {
    let count = 0;
    for (const ticket of this.tickets.values())
      if (ticket.running && ticket.machine === machine) count += 1;
    return count;
  }

  private runningTotal(): number {
    let count = 0;
    for (const ticket of this.tickets.values()) if (ticket.running) count += 1;
    return count;
  }

  /**
   * Start waiting tickets while there is room. Each machine's line is FIFO;
   * across machines the earliest head that its machine has room for goes
   * first, so the overall limit is shared in arrival order.
   */
  private admit(): string[] {
    const granted: string[] = [];
    for (;;) {
      const overall = this.limits.overall;
      if (overall !== null && this.runningTotal() >= overall) break;
      const heads = new Map<string, Ticket>();
      for (const ticket of this.tickets.values()) {
        if (ticket.running) continue;
        const head = heads.get(ticket.machine);
        if (!head || ticket.seq < head.seq) heads.set(ticket.machine, ticket);
      }
      let next: Ticket | undefined;
      for (const head of heads.values()) {
        if (this.runningOn(head.machine) >= this.limitFor(head.machine)) continue;
        if (!next || head.seq < next.seq) next = head;
      }
      if (!next) break;
      next.running = true;
      granted.push(next.id);
    }
    return granted;
  }

  private waitOf(ticket: Ticket): TurnSlotWait {
    const machineLimit = this.limitFor(ticket.machine);
    const machineRunning = this.runningOn(ticket.machine);
    const overall = this.limits.overall;
    const earlier = [...this.tickets.values()].filter(
      (other) => !other.running && other.seq < ticket.seq,
    );
    // The machine is full (or held): its own limit is what keeps this waiting.
    if (overall === null || machineRunning >= machineLimit)
      return {
        machine: ticket.machine,
        ahead: earlier.filter((other) => other.machine === ticket.machine).length,
        limit: machineLimit,
        scope: "machine",
        running: machineRunning,
      };
    return {
      machine: ticket.machine,
      ahead: earlier.length,
      limit: overall,
      scope: "overall",
      running: this.runningTotal(),
    };
  }
}

/** Where the setting lives, for the "held" message. */
export const TURN_SLOT_SETTINGS_PATH = "Settings › Providers";

/** The row label of a turn waiting for a slot. */
export const SLOT_WAIT_TITLE = "Waiting for a slot";

/** Why it waits, in a few words: "2 ahead · limit 4 running". */
export function slotWaitDetail(wait: TurnSlotWait): string {
  if (wait.limit === 0)
    return `Held: ${wait.scope === "overall" ? "overall " : ""}limit is 0 (${TURN_SLOT_SETTINGS_PATH})`;
  const place = wait.ahead > 0 ? `${wait.ahead} ahead` : "Next in line";
  return `${place} · limit ${wait.limit} running`;
}

/** One line for a status bar or tooltip: "Waiting for a slot · 2 ahead · limit 4 running". */
export function slotWaitLine(wait: TurnSlotWait): string {
  return `${SLOT_WAIT_TITLE} · ${slotWaitDetail(wait)}`;
}

/**
 * Turns that never take a slot. Each would either deadlock or count one piece
 * of work twice if it had to wait:
 *  - `continuation`: a further send inside a turn that already went through
 *    the scheduler (a Delegate proposal repair right after its planning turn,
 *    the outgoing agent's handoff brief before the turn it hands over to).
 *  - `delegate-lead`: the lead of an active Delegate run. Its turn stays open
 *    while it long-polls `wait` for its workers, and the workers take slots;
 *    if the lead held one too, a full ledger could leave workers waiting on a
 *    lead that is waiting on them. The run's own worker budget bounds it.
 * Steers, approvals, question answers and queued follow-ups delivered as a
 * steer are not turn starts at all and never reach the scheduler.
 */
export type TurnSlotExemption = "continuation" | "delegate-lead";

/** How a turn start is scheduled: through the ledger, or exempt and why. */
export type TurnSlotPolicy =
  | { kind: "scheduled"; machine?: string }
  | { kind: "exempt"; reason: TurnSlotExemption };
