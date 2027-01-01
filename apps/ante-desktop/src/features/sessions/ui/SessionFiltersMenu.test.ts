// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DEFAULT_SESSION_SIDEBAR_FILTERS } from "../model/sessionFilters";
import { SessionFiltersMenu } from "./SessionFiltersMenu";

it("offers the chats that need input, which may ask a question or for approval", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onChange = vi.fn();
  act(() =>
    root.render(
      createElement(SessionFiltersMenu, {
        x: 0,
        y: 0,
        filters: DEFAULT_SESSION_SIDEBAR_FILTERS,
        harnesses: [],
        onChange,
        onClose: vi.fn(),
      }),
    ),
  );
  const items = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
  expect(items.map((item) => item.textContent)).not.toContain("Needs approval");
  act(() => items.find((item) => item.textContent === "Needs input")!.click());
  expect(onChange.mock.calls[0][0].status.needsApproval).toBe(
    !DEFAULT_SESSION_SIDEBAR_FILTERS.status.needsApproval,
  );
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
