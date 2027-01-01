import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  level: vi.fn(),
  ask: vi.fn(),
  alert: vi.fn(),
  failWrites: false,
  store: new Map([["appLock.enabled", "true"]]),
  connection: {} as object,
}));
vi.mock("react-native", () => ({
  Alert: { alert: auth.alert },
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Switch: ({ value, onValueChange }: { value: boolean; onValueChange: (on: boolean) => void }) => (
    <button data-on={value} onClick={() => onValueChange(!value)} />
  ),
}));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0, SECRET: 1 },
  AuthenticationType: { FINGERPRINT: 1, FACIAL_RECOGNITION: 2 },
  supportedAuthenticationTypesAsync: async () => [2],
  getEnrolledLevelAsync: auth.level,
  authenticateAsync: auth.ask,
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => auth.store.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      if (auth.failWrites) throw new Error("synthetic: storage full");
      auth.store.set(key, value);
    },
    setItemSync: (key: string, value: string) => {
      if (auth.failWrites) throw new Error("synthetic: storage full");
      auth.store.set(key, value);
    },
  },
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => auth.connection }));
vi.mock("@/features/connection/forgetDesktop", () => ({ forgetOutcomeMessage: () => null }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsRow: ({ label, onPress, accessory }: { label: string; onPress?: () => void; accessory?: ReactNode }) => <div data-row={label} onClick={accessory ? undefined : onPress}>{accessory}</div> }));
vi.mock("@/ui/theme", () => ({ radii: {}, themedStyles: () => () => ({}), useColors: () => ({}) }));

import { SecuritySettings } from "@/features/settings/SecuritySettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("turning the app lock off always asks, even when the phone can't say what is enrolled", async () => {
  auth.level.mockRejectedValue(new Error("synthetic: enrollment unavailable"));
  auth.ask.mockResolvedValue({ success: false, error: "user_cancel" });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<SecuritySettings />));
  const tap = () => act(async () => container.querySelector("button")!.click());
  await tap();
  expect(auth.ask).toHaveBeenCalledTimes(1);
  expect(container.querySelector("button")!.dataset.on).toBe("true");
  expect(auth.store.get("appLock.enabled")).toBe("true");
  auth.ask.mockResolvedValue({ success: true });
  await tap();
  expect(auth.store.get("appLock.enabled")).toBe("false");
  act(() => root.unmount());
});

it("a change that could not be saved leaves the switch as it was and says so, in both directions", async () => {
  auth.level.mockResolvedValue(2);
  auth.ask.mockResolvedValue({ success: true });
  auth.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<SecuritySettings />));
  const on = () => container.querySelector("button")!.dataset.on;
  const tap = () => act(async () => container.querySelector("button")!.click());
  if (on() === "false") await tap();
  expect(on()).toBe("true");
  expect(auth.store.get("appLock.enabled")).toBe("true");

  auth.failWrites = true;
  await tap();
  expect(on()).toBe("true");
  expect(auth.store.get("appLock.enabled")).toBe("true");
  expect(auth.alert).toHaveBeenCalledTimes(1);
  expect(auth.alert.mock.calls[0][0]).toMatch(/app lock/i);
  expect(auth.alert.mock.calls[0][1]).toMatch(/still on/);
  expect(auth.alert.mock.calls[0][1]).toMatch(/try again/i);

  auth.failWrites = false;
  await tap();
  expect(on()).toBe("false");
  expect(auth.store.get("appLock.enabled")).toBe("false");

  auth.failWrites = true;
  await tap();
  expect(on()).toBe("false");
  expect(auth.store.get("appLock.enabled")).toBe("false");
  expect(auth.alert).toHaveBeenCalledTimes(2);
  expect(auth.alert.mock.calls[1][1]).toMatch(/still off/);
  auth.failWrites = false;
  act(() => root.unmount());
});

it("calls what it forgets a Box or a desktop, as it is", async () => {
  for (const [connection, name] of [[{ catalog: { host: { name: "Ante Box" } } }, "Box"], [{ catalog: {} }, "desktop"]] as const) {
    auth.connection = connection;
    auth.alert.mockClear();
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<SecuritySettings />));
    act(() => container.querySelector<HTMLElement>(`[data-row="Forget this ${name}"]`)!.click());
    expect(auth.alert).toHaveBeenCalledWith(`Forget this ${name}?`, expect.stringContaining(`leaves the ${name},`), expect.anything());
    act(() => root.unmount());
  }
});
