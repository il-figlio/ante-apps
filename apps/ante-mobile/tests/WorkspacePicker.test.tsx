import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspacePicker } from "@/features/connection/WorkspacePicker";

const app = vi.hoisted(() => ({
  os: "ios", connected: true, error: null as string | null,
  projects: [] as { id: string; name: string; path: string }[], select: vi.fn(),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Platform: { get OS() { return app.os; } },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children, style }: { children: ReactNode; style?: object }) => <div data-view style={style}>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  ScrollView: ({ children, contentContainerStyle, contentInsetAdjustmentBehavior }: {
    children: ReactNode; contentContainerStyle: object; contentInsetAdjustmentBehavior: string;
  }) => <main style={contentContainerStyle} data-insets={contentInsetAdjustmentBehavior}>{children}</main>,
  Pressable: ({ children, onPress, disabled }: { children: ReactNode; onPress: () => void; disabled?: boolean }) =>
    <button disabled={disabled} onClick={onPress}>{children}</button>,
  ActivityIndicator: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 16 }) }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ connected: app.connected, error: app.error, selection: { projectIds: [], anteIds: [] },
    catalog: { projects: app.projects, antes: [] }, select: app.select, refresh: vi.fn() }),
}));
vi.mock("@/features/connection/ConnectScreen", () => ({ connectionStyleSheet: () => ({}) }));
vi.mock("@/features/mascots/PixelMascot", () => ({ AnteAgentMascot: () => null }));
vi.mock("@/features/mascots/ProjectMascot", () => ({ ProjectMascot: () => null }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsRow: () => null }));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children, onPress, accessibilityLabel }: { children: ReactNode; onPress?: () => void; accessibilityLabel?: string }) =>
    <div aria-label={accessibilityLabel} onClick={onPress}>{children}</div>,
}));
vi.mock("@/ui/theme", () => ({
  themedStyles: (create: (colors: object) => object) => () => create({}),
  useColors: () => ({ sheet: "black" }), withAlpha: () => "black", radii: { card: 20 },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); Object.assign(app, { os: "ios", connected: true, error: null, projects: [] }); });
function render(editing: boolean) {
  const container = document.createElement("div");
  root = createRoot(container);
  act(() => root.render(<WorkspacePicker editing={editing} headerHeight={80} />));
  return container;
}
it("puts the iOS editing scroll view at the screen root, like Settings", () => {
  const container = render(true);
  expect(container.firstElementChild?.tagName).toBe("MAIN");
  expect(container.querySelector("main")?.dataset.insets).toBe("automatic");
  expect(container.querySelector("main")?.style.paddingTop).toBe("4px");
});
it("reserves Android's transparent header height before project rows", () => {
  app.os = "android";
  const container = render(true);
  expect(container.querySelector("main")?.dataset.insets).toBe("never");
  expect(container.querySelector("main")?.style.paddingTop).toBe("92px");
});
it("retains the standalone workspace screen wrapper and safe-area spacing", () => {
  const container = render(false);
  expect(container.firstElementChild?.tagName).toBe("DIV");
  expect(container.querySelector("main")?.style.paddingTop).toBe("72px");
});
it("on a first run it can't reach, explains instead of spinning, without the raw error", () => {
  Object.assign(app, { connected: false, error: "Desktop connection failed" });
  const text = render(false).textContent ?? "";
  expect(text).toContain("Check your connection.");
  expect(text).not.toContain("Desktop connection failed");
  expect(text).toContain("Refresh workspace");
});
it("while connected, shows a notice as written instead of connection help", () => {
  Object.assign(app, { connected: true, error: "Reopen Ante Mobile to finish removing the previous phone key." });
  const text = render(false).textContent ?? "";
  expect(text).toContain("Reopen Ante Mobile to finish removing the previous phone key.");
  expect(text).not.toContain("Check your connection.");
});
it("takes no new picks while Save is saving, so what was shown is what is saved", async () => {
  app.projects = [{ id: "a", name: "Alpha", path: "/a" }, { id: "b", name: "Beta", path: "/b" }];
  let saved!: () => void;
  app.select.mockReturnValueOnce(new Promise<void>((resolve) => (saved = resolve)));
  const container = render(false);
  const card = (name: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === name)!;
  act(() => card("Alpha").click());
  act(() => container.querySelector<HTMLElement>('[aria-label="Save"]')!.click());
  expect(card("Beta").disabled).toBe(true);
  act(() => card("Beta").click());
  await act(async () => saved());
  expect(app.select).toHaveBeenCalledWith({ projectIds: ["a"], anteIds: [] });
  expect(container.textContent).toContain("Continue with 1 item");
});
