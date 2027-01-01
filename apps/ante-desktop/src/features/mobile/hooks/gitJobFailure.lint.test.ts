import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Fable dfa0c51 low: a failed git job was cached by command ID, so a retry with the same ID replayed
// the old error without running git. A failed job must leave the cache; a running or successful one
// stays, so a retry still joins it instead of starting a second git action.
const source = readFileSync(new URL("./useMobileWorkspace.ts", import.meta.url), "utf8");

describe("phone git jobs", () => {
  it("drop a job from the cache when it fails, and only that job", () => {
    expect(source).toMatch(
      /started\.catch\(\(\) => \{\s*if \(gitJobs\.get\(commandId\) === entry\) gitJobs\.delete\(commandId\);\s*\}\);/,
    );
  });
  it("still cache a job before awaiting it, so a concurrent retry joins it", () => {
    const set = source.indexOf("gitJobs.set(commandId, job);");
    const race = source.indexOf("job.result,", set);
    expect(set).toBeGreaterThan(-1);
    expect(race).toBeGreaterThan(set);
  });
});
