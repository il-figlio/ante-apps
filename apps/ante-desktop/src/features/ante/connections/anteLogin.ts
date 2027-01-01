/**
 * Drives one official `ante auth ...` CLI process. Process I/O is injected so
 * the flow is testable with a fake child. The CLI owns the browser and the
 * tokens; this never stores or logs anything the user pastes.
 */

export interface AnteChildIo {
  spawn(
    id: string,
    command: string,
    args: string[],
    cwd: string,
  ): Promise<void>;
  watch(
    id: string,
    onLine: (line: string) => void,
    onExit: (code: number | null) => void,
    onStderr?: (line: string) => void,
  ): void;
  unwatch(id: string): void;
  write(id: string, text: string): Promise<void>;
  kill(id: string): Promise<void>;
}

export type AnteRunPhase =
  "starting" | "running" | "paste" | "succeeded" | "failed" | "cancelled";

export type AnteRunState = {
  phase: AnteRunPhase;
  /** Last 2KB of CLI output. */
  tail: string;
  error?: string;
};

export const TAIL_LIMIT = 2048;
export const LOGIN_TIMEOUT_MS = 300_000;
export const PASTE_PROMPT =
  /(?:paste|enter)[^\n]{0,180}(?:code|callback|redirect|url)/i;

export function appendTail(tail: string, chunk: string): string {
  const next = tail + chunk;
  return next.length > TAIL_LIMIT ? next.slice(next.length - TAIL_LIMIT) : next;
}

export type AnteRun = {
  state(): AnteRunState;
  submitPaste(value: string): Promise<void>;
  cancel(): Promise<void>;
  /** Settles with the final state; never rejects. */
  done: Promise<AnteRunState>;
};

export function runAnteAuth(options: {
  io: AnteChildIo;
  command: string;
  args: string[];
  cwd: string;
  id?: string;
  timeoutMs?: number;
  onChange?: (state: AnteRunState) => void;
  /** One line written to the CLI's stdin once it has started (`ante auth add` reads the key this way). Never logged. */
  stdin?: string;
}): AnteRun {
  const { io, command, args, cwd } = options;
  const id = options.id ?? `ante-auth-${Date.now().toString(36)}`;
  let current: AnteRunState = { phase: "starting", tail: "" };
  // Text since the last submitted paste, so a stale prompt cannot re-trigger.
  let sincePaste = "";
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: (state: AnteRunState) => void;
  const done = new Promise<AnteRunState>((resolve) => {
    resolveDone = resolve;
  });

  const set = (next: AnteRunState) => {
    current = next;
    options.onChange?.(next);
  };
  const finish = (next: AnteRunState) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    io.unwatch(id);
    set(next);
    resolveDone(next);
  };
  const onText = (line: string) => {
    if (finished) return;
    const text = `${line}\n`;
    sincePaste = appendTail(sincePaste, text);
    const tail = appendTail(current.tail, text);
    const phase =
      current.phase !== "paste" && PASTE_PROMPT.test(sincePaste)
        ? "paste"
        : current.phase;
    set({ ...current, phase, tail });
  };

  io.watch(
    id,
    onText,
    (code) => {
      if (code === 0) finish({ ...current, phase: "succeeded" });
      else
        finish({
          ...current,
          phase: "failed",
          error:
            code == null
              ? "Sign-in ended unexpectedly."
              : `The Ante CLI exited with code ${code}.`,
        });
    },
    onText,
  );

  timer = setTimeout(() => {
    if (finished) return;
    void io.kill(id).catch(() => undefined);
    finish({
      ...current,
      phase: "failed",
      error: "Timed out after 5 minutes.",
    });
  }, options.timeoutMs ?? LOGIN_TIMEOUT_MS);

  io.spawn(id, command, args, cwd).then(
    () => {
      if (!finished && current.phase === "starting")
        set({ ...current, phase: "running" });
      if (!finished && options.stdin !== undefined) {
        io.write(id, `${options.stdin}\n`).catch((error: unknown) =>
          finish({
            ...current,
            phase: "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    (error: unknown) =>
      finish({
        ...current,
        phase: "failed",
        error: error instanceof Error ? error.message : String(error),
      }),
  );

  return {
    state: () => current,
    done,
    async submitPaste(value: string) {
      if (finished || current.phase !== "paste") return;
      sincePaste = "";
      set({ ...current, phase: "running" });
      await io.write(id, `${value.trim()}\n`);
    },
    async cancel() {
      if (finished) return;
      await io.kill(id).catch(() => undefined);
      finish({ ...current, phase: "cancelled" });
    },
  };
}
