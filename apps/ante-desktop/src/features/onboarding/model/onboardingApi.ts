import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open } from "@tauri-apps/plugin-dialog";

/** How the first-run flow ended; persisted by the backend in onboarding.json. */
export type OnboardingMode = "installed" | "existing" | "skipped";

export interface OnboardingState {
  schema: number;
  /** Epoch milliseconds when onboarding finished (backend writes a number). */
  completedAt: number | null;
  mode: OnboardingMode | null;
  anteBin: string | null;
  workspaceRoot: string | null;
  /** The ante version this app installed, if it installed one. */
  installedVersion: string | null;
  detected: { path: string | null; version: string | null };
  /** Whether the app can install ante itself; `scriptUrl` is Antigma's Terminal installer. */
  install: { supported: boolean; scriptUrl: string };
  firstRun: boolean;
  isExistingUser: boolean;
}

export interface InstallResult {
  anteBin: string;
  version: string;
}

/** Antigma's current stable ante for this Mac, from download.ante.run. */
export interface AnteRelease {
  version: string;
  size: number;
  url: string;
  manifestUrl: string;
}

/** Antigma's installer, for Terminal. The app never runs it. */
export const ANTE_INSTALL_SCRIPT_URL = "https://ante.run/install.sh";

export function anteInstallCommand(scriptUrl: string = ANTE_INSTALL_SCRIPT_URL): string {
  return `curl -fsSL ${scriptUrl} | bash`;
}

export class OnboardingApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OnboardingApiError";
  }
}

const MODES: readonly OnboardingMode[] = ["installed", "existing", "skipped"];

function bad(what: string, why: string): never {
  throw new OnboardingApiError(`onboarding: invalid ${what} (${why})`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    bad(what, "expected an object");
  }
  return value as Record<string, unknown>;
}

function nullableString(v: unknown, what: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") bad(what, "expected string or null");
  return v;
}

function nullableEpoch(v: unknown, what: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return bad(what, "expected epoch milliseconds or null");
}

function requiredString(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0) bad(what, "expected a non-empty string");
  return v;
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") bad(what, "expected boolean");
  return v;
}

export function parseOnboardingState(raw: unknown): OnboardingState {
  const o = record(raw, "state");
  const schema = o.schema;
  if (typeof schema !== "number" || !Number.isFinite(schema)) bad("state.schema", "expected number");
  const mode = o.mode ?? null;
  if (mode !== null && !MODES.includes(mode as OnboardingMode)) {
    bad("state.mode", `unknown mode ${String(mode)}`);
  }
  const detected = record(o.detected ?? {}, "state.detected");
  const install = record(o.install ?? {}, "state.install");
  return {
    schema,
    completedAt: nullableEpoch(o.completedAt, "state.completedAt"),
    mode: mode as OnboardingMode | null,
    anteBin: nullableString(o.anteBin, "state.anteBin"),
    workspaceRoot: nullableString(o.workspaceRoot, "state.workspaceRoot"),
    installedVersion: nullableString(o.installedVersion, "state.installedVersion"),
    detected: {
      path: nullableString(detected.path, "state.detected.path"),
      version: nullableString(detected.version, "state.detected.version"),
    },
    install: {
      supported: bool(install.supported ?? false, "state.install.supported"),
      scriptUrl: nullableString(install.scriptUrl, "state.install.scriptUrl") ?? ANTE_INSTALL_SCRIPT_URL,
    },
    firstRun: bool(o.firstRun, "state.firstRun"),
    isExistingUser: bool(o.isExistingUser ?? false, "state.isExistingUser"),
  };
}

export function parseInstallResult(raw: unknown): InstallResult {
  const o = record(raw, "install result");
  return {
    anteBin: requiredString(o.anteBin, "install.anteBin"),
    version: requiredString(o.version, "install.version"),
  };
}

