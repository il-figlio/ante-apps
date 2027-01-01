// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessUpdateNotice,
  useHarnessCatalogUpdates,
} from "./HarnessUpdateNotice";

const claim = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === "harness_update_check_claim") {
      return claim();
    }
    if (command === "harness_latest_version") return "2.1.285";
    throw new Error(`unexpected ${command}`);
  }),
}));
vi.mock("../../../integrations/harness/core/availability", () => ({
  probeHarnessAvailability: vi.fn(async () => undefined),
  isHarnessAvailable: (id: string) => id === "claude",
}));
let installed = "2.1.284 (Claude Code)";
vi.mock("../../../integrations/harness/core/child", () => ({
  inspectHarnessBinary: vi.fn(async () => ({
    path: "/bin/claude",
    version: installed,
  })),
  updateHarnessCli: vi.fn(async () => {
    installed = "2.1.285 (Claude Code)";
  }),
}));
vi.mock("../../sessions/model/models", () => ({
  isPickerProviderVisible: () => true,
}));
const refreshHarnessCatalogs = vi.fn(async () => undefined);
vi.mock("../../../integrations/harness/core/registry", () => ({
  refreshHarnessCatalogs: (...args: unknown[]) =>
    refreshHarnessCatalogs(...(args as [])),
}));
const eventListeners = new Set<(event: { payload: unknown }) => void>();
const emit = vi.fn(async (_event: string, payload: unknown) => {
  eventListeners.forEach((listener) => listener({ payload }));
});
vi.mock("@tauri-apps/api/event", () => ({
  emit: (event: string, payload: unknown) => emit(event, payload),
  listen: vi.fn(
    async (_event: string, listener: (event: { payload: unknown }) => void) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  ),
}));
vi.mock("../../sessions/ui/HarnessIcon", () => ({ HarnessIcon: () => null }));

describe("HarnessUpdateNotice", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => vi.unstubAllGlobals());

  it("waits for the Settings button, then updates all windows without a launch check", async () => {
    function Settings() {
      useHarnessCatalogUpdates();
      return createElement(HarnessUpdateNotice);
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Settings)));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const { probeHarnessAvailability } =
      await import("../../../integrations/harness/core/availability");
    expect(probeHarnessAvailability).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[aria-label="Harness updates"]'),
    ).toBeNull();
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Check other CLI updates");
    await act(async () => button.click());
    expect(probeHarnessAvailability).toHaveBeenCalledTimes(1);
    const notice = container.querySelector('[aria-label="Harness updates"]');
    expect(notice?.textContent).toContain("Claude Code");
    expect(notice?.textContent).toContain("2.1.284 → 2.1.285");

    const update = Array.from(notice!.querySelectorAll("button")).find(
      (button) => button.textContent === "Update",
    )!;
    await act(async () => {
      update.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(notice?.textContent).toContain("Updated to 2.1.285");
    expect(refreshHarnessCatalogs).toHaveBeenCalledWith(["claude"], {
      force: true,
    });
    expect(refreshHarnessCatalogs).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("harness-updated", {
      harness: "claude",
      source: expect.any(String),
    });
    expect(notice?.textContent).toContain("Model picker refreshed");
    await act(async () => {
      await emit("harness-updated", {
        harness: "claude",
        source: "other-window",
      });
    });
    expect(refreshHarnessCatalogs).toHaveBeenCalledTimes(2);
    expect(refreshHarnessCatalogs).toHaveBeenLastCalledWith(["claude"], {
      force: true,
    });
    act(() => root.unmount());
    container.remove();
  });
});
