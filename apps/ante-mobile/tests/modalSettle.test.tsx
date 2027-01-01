import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MODAL_SETTLE_MS, useSettledAfter } from "@/features/connection/modalSettle";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seen = false;
function Probe({ blocked }: { blocked: boolean }) {
  seen = useSettledAfter(blocked);
  return null;
}
let root: ReturnType<typeof createRoot>;
const render = (blocked: boolean) => act(async () => root.render(<Probe blocked={blocked} />));
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("is false while blocked, however long, and for a moment after", async () => {
  await render(true);
  await wait(10_000);
  expect(seen).toBe(false);
  await render(false);
  expect(seen).toBe(false);
  await wait(MODAL_SETTLE_MS - 1);
  expect(seen).toBe(false);
  await wait(1);
  expect(seen).toBe(true);
});

it("drops at once when blocked again, and restarts the wait", async () => {
  await render(false);
  await wait(MODAL_SETTLE_MS);
  expect(seen).toBe(true);
  await render(true);
  expect(seen).toBe(false);
  await render(false);
  await wait(MODAL_SETTLE_MS - 1);
  expect(seen).toBe(false);
  await wait(1);
  expect(seen).toBe(true);
});
