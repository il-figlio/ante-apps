// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount, renderToText } from "../../../../tests/support/render";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: "main" }),
}));
vi.mock("../../../platform/tauri/fs", () => ({ homeDir: vi.fn(async () => "/Users/u") }));

const auth = vi.hoisted(() => ({ hasValidCredential: false, hasUsableRoute: false }));
vi.mock("../../ante/ui/useAnteAuth", () => ({
  useAnteAuth: () => ({ view: auth }),
}));
// The real panel's "Manage accounts…" and API-key "Connect" call
// openAnteAccountsSettings(); the stub does exactly that.
vi.mock("../../ante/ui/AnteAccountsPanel", async () => {
  const { createElement: h } = await import("react");
  const { openAnteAccountsSettings } = await import("../../ante/anteEvents");
  return {
    AnteAccountsPanel: () =>
      h("div", null,
        h("button", { type: "button", onClick: () => openAnteAccountsSettings() }, "Manage accounts…"),
        h("button", { type: "button", onClick: () => openAnteAccountsSettings("openai") }, "OpenAI API"),
        h("button", { type: "button", onClick: () => openAnteAccountsSettings("anthropic") }, "Anthropic API"),
      ),
  };
});
vi.mock("./BootSplash", async () => {
  const { createElement: h } = await import("react");
  return {
    AntigmaMark: () => null,
    BootSplash: ({ onDone }: { onDone: () => void }) =>
      h("button", { type: "button", onClick: onDone }, "splash-done"),
  };
});

import { invoke } from "@tauri-apps/api/core";
import {
  AccountStep,
  DoneStep,
  EngineStep,
  terminalSetupOffered,
  WaitStep,
  WorkspaceStep,
} from "./OnboardingSteps";
import { OnboardingGate } from "./OnboardingGate";
import type { OnboardingState } from "../model/onboardingApi";
import type { ReadinessItem } from "../model/readiness";

const noop = () => {};

const state: OnboardingState = {
  schema: 1,
  completedAt: null,
  mode: null,
  anteBin: null,
  workspaceRoot: null,
  installedVersion: null,
  detected: { path: null, version: null },
  install: { supported: true, scriptUrl: "https://ante.run/install.sh" },
  firstRun: true,
  isExistingUser: false,
};

const items: ReadinessItem[] = [
  { id: "engine", label: "ante engine", status: "ready", detail: "ante 0.9.0", fix: null },
  { id: "markets", label: "Markets", status: "attention", detail: "Not set up.", fix: "Set it up in Settings › Markets." },
];

beforeEach(() => {
  auth.hasValidCredential = false;
  auth.hasUsableRoute = false;
  vi.mocked(invoke).mockReset();
  sessionStorage.clear();
});
afterEach(() => {
  cleanupMounted();
  vi.useRealTimers();
});

describe("every step has exactly one primary action and no dead link", () => {
  const cases: [string, () => ReturnType<typeof createElement>][] = [
    ["engine: use", () => createElement(EngineStep, { plan: { kind: "use", path: "/a/ante", version: "0.8.0", upgradeTo: null }, onContinue: noop, onSkip: noop })],
    ["engine: use with upgrade", () => createElement(EngineStep, { plan: { kind: "use", path: "/a/ante", version: "0.8.0", upgradeTo: "0.9.0" }, onContinue: noop, onSkip: noop })],
    ["engine: install", () => createElement(EngineStep, { plan: { kind: "install", latestVersion: "0.9.0" }, onContinue: noop, onSkip: noop })],
    ["engine: unavailable", () => createElement(EngineStep, { plan: { kind: "unavailable" }, onContinue: noop, onSkip: noop })],
    ["workspace", () => createElement(WorkspaceStep, { initial: "/Users/u/Ante", onBack: noop, onContinue: noop })],
    ["account: signed out", () => createElement(AccountStep, { onBack: noop, onContinue: noop })],
    ["done: checking", () => createElement(DoneStep, { readiness: null, busy: false, error: null, onFinish: noop })],
    ["done: checked", () => createElement(DoneStep, { readiness: items, busy: false, error: null, onFinish: noop })],
    ["done: failed finish", () => createElement(DoneStep, { readiness: items, busy: false, error: "boom", onFinish: noop, onContinueAnyway: noop })],
    ["wait", () => createElement(WaitStep, { onTakeOver: noop })],
  ];
  for (const [name, make] of cases) {
    it(name, () => {
      const { html } = renderToText(make());
      expect(html.match(/data-primary="true"/g)?.length).toBe(1);
      // Sign-in is a button wired to an action, never an anchor or a bare href.
      expect(html).not.toMatch(/<a[\s>]/);
      expect(html).not.toContain('href="#"');
    });
  }

  it("account: signed in", () => {
    auth.hasValidCredential = true;
    auth.hasUsableRoute = true;
    const { html, text } = renderToText(createElement(AccountStep, { onBack: noop, onContinue: noop }));
    expect(html.match(/data-primary="true"/g)?.length).toBe(1);
    expect(text).toContain("Continue");
  });
});

