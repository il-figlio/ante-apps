export type ChangelogSection = { title: string; items: string[] };
export type ChangelogRelease = {
  version: string;
  date: string | null;
  unreleased: boolean;
  upstream: boolean;
  intro: string;
  sections: ChangelogSection[];
};
export function parseChangelog(text: string): { releases: ChangelogRelease[] };
export function compareVersions(a: string, b: string): -1 | 0 | 1;
export function releaseEntry(
  parsed: { releases: ChangelogRelease[] },
  version: string,
): { ok: boolean; reason: string; release: ChangelogRelease | null };
