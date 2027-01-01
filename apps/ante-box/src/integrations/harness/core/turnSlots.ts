/**
 * The renderer's side of the turn scheduler: asks the authority for a slot,
 * waits for the grant, reports the wait, and gives the slot back. The
 * authority is the Rust ledger in the desktop app (shared by every window)
 * and an in-process `TurnSlotLedger` elsewhere (tests, a browser build).
 * Exemptions are decided by the caller (`TurnSlotPolicy`): an exempt turn
 * never calls in here.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  LOCAL_MACHINE,
  TURN_SLOT_LIMIT_MAX,
  TurnSlotLedger,
  type TurnSlotLimits,
  type TurnSlotSnapshot,
  type TurnSlotWait,
} from "./turnScheduler";

export type TurnSlotAuthority = {
  acquire(ticket: string, machine: string): Promise<TurnSlotSnapshot>;
  release(ticket: string): Promise<void>;
  configure(limits: TurnSlotLimits): Promise<TurnSlotSnapshot>;
  snapshot(): Promise<TurnSlotSnapshot>;
  /** Every change to the ledger, as a full snapshot. */
  subscribe(listener: (snapshot: TurnSlotSnapshot) => void): () => void;
};

/** The turn was stopped while it waited; it never started. */
export class TurnSlotCancelledError extends Error {
  constructor() {
    super("Stopped before it started");
    this.name = "TurnSlotCancelledError";
  }
}

/** The ledger no longer knows the ticket (its machine or window went away). */
export class TurnSlotLostError extends Error {
  constructor() {
    super("This turn lost its place in line; send it again.");
    this.name = "TurnSlotLostError";
  }
}

/**
 * In-process authority. Until configured it does not limit anything, so code
 * that never sets limits (most tests) behaves as before.
 */
