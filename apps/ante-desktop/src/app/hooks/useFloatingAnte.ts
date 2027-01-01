import { useEffect, useRef, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { IS_MAC } from "../../platform/tauri/platform";
import type { Session } from "../../features/sessions/model/session";
import { findAnte } from "../../features/antes/model/ante";
import {
  loadAnteMenuBarIcon,
  subscribeAnteMenuBarIcon,
} from "../../features/settings/model/settings";
import {
  deliverFloatingAnteRequest,
  floatingAnteRoster,
  floatingAnteMenuMascots,
  floatingAnteLaunched,
  floatingAnteSession,
  FLOATING_ANTE_REQUEST,
  type FloatingAnteHost,
  type FloatingAnteRequest,
} from "../../features/antes/model/floatingAnte";

type Host = Omit<FloatingAnteHost, "create"> & {
  /** Add an Ante to the roster and return its id. */
  create(): string;
};

/** The floating webview never boots providers or persists the live transcript. */
export function useFloatingAnte(
  sessions: Session[],
  rosterKey: string,
  enabled: boolean,
  host: Host,
) {
  const current = useRef({ sessions, enabled, host });
  current.current = { sessions, enabled, host };
  const active = useRef(new Set<string>());
  const syncing = useRef(Promise.resolve());
  const refresh = useRef<() => void>(() => {});
  const publish = useRef<() => void>(() => {});

  useEffect(() => {
    if (!IS_MAC || !isTauri()) return;
    let disposed = false;
    let draining = false;
    let again = false;
    let unlisten: (() => void) | undefined;
    const lastSessions = new Map<string, Session>();
    const lastLaunched = new Map<string, string>();
    const publishSession = (anteId: string, fallback?: Session) => {
      const sessionId = findAnte(anteId)?.sessionId;
      const session =
        current.current.sessions.find((s) => s.id === sessionId) ?? fallback;
      if (!session) return;
      const launched =
        floatingAnteLaunched(session, current.current.sessions) ?? null;
      lastSessions.set(anteId, session);
      lastLaunched.set(anteId, JSON.stringify(launched));
      void invoke("ante_chat_publish", {
        anteId,
        session: floatingAnteSession(session),
        launched,
      }).catch(console.error);
    };
    publish.current = () => {
      for (const anteId of active.current) {
        const ante = findAnte(anteId);
        if (!ante || !current.current.enabled) {
          active.current.delete(anteId);
          lastSessions.delete(anteId);
          lastLaunched.delete(anteId);
          continue;
        }
        const session = current.current.sessions.find(
          (s) => s.id === ante.sessionId,
        );
        if (
          session &&
          (session !== lastSessions.get(anteId) ||
            JSON.stringify(
              floatingAnteLaunched(session, current.current.sessions) ?? null,
            ) !== lastLaunched.get(anteId))
        ) {
          publishSession(anteId);
        }
      }
    };
    const drain = async () => {
      again = true;
      if (draining || disposed) return;
      draining = true;
      try {
        while (again && !disposed) {
          again = false;
          const requests =
            await invoke<FloatingAnteRequest[]>("ante_chat_take");
          for (const request of requests) {
            if (disposed) break;
            let error: string | null = null;
            try {
              const session = await deliverFloatingAnteRequest(
                request,
                { ...current.current.host, create },
                () =>
                  disposed
                    ? Promise.resolve(false)
                    : invoke<boolean>("ante_chat_accept", { id: request.id }),
              );
              if (session) {
                active.current.add(request.anteId);
                publishSession(request.anteId, session);
              }
            } catch (reason) {
              error = reason instanceof Error ? reason.message : String(reason);
            }
            await invoke("ante_chat_reply", { id: request.id, error });
          }
        }
      } finally {
        draining = false;
      }
    };
    const roster = () => {
      const antes = floatingAnteRoster(
        current.current.enabled,
        current.current.sessions,
      );
      const hosted = antes.flatMap((ante) => {
        const session = current.current.sessions.find(
          (s) => s.id === ante.sessionId,
        );
        return session ? [{ anteId: ante.id, busy: !!session.busy }] : [];
      });
      return { antes, hosted, mascots: floatingAnteMenuMascots(antes) };
    };
    // The native side only opens Antes it has heard of. This runs inside a
    // drain, so it must not wait on the sync queue, which waits on the drain.
    const create = async (from: string) => {
      const to = current.current.host.create();
      await invoke("ante_chat_sync", roster());
      await invoke("ante_chat_switch", { from, to });
    };
    const sync = () => {
      const args = roster();
      syncing.current = syncing.current
        .catch(() => undefined)
        .then(async () => {
          if (disposed) return;
          await invoke("ante_chat_sync", args);
          await drain();
          publish.current();
        })
        .catch(console.error);
    };
    void getCurrentWebviewWindow()
      .listen(FLOATING_ANTE_REQUEST, () => {
        void drain().catch(console.error);
      })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
        refresh.current = sync;
        sync();
      })
      .catch(console.error);
    return () => {
      disposed = true;
      refresh.current = () => {};
      publish.current = () => {};
      unlisten?.();
    };
  }, []);

  const roster = floatingAnteRoster(enabled, sessions);
  const hostedKey = roster
    .map((m) => {
      const session = sessions.find((s) => s.id === m.sessionId);
      return `${m.sessionId}:${!!session?.busy}:${m.status}`;
    })
    .join("|");
  useEffect(() => {
    refresh.current();
  }, [rosterKey, enabled, hostedKey]);

  // The native side remembers this too; syncing here keeps it matching the
  // setting if the two ever drift.
  const menuBarIcon = useSyncExternalStore(
    subscribeAnteMenuBarIcon,
    loadAnteMenuBarIcon,
  );
  useEffect(() => {
    if (!IS_MAC || !isTauri()) return;
    void invoke("ante_menu_bar_set_visible", { visible: menuBarIcon }).catch(
      console.error,
    );
  }, [menuBarIcon]);

  // Follow the same React commits as the main transcript. A polling interval
  // batches streamed lines into visible jumps and delays the send entrance.
  // This also keeps publishing when a hidden owner has no animation frames.
  useEffect(() => {
    publish.current();
  }, [sessions]);
}
