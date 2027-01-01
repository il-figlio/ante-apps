import Constants from "expo-constants";
import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

import desktopChangelog from "@/generated/desktop-changelog.json";
import phoneChangelog from "@/generated/changelog.json";

/**
 * Settings > What's new. The changelogs are bundled, not fetched: `CHANGELOG.md` is parsed into
 * `src/generated/changelog.json` (and the desktop's own releases into `desktop-changelog.json`) by
 * `node scripts/build-changelog.mjs`; the release gate refuses a build whose copies are stale.
 */
export type ChangelogSection = { title: string; items: string[] };
export type ChangelogRelease = {
  version: string;
  date: string | null;
  unreleased: boolean;
  upstream: boolean;
  intro: string;
  sections: ChangelogSection[];
};
export type Changelog = { releases: ChangelogRelease[] };

export const PHONE_CHANGELOG: Changelog = phoneChangelog;
export const DESKTOP_CHANGELOG: Changelog = desktopChangelog;

/** The version of this app, as `app.json` sets it. */
export function appVersion(): string | null {
  return Constants.expoConfig?.version ?? null;
}

/** Pure semver compare: -1, 0, 1. A pre-release sorts below its release. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const split = (v: string) => {
    const [core, pre] = v.replace(/^v/, "").split("-", 2);
    return { n: core.split(".").map((x) => parseInt(x, 10) || 0), pre: pre ?? null };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i += 1) {
    const d = (x.n[i] ?? 0) - (y.n[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** The release entry for `version`, or null. */
export function releaseFor(changelog: Changelog, version: string | null): ChangelogRelease | null {
  if (!version) return null;
  return changelog.releases.find((r) => r.version === version && !r.upstream) ?? null;
}

/**
 * The version of the paired desktop, as its catalog says (`desktopVersion`, published by the desktop's web
 * catalog builder). Missing, empty or not a string means the desktop did not say: an older desktop.
 */
export function desktopVersionOf(catalog: { desktopVersion?: unknown } | null | undefined): string | null {
  const v = catalog?.desktopVersion;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// ---------------------------------------------------------------------------
// The "new" badge: this app's version against the last one the person looked at.

const SEEN_KEY = "whatsNew.seenVersion";

/**
 * Whether the Settings row wears the "new" badge: the running version is newer than the last one viewed.
 * Never viewed counts as older than everything; an unknown running version never badges.
 */
export function shouldShowNewBadge(
  running: string | null | undefined,
  lastViewed: string | null | undefined,
): boolean {
  if (!running) return false;
  if (!lastViewed) return true;
  return compareVersions(running, lastViewed) > 0;
}

function loadSeen(): string | null {
  try {
    const raw = Storage.getItemSync(SEEN_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

let seen: string | null | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Records `version` as seen, which clears the badge for it. */
export function markVersionSeen(version: string | null): void {
  if (!version) return;
  seen = version;
  void Storage.setItem(SEEN_KEY, version).catch(() => {});
  listeners.forEach((listener) => listener());
}

/** Test seam: forgets the in-memory copy so the next read goes to storage. */
export function resetSeenForTests(): void {
  seen = undefined;
}

/** `{ show, running }` for the Settings row's badge. */
export function useWhatsNewBadge() {
  const running = appVersion();
  const lastViewed = useSyncExternalStore(subscribe, () => (seen === undefined ? (seen = loadSeen()) : seen));
  return { show: shouldShowNewBadge(running, lastViewed), running };
}
