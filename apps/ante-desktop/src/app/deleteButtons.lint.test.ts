import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DELETE_BUTTONS } from "./deleteButtons.registry";

const WORDS = "Delete|Remove|Clear|Reset|Discard|Forget|Restart|Uninstall|Erase|Wipe|Disconnect|Unlink|Revoke|Dismiss|Archive|Undo";

/** Every button or menu item that looks or sounds like it takes something away: by its icon, or by its label. */
function buttonsIn(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\w/])\/\/.*/g, "").replace(/^import [\s\S]*?;$/gm, "");
  const found = [...code.matchAll(/<Trash2\b|[:=]\s*\{?Trash2\b/g)].map(() => "Trash2");
  // A string that begins so, or the text of an element. A whole question or sentence is no label.
  for (const [, label] of code.matchAll(new RegExp(`(?:["'\`]|>\\s*|^[ \\t]*)((?:${WORDS})\\b(?:\\$\\{[^}]*\\}|[^"'\`<>{}?;=()\\n])*)(?=["'\`<{\\n]|$)`, "gm")))
    if (label.trim().length <= 60) found.push(label.trim().replace(/\$\{[^}]*\}/g, "…"));
  return found;
}

function all(): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const name of readdirSync(join(process.cwd(), "src"), { recursive: true, encoding: "utf8" }).sort()) {
    if (!/\.tsx?$/.test(name) || /\.(test|spec|d)\.|\.registry\./.test(name)) continue;
    const found = buttonsIn(readFileSync(join(process.cwd(), "src", name), "utf8"));
    if (found.length) files.set(`src/${name}`, found.sort());
  }
  return files;
}

it("finds a button by its icon and by its label", () => {
  for (const [text, label] of [
    ["<Trash2 className=\"x\" />", "Trash2"],
    ["{ icon: Trash2 }", "Trash2"],
    ['{ label: "Delete" }', "Delete"],
    ["aria-label={`Remove ${name}`}", "Remove …"],
    ["<button>\n  Clear history\n</button>", "Clear history"],
    ["<b>Reset</b>", "Reset"],
  ])
    expect(buttonsIn(text), text).toEqual([label]);
  for (const text of ['import { Trash2 } from "x";', "// Delete this", "const Removed = 1;", "/** Reset */"]) expect(buttonsIn(text), text).toEqual([]);
});

it("every button that takes something away is listed with its question, or why it needs none", () => {
  const listed = new Map<string, string[]>();
  for (const [file, labels] of DELETE_BUTTONS) listed.set(file, [...(listed.get(file) ?? []), ...labels]);
  const found = all();
  for (const file of new Set([...found.keys(), ...listed.keys()])) expect((listed.get(file) ?? []).slice().sort(), file).toEqual(found.get(file) ?? []);
});

it("a button that is said to ask names the test that presses it and chooses Cancel, or says that it has none", () => {
  for (const [file, labels, answer, why, test] of DELETE_BUTTONS) {
    expect(why.length, `${file} ${labels[0]}`).toBeGreaterThan(5);
    if (answer !== "asks") continue;
    expect(test, `${file} ${labels[0]}`).toBeTruthy();
    if (test === "none") continue;
    const [path, title] = test!.split(" > ");
    expect(readFileSync(join(process.cwd(), path), "utf8"), test).toContain(`"${title}"`);
  }
});
