import { gitDiscardFile, gitDiscardVersions, gitFileDiff, type GitChangedFile } from "../../../platform/tauri/fs";

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Discards the files that a person was asked about, and only those. The question opens once it is known what each file
 * holds, and Rust discards a file only while it still holds that: what an agent writes in between stays. `shown` is the
 * text that the person was looking at, when there was one. Null: the answer was no. `kept` says why, for each that stays.
 */
export async function discardAsked(
  cwd: string,
  files: readonly GitChangedFile[],
  ask: () => Promise<boolean>,
  shown?: string,
): Promise<{ discarded: string[]; kept: string[] } | null> {
  const listed = new Map(files.map((file) => [file.relative, file.status]));
  const versions = (await gitDiscardVersions(cwd, files.map((file) => file.relative))).map((found) =>
    // The list says that Git tracks it, and Git does not find it: a discard would delete it, not restore it.
    found.version?.startsWith("untracked:") && listed.get(found.relative) !== "untracked"
      ? { ...found, version: null, problem: `Git lists ${found.relative} as a tracked file and does not find it, so it was not discarded.` }
      : found,
  );
  const kept = versions.flatMap(({ problem }) => problem ?? []);
  if (kept.length === versions.length) return { discarded: [], kept };
  if (shown !== undefined) {
    // Read after the version: a text that is not the one on the screen has not been seen.
    const now = await gitFileDiff(cwd, files[0].relative, "unstaged");
    if (now.current !== shown) return { discarded: [], kept: [`${files[0].relative} changed meanwhile, so it was not discarded. Look at the changes again.`] };
  }
  if (!(await ask())) return null;
  const discarded: string[] = [];
  for (const { relative, version } of versions) {
    if (version === null) continue;
    const why = await gitDiscardFile(cwd, relative, version).catch(reasonOf);
    if (why === null) discarded.push(relative);
    else kept.push(why);
  }
  return { discarded, kept };
}

export const keptText = (kept: readonly string[]) => [...new Set(kept)].join("\n");
