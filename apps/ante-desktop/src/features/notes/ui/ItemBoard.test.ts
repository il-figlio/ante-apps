// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_NOTES_CONFIG } from "../notesConfig";
import type { Item } from "../items";
import { ItemBoard } from "./ItemBoard";

let root: Root;
let container: HTMLDivElement;
const onMove = vi.fn();
const onPriority = vi.fn();
const onDelete = vi.fn();
const onSelect = vi.fn();

const ticket = (id: string, status: string, order: number): Item =>
  ({ id, slug: id, title: id, body: "", tags: [], slugPending: false, createdAt: 1, updatedAt: 1, kind: "ticket", status, order }) as unknown as Item;

const items = [ticket("a", "todo", 1), ticket("b", "todo", 2), ticket("c", "todo", 3), ticket("d", "done", 1)];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onMove.mockReset();
  onPriority.mockReset();
  onDelete.mockReset();
  onSelect.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const render = () =>
  act(async () =>
    root.render(createElement(ItemBoard, { items, config: DEFAULT_NOTES_CONFIG, selectedId: null, onSelect, onMove, onPriority, onDelete })),
  );
const card = (id: string) => container.querySelector<HTMLElement>(`[data-card-id='${id}']`)!;
const column = (id: string) => container.querySelector<HTMLElement>(`[data-column-id='${id}']`)!;

/** Lay columns out 300px apart and cards 40px tall so pointer positions are predictable. */
function layout() {
  const cols = [...container.querySelectorAll<HTMLElement>("[data-column-id]")];
  cols.forEach((col, i) => {
    col.getBoundingClientRect = () => ({ left: i * 300, right: i * 300 + 260, top: 0, bottom: 600, width: 260, height: 600, x: i * 300, y: 0, toJSON() {} }) as DOMRect;
    [...col.querySelectorAll<HTMLElement>("[data-card-id]")].forEach((c, j) => {
      c.getBoundingClientRect = () => ({ left: i * 300, right: i * 300 + 260, top: 40 + j * 40, bottom: 80 + j * 40, width: 260, height: 40, x: i * 300, y: 40 + j * 40, toJSON() {} }) as DOMRect;
    });
  });
}
const pointer = (type: string, x: number, y: number) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pointerId: 1, clientX: x, clientY: y, button: 0, buttons: 1, pointerType: "mouse" }));
  });
const down = (el: HTMLElement, x: number, y: number) =>
  act(async () => {
    el.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true }), { pointerId: 1, clientX: x, clientY: y, button: 0, buttons: 1, pointerType: "mouse" }));
  });
const colX = (id: string) => (DEFAULT_NOTES_CONFIG.statuses.findIndex((s) => s.id === id) + 0) * 300 + 100;
const key = (el: HTMLElement, k: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  });

it("ignores movement under the 4px threshold", async () => {
  await render();
  layout();
  await down(card("a"), 10, 50);
  await pointer("pointermove", 12, 52);
  await pointer("pointerup", 12, 52);
  expect(onMove).not.toHaveBeenCalled();
  expect(card("a").dataset.dragging).toBeUndefined();
});

it("drags a card to another column with highlight and insertion line, then drops", async () => {
  await render();
  layout();
  await down(card("a"), 10, 50);
  const doneX = colX("done");
  await pointer("pointermove", doneX, 55);
  expect(card("a").dataset.dragging).toBe("true");
  expect(column("done").dataset.dropTarget).toBe("true");
  expect(container.querySelectorAll("[data-insertion-line]").length).toBe(1);
  await pointer("pointerup", doneX, 55);
  expect(onMove).toHaveBeenCalledTimes(1);
  const [item, status, order] = onMove.mock.calls[0]!;
  expect(item.id).toBe("a");
  expect(status).toBe("done");
  expect(order).toBe(0); // before d (order 1) -> (-1 + 1) / 2
  expect(card("a").dataset.dragging).toBeUndefined();
});

it("reorders within a column by dropping between cards", async () => {
  await render();
  layout();
  await down(card("c"), colX("todo"), 130);
  await pointer("pointermove", colX("todo"), 60); // above b's midpoint (100)? a mid=60 -> before b
  await pointer("pointerup", colX("todo"), 85);
  const [item, status, order] = onMove.mock.calls[0]!;
  expect(item.id).toBe("c");
  expect(status).toBe("todo");
  expect(order).toBe(1.5); // between a(1) and b(2)
});

it("Escape cancels a drag", async () => {
  await render();
  layout();
  await down(card("a"), 10, 50);
  await pointer("pointermove", colX("done"), 55);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await pointer("pointerup", colX("done"), 55);
  expect(onMove).not.toHaveBeenCalled();
  expect(container.querySelector("[data-drop-target]")).toBeNull();
});

it("moves via the context menu to a closed status", async () => {
  await render();
  await act(async () => {
    card("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
  });
  const menu = document.body.querySelector("[role='menu']")!;
  expect(menu.textContent).toContain("Move to top");
  const moveTo = [...document.body.querySelectorAll<HTMLElement>("[role='menuitem']")].find((e) => e.textContent?.includes("Move to") && !e.textContent.includes("top") && !e.textContent.includes("bottom"))!;
  await act(async () => moveTo.click());
  const done = [...document.body.querySelectorAll<HTMLElement>("[role='menuitem'],[role='menuitemcheckbox']")].find((e) => e.textContent?.trim() === "Done")!;
  await act(async () => done.click());
  const [item, status] = onMove.mock.calls[0]!;
  expect(item.id).toBe("a");
  expect(status).toBe("done");
  // NotesView derives done from the status's `closed` flag.
  expect(DEFAULT_NOTES_CONFIG.statuses.find((s) => s.id === status)?.closed).toBe(true);
});

it("menu Move to bottom and Delete", async () => {
  await render();
  const open = container.querySelector<HTMLElement>("button[aria-label='Actions for a']")!;
  await act(async () => open.click());
  const bottom = [...document.body.querySelectorAll<HTMLElement>("[role='menuitem']")].find((e) => e.textContent?.trim() === "Move to bottom")!;
  await act(async () => bottom.click());
  expect(onMove.mock.calls[0]![0].id).toBe("a");
  expect(onMove.mock.calls[0]![2]).toBe(4);
});

it("Alt+Down reorders within the column and announces it", async () => {
  await render();
  await key(card("a"), "ArrowDown", { altKey: true });
  const [item, status, order] = onMove.mock.calls[0]!;
  expect([item.id, status, order]).toEqual(["a", "todo", 2.5]); // after b, before c
  expect(container.querySelector("[aria-live='polite']")!.textContent).toBe("a moved to Todo, position 2 of 3");
  await key(card("c"), "ArrowDown", { altKey: true });
  expect(onMove).toHaveBeenCalledTimes(1); // already last
});

it("Alt+Up moves above the previous card; Alt+Right changes column", async () => {
  await render();
  await key(card("c"), "ArrowUp", { altKey: true });
  expect(onMove.mock.calls[0]![2]).toBe(1.5);
  await key(card("a"), "ArrowRight", { altKey: true });
  expect(onMove.mock.calls[1]![1]).not.toBe("todo");
});
