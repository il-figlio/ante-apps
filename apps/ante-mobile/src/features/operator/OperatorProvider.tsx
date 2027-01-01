import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState, Platform } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { startRefreshLoop } from "@/features/connection/refreshLoop";
import * as Notifications from "@/features/notifications/localNotifications";
import { useNotificationPreferences } from "@/features/settings/notifications";

import { alertBody, flushPending, keepAcked, markAcked, mergeItems, planAlerts, unackedCount } from "./attention";
import {
  createOperatorClient,
  isTailscaleError,
  operatorAvailability,
  type AttentionItem,
  type ChiefInfo,
  type OperatorAvailability,
  type OperatorClient,
} from "./operatorClient";
import { clientInfo } from "@/features/connection/compat";
import { approvalHost, type ApprovalHost } from "./approvalHost";

export type OperatorState = {
  availability: OperatorAvailability;
  /** Whether the host is a Box, and whether its requests can be approved here. */
  host: ApprovalHost;
  /** Asks the host itself, for the moment before an approval is sent. */
  checkHost: () => Promise<ApprovalHost>;
  /** The desktop refused for want of Tailscale on the phone's connection. */
  tailscale: boolean;
  chief: ChiefInfo | null;
  items: AttentionItem[];
  unacked: number;
  /** The last poll left older items on the desktop (more than one poll returns). */
  hasMore: boolean;
  client: OperatorClient | null;
  ack: (id: string) => Promise<void>;
  refresh: () => Promise<void>;
};

const NONE: OperatorState = {
  availability: { chief: false, attention: false, approvals: false, any: false },
  host: approvalHost(null),
  checkHost: async () => approvalHost(null),
  tailscale: false,
  chief: null,
  items: [],
  unacked: 0,
  hasMore: false,
  client: null,
  ack: async () => {},
  refresh: async () => {},
};
const Context = createContext<OperatorState>(NONE);

export function useOperator(): OperatorState {
  return use(Context);
}

const SESSION_CHANNEL = "sessions";

/**
 * The operator link's state for the screens: the chief, the attention feed
 * (polled with `since` on the same refresh loop the workspace uses) and local
 * alerts. A desktop that does not advertise the capabilities is never asked.
 */
