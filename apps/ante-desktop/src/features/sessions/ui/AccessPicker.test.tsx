// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { RUNTIME_MODE_HINT, RUNTIME_MODE_LABEL, RUNTIME_MODES } from "../model/session";
import { AccessPicker } from "./AccessPicker";

vi.mock("../../../app/shell/titlebar/GlassBackdrop", () => ({ GlassBackdrop: () => null }));
afterEach(() => {
  cleanupMounted();
  vi.restoreAllMocks();
});

function openAccess() {
  const onChange = vi.fn();
  const page = mount(
    <>
      <textarea defaultValue="A draft" />
      <AccessPicker value="auto" onChange={onChange} busy />
    </>,
  );
  const composer = page.query<HTMLTextAreaElement>("textarea")!;
  composer.focus();
  page.click("[data-access-picker-trigger]");
  const list = document.querySelector<HTMLElement>("[data-access-picker]")!;
  const options = [...list.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  const press = (key: string) => act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  return { list, options, onChange, press, composer };
}

it("offers all four concise permission choices with their full descriptions", () => {
  const { list, options } = openAccess();
  expect(options).toHaveLength(4);
  expect(list.getAttribute("aria-activedescendant")).toBe(options[2].id);
  expect(list.textContent).toContain("Access changes apply to the next turn.");
  for (const [index, mode] of RUNTIME_MODES.entries()) {
    const option = options[index];
    expect(option.getAttribute("aria-selected")).toBe(String(mode === "auto"));
    expect(option.getAttribute("aria-label")).toBe(RUNTIME_MODE_LABEL[mode]);
    expect(option.getAttribute("aria-description")).toBe(RUNTIME_MODE_HINT[mode]);
    expect(option.title).toBe(RUNTIME_MODE_HINT[mode]);
    expect(option.title).not.toContain("Codex");
    expect(option.textContent).not.toContain(option.title);
  }
});

it("focuses the positioned list and reveals keyboard highlights before confirmation", async () => {
  const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  const { list, options, press, onChange, composer } = openAccess();
  await new Promise<number>((resolve) => requestAnimationFrame(resolve));
  expect(document.activeElement).toBe(list);
  for (const [key, index] of [["Home", 0], ["End", 3], ["ArrowUp", 2], ["ArrowDown", 3]] as const) {
    press(key);
    expect(list.getAttribute("aria-activedescendant")).toBe(options[index].id);
    expect(reveal.mock.contexts[reveal.mock.contexts.length - 1]).toBe(options[index]);
    expect(options[2].getAttribute("aria-selected")).toBe("true");
  }
  expect(onChange).not.toHaveBeenCalled();
  press("Enter");
  expect(onChange).toHaveBeenCalledExactlyOnceWith("full-access");
  expect(composer.value).toBe("A draft");
  expect(document.querySelector("[data-access-picker]")).toBeNull();
});
