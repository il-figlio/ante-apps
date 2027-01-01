// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AnteIntroCard, anteIntroCrowd } from "./AnteIntro";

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
  vi.unstubAllGlobals();
});

function button(label: string) {
  return [...document.body.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  )!;
}

it("lines up Antes, drawn with the Ante mascot, behind the user's first", () => {
  const crowd = anteIntroCrowd();

  expect(crowd).toHaveLength(8);
  expect(new Set(crowd.map((identity) => identity.body))).toEqual(
    new Set(["ante-mascot"]),
  );
  expect(new Set(crowd.map((identity) => identity.eyes)).size).toBeGreaterThan(1);
});

it("creates the first Ante or hides Antes", () => {
  const onCreate = vi.fn();
  const onHide = vi.fn();
  act(() =>
    root.render(
      createElement(AnteIntroCard, {
        onCreate,
        onHide,
      }),
    ),
  );

  expect(document.body.textContent).toContain("Meet Ante agents");
  expect(
    document.body.querySelectorAll("[data-ante-intro-stage] svg"),
  ).toHaveLength(anteIntroCrowd().length + 1);

  act(() => button("Create Ante").click());
  expect(onCreate).toHaveBeenCalledOnce();
  act(() =>
    document.body.querySelector<HTMLElement>('[role="switch"]')!.click(),
  );
  expect(onHide).toHaveBeenCalledOnce();
});