export function parseAnteRelease(raw: unknown): AnteRelease {
  const o = record(raw, "release");
  const size = o.size;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) bad("release.size", "expected a positive number");
  return {
    version: requiredString(o.version, "release.version"),
    size,
    url: requiredString(o.url, "release.url"),
    manifestUrl: requiredString(o.manifestUrl, "release.manifestUrl"),
  };
}

/** Looks up the release the install button would install (network, a few seconds). */
export async function loadAnteRelease(): Promise<AnteRelease> {
  return parseAnteRelease(await invoke("onboarding_ante_release"));
}

export function parseWorkspaceResult(raw: unknown): { workspaceRoot: string } {
  const o = record(raw, "workspace result");
  return { workspaceRoot: requiredString(o.workspaceRoot, "workspace.workspaceRoot") };
}

export async function loadOnboardingState(): Promise<OnboardingState> {
  return parseOnboardingState(await invoke("onboarding_state"));
}

/**
 * Downloads Antigma's current stable ante from download.ante.run, verifies it
 * and installs it. `dest` null installs to the default `~/.ante/bin`;
 * otherwise a folder.
 */
export async function installAnte(opts: {
  dest: string | null;
  addToPath: boolean;
}): Promise<InstallResult> {
  return parseInstallResult(
    await invoke("onboarding_install_ante", {
      dest: opts.dest,
      addToPath: opts.addToPath,
    }),
  );
}

export async function setOnboardingWorkspace(path: string): Promise<{ workspaceRoot: string }> {
  const trimmed = path.trim();
  if (!trimmed) bad("workspace path", "empty");
  return parseWorkspaceResult(await invoke("onboarding_set_workspace", { path: trimmed }));
}

export async function completeOnboarding(mode: OnboardingMode): Promise<OnboardingState> {
  if (!MODES.includes(mode)) bad("mode", String(mode));
  return parseOnboardingState(await invoke("onboarding_complete", { mode }));
}

/** Single-folder system picker; null when cancelled. */
export async function pickOnboardingFolder(
  title: string,
  defaultPath?: string,
): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title,
    ...(defaultPath ? { defaultPath } : {}),
  });
  return typeof selected === "string" && selected ? selected : null;
}

/**
 * "Run onboarding again": clears `completedAt` in onboarding.json (nothing
 * else on disk) and marks this window as the one that owns the flow, so a
 * reload of a non-first window shows the flow instead of the waiting screen.
 * The caller reloads the window afterwards.
 */
export async function resetOnboarding(): Promise<OnboardingState> {
  const state = parseOnboardingState(await invoke("onboarding_reset"));
  claimOnboarding();
  return state;
}

export interface NodeStatus {
  available: boolean;
  bundled: boolean;
  path: string | null;
}

export function parseNodeStatus(raw: unknown): NodeStatus {
  const o = record(raw, "node status");
  return {
    available: bool(o.available, "node.available"),
    bundled: bool(o.bundled ?? false, "node.bundled"),
    path: nullableString(o.path, "node.path"),
  };
}

export async function loadNodeStatus(): Promise<NodeStatus> {
  return parseNodeStatus(await invoke("onboarding_node_status"));
}

/** The window that opens at launch; later windows wait for its onboarding. */
export const OWNER_WINDOW_LABEL = "main";
const CLAIM_KEY = "ante:onboarding-owner";

export function currentWindowLabel(): string {
  try {
    return getCurrentWebviewWindow().label;
  } catch {
    // No Tauri (browser dev, tests): behave as the owner.
    return OWNER_WINDOW_LABEL;
  }
}

/** Per-window (sessionStorage, survives a reload of this window only). */
export function claimOnboarding(): void {
  try {
    sessionStorage.setItem(CLAIM_KEY, "1");
  } catch {
    /* storage unavailable: the owner window still works */
  }
}

export function hasClaimedOnboarding(): boolean {
  try {
    return sessionStorage.getItem(CLAIM_KEY) === "1";
  } catch {
    return false;
  }
}
