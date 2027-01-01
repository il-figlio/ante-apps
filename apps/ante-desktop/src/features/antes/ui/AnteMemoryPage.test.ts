// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const saveAnteFile = vi.fn(async (..._args: unknown[]) => "next-hash");
const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message: vi.fn() }));
vi.mock("../model/anteFiles", async (original) => ({
  ...(await original<object>()),
  saveAnteFile: (...args: unknown[]) => saveAnteFile(...args),
  editAnteFile: async (anteId: string, file: string, edit: (text: string) => string) =>
    saveAnteFile(anteId, file, edit(files.memory), files.memoryHash),
}));

const { MemoryPage, SoulPage } = await import("./AnteFilePages");

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const files = {
  id: "a",
  dir: "/d",
  soul: "# Soul\n\n## Role\nThe resident agent for this project.",
  soulHash: "s",
  memory: "i am a cool pirate\n- 2026-10-04 · The user's name is Nick\n",
  memoryHash: "m",
  memoryPath: "/d/MEMORY.md",
  topics: [],
};

it("shows memory as facts and forgets one without touching the rest", async () => {
  act(() =>
    root.render(
      createElement(MemoryPage, { anteId: "ante-1", files, onBack: () => {} }),
    ),
  );
  const facts = [...container.querySelectorAll("[data-memory-line]")].map((row) => row.textContent);
  expect(facts[0]).toBe("i am a cool pirate");
  expect(facts[1]).toContain("The user's name is Nick");
  await act(async () => (container.querySelector('[aria-label="Forget: i am a cool pirate"]') as HTMLElement).click());
  expect(saveAnteFile).toHaveBeenCalledWith(
    "ante-1",
    "memory",
    "- 2026-10-04 · The user's name is Nick\n",
    "m",
  );
});

it("adds a fact typed in the Memory page as a dated entry", async () => {
  saveAnteFile.mockClear();
  act(() =>
    root.render(
      createElement(MemoryPage, { anteId: "ante-1", files, onBack: () => {} }),
    ),
  );
  const add = container.querySelector('[aria-label="Add memory"]') as HTMLElement;
  act(() => add.click());
  const input = container.querySelector('[aria-label="New memory"]') as HTMLTextAreaElement;
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    set.call(input, "Deploys go through Fly");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const [, , text, hash] = saveAnteFile.mock.calls[0] as unknown as string[];
  expect(text).toMatch(/- \d{4}-\d{2}-\d{2} · Deploys go through Fly\n$/);
  expect(text.startsWith(files.memory)).toBe(true);
  expect(hash).toBe("m");
});

it("saves the soul and a fact when the page closes without the field being left", async () => {
  const type = (label: string, text: string) =>
    act(() => {
      const input = container.querySelector(`[aria-label="${label}"]`) as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  saveAnteFile.mockClear();
  act(() => root.render(createElement(SoulPage, { anteId: "ante-2", agent: { name: "Ada" } as never, files })));
  type("Ada soul", "# Soul\n\nMine");
  await act(async () => root.unmount());
  expect(saveAnteFile).toHaveBeenCalledExactlyOnceWith("ante-2", "soul", "# Soul\n\nMine", "s");
  saveAnteFile.mockClear();
  root = createRoot(container);
  act(() => root.render(createElement(MemoryPage, { anteId: "ante-1", files, onBack: () => {} })));
  act(() => (container.querySelector('[aria-label="Add memory"]') as HTMLElement).click());
  type("New memory", "Half typed");
  await act(async () => root.unmount());
  expect(saveAnteFile).toHaveBeenCalledTimes(1);
  expect(saveAnteFile.mock.calls[0][2]).toContain("Half typed");
  root = createRoot(container);
});

it("toggles Soul instructions in the open Markdown draft without replacing typed notes", async () => {
  saveAnteFile.mockClear();
  await act(async () => root.render(createElement(SoulPage, {
    anteId: "soul-templates", agent: { name: "Ada" } as never, files,
  })));
  const input = container.querySelector<HTMLTextAreaElement>('[aria-label="Ada soul"]')!;
  const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(box.checked).toBe(false);
  expect(saveAnteFile).not.toHaveBeenCalled();
  const mine = "# Soul\n\nPersonal note";
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, mine);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => box.click());
  expect(box.checked).toBe(true);
  expect(input.value).toBe(mine + "\n- Lead with the answer.");
  expect(saveAnteFile).toHaveBeenCalledExactlyOnceWith("soul-templates", "soul", input.value, "s");
  ask.mockResolvedValueOnce(false);
  await act(async () => box.click());
  expect(input.value).toBe(mine + "\n- Lead with the answer.");
  expect(box.checked).toBe(true);
  expect(saveAnteFile).toHaveBeenCalledTimes(1);
  await act(async () => box.click());
  expect(input.value).toBe(mine);
  expect(box.checked).toBe(false);
  expect(saveAnteFile).toHaveBeenLastCalledWith("soul-templates", "soul", mine, "next-hash");
});

it("leaves Soul conflicts to the existing editor and never applies a template over a newer file", async () => {
  const { AnteFileConflict } = await import("../model/anteFiles");
  saveAnteFile.mockClear().mockRejectedValueOnce(new AnteFileConflict());
  const show = (soul: string, soulHash: string) =>
    act(async () => root.render(createElement(SoulPage, {
      anteId: "soul-conflict", agent: { name: "Ada" } as never, files: { ...files, soul, soulHash },
    })));
  await show("# Soul\nKeep this.", "old");
  const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => box.click());
  await show("# Soul\nNewer note.", "new");
  expect(box.closest("fieldset")!.disabled).toBe(true);
  expect(container.querySelector("textarea")!.value).toBe("# Soul\nKeep this.\n- Lead with the answer.");
  expect(saveAnteFile).toHaveBeenCalledExactlyOnceWith(
    "soul-conflict", "soul", "# Soul\nKeep this.\n- Lead with the answer.", "old",
  );
  await act(async () => {
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Use theirs")!.click();
  });
  expect(container.querySelector("textarea")!.value).toBe("# Soul\nNewer note.");
  expect(box.checked).toBe(false);
  expect(saveAnteFile).toHaveBeenCalledTimes(1);
});
