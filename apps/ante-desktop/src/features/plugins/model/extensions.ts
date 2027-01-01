import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";

/**
 * Optional extensions (S2): packaged plugins (Slides/"Decks", Sheets, Markets)
 * installed from a LOCAL catalog. The Rust side (plugin_extensions.rs) verifies
 * hashes and signatures, checks compatibility and installs atomically; this
 * module only calls it. Extension code runs as the user (it is not sandboxed);
 * the permissions are what it declares and what the app checks.
 */

export type ExtensionPermissions = {
  network: string[];
  filesystem: "project" | "none";
  background: boolean;
  services: string[];
};

export type ExtensionRow = {
  id: string;
  displayName: string;
  icon: string;
  status: "installed" | "legacy-bundled" | "available" | "incompatible";
  installedVersion: string | null;
  legacyVersion: string | null;
  availableVersion: string | null;
  updateAvailable: boolean;
  packageSize: number | null;
  signed: boolean;
  permissions: ExtensionPermissions | null;
  permissionLines: string[];
  addedPermissions: string[];
  incompatible: string | null;
  publisher: string | null;
};

export type ExtensionsListing = {
  catalog: string;
  catalogError: string | null;
  requireSignatures: boolean;
  rows: ExtensionRow[];
};

export type InstallResult =
  | { kind: "installed"; report: { id: string; version: string; previousVersion: string | null; signed: boolean; replacedLegacy: boolean }; listing: ExtensionsListing }
  | { kind: "needsReview"; permissions: ExtensionPermissions; added: string[] };

export type UninstallReport = { id: string; removed: string[]; kept: string[] };

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
let invokeImpl: Invoke = (command, args) => tauriInvoke(command, args);

/** Tests swap the transport. */
export function setExtensionsInvoke(next: Invoke) {
  invokeImpl = next;
}

const call = <T>(command: string, args?: Record<string, unknown>) => invokeImpl(command, args) as Promise<T>;

export const listExtensions = () => call<ExtensionsListing>("extensions_list");
export const installExtension = (id: string, acceptedPermissions: ExtensionPermissions | null) =>
  call<InstallResult>("extensions_install", { id, acceptedPermissions });
export const uninstallExtension = (id: string, deleteData: boolean) =>
  call<UninstallReport>("extensions_uninstall", { id, deleteData });
export const setExtensionCatalog = (location: string | null) =>
  call<ExtensionsListing>("extensions_set_catalog", { location });

export type ExtensionAction = "install" | "update" | "uninstall";

/** Which buttons a row gets. Uninstall stays available for a legacy bundled copy too. */
export function extensionActions(row: ExtensionRow): ExtensionAction[] {
  const out: ExtensionAction[] = [];
  if (row.status === "available") out.push("install");
  if (row.updateAvailable && (row.status === "installed" || row.status === "legacy-bundled")) out.push("update");
  if (row.status === "installed" || row.status === "legacy-bundled") out.push("uninstall");
  return out;
}

/** A short status line for a row. */
export function extensionStatusText(row: ExtensionRow): string {
  switch (row.status) {
    case "installed":
      return row.updateAvailable
        ? `Installed ${row.installedVersion}; ${row.availableVersion} available`
        : `Installed ${row.installedVersion}`;
    case "legacy-bundled":
      return `Bundled copy from an earlier version${row.legacyVersion ? ` (${row.legacyVersion})` : ""}; update available as a separate package`;
    case "incompatible":
      return row.incompatible ?? "Not compatible with this app";
    default:
      return `Available ${row.availableVersion ?? ""}`.trim();
  }
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

/**
 * Whether the Markets extension is active (installed and enabled), cached for
 * the session. The base UI hides Markets without it. When the app cannot be
 * asked (tests, web preview) the last answer stays, and with none Markets
 * stays visible, so nothing disappears because the bridge is missing.
 */
let marketsAvailable: boolean | null = null;
const marketsListeners = new Set<() => void>();
export function cachedMarketsAvailable(): boolean | null {
  return marketsAvailable;
}
export function subscribeMarketsAvailable(listener: () => void) {
  marketsListeners.add(listener);
  return () => {
    marketsListeners.delete(listener);
  };
}
export async function refreshMarketsAvailable(): Promise<boolean> {
  try {
    const feature = (await invokeImpl("markets_feature")) as { available: boolean } | null;
    marketsAvailable = feature?.available ?? true;
  } catch {
    marketsAvailable = marketsAvailable ?? true;
  }
  marketsListeners.forEach((l) => l());
  return marketsAvailable;
}

/** Whether the base UI shows Markets: hidden until the app says the extension is active. */
export function useMarketsAvailable(): boolean {
  const value = useSyncExternalStore(subscribeMarketsAvailable, cachedMarketsAvailable, cachedMarketsAvailable);
  useEffect(() => {
    if (value === null) void refreshMarketsAvailable();
  }, [value]);
  return value === true;
}

/** Tests: forget the cached answer. */
export function resetMarketsAvailableForTests(value: boolean | null = null) {
  marketsAvailable = value;
}
