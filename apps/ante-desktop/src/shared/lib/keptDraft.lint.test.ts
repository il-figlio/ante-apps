import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FORMS } from "./keptDraft";

/** Kept, and not asked about before the app quits. */
const NOT_ASKED: Record<string, string> = {
  "btw-tabs:": "which side questions are open, not their text",
  "btw-texts:": "counted with its chat in unsentDrafts.ts",
  "queue-edit:": "counted with its chat in unsentDrafts.ts",
  "mcp-server-name": "a name, typed again in a moment; the server's settings are asked about",
  "new-worktree:": "a name, typed again in a moment",
  "new-branch:": "a name, typed again in a moment",
  "commit-amend:": "which commit is changed; its message is asked about",
  "market-alert-id": "which alert is edited; the alert is asked about",
};

/** What makes a key, and how the key begins. */
const MAKERS: Record<string, string> = { answersKey: "question:", strategyKey: "strategy:", automationDraftKey: "automation:" };

/** The first argument of every call that keeps something: how its key begins, or the code when that cannot be told. */
function keysIn(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...code.matchAll(/\b(?:useKeptDraft|keepDraft)(?:<[^()]*>)?\(\s*(?:"([^"]*)"|`([^`$]*)[^`]*`|(\w+)(\()?)/g)].map(([, text, template, name, call]) =>
    text ?? template ?? (call ? MAKERS[name] : undefined) ?? name,
  );
}

const sources = readdirSync(join(process.cwd(), "src"), { recursive: true, encoding: "utf8" })
  .filter((name) => /\.tsx?$/.test(name) && !/\.(test|spec|d)\./.test(name) && !name.endsWith("shared/lib/keptDraft.ts"))
  .map((name) => [name, readFileSync(join(process.cwd(), "src", name), "utf8")] as const);

it("reads the key of a call", () => {
  expect(keysIn('useKeptDraft("a", 1); useKeptDraft<A | null>(`b:${x}`, 1); keepDraft(\n  strategyKey(id), 1); keepDraft(other, 1)')).toEqual(["a", "b:", "strategy:", "other"]);
});

it("everything that is kept is asked about before the app quits, or is listed here with a reason", () => {
  const known = new Set([...Object.keys(FORMS), ...Object.keys(NOT_ASKED)]);
  // A key in a variable is made beside it by one of MAKERS.
  const inVariable = new Set(["features/sessions/model/questionAnswers.ts key", "features/markets/ui/StrategiesTab.tsx key"]);
  const found = sources.flatMap(([name, source]) => keysIn(source).map((key) => [name, key] as const));
  expect(found.filter(([name, key]) => !known.has(key) && !inVariable.has(`${name} ${key}`))).toEqual([]);
  // Nothing in the lists that is gone from the code.
  const used = new Set(found.map(([, key]) => key));
  expect([...known].filter((key) => !used.has(key))).toEqual([]);
});
