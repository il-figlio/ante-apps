// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { AboutSection, RELEASES_URL, UpdatesSection, lastCheckedText, updatesStatusText } from "./AboutSection";
import { createUpdateController, type UpdatePlugin, type UpdateState } from "../../updates/model/updateMachine";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.17.0"),
  getBundleType: vi.fn(async () => "app"),
  BundleType: { Deb: "deb", Rpm: "rpm" },
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({
  resourceDir: vi.fn(async () => "/Applications/Ante.app/Contents/Resources"),
  join: vi.fn(async (...p: string[]) => p.join("/")),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let freeze: boolean;

beforeEach(() => {
  freeze = true;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "updater_info") return { build: "745", commit: "abcd1234abcd" };
    if (command === "onboarding_state")
      return {
        schema: 1,
        completedAt: 1,
        mode: "installed",
        anteBin: null,
        workspaceRoot: null,
        installedVersion: "0.9.1",
        detected: { path: null, version: null },
        install: { supported: true, scriptUrl: "https://ante.run/install.sh" },
        firstRun: false,
        isExistingUser: false,
      };
    if (command === "onboarding_node_status")
      return { available: true, bundled: true, path: "/x/node" };
    if (command === "app_freeze_recovery_enabled") return freeze;
    if (command === "app_set_freeze_recovery") {
      freeze = (args as { enabled: boolean }).enabled;
      return null;
    }
    if (command === "reveal_path") return null;
    throw new Error(`unexpected ${String(command)}`);
  });
});

afterEach(cleanupMounted);

describe("AboutSection", () => {
  it("shows bundled notices without claiming optional extension source is in the base app", async () => {
    const m = mount(createElement(AboutSection));
    await m.act(async () => {});
    const text = m.text();
    expect(text).toContain("Ante Desktop 0.17.0 (build 745)");
    expect(text).toContain("Commit abcd1234abcd");
    expect(text).toContain("Ante CLI 0.9.1");
    expect(text).not.toContain("(bundled)");
    expect(text).toContain("Node bundled");
    expect(m.container.querySelector("#setting-licenses li")?.textContent).toBe("Ante Desktop · Antigma.");
    const project = /^(.+?) is not affiliated with,/u.exec(readFileSync("NOTICE", "utf8"))?.[1];
    expect(project).toBeTruthy();
    expect(m.query("#setting-licenses li:nth-child(2)")?.textContent).toContain(
      "Includes " + project + " (MIT, © 2026 Nick)",
    );
    expect(text).toContain("Original additions are licensed under Apache-2.0");
    expect(text).toContain("Binary Preview Terms");
    expect(text).toContain("MPL-2.0 covered source");
    expect(text).not.toContain("full source ships with this app");
    expect(text).toContain("Optional extensions carry their own licenses");
    m.click("Show licenses in Finder");
    await m.act(async () => {});
    expect(invoke).toHaveBeenCalledWith("reveal_path", {
      path: "/Applications/Ante.app/Contents/Resources/licenses",
    });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("missing folder"));
    m.click("Show licenses in Finder");
    await m.act(async () => {});
    expect(m.text()).toContain("License folder not found in this build.");
  });

  it("keeps complete license texts collapsed under Licenses until opened", async () => {
    const m = mount(createElement(AboutSection, { showVersion: false }));
    await m.act(async () => {});
    const details = m.query<HTMLDetailsElement>("#setting-licenses details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Full licenses and notices");
    m.click("#setting-licenses summary");
    expect(details.open).toBe(true);
    const texts = Array.from(details.querySelectorAll("pre"), (node) => node.textContent);
    expect(texts).toEqual([
      readFileSync("LICENSE", "utf8"),
      readFileSync("licenses/LICENSE-APACHE-2.0", "utf8"),
      readFileSync("NOTICE", "utf8"),
    ]);
    expect(texts[0]).toContain("Copyright (c) 2026 Nick");
    expect(texts[0]).toContain("Permission is hereby granted, free of charge");
    expect(texts[1]).toContain("Version 2.0, January 2004");
    expect(texts[2]).toContain("licensed under Apache-2.0");
    m.click("#setting-licenses summary");
    expect(details.open).toBe(false);
  });

  it("hides the releases link while it is unset and has an Updates section that is off without a feed", async () => {
    expect(RELEASES_URL).toBeNull();
    const m = mount(createElement(AboutSection));
    await m.act(async () => {});
    expect(m.text()).not.toContain("Releases");
    expect(m.text()).toContain("Updates");
    expect(m.text()).toContain("Check now");
    expect(m.query<HTMLButtonElement>('[role="switch"][aria-label="Check for updates automatically"]')!.disabled).toBe(true);
  });

  it("can drop the version row", async () => {
    const m = mount(createElement(AboutSection, { showVersion: false }));
    await m.act(async () => {});
    expect(m.query('[data-setting-id="update"]')).toBeNull();
    expect(m.query('[data-setting-id="licenses"]')).not.toBeNull();
  });
});

