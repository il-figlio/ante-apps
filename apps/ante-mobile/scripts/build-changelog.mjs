#!/usr/bin/env node
// Regenerate both sets of bundled notes. Use --check to compare without writing.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mobileGeneratedFiles } from "../../ante-desktop/scripts/changelog.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const check = process.argv.includes("--check");
let stale = 0;
for (const { rel, contents } of mobileGeneratedFiles(repoRoot)) {
  const path = join(repoRoot, rel);
  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    // not generated yet
  }
  if (current === contents) continue;
  stale += 1;
  if (check) {
    console.error(`stale: ${rel}`);
    continue;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  console.log(`wrote ${rel}`);
}
process.exitCode = check && stale ? 1 : 0;
