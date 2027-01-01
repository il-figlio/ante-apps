import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { DuoWorkspaceProvider, type DuoWorkspaceState } from "@/features/workspace/DuoWorkspaceContext";
import { WorkspaceInspector } from "@/features/workspace/WorkspaceInspector";

const app = vi.hoisted(() => ({
  projects: [{ id: "p1", path: "/work/app", name: "Ante", branch: "main" }] as {
    id: string;
    path: string;
    name: string;
    branch: string;
  }[],
  params: { projectId: "/work/app" } as { projectId: string; sessionId?: string },
  unacked: 3,
  unsupported: [] as string[],
}));

vi.mock("react-native", () => {
  const View = ({ children, testID, style }: {
    children?: ReactNode; testID?: string; style?: object;
  }) => <div data-testid={testID} style={Array.isArray(style) ? Object.assign({}, ...style) : style}>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState }: {
      children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; accessibilityState?: { selected?: boolean };
    }) => (
      <button onClick={onPress} aria-label={accessibilityLabel} aria-selected={accessibilityState?.selected}>
        {children}
      </button>
    ),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 10, bottom: 16, left: 0, right: 8 }),
}));
vi.mock("expo-router", () => ({
  useGlobalSearchParams: () => app.params,
}));
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}),
  themedStyles: (factory: (colors: object) => object) => () => factory({}),
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({ supports: (method: string) => !app.unsupported.includes(method), projects: app.projects, sessions: [
    { id: "side", projectId: "p1", worktreePath: "/wt/1", branch: "feature", harness: "codex" },
    { id: "other", projectId: "p1", worktreePath: "/wt/2", branch: "other" },
  ] }),
}));
vi.mock("@/features/operator/OperatorProvider", () => ({
  useOperator: () => ({
    availability: { chief: true, attention: true, approvals: true, any: true },
    tailscale: false,
    chief: null,
    items: [],
    unacked: app.unacked,
    hasMore: false,
    client: null,
    ack: async () => {},
    refresh: async () => {},
  }),
}));
vi.mock("@/features/connection/useProjectChanges", () => ({
  useProjectChanges: () => ({
    result: { branch: "feat/duo", files: [{ relative: "a.ts", status: "modified", additions: 2, deletions: 1, lines: [] }] },
    error: null,
    reload: vi.fn(),
  }),
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  SheetLayout: ({ children }: { children: ReactNode }) => <div data-sheet-layout>{children}</div>,
}));
vi.mock("@/features/changes/ChangesView", () => ({
  ChangesView: ({ projectId, files, worktreePath, harness }: { projectId: string; files: unknown[]; worktreePath?: string; harness?: string }) => (
    <div data-testid="mock-changes-view" data-project={projectId} data-count={files.length} data-worktree={worktreePath} data-harness={harness} />
  ),
}));
vi.mock("@/features/files/FilesView", () => ({
  FilesView: ({ projectId, worktreePath }: { projectId: string; worktreePath?: string }) => (
    <div data-testid="mock-files-view" data-project={projectId} data-worktree={worktreePath ?? ""} />
  ),
}));
vi.mock("@/features/operator/OperatorScreens", () => ({
  ApprovalsScreen: () => <div data-testid="mock-approvals-screen" />,
  AttentionScreen: () => <div data-testid="mock-attention-screen" />,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const container = document.createElement("div");
let root = createRoot(container);

afterEach(() => {
  act(() => root.unmount());
  root = createRoot(container);
  app.projects = [{ id: "p1", path: "/work/app", name: "Ante", branch: "main" }];
  app.params = { projectId: "/work/app" };
  app.unsupported = [];
});

function makeDuo(overrides: Partial<DuoWorkspaceState> = {}): DuoWorkspaceState {
  return {
    expanded: true,
    tier: "duo-wide",
    sidebarMode: "expanded",
    effectiveSidebar: "expanded",
    inspectorTab: "changes",
    inspectorTarget: null,
    inspectorSize: "standard",
    canResizeInspector: true,
    setSidebarMode: vi.fn(),
    toggleSidebar: vi.fn(),
    setInspectorSize: vi.fn(),
    cycleInspectorSize: vi.fn(),
    openInspector: vi.fn(),
    closeInspector: vi.fn(),
    toggleInspector: vi.fn(),
    ...overrides,
  };
}

it("renders Changes, Files, Approvals, and Attention inspector tabs with badges and controls", () => {
  const duo = makeDuo();
  act(() =>
    root.render(
      <DuoWorkspaceProvider value={duo}>
        <WorkspaceInspector tab="changes" target={{ projectId: "p1" }} />
      </DuoWorkspaceProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="mock-changes-view"]')?.getAttribute("data-count")).toBe("1");
  expect(container.textContent).toContain("Ante · feat/duo");
  expect(container.textContent).toContain("3"); // unacked badge on Attention tab

  // Clicking Files tab switches inspector to files.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Files"]')!.click());
  expect(duo.openInspector).toHaveBeenCalledWith("files", { projectId: "p1" });

  // Clicking resize cycles inspector width preset; close closes inspector.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Resize inspector (standard)"]')!.click());
  expect(duo.cycleInspectorSize).toHaveBeenCalledTimes(1);
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close inspector"]')!.click());
  expect(duo.closeInspector).toHaveBeenCalledTimes(1);

  // Render Files tab directly.
  act(() =>
    root.render(
      <DuoWorkspaceProvider value={duo}>
        <WorkspaceInspector tab="files" target={{ projectId: "p1", worktreePath: "/wt/1" }} />
      </DuoWorkspaceProvider>,
    ),
  );
  const files = container.querySelector('[data-testid="mock-files-view"]');
  expect(files?.getAttribute("data-project")).toBe("p1");
  expect(files?.getAttribute("data-worktree")).toBe("/wt/1");

  // Render Approvals and Attention tabs directly.
  act(() =>
    root.render(
      <DuoWorkspaceProvider value={duo}>
        <WorkspaceInspector tab="approvals" target={null} />
      </DuoWorkspaceProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="mock-approvals-screen"]')).not.toBeNull();

  act(() =>
    root.render(
      <DuoWorkspaceProvider value={duo}>
        <WorkspaceInspector tab="attention" target={null} />
      </DuoWorkspaceProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="mock-attention-screen"]')).not.toBeNull();
});

it("shows a helpful empty state when no project is selected for Changes or Files", () => {
  app.projects = [];
  const duo = makeDuo({ canResizeInspector: false });
  act(() =>
    root.render(
      <DuoWorkspaceProvider value={duo}>
        <WorkspaceInspector tab="files" target={null} />
      </DuoWorkspaceProvider>,
    ),
  );
  expect(container.textContent).toContain("No active project");
  expect(container.querySelector('[aria-label^="Resize inspector"]')).toBeNull();
});

it("follows session working copies, remounts Files on scope changes and never borrows another project's session", () => {
  const render = () => act(() => root.render(<WorkspaceInspector tab="files" target={null} />));
  const files = () => container.querySelector<HTMLElement>('[data-testid="mock-files-view"]')!;
  app.params.sessionId = "side";
  render();
  expect(container.textContent).toContain("Ante · feature");
  expect(files().dataset.worktree).toBe("/wt/1");
  const first = files();
  render();
  expect(files()).toBe(first);
  app.params.sessionId = "other";
  render();
  expect(files()).not.toBe(first);
  expect(files().dataset.worktree).toBe("/wt/2");
  app.projects.push({ id: "p2", path: "/work/second", name: "Second", branch: "trunk" });
  app.params.projectId = "/work/second";
  render();
  expect(files().dataset.project).toBe("p2");
  expect(files().dataset.worktree).toBe("");
  expect(container.textContent).toContain("Second · trunk");
});

it("passes session scope to Changes and refuses an unknown project even with a populated catalog", () => {
  app.params.sessionId = "side";
  act(() => root.render(<WorkspaceInspector tab="changes" target={null} />));
  const changes = container.querySelector<HTMLElement>('[data-testid="mock-changes-view"]')!;
  expect(changes.dataset.worktree).toBe("/wt/1");
  expect(changes.dataset.harness).toBe("codex");
  act(() => root.render(<WorkspaceInspector tab="changes" target={{ projectId: "missing" }} />));
  expect(container.textContent).toContain("No active project");
  app.params.projectId = "missing";
  act(() => root.render(<WorkspaceInspector tab="files" target={null} />));
  expect(container.textContent).toContain("No active project");
});

it("drops the Changes tab, and never reads changes, on a host without them", () => {
  app.unsupported = ["project.changes"];
  act(() => root.render(<WorkspaceInspector tab="changes" target={null} />));
  expect(container.querySelector('[aria-label="Changes"]')).toBeNull();
  expect(container.querySelector('[aria-label="Files"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="mock-changes-view"]')).toBeNull();
  expect(container.textContent).toContain("Changes unavailable");
});
