// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  listAutomations,
  newAutomationDraft,
  notifyAutomationsChanged,
  peekAutomations,
  type Automation,
} from "../model/automations";
import { AutomationsView } from "./AutomationsView";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: async () => false,
    onResized: async () => () => {},
  }),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  notifyAutomationsChanged();
  invoke.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the cached automation list immediately and refreshes it without a loading screen", async () => {
  const automation: Automation = {
    ...newAutomationDraft("/work/project", "codex", "model"),
    id: "test-automation",
    name: "Daily review",
    nextRunAt: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockResolvedValue([automation]);
  await listAutomations();
  let finish!: (automations: Automation[]) => void;
  const refresh = new Promise<Automation[]>((resolve) => {
    finish = resolve;
  });
  invoke.mockReturnValue(refresh);
  await act(async () =>
    root.render(
      createElement(AutomationsView, {
        cwd: "/work/project",
        recents: [],
        onClose: vi.fn(),
        onLaunch: vi.fn(),
        onOpenSession: vi.fn(),
      }),
    ),
  );
  expect(
    container.querySelector('[aria-label="Open Daily review"]'),
  ).not.toBeNull();
  expect(container.querySelector(".animate-spin")).toBeNull();

  await act(async () => finish([{ ...automation, name: "Updated review" }]));
  expect(
    container.querySelector('[aria-label="Open Updated review"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[aria-label="Open Daily review"]'),
  ).toBeNull();
});

it("invalidates the cached list when an automation changes", async () => {
  invoke.mockResolvedValue([]);
  await listAutomations();
  expect(peekAutomations()).toEqual([]);
  notifyAutomationsChanged();
  expect(peekAutomations()).toBeNull();
});

it("lists only automations for the scoped project, plus project-less ones", async () => {
  const automation = (id: string, name: string, cwd: string): Automation => ({
    ...newAutomationDraft(cwd, "codex", "model"),
    id,
    name,
    nextRunAt: 0,
    createdAt: 1,
    updatedAt: 1,
  });
  invoke.mockImplementation(async (command: string) =>
    command.includes("run")
      ? []
      : [
          automation("here", "Here review", "/work/project"),
          automation("there", "There review", "/work/other"),
          automation("home", "Home review", "~"),
        ],
  );
  await act(async () =>
    root.render(
      createElement(AutomationsView, {
        cwd: "/work/project",
        scopeProject: "/work/project",
        recents: [],
        onClose: vi.fn(),
        onLaunch: vi.fn(),
        onOpenSession: vi.fn(),
      }),
    ),
  );
  const shown = (name: string) =>
    container.querySelector(`[aria-label="Open ${name}"]`) != null;
  expect(shown("Here review")).toBe(true);
  expect(shown("Home review")).toBe(true);
  expect(shown("There review")).toBe(false);
});

// I-4 "New automation…": a focus request starts a new automation.
it("a newAutomation focus request opens the new-automation picker once", async () => {
  const automation: Automation = {
    ...newAutomationDraft("/work/project", "codex", "model"),
    id: "focus-automation",
    name: "Nightly check",
    nextRunAt: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockImplementation(async (command: string) =>
    command.includes("run") ? [] : [automation],
  );
  const show = (focus: { token: number; newAutomation?: boolean } | null) =>
    act(async () =>
      root.render(
        createElement(AutomationsView, {
          cwd: "/work/project",
          recents: [],
          onClose: vi.fn(),
          onLaunch: vi.fn(),
          onOpenSession: vi.fn(),
          focus,
        }),
      ),
    );
  const pickerShown = () =>
    [...container.querySelectorAll("h1")].some((h) => h.textContent === "New automation");
  await show(null);
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Open Nightly check"]')!.click(),
  );
  expect(pickerShown()).toBe(false);
  await show({ token: 7001, newAutomation: true });
  expect(pickerShown()).toBe(true);
  // The same request is not applied again.
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Open Nightly check"]')!.click(),
  );
  await show({ token: 7001, newAutomation: true });
  expect(pickerShown()).toBe(false);
});

