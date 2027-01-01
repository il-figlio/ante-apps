// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message: vi.fn() }));
import { loadNotesConfig } from "../notesConfig";
import { NotesSettings } from "./NotesSettings";

afterEach(() => {
  cleanupMounted();
  localStorage.clear();
});

it("asks before a status, a priority or all settings are taken away", async () => {
  mount(createElement(NotesSettings));
  const { statuses, priorities } = loadNotesConfig();
  const press = (find: (button: HTMLButtonElement) => boolean) => act(async () => [...document.querySelectorAll("button")].find(find)!.click());
  const labelled = (label: string) => (button: HTMLButtonElement) => button.getAttribute("aria-label") === label;
  ask.mockResolvedValue(false);
  await press(labelled(`Remove ${statuses[0].name}`));
  await press(labelled(`Remove ${priorities[0].name}`));
  expect(loadNotesConfig()).toMatchObject({ statuses, priorities });
  ask.mockResolvedValue(true);
  await press(labelled(`Remove ${statuses[0].name}`));
  await press(labelled(`Remove ${priorities[0].name}`));
  expect(loadNotesConfig()).toMatchObject({ statuses: statuses.slice(1), priorities: priorities.slice(1) });
  ask.mockResolvedValue(false);
  await press((button) => button.textContent === "Reset to defaults");
  expect(loadNotesConfig().statuses).toHaveLength(statuses.length - 1);
  ask.mockResolvedValue(true);
  await press((button) => button.textContent === "Reset to defaults");
  expect(loadNotesConfig()).toMatchObject({ statuses, priorities });
});
