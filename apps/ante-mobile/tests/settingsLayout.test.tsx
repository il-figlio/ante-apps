import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The Settings screen with synthetic storage, navigation and connection; the layout setting itself is real.
const mocks = vi.hoisted(() => ({
  store: new Map<string, string>(),
  failWrites: false,
  back: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => mocks.store.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      if (mocks.failWrites) throw new Error("synthetic: storage full");
      mocks.store.set(key, value);
    },
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, bottom: 0, right: 0 }) }));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Image: () => null,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { hairlineWidth: 1 },
  Switch: ({ accessibilityLabel, value, onValueChange }: {
    accessibilityLabel?: string; value: boolean; onValueChange?: (on: boolean) => void;
  }) => (
    <input type="checkbox" aria-label={accessibilityLabel} checked={value} onChange={() => onValueChange?.(!value)} />
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-router", () => ({
  router: { back: mocks.back, push: vi.fn(), replace: vi.fn() },
  useLocalSearchParams: () => ({}),
  useNavigationContainerRef: () => ({ reset: mocks.reset }),
}));
vi.mock("@/features/settings/SettingsUI", () => ({
  SettingsPage: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SettingsRow: ({ label, accessory }: { label: string; accessory?: ReactNode }) => (
    <div data-row={label}>{accessory}</div>
  ),
}));
vi.mock("@/features/operator/OperatorProvider", () => ({ useOperator: () => ({ availability: { approvals: false } }) }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    connected: false,
    error: null,
    pairing: { desktop: { name: "Synthetic Mac", fingerprint: "a".repeat(64) } },
    catalog: { projects: [], antes: [], sessions: [] },
    selection: null,
  }),
}));
vi.mock("@/features/notifications/SessionNotifications", () => ({ useNotificationsBlocked: () => false }));
vi.mock("@/features/settings/appearance", () => ({ useAppearancePreference: () => ["system"] }));
vi.mock("@/features/models/access", () => ({ accessMode: () => ({ label: "Ask" }) }));
vi.mock("@/features/settings/defaultModel", () => ({ useDefaultModel: () => null, useDefaultRuntimeMode: () => null }));
vi.mock("@/features/settings/notifications", () => ({
  NOTIFICATION_CATEGORIES: [],
  useNotificationPreferences: () => ({ enabled: () => true, setEnabled: vi.fn() }),
}));
vi.mock("@/features/settings/newSessions", () => ({ useOpenSessionAfterStarting: () => [true, vi.fn()] }));
vi.mock("@/features/whatsNew/PixelNewBadge", () => ({ PixelNewBadge: () => null }));
vi.mock("@/features/whatsNew/whatsNew", () => ({ useWhatsNewBadge: () => ({ running: null, show: false }) }));
vi.mock("@/features/settings/SecuritySettings", () => ({ SecuritySettings: () => null }));
vi.mock("@/features/workspace/capabilities", () => ({ hasCapability: () => false }));
vi.mock("@/features/workspace/routing", () => ({ projectForRoute: () => undefined }));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({ useWorkspace: () => ({ projects: [] }) }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({
  radii: { card: 12 },
  THEMES: new Proxy({}, { get: () => ({ label: "Ante" }) }),
  useColors: () => ({}),
  useTheme: () => "ante",
  themedStyles: () => () => new Proxy({}, { get: () => ({}) }),
}));

import SettingsScreen from "@/app/settings/index";
import { useAnteOnlyLayout, useLayoutChanging } from "@/features/settings/anteOnly";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The app around Settings: its cover and its layout. */
let covered: boolean;
let layout: boolean;
function App() {
  covered = useLayoutChanging();
  [layout] = useAnteOnlyLayout();
  return <SettingsScreen />;
}
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const toggle = () => host.querySelector<HTMLInputElement>('input[aria-label="Antes only"]')!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.store.clear();
  host = document.createElement("div");
  root = createRoot(host);
  act(() => root.render(<App />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  mocks.failWrites = false;
});

// In order: the layout setting is kept in memory once read, as in the app.
it("Antes only: a failed save leaves the switch, Settings and the app as they were, and says so", () => {
  mocks.failWrites = true;
  act(() => toggle().click());
  act(() => vi.advanceTimersByTime(2000));
  expect(toggle().checked).toBe(false);
  expect(mocks.back).not.toHaveBeenCalled();
  expect(covered).toBe(false);
  expect(mocks.reset).not.toHaveBeenCalled();
  expect(layout).toBe(false);
  expect(mocks.store.has("layout.anteOnly")).toBe(false);
  expect(Alert.alert).toHaveBeenCalledWith(
    "Setting not saved",
    "Ante couldn’t save the change on this phone, so nothing changed. Try again.",
  );
});

it("Antes only: once saved, the switch moves, Settings closes, and the app starts over in the new layout under the cover", () => {
  act(() => toggle().click());
  expect(mocks.store.get("layout.anteOnly")).toBe("true");
  expect(toggle().checked).toBe(true);
  expect(mocks.back).toHaveBeenCalledTimes(1);
  expect(covered).toBe(true);
  // The old layout stays until the sheet has gone.
  expect(layout).toBe(false);
  expect(mocks.reset).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  expect(mocks.reset).toHaveBeenCalledWith({ index: 0, routes: [{ name: "index" }] });
  expect(layout).toBe(true);
  expect(covered).toBe(true);
  act(() => vi.advanceTimersByTime(400));
  expect(covered).toBe(false);
  expect(Alert.alert).not.toHaveBeenCalled();
});