it("keeps what was changed in an automation while another is open, and what is typed during a save", async () => {
  const saved = (id: string): Automation => ({
    ...newAutomationDraft("/work/project", "codex", "model"), id, name: `Name ${id}`, prompt: `prompt ${id}`, nextRunAt: 0, createdAt: 1, updatedAt: 1,
  });
  const all = [saved("one"), saved("two")];
  let finish: (() => void) | undefined;
  invoke.mockImplementation(async (command: string) => {
    if (command.includes("save") || command.includes("upsert")) {
      await new Promise<void>((resolve) => (finish = resolve));
      return all[0];
    }
    return command.includes("run") ? [] : all;
  });
  await act(async () =>
    root.render(createElement(AutomationsView, { cwd: "/work/project", recents: [], onClose: vi.fn(), onLaunch: vi.fn(), onOpenSession: vi.fn() })),
  );
  const open = (id: string) => act(async () => container.querySelector<HTMLElement>(`[aria-label="Open Name ${id}"]`)!.click());
  const name = () => [...container.querySelectorAll<HTMLInputElement>("main input")].find((input) => /Name|Changed|Typed/.test(input.value))!;
  const type = (value: string) =>
    act(async () => {
      const input = name();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await open("one");
  await type("Changed one");
  await open("two");
  expect(name().value).toBe("Name two");
  await open("one");
  expect(name().value).toBe("Changed one");
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(finish).toBeDefined();
  await type("Typed during the save");
  await act(async () => finish!());
  expect(name().value).toBe("Typed during the save");
});

it("keeps an automation paused that was paused elsewhere during an edit, and asks when both changed the same part", async () => {
  let now: Automation = {
    ...newAutomationDraft("/work/project", "codex", "model"), id: "both", name: "Name both", prompt: "prompt", enabled: true, nextRunAt: 0, createdAt: 1, updatedAt: 1,
  };
  const saves: { automation: Automation; change?: { parts: string[] } }[] = [];
  invoke.mockImplementation(async (command: string, args: never) => {
    if (command === "automations_upsert") {
      saves.push(args);
      return now;
    }
    return command.includes("run") ? [] : [now];
  });
  await act(async () =>
    root.render(createElement(AutomationsView, { cwd: "/work/project", recents: [], onClose: vi.fn(), onLaunch: vi.fn(), onOpenSession: vi.fn() })),
  );
  await act(async () => container.querySelector<HTMLElement>('[aria-label="Open Name both"]')!.click());
  const name = () => [...container.querySelectorAll<HTMLInputElement>("main input")].find((input) => /Name|Mine|Theirs/.test(input.value))!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), "Mine");
    name().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const elsewhere = (change: Partial<Automation>) => act(async () => {
    now = { ...now, ...change, updatedAt: now.updatedAt + 1 };
    notifyAutomationsChanged();
  });
  const submit = () => act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await elsewhere({ enabled: false });
  expect(container.querySelector("main [role=alert]")).toBeNull();
  expect(name().value).toBe("Mine");
  await elsewhere({ name: "Theirs" });
  expect(container.querySelector("main [role=alert]")?.textContent).toContain("changed elsewhere");
  const press = (label: string) => act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  for (const label of ["Discard my changes", "Reset"]) {
    ask.mockResolvedValueOnce(false);
    await press(label);
    expect(name().value, label).toBe("Mine");
  }
  expect(ask).toHaveBeenCalledTimes(2);
  await press("Keep mine");
  expect(container.querySelector("main [role=alert]")).toBeNull();
  await submit();
  expect(saves).toHaveLength(1);
  expect(saves[0].automation).toMatchObject({ name: "Mine", enabled: false });
  expect(saves[0].change!.parts).toEqual(["name"]);
  await act(async () => container.querySelector<HTMLElement>('[role="switch"]')!.click());
  expect(saves[1].change!.parts).toEqual(["enabled"]);
});

