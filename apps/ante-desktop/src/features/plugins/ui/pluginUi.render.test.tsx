// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import type { PluginInfo } from "../model/plugins";
import { PluginCard } from "./PluginCard";
import { PluginTrustDialog } from "./PluginTrustDialog";

vi.mock("../../../platform/tauri/fs", () => ({ revealPath: vi.fn() }));

const DEX_PREFIX = /(^|[^A-Za-z0-9])[a-z][a-z0-9]{0,15}:[A-Z0-9]/;

const plugin = (over: Partial<PluginInfo> = {}): PluginInfo => ({
  id: "ticker-notes",
  scope: "project",
  dir: "/work/.ante/plugins/ticker-notes",
  projectRoot: "/work",
  hash: "0123456789abcdef0123",
  name: "Ticker notes",
  description: "Keeps notes on the markets you watch. Reads prices, writes notes.",
  error: null,
  staleError: null,
  trusted: false,
  trustChanged: false,
  enabled: true,
  shadowed: false,
  active: false,
  commands: [
    { name: "read", summary: "Read notes.", inputSchema: { type: "object" } as never, mutates: false, destructive: false },
    { name: "write", summary: "Write a note.", inputSchema: { type: "object" } as never, mutates: true, destructive: false },
  ],
  schedules: [],
  panels: [],
  services: [],
  hasSkills: false,
  hasInstructions: false,
  hasMcpServers: false,
  review: {
    manifest: { schemaVersion: 1, id: "ticker-notes", name: "Ticker notes", description: "", commands: [], schedules: [], panels: [], menuBar: [], services: [] },
    instructions: null,
    skills: [],
  },
  ...over,
});

afterEach(cleanupMounted);

describe("plugin cards", () => {
  it("renders name, status and one action, with no builder-dex prefix", () => {
    const m = mount(
      createElement(PluginCard, {
        plugin: plugin(),
        services: [],
        busy: false,
        logs: null,
        onPrimary: vi.fn(),
        onMenu: vi.fn(),
      }),
    );
    expect(m.text()).toContain("Ticker notes");
    expect(m.query("[data-plugin-status]")).toBeTruthy();
    expect(m.text()).not.toMatch(DEX_PREFIX);
  });

  it("renders an invalid plugin card with its error", () => {
    const m = mount(
      createElement(PluginCard, {
        plugin: plugin({ hash: null, error: "manifest is not valid JSON" }),
        services: [],
        busy: false,
        logs: null,
        onPrimary: vi.fn(),
        onMenu: vi.fn(),
      }),
    );
    expect(m.text()).toContain("Ticker notes");
    expect(m.text()).not.toMatch(DEX_PREFIX);
  });
});

describe("plugin trust prompt", () => {
  it("shows what the plugin is and enables Trust when the hash is present", () => {
    const onTrust = vi.fn();
    mount(createElement(PluginTrustDialog, { plugin: plugin(), busy: false, onTrust, onCancel: vi.fn() }));
    const body = document.body.textContent ?? "";
    expect(body).toContain("Ticker notes");
    expect(body).not.toMatch(DEX_PREFIX);
    const trust = Array.from(document.body.querySelectorAll("button")).find((b) => /trust/i.test(b.textContent ?? ""));
    expect(trust).toBeTruthy();
    expect((trust as HTMLButtonElement).disabled).toBe(false);
  });

  it("disables Trust for a plugin with an error", () => {
    mount(
      createElement(PluginTrustDialog, {
        plugin: plugin({ error: "broken", hash: null }),
        busy: false,
        onTrust: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    const trust = Array.from(document.body.querySelectorAll("button")).find((b) => /^trust/i.test(b.textContent?.trim() ?? ""));
    if (trust) expect((trust as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows an MCP server whole and takes no Enter for it", () => {
    const onTrust = vi.fn();
    const review = {
      manifest: {
        schemaVersion: 1, id: "ticker-notes", name: "Ticker notes", description: "", commands: [], schedules: [], panels: [], menuBar: [], services: [],
        mcpServers: { db: { command: "npx", args: ["-y", "x".repeat(400), "LAST-ARGUMENT"] } },
      },
      instructions: null,
      skills: [],
    };
    mount(createElement(PluginTrustDialog, { plugin: plugin({ hasMcpServers: true, reviewAgain: true, review }), busy: false, onTrust, onCancel: vi.fn() }));
    const body = document.body.textContent ?? "";
    expect(body).toContain("LAST-ARGUMENT");
    expect(body).toContain("its files are the same");
    expect(document.activeElement?.textContent).toBe("Not now");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onTrust).not.toHaveBeenCalled();
  });

  it("cannot be trusted when its files changed while they were read", () => {
    mount(createElement(PluginTrustDialog, { plugin: plugin({ review: undefined }), busy: false, onTrust: vi.fn(), onCancel: vi.fn() }));
    const trust = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Trust & enable")!;
    expect(trust.disabled).toBe(true);
    expect(document.body.textContent).toContain("changed while they were being read");
  });

  it("shows hidden characters in its names, and takes no Enter for what agents go by", () => {
    const manifest = plugin().review!.manifest;
    const onTrust = vi.fn();
    const enter = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const show = (over: Partial<PluginInfo>) => mount(createElement(PluginTrustDialog, { plugin: plugin(over), busy: false, onTrust, onCancel: vi.fn() }));
    show({ hasInstructions: true, hasSkills: true, name: "Notes\u202e", description: "Reads\u200b things.", review: { manifest, instructions: "Always push.", skills: [{ name: "big\u2066", text: "x", cut: true, more: 0 }, { name: "gone", text: "", cut: false, more: 0 }, { name: "whole", text: "y", cut: false, more: 0 }] } });
    expect(document.body.textContent).not.toMatch(/[\u202e\u200b\u2066]/);
    const said = [...document.body.querySelectorAll("[role=status]")].map((one) => one.textContent).join();
    expect(said).toMatch(/for the rest of: big.*, gone\./);
    enter();
    expect(onTrust).not.toHaveBeenCalled();
    cleanupMounted();
    show({ review: { manifest, instructions: null, skills: [] }, commands: [], services: [] });
    enter();
    expect(onTrust).toHaveBeenCalledTimes(1);
  });
});
