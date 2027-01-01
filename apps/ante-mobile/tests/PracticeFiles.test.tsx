import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ChangeList } from "@/features/changes/ChangeList";
import { PracticeFiles } from "@/features/practice/PracticeFiles";
import type { ChangedFile } from "@/features/workspace/types";

// Mount the actual file rows, header, diff mapping and both CodeView layouts.
// A route, a connected controller or a shared preference is a test failure.
vi.mock("expo-router", () => { throw new Error("Unexpected navigation"); });
vi.mock("@/features/connection/useProjectGit", () => { throw new Error("Unexpected Git controller"); });
vi.mock("@/features/workspace/WorkspaceProvider", () => { throw new Error("Unexpected workspace"); });
vi.mock("@/features/changes/CommitSheet", () => { throw new Error("Unexpected commit sheet"); });
vi.mock("@/features/files/codeScreen", async (original) => ({
  ...await original<typeof import("@/features/files/codeScreen")>(),
  useWrapPreference: () => { throw new Error("Unexpected shared wrap preference"); },
}));
vi.mock("expo-router/react-navigation", async () => {
  const { createContext, use } = await import("react");
  const HeaderHeightContext = createContext<number | undefined>(undefined);
  return { HeaderHeightContext, useHeaderHeight: () => {
    const height = use(HeaderHeightContext);
    if (height !== 0) throw new Error("Expected an inline header");
    return height;
  } };
});
vi.mock("react-native-safe-area-context", async () => {
  const { createContext, use } = await import("react");
  const SafeAreaInsetsContext = createContext({ bottom: 34 });
  return { SafeAreaInsetsContext, useSafeAreaInsets: () => use(SafeAreaInsetsContext) };
});
vi.mock("react-native", () => {
  type Box = { children?: ReactNode };
  const View = ({ children }: Box) => <div>{children}</div>;
  type Press = Box & {
    accessibilityLabel?: string;
    accessibilityRole: string;
    accessibilityState?: { selected?: boolean; expanded?: boolean };
    disabled?: boolean;
    onPress?: () => void;
  };
  type List = {
    data: unknown[];
    renderItem: (row: { item: unknown }) => ReactNode;
    scrollIndicatorInsets?: { bottom: number };
  };
  return {
    View, ScrollView: View,
    Text: ({ children }: Box) => <span>{children}</span>,
    Pressable: ({ accessibilityLabel, accessibilityRole, accessibilityState, disabled, children, onPress }: Press) =>
      <div role={accessibilityRole} aria-label={accessibilityLabel} aria-disabled={disabled}
        aria-selected={accessibilityState?.selected} aria-expanded={accessibilityState?.expanded}
        onClick={event => { event.stopPropagation(); if (!disabled) onPress?.(); }}>{children}</div>,
    FlatList: ({ data, renderItem, scrollIndicatorInsets }: List) => (
      <div data-list="" data-bottom={scrollIndicatorInsets?.bottom}>
        {data.map((item, key) => <div key={key}>{renderItem({ item })}</div>)}
      </div>
    ),
    Platform: { OS: "ios", Version: "26", select: (value: { ios: string }) => value.ios },
    StyleSheet: { create: (styles: object) => styles },
    useWindowDimensions: () => ({ width: 320, height: 568 }),
  };
});
vi.mock("react-native-reanimated", async () => {
  const { FlatList, View } = await import("react-native");
  return {
    default: { FlatList, View }, FadeIn: { duration: () => undefined },
    useAnimatedRef: () => null, useSharedValue: () => ({}), useAnimatedScrollHandler: () => undefined,
  };
});
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/ui/theme", () => ({
  themedStyles: () => () => ({}), useColors: () => ({}), useScheme: () => "light",
}));

