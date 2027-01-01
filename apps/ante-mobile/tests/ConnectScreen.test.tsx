import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { ConnectScreen } from "@/features/connection/ConnectScreen";

const { camera, pair, requestPairing, connection, screenSize, command } = vi.hoisted(() => ({
  screenSize: { width: 375, height: 667, fontScale: 1 },
  command: vi.fn(),
  camera: vi.fn(), pair: vi.fn(), requestPairing: vi.fn(), connection: { boxRetryHost: null as string | null, working: false },
}));
vi.mock("expo-camera", () => ({
  useCameraPermissions: () => [null, camera],
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: (result: { data: string }) => void }) => (
    <button onClick={() => {
      onBarcodeScanned({ data: "first QR" });
      onBarcodeScanned({ data: "another frame" });
    }}>Capture</button>
  ),
}));
vi.mock("@expo/ui", () => ({
  BottomSheet: ({ isPresented, children, onDismiss }: { isPresented: boolean; children: ReactNode; onDismiss: () => void }) =>
    isPresented && <div>{children}<button onClick={onDismiss}>Dismiss sheet</button></div>,
  RNHostView: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => ({ pair, command, ...connection }) }));
vi.mock("@/features/connection/pairingRequest", () => ({ requestPairing }));
const native = vi.hoisted(() => ({
  os: "ios",
  back: new Set<() => boolean>(),
  clipboard: vi.fn(),
}));

