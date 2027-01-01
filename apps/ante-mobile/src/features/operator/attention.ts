import type { NotificationCategory } from "@/features/settings/notifications";

import type { AttentionItem, AttentionKind } from "./operatorClient";

/** What the lock screen says for each kind: a label only, never a name or title. */
export const KIND_LABEL: Record<AttentionKind, string> = {
  "needs-you": "Needs you",
  finished: "Finished",
  error: "Error",
  info: "Update",
  approval: "Approval needed",
};

export const alertBody = (kind: AttentionKind) => KIND_LABEL[kind];

export const unacked = (items: readonly AttentionItem[]) => items.filter((item) => item.ackedAt === undefined);
export const unackedCount = (items: readonly AttentionItem[]) => unacked(items).length;

/** Newest first, one per id; a later copy of an id (say, now acked) replaces the earlier. */
export function mergeItems(
  previous: readonly AttentionItem[],
  incoming: readonly AttentionItem[],
): AttentionItem[] {
  const byId = new Map(previous.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function markAcked(items: readonly AttentionItem[], id: string, at = Date.now()): AttentionItem[] {
  return items.map((item) => (item.id === id && item.ackedAt === undefined ? { ...item, ackedAt: at } : item));
}

/** Items the phone acked (id to when) that a list asked for before the desktop confirmed it cannot know of: they stay acked. */
export function keepAcked(items: readonly AttentionItem[], acked: ReadonlyMap<string, number>): AttentionItem[] {
  return items.map((item) => {
    const at = acked.get(item.id);
    return at !== undefined && item.ackedAt === undefined ? { ...item, ackedAt: at } : item;
  });
}

/** Where a tap on an item goes. */
export type AttentionTarget =
  | { kind: "approvals" }
  | { kind: "session"; projectId: string; sessionId: string }
  | { kind: "ante"; anteId: string }
  | { kind: "none" };

export function targetOf(item: AttentionItem): AttentionTarget {
  if (item.approvalId || item.kind === "approval") return { kind: "approvals" };
  if (item.sessionId && item.projectId)
    return { kind: "session", projectId: item.projectId, sessionId: item.sessionId };
  if (item.anteId) return { kind: "ante", anteId: item.anteId };
  return { kind: "none" };
}

/** Same notification categories as session alerts, so the existing switches apply. */
export const categoryOf = (kind: AttentionKind): NotificationCategory =>
  kind === "finished" ? "agentFinished" : "agentInput";

export type AlertPlan = {
  alerts: AttentionItem[];
  notified: Set<string>;
  /** Unacked items that arrived while the app was in front and have not alerted yet. */
  pending: Map<string, AttentionItem>;
};

/**
 * Which items deserve a local alert now. `notified` holds every id already
 * alerted or seen as a baseline, so each item alerts at most once. The first
 * list (`baseline`) is only remembered: it is old news, as the cached
 * workspace is for sessions. Only unacked items alert, and only while the app
 * is out of view. An item that arrives while the app is in front is kept in
 * `pending` (the poll never sends it again), and alerts once when the app
 * goes to the background (`flushPending`), unless it was acked by then.
 */
export function planAlerts(input: {
  items: readonly AttentionItem[];
  notified: ReadonlySet<string>;
  pending?: ReadonlyMap<string, AttentionItem>;
  baseline: boolean;
  away: boolean;
  enabled: (category: NotificationCategory) => boolean;
}): AlertPlan {
  const notified = new Set(input.notified);
  const pending = new Map(input.pending);
  const alerts: AttentionItem[] = [];
  for (const item of input.items) {
    if (notified.has(item.id)) {
      pending.delete(item.id);
      continue;
    }
    if (item.ackedAt !== undefined) {
      notified.add(item.id);
      pending.delete(item.id);
      continue;
    }
    if (input.baseline) {
      notified.add(item.id);
      continue;
    }
    // In front of the user the app shows it; it waits for the app to leave.
    if (!input.away) {
      pending.set(item.id, item);
      continue;
    }
    notified.add(item.id);
    pending.delete(item.id);
    if (input.enabled(categoryOf(item.kind))) alerts.push(item);
  }
  if (input.away) {
    const flushed = flushPending({ pending, notified, live: undefined, enabled: input.enabled });
    alerts.push(...flushed.alerts);
    return { alerts, notified: flushed.notified, pending: flushed.pending };
  }
  return { alerts, notified, pending };
}

/**
 * The app has gone to the background: alert, once, every pending item that is
 * still unacked. `live` is the ids still unacked on the phone now (all, when
 * omitted).
 */
export function flushPending(input: {
  pending: ReadonlyMap<string, AttentionItem>;
  notified: ReadonlySet<string>;
  live?: ReadonlySet<string>;
  enabled: (category: NotificationCategory) => boolean;
}): AlertPlan {
  const notified = new Set(input.notified);
  const alerts: AttentionItem[] = [];
  for (const [id, item] of input.pending) {
    if (notified.has(id)) continue;
    if (item.ackedAt !== undefined || (input.live && !input.live.has(id))) {
      notified.add(id);
      continue;
    }
    notified.add(id);
    if (input.enabled(categoryOf(item.kind))) alerts.push(item);
  }
  return { alerts, notified, pending: new Map() };
}