export function localTurnSlotAuthority(
  ledger = new TurnSlotLedger(
    { [LOCAL_MACHINE]: processorCount() },
    { overall: null, machines: { [LOCAL_MACHINE]: TURN_SLOT_LIMIT_MAX } },
  ),
): TurnSlotAuthority {
  const listeners = new Set<(snapshot: TurnSlotSnapshot) => void>();
  const publish = () => {
    const snapshot = ledger.snapshot();
    for (const listener of [...listeners]) listener(snapshot);
  };
  return {
    async acquire(ticket, machine) {
      ledger.acquire(ticket, machine, "local");
      return ledger.snapshot();
    },
    async release(ticket) {
      ledger.release(ticket);
      publish();
    },
    async configure(limits) {
      ledger.setLimits(limits);
      publish();
      return ledger.snapshot();
    },
    async snapshot() {
      return ledger.snapshot();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function tauriTurnSlotAuthority(): TurnSlotAuthority {
  const listeners = new Set<(snapshot: TurnSlotSnapshot) => void>();
  // Listen before the first request, so no grant can slip past. A page that
  // (re)loads first frees whatever the window's previous page held: that page
  // can no longer release it.
  const listening = Promise.all([
    listen<TurnSlotSnapshot>("turn-slots", (event) => {
      for (const listener of [...listeners]) listener(event.payload);
    }).catch(() => undefined),
    invoke("turn_slots_window_ready").catch(() => undefined),
  ]);
  return {
    async acquire(ticket, machine) {
      await listening;
      return invoke<TurnSlotSnapshot>("turn_slot_acquire", { ticket, machine });
    },
    async release(ticket) {
      await invoke("turn_slot_release", { ticket });
    },
    configure: (limits) =>
      invoke<TurnSlotSnapshot>("turn_slots_configure", { limits }),
    snapshot: () => invoke<TurnSlotSnapshot>("turn_slots_snapshot"),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** This computer's processors, when the browser says (the "auto" fallback). */
export function processorCount(): number {
  const count =
    typeof navigator === "undefined" ? undefined : navigator.hardwareConcurrency;
  return typeof count === "number" && count >= 1 ? Math.trunc(count) : 1;
}

type Pending = {
  /** Snapshots older than the acquire's reply cannot speak for this ticket. */
  since: number;
  waitKey?: string;
  resolve: () => void;
  reject: (error: Error) => void;
  onWait?: (wait: TurnSlotWait) => void;
};

/** A backstop for a lost event; the ledger normally pushes every change. */
const POLL_MS = 4_000;

class TurnSlotClient {
  private pending = new Map<string, Pending>();
  private latest: TurnSlotSnapshot | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: () => void;

  constructor(readonly authority: TurnSlotAuthority) {
    this.unsubscribe = authority.subscribe((snapshot) => this.observe(snapshot));
  }

  dispose() {
    this.unsubscribe();
    clearInterval(this.poll);
    this.poll = undefined;
  }

  private observe(snapshot: TurnSlotSnapshot) {
    if (!this.latest || snapshot.version >= this.latest.version)
      this.latest = snapshot;
    for (const [ticket, pending] of [...this.pending]) this.judge(ticket, pending);
  }

  private judge(ticket: string, pending: Pending) {
    const snapshot = this.latest;
    if (!snapshot || snapshot.version < pending.since) return;
    if (snapshot.running.some((entry) => entry.ticket === ticket)) {
      this.settle(ticket);
      pending.resolve();
      return;
    }
    const waiting = snapshot.waiting.find((entry) => entry.ticket === ticket);
    if (!waiting) {
      this.settle(ticket);
      pending.reject(new TurnSlotLostError());
      return;
    }
    const { ticket: _ticket, ...wait } = waiting;
    const key = JSON.stringify(wait);
    if (key === pending.waitKey) return;
    pending.waitKey = key;
    pending.onWait?.(wait);
  }

  private settle(ticket: string) {
    this.pending.delete(ticket);
    if (this.pending.size === 0 && this.poll !== undefined) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  /** Resolves once the ticket runs; `onWait` hears each change while it waits. */
  async acquire(
    ticket: string,
    machine: string,
    options: { signal?: AbortSignal; onWait?: (wait: TurnSlotWait) => void },
  ): Promise<void> {
    if (options.signal?.aborted) throw new TurnSlotCancelledError();
    const granted = new Promise<void>((resolve, reject) => {
      this.pending.set(ticket, {
        since: Number.POSITIVE_INFINITY,
        resolve,
        reject,
        onWait: options.onWait,
      });
    });
    const abort = () => {
      const pending = this.pending.get(ticket);
      if (!pending) return;
      this.settle(ticket);
      pending.reject(new TurnSlotCancelledError());
      void this.authority.release(ticket).catch(() => undefined);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const reply = await this.authority.acquire(ticket, machine);
      const pending = this.pending.get(ticket);
      if (pending) {
        pending.since = reply.version;
        this.observe(reply);
      }
      if (this.pending.has(ticket) && this.poll === undefined) {
        this.poll = setInterval(() => {
          void this.authority
            .snapshot()
            .then((snapshot) => this.observe(snapshot))
            .catch(() => undefined);
        }, POLL_MS);
        (this.poll as { unref?: () => void }).unref?.();
      }
    } catch (error) {
      const pending = this.pending.get(ticket);
      if (pending) {
        this.settle(ticket);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    try {
      await granted;
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }
}

let client: TurnSlotClient | undefined;

function inTauri(): boolean {
  try {
    return typeof isTauri === "function" && isTauri();
  } catch {
    // A test double of the Tauri API without `isTauri`.
    return false;
  }
}

function currentClient(): TurnSlotClient {
  client ??= new TurnSlotClient(
    inTauri() ? tauriTurnSlotAuthority() : localTurnSlotAuthority(),
  );
  return client;
}

/** A granted slot. `release` is idempotent. */
export type TurnSlotLease = { ticket: string; release: () => void };

/**
 * Wait for a running-turn slot on `machine`. Rejects with
 * `TurnSlotCancelledError` when `signal` aborts first (the slot request is
 * withdrawn) and `TurnSlotLostError` when the ledger drops the ticket.
 */
export async function acquireTurnSlot(options: {
  machine?: string;
  signal?: AbortSignal;
  onWait?: (wait: TurnSlotWait) => void;
}): Promise<TurnSlotLease> {
  const active = currentClient();
  const ticket = crypto.randomUUID();
  await active.acquire(ticket, options.machine ?? LOCAL_MACHINE, options);
  let released = false;
  return {
    ticket,
    release: () => {
      if (released) return;
      released = true;
      void active.authority.release(ticket).catch(() => undefined);
    },
  };
}

/** Push the owner's limits to the authority (Settings, and once per window). */
export function configureTurnSlots(limits: TurnSlotLimits): Promise<TurnSlotSnapshot> {
  return currentClient().authority.configure(limits);
}

export function turnSlotSnapshot(): Promise<TurnSlotSnapshot> {
  return currentClient().authority.snapshot();
}

export function subscribeTurnSlots(
  listener: (snapshot: TurnSlotSnapshot) => void,
): () => void {
  return currentClient().authority.subscribe(listener);
}

/** Test seam: use `authority` (or a fresh unlimited in-process one). */
export function setTurnSlotAuthority(authority?: TurnSlotAuthority): void {
  client?.dispose();
  client = new TurnSlotClient(authority ?? localTurnSlotAuthority());
}
