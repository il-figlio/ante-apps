import { isRetiredHarness, retiredNotice } from "../../features/sessions/model/retiredHarnesses";
import { useEffect, useRef } from "react";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import {
  newSession,
  type Block,
  type AnteSpawnedSession,
  type Session,
} from "../../features/sessions/model/session";
import {
  findAnte,
  anteLook,
} from "../../features/antes/model/ante";
import { listActiveAntes } from "../../features/antes/model/anteMeta";
import { guardAnteFiles, loadAnteFiles } from "../../features/antes/model/anteFiles";
import {
  artifactCards,
  type ArtifactCard,
} from "../../features/artifacts/artifacts";
import {
  afterRun,
  claimHabit,
  clearHabitRun,
  dueHabits,
  HABIT_APPROVAL_WAIT_MS,
  HABIT_RUN_TIMEOUT_MS,
  habitReport,
  habitRunLaunches,
  isRelayed,
  habitRunPrompt,
  loadHabits,
  markHabitRun,
  setHabitRunning,
  subscribeCheckHabitsNow,
  updateHabits,
  type Habit,
} from "../../features/antes/model/anteHabits";

const TICK_MS = 60_000;

/**
 * Only the newest scheduler runs habits. A hot reload in development can
 * leave an older copy of this hook running beside the new one, with its own
 * idea of what is running; the newest claims the window and the rest stop.
 */
const OWNER = "__anteHabitsScheduler";
type OwnedWindow = Window & { [OWNER]?: symbol };

export type AnteHabitHost = {
  sessions(): Session[];
  /** Loads a session into the app if it is not open. */
  open(sessionId: string): Promise<Session | undefined>;
  /** Adds a hidden session to the app's state. */
  add(session: Session): void;
  /** Sends a turn and resolves once it settles. */
  run(sessionId: string, prompt: string): Promise<ControlOutcome>;
  /** Stops a session if it is busy, then deletes it. */
  remove(sessionId: string): Promise<void>;
  /** Adds a message to the Ante's chat and lets the user know. */
  post(
    anteSessionId: string,
    habit: Habit,
    text: string,
    title: string,
    artifacts?: ArtifactCard[],
    launches?: AnteSpawnedSession[],
  ): void;
  /** Puts an approval the run is waiting on to the user, in the Ante's chat. */
  askApproval(
    anteSessionId: string,
    habit: Habit,
    runId: string,
    block: Block,
  ): void;
  /** Withdraws the run's unanswered approvals from the chat once it ends. */
  endApprovals(runId: string): void;
};

const POLL_MS = 2_000;

/** The last thing the run said, which is its message to the user. */
function finalReply(session: Session | undefined): string {
  if (!session) return "";
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user") break;
    if (block.role === "assistant" && !block.tool && block.text.trim())
      return block.text;
  }
  return "";
}

/**
 * Sends the run's turn and waits for it, relaying any approval it asks for to
 * the Ante's chat. Only time spent working counts toward the timeout; time
 * waiting on the user has its own, much longer limit.
 */
