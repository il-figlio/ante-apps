// @vitest-environment happy-dom
import { act, createElement } from "react";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { anteSessionCompletionMessage } from "../../antes/model/anteSessionCompletion";
import { MessageQueue } from "./MessageQueue";
import { queuedMessageAction } from "../model/messageQueue";
import { newSession, type QueuedMessage } from "../model/session";
import { flushPendingSaves, unsavedTexts } from "../../../shared/lib/pendingSaves";

it("labels a saved group turn without a false retry or send action in production", () => {
  try {
    vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
    const session = newSession("ante", "/example");
    const markup = renderToStaticMarkup(createElement(MessageQueue, {
      messages: [
        { id: "group", text: "Split the review", attachments: [], intent: "orchestrate", error: "retry" },
        { id: "saved", text: "/swarm read the docs", attachments: [], error: "could not start" },
      ],
      status: "paused",
      onSteer: vi.fn(),
      actionFor: item => queuedMessageAction(session, item, true),
    }));
    expect(markup).toContain("Split the review");
    expect(markup).toContain("/swarm read the docs");
    expect(markup.match(/This build can’t send group runs/g)).toHaveLength(2);
    expect(markup).toContain("Edit queued message");
    expect(markup).toContain("Remove queued message");
    expect(markup).not.toMatch(/Retry|Resume|Send now|Steer|Waiting to send/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps the follow-up visible until a supported turn can accept a steer", async () => {
  const onSteer = vi.fn();
  const message = { id: "q", text: "Also check the draft", attachments: [] };
  const draw = (busy: boolean, ready: boolean, capable: boolean) => {
    const session = { ...newSession("ante", "/example"), busy, turnReady: ready };
    return createElement(MessageQueue, {
      messages: [message],
      actionFor: (item: QueuedMessage) => queuedMessageAction(session, item, capable),
      onSteer,
    });
  };
  const { container, rerender } = await mount(draw(true, true, false));
  const action = (label: string) =>
    [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Queued for the next turn");
  expect(action("Steer")).toBeUndefined();
  expect(container.textContent).toContain(message.text);
  expect(container.querySelector('[aria-label="Edit queued message"]')).not.toBeNull();
  await rerender(draw(true, false, true));
  expect(action("Steer")).toBeUndefined();
  expect(onSteer).not.toHaveBeenCalled();
  await rerender(draw(true, true, true));
  await act(async () => action("Steer")!.click());
  expect(onSteer).toHaveBeenCalledExactlyOnceWith("q");
  await rerender(draw(false, false, false));
  expect(action("Steer")).toBeUndefined();
  await act(async () => action("Send now")!.click());
  expect(onSteer).toHaveBeenCalledTimes(2);
  await cleanupMounted();
});

it("labels a pending completion and offers removal without editing or steering it", () => {
  const message = anteSessionCompletionMessage({
    sessionId: "worker",
    requestId: "app-ante-monitor",
    project: "/code/project",
    prompt: "Review",
    session: undefined,
    outcome: { status: "completed", text: "Done" },
  });
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    createElement(MessageQueue, {
      messages: [message],
      onSteer: vi.fn(),
      onEdit: vi.fn(),
      onDelete: vi.fn(),
      variant: "messages",
    }),
  );
  expect(container.textContent).toContain("Session completed: Agent session");
  expect(container.textContent).not.toContain(
    "Ante Desktop completion notification",
  );
  expect(container.textContent).not.toContain("Steer");
  expect(
    container.querySelector<HTMLButtonElement>(
      '[aria-label="Edit queued message"]',
    )?.disabled,
  ).toBe(true);
  expect(
    container.querySelector('[aria-label="Remove queued message"]'),
  ).not.toBeNull();
});

it("labels a combined report without exposing the app prompt", () => {
  const message = anteSessionCompletionMessage({
    sessionId: "worker",
    requestId: "request",
    project: "/code/project",
    prompt: "Review",
    outcome: { status: "completed", text: "Done" },
  });
  message.anteSessionCompletion!.sessionCount = 3;
  const markup = renderToStaticMarkup(
    createElement(MessageQueue, { messages: [message] }),
  );
  expect(markup).toContain("3 sessions finished");
  expect(markup).not.toContain("Ante Desktop completion notification");
});

it("keeps the text in the field when the edit is refused", () => {
  const onEdit = vi.fn(() => false);
  mount(createElement(MessageQueue, { messages: [{ id: "q", text: "before", attachments: [] }], onEdit }));
  const press = (name: string) => act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!.click());
  const field = () => document.querySelector<HTMLTextAreaElement>("textarea");
  press("Edit queued message");
  press("Save queued message");
  expect(field()?.value).toBe("before");
  onEdit.mockReturnValue(true);
  press("Save queued message");
  expect(field()).toBeNull();
  cleanupMounted();
});

it("saves the message being edited when another one is opened, and keeps it when that is refused", () => {
  const onEdit = vi.fn((_id: string, _text: string) => false);
  const messages = ["one", "two"].map((id) => ({ id, text: id, attachments: [] }));
  mount(createElement(MessageQueue, { messages, onEdit }));
  const pencil = () => act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Edit queued message"]:not(:disabled)')!.click());
  const field = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
  pencil();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "one, changed");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  pencil();
  expect(field().value).toBe("one, changed");
  onEdit.mockReturnValue(true);
  pencil();
  expect(onEdit).toHaveBeenLastCalledWith("one", "one, changed");
  expect(field().value).toBe("two");
  cleanupMounted();
});

it("an edit that is open when the pane closes is handed over as unfinished", async () => {
  const onEdit = vi.fn();
  const message = { id: "q1", text: "old", attachments: [] };
  const { container } = await mount(createElement(MessageQueue, { messages: [message], onEdit }));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click());
  const field = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "new");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(onEdit).not.toHaveBeenCalled();
  await cleanupMounted();
  expect(onEdit).toHaveBeenCalledExactlyOnceWith("q1", "new", true);
});

it("quitting takes what is in an open edit field, once, and leaves the message as it is", async () => {
  const onEditingChange = vi.fn();
  const message = { id: "q3", text: "old", attachments: [] };
  const show = (openEdit?: string) => createElement(MessageQueue, { messages: [{ ...message, openEdit }], onEdit: vi.fn(), onEditingChange });
  const { container, rerender } = await mount(show());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click());
  await flushPendingSaves();
  expect(onEditingChange).toHaveBeenCalledExactlyOnceWith("q3");
  const field = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "half");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect([...unsavedTexts().values()]).toEqual(["a waiting message"]);
  // Before anything is awaited: the chats are saved right after.
  void flushPendingSaves();
  expect(onEditingChange).toHaveBeenLastCalledWith("q3", "half");
  await rerender(show("half"));
  expect(unsavedTexts().size).toBe(0);
  await cleanupMounted();
  expect(unsavedTexts().size).toBe(0);
});

it("an edit whose chat was closed is open again when the chat is", async () => {
  const props = { messages: [{ id: "q2", text: "old", attachments: [] }], onEdit: vi.fn(() => false), onEditingChange: vi.fn() };
  const { container } = await mount(createElement(MessageQueue, props));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click());
  const field = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "half of a");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await cleanupMounted();
  props.onEditingChange.mockClear();
  const again = await mount(createElement(MessageQueue, props));
  expect(again.container.querySelector("textarea")!.value).toBe("half of a");
  expect(props.onEditingChange).toHaveBeenLastCalledWith("q2");
  await cleanupMounted();
});
