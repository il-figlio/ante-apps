import { invoke } from "@tauri-apps/api/core";
import type { HarnessId } from "./session";

export const REMINDERS_CHANGED = "ante-desktop:reminders-changed";
export const REMINDER_OPEN = "ante-desktop:reminder-open";

/**
 * Stands in for the time of a reminder that waits for the chat to reply or to
 * need the person. Not a real time, so show it with `reminderLabel`.
 */
export const ON_REPLY_DUE_AT = Number.MAX_SAFE_INTEGER;

export type SessionReminder = {
  sessionId: string;
  dueAt: number;
  firedAt: number | null;
  title: string;
  harness: HarnessId;
  cwd: string;
  /** Waits for a reply; `dueAt` is `ON_REPLY_DUE_AT`. */
  onReply?: boolean;
};

export type ReminderTarget = Pick<SessionReminder, "sessionId" | "dueAt">;

export function reminderTime(preset: string, now = new Date()): number | null {
  if (preset === "reminder:on-reply") return ON_REPLY_DUE_AT;
  if (preset === "reminder:1h") return now.getTime() + 60 * 60 * 1000;
  if (preset === "reminder:3h") return now.getTime() + 3 * 60 * 60 * 1000;
  const date = new Date(now);
  if (preset === "reminder:evening") {
    date.setHours(18, 0, 0, 0);
  } else if (preset === "reminder:tomorrow") {
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
  } else if (preset === "reminder:next-week") {
    date.setDate(date.getDate() + ((8 - date.getDay()) % 7 || 7));
    date.setHours(9, 0, 0, 0);
  } else {
    return null;
  }
  return date.getTime() > now.getTime() ? date.getTime() : null;
}

export function formatReminderTime(dueAt: number): string {
  return new Date(dueAt).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** When a reminder comes, in words. */
export function reminderLabel(
  reminder: Pick<SessionReminder, "dueAt" | "onReply">,
): string {
  return reminder.onReply || reminder.dueAt === ON_REPLY_DUE_AT
    ? "When it replies or needs you"
    : formatReminderTime(reminder.dueAt);
}

export function listReminders(): Promise<SessionReminder[]> {
  return invoke("reminder_list");
}

export function setReminders(
  sessionIds: readonly string[],
  dueAt: number,
): Promise<void> {
  return invoke("reminder_set", { sessionIds, dueAt });
}

/** Replaces a timed reminder; `setReminders` replaces one of these. */
export function setRemindersOnReply(
  sessionIds: readonly string[],
): Promise<void> {
  return invoke("reminder_set_on_reply", { sessionIds });
}

/**
 * The chat replied or needs the person, so a reminder that waits for it is due.
 * False when none was waiting, such as when another window was first.
 */
export function fireReminderOnReply(sessionId: string): Promise<boolean> {
  return invoke("reminder_fire_on_reply", { sessionId });
}

export function clearReminders(
  sessionIds: readonly string[],
  expectedDueAt?: number,
): Promise<void> {
  return invoke("reminder_clear", {
    sessionIds,
    expectedDueAt: expectedDueAt ?? null,
  });
}
