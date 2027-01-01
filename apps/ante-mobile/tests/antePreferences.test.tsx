import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { anteSeenKey, lastPlaceKey, previousAnteSeenKey } from "@/features/connection/hostKeys";
import versionOne from "../compatibility/protocol-v1.json";
import { useAnteOnlyLayout } from "@/features/settings/anteOnly";
import { useNotificationPreferences } from "@/features/settings/notifications";
import { markAnteUnread } from "@/features/workspace/anteSeen";
import { readLastPlace, rememberPlace } from "@/features/workspace/lastPlace";
import type { Ante } from "@/features/workspace/types";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => store.get(key) ?? null,
    setItemSync: (key: string, value: string) => void store.set(key, value),
    setItem: async (key: string, value: string) => void store.set(key, value),
  },
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@/ui/theme", () => ({ ACCENTS: {} }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("opens saved chats and preserves existing read marks when saving the next one", () => {
  const host = "a".repeat(64);
  store.set(lastPlaceKey(host), JSON.stringify({ kind: versionOne.route, id: "first" }));
  const place = readLastPlace(host);
  expect(place).toEqual({ kind: "ante", id: "first" });
  rememberPlace(host, place!);
  expect(JSON.parse(store.get(lastPlaceKey(host))!)).toEqual(place);
  store.set(previousAnteSeenKey(host), JSON.stringify({ first: "seen" }));
  markAnteUnread(host, { id: "second" } as Ante);
  expect(JSON.parse(store.get(anteSeenKey(host))!)).toEqual({ first: "seen", second: "" });
});

it("respects previous layout, accent and alert preferences until the user changes them", async () => {
  const previous = versionOne.preferences;
  store.set(previous.anteOnly, "true");
  store.set(previous.accents, JSON.stringify({ first: "blue" }));
  store.set("notifications.disabled", JSON.stringify(["agentInput", previous.anteMessages]));
  const { setAnteAccent, useAnteAccent } = await import("@/features/workspace/anteAccent");
  let layout: ReturnType<typeof useAnteOnlyLayout>;
  let notifications: ReturnType<typeof useNotificationPreferences>;
  let accent: ReturnType<typeof useAnteAccent>;
  function Probe() {
    layout = useAnteOnlyLayout();
    notifications = useNotificationPreferences();
    accent = useAnteAccent("first");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  expect(layout![0]).toBe(true);
  expect(notifications!.enabled("anteMessages")).toBe(false);
  expect(accent!).toBe("blue");
  act(() => {
    layout[1](false);
    notifications.setEnabled("anteMessages", true);
    setAnteAccent("first", "teal");
  });
  expect(store.get("layout.anteOnly")).toBe("false");
  expect(JSON.parse(store.get("notifications.disabled")!)).toEqual(["agentInput"]);
  expect(JSON.parse(store.get("ante.accents")!)).toEqual({ first: "teal" });
  act(() => root.unmount());
});
