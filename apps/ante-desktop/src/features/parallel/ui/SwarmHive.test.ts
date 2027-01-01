// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ParallelGroup, ParallelMember } from "../model/parallelGroup";
import { loadSwarmColorBlind, saveSwarmColorBlind } from "../model/swarmPalette";
import { SwarmHive } from "./SwarmHive";

let root: Root;
let container: HTMLDivElement;

const member = (n: number, state: ParallelMember["state"], check?: ParallelMember["check"]): ParallelMember =>
  ({ n, sessionId: `s${n}`, worktreePath: `/wt/${n}`, branch: `b${n}`, state, item: `item-${n}`, check }) as ParallelMember;

const group = {
  id: "g",
  kind: "swarm",
  status: "running",
  projectCwd: "/repo",
  harness: "ante",
  model: "m",
  modelSettings: {},
  runtimeMode: "supervised",
  createdAt: 0,
  prompt: "Read INSTRUCTION.md in the project and do {item}",
  swarm: { template: "Read INSTRUCTION.md in the project and do {item}", cap: 4, held: false, check: true },
  members: [
    member(1, "queued"),
    member(2, "working"),
    member(3, "done", { state: "passed" }),
    member(4, "done", { state: "failed" }),
    member(5, "failed"),
    member(6, "silent"),
  ],
} as unknown as ParallelGroup;

function render() {
  act(() => root.render(createElement(SwarmHive, { group, onOpenSession: () => {} })));
}

const glyphs = () =>
  [...container.querySelectorAll("[data-swarm-tile]")].map((tile) => tile.textContent);

beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("colour-blind mode swaps every tile to the safe colours, and a failed check reads as failed", () => {
  render();
  const fills = () =>
    [...container.querySelectorAll<HTMLElement>("[data-swarm-tile]")].map((tile) => tile.style.backgroundColor);
  expect(fills()).toEqual(["", "", "", "", "", ""]);
  act(() => saveSwarmColorBlind(true));
  // queued stays an outline; done blue, failed (and a failed check) vermillion, stalled orange.
  expect(fills()).toEqual(["", "#56B4E9", "#0072B2", "#D55E00", "#D55E00", "#E69F00"]);
  expect(glyphs().join("")).toBe("");
});

it("the legend's toggle turns colour-blind mode on and off for every hive", () => {
  render();
  const toggle = () => container.querySelector<HTMLButtonElement>("[data-swarm-color-blind]")!;
  act(() => toggle().click());
  expect(loadSwarmColorBlind()).toBe(true);
  expect(toggle().getAttribute("aria-pressed")).toBe("true");
  act(() => toggle().click());
  expect(loadSwarmColorBlind()).toBe(false);
});

it("keeps the agent count apart from the task text, so truncating the task never hides it", () => {
  render();
  expect(container.querySelector("[data-swarm-count]")!.textContent).toBe("×6");
});
