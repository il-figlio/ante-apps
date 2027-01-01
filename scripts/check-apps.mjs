import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const npm = process.env.npm_execpath;
if (!npm) throw new Error("Start this check with npm run check:apps.");
const checks = {
  desktop: ["check:web", "build", "host:build"],
  mobile: ["changelog --check", "typecheck", "lint", "test", "test:notices"],
  box: ["host:build", "test"],
};
const selection = process.argv.slice(2);
const targets = selection.length ? selection : Object.keys(checks);
if (!targets.every((target) => Object.hasOwn(checks, target))) {
  throw new Error("Choose desktop, mobile or box.");
}

for (const target of targets) {
  const cwd = fileURLToPath(new URL(`../apps/ante-${target}/`, import.meta.url));
  function run(...args) {
    const proc = spawnSync(process.execPath, args, {
      cwd,
      stdio: "inherit",
      env: { ...process.env, CI: "true", EXPO_NO_TELEMETRY: "1", EXPO_OFFLINE: "1" },
    });
    if (proc.error) throw proc.error;
    if (proc.status !== 0) process.exit(proc.status ?? 1);
  }
  console.log(`\nChecking Ante ${target}\n`);
  run(npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund");
  for (const cmd of checks[target]) {
    const [script, ...flags] = cmd.split(" ");
    run(npm, "run", script, "--", ...flags);
  }
  if (target === "desktop") {
    for (const name of ["ante-identity", "ante-models"]) {
      const where = join("..", "..", "packages", name);
      run("node_modules/typescript/bin/tsc", "--noEmit", "-p", join(where, "tsconfig.json"));
      run("node_modules/vitest/vitest.mjs", "run", "--root", where);
    }
  }
}
