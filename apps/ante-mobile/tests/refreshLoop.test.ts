import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  ACTIVE_POLL_MS,
  AWAY_POLL_MS,
  startRefreshLoop,
} from "@/features/connection/refreshLoop";

type State = "active" | "inactive" | "background";
const app = {
  currentState: "active" as State,
  listener: undefined as ((state: State) => void) | undefined,
  remove: vi.fn(),
  addEventListener(_type: "change", listener: (state: State) => void) {
    this.listener = listener;
    return { remove: this.remove };
  },
};
const go = (state: State) => {
  app.currentState = state;
  app.listener?.(state);
};

beforeEach(() => {
  vi.useFakeTimers();
  app.currentState = "active";
  app.listener = undefined;
  app.remove.mockReset();
});
afterEach(() => vi.useRealTimers());

it("polls at once, then every few seconds while the app is in view", async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const stop = startRefreshLoop(refresh, app);
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});

it("keeps polling, more slowly, after the app goes to the background", async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const stop = startRefreshLoop(refresh, app);
  await vi.advanceTimersByTimeAsync(0);
  go("background");
  // Leaving the screen asks once more, to catch what the last poll missed.
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS); // the timer set while active
  const before = refresh.mock.calls.length;
  await vi.advanceTimersByTimeAsync(AWAY_POLL_MS * 3);
  expect(refresh.mock.calls.length - before).toBeGreaterThanOrEqual(3);
  stop();
});

it("polls while inactive too, and asks again on coming back", async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const stop = startRefreshLoop(refresh, app);
  await vi.advanceTimersByTimeAsync(0);
  go("inactive");
  await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS + AWAY_POLL_MS);
  const away = refresh.mock.calls.length;
  expect(away).toBeGreaterThan(2);
  go("active");
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(away + 1);
  stop();
});

it("stops for good, timer and listener both", async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const stop = startRefreshLoop(refresh, app);
  await vi.advanceTimersByTimeAsync(0);
  stop();
  const calls = refresh.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(calls);
  expect(app.remove).toHaveBeenCalledOnce();
});
