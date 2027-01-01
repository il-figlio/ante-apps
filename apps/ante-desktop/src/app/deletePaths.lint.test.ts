import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DELETE_PATHS } from "./deletePaths.registry";

const CALLS = [
  "deletePath", "deleteNote", "deleteItem", "deleteItemFolder", "deleteArtifact", "deleteAutomation", "deleteSession",
  "deleteChats", "removeProjectData", "discardDraftSessionRecord", "discardRecord", "onRemoveHistorySession",
  "removeSessionRef\\.current",
];
const COMMANDS = ["session_delete", "delete_path", "notes_delete", "item_folders_delete", "artifacts_delete", "automations_delete", "sessions\\.delete"];

function deletesIn(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*/g, "");
  const found: string[] = [];
  for (const match of code.matchAll(new RegExp(`(?<!\\w)(${CALLS.join("|")})\\(`, "g"))) {
    // A declaration. A method's names its first argument's type.
    if (/(function|async)\s+$/.test(code.slice(0, match.index)) || /^\w+\??:/.test(code.slice(match.index + match[0].length))) continue;
    found.push(match[1]);
  }
  // Also a function handed on by its name, as in `onDelete={deleteNote}`.
  for (const match of code.matchAll(new RegExp(`(?:=\\{|=>\\s*|[=:]\\s+)(${CALLS.slice(0, 9).join("|")})\\s*[,;})]`, "g"))) found.push(match[1]);
  for (const match of code.matchAll(new RegExp(`["'\`](${COMMANDS.join("|")})["'\`]`, "g"))) found.push(match[1]);
  return found;
}

it("finds a delete, however it is called", () => {
  for (const text of ["await deleteNote(id)", 'invoke("notes_delete", { id })', "x.deleteSession(id)", "onDelete={deleteNote}", "const go = deletePath;"])
    expect(deletesIn(text), text).toHaveLength(1);
  for (const text of ["export async function deleteNote(id: string) {", "deleteItem(id: string): void;", "// deleteNote(id)", 'import { deleteNote } from "x";'])
    expect(deletesIn(text), text).toEqual([]);
});

it("every delete is listed with what stands before it", () => {
  const counts = new Map<string, number>();
  for (const name of readdirSync(join(process.cwd(), "src"), { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(name) || /\.(test|spec|d)\.|deletePaths\.registry/.test(name)) continue;
    const file = `src/${name}`;
    for (const callee of deletesIn(readFileSync(join(process.cwd(), file), "utf8")))
      counts.set(`${file} ${callee}`, (counts.get(`${file} ${callee}`) ?? 0) + 1);
  }
  const listed = DELETE_PATHS.map(([file, callee, calls]) => `${file} ${callee} ${calls}`);
  expect([...counts].map(([key, calls]) => `${key} ${calls}`).sort()).toEqual([...listed].sort());
});

it("a file that is said to ask does", () => {
  for (const [file, callee, , guard] of DELETE_PATHS)
    if (guard === "asks") expect(readFileSync(join(process.cwd(), file), "utf8"), `${file} ${callee}`).toMatch(/\b(askFirst|ask)\(/);
  for (const file of ["src/features/inbox/ui/InboxDiscussionPanel.tsx", "src/features/settings/ui/WebSearchSettings.tsx", "src/features/mobile/ui/MobileSettings.tsx", "src/features/settings/ui/SettingsView.tsx"])
    expect(readFileSync(join(process.cwd(), file), "utf8"), file).toContain("await askFirst(");
});
