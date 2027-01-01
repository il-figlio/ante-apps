// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keptDraft, useKeptDraft } from "./keptDraft";

const saveStrategy = vi.hoisted(() => vi.fn());
const elsewhere = vi.hoisted((): { name?: string; notes?: string } => ({}));
const mutateDebt = vi.hoisted(() => vi.fn());
const debt = vi.hoisted(() => ({ items: [] as object[] }));
const addHabit = vi.hoisted(() => vi.fn());
vi.mock("../../features/ante/debt/debtStore", () => ({ loadDebt: async () => ({ version: 1, items: debt.items }), mutateDebt }));
vi.mock("../../features/antes/model/anteHabits", async (real) => ({ ...(await real<object>()), addHabit }));
vi.mock("../../features/markets/model/marketsBridge", () => ({
  listStrategies: async () => ["a", "b"].map((id) => ({ id, name: `Strategy ${id}`, market: "" })),
  getStrategy: async (id: string) => ({ id, name: `Strategy ${id}`, notes: `notes ${id}`, params: { ...(await import("../../features/markets/model/strategies")).DEFAULT_GRID }, ...elsewhere }),
  saveStrategy,
  loadSignals: vi.fn(),
  runSimulation: vi.fn(),
}));
vi.mock("../../features/sessions/model/quoteDraft", () => ({ requestAddToChat: vi.fn() }));

