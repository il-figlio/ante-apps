import { describe, expect, it } from "vitest";
import {
  LOAD_STALL_MS,
  freshLoadWatch,
  stepLoadWatch,
  type LoadWatch,
} from "./previewLoadWatch";

const run = (
  state: LoadWatch,
  steps: Array<{ at: number; loading: boolean; nav?: number; open?: boolean }>,
) => {
  const actions: string[] = [];
  for (const step of steps) {
    const { next, action } = stepLoadWatch(state, {
      nav: step.nav ?? 1,
      open: step.open ?? true,
      loading: step.loading,
      now: step.at,
    });
    state = next;
    actions.push(action);
  }
  return { state, actions };
};

describe("stepLoadWatch", () => {
  it("does nothing for a page that finishes loading", () => {
    const { actions, state } = run(freshLoadWatch(1), [
      { at: 0, loading: true },
      { at: 3_000, loading: true },
      { at: 4_000, loading: false },
    ]);
    expect(actions).toEqual(["none", "none", "none"]);
    expect(state.failed).toBe(false);
  });

  it("retries once after a stalled load, then reports a failure once", () => {
    const { actions, state } = run(freshLoadWatch(1), [
      { at: 0, loading: true },
      { at: LOAD_STALL_MS - 1, loading: true },
      { at: LOAD_STALL_MS, loading: true },
      { at: LOAD_STALL_MS + 5_000, loading: true },
      { at: 2 * LOAD_STALL_MS, loading: true },
      { at: 3 * LOAD_STALL_MS, loading: true },
    ]);
    expect(actions).toEqual(["none", "none", "retry", "none", "failed", "none"]);
    expect(state.failed).toBe(true);
  });

  it("a later successful load clears the failure, and a new request gets a fresh retry", () => {
    const stalled = run(freshLoadWatch(1), [
      { at: 0, loading: true },
      { at: LOAD_STALL_MS, loading: true },
      { at: 2 * LOAD_STALL_MS, loading: true },
    ]).state;
    expect(stalled.failed).toBe(true);
    const healed = run(stalled, [{ at: 3 * LOAD_STALL_MS, loading: false }]);
    expect(healed.state.failed).toBe(false);
    const next = run(stalled, [
      { at: 100_000, loading: true, nav: 2 },
      { at: 100_000 + LOAD_STALL_MS, loading: true, nav: 2 },
    ]);
    expect(next.actions).toEqual(["none", "retry"]);
  });

  it("resets when the pane closes", () => {
    const { state } = run(freshLoadWatch(1), [
      { at: 0, loading: true },
      { at: LOAD_STALL_MS, loading: true },
      { at: 5, loading: true, open: false },
    ]);
    expect(state).toEqual(freshLoadWatch(1));
  });
});
