/** A harness child being started for one operation, until its session exists. */
export type SessionStartup = {
  readonly stopped: boolean;
  /** Runs `close` when the user stops this start-up (now, if they already did). */
  onStop(close: () => void): void;
  /** Call after each await that precedes a spawn: a stopped start-up spawns nothing. */
  throwIfStopped(): void;
};

/**
 * Start-ups in flight, per thread. A start-up owns no live session yet, so
 * without this a Stop finds nothing to end: a silent child keeps the session
 * (and its running-turn slot) occupied, and the prompt can still be sent once
 * the child answers. Only start-ups in flight are marked, so stopping an idle
 * thread leaves nothing behind that could swallow its next prompt.
 */
export class SessionStartups {
  private readonly active = new Map<string, Set<{ stop(): void }>>();

  /** Resolves to null when the thread was stopped before `start` finished. */
  async run<T>(
    threadId: string,
    start: (startup: SessionStartup) => Promise<T>,
  ): Promise<T | null> {
    let stopped = false;
    const closers: Array<() => void> = [];
    const entry = {
      stop() {
        if (stopped) return;
        stopped = true;
        for (const close of closers.splice(0)) close();
      },
    };
    const startup: SessionStartup = {
      get stopped() {
        return stopped;
      },
      onStop(close) {
        if (stopped) close();
        else closers.push(close);
      },
      throwIfStopped() {
        if (stopped) throw new Error("Stopped before it started");
      },
    };
    const entries = this.active.get(threadId) ?? new Set();
    this.active.set(threadId, entries.add(entry));
    try {
      const result = await start(startup);
      return stopped ? null : result;
    } catch (error) {
      if (stopped) return null;
      throw error;
    } finally {
      entries.delete(entry);
      if (entries.size === 0 && this.active.get(threadId) === entries)
        this.active.delete(threadId);
    }
  }

  /** The user stopped the thread: end every start-up it has in flight. */
  stop(threadId: string): void {
    for (const entry of [...(this.active.get(threadId) ?? [])]) entry.stop();
  }
}
