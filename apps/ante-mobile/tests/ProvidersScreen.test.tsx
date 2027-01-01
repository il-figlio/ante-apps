import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import ModelsScreen from "@/app/settings/models";
import ProvidersScreen from "@/app/settings/providers";

// Use the actual settings rows, route resolution, capabilities and model selection.
// A synthetic host supplies only the UI catalog. No accounts or native bridge.
const ui = vi.hoisted(() => ({
  host: "Mac",
  capabilities: [] as string[],
  projects: [] as { id: string; path: string; defaultModelName?: string }[],
  params: {} as { projectId?: string; harness?: string },
  chosen: false,
  push: vi.fn(),
  models: vi.fn(),
  setModel: vi.fn(),
  setProvider: vi.fn(),
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" }, StyleSheet: { hairlineWidth: 1 },
    ActivityIndicator: () => <i role="progressbar" />,
    Text: ({ children, numberOfLines }: { children?: ReactNode; numberOfLines?: number }) => (
      <span data-lines={numberOfLines}>{children}</span>
    ),
    View, ScrollView: View,
    Pressable: ({ children, onPress, accessibilityLabel }: {
      children: ReactNode; onPress?: () => void; accessibilityLabel?: string;
    }) => <button onClick={onPress} aria-label={accessibilityLabel}>{children}</button>,
  };
});
vi.mock("expo-router", () => ({
  router: { push: ui.push },
  useLocalSearchParams: () => ui.params,
  Stack: { Screen: ({ options }: { options: { title: string } }) => <h1>{options.title}</h1> },
}));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}) }));
vi.mock("@/features/connection/invitation", () => ({ displayHostName: (name: string) => name }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: { desktop: { name: ui.host, fingerprint: "mock-host" } },
    catalog: { capabilities: ui.capabilities },
  }),
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({ useWorkspace: () => ({ projects: ui.projects }) }));
vi.mock("@/features/models/useModelCatalog", () => ({ useModelCatalog: ui.models }));
vi.mock("@/features/models/ModelPicker", () => ({ EffortControl: () => null }));
vi.mock("@/features/sessions/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/features/settings/BoxAccounts", () => ({ BoxAccounts: () => <div>Box provider setup</div> }));
vi.mock("@/features/settings/defaultModel", () => ({
  useDefaultModels: () => ({
    defaults: ui.chosen
      ? { harness: "ante", models: { ante: { name: "Project model", pick: { harness: "ante", model: "m", modelSettings: {} } } } }
      : { models: {} },
    setModel: ui.setModel, setProvider: ui.setProvider,
  }),
}));

