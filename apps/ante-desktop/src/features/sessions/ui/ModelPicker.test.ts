// @vitest-environment happy-dom
import { act, createElement, type CSSProperties, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../integrations/harness/core/availability", () => ({
  getHarnessAvailabilitySnapshot: () => 0,
  hasProbedHarnessAvailability: () => true,
  isHarnessAvailable: () => true,
  probeHarnessAvailability: () => Promise.resolve(),
  subscribeHarnessAvailability: () => () => undefined,
}));

const refreshHarnessCatalogs = vi.hoisted(() =>
  vi.fn((_harnesses: string[], _options?: { force?: boolean }) => Promise.resolve()),
);
vi.mock("../../../integrations/harness/core/registry", () => ({
  refreshHarnessCatalogs,
}));

vi.mock("../../../shared/ui/Popover", () => ({
  Popover: ({
    children,
    role,
    className,
    tabIndex,
    onKeyDown,
    ...props
  }: {
    children: ReactNode;
    role?: string;
    className?: string;
    tabIndex?: number;
    onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
    minHeight?: number;
    maxHeight?: number;
    style?: CSSProperties;
    anchor?: unknown;
    side?: string;
    "aria-label"?: string;
    "data-model-picker"?: boolean;
  }) =>
    createElement(
      "div",
      {
        role,
        className,
        tabIndex,
        onKeyDown,
        style: props.style,
        "data-min-height": props.minHeight,
        "data-max-height": props.maxHeight,
        "data-anchor-element":
          props.anchor instanceof HTMLElement ||
          (typeof props.anchor === "object" &&
            props.anchor != null &&
            "current" in props.anchor &&
            props.anchor.current instanceof HTMLElement)
            ? "true"
            : "false",
        "data-side": props.side,
        "aria-label": props["aria-label"],
        "data-model-picker": props["data-model-picker"] ? "" : undefined,
      },
      children,
    ),
}));

import { ModelControlPills, ModelPicker } from "./ModelPicker";
import {
  resetHarnessModelOverlays,
  saveRecentModelChoice,
  setHarnessModels,
} from "../model/models";

import type { HarnessId } from "../model/session";

vi.mock("../../ante/ui/AnteFlyoutBody", () => ({
  AnteFlyoutBody: ({ children }: { children: ReactNode }) => children,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetHarnessModelOverlays();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  resetHarnessModelOverlays();
  container.remove();
  vi.unstubAllGlobals();
});

function hover(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
}

function contextMenu(element: Element) {
  act(() => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 80,
      }),
    );
  });
}

function keyDown(target: EventTarget, key: string) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
}