describe("AccountStep", () => {
  it("catches the panel's Settings requests (dead before the shell mounts) and carries them forward", () => {
    const onContinue = vi.fn();
    const m = mount(createElement(AccountStep, { onBack: noop, onContinue }));
    expect(m.text()).toContain("Skip for now");
    m.click("Manage accounts…");
    expect(m.text()).toContain("Continue, then open Accounts");
    expect(m.text()).toContain("Accounts opens as soon as setup finishes");
    m.click("[data-primary]");
    expect(onContinue).toHaveBeenCalledWith({ openAccounts: true });
  });

  it("carries the last requested API key provider through the account step", () => {
    const onContinue = vi.fn();
    const m = mount(createElement(AccountStep, { onBack: noop, onContinue }));
    m.click("OpenAI API");
    m.click("Anthropic API");
    m.click("[data-primary]");
    expect(onContinue).toHaveBeenCalledWith({ openAccounts: true, providerId: "anthropic" });
  });

  it("a subsequent general request clears the provider", () => {
    const onContinue = vi.fn();
    const m = mount(createElement(AccountStep, { onBack: noop, onContinue }));
    m.click("Anthropic API");
    m.click("Manage accounts…");
    m.click("[data-primary]");
    expect(onContinue).toHaveBeenCalledWith({ openAccounts: true });
  });

  it("a saved account without an assigned model remains optional", () => {
    auth.hasValidCredential = true;
    const m = mount(createElement(AccountStep, { onBack: noop, onContinue: noop }));
    expect(m.text()).toContain("Skip for now");
    expect(m.text()).toContain("subscription");
    expect(m.text()).toContain("API key");
  });

  it("plain continue does not ask for Settings", () => {
    const onContinue = vi.fn();
    const m = mount(createElement(AccountStep, { onBack: noop, onContinue }));
    m.click("[data-primary]");
    expect(onContinue).toHaveBeenCalledWith({ openAccounts: false });
  });
});

describe("DoneStep readiness", () => {
  it("lists each area with a status word and the fix for what is missing", () => {
    const { text } = renderToText(
      createElement(DoneStep, { readiness: items, busy: false, error: null, onFinish: noop }),
    );
    expect(text).toContain("ante engine");
    expect(text).toContain("Ready");
    expect(text).toContain("Needs attention");
    expect(text).toContain("Set it up in Settings › Markets.");
    expect(text).toContain("Nothing here blocks opening the app");
  });
  it("never blocks Open Ante while checks run", () => {
    const m = mount(createElement(DoneStep, { readiness: null, busy: false, error: null, onFinish: noop }));
    expect(m.text()).toContain("Checking your setup");
    expect(m.query<HTMLButtonElement>("[data-primary]")?.disabled).toBe(false);
  });
});

describe("OnboardingGate across windows", () => {
  const child = createElement("div", { id: "app" }, "the app");

  it("the first window runs the flow", async () => {
    const m = mount(createElement(OnboardingGate, { initial: state, windowLabel: "main" }, child));
    expect(m.text()).toBe("splash-done");
    m.click("splash-done");
    expect(m.text()).toContain("Install the ante engine");
  });

  it("a later window waits, then opens the app when setup completes", async () => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockResolvedValue({ ...state, firstRun: true });
    const m = mount(createElement(OnboardingGate, { initial: state, windowLabel: "main-2" }, child));
    expect(m.text()).toContain("Finishing setup in your other window");
    expect(m.query("#app")).toBeNull();
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(m.query("#app")).toBeNull(); // still unfinished
    vi.mocked(invoke).mockResolvedValue({ ...state, firstRun: false, completedAt: 1, mode: "installed" });
    await m.act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(m.query("#app")).not.toBeNull();
    expect(invoke).toHaveBeenCalledWith("onboarding_state");
  });

  it("a later window can take over when the first one is gone", () => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockResolvedValue({ ...state });
    const m = mount(createElement(OnboardingGate, { initial: state, windowLabel: "main-2" }, child));
    m.click("Set up in this window instead");
    expect(m.text()).toContain("Install the ante engine");
  });

  it("a window reloaded after 'Run onboarding again' owns the flow", () => {
    sessionStorage.setItem("ante:onboarding-owner", "1");
    const m = mount(createElement(OnboardingGate, { initial: state, windowLabel: "main-2" }, child));
    expect(m.text()).toContain("Install the ante engine");
  });

  it("plays the primary splash once on returning launches without repeating setup", () => {
    const done = { ...state, firstRun: false, completedAt: 1, mode: "skipped" as const };
    const m = mount(createElement(OnboardingGate, { initial: done, windowLabel: "main" }, child));
    expect(m.text()).toBe("splash-done");
    m.click("splash-done");
    expect(m.text()).toBe("the app");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("window transfers and returning secondary windows go straight to the app", () => {
    expect(mount(createElement(OnboardingGate, { initial: null, windowLabel: "main" }, child)).query("#app")).not.toBeNull();
    expect(mount(createElement(OnboardingGate, { initial: null, windowLabel: "main-2" }, child)).query("#app")).not.toBeNull();
    const done = { ...state, firstRun: false, completedAt: 1, mode: "skipped" as const };
    expect(mount(createElement(OnboardingGate, { initial: done, windowLabel: "main-2" }, child)).query("#app")).not.toBeNull();
  });
});

