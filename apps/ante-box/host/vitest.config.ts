import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Host code imports shared src modules that touch localStorage; give each
    // test file private in-memory storage (no NODE_OPTIONS flag needed).
    setupFiles: [fileURLToPath(new URL("../tests/support/setup.ts", import.meta.url))],
    globalSetup: [fileURLToPath(new URL("./vitest.global-setup.ts", import.meta.url))],
    include: ["host/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
