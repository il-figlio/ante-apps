import { describe, expect, it } from "vitest";

import {
  INSPECTOR_WIDTH,
  INSPECTOR_WIDTHS,
  MIN_CONTENT_WIDTH,
  MIN_SPLIT_CONTENT_WIDTH,
  inspectorLimit,
  nextInspectorSize,
  RAIL_WIDTH,
  resolveDuoLayout,
  SIDEBAR_WIDTH,
} from "@/features/workspace/duoLayout";

describe("resolveDuoLayout", () => {
  it("stays compact on folded iPhone widths and when sidebar is disabled", () => {
    expect(
      resolveDuoLayout({
        width: 393,
        insetsLeft: 0,
        insetsRight: 0,
        sidebarEnabled: true,
        preferredSidebar: "expanded",
        inspectorTab: "changes",
      }),
    ).toEqual({
      tier: "compact",
      expanded: false,
      effectiveSidebar: "hidden",
      effectiveInspector: null,
      leftWidth: 0,
      rightWidth: 0,
      inspectorWidth: 0,
      contentBudget: 393,
      canResizeInspector: false,
    });

    expect(
      resolveDuoLayout({
        width: 1100,
        insetsLeft: 0,
        insetsRight: 0,
        sidebarEnabled: false,
        preferredSidebar: "expanded",
        inspectorTab: "approvals",
      }).expanded,
    ).toBe(false);
  });

  it("uses 2-pane duo-split on unfolded iPhone Duo widths and compacts sidebar to rail when inspector opens", () => {
    const resting = resolveDuoLayout({
      width: 840,
      insetsLeft: 0,
      insetsRight: 0,
      sidebarEnabled: true,
      preferredSidebar: "expanded",
      inspectorTab: null,
    });
    expect(resting).toEqual({
      tier: "duo-split",
      expanded: true,
      effectiveSidebar: "expanded",
      effectiveInspector: null,
      leftWidth: SIDEBAR_WIDTH,
      rightWidth: 0,
      inspectorWidth: 0,
      contentBudget: 840 - SIDEBAR_WIDTH,
      canResizeInspector: false,
    });

    const withInspector = resolveDuoLayout({
      width: 840,
      insetsLeft: 0,
      insetsRight: 0,
      sidebarEnabled: true,
      preferredSidebar: "expanded",
      inspectorTab: "files",
    });
    expect(withInspector).toEqual({
      tier: "duo-split",
      expanded: true,
      effectiveSidebar: "rail",
      effectiveInspector: "files",
      leftWidth: RAIL_WIDTH,
      rightWidth: INSPECTOR_WIDTH,
      inspectorWidth: INSPECTOR_WIDTH,
      contentBudget: 840 - RAIL_WIDTH - INSPECTOR_WIDTH,
      canResizeInspector: true,
    });
  });

  it("clamps wide inspector preset on duo-split so conversation stays >= MIN_SPLIT_CONTENT_WIDTH", () => {
    const clamped = resolveDuoLayout({
      width: 840,
      insetsLeft: 0,
      insetsRight: 0,
      sidebarEnabled: true,
      preferredSidebar: "expanded",
      inspectorTab: "files",
      inspectorSize: "wide",
    });
    expect(clamped.effectiveSidebar).toBe("rail");
    expect(clamped.inspectorWidth).toBe(840 - RAIL_WIDTH - MIN_SPLIT_CONTENT_WIDTH);
    expect(clamped.contentBudget).toBe(MIN_SPLIT_CONTENT_WIDTH);
  });

  it("hides the left rail on narrow 740..763pt split widths when inspector is open to keep chat >= 400pt", () => {
    const narrow = resolveDuoLayout({
      width: 760,
      insetsLeft: 0,
      insetsRight: 0,
      sidebarEnabled: true,
      preferredSidebar: "expanded",
      inspectorTab: "approvals",
    });
    expect(narrow).toEqual({
      tier: "duo-split",
      expanded: true,
      effectiveSidebar: "hidden",
      effectiveInspector: "approvals",
      leftWidth: 0,
      rightWidth: INSPECTOR_WIDTH,
      inspectorWidth: INSPECTOR_WIDTH,
      contentBudget: 760 - INSPECTOR_WIDTH,
      canResizeInspector: true,
    });
  });

  it("enables full Desktop 3-pane layout with wide inspector preset on wide Duo landscape widths", () => {
    const wide = resolveDuoLayout({
      width: SIDEBAR_WIDTH + MIN_CONTENT_WIDTH + INSPECTOR_WIDTHS.wide + 40,
      insetsLeft: 20,
      insetsRight: 20,
      sidebarEnabled: true,
      preferredSidebar: "expanded",
      inspectorTab: "attention",
      inspectorSize: "wide",
    });
    expect(wide).toEqual({
      tier: "duo-wide",
      expanded: true,
      effectiveSidebar: "expanded",
      effectiveInspector: "attention",
      leftWidth: SIDEBAR_WIDTH + 20,
      rightWidth: INSPECTOR_WIDTHS.wide + 20,
      inspectorWidth: INSPECTOR_WIDTHS.wide,
      contentBudget: MIN_CONTENT_WIDTH,
      canResizeInspector: true,
    });
  });

  it.each([393, 739, 740, 763, 764, 780, 784, 785, 1059, 1060, 1061, 1140])(
    "only cycles to visibly different widths at %i usable points",
    (usable) => {
      for (const inspectorSize of ["compact", "standard", "wide"] as const) {
        const input = {
          width: usable + 30, insetsLeft: 20, insetsRight: 10, sidebarEnabled: true,
          preferredSidebar: "expanded", inspectorTab: "files", inspectorSize,
        } as const;
        const layout = resolveDuoLayout(input);
        const next = nextInspectorSize(inspectorSize, inspectorLimit(layout));
        const resized = resolveDuoLayout({ ...input, inspectorSize: next });
        if (layout.canResizeInspector) expect(resized.inspectorWidth).not.toBe(layout.inspectorWidth);
        else expect(next).toBe(inspectorSize);
        if (usable === 780 && inspectorSize === "standard") expect(next).toBe("compact");
        if (usable === 785 && inspectorSize === "standard") expect(next).toBe("wide");
      }
    },
  );

  it("cycles inspector width presets cleanly", () => {
    expect(nextInspectorSize("compact")).toBe("standard");
    expect(nextInspectorSize("standard")).toBe("wide");
    expect(nextInspectorSize("wide")).toBe("compact");
  });

  it("honors explicit rail collapse even when no inspector is open", () => {
    const collapsed = resolveDuoLayout({
      width: 900,
      insetsLeft: 10,
      insetsRight: 10,
      sidebarEnabled: true,
      preferredSidebar: "rail",
      inspectorTab: null,
    });
    expect(collapsed.effectiveSidebar).toBe("rail");
    expect(collapsed.leftWidth).toBe(RAIL_WIDTH + 10);
    expect(collapsed.contentBudget).toBe(880 - RAIL_WIDTH);
  });
});