const catalog = {
  harnesses: [{ id: "ante", label: "Ante" }, { id: "other", label: "Other" }],
  models: [
    { id: "m", harness: "ante", name: "Project model", provider: "Anthropic", settings: [] },
    { id: "x", harness: "other", name: "Different model", provider: "OpenAI", settings: [] },
  ],
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const show = (view: ReactNode) => act(() => root.render(view));
const loading = () => host.querySelector('[role="progressbar"]');
function click(label: string) {
  const row = [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === label || b.textContent === label);
  expect(row, label).toBeDefined();
  act(() => row!.click());
}

beforeEach(() => {
  host = document.createElement("div");
  root = createRoot(host);
  vi.clearAllMocks();
  ui.host = "Mac";
  ui.capabilities = [];
  ui.projects = [];
  ui.params = {};
  ui.chosen = false;
  ui.models.mockImplementation((project?: string) => ({ catalog: project ? catalog : null, error: null }));
});
afterEach(() => act(() => root.unmount()));

it("shows a concrete next step on both pages without a project, then shows models when one appears", () => {
  show(<ProvidersScreen />);
  expect(host.textContent).toContain("Open a project in Ante Desktop");
  expect(host.textContent).toContain("Set up provider accounts on that Mac.");
  expect(loading()).toBeNull();
  ui.params = { harness: "ante" };
  show(<ModelsScreen />);
  expect(host.textContent).toContain("Open a project on your Mac or Box");
  expect(loading()).toBeNull();
  ui.projects = [{ id: "p1", path: "relay" }];
  show(<ModelsScreen />);
  expect(host.textContent).toContain("Project model");
  expect(ui.setModel).not.toHaveBeenCalled();
});

it("opens the selected project's model page and saves only its chosen default", () => {
  ui.projects = [{ id: "p1", path: "first" }, { id: "p2", path: "second", defaultModelName: "Standard" }];
  ui.params = { projectId: "second" };
  show(<ProvidersScreen />);
  expect(ui.models).toHaveBeenCalledWith("p2");
  expect(host.textContent).toContain("Your paired Mac supplies the models.");
  expect(host.textContent).toContain("desktop default, Standard");
  expect(host.querySelector('[aria-label="Ante"]')?.textContent).toContain("1 model");
  click("Ante");
  expect(ui.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/settings/models", params: { projectId: "p2", harness: "ante" },
  });
  expect(ui.setModel).not.toHaveBeenCalled();
  ui.params = ui.push.mock.calls[0][0].params;
  show(<ModelsScreen />);
  expect(host.querySelector("h1")?.textContent).toBe("Ante");
  expect(host.textContent).toContain("new sessions started from this phone");
  expect(host.textContent).toContain("Anthropic");
  expect(host.textContent).not.toContain("Different model");
  click("Project model, Anthropic");
  expect(ui.setModel).toHaveBeenCalledExactlyOnceWith({
    pick: { harness: "ante", model: "m", modelSettings: {} }, name: "Project model",
  });
  ui.chosen = true;
  show(<ProvidersScreen />);
  expect(host.textContent).toContain("Existing sessions keep their model and settings.");
  const current = host.querySelector('[aria-label="Ante, Project model, Anthropic"]');
  expect(current).not.toBeNull();
  expect(Array.from(current!.querySelectorAll("span"), (span) => span.textContent))
    .toEqual(expect.arrayContaining(["Ante · Project model", "Anthropic"]));
  expect(current!.querySelector("[data-lines]")).toBeNull();
  click("Use desktop default");
  expect(ui.setProvider).toHaveBeenCalledExactlyOnceWith(null);
});

it("keeps loading, error and no providers distinct when a project exists", () => {
  ui.projects = [{ id: "p", path: "relay" }];
  ui.models.mockReturnValue({ catalog: null, error: null });
  show(<ProvidersScreen />);
  expect(loading()).not.toBeNull();
  ui.models.mockReturnValue({ catalog: null, error: "Host unavailable" });
  show(<ProvidersScreen />);
  expect(loading()).toBeNull();
  expect(host.textContent).toContain("Host unavailable");
  ui.models.mockReturnValue({ catalog: { harnesses: [], models: [] }, error: null });
  show(<ProvidersScreen />);
  expect(host.textContent).toContain("No providers are available for this project.");
  expect(loading()).toBeNull();
});

it("keeps Box setup capability-driven even when no project exists", () => {
  ui.host = "Fixture host";
  ui.capabilities = ["boxAuth"];
  show(<ProvidersScreen />);
  expect(host.textContent).toBe("Box provider setup");
  expect(ui.models).not.toHaveBeenCalled();
  expect(ui.push).not.toHaveBeenCalled();
});

it("uses Box wording for an older Box without account setup and preserves its model route", () => {
  ui.host = "Ante Box";
  show(<ProvidersScreen />);
  expect(host.textContent).toContain("Open a project on your Box");
  expect(host.textContent).not.toMatch(/Mac|Ante Desktop|Box provider setup/);
  ui.projects = [{ id: "p", path: "relay" }];
  ui.chosen = true;
  show(<ProvidersScreen />);
  click("Ante, Project model, Anthropic");
  expect(ui.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/settings/models", params: { harness: "ante", projectId: "p" },
  });
  click("Use Box default");
  expect(ui.setProvider).toHaveBeenCalledExactlyOnceWith(null);
});
