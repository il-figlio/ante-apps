import { createContext, use, type ReactNode } from "react";

import type {
  EffectiveSidebar,
  InspectorSize,
  InspectorTab,
  InspectorTarget,
  LayoutTier,
  SidebarMode,
} from "./duoLayout";

export type DuoWorkspaceState = {
  expanded: boolean;
  tier: LayoutTier;
  sidebarMode: SidebarMode;
  effectiveSidebar: EffectiveSidebar;
  inspectorTab: InspectorTab | null;
  inspectorTarget: InspectorTarget | null;
  inspectorSize: InspectorSize;
  canResizeInspector: boolean;
  setSidebarMode: (mode: SidebarMode) => void;
  toggleSidebar: () => void;
  setInspectorSize: (size: InspectorSize) => void;
  cycleInspectorSize: () => void;
  openInspector: (tab: InspectorTab, target?: InspectorTarget) => void;
  closeInspector: () => void;
  toggleInspector: (tab: InspectorTab, target?: InspectorTarget) => void;
};

const COMPACT_DEFAULT: DuoWorkspaceState = {
  expanded: false,
  tier: "compact",
  sidebarMode: "expanded",
  effectiveSidebar: "hidden",
  inspectorTab: null,
  inspectorTarget: null,
  inspectorSize: "standard",
  canResizeInspector: false,
  setSidebarMode: () => {},
  toggleSidebar: () => {},
  setInspectorSize: () => {},
  cycleInspectorSize: () => {},
  openInspector: () => {},
  closeInspector: () => {},
  toggleInspector: () => {},
};

const DuoWorkspaceContext = createContext<DuoWorkspaceState>(COMPACT_DEFAULT);

export function DuoWorkspaceProvider({
  value,
  children,
}: {
  value: DuoWorkspaceState;
  children: ReactNode;
}) {
  return <DuoWorkspaceContext value={value}>{children}</DuoWorkspaceContext>;
}

export function useDuoWorkspace(): DuoWorkspaceState {
  return use(DuoWorkspaceContext);
}
