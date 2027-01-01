import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (o: { ios?: string; default?: string }) => o.ios ?? o.default },
  StyleSheet: { create: (s: object) => s, hairlineWidth: 1 },
  View: ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} data-role={accessibilityRole}>{children}</div>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress, accessibilityRole, accessibilityState, accessibilityLabel }: {
    children?: ReactNode; onPress?: () => void; accessibilityRole?: string;
    accessibilityState?: { selected?: boolean }; accessibilityLabel?: string;
  }) => (
    <button onClick={onPress} data-role={accessibilityRole} aria-selected={accessibilityState?.selected} aria-label={accessibilityLabel}>
      {typeof children === "function" ? null : children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  RefreshControl: () => null,
}));
vi.mock("@/ui/theme", () => ({
  themedStyles: (create: (colors: object) => object) => () => create({}),
  useColors: () => ({ muted: "gray", faint: "gray", content: "white", accent: "blue", sheet: "black" }),
  radii: { card: 20, row: 12 },
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/features/sessions/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <i>{text}</i> }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));
vi.mock("expo-sqlite/kv-store", () => ({ default: { getItemSync: () => null, setItem: async () => {} } }));

import { PixelNewBadge } from "@/features/whatsNew/PixelNewBadge";
import { WhatsNewView } from "@/features/whatsNew/WhatsNewView";
import { SettingsRow } from "@/features/settings/SettingsUI";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const release = (version: string, date: string | null, items: string[], extra = {}) => ({
  version, date, unreleased: date === null, upstream: false, intro: "",
  sections: [{ title: "Added", items }], ...extra,
});
const phone = { releases: [release("0.2.0", "2026-12-01", ["Brand **new** thing"]), release("0.1.0", "2026-11-13", ["First build"], { intro: "The first release." })] };
const desktop = { releases: [release("0.17.0", null, ["Desktop alpha"]), release("0.16.0", "2026-10-19", ["Old desktop"])] };

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
function render(node: ReactNode) {
  container = document.createElement("div");
  root = createRoot(container);
  act(() => root.render(node));
  return container;
}
afterEach(() => act(() => root.unmount()));

const view = (over: Partial<Parameters<typeof WhatsNewView>[0]> = {}) => (
  <WhatsNewView running="0.2.0" phone={phone} desktop={desktop} desktopVersion="0.17.0" {...over} />
);
const tabs = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('[data-role="tab"]')];

it("opens on the phone's changelog with the running version highlighted", () => {
  const c = render(view());
  expect(tabs(c).map((t) => t.textContent)).toEqual(["Ante", "Your desktop"]);
  expect(tabs(c)[0].getAttribute("aria-selected")).toBe("true");
  expect(c.textContent).toContain("You are running Ante 0.2.0.");
  const running = c.querySelector('[aria-label="Version 0.2.0"]');
  expect(running?.textContent).toContain("RUNNING");
  expect(running?.textContent).toContain("1 Dec 2026");
  expect(c.querySelector('[aria-label="Version 0.1.0"]')?.textContent).not.toContain("RUNNING");
  expect(c.textContent).toContain("Brand **new** thing");
  expect(c.textContent).toContain("The first release.");
});

it("records the version as seen when the page shows, once", () => {
  const onViewed = vi.fn();
  render(view({ onViewed }));
  expect(onViewed).toHaveBeenCalledTimes(1);
});

it("the desktop tab shows the version the catalog reported and that release's notes", () => {
  const c = render(view());
  act(() => tabs(c)[1].click());
  expect(c.textContent).toContain("Your desktop runs Ante Desktop 0.17.0.");
  expect(c.querySelector('[aria-label="Version 0.17.0"]')?.textContent).toContain("Desktop alpha");
  expect(c.textContent).not.toContain("Old desktop");
});

it("the desktop tab says so when this app has no notes for that version", () => {
  const c = render(view({ desktopVersion: "0.99.0" }));
  act(() => tabs(c)[1].click());
  expect(c.textContent).toContain("Your desktop runs Ante Desktop 0.99.0.");
  expect(c.textContent).toContain("does not include release notes for Ante Desktop 0.99.0");
});

it("the desktop tab says the desktop has not shared its version when the catalog has none", () => {
  const c = render(view({ desktopVersion: null }));
  act(() => tabs(c)[1].click());
  expect(c.textContent).toContain("has not shared its version");
  expect(c.querySelector('[aria-label="Version 0.17.0"]')).toBeNull();
});

it("says so when the build has no changelog", () => {
  const c = render(view({ phone: { releases: [] } }));
  expect(c.textContent).toContain("This build has no changelog.");
});

it("the pixel badge says NEW", () => {
  const c = render(<PixelNewBadge />);
  expect(c.querySelector('[aria-label="New"]')?.textContent).toBe("NEW");
});

it("a Settings row wears the badge before its value, and none without one", () => {
  const withBadge = render(<SettingsRow label="What's new" value="0.2.0" badge={<PixelNewBadge />} />);
  expect(withBadge.querySelector('[aria-label="New"]')).not.toBeNull();
  const text = withBadge.textContent ?? "";
  expect(text.indexOf("NEW")).toBeLessThan(text.indexOf("0.2.0"));
  act(() => root.unmount());
  const without = render(<SettingsRow label="What's new" value="0.2.0" />);
  expect(without.querySelector('[aria-label="New"]')).toBeNull();
});
