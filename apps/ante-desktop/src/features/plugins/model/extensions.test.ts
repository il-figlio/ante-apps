import { afterEach, describe, expect, it } from "vitest";
import { backgroundStatusText } from "../../markets/model/marketsAlerts";
import {
  cachedMarketsAvailable,
  extensionActions,
  extensionStatusText,
  formatBytes,
  installExtension,
  refreshMarketsAvailable,
  resetMarketsAvailableForTests,
  setExtensionsInvoke,
  type ExtensionRow,
} from "./extensions";

const row = (over: Partial<ExtensionRow> = {}): ExtensionRow => ({
  id: "slides",
  displayName: "Decks",
  icon: "slides",
  status: "available",
  installedVersion: null,
  legacyVersion: null,
  availableVersion: "4.0.0",
  updateAvailable: false,
  packageSize: 19_023_248,
  signed: false,
  permissions: { network: [], filesystem: "project", background: false, services: ["studio"] },
  permissionLines: ["files: the open project", "local service: studio"],
  addedPermissions: [],
  incompatible: null,
  publisher: "Ante (first-party)",
  ...over,
});

afterEach(() => resetMarketsAvailableForTests());

describe("extension rows", () => {
  it("offers install, update and uninstall by status", () => {
    expect(extensionActions(row())).toEqual(["install"]);
    expect(extensionActions(row({ status: "installed", installedVersion: "4.0.0" }))).toEqual(["uninstall"]);
    expect(extensionActions(row({ status: "installed", installedVersion: "3.0.0", updateAvailable: true }))).toEqual(["update", "uninstall"]);
    // A copy left by an older bundled build: update to the package, or remove it.
    expect(extensionActions(row({ status: "legacy-bundled", legacyVersion: "4", updateAvailable: true }))).toEqual(["update", "uninstall"]);
    expect(extensionActions(row({ status: "incompatible", incompatible: "incompatible: built for linux" }))).toEqual([]);
  });

  it("describes status and sizes", () => {
    expect(extensionStatusText(row({ status: "installed", installedVersion: "4.0.0" }))).toBe("Installed 4.0.0");
    expect(extensionStatusText(row({ status: "legacy-bundled", legacyVersion: "4" }))).toMatch(/earlier version \(4\)/);
    expect(formatBytes(19_023_248)).toBe("18.1 MB");
    expect(formatBytes(44_441)).toBe("43 KB");
  });

  it("passes the reviewed permissions to the installer", async () => {
    const calls: unknown[] = [];
    setExtensionsInvoke(async (command, args) => {
      calls.push([command, args]);
      return { kind: "needsReview", permissions: row().permissions, added: ["local service: studio"] };
    });
    const result = await installExtension("slides", null);
    expect(result.kind).toBe("needsReview");
    await installExtension("slides", row().permissions);
    expect(calls).toEqual([
      ["extensions_install", { id: "slides", acceptedPermissions: null }],
      ["extensions_install", { id: "slides", acceptedPermissions: row().permissions }],
    ]);
  });
});

describe("markets gate", () => {
  it("follows the app's answer and keeps Markets visible when the app cannot be asked", async () => {
    setExtensionsInvoke(async () => ({ available: false, extensionInstalled: false }));
    expect(await refreshMarketsAvailable()).toBe(false);
    expect(cachedMarketsAvailable()).toBe(false);
    resetMarketsAvailableForTests();
    setExtensionsInvoke(async () => {
      throw new Error("no bridge");
    });
    expect(await refreshMarketsAvailable()).toBe(true);
  });

  it("says when background alert checks are off, on, or waiting", () => {
    expect(backgroundStatusText(null, false)).toMatch(/off/);
    const status = { backgroundEnabled: true, paused: false, running: false, lastRunSecsAgo: 120, intervalSecs: 300, available: true };
    expect(backgroundStatusText(status, true)).toBe("Checking in the background every 5 min; last checked 2 min ago.");
    expect(backgroundStatusText({ ...status, available: false }, true)).toMatch(/Markets extension/);
  });
});
