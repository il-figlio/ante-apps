// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { anteLook, findAnte } from "../model/ante";
import { AnteRailMascot } from "./AnteRailMascot";

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("loads an Ante saved with a project mascot, names it after its look, and draws its identity", () => {
  // Rosters saved while the mascot picker existed carry `mascot`; it now only seeds the default name.
  localStorage.setItem(
    "ante-desktop:ante-roster",
    JSON.stringify([{ id: "old-crab", mascot: "crab", color: "#3b82f6", projects: [] }]),
  );
  const ante = findAnte("old-crab")!;
  expect(ante.mascot).toBe("crab");
  expect(anteLook(ante).name).toMatch(/^Ante[A-Z][a-z]+$/);

  act(() =>
    root.render(createElement(AnteRailMascot, { anteId: "old-crab", color: ante.color, status: "idle" })),
  );
  // One Ante identity svg on the 16-unit grid, whatever `mascot` says.
  const svgs = container.querySelectorAll("svg.pixel-mascot");
  expect(svgs).toHaveLength(1);
  expect(svgs[0].getAttribute("viewBox")).toBe("0 0 16 16");
});
