// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./WindowControls", () => ({ WindowControls: () => null }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../../features/notes/notes", async (original) => ({
  ...(await original<typeof import("../../../features/notes/notes")>()),
  createNote: vi.fn(async () => ({ id: "note-2" })),
}));

import { TitleBar, type Tab } from "./TitleBar";
import { createNote } from "../../../features/notes/notes";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function tab(id: string, appView?: Tab["appView"]): Tab {
  return {
    id,
    project: "project",
    title: id,
    more: [],
    sessionCount: appView ? 0 : 1,
    harnesses: [],
    busyHarnesses: [],
    files: [],
    ...(appView ? { appView } : {}),
  };
}

function openMenu(tabId: string): HTMLElement {
  act(() => {
    container
      .querySelector(`[data-title-tab-id="${tabId}"] button`)!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

const labels = (menu: HTMLElement) =>
  [...menu.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]')].map(
    (b) => b.textContent ?? "",
  );

function render(props: Record<string, unknown> = {}) {
  const onClose = vi.fn();
  act(() =>
    root.render(
      createElement(TitleBar, {
        tabs: [tab("s1"), tab("app-view:notes", "notes")],
        activeId: "s1",
        cwd: "/project",
        onToggleSidebar: vi.fn(),
        onSelect: vi.fn(),
        onClose,
        onCloseMany: vi.fn(),
        onReorder: vi.fn(),
        ...props,
      }),
    ),
  );
  return { onClose };
}

it("prepends the view's quick actions to an app view tab's menu", async () => {
  const onAppViewIntent = vi.fn();
  const { onClose } = render({ onAppViewIntent });
  const menu = openMenu("app-view:notes");
  const rows = labels(menu);
  expect(rows[0]).toContain("New note");
  expect(rows.findIndex((r) => r.startsWith("Close Tab"))).toBeGreaterThan(
    rows.findIndex((r) => r.startsWith("Open Notes in new tab")),
  );
  await act(async () =>
    [...menu.querySelectorAll("button")].find((b) => b.textContent?.startsWith("New ticket"))!.click(),
  );
  expect(createNote).toHaveBeenCalledWith({ kind: "ticket" });
  expect(onAppViewIntent).toHaveBeenCalledWith({ kind: "open-view", view: "notes", itemId: "note-2" });

  const again = openMenu("app-view:notes");
  act(() =>
    [...again.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Close Tab"))!.click(),
  );
  expect(onClose).toHaveBeenCalledWith("app-view:notes");
});

it("leaves conversation tabs' menus alone", () => {
  render();
  const rows = labels(openMenu("s1"));
  expect(rows[0]).toContain("Close Tab");
  expect(rows.some((r) => r.startsWith("New note"))).toBe(false);
});
