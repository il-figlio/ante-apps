import { act } from "react";
import { createRoot } from "react-dom/client";
import { Alert, Appearance } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ store: new Map<string, string>(), failWrites: false }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => mocks.store.get(key) ?? null,
    setItem: async (key: string, value: string) => void mocks.store.set(key, value),
    setItemSync: (key: string, value: string) => {
      if (mocks.failWrites) throw new Error("synthetic: storage full");
      mocks.store.set(key, value);
    },
  },
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Appearance: { setColorScheme: vi.fn() } }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: { desktop: { fingerprint: "a".repeat(64), deviceId: "device" } } }),
}));

import { useAnteOnlyLayout } from "@/features/settings/anteOnly";
import { useAppearancePreference } from "@/features/settings/appearance";
import { useDefaultModels } from "@/features/settings/defaultModel";
import { useOpenSessionAfterStarting } from "@/features/settings/newSessions";
import { useNotificationPreferences } from "@/features/settings/notifications";
import { useCollapsedToolCalls } from "@/features/settings/toolCalls";
import { defaultModelKey } from "@/features/connection/hostKeys";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A setting's shown value, and a change to it. */
type Case = { name: string; key: string; shown: () => unknown; change: () => void; before: unknown; after: unknown };
let open: boolean;
let anteOnly: boolean;
let collapsed: boolean;
let appearance: string;
let notifyFinished: boolean;
let defaults: ReturnType<typeof useDefaultModels>;
const set: Record<string, (value: never) => void> = {};
function Probe() {
  [open, set.open] = useOpenSessionAfterStarting();
  [anteOnly, set.anteOnly] = useAnteOnlyLayout();
  [collapsed, set.collapsed] = useCollapsedToolCalls();
  [appearance, set.appearance] = useAppearancePreference();
  const notifications = useNotificationPreferences();
  notifyFinished = notifications.enabled("agentFinished");
  set.notify = notifications.setEnabled.bind(null, "agentFinished") as never;
  defaults = useDefaultModels();
  return null;
}
const cases: Case[] = [
  { name: "open after starting", key: "newSessions.openAfterStarting", shown: () => open,
    change: () => set.open(false as never), before: true, after: false },
  { name: "Antes only", key: "layout.anteOnly", shown: () => anteOnly,
    change: () => set.anteOnly(true as never), before: false, after: true },
  { name: "collapsed tool calls", key: "toolCalls.collapsed", shown: () => collapsed,
    change: () => set.collapsed(false as never), before: true, after: false },
  { name: "appearance", key: "appearance", shown: () => appearance,
    change: () => set.appearance("dark" as never), before: "system", after: "dark" },
  { name: "a notification category", key: "notifications.disabled", shown: () => notifyFinished,
    change: () => set.notify(false as never), before: true, after: false },
  { name: "the default permissions", key: defaultModelKey("device"), shown: () => defaults.defaults.runtimeMode,
    change: () => defaults.setRuntimeMode("auto"), before: null, after: "auto" },
];

describe("settings are saved before they are shown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.store.clear();
    mocks.failWrites = false;
  });

  it.each(cases)("$name: a failed save changes nothing on screen, says so, and a retry saves it", (setting) => {
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(setting.shown()).toEqual(setting.before);
    mocks.failWrites = true;
    act(() => setting.change());
    expect(setting.shown()).toEqual(setting.before);
    expect(mocks.store.has(setting.key)).toBe(false);
    expect(Alert.alert).toHaveBeenCalledWith(
      "Setting not saved",
      "Ante couldn’t save the change on this phone, so nothing changed. Try again.",
    );
    if (setting.name === "appearance") expect(Appearance.setColorScheme).not.toHaveBeenCalled();
    mocks.failWrites = false;
    act(() => setting.change());
    expect(setting.shown()).toEqual(setting.after);
    expect(mocks.store.has(setting.key)).toBe(true);
    act(() => root.unmount());
  });
});
