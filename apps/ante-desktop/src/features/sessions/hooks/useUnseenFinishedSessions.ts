import { useEffect, useReducer, useRef, useState } from "react";
import { subscribeStored } from "../../../shared/lib/storedChange";
import { isLiveAgentSession } from "../model/liveAgents";
import type { Session } from "../model/session";
import { nextUnseenFinishedSessions } from "../model/sessionDone";
import {
  applyUnseenDelta,
  loadUnseenFinished,
  UNSEEN_FINISHED_KEY,
} from "../model/unseenFinishedStore";

const without = (ids: ReadonlySet<string>, others: ReadonlySet<string>) =>
  [...ids].filter((id) => !others.has(id));

const untracked = (sessions: Session[]) =>
  new Set(
    sessions
      .filter((session) => !isLiveAgentSession(session))
      .map((session) => session.id),
  );

/** Finished chats nobody looked at yet, in any window and since before a restart. */
export function useUnseenFinishedSessions(
  sessions: Session[],
  busySessionIds: ReadonlySet<string>,
  activeSessionId?: string,
): Set<string> {
  const [, rerender] = useReducer((tick: number) => tick + 1, 0);
  const [seed] = useState(() => loadUnseenFinished());
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const busyForDoneRef = useRef(busySessionIds);
  const focusedForDoneRef = useRef(activeSessionId);
  /** What the store held when this window last read or wrote it. Differences from it are this window's own. */
  const storedRef = useRef<ReadonlySet<string>>(seed);
  const unseenFinishedRef = useRef<Set<string>>(null);
  if (
    !unseenFinishedRef.current ||
    busyForDoneRef.current !== busySessionIds ||
    focusedForDoneRef.current !== activeSessionId
  ) {
    unseenFinishedRef.current = nextUnseenFinishedSessions({
      previousBusyIds: busyForDoneRef.current,
      busyIds: busySessionIds,
      previousUnseenIds: unseenFinishedRef.current ?? seed,
      focusedSessionId: activeSessionId,
      untrackedIds: untracked(sessions),
    });
    busyForDoneRef.current = busySessionIds;
    focusedForDoneRef.current = activeSessionId;
  }
  const unseenFinished = unseenFinishedRef.current;

  // A chat on screen or at work here is also taken out when only another
  // window's mark, not heard of yet, is stored for it.
  useEffect(() => {
    const saved = applyUnseenDelta(without(unseenFinished, storedRef.current), [
      ...without(storedRef.current, unseenFinished),
      ...busySessionIds,
      ...(activeSessionId ? [activeSessionId] : []),
    ]);
    // Otherwise the difference stays, for the next change to save.
    if (saved) storedRef.current = unseenFinished;
  }, [unseenFinished, busySessionIds, activeSessionId]);

  useEffect(() => {
    const reload = () => {
      const current = unseenFinishedRef.current ?? new Set<string>();
      const stored = loadUnseenFinished();
      const merged = new Set([
        ...without(stored, new Set(without(storedRef.current, current))),
        ...without(current, storedRef.current),
      ]);
      const next = nextUnseenFinishedSessions({
        previousBusyIds: busyForDoneRef.current,
        busyIds: busyForDoneRef.current,
        previousUnseenIds: merged,
        focusedSessionId: focusedForDoneRef.current,
        untrackedIds: untracked(sessionsRef.current),
      });
      storedRef.current = stored;
      if (next.size === current.size && !without(next, current).length) {
        // Nothing to show, but a mark for a chat that is on screen here goes.
        const gone = without(stored, next);
        if (gone.length) applyUnseenDelta([], gone);
        return;
      }
      unseenFinishedRef.current = next;
      rerender();
    };
    return subscribeStored(UNSEEN_FINISHED_KEY, reload);
  }, []);

  return unseenFinished;
}
