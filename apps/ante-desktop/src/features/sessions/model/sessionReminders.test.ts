import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { sessionReminderPresets } from "../ui/sessionReminderPresets";
import {
  fireReminderOnReply,
  formatReminderTime,
  ON_REPLY_DUE_AT,
  reminderLabel,
  reminderTime,
  setRemindersOnReply,
} from "./sessionReminders";

beforeEach(() => {
  invoke.mockReset();
});

describe("reminder presets", () => {
  it("uses elapsed hours across midnight", () => {
    const now = new Date(2026, 8, 11, 23, 45);
    expect(reminderTime("reminder:1h", now)).toBe(
      new Date(2026, 8, 12, 0, 45).getTime(),
    );
    expect(reminderTime("reminder:3h", now)).toBe(now.getTime() + 10_800_000);
  });

  it("never schedules this evening in the past", () => {
    expect(
      reminderTime("reminder:evening", new Date(2026, 8, 11, 17, 59)),
    ).toBe(new Date(2026, 8, 11, 18).getTime());
    expect(
      reminderTime("reminder:evening", new Date(2026, 8, 11, 18)),
    ).toBeNull();
    expect(
      reminderTime("reminder:evening", new Date(2026, 8, 11, 23)),
    ).toBeNull();
  });

  it("uses local 9am tomorrow across a year boundary", () => {
    expect(reminderTime("reminder:tomorrow", new Date(2026, 11, 31, 21))).toBe(
      new Date(2027, 0, 1, 9).getTime(),
    );
  });

  it.each([
    [11, 14], // Friday -> Monday
    [13, 14], // Sunday -> Monday
    [14, 21], // Monday -> next Monday, even before 9am
  ])("chooses next Monday from September %i", (day, monday) => {
    expect(reminderTime("reminder:next-week", new Date(2026, 8, day, 8))).toBe(
      new Date(2026, 8, monday, 9).getTime(),
    );
  });

  it("rejects unknown and cancel actions", () => {
    expect(reminderTime("reminder:cancel")).toBeNull();
    expect(reminderTime("unknown")).toBeNull();
  });
});

describe("reminders that wait for a reply", () => {
  it("stands for a time later than any other", () => {
    expect(reminderTime("reminder:on-reply")).toBe(ON_REPLY_DUE_AT);
    expect(ON_REPLY_DUE_AT).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("is named in words, never as a date", () => {
    const words = "When it replies or needs you";
    expect(reminderLabel({ dueAt: ON_REPLY_DUE_AT })).toBe(words);
    expect(reminderLabel({ dueAt: ON_REPLY_DUE_AT, onReply: true })).toBe(
      words,
    );
    const dueAt = new Date(2026, 8, 11, 18).getTime();
    expect(reminderLabel({ dueAt })).toBe(formatReminderTime(dueAt));
  });

  it("calls its own commands", async () => {
    invoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce(true);
    await setRemindersOnReply(["a", "b"]);
    expect(await fireReminderOnReply("a")).toBe(true);
    expect(invoke.mock.calls).toEqual([
      ["reminder_set_on_reply", { sessionIds: ["a", "b"] }],
      ["reminder_fire_on_reply", { sessionId: "a" }],
    ]);
  });

  it("comes first in the menu, and only when asked for", () => {
    const now = new Date(2026, 8, 11, 8);
    const timed = sessionReminderPresets(now);
    expect(timed.map((item) => item.id)).not.toContain("reminder:on-reply");
    expect(sessionReminderPresets(now, { onReply: true })).toEqual([
      {
        kind: "item",
        id: "reminder:on-reply",
        label: "When it replies or needs me",
      },
      ...timed,
    ]);
  });
});
