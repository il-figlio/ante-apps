import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, readlink, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { DiscardVersion } from "../src/platform/tauri/fs";
import { nameSettings, otherSpelling } from "./git-names";
import { git as gitIn, workspacePath } from "./workspace";

const MISSING = "missing";
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/** The path itself, not behind a linked folder. */
async function discardPath(root: string, input: string): Promise<string> {
  const path = workspacePath(root, input);
  let parent = dirname(path);
  let real: string | undefined;
  while (real === undefined) {
    real = await realpath(parent).catch((error) => {
      if (codeOf(error) !== "ENOENT") throw error;
      parent = dirname(parent);
      return undefined;
    });
  }
  if (relative(await realpath(root), real) !== relative(root, parent))
    throw new Error(`${input} is behind a linked folder, so it was not discarded.`);
  return path;
}

/** As `file_version` in fs.rs: what is there, or that nothing is. What cannot be read is an error, never the same. */
async function fileVersion(path: string, name: string): Promise<string> {
  const stats = await lstat(path).catch((error) => {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return MISSING;
  const hash = createHash("sha256");
  if (stats.isSymbolicLink()) return `link:${hash.update(await readlink(path)).digest("hex")}`;
  if (!stats.isFile()) throw new Error(`${name} is not an ordinary file, so it was not discarded.`);
  await pipeline(createReadStream(path), hash);
  return `file:${(stats.mode & 0o7777).toString(8)}:${hash.digest("hex")}`;
}

/** As git writes it. */
const gitName = (root: string, path: string) => relative(root, path).split(sep).join("/");

async function isTracked(root: string, git: (args: string[]) => Promise<string>, named: readonly string[], name: string): Promise<boolean> {
  if ((await git([...named, "--literal-pathspecs", "ls-files", "-z", "--", name])) !== "") return true;
  const other = await otherSpelling(root, git, name);
  if (other) throw new Error(`${name} is the same file as ${other}, which Git tracks, so it was not discarded here. Use the line of ${other}.`);
  return false;
}

/** What the person is asked about: what the file holds, and whether it will be restored or deleted. */
const agreedVersion = (tracked: boolean, held: string) => `${tracked ? "tracked" : "untracked"}:${held}`;

export async function hostDiscardVersions(root: string, relatives: readonly string[]): Promise<DiscardVersion[]> {
  const found: DiscardVersion[] = [];
  for (const name of relatives) {
    found.push(
      await discardPath(root, name)
        .then(async (path) => {
          const git = (args: string[]) => gitIn(root, args);
          const inGit = gitName(root, path);
          return agreedVersion(await isTracked(root, git, await nameSettings(root, git, [inGit]), inGit), await fileVersion(path, name));
        })
        .then(
          (version) => ({ relative: name, version, problem: null }),
          (error: unknown) => ({ relative: name, version: null, problem: error instanceof Error ? error.message : String(error) }),
        ),
    );
  }
  return found;
}

/** Moves a file back, and fails where something is there already. */
async function moveToFree(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
    return await unlink(from);
  } catch (error) {
    if (codeOf(error) === "EEXIST") throw error;
  }
  if (await lstat(to).then(() => true, () => false)) throw new Error("Something is there already");
  await rename(from, to);
}

/**
 * As `git_discard_file` in fs.rs: the file is moved aside, looked at there, and restored or deleted only when it is the
 * `version` that the person was asked about. The answer says why it was kept, or is null.
 */
export async function hostDiscard(
  root: string,
  git: (args: string[]) => Promise<string>,
  input: string,
  asked?: string,
  movedAside: () => void = () => undefined,
  listedTracked = false,
): Promise<string | null> {
  const path = await discardPath(root, input);
  const name = gitName(root, path);
  const named = await nameSettings(root, git, [name]);
  const changed = `${input} changed since you were asked, so it was not discarded.`;
  const tracked = await isTracked(root, git, named, name);
  // The list and the index disagree: deleting it as untracked could not be undone.
  if (listedTracked && !tracked) return `Git lists ${input} as a tracked file and does not find it, so it was not discarded.`;
  const version = await fileVersion(path, input);
  // An older Desktop names none: then it is what is there now.
  if (asked !== undefined && agreedVersion(tracked, version) !== asked) return changed;
  const there = () => lstat(path).then(() => true, () => false);
  // Does not write over a file.
  const restore = () => git([...named, "checkout-index", "--", name]);
  if (version === MISSING) {
    if (!tracked) return null;
    try {
      await restore();
      return null;
    } catch (error) {
      if (await there()) return changed;
      throw error;
    }
  }
  const asideName = `.ante-discard-${randomUUID().replaceAll("-", "")}-${[...basename(path)].slice(0, 40).join("")}`;
  const aside = join(dirname(path), asideName);
  await rename(path, aside);
  movedAside();
  const back = (why: string) =>
    moveToFree(aside, path).then(
      () => why,
      () => `${why} Another file took its place meanwhile, so it is kept beside it as ${asideName}.`,
    );
  const moved = await fileVersion(aside, input).catch(async (error: unknown) => {
    throw new Error(await back(error instanceof Error ? error.message : String(error)));
  });
  if (moved !== version) return back(changed);
  let kept: string | null = null;
  if (tracked) {
    try {
      await restore();
    } catch (error) {
      if (!(await there())) throw new Error(await back(`${input} was not discarded: ${error instanceof Error ? error.message : String(error)}`));
      kept = changed;
    }
  }
  await unlink(aside);
  return kept;
}
