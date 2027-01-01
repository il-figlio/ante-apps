import { expect, it, vi } from "vitest";

import type { GitStatus } from "@/features/connection/useProjectGit";

vi.mock("expo-router", () => ({ router: {} }));
vi.mock("react-native", () => ({ StyleSheet: { create: (styles: object) => styles } }));
vi.mock("react-native-reanimated", () => ({ default: {}, FadeIn: {} }));
vi.mock("@/features/connection/useProjectGit", () => ({ useProjectGit: vi.fn() }));
vi.mock("@/features/sessions/SessionScreen", () => ({ PageBottomBlur: () => null, useSessionLayout: vi.fn() }));
vi.mock("@/features/workspace/outcome", () => ({ failureAlert: vi.fn() }));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({ LiquidView: () => null }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}), withAlpha: () => "" }));
vi.mock("@/features/changes/CommitSheet", () => ({ CommitSheet: () => null }));
vi.mock("@/features/changes/shownDiffs", () => ({ keepDiff: vi.fn() }));
vi.mock("@/features/changes/diffTheme", () => ({ formatCount: String, CODE_FONT: "", splitPath: vi.fn(), STATUS_LETTER: {}, useDiffTheme: vi.fn() }));

import { barAction } from "@/features/changes/ChangesView";

const status = (extra: object = {}) =>
  ({ remote: "origin", upstream: "origin/x", branch: "x", defaultBranch: "main", ahead: 0, behind: 0, aheadOfDefault: 0, pr: null, ...extra }) as unknown as GitStatus;

it("offers staging, committing and an open pull request", () => {
  expect(barAction(2, 1, status())?.label).toBe("Commit 1 file");
  expect(barAction(2, 0, status())).toMatchObject({ label: "Stage All", stage: true });
  expect(barAction(0, 0, status({ pr: { number: 7 } }))?.label).toBe("PR #7");
});

it("offers nothing that only the desktop may do", () => {
  for (const extra of [{ upstream: null }, { ahead: 2 }, { behind: 1 }, { aheadOfDefault: 3 }])
    expect(barAction(0, 0, status(extra))).toBeNull();
});