async function watchRun(
  host: AnteHabitHost,
  anteId: string,
  habit: Habit,
  runId: string,
  start: () => Promise<ControlOutcome>,
): Promise<ControlOutcome> {
  let settled: ControlOutcome | undefined;
  const turn = start().then(
    (outcome) => (settled = outcome),
    (error: unknown) =>
      (settled = {
        status: "failed",
        text: "",
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  let working = 0;
  let waiting = 0;
  while (!settled) {
    await Promise.race([turn, new Promise((r) => setTimeout(r, POLL_MS))]);
    if (settled) break;
    const pending =
      host
        .sessions()
        .find((session) => session.id === runId)
        ?.blocks.filter((block) => block.approval && !block.approval.decided) ??
      [];
    for (const block of pending)
      if (!isRelayed(runId, block.approval!.requestId))
        host.askApproval(anteId, habit, runId, block);
    if (pending.length) waiting += POLL_MS;
    else working += POLL_MS;
    if (working >= HABIT_RUN_TIMEOUT_MS || waiting >= HABIT_APPROVAL_WAIT_MS)
      return {
        status: "failed",
        text: "",
        error:
          waiting >= HABIT_APPROVAL_WAIT_MS
            ? "Nobody answered its approval request."
            : "It took too long and was stopped.",
      };
  }
  return settled;
}

/**
 * Runs each Ante's habits on schedule while the app is open: in a hidden
 * session of its own, posting to the Ante's chat only when the run has
 * something to say. One run at a time across all Antes keeps a wake from
 * sleep from starting several agents at once.
 */
export function useAnteHabits(host: AnteHabitHost, enabled = true) {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    if (!enabled) return;
    const owner = Symbol("ante-habits");
    (window as OwnedWindow)[OWNER] = owner;
    let stopped = false;
    let running = false;
    // A check asked for mid-run happens as soon as that run ends.
    let checkAgain = false;

    const runHabit = async (
      anteId: string,
      anteSessionId: string,
      habitId: string,
    ) => {
      const host = hostRef.current;
      const ante = await host.open(anteSessionId);
      if (!ante || stopped || !findAnte(anteId)) return;
      // The habit's instructions, the soul and the memory run in full-access: they must be the ones
      // the app signed. A change made outside the app stops the run until the owner has reviewed it.
      if (!(await guardAnteFiles(anteId))) return;
      const files = await loadAnteFiles(anteId);
      if (stopped || !findAnte(anteId)) return;
      const now = Date.now();
      // Claim after preparation, from the latest definition. A queued habit
      // may have been removed, paused, rescheduled or claimed in another window.
      const habit = await claimHabit(anteId, habitId, now);
      const record = findAnte(anteId);
      if (!habit || stopped || !record) return;
      const look = anteLook(record);
      const run: Session = {
        // Nobody is watching a habit's run, so it cannot stop to ask before
        // each step. Anything the harness still asks goes to the user below.
        ...newSession(
          ante.harness,
          ante.cwd,
          ante.model,
          "full-access",
          ante.modelSettings,
        ),
        title: `${look.name} · ${habit.name}`,
        ephemeral: true,
      };
      markHabitRun(run.id, anteId);
      setHabitRunning(habit.id, now);
      host.add(run);
      let outcome: ControlOutcome;
      try {
        if (isRetiredHarness(run.harness)) throw new Error(`${retiredNotice(run.harness)} Choose another agent in this Ante’s settings.`);
        // /operator gives the run the same app access the Ante has.
        const prompt = `/operator ${habitRunPrompt(look, files, habit, now)}`;
        outcome = await watchRun(host, ante.id, habit, run.id, () =>
          host.run(run.id, prompt),
        );
      } catch (error) {
        outcome = {
          status: "failed",
          text: "",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const reply =
        finalReply(host.sessions().find((s) => s.id === run.id)) ||
        outcome.text;
      const artifacts = artifactCards(
        host.sessions().find((s) => s.id === run.id)?.blocks ?? [],
      );
      const launches = habitRunLaunches(run.id);
      host.endApprovals(run.id);
      await host.remove(run.id).catch(() => undefined);
      clearHabitRun(run.id);
      setHabitRunning(habit.id);

      const report =
        outcome.status === "completed" ? habitReport(reply) : undefined;
      // Sessions it started are listed only through the Ante's chat, so a
      // run that started one posts even when it has nothing else to say.
      if (report || launches.length)
        host.post(
          // The Ante may have been reset during the run.
          findAnte(anteId)?.sessionId ?? anteSessionId,
          habit,
          report ??
            (launches.length === 1
              ? "Started a session."
              : `Started ${launches.length} sessions.`),
          look.name,
          artifacts,
          launches,
        );
      await updateHabits(anteId, (habits) => ({
        habits: habits.map((entry) =>
          entry.id === habit.id
            ? afterRun(entry, Date.now(), {
                kind:
                  outcome.status !== "completed"
                    ? "failed"
                    : report
                      ? "posted"
                      : "quiet",
                ...(outcome.status !== "completed"
                  ? { error: outcome.error ?? "The run did not finish." }
                  : {}),
                ...(report ? { report } : {}),
                startedAt: now,
              })
            : entry,
        ),
        result: undefined,
      }));
    };

    const tick = async () => {
      if ((window as OwnedWindow)[OWNER] !== owner) stopped = true;
      if (stopped) return;
      if (running) {
        checkAgain = true;
        return;
      }
      running = true;
      checkAgain = false;
      try {
        // An archived Ante's habits stop with it.
        for (const { id, sessionId } of listActiveAntes()) {
          if (stopped) return;
          // Habits are set up in its chat, so one never opened has none.
          if (!sessionId) continue;
          // Files changed outside the app: nothing of this Ante runs (or is rescheduled) until reviewed.
          if (!(await guardAnteFiles(id))) continue;
          const now = Date.now();
          const { run, skipped } = dueHabits(await loadHabits(id), now);
          if (!run.length && !skipped.length) continue;
          if (skipped.length) {
            await updateHabits(id, (habits) => {
              const stale = new Set(
                dueHabits(habits, Date.now()).skipped.map((habit) => habit.id),
              );
              return {
                habits: habits.map((habit) =>
                  stale.has(habit.id) ? afterRun(habit, Date.now()) : habit,
                ),
                result: undefined,
              };
            });
          }
          for (const habit of run) {
            if (stopped) return;
            await runHabit(id, sessionId, habit.id).catch((error) =>
              console.warn(`Habit "${habit.name}" could not run`, error),
            );
          }
        }
      } catch (error) {
        console.warn("Could not check Ante agent habits", error);
      } finally {
        running = false;
        if (checkAgain && !stopped) void tick();
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), TICK_MS);
    const stopChecks = subscribeCheckHabitsNow(() => void tick());
    return () => {
      stopped = true;
      window.clearInterval(timer);
      stopChecks();
      if ((window as OwnedWindow)[OWNER] === owner)
        delete (window as OwnedWindow)[OWNER];
    };
  }, [enabled]);
}
