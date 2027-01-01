// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { handleRemindersFired, ITEM_REMINDER_EVENT, REMINDERS_FIRED_EVENT, useItemReminders } from "./itemReminders";
import { NOTES_CHANGED_EVENT } from "./notes";

const mainWindow = vi.hoisted(() => ({ main: true }));
vi.mock("../../platform/tauri/mainWindow", () => ({ isMainWindow: () => mainWindow.main }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("../settings/model/sounds", () => ({
  loadSoundsEnabled: () => true,
  SOUNDS_CHANGE_EVENT: "ante-desktop:sounds-change",
}));
const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  }),
}));

const fired = (id: string, title: string) => ({
  id,
  slug: id,
  title,
  body: "",
  tags: [],
  slugPending: false,
  createdAt: 1,
  updatedAt: 1,
  kind: "todo",
  remindAt: 5,
});

beforeEach(() => {
  invoke.mockReset();
  listeners.clear();
  mainWindow.main = true;
});

it("never notifies or claims from the webview: Rust owns firing", async () => {
  invoke.mockResolvedValue(undefined);
  const unmount = await mountReminders();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const commands = invoke.mock.calls.map(([command]) => command);
  expect(commands).toEqual(["schedule_configure"]);
  expect(commands).not.toContain("items_due");
  expect(commands).not.toContain("show_notification");
  expect(commands).not.toContain("items_mark_reminded");
  await unmount();
});

it("refreshes Notes and tells the UI when the scheduler fires", async () => {
  invoke.mockResolvedValue(undefined);
  const changed = vi.fn();
  const reminded = vi.fn();
  window.addEventListener(NOTES_CHANGED_EVENT, changed);
  window.addEventListener(ITEM_REMINDER_EVENT, reminded);
  const unmount = await mountReminders();
  await new Promise((resolve) => setTimeout(resolve, 0));
  changed.mockClear();
  listeners.get(REMINDERS_FIRED_EVENT)!({ payload: [fired("a", "Call Sam")] });
  expect(changed).toHaveBeenCalled();
  expect(reminded).toHaveBeenCalledTimes(1);
  expect(handleRemindersFired([])).toEqual([]);
  await unmount();
  window.removeEventListener(NOTES_CHANGED_EVENT, changed);
  window.removeEventListener(ITEM_REMINDER_EVENT, reminded);
});

async function mountReminders() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const Probe = () => {
    useItemReminders();
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  return () => act(async () => root.unmount());
}

it("only the main window reports the sound preference, every window listens", async () => {
  invoke.mockResolvedValue(undefined);
  mainWindow.main = false;
  const unmount = await mountReminders();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(invoke).not.toHaveBeenCalled();
  expect(listeners.has(REMINDERS_FIRED_EVENT)).toBe(true);
  await unmount();
  expect(listeners.has(REMINDERS_FIRED_EVENT)).toBe(false);
});
