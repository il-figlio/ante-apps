// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { createUpdateController, type UpdateHandle, type UpdatePlugin } from "../model/updateMachine";
import { UpdateBanner, UpdateBannerView, isBannerVisible } from "./UpdateBanner";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(), getBundleType: vi.fn(), BundleType: {} }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

afterEach(() => {
  cleanupMounted();
  document.body.innerHTML = "";
});

const handle = (): UpdateHandle => ({
  version: "0.18.0",
  body: "- Faster launch.\n- Fewer crashes.",
  rawJson: { channel: "stable", flavor: "plain" },
  downloadAndInstall: vi.fn(async () => {}),
});
const plugin = (h: UpdateHandle | null): UpdatePlugin => ({
  info: async () => ({ channel: "stable", endpoint: "https://h.example/updates/stable/latest.json", flavor: "plain", disabledReason: null, mainWindow: true }),
  currentVersion: async () => "0.17.0",
  isPackageManaged: async () => false,
  check: async () => h,
  relaunch: vi.fn(async () => true),
  armInstallOnQuit: vi.fn(async () => {}),
});
const buttons = () => Array.from(document.body.querySelectorAll("button"));
const button = (text: string) => buttons().find((b) => b.textContent?.trim() === text)!;

describe("UpdateBanner", () => {
  it("shows nothing until an update is available", async () => {
    const controller = createUpdateController({ plugin: plugin(null), timers: { set: () => 1, clear: () => {} } });
    const m = mount(createElement(UpdateBanner, { controller }));
    await controller.start();
    await controller.checkNow();
    await m.act(async () => {});
    expect(document.body.textContent).not.toContain("is available");
  });

  it("shows the version and notes, never installs by itself, and installs only on the click", async () => {
    const h = handle();
    const p = plugin(h);
    const controller = createUpdateController({ plugin: p, timers: { set: () => 1, clear: () => {} } });
    const m = mount(createElement(UpdateBanner, { controller }));
    await controller.start();
    await controller.checkNow({ manual: false });
    await m.act(async () => {});
    expect(document.body.textContent).toContain("Ante Desktop 0.18.0 is available");
    expect(document.body.textContent).toContain("You have 0.17.0");
    expect(document.body.querySelector('[data-testid="update-notes"]')!.textContent).toContain("Fewer crashes.");
    expect(button("Install and relaunch")).toBeTruthy();
    expect(h.downloadAndInstall).not.toHaveBeenCalled();
    button("Install and relaunch").click();
    await m.act(async () => {});
    expect(h.downloadAndInstall).toHaveBeenCalledOnce();
    expect(p.relaunch).toHaveBeenCalledOnce();
  });

  it("Later hides it without installing", async () => {
    const h = handle();
    const controller = createUpdateController({ plugin: plugin(h), timers: { set: () => 1, clear: () => {} } });
    const m = mount(createElement(UpdateBanner, { controller }));
    await controller.start();
    await controller.checkNow();
    await m.act(async () => {});
    button("Later").click();
    await m.act(async () => {});
    expect(document.body.textContent).not.toContain("is available");
    expect(h.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("is non-blocking: a status region, not a modal dialog", async () => {
    const controller = createUpdateController({ plugin: plugin(handle()), timers: { set: () => 1, clear: () => {} } });
    const m = mount(createElement(UpdateBanner, { controller }));
    await controller.start();
    await controller.checkNow();
    await m.act(async () => {});
    const region = document.body.querySelector('[aria-label="Update available"]')!;
    expect(region.getAttribute("role")).toBe("status");
    expect(document.body.querySelector('[role="dialog"], [aria-modal="true"]')).toBeNull();
  });

  it("isBannerVisible follows phase and dismissal", () => {
    const base = { phase: "available", channel: "stable", currentVersion: "1", lastChecked: null, lastError: null, autoCheck: true, installOnQuit: false, disabledReason: null, available: { version: "2", notes: "", date: null }, progress: null, dismissedVersion: null } as const;
    expect(isBannerVisible(base)).toBe(true);
    expect(isBannerVisible({ ...base, dismissedVersion: "2" })).toBe(false);
    expect(isBannerVisible({ ...base, phase: "downloading", dismissedVersion: "2" })).toBe(true);
    expect(isBannerVisible({ ...base, phase: "current", available: null })).toBe(false);
    expect(UpdateBannerView).toBeTypeOf("function");
  });
});