it("stays with the automation that was opened while another was being saved", async () => {
  const saved = (id: string): Automation => ({
    ...newAutomationDraft("/work/other", "codex", "model"), id, name: `Name ${id}`, prompt: `prompt ${id}`, nextRunAt: 0, createdAt: 1, updatedAt: 1,
  });
  const all = [saved("three"), saved("four")];
  let finish!: () => void;
  invoke.mockImplementation(async (command: string) => {
    if (command.includes("save") || command.includes("upsert")) {
      await new Promise<void>((resolve) => (finish = resolve));
      return all[0];
    }
    return command.includes("run") ? [] : all;
  });
  await act(async () =>
    root.render(createElement(AutomationsView, { cwd: "/work/other", recents: [], onClose: vi.fn(), onLaunch: vi.fn(), onOpenSession: vi.fn() })),
  );
  const open = (id: string) => act(async () => container.querySelector<HTMLElement>(`[aria-label="Open Name ${id}"]`)!.click());
  const name = () => [...container.querySelectorAll<HTMLInputElement>("main input")].find((input) => /Name|Changed/.test(input.value))!;
  await open("three");
  await act(async () => {
    const input = name();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Changed three");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await open("four");
  await act(async () => finish());
  expect(name().value).toBe("Name four");
});

it("Delete goes for the version that is shown, and asks again when there is another one", async () => {
  const other: Automation = {
    ...newAutomationDraft("/work/project", "codex", "model"), id: "other", name: "Name other", prompt: "prompt", nextRunAt: 0, createdAt: 1, updatedAt: 1,
  };
  let now: Automation | null = { ...other, id: "gone", name: "Name gone", updatedAt: 5 };
  const seen: unknown[] = [];
  invoke.mockImplementation(async (command: string, args: { updatedAt: number }) => {
    if (command === "automations_delete") {
      seen.push(args);
      if (now && args.updatedAt !== now.updatedAt) throw "This automation changed since you saw it.";
      now = null;
      return undefined;
    }
    return command.includes("run") ? [] : [...(now ? [now] : []), other];
  });
  await act(async () =>
    root.render(createElement(AutomationsView, { cwd: "/work/project", recents: [], onClose: vi.fn(), onLaunch: vi.fn(), onOpenSession: vi.fn() })),
  );
  await act(async () => container.querySelector<HTMLElement>('[aria-label="Open Name gone"]')!.click());
  const input = () => [...container.querySelectorAll<HTMLInputElement>("main input")].find((each) => /Name|Mine/.test(each.value))!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "Mine");
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const remove = async () => {
    await act(async () => container.querySelector<HTMLElement>('main button[aria-label="Automation actions"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) => each.textContent === "Delete automation")!.click());
  };
  ask.mockReset();
  // An agent rewrites it while the question is open.
  ask.mockImplementationOnce(async () => {
    now = { ...now!, prompt: "Written by an agent", updatedAt: 6 };
    return true;
  });
  ask.mockResolvedValueOnce(false);
  await remove();
  expect(seen).toEqual([{ id: "gone", updatedAt: 5 }]);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask.mock.calls[0][0]).not.toContain("meanwhile");
  expect(ask.mock.calls[1][0]).toContain("It changed meanwhile, and is shown as it is now. Delete “Name gone”");
  expect(now).not.toBeNull();
  expect(container.innerHTML).toContain("Written by an agent");
  // What the person had changed is still there.
  expect(input().value).toBe("Mine");
  expect(container.querySelector("main [role=alert]")).toBeNull();

  ask.mockResolvedValueOnce(true);
  await remove();
  expect(seen.at(-1)).toEqual({ id: "gone", updatedAt: 6 });
  expect(now).toBeNull();
  expect(container.querySelector('[aria-label="Open Name gone"]')).toBeNull();
  ask.mockReset().mockResolvedValue(true);
});
