import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Always test with a fresh host bundle.
export default function setup() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  execFileSync(process.execPath, ["host/build.mjs"], { cwd: root, stdio: "inherit" });
  for (const artifact of ["build/host/ante-host.mjs", "build/host/provider-guard.mjs"]) {
    if (!existsSync(new URL(`../${artifact}`, import.meta.url))) {
      throw new Error(`host build did not produce ${artifact}; run "npm run host:build" in apps/ante-box`);
    }
  }
}
