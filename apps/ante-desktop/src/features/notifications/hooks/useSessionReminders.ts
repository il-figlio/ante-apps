import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { message } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  loadNotificationsEnabled,
  NOTIFICATIONS_CHANGE_EVENT,
} from "../model/notifications";
import { loadSoundsEnabled, SOUNDS_CHANGE_EVENT } from "../../settings/model/sounds";
import {
  getProjectNotificationRule,
  subscribeNotificationPreferences,
} from "../model/notificationPreferences";
import {
  knownNotificationProject,
} from "../model/notificationProjects";
import {
  clearReminders,
  fireReminderOnReply,
  listReminders,
  ON_REPLY_DUE_AT,
  REMINDER_OPEN,
  REMINDERS_CHANGED,
  setReminders,
  setRemindersOnReply,
  type ReminderTarget,
  type SessionReminder,
} from "../../sessions/model/sessionReminders";

/** Between tries of a fire that failed: doubles from the first up to the last. */
const FIRE_RETRY_MS = 2_000;
const FIRE_RETRY_MAX_MS = 60_000;

const NO_IDS: ReadonlySet<string> = new Set();

/** The chats that work or need the person, as this window sees them. */
export type ReplyWatch = {
  busyIds: ReadonlySet<string>;
  needsInputIds: ReadonlySet<string>;
};

