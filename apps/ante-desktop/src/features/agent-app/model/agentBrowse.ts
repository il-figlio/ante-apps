import { invoke } from "@tauri-apps/api/core";

/**
 * Opt-in browsing and Mac app control through ui-harness. Rust
 * (`ui_browse.rs`) owns the worker processes and checks every call against
 * the switches the user set, which Ante Spotlight shares; these actions only
 * check the input shape and name the calling session, whose worker runs it.
 */
export const BROWSE_ACTION_FIELDS = new Map<string, readonly string[]>([
  ["browse.status", []],
  ["browse.tools", []],
  ["browse.call", ["tool", "arguments"]],
  ["browse.end", []],
]);

export const BROWSE_SWITCHES = [
  "enabled",
  "chrome",
  "apps",
  "passwords",
  "passkeys",
] as const;
export type BrowseSwitch = (typeof BROWSE_SWITCHES)[number];

export type BrowseStatus = Record<BrowseSwitch, boolean> & {
  installed: boolean;
  version: string | null;
  testedVersion: string;
  macToolsInstalled: boolean;
  settingsPath: string | null;
};

export function browseStatus(): Promise<BrowseStatus> {
  return invoke<BrowseStatus>("browse_status");
}

export function setBrowseSwitch(
  sw: BrowseSwitch,
  on: boolean,
): Promise<BrowseStatus> {
  return invoke<BrowseStatus>("browse_set", { switch: sw, on });
}

/** Refusals and worker failures are answers the agent reads, as with web.*. */
async function answer(load: () => Promise<unknown>): Promise<unknown> {
  try {
    return { available: true, result: await load() };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function handleBrowseAction(
  action: string,
  input: Record<string, unknown>,
  sessionId: string,
): Promise<unknown> {
  switch (action) {
    case "browse.status": {
      const { settingsPath: _path, ...status } = await browseStatus();
      return status;
    }
    case "browse.tools":
      return answer(() => invoke("browse_tools", { sessionId }));
    case "browse.call": {
      const { tool, arguments: args } = input;
      if (typeof tool !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(tool))
        throw new Error(
          "tool must be a ui-harness tool name from browse.tools",
        );
      if (
        args !== undefined &&
        (typeof args !== "object" || args === null || Array.isArray(args))
      )
        throw new Error("arguments must be an object");
      return answer(() =>
        invoke("browse_call", { sessionId, tool, arguments: args ?? {} }),
      );
    }
    case "browse.end":
      return { ended: await invoke<boolean>("browse_end", { sessionId }) };
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}