describe("Terminal (PATH) setup is only offered for the default folder", () => {
  it("helper", () => {
    expect(terminalSetupOffered(null)).toBe(true);
    expect(terminalSetupOffered("~/.ante/bin/")).toBe(true);
    expect(terminalSetupOffered("/Users/u/Downloads")).toBe(false);
    expect(terminalSetupOffered("/usr/local/bin")).toBe(false);
    // The picker returns absolute paths.
    expect(terminalSetupOffered("/Users/u/.ante/bin", "/Users/u")).toBe(true);
    expect(terminalSetupOffered("/Users/u/.ante/bin/", "/Users/u/")).toBe(true);
    expect(terminalSetupOffered("/opt/me/.ante/bin", "/opt/me")).toBe(true);
    expect(terminalSetupOffered("/Users/u/.ante/bin")).toBe(true);
    expect(terminalSetupOffered("/Users/other/.ante/bin", "/Users/u")).toBe(false);
    expect(terminalSetupOffered("/Users/u/.ante/bin/sub", "/Users/u")).toBe(false);
    expect(terminalSetupOffered("/Users/u/Downloads", "/Users/u")).toBe(false);
  });

  it("choosing a custom folder removes the checkbox and installs without PATH", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue("/Users/u/Downloads");
    vi.mocked(invoke).mockResolvedValue({
      anteBin: "/Users/u/Downloads/ante",
      version: "0.9.0",
      installed: true,
      pathSetup: null,
    });
    const m = mount(
      createElement(EngineStep, { plan: { kind: "install", latestVersion: "0.9.0" }, onContinue: noop, onSkip: noop }),
    );
    expect(m.text()).toContain("Make ante available in Terminal");
    await m.act(async () => {
      (m.container.querySelector('input[type="checkbox"]') as HTMLInputElement).click();
    });
    await m.act(async () => {
      m.click("Choose…");
    });
    expect(m.text()).not.toContain("Make ante available in Terminal");
    expect(m.container.querySelector('[data-testid="path-setup-unavailable"]')).not.toBeNull();
    await m.act(async () => {
      m.click("[data-primary]");
    });
    expect(invoke).toHaveBeenCalledWith("onboarding_install_ante", { dest: "/Users/u/Downloads", addToPath: false });
  });
});

describe("installing from ante.run", () => {
  it("names the release, its size and how it is verified, and offers Antigma's Terminal installer", () => {
    const release = { loading: false, error: null, size: 14_684_012, retry: noop };
    const m = mount(
      createElement(EngineStep, { plan: { kind: "install", latestVersion: "0.3.8" }, onContinue: noop, onSkip: noop, release }),
    );
    expect(m.text()).toContain("Downloads ante 0.3.8 (14.7 MB) from ante.run");
    expect(m.text()).toContain("SHA-256");
    expect(m.text()).toContain("curl -fsSL https://ante.run/install.sh | bash");
  });

  it("shows a failed release lookup with Retry, and still lets the user install", () => {
    const retry = vi.fn();
    const release = { loading: false, error: "could not reach download.ante.run", size: null, retry };
    const m = mount(
      createElement(EngineStep, { plan: { kind: "install", latestVersion: null }, onContinue: noop, onSkip: noop, release }),
    );
    expect(m.text()).toContain("Could not look up the current release: could not reach download.ante.run");
    m.click("Retry");
    expect(retry).toHaveBeenCalled();
    expect(m.query<HTMLButtonElement>("[data-primary]")?.disabled).toBe(false);
  });

  it("where the app cannot install, Check again finds an ante installed in Terminal", async () => {
    const onRecheck = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const m = mount(createElement(EngineStep, { plan: { kind: "unavailable" }, onContinue: noop, onSkip: noop, onRecheck }));
    expect(m.text()).toContain("curl -fsSL https://ante.run/install.sh | bash");
    await m.act(async () => {
      m.click("Check again");
    });
    expect(m.text()).toContain("No ante found yet");
    await m.act(async () => {
      m.click("Check again");
    });
    expect(onRecheck).toHaveBeenCalledTimes(2);
    expect(m.text()).not.toContain("No ante found yet");
  });
});
