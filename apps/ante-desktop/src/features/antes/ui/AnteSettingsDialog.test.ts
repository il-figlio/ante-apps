// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  RUNTIME_MODE_LABEL,
  RUNTIME_MODES,
  type RuntimeMode,
} from "../../sessions/model/session";
import { AnteSettingsDialog } from "./AnteSettingsDialog";

vi.mock("../../sessions/ui/ModelPicker", () => ({
  ModelPicker: () => null,
  ModelSettingRows: () => null,
}));

vi.mock("../model/anteFiles", async (original) => ({
  ...(await original<object>()),
  loadAnteFiles: async () => ({
    id: "ante-1",
    dir: "/data/ante-1",
    soul: "# Soul",
    soulHash: "soul",
    memory: "",
    memoryHash: "memory",
    memoryPath: "/data/ante-1/MEMORY.md",
    topics: [],
  }),
}));

let container: HTMLDivElement;
let root: Root;
const onRuntimeModeChange = vi.fn();
const onClose = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(
  runtimeMode: RuntimeMode = "auto",
  busy = false,
  onReset?: () => Promise<void>,
) {
  await act(async () =>
    root.render(
      createElement(AnteSettingsDialog, {
        anteId: "ante-1",
        agent: { name: "Broski", mascot: "cat", color: "#9c9", projects: [] },
        status: busy ? "working" : "idle",
        cwd: "/home",
        harness: "codex",
        model: "codex:gpt-5.4",
        modelSettings: {},
        runtimeMode,
        busy,
        onModelChange: vi.fn(),
        onModelSettingsChange: vi.fn(),
        onRuntimeModeChange,
        onReset,
        onClose,
      }),
    ),
  );
}

function trigger() {
  return document.querySelector<HTMLButtonElement>(
    "[data-access-picker-trigger]",
  )!;
}

function dialog() {
  return document.querySelector<HTMLElement>("[data-ante-settings]")!;
}

function button(label: string, root: ParentNode = document) {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent === label,
  )!;
}

function escape() {
  act(() =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
}

it("opens on General and moves between its sections", async () => {
  await render();
  const nav = dialog().querySelector('nav[aria-label="Settings sections"]')!;
  expect([...nav.querySelectorAll("button")].map((b) => b.textContent)).toEqual(
    ["General", "Soul", "Memory"],
  );
  expect(button("General", nav).getAttribute("aria-current")).toBe("page");
  expect(dialog().querySelector("input[aria-label=\"Name\"]")).not.toBeNull();
  expect(dialog().textContent).toContain("Permissions");
  await act(async () => button("Memory", nav).click());
  expect(button("Memory", nav).getAttribute("aria-current")).toBe("page");
  expect(dialog().querySelector("[data-ante-memory]")).not.toBeNull();
  await act(async () => button("Soul", nav).click());
  expect(dialog().querySelector("[data-ante-soul]")).not.toBeNull();
});

it("labels the model once and explains project access and session visibility", async () => {
  await render("supervised");
  expect(dialog().textContent?.match(/Model/g)).toHaveLength(1);
  expect(trigger().textContent).toBe("Supervised");
  expect(dialog().textContent).toContain("all sessions, notes and folders");
  const switches = [...dialog().querySelectorAll('[role="switch"]')];
  expect(switches.map((control) => control.getAttribute("aria-label"))).toEqual([
    "Show new sessions in sidebar",
    "Group in a folder",
  ]);
  for (const control of switches) {
    const description = control.getAttribute("aria-description");
    expect(description).toBeTruthy();
    expect(control.parentElement?.textContent).toContain(description);
  }
});

it("keeps the look and colors in a popover opened from its icon", async () => {
  await render();
  expect(document.querySelector('[aria-label="Color"]')).toBeNull();
  const face = dialog().querySelector<HTMLElement>(
    '[aria-label="Change mascot and color"]',
  )!;
  act(() => face.click());
  const popover = document.querySelector('[aria-label="Mascot and color"]')!;
  expect(popover.querySelector('[aria-label="Mascot"]')).toBeNull();
  expect(popover.querySelector("svg.pixel-mascot")).not.toBeNull();
  expect(popover.querySelector('[aria-label="Color"]')).not.toBeNull();
  // Escape closes the popover first, then the dialog.
  escape();
  expect(document.querySelector('[aria-label="Mascot and color"]')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  escape();
  expect(onClose).toHaveBeenCalledOnce();
});

function confirmButton(label: string) {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[role="dialog"]:not(:has([data-ante-settings])) button',
    ),
  ].find((entry) => entry.textContent === label)!;
}

