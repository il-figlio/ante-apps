// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import {
  parseAnteCatalog,
  parseAnteCredentials,
} from "../../../integrations/harness/providers/ante/anteProtocol";

const spawned = vi.hoisted(() => [] as string[][]);
const held = vi.hoisted(() => ({ until: undefined as Promise<void> | undefined }));
const snapshot = vi.hoisted(() => ({
  loaded: true, loading: false, error: null, providers: [] as unknown[], credentials: [] as unknown[],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../../integrations/harness/core/child", async (original) => ({
  ...(await original<object>()),
  resolveAnteBinary: async () => ({ path: "/x/ante" }),
}));
vi.mock("../connections/anteLogin", async (original) => ({
  ...(await original<object>()),
  runAnteAuth: ({ args }: { args: string[] }) => {
    spawned.push(args);
    return { state: () => ({ phase: "running", tail: "" }), done: held.until ? held.until.then(() => ({ phase: "succeeded", tail: "" })) : Promise.resolve({ phase: "cancelled", tail: "" }) };
  },
}));
vi.mock("../../../integrations/harness/providers/ante/anteSnapshot", async (original) => ({
  ...(await original<object>()),
  getAnteSnapshot: () => snapshot,
  subscribeAnteSnapshot: () => () => {},
}));

import { signInAnte } from "../connections/anteAuthController";
import { AnteAccountsPanel, AnteFirstRun } from "./AnteAccountsPanel";
import { AnteConnectionsSection } from "./AnteConnectionsSection";

const catalog = parseAnteCatalog(JSON.stringify({
  providers: [
    { id: "antix", display_name: "Antix", credential: ["oauth:antix", "secret:antix"], preferred_models: [{ id: "m" }] },
    { id: "openai-subscription", display_name: "OpenAI Subscription", credential: "oauth:openai", preferred_models: [{ id: "m" }] },
    { id: "anthropic-subscription", display_name: "Anthropic Subscription", credential: "oauth:anthropic", preferred_models: [{ id: "m" }] },
    { id: "anthropic", display_name: "Anthropic API", credential: ["env:ANTHROPIC_API_KEY", "secret:anthropic"], preferred_models: [{ id: "m" }] },
    { id: "brand-new-subscription", display_name: "Brand New", credential: "oauth:brand-new", preferred_models: [{ id: "m" }] },
  ],
}));
const login = (state: string) =>
  parseAnteCredentials(JSON.stringify({
    credentials: [{ reference: "oauth:anthropic", kind: "oauth", name: "anthropic", state, used_by: ["anthropic-subscription"] }],
  }));

const screens = {
  settings: () => createElement(AnteConnectionsSection, { cwd: "~" } as never),
  picker: () => createElement(AnteAccountsPanel, { cwd: "~", defaultOpen: true, onNavigate: () => {} }),
  "first run": () => createElement(AnteFirstRun, { cwd: "~", onNavigate: () => {} }),
};

/** Presses every button there is, and the ones those reveal, filling in any text field on the way. */
async function pressEverything(make: () => ReturnType<typeof createElement>) {
  const seen = new Set<string>();
  // Many buttons just say "Sign in" or "Connect", so the row around one is part of its name.
  const nameOf = (b: Element) => `${b.getAttribute("aria-label") ?? b.textContent} in ${b.parentElement?.textContent}`;
  for (let round = 0; round < 60; round++) {
    const page = mount(make());
    let pressed = false;
    // Each round starts afresh, then presses the unseen buttons in turn.
    for (let step = 0; step < 12; step++) {
      const next = [...page.container.querySelectorAll("button")].find(
        (b) => !b.disabled && !seen.has(nameOf(b)),
      );
      if (!next) break;
      seen.add(nameOf(next));
      pressed = true;
      await page.act(async () => next.click());
      for (const field of page.container.querySelectorAll("input"))
        await page.act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "work");
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
    }
    page.unmount();
    if (!pressed) return seen;
  }
  return seen;
}
const logins = () => spawned.filter(([, verb]) => verb === "login").map((args) => args[2]);

