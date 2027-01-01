import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearSaveFailure,
  flushFailedSaves,
  onSaveFailureChange,
  SAVE_RETRY_MS,
  saveFailure,
  startStreamCheckpoints,
  STREAM_CHECKPOINT_MS,
  trackedSave,
} from "./saveHealth";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  clearSaveFailure("s1");
  clearSaveFailure("s2");
  vi.useRealTimers();
});

it("reports a failing disk once, keeps retrying, and clears by itself", async () => {
  const notified = vi.fn();
  const stop = onSaveFailureChange(notified);
  let full = true;
  const save = vi.fn(async () => {
    if (full) throw new Error("disk full");
  });
  await Promise.all([trackedSave("s1", save), trackedSave("s2", save)]);
  await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS * 3);
  expect(saveFailure()).toBe("disk full");
  expect(save.mock.calls.length).toBe(8);
  expect(notified).toHaveBeenCalledTimes(1);

  full = false;
  await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS);
  expect(saveFailure()).toBeNull();
  expect(notified).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(SAVE_RETRY_MS * 5);
  expect(save.mock.calls.length).toBe(10);
  stop();
});

it("saves a running chat while its reply streams, and leaves idle ones alone", () => {
  const save = vi.fn();
  const running = { id: "a", busy: true };
  const stop = startStreamCheckpoints(() => [running, { id: "b", busy: false }], save);
  vi.advanceTimersByTime(STREAM_CHECKPOINT_MS * 3);
  expect(save.mock.calls).toEqual([[running], [running], [running]]);
  stop();
  vi.advanceTimersByTime(STREAM_CHECKPOINT_MS);
  expect(save).toHaveBeenCalledTimes(3);
});

it("tries once more before the window goes, and says what still is not saved", async () => {
  let full = true;
  const save = vi.fn(async () => {
    if (full) throw new Error("disk full");
  });
  await trackedSave("s1", save);
  await expect(flushFailedSaves()).rejects.toThrow("disk full");
  await flushFailedSaves((key) => key === "s1");
  expect(save).toHaveBeenCalledTimes(2);
  full = false;
  await flushFailedSaves();
  expect(saveFailure()).toBeNull();
});