describe("freeze recovery toggle", () => {
  it("reflects the stored value and writes changes", async () => {
    const m = mount(createElement(AboutSection));
    await m.act(async () => {});
    const sw = () =>
      m.query<HTMLButtonElement>('[role="switch"][aria-label="Recover from freezes automatically"]')!;
    expect(sw().getAttribute("aria-checked")).toBe("true");
    m.click('[role="switch"][aria-label="Recover from freezes automatically"]');
    await m.act(async () => {});
    expect(invoke).toHaveBeenCalledWith("app_set_freeze_recovery", { enabled: false });
    expect(sw().getAttribute("aria-checked")).toBe("false");
  });

  it("rolls back and says so when saving fails", async () => {
    const m = mount(createElement(AboutSection));
    await m.act(async () => {});
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "app_set_freeze_recovery") throw new Error("no");
      return null;
    });
    m.click('[role="switch"][aria-label="Recover from freezes automatically"]');
    await m.act(async () => {});
    expect(m.query('[role="switch"][aria-label="Recover from freezes automatically"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.text()).toContain("Could not change this setting.");
  });
});


// ---------------------------------------------------------------------------
// Settings > About > Updates

function fakePlugin(over: Partial<UpdatePlugin> = {}): UpdatePlugin {
  return {
    info: async () => ({ channel: "owner", endpoint: "https://h.example/updates/owner/latest.json", flavor: "plain", disabledReason: null, mainWindow: true }),
    currentVersion: async () => "0.17.0",
    isPackageManaged: async () => false,
    check: vi.fn(async () => null),
    relaunch: vi.fn(async () => true),
    armInstallOnQuit: vi.fn(async () => {}),
    ...over,
  };
}

describe("Updates section", () => {
  const mem = () => {
    const map = new Map<string, string>();
    return { get: (k: string) => map.get(k) ?? null, set: (k: string, v: string) => void map.set(k, v) };
  };
  const timers = { set: () => 1, clear: () => {} };

  it("shows the channel, 'never' as last checked, Check now, and the two switches (auto on, install on quit off)", async () => {
    const controller = createUpdateController({ plugin: fakePlugin(), store: mem(), timers });
    const m = mount(createElement(UpdatesSection, { controller }));
    await m.act(async () => {});
    const text = m.text();
    expect(text).toContain("Channel");
    expect(text).toContain("Owner");
    expect(text).toContain("Last checked: never");
    expect(text).toContain("Check now");
    const sw = (label: string) => m.query<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
    expect(sw("Check for updates automatically").getAttribute("aria-checked")).toBe("true");
    expect(sw("Install on quit").getAttribute("aria-checked")).toBe("false");
  });

  it("Check now runs a manual check and updates 'Last checked'", async () => {
    const plugin = fakePlugin();
    const controller = createUpdateController({ plugin, store: mem(), timers, now: () => 1_000_000 });
    const m = mount(createElement(UpdatesSection, { controller }));
    await m.act(async () => {});
    m.click("Check now");
    await m.act(async () => {});
    expect(plugin.check).toHaveBeenCalledOnce();
    expect(controller.getState().phase).toBe("current");
    expect(m.text()).toContain("Last checked:");
    expect(m.text()).not.toContain("Last checked: never");
  });

  it("the switches write through to the controller and its store", async () => {
    const store = mem();
    const controller = createUpdateController({ plugin: fakePlugin(), store, timers });
    const m = mount(createElement(UpdatesSection, { controller }));
    await m.act(async () => {});
    m.click('[role="switch"][aria-label="Check for updates automatically"]');
    m.click('[role="switch"][aria-label="Install on quit"]');
    await m.act(async () => {});
    expect(controller.getState().autoCheck).toBe(false);
    expect(controller.getState().installOnQuit).toBe(true);
    expect(store.get("ante.updates.autoCheck")).toBe("off");
    expect(store.get("ante.updates.installOnQuit")).toBe("on");
  });

  it("says why when this build has no feed and disables the controls", async () => {
    const plugin = fakePlugin({ info: async () => ({ channel: null, endpoint: null, flavor: "plain", disabledReason: "this is a development build", mainWindow: true }) });
    const controller = createUpdateController({ plugin, store: mem(), timers });
    const m = mount(createElement(UpdatesSection, { controller }));
    await m.act(async () => {});
    expect(m.text()).toContain("this is a development build");
    expect(m.query<HTMLButtonElement>('[role="switch"][aria-label="Install on quit"]')!.disabled).toBe(true);
  });

  it("formats last checked and status text", () => {
    const now = 10_000_000;
    expect(lastCheckedText(null, now)).toBe("never");
    expect(lastCheckedText(now - 5_000, now)).toBe("just now");
    expect(lastCheckedText(now - 5 * 60_000, now)).toBe("5 minutes ago");
    expect(lastCheckedText(now - 3 * 3_600_000, now)).toBe("3 hours ago");
    const base: UpdateState = { phase: "available", channel: "stable", currentVersion: "1.0.0", lastChecked: null, lastError: null, autoCheck: true, installOnQuit: false, disabledReason: null, available: { version: "1.1.0", notes: "", date: null }, progress: null, dismissedVersion: null };
    expect(updatesStatusText(base, now)).toContain("1.1.0 is available");
    expect(updatesStatusText({ ...base, phase: "downloading", progress: 40 }, now)).toContain("40%");
  });
});
