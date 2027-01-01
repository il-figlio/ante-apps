// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { ArtifactCard } from "./ArtifactCard";

const card = {
  id: "report",
  kind: "html" as const,
  title: "Change coverage",
  summary: "Three test files cover the changed code.",
};
const hint = () => document.querySelector('[role="tooltip"]');

afterEach(() => {
  cleanupMounted();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("describes the stored report on focus, dismisses it on Escape and opens once", async () => {
  const open = vi.fn();
  const view = mount(<ArtifactCard card={card} onOpen={open} />);
  const button = view.query<HTMLButtonElement>("button")!;
  expect(hint()).toBeNull();
  await view.act(() => button.focus());
  expect(hint()?.textContent).toContain(card.summary);
  expect(button.getAttribute("aria-describedby")).toBe(hint()?.id);
  await view.act(() => {
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(hint()).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(button.hasAttribute("aria-describedby")).toBe(false);
  expect(open).not.toHaveBeenCalled();
  await view.act(() => button.click());
  expect(open).toHaveBeenCalledExactlyOnceWith(card.id);
});

it("does not fetch on hover and cancels a transient hover", async () => {
  const fetch = vi.spyOn(window, "fetch").mockRejectedValue(new Error("Unexpected network request"));
  const view = mount(<ArtifactCard card={card} onOpen={vi.fn()} />);
  const button = view.query("button")!;
  const hover = (type: string) => {
    button.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  };
  await view.act(() => {
    hover("mouseover");
    hover("mouseout");
  });
  await view.act(() => new Promise<void>((resolve) => window.setTimeout(resolve, 380)));
  expect(hint()).toBeNull();
  await view.act(() => hover("mouseover"));
  await view.act(() => new Promise<void>((resolve) => window.setTimeout(resolve, 380)));
  expect(hint()?.textContent).toContain(card.title);
  await view.act(() => { window.dispatchEvent(new Event("scroll")); });
  expect(hint()).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("does not advertise a preview when the report is unavailable", () => {
  const view = mount(<ArtifactCard card={card} />);
  expect(view.query<HTMLButtonElement>("button")?.disabled).toBe(true);
  expect(hint()).toBeNull();
});