it("requires confirmation for reset and cancels without deleting anything", async () => {
  const reset = vi.fn(async () => {});
  await render("auto", false, reset);
  act(() => button("Reset", dialog()).click());
  const confirm = confirmButton("Cancel").closest('[role="dialog"]')!;
  expect(confirm.textContent).toContain("Reset Broski's conversation?");
  expect(confirm.textContent).toContain("soul, memory and habits will be kept");
  act(() => confirmButton("Cancel").click());
  expect(confirmButton("Cancel")).toBeUndefined();
  expect(reset).not.toHaveBeenCalled();
});

it("resets once after confirmation", async () => {
  const reset = vi.fn(async () => {});
  await render("auto", false, reset);
  act(() => button("Reset", dialog()).click());
  await act(async () => confirmButton("Reset conversation").click());
  expect(reset).toHaveBeenCalledOnce();
  expect(confirmButton("Cancel")).toBeUndefined();
});

it("lets the user choose every permission mode and reflects the saved choice", async () => {
  await render("auto");
  expect(trigger().textContent).toBe("Auto");

  for (const mode of RUNTIME_MODES) {
    act(() => trigger().click());
    const options = document.querySelectorAll<HTMLButtonElement>(
      '[data-access-picker] [role="option"]',
    );
    expect(options).toHaveLength(RUNTIME_MODES.length);
    act(() => options[RUNTIME_MODES.indexOf(mode)].click());
    expect(onRuntimeModeChange).toHaveBeenLastCalledWith(mode);
    expect(document.querySelector("[data-access-picker]")).toBeNull();
    await render(mode);
    expect(trigger().textContent).toBe(RUNTIME_MODE_LABEL[mode]);
  }
});

it("explains when permissions take effect while the Ante is working", async () => {
  await render("auto", true);
  expect(trigger().title).toContain("Changes apply to the next turn.");
  act(() => trigger().click());
  expect(document.querySelector("[data-access-picker]")?.textContent).toContain(
    "Access changes apply to the next turn. Stop and resend to apply them now.",
  );
});

it("a name that was typed is saved when a click beside the dialog closes it", async () => {
  const roster = "ante-desktop:ante-roster";
  localStorage.setItem(roster, JSON.stringify([{ id: "ante-1", mascot: "cat", color: "#9c9", projects: [] }]));
  onClose.mockImplementation(() => root.render(null));
  await render();
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Hazel");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(JSON.parse(localStorage.getItem(roster)!)[0].name).toBe("Hazel");
});

it("shows the name as an editable field and cancels a rename with Escape", async () => {
  const roster = "ante-desktop:ante-roster";
  localStorage.setItem(roster, JSON.stringify([{ id: "ante-1", name: "Assistant", mascot: "cat", color: "#9c9", projects: [] }]));
  onClose.mockImplementation(() => root.render(null));
  await render();
  const field = dialog().querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  expect(field.closest("label")!.textContent).toContain("Name");
  expect(field.value).toBe("Assistant");
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Editor");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  // The modal owns Escape in capture and closes before input blur.
  expect(onClose).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
  expect(JSON.parse(localStorage.getItem(roster)!)[0].name).toBe("Assistant");
  await render();
  expect(dialog().querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe("Assistant");
});