export function OperatorProvider({ children }: { children: ReactNode }) {
  const connection = useConnection();
  const preferences = useNotificationPreferences();
  const availability = operatorAvailability(connection.catalog);
  const { chief: hasChief, attention: hasAttention, approvals: hasApprovals } = availability;
  const desktop = connection.pairing?.desktop;
  const { box, needsUpdate, checking } = approvalHost(connection.catalog, desktop, connection.reported);
  const { command } = connection;
  const checkHost = useCallback(
    async () => approvalHost(await command<object>("workspace.list", { client: clientInfo() }), desktop),
    [command, desktop],
  );
  const [tailscale, setTailscale] = useState(false);
  const [chief, setChief] = useState<ChiefInfo | null>(null);
  const [items, setItems] = useState<AttentionItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const itemsRef = useRef<AttentionItem[]>([]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const pendingAlerts = useRef<Map<string, AttentionItem>>(new Map());
  // The desktop refused for want of Tailscale: no operator method is polled
  // until the connection or the app's foreground state changes.
  const refusedRef = useRef(false);
  const seenConnected = useRef<boolean | null>(null);
  const enabled = useRef(preferences.enabled);
  useEffect(() => {
    enabled.current = preferences.enabled;
  });
  const client = useMemo(() => createOperatorClient(connection.command), [connection.command]);
  const since = useRef<number | undefined>(undefined);
  const notified = useRef<Set<string> | null>(null);
  const polling = useRef(false);
  const wantFull = useRef(true);
  // The phone's acks: when each was made and, once the desktop accepted it, its place in
  // `ackCount`. A list asked for before that acceptance could undo it, so it is kept over the list.
  const acks = useRef(new Map<string, { at: number; accepted?: number }>());
  const ackCount = useRef(0);
  const paired = connection.pairing?.desktop.deviceId ?? null;
  const connected = connection.connected;

  // The provider sits under WorkspaceProvider, keyed by the paired desktop, so
  // another desktop remounts it and nothing seen belongs to the last one.
  const poll = useCallback(async () => {
    if (polling.current) return;
    // A new connection may be on Tailscale where the last was not: ask again.
    if (seenConnected.current !== connected) {
      seenConnected.current = connected;
      refusedRef.current = false;
    }
    if (!connected || refusedRef.current) return;
    polling.current = true;
    try {
      let refused = false;
      let reached = false;
      if (hasChief && !chief) {
        try {
          setChief(await client.chiefInfo());
          reached = true;
        } catch (reason) {
          refused ||= isTailscaleError(reason);
        }
      }
      if (hasAttention) {
        try {
          const full = wantFull.current;
          const asked = ackCount.current;
          // Taken as it is asked for: a full list wanted while this one is on its way is the next one.
          wantFull.current = false;
          let list;
          try {
            list = await client.attentionList(full ? undefined : since.current);
          } catch (reason) {
            wantFull.current ||= full;
            throw reason;
          }
          since.current = list.now;
          reached = true;
          const kept = new Map<string, number>();
          for (const [id, ack] of acks.current) {
            if (ack.accepted === undefined || ack.accepted > asked) kept.set(id, ack.at);
            // This list was asked for after the desktop accepted the ack: its word stands.
            else acks.current.delete(id);
          }
          const listed = keepAcked(list.items, kept);
          setItems((previous) => (full ? mergeItems([], listed) : mergeItems(previous, listed)));
          setHasMore(list.hasMore);
          const plan = planAlerts({
            items: listed,
            notified: notified.current ?? new Set(),
            pending: pendingAlerts.current,
            baseline: notified.current === null,
            away: AppState.currentState !== "active",
            enabled: (category) => enabled.current(category),
          });
          notified.current = plan.notified;
          pendingAlerts.current = plan.pending;
          for (const item of plan.alerts) {
            // The lock screen shows the kind only, never a title or a name; one
            // per item, so a repeat replaces rather than stacks.
            void Notifications.scheduleNotificationAsync({
              identifier: `attention-${item.id}`,
              content: { title: "Ante", body: alertBody(item.kind), data: { attention: true } },
              trigger: Platform.OS === "android" ? { channelId: SESSION_CHANNEL } : null,
            }).catch(() => {});
          }
        } catch (reason) {
          refused ||= isTailscaleError(reason);
        }
      }
      if (refused) {
        refusedRef.current = true;
        setTailscale(true);
      } else if (reached) setTailscale(false);
    } finally {
      polling.current = false;
    }
  }, [client, connected, hasAttention, hasChief, chief]);

  useEffect(() => {
    if (!paired || !(hasChief || hasAttention)) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        wantFull.current = true;
        // One fresh try per return to the app; the refusal is audited once a minute at most.
        refusedRef.current = false;
        return;
      }
      // Leaving the app: whatever arrived while it was open and is still
      // unacked alerts now, once (the poll never sends it again).
      const live = new Set(itemsRef.current.filter((item) => item.ackedAt === undefined).map((item) => item.id));
      const plan = flushPending({
        pending: pendingAlerts.current,
        notified: notified.current ?? new Set(),
        live,
        enabled: (category) => enabled.current(category),
      });
      notified.current = plan.notified;
      pendingAlerts.current = plan.pending;
      for (const item of plan.alerts) {
        void Notifications.scheduleNotificationAsync({
          identifier: `attention-${item.id}`,
          content: { title: "Ante", body: alertBody(item.kind), data: { attention: true } },
          trigger: Platform.OS === "android" ? { channelId: SESSION_CHANNEL } : null,
        }).catch(() => {});
      }
    });
    const stop = startRefreshLoop(poll, AppState);
    return () => {
      stop();
      subscription.remove();
    };
  }, [paired, hasChief, hasAttention, poll]);

  const ack = useCallback(
    async (id: string) => {
      const at = Date.now();
      setItems((previous) => markAcked(previous, id, at));
      acks.current.set(id, { at });
      try {
        await client.attentionAck(id);
        acks.current.set(id, { at, accepted: ++ackCount.current });
      } catch (reason) {
        // Not acknowledged: unread again, unless something newer marked it meanwhile.
        if (acks.current.get(id)?.at === at) {
          acks.current.delete(id);
          setItems((previous) => previous.map((item) => (item.id === id && item.ackedAt === at ? { ...item, ackedAt: undefined } : item)));
        }
        wantFull.current = true;
        throw reason;
      }
    },
    [client],
  );

  const value = useMemo<OperatorState>(
    () => ({
      availability: { chief: hasChief, attention: hasAttention, approvals: hasApprovals, any: hasChief || hasAttention || hasApprovals },
      host: { box, needsUpdate, checking },
      checkHost,
      tailscale,
      chief,
      items,
      unacked: unackedCount(items),
      hasMore,
      client: hasChief || hasAttention || hasApprovals ? client : null,
      ack,
      refresh: poll,
    }),
    [hasChief, hasAttention, hasApprovals, box, needsUpdate, checking, checkHost, tailscale, chief, items, hasMore, client, ack, poll],
  );
  return <Context value={value}>{children}</Context>;
}
