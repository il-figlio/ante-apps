// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import {
  requestAgentAppConfirmation,
  resetAgentAppConfirmations,
} from "../model/agentAppConfirm";
import { AgentAppConfirmDialog } from "./AgentAppConfirmDialog";

afterEach(() => {
  cleanupMounted();
  resetAgentAppConfirmations();
});

const dialogText = () => (document.querySelector('[data-testid="agent-app-confirm"]')?.textContent ?? "").replace(/\s+/g, " ");
const button = (label: string) =>
  Array.from(document.querySelectorAll("[data-testid=agent-app-confirm] button")).find(
    (el) => el.textContent?.trim() === label,
  ) as HTMLButtonElement;

it("shows the request and answers it with Allow or Deny", async () => {
  mount(createElement(AgentAppConfirmDialog));
  expect(document.querySelector('[data-testid="agent-app-confirm"]')).toBeNull();
  let allowed!: Promise<string>;
  act(() => {
    allowed = requestAgentAppConfirmation({
      sessionId: "s",
      sessionTitle: "Research",
      action: "memory.add",
      summary: "Remember a fact in MEMORY.md.",
      detail: "- 2026-11-11 likes tea",
    });
  });
  expect(dialogText()).toContain("“Research” wants to run memory.add");
  expect(dialogText()).toContain("Remember a fact in MEMORY.md.");
  expect(dialogText()).toContain("likes tea");
  expect(dialogText()).toContain("Full text below (22 characters)");
  expect(dialogText()).toMatch(/Declined automatically in (24|25)s/);
  await act(() => new Promise((done) => setTimeout(done, 650)));
  act(() => button("Allow").click());
  await expect(allowed).resolves.toBe("allowed");
  expect(document.querySelector('[data-testid="agent-app-confirm"]')).toBeNull();

  let denied!: Promise<string>;
  act(() => {
    denied = requestAgentAppConfirmation({ sessionId: "s", action: "soul.update", summary: "Replace SOUL.md." });
  });
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  await expect(denied).resolves.toBe("denied");
});

it("unmounting refuses what is still waiting", async () => {
  const m = mount(createElement(AgentAppConfirmDialog));
  let result!: Promise<string>;
  act(() => {
    result = requestAgentAppConfirmation({ sessionId: "s", action: "habits.add", summary: "Add a habit." });
  });
  m.unmount();
  await expect(result).resolves.toBe("unavailable");
});

it("a double click on Allow answers one request, and the next starts at the top of its text, to be read to the end", async () => {
  vi.useFakeTimers();
  // happy-dom has no layout: a box of 100 with a text of 400.
  const sizes = { clientHeight: 100, scrollHeight: 400 };
  for (const [name, value] of Object.entries(sizes))
    Object.defineProperty(HTMLPreElement.prototype, name, { configurable: true, get: () => value });
  try {
    mount(createElement(AgentAppConfirmDialog));
    const answers: string[] = [];
    const ask = (summary: string) => void requestAgentAppConfirmation({ sessionId: "s", action: "sessions.send", summary, detail: "long" }).then((answer) => answers.push(answer));
    // The very same call twice.
    act(() => [ask("Send it."), ask("Send it.")].forEach(() => undefined));
    const box = () => document.querySelector("[data-testid=agent-app-confirm-detail]") as HTMLElement;
    const toEnd = () => act(() => {
      box().scrollTop = 300;
      box().dispatchEvent(new Event("scroll"));
    });
    act(() => void vi.advanceTimersByTime(700));
    expect(button("Allow").disabled).toBe(true);
    toEnd();
    expect(button("Allow").disabled).toBe(false);
    const first = box();
    act(() => button("Allow").click());
    act(() => button("Allow").click());
    await act(async () => undefined);
    expect(answers).toEqual(["allowed"]);
    expect(box()).not.toBe(first);
    // Read at once, it still waits a moment.
    toEnd();
    act(() => button("Allow").click());
    await act(async () => undefined);
    expect(answers).toEqual(["allowed"]);
    act(() => void vi.advanceTimersByTime(700));
    act(() => button("Allow").click());
    await act(async () => undefined);
    expect(answers).toEqual(["allowed", "allowed"]);
  } finally {
    for (const name of Object.keys(sizes)) delete (HTMLPreElement.prototype as unknown as Record<string, unknown>)[name];
    vi.useRealTimers();
  }
});

