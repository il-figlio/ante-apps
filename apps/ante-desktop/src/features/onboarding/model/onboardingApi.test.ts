import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  OnboardingApiError,
  anteInstallCommand,
  completeOnboarding,
  installAnte,
  loadAnteRelease,
  loadOnboardingState,
  hasClaimedOnboarding,
  loadNodeStatus,
  parseAnteRelease,
  parseNodeStatus,
  parseOnboardingState,
  pickOnboardingFolder,
  resetOnboarding,
  setOnboardingWorkspace,
} from "./onboardingApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const state = {
  schema: 1,
  completedAt: null,
  mode: null,
  anteBin: null,
  workspaceRoot: null,
  installedVersion: null,
  detected: { path: null, version: null },
  install: { supported: true, scriptUrl: "https://ante.run/install.sh" },
  firstRun: true,
  isExistingUser: false,
};

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(open).mockReset();
});

describe("loadOnboardingState", () => {
  it("invokes onboarding_state and returns the typed state", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(state);
    await expect(loadOnboardingState()).resolves.toEqual(state);
    expect(invoke).toHaveBeenCalledWith("onboarding_state");
  });

  it("accepts a completed existing-user state", () => {
    const s = parseOnboardingState({
      ...state,
      mode: "existing",
      completedAt: "2026-11-11T00:00:00Z",
      detected: { path: "/Users/a/.ante/bin/ante", version: "0.8.1" },
      firstRun: false,
    });
    expect(s.mode).toBe("existing");
    expect(s.detected.version).toBe("0.8.1");
    expect(s.completedAt).toBe(Date.parse("2026-11-11T00:00:00Z"));
  });

  it("accepts epoch-millisecond completedAt from the Rust backend", () => {
    const s = parseOnboardingState({ ...state, mode: "skipped", completedAt: 1794416400000 });
    expect(s.completedAt).toBe(1794416400000);
    expect(() => parseOnboardingState({ ...state, completedAt: "soon" })).toThrow(OnboardingApiError);
  });

  it("rejects malformed shapes", () => {
    expect(() => parseOnboardingState(null)).toThrow(OnboardingApiError);
    expect(() => parseOnboardingState({ ...state, firstRun: "yes" })).toThrow(/firstRun/);
    expect(() => parseOnboardingState({ ...state, mode: "bogus" })).toThrow(/mode/);
    expect(() => parseOnboardingState({ ...state, schema: "1" })).toThrow(/schema/);
    expect(() => parseOnboardingState({ ...state, detected: { path: 3 } })).toThrow(/detected/);
  });

  it("propagates backend failures", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("no such command");
    await expect(loadOnboardingState()).rejects.toBe("no such command");
  });
});

describe("installAnte", () => {
  it("passes dest and addToPath through", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ anteBin: "/h/.ante/bin/ante", version: "0.9.0" });
    await expect(installAnte({ dest: null, addToPath: true })).resolves.toEqual({
      anteBin: "/h/.ante/bin/ante",
      version: "0.9.0",
    });
    expect(invoke).toHaveBeenCalledWith("onboarding_install_ante", {
      dest: null,
      addToPath: true,
    });
  });

  it("rejects a result without a binary path", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ version: "0.9.0" });
    await expect(installAnte({ dest: "/x", addToPath: false })).rejects.toThrow(/anteBin/);
  });
});

describe("setOnboardingWorkspace", () => {
  it("trims, invokes, and validates", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ workspaceRoot: "/h/Ante" });
    await expect(setOnboardingWorkspace("  /h/Ante ")).resolves.toEqual({ workspaceRoot: "/h/Ante" });
    expect(invoke).toHaveBeenCalledWith("onboarding_set_workspace", { path: "/h/Ante" });
  });

  it("refuses an empty path without calling the backend", async () => {
    await expect(setOnboardingWorkspace("   ")).rejects.toThrow(OnboardingApiError);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("completeOnboarding", () => {
  it("sends the mode and returns the new state", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ...state, firstRun: false, mode: "installed" });
    const s = await completeOnboarding("installed");
    expect(s.firstRun).toBe(false);
    expect(invoke).toHaveBeenCalledWith("onboarding_complete", { mode: "installed" });
  });

  it("rejects an unknown mode before calling the backend", async () => {
    await expect(completeOnboarding("nope" as never)).rejects.toThrow(OnboardingApiError);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("pickOnboardingFolder", () => {
  it("opens a single-folder picker", async () => {
    vi.mocked(open).mockResolvedValueOnce("/h/Work");
    await expect(pickOnboardingFolder("Pick", "/h")).resolves.toBe("/h/Work");
    expect(vi.mocked(open).mock.calls[0]?.[0]).toMatchObject({
      directory: true,
      multiple: false,
      title: "Pick",
      defaultPath: "/h",
    });
  });

  it("returns null when cancelled", async () => {
    vi.mocked(open).mockResolvedValueOnce(null);
    await expect(pickOnboardingFolder("Pick")).resolves.toBeNull();
  });
});

describe("resetOnboarding", () => {
  it("invokes onboarding_reset, returns the state and claims onboarding for this window", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(state);
    expect(hasClaimedOnboarding()).toBe(false);
    await expect(resetOnboarding()).resolves.toEqual(state);
    expect(invoke).toHaveBeenCalledWith("onboarding_reset");
    expect(hasClaimedOnboarding()).toBe(true);
  });

  it("does not claim when the backend refuses", async () => {
    sessionStorage.clear();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("disk full"));
    await expect(resetOnboarding()).rejects.toThrow("disk full");
    expect(hasClaimedOnboarding()).toBe(false);
  });
});

describe("node status", () => {
  it("parses and validates", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ available: true, bundled: false, path: "/n/node" });
    await expect(loadNodeStatus()).resolves.toEqual({ available: true, bundled: false, path: "/n/node" });
    expect(invoke).toHaveBeenCalledWith("onboarding_node_status");
    expect(parseNodeStatus({ available: false, path: null })).toEqual({
      available: false,
      bundled: false,
      path: null,
    });
    expect(() => parseNodeStatus({ available: "yes" })).toThrow(OnboardingApiError);
  });
});

describe("the ante.run release", () => {
  it("loads and validates the release the install button would install", async () => {
    const release = {
      version: "0.3.8",
      size: 14684012,
      url: "https://download.ante.run/releases/v0.3.8/ante-v0.3.8-darwin-arm64.tar.gz",
      manifestUrl: "https://download.ante.run/channels/stable/manifest.json",
    };
    vi.mocked(invoke).mockResolvedValueOnce(release);
    await expect(loadAnteRelease()).resolves.toEqual(release);
    expect(invoke).toHaveBeenCalledWith("onboarding_ante_release");
    expect(() => parseAnteRelease({ ...release, size: 0 })).toThrow(OnboardingApiError);
    expect(() => parseAnteRelease({ ...release, version: "" })).toThrow(OnboardingApiError);
  });

  it("builds Antigma's Terminal install command", () => {
    expect(anteInstallCommand()).toBe("curl -fsSL https://ante.run/install.sh | bash");
    expect(parseOnboardingState({ ...state, install: undefined }).install).toEqual({
      supported: false,
      scriptUrl: "https://ante.run/install.sh",
    });
  });
});
