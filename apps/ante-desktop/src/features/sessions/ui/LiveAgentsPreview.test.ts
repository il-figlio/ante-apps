// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../model/liveAgents";
import { LiveAgentsPreview } from "./LiveAgentsPreview";

let container: HTMLDivElement;
let root: Root;

function agent(
  id: string,
  cwd: string,
  patch: Partial<LiveAgent> = {},
): LiveAgent {
  return {
    id,
    cwd,
    title: `Agent ${id}`,
    harness: "codex",
    activity: "Working",
    startedAt: 1_000,
    needsApproval: false,
    done: false,
    ...patch,
  };
}

function render(props: ComponentProps<typeof LiveAgentsPreview>) {
  act(() => root.render(createElement(LiveAgentsPreview, props)));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
    clear: () => stored.clear(),
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("LiveAgentsPreview", () => {
  it("keeps the incoming activity order and the global four-agent cap", () => {
    render({
      agents: [
        agent("a-1", "/repo/a"),
        agent("b-1", "/repo/b", { needsApproval: true }),
        agent("a-2", "/repo/a"),
        agent("b-2", "/repo/b"),
        agent("c-1", "/repo/c"),
      ],
      groupLabels: { "/repo/a": "Alpha", "/repo/b": "Beta" },
      groupColors: {},
      groupCustomColors: {},
      groupMascots: {},
    });

    const cards = Array.from(
      container.querySelectorAll<HTMLElement>("[data-live-agent-card]"),
    );
    expect(cards.map((card) => card.dataset.liveAgentCard)).toEqual([
      "a-1",
      "b-1",
      "a-2",
      "b-2",
    ]);
    expect(cards[0].textContent).toContain("Alpha");
    expect(cards[1].textContent).toContain("Beta");
    expect(cards[0].querySelector(".mascot-active")).not.toBeNull();
    expect(container.textContent).toContain("1 more");

    const more = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("1 more"),
    )!;
    act(() => more.click());
    expect(container.querySelectorAll("[data-live-agent-card]")).toHaveLength(
      5,
    );
  });

  it("selects an agent from the activity list", () => {
    const onSelect = vi.fn();
    render({
      agents: [agent("a", "/repo/a"), agent("b", "/repo/b")],
      onSelect,
      groupLabels: {},
      groupColors: {},
      groupCustomColors: {},
      groupMascots: {},
    });

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-live-agent-card="b"]')!
        .click(),
    );
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("keeps elapsed timers out of its live region", () => {
    render({
      agents: [agent("a", "/repo/a"), agent("b", "/repo/b")],
      groupLabels: {},
      groupColors: {},
      groupCustomColors: {},
      groupMascots: {},
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toBe("2 chats working");
    expect(liveRegion.textContent).not.toMatch(/\d+s/);
    expect(container.querySelector("[role=status]")).toBeNull();
  });

  const waiting = (id: string, patch: Partial<LiveAgent> = {}) =>
    agent(id, "/repo/a", {
      needsApproval: true,
      waiting: { kind: "question", text: "Which file?" },
      ...patch,
    });
  const heading = () => container.querySelector("[data-live-agents-heading]")!.textContent;
  const dot = () => container.querySelector<HTMLElement>("[data-live-agents-dot]")!.className;

  it("appears for one waiting chat, unless that chat is already on screen", () => {
    render({ agents: [waiting("a")] });
    expect(heading()).toBe("Waiting for you1");
    expect(container.querySelector("section")!.getAttribute("aria-label")).toBe(
      "1 chat waiting for you",
    );
    expect(dot()).toContain("bg-amber-400");
    expect(dot()).not.toContain("animate");

    render({ agents: [waiting("a")], activeSessionId: "a" });
    expect(container.innerHTML).toBe("");
    render({ agents: [waiting("a"), agent("b", "/repo/b")], activeSessionId: "a" });
    expect(container.querySelectorAll("[data-live-agent-card]")).toHaveLength(2);
  });

  it("stays away for one chat that works or has finished", () => {
    render({ agents: [agent("a", "/repo/a")] });
    expect(container.innerHTML).toBe("");
    render({ agents: [agent("a", "/repo/a", { done: true })] });
    expect(container.innerHTML).toBe("");
  });

  it("says what each chat waits for", () => {
    render({
      agents: [
        waiting("a"),
        waiting("b", { waiting: { kind: "approval", text: "Bash: npm" } }),
        waiting("c", { waiting: { kind: "input" } }),
      ],
    });
    const card = (id: string) =>
      container.querySelector<HTMLElement>(`[data-live-agent-card="${id}"]`)!;
    expect(card("a").textContent).toContain("Question: Which file?");
    expect(card("a").getAttribute("aria-label")).toContain("Question: Which file?");
    expect(card("b").textContent).toContain("Approval: Bash: npm");
    expect(card("c").textContent).toContain("Needs input");
  });

  it("counts only the chats its heading names", () => {
    render({ agents: [waiting("a"), agent("b", "/repo/b"), agent("c", "/repo/c")] });
    expect(heading()).toBe("Working2");
    expect(dot()).toContain("animate-pulse");
    expect(container.querySelector("[aria-live]")!.textContent).toBe(
      "1 chat waiting for you, 2 working",
    );

    render({ agents: [agent("a", "/repo/a", { done: true }), agent("b", "/repo/b", { done: true })] });
    expect(heading()).toBe("Finished2");
    expect(dot()).not.toContain("animate");
  });
});