const { DiffCommentComposer } = await import("../../features/source-control/ui/DiffCommentComposer");
const { InboxCommentForm } = await import("../../features/inbox/ui/InboxComments");
const { NewHabitPage } = await import("../../features/antes/ui/NewHabitPage");
const { DebtPanel } = await import("../../features/ante/ui/DebtPanel");
const { StrategiesTab } = await import("../../features/markets/ui/StrategiesTab");
const { DictionaryEditor } = await import("../../features/voice/ui/DictionaryEditor");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const show = (element: ReactElement) => act(async () => root.render(element));
/** The view closes, and is opened again. */
const reopen = async (element: ReactElement) => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await show(element);
};
const field = (selector: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
const type = (selector: string, text: string) =>
  act(async () => {
    const at = field(selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(at), "value")!.set!.call(at, text);
    at.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (name: string) =>
  act(async () => [...document.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent)?.trim() === name)!.click());

it("is kept by its key, and a late clear takes only what was sent", async () => {
  let set!: (next: string | ((current: string) => string)) => void;
  const Field = ({ id }: { id: string }) => {
    const [text, setText] = useKeptDraft(id, "");
    set = setText;
    return createElement("p", null, text);
  };
  await show(createElement(Field, { id: "one" }));
  await act(async () => set("sent"));
  const clearSent = set;
  await show(createElement(Field, { id: "two" }));
  expect(container.textContent).toBe("");
  // The save of "one" ends when another is shown.
  await act(async () => clearSent((current) => (current === "sent" ? "" : current)));
  expect(keptDraft("one")).toBeUndefined();
  await act(async () => set("sent and more"));
  await act(async () => set((current) => (current === "sent" ? "" : current)));
  expect(container.textContent).toBe("sent and more");
});

describe("what was written is there when the view is opened again", () => {
  const line = { kind: "add", newNumber: 3, oldNumber: null, text: "x" } as never;
  const target = { line, anchor: { x: 0, y: 0 } } as never;
  it.each<[string, ReactElement, string]>([
    ["a diff comment", createElement(DiffCommentComposer, { path: "a.ts", target, onDismiss: vi.fn() }), "textarea"],
    ["an Inbox comment", createElement(InboxCommentForm, { itemKey: "k", replyTo: null, posting: false, error: null, onCancelReply: vi.fn(), onSubmit: vi.fn() }), "textarea"],
    ["a new habit", createElement(NewHabitPage, { anteId: "a", onBack: vi.fn(), onCreated: vi.fn() }), '[aria-label="What it does"]'],
  ])("%s", async (_what, element, at) => {
    await show(element);
    await type(at, "written");
    await reopen(element);
    expect(field(at).value).toBe("written");
  });

  it("a diff comment that was cancelled is gone, and one line's is not another's", async () => {
    const element = createElement(DiffCommentComposer, { path: "b.ts", target, onDismiss: vi.fn() });
    await show(element);
    await type("textarea", "written");
    const other = { line: { ...(line as object), newNumber: 4 }, anchor: { x: 0, y: 0 } } as never;
    await reopen(createElement(DiffCommentComposer, { path: "b.ts", target: other, onDismiss: vi.fn() }));
    expect(field("textarea").value).toBe("");
    await reopen(element);
    await press("Cancel comment");
    await reopen(element);
    expect(field("textarea").value).toBe("");
  });

  it("debt that could not be logged, until it is", async () => {
    const element = createElement(DebtPanel, { root: "/w" });
    await show(element);
    await press("Log debt");
    await type('[aria-label="Title"]', "Old parser");
    mutateDebt.mockRejectedValueOnce(new Error("disk full"));
    await press("Add");
    expect(field('[aria-label="Title"]').value).toBe("Old parser");
    expect(container.textContent).toContain("disk full");
    await reopen(element);
    expect(field('[aria-label="Title"]').value).toBe("Old parser");
    mutateDebt.mockResolvedValueOnce({ version: 1, items: [] });
    await press("Add");
    expect(field('[aria-label="Title"]')).toBeNull();
    await press("Log debt");
    expect(field('[aria-label="Title"]').value).toBe("");
  });

  it("debt and a resolution that were changed while they were being written", async () => {
    const item = { id: "D-1", title: "Slow start", detail: "", area: "", source: "", status: "open", resolution: "", createdAt: "2026-12-26", updatedAt: "2026-12-26" };
    debt.items = [item];
    let written!: () => void;
    mutateDebt.mockReset().mockImplementation(() => new Promise((resolve) => (written = () => resolve({ version: 1, items: [item] }))));
    await show(createElement(DebtPanel, { root: "/late" }));
    await press("Log debt");
    await type('[aria-label="Title"]', "First");
    await press("Add");
    await type('[aria-label="Title"]', "Second");
    await act(async () => written());
    expect(field('[aria-label="Title"]')?.value).toBe("Second");
    await press("Add");
    await act(async () => written());
    expect(field('[aria-label="Title"]')).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("li button")!.click());
    await press("Mark resolved");
    await type('[aria-label="Resolution"]', "Cached");
    await press("Resolve");
    await type('[aria-label="Resolution"]', "Cached, and measured");
    await act(async () => written());
    expect(field('[aria-label="Resolution"]')?.value).toBe("Cached, and measured");
    await press("Resolve");
    await act(async () => written());
    expect(field('[aria-label="Resolution"]')).toBeNull();
    debt.items = [];
  });

  it("the changes to each strategy, and a late save does not land on the one opened since", async () => {
    await show(createElement(StrategiesTab, { onAskAgent: vi.fn() }));
    const item = (name: string) => act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.startsWith(name))!.click());
    await item("Strategy a");
    await type('[aria-label="Notes"]', "changed a");
    await item("Strategy b");
    expect(field('[aria-label="Notes"]').value).toBe("notes b");
    await item("Strategy a");
    expect(field('[aria-label="Notes"]').value).toBe("changed a");
    let saved!: () => void;
    saveStrategy.mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve("a"))));
    await press("Save changes");
    await item("Strategy b");
    await act(async () => saved());
    expect(field('[aria-label="Notes"]').value).toBe("notes b");
    expect(container.querySelector('[aria-current="true"]')?.textContent).toContain("Strategy b");
    await item("Strategy a");
    expect(field('[aria-label="Notes"]').value).toBe("notes a");
  });

  it("a strategy that an agent changed meanwhile keeps the agent's change, and asks about the same field", async () => {
    saveStrategy.mockReset().mockResolvedValue("a");
    await show(createElement(StrategiesTab, { onAskAgent: vi.fn() }));
    await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Strategy a"))!.click());
    await type('[aria-label="Notes"]', "mine");
    elsewhere.name = "Renamed";
    await press("Save changes");
    expect(saveStrategy).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Renamed", notes: "mine" }));
    await type('[aria-label="Notes"]', "mine again");
    elsewhere.notes = "theirs";
    await press("Save changes");
    expect(saveStrategy).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[role=alert]")?.textContent).toContain("notes");
    expect(field('[aria-label="Notes"]').value).toBe("mine again");
    await press("Keep mine");
    await press("Save changes");
    expect(saveStrategy).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Renamed", notes: "mine again" }));
    delete elsewhere.name;
    delete elsewhere.notes;
  });

  it("a habit typed while another is being added", async () => {
    let added!: () => void;
    addHabit.mockImplementationOnce(() => new Promise<void>((resolve) => (added = resolve)));
    const element = createElement(NewHabitPage, { anteId: "late", onBack: vi.fn(), onCreated: vi.fn() });
    await show(element);
    await type('[aria-label="Name"]', "First");
    await type('[aria-label="What it does"]', "one");
    expect(field('[aria-label="Time"]').disabled).toBe(false);
    await press("Create");
    // When it runs is part of what is being added, and does not change under it.
    expect(field('[aria-label="Time"]').disabled).toBe(true);
    expect(field('[aria-label^="Repeats"]').disabled).toBe(true);
    // Closed and opened again: that page is not locked by the save.
    await reopen(element);
    await type('[aria-label="What it does"]', "two");
    await act(async () => added());
    expect(field('[aria-label="What it does"]').value).toBe("two");
  });

  it("dictionary terms, and a removed term does not leave its aliases to the next", async () => {
    const terms = ["Ada", "Bob"].map((canonical) => ({ canonical, aliases: [`${canonical} alias`], pronunciation: null, enabled: true }));
    const element = createElement(DictionaryEditor, { api: { dictionaryGet: async () => ({ terms }) } as never });
    await show(element);
    await press("Remove Ada");
    const alias = '[aria-label="Aliases, comma separated"]';
    expect(field(alias).value).toBe("Bob alias");
    await reopen(element);
    expect(field('[aria-label="Spelling"]').value).toBe("Bob");
  });
});