it("Deny works at once, and Allow needs no scrolling once all of the text is in view", async () => {
  vi.useFakeTimers();
  let height = 400;
  Object.defineProperty(HTMLPreElement.prototype, "clientHeight", { configurable: true, get: () => 100 });
  Object.defineProperty(HTMLPreElement.prototype, "scrollHeight", { configurable: true, get: () => height });
  try {
    mount(createElement(AgentAppConfirmDialog));
    const answers: string[] = [];
    const ask = () => act(() => void requestAgentAppConfirmation({ sessionId: "s", action: "sessions.send", summary: "Send it.", detail: "text" }).then((answer) => answers.push(answer)));
    ask();
    expect(document.activeElement).toBe(button("Deny"));
    act(() => button("Deny").click());
    await act(async () => undefined);
    expect(answers).toEqual(["denied"]);
    ask();
    act(() => void vi.advanceTimersByTime(2_000));
    expect(button("Allow").disabled).toBe(true);
    // The text can be reached and scrolled with the keyboard.
    expect(document.querySelector<HTMLElement>("[data-testid=agent-app-confirm-detail]")!.tabIndex).toBe(0);
    height = 100;
    act(() => void vi.advanceTimersByTime(1_000));
    expect(button("Allow").disabled).toBe(false);
    button("Allow").focus();
    expect(document.activeElement).toBe(button("Allow"));
  } finally {
    for (const name of ["clientHeight", "scrollHeight"]) delete (HTMLPreElement.prototype as unknown as Record<string, unknown>)[name];
    vi.useRealTimers();
  }
});

it("a request whose turn comes too late to be read is refused as one nobody could be asked about", async () => {
  vi.useFakeTimers();
  try {
    mount(createElement(AgentAppConfirmDialog));
    const answers: string[] = [];
    const ask = (summary: string) => void requestAgentAppConfirmation({ sessionId: "s", action: "sessions.send", summary }).then((answer) => answers.push(`${summary} ${answer}`));
    act(() => ask("first"));
    act(() => void vi.advanceTimersByTime(3_000));
    act(() => ask("second"));
    act(() => void vi.advanceTimersByTime(7_000));
    act(() => ask("third"));
    act(() => void vi.advanceTimersByTime(14_000));
    act(() => button("Deny").click());
    await act(async () => undefined);
    // The second had 4 seconds left, the third has 11.
    expect(answers).toEqual(["first denied", "second unavailable"]);
    expect(dialogText()).toContain("third");
  } finally {
    vi.useRealTimers();
  }
});

it("in a low window all but the buttons scrolls, and must be read to its end too", async () => {
  vi.useFakeTimers();
  const seen = { clientHeight: 100, scrollHeight: 300 };
  const original = Object.fromEntries(Object.keys(seen).map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]));
  for (const [name, value] of Object.entries(seen))
    Object.defineProperty(HTMLDivElement.prototype, name, { configurable: true, get: () => value });
  try {
    mount(createElement(AgentAppConfirmDialog));
    act(() => void requestAgentAppConfirmation({ sessionId: "s", action: "sessions.send", summary: "Long" }));
    act(() => void vi.advanceTimersByTime(700));
    const body = document.querySelector("[data-testid=agent-app-confirm-body]") as HTMLElement;
    expect(body.contains(button("Allow"))).toBe(false);
    expect(button("Allow").disabled).toBe(true);
    act(() => {
      body.scrollTop = 200;
      body.dispatchEvent(new Event("scroll"));
    });
    expect(button("Allow").disabled).toBe(false);
  } finally {
    for (const name of Object.keys(original)) delete (HTMLDivElement.prototype as unknown as Record<string, unknown>)[name];
    vi.useRealTimers();
  }
});

it.each([
  ["a held Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })), () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, cancelable: true }))],
  ["a double click on Deny", () => button("Deny").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })), () => button("Deny").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }))],
  ["a double click beside it", () => document.querySelector(".dialog-scrim")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 })), () => document.querySelector(".dialog-scrim")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 2 }))],
] as const)("%s denies one request, not the next one too", async (_how, first, again) => {
  mount(createElement(AgentAppConfirmDialog));
  const answers: string[] = [];
  act(() => {
    for (const action of ["one", "two"])
      void requestAgentAppConfirmation({ sessionId: "s", action, summary: action }).then((answer) => answers.push(`${action} ${answer}`));
  });
  await act(async () => void first());
  await act(async () => void again());
  expect(answers).toEqual(["one denied"]);
  expect(dialogText()).toContain("two");
});

it("a held Enter does not press Deny again", async () => {
  mount(createElement(AgentAppConfirmDialog));
  act(() => void requestAgentAppConfirmation({ sessionId: "s", action: "one", summary: "one" }));
  const press = (repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    act(() => void button("Deny").dispatchEvent(event));
    return event.defaultPrevented;
  };
  expect([press(false), press(true)]).toEqual([false, true]);
});
