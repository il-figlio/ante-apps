import { describe, expect, it, vi } from "vitest";
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  KEYS,
  createUpdateController,
  feedMatchesBuild,
  isNewer,
  type DownloadProgress,
  type UpdateHandle,
  type UpdaterInfo,
  type UpdatePlugin,
} from "./updateMachine";
import { manualCheckMessage, runManualCheck } from "./manualCheck";

// The plugin is mocked: these tests never touch Tauri, the network or a signature.

const INFO: UpdaterInfo = { channel: "owner", endpoint: "https://h.example/desktop/updates/owner/latest.json", flavor: "plain", disabledReason: null, mainWindow: true };

function handle(over: Partial<UpdateHandle> = {}): UpdateHandle & { downloadAndInstall: ReturnType<typeof vi.fn> } {
  return {
    version: "0.18.0",
    body: "- Faster launch.",
    date: "2026-11-13T10:00:00Z",
    rawJson: { channel: "owner", flavor: "plain" },
    downloadAndInstall: vi.fn(async (onEvent?: (e: DownloadProgress) => void) => {
      onEvent?.({ event: "Started", data: { contentLength: 200 } });
      onEvent?.({ event: "Progress", data: { chunkLength: 50 } });
      onEvent?.({ event: "Progress", data: { chunkLength: 150 } });
      onEvent?.({ event: "Finished" });
    }),
    ...over,
  } as UpdateHandle & { downloadAndInstall: ReturnType<typeof vi.fn> };
}

function fakePlugin(over: Partial<UpdatePlugin> = {}) {
  return {
    info: vi.fn(async () => INFO),
    currentVersion: vi.fn(async () => "0.17.0"),
    isPackageManaged: vi.fn(async () => false),
    check: vi.fn(async (): Promise<UpdateHandle | null> => null),
    relaunch: vi.fn(async () => true),
    armInstallOnQuit: vi.fn(async (_armed: boolean, _version: string | null) => {}),
    ...over,
  };
}

