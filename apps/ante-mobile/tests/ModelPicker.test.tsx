import { anteConversationId, anteForConversation } from "@/features/connection/anteIdentity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModelList, ModelOptions } from "@/features/models/ModelPicker";
import {
  useForgetChoiceOnLeave,
  useSessionChoice,
} from "@/features/models/sessionChoice";
import type { ModelCatalog } from "@/features/models/types";
import type { Project } from "@/features/workspace/types";

const desktop = vi.hoisted(() => ({
  fingerprint: "model-picker-desktop",
  configure: vi.fn(),
  dismissTo: vi.fn(),
  listModels: vi.fn(),
  usage: vi.fn(),
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children, numberOfLines }: { children?: ReactNode; numberOfLines?: number }) => (
    <span data-lines={numberOfLines}>{children}</span>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; expanded?: boolean };
    disabled?: boolean;
  }) => (
    <button
      onClick={onPress}
      disabled={disabled}
      aria-label={accessibilityLabel}
      role={accessibilityRole}
      aria-checked={accessibilityState?.checked}
      aria-expanded={accessibilityState?.expanded}
    >
      {children}
    </button>
  ),
  ActivityIndicator: () => null,
  Switch: () => null,
  StyleSheet: { hairlineWidth: 1 },
  Alert: { alert: vi.fn() },
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("expo-router", () => ({ router: { dismissTo: desktop.dismissTo } }));
vi.mock("@expo/ui", () => ({ Host: () => null, Slider: () => null }));
vi.mock("@expo/ui/swift-ui", () => ({ Host: () => null, Slider: () => null }));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: vi.fn(),
  tint: vi.fn(),
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: { desktop: { fingerprint: desktop.fingerprint } },
    command: desktop.usage,
  }),
}));
vi.mock("@/features/settings/defaultModel", () => ({
  useDefaultModel: () => null,
  useDefaultRuntimeMode: () => null,
}));
vi.mock("@/features/settings/SettingsUI", () => ({
  SettingsPage: ({ children }: { children?: ReactNode }) => (
    <section>{children}</section>
  ),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "white",
    muted: "gray",
    accent: "blue",
    stroke: "gray",
  };
  return {
    useColors: () => colors,
    withAlpha: (color: string) => color,
    themedStyles: (create: (value: typeof colors) => object) => () =>
      create(colors),
  };
});
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    projects: [project],
    sessions: [{ id: "existing", runtimeMode: "full-access" }],
    configureSession: desktop.configure,
    listModels: desktop.listModels,
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const project = { id: "project", defaultRuntimeMode: "supervised" } as Project;
const catalog: ModelCatalog = {
  harnesses: [
    { id: "codex", label: "Codex" },
    { id: "claude", label: "Claude Code" },
  ],
  models: [
    { id: "codex:gpt", harness: "codex", name: "GPT", settings: [] },
    { id: "claude:sonnet", harness: "claude", name: "Sonnet", settings: [] },
  ],
  runtimeModes: [],
  current: {
    harness: "codex",
    model: "codex:gpt",
    modelSettings: {},
    runtimeMode: "full-access",
    providerAccountId: "account-work",
  },
  accounts: [
    { id: "default", provider: "codex", label: "Personal" },
    { id: "account-work", provider: "codex", label: "Work" },
    { id: "default", provider: "claude", label: "Claude personal" },
  ],
  selectedAccounts: { codex: "default", claude: "default" },
};