// Keep the actual project switch, session cards, transcript, file list, diff
// and local composer. Only bridge the native UI and isolated service seams.
vi.mock("expo-router/react-navigation", async () => {
  const { createContext, use } = await import("react");
  const HeaderHeightContext = createContext(0);
  return { HeaderHeightContext, useHeaderHeight: () => use(HeaderHeightContext) };
});
vi.mock("react-native-safe-area-context", async () => {
  const { createContext, use } = await import("react");
  const SafeAreaInsetsContext = createContext({ top: 0, bottom: 0, left: 0, right: 70 });
  return { SafeAreaInsetsContext, useSafeAreaInsets: () => use(SafeAreaInsetsContext) };
});
vi.mock("react-native", () => {
  type Motion = { dx: number; dy: number; vx: number; vy: number; numberActiveTouches: number };
  type Gesture = (event: object, motion: Motion) => void;
  const Box = ({ children, style, gesture, accessibilityElementsHidden, importantForAccessibility, testID }: {
    children: ReactNode; style?: unknown; gesture?: Gesture; accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string; testID?: string;
  }) => {
    const merged = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return <div data-right={merged?.paddingRight} data-left={merged?.paddingLeft} data-testid={testID}
      aria-hidden={accessibilityElementsHidden} data-importance={importantForAccessibility}
      onMouseUp={gesture && (event => gesture(event, {
        dx: event.clientX, dy: event.clientY, vx: 0, vy: 0, numberActiveTouches: 1,
      }))}>{children}</div>;
  };
  return {
    KeyboardAvoidingView: Box, Keyboard: { dismiss: vi.fn() },
    Platform: { get OS() { return native.os; }, Version: "26", select: (styles: Record<string, string>) => styles[native.os] },
    BackHandler: {
      addEventListener: (kind: string, callback: () => boolean) => {
        expect(kind).toBe("hardwareBackPress");
        native.back.add(callback);
        return { remove: () => { native.back.delete(callback); } };
      },
    },
    PanResponder: {
      create: (handlers: {
        onMoveShouldSetPanResponder: (event: object, motion: Motion) => boolean;
        onPanResponderRelease: Gesture;
      }) => ({
        panHandlers: { gesture: (event: object, motion: Motion) => {
          if (handlers.onMoveShouldSetPanResponder(event, motion)) handlers.onPanResponderRelease(event, motion);
        } },
      }),
    },
    View: Box, ScrollView: Box, Text: Box, Image: () => null, ActivityIndicator: () => null,
    StyleSheet: { absoluteFill: {}, create: (styles: object) => styles },
    FlatList: ({ data, renderItem }: {
      data: unknown[]; renderItem: (row: { item: unknown; index: number }) => ReactNode;
    }) => <div>{data.map((item, index) => <div key={index}>{renderItem({ item, index })}</div>)}</div>,
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible && children,
    useWindowDimensions: () => screenSize,
    TextInput: ({ accessibilityLabel, value, onChangeText, secureTextEntry, placeholder, maxLength,
      onFocus, onBlur, onSubmitEditing }: {
      accessibilityLabel?: string; value: string; onChangeText: (value: string) => void; secureTextEntry?: boolean;
      placeholder?: string; maxLength?: number; onFocus?: () => void; onBlur?: () => void; onSubmitEditing?: () => void;
    }) => <input aria-label={accessibilityLabel} placeholder={placeholder} maxLength={maxLength}
      type={secureTextEntry ? "password" : "text"} value={value} onFocus={onFocus} onBlur={onBlur}
      onKeyDown={e => { if (e.key === "Enter") onSubmitEditing?.(); }}
      onInput={e => onChangeText(e.currentTarget.value)} />,
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState, disabled }: {
      children: ReactNode; onPress: () => void; accessibilityLabel?: string; disabled?: boolean;
      accessibilityState?: { selected?: boolean; expanded?: boolean };
    }) => (
      <button disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}
        aria-selected={accessibilityState?.selected} aria-expanded={accessibilityState?.expanded}>{children}</button>
    ),
  };
});
vi.mock("react-native-reanimated", async () => {
  const { View, FlatList, Text } = await import("react-native");
  const fade = { duration: () => fade, delay: () => fade, easing: () => undefined };
  return {
    default: { View, Text, FlatList },
    FadeIn: fade, FadeInDown: fade, Easing: { out: vi.fn() },
    useAnimatedRef: () => null, useAnimatedScrollHandler: () => undefined, useAnimatedStyle: () => ({}),
    withTiming: (value: number) => value,
    useSharedValue: (value: number) => ({ get: () => value, set: (next: number) => { value = next; } }),
  };
});
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}), useScheme: () => "light", themedStyles: () => () => ({}), withAlpha: () => "",
}));
vi.mock("@/ui/LiquidView", async () => {
  const { Pressable } = await import("react-native");
  return {
    LiquidView: (props: React.ComponentProps<typeof Pressable>) => props.onPress
      ? <Pressable {...props} /> : <div>{props.children as ReactNode}</div>,
  };
});
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: () => { throw new Error("Unexpected live session actions"); },
}));
vi.mock("react-native-keyboard-controller", () => ({ useReanimatedKeyboardAnimation: () => ({}) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: native.clipboard }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("@/ui/brand", () => ({ ANTE_MARK: 1 }));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/Collapsible", () => ({
  Collapsible: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
}));
vi.mock("@/ui/ScenePager", () => ({ useScenePager: (index: number) => ({ get: () => index }) }));
vi.mock("@/features/settings/toolCalls", () => ({
  useCollapsedToolCalls: (active = true) => {
    if (active) throw new Error("Unexpected live tool preference");
    return [true];
  },
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  useSessionLayout: () => ({ top: 0, bottom: 0, dockBottom: 0, keyboardOffset: 0, settled: true }),
  useKeyboardLift: () => ({}),
}));
vi.mock("@/features/sessions/drafts", () => ({ useHasKept: () => { throw new Error("Unexpected paired draft access"); } }));
vi.mock("@/features/workspace/WorkspaceProvider", () => { throw new Error("Unexpected connected workspace"); });
vi.mock("@/features/connection/useProjectGit", () => { throw new Error("Unexpected project controller"); });
vi.mock("@/features/sessions/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("@/features/sessions/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/features/sessions/LaunchedSessionCard", () => ({}));
vi.mock("@/features/sessions/AnteCards", () => ({}));
vi.mock("@/features/sessions/TurnMetricsSheet", () => ({}));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/features/background/FadingBackground", () => ({ FadingBackground: () => null }));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/ui/Shimmer", () => ({}));
vi.mock("@/features/mascots/AnteMascot", () => ({ AnteMascot: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/features/background/AsciiField", () => ({ AsciiField: () => null }));
vi.mock("@/features/mascots/MascotRain", () => ({ MascotRain: () => <i id="rain" /> }));
vi.mock("@/features/connection/MaterializeMark", () => ({ MaterializeMark: () => <i id="mark" /> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps the four live actions together and requires no camera access on launch", () => {
  const { container, close } = openScreen();
  try {
    expect(container.textContent).toContain("Connect to Ante");
    expect(container.textContent).toContain("Settings → Connections → Pair phone");
    expect(container.textContent).not.toMatch(/About Ante Mobile|Open-source licences|Explore sample workspace|Moonrise/);
    expect(Array.from(container.querySelectorAll("button"), button => button.textContent)).toEqual([
      "Back", "Paste Desktop invitation", "Scan Desktop QR", "Enter Box name and code", "Scan Box QR", "Look around first", "Privacy policy",
    ]);
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("takes a Desktop invitation to review only, and forgets dismissed input", () => {
  const { container, button, tap, input, type, close } = openScreen();
  try {
    tap("Paste Desktop invitation");
    expect(container.textContent).toContain("Copy pairing link");
    expect(container.textContent).toContain("leave the dialog open");
    expect(input("Desktop invitation").type).toBe("password");
    expect(button("Review").disabled).toBe(true);
    type("Desktop invitation", "unsubmitted text");
    tap("Dismiss sheet");
    tap("Paste Desktop invitation");
    expect(input("Desktop invitation").value).toBe("");
    type("Desktop invitation", "   ");
    expect(button("Review").disabled).toBe(true);
    type("Desktop invitation", "  test invitation  ");
    expect(button("Review").disabled).toBe(false);
    tap("Review");
    expect(button("Look around first").disabled).toBe(true);
    expect(button("Back to welcome").disabled).toBe(true);
    tap("Look around first");
    expect(container.textContent).not.toContain("Relay");
    expect(requestPairing).not.toHaveBeenCalled();
    act(() => { vi.runAllTimers(); });
    expect(requestPairing).toHaveBeenCalledExactlyOnceWith("test invitation", "pasted");
    expect(button("Look around first").disabled).toBe(false);
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("keeps the connection choices and both entry sheets clear of the side status area", () => {
  const { container, input, tap, close } = openScreen();
  try {
    expect(container.firstElementChild?.getAttribute("data-right")).toBe("70");
    for (const [action, label] of [
      ["Paste Desktop invitation", "Desktop invitation"],
      ["Enter Box name and code", "Box name or address"],
    ]) {
      tap(action);
      const sheet = input(label).parentElement!;
      expect(Number(sheet.dataset.right) - Number(sheet.dataset.left)).toBe(70);
      tap("Dismiss sheet");
    }
  } finally {
    close();
  }
});

it("disables all connection actions while a host connection is in progress", () => {
  connection.working = true;
  const { container, close } = openScreen();
  try {
    expect(container.querySelectorAll("button:disabled")).toHaveLength(7);
    expect(container.querySelectorAll("button:enabled")).toHaveLength(0);
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  connection.boxRetryHost = null;
  connection.working = false;
  native.os = "ios";
  native.back.clear();
  screenSize.width = 375;
  screenSize.height = 667;
  screenSize.fontScale = 1;
});

const testDiff = "test/comments.test.js, modified, added 26, removed 0";
const codeDiff = "src/comments.js, modified, added 2, removed 1";

function openScreen(connect = true) {
  vi.useFakeTimers();
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectScreen />));
  const buttons = (label: string) => Array.from(container.querySelectorAll("button"))
    .filter(b => !b.closest('[aria-hidden="true"], [data-importance="no-hide-descendants"]'))
    .filter(b => b.getAttribute("aria-label") === label || b.textContent === label);
  const button = (label: string) => buttons(label)[0];
  const swipe = (dx: number, dy: number) => act(() => {
    const page = container.querySelector('[data-testid="example-project"]');
    expect(page).not.toBeNull();
    page!.dispatchEvent(new MouseEvent("mouseup", { clientX: dx, clientY: dy, bubbles: true }));
  });
  const tap = (label: string) => act(() => button(label).click());
  const run = async (label: "Run original code" | "Run patched code") => {
    await act(async () => {
      button(label).click();
      await vi.runAllTimersAsync();
    });
  };
  const input = (label: string) => container.querySelector<HTMLInputElement>(
    label === "Search sessions" ? 'input[placeholder="Search sessions"]' : `input[aria-label="${label}"]`,
  )!;
  const type = (label: string, value: string) => act(() => {
    input(label).value = value;
    input(label).dispatchEvent(new Event("input", { bubbles: true }));
  });
  const redraw = () => act(() => root.render(<ConnectScreen />));
  if (connect && !connection.working && !connection.boxRetryHost) tap("Connect to Ante");
  return { container, button, buttons, tap, run, input, type, swipe, redraw, close: () => act(() => root.unmount()) };
}

it("checks words locally, reviews once, and never carries a submitted code into retry or Desktop paste", () => {
  const { container, button, tap, input, type, close } = openScreen();
  try {
    tap("Enter Box name and code");
    expect(container.textContent).toContain("Tailscale");
    const box = "ante-mobile://box?h=test-box&c=7-cobalt-fjord-ember";
    type("Box name or address", box);
    expect(container.textContent).toContain("not a link");
    expect(button("Review").disabled).toBe(true);
    type("Box name or address", "test-box");
    type("One-time code", "7 cobalt typo ember");
    expect(container.textContent).toContain("Check word 2");
    expect(button("Review").disabled).toBe(true);
    type("One-time code", "7 cobalt Fjord em");
    expect(container.textContent).toContain("Finish word 3");
    expect(button("Review").disabled).toBe(true);
    type("One-time code", "7 cobalt Fjord ember");
    tap("Review");
    act(() => { vi.runAllTimers(); });
    expect(requestPairing).toHaveBeenCalledExactlyOnceWith(box, "typed");
    connection.boxRetryHost = "test-box";
    tap("Enter Box name and code");
    expect(input("Box name or address").value).toBe("test-box");
    expect(input("One-time code").value).toBe("");
    expect(button("Review").disabled).toBe(true);
    type("One-time code", "8 apple");
    tap("Dismiss sheet");
    tap("Enter Box name and code");
    expect(input("One-time code").value).toBe("");
    tap("Dismiss sheet");
    tap("Paste Desktop invitation");
    expect(input("Desktop invitation").value).toBe("");
    expect(input("Desktop invitation").type).toBe("password");
    type("Desktop invitation", box);
    tap("Review");
    act(() => { vi.runAllTimers(); });
    expect(requestPairing).toHaveBeenLastCalledWith(box, "pasted");
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it.each(["Desktop", "Box"])("sends only the first %s QR to review, not enrollment", async target => {
  camera.mockResolvedValue({ granted: true });
  const { container, tap, close } = openScreen();
  try {
    tap(`Scan ${target} QR`);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(container.textContent).toContain(target === "Box" ? "trusted Box console" : "Settings → Connections");
    tap("Capture");
    expect(requestPairing).not.toHaveBeenCalled();
    act(() => { vi.runAllTimers(); });
    expect(requestPairing).toHaveBeenCalledExactlyOnceWith("first QR", "scanner");
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("starts with a single path to a live host and a quieter way to practice", () => {
  const { container, tap, close } = openScreen(false);
  try {
    expect(container.querySelector("#rain")?.parentElement?.querySelector("#mark")).not.toBeNull();
    expect(container.textContent).toContain("Ante Mobile");
    expect(Array.from(container.querySelectorAll("button"), el => el.textContent)).toEqual([
      "Connect to Ante", "Look around first", "Privacy policy",
    ]);
    tap("Connect to Ante");
    expect(container.textContent).toContain("Paste Desktop invitation");
    tap("Back");
    expect(container.textContent).toContain("Look around first");
    expect(camera).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("reproduces #418 inline, inspects both recorded turns and their diffs, and undoes a local fix", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { container, button, buttons, tap, run, input, type, close } = openScreen(false);
  try {
    tap("Look around first");
    expect(container.firstElementChild?.getAttribute("data-right")).toBe("70");
    expect(container.textContent).toContain("Relay");
    expect(container.textContent).toContain("Offline demo");
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    expect(button("New").getAttribute("aria-selected")).toBe("false");
    expect(button("Duplicate comments on retry").textContent).toContain("fix/comment-retry");
    expect(button("Share an inbox view").textContent).toContain("feat/share-view");
    expect(button("Review issue search").textContent).toContain("fix/stale-results");
    expect(input("Comment")).toBeNull();
    expect(button("Paste Desktop invitation")).toBeUndefined();
    tap("Duplicate comments on retry");
    expect(button("Try it")).toBeUndefined();
    expect(button("Session")).toBeUndefined();
    expect(input("Find an example")).toBeNull();
    expect(container.textContent).toContain("Relay · fix/comment-retry");
    expect(container.textContent).toContain("#418 · Scripted conversation");
    expect(container.textContent).toContain("We got two copies of a comment");
    expect(container.textContent).toContain("Retry sent a new request ID");
    expect(button("Show the work").textContent).toBe("Recorded · 2 passed · 2 failed");
    tap("Show the work");
    expect(button("Hide the work").getAttribute("aria-expanded")).toBe("true");
    expect(button("Recorded tests").getAttribute("aria-expanded")).toBe("false");
    tap("Recorded tests");
    expect(container.textContent).toContain("retry after a lost reply returns the comment already saved");
    tap("Hide the work");
    expect(container.textContent).not.toContain("Recorded tests");

    tap("Changes, 1 file");
    expect(container.textContent).toContain("fix/comment-retry");
    expect(button(testDiff).textContent).toContain("comments.test.js");
    expect(button(codeDiff)).toBeUndefined();
    tap(testDiff);
    expect(container.textContent).toContain("assert.equal(result.id, 1);");
    tap("Wrap lines");
    expect(button("Don't wrap lines").getAttribute("aria-selected")).toBe("true");
    tap("Close");
    expect(button(testDiff)).toBeDefined();
    expect(button("Don't wrap lines")).toBeUndefined();
    tap("Close");
    expect(button("Changes, 1 file")).toBeDefined();

    type("Comment", "Ready for QA");
    await run("Run original code");
    expect(container.textContent).toContain("Retry posted a duplicate");
    expect(container.textContent).toContain("#418 · “Ready for QA”");
    expect(container.textContent).toContain("R2 · Saved comment 2");
    expect(container.textContent).toContain("Returned comment 2 · 2 saved");
    tap("Fix the retry");
    expect(input("Comment").value).toBe("Ready for QA");
    expect(container.textContent).not.toContain("Retry posted a duplicate");
    expect(container.textContent).not.toContain("One comment after retry");
    await run("Run patched code");
    expect(container.textContent).toContain("One comment after retry");
    expect(container.textContent).toContain("R1 · Reused comment 1");
    expect(container.textContent).toContain("Returned comment 1 · 1 saved");
    tap("Post twice");
    expect(container.textContent).not.toContain("R1 · Reused comment 1");
    await run("Run patched code");
    expect(container.textContent).toContain("Two posts, two comments");
    expect(buttons("Show the work").map(row => row.textContent)).toEqual([
      "Recorded · 2 passed · 2 failed", "Recorded · 4 passed",
    ]);
    act(() => buttons("Show the work")[1].click());
    tap("Recorded tests");
    expect(container.textContent).toContain("retry after a lost reply returns the comment already saved");
    expect(container.textContent).toContain("Retry now returns the original comment.");

    tap("Changes, 2 files");
    expect(button(codeDiff).textContent).toContain("comments.js");
    expect(button(testDiff)).toBeDefined();
    expect(container.querySelector('[aria-label^="Stage "], [aria-label^="Commit"]')).toBeNull();
    tap(codeDiff);
    tap("Wrap lines");
    expect(container.textContent).toContain("−        clientRequestId: nextRequestId(),");
    expect(container.textContent).toContain("+        clientRequestId: item.clientRequestId,");
    tap("Don't wrap lines");
    expect(button("Wrap lines").getAttribute("aria-selected")).toBe("false");
    tap("Close");
    tap(testDiff);
    expect(container.textContent).toContain("assert.equal(result.id, 1);");
    tap("Close");
    tap("Close");
    tap("Undo patch");
    expect(buttons("Show the work")).toHaveLength(1);
    expect(container.textContent).not.toContain("Recorded · 4 passed");
    tap("Changes, 1 file");
    expect(button(codeDiff)).toBeUndefined();
    expect(button(testDiff)).toBeDefined();
    tap("Close");
    expect(button("Post twice").getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).not.toContain("Two posts, two comments");
    tap("Lost reply");
    await run("Run original code");
    expect(container.textContent).toContain("Retry posted a duplicate");
    expect(fetch).not.toHaveBeenCalled();
    expect(native.clipboard).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("filters the real session list, handles horizontal page gestures and keeps unsupported requests private", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { container, button, tap, input, type, swipe, close } = openScreen(false);
  const guidance = "Choose one of the three examples or use #418, #427 or #431.";
  const hiddenPage = '[aria-hidden="true"][data-importance="no-hide-descendants"]';
  try {
    tap("Look around first");
    expect(input("Find an example").closest(hiddenPage)).not.toBeNull();
    expect(input("Search sessions").closest(hiddenPage)).toBeNull();
    expect(button("Find example")).toBeUndefined();
    type("Search sessions", "INBOX");
    expect(button("Share an inbox view")).toBeDefined();
    expect(button("Review issue search")).toBeUndefined();
    expect(button("Duplicate comments on retry")).toBeUndefined();
    type("Search sessions", "unknown example");
    expect(container.textContent).toContain("No matching sessions.");
    type("Search sessions", "  #431 ");
    expect(button("Review issue search")).toBeDefined();
    expect(button("Share an inbox view")).toBeUndefined();
    tap("Clear search");
    expect(input("Search sessions").value).toBe("");
    expect(button("Duplicate comments on retry")).toBeDefined();
    swipe(12, 136);
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    swipe(32, 0);
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    swipe(160, 3);
    expect(button("New").getAttribute("aria-selected")).toBe("true");
    expect(input("Find an example").closest(hiddenPage)).toBeNull();
    expect(input("Search sessions").closest(hiddenPage)).not.toBeNull();
    expect(button("Duplicate comments on retry")).toBeUndefined();
    expect(container.textContent).toContain("What should we work on?");
    expect(input("Find an example").maxLength).toBe(300);
    expect(button("Find example").disabled).toBe(true);
    type("Find an example", "Open my private project");
    expect(container.textContent).not.toContain("What should we work on?");
    tap("Find example");
    expect(container.textContent).toContain(guidance);
    expect(input("Find an example").value).toBe("Open my private project");
    expect(input("Comment")).toBeNull();
    swipe(-160, 3);
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    tap("New");
    expect(input("Find an example").value).toBe("Open my private project");
    tap("Connect to a workspace");
    expect(button("Discard and connect")).toBeDefined();
    tap("Keep exploring");
    expect(input("Find an example").value).toBe("Open my private project");
    tap("Exit practice");
    tap("Discard and exit");
    tap("Look around first");
    tap("New");
    expect(input("Find an example").value).toBe("");
    expect(container.textContent).not.toContain(guidance);
    expect(fetch).not.toHaveBeenCalled();
    expect(native.clipboard).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(camera).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally { close(); }
});

it.each([
  ["Reproduce duplicate comments after retry", "Comment", "Fix the retry"],
  ["Check ticket 427", "Search terms", "Undo patch"],
  ["Can you review PR #431?", "Search query", "Try a local fix"],
])("routes %s to the corresponding existing session without replaying it as a message", (request, field, action) => {
  const { container, button, tap, input, type, close } = openScreen(false);
  try {
    tap("Look around first");
    tap("New");
    type("Find an example", request);
    tap("Find example");
    expect(input(field).value).toBe("");
    expect(button(action)).toBeDefined();
    expect(input("Find an example")).toBeNull();
    expect(container.textContent).not.toContain(request);
    tap("All sessions");
    tap("New");
    expect(input("Find an example").value).toBe("");
    expect(command).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally { close(); }
});

it("keeps a draft across a fold, runs keyboard search in a short window and restores the quick links", () => {
  const { container, button, tap, type, input, redraw, close } = openScreen(false);
  try {
    tap("Look around first");
    tap("New");
    type("Find an example", "Review #418");
    screenSize.width = 950;
    screenSize.height = 250;
    screenSize.fontScale = 1.7;
    redraw();
    expect(button("Open #418")).toBeUndefined();
    expect(container.textContent).not.toContain("What should we work on?");
    expect(input("Find an example").value).toBe("Review #418");
    act(() => {
      input("Find an example").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(input("Comment").value).toBe("");
    expect(button("Find example")).toBeUndefined();
    expect(button("Share an inbox view")).toBeUndefined();
    tap("All sessions");
    tap("New");
    screenSize.width = 390;
    screenSize.height = 844;
    screenSize.fontScale = 1;
    redraw();
    expect(input("Find an example").value).toBe("");
    type("Find an example", "Not yet submitted");
    for (const [link, field] of [
      ["Open #418", "Comment"], ["Open #427", "Search terms"], ["Open PR #431", "Search query"],
    ]) {
      tap(link);
      expect(input(field).value).toBe("");
      expect(container.textContent).not.toContain("Not yet submitted");
      tap("All sessions");
      tap("New");
      expect(input("Find an example").value).toBe("Not yet submitted");
    }
    expect(command).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally { close(); }
});

it("opens a tablet on the index and keeps real cards beside a chosen thread", () => {
  screenSize.width = 1100;
  screenSize.height = 810;
  const { button, tap, input, close } = openScreen(false);
  try {
    tap("Look around first");
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    expect(button("Duplicate comments on retry").getAttribute("aria-selected")).toBe("false");
    expect(input("Comment")).toBeNull();
    expect(button("Show the work")).toBeUndefined();
    tap("Duplicate comments on retry");
    expect(input("Comment")).not.toBeNull();
    expect(button("Duplicate comments on retry").getAttribute("aria-selected")).toBe("true");
    tap("Share an inbox view");
    expect(input("Comment")).toBeNull();
    expect(input("Search terms")).not.toBeNull();
    expect(button("Share an inbox view").getAttribute("aria-selected")).toBe("true");
    expect(command).not.toHaveBeenCalled();
  } finally { close(); }
});

it("unwinds Android Back one level at a time, cancels discard and removes its handler on exit", () => {
  native.os = "android";
  const { button, tap, type, input, close } = openScreen(false);
  const back = () => act(() => {
    expect(native.back.size).toBe(1);
    expect([...native.back][0]()).toBe(true);
  });
  try {
    tap("Look around first");
    tap("Duplicate comments on retry");
    type("Comment", "Keep this local");
    tap("Changes, 1 file");
    tap(testDiff);
    expect(button("Wrap lines")).toBeDefined();
    back();
    expect(button(testDiff)).toBeDefined();
    back();
    expect(input("Comment").value).toBe("Keep this local");
    back();
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    tap("New");
    back();
    expect(button("Sessions").getAttribute("aria-selected")).toBe("true");
    back();
    expect(button("Discard and exit")).toBeDefined();
    back();
    tap("Duplicate comments on retry");
    expect(input("Comment").value).toBe("Keep this local");
    back();
    back();
    tap("Discard and exit");
    expect(native.back.size).toBe(0);
    tap("Look around first");
    back();
    expect(button("Connect to Ante")).toBeDefined();
    expect(native.back.size).toBe(0);
    tap("Connect to Ante");
    back();
    expect(button("Connect to Ante")).toBeDefined();
    expect(native.back.size).toBe(0);
    expect(command).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally { close(); }
});

it("keeps independent inputs, patches and results across sessions and a Duo fold", async () => {
  const { container, button, tap, run, type, input, redraw, close } = openScreen(false);
  try {
    tap("Look around first");
    tap("Share an inbox view");
    type("Search terms", "mobile & UI");
    await run("Run patched code");
    expect(container.textContent).toContain("Both labels restored");
    expect(container.textContent).toContain("Search “mobile & UI”");
    tap("Undo patch");
    await run("Run original code");
    expect(container.textContent).toContain("Shared filters were lost");
    tap("Clear filters");
    expect(input("Search terms").value).toBe("mobile & UI");
    await run("Run original code");
    expect(container.textContent).toContain("Old filters came back");
    tap("Build the link");
    await run("Run patched code");
    expect(container.textContent).toContain("Clean inbox link");
    tap("Shared filters");
    expect(input("Search terms").value).toBe("mobile & UI");
    tap("All sessions");
    tap("Review issue search");
    expect(input("Search query").value).toBe("");
    type("Search query", "release");
    await run("Run original code");
    expect(container.textContent).toContain("R2 · “release”");
    expect(container.textContent).toContain("Showing #431 for “re”");
    expect(container.textContent).not.toContain("Showing #427 for “release”");
    tap("Try a local fix");
    await run("Run patched code");
    expect(container.textContent).toContain("Showing #427 for “release”");
    screenSize.width = 950;
    redraw();
    expect(button("Review issue search").getAttribute("aria-selected")).toBe("true");
    expect(button("Undo patch")).toBeDefined();
    expect(input("Search query").value).toBe("release");
    tap("Share an inbox view");
    expect(input("Search terms").value).toBe("mobile & UI");
    screenSize.width = 390;
    redraw();
    expect(container.textContent).not.toContain("Review issue search");
    expect(input("Search terms").value).toBe("mobile & UI");
    tap("All sessions");
    tap("Review issue search");
    expect(input("Search query").value).toBe("release");
    expect(container.textContent).toContain("Showing #427 for “release”");
    type("Search query", "new query");
    expect(container.textContent).not.toContain("Showing #427");
    tap("Old error");
    await run("Run patched code");
    expect(container.textContent).toContain("Old error ignored");
    expect(container.textContent).toContain("R2 still loading");
    tap("Exit practice");
    expect(container.textContent).toContain("Clear your example inputs?");
    tap("Keep exploring");
    expect(input("Search query").value).toBe("new query");
    tap("Exit practice");
    tap("Discard and exit");
    tap("Look around first");
    expect(button("Review issue search").getAttribute("aria-selected")).toBe("false");
    tap("Review issue search");
    expect(input("Search query").value).toBe("");
    expect(button("Try a local fix")).toBeDefined();
    expect(container.textContent).not.toContain("R2 still loading");
    expect(command).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("keeps the session paths usable at short height and discards inputs only when confirmed", async () => {
  screenSize.height = 250;
  const { container, tap, type, input, run, close } = openScreen(false);
  try {
    tap("Look around first");
    tap("Duplicate comments on retry");
    type("Comment", "Compact draft");
    tap("Offline");
    await run("Run original code");
    expect(container.textContent).toContain("The request ID changed");
    tap("Fix the retry");
    await run("Run patched code");
    expect(container.textContent).toContain("One ID across three attempts");
    tap("Changes, 2 files");
    expect(container.querySelector('[aria-label^="src/comments.js, modified"]')).not.toBeNull();
    tap("Close");
    tap("All sessions");
    tap("Share an inbox view");
    tap("Connect to a workspace");
    expect(container.textContent).toContain("Clear your example inputs?");
    tap("Keep exploring");
    tap("All sessions");
    tap("Duplicate comments on retry");
    expect(input("Comment").value).toBe("Compact draft");
    expect(container.textContent).toContain("One ID across three attempts");
    tap("Connect to a workspace");
    tap("Discard and connect");
    expect(container.textContent).toContain("Scan Desktop QR");
    tap("Paste Desktop invitation");
    expect(input("Desktop invitation").value).toBe("");
    tap("Dismiss sheet");
    tap("Look around first");
    tap("Duplicate comments on retry");
    expect(input("Comment").value).toBe("");
    expect(container.textContent).not.toContain("One ID across three attempts");
    expect(container.textContent).toContain("Run original code");
    expect(command).not.toHaveBeenCalled();
    expect(camera).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("discards a practice session before real pairing and leaves an existing Box retry available", () => {
  const { container, tap, type, input, button, redraw, close } = openScreen(false);
  try {
    tap("Look around first");
    tap("Duplicate comments on retry");
    type("Comment", "Practice only");
    connection.working = true;
    redraw();
    expect(container.textContent).not.toContain("Offline demo");
    expect(button("Exit practice")).toBeUndefined();
    expect(input("Comment")).toBeNull();
    expect(button("Look around first").disabled).toBe(true);
    connection.working = false;
    connection.boxRetryHost = "example";
    redraw();
    tap("Enter Box name and code");
    expect(input("Box name or address").value).toBe("example");
    expect(input("One-time code").value).toBe("");
    tap("Dismiss sheet");
    tap("Look around first");
    tap("Duplicate comments on retry");
    expect(input("Comment").value).toBe("");
    expect(command).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("keeps practice available after a failed camera request", async () => {
  camera.mockRejectedValueOnce(new Error("No camera"));
  const { container, button, tap, close } = openScreen();
  try {
    tap("Scan Box QR");
    expect(button("Look around first").disabled).toBe(true);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(container.textContent).toContain("Camera unavailable");
    expect(button("Look around first").disabled).toBe(false);
    tap("Look around first");
    expect(container.textContent).toContain("Relay");
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("keeps a practice draft when the Box retry hint expires without a live connection", () => {
  connection.boxRetryHost = "example";
  const { tap, type, input, redraw, close } = openScreen();
  try {
    tap("Look around first");
    tap("Duplicate comments on retry");
    type("Comment", "Keep this input");
    connection.boxRetryHost = null;
    redraw();
    expect(input("Comment").value).toBe("Keep this input");
    expect(command).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("opens privacy on either screen without agreeing, leaving the page or requesting an invitation", () => {
  const { container, tap, close } = openScreen(false);
  try {
    for (const title of ["Pick up work from your Mac or Box.", "Scan Box QR"]) {
      expect(container.textContent).toContain(title);
      tap("Privacy policy");
      expect(container.textContent).toContain("Practice on this device");
      expect(container.textContent).toContain("Sharing with AI providers");
      expect(container.textContent).toContain("Storage and removal");
      tap("Done");
      expect(container.textContent).not.toContain("Storage and removal");
      expect(container.textContent).toContain(title);
      if (title !== "Scan Box QR") tap("Connect to Ante");
    }
    tap("Look around first");
    expect(container.textContent).toContain("Relay");
    expect(container.textContent).not.toContain("Sharing with AI providers");
    expect(camera).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it.each(["Desktop", "Box"])("returns from the %s scanner without starting a review", async target => {
  camera.mockResolvedValue({ granted: true });
  const { container, tap, close } = openScreen();
  try {
    tap(`Scan ${target} QR`);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(container.textContent).toContain("Capture");
    tap("Cancel");
    act(() => { vi.runAllTimers(); });
    expect(container.textContent).not.toContain("Capture");
    expect(container.textContent).toContain("Look around first");
    expect(pair).not.toHaveBeenCalled();
    expect(requestPairing).not.toHaveBeenCalled();
  } finally {
    close();
  }
});