/** A manual clock: timers fire only when the test says so. */
function clock() {
  let t = 1_000_000;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  return {
    now: () => t,
    timers: {
      set: (fn: () => void, ms: number) => {
        id += 1;
        pending.set(id, { at: t + ms, fn });
        return id;
      },
      clear: (h: unknown) => void pending.delete(h as number),
    },
    pendingDelays: () => [...pending.values()].map((p) => p.at - t),
    /** Advance and fire every timer that comes due (one pass; timers set while firing wait for the next advance). */
    async advance(ms: number) {
      t += ms;
      const due = [...pending.entries()].filter(([, p]) => p.at <= t);
      for (const [k, p] of due) {
        pending.delete(k);
        p.fn();
      }
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const memStore = (seed: Record<string, string> = {}) => {
  const map = new Map(Object.entries(seed));
  return { get: (k: string) => map.get(k) ?? null, set: (k: string, v: string) => void map.set(k, v), map };
};

async function started(plugin = fakePlugin(), extra: { store?: ReturnType<typeof memStore>; onInstalled?: (v: string) => void } = {}) {
  const c = clock();
  const store = extra.store ?? memStore();
  const controller = createUpdateController({ plugin, store, now: c.now, timers: c.timers, onInstalled: extra.onInstalled });
  await controller.start();
  return { controller, c, store, plugin };
}

describe("start", () => {
  it("reads the channel and version, and schedules the first check shortly after launch", async () => {
    const { controller, c, plugin } = await started();
    expect(controller.getState()).toMatchObject({ phase: "idle", channel: "owner", currentVersion: "0.17.0", autoCheck: true, installOnQuit: false });
    expect(c.pendingDelays()).toEqual([FIRST_CHECK_DELAY_MS]);
    expect(plugin.check).not.toHaveBeenCalled();
  });

  it("checks on launch, then again every few hours", async () => {
    const { controller, c, plugin } = await started();
    await c.advance(FIRST_CHECK_DELAY_MS);
    expect(plugin.check).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe("current");
    expect(c.pendingDelays()).toEqual([CHECK_INTERVAL_MS]);
    expect(CHECK_INTERVAL_MS).toBeGreaterThanOrEqual(2 * 3_600_000);
    expect(CHECK_INTERVAL_MS).toBeLessThanOrEqual(6 * 3_600_000);
    await c.advance(CHECK_INTERVAL_MS);
    expect(plugin.check).toHaveBeenCalledTimes(2);
  });

  it("is disabled (and never asks the feed) for a build with no feed", async () => {
    const plugin = fakePlugin({ info: vi.fn(async () => ({ ...INFO, channel: null, endpoint: null, disabledReason: "this is a development build" })) });
    const { controller, c } = await started(plugin);
    expect(controller.getState()).toMatchObject({ phase: "disabled", disabledReason: "this is a development build" });
    expect(c.pendingDelays()).toEqual([]);
    await controller.checkNow();
    expect(plugin.check).not.toHaveBeenCalled();
  });

  it("refuses a non-HTTPS endpoint", async () => {
    const plugin = fakePlugin({ info: vi.fn(async () => ({ ...INFO, endpoint: "http://h.example/desktop/updates/owner/latest.json" })) });
    const { controller } = await started(plugin);
    expect(controller.getState().phase).toBe("disabled");
  });

  it("leaves package-managed installs (apt/dnf) to the package manager", async () => {
    const plugin = fakePlugin({ isPackageManaged: vi.fn(async () => true) });
    const { controller, c } = await started(plugin);
    expect(controller.getState().phase).toBe("managed");
    expect(c.pendingDelays()).toEqual([]);
  });

  it("only the main window schedules automatic checks; another window can still check now", async () => {
    const plugin = fakePlugin({ info: vi.fn(async () => ({ ...INFO, mainWindow: false })) });
    const { controller, c } = await started(plugin);
    expect(c.pendingDelays()).toEqual([]);
    await controller.checkNow();
    expect(plugin.check).toHaveBeenCalledOnce();
  });

  it("becomes disabled, not thrown, when the native side fails", async () => {
    const plugin = fakePlugin({ info: vi.fn(async () => { throw new Error("no ipc"); }) });
    const { controller } = await started(plugin);
    expect(controller.getState()).toMatchObject({ phase: "disabled" });
    expect(controller.getState().disabledReason).toContain("no ipc");
  });
});

describe("a check", () => {
  it("offers an update with its version and notes, and records when it checked", async () => {
    const plugin = fakePlugin({ check: vi.fn(async () => handle()) });
    const { controller, c, store } = await started(plugin);
    await c.advance(FIRST_CHECK_DELAY_MS);
    const s = controller.getState();
    expect(s.phase).toBe("available");
    expect(s.available).toEqual({ version: "0.18.0", notes: "- Faster launch.", date: "2026-11-13T10:00:00Z" });
    expect(s.lastChecked).toBe(c.now());
    expect(store.get(KEYS.lastChecked)).toBe(String(c.now()));
  });

  it("restores the last checked time from the store", async () => {
    const { controller } = await started(fakePlugin(), { store: memStore({ [KEYS.lastChecked]: "12345" }) });
    expect(controller.getState().lastChecked).toBe(12345);
  });

  it("never installs by itself: an automatic check only offers", async () => {
    const h = handle();
    const plugin = fakePlugin({ check: vi.fn(async () => h) });
    const { controller, c } = await started(plugin);
    await c.advance(FIRST_CHECK_DELAY_MS);
    await c.advance(CHECK_INTERVAL_MS);
    await c.advance(CHECK_INTERVAL_MS);
    expect(controller.getState().phase).toBe("available");
    expect(h.downloadAndInstall).not.toHaveBeenCalled();
    expect(plugin.relaunch).not.toHaveBeenCalled();
  });

  it("an automatic check that fails is silent: no error phase, just a message for Settings", async () => {
    const plugin = fakePlugin({ check: vi.fn(async () => { throw new Error("offline"); }) });
    const { controller, c } = await started(plugin);
    await c.advance(FIRST_CHECK_DELAY_MS);
    expect(controller.getState()).toMatchObject({ phase: "idle", lastError: "offline", lastChecked: null });
    expect(c.pendingDelays()).toEqual([CHECK_INTERVAL_MS]);
  });

  it("a failed automatic check keeps an update that was already on offer", async () => {
    const check = vi.fn(async (): Promise<UpdateHandle | null> => handle());
    const { controller, c } = await started(fakePlugin({ check }));
    await c.advance(FIRST_CHECK_DELAY_MS);
    check.mockRejectedValueOnce(new Error("offline"));
    await c.advance(CHECK_INTERVAL_MS);
    expect(controller.getState().phase).toBe("available");
    expect(controller.getState().available?.version).toBe("0.18.0");
  });

  it("a manual check that fails says so", async () => {
    const plugin = fakePlugin({ check: vi.fn(async () => { throw new Error("offline"); }) });
    const { controller } = await started(plugin);
    await controller.checkNow();
    expect(controller.getState()).toMatchObject({ phase: "error", lastError: "offline" });
  });

  it("clears an offered update when the feed no longer has one", async () => {
    const check = vi.fn(async (): Promise<UpdateHandle | null> => handle());
    const { controller } = await started(fakePlugin({ check }));
    await controller.checkNow();
    expect(controller.getState().phase).toBe("available");
    check.mockResolvedValueOnce(null);
    await controller.checkNow();
    expect(controller.getState()).toMatchObject({ phase: "current", available: null });
  });

  it("ignores overlapping checks", async () => {
    let release!: (v: UpdateHandle | null) => void;
    const check = vi.fn(() => new Promise<UpdateHandle | null>((r) => (release = r)));
    const { controller } = await started(fakePlugin({ check }));
    const first = controller.checkNow();
    const second = controller.checkNow();
    release(null);
    await Promise.all([first, second]);
    expect(check).toHaveBeenCalledOnce();
  });

  it("does not offer a version that is not newer", async () => {
    const plugin = fakePlugin({ check: vi.fn(async () => handle({ version: "0.17.0" })) });
    const { controller } = await started(plugin);
    await controller.checkNow();
    expect(controller.getState().phase).toBe("current");
  });
});

describe("channel and flavor", () => {
  it("ignores a feed answer for another channel (an owner build never takes a stable update, nor the reverse)", async () => {
    for (const rawJson of [{ channel: "stable", flavor: "plain" }, {}, { channel: "owner" }]) {
      const plugin = fakePlugin({ check: vi.fn(async () => handle({ rawJson })) });
      const { controller } = await started(plugin);
      await controller.checkNow();
      expect(controller.getState().phase, JSON.stringify(rawJson)).toBe("current");
      expect(controller.getState().available).toBeNull();
      expect(controller.getState().lastError).toContain("not for this build");
    }
  });

  it("a plain build ignores a phone feed and a phone build ignores a plain feed", async () => {
    const plainBuild = await started(fakePlugin({ check: vi.fn(async () => handle({ rawJson: { channel: "owner", flavor: "phone" } })) }));
    await plainBuild.controller.checkNow();
    expect(plainBuild.controller.getState().available).toBeNull();
    const phoneBuild = await started(fakePlugin({ info: vi.fn(async () => ({ ...INFO, flavor: "phone" as const })), check: vi.fn(async () => handle()) }));
    await phoneBuild.controller.checkNow();
    expect(phoneBuild.controller.getState().available).toBeNull();
    const phoneOk = await started(fakePlugin({ info: vi.fn(async () => ({ ...INFO, flavor: "phone" as const })), check: vi.fn(async () => handle({ rawJson: { channel: "owner", flavor: "phone" } })) }));
    await phoneOk.controller.checkNow();
    expect(phoneOk.controller.getState().available?.version).toBe("0.18.0");
  });

  it("feedMatchesBuild and isNewer", () => {
    expect(feedMatchesBuild({ channel: "stable", flavor: "plain" }, "stable", "plain")).toBe(true);
    expect(feedMatchesBuild({ channel: "stable", flavor: "plain" }, "owner", "plain")).toBe(false);
    expect(feedMatchesBuild(undefined, "owner", "plain")).toBe(false);
    expect(isNewer("0.18.0", "0.17.0")).toBe(true);
    expect(isNewer("0.17.0", "0.17.0")).toBe(false);
    expect(isNewer("0.17.0-beta.1", "0.17.0")).toBe(false);
    expect(isNewer("0.17.0", "0.17.0-beta.1")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
  });
});

describe("the automatic-check setting", () => {
  it("is on by default, persists, and off means no timer and no automatic check", async () => {
    const { controller, c, plugin, store } = await started();
    expect(controller.getState().autoCheck).toBe(true);
    controller.setAutoCheck(false);
    expect(store.get(KEYS.autoCheck)).toBe("off");
    expect(c.pendingDelays()).toEqual([]);
    await c.advance(CHECK_INTERVAL_MS * 3);
    expect(plugin.check).not.toHaveBeenCalled();
    // "Check now" still works with automatic checks off.
    await controller.checkNow();
    expect(plugin.check).toHaveBeenCalledOnce();
    controller.setAutoCheck(true);
    expect(c.pendingDelays()).toEqual([CHECK_INTERVAL_MS]);
  });

  it("starts with automatic checks off when the owner turned them off earlier", async () => {
    const { controller, c } = await started(fakePlugin(), { store: memStore({ [KEYS.autoCheck]: "off" }) });
    expect(controller.getState().autoCheck).toBe(false);
    expect(c.pendingDelays()).toEqual([]);
  });
});

describe("installing", () => {
  it("waits for the click: install downloads with progress, then relaunches", async () => {
    const h = handle();
    const onInstalled = vi.fn();
    const plugin = fakePlugin({ check: vi.fn(async () => h) });
    const { controller } = await started(plugin, { onInstalled });
    await controller.checkNow();
    const seen: Array<number | null> = [];
    controller.subscribe(() => seen.push(controller.getState().progress));
    await controller.install();
    expect(h.downloadAndInstall).toHaveBeenCalledOnce();
    expect(seen).toContain(25);
    expect(seen).toContain(100);
    expect(onInstalled).toHaveBeenCalledWith("0.18.0");
    expect(plugin.relaunch).toHaveBeenCalledOnce();
    expect(controller.getState().phase).toBe("installing");
  });

  it("stays usable when the owner keeps the app running, and only relaunches next time", async () => {
    const h = handle();
    const plugin = fakePlugin({ check: vi.fn(async () => h), relaunch: vi.fn(async () => false) });
    const { controller } = await started(plugin);
    controller.setInstallOnQuit(true);
    await controller.checkNow();
    await controller.install();
    expect(controller.getState()).toMatchObject({ phase: "available", lastError: null, installedVersion: "0.18.0" });
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
    await controller.install();
    expect(h.downloadAndInstall).toHaveBeenCalledOnce();
    expect(plugin.relaunch).toHaveBeenCalledTimes(2);
  });

  it("install with nothing on offer does nothing", async () => {
    const { controller, plugin } = await started();
    await controller.install();
    expect(plugin.relaunch).not.toHaveBeenCalled();
    expect(controller.getState().phase).toBe("idle");
  });

  it("a rejected download (for example a bad signature) stops there: no relaunch, the error is shown, retry is possible", async () => {
    const h = handle({ downloadAndInstall: vi.fn(async () => { throw new Error("signature verification failed"); }) });
    const plugin = fakePlugin({ check: vi.fn(async () => h) });
    const { controller } = await started(plugin);
    await controller.checkNow();
    await controller.install();
    expect(plugin.relaunch).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ phase: "error", lastError: "signature verification failed" });
    expect(controller.getState().available?.version).toBe("0.18.0");
    h.downloadAndInstall.mockImplementationOnce(async () => {});
    await controller.install();
    expect(plugin.relaunch).toHaveBeenCalledOnce();
  });

  it("is not reachable while downloading (a second click is ignored)", async () => {
    let release!: () => void;
    const h = handle({ downloadAndInstall: vi.fn(() => new Promise<void>((r) => (release = r))) });
    const { controller } = await started(fakePlugin({ check: vi.fn(async () => h) }));
    await controller.checkNow();
    const first = controller.install();
    const second = controller.install();
    expect(h.downloadAndInstall).toHaveBeenCalledOnce();
    release();
    await Promise.all([first, second]);
  });
});

describe("install on quit", () => {
  it("is off by default and only arms the quit-time install while an update is waiting", async () => {
    const plugin = fakePlugin({ check: vi.fn(async () => handle()) });
    const { controller, store } = await started(plugin);
    expect(controller.getState().installOnQuit).toBe(false);
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
    controller.setInstallOnQuit(true);
    expect(store.get(KEYS.installOnQuit)).toBe("on");
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(true, "0.18.0");
    controller.setInstallOnQuit(false);
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
  });

  it("does not arm when nothing is waiting, and disarms when the update goes away or is installed", async () => {
    const check = vi.fn(async (): Promise<UpdateHandle | null> => null);
    const plugin = fakePlugin({ check });
    const { controller } = await started(plugin, { store: memStore({ [KEYS.installOnQuit]: "on" }) });
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
    check.mockResolvedValueOnce(handle());
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(true, "0.18.0");
    check.mockResolvedValueOnce(null);
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
  });

  it("arms exactly the version the owner was shown, and a newer one found later re-arms for that one", async () => {
    const check = vi.fn(async (): Promise<UpdateHandle | null> => handle());
    const plugin = fakePlugin({ check });
    const { controller } = await started(plugin, { store: memStore({ [KEYS.installOnQuit]: "on" }) });
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(true, "0.18.0");
    check.mockResolvedValueOnce(handle({ version: "0.19.0" }));
    await controller.checkNow();
    expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(true, "0.19.0");
  });

  it("never offers or arms an update that is not newer than the running version", async () => {
    for (const version of ["0.17.0", "0.16.9"]) {
      const plugin = fakePlugin({ check: vi.fn(async () => handle({ version })) });
      const { controller } = await started(plugin, { store: memStore({ [KEYS.installOnQuit]: "on" }) });
      await controller.checkNow();
      expect(controller.getState().phase).toBe("current");
      expect(plugin.armInstallOnQuit).toHaveBeenLastCalledWith(false, null);
    }
  });

  it("is never a way to install silently mid-session: arming does not download or relaunch", async () => {
    const h = handle();
    const plugin = fakePlugin({ check: vi.fn(async () => h) });
    const { controller } = await started(plugin, { store: memStore({ [KEYS.installOnQuit]: "on" }) });
    await controller.checkNow();
    expect(h.downloadAndInstall).not.toHaveBeenCalled();
    expect(plugin.relaunch).not.toHaveBeenCalled();
  });
});

describe("the banner dismissal and the menu item", () => {
  it("Later hides the banner for that version; a manual check brings it back", async () => {
    const { controller } = await started(fakePlugin({ check: vi.fn(async () => handle()) }));
    await controller.checkNow();
    controller.dismiss();
    expect(controller.getState().dismissedVersion).toBe("0.18.0");
    await controller.checkNow();
    expect(controller.getState().dismissedVersion).toBeNull();
  });

  it("the menu check explains an up-to-date, disabled or failed result, and leaves an available update to the banner", async () => {
    const message = vi.fn(async () => {});
    const upToDate = await started();
    await runManualCheck(upToDate.controller, { message });
    expect(message).toHaveBeenLastCalledWith("No newer version was offered. Updates don’t compare builds of the same version.", "Ante Desktop");
    const available = await started(fakePlugin({ check: vi.fn(async () => handle()) }));
    message.mockClear();
    await runManualCheck(available.controller, { message });
    expect(message).not.toHaveBeenCalled();
    const failing = await started(fakePlugin({ check: vi.fn(async () => { throw new Error("offline"); }) }));
    await runManualCheck(failing.controller, { message });
    expect(message).toHaveBeenLastCalledWith(expect.stringContaining("offline"), "Ante Desktop");
    expect(manualCheckMessage({ ...failing.controller.getState(), phase: "disabled", disabledReason: "dev build" })).toBe("dev build");
  });
});
