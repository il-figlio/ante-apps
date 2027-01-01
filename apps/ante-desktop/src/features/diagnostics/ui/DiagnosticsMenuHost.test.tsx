// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";

const bus = vi.hoisted(() => ({ handler: null as null | (() => void), focused: true }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: () => void) => {
    bus.handler = handler;
    return () => undefined;
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isFocused: async () => bus.focused }),
}));
vi.mock("./SupportBundleDialog", () => ({
  SupportBundleDialog: () => createElement("div", { "data-testid": "bundle" }),
}));

import { DiagnosticsMenuHost } from "./DiagnosticsMenuHost";

afterEach(cleanupMounted);

const fire = async () => {
  await act(async () => {
    bus.handler?.();
    await Promise.resolve();
    await Promise.resolve();
  });
};

it("opens in the focused window even when its document has no focus (child webview)", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  mount(createElement(DiagnosticsMenuHost));
  await act(async () => {
    await Promise.resolve();
  });
  bus.focused = false;
  await fire();
  expect(document.querySelector('[data-testid="bundle"]')).toBeNull();
  bus.focused = true;
  await fire();
  expect(document.querySelector('[data-testid="bundle"]')).not.toBeNull();
});
