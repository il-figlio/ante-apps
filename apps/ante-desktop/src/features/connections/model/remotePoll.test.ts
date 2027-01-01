import { expect, it } from "vitest";
import { remotePollDelay } from "./remotePoll";

const state = { failed: 0, busy: false, needsInput: false, visible: true };

it("polls a visible chat as often as before", () => {
  expect(remotePollDelay({ ...state, busy: true })).toBe(750);
  expect(remotePollDelay({ ...state, busy: true, needsInput: true })).toBe(750);
  expect(remotePollDelay(state)).toBe(3_000);
});

it("polls a hidden chat less, but finds a question within two seconds while it works", () => {
  const hidden = { ...state, visible: false };
  expect(remotePollDelay({ ...hidden, busy: true })).toBe(2_000);
  expect(remotePollDelay({ ...hidden, busy: true, needsInput: true })).toBe(
    5_000,
  );
  expect(remotePollDelay({ ...hidden, needsInput: true })).toBe(5_000);
  expect(remotePollDelay(hidden)).toBe(10_000);
});

it("backs off after failures, seen or not", () => {
  for (const visible of [true, false])
    expect(
      [1, 2, 3, 4, 9].map((failed) =>
        remotePollDelay({ ...state, busy: true, visible, failed }),
      ),
    ).toEqual([1_500, 3_000, 6_000, 10_000, 10_000]);
});
