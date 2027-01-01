// Build-time readers and writers for Settings > What's new (no network). The parsing is changelog-parse.mjs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseChangelog } from "./changelog-parse.mjs";

export { compareVersions, parseChangelog, releaseEntry } from "./changelog-parse.mjs";


/** The text of CHANGELOG.md in `dir`, or "" when absent. */
export function readChangelogText(dir) {
  try {
    return readFileSync(join(dir, "CHANGELOG.md"), "utf8");
  } catch {
    return "";
  }
}

/** Deterministic JSON for a parsed changelog (a trailing newline, 2-space indent). */
export function changelogJson(parsed) {
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** Write `contents` to `path` only when it differs, so watchers and clean-tree checks see no churn. */
export function writeIfChanged(path, contents) {
  try {
    if (readFileSync(path, "utf8") === contents) return false;
  } catch {
    // not there yet
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  return true;
}

/** Keep the original history in the repository. Both app views show only Ante releases. */
function desktopNotes(appRoot) {
  const { releases } = parseChangelog(readChangelogText(appRoot));
  return { releases: releases.filter((release) => !release.upstream) };
}

/** Write the generated changelog under `<appRoot>/src/generated`. Returns the paths it changed. */
export function writeGenerated(appRoot) {
  const out = join(appRoot, "src/generated");
  const changed = [];
  const log = join(out, "changelog.json");
  if (writeIfChanged(log, changelogJson(desktopNotes(appRoot)))) changed.push(log);
  return changed;
}

/** Where the phone keeps its bundled changelog data (Metro cannot run a build hook, so these are committed). */
export const MOBILE_GENERATED_REL = "apps/ante-mobile/src/generated";

/**
 * The phone's generated files for a checkout at `repoRoot`, as { rel, contents }: its own changelog, and
 * this app's own (non-upstream) desktop releases, for the tab that shows what the paired desktop runs.
 * `apps/ante-mobile/scripts/build-changelog.mjs` writes them and the release gate checks they are current.
 */
export function mobileGeneratedFiles(repoRoot) {
  const mobile = parseChangelog(readChangelogText(join(repoRoot, "apps/ante-mobile")));
  const desktop = desktopNotes(join(repoRoot, "apps/ante-desktop"));
  return [
    { rel: `${MOBILE_GENERATED_REL}/changelog.json`, contents: changelogJson(mobile) },
    {
      rel: `${MOBILE_GENERATED_REL}/desktop-changelog.json`,
      contents: changelogJson(desktop),
    },
  ];
}