describe("account picker in the model sheet", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  let draft: ReturnType<typeof useSessionChoice>;
  function Screen({ sessionId }: { sessionId?: string }) {
    draft = useSessionChoice(project, undefined);
    useForgetChoiceOnLeave(project.id, undefined);
    useForgetChoiceOnLeave(project.id, "existing");
    return (
      <ModelList
        projectId={anteForConversation(sessionId) !== undefined ? "" : project.id}
        sessionId={sessionId}
        query=""
        onOpenOptions={() => {}}
      />
    );
  }
  const render = (sessionId?: string) =>
    act(async () => {
      root.render(<Screen sessionId={sessionId} />);
      await Promise.resolve();
    });
  const click = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (element) =>
          element.getAttribute("aria-label") === label ||
          element.textContent?.startsWith(label),
      );
      expect(button, label).toBeDefined();
      button!.click();
    });
  beforeEach(() => {
    vi.clearAllMocks();
    desktop.fingerprint = "model-picker-desktop";
    desktop.listModels.mockResolvedValue(catalog);
    desktop.usage.mockResolvedValue({
      accounts: {
        default: {
          status: { tone: "ready", label: "Ready", detail: null },
          updatedAt: 1,
          stale: false,
          meters: [
            {
              title: "5h",
              usedPercent: 30,
              percent: 30,
              label: "30% used",
              reset: "Resets in 2h",
            },
          ],
        },
      },
    });
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  it("chooses an account for a new session and keeps choices separate across providers", async () => {
    await render();
    click("Account: Personal");
    expect(
      container
        .querySelector('[role="radio"][aria-checked="true"]')
        ?.getAttribute("aria-label"),
    ).toBe("Personal");
    click("Work");
    expect(draft.accounts.codex).toBe("account-work");
    expect(draft.chosen?.pick.harness).toBe("codex");
    click("Claude Code");
    await act(async () => {
      click("Sonnet");
    });
    expect(
      container.querySelector('[aria-label="Account: Claude personal"]'),
    ).not.toBeNull();
    expect(draft.accounts.claude).toBeUndefined();
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(desktop.dismissTo).not.toHaveBeenCalled();
  });

  it("offers only the access modes the host takes", async () => {
    const shown = async (ids: string[]) => {
      act(() => root.unmount());
      root = createRoot(container);
      desktop.fingerprint = `modes-${ids.join()}`;
      desktop.listModels.mockResolvedValue({ ...catalog, runtimeModes: ids.map((id) => ({ id, label: id, hint: "" })) });
      await act(async () => {
        root.render(<ModelOptions projectId={project.id} sessionId={undefined} />);
        await Promise.resolve();
      });
      return ["Supervised", "Auto-accept edits", "Auto"].filter((label) =>
        [...container.querySelectorAll("*")].some((element) => element.textContent === label));
    };
    expect(await shown(["supervised"])).toEqual(["Supervised"]);
    expect(await shown(["supervised", "auto-accept-edits", "auto"])).toEqual(["Supervised", "Auto-accept edits", "Auto"]);
    expect(await shown([])).toEqual(["Supervised", "Auto-accept edits", "Auto"]);
  });

  it("opens a fresh conversation when changing an existing chat's pinned account", async () => {
    await render("existing");
    click("Account: Work");
    expect(container.textContent).toContain(
      "Switching accounts opens a new chat.",
    );
    click("Personal");
    expect(draft.accounts.codex).toBe("default");
    expect(draft.chosen?.pick).toEqual({
      harness: "codex",
      model: "codex:gpt",
      modelSettings: {},
    });
    expect(draft.startAccess).toBe("auto");
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(desktop.dismissTo).toHaveBeenCalledWith({
      pathname: "/project/[projectId]",
      params: { projectId: "project" },
    });
  });

  it("doesn't promise an Ante a new chat with another account, and changes nothing", async () => {
    await render(anteConversationId("ante-1"));
    click("Account: Work");
    expect(container.textContent).toContain("An Ante keeps one chat. Change its account on your desktop.");
    expect(container.textContent).not.toContain("Switching accounts opens a new chat.");
    click("Personal");
    expect(desktop.dismissTo).not.toHaveBeenCalled();
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(draft.accounts).toEqual({});
  });

  // Precheck 3, finding 7: the picker showed an Ante as supervised while its chat sent the desktop's mode.
  it("shows an Ante's access as its chat does: the desktop's mode, never above auto", async () => {
    await render(anteConversationId("ante-1"));
    expect(container.textContent).toContain("Auto");
    expect(container.textContent).not.toContain("Supervised");
  });

  it("distinguishes an Ante subscription and key for the same model, including the selected row", async () => {
    const first = "ante:anthropic-subscription~anthropic/work~same";
    const next = "ante:anthropic~anthropic/dev~same";
    desktop.fingerprint = "separate-ante-choices";
    desktop.listModels.mockResolvedValue({
      harnesses: [{ id: "ante", label: "Ante" }],
      models: [
        { id: first, harness: "ante", name: "Same", provider: "Anthropic subscription · work", settings: [] },
        { id: next, harness: "ante", name: "Same", provider: "Anthropic API · dev", settings: [] },
      ],
      runtimeModes: catalog.runtimeModes,
      current: { harness: "ante", model: first, modelSettings: {}, runtimeMode: "supervised" },
    });
    await render();
    const optionsFor = (name: string) =>
      container.querySelector(`[aria-label^="Options for Same, ${name}"]`);
    const selected = optionsFor("Anthropic subscription · work");
    expect(selected).not.toBeNull();
    expect(selected?.textContent).toContain("Options");
    expect(selected?.querySelector("[data-lines]")).toBeNull();
    const row = container.querySelector('[aria-label="Same, Anthropic subscription · work"]');
    expect(row).not.toBeNull();
    expect(row?.querySelector("[data-lines]")).toBeNull();
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
    expect(container.textContent).not.toContain("ante:anthropic");
    await act(async () => { click("Same, Anthropic API · dev"); });
    expect(draft.chosen?.pick).toMatchObject({ harness: "ante", model: next });
    expect(optionsFor("Anthropic API · dev")).not.toBeNull();
    expect(desktop.configure).not.toHaveBeenCalled();
    expect(desktop.usage).not.toHaveBeenCalled();
  });

  it("keeps model selection usable with an older desktop", async () => {
    desktop.listModels.mockResolvedValue({
      ...catalog,
      accounts: undefined,
      selectedAccounts: undefined,
    });
    await render();
    expect(container.textContent).toContain("GPT");
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
  });

  it("shows a model's summary under its name and drops a malformed one", async () => {
    desktop.listModels.mockResolvedValue({
      ...catalog,
      models: [
        {
          id: "codex:gpt",
          harness: "codex",
          name: "GPT",
          summary: "Long builds and UI work",
          settings: [],
        },
        {
          id: "codex:mini",
          harness: "codex",
          name: "Mini",
          provider: "OpenAI",
          settings: [],
        },
        {
          id: "codex:odd",
          harness: "codex",
          name: "Odd",
          summary: 42 as unknown as string,
          settings: [],
        },
        {
          id: "codex:long",
          harness: "codex",
          name: "Long",
          summary: "x".repeat(81),
          settings: [],
        },
      ],
    });
    await render();
    // A model's row, not the options button that also leads with its name.
    const row = (name: string) =>
      [...container.querySelectorAll("button:not([aria-label])")].find(
        (element) => element.querySelector("span")?.textContent === name,
      );
    const lines = (name: string) =>
      [...row(name)!.querySelectorAll("span")].map((span) => span.textContent);
    expect(lines("GPT")).toEqual(["GPT", "Long builds and UI work"]);
    expect(lines("Mini")).toEqual(["Mini", "OpenAI"]);
    expect(lines("Odd")).toEqual(["Odd"]);
    expect(lines("Long")).toEqual(["Long"]);
  });

  it("shows usage in the collapsed account card and refreshes without switching", async () => {
    await render();
    expect(container.textContent).toContain("30% used");
    expect(container.textContent).toContain("5h · 2h");
    await act(async () => {
      click("Refresh account usage");
    });
    expect(desktop.usage).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
      refresh: true,
    });
    expect(draft.accounts).toEqual({});
    expect(desktop.configure).not.toHaveBeenCalled();
  });

  it("hides the previous desktop's profiles while a different desktop loads", async () => {
    await render();
    expect(
      container.querySelector('[aria-label="Account: Personal"]'),
    ).not.toBeNull();
    desktop.fingerprint = "different-desktop";
    desktop.listModels.mockReturnValue(new Promise(() => {}));
    await render();
    expect(container.querySelector('[aria-label^="Account:"]')).toBeNull();
  });
});
