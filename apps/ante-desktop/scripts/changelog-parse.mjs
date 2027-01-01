// CHANGELOG.md (Keep a Changelog) into data, shared by
//   vite.config.ts                          writes src/generated/changelog.json for Settings > What's new
//   scripts/release-gate.mjs                the release gate's "has an entry for this version" check
//   apps/ante-mobile/scripts/build-changelog.mjs   the phone's bundled copy
// This file is pure (no node:* imports) so the app bundle can import it too; the file readers and writers
// are in changelog.mjs. No network, no dependencies.

/** @typedef {{ title: string, items: string[] }} ChangelogSection */
/** @typedef {{ version: string, date: string | null, unreleased: boolean, upstream: boolean, intro: string, sections: ChangelogSection[] }} ChangelogRelease */

const VERSION_HEADING = /^##\s+\[([^\]]+)\](?:\s+-\s+(.+?))?\s*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Where this app's own history ends and the open-source app it began from starts. */
const UPSTREAM_HEADING = /^##\s+upstream history\s*$/i;

/**
 * Parse a Keep a Changelog file. Every `## [version] - date` heading is a release; `###` headings are its
 * sections; a section's items are its top-level bullets (and any bare paragraph), with a bullet's wrapped
 * and nested lines kept in the item as Markdown. Text before the first `###` is the release's `intro`.
 * Everything after a `## Upstream history` heading is flagged `upstream`. HTML comments, `---` dividers
 * and trailing `[x]: url` link definitions are dropped.
 * @param {string} text
 * @returns {{ releases: ChangelogRelease[] }}
 */
export function parseChangelog(text) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n");
  /** @type {ChangelogRelease[]} */
  const releases = [];
  let upstream = false;
  /** @type {ChangelogRelease | null} */
  let release = null;
  /** @type {ChangelogSection | null} */
  let section = null;
  /** @type {string[] | null} the item being collected */
  let item = null;
  let introLines = [];

  const flushItem = () => {
    if (item && section) {
      const body = item.join("\n").trim();
      if (body) section.items.push(body);
    }
    item = null;
  };
  const closeRelease = () => {
    flushItem();
    if (release) {
      release.intro = introLines.join("\n").trim();
      releases.push(release);
    }
    release = null;
    section = null;
    introLines = [];
  };

  for (const line of lines) {
    if (UPSTREAM_HEADING.test(line)) {
      closeRelease();
      upstream = true;
      continue;
    }
    const heading = VERSION_HEADING.exec(line);
    if (heading) {
      closeRelease();
      const label = (heading[2] ?? "").trim();
      const date = ISO_DATE.test(label) ? label : null;
      const version = heading[1].trim();
      release = {
        version,
        date,
        unreleased: /^unreleased$/i.test(version) || /^unreleased$/i.test(label),
        upstream,
        intro: "",
        sections: [],
      };
      continue;
    }
    if (/^##\s/.test(line)) {
      // Some other level-two heading: not part of the release above it.
      closeRelease();
      continue;
    }
    if (!release) continue;
    if (/^---+\s*$/.test(line) || /^\[[^\]]+\]:\s+\S+\s*$/.test(line)) {
      flushItem();
      continue;
    }
    const sectionHeading = /^###\s+(.+?)\s*$/.exec(line);
    if (sectionHeading) {
      flushItem();
      section = { title: sectionHeading[1], items: [] };
      release.sections.push(section);
      continue;
    }
    if (!section) {
      introLines.push(line);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushItem();
      item = [bullet[1]];
    } else if (line.trim() === "") {
      if (item) item.push("");
    } else if (/^\s/.test(line) && item) {
      item.push(line.replace(/^ {1,2}/, ""));
    } else {
      // A bare paragraph in a section is an item of its own.
      flushItem();
      item = [line];
    }
  }
  closeRelease();
  return { releases };
}

/** Pure semver compare: -1, 0, 1. A pre-release sorts below its release. */
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre] = String(v).replace(/^v/, "").split("-", 2);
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

/**
 * The entry a release of `version` must have: this app's own (not the upstream history), with at least
 * one item. Returns { ok, reason, release }.
 */
export function releaseEntry(parsed, version) {
  const matches = parsed.releases.filter((r) => r.version === version);
  if (!matches.length) return { ok: false, reason: `has no "## [${version}]" entry`, release: null };
  const own = matches.find((r) => !r.upstream);
  if (!own) return { ok: false, reason: `only lists ${version} under "Upstream history", which is another app's changelog`, release: null };
  if (!own.sections.some((s) => s.items.length > 0)) {
    return { ok: false, reason: `"## [${version}]" has no items under any ### heading`, release: own };
  }
  return { ok: true, reason: "", release: own };
}
