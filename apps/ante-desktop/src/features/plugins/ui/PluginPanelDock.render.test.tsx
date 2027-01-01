// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { dismissPluginPanel, requestPluginPanel, showPluginPanelMessage } from "../model/pluginPanelStore";
import { PluginPanelDock } from "./PluginPanelDock";

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const logPath = vi.hoisted(() => vi.fn(async (_id: string) => "/data/logs/slides.log"));
const openPath = vi.hoisted(() => vi.fn(async (_p: string) => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../model/plugins", () => ({ pluginLogPath: logPath }));
vi.mock("../../../platform/tauri/fs", () => ({ openPathWithDefaultApp: openPath }));

const commands = () => invoke.mock.calls.map((c) => c[0]);
const FAILED = "Slides could not start.\nService 'studio' exited. Cannot find package 'fdir' imported from /Applications/Ante Desktop.app/Contents/Resources/apps/ante-slides/node_modules/tinyglobby/dist/index.mjs";

beforeEach(() => {
  invoke.mockClear();
  logPath.mockClear();
  openPath.mockClear();
});
afterEach(() => {
  cleanupMounted();
  dismissPluginPanel();
});

describe("PluginPanelDock service error", () => {
  it("shows the message without opening a native webview, with Retry and Open logs", () => {
    const retry = vi.fn();
    showPluginPanelMessage("/p", "slides", "studio", "Slides", FAILED, undefined, { retry, logsPluginId: "slides" });
    const m = mount(createElement(PluginPanelDock, { hidden: false }));
    expect(m.container.querySelector("[data-plugin-panel-message]")?.textContent).toContain("Cannot find package 'fdir'");
    expect(commands()).not.toContain("plugin_panel_open");
    // The page-only toolbar button is absent; Close is present.
    expect(m.container.querySelector('[aria-label="Refresh"]')).toBeNull();
    expect(m.container.querySelector('[aria-label="Close panel"]')).not.toBeNull();
    (m.container.querySelector("[data-plugin-panel-retry]") as HTMLButtonElement).click();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("keeps a long unbroken message inside the pane (wraps, scrolls, never clips)", () => {
    showPluginPanelMessage("/p", "slides", "studio", "Slides", `x${"/very-long-path".repeat(80)}`);
    const m = mount(createElement(PluginPanelDock, { hidden: false }));
    const cls = m.container.querySelector("[data-plugin-panel-message]")?.className ?? "";
    expect(cls).toMatch(/break-words/);
    expect(cls).toMatch(/overflow-auto/);
    expect(cls).toMatch(/min-h-0/);
  });

  it("opens the log file with the default app", async () => {
    showPluginPanelMessage("/p", "slides", "studio", "Slides", FAILED, undefined, { logsPluginId: "slides" });
    const m = mount(createElement(PluginPanelDock, { hidden: false }));
    await m.act(async () => (m.container.querySelector("[data-plugin-panel-open-logs]") as HTMLButtonElement).click());
    expect(logPath).toHaveBeenCalledWith("slides");
    expect(openPath).toHaveBeenCalledWith("/data/logs/slides.log");
  });

  it("reports an Open logs failure next to the message instead of swallowing it", async () => {
    openPath.mockRejectedValueOnce("no application knows how to open this file");
    showPluginPanelMessage("/p", "slides", "studio", "Slides", FAILED, undefined, { logsPluginId: "slides" });
    const m = mount(createElement(PluginPanelDock, { hidden: false }));
    await m.act(async () => (m.container.querySelector("[data-plugin-panel-open-logs]") as HTMLButtonElement).click());
    expect(m.container.querySelector("[data-plugin-panel-error]")?.textContent).toContain("no application knows");
    expect(m.container.querySelector("[data-plugin-panel-message]")).not.toBeNull();
  });

  it("dismisses with Close, and closes a live webview when a failure replaces the page", async () => {
    requestPluginPanel("/p", "slides", "studio", "Slides");
    const m = mount(createElement(PluginPanelDock, { hidden: false }));
    expect(commands()).toContain("plugin_panel_open");
    await m.act(() => {
      showPluginPanelMessage("/p", "slides", "studio", "Slides", FAILED);
    });
    expect(commands()).toContain("plugin_panel_close");
    await m.act(() => (m.container.querySelector('[aria-label="Close panel"]') as HTMLButtonElement).click());
    expect(m.container.querySelector("[data-plugin-panel-dock]")).toBeNull();
  });
});
