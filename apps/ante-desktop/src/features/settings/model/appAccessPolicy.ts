import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * "Ante agents can use Ante Desktop": who may call the app actions (the
 * `ante_desktop__*` MCP tools and `ante-desktop app`) from an Ante turn.
 * - off: never.
 * - operator: threads where the user sent /operator (the default).
 * - always: every Ante turn.
 * "App tools (MCP)" separately registers the `ante-desktop` MCP server in
 * Ante's user settings only after an explicit choice.
 */
export type AppAccessPolicy = "off" | "operator" | "always";

export const APP_ACCESS_POLICY_DEFAULT: AppAccessPolicy = "operator";
export const APP_ACCESS_POLICY_OPTIONS: {
  value: AppAccessPolicy;
  label: string;
}[] = [
  { value: "off", label: "Off" },
  { value: "operator", label: "With /operator" },
  { value: "always", label: "Always" },
];

const POLICY_KEY = "ante.appAccessPolicy";
const MCP_KEY = "ante.appToolsMcp";
const CHANGE_EVENT = "ante:app-access-change";

const readKey = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export function parseAppAccessPolicy(raw: unknown): AppAccessPolicy {
  return raw === "off" || raw === "operator" || raw === "always"
    ? raw
    : APP_ACCESS_POLICY_DEFAULT;
}

export function loadAppAccessPolicy(): AppAccessPolicy {
  return parseAppAccessPolicy(readKey(POLICY_KEY));
}

/** An unset preference is unmanaged. Never add or remove a server on its behalf. */
export function loadAppToolsMcp(): boolean | null {
  const value = readKey(MCP_KEY);
  return value === "1" ? true : value === "0" ? false : null;
}

function save(key: string, value: string) {
  try {
    storeItem(key, value);
  } catch {
    // private mode / quota
  }
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

export const saveAppAccessPolicy = (policy: AppAccessPolicy) =>
  save(POLICY_KEY, policy);
export const saveAppToolsMcp = (enabled: boolean) =>
  save(MCP_KEY, enabled ? "1" : "0");

function subscribe(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

export const useAppAccessPolicy = (): AppAccessPolicy =>
  useSyncExternalStore(subscribe, loadAppAccessPolicy, () => APP_ACCESS_POLICY_DEFAULT);
/** Read the old or manually configured entry only when Settings opens. */
export async function existingAppToolsMcp(): Promise<boolean | null> {
  try {
    const result = await invoke<{ enabled: boolean }>("app_tools_mcp_status");
    return typeof result?.enabled === "boolean" ? result.enabled : null;
  } catch {
    return null;
  }
}

export function useAppToolsMcp(): boolean | null | undefined {
  const choice = useSyncExternalStore(subscribe, loadAppToolsMcp, () => null);
  const [installed, setInstalled] = useState<boolean | null>();
  useEffect(() => {
    if (choice !== null) return;
    let current = true;
    void existingAppToolsMcp().then((value) => {
      if (current) setInstalled(value);
    });
    return () => { current = false; };
  }, [choice]);
  return choice ?? installed;
}

/**
 * Whether an Ante turn gets the app grant. `operatorAccess` is the existing
 * per-thread rule (/operator, or an Ante agent's own conversation). Other
 * harnesses are unaffected by the policy except that Off removes access.
 */
export function appAccessForTurn(
  policy: AppAccessPolicy,
  harness: string,
  operatorAccess: boolean,
): boolean {
  if (policy === "off") return false;
  if (policy === "always" && harness === "ante") return true;
  return operatorAccess;
}

/**
 * Whether a turn may control other agents. Policy "off" removes the app
 * access that /operator would grant, but an orchestration run the user
 * started (Parallel / Delegate / Council) keeps controlling its members.
 */
export function controlsAgentsForTurn(
  policy: AppAccessPolicy,
  operatorAccess: boolean,
  activeRun: boolean,
): boolean {
  return activeRun || (policy !== "off" && operatorAccess);
}

/** Whether the app brief (how to drive Ante Desktop) may be injected. */
export function appBriefAllowed(
  policy: AppAccessPolicy,
  activeRun: boolean,
): boolean {
  return policy !== "off" || activeRun;
}

/** What a sync did (see `app_tools_mcp_set`). */
export type AppToolsSync = {
  status: "changed" | "unchanged" | "has-comments" | "skipped-debug";
  message: string | null;
  /** For "has-comments": the entry to add to settings.json by hand. */
  snippet: string | null;
};

/**
 * Registers or removes the `ante-desktop` entry in Ante's user mcp_servers to
 * match the setting. With no argument it is the launch sync (so a moved app
 * repoints the command), which debug builds skip; the Settings toggle passes
 * its value and always writes. A settings.json with comments is never
 * rewritten: the result carries a message and the snippet to add by hand.
 */
export async function syncAppToolsMcp(
  enabled?: boolean,
): Promise<AppToolsSync | null> {
  const launch = enabled === undefined;
  const requested = enabled ?? loadAppToolsMcp();
  if (requested === null) return null;
  try {
    return (await invoke("app_tools_mcp_set", {
      enabled: requested,
      launch,
    })) as AppToolsSync;
  } catch {
    // No Tauri host (tests, browser) or an unreadable settings file; the
    // settings row reports the saved choice and the next launch retries.
    return null;
  }
}
