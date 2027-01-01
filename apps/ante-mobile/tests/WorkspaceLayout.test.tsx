import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { useDuoWorkspace } from "@/features/workspace/DuoWorkspaceContext";
import { writeDuoInspectorSize } from "@/features/workspace/duoPrefs";
import { WorkspaceLayout } from "@/features/workspace/WorkspaceLayout";
import { ProjectPages, useProjectPages } from "@/features/workspace/ProjectPages";
import { useContentWidth } from "@/ui/ContentPane";

const app = vi.hoisted(() => ({
  layouts: new Map<string, (event: unknown) => void>(),
  insets: { top: 20, bottom: 16, left: 0, right: 0 },
  navigate: vi.fn(),
  push: vi.fn(),
  params: { projectId: "/work/project", sessionId: "session-1" },
}));
vi.mock("react-native", () => {
  const View = ({ children, testID, onLayout, style }: {
    children?: ReactNode; testID?: string; onLayout?: (event: unknown) => void; style?: object;
  }) => {
    if (testID && onLayout) app.layouts.set(testID, onLayout);
    return <div data-testid={testID} style={Array.isArray(style) ? Object.assign({}, ...style) : style}>{children}</div>;
  };
  return {
    useWindowDimensions: () => ({ width: 1000, height: 800 }),
    View, ScrollView: View, Text: View,
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState }: {
      children: ReactNode; onPress: () => void; accessibilityLabel: string; accessibilityState?: { selected: boolean };
    }) => <button onClick={onPress} aria-label={accessibilityLabel} aria-current={accessibilityState?.selected}>{children}</button>,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  useSafeAreaInsets: () => app.insets,
}));
vi.mock("expo-router", () => ({
  router: { navigate: app.navigate, push: app.push },
  useGlobalSearchParams: () => app.params,
}));
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}),
  themedStyles: (factory: (colors: object) => object) => () => factory({}),
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/features/mascots/ProjectMascot", () => ({ ProjectMascot: () => null }));
vi.mock("@/features/mascots/AnteMascot", () => ({ AnteMascot: () => null }));
vi.mock("@/features/sessions/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/features/operator/OperatorEntry", () => ({ openChief: vi.fn() }));
vi.mock("@/features/operator/OperatorProvider", () => ({
  useOperator: () => ({
    availability: { chief: false, attention: false, approvals: false, any: false },
    tailscale: false,
    chief: null,
    items: [],
    unacked: 0,
    hasMore: false,
    client: null,
    ack: async () => {},
    refresh: async () => {},
  }),
}));
vi.mock("@/features/workspace/WorkspaceInspector", () => ({
  WorkspaceInspector: ({ tab, target }: { tab: string; target: unknown }) => (
    <div data-testid="workspace-inspector" data-tab={tab} data-target={JSON.stringify(target)}>
      Inspector: {tab}
    </div>
  ),
}));
vi.mock("@/features/workspace/duoPrefs", () => ({
  readDuoPrefs: () => ({ sidebarMode: "expanded", inspectorSize: "standard" }),
  writeDuoSidebarMode: vi.fn(),
  writeDuoInspectorSize: vi.fn(),
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    supports: () => true,
    projects: [{ id: "encoded-project", path: "/work/project", name: "Project", branch: "main" }],
    antes: [],
    sessions: [
      { id: "session-1", projectId: "encoded-project", title: "First session", updatedAt: 1, busy: true },
      { id: "session-2", projectId: "encoded-project", title: "Latest session", updatedAt: 2, waiting: true },
      { id: "hidden", projectId: "unselected-project", title: "Hidden session", updatedAt: 3 },
    ],
  }),
}));
vi.mock("@/ui/ScenePager", () => ({ useScenePager: () => ({ get: () => 1 }) }));
vi.mock("@/ui/SegmentedSwitch", () => ({ SegmentedSwitch: () => null }));
vi.mock("react-native-reanimated", async () => ({
  default: { View: (await import("react-native")).View },
  useAnimatedStyle: (factory: () => object) => factory(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const container = document.createElement("div");
let root = createRoot(container);
afterEach(() => {
  act(() => root.unmount());
  root = createRoot(container);
  app.params = { projectId: "/work/project", sessionId: "session-1" };
  app.layouts.clear();
  app.navigate.mockClear();
  app.push.mockClear();
  app.insets.left = app.insets.right = 0;
});
function resize(rootWidth: number, paneWidth: number) {
  act(() => app.layouts.get("workspace-layout")!({ nativeEvent: { layout: { width: rootWidth } } }));
  act(() => app.layouts.get("content-pane")!({ nativeEvent: { layout: { width: paneWidth } } }));
}

it("preserves React child identity and draft state across compact/expanded transitions", () => {
  const mounted = vi.fn();
  const disposed = vi.fn();
  function Conversation() {
    const [draft, setDraft] = useState("");
    const width = useContentWidth();
    useEffect(() => { mounted(); return disposed; }, []);
    return <>
      <button onClick={() => setDraft("Keep my draft")}>Draft</button>
      <input readOnly value={draft} />
      <div data-transcript data-width={width}>Conversation</div>
    </>;
  }
  act(() => root.render(<WorkspaceLayout><Conversation /></WorkspaceLayout>));
  resize(400, 400);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  act(() => container.querySelector("button")!.click());
  const transcript = container.querySelector<HTMLElement>("[data-transcript]")!;
  for (const [width, pane] of [[1000, 740], [400, 400], [1000, 740]]) {
    resize(width, pane);
    expect(container.querySelector("[data-transcript]")).toBe(transcript);
    expect(transcript.dataset.width).toBe(String(pane));
    expect(container.querySelector("input")!.value).toBe("Keep my draft");
  }
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(disposed).not.toHaveBeenCalled();
});

it("cycles batched presses and restores the chosen width after safe-area clamps and folding", () => {
  function Controls() {
    const duo = useDuoWorkspace();
    return <button data-resize disabled={!duo.canResizeInspector} onClick={duo.cycleInspectorSize} />;
  }
  vi.mocked(writeDuoInspectorSize).mockClear();
  app.insets.left = 20;
  app.insets.right = 10;
  act(() => root.render(<WorkspaceLayout><Controls /></WorkspaceLayout>));
  resize(1230, 950);
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Files inspector"]')!.click());
  const button = container.querySelector<HTMLButtonElement>("[data-resize]")!;
  const width = () => container.querySelector('[data-testid="workspace-inspector"]')?.parentElement?.style.width;
  expect(width()).toBe("330px");
  act(() => { button.click(); button.click(); });
  expect(width()).toBe("310px");
  expect(writeDuoInspectorSize).toHaveBeenLastCalledWith("compact");
  resize(810, 416);
  act(() => button.click());
  expect(width()).toBe("326px");
  act(() => button.click());
  expect(width()).toBe("310px");
  resize(1230, 640);
  act(() => { button.click(); button.click(); });
  expect(width()).toBe("410px");
  vi.mocked(writeDuoInspectorSize).mockClear();
  resize(794, 400);
  expect(button.disabled).toBe(true);
  expect(width()).toBe("310px");
  resize(393, 393);
  expect(width()).toBeUndefined();
  resize(1230, 540);
  expect(width()).toBe("410px");
  expect(writeDuoInspectorSize).not.toHaveBeenCalled();
});

it("requires room for both panes after horizontal safe areas", () => {
  app.insets.left = 30;
  app.insets.right = 40;
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(809, 809);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  resize(810, 520);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
});

it("opens canonical project/session routes and shows selected, newest sessions first", () => {
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);
  const project = container.querySelector<HTMLButtonElement>('[aria-label="Open project Project"]')!;
  expect(project.getAttribute("aria-current")).toBe("true");
  act(() => project.click());
  expect(app.navigate).toHaveBeenLastCalledWith({ pathname: "/project/[projectId]", params: { projectId: "encoded-project" } });
  const sessions = container.querySelectorAll<HTMLButtonElement>('[aria-label^="Open session"]');
  expect(sessions).toHaveLength(2);
  expect(sessions[0].textContent).toContain("Latest session");
  act(() => sessions[0].click());
  expect(app.navigate).toHaveBeenLastCalledWith({ pathname: "/project/[projectId]/session/[sessionId]", params: { projectId: "encoded-project", sessionId: "session-2" } });
  app.navigate.mockClear();
  act(() => sessions[1].click());
  expect(app.navigate).not.toHaveBeenCalled();
});

it("sizes and offsets project pages by the measured content pane", () => {
  function Pages() {
    const pages = useProjectPages("project");
    return <ProjectPages pages={pages} chat={<span>Chat</span>} sessions={<span>Sessions</span>} />;
  }
  act(() => root.render(<WorkspaceLayout><Pages /></WorkspaceLayout>));
  resize(1000, 740);
  const pane = container.querySelector('[data-testid="content-pane"]')!;
  const pages = pane.firstElementChild as HTMLElement;
  expect(pages.style.width).toBe("1480px");
  expect((pages.firstElementChild as HTMLElement).style.width).toBe("740px");
  resize(400, 400);
  expect(pages.style.width).toBe("800px");
  expect((pages.firstElementChild as HTMLElement).style.width).toBe("400px");
});

it("uses window width before measurement, then the local pane width", () => {
  function Width() { return <span data-width={useContentWidth()} />; }
  act(() => root.render(<WorkspaceLayout><Width /></WorkspaceLayout>));
  expect(container.querySelector("[data-width]")!.getAttribute("data-width")).toBe("1000");
  resize(1000, 740);
  expect(container.querySelector("[data-width]")!.getAttribute("data-width")).toBe("740");
});

it("hides the workspace sidebar for Ante-only mode without replacing the conversation", () => {
  act(() => root.render(<WorkspaceLayout><input defaultValue="Keep my draft" /></WorkspaceLayout>));
  resize(1000, 740);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  const composer = container.querySelector("input");
  act(() => root.render(<WorkspaceLayout sidebar={false}><input defaultValue="Keep my draft" /></WorkspaceLayout>));
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  expect(container.querySelector("input")).toBe(composer);
  expect(composer!.value).toBe("Keep my draft");
});

it("collapses the sidebar to the Desktop icon rail and opens the side-by-side inspector on Duo without unmounting chat", () => {
  act(() => root.render(<WorkspaceLayout><input defaultValue="Duo draft" /></WorkspaceLayout>));
  resize(840, 580);
  const composer = container.querySelector("input")!;
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="workspace-rail"]')).toBeNull();

  // Collapse sidebar into the compact 64pt icon rail.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Collapse sidebar"]')!.click());
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).toBeNull();
  expect(container.querySelector('[data-testid="workspace-rail"]')).not.toBeNull();
  expect(container.querySelector("input")).toBe(composer);
  expect(composer.value).toBe("Duo draft");

  // Expand sidebar back.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand sidebar"]')!.click());
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  expect(container.querySelector("input")).toBe(composer);

  // Opening inspector on 840pt unfolded Duo automatically compacts left sidebar to the rail.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Files inspector"]')!.click());
  expect(container.querySelector('[data-testid="workspace-inspector"]')?.getAttribute("data-tab")).toBe("files");
  expect(container.querySelector('[data-testid="workspace-rail"]')).not.toBeNull();
  expect(container.querySelector("input")).toBe(composer);

  // Folding to compact hides the inspector without losing which tab was open; unfolding restores it.
  resize(393, 393);
  expect(container.querySelector('[data-testid="workspace-inspector"]')).toBeNull();
  expect(container.querySelector("input")).toBe(composer);
  expect(composer.value).toBe("Duo draft");

  // Widening to 1120pt unlocks all 3 Desktop panes simultaneously with Files tab still active.
  resize(1120, 540);
  expect(container.querySelector('[data-testid="workspace-sidebar"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="workspace-inspector"]')?.getAttribute("data-tab")).toBe("files");
  expect(container.querySelector("input")).toBe(composer);
});

it("filters recent sessions by active and waiting status in the Desktop sidebar", () => {
  act(() => root.render(<WorkspaceLayout><span>Chat</span></WorkspaceLayout>));
  resize(1000, 740);
  expect(container.querySelectorAll('[aria-label^="Open session"]')).toHaveLength(2);

  act(() => container.querySelector<HTMLButtonElement>('[aria-label^="Filter sessions: Active"]')!.click());
  const activeSessions = container.querySelectorAll('[aria-label^="Open session"]');
  expect(activeSessions).toHaveLength(1);
  expect(activeSessions[0].textContent).toContain("First session");

  act(() => container.querySelector<HTMLButtonElement>('[aria-label^="Filter sessions: Needs you"]')!.click());
  const waitingSessions = container.querySelectorAll('[aria-label^="Open session"]');
  expect(waitingSessions).toHaveLength(1);
  expect(waitingSessions[0].textContent).toContain("Latest session");

  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Toggle inspector"]')!.click());
  expect(container.querySelector('[data-testid="workspace-rail"]')).not.toBeNull();
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand sidebar"]')!.click());
  expect(container.querySelectorAll('[aria-label^="Open session"]')).toHaveLength(1);
  resize(390, 390);
  resize(1000, 740);
  const restored = container.querySelectorAll('[aria-label^="Open session"]');
  expect(restored).toHaveLength(1);
  expect(restored[0].textContent).toContain("Latest session");
});

it("discards toolbar overrides on navigation even while folded and leaves sidebar and rail route-driven", () => {
  function Controls() {
    const duo = useDuoWorkspace();
    return <button aria-label="Toolbar" onClick={() => duo.openInspector("changes", {
      projectId: "encoded-project", worktreePath: "/wt/old",
    })} />;
  }
  const render = () => act(() => root.render(<WorkspaceLayout><Controls /></WorkspaceLayout>));
  const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  const target = () => container.querySelector<HTMLElement>('[data-testid="workspace-inspector"]')!.dataset.target;
  render();
  resize(1120, 540);
  press("Toolbar");
  expect(target()).toContain("/wt/old");
  resize(390, 390);
  app.params.sessionId = "session-2";
  render();
  resize(1120, 540);
  expect(target()).toBe("null");
  press("Files inspector");
  expect(target()).toBe("null");
  resize(840, 456);
  press("Changes inspector");
  expect(target()).toBe("null");
  press("Toolbar");
  app.params.projectId = "another";
  render();
  expect(target()).toBe("null");
});
