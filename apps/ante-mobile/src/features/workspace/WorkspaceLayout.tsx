import { useGlobalSearchParams } from "expo-router";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { ContentPane } from "@/ui/ContentPane";
import { useColors } from "@/ui/theme";

import {
  inspectorLimit,
  nextInspectorSize,
  resolveDuoLayout,
  type InspectorSize,
  type InspectorTab,
  type InspectorTarget,
  type SidebarMode,
} from "./duoLayout";
import { readDuoPrefs, writeDuoInspectorSize, writeDuoSidebarMode } from "./duoPrefs";
import { DuoWorkspaceProvider } from "./DuoWorkspaceContext";
import { WorkspaceInspector } from "./WorkspaceInspector";
import { WorkspaceRail } from "./WorkspaceRail";
import { WorkspaceSidebar, type SessionFilter } from "./WorkspaceSidebar";

/**
 * One navigator for folded, unfolded iPhone Duo, and wide layouts. Resizing,
 * collapsing to the Desktop icon rail, or toggling the side-by-side inspector
 * changes only the available space; the connection, route, composer and
 * transcript all keep their identities.
 */
export function WorkspaceLayout({
  children,
  sidebar = true,
}: {
  children: ReactNode;
  sidebar?: boolean;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [width, setWidth] = useState(0);
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [sidebarMode, setSidebarModeState] = useState<SidebarMode>(() => readDuoPrefs().sidebarMode);
  const [inspectorSize, setInspectorSizeState] = useState<InspectorSize>(
    () => readDuoPrefs().inspectorSize,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab | null>(null);
  const [inspectorTarget, setInspectorTarget] = useState<InspectorTarget | null>(null);

  // Toolbar overrides belong to one route, even while folded. Drop them before
  // rendering another session so a stale working copy never starts a read.
  const { projectId, sessionId, worktreePath } = useGlobalSearchParams<{
    projectId?: string; sessionId?: string; worktreePath?: string;
  }>();
  const scope = JSON.stringify([projectId, sessionId, worktreePath]);
  const [shownScope, setShownScope] = useState(scope);
  if (shownScope !== scope) {
    setShownScope(scope);
    setInspectorTarget(null);
  }

  const layout = resolveDuoLayout({
    width,
    insetsLeft: insets.left,
    insetsRight: insets.right,
    sidebarEnabled: sidebar,
    preferredSidebar: sidebarMode,
    inspectorTab,
    inspectorSize,
  });

  const setSidebarMode = useCallback((mode: SidebarMode) => {
    setSidebarModeState(mode);
    writeDuoSidebarMode(mode);
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarModeState((current) => {
      const next = current === "expanded" ? "rail" : "expanded";
      writeDuoSidebarMode(next);
      return next;
    });
  }, []);

  // Consecutive presses can arrive before React commits the previous preset.
  const pendingSize = useRef(inspectorSize);
  const setInspectorSize = useCallback((size: InspectorSize) => {
    if (size === pendingSize.current) return;
    pendingSize.current = size;
    setInspectorSizeState(size);
    writeDuoInspectorSize(size);
  }, []);

  const maxInspectorWidth = inspectorLimit(layout);
  const cycleInspectorSize = useCallback(() => {
    setInspectorSize(nextInspectorSize(pendingSize.current, maxInspectorWidth));
  }, [maxInspectorWidth, setInspectorSize]);

  const openInspector = useCallback((tab: InspectorTab, target?: InspectorTarget) => {
    setInspectorTab(tab);
    setInspectorTarget(target ?? null);
  }, []);

  const closeInspector = useCallback(() => {
    setInspectorTab(null);
    setInspectorTarget(null);
  }, []);

  const toggleInspector = useCallback((tab: InspectorTab, target?: InspectorTarget) => {
    setInspectorTarget(target ?? null);
    setInspectorTab((current) => (current === tab ? null : tab));
  }, []);

  const contextValue = useMemo(
    () => ({
      expanded: layout.expanded,
      tier: layout.tier,
      sidebarMode,
      effectiveSidebar: layout.effectiveSidebar,
      inspectorTab: layout.effectiveInspector,
      inspectorTarget,
      inspectorSize,
      canResizeInspector: layout.canResizeInspector,
      setSidebarMode,
      toggleSidebar,
      setInspectorSize,
      cycleInspectorSize,
      openInspector,
      closeInspector,
      toggleInspector,
    }),
    [
      layout.expanded,
      layout.tier,
      layout.effectiveSidebar,
      layout.effectiveInspector,
      layout.canResizeInspector,
      sidebarMode,
      inspectorTarget,
      inspectorSize,
      setSidebarMode,
      toggleSidebar,
      setInspectorSize,
      cycleInspectorSize,
      openInspector,
      closeInspector,
      toggleInspector,
    ],
  );

  const showLeft = layout.effectiveSidebar !== "hidden";
  const showRight = layout.effectiveInspector !== null;

  return (
    <DuoWorkspaceProvider value={contextValue}>
      <View
        testID="workspace-layout"
        style={[styles.root, { backgroundColor: colors.background }]}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        <View
          style={{ width: layout.leftWidth, overflow: "hidden" }}
          accessibilityElementsHidden={!showLeft}
          importantForAccessibility={showLeft ? "auto" : "no-hide-descendants"}
          pointerEvents={showLeft ? "auto" : "none"}
        >
          {layout.effectiveSidebar === "expanded" ? (
            <WorkspaceSidebar filter={filter} setFilter={setFilter} />
          ) : null}
          {layout.effectiveSidebar === "rail" ? <WorkspaceRail /> : null}
        </View>
        <ContentPane>
          {/* Insets relative to the pane, so side panes consume the outer safe
              areas while the chat still respects the system bars. */}
          <SafeAreaProvider>{children}</SafeAreaProvider>
        </ContentPane>
        <View
          style={{ width: layout.rightWidth, overflow: "hidden" }}
          accessibilityElementsHidden={!showRight}
          importantForAccessibility={showRight ? "auto" : "no-hide-descendants"}
          pointerEvents={showRight ? "auto" : "none"}
        >
          {layout.effectiveInspector ? (
            <WorkspaceInspector tab={layout.effectiveInspector} target={inspectorTarget} />
          ) : null}
        </View>
      </View>
    </DuoWorkspaceProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: "row" },
});