export function useSessionReminders(
  onOpenSession: (sessionId: string) => Promise<void>,
  ensureSaved: (sessionIds: readonly string[]) => Promise<void>,
  openSessionIds: readonly string[],
  watch?: ReplyWatch,
) {
  const [reminders, setItems] = useState<SessionReminder[]>([]);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState<string | null>(null);
  const [, refreshPolicy] = useReducer((revision: number) => revision + 1, 0);
  const revision = useRef(0);
  const configurationRevision = useRef(0);
  const configurationQueue = useRef<Promise<void>>(Promise.resolve());
  const remindersRef = useRef(reminders);
  remindersRef.current = reminders;
  const callbacks = useRef({ onOpenSession, ensureSaved });
  callbacks.current = { onOpenSession, ensureSaved };
  const watchRef = useRef(watch);
  watchRef.current = watch;
  /** Whether `remindersRef` holds what is stored, rather than nothing yet. */
  const listed = useRef(false);
  /** Set here to wait for a reply, and not in the list yet. */
  const asked = useRef(new Set<string>());
  /** Chats that replied or need the person, until their reminder has fired. */
  const replied = useRef(new Set<string>());
  const firing = useRef(new Set<string>());
  const fireRetry = useRef<{
    timer?: number;
    failures: number;
    stopped: boolean;
  }>({ failures: 0, stopped: false });

  const configure = useCallback(async () => {
    const request = ++configurationRevision.current;
    // Native preferences are global state. Keep writes ordered and skip queued
    // snapshots superseded by another window event or a newer project policy.
    const pending = configurationQueue.current
      .catch(() => {})
      .then(async () => {
        if (request !== configurationRevision.current) return;
        await invoke("reminder_configure", {
          preferences: {
            notificationsEnabled: loadNotificationsEnabled(),
            sound: loadSoundsEnabled(),
            projectRules: Object.fromEntries(
              remindersRef.current.flatMap((reminder) => {
                const project = knownNotificationProject(reminder.cwd);
                return project
                  ? [
                      [
                        reminder.sessionId,
                        getProjectNotificationRule(project.id, "reminders"),
                      ],
                    ]
                  : [];
              }),
            ),
          },
        });
      });
    configurationQueue.current = pending;
    try {
      await pending;
    } catch (error) {
      if (request === configurationRevision.current) throw error;
    }
  }, []);

  const fireReplied = useCallback(async () => {
    const isWaiting = (id: string) =>
      asked.current.has(id) ||
      remindersRef.current.some((item) => item.onReply && item.sessionId === id);
    let fired = false;
    let failed = false;
    for (const id of [...replied.current]) {
      if (firing.current.has(id)) continue;
      if (!isWaiting(id)) {
        // Before the first list there is no telling whether anyone asked.
        if (listed.current) replied.current.delete(id);
        continue;
      }
      firing.current.add(id);
      try {
        // False when another window was first, which is as good.
        await fireReminderOnReply(id);
        replied.current.delete(id);
        asked.current.delete(id);
        remindersRef.current = remindersRef.current.filter(
          (item) => !item.onReply || item.sessionId !== id,
        );
        fired = true;
      } catch {
        failed = true;
      } finally {
        firing.current.delete(id);
      }
    }
    const retry = fireRetry.current;
    if (!failed) {
      if (fired) retry.failures = 0;
    } else if (!retry.stopped) {
      window.clearTimeout(retry.timer);
      retry.timer = window.setTimeout(
        () => void fireReplied(),
        Math.min(FIRE_RETRY_MS * 2 ** retry.failures++, FIRE_RETRY_MAX_MS),
      );
    }
    if (fired) await refreshRef.current();
  }, []);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const askedBefore = [...asked.current];
    try {
      const items = await listReminders();
      if (request !== revision.current) return;
      askedBefore.forEach((id) => asked.current.delete(id));
      listed.current = true;
      remindersRef.current = items;
      setItems(items);
      setNow(Date.now());
      setError(null);
      if (replied.current.size) void fireReplied();
      await configure();
    } catch (error) {
      if (request === revision.current) setError(String(error));
    }
  }, [configure, fireReplied]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const report = (error: unknown) => {
    void message(String(error), { title: "Reminder", kind: "error" });
  };

  const schedule = useCallback(
    async (ids: readonly string[], dueAt: number) => {
      try {
        await callbacks.current.ensureSaved(ids);
        const onReply = dueAt === ON_REPLY_DUE_AT;
        if (onReply) await setRemindersOnReply(ids);
        else await setReminders(ids, dueAt);
        for (const id of ids) {
          // An earlier reply is not the one that this waits for.
          replied.current.delete(id);
          if (onReply) asked.current.add(id);
          else asked.current.delete(id);
          // The chat may have replied while this was being saved.
          const now = watchRef.current;
          if (onReply && now && (!now.busyIds.has(id) || now.needsInputIds.has(id)))
            replied.current.add(id);
        }
        if (replied.current.size) await fireReplied();
        await refresh();
      } catch (error) {
        report(error);
      }
    },
    [refresh, fireReplied],
  );

  const cancel = useCallback(
    async (ids: readonly string[], expectedDueAt?: number) => {
      try {
        await clearReminders(ids, expectedDueAt);
        if (expectedDueAt == null || expectedDueAt === ON_REPLY_DUE_AT) {
          for (const id of ids) {
            asked.current.delete(id);
            replied.current.delete(id);
          }
        }
        await refresh();
      } catch (error) {
        report(error);
      }
    },
    [refresh],
  );

  const dismissDue = useCallback(
    async (sessionId: string) => {
      const reminder = remindersRef.current.find(
        (item) => item.sessionId === sessionId && item.dueAt <= Date.now(),
      );
      if (!reminder) return;
      await cancel([sessionId], reminder.dueAt);
    },
    [cancel],
  );

  const openHere = useCallback(
    async (reminder: ReminderTarget) => {
      try {
        await callbacks.current.onOpenSession(reminder.sessionId);
        // An old notification must never clear a newer reminder for this session.
        await clearReminders([reminder.sessionId], reminder.dueAt);
        await refresh();
      } catch (error) {
        report(error);
      }
    },
    [refresh],
  );

  useEffect(() => {
    let disposed = false;
    const subscriptions: Array<() => void> = [];
    const configureCurrent = () => {
      refreshPolicy();
      void configure().catch((error) => {
        if (!disposed) setError(String(error));
      });
    };
    const takeOpen = async () => {
      if (disposed) return;
      try {
        const request = await invoke<ReminderTarget | null>(
          "reminder_take_open",
        );
        if (request && !disposed) await openHere(request);
      } catch (error) {
        if (!disposed) setError(String(error));
      }
    };
    const subscribe = async (event: string, handler: () => void) => {
      const unlisten = await listen(event, handler);
      if (disposed) unlisten();
      else subscriptions.push(unlisten);
    };
    void (async () => {
      try {
        await Promise.all([
          subscribe(REMINDERS_CHANGED, () => {
            void refresh();
          }),
          subscribe(REMINDER_OPEN, () => {
            void takeOpen();
          }),
        ]);
        if (disposed) return;
        await refresh();
        await takeOpen();
      } catch (error) {
        if (!disposed) setError(String(error));
      }
    })();
    const onFocus = () => {
      void refresh();
      void takeOpen();
    };
    const onVisible = () => {
      if (!document.hidden) onFocus();
    };
    // The backend owns firing. This refresh catches renamed/deleted sessions,
    // missed events, and a machine waking after its scheduled time.
    const timer = window.setInterval(() => {
      void refresh();
    }, 30_000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(NOTIFICATIONS_CHANGE_EVENT, configureCurrent);
    window.addEventListener(SOUNDS_CHANGE_EVENT, configureCurrent);
    window.addEventListener("storage", configureCurrent);
    const unsubscribePreferences =
      subscribeNotificationPreferences(configureCurrent);
    return () => {
      disposed = true;
      unsubscribePreferences();
      revision.current++;
      configurationRevision.current++;
      subscriptions.forEach((unlisten) => unlisten());
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(NOTIFICATIONS_CHANGE_EVENT, configureCurrent);
      window.removeEventListener(SOUNDS_CHANGE_EVENT, configureCurrent);
      window.removeEventListener("storage", configureCurrent);
    };
  }, [openHere, refresh, configure]);

  const busyIds = watch?.busyIds ?? NO_IDS;
  const needsInputIds = watch?.needsInputIds ?? NO_IDS;
  const seen = useRef({ busyIds, needsInputIds });
  useEffect(() => {
    const before = seen.current;
    seen.current = { busyIds, needsInputIds };
    for (const id of before.busyIds)
      if (!busyIds.has(id)) replied.current.add(id);
    for (const id of needsInputIds)
      if (!before.needsInputIds.has(id)) replied.current.add(id);
    if (replied.current.size) void fireReplied();
  }, [busyIds, needsInputIds, fireReplied]);
  useEffect(() => {
    const retry = fireRetry.current;
    retry.stopped = false;
    return () => {
      retry.stopped = true;
      window.clearTimeout(retry.timer);
    };
  }, []);

  const sessionIdsKey = JSON.stringify(openSessionIds);
  useEffect(() => {
    void invoke("reminder_register_window", {
      sessionIds: JSON.parse(sessionIdsKey),
    }).catch((error) => setError(String(error)));
  }, [sessionIdsKey]);

  const open = useCallback(async (reminder: ReminderTarget) => {
    try {
      await invoke("reminder_open", {
        sessionId: reminder.sessionId,
        dueAt: reminder.dueAt,
      });
    } catch (error) {
      report(error);
    }
  }, []);

  return {
    reminders,
    due: reminders.filter((reminder) => {
      const project = knownNotificationProject(reminder.cwd);
      if (!project || reminder.dueAt > now) return false;
      const rule = getProjectNotificationRule(project.id, "reminders");
      return rule.enabled && reminder.dueAt > rule.after;
    }),
    error,
    refresh,
    schedule,
    cancel,
    dismissDue,
    open,
  };
}
