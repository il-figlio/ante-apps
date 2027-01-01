import type { OnboardingState } from "./onboardingApi";

export type OnboardingRoute =
  | "app"
  | "splash-then-onboarding"
  | "splash-then-existing"
  /** A later window while the first window's onboarding is unfinished. */
  | "wait-for-onboarding";

/**
 * What to show before the shell. No state (backend unreachable, browser dev,
 * a window transfer) fails open to the app. Existing users get the splash
 * once and are then recorded as `existing` without seeing onboarding.
 *
 * Only one window may run the flow: the first (`owner`) shows it, any other
 * window waits and opens the app once the state is complete, so two windows
 * can never race `onboarding_complete` or install the engine twice.
 */
export function routeFor(
  state: OnboardingState | null,
  opts: { owner?: boolean } = {},
): OnboardingRoute {
  if (!state || !state.firstRun) return "app";
  if (state.isExistingUser) return "splash-then-existing";
  return opts.owner === false ? "wait-for-onboarding" : "splash-then-onboarding";
}

/** Dotted numeric compare ("1.2.10" > "1.2.9"); a pre-release tag sorts below the release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.trim().replace(/^v/, "").split(/-(.+)/, 2);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

export type EnginePlan =
  /** An ante is already on this machine; optionally a newer release to install. */
  | { kind: "use"; path: string; version: string | null; upgradeTo: string | null }
  /** Nothing found; install the current release from ante.run (`latest` once looked up). */
  | { kind: "install"; latestVersion: string | null }
  /** Nothing found and the app cannot install here; the user runs Antigma's installer. */
  | { kind: "unavailable" };

/**
 * `latest` is the current ante.run release, when it has been looked up. Never
 * downgrade: an upgrade is offered only when that release is strictly newer.
 */
export function planEngine(state: OnboardingState, latest: string | null = null): EnginePlan {
  const path = state.detected.path ?? state.anteBin;
  if (path) {
    const version = state.detected.version;
    const offered = state.install.supported ? latest : null;
    const upgradeTo =
      version && offered && compareVersions(offered, version) > 0 ? offered : null;
    return { kind: "use", path, version, upgradeTo };
  }
  if (state.install.supported) {
    return { kind: "install", latestVersion: latest };
  }
  return { kind: "unavailable" };
}

export const DEFAULT_INSTALL_DIR = "~/.ante/bin";

/** `<home>/Ante`, tolerant of a trailing slash on home. */
export function defaultWorkspace(home: string): string {
  return `${home.replace(/\/+$/, "")}/Ante`;
}

export type FlowStep = "engine" | "workspace" | "account" | "done";
export const FLOW_STEPS: readonly FlowStep[] = ["engine", "workspace", "account", "done"];

/** Poll interval while a later window waits for the first window's onboarding. */
export const WAIT_POLL_MS = 1500;

/** Which mode to record when the flow finishes. */
export function finishMode(opts: {
  installed: boolean;
  plan: EnginePlan;
}): "installed" | "existing" | "skipped" {
  if (opts.installed) return "installed";
  return opts.plan.kind === "use" ? "existing" : "skipped";
}