const source: ChangedFile = {
  relative: "src/comments.js", status: "modified", additions: 1, deletions: 1,
  lines: [
    { kind: "hunk", text: "@@ -22,2 +30,2 @@", oldNumber: null, newNumber: null },
    { kind: "del", text: "id: nextId(),", oldNumber: 22, newNumber: null },
    { kind: "add", text: "id: draft.id,", oldNumber: null, newNumber: 30 },
    { kind: "context", text: "body,", oldNumber: 23, newNumber: 31 },
  ],
};
const testFile: ChangedFile = {
  relative: "test/comments.test.js", status: "added", additions: 1, deletions: 0,
  lines: [{ kind: "add", text: "expect(posts).toHaveLength(1);", oldNumber: null, newNumber: 1 }],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onFile = vi.fn();
const onBack = vi.fn();
beforeEach(() => {
  onFile.mockClear();
  onBack.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
function show(file: ChangedFile | null, files = [source, testFile]) {
  act(() => root.render(
    <PracticeFiles files={files} file={file} branch="fix/comment-retry" onFile={onFile} onBack={onBack} />,
  ));
}
function press(selector: string) {
  const element = host.querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  act(() => element!.click());
}

it("shows the current section, folds it and opens the exact requested file without stage controls", () => {
  show(null, [testFile]);
  expect(host.textContent).toContain("fix/comment-retry");
  expect(host.textContent).toContain("Changes1");
  show(null);
  expect(host.textContent).toContain("Changes2");
  expect(host.textContent).toContain("comments.js+1-1");
  expect(host.querySelector('[role="checkbox"], [aria-label*="Stage"], [aria-label*="Commit"]')).toBeNull();
  press('[aria-expanded="true"]');
  expect(host.textContent).not.toContain("comments.js");
  press('[aria-expanded="false"]');
  press('[aria-label^="test/comments.test.js"]');
  expect(onFile).toHaveBeenCalledExactlyOnceWith(testFile);
  expect(onFile.mock.calls[0][0]).toBe(testFile);
  press('[aria-label="Close"]');
  expect(onBack).toHaveBeenCalledOnce();
});

it("uses the real code gutter, supports wrapping, and closes just the displayed level", () => {
  show(source);
  expect(host.textContent).toContain("comments.jsM src  +1 -1");
  const lists = host.querySelectorAll("[data-list]");
  expect(lists.length).toBe(2);
  expect(lists[0].getAttribute("data-bottom")).toBe("0");
  expect(lists[0].textContent).toBe("22−30+31 ");
  expect(lists[1].textContent).toContain("@@ -22,2 +30,2 @@id: nextId(),id: draft.id,body,");
  press('[aria-label="Wrap lines"]');
  expect(host.querySelectorAll("[data-list]").length).toBe(1);
  expect(host.textContent).toContain("22−id: nextId(),30+id: draft.id,31 body,");
  press('[aria-label="Close"]');
  expect(onBack).toHaveBeenCalledOnce();
  expect(onFile).not.toHaveBeenCalled();
  show(null);
  show(testFile);
  expect(host.textContent).toContain("1+expect(posts).toHaveLength(1);");
  expect(host.querySelector('[aria-label="Don\'t wrap lines"][aria-selected="true"]')).not.toBeNull();
  press('[aria-label="Don\'t wrap lines"]');
  expect(host.querySelectorAll("[data-list]").length).toBe(2);
  press('[aria-label="Wrap lines"]');
  act(() => root.render(null));
  show(testFile);
  expect(host.querySelector('[aria-label="Wrap lines"][aria-selected="false"]')).not.toBeNull();
});

it("leaves empty lists and files without a diff inert", () => {
  show(null, []);
  expect(host.textContent).toContain("Changes0");
  show(null, [{ ...source, status: "deleted", lines: [] }]);
  press('[aria-label^="src/comments.js"]');
  expect(onFile).not.toHaveBeenCalled();
});

it("keeps the shared list's paired stage and unstage actions separate from opening a file", () => {
  const staging = { toggle: vi.fn(), setAll: vi.fn() };
  const staged = { ...testFile, staged: true };
  act(() => root.render(<ChangeList staged={[staged]} unstaged={[source]} onOpen={onFile} staging={staging} />));
  press('[aria-label="Unstage comments.test.js"]');
  press('[aria-label="Stage comments.js"]');
  expect(staging.toggle.mock.calls).toEqual([[staged], [source]]);
  press('[aria-label="Unstage All"]');
  press('[aria-label="Stage All"]');
  expect(staging.setAll.mock.calls).toEqual([[false], [true]]);
  expect(onFile).not.toHaveBeenCalled();
});
