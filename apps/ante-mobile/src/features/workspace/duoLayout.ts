/**
 * Adaptive layout geometry for folded phones, unfolded iPhone Duo, and wide displays.
 * Keeps the primary conversation readable across every transition without unmounting
 * the Expo Router navigator.
 */

export const SIDEBAR_WIDTH = 260;
export const RAIL_WIDTH = 64;
export const INSPECTOR_WIDTHS = {
  compact: 300,
  standard: 320,
  wide: 400,
} as const;
export const INSPECTOR_WIDTH = INSPECTOR_WIDTHS.standard;
export const MIN_CONTENT_WIDTH = 480;
export const MIN_SPLIT_CONTENT_WIDTH = 400;

export type LayoutTier = "compact" | "duo-split" | "duo-wide";
export type SidebarMode = "expanded" | "rail";
export type EffectiveSidebar = "hidden" | "rail" | "expanded";
export type InspectorTab = "changes" | "files" | "approvals" | "attention";
export type InspectorSize = keyof typeof INSPECTOR_WIDTHS;

export type InspectorTarget = {
  projectId?: string;
  worktreePath?: string;
  harness?: string;
};

export type DuoLayoutInput = {
  width: number;
  insetsLeft: number;
  insetsRight: number;
  sidebarEnabled: boolean;
  preferredSidebar: SidebarMode;
  inspectorTab: InspectorTab | null;
  inspectorSize?: InspectorSize;
};

export type DuoLayout = {
  tier: LayoutTier;
  expanded: boolean;
  effectiveSidebar: EffectiveSidebar;
  effectiveInspector: InspectorTab | null;
  leftWidth: number;
  rightWidth: number;
  inspectorWidth: number;
  contentBudget: number;
  canResizeInspector: boolean;
};

const INSPECTOR_SIZE_ORDER: readonly InspectorSize[] = ["compact", "standard", "wide"];

export function nextInspectorSize(current: InspectorSize, maxWidth = Infinity): InspectorSize {
  const index = INSPECTOR_SIZE_ORDER.indexOf(current);
  const visible = clampInspectorWidth(INSPECTOR_WIDTHS[current], maxWidth);
  for (let step = 1; step < INSPECTOR_SIZE_ORDER.length; step++) {
    const candidate = INSPECTOR_SIZE_ORDER[(index + step) % INSPECTOR_SIZE_ORDER.length];
    if (clampInspectorWidth(INSPECTOR_WIDTHS[candidate], maxWidth) !== visible) return candidate;
  }
  return current;
}

export function inspectorLimit(layout: DuoLayout): number {
  if (!layout.effectiveInspector) return 0;
  const minimum = layout.tier === "duo-wide" ? MIN_CONTENT_WIDTH : MIN_SPLIT_CONTENT_WIDTH;
  return layout.inspectorWidth + layout.contentBudget - minimum;
}

function clampInspectorWidth(requested: number, maxAllowed: number): number {
  if (maxAllowed <= INSPECTOR_WIDTHS.compact) return INSPECTOR_WIDTHS.compact;
  return Math.min(requested, maxAllowed);
}

/**
 * Resolves the active panes for the measured root width and horizontal safe areas.
 * - `compact` (< 740pt usable): single-pane phone layout.
 * - `duo-split` (740..1059pt usable, e.g. unfolded iPhone Duo): 2-pane workspace.
 *   Opening the right inspector automatically compacts the left sidebar to the icon
 *   rail (or hides it on the narrowest split widths) so the chat stays readable.
 * - `duo-wide` (>= 1060pt usable): full Desktop-style 3-pane workspace with
 *   resizable inspector presets clamped to protect conversation readability.
 */
export function resolveDuoLayout({
  width,
  insetsLeft,
  insetsRight,
  sidebarEnabled,
  preferredSidebar,
  inspectorTab,
  inspectorSize = "standard",
}: DuoLayoutInput): DuoLayout {
  const usable = Math.max(0, width - insetsLeft - insetsRight);
  const expanded = sidebarEnabled && usable >= SIDEBAR_WIDTH + MIN_CONTENT_WIDTH;

  if (!expanded) {
    return {
      tier: "compact",
      expanded: false,
      effectiveSidebar: "hidden",
      effectiveInspector: null,
      leftWidth: 0,
      rightWidth: 0,
      inspectorWidth: 0,
      contentBudget: usable,
      canResizeInspector: false,
    };
  }

  const canShowThreePanes = usable >= SIDEBAR_WIDTH + MIN_CONTENT_WIDTH + INSPECTOR_WIDTH;
  const tier: LayoutTier = canShowThreePanes ? "duo-wide" : "duo-split";

  if (!inspectorTab) {
    const leftBase = preferredSidebar === "rail" ? RAIL_WIDTH : SIDEBAR_WIDTH;
    return {
      tier,
      expanded: true,
      effectiveSidebar: preferredSidebar,
      effectiveInspector: null,
      leftWidth: leftBase + insetsLeft,
      rightWidth: 0,
      inspectorWidth: 0,
      contentBudget: usable - leftBase,
      canResizeInspector: false,
    };
  }

  const requestedInspector = INSPECTOR_WIDTHS[inspectorSize];

  if (canShowThreePanes) {
    const leftBase = preferredSidebar === "rail" ? RAIL_WIDTH : SIDEBAR_WIDTH;
    const maxInspector = usable - leftBase - MIN_CONTENT_WIDTH;
    const inspectorWidth = clampInspectorWidth(requestedInspector, maxInspector);
    return {
      tier,
      expanded: true,
      effectiveSidebar: preferredSidebar,
      effectiveInspector: inspectorTab,
      leftWidth: leftBase + insetsLeft,
      rightWidth: inspectorWidth + insetsRight,
      inspectorWidth,
      contentBudget: usable - leftBase - inspectorWidth,
      canResizeInspector: maxInspector > INSPECTOR_WIDTHS.compact,
    };
  }

  // On unfolded iPhone Duo widths, keep the conversation >= MIN_SPLIT_CONTENT_WIDTH
  // when the side-by-side inspector is open by compacting the sidebar into the icon rail.
  const canKeepRailWithInspector =
    usable >= RAIL_WIDTH + MIN_SPLIT_CONTENT_WIDTH + INSPECTOR_WIDTHS.compact;

  if (canKeepRailWithInspector) {
    const maxInspector = usable - RAIL_WIDTH - MIN_SPLIT_CONTENT_WIDTH;
    const inspectorWidth = clampInspectorWidth(requestedInspector, maxInspector);
    return {
      tier,
      expanded: true,
      effectiveSidebar: "rail",
      effectiveInspector: inspectorTab,
      leftWidth: RAIL_WIDTH + insetsLeft,
      rightWidth: inspectorWidth + insetsRight,
      inspectorWidth,
      contentBudget: usable - RAIL_WIDTH - inspectorWidth,
      canResizeInspector: maxInspector > INSPECTOR_WIDTHS.compact,
    };
  }

  const maxInspector = usable - MIN_SPLIT_CONTENT_WIDTH;
  const inspectorWidth = clampInspectorWidth(requestedInspector, maxInspector);
  return {
    tier,
    expanded: true,
    effectiveSidebar: "hidden",
    effectiveInspector: inspectorTab,
    leftWidth: 0,
    rightWidth: inspectorWidth + insetsRight,
    inspectorWidth,
    contentBudget: usable - inspectorWidth,
    canResizeInspector: maxInspector > INSPECTOR_WIDTHS.compact,
  };
}
