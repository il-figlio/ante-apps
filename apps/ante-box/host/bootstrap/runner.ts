// Recipe runner (REMOTE_MACHINES_SPEC.md 1.2). Probe first and skip when satisfied;
// refuse unpinned artifacts; never run sudo steps (return them as exact commands);
// vendor scripts need an explicit per-run confirmation. All effects go through `Exec`,
// so tests drive it with a fake remote.
import { createHash } from "node:crypto";
import { recipe, RECIPES, type Recipe, type RecipeStep } from "./recipes";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = {
  run(argv: string[], opts?: { env?: Record<string, string> }): Promise<ExecResult>;
  /** Download to memory; the runner hashes it before it is written anywhere. */
  fetch(url: string): Promise<Buffer>;
  /** Write a staged file (mode 0700 directory is the caller's concern). */
  stage(file: string, data: Buffer): Promise<string>;
  home: string;
  arch: string;
  platform: "linux" | "darwin";
};

export type StepState =
  | "waiting"
  | "checking"
  | "already-installed"
  | "installing"
  | "done"
  | "failed"
  | "needs-sudo"
  | "needs-confirmation"
  | "blocked-unpinned"
  | "requires-ante-linux"
  | "unsupported-platform"
  | "skipped";

export type RecipeResult = {
  id: string;
  state: StepState;
  message?: string;
  /** For `needs-sudo`: the exact commands the owner runs in a terminal. */
  commands?: string[];
};

const versionOf = (text: string) => text.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
export function versionAtLeast(output: string, min?: string): boolean {
  if (!min) return true;
  const have = versionOf(output);
  const need = versionOf(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

const archMap = (arch: string) => ({
  arch: arch === "arm64" ? "arm64" : "x64",
  gharch: arch === "arm64" ? "arm64" : "amd64",
  debarch: arch === "arm64" ? "arm64" : "amd64",
});
const fill = (value: string, exec: Exec, extra: Record<string, string> = {}) => {
  const vars: Record<string, string> = { home: exec.home, ...archMap(exec.arch), ...extra };
  return value.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
};

export async function probe(r: Recipe, exec: Exec): Promise<boolean> {
  const res = await exec.run(r.probe.argv.map((a) => fill(a, exec))).catch(() => null);
  return !!res && res.code === 0 && versionAtLeast(res.stdout + res.stderr, r.probe.minVersion);
}

export type RunOptions = {
  /** Vendor-script recipe ids the owner has confirmed for this run. */
  confirmed?: string[];
  /** Script text for the agent-user recipe. */
  agentUserScript?: string;
  onProgress?: (result: RecipeResult) => void;
};

async function runStep(
  step: RecipeStep,
  r: Recipe,
  exec: Exec,
  opts: RunOptions,
): Promise<RecipeResult | null> {
  switch (step.kind) {
    case "sudo": {
      const script = step.script === "@@AGENT_USER_SCRIPT@@" ? (opts.agentUserScript ?? "") : step.script;
      return { id: r.id, state: "needs-sudo", commands: [script], message: "Run these as an administrator" };
    }
    case "vendor-script": {
      if (!opts.confirmed?.includes(r.id))
        return {
          id: r.id,
          state: "needs-confirmation",
          message: `Runs the vendor installer from ${step.url}`,
          commands: [`curl -fsSL ${step.url} | sh`],
        };
      // Vendor scripts run as root, so they are shown, not run, even when confirmed.
      return { id: r.id, state: "needs-sudo", commands: [`curl -fsSL ${step.url} | sudo sh`] };
    }
    case "download": {
      if (!step.sha256)
        return { id: r.id, state: "blocked-unpinned", message: "This build carries no pinned hash for this download" };
      const data = await exec.fetch(fill(step.url, exec));
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== step.sha256)
        return { id: r.id, state: "failed", message: "Downloaded file does not match its pinned hash" };
      const file = await exec.stage(step.file, data);
      const res = await exec.run(step.then.map((a) => fill(a, exec, { file })));
      if (res.code !== 0) return { id: r.id, state: "failed", message: res.stderr.slice(-400) };
      return null;
    }
    case "argv": {
      const res = await exec.run(step.argv.map((a) => fill(a, exec)));
      if (res.code !== 0) return { id: r.id, state: "failed", message: res.stderr.slice(-400) };
      return null;
    }
  }
}

export async function runRecipe(
  r: Recipe,
  exec: Exec,
  opts: RunOptions = {},
): Promise<RecipeResult> {
  if (r.requiresAnteLinux)
    return {
      id: r.id,
      state: "requires-ante-linux",
      message: "Requires ante for Linux (decision D4: no Linux release channel yet)",
    };
  if (!r.platforms.includes(exec.platform)) return { id: r.id, state: "unsupported-platform" };
  if (await probe(r, exec)) return { id: r.id, state: "already-installed" };
  for (const step of r.steps) {
    const stopped = await runStep(step, r, exec, opts);
    if (stopped) return stopped;
  }
  const verified = r.verify
    ? (await exec.run(r.verify.argv.map((a) => fill(a, exec)))).code === 0
    : await probe(r, exec);
  return verified
    ? { id: r.id, state: "done" }
    : { id: r.id, state: "failed", message: "Installed, but the check still fails" };
}

/** Runs the named recipes in dependency order. A failed or blocked recipe skips its dependants. */
export async function runRecipes(
  ids: string[],
  exec: Exec,
  opts: RunOptions = {},
): Promise<RecipeResult[]> {
  const ordered: Recipe[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const r = recipe(id);
    if (!r) throw new Error(`Unknown recipe: ${id}`);
    for (const dep of r.after ?? []) visit(dep);
    ordered.push(r);
  };
  ids.forEach(visit);
  const results = new Map<string, RecipeResult>();
  for (const r of ordered) {
    const bad = (r.after ?? []).find((d) => {
      const s = results.get(d)?.state;
      return s !== "done" && s !== "already-installed";
    });
    const result = bad
      ? ({ id: r.id, state: "skipped", message: `Needs ${bad} first` } as RecipeResult)
      : await runRecipe(r, exec, opts);
    results.set(r.id, result);
    opts.onProgress?.(result);
  }
  return ordered.map((r) => results.get(r.id)!);
}

export const defaultRecipeIds = () => RECIPES.filter((r) => r.default).map((r) => r.id);
