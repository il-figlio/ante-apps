// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setHabitRunning, type Habit } from "../model/anteHabits";
import { habitActions, HabitsList, type HabitActions } from "./AnteHabits";

const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
const updateHabits = vi.hoisted(() => vi.fn(async (_id: string, _edit: (habits: unknown[]) => unknown) => undefined));
vi.mock("../model/anteHabits", async (real) => ({ ...(await real<object>()), updateHabits }));
const message = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message }));

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 12, 12, 0));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const at = (hour: number, day = 12) => new Date(2026, 9, day, hour).getTime();
const habit = (id: string, extra: Partial<Habit>): Habit =>
  ({
    id,
    name: id,
    instructions: "",
    schedule: { scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 },
    enabled: true,
    createdAt: 0,
    nextRunAt: at(9, 13),
    ...extra,
  }) as Habit;

it("separates what is still to come today from what ran and the rest", () => {
  const actions = {} as HabitActions;
  act(() =>
    root.render(
      createElement(HabitsList, {
        habits: [
          habit("Weekly report", { nextRunAt: at(9, 16) }),
          habit("Evening digest", { nextRunAt: at(18) }),
          habit("Morning digest", { lastRunAt: at(8) }),
          habit("Paused", { enabled: false, nextRunAt: at(9, 14) }),
        ],
        actions,
        onOpen: () => {},
      }),
    ),
  );
  const groups = [...container.querySelectorAll("section")].map((section) => [
    section.getAttribute("aria-label"),
    [...section.querySelectorAll("li")].map(
      (row) =>
        row.textContent?.match(
          /Weekly report|Evening digest|Morning digest|Paused/,
        )?.[0],
    ),
  ]);
  expect(groups).toEqual([
    ["Up next today", ["Evening digest"]],
    ["Done today", ["Morning digest"]],
    ["Later", ["Weekly report", "Paused"]],
  ]);
});

it("asks before a habit is removed, and says when it is running", async () => {
  const digest = habit("Evening digest", { nextRunAt: at(18) });
  act(() => root.render(createElement(HabitsList, { habits: [digest], actions: habitActions("a"), onOpen: () => {} })));
  const remove = () => act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove"]')!.click());
  ask.mockResolvedValueOnce(false);
  await remove();
  expect(updateHabits).not.toHaveBeenCalled();
  expect(ask.mock.calls[0][0]).toContain("“Evening digest”");
  expect(ask.mock.calls[0][0]).not.toContain("running");
  act(() => setHabitRunning(digest.id, Date.now()));
  await remove();
  expect(ask.mock.calls[1][0]).toContain("It is running now.");
  expect(updateHabits.mock.calls[0][1]([digest, habit("Other", {})])).toMatchObject({ habits: [{ id: "Other" }] });
  act(() => setHabitRunning(digest.id));
});

it("removes the habit that was asked about, and asks again when it was edited meanwhile", async () => {
  const shown = habit("Evening digest", { nextRunAt: at(18), instructions: "sum up" });
  let saved: Habit[] = [shown, habit("Other", {})];
  const kept = () => saved.map((each) => each.id);
  updateHabits.mockReset().mockImplementation(async (_id, edit) => {
    const next = edit(saved) as { habits: Habit[]; result: undefined };
    saved = next.habits;
    return next.result;
  });
  const { remove } = habitActions("a");
  ask.mockReset();
  // An agent rewrites it while the question is open.
  ask.mockImplementationOnce(async () => {
    saved = [{ ...shown, instructions: "sum up and send" }, saved[1]];
    return true;
  });
  ask.mockResolvedValueOnce(false);
  expect(await remove(shown)).toBe(false);
  expect(kept()).toEqual(["Evening digest", "Other"]);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask.mock.calls[0][0]).not.toContain("meanwhile");
  expect(ask.mock.calls[1][0]).toContain("It changed meanwhile, and is shown as it is now. Remove the habit “Evening digest”");

  // The second question is about the new one.
  ask.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  expect(await remove(shown)).toBe(true);
  expect(kept()).toEqual(["Other"]);
  // Gone already is what was asked for.
  ask.mockResolvedValueOnce(true);
  expect(await remove(shown)).toBe(true);
});

it("does not take a run for an edit of the habit", async () => {
  const shown = habit("Evening digest", { nextRunAt: at(18) });
  let saved: Habit[] = [{ ...shown, nextRunAt: at(18, 13), lastRunAt: at(12), lastOutcome: "quiet", runRequested: true, runs: [{ at: at(12), durationMs: 1, outcome: "quiet" }] }];
  updateHabits.mockReset().mockImplementation(async (_id, edit) => {
    saved = (edit(saved) as { habits: Habit[] }).habits;
    return undefined;
  });
  ask.mockReset().mockResolvedValue(true);
  expect(await habitActions("a").remove(shown)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(saved).toEqual([]);
});

it("says so when a habit could not be removed, and that it stays", async () => {
  updateHabits.mockReset().mockRejectedValue(new Error("disk full"));
  ask.mockReset().mockResolvedValue(true);
  expect(await habitActions("a").remove(habit("Evening digest", {}))).toBe(false);
  expect(message).toHaveBeenCalledWith("disk full", expect.objectContaining({ title: "The habit was not changed" }));
});
