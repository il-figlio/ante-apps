import { safeExec } from "./safe-git";

const exec = safeExec;
const options = (cwd: string) => ({
  cwd,
  timeout: 10_000,
  maxBuffer: 1024 * 1024,
});

export type HostBranches = {
  current: string | null;
  branches: string[];
  remotes: { remote: string; name: string }[];
};

export async function hostBranches(cwd: string): Promise<HostBranches> {
  const [{ stdout: names }, { stdout: remoteNames }, current] =
    await Promise.all([
      exec(
        "git",
        ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        options(cwd),
      ),
      exec(
        "git",
        [
          "for-each-ref",
          "--format=%(refname:short)%00%(symref)",
          "refs/remotes",
        ],
        options(cwd),
      ),
      exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], options(cwd))
        .then(({ stdout }) => stdout.trim())
        .catch(() => null),
    ]);
  const remotes = remoteNames
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [ref, symref] = line.split("\0");
      const slash = ref.indexOf("/");
      return slash > 0 && !symref
        ? [{ remote: ref.slice(0, slash), name: ref.slice(slash + 1) }]
        : [];
    });
  return { current, branches: names.split("\n").filter(Boolean), remotes };
}

export async function switchHostBranch(
  cwd: string,
  branch: unknown,
  remote?: unknown,
): Promise<HostBranches> {
  if (
    typeof branch !== "string" ||
    branch.length > 255 ||
    !branch ||
    branch.startsWith("-")
  )
    throw new Error("Invalid branch");
  const state = await hostBranches(cwd);
  const remoteRef =
    typeof remote === "string" &&
    state.remotes.some(
      (entry) => entry.remote === remote && entry.name === branch,
    )
      ? `refs/remotes/${remote}/${branch}`
      : null;
  if (remote != null && !remoteRef)
    throw new Error("Choose an available remote branch");
  if (!state.branches.includes(branch) && !remoteRef)
    throw new Error("Choose an existing local branch");
  if (state.current === branch) return state;
  const { stdout: changes } = await exec(
    "git",
    ["status", "--ignore-submodules=all", "--porcelain", "--untracked-files=all"],
    options(cwd),
  );
  if (changes)
    throw new Error(
      "Commit or stash changes on the host before switching branches",
    );
  await exec(
    "git",
    remoteRef && !state.branches.includes(branch)
      ? ["switch", "--no-overwrite-ignore", "--track", "-c", branch, remoteRef]
      : ["switch", "--no-overwrite-ignore", branch],
    options(cwd),
  ).catch((error: unknown) => {
    // Nothing else is untracked here (above), so these are ignored files.
    const list = String((error as { stderr?: unknown }).stderr ?? "").split("untracked working tree files would be overwritten")[1];
    const names = list?.split("\n").filter((line) => line.startsWith("\t")).map((line) => line.slice(1));
    if (!names?.length) throw error;
    throw new Error(`Git ignores ${names.join(", ")} here, and the other branch has its own. Move or rename yours first, then switch.`);
  });
  return hostBranches(cwd);
}

export async function createHostBranch(
  cwd: string,
  branch: unknown,
): Promise<HostBranches> {
  if (
    typeof branch !== "string" ||
    !branch ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch.startsWith("@")
  )
    throw new Error("Enter a valid branch name");
  await exec("git", ["check-ref-format", "--branch", branch], options(cwd));
  const state = await hostBranches(cwd);
  if (state.branches.includes(branch)) throw new Error("Branch already exists");
  const { stdout: changes } = await exec(
    "git",
    ["status", "--ignore-submodules=all", "--porcelain", "--untracked-files=all"],
    options(cwd),
  );
  if (changes)
    throw new Error(
      "Commit or stash changes on the host before switching branches",
    );
  await exec("git", ["switch", "--no-overwrite-ignore", "-c", branch], options(cwd));
  return hostBranches(cwd);
}
