import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  appAccessForTurn,
  appBriefAllowed,
  controlsAgentsForTurn,
  existingAppToolsMcp,
  loadAppAccessPolicy,
  loadAppToolsMcp,
  parseAppAccessPolicy,
  saveAppAccessPolicy,
  saveAppToolsMcp,
  syncAppToolsMcp,
} from "./appAccessPolicy";

beforeEach(() => {
  invoke.mockReset();
  localStorage.removeItem("ante.appToolsMcp");
  localStorage.removeItem("ante.appAccessPolicy");
});

describe("syncAppToolsMcp", () => {
  it("leaves new, legacy and unrecognized profiles alone at launch", async () => {
    expect(await syncAppToolsMcp()).toBeNull();
    localStorage.setItem("ante.appToolsMcp", "unknown");
    expect(await syncAppToolsMcp()).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([true, false])("reports the existing entry (%s) without taking ownership", async (enabled) => {
    invoke.mockResolvedValueOnce({ enabled });
    expect(await existingAppToolsMcp()).toBe(enabled);
    expect(loadAppToolsMcp()).toBeNull();
    expect(await syncAppToolsMcp()).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("app_tools_mcp_status");
  });

  it("distinguishes unavailable status from an explicit off choice", async () => {
    invoke.mockRejectedValueOnce(new Error("no host")).mockResolvedValueOnce({});
    expect(await existingAppToolsMcp()).toBeNull();
    expect(await existingAppToolsMcp()).toBeNull();
    saveAppToolsMcp(false);
    await syncAppToolsMcp();
    expect(invoke).toHaveBeenLastCalledWith("app_tools_mcp_set", {
      enabled: false,
      launch: true,
    });
  });

  it("marks the launch sync and passes the toggle's value otherwise", async () => {
    invoke.mockResolvedValue({ status: "unchanged", message: null, snippet: null });
    saveAppToolsMcp(true);
    await syncAppToolsMcp();
    expect(invoke).toHaveBeenLastCalledWith("app_tools_mcp_set", {
      enabled: true,
      launch: true,
    });
    await syncAppToolsMcp(false);
    expect(invoke).toHaveBeenLastCalledWith("app_tools_mcp_set", {
      enabled: false,
      launch: false,
    });
  });

  it("returns the comment notice and null without a host", async () => {
    const notice = {
      status: "has-comments",
      message: "settings.json has comments; add the entry manually",
      snippet: "{}",
    };
    invoke.mockResolvedValueOnce(notice);
    expect(await syncAppToolsMcp(true)).toEqual(notice);
    invoke.mockRejectedValueOnce(new Error("no host"));
    expect(await syncAppToolsMcp(true)).toBeNull();
  });
});

describe("app access policy", () => {
  it("defaults to /operator with no managed MCP entry, and round-trips", () => {
    expect(loadAppAccessPolicy()).toBe("operator");
    expect(loadAppToolsMcp()).toBeNull();
    saveAppAccessPolicy("always");
    saveAppToolsMcp(false);
    expect(loadAppAccessPolicy()).toBe("always");
    expect(loadAppToolsMcp()).toBe(false);
    expect(parseAppAccessPolicy("bogus")).toBe("operator");
    saveAppAccessPolicy("operator");
    saveAppToolsMcp(true);
    expect(loadAppToolsMcp()).toBe(true);
  });

  it("decides turn access", () => {
    expect(appAccessForTurn("operator", "ante", false)).toBe(false);
    expect(appAccessForTurn("operator", "ante", true)).toBe(true);
    expect(appAccessForTurn("always", "ante", false)).toBe(true);
    expect(appAccessForTurn("always", "claude", false)).toBe(false);
    expect(appAccessForTurn("off", "ante", true)).toBe(false);
  });
});

describe("policy Off and agent control", () => {
  it("off removes /operator control and the app brief", () => {
    expect(controlsAgentsForTurn("off", true, false)).toBe(false);
    expect(appBriefAllowed("off", false)).toBe(false);
  });
  it("an active orchestration run keeps control even when off", () => {
    expect(controlsAgentsForTurn("off", false, true)).toBe(true);
    expect(appBriefAllowed("off", true)).toBe(true);
  });
  it("operator and always keep the /operator rule", () => {
    for (const policy of ["operator", "always"] as const) {
      expect(controlsAgentsForTurn(policy, true, false)).toBe(true);
      expect(controlsAgentsForTurn(policy, false, false)).toBe(false);
      expect(appBriefAllowed(policy, false)).toBe(true);
    }
  });
});