function inputText(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("model picker", () => {
  it("shows one panel at a time on narrow windows, preserving search, Back and keyboard selection", async () => {
    vi.stubGlobal("innerWidth", 504);
    const onChange = vi.fn();
    const provider = { id: "anthropic-subscription", name: "Anthropic subscription · team" };
    const choices = ["Opus", "Sonnet"].map(name => ({
      id: `ante:team~claude-${name.toLowerCase()}-5-6`,
      harness: "ante" as const, name: `Claude ${name} 5.6`, provider,
    }));
    setHarnessModels("ante", choices);
    act(() => root.render(createElement(ModelPicker, {
      harness: "ante", model: choices[0].id, values: {},
      onChange, onSettingsChange: vi.fn(),
    })));
    const menu = () => container.querySelector('[aria-label="Model and settings"]')!;
    const search = () => container.querySelector<HTMLInputElement>('[aria-label="Search models"]')!;
    const nextFrame = () => act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    act(() => container.querySelector("button")!.click());
    hover(menu().querySelector('[role="menuitem"]')!);
    expect(search()).toBeNull();
    keyDown(menu(), "ArrowRight");
    await nextFrame();
    expect(document.activeElement).toBe(search());
    expect(menu()).toBeNull();
    keyDown(search(), "ArrowLeft");
    expect(menu()).not.toBeNull();
    expect(search()).toBeNull();
    act(() => menu().querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    inputText(search(), "Sonnet");
    keyDown(search(), "ArrowLeft");
    expect(search().value).toBe("Sonnet");
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Back to model and settings"]')!.click());
    expect(menu()).not.toBeNull();
    keyDown(menu(), "Enter");
    await nextFrame();
    expect(search().value).toBe("Sonnet");
    expect(document.activeElement).toBe(search());
    keyDown(search(), "Enter");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("ante", choices[1].id);
  });

  it("uses the connection mark when the CLI has newer models than the registry", () => {
    const provider = { id: "anthropic-subscription~anthropic/team", name: "Anthropic subscription · team" };
    const choices = ["opus", "sonnet"].map((family) => ({
      id: `ante:team~claude-${family}-5-6`,
      nativeId: `claude-${family}-5-6`,
      harness: "ante" as const, provider, name: `Claude ${family} 5.6`,
    }));
    setHarnessModels("ante", choices);
    act(() => root.render(createElement(ModelPicker, {
      harness: "ante", model: choices[0].id, values: {},
      onChange: vi.fn(), onSettingsChange: vi.fn(),
    })));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
    hover(container.querySelector('[role="menuitem"][aria-haspopup="menu"]')!);
    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options).toHaveLength(2);
    for (const option of options) {
      const logo = option.querySelector("[data-provider-logo]");
      expect(logo?.getAttribute("data-provider-logo")).toMatch(/^anthropic(-subscription)?$/);
      expect(logo?.querySelector("path")).not.toBeNull();
    }
  });

  it("checks the current Ante catalog again when reopened, even with a populated picker", () => {
    const old = { id: "ante:anthropic-subscription~team~claude-opus-5-5", name: "Claude Opus 5.5", harness: "ante" as const };
    const newer = { ...old, id: "ante:anthropic-subscription~team~claude-opus-5-6", name: "Claude Opus 5.6" };
    const onChange = vi.fn();
    setHarnessModels("ante", [old]);
    act(() => root.render(createElement(ModelPicker, {
      harness: "ante", model: old.id, values: {},
      onChange, onSettingsChange: vi.fn(),
    })));
    const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    act(() => trigger().click());
    act(() => trigger().click());
    refreshHarnessCatalogs.mockClear();
    refreshHarnessCatalogs.mockImplementationOnce(async (harnesses, options) => {
      if (harnesses.includes("ante") && options?.force) setHarnessModels("ante", [old, newer]);
    });
    act(() => trigger().click());
    expect(refreshHarnessCatalogs).toHaveBeenCalledWith(["ante"], { force: true });
    expect(trigger().textContent).toContain("Opus 5.5");
    expect(onChange).not.toHaveBeenCalled();
    hover(container.querySelector('[role="menuitem"][aria-haspopup="menu"]')!);
    inputText(container.querySelector('input[aria-label="Search models"]')!, "Opus 5.6");
    const option = container.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.textContent).toContain("Opus 5.6");
    expect(refreshHarnessCatalogs.mock.calls.filter(([ids]) => ids.includes("ante"))).toHaveLength(1);
    act(() => option.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("ante", newer.id);
  });

  it("shows the Ante model route on the trigger, menu and filtered choices", () => {
    const choices = ["team", "home"].map((account) => ({
      harness: "ante" as const,
      name: "Example",
      id: `ante:test-${account}`,
      provider: { id: account, name: `Anthropic subscription · ${account}` },
    }));
    setHarnessModels("ante", choices);
    const onChange = vi.fn();
    act(() =>
      root.render(createElement(ModelPicker, {
        harness: "ante", model: choices[0].id, values: {},
        onChange, onSettingsChange: vi.fn(),
      })),
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    expect(trigger.textContent).toContain(choices[0].provider.name);
    expect(trigger.getAttribute("aria-label")).toContain(choices[0].provider.name);
    act(() => trigger.click());
    const row = container.querySelector<HTMLButtonElement>('[role="menuitem"][aria-haspopup="menu"]')!;
    expect(row.textContent).toContain(choices[0].provider.name);
    expect(row.getAttribute("aria-label")).toBe(`Model: Example · ${choices[0].provider.name}`);
    hover(row);
    inputText(container.querySelector('input[aria-label="Search models"]')!, "home");
    const options = container.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain(choices[1].provider.name);
    expect(options[0].getAttribute("aria-label")).toContain(choices[1].provider.name);
    act(() => options[0].click());
    expect(onChange).toHaveBeenCalledWith("ante", choices[1].id);
  });

  it("keeps a long Ante model route accessible when the compact label is hidden", () => {
    const route = "OpenAI subscription · Design and engineering";
    const model = { harness: "ante" as const, id: "ante:example", name: "Example" };
    setHarnessModels("ante", [{ ...model, provider: { id: "route", name: route } }]);
    act(() =>
      root.render(createElement(ModelPicker, {
        harness: "ante", model: model.id, values: {}, variant: "text",
        labelClassName: "@max-sm:hidden", onChange: vi.fn(), onSettingsChange: vi.fn(),
      })),
    );
    const trigger = container.querySelector("button")!;
    expect(trigger.getAttribute("aria-label")).toBe(`Ante, ${route}, Example`);
    expect(trigger.title).toContain(route);
    const detail = trigger.querySelector("bdi")!;
    expect(detail.textContent).toBe(route);
    expect(detail.closest('[class~="@max-sm:hidden"]')).not.toBeNull();
  });

  it("does not invent a provider for the automatic Ante default", () => {
    act(() =>
      root.render(createElement(ModelPicker, {
        harness: "ante", model: "ante:default", values: {},
        onChange: vi.fn(), onSettingsChange: vi.fn(),
      })),
    );
    expect(container.querySelector("button")?.textContent).toBe("Ante default");
  });

  it("shows the model name and effort in the combined picker", () => {
    const onChange = vi.fn();
    const onSettingsChange = vi.fn();
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "grok",
          model: "grok:grok-4.6",
          values: { effort: "high" },
          onChange,
          onSettingsChange,
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    expect(trigger.textContent).toBe("Grok 4.6High");
    expect(trigger.getAttribute("aria-label")).toBe(
      "Grok Build Grok 4.6, effort High",
    );
    expect(trigger.querySelector(".text-content\\/50")?.textContent).toBe(
      "High",
    );
    expect(trigger.querySelector("svg")).not.toBeNull();

    act(() => trigger.click());
    const modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    expect(modelRow.textContent).toContain("Grok 4.6");
    expect(modelRow.querySelectorAll("svg")).toHaveLength(2);

    hover(modelRow);
    const modelFlyout = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Models"]',
    )!;
    expect(modelFlyout.style.height).toBe("476px");
    expect(modelFlyout.dataset.minHeight).toBe("478");
    expect(modelFlyout.dataset.maxHeight).toBe("478");
    expect(
      container.querySelector('[role="tablist"][aria-orientation="vertical"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[role="tab"][aria-label="Favorites"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[role="tab"][aria-label="Antigravity"]'),
    ).not.toBeNull();
    const grokTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Grok Build"]',
    )!;
    expect(grokTab.className).toContain("rounded-md");
    expect(grokTab.className).not.toContain("transition");
    hover(grokTab);
    expect(grokTab.getAttribute("aria-selected")).toBe("true");
    expect(
      [...container.querySelectorAll('[role="option"]')].some(
        (option) => option.textContent === "Grok 4.6",
      ),
    ).toBe(true);
    const selectedOption = container.querySelector<HTMLButtonElement>(
      '[role="option"][aria-selected="true"]',
    )!;
    const selectedRow = selectedOption.parentElement!;
    const favoriteButton = selectedRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favorites"]',
    )!;
    expect(favoriteButton.className).toContain("opacity-0");
    expect(favoriteButton.className).toContain("group-hover:opacity-100");
    expect(selectedRow.lastElementChild?.querySelector("svg")).not.toBeNull();
    const unselectedOption = container.querySelector<HTMLButtonElement>(
      '[role="option"][aria-selected="false"]',
    )!;
    const unselectedRow = unselectedOption.parentElement!;
    expect(unselectedRow.lastElementChild?.getAttribute("aria-label")).toBe(
      "Add to favorites",
    );
    expect(
      container.querySelector('input[aria-label="Search models"]'),
    ).not.toBeNull();

    const effortRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Effort"))!;
    hover(effortRow);
    const extraHigh = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent === "Extra High")!;
    act(() => extraHigh.click());

    expect(onSettingsChange).toHaveBeenCalledWith({ effort: "xhigh" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ["claude:opus-5", "Claude Opus 5 (1M context)", "Opus 5 (1M context)"],
    [
      "claude:opus-5-5",
      "Claude Opus 5.5 (1M context)",
      "Opus 5.5 (1M context)",
    ],
    ["claude:opus-5-5", "Opus 5.5 (1M context)", "Opus 5.5 (1M context)"],
  ])("keeps %s version and context qualifier visible", (id, name, visible) => {
    setHarnessModels("claude", [{ id, harness: "claude", name }]);
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "claude",
          model: id,
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    expect(trigger.querySelector("span")?.textContent).toBe(visible);
    expect(trigger.getAttribute("aria-label")).toContain(name);
    expect(trigger.title).toContain(name);
  });

  it("lists Claude Opus 5.5 after Opus 5 in the built-in Claude catalog", () => {
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "claude",
          model: "claude:opus-5-5",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    expect(trigger.querySelector("span")?.textContent).toBe("Opus 5.5");
    expect(trigger.getAttribute("aria-label")).toContain("Claude Opus 5.5");
    expect(trigger.title).toContain("Claude Opus 5.5");

    act(() => trigger.click());
    const modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"));
    if (modelRow) hover(modelRow);
    // The name only: rows with a registry summary carry a second line.
    const options = [...container.querySelectorAll('[role="option"]')].map(
      (option) => option.querySelector(".truncate")?.textContent,
    );
    expect(options).toContain("Claude Opus 5.5");
    expect(options.indexOf("Claude Opus 5.5")).toBe(
      options.indexOf("Claude Opus 5") + 1,
    );
  });

  it("shows a saved Claude version's settings when only its alias is live", () => {
    setHarnessModels("claude", [
      {
        id: "claude:opus",
        harness: "claude",
        name: "Opus 5.5",
        nativeId: "opus",
        aliasTarget: "claude-opus-5-5",
        settings: [
          {
            id: "effort",
            label: "Reasoning",
            kind: "select",
            value: "high",
            options: [{ value: "high", label: "High" }],
          },
          {
            id: "fast",
            label: "Fast",
            kind: "toggle",
            value: "false",
            options: [
              { value: "true", label: "On" },
              { value: "false", label: "Off" },
            ],
          },
        ],
      },
    ]);
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "claude",
          model: "claude:opus-5-5",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        .click(),
    );
    const rows = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].map((button) => button.textContent ?? "");
    expect(rows.some((row) => row.startsWith("Effort"))).toBe(true);
    expect(rows.some((row) => row.startsWith("Fast"))).toBe(true);
  });

  it("groups OpenCode models by provider and searches provider names", () => {
    setHarnessModels("opencode", [
      {
        id: "opencode:opencode-go/gpt-5.6-luna",
        harness: "opencode",
        name: "GPT-5.6 Luna",
        nativeId: "opencode-go/gpt-5.6-luna",
        provider: { id: "opencode-go", name: "OpenCode Go" },
      },
      {
        id: "opencode:openai/gpt-5.6-luna",
        harness: "opencode",
        name: "GPT-5.6 Luna",
        nativeId: "openai/gpt-5.6-luna",
        provider: { id: "openai", name: "OpenAI" },
      },
      {
        id: "opencode:openai/gpt-5.6-luna-fast",
        harness: "opencode",
        name: "GPT-5.6 Luna Fast",
        nativeId: "openai/gpt-5.6-luna-fast",
        provider: { id: "openai", name: "OpenAI" },
      },
    ]);

    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "opencode",
          model: "opencode:opencode-go/gpt-5.6-luna",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    expect(trigger.getAttribute("aria-label")).toBe(
      "OpenCode, OpenCode Go, GPT-5.6 Luna",
    );
    act(() => trigger.click());
    const modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    hover(modelRow);

    expect(
      [...container.querySelectorAll('[role="group"]')].map((group) =>
        group.getAttribute("aria-label"),
      ),
    ).toEqual(["OpenCode Go", "OpenAI"]);
    expect(
      container.querySelector('[role="group"][aria-label="OpenCode Go"]')
        ?.textContent,
    ).toContain("GPT-5.6 Luna");
    expect(
      container.querySelector(
        '[role="option"][aria-label="GPT-5.6 Luna, OpenCode Go"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[role="group"][aria-label="OpenAI"]')
        ?.textContent,
    ).toContain("GPT-5.6 Luna Fast");

    inputText(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Search models"]',
      )!,
      "OpenAI",
    );
    expect(
      [...container.querySelectorAll('[role="group"]')].map((group) =>
        group.getAttribute("aria-label"),
      ),
    ).toEqual(["Other models"]);
    expect(
      [...container.querySelectorAll('[role="option"]')].map((option) =>
        option.getAttribute("aria-label"),
      ),
    ).toEqual(
      expect.arrayContaining([
        "GPT-5.6 Luna, OpenCode · OpenAI",
        "GPT-5.6 Luna Fast, OpenCode · OpenAI",
      ]),
    );
  });

  it("shows a model's registry summary under its name and keeps the tooltip", () => {
    setHarnessModels("opencode", [
      {
        id: "opencode:openai/gpt-5.6-luna",
        harness: "opencode",
        name: "GPT-5.6 Luna",
        nativeId: "openai/gpt-5.6-luna",
        provider: { id: "openai", name: "OpenAI" },
        summary: "Quick everyday coding",
        description: "Longer tooltip text",
      },
      {
        id: "opencode:openai/gpt-5.6-luna-fast",
        harness: "opencode",
        name: "GPT-5.6 Luna Fast",
        nativeId: "openai/gpt-5.6-luna-fast",
        provider: { id: "openai", name: "OpenAI" },
      },
    ]);
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "opencode",
          model: "opencode:openai/gpt-5.6-luna",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        .click(),
    );
    hover(
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.startsWith("Model"),
      )!,
    );

    const withSummary = container.querySelector<HTMLButtonElement>(
      '[role="option"][aria-label="GPT-5.6 Luna, OpenAI"]',
    )!;
    const lines = [...withSummary.querySelectorAll("span.block")].map(
      (line) => line.textContent,
    );
    expect(lines).toEqual(["GPT-5.6 Luna", "Quick everyday coding"]);
    expect(withSummary.title).toBe("Longer tooltip text");
    const plain = container.querySelector<HTMLButtonElement>(
      '[role="option"][aria-label="GPT-5.6 Luna Fast, OpenAI"]',
    )!;
    expect(plain.querySelectorAll("span.block")).toHaveLength(0);
    expect(plain.textContent).toBe("GPT-5.6 Luna Fast");
  });

  it("groups opencode models by provider in keyboard order", () => {
    // opencode sorts by model name, so providers arrive interleaved.
    setHarnessModels("opencode", [
      {
        id: "opencode:anthropic/claude-sonnet-5",
        harness: "opencode",
        name: "Claude Sonnet 5",
        nativeId: "anthropic/claude-sonnet-5",
        provider: { id: "anthropic", name: "Anthropic" },
      },
      {
        id: "opencode:github-copilot/claude-sonnet-5",
        harness: "opencode",
        name: "Claude Sonnet 5",
        nativeId: "github-copilot/claude-sonnet-5",
        provider: { id: "github-copilot", name: "GitHub Copilot" },
      },
      {
        id: "opencode:anthropic/claude-opus-5",
        harness: "opencode",
        name: "Claude Opus 5",
        nativeId: "anthropic/claude-opus-5",
        provider: { id: "anthropic", name: "Anthropic" },
      },
    ]);
    const onChange = vi.fn();

    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "opencode",
          model: "opencode:anthropic/claude-sonnet-5",
          values: {},
          hideSettings: true,
          onChange,
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
        .click(),
    );
    expect(
      [...container.querySelectorAll('[role="group"]')].map((group) =>
        group.getAttribute("aria-label"),
      ),
    ).toEqual(["Anthropic", "GitHub Copilot"]);
    const options = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
    expect(options.map((option) => option.getAttribute("aria-label"))).toEqual(
      [
        "Claude Sonnet 5, Anthropic",
        "Claude Opus 5, Anthropic",
        "Claude Sonnet 5, GitHub Copilot",
      ],
    );
    // The next row down is the next visible row, not the next catalog entry.
    options[0].focus();
    keyDown(options[0], "ArrowDown");
    keyDown(options[0], "Enter");
    expect(onChange).toHaveBeenCalledWith("opencode", "opencode:anthropic/claude-opus-5");
  });

  it("names the source of same-name favorites from different providers", () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:auto",
        harness: "cursor",
        name: "Auto",
        nativeId: "auto",
      },
      {
        id: "cursor:muse-spark-1.3",
        harness: "cursor",
        name: "Muse Spark 1.3",
        nativeId: "muse-spark-1.3",
      },
    ]);
    setHarnessModels("opencode", [
      {
        id: "opencode:opencode-go/muse-spark-1.3",
        harness: "opencode",
        name: "Muse Spark 1.3",
        nativeId: "opencode-go/muse-spark-1.3",
        provider: { id: "opencode-go", name: "OpenCode Go" },
      },
    ]);
    localStorage.setItem(
      "ante-desktop.favoriteModels",
      JSON.stringify([
        "cursor:auto",
        "cursor:muse-spark-1.3",
        "opencode:opencode-go/muse-spark-1.3",
      ]),
    );

    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "cursor",
          model: "cursor:auto",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    act(() => trigger.click());
    const modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    hover(modelRow);
    const favoritesTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Favorites"]',
    )!;
    act(() => favoritesTab.click());

    const options = [...container.querySelectorAll('[role="option"]')].map(
      (option) => option.getAttribute("aria-label"),
    );
    expect(options).toEqual([
      "Auto, Cursor",
      "Muse Spark 1.3, Cursor",
      "Muse Spark 1.3, OpenCode Go",
    ]);
  });

  it("can move effort into a dedicated composer control", () => {
    const onSettingsChange = vi.fn();
    act(() =>
      root.render(
        createElement(
          "div",
          null,
          createElement(ModelPicker, {
            harness: "grok",
            model: "grok:grok-4.6",
            values: { effort: "high" },
            hideSettings: true,
            onChange: vi.fn(),
            onSettingsChange,
          }),
          createElement(ModelControlPills, {
            harness: "grok",
            model: "grok:grok-4.6",
            values: { effort: "high" },
            onSettingsChange,
          }),
        ),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Grok Build Grok 4.6"]',
    )!;
    expect(modelTrigger.textContent).toBe("Grok 4.6");
    act(() => modelTrigger.click());
    expect(
      [...container.querySelectorAll<HTMLButtonElement>("button")].some(
        (button) => button.textContent?.startsWith("Effort"),
      ),
    ).toBe(false);

    const effortTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Effort: High"]',
    )!;
    expect(effortTrigger.textContent).toBe("High");
    expect(effortTrigger.querySelector("svg")).not.toBeNull();
    act(() => effortTrigger.click());
    const effortMenu = container.querySelector<HTMLElement>(
      '[role="menu"][aria-label="Effort"]',
    )!;
    expect(effortMenu).not.toBeNull();
    keyDown(effortMenu, "ArrowUp");
    keyDown(effortMenu, "Enter");
    expect(onSettingsChange).toHaveBeenCalledWith({ effort: "xhigh" });
  });

  it("supports Back and effort selection without a second panel on narrow windows", () => {
    vi.stubGlobal("innerWidth", 412);
    const onSettingsChange = vi.fn();
    act(() => root.render(createElement(ModelPicker, {
      harness: "grok", model: "grok:grok-4.6", values: { effort: "high" },
      onChange: vi.fn(), onSettingsChange,
    })));
    act(() => container.querySelector("button")!.click());
    const click = (label: string) => act(() =>
      [...container.querySelectorAll("button")].find(b => b.textContent?.trimStart().startsWith(label))!.click(),
    );
    click("Effort");
    expect(container.querySelectorAll('[role="menu"]')).toHaveLength(1);
    click("Back");
    expect(onSettingsChange).not.toHaveBeenCalled();
    click("Effort");
    click("Extra High");
    expect(onSettingsChange).toHaveBeenCalledExactlyOnceWith({ effort: "xhigh" });
  });

  it("opens the model list with no intermediate menu when settings live beside the picker", () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:composer-2.5",
        harness: "cursor",
        name: "Composer 2.5",
        nativeId: "composer-2.5",
        settings: [
          {
            id: "fast",
            label: "Fast",
            kind: "toggle",
            value: "false",
            options: [
              { value: "false", label: "Off" },
              { value: "true", label: "On" },
            ],
          },
        ],
      },
    ]);
    const onSettingsChange = vi.fn();
    act(() =>
      root.render(
        createElement(
          "div",
          null,
          createElement(ModelPicker, {
            harness: "cursor",
            model: "cursor:composer-2.5",
            values: { fast: "false" },
            hideSettings: true,
            onChange: vi.fn(),
            onSettingsChange,
          }),
          createElement(ModelControlPills, {
            harness: "cursor",
            model: "cursor:composer-2.5",
            values: { fast: "false" },
            onSettingsChange,
          }),
        ),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => modelTrigger.click());
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(
      container.querySelector('[role="dialog"][aria-label="Models"]'),
    ).not.toBeNull();

    const fastPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fast: Off"]',
    )!;
    expect(fastPill.getAttribute("aria-pressed")).toBe("false");
    act(() => fastPill.click());
    expect(onSettingsChange).toHaveBeenCalledWith({ fast: "true" });
  });

  it("focuses the model search when the models submenu opens", async () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:composer-2.5",
        harness: "cursor",
        name: "Composer 2.5",
        nativeId: "composer-2.5",
        settings: [],
      },
    ]);
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "cursor",
          model: "cursor:composer-2.5",
          values: {},
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    act(() => modelTrigger.click());
    const modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    hover(modelRow);

    // Focus is deferred one frame so the popover is on screen first.
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search models"]',
    )!;
    expect(document.activeElement).toBe(search);
  });

  it("renders the OpenCode variant as a beside-picker pill", () => {
    setHarnessModels("opencode", [
      {
        id: "opencode:some-cloud/spark-1",
        harness: "opencode",
        name: "Spark 1",
        nativeId: "some-cloud/spark-1",
        provider: { id: "some-cloud", name: "Some Cloud" },
        settings: [
          {
            id: "variant",
            label: "Variant",
            kind: "select",
            value: "high",
            options: [
              { value: "low", label: "Low" },
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
              { value: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    ]);
    act(() =>
      root.render(
        createElement(ModelControlPills, {
          harness: "opencode",
          model: "opencode:some-cloud/spark-1",
          values: { variant: "high" },
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const variantPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Variant: High"]',
    )!;
    expect(variantPill.textContent).toBe("High");
    act(() => variantPill.click());
    expect(
      container.querySelector('[role="menu"][aria-label="Variant"]'),
    ).not.toBeNull();
  });

  it.each(["pi", "omp"] as const)(
    "shows an effort icon for %s thinking levels",
    (harness) => {
      const model = `${harness}:gpt-5.4-mini`;
      setHarnessModels(harness, [
        {
          id: model,
          harness,
          name: "GPT-5.4 mini",
          nativeId: "gpt-5.4-mini",
          settings: [
            {
              id: "thinking",
              label: "Thinking",
              kind: "select",
              value: "xhigh",
              options: [
                { value: "high", label: "High" },
                { value: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      ]);

      act(() =>
        root.render(
          createElement(ModelControlPills, {
            harness,
            model,
            values: { thinking: "xhigh" },
            onSettingsChange: vi.fn(),
          }),
        ),
      );

      const effortPill = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Thinking: Extra High"]',
      )!;
      expect(effortPill.textContent).toBe("Extra High");
      expect(effortPill.querySelectorAll("svg")).toHaveLength(2);
    },
  );

  it("shows a speed icon on the service-tier pill", () => {
    setHarnessModels("codex", [
      {
        id: "codex:gpt-5.6-luna",
        harness: "codex",
        name: "GPT-5.6 Luna",
        nativeId: "gpt-5.6-luna",
        settings: [
          {
            id: "serviceTier",
            label: "Service Tier",
            kind: "select",
            value: "default",
            options: [
              { value: "default", label: "Standard" },
              { value: "fast", label: "Fast" },
            ],
          },
        ],
      },
    ]);

    act(() =>
      root.render(
        createElement(ModelControlPills, {
          harness: "codex",
          model: "codex:gpt-5.6-luna",
          values: { serviceTier: "default" },
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const serviceTierPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Service Tier: Standard"]',
    )!;
    expect(serviceTierPill.textContent).toBe("Standard");
    expect(serviceTierPill.querySelectorAll("svg")).toHaveLength(2);
  });

  it.each([
    {
      harness: "codex" as const,
      modelId: "codex:gpt-5.6",
      settingId: "reasoningEffort",
      settingLabel: "Reasoning",
      values: { reasoningEffort: "high" },
    },
    {
      harness: "opencode" as const,
      modelId: "opencode:spark/spark-1",
      settingId: "variant",
      settingLabel: "Variant",
      values: { variant: "high" },
    },
    {
      harness: "claude" as const,
      modelId: "claude:opus",
      settingId: "effort",
      settingLabel: "Effort",
      values: { effort: "high" },
    },
    {
      harness: "cursor" as const,
      modelId: "cursor:gpt-5",
      settingId: "effort",
      settingLabel: "Effort",
      values: { effort: "high" },
    },
  ])(
    "shimmers max and ultra effort options for $harness",
    ({ harness, modelId, settingId, settingLabel, values }) => {
      const effortOptions = [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
        { value: "max", label: "Max" },
        { value: "ultra", label: "Ultra" },
      ];
      setHarnessModels(harness, [
        {
          id: modelId,
          harness,
          name: "Test model",
          nativeId: modelId.split(":")[1] ?? modelId,
          settings: [
            {
              id: settingId,
              label: settingLabel,
              kind: "select",
              value: "high",
              options: effortOptions,
            },
          ],
        },
      ]);

      act(() =>
        root.render(
          createElement(ModelPicker, {
            harness,
            model: modelId,
            values,
            onChange: vi.fn(),
            onSettingsChange: vi.fn(),
          }),
        ),
      );

      act(() =>
        container
          .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
          ?.click(),
      );
      const effortRow = [
        ...container.querySelectorAll<HTMLButtonElement>("button"),
      ].find((button) => button.textContent?.startsWith(settingLabel))!;
      hover(effortRow);

      expect(
        container.querySelectorAll('[data-effort-tone="max"]'),
      ).toHaveLength(1);
      expect(
        container.querySelectorAll('[data-effort-tone="ultra"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-effort-tone="max"] .codex-effort-tile'),
      ).not.toBeNull();
      if (harness === "codex") {
        expect(
          container.querySelectorAll(
            '[data-effort-tone="max"] .codex-effort-tile',
          ),
        ).toHaveLength(160);
        const filledTiles = container.querySelectorAll(
          '[data-effort-tone="max"] .codex-effort-tile--filled',
        );
        expect(filledTiles.length).toBeGreaterThanOrEqual(96);
        expect(filledTiles.length).toBeLessThanOrEqual(112);
      }
      const high = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[role="menuitemradio"]',
        ),
      ].find((button) => button.textContent === "High")!;
      expect(high.classList.contains("codex-effort-option")).toBe(false);
    },
  );

  it("groups the service tier inside the effort popover", () => {
    setHarnessModels("codex", [
      {
        id: "codex:gpt-5.6-sol",
        harness: "codex",
        name: "GPT-5.6 Sol",
        nativeId: "gpt-5.6-sol",
        settings: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            kind: "select",
            value: "high",
            options: [
              { value: "high", label: "High" },
              { value: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "serviceTier",
            label: "Service Tier",
            kind: "select",
            value: "default",
            options: [
              { value: "default", label: "Standard" },
              { value: "fast", label: "Fast" },
            ],
          },
        ],
      },
    ]);
    const onSettingsChange = vi.fn();

    act(() =>
      root.render(
        createElement(ModelControlPills, {
          harness: "codex",
          model: "codex:gpt-5.6-sol",
          values: { reasoningEffort: "high", serviceTier: "default" },
          onSettingsChange,
        }),
      ),
    );

    expect(
      container.querySelector('button[aria-label="Service Tier: Standard"]'),
    ).toBeNull();
    const effortPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reasoning: High"]',
    )!;
    act(() => effortPill.click());

    const menu = container.querySelector<HTMLElement>(
      '[role="menu"][aria-label="Reasoning and Service Tier"]',
    )!;
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    expect(
      menu.querySelector('[role="group"][aria-label="Reasoning"]'),
    ).not.toBeNull();
    const serviceTierGroup = menu.querySelector<HTMLElement>(
      '[role="group"][aria-label="Service Tier"]',
    )!;
    expect(serviceTierGroup.textContent).toContain("Standard");
    expect(serviceTierGroup.textContent).toContain("Fast");

    const fast = [...serviceTierGroup.querySelectorAll("button")].find(
      (button) => button.textContent === "Fast",
    )!;
    act(() => fast.click());
    expect(onSettingsChange).toHaveBeenCalledWith({
      reasoningEffort: "high",
      serviceTier: "fast",
    });
  });

  it("groups fast mode inside the effort popover", () => {
    setHarnessModels("claude", [
      {
        id: "claude:opus-5",
        harness: "claude",
        name: "Opus 5",
        nativeId: "claude-opus-5",
        settings: [
          {
            id: "effort",
            label: "Reasoning",
            kind: "select",
            value: "high",
            options: [
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
            ],
          },
          {
            id: "fast",
            label: "Fast",
            kind: "toggle",
            value: "false",
            options: [
              { value: "false", label: "Off" },
              { value: "true", label: "On" },
            ],
          },
        ],
      },
    ]);
    const onSettingsChange = vi.fn();

    act(() =>
      root.render(
        createElement(ModelControlPills, {
          harness: "claude",
          model: "claude:opus-5",
          values: { effort: "high", fast: "false" },
          onSettingsChange,
        }),
      ),
    );

    expect(
      container.querySelector('button[aria-label="Fast: Off"]'),
    ).toBeNull();
    const effortPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Effort: High"]',
    )!;
    act(() => effortPill.click());

    const menu = container.querySelector<HTMLElement>(
      '[role="menu"][aria-label="Effort and Fast"]',
    )!;
    const fastGroup = menu.querySelector<HTMLElement>(
      '[role="group"][aria-label="Fast"]',
    )!;
    expect(fastGroup.textContent).toContain("Off");
    expect(fastGroup.textContent).toContain("On");

    const on = [...fastGroup.querySelectorAll("button")].find(
      (button) => button.textContent === "On",
    )!;
    act(() => on.click());
    expect(onSettingsChange).toHaveBeenCalledWith({
      effort: "high",
      fast: "true",
    });
  });

  it("opens the model list directly when settings live beside the picker", async () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:composer-2.5",
        harness: "cursor",
        name: "Composer 2.5",
        nativeId: "composer-2.5",
        settings: [
          {
            id: "fast",
            label: "Fast",
            kind: "toggle",
            value: "false",
            options: [
              { value: "false", label: "Off" },
              { value: "true", label: "On" },
            ],
          },
        ],
      },
    ]);
    const onChange = vi.fn();
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "cursor",
          model: "cursor:composer-2.5",
          values: { fast: "false" },
          hideSettings: true,
          onChange,
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => modelTrigger.click());
    expect(container.querySelector('[role="menu"]')).toBeNull();
    const flyout = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Models"]',
    )!;
    expect(flyout).not.toBeNull();
    expect(flyout.textContent).toContain("Composer 2.5");

    // Search takes focus once the flyout is on screen.
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(
      flyout.querySelector('input[aria-label="Search models"]'),
    );

    const selected = flyout.querySelector<HTMLButtonElement>(
      '[role="option"][aria-selected="true"]',
    )!;
    act(() => selected.click());
    expect(onChange).toHaveBeenCalledWith("cursor", "cursor:composer-2.5");
  });

  it("picks the highlighted model on Enter even when focus sits on another row", () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:first",
        harness: "cursor",
        name: "First",
        nativeId: "first",
      },
      {
        id: "cursor:second",
        harness: "cursor",
        name: "Second",
        nativeId: "second",
      },
    ]);
    const onChange = vi.fn();
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "cursor",
          model: "cursor:first",
          values: {},
          hideSettings: true,
          onChange,
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => modelTrigger.click());
    const options = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
    expect(options).toHaveLength(2);
    // Focus stays on the first row while arrows move the highlight.
    options[0].focus();
    keyDown(options[0], "ArrowDown");
    keyDown(options[0], "Enter");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("cursor", "cursor:second");
  });

  it("leaves favorite toggles to native activation on Enter", () => {
    setHarnessModels("cursor", [
      {
        id: "cursor:first",
        harness: "cursor",
        name: "First",
        nativeId: "first",
      },
      {
        id: "cursor:second",
        harness: "cursor",
        name: "Second",
        nativeId: "second",
      },
    ]);
    const onChange = vi.fn();
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "cursor",
          model: "cursor:first",
          values: {},
          hideSettings: true,
          onChange,
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const modelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => modelTrigger.click());
    const star = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favorites"]',
    )!;
    star.focus();
    keyDown(star, "Enter");
    // No model pick hijacks the favorite toggle (native click owns it).
    expect(onChange).not.toHaveBeenCalled();
  });

  it("returns to the selected model's harness when reopened", () => {
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "grok",
          model: "grok:grok-4.6",
          values: { effort: "high" },
          onChange: vi.fn(),
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    act(() => trigger.click());
    let modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    hover(modelRow);

    const openCodeTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="OpenCode"]',
    )!;
    hover(openCodeTab);
    expect(openCodeTab.getAttribute("aria-selected")).toBe("true");

    act(() => trigger.click());
    act(() => trigger.click());
    modelRow = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith("Model"))!;
    hover(modelRow);

    expect(
      container
        .querySelector('[role="tab"][aria-label="Grok Build"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("quick-switches between recently used models on right-click", () => {
    saveRecentModelChoice("claude", "claude:opus-5");
    saveRecentModelChoice("cursor", "cursor:composer-2.5");
    const onChange = vi.fn();
    act(() =>
      root.render(
        createElement(ModelPicker, {
          harness: "grok",
          model: "grok:grok-4.6",
          values: { effort: "high" },
          hotkeys: true,
          onChange,
          onSettingsChange: vi.fn(),
        }),
      ),
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )!;
    contextMenu(trigger);

    const recentMenu = container.querySelector<HTMLElement>(
      '[role="menu"][aria-label="Recently used models"]',
    )!;
    expect(recentMenu.dataset.anchorElement).toBe("true");
    expect(recentMenu.dataset.side).toBe("top");
    const recentItems = [
      ...recentMenu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      ),
    ];
    expect(recentItems).toHaveLength(3);
    const grokModel = recentItems.find((item) =>
      item.textContent?.includes("Grok 4.6"),
    )!;
    const claudeModel = recentItems.find((item) =>
      item.textContent?.includes("Opus 5"),
    )!;
    const cursorModel = recentItems.find((item) =>
      item.textContent?.includes("Composer 2.5"),
    )!;
    expect(cursorModel.textContent).toContain("Cursor");
    expect(cursorModel.querySelector("svg")).not.toBeNull();

    // The composer can retain focus after opening its toolbar menu. Recent
    // model navigation still needs to own these keys in that state.
    trigger.focus();
    expect(grokModel.className).toContain("bg-selection");
    keyDown(trigger, "ArrowUp");
    expect(claudeModel.className).toContain("bg-selection");
    keyDown(trigger, "ArrowDown");
    expect(grokModel.className).toContain("bg-selection");
    keyDown(trigger, "ArrowDown");
    expect(cursorModel.className).toContain("bg-selection");

    keyDown(trigger, "Enter");
    expect(onChange).toHaveBeenCalledWith("cursor", "cursor:composer-2.5");
    expect(
      container.querySelector(
        '[role="menu"][aria-label="Recently used models"]',
      ),
    ).toBeNull();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: ".",
          code: "Period",
          // The platform's primary modifier: Cmd on macOS, Ctrl elsewhere.
          [IS_MAC ? "metaKey" : "ctrlKey"]: true,
          bubbles: true,
        }),
      );
    });
    expect(
      container.querySelector(
        '[role="menu"][aria-label="Recently used models"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[role="menu"][aria-label="Model and settings"]'),
    ).toBeNull();
  });

  describe("search", () => {
    const names = () =>
      [...container.querySelectorAll('[role="option"]')].map((option) =>
        option.getAttribute("aria-label"),
      );
    const groups = () =>
      [...container.querySelectorAll('[role="group"]')].map((group) => [
        group.getAttribute("aria-label"),
        group.querySelectorAll('[role="option"]').length,
      ]);
    const highlighted = () =>
      container
        .querySelector('.bg-selection [role="option"]')
        ?.getAttribute("aria-label");
    const searchInput = () =>
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Search models"]',
      )!;
    const entry = (harness: HarnessId, slug: string, name: string) => ({
      id: `${harness}:${slug}`,
      harness,
      name,
      nativeId: slug,
    });

    function openPicker(props: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
      setHarnessModels("claude", [
        entry("claude", "zed-1", "Zed 1"),
        entry("claude", "zed-2", "Zed 2"),
      ]);
      setHarnessModels("cursor", [
        entry("cursor", "zed-1", "Zed 1"),
        entry("cursor", "plain", "Plain"),
      ]);
      setHarnessModels("grok", [entry("grok", "zed-3", "Zed 3")]);
      const onChange = vi.fn();
      act(() =>
        root.render(
          createElement(ModelPicker, {
            harness: "cursor",
            model: "cursor:plain",
            values: {},
            hideSettings: true,
            onChange,
            onSettingsChange: vi.fn(),
            ...props,
          }),
        ),
      );
      act(() =>
        container
          .querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
          .click(),
      );
      return onChange;
    }

    it("looks through every harness, favorites and recents first", () => {
      localStorage.setItem(
        "ante-desktop.favoriteModels",
        JSON.stringify(["grok:zed-3"]),
      );
      saveRecentModelChoice("claude", "claude:zed-2");
      const onChange = openPicker();
      expect(names()).toEqual(["Zed 1, Cursor", "Plain, Cursor"]);

      inputText(searchInput(), "zed");
      expect(groups()).toEqual([
        ["Favorites", 1],
        ["Recent", 1],
        ["Other models", 2],
      ]);
      expect(names()).toEqual([
        "Zed 3, Grok Build",
        "Zed 2, Claude Code",
        "Zed 1, Claude Code",
        "Zed 1, Cursor",
      ]);
      const row = container.querySelector('[role="option"]')!.parentElement!;
      expect(row.textContent).toContain("Grok Build");

      // The arrows cross the headings and stop at both ends.
      expect(highlighted()).toBe("Zed 3, Grok Build");
      keyDown(searchInput(), "ArrowUp");
      expect(highlighted()).toBe("Zed 3, Grok Build");
      for (let n = 0; n < 9; n += 1) keyDown(searchInput(), "ArrowDown");
      expect(highlighted()).toBe("Zed 1, Cursor");
      keyDown(searchInput(), "ArrowUp");
      expect(highlighted()).toBe("Zed 1, Claude Code");
      expect(
        document.getElementById(
          searchInput().getAttribute("aria-activedescendant")!,
        ) ??
          container.querySelector(
            `[id="${searchInput().getAttribute("aria-activedescendant")}"]`,
          ),
      ).toBe(
        container.querySelector('.bg-selection [role="option"]'),
      );
      keyDown(searchInput(), "Enter");
      expect(onChange).toHaveBeenCalledExactlyOnceWith(
        "claude",
        "claude:zed-1",
      );
    });

    it("goes back to the tab as it was when the search is emptied", () => {
      openPicker();
      inputText(searchInput(), "zed");
      expect(names()).toHaveLength(4);
      inputText(searchInput(), "  ");
      expect(names()).toEqual(["Zed 1, Cursor", "Plain, Cursor"]);
      expect(groups()).toEqual([]);
      expect(highlighted()).toBe("Plain, Cursor");
    });

    it("keeps the highlighted model when a catalog arrives or a favorite is set", () => {
      openPicker();
      inputText(searchInput(), "zed");
      keyDown(searchInput(), "ArrowDown");
      keyDown(searchInput(), "ArrowDown");
      expect(highlighted()).toBe("Zed 1, Cursor");
      act(() =>
        setHarnessModels("claude", [
          entry("claude", "zed-0", "Zed 0"),
          entry("claude", "zed-1", "Zed 1"),
          entry("claude", "zed-2", "Zed 2"),
        ]),
      );
      expect(highlighted()).toBe("Zed 1, Cursor");
      const star = container
        .querySelector('[aria-label="Zed 1, Cursor"]')!
        .parentElement!.querySelector<HTMLButtonElement>(
          '[aria-label="Add to favorites"]',
        )!;
      act(() => star.click());
      expect(groups()[0]).toEqual(["Favorites", 1]);
      expect(highlighted()).toBe("Zed 1, Cursor");
    });

    it("asks every offered harness for its models once per opening", () => {
      openPicker({ allowedHarnesses: ["cursor", "claude"] });
      refreshHarnessCatalogs.mockClear();
      inputText(searchInput(), " ");
      expect(refreshHarnessCatalogs).not.toHaveBeenCalled();
      inputText(searchInput(), "z");
      inputText(searchInput(), "ze");
      expect(refreshHarnessCatalogs).toHaveBeenCalledTimes(1);
      expect([...refreshHarnessCatalogs.mock.calls[0][0]].sort()).toEqual([
        "claude",
        "cursor",
      ]);
    });

    it("never offers a locked chat another harness, in search or recents", () => {
      localStorage.setItem(
        "ante-desktop.favoriteModels",
        JSON.stringify(["grok:zed-3"]),
      );
      saveRecentModelChoice("claude", "claude:zed-2");
      saveRecentModelChoice("cursor", "cursor:zed-1");
      openPicker({ allowedHarnesses: ["cursor"] });
      inputText(searchInput(), "zed");
      expect(names()).toEqual(["Zed 1, Cursor"]);

      contextMenu(container.querySelector('button[aria-haspopup="dialog"]')!);
      expect(
        [...container.querySelectorAll('[role="menuitemradio"]')].map(
          (item) => item.textContent,
        ),
      ).toEqual(["Zed 1Cursor", "PlainCursor"]);
    });

    it("opens the recent menu from the keyboard with the harnesses of now", () => {
      saveRecentModelChoice("claude", "claude:zed-2");
      openPicker({ hotkeys: true });
      act(() =>
        root.render(
          createElement(ModelPicker, {
            harness: "cursor",
            model: "cursor:plain",
            values: {},
            hideSettings: true,
            hotkeys: true,
            allowedHarnesses: ["cursor"],
            onChange: vi.fn(),
            onSettingsChange: vi.fn(),
          }),
        ),
      );
      act(() => void window.dispatchEvent(new Event("open_model_picker")));
      expect(
        [...container.querySelectorAll('[role="menuitemradio"]')].map(
          (item) => item.textContent,
        ),
      ).toEqual(["PlainCursor"]);
    });
  });
});

// These suites exercise every harness; the product default hides all but Ante.
import { setShowOtherHarnessesForTests } from "../../settings/model/otherHarnesses";
setShowOtherHarnessesForTests(true);
import { IS_MAC } from "../../../platform/tauri/platform";
