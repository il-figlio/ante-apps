// The real bindings behind updateMachine's `UpdatePlugin`. `check()` is the plugin's and reads the feed. `updater_install`
// (updates.rs) has the plugin verify the download against `plugins.updater.pubkey`, and compares the version in the app
// with the one that was offered. Nothing here (or anywhere in the app) passes a flag that turns that off.
import { getBundleType, getVersion, BundleType } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { check } from "@tauri-apps/plugin-updater";
import { rememberInstalledUpdate } from "../../../app/model/updateNotice";
import { createUpdateController, type DownloadProgress, type UpdateController, type UpdatePlugin, type UpdaterInfo } from "./updateMachine";

export const tauriUpdatePlugin: UpdatePlugin = {
  info: () => invoke<UpdaterInfo>("updater_info"),
  currentVersion: async () => {
    try {
      return await getVersion();
    } catch {
      return "0.0.0";
    }
  },
  isPackageManaged: async () => {
    try {
      const type = await getBundleType();
      return type === BundleType.Deb || type === BundleType.Rpm;
    } catch {
      return false;
    }
  },
  check: async () => {
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      body: update.body,
      date: update.date,
      rawJson: update.rawJson,
      downloadAndInstall: (onEvent) => {
        const events = new Channel<DownloadProgress>();
        events.onmessage = (event) => onEvent?.(event);
        return invoke<void>("updater_install", { rid: update.rid, onEvent: events });
      },
    };
  },
  // Not plugin-process `relaunch()`: tauri lets nothing hold back that restart, so
  // running chats and unsaved files would go without a question or a save.
  relaunch: () => invoke<boolean>("quit_and_relaunch"),
  armInstallOnQuit: (armed, version) => invoke<void>("updater_arm_install_on_quit", { armed, version }),
};

let controller: UpdateController | null = null;

/** One controller per window; only the main window schedules automatic checks (see `updater_info.mainWindow`). */
export function getUpdateController(): UpdateController {
  controller ??= createUpdateController({
    plugin: tauriUpdatePlugin,
    store: {
      get: (k) => window.localStorage.getItem(k),
      set: (k, v) => window.localStorage.setItem(k, v),
    },
    onInstalled: rememberInstalledUpdate,
  });
  return controller;
}
