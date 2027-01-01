// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTE_NEUTRAL_PATH,
  ANTE_ORANGE,
  ANTE_VIEWBOX,
  ANTE_WALKING_PATH,
} from "../../../assets/sprites/anteSprite";
import { MASCOT_HOVER_COLOR_CLASS, SessionsEmpty } from "./SessionsEmpty";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(SessionsEmpty, { message: "No sessions yet" })));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("SessionsEmpty", () => {
  it("renders the message", () => {
    expect(container.querySelector("p")?.textContent).toBe("No sessions yet");
  });

  it("draws the Ante sprite with both frames", () => {
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${ANTE_VIEWBOX.width} ${ANTE_VIEWBOX.height}`);
    expect(svg.getAttribute("fill-rule")).toBe("evenodd");
    const paths = [...svg.querySelectorAll("path")].map((p) => p.getAttribute("d"));
    expect(paths).toEqual([ANTE_NEUTRAL_PATH, ANTE_WALKING_PATH]);
  });

  it("is decorative", () => {
    expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("[tabindex]")).toBeNull();
  });

  it("is still at rest: no un-prefixed animation on the neutral path", () => {
    const [neutral] = container.querySelectorAll("path");
    const tokens = (neutral.getAttribute("class") ?? "").split(/\s+/);
    expect(tokens).not.toContain("mascot-rest");
    expect(tokens.filter((t) => t.startsWith("animate"))).toEqual([]);
  });

  it("hides the walking frame under reduced motion", () => {
    const walking = container.querySelectorAll("path")[1];
    expect(walking.getAttribute("class")).toContain("motion-reduce:hidden");
  });

  it("keeps the hover colour in sync with ANTE_ORANGE", () => {
    expect(MASCOT_HOVER_COLOR_CLASS).toContain(`text-[${ANTE_ORANGE}]`);
  });
});
