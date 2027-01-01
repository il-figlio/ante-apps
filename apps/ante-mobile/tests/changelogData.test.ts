import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import upstream from "../licenses/upstream.json";
import retired from "./retired-products.json";
import { mobileGeneratedFiles } from "../../ante-desktop/scripts/changelog.mjs";
import { parseChangelog, releaseEntry } from "../../ante-desktop/scripts/changelog-parse.mjs";

const repoRoot = join(process.cwd(), "../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

describe("the bundled changelog data", () => {
  it("is current: src/generated matches CHANGELOG.md (run: node scripts/build-changelog.mjs)", () => {
    const files = mobileGeneratedFiles(repoRoot) as { rel: string; contents: string }[];
    expect(files.map((f) => f.rel)).toEqual([
      "apps/ante-mobile/src/generated/changelog.json",
      "apps/ante-mobile/src/generated/desktop-changelog.json",
    ]);
    for (const file of files) expect(read(file.rel), file.rel).toBe(file.contents);
  });

  it("has an entry, with items, for the version in app.json", () => {
    const version = JSON.parse(read("apps/ante-mobile/app.json")).expo.version as string;
    const found = releaseEntry(parseChangelog(read("apps/ante-mobile/CHANGELOG.md")), version);
    expect(found.reason).toBe("");
    expect(found.ok).toBe(true);
  });

  it("keeps the desktop copy to the app's own releases", () => {
    const desktop = JSON.parse(read("apps/ante-mobile/src/generated/desktop-changelog.json")) as {
      releases: { upstream: boolean }[];
    };
    expect(desktop.releases.length).toBeGreaterThan(0);
    expect(desktop.releases.every((r) => !r.upstream)).toBe(true);
  });

  it("shows no retired product name in Settings > What's new, on either tab", () => {
    // Upstream attribution belongs in the open-source licences.
    const pattern = new RegExp([retired.productPattern, upstream.name, retired.nounPattern].join("|"), "gi");
    for (const rel of ["changelog.json", "desktop-changelog.json"]) {
      const text = read(`apps/ante-mobile/src/generated/${rel}`);
      expect(text.match(pattern), rel).toBeNull();
    }
  });
});
