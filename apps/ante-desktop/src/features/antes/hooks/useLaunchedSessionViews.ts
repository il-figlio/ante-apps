import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getSession,
  type SessionSummary,
} from "../../sessions/data/sessionStore";
import type {
  AnteSpawnedSession,
  Session,
} from "../../sessions/model/session";
import {
  sessionOutputs,
  type SessionOutputs,
} from "../../sessions/model/sessionLineage";
import {
  sessionPreview,
  sessionPreviewsVersion,
  subscribeSessionPreviews,
} from "../../preview/model/agentPreviewOutputs";
import {
  launchedSessionState,
  type LaunchedSessionState,
  type LaunchedSessionView,
} from "../model/anteSpawnedSessions";

type StoredLaunch = {
  /** The saved session's updatedAt when it was read (0 when unknown). */
  updatedAt: number;
  title: string;
  session?: Pick<Session, "id" | "cwd" | "worktreeCwd" | "blocks">;
};

type Options = {
  /** Saved sessions; a newer updatedAt re-reads one that is not open. */
  history?: readonly SessionSummary[];
  /** Reads a saved session; tests replace it. */
  load?: (id: string) => Promise<Session | null>;
};

/**
 * Status, title and outputs for the cards of the sessions an Ante launched,
 * rebuilt only when one of those changes rather than on every streamed token.
 * A card names its session as the sidebar does. One that is not open cannot
 * be running, so it reads as done, under its saved title rather than the
 * prompt it was launched with; its saved conversation is read once per
 * session and updatedAt, for its outputs, and again after each time it was
 * open (a session outside the sidebar's project has no updatedAt here, so
 * its stored copy is dropped while it is live). A working session's outputs
 * are taken once and refreshed when it settles.
 */
export function useLaunchedSessionViews(
  launches: readonly AnteSpawnedSession[],
  sessions: readonly Session[],
  options: Options = {},
): ReadonlyMap<string, LaunchedSessionView> {
  const load = options.load ?? getSession;
  const loadRef = useRef(load);
  loadRef.current = load;
  // Re-render when a session records a preview; read per session below.
  useSyncExternalStore(
    subscribeSessionPreviews,
    sessionPreviewsVersion,
    sessionPreviewsVersion,
  );
  const [stored, setStored] = useState<ReadonlyMap<string, StoredLaunch>>(
    () => new Map(),
  );
  const savedAt = useMemo(() => {
    const ids = new Set(launches.map((launch) => launch.sessionId));
    const at = new Map<string, number>();
    for (const entry of options.history ?? [])
      if (ids.has(entry.id)) at.set(entry.id, entry.updatedAt);
    return at;
  }, [launches, options.history]);
  const live = new Map(
    sessions
      .filter((session) =>
        launches.some((launch) => launch.sessionId === session.id),
      )
      .map((session) => [session.id, session]),
  );
  const liveRef = useRef(live);
  liveRef.current = live;
  // A copy read before the session was opened is stale once it has run:
  // drop it while the session is live so it is read again after it leaves.
  const liveKey = JSON.stringify([...live.keys()].sort());
  useEffect(() => {
    const ids: string[] = JSON.parse(liveKey);
    setStored((previous) => {
      if (!ids.some((id) => previous.has(id))) return previous;
      const next = new Map(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, [liveKey]);
  const unopenedKey = JSON.stringify(
    launches.flatMap((launch) => {
      if (live.has(launch.sessionId)) return [];
      const at = savedAt.get(launch.sessionId) ?? 0;
      return stored.get(launch.sessionId)?.updatedAt === at
        ? []
        : [[launch.sessionId, at]];
    }),
  );
  useEffect(() => {
    const wanted: [string, number][] = JSON.parse(unopenedKey);
    if (wanted.length === 0) return;
    let current = true;
    void Promise.all(
      wanted.map(([id]) => loadRef.current(id).catch(() => null)),
    ).then((found) => {
      if (!current) return;
      setStored((previous) => {
        const next = new Map(previous);
        found.forEach((session, index) => {
          const [id, updatedAt] = wanted[index];
          // Opened while it was being read: read again once it leaves.
          if (liveRef.current.has(id)) return;
          next.set(id, {
            updatedAt,
            title: session?.title ?? "",
            ...(session
              ? {
                  session: {
                    id: session.id,
                    cwd: session.cwd,
                    worktreeCwd: session.worktreeCwd,
                    blocks: session.blocks,
                  },
                }
              : {}),
          });
        });
        return next;
      });
    });
    return () => {
      current = false;
    };
  }, [unopenedKey]);

  // Outputs of a session still working, taken when it was first seen working.
  const working = useRef(new Map<string, SessionOutputs>());
  const entries = launches.map((launch) => {
    const id = launch.sessionId;
    const session = live.get(id);
    if (!session) {
      working.current.delete(id);
      const saved = stored.get(id);
      return [
        id,
        "done",
        saved?.title || launch.title,
        saved?.session ? sessionOutputs(saved.session) : undefined,
      ] as const;
    }
    const state = launchedSessionState(session);
    let outputs: SessionOutputs;
    const held = working.current.get(id);
    if (state === "working" && held) {
      const preview = sessionPreview(id);
      outputs = held.preview === preview ? held : { ...held, preview };
    } else {
      outputs = sessionOutputs(session);
      if (state === "working") working.current.set(id, outputs);
      else working.current.delete(id);
    }
    return [id, state, session.title, outputs] as const;
  });
  const key = JSON.stringify(entries);
  return useMemo(
    () =>
      new Map<string, LaunchedSessionView>(
        (
          JSON.parse(key) as [
            string,
            LaunchedSessionState,
            string,
            SessionOutputs | null,
          ][]
        ).map(([id, state, title, outputs]) => [
          id,
          outputs ? { state, title, outputs } : { state, title },
        ]),
      ),
    [key],
  );
}
