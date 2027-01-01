// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { CreateSandboxForm } from "../../connections/ui/CreateSandboxForm";
import { AzureDevOpsSettings, GitlabSettings, LinearSettings } from "./SettingsView";

vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {}, emit: async () => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true) }));

afterEach(cleanupMounted);

function Sandbox() {
  const [working, onWorking] = useState(false);
  return createElement(CreateSandboxForm, { working, onWorking, onConnect: () => {} });
}

// The field is emptied, and often gone, once the token is saved. Until then it takes no other.
it.each([
  ["GitLab", GitlabSettings, "GitLab access token"],
  ["Azure DevOps", AzureDevOpsSettings, "Azure DevOps personal access token"],
  ["Linear", LinearSettings, "Linear API key"],
  ["a sandbox", Sandbox, "exe.dev API token"],
])("the token for %s is locked while it is being saved", async (_name, Form, label) => {
  let refuse: ((reason: Error) => void) | undefined;
  vi.mocked(invoke).mockImplementation((_command, args) =>
    JSON.stringify(args ?? {}).includes("fake-token")
      ? new Promise((_, reject) => (refuse = reject))
      : Promise.resolve(_command.includes("status") && label.startsWith("exe") ? [] : { connected: false, url: "https://example.com" }),
  );
  const page = mount(createElement(Form));
  await page.act(async () => {});
  const field = () => page.container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await page.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "fake-token");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const fields = () => [...page.container.querySelectorAll("input")].filter((input) => /password|url/.test(input.type));
  expect(fields().some((input) => input.readOnly)).toBe(false);
  await page.act(async () => [...page.container.querySelectorAll("button")].find((b) => /^(Save|Connect)/.test(b.textContent ?? "") && !b.disabled)!.click());
  expect(refuse).toBeDefined();
  expect(fields().every((input) => input.readOnly)).toBe(true);
  await page.act(async () => refuse!(new Error("refused")));
  expect(field().readOnly).toBe(false);
  expect(field().value).toBe("fake-token");
});
