import { storeItem } from "../../../shared/lib/storedChange";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import type { ChangelogRelease } from "../../../../scripts/changelog-parse.mjs";
import { compareVersions, parseChangelog } from "../../../../scripts/changelog-parse.mjs";

export type { ChangelogRelease };

/**
 * Settings > What's new. The data is built, not fetched: the Vite build parses CHANGELOG.md into
 * src/generated/changelog.json (scripts/changelog.mjs). It is gitignored, so a checkout that has not
 * been built has none and the page says so instead of failing.
 */
export type Changelog = { releases: ChangelogRelease[] };

/** ante is installed from ante.run and updates itself, so its notes live with its releases. */
export const ANTE_RELEASES_URL = "https://github.com/AntigmaLabs/ante/releases";

const generated = import.meta.glob<unknown>("../../../generated/*.json", {
  eager: true,
  import: "default",
});

function generatedFile(name: string): unknown {
  return generated[`../../../generated/${name}`];
}

export function bundledChangelog(): Changelog {
  const raw = generatedFile("changelog.json") as Partial<Changelog> | undefined;
  return { releases: Array.isArray(raw?.releases) ? raw.releases : [] };
}

// Re-exported so the model's callers (and tests) have one import for the parser.
export { parseChangelog, compareVersions };

/** Highlight the running version only when it has an Ante release entry. */
export function runningRelease(
  releases: readonly ChangelogRelease[],
  runningVersion: string | null,
): ChangelogRelease | null {
  if (!runningVersion) return null;
  return releases.find((r) => !r.upstream && r.version === runningVersion) ?? null;
}

// ---------------------------------------------------------------------------
// The "new" badge: the running version against the last one the user looked at.

const SEEN_KEY = "ante-desktop.whatsNewSeenVersion";
const CHANGE_EVENT = "ante-desktop:whats-new-seen-change";

export function loadSeenVersion(): string | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveSeenVersion(version: string): void {
  try {
    storeItem(SEEN_KEY, version);
  } catch {
    // private mode / quota: the badge simply shows again next launch
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

/**
 * Whether the Settings entry wears the "new" badge: the running version is newer than the last one viewed.
 * Never viewed (null) counts as older than everything; an unknown running version never badges.
 */
export function shouldShowNewBadge(
  running: string | null | undefined,
  lastViewed: string | null | undefined,
): boolean {
  if (!running) return false;
  if (!lastViewed) return true;
  return compareVersions(running, lastViewed) > 0;
}

function subscribeSeen(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

let cachedRunning: string | null = null;
const runningListeners = new Set<() => void>();

function loadRunningVersion(): void {
  if (cachedRunning) return;
  void getVersion()
    .then((v) => {
      cachedRunning = v;
      runningListeners.forEach((l) => l());
    })
    .catch(() => {});
}

function subscribeRunning(listener: () => void): () => void {
  runningListeners.add(listener);
  loadRunningVersion();
  return () => {
    runningListeners.delete(listener);
  };
}

/** The version of the running app, once Tauri has answered. */
export function useRunningVersion(): string | null {
  return useSyncExternalStore(subscribeRunning, () => cachedRunning, () => null);
}

/** `{ show, running, markSeen }` for the Settings rail's "new" badge and the page that clears it. */
export function useWhatsNewBadge() {
  const running = useRunningVersion();
  const seen = useSyncExternalStore(subscribeSeen, loadSeenVersion, () => null);
  const markSeen = useCallback(() => {
    if (running) saveSeenVersion(running);
  }, [running]);
  return { show: shouldShowNewBadge(running, seen), running, markSeen };
}

/** Records the running version as seen while the What's new page is open. */
export function useMarkWhatsNewSeen(): void {
  const { running, markSeen } = useWhatsNewBadge();
  useEffect(() => {
    if (running) markSeen();
  }, [running, markSeen]);
}
