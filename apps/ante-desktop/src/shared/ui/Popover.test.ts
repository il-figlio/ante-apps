// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Popover } from "./Popover";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function open(constrainHeight: boolean) {
  await act(async () => {
    root.render(
      createElement(
        Popover,
        {
          anchor: { x: 0, y: 0 },
          constrainHeight,
          "aria-label": "Mascot and color",
        },
        createElement("div", { style: { height: "2000px" } }, "tall"),
      ),
    );
  });
  return document.body.querySelector<HTMLElement>(
    '[aria-label="Mascot and color"]',
  );
}

// The frame around a popover clips, so a surface taller than the height it is
// capped at was simply cut off: the rest of it could not be reached by any
// means. Creating an Ante hit this, its customizer running past the bottom.
it("lets a surface taller than its cap be scrolled", async () => {
  const surface = await open(true);
  expect(surface).not.toBeNull();
  expect(surface!.className).toContain("overflow-y-auto");
});

it("leaves intrinsic-height surfaces alone", async () => {
  const surface = await open(false);
  expect(surface).not.toBeNull();
  expect(surface!.className).not.toContain("overflow-y-auto");
});
