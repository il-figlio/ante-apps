// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { giveInputBack, HOLD_LIMIT_MS, holdInput } from "./holdInput";

const root = () => document.getElementById("root")!;
const note = () => document.querySelector('[data-testid="saving-before-leaving"]');

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="root"><textarea></textarea></div><div role="alertdialog"><button>Deny</button></div>';
  return () => vi.useRealTimers();
});
afterEach(giveInputBack);

it("takes no input in the workspace, says why, and gives input and focus back", () => {
  const text = document.querySelector("textarea")!;
  text.focus();
  holdInput();
  expect(root().hasAttribute("inert")).toBe(true);
  expect(note()).toBeNull();
  vi.advanceTimersByTime(300);
  expect(note()?.textContent).toContain("saving");
  text.blur();
  giveInputBack();
  expect(root().hasAttribute("inert")).toBe(false);
  expect(note()).toBeNull();
  expect(document.activeElement).toBe(text);
});

it("leaves a dialog that is open or opens meanwhile answerable, and its focus alone", () => {
  document.querySelector("textarea")!.focus();
  holdInput();
  vi.advanceTimersByTime(300);
  const button = document.querySelector("button")!;
  expect(button.closest("[inert]")).toBeNull();
  button.focus();
  giveInputBack();
  expect(document.activeElement).toBe(button);
});

it("never lasts longer than its limit, counted from the last step", () => {
  const over = vi.fn();
  holdInput(over);
  vi.advanceTimersByTime(HOLD_LIMIT_MS - 1);
  holdInput(over);
  vi.advanceTimersByTime(HOLD_LIMIT_MS - 1);
  expect(root().hasAttribute("inert")).toBe(true);
  vi.advanceTimersByTime(1);
  expect(root().hasAttribute("inert")).toBe(false);
  expect(note()).toBeNull();
  expect(over).toHaveBeenCalledTimes(1);
});
