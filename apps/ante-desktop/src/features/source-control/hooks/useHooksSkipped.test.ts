// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const events = vi.hoisted(() => ({
  send: undefined as ((event: { payload: { cwd: string } }) => void) | undefined,
  stop: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: typeof events.send) => {
    if (name === "ante-desktop:git-hooks-skipped") events.send = handler;
    return events.stop;
  }),
}));

import { HOOKS_SKIPPED_NOTE, useHooksSkipped } from "./useHooksSkipped";

it("shows the note for this project only, and stops listening", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const Note = ({ cwd }: { cwd: string }) =>
    createElement("p", null, useHooksSkipped(cwd));
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Note, { cwd: "/tmp/a" })));
  act(() => events.send?.({ payload: { cwd: "/tmp/b" } }));
  expect(host.textContent).toBe("");
  act(() => events.send?.({ payload: { cwd: "/tmp/a" } }));
  expect(host.textContent).toBe(HOOKS_SKIPPED_NOTE);
  await act(async () => root.render(createElement(Note, { cwd: "/tmp/b" })));
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
  expect(events.stop).toHaveBeenCalledTimes(2);
});
