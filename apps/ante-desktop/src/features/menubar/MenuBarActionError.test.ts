// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MENU_BAR_ERROR_MS, MenuBarActionError } from "./MenuBarActionError";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows a failed menu bar action and dismisses it by button or timeout", async () => {
  vi.useFakeTimers();
  const onDismiss = vi.fn();
  const show = (message: string | null) =>
    act(async () => root.render(createElement(MenuBarActionError, { message, onDismiss })));
  await show(null);
  expect(document.querySelector('[aria-label="Menu bar action failed"]')).toBeNull();
  await show("“Nightly” is paused.");
  const alert = document.querySelector('[aria-label="Menu bar action failed"]');
  expect(alert?.textContent).toContain("“Nightly” is paused.");
  await act(async () => alert!.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
  expect(onDismiss).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTime(MENU_BAR_ERROR_MS));
  expect(onDismiss).toHaveBeenCalledTimes(2);
});
