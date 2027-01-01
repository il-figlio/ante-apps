import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@ante/identity": fileURLToPath(new URL(
        "../../packages/ante-identity/src/index.ts",
        import.meta.url,
      )),
      "@ante/models": fileURLToPath(new URL(
        "../../packages/ante-models/src/index.ts",
        import.meta.url,
      )),
    },
  },
  test: {
    // Default is `node`; a test file opts into a DOM with a first-line
    // `// @vitest-environment happy-dom` (see tests/support/render.tsx).
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./tests/support/setup.ts"],
  },
});