beforeEach(() => {
  spawned.length = 0;
  snapshot.providers = catalog;
  snapshot.credentials = [];
});
afterEach(() => {
  cleanupMounted();
  vi.unstubAllEnvs();
});

it.each(Object.entries(screens))("without account sign-in, no button on %s starts one", async (_name, screen) => {
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  for (const credentials of [[], login("valid"), login("expired")]) {
    snapshot.credentials = credentials;
    await pressEverything(screen);
  }
  expect(logins().filter((name) => !/^antix(\/|$)/.test(name))).toEqual([]);
  expect(logins()).toContain("antix");
});

it.each(Object.entries(screens))("by default %s still offers both", async (_name, screen) => {
  await pressEverything(screen);
  expect(logins()).toEqual(expect.arrayContaining(["openai", "anthropic", "antix"]));
});

it("refuses the sign-in itself, whoever asks", async () => {
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  for (const name of ["openai", "anthropic/work", "openai-subscription", "brand-new"]) await signInAnte(name, "~");
  expect(spawned).toEqual([]);
});

it("shows a login made in a terminal, with sign out and nothing else", () => {
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  snapshot.credentials = login("expired");
  const page = mount(screens.settings());
  expect(page.text()).toContain("Signed in with Ante in a terminal");
  expect(page.text()).toContain("Sign out");
  expect(page.text()).not.toMatch(/Reconnect|Add Anthropic account|Brand New|OpenAI account/);
});

it("gives a newcomer a clear first step", () => {
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  const text = mount(screens["first run"]()).text();
  expect(text).toMatch(/Add an API key/);
  expect(text).toMatch(/Sign in to Antix/);
  expect(text).not.toMatch(/to use Ante|Claude Code|Codex/);
  expect(text).not.toMatch(/Sign in to (OpenAI|Anthropic)/);
});

/** Presses a button of the form that is open, and gives back what ends the run of `ante` that this starts. */
async function sending(page: ReturnType<typeof mount>, press: string) {
  let end!: () => void;
  held.until = new Promise((resolve) => (end = resolve));
  await page.act(async () => [...page.container.querySelectorAll("input")].at(-1)!.closest("form, .items-center:has(input + button)")!.querySelectorAll("button").forEach((b) => b.textContent === press && b.click()));
  held.until = undefined;
  return () => page.act(async () => end());
}
const fill = (page: ReturnType<typeof mount>, selector: string, text: string) =>
  page.act(async () => {
    const field = page.container.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps an API key that was typed while another was being saved", async () => {
  const page = mount(screens.settings());
  const key = '[aria-label$=" API key"]';
  await page.act(async () => [...page.container.querySelectorAll("button")].find((b) => b.textContent === "Add key")!.click());
  await fill(page, key, "sk-test-first-000000000000");
  let end = await sending(page, "Save");
  await fill(page, key, "sk-test-second-00000000000");
  await end();
  expect(page.container.querySelector<HTMLInputElement>(key)?.value).toBe("sk-test-second-00000000000");
  end = await sending(page, "Save");
  await end();
  expect(page.container.querySelector(key)).toBeNull();
});

it("keeps an account label that was typed during a sign-in", async () => {
  snapshot.credentials = login("valid");
  const page = mount(screens.picker());
  const label = '[aria-label="Account label"]';
  await page.act(async () => [...page.container.querySelectorAll("button")].find((b) => /^More actions/.test(b.getAttribute("aria-label") ?? ""))!.click());
  await page.act(async () => [...page.container.querySelectorAll("button")].find((b) => b.textContent === "Add account")!.click());
  await fill(page, label, "work");
  let end = await sending(page, "Sign in");
  await fill(page, label, "personal");
  await end();
  expect(page.container.querySelector<HTMLInputElement>(label)?.value).toBe("personal");
  end = await sending(page, "Sign in");
  await end();
  expect(page.container.querySelector(label)).toBeNull();
});
