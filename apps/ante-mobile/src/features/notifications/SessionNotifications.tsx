import { anteForAlert } from "@/features/connection/anteIdentity";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import {
  NOTIFICATION_CATEGORIES,
  useNotificationPreferences,
  type NotificationCategory,
} from "@/features/settings/notifications";
import type { SessionSummary } from "@/features/workspace/types";

import * as Notifications from "./localNotifications";

// Only for when the app is out of view; one landing as it comes back stays
// in the list.
Notifications.setNotificationHandler({
  handleNotification: async () => {
    const away = AppState.currentState !== "active";
    return {
      shouldShowBanner: away,
      shouldShowList: true,
      shouldPlaySound: away,
      shouldSetBadge: false,
    };
  },
});

type Seen = Pick<SessionSummary, "busy" | "waiting">;
type Data = { pairingId: string; projectId: string; sessionId: string };
type Target = Partial<Data> & { anteId?: string; attention?: boolean };
const SESSION_CHANNEL = "sessions";

/**
 * Local alerts use changes observed while polling out of view, even if the
 * desktop advertises push. Polling stops when iOS suspends the app.
 */
export function SessionNotifications() {
  const connection = useConnection();
  // The existing opaque enrollment ID survives a cold launch; no host or key material.
  const pairingId = connection.pairing?.desktop.deviceId;
  const preferences = useNotificationPreferences();
  const current = useRef(preferences);
  // Read by the effects below; kept up to date ahead of them.
  useEffect(() => {
    current.current = preferences;
  });
  // Each session as last seen; null until a list from the desktop itself
  // arrives, as the one cached from last time is no news.
  const seen = useRef<Map<string, Seen> | null>(null);
  const anyOn = NOTIFICATION_CATEGORIES.some(({ id }) =>
    preferences.enabled(id),
  );

  // Ask after pairing, only when alerts are enabled and the OS allows asking.
  useEffect(() => {
    if (!anyOn || !connection.pairing) return;
    const prepare = async () => {
      // Android needs a channel before its permission prompt can appear.
      if (Platform.OS === "android") {
        await Notifications.setNotificationChannelAsync(SESSION_CHANNEL, {
          name: "Session alerts",
          importance: Notifications.AndroidImportance.DEFAULT,
        });
      }
      const settings = await Notifications.getPermissionsAsync();
      const shouldRequest =
        Platform.OS === "ios"
          ? settings.ios?.status ===
            Notifications.IosAuthorizationStatus.NOT_DETERMINED
          : settings.status !== "granted";
      if (shouldRequest && settings.canAskAgain) {
        await Notifications.requestPermissionsAsync();
      }
    };
    void prepare().catch((reason) =>
      console.warn("Could not enable session notifications", reason),
    );
  }, [anyOn, connection.pairing]);

  // Another desktop, or none: what was seen belongs to the last one.
  useEffect(() => {
    seen.current = null;
  }, [pairingId]);

  useEffect(() => {
    // A dropped connection keeps what was seen: a session that changed while
    // it was down is news on reconnecting, if the app is still out of view.
    if (!pairingId || !connection.connected) return;
    const sessions = connection.catalog.sessions;
    const before = seen.current;
    seen.current = new Map(
      sessions.map((session) => [
        session.id,
        { busy: session.busy, waiting: session.waiting },
      ]),
    );
    if (!before) return;
    // In the foreground the app itself shows what changed.
    if (AppState.currentState === "active") return;
    const preferences = current.current;
    for (const session of sessions) {
      const last = before.get(session.id);
      if (!last) continue;
      const category: NotificationCategory | null =
        session.waiting && session.waiting !== last.waiting
          ? "agentInput"
          : last.busy && !session.busy && !session.waiting
            ? "agentFinished"
            : null;
      if (!category || !preferences.enabled(category)) continue;
      // Plan 1.5: the lock screen shows no session or project name, and the
      // payload only opaque ids. One per session, replacing the last.
      void Notifications.scheduleNotificationAsync({
        identifier: `session-${pairingId}-${session.id}`,
        content: {
          title: "Ante",
          body:
            category === "agentFinished"
              ? "A session finished"
              : "A session needs you",
          data: {
            pairingId,
            projectId: session.projectId,
            sessionId: session.id,
          } satisfies Data,
        },
        trigger: Platform.OS === "android" ? { channelId: SESSION_CHANNEL } : null,
      });
    }
  }, [pairingId, connection.connected, connection.catalog]);

  // A tap opens the session or Ante, the app's last one too if it launched it.
  const response = Notifications.useLastNotificationResponse();
  const handled = useRef<typeof response>(null);
  useEffect(() => {
    if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER ||
        response === handled.current) return;
    // Clearing is async; do not reconsider this tap if the pairing changes.
    handled.current = response;
    const data = response.notification.request.content.data as
      Target | undefined;
    void Notifications.clearLastNotificationResponseAsync();
    // An operator-link alert carries no ids: it opens the attention list.
    if (data?.attention) {
      router.push("/attention");
      return;
    }
    // Legacy targeted alerts have no verifiable origin.
    if (!pairingId || data?.pairingId !== pairingId) return;
    // An Ante's habit run names its session too: that opens as the sheet a
    // Ante's sessions do, in whichever project, picked for the phone or not.
    const anteId = anteForAlert(data);
    if (anteId && data?.projectId && data.sessionId) {
      router.push({
        pathname: "/session",
        params: { projectId: data.projectId, sessionId: data.sessionId },
      });
      return;
    }
    if (anteId) {
      router.push({ pathname: "/ante/[anteId]", params: { anteId } });
      return;
    }
    if (!data?.projectId || !data.sessionId) return;
    router.push({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: data.projectId, sessionId: data.sessionId },
    });
  }, [response, pairingId]);

  return null;
}

/** Whether notifications are turned off for the app; checked again each
 *  time the app comes back from system settings. */
export function useNotificationsBlocked() {
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const check = () =>
      void Notifications.getPermissionsAsync().then((settings) =>
        setBlocked(settings.status === "denied" && !settings.canAskAgain),
      );
    check();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => subscription.remove();
  }, []);
  return blocked;
}
