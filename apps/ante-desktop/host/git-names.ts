import { lstat } from "node:fs/promises";
import { join } from "node:path";

type Git = (args: string[]) => Promise<string>;

/** Git takes a name byte for byte. Without it, git on a Mac turns the names it is given into composed letters. */
export const EXACT_NAMES: readonly string[] = ["-c", "core.precomposeunicode=false"];

const isAscii = (name: string) => /^[\x00-\x7f]*$/.test(name);

/**
 * As `name_settings` in fs.rs: the settings with which git finds `names`, which are from its own list. A Mac stores one
 * file under both spellings of an accented letter, and git keeps the one it was given. An untracked name that is another
 * spelling of a tracked file is refused: discarding it would delete that file.
 */
export async function nameSettings(root: string, git: Git, names: readonly string[]): Promise<readonly string[]> {
  if (process.platform !== "darwin") return [];
  for (const name of names) {
    if (isAscii(name)) continue;
    const entries = async (settings: readonly string[], path: string) =>
      (await git([...settings, "--literal-pathspecs", "ls-files", "-z", "--", path])).split("\0").filter(Boolean);
    const found = await entries([], name);
    if (found.includes(name)) continue;
    if (
      (await entries(EXACT_NAMES, name)).includes(name) ||
      (await git([...EXACT_NAMES, "cat-file", "-e", `HEAD:./${name}`]).then(() => true, () => false))
    )
      return EXACT_NAMES;
    // Named decomposed, and tracked composed: git finds it by itself.
    if (found.length) continue;
    if (await otherSpelling(root, git, name))
      throw new Error(
        `${name} is in the list twice, because Git has its accented letters in another form. It is a tracked file, so nothing was done with it here. Use its other line.`,
      );
  }
  return [];
}

/** The name under which git tracks this very file, when a disk takes both names for one. */
export async function otherSpelling(root: string, git: Git, name: string): Promise<string | null> {
  const here = await lstat(join(root, name)).catch(() => null);
  if (!here) return null;
  for (const entry of (await git([...EXACT_NAMES, "ls-files", "-z", "--", "."])).split("\0")) {
    // Between two plain names only the case can differ.
    if (!entry || entry === name || (isAscii(entry) && isAscii(name) && entry.toLowerCase() !== name.toLowerCase())) continue;
    const other = await lstat(join(root, entry)).catch(() => null);
    if (other && other.dev === here.dev && other.ino === here.ino) return entry;
  }
  return null;
}
