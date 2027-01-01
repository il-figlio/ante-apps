// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLiveFeed } from "./useLiveFeed";

let container: HTMLDivElement;
let root: Root;
const load = vi.fn(async () => ({ data: 1, fetchedAt: Date.now() }));

function Probe() {
  useLiveFeed(load, "k", 5000);
  return null;
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  load.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setHidden(false);
  vi.useRealTimers();
});

it("loads nothing while hidden and exactly once on return", async () => {
  await act(async () => root.render(createElement(Probe)));
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => setHidden(true));
  await act(async () => void vi.advanceTimersByTime(60_000));
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => setHidden(false));
  expect(load).toHaveBeenCalledTimes(2);
});
